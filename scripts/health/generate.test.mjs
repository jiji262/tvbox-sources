import assert from "node:assert/strict";
import test from "node:test";
import { DISABLE_AFTER_FAILURES, generateSnapshot, isScheduledDay } from "./generate.mjs";

const baseline = {
  schemaVersion: 1, configVersion: 100, defaultHomeLineId: "juzi_a",
  lines: [
    { id: "juzi_a", name: "JZ·A", protocol: "juzi-native" },
    { id: "public", name: "公共", baseUrls: ["https://bad.test/", "https://good.test/"] },
    { id: "disabled", name: "手动停用", enabled: false, baseUrls: ["https://off.test/"] },
  ],
};
const now = new Date("2026-11-16T01:17:00Z");
const results = [
  { id: "juzi_a", status: "unavailable", stage: "media" },
  { id: "public", status: "available", stage: "media", healthyUrls: ["https://good.test/"] },
  { id: "disabled", status: "disabled" },
];

test("基准不被修改，首次失败 JZ 暂不停用，默认源和备用地址指向可用产物", () => {
  const before = JSON.stringify(baseline);
  const output = generateSnapshot({ baseline, results, now });
  assert.equal(JSON.stringify(baseline), before);
  assert.equal(output.lines[0].enabled, true, "首次失败不停用，需连续失败达到阈值");
  assert.equal(output.lines[1].enabled, true);
  assert.deepEqual(output.lines[1].baseUrls, ["https://good.test/"]);
  assert.equal(output.lines[2].enabled, false);
  assert.equal(output.defaultHomeLineId, "public");
  assert.equal(output.configVersion, 101);
  assert.equal(output.updatedAt, "2026-11-16T01:17:00.000Z");
  assert.ok(output.configUrls.slice(1).every((url) => url.includes("/generated/sources.json")));
});

test("下一次从基准重检，可恢复之前失败的源，不能恢复手动停用项", () => {
  const previous = generateSnapshot({ baseline, results, now });
  const recovered = results.map((r) => ({ ...r, status: "available" }));
  const output = generateSnapshot({ baseline, results: recovered, previous, now });
  assert.equal(output.lines[0].enabled, true);
  assert.equal(output.lines[2].enabled, false);
  assert.equal(output.defaultHomeLineId, "juzi_a");
  assert.equal(output.configVersion, 102);
});

test("整轮失败、缺少结果、重复结果和未知结果均不发布", () => {
  for (const rows of [
    results.map((r) => ({ ...r, status: "unavailable" })),
    results.slice(0, 2), [...results, results[0]],
    [...results, { id: "unexpected", status: "available" }],
  ]) assert.throws(() => generateSnapshot({ baseline, results: rows, now }));
});

test("版本始终高于基准及上一份产物，保持元数据和条目身份", () => {
  const output = generateSnapshot({ baseline, results, previous: { configVersion: 200 }, now });
  assert.equal(output.configVersion, 201);
  assert.deepEqual(output.lines.map((line) => line.id), ["juzi_a", "public", "disabled"]);
  assert.equal(output.schemaVersion, 1);
});

test("隔天按连续 UTC 日期计算，跨月底仍相隔48小时", () => {
  const dates = ["2026-11-29", "2026-11-30", "2026-12-01", "2026-12-02"];
  const selected = dates.filter((date) => isScheduledDay(new Date(date)));
  assert.equal(selected.length, 2);
  assert.equal(Date.parse(selected[1]) - Date.parse(selected[0]), 48 * 3600 * 1000);
});

const failing = (id) => ({ id, status: "unavailable", stage: "media" });
const passing = (id, extra = {}) => ({ id, status: "available", stage: "media", ...extra });
const health = (rows) => ({ results: rows.map(([id, failStreak]) => ({ id, ...(failStreak === undefined ? {} : { failStreak }) })) });
const twoLines = {
  schemaVersion: 1, configVersion: 100, defaultHomeLineId: "a",
  lines: [
    { id: "a", name: "A", baseUrls: ["https://a1.test/", "https://a2.test/"] },
    { id: "b", name: "B", baseUrls: ["https://b.test/"] },
  ],
};
const run = (rows, previousHealth, previous) =>
  generateSnapshot({ baseline: twoLines, results: rows, previousHealth, previous, now });

test("保留备用地址的线路把本轮通过的端点排在首位，并继续向电视提供其余端点", () => {
  const config = structuredClone(twoLines);
  const line = config.lines[0];
  line.keepBackupUrls = true;
  for (const first of line.baseUrls) {
    const rows = [passing("a", { healthyUrls: [first] }), passing("b")];
    const output = generateSnapshot({ baseline: config, results: rows, now });
    assert.deepEqual(output.lines[0].baseUrls, [first, ...line.baseUrls.filter(url => url !== first)]);
    assert.equal("keepBackupUrls" in output.lines[0], false);
  }
});

test("固定线路：检测失败不停用，通过也不改地址顺序，标记不进产物", () => {
  const config = structuredClone(twoLines);
  config.lines[0].pinned = true;
  const { baseUrls } = config.lines[0];
  for (const row of [failing("a"), passing("a", { healthyUrls: [baseUrls[1]] })]) {
    const output = generateSnapshot({ baseline: config, results: [row, passing("b")],
      previousHealth: health([["a", 9], ["b", 0]]), now });
    assert.equal(output.lines[0].enabled, true, row.status);
    assert.deepEqual(output.lines[0].baseUrls, baseUrls, row.status);
    assert.equal("pinned" in output.lines[0], false);
  }
});

test("固定线路仍服从人工停用，检测没通过时不会成为默认首页", () => {
  const config = structuredClone(twoLines);
  config.lines[0].pinned = true;
  const output = generateSnapshot({ baseline: config, results: [failing("a"), passing("b")], now });
  assert.equal(output.defaultHomeLineId, "b");
  config.lines[0].enabled = false;
  const manual = generateSnapshot({ baseline: config, results: [{ id: "a", status: "disabled" }, passing("b")], now });
  assert.equal(manual.lines[0].enabled, false);
});

test("阈值常量为连续 3 轮", () => {
  assert.equal(DISABLE_AFTER_FAILURES, 3);
});

test("种子规则：旧 health 无 failStreak 时，上一份配置已停用的线路按已达阈值起算", () => {
  const previous = { configVersion: 1, lines: [{ id: "a", enabled: false }, { id: "b", enabled: true }] };
  const output = run([failing("a"), passing("b")], health([["a"], ["b"]]), previous);
  assert.equal(output.lines[0].enabled, false, "已停用线路本轮再失败仍保持停用");
  const recovered = run([passing("a"), passing("b")], health([["a"], ["b"]]), previous);
  assert.equal(recovered.lines[0].enabled, true, "通过则重新启用");
});

test("种子规则：上一份配置里仍启用或没有这条线路时从 0 起算", () => {
  const previous = { configVersion: 1, lines: [{ id: "a", enabled: true }] };
  for (const [prev, prevHealth] of [[previous, health([["a"]])], [undefined, undefined], [previous, health([])]]) {
    const output = run([failing("a"), passing("b")], prevHealth, prev);
    assert.equal(output.lines[0].enabled, true);
  }
});

test("连续失败 1、2 轮保持启用并使用完整地址，第 3 轮才停用", () => {
  for (const streak of [0, 1]) {
    const output = run([failing("a"), passing("b")], health([["a", streak], ["b", 0]]));
    assert.equal(output.lines[0].enabled, true, `上一轮 ${streak}`);
    assert.deepEqual(output.lines[0].baseUrls, ["https://a1.test/", "https://a2.test/"]);
  }
  const disabled = run([failing("a"), passing("b")], health([["a", 2], ["b", 0]]));
  assert.equal(disabled.lines[0].enabled, false);
  const still = run([failing("a"), passing("b")], health([["a", 7], ["b", 0]]));
  assert.equal(still.lines[0].enabled, false);
});

test("通过后恢复启用并收窄到健康地址，人工停用始终停用", () => {
  const rows = [passing("a", { healthyUrls: ["https://a2.test/"] }), passing("b")];
  const output = run(rows, health([["a", 5], ["b", 0]]));
  assert.equal(output.lines[0].enabled, true);
  assert.deepEqual(output.lines[0].baseUrls, ["https://a2.test/"]);
  const manual = generateSnapshot({ baseline, results, previousHealth: health([["disabled", 9]]), now });
  assert.equal(manual.lines[2].enabled, false);
});

test("默认线路只在本轮通过时沿用，否则选第一条通过的线路", () => {
  const kept = run([passing("a"), passing("b")], health([["a", 0], ["b", 0]]));
  assert.equal(kept.defaultHomeLineId, "a");
  const switched = run([failing("a"), passing("b")], health([["a", 0], ["b", 0]]));
  assert.equal(switched.lines[0].enabled, true, "a 仍启用但本轮没通过");
  assert.equal(switched.defaultHomeLineId, "b");
});

test("没有任何线路本轮通过时抛错，即使各线路尚未达到停用阈值", () => {
  assert.throws(() => run([failing("a"), failing("b")], health([["a", 0], ["b", 0]])), /全部线路检测失败/);
});

test("基准里的 drama 与 features 原样带入生成配置", () => {
  const extra = {
    drama: { subo: { enabled: true, baseUrls: ["https://subocaiji.com/api.php/provide/vod/"], humanCategoryIds: [38, 40], comicCategoryIds: [45] } },
    features: { shortDrama: { enabled: true, minVersionCode: 10315, message: "请更新后使用短剧" } },
  };
  const output = generateSnapshot({ baseline: { ...twoLines, ...extra }, results: [passing("a"), passing("b")], now });
  assert.deepEqual(output.drama, extra.drama);
  assert.deepEqual(output.features, extra.features);
});
