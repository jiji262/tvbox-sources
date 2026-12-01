import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const script = join(dirname(fileURLToPath(import.meta.url)), "publish-update.mjs");
// 只覆盖参数校验阶段：这些调用都在读取 APK、清单和访问网络之前就失败
const run = (...args) => spawnSync(process.execPath, [script, "--flavor", "modern", ...args], { encoding: "utf8" });
const url = (i) => `https://dl${i}.test/app.apk`;

test("--apk-url 可重复，但数量、协议和重复地址在参数阶段被拒绝", () => {
  const cases = [
    [[1, 2, 3, 4, 5, 6].flatMap((i) => ["--apk-url", url(i)]), /1-5/],
    [["--apk-url", url(1), "--apk-url", url(1)], /重复/],
    [["--apk-url", url(1), "--apk-url", "http://dl.test/app.apk"], /HTTPS/],
  ];
  for (const [urls, pattern] of cases) {
    const result = run("--optional", "--apk", "/nonexistent.apk", ...urls);
    assert.equal(result.status, 1);
    assert.match(result.stderr, pattern);
  }
});

test("--disable 不接受任何 --apk-url", () => {
  const result = run("--disable", "--apk-url", url(1), "--apk-url", url(2));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /--disable/);
});
