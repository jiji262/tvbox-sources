import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { verifyPublishedApk, verifyPublishedApks } from "./published-apk.mjs";

const bytes = Buffer.from("signed-apk-fixture");
const artifact = { apkUrl: "https://downloads.test/app.apk", apkSize: bytes.length,
  apkSha256: createHash("sha256").update(bytes).digest("hex") };

test("发布前确认远端 APK 与本地签名产物完全一致", async () => {
  await verifyPublishedApk(artifact, async () => new Response(bytes));
  await assert.rejects(verifyPublishedApk(artifact, async () => new Response(Buffer.from("different-content!"))), /不一致/);
});

test("远端不可达或返回过大文件时不能发布强更", async () => {
  await assert.rejects(verifyPublishedApk(artifact, async () => new Response(null, { status: 404 })), /404/);
  await assert.rejects(verifyPublishedApk(artifact, async () => new Response(Buffer.alloc(100))), /超过/);
});

test("HTTPS 跳转可验证，HTTP 降级和循环跳转被拒绝", async () => {
  const redirect = (location) => new Response(null, { status: 302, headers: { location } });
  await verifyPublishedApk(artifact, async (url) => url === artifact.apkUrl ? redirect("https://cdn.test/app.apk") : new Response(bytes));
  await assert.rejects(verifyPublishedApk(artifact, async () => redirect("http://cdn.test/app.apk")), /HTTPS/);
  await assert.rejects(verifyPublishedApk(artifact, async () => redirect("https://cdn.test/app.apk")), /跳转/);
});

test("多个下载地址逐个验证，任何一个不一致或不可用都拒绝发布", async () => {
  const multi = { ...artifact, apkUrls: [artifact.apkUrl, "https://mirror.test/app.apk"] };
  const seen = [];
  await verifyPublishedApks(multi, async (url) => { seen.push(url); return new Response(bytes); });
  assert.deepEqual(seen, multi.apkUrls);
  await assert.rejects(verifyPublishedApks(multi, async (url) =>
    url.includes("mirror") ? new Response(Buffer.from("different-content!")) : new Response(bytes)), /不一致/);
  await assert.rejects(verifyPublishedApks(multi, async (url) =>
    url.includes("mirror") ? new Response(null, { status: 404 }) : new Response(bytes)), /404/);
});

test("没有 apkUrls 时只验证 apkUrl", async () => {
  const seen = [];
  await verifyPublishedApks(artifact, async (url) => { seen.push(url); return new Response(bytes); });
  assert.deepEqual(seen, [artifact.apkUrl]);
});
