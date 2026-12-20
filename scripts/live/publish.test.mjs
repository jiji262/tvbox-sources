import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { inspectStreamUrl } from "./parse.mjs";
import { createChannelNormalizer } from "./normalize.mjs";
import { detectMediaFormat, parseHlsPlaylist } from "./probe.mjs";
import { createEmptyPool } from "./pool.mjs";
import * as curator from "./run.mjs";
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

function rankingFixture(now) {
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

  return { pool, normalizer };
}

test("发布排序：IPv4 优先、同 Host 多样性打散、单频道兜底与全局安全阀", () => {
  const now = new Date("2026-12-05T00:00:00Z");
  const { pool, normalizer } = rankingFixture(now);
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

test("健康固定线路优先，失效线路不得挤掉可用线路，去重并受频道上限约束", () => {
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
    "http://live.test/1.m3u8", "http://fast.test/1.m3u8", "http://fast2.test/1.m3u8", "http://new.test/1.m3u8",
  ]);
  assert.deepEqual(urls.cctv2, ["http://new.test/2.m3u8"], "海外全部探测失败的频道也靠固定线路保留");
  assert.deepEqual(urls.cctv3, ["http://fast.test/3.m3u8"], "没有固定线路的频道保持原样");
  assert.match(channels[0].lines[0].label, /稳定/);
  assert.doesNotMatch(channels[1].lines[0].label, /稳定/, "没有检测记录不能标为稳定");
  const expanded = buildPublishedChannels(pool, local, { maxLinesPerChannel: 5 }, now).channels[0];
  assert.equal(expanded.lines.at(-1).url, "http://dead.test/1.m3u8");
  assert.match(expanded.lines.at(-1).label, /备用/);
  assert.doesNotMatch(expanded.lines.at(-1).label, /稳定/);
});

test("刚从归档恢复的固定地址不能凭旧记录置顶，固定地址与普通地址共用主机配额", () => {
  const now = new Date("2026-12-20T00:00:00Z");
  const pin = "https://one.test/pin";
  const other = "https://one.test/other";
  const second = "https://two.test/main";
  const normalizer = createChannelNormalizer({ channels: [
    { id: "news", name: "新闻", group: "央视", pinnedUrls: [pin] },
  ] });
  const pool = createEmptyPool(now);
  for (const url of [pin, other, second]) {
    pool.entries[url] = { ...inspectStreamUrl(url), channelId: "news", state: "active", failStreak: 0,
      lastOkAt: now.toISOString(), ttfbMs: 400 };
  }
  const lines = () => buildPublishedChannels(pool, normalizer, { maxPerHostPerChannel: 1 }, now).channels[0].lines;
  assert.deepEqual(lines().map((line) => line.url), [pin, second]);
  Object.assign(pool.entries[pin], { state: "candidate", lastOkAt: "2026-09-01T00:00:00Z" });
  assert.deepEqual(lines().map((line) => line.url), [other, second]);
  delete pool.entries[other];
  assert.deepEqual(lines().map((line) => line.url), [second, pin]);
  assert.match(lines()[1].label, /待测/);
});

test("仓库里的固定线路都能解析，且同一频道内不重复主机", () => {
  for (const ch of catalog.channels.filter((channel) => channel.pinnedUrls)) {
    const hosts = ch.pinnedUrls.map((url) => inspectStreamUrl(url)?.hostKey);
    assert.ok(hosts.every(Boolean), ch.id);
    assert.equal(new Set(hosts).size, hosts.length, ch.id);
  }
});

test("一次失败也要让出首位，恢复后再置顶，独有的境内线路保底", () => {
  const now = new Date("2026-12-20T12:00:00Z");
  const pin = "http://pin.test/1.m3u8";
  const other = "http://other.test/1.m3u8";
  const normalizer = createChannelNormalizer({ channels: [
    { id: "test", group: "地方", name: "新闻", pinnedUrls: [pin] },
  ] });
  const pool = createEmptyPool(now);
  const active = { channelId: "test", ipVersion: "v4", state: "active", lastOkAt: now.toISOString() };
  pool.entries[pin] = { ...active, url: pin, hostKey: "pin.test", failStreak: 1, okRate: 1, ttfbMs: 10 };
  pool.entries[other] = { ...active, url: other, hostKey: "other.test", failStreak: 0, okRate: 0.1, ttfbMs: 3900 };
  const lines = () => buildPublishedChannels(pool, normalizer, { maxLinesPerChannel: 1 }, now).channels[0].lines;
  assert.equal(lines()[0].url, other);
  pool.entries[pin].failStreak = 0;
  assert.equal(lines()[0].url, pin);
  assert.match(lines()[0].label, /稳定/);
  delete pool.entries[other];
  Object.assign(pool.entries[pin], { state: "quarantine", failStreak: 4, lastOkAt: null });
  assert.equal(lines()[0].url, pin);
  assert.equal(lines()[0].label, "备用");
});

test("固定线路不在上游也纳入检测，到期优先且不重复、不绕过隔离退避或总量限制", () => {
  const now = new Date("2026-12-20T12:00:00Z");
  const pin = "https://pin.test/news.m3u8";
  const channel = { id: "news", name: "新闻", group: "地方", pinnedUrls: [pin] };
  const normalizer = createChannelNormalizer({ channels: [channel] });
  const ordinary = { rawName: "新闻", ...inspectStreamUrl("https://other.test/news.m3u8") };
  const batches = [{ upstreamId: "other", items: [ordinary] }];
  const plan = (pool, maxProbesPerRun) => curator.prepareLiveProbes(pool, batches, {
    normalizer, now, settings: { maxProbesPerRun },
  });
  const first = plan(createEmptyPool(now), 1);
  assert.deepEqual(first.probeBatch.map((item) => item.url), [pin]);
  assert.equal(first.pool.entries[pin].channelId, "news");
  batches[0].items.push({ rawName: "新闻", ...inspectStreamUrl(pin) });
  assert.deepEqual(plan(first.pool, 3).probeBatch.map((item) => item.url), [pin, ordinary.url]);
  Object.assign(first.pool.entries[pin], { state: "quarantine", nextProbeAt: "2026-12-21T00:00:00Z" });
  assert.deepEqual(plan(first.pool, 2).probeBatch.map((item) => item.url), [ordinary.url]);
});

test("只有待测、隔离或刚失败的线路不能凑够发布门槛", () => {
  const now = new Date("2026-12-20T00:00:00Z");
  const normalizer = createChannelNormalizer({ channels: Array.from({ length: 29 }, (_, i) => ({
    id: `pin-${i}`, name: `新闻${i}`, group: "地方", pinnedUrls: [`https://pin.test/${i}`],
  })) });
  const { pool } = curator.prepareLiveProbes(createEmptyPool(now), [], { normalizer, settings: {}, now });
  const available = () => buildPublishedChannels(pool, normalizer, {}, now).channels;
  assert.equal(available().length, 29);
  assert.throws(() => assertPublishSafe(available(), null), /可用频道数过少/);
  for (const entry of Object.values(pool.entries)) {
    Object.assign(entry, { state: "quarantine", failStreak: 3 });
  }
  assert.throws(() => assertPublishSafe(available(), null), /可用频道数过少/);
  for (let i = 0; i < 17; i++) {
    const id = `extra-${i}`;
    pool.channels[id] = { id, group: "地方", name: id };
    const url = `https://local.test/${i}`;
    pool.entries[url] = { ...inspectStreamUrl(url), channelId: id, state: "active", lastOkAt: now.toISOString() };
  }
  assert.doesNotThrow(() => assertPublishSafe(available(), null));
  assert.throws(() => assertPublishSafe(available(), { publishedChannels: 117 }), /断崖下跌/);
  pool.entries["https://local.test/0"].failStreak = 1;
  assert.throws(() => assertPublishSafe(available(), null, { minPublishChannels: 17 }), /可用频道数过少/);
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
