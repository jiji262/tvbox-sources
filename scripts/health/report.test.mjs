import assert from "node:assert/strict";
import test from "node:test";
import { makeHealth } from "./report.mjs";

const now = new Date("2026-12-01T01:17:00Z");
const results = [
  { id: "ok", status: "available" },
  { id: "bad", status: "unavailable" },
  { id: "new", status: "unavailable" },
  { id: "off", status: "disabled" },
];
const previousHealth = { results: [
  { id: "ok", failStreak: 2, lastSuccessAt: "2026-11-01T00:00:00.000Z" },
  { id: "bad", failStreak: 1, lastSuccessAt: "2026-11-02T00:00:00.000Z" },
  { id: "off", failStreak: 4 },
] };

function report(extra = {}) {
  return makeHealth({ raw: "{}", config: { configVersion: 101 }, results, previous: undefined, previousHealth, now, ...extra });
}

test("健康报告写出 failStreak：通过和人工停用为 0，失败在上一轮基础上加 1", () => {
  const rows = report().results;
  assert.deepEqual(rows.map((row) => row.failStreak), [0, 2, 1, 0]);
});

test("失败线路无历史 failStreak 时按上一份配置的停用状态起算", () => {
  const previous = { lines: [{ id: "new", enabled: false }] };
  assert.equal(report({ previous }).results[2].failStreak, 4);
});

test("lastSuccessAt 语义不变：通过写当前时间，其余沿用上一份或为 null", () => {
  const rows = report().results;
  assert.equal(rows[0].lastSuccessAt, "2026-12-01T01:17:00.000Z");
  assert.equal(rows[1].lastSuccessAt, "2026-11-02T00:00:00.000Z");
  assert.equal(rows[2].lastSuccessAt, null);
  assert.equal(rows[3].lastSuccessAt, null);
});

test("汇总字段保持原样", () => {
  const value = report();
  assert.equal(value.available, 1);
  assert.equal(value.total, 4);
  assert.equal(value.configVersion, 101);
  assert.equal(value.checkedAt, "2026-12-01T01:17:00.000Z");
  assert.equal(value.baselineSha256, "44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a");
});
