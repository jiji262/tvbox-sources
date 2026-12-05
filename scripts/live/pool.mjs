const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const HISTORY_LIMIT = 14;

export const DEFAULT_SETTINGS = {
  maxLinesPerChannel: 10,
  maxPerHostPerChannel: 2,
  activeTargetPerChannel: 6,
  quarantineAfterFailures: 2,
  activeRefreshHours: 6,
  candidateRefreshHours: 12,
  quarantineBaseHours: 12,
  quarantineMaxHours: 72,
  archiveAfterFailDays: 30,
  archiveAfterMissingDays: 14,
  fallbackRecentOkDays: 7,
  fallbackMaxLines: 2,
  minPublishChannels: 15,
  minPublishRatioOfPrevious: 0.4,
  maxProbesPerRun: 900,
  concurrency: 24,
  perHostConcurrency: 2,
  hostCircuitThreshold: 4,
  probeTimeoutMs: 5000,
  totalUrlTimeoutMs: 9000,
};

export function createEmptyPool(now = new Date()) {
  return {
    schemaVersion: 1,
    updatedAt: now.toISOString(),
    channels: {},
    entries: {},
  };
}

/**
 * 将多份上游拉取的条目合并到全量源池。
 * 已有 URL 绝不因上游暂时移除而被删除；归档源若重新出现在上游中会自动复活为 candidate。
 */
export function mergeUpstreams(pool, upstreamBatches, normalizer, now = new Date()) {
  const nowIso = now.toISOString();
  const next = {
    schemaVersion: 1,
    updatedAt: nowIso,
    channels: { ...(pool?.channels ?? {}) },
    entries: Object.fromEntries(
      Object.entries(pool?.entries ?? {}).map(([url, entry]) => [url, { ...entry, origins: [...(entry.origins ?? [])], history: [...(entry.history ?? [])] }]),
    ),
  };

  let added = 0;
  let updated = 0;
  let resurrectedFromArchive = 0;

  for (const { upstreamId, items } of upstreamBatches) {
    for (const item of items) {
      const channel = normalizer.resolve(item.rawName, item.rawGroup);
      if (!channel) continue;
      next.channels[channel.id] = { id: channel.id, group: channel.group, name: channel.name };

      const existing = next.entries[item.url];
      if (!existing) {
        next.entries[item.url] = {
          url: item.url,
          channelId: channel.id,
          hostKey: item.hostKey,
          ipVersion: item.ipVersion,
          origins: [upstreamId],
          resolutionHint: item.resolutionHint || "",
          state: "candidate",
          failStreak: 0,
          successStreak: 0,
          history: [],
          okRate: 0,
          ttfbMs: null,
          speedKbps: null,
          protocol: "",
          firstSeenAt: nowIso,
          lastSeenAt: nowIso,
          lastProbedAt: null,
          lastOkAt: null,
          nextProbeAt: nowIso,
          lastError: null,
        };
        added++;
      } else {
        existing.channelId = channel.id;
        existing.hostKey = item.hostKey;
        existing.ipVersion = item.ipVersion;
        existing.lastSeenAt = nowIso;
        if (!existing.origins.includes(upstreamId)) existing.origins.push(upstreamId);
        existing.resolutionHint = pickBetterResolution(existing.resolutionHint, item.resolutionHint);
        if (existing.state === "archived") {
          existing.state = "candidate";
          existing.failStreak = 0;
          existing.nextProbeAt = nowIso;
          resurrectedFromArchive++;
        }
        updated++;
      }
    }
  }

  return { pool: next, stats: { added, updated, resurrectedFromArchive } };
}

function pickBetterResolution(a, b) {
  const rank = { "": 0, "480P": 1, "540P": 2, "576P": 3, "720P": 4, "1080P": 5, "4K": 6, "8K": 7 };
  return (rank[b] ?? 0) > (rank[a] ?? 0) ? b : (a ?? "");
}

/**
 * 分层选择本轮到期探测的 URL，并按 Host 交错排序以避免集中打爆同一主机。
 * 优先级：活跃源不足频道的到期项 > 活跃源保鲜 > 候选源 > 失效观察池复活复检。
 */
export function selectProbeBatch(pool, rawSettings = {}, now = new Date()) {
  const settings = { ...DEFAULT_SETTINGS, ...rawSettings };
  const nowMs = now.getTime();
  const activeCountByChannel = new Map();
  for (const entry of Object.values(pool.entries)) {
    if (entry.state === "active" && entry.failStreak === 0) {
      activeCountByChannel.set(entry.channelId, (activeCountByChannel.get(entry.channelId) ?? 0) + 1);
    }
  }

  const buckets = [[], [], [], []];
  for (const entry of Object.values(pool.entries)) {
    if (entry.state === "archived") continue;
    const dueMs = entry.nextProbeAt ? Date.parse(entry.nextProbeAt) : 0;
    if (Number.isFinite(dueMs) && dueMs > nowMs) continue;

    const channelActives = activeCountByChannel.get(entry.channelId) ?? 0;
    const needy = channelActives < settings.activeTargetPerChannel;

    if (entry.state === "active") {
      buckets[needy ? 0 : 1].push(entry);
    } else if (entry.state === "candidate") {
      buckets[needy ? 0 : 2].push(entry);
    } else {
      // quarantine 复活复检：缺源频道优先，其次按过期时间最早优先
      buckets[3].push(entry);
    }
  }

  const sortBucket = (list) => list.sort((a, b) => {
    const na = (activeCountByChannel.get(a.channelId) ?? 0) - (activeCountByChannel.get(b.channelId) ?? 0);
    if (na !== 0) return na;
    if (a.ipVersion !== b.ipVersion) return a.ipVersion === "v4" ? -1 : 1;
    const ta = a.nextProbeAt ? Date.parse(a.nextProbeAt) : 0;
    const tb = b.nextProbeAt ? Date.parse(b.nextProbeAt) : 0;
    return ta - tb;
  });

  const selected = [];
  for (const bucket of buckets) {
    if (selected.length >= settings.maxProbesPerRun) break;
    sortBucket(bucket);
    // 先按频道轮询确保各台均衡获得探测配额，再在截取后的批次内按 Host 打散避免打爆单主机
    const channelBalanced = interleaveByKey(bucket, (entry) => entry.channelId);
    const remaining = settings.maxProbesPerRun - selected.length;
    const sliced = channelBalanced.slice(0, remaining);
    selected.push(...interleaveByHost(sliced));
  }
  return selected;
}

/** 按 hostKey 轮询打散，确保同一主机的多条 URL 不会连续扎堆发包。 */
export function interleaveByHost(entries) {
  return interleaveByKey(entries, (entry) => entry.hostKey);
}

function interleaveByKey(entries, keyFn) {
  const grouped = new Map();
  for (const entry of entries) {
    const key = keyFn(entry);
    let list = grouped.get(key);
    if (!list) {
      list = [];
      grouped.set(key, list);
    }
    list.push(entry);
  }
  const result = [];
  let round = 0;
  let remaining = entries.length;
  while (remaining > 0) {
    for (const list of grouped.values()) {
      if (round < list.length) {
        result.push(list[round]);
        remaining--;
      }
    }
    round++;
  }
  return result;
}

/**
 * 并发执行探测：受全局并发上限 + 单 Host 并发上限 + Host 连续网络错误熔断保护。
 */
export async function runProbes(batch, probeFn, rawSettings = {}) {
  const settings = { ...DEFAULT_SETTINGS, ...rawSettings };
  const results = new Map();
  const hostInFlight = new Map();
  const hostErrorStreak = new Map();
  const hostTripped = new Set();

  const queue = [...batch];
  let inFlight = 0;

  return new Promise((resolve) => {
    if (queue.length === 0) return resolve(results);

    const pump = () => {
      if (queue.length === 0 && inFlight === 0) {
        return resolve(results);
      }

      while (inFlight < settings.concurrency && queue.length > 0) {
        // 挑一个未触发单 Host 并发上限的条目（熔断 Host 立即短路不占并发槽）
        const idx = queue.findIndex((entry) =>
          hostTripped.has(entry.hostKey)
          || (hostInFlight.get(entry.hostKey) ?? 0) < settings.perHostConcurrency,
        );
        if (idx < 0) break;

        const [entry] = queue.splice(idx, 1);
        if (hostTripped.has(entry.hostKey)) {
          results.set(entry.url, {
            ok: false,
            stage: "circuit",
            code: "host_circuit_open",
            hostError: true,
            elapsedMs: 0,
          });
          continue;
        }

        inFlight++;
        hostInFlight.set(entry.hostKey, (hostInFlight.get(entry.hostKey) ?? 0) + 1);

        Promise.resolve()
          .then(() => probeFn(entry))
          .catch((error) => ({
            ok: false,
            stage: "request",
            code: error?.code ?? "probe_exception",
            hostError: false,
            elapsedMs: 0,
          }))
          .then((result) => {
            results.set(entry.url, result);
            if (result.ok) {
              hostErrorStreak.set(entry.hostKey, 0);
            } else if (result.hostError) {
              const streak = (hostErrorStreak.get(entry.hostKey) ?? 0) + 1;
              hostErrorStreak.set(entry.hostKey, streak);
              if (streak >= settings.hostCircuitThreshold) {
                hostTripped.add(entry.hostKey);
              }
            } else {
              // 404/403/空列表等属于单频道错误，不触发整个 Host 熔断
              hostErrorStreak.set(entry.hostKey, 0);
            }
          })
          .finally(() => {
            inFlight--;
            const count = (hostInFlight.get(entry.hostKey) ?? 1) - 1;
            if (count <= 0) hostInFlight.delete(entry.hostKey);
            else hostInFlight.set(entry.hostKey, count);
            pump();
          });
      }

      if (queue.length === 0 && inFlight === 0) {
        resolve(results);
      }
    };

    pump();
  });
}

/**
 * 将本轮探测结果写回全量源池状态机：
 * - 通过：清零 failStreak；若来自 quarantine/archived 立即复活！
 * - 失败：active 连续失败达阈值进入 quarantine；quarantine 按指数退避（12h->24h->48h->72h）复检。
 * - 清理：仅当连续失败超 30 天且上游已移除超 14 天才归档停止探测。
 */
export function applyProbeResults(pool, resultsMap, rawSettings = {}, now = new Date()) {
  const settings = { ...DEFAULT_SETTINGS, ...rawSettings };
  const nowMs = now.getTime();
  const nowIso = now.toISOString();

  let probed = 0;
  let passed = 0;
  let failed = 0;
  let revived = 0;
  let quarantined = 0;
  let archived = 0;

  for (const [url, result] of resultsMap.entries()) {
    const entry = pool.entries[url];
    if (!entry) continue;
    probed++;
    entry.lastProbedAt = nowIso;

    const history = [...(entry.history ?? []), result.ok ? 1 : 0].slice(-HISTORY_LIMIT);
    entry.history = history;
    entry.okRate = Number((history.reduce((s, v) => s + v, 0) / history.length).toFixed(3));

    if (result.ok) {
      passed++;
      const wasDormant = entry.state === "quarantine" || entry.state === "archived";
      entry.failStreak = 0;
      entry.successStreak = (entry.successStreak ?? 0) + 1;
      entry.lastOkAt = nowIso;
      entry.lastError = null;
      entry.protocol = result.protocol ?? entry.protocol ?? "";
      if (result.finalIpVersion === "v6") entry.ipVersion = "v6";
      entry.ttfbMs = ewma(entry.ttfbMs, result.ttfbMs);
      entry.speedKbps = ewma(entry.speedKbps, result.speedKbps);
      entry.state = "active";
      entry.nextProbeAt = new Date(nowMs + settings.activeRefreshHours * HOUR_MS).toISOString();
      if (wasDormant) revived++;
    } else {
      failed++;
      const prevState = entry.state;
      entry.successStreak = 0;
      entry.failStreak = (entry.failStreak ?? 0) + 1;
      entry.lastError = result.code ?? "unknown";

      if (prevState === "active") {
        if (entry.failStreak >= settings.quarantineAfterFailures) {
          entry.state = "quarantine";
          quarantined++;
          entry.nextProbeAt = new Date(nowMs + backoffHours(entry.failStreak, settings) * HOUR_MS).toISOString();
        } else {
          // 单次抖动先降权保活，下一轮继续复检
          entry.nextProbeAt = new Date(nowMs + settings.activeRefreshHours * HOUR_MS).toISOString();
        }
      } else if (prevState === "candidate") {
        if (entry.failStreak >= settings.quarantineAfterFailures) {
          entry.state = "quarantine";
          quarantined++;
          entry.nextProbeAt = new Date(nowMs + backoffHours(entry.failStreak, settings) * HOUR_MS).toISOString();
        } else {
          entry.nextProbeAt = new Date(nowMs + settings.candidateRefreshHours * HOUR_MS).toISOString();
        }
      } else {
        entry.state = "quarantine";
        entry.nextProbeAt = new Date(nowMs + backoffHours(entry.failStreak, settings) * HOUR_MS).toISOString();
      }
    }
  }

  // 归档检查：长期彻底死亡且所有上游都不再收录的 URL 停止继续探测
  const archiveFailCutoff = nowMs - settings.archiveAfterFailDays * DAY_MS;
  const archiveMissingCutoff = nowMs - settings.archiveAfterMissingDays * DAY_MS;
  for (const entry of Object.values(pool.entries)) {
    if (entry.state !== "quarantine") continue;
    const referenceOk = Date.parse(entry.lastOkAt ?? entry.firstSeenAt ?? nowIso);
    const lastSeen = Date.parse(entry.lastSeenAt ?? nowIso);
    if (referenceOk < archiveFailCutoff && lastSeen < archiveMissingCutoff) {
      entry.state = "archived";
      entry.nextProbeAt = null;
      archived++;
    }
  }

  pool.updatedAt = nowIso;
  return { probed, passed, failed, revived, quarantined, archived };
}

function backoffHours(failStreak, settings) {
  const exp = Math.max(0, failStreak - settings.quarantineAfterFailures);
  return Math.min(settings.quarantineMaxHours, settings.quarantineBaseHours * (2 ** exp));
}

function ewma(prev, next) {
  if (!Number.isFinite(next)) return prev ?? null;
  if (!Number.isFinite(prev) || prev === null) return Math.round(next);
  return Math.round(prev * 0.6 + next * 0.4);
}
