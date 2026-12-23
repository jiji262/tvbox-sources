import { readFileSync, writeFileSync, appendFileSync, mkdirSync, renameSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { generateSnapshot, isScheduledDay } from "./generate.mjs";
import { makeHealth } from "./report.mjs";
import { collectResults } from "./runner.mjs";
import { probeMacCms } from "./maccms.mjs";
import { createJuziProbe } from "./juzi.mjs";
import { isHuayi } from "./huayi.mjs";
import { ProbeError } from "./http.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const path = (name) => join(root, name);
const optionalJson = (name) => existsSync(path(name)) ? JSON.parse(readFileSync(path(name), "utf8")) : null;

function notChecked(code, stage = "bootstrap") {
  return { probe() { throw new ProbeError(stage, code); } };
}

async function prepareHuayi(raw, request) {
  if (!raw) return notChecked("huayi_not_configured");
  let client;
  try {
    const config = JSON.parse(raw);
    if (config?.mode !== "appdrama") return notChecked("huayi_invalid_config");
    client = createJuziProbe(config, undefined, { request });
  } catch {
    return notChecked("huayi_invalid_config");
  }
  try {
    await client.prepare();
    await client.warmup();
    return client;
  } catch (error) {
    if (error.code === "no_catalog_sample") return notChecked("no_catalog_sample", "catalog");
    return notChecked("huayi_bootstrap_failed");
  }
}

export async function checkSources(baseline, { env = process.env, request } = {}) {
  const active = baseline.lines.filter(line => line.enabled !== false && line.protocol === "juzi-native");
  let jz;
  if (active.some(line => !isHuayi(line))) {
    const protocol = JSON.parse(env.JZ_PROTOCOL_CONFIG ?? "null");
    if (protocol?.mode && protocol.mode !== "tv") throw new ProbeError("bootstrap", "invalid_jz_secret");
    jz = createJuziProbe(protocol, baseline.juzi, { request });
    await jz.prepare();
    await jz.warmup();
  }
  const huayi = active.some(isHuayi) ? await prepareHuayi(env.HUAYI_PROTOCOL_CONFIG, request) : undefined;
  return collectResults(baseline.lines, (line, options) => {
    if (isHuayi(line)) return huayi.probe(line, options);
    if (line.protocol === "juzi-native") return jz.probe(line, options);
    return probeMacCms(line, { ...options, request });
  });
}

async function run() {
  const { JZ_PROTOCOL_CONFIG, HUAYI_PROTOCOL_CONFIG, ...buildEnv } = process.env;
  execFileSync(process.execPath, [path("scripts/build.mjs"), "--check-bump"], { stdio: "inherit", env: buildEnv });
  const raw = readFileSync(path("sources.json"), "utf8");
  const baseline = JSON.parse(raw);
  const previous = optionalJson("generated/sources.json");
  const previousHealth = optionalJson("generated/health.json");
  const results = await checkSources(baseline, { env: { JZ_PROTOCOL_CONFIG, HUAYI_PROTOCOL_CONFIG } });
  const now = new Date();
  const config = generateSnapshot({ baseline, results, previous, previousHealth, now });
  const health = makeHealth({ raw, config, results, previous, previousHealth, now });
  mkdirSync(path("generated"), { recursive: true });
  atomicWrite("generated/sources.json", config);
  atomicWrite("generated/health.json", health);
  writeSummary(health);
}

function atomicWrite(name, value) {
  writeFileSync(path(name + ".tmp"), JSON.stringify(value, null, 2) + "\n", { mode: 0o644 });
  renameSync(path(name + ".tmp"), path(name));
}

function writeSummary(health) {
  const clean = (value) => String(value).replace(/[|\r\n<>]/g, " ");
  const rows = health.results.map((r) =>
    "| " + [r.id, r.name, r.status, r.stage ?? "-", r.code ?? "-", r.elapsedMs].map(clean).join(" | ") + " |");
  const summary = ["## 片源检测", "", "版本 " + health.configVersion + "，通过 " + health.available + "/" + health.total,
    "", "| ID | 名称 | 状态 | 环节 | 原因 | 耗时ms |", "| --- | --- | --- | --- | --- | --- |", ...rows, ""].join("\n");
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
  console.log("generated configVersion=" + health.configVersion + ", available=" + health.available + "/" + health.total);
}

try {
  if (process.argv.includes("--due")) {
    console.log("run=" + (process.env.GITHUB_EVENT_NAME !== "schedule" || isScheduledDay()));
  } else if (resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) await run();
} catch (error) {
  console.error(error instanceof ProbeError ? error.code : "health_check_failed; previous output preserved");
  process.exitCode = 1;
}
