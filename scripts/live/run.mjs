#!/usr/bin/env node
// 拉取外部参考直播源 -> 合并入全量池 -> 分层真实流探活 -> 输出精选 generated/live.m3u 与报告。
//
// Usage:
//   node scripts/live/run.mjs [--pool <pool.json>] [--max-probes 900] [--concurrency 24] [--dry-run]

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { safeUrl } from "../health/http.mjs";
import { inspectStreamUrl, parseLivePlaylist } from "./parse.mjs";
import { createChannelNormalizer } from "./normalize.mjs";
import { probeLiveStream } from "./probe.mjs";
import {
  DEFAULT_SETTINGS,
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
} from "./publish.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const repoPath = (...parts) => join(root, ...parts);
const UPSTREAM_TIMEOUT_MS = 20_000;
const UPSTREAM_MAX_BYTES = 4 * 1024 * 1024;

function parseArgs(argv) {
  const options = {
    poolPath: repoPath(".cache/live-pool.json"),
    dryRun: false,
    maxProbes: null,
    concurrency: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--pool" && argv[i + 1]) options.poolPath = resolve(argv[++i]);
    else if (arg === "--max-probes" && argv[i + 1]) options.maxProbes = Number(argv[++i]);
    else if (arg === "--concurrency" && argv[i + 1]) options.concurrency = Number(argv[++i]);
    else if (arg === "--dry-run") options.dryRun = true;
  }
  return options;
}

async function fetchText(url) {
  safeUrl(url);
  const response = await fetch(url, {
    headers: { "User-Agent": "DangDangTV-LiveCurator/1", Accept: "text/plain,*/*;q=0.5" },
    redirect: "follow",
    signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.length > UPSTREAM_MAX_BYTES) throw new Error("upstream_too_large");
  return buffer.toString("utf8");
}

async function fetchAllUpstreams(upstreams) {
  const batches = [];
  const stats = [];

  for (const upstream of upstreams) {
    if (upstream.enabled === false) {
      stats.push({ id: upstream.id, status: "disabled", urls: 0 });
      continue;
    }
    let loaded = false;
    let lastError = "no_urls";
    for (const url of upstream.urls ?? []) {
      try {
        const raw = await fetchText(url);
        const items = parseLivePlaylist(raw);
        if (items.length === 0) throw new Error("empty_upstream");
        batches.push({ upstreamId: upstream.id, items });
        stats.push({ id: upstream.id, status: "ok", urls: items.length });
        console.log(`[upstream] ${upstream.id}: ${items.length} entries`);
        loaded = true;
        break;
      } catch (error) {
        lastError = error?.message ?? "fetch_failed";
      }
    }
    if (!loaded) {
      console.warn(`[upstream] ${upstream.id} failed: ${lastError}`);
      stats.push({ id: upstream.id, status: "failed", error: lastError, urls: 0 });
    }
  }

  return { batches, stats };
}

function optionalJson(filePath) {
  if (!existsSync(filePath)) return null;
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function atomicWriteText(filePath, text) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}`;
  writeFileSync(tmp, text, { mode: 0o644 });
  renameSync(tmp, filePath);
}

function writeSummary(report) {
  const cctv1 = report.channels.find((c) => c.id === "cctv1");
  const lines = [
    "## 电视直播源清洗报告",
    "",
    `- 全量源池：**${report.totalPoolUrls}** 条（active: ${report.stateCounts.active} / candidate: ${report.stateCounts.candidate} / quarantine: ${report.stateCounts.quarantine} / archived: ${report.stateCounts.archived}）`,
    `- 本轮探测：**${report.probeStats.probed}** 条（通过 ${report.probeStats.passed}，失败 ${report.probeStats.failed}，复活 ${report.probeStats.revived}，归档 ${report.probeStats.archived}）`,
    `- 精选下发：**${report.publishedChannels}** 个频道 / **${report.publishedLines}** 条线路（兜底频道 ${report.fallbackChannels}）`,
    ...(cctv1 ? [`- CCTV-1 当前下发：**${cctv1.lines}** 条线路，最快首字节 ${cctv1.bestTtfbMs ?? "-"} ms`] : []),
    "",
    "| 上游源 | 状态 | 采集条数 |",
    "| --- | --- | --- |",
    ...report.upstreams.map((u) => `| ${u.id} | ${u.status} | ${u.urls} |`),
    "",
  ];
  const md = lines.join("\n");
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, md);
  console.log(
    `[live] pool=${report.totalPoolUrls} (active=${report.stateCounts.active}, quarantine=${report.stateCounts.quarantine}) `
    + `probed=${report.probeStats.probed} ok=${report.probeStats.passed} revived=${report.probeStats.revived} `
    + `published=${report.publishedChannels}ch/${report.publishedLines}lines`,
  );
}

/** 固定线路也参加探测。先从到期项里给它们留名额，仍受整轮预算和隔离退避约束。 */
export function prepareLiveProbes(existingPool, batches, { normalizer, settings, now }) {
  const items = [];
  for (const channel of normalizer.byId.values()) {
    for (const url of channel.pinnedUrls) {
      const info = inspectStreamUrl(url);
      if (info) items.push({ ...info, rawName: channel.name, rawGroup: channel.group });
    }
  }
  const sources = [...batches, { upstreamId: "pinned", items }];
  const { pool, stats } = mergeUpstreams(existingPool, sources, normalizer, now);
  const pins = Object.fromEntries(items.map(({ url }) => [url, pool.entries[url]]).filter(([, entry]) => entry));
  const due = selectProbeBatch({ entries: pins }, settings, now);
  const regular = selectProbeBatch(pool, settings, now);
  const limit = settings.maxProbesPerRun ?? DEFAULT_SETTINGS.maxProbesPerRun;
  const probeBatch = [...new Set([...due, ...regular])].slice(0, limit);
  return { pool, stats, probeBatch };
}

function readLiveConfig(cli) {
  const upstreamsConfig = JSON.parse(readFileSync(repoPath("live/upstreams.json"), "utf8"));
  const channelsCatalog = JSON.parse(readFileSync(repoPath("live/channels.json"), "utf8"));
  const settings = {
    ...DEFAULT_SETTINGS,
    ...(upstreamsConfig.settings ?? {}),
    ...(Number.isFinite(cli.maxProbes) && cli.maxProbes > 0 ? { maxProbesPerRun: cli.maxProbes } : {}),
    ...(Number.isFinite(cli.concurrency) && cli.concurrency > 0 ? { concurrency: cli.concurrency } : {}),
  };

  return { settings, normalizer: createChannelNormalizer(channelsCatalog), upstreams: upstreamsConfig.upstreams ?? [] };
}

async function main() {
  const cli = parseArgs(process.argv.slice(2));
  const { settings, normalizer, upstreams } = readLiveConfig(cli);
  const now = new Date();
  const existingPool = optionalJson(cli.poolPath) ?? createEmptyPool(now);
  const previousHealth = optionalJson(repoPath("generated/live-health.json"));

  const { batches, stats: upstreamStats } = await fetchAllUpstreams(upstreams);
  if (batches.length === 0 && Object.keys(existingPool.entries ?? {}).length === 0) {
    throw new Error("所有外部参考直播源拉取失败且无历史源池");
  }

  const { pool, stats: mergeStats, probeBatch } = prepareLiveProbes(existingPool, batches, { normalizer, settings, now });
  console.log(`[live] merged total=${Object.keys(pool.entries).length} (+${mergeStats.added}), probing ${probeBatch.length} due URLs...`);

  const results = await runProbes(
    probeBatch,
    (entry) => probeLiveStream(entry.url, {
      timeoutMs: settings.probeTimeoutMs,
      totalTimeoutMs: settings.totalUrlTimeoutMs,
    }),
    settings,
  );

  const probeStats = applyProbeResults(pool, results, settings, now);
  const { channels, fallbackChannels } = buildPublishedChannels(pool, normalizer, settings, now);
  const report = buildLiveHealthReport({
    pool, channels, fallbackChannels, mergeStats, probeStats, upstreamStats, now,
  });

  if (!cli.dryRun) {
    // 无论发布安全阀是否触发，先保存更新后的源池状态以便下轮继续收敛
    atomicWriteText(cli.poolPath, JSON.stringify(pool) + "\n");
  }

  assertPublishSafe(channels, previousHealth, settings);
  const m3u = renderM3u(channels, now);
  const m3uPath = repoPath("generated/live.m3u");
  const prevM3u = existsSync(m3uPath) ? readFileSync(m3uPath, "utf8") : "";
  const stripMeta = (text) => text.replace(/^#UPDATED-AT:.*\n/m, "");
  const m3uChanged = stripMeta(m3u) !== stripMeta(prevM3u);

  if (!cli.dryRun) {
    if (m3uChanged) atomicWriteText(m3uPath, m3u);
    atomicWriteText(repoPath("generated/live-health.json"), JSON.stringify(report, null, 2) + "\n");
  }
  writeSummary(report);
}

if (resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`[live] failed: ${error?.message ?? error}`);
    process.exitCode = 1;
  });
}
