import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createCipheriv } from "node:crypto";
import { createServer } from "node:http";
import test from "node:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { parseLivePlaylist, inspectStreamUrl, extractResolutionHint } from "./parse.mjs";
import { createChannelNormalizer } from "./normalize.mjs";
import { probeLiveStream, detectMediaFormat, parseHlsPlaylist } from "./probe.mjs";
import {
  applyProbeResults,
  createEmptyPool,
  mergeUpstreams,
  runProbes,
  selectProbeBatch,
} from "./pool.mjs";
import {
  assertPublishSafe,
  buildLiveHealthReport,
  buildPublishedChannels,
  renderM3u,
  scoreStreamEntry,
  selectDiverseLines,
} from "./publish.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const catalog = JSON.parse(readFileSync(join(root, "live/channels.json"), "utf8"));
const normalizer = createChannelNormalizer(catalog);

function makeTsBuffer(packets = 4) {
  const buf = Buffer.alloc(188 * packets, 0x11);
  for (let i = 0; i < packets; i++) buf[i * 188] = 0x47;
  return buf;
}

function makeFlvBuffer() {
  return Buffer.concat([Buffer.from([0x46, 0x4c, 0x56, 0x01, 0x05, 0x00, 0x00, 0x00, 0x09]), Buffer.alloc(32)]);
}

async function withServer(handler, fn) {
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test("解析 M3U 与 #genre# 清单，拒绝私网与带凭据地址，识别 IPv4/IPv6 与清晰度线索", () => {
  const m3u = [
    "#EXTM3U",
    '#EXTINF:-1 tvg-name="CCTV1[1080][S]" group-title="央视频道",CCTV1[1080][S]',
    "https://cdn.example.com/cctv1.m3u8",
    '#EXTINF:-1 tvg-name="CCTV-1 (720p)" group-title="General",CCTV-1 (720p)',
    "http://[2409:8087:1e01:23::10]:8112/live/1.m3u8",
    '#EXTINF:-1 tvg-name="内网泄露" group-title="其他",内网泄露',
    "http://192.168.1.10/live.m3u8",
    '#EXTINF:-1 tvg-name="带密码" group-title="其他",带密码',
    "https://user:pass@cdn.example.com/a.m3u8",
  ].join("\n");
  const parsedM3u = parseLivePlaylist(m3u);
  assert.equal(parsedM3u.length, 2);
  assert.equal(parsedM3u[0].ipVersion, "v4");
  assert.equal(parsedM3u[0].resolutionHint, "1080P");
  assert.equal(parsedM3u[0].hostKey, "cdn.example.com:443");
  assert.equal(parsedM3u[1].ipVersion, "v6");
  assert.equal(parsedM3u[1].resolutionHint, "720P");
  assert.equal(parsedM3u[1].hostKey, "[2409:8087:1e01:23::10]:8112");

  const txt = [
    "未分组,http://ignored.example.com/a.m3u8",
    "央视卫视,#genre#",
    "1CCTV-1,https://a.example.com/1.m3u8$LR•IPV4•29『线路1』#https://b.example.com/2.m3u8",
  ].join("\n");
  const parsedTxt = parseLivePlaylist(txt);
  assert.equal(parsedTxt.length, 2);
  assert.equal(parsedTxt[0].rawName, "CCTV-1");
  assert.equal(parsedTxt[1].url, "https://b.example.com/2.m3u8");
  assert.equal(inspectStreamUrl("http://127.0.0.1:8080/a.m3u8"), null);
  assert.equal(extractResolutionHint("CCTV-4K超高清"), "4K");
});

test("频道归一化将多上游异名 CCTV 与卫视合并到统一稳定 tvg-id，并保留地方台", () => {
  const variants = ["CCTV1", "CCTV-1", "CCTV1[1080][S]", "CCTV-1 (720p)", "CCTV-1综合", "央视一套"];
  const resolved = variants.map((name) => normalizer.resolve(name, "General"));
  for (const ch of resolved) {
    assert.equal(ch.id, "cctv1");
    assert.equal(ch.name, "CCTV-1");
    assert.equal(ch.group, "央视频道");
  }
  assert.equal(normalizer.resolve("上海东方卫视", "其他").id, "dongfang-ws");
  assert.equal(normalizer.resolve("东方卫视[1080][S]", "卫视频道").id, "dongfang-ws");
  assert.equal(normalizer.resolve("CCTV5P", "央视频道").id, "cctv5plus");
  assert.equal(normalizer.resolve("凤凰卫视", "其他").id, "phoenix-zw");
  assert.equal(normalizer.resolve("凤凰卫视", "其他").group, "港澳台");
  assert.equal(normalizer.resolve("特种兵之火凤凰", "其他").group, "其他");
  const local = normalizer.resolve("东莞新闻综合", "地方台");
  assert.equal(local.group, "地方台");
  assert.equal(local.name, "东莞新闻综合");
  assert.equal(local.id, normalizer.resolve("东莞新闻综合[1080]", "地方台").id);
});

test("真实流探活：通过 HLS 主/子列表（取最新分片）、AES-128、直连 TS 与 FLV，拒绝 HTML 与空列表", async () => {
  const aesKey = Buffer.from("0123456789abcdef");
  const iv = Buffer.alloc(16, 0);
  iv[15] = 43; // sequence 42 + index 1 -> 43
  const cipher = createCipheriv("aes-128-cbc", aesKey, iv).setAutoPadding(false);
  const tsPlain = makeTsBuffer(4);
  const tsPadded = tsPlain.subarray(0, tsPlain.length - (tsPlain.length % 16));
  const encryptedTs = cipher.update(tsPadded);

  await withServer((req, res) => {
    if (req.url === "/master.m3u8") {
      res.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl" });
      res.end("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000\nlow.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=2500000\nhigh.m3u8\n");
    } else if (req.url === "/high.m3u8") {
      res.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl" });
      res.end("#EXTM3U\n#EXTINF:4.0,\nold-404.ts\n#EXTINF:4.0,\nlatest.ts\n");
    } else if (req.url === "/latest.ts") {
      res.writeHead(200, { "Content-Type": "video/mp2t" });
      res.end(makeTsBuffer(4));
    } else if (req.url === "/aes.m3u8") {
      res.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl" });
      res.end('#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:42\n#EXT-X-KEY:METHOD=AES-128,URI="key.bin"\n#EXTINF:4,\nseg0.ts\n#EXTINF:4,\nseg1.ts\n');
    } else if (req.url === "/key.bin") {
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      res.end(aesKey);
    } else if (req.url === "/seg1.ts") {
      res.writeHead(200, { "Content-Type": "video/mp2t" });
      res.end(encryptedTs);
    } else if (req.url === "/direct-ts") {
      res.writeHead(200, { "Content-Type": "video/mp2t" });
      res.end(makeTsBuffer(6));
    } else if (req.url === "/direct-flv") {
      res.writeHead(200, { "Content-Type": "video/x-flv" });
      res.end(makeFlvBuffer());
    } else if (req.url === "/redirect-live") {
      res.writeHead(302, { Location: "/direct-ts" });
      res.end();
    } else if (req.url === "/fake-html") {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("<!doctype html><html><body>error</body></html>");
    } else if (req.url === "/empty.m3u8") {
      res.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl" });
      res.end("#EXTM3U\n#EXT-X-VERSION:3\n");
    } else {
      res.writeHead(404);
      res.end("not found");
    }
  }, async (base) => {
    const hls = await probeLiveStream(`${base}/master.m3u8`, { allowPrivate: true });
    assert.equal(hls.ok, true, JSON.stringify(hls));
    assert.equal(hls.protocol, "hls-ts");

    const aes = await probeLiveStream(`${base}/aes.m3u8`, { allowPrivate: true });
    assert.equal(aes.ok, true, JSON.stringify(aes));

    const ts = await probeLiveStream(`${base}/direct-ts`, { allowPrivate: true });
    assert.equal(ts.ok, true);
    assert.equal(ts.protocol, "direct-ts");

    const flv = await probeLiveStream(`${base}/direct-flv`, { allowPrivate: true });
    assert.equal(flv.ok, true);
    assert.equal(flv.protocol, "direct-flv");

    const redir = await probeLiveStream(`${base}/redirect-live`, { allowPrivate: true });
    assert.equal(redir.ok, true);

    const html = await probeLiveStream(`${base}/fake-html`, { allowPrivate: true });
    assert.equal(html.ok, false);
    assert.equal(html.code, "html_or_json_body");

    const empty = await probeLiveStream(`${base}/empty.m3u8`, { allowPrivate: true });
    assert.equal(empty.ok, false);
    assert.equal(empty.code, "empty_playlist");

    // 生产默认禁止私网地址（SSRF 防护）
    const blocked = await probeLiveStream(`${base}/direct-ts`);
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, "unsafe_url");
  });
});

test("状态机：连续失败进入 quarantine 指数退避，复检通过后立刻复活，上游保留时不归档", () => {
  const t0 = new Date("2026-12-01T00:00:00Z");
  const basePool = createEmptyPool(t0);
  const items = parseLivePlaylist("#EXTM3U\n#EXTINF:-1,CCTV1\nhttps://a.example.com/1.m3u8\n");
  const { pool } = mergeUpstreams(basePool, [{ upstreamId: "u1", items }], normalizer, t0);
  const url = "https://a.example.com/1.m3u8";

  // 首轮通过 -> active（若 302 落到 IPv6 字面量地址则自动标记为 v6）
  applyProbeResults(pool, new Map([[url, { ok: true, ttfbMs: 250, speedKbps: 800, protocol: "hls-ts", finalIpVersion: "v6" }]]), {}, t0);
  assert.equal(pool.entries[url].state, "active");
  assert.equal(pool.entries[url].ipVersion, "v6");
  assert.equal(pool.entries[url].failStreak, 0);

  // 失败 1 次：防抖仍保持 active，但 failStreak=1 降权
  const t1 = new Date(t0.getTime() + 6 * 3600_000);
  applyProbeResults(pool, new Map([[url, { ok: false, code: "timeout", hostError: true }]]), {}, t1);
  assert.equal(pool.entries[url].state, "active");
  assert.equal(pool.entries[url].failStreak, 1);

  // 连续失败 2 次：进入 quarantine，退避 12h
  const t2 = new Date(t1.getTime() + 6 * 3600_000);
  const s2 = applyProbeResults(pool, new Map([[url, { ok: false, code: "timeout", hostError: true }]]), {}, t2);
  assert.equal(pool.entries[url].state, "quarantine");
  assert.equal(s2.quarantined, 1);
  assert.equal(Date.parse(pool.entries[url].nextProbeAt) - t2.getTime(), 12 * 3600_000);

  // 第 3 次失败：指数退避到 24h
  const t3 = new Date(t2.getTime() + 12 * 3600_000);
  applyProbeResults(pool, new Map([[url, { ok: false, code: "timeout", hostError: true }]]), {}, t3);
  assert.equal(Date.parse(pool.entries[url].nextProbeAt) - t3.getTime(), 24 * 3600_000);

  // 过两天后重新可用：测通 1 次立刻复活为 active
  const t4 = new Date(t3.getTime() + 48 * 3600_000);
  const s4 = applyProbeResults(pool, new Map([[url, { ok: true, ttfbMs: 300, speedKbps: 700, protocol: "hls-ts" }]]), {}, t4);
  assert.equal(s4.revived, 1);
  assert.equal(pool.entries[url].state, "active");
  assert.equal(pool.entries[url].failStreak, 0);
  assert.equal(pool.entries[url].successStreak, 1);
});

test("归档策略：长期失败且所有上游已移除超 14 天才归档；上游再次收录即复活", () => {
  const t0 = new Date("2026-10-01T00:00:00Z");
  const items = parseLivePlaylist("#EXTM3U\n#EXTINF:-1,CCTV1\nhttps://old.example.com/1.m3u8\n");
  const { pool } = mergeUpstreams(createEmptyPool(t0), [{ upstreamId: "u1", items }], normalizer, t0);
  const url = "https://old.example.com/1.m3u8";
  pool.entries[url].state = "quarantine";
  pool.entries[url].failStreak = 5;

  const t40 = new Date(t0.getTime() + 40 * 86400_000);
  const stats = applyProbeResults(pool, new Map(), {}, t40);
  assert.equal(stats.archived, 1);
  assert.equal(pool.entries[url].state, "archived");
  assert.equal(selectProbeBatch(pool, {}, t40).length, 0);

  // 上游重新出现 -> 从 archived 自动回到 candidate
  const merged = mergeUpstreams(pool, [{ upstreamId: "u2", items }], normalizer, t40);
  assert.equal(merged.stats.resurrectedFromArchive, 1);
  assert.equal(merged.pool.entries[url].state, "candidate");
});

test("Host 级并发限流与熔断：同一 Host 连续网络错误达阈值后，剩余 URL 快速短路", async () => {
  const batch = Array.from({ length: 8 }, (_, i) => ({
    url: `https://dead.example.com/${i}.m3u8`,
    hostKey: "dead.example.com:443",
  }));
  let calls = 0;
  const results = await runProbes(batch, async () => {
    calls++;
    return { ok: false, stage: "request", code: "connect_refused", hostError: true, elapsedMs: 5 };
  }, { concurrency: 4, perHostConcurrency: 1, hostCircuitThreshold: 3 });

  assert.equal(calls, 3);
  assert.equal(results.size, 8);
  const circuitBroken = [...results.values()].filter((r) => r.code === "host_circuit_open").length;
  assert.equal(circuitBroken, 5);
});

test("发布排序：IPv4 优先、同 Host 多样性打散、单频道兜底与全局安全阀", () => {
  const now = new Date("2026-12-05T00:00:00Z");
  const normalizer = createChannelNormalizer({
    ...catalog, channels: catalog.channels.map(({ pinnedUrls, ...channel }) => channel),
  });
  const pool = createEmptyPool(now);
  pool.channels.cctv1 = { id: "cctv1", group: "央视频道", name: "CCTV-1" };
  pool.channels.cctv2 = { id: "cctv2", group: "央视频道", name: "CCTV-2" };

  // CCTV-1：3 条同 host-a（评分最高）、2 条 host-b、1 条 IPv6（评分极高）
  const mk = (url, hostKey, ipVersion, ttfbMs, extra = {}) => ({
    url, channelId: "cctv1", hostKey, ipVersion, state: "active",
    failStreak: 0, successStreak: 4, okRate: 1, ttfbMs, speedKbps: 800,
    resolutionHint: "1080P", lastOkAt: now.toISOString(), ...extra,
  });
  pool.entries["https://a.test/1.m3u8"] = mk("https://a.test/1.m3u8", "a.test:443", "v4", 150);
  pool.entries["https://a.test/2.m3u8"] = mk("https://a.test/2.m3u8", "a.test:443", "v4", 160);
  pool.entries["https://a.test/3.m3u8"] = mk("https://a.test/3.m3u8", "a.test:443", "v4", 170);
  pool.entries["https://b.test/1.m3u8"] = mk("https://b.test/1.m3u8", "b.test:443", "v4", 300);
  pool.entries["http://[2409::1]/1.m3u8"] = mk("http://[2409::1]/1.m3u8", "[2409::1]:80", "v6", 100);

  // CCTV-2：本轮全挂（quarantine），但 2 天前可用 -> 应触发单频道兜底保留
  pool.entries["https://c.test/2.m3u8"] = {
    ...mk("https://c.test/2.m3u8", "c.test:443", "v4", 400),
    channelId: "cctv2", state: "quarantine", failStreak: 3,
    lastOkAt: new Date(now.getTime() - 2 * 86400_000).toISOString(),
  };

  const { channels, fallbackChannels } = buildPublishedChannels(pool, normalizer, {
    maxLinesPerChannel: 4, maxPerHostPerChannel: 2,
  }, now);

  assert.equal(channels.length, 2);
  assert.equal(fallbackChannels, 1);
  // CCTV-1：第 1、2 条必须分属不同主机 a.test 与 b.test；a.test 最多 2 条；IPv6 排在所有 IPv4 之后
  assert.deepEqual(
    channels[0].lines.map((l) => l.url),
    ["https://a.test/1.m3u8", "https://b.test/1.m3u8", "https://a.test/2.m3u8", "http://[2409::1]/1.m3u8"],
  );
  assert.equal(channels[1].isFallback, true);
  assert.equal(channels[1].lines[0].url, "https://c.test/2.m3u8");

  const m3u = renderM3u(channels, now);
  assert.match(m3u, /tvg-id="cctv1"/);
  assert.match(m3u, /x-line-label="1080P · 极速"/);

  // 安全阀：少于最低频道数或断崖下跌时必须抛错阻止覆盖
  assert.throws(() => assertPublishSafe(channels, null, { minPublishChannels: 10 }), /可用频道数过少/);
  assert.throws(() => assertPublishSafe(channels, { publishedChannels: 50 }, { minPublishChannels: 1, minPublishRatioOfPrevious: 0.4 }), /断崖下跌/);

  const report = buildLiveHealthReport({
    pool, channels, fallbackChannels,
    mergeStats: { added: 6, updated: 0, resurrectedFromArchive: 0 },
    probeStats: { probed: 6, passed: 5, failed: 1, revived: 0, quarantined: 0, archived: 0 },
    upstreamStats: [], now,
  });
  assert.equal(report.publishedChannels, 2);
  assert.equal(report.publishedLines, 5);
  assert.ok(scoreStreamEntry(pool.entries["https://a.test/1.m3u8"]) > scoreStreamEntry(pool.entries["https://b.test/1.m3u8"]));
  assert.equal(selectDiverseLines([], 5, 2).length, 0);
  assert.equal(detectMediaFormat(Buffer.from("not video")), null);
  assert.equal(parseHlsPlaylist("#EXTM3U\n", "https://a.test/a.m3u8").segmentUrl, null);
});

test("固定线路排在最前：不看海外探测结果，去重并受频道上限约束", () => {
  const now = new Date("2026-12-17T00:00:00Z");
  const local = createChannelNormalizer({ groupOrder: ["央视频道"], channels: [
    { id: "cctv1", group: "央视频道", name: "CCTV-1",
      pinnedUrls: ["http://new.test/1.m3u8", "http://dead.test/1.m3u8", "http://live.test/1.m3u8"] },
    { id: "cctv2", group: "央视频道", name: "CCTV-2", pinnedUrls: ["http://new.test/2.m3u8"] },
    { id: "cctv3", group: "央视频道", name: "CCTV-3" },
  ] });
  const pool = createEmptyPool(now);
  const add = (url, channelId, extra = {}) => {
    pool.channels[channelId] = { id: channelId, group: "央视频道", name: channelId.toUpperCase() };
    pool.entries[url] = {
      url, channelId, hostKey: new URL(url).host, ipVersion: "v4", state: "active",
      failStreak: 0, successStreak: 5, okRate: 1, ttfbMs: 50, speedKbps: 900,
      resolutionHint: "1080P", lastOkAt: now.toISOString(), ...extra,
    };
  };
  add("http://fast.test/1.m3u8", "cctv1");
  add("http://fast2.test/1.m3u8", "cctv1");
  add("http://live.test/1.m3u8", "cctv1");
  add("http://dead.test/1.m3u8", "cctv1", { state: "quarantine", failStreak: 6, okRate: 0, lastOkAt: null });
  add("http://gone.test/2.m3u8", "cctv2", { state: "quarantine", failStreak: 6, okRate: 0, lastOkAt: null });
  add("http://fast.test/3.m3u8", "cctv3");

  const { channels } = buildPublishedChannels(pool, local, { maxLinesPerChannel: 4 }, now);
  const urls = Object.fromEntries(channels.map((ch) => [ch.id, ch.lines.map((line) => line.url)]));
  assert.deepEqual(urls.cctv1, [
    "http://new.test/1.m3u8", "http://dead.test/1.m3u8", "http://live.test/1.m3u8", "http://fast.test/1.m3u8",
  ]);
  assert.deepEqual(urls.cctv2, ["http://new.test/2.m3u8"], "海外全部探测失败的频道也靠固定线路保留");
  assert.deepEqual(urls.cctv3, ["http://fast.test/3.m3u8"], "没有固定线路的频道保持原样");
  assert.doesNotMatch(renderM3u(channels, now), /备用/, "海外探测失败不能把固定线路标成备用");
});

test("仓库里的固定线路都能解析，且同一频道内不重复主机", () => {
  for (const ch of catalog.channels.filter((channel) => channel.pinnedUrls)) {
    const hosts = ch.pinnedUrls.map((url) => inspectStreamUrl(url)?.hostKey);
    assert.ok(hosts.every(Boolean), ch.id);
    assert.equal(new Set(hosts).size, hosts.length, ch.id);
  }
});

test("build.mjs 拒绝无效的 pinnedUrls", () => {
  const dir = mkdtempSync(join(tmpdir(), "tvbox-live-pinned-"));
  try {
    for (const name of ["scripts", "updates", "live"]) cpSync(join(root, name), join(dir, name), { recursive: true });
    writeFileSync(join(dir, "sources.json"), JSON.stringify({
      schemaVersion: 1, configVersion: 2026121701, lines: [{ id: "a", name: "A", baseUrls: ["https://api.test/"] }],
    }));
    const check = (pinnedUrls) => {
      writeFileSync(join(dir, "live/channels.json"), JSON.stringify({
        channels: [{ id: "cctv1", group: "央视频道", name: "CCTV-1", pinnedUrls }],
      }));
      return spawnSync(process.execPath, ["scripts/build.mjs", "--check"], { cwd: dir, encoding: "utf8" });
    };
    const valid = check(["http://a.test/1.m3u8?key=x"]);
    assert.equal(valid.status, 0, valid.stderr);
    for (const bad of ["http://a.test/1.m3u8", ["rtmp://a.test/1"], ["http://a.test/1", "http://a.test/1"]]) {
      const result = check(bad);
      assert.equal(result.status, 1, JSON.stringify(bad));
      assert.match(result.stderr, /pinnedUrls/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("build.mjs 校验 live 配置并将 generated/live.m3u 发布至 dist/", () => {
  const dir = mkdtempSync(join(tmpdir(), "tvbox-live-build-"));
  try {
    cpSync(join(root, "scripts"), join(dir, "scripts"), { recursive: true });
    cpSync(join(root, "updates"), join(dir, "updates"), { recursive: true });
    cpSync(join(root, "live"), join(dir, "live"), { recursive: true });
    assert.equal(spawnSync("git", ["init", "-q", dir]).status, 0);
    mkdirSync(join(dir, "generated"), { recursive: true });
    const sample = JSON.stringify({
      schemaVersion: 1, configVersion: 2026120501,
      lines: [{ id: "ruyi", name: "如意", baseUrls: ["https://api.test/"] }],
      live: { sourceUrls: ["https://tv.navs.dpdns.org/live.m3u"] },
      platformLive: { familySyncUrl: "https://tv.navs.dpdns.org" },
    });
    writeFileSync(join(dir, "sources.json"), sample);
    writeFileSync(join(dir, "generated/sources.json"), sample);
    writeFileSync(join(dir, "generated/live.m3u"), [
      "#EXTM3U",
      '#EXTINF:-1 tvg-id="cctv1" tvg-name="CCTV-1" group-title="央视频道",CCTV-1',
      "https://a.test/1.m3u8",
      '#EXTINF:-1 tvg-id="cctv2" tvg-name="CCTV-2" group-title="央视频道",CCTV-2',
      "https://b.test/2.m3u8",
      '#EXTINF:-1 tvg-id="cctv3" tvg-name="CCTV-3" group-title="央视频道",CCTV-3',
      "https://c.test/3.m3u8",
    ].join("\n") + "\n");
    writeFileSync(join(dir, "generated/live-health.json"), JSON.stringify({ publishedChannels: 3 }));

    const ok = spawnSync(process.execPath, ["scripts/build.mjs"], { cwd: dir, encoding: "utf8" });
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(existsSync(join(dir, "dist/live.m3u")), true);
    assert.equal(existsSync(join(dir, "dist/generated/live.m3u")), true);
    assert.equal(existsSync(join(dir, "dist/live-health.json")), true);
    assert.match(readFileSync(join(dir, "dist/index.html"), "utf8"), /\/live\.m3u/);

    // 破坏 live.m3u 必须阻止部署
    writeFileSync(join(dir, "generated/live.m3u"), "<html>broken</html>");
    const bad = spawnSync(process.execPath, ["scripts/build.mjs"], { cwd: dir, encoding: "utf8" });
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /generated\/live\.m3u/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
