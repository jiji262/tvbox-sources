import { createHash } from "node:crypto";
import { failStreaks } from "./generate.mjs";

// 生成 generated/health.json 的内容；failStreak 与生成配置共用同一套起算规则
export function makeHealth({ raw, config, results, previous, previousHealth, now }) {
  const before = new Map((previousHealth?.results ?? []).map((row) => [row.id, row]));
  const streaks = failStreaks({ results, previous, previousHealth });
  return {
    schemaVersion: 1, checkedAt: now.toISOString(), configVersion: config.configVersion,
    baselineSha256: createHash("sha256").update(raw).digest("hex"),
    node: process.env.GITHUB_ACTIONS ? "github-actions" : "local",
    available: results.filter((row) => row.status === "available").length,
    total: results.length,
    results: results.map((row) => ({ ...row, failStreak: streaks.get(row.id),
      lastSuccessAt: row.status === "available" ? now.toISOString() : before.get(row.id)?.lastSuccessAt ?? null })),
  };
}
