import { ProbeError } from "./http.mjs";
import { isHuayi } from "./huayi.mjs";

const CONCURRENCY = 3;
const SOURCE_TIMEOUT_MS = 30_000;

export async function collectResults(lines, probe) {
  const results = new Array(lines.length);
  let next = 0;
  const worker = async () => {
    while (next < lines.length) {
      const index = next++;
      results[index] = await checkLine(lines[index], probe);
      console.log(JSON.stringify(results[index]));
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, lines.length) }, worker));
  return results;
}

async function checkLine(line, probe) {
  const row = { id: line.id, name: line.name, protocol: line.protocol ?? "maccms-json" };
  if (line.enabled === false) return { ...row, status: "disabled", elapsedMs: 0 };
  const start = Date.now();
  const controller = new AbortController();
  let sampled = false;
  const options = { signal: controller.signal, onSample: () => { sampled = true; } };
  let timer;
  try {
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort(); reject(new ProbeError("request", "source_timeout"));
      }, SOURCE_TIMEOUT_MS);
    });
    const result = await Promise.race([probe(line, options), timeout]);
    return { ...row, status: "available", stage: "media", elapsedMs: Date.now() - start,
      ...(result.healthyUrls ? { healthyUrls: result.healthyUrls } : {}) };
  } catch (error) {
    const { stage, code } = error instanceof ProbeError ? error : new ProbeError("request", "network_or_format_error");
    // 目录、详情或排队超时发生在找到渠道之前，不能据此判定该渠道失效。
    const unchecked = isHuayi(line) && !sampled && stage !== "media";
    return { ...row, status: unchecked ? "unchecked" : "unavailable", stage, code, elapsedMs: Date.now() - start };
  } finally { clearTimeout(timer); }
}
