import assert from "node:assert/strict";
import test from "node:test";
import { generateSnapshot } from "./generate.mjs";
import { makeHealth } from "./report.mjs";
import { collectResults } from "./runner.mjs";
import { ProbeError } from "./http.mjs";
import { checkSources } from "./run.mjs";

const z = { id: "juzi_bytedance", name: "改名后的线路", protocol: "juzi-native" };
const jz = { id: "juzi_shvip", name: "JZ·VIP蓝光", protocol: "juzi-native" };
const passing = { id: "home", status: "available" };
const now = new Date("2026-12-23T14:00:00Z");

function publish(rows, history) {
  const lines = [...rows.map(({ id, protocol }) => ({ id, protocol })), { id: "home" }];
  const baseline = { lines, defaultHomeLineId: "home", configVersion: 100 };
  const input = { baseline, now, results: [...rows, passing], ...history };
  const config = generateSnapshot(input);
  const health = makeHealth({ ...input, raw: JSON.stringify(baseline), config });
  return { previous: config, previousHealth: health };
}

test("华谊不继承旧 JZ 目录的无样本误判，真实失败仍连续三次停用", () => {
  const results = [z, jz].map(line => ({ ...line, status: "unavailable", code: "no_channel_sample", failStreak: 2 }));
  const failed = [z, jz].map(line => ({ ...line, status: "unavailable", stage: "media", code: "invalid_video_data" }));
  let round = publish(failed, { previousHealth: { results } });
  assert.deepEqual(round.previousHealth.results.map(r => r.failStreak), [1, 3, 0]);
  assert.deepEqual(round.previous.lines.map(l => l.enabled), [true, false, true]);
  round = publish(failed, round);
  assert.equal(round.previous.lines[0].enabled, true);
  round = publish(failed, round);
  assert.equal(round.previous.lines[0].enabled, false);
  round = publish([{ ...z, status: "available" }, failed[1]], round);
  assert.equal(round.previous.lines[0].enabled, true);
  assert.equal(round.previousHealth.results[0].failStreak, 0);
});

test("华谊无样本时保留既有启停、真实失败计数和成功时间，不冒充通过", () => {
  const y = { ...z, id: "juzi_Dong" };
  const rows = [z, y].map(line => ({ ...line, status: "unchecked", stage: "details", code: "no_channel_sample" }));
  const lastSuccessAt = "2026-12-21T01:17:00Z";
  const history = {
    previous: { lines: [{ ...z, enabled: true }, { ...y, enabled: false }] },
    previousHealth: { results: [{ ...z, status: "unavailable", failStreak: 2, lastSuccessAt },
      { ...y, status: "unavailable", failStreak: 3 }] },
  };
  const first = publish(rows, history);
  const next = publish(rows, first);
  assert.deepEqual(next.previous.lines.map(l => l.enabled), [true, false, true]);
  assert.deepEqual(next.previousHealth.results.map(r => r.failStreak), [2, 3, 0]);
  assert.equal(next.previousHealth.results[0].lastSuccessAt, lastSuccessAt);
  assert.equal(next.previousHealth.available, 1);
  assert.throws(() => publish([{ ...rows[0], id: jz.id }]), /未知检测状态/);
});

test("华谊首次未测清除错误目录旧计数，无任何实测通过时保留上一份发布", () => {
  const missed = { ...z, status: "unchecked", stage: "bootstrap", code: "huayi_not_configured" };
  const prior = { ...z, status: "unavailable", code: "no_channel_sample", failStreak: 2 };
  const { previousHealth } = publish([missed], { previousHealth: { results: [prior] } });
  assert.equal(previousHealth.results[0].failStreak, 0);
  assert.throws(() => generateSnapshot({ baseline: { lines: [z] }, results: [missed] }), /全部线路检测失败/);
});

test("华谊七个渠道按 ID 区分，只有无样本时标未测，JZ 和真实媒体错误仍报告失败", async () => {
  const ids = ["bytedance", "Ksvideo", "fym3u8", "Dong", "RRSP", "zijianm3u8", "bfzym3u8"];
  const channels = ids.map(id => ({ ...z, id: "juzi_" + id }));
  const results = await collectResults([...channels, { ...jz, name: "华谊·同名" }, z], async line => {
    if (line === z) throw new ProbeError("media", "invalid_segment_data");
    throw new ProbeError("details", "no_channel_sample");
  });
  assert.deepEqual(results.map(r => r.status), [...ids.map(() => "unchecked"), "unavailable", "unavailable"]);
  assert.equal(results.at(-1).code, "invalid_segment_data");
});

test("缺少华谊配置不能回落到 JZ，也不能影响人工停用项", async () => {
  const lines = [z, { ...z, id: "juzi_bfzym3u8", enabled: false }];
  const env = { JZ_PROTOCOL_CONFIG: "不应解析" };
  const results = await checkSources({ lines }, { env });
  assert.deepEqual(results.map(r => r.status), ["unchecked", "disabled"]);
  assert.equal(results[0].code, "huayi_not_configured");
  await assert.rejects(checkSources({ lines: [jz] }, { env: {} }), error => error.code === "invalid_jz_secret");
});

test("格式错误或拿错后端配置时不发送请求，不向健康报告和日志输出原文", async context => {
  const messages = [];
  context.mock.method(console, "log", text => messages.push(text));
  context.mock.method(console, "warn", text => messages.push(text));
  const request = async () => messages.push("不应访问网络");
  for (const raw of ["敏感内容", '{"mode":"tv","appName":"敏感内容"}', '{"mode":"appdrama"}']) {
    const env = { HUAYI_PROTOCOL_CONFIG: raw };
    const [result] = await checkSources({ lines: [z] }, { request, env });
    assert.equal(result.status, "unchecked");
    assert.equal(result.code, "huayi_invalid_config");
  }
  assert.doesNotMatch(messages.join(" "), /敏感内容|不应访问网络/);
});

test("华谊未测分支和正常分支一样移除仅用于检测的字段", () => {
  const baseline = { configVersion: 1, lines: [{ ...z, pinned: true, keepBackupUrls: true }, { id: "home" }] };
  const results = [{ ...z, status: "unchecked" }, passing];
  const config = generateSnapshot({ baseline, results, now });
  assert.deepEqual(config.lines[0], { ...z, enabled: true });
});
