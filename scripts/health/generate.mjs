const DAY_MS = 24 * 60 * 60 * 1000;
const CONFIG_URLS = [
  "https://tv.navs.dpdns.org/sources.json",
  "https://raw.githubusercontent.com/jiji262/tvbox-sources/main/generated/sources.json",
  "https://cdn.jsdelivr.net/gh/jiji262/tvbox-sources@main/generated/sources.json",
];

export function isScheduledDay(now = new Date()) {
  return Math.floor(now.getTime() / DAY_MS) % 2 === 0;
}

// 连续失败达到该轮数才在生成配置里停用线路，避免一次误判让线路消失两天
export const DISABLE_AFTER_FAILURES = 3;

// 每条线路含本轮的连续失败轮数；通过或人工停用为 0。
// 旧 health 没有 failStreak 时，上一份配置里已停用的线路按已达阈值起算，避免上线首轮全部被重新打开。
export function failStreaks({ results, previous, previousHealth }) {
  const before = new Map((previousHealth?.results ?? []).map((row) => [row.id, row.failStreak]));
  const wasDisabled = new Set((previous?.lines ?? []).filter((line) => line.enabled === false).map((line) => line.id));
  return new Map(results.map((result) => {
    if (result.status !== "unavailable") return [result.id, 0];
    const recorded = before.get(result.id);
    const base = Number.isSafeInteger(recorded) && recorded >= 0 ? recorded
      : wasDisabled.has(result.id) ? DISABLE_AFTER_FAILURES : 0;
    return [result.id, base + 1];
  }));
}

export function generateSnapshot({ baseline, results, previous, previousHealth, now = new Date() }) {
  const byId = new Map(results.map((result) => [result.id, result]));
  if (byId.size !== baseline.lines.length || results.length !== baseline.lines.length
    || baseline.lines.some((line) => !byId.has(line.id))) throw new Error("检测结果不完整");
  const streaks = failStreaks({ results, previous, previousHealth });
  const config = structuredClone(baseline);
  config.lines = config.lines.map((line) => checkedLine(line, byId.get(line.id), streaks.get(line.id)));
  const passed = config.lines.filter((line) => line.enabled && byId.get(line.id).status === "available");
  if (!passed.length) throw new Error("全部线路检测失败，保留上一份有效配置");
  const selected = passed.find((line) => line.id === baseline.defaultHomeLineId)
    ?? passed.find((line) => line.id !== "juzi_vod_1080") ?? passed[0];
  config.defaultHomeLineId = selected.id;
  config.configVersion = Math.max(baseline.configVersion, previous?.configVersion ?? 0) + 1;
  if (!Number.isSafeInteger(config.configVersion)) throw new Error("配置版本溢出");
  config.updatedAt = now.toISOString();
  config.configUrls = CONFIG_URLS;
  return config;
}

function checkedLine(line, result, streak) {
  if (!["available", "unavailable", "disabled"].includes(result.status)) throw new Error("未知检测状态");
  const { keepBackupUrls, pinned, ...published } = line;
  const alive = pinned === true || result.status === "available"
    || (result.status === "unavailable" && streak < DISABLE_AFTER_FAILURES);
  const checked = { ...published, enabled: line.enabled !== false && alive };
  // 固定线路以家庭网络实测为准：检测节点在海外，它的结果既不停用线路，也不改地址顺序
  if (pinned !== true && checked.enabled && result.healthyUrls?.length) {
    if (result.healthyUrls.some((url) => !line.baseUrls?.includes(url))) throw new Error("检测结果包含未知接口");
    checked.baseUrls = keepBackupUrls === true
      ? [...new Set([...result.healthyUrls, ...line.baseUrls])]
      : result.healthyUrls;
  }
  return checked;
}
