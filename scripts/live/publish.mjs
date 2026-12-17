import { inspectStreamUrl } from "./parse.mjs";
import { DEFAULT_SETTINGS } from "./pool.mjs";

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * 综合评分（0–100）：近 14 轮可用率（45%）+ 连续稳定度（15%）+ 首字节延迟（25%）+ 拉流速度（15%）。
 * 单次抖动（failStreak === 1）显著降权，确保稳定零故障源排在最前。
 */
export function scoreStreamEntry(entry) {
  const okRate = Number.isFinite(entry.okRate) ? entry.okRate : 0;
  const stabilityScore = okRate * 45;
  const streakScore = (Math.min(entry.successStreak ?? 0, 5) / 5) * 15;

  const ttfb = Number.isFinite(entry.ttfbMs) ? entry.ttfbMs : 2500;
  const latencyScore = Math.max(0, Math.min(1, (4000 - ttfb) / 4000)) * 25;

  const speed = Number.isFinite(entry.speedKbps) ? entry.speedKbps : 200;
  const speedScore = Math.max(0, Math.min(1, speed / 600)) * 15;

  const resBonus = entry.resolutionHint === "4K" || entry.resolutionHint === "8K" ? 4
    : entry.resolutionHint === "1080P" ? 3
    : entry.resolutionHint === "720P" ? 1 : 0;

  const penalty = (entry.failStreak ?? 0) > 0 ? 40 : 0;
  return Number((stabilityScore + streakScore + latencyScore + speedScore + resBonus - penalty).toFixed(2));
}

/** 频道表里人工固定的线路：在家庭网络实测能播，海外探测的成败不影响它们的去留和顺序。 */
function pinnedEntries(channel, pool) {
  return (channel?.pinnedUrls ?? []).flatMap((url) => {
    const info = inspectStreamUrl(url);
    return info ? [{ ...info, ...pool.entries?.[url], pinned: true }] : [];
  });
}

/**
 * 从全量源池生成客户端精选频道列表：
 * - 频道表里的固定线路排在最前，其余名额按评分补足
 * - IPv4 优先排前，IPv6 排在 IPv4 之后（防无 IPv6 家庭开局超时）
 * - 同 Host 多样性轮询打散（每主机每频道最多 maxPerHostPerChannel 条）
 * - 单频道全挂时保留近期曾可用线路兜底
 */
export function buildPublishedChannels(pool, normalizer, rawSettings = {}, now = new Date()) {
  const settings = { ...DEFAULT_SETTINGS, ...rawSettings };
  const nowMs = now.getTime();
  const recentCutoff = nowMs - settings.fallbackRecentOkDays * DAY_MS;

  const byChannel = new Map();
  for (const entry of Object.values(pool.entries ?? {})) {
    let list = byChannel.get(entry.channelId);
    if (!list) {
      list = [];
      byChannel.set(entry.channelId, list);
    }
    list.push(entry);
  }

  const published = [];
  let fallbackChannels = 0;

  for (const [channelId, entries] of byChannel.entries()) {
    const channelMeta = pool.channels?.[channelId] ?? normalizer.byId.get(channelId);
    if (!channelMeta) continue;

    const activeEntries = entries.filter((entry) =>
      entry.state === "active"
      && (entry.failStreak ?? 0) < settings.quarantineAfterFailures
      && entry.lastOkAt != null,
    );

    let chosen;
    let isFallback = false;
    if (activeEntries.length > 0) {
      const v4 = selectDiverseLines(
        activeEntries.filter((e) => e.ipVersion !== "v6"),
        settings.maxLinesPerChannel,
        settings.maxPerHostPerChannel,
      );
      const v6 = selectDiverseLines(
        activeEntries.filter((e) => e.ipVersion === "v6"),
        Math.max(0, settings.maxLinesPerChannel - v4.length),
        settings.maxPerHostPerChannel,
      );
      chosen = [...v4, ...v6].slice(0, settings.maxLinesPerChannel);
    } else {
      // 零可用保底：保留近 7 天内最近可用过的 Top N 条，避免频道消失
      const recent = entries
        .filter((e) => e.lastOkAt && Date.parse(e.lastOkAt) >= recentCutoff)
        .sort((a, b) => Date.parse(b.lastOkAt) - Date.parse(a.lastOkAt));
      chosen = selectDiverseLines(recent, settings.fallbackMaxLines, 1);
      isFallback = chosen.length > 0;
      if (isFallback) fallbackChannels++;
    }

    const pinned = pinnedEntries(normalizer.byId.get(channelId), pool);
    const pinnedUrls = new Set(pinned.map((entry) => entry.url));
    const lines = [...pinned, ...chosen.filter((entry) => !pinnedUrls.has(entry.url))]
      .slice(0, settings.maxLinesPerChannel);
    if (lines.length === 0) continue;

    published.push({
      id: channelMeta.id,
      group: channelMeta.group,
      name: channelMeta.name,
      isFallback,
      lines: lines.map((entry) => ({
        url: entry.url,
        hostKey: entry.hostKey,
        ipVersion: entry.ipVersion,
        score: scoreStreamEntry(entry),
        ttfbMs: entry.ttfbMs,
        okRate: entry.okRate,
        label: buildLineLabel(entry, isFallback),
      })),
    });
  }

  published.sort(normalizer.compareChannels);
  return { channels: published, fallbackChannels };
}

/**
 * 同 Host 多样性筛选：先按评分排序，第 1 轮每个 Host 取最优 1 条，第 2 轮再补第 2 条……
 * 保证同一频道前几条来自不同主机/CDN，避免单一节点故障导致连续切线撞墙。
 */
export function selectDiverseLines(entries, maxLines, maxPerHost) {
  if (maxLines <= 0 || entries.length === 0) return [];
  const scored = [...entries].sort((a, b) => {
    const diff = scoreStreamEntry(b) - scoreStreamEntry(a);
    if (diff !== 0) return diff;
    return (a.ttfbMs ?? 9999) - (b.ttfbMs ?? 9999);
  });

  const byHost = new Map();
  for (const entry of scored) {
    let list = byHost.get(entry.hostKey);
    if (!list) {
      list = [];
      byHost.set(entry.hostKey, list);
    }
    if (list.length < maxPerHost) list.push(entry);
  }

  const picked = [];
  for (let round = 0; round < maxPerHost && picked.length < maxLines; round++) {
    for (const list of byHost.values()) {
      if (round < list.length) {
        picked.push(list[round]);
        if (picked.length >= maxLines) break;
      }
    }
  }
  return picked;
}

export function buildLineLabel(entry, isFallback = false) {
  const parts = [];
  if (entry.resolutionHint) parts.push(entry.resolutionHint);
  if (entry.ipVersion === "v6") parts.push("IPv6");
  if (entry.pinned) {
    parts.push("稳定");
  } else if (isFallback || (entry.failStreak ?? 0) > 0) {
    parts.push("备用");
  } else if (Number.isFinite(entry.ttfbMs) && entry.ttfbMs <= 600) {
    parts.push("极速");
  } else if ((entry.okRate ?? 0) >= 0.8 && (entry.successStreak ?? 0) >= 2) {
    parts.push("稳定");
  }
  return parts.join(" · ");
}

/** 全局安全阀：防止探测机断网或上游大面积故障把线上可用清单清空。 */
export function assertPublishSafe(channels, previousHealth, rawSettings = {}) {
  const settings = { ...DEFAULT_SETTINGS, ...rawSettings };
  if (channels.length < settings.minPublishChannels) {
    throw new Error(`可用频道数过少（${channels.length} < ${settings.minPublishChannels}），拒绝覆盖旧清单`);
  }
  const prevCount = previousHealth?.publishedChannels ?? 0;
  const minByRatio = Math.floor(prevCount * settings.minPublishRatioOfPrevious);
  if (prevCount > 0 && channels.length < minByRatio) {
    throw new Error(`可用频道数断崖下跌（${channels.length} < 上轮 ${prevCount} 的 ${Math.round(settings.minPublishRatioOfPrevious * 100)}%），拒绝覆盖旧清单`);
  }
}

function escapeAttr(value) {
  return String(value ?? "").replace(/["\r\n]/g, "").trim();
}

/** 生成兼容旧版与新版当当TV 客户端的标准 M3U8 清单。 */
export function renderM3u(channels, now = new Date()) {
  const totalLines = channels.reduce((sum, ch) => sum + ch.lines.length, 0);
  const out = [
    "#EXTM3U",
    `#PLAYLIST: DangDangTV Curated Live (${channels.length} channels, ${totalLines} lines)`,
    `#UPDATED-AT: ${now.toISOString()}`,
  ];
  for (const channel of channels) {
    const id = escapeAttr(channel.id);
    const name = escapeAttr(channel.name);
    const group = escapeAttr(channel.group);
    for (const line of channel.lines) {
      const labelAttr = line.label ? ` x-line-label="${escapeAttr(line.label)}"` : "";
      out.push(`#EXTINF:-1 tvg-id="${id}" tvg-name="${name}" group-title="${group}"${labelAttr},${name}`);
      out.push(line.url);
    }
  }
  return out.join("\n") + "\n";
}

/** 生成精简观测报告 generated/live-health.json（不把几千条明细写进 main 仓库）。 */
export function buildLiveHealthReport({ pool, channels, fallbackChannels, mergeStats, probeStats, upstreamStats, now = new Date() }) {
  const stateCounts = { active: 0, candidate: 0, quarantine: 0, archived: 0 };
  for (const entry of Object.values(pool.entries ?? {})) {
    stateCounts[entry.state] = (stateCounts[entry.state] ?? 0) + 1;
  }
  const publishedLines = channels.reduce((sum, ch) => sum + ch.lines.length, 0);
  return {
    schemaVersion: 1,
    checkedAt: now.toISOString(),
    node: process.env.GITHUB_ACTIONS ? "github-actions" : "local",
    totalPoolUrls: Object.keys(pool.entries ?? {}).length,
    stateCounts,
    publishedChannels: channels.length,
    publishedLines,
    fallbackChannels,
    mergeStats,
    probeStats,
    upstreams: upstreamStats,
    channels: channels.map((ch) => ({
      id: ch.id,
      group: ch.group,
      name: ch.name,
      lines: ch.lines.length,
      fallback: ch.isFallback,
      bestTtfbMs: ch.lines[0]?.ttfbMs ?? null,
    })),
  };
}
