import assert from "node:assert/strict";
import { generateKeyPairSync, createDecipheriv } from "node:crypto";
import test from "node:test";
import { createJuziProbe } from "./juzi.mjs";
import { encode, decode, bytes, number, text } from "./proto.mjs";
import { checkSources } from "./run.mjs";
import { ProbeError } from "./http.mjs";

test("protobuf兼容当前协议并拒绝截断数据", () => {
  const value = encode([[1, 200], [3, encode([[9, "remote_4k"]])]]);
  const decoded = decode(value);
  assert.equal(number(decoded, 1), 200);
  assert.equal(text(decode(bytes(decoded, 3)), 9), "remote_4k");
  assert.throws(() => decode(Buffer.from([26, 5, 1])));
});

test("JZ共用一次握手和目录，逐个渠道使用真实标识解析媒体", async () => {
  const { publicKey } = generateKeyPairSync("rsa", { modulusLength: 1024 });
  const key = publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const config = { bootstrapUrls: ["https://fallback.test/config"], primaryPublicKey: key,
    sharedKey: "s".repeat(32), bodyKey: "b".repeat(32), fakePosition: 2,
    packageName: "test.package", versionCode: "3023", versionName: "3.0.2.3" };
  let handshakes = 0;
  let categories = 0;
  const channels = [];
  const client = createJuziProbe(config, { bootstrapUrls: ["https://remote.test/config"] }, {
    request: async (url, options = {}) => {
      let payload;
      if (url.endsWith("/config")) {
        return { bytes: Buffer.from('{"enabled":true,"domain":"https://native.test"}'), url };
      }
      if (url.endsWith("/zone")) {
        handshakes++;
        const chunks = key.match(new RegExp(".{1," + Math.ceil(key.length / 4) + "}", "g"));
        payload = encode([[1, chunks[0]], [2, "fake"], [3, chunks[1]], [4, chunks[2]], [5, chunks[3]]]);
      } else if (url.endsWith("/category") || url.endsWith("/search")) {
        if (url.endsWith("/category")) categories++;
        const query = decryptedQuery(options.body, config.bodyKey);
        payload = encode([[1, encode([[3, query.includes("typeId1=22") ? 43 : 42], [5, "测试影片"]])]]);
      } else if (url.endsWith("/getDetail")) {
        const id = decryptedQuery(options.body, config.bodyKey).startsWith("id=43") ? "other" : "remote_4k";
        payload = encode([[29, encode([[4, "episode"], [9, id]])]]);
      } else if (url.endsWith("/videoUsableUrl")) {
        const body = decode(options.body);
        const joined = text(body, 1) + text(body, 2);
        const aes = createDecipheriv("aes-256-ecb", Buffer.from(config.bodyKey), null);
        const query = Buffer.concat([aes.update(Buffer.from(joined.slice(8), "base64")), aes.final()]).toString();
        channels.push(/vodPlayFrom=([^&]+)/.exec(query)?.[1]);
        payload = encode([[1, "https://cdn.test/video.mp4"]]);
      } else return { bytes: Buffer.from("0000ftypisom"), url };
      return { bytes: encode([[1, 200], [3, payload]]), url };
    },
  });
  await client.prepare();
  await client.probe({ id: "juzi_remote_4k" });
  await client.probe({ id: "juzi_other" });
  assert.equal(handshakes, 1);
  assert.equal(categories, 5);
  assert.deepEqual(channels, ["remote_4k", "other"]);
});

test("JZ缺少协议配置或启动服务故障时停止整轮检测", async () => {
  assert.throws(() => createJuziProbe({}, {}));
});

test("已超时的JZ渠道立即停止，不再继续查询样本或解析", async () => {
  const { publicKey } = generateKeyPairSync("rsa", { modulusLength: 1024 });
  const config = { primaryPublicKey: publicKey.export({ type: "spki", format: "der" }).toString("base64"),
    sharedKey: "s".repeat(32), bodyKey: "b".repeat(32), fakePosition: 2,
    packageName: "test.package", versionCode: "3023", versionName: "3.0.2.3" };
  const client = createJuziProbe(config, {});
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(() => client.probe({ id: "juzi_test" }, { signal: controller.signal }),
    (error) => error.name === "AbortError");
});

test("启动入口失败记录安全阶段和错误码，不输出协议或响应内容", async (context) => {
  const { publicKey } = generateKeyPairSync("rsa", { modulusLength: 1024 });
  const config = { primaryPublicKey: publicKey.export({ type: "spki", format: "der" }).toString("base64"),
    sharedKey: "s".repeat(32), bodyKey: "b".repeat(32), fakePosition: 2,
    packageName: "test.package", versionCode: "3023", versionName: "3.0.2.3" };
  const diagnostics = [];
  context.mock.method(console, "warn", (line) => diagnostics.push(JSON.parse(line)));
  const client = createJuziProbe(config, { bootstrapUrls: ["https://remote.test/config"] }, {
    request: async (url) => {
      if (url.endsWith("/config")) return { bytes: Buffer.from('{"enabled":true,"domain":"https://native.test"}') };
      throw new Error("sensitive response or signed URL", { cause: { code: "ETIMEDOUT" } });
    },
  });
  await assert.rejects(() => client.prepare(), (error) => error.code === "jz_bootstrap_failed");
  assert.deepEqual(diagnostics, [{ stage: "handshake", bootstrapIndex: 0, code: "ETIMEDOUT" }]);
  assert.ok(!JSON.stringify(diagnostics).includes("sensitive"));
});

function decryptedQuery(value, secret) {
  const body = decode(value);
  const joined = text(body, 1) + text(body, 2);
  const aes = createDecipheriv("aes-256-ecb", Buffer.from(secret), null);
  return Buffer.concat([aes.update(Buffer.from(joined.slice(8), "base64")), aes.final()]).toString();
}

function fixtureConfig(mode) {
  const { publicKey } = generateKeyPairSync("rsa", { modulusLength: 1024 });
  return {
    primaryPublicKey: publicKey.export({ type: "spki", format: "der" }).toString("base64"),
    sharedKey: "s".repeat(32), bodyKey: "b".repeat(32), fakePosition: 2,
    packageName: "test.package", versionCode: "1", versionName: "1.0", mode,
    bootstrapUrls: ["https://" + mode + ".test/config"],
    ...(mode === "appdrama" ? { appName: "华谊", paramsKey: "p".repeat(16) } : {}),
  };
}

function envelope(fields) {
  return { bytes: encode([[1, 200], [3, encode(fields)]]) };
}

function testBackend(config, origin, channels) {
  const routes = [];
  const category = config.mode === "appdrama" ? "25" : "20";
  const request = async (url, options) => {
    routes.push(url);
    if (url.endsWith("/config")) return { bytes: Buffer.from(JSON.stringify({ domain: origin, enabled: true })) };
    if (url.endsWith(".mp4")) return { bytes: Buffer.from("0000ftypisom"), url };
    const header = JSON.parse(options.headers.publicParams);
    if (config.mode === "appdrama") assert.match(header.paramsData, /^(?:[0-9a-f]{32})+$/);
    else assert.equal(header.plat, "tv");
    if (url.endsWith("/zone")) {
      const key = config.primaryPublicKey;
      const parts = key.match(new RegExp(".{1," + Math.ceil(key.length / 4) + "}", "g"));
      return envelope([[1, parts[0]], [2, "skip"], [3, parts[1]], [4, parts[2]], [5, parts[3]]]);
    }
    const query = decryptedQuery(options.body, config.bodyKey);
    if (url.endsWith("/category") && !query.includes("typeId1=" + category)) return envelope([]);
    if (url.endsWith("/category") || url.endsWith("/search")) return envelope([[1, encode([[3, 42], [5, "同名"]])]]);
    if (url.endsWith("/getDetail")) return envelope(channels.map(id => [29, encode([[4, "ep"], [9, id]])]));
    const channel = /vodPlayFrom=([^&]+)/.exec(query)?.[1];
    assert.ok(channels.includes(channel));
    return envelope([[1, origin + "/" + channel + ".mp4"]]);
  };
  return { request, routes };
}

test("JZ 和华谊各握手一次，同一影片 ID 的目录、详情和媒体按真实后端隔离", async () => {
  const tv = fixtureConfig("tv"), hy = fixtureConfig("appdrama");
  const jz = testBackend(tv, "http://tv.test", ["shvip"]);
  const huayi = testBackend(hy, "http://appdrama.test:8800", ["Ksvideo", "RRSP"]);
  const request = (url, options) => new URL(url).hostname === "appdrama.test"
    ? huayi.request(url, options) : jz.request(url, options);
  const env = { JZ_PROTOCOL_CONFIG: JSON.stringify(tv), HUAYI_PROTOCOL_CONFIG: JSON.stringify(hy) };
  const lines = ["shvip", "Ksvideo", "RRSP", "Dong"].map(id => ({ protocol: "juzi-native", id: "juzi_" + id }));
  const results = await checkSources({ lines, juzi: { bootstrapUrls: ["https://remote.test/config"] } }, { env, request });
  assert.deepEqual(results.map(r => r.status), ["available", "available", "available", "unchecked"]);
  assert.equal(results[3].code, "no_channel_sample");
  assert.equal(jz.routes[0], "https://remote.test/config");
  assert.equal(huayi.routes[0], "https://appdrama.test/config");
  assert.deepEqual(huayi.routes.filter(u => u.endsWith("/zone")), ["http://appdrama.test:8800/api/v5/find/app/zone"]);
  assert.deepEqual(jz.routes.filter(u => u.endsWith("/zone")), ["https://tv.test/api/v5/find/app/zone"]);
  assert.equal(huayi.routes.filter(u => u.endsWith("/getDetail")).length, 1);
  assert.deepEqual(huayi.routes.filter(u => u.endsWith(".mp4")).sort(),
    ["http://appdrama.test:8800/Ksvideo.mp4", "http://appdrama.test:8800/RRSP.mp4"]);
});

test("稀疏的 R 线路可以取到电影页后面的样本，只检索匹配项并限量读取媒体", async () => {
  const config = fixtureConfig("appdrama");
  const backend = testBackend(config, "https://appdrama.test", ["RRSP"]);
  const env = { HUAYI_PROTOCOL_CONFIG: JSON.stringify(config) };
  const lines = [{ protocol: "juzi-native", id: "juzi_RRSP" }];
  const ranges = [];
  const request = async (url, options) => {
    if (url.endsWith("/category")) {
      const query = decryptedQuery(options.body, config.bodyKey);
      if (!query.includes("typeId1=21")) return envelope([]);
      return envelope([10, 11, 12, 13, 42].map(id => [1, encode([[3, id], [5, "片名" + id]])]));
    }
    if (url.endsWith("/getDetail") && !decryptedQuery(options.body, config.bodyKey).startsWith("id=42")) {
      return envelope([]);
    }
    if (url.endsWith(".mp4")) ranges.push([options.limit, options.headers.Range]);
    return backend.request(url, options);
  };
  const [result] = await checkSources({ lines }, { env, request });
  assert.equal(result.status, "available");
  assert.deepEqual(ranges, [[65536, "bytes=0-65535"]]);
  assert.equal(backend.routes.filter(u => u.endsWith("/search")).length, 1);
});

test("华谊返回 HTML 不能冒充媒体，连续失败时最多抽查三部影片", async () => {
  const config = fixtureConfig("appdrama");
  const backend = testBackend(config, "https://appdrama.test", ["Dong"]);
  const env = { HUAYI_PROTOCOL_CONFIG: JSON.stringify(config) };
  const lines = [{ protocol: "juzi-native", id: "juzi_Dong" }];
  let reads = 0;
  const request = async (url, options) => {
    if (url.endsWith("/category")) return envelope([1, 2, 3, 4, 5].map(id => [1, encode([[3, id], [5, "影片" + id]])]));
    if (!url.endsWith(".mp4")) return backend.request(url, options);
    reads++;
    return { bytes: Buffer.from("<html>无效响应</html>"), url };
  };
  const [result] = await checkSources({ lines }, { env, request });
  assert.equal(result.status, "unavailable");
  assert.equal(result.code, "invalid_video_data");
  assert.equal(reads, 3);
});

test("华谊入口故障或目录为空时独立标为未测，JZ 继续完成检查", async () => {
  const tv = fixtureConfig("tv"), hy = fixtureConfig("appdrama");
  const env = { JZ_PROTOCOL_CONFIG: JSON.stringify(tv), HUAYI_PROTOCOL_CONFIG: JSON.stringify(hy) };
  const lines = ["shvip", "Dong"].map(id => ({ protocol: "juzi-native", id: "juzi_" + id }));
  const jz = testBackend(tv, "https://tv.test", ["shvip"]);
  const hyTest = testBackend(hy, "https://appdrama.test", ["Dong"]);
  for (const stage of ["bootstrap", "catalog"]) {
    const request = async (url, options) => {
      if (url.startsWith("https://tv.test/")) return jz.request(url, options);
      if (stage === "bootstrap") return { bytes: Buffer.from('{"enabled":false}') };
      if (url.endsWith("/category")) return envelope([]);
      return hyTest.request(url, options);
    };
    const results = await checkSources({ lines }, { env, request });
    assert.deepEqual(results.map(row => row.status), ["available", "unchecked"]);
    assert.equal(results[1].stage, stage);
    assert.equal(results[1].code, stage === "bootstrap" ? "huayi_bootstrap_failed" : "no_catalog_sample");
  }
});

test("华谊详情请求失败且未匹配渠道时保留错误原因，不能记成线路失败", async () => {
  const config = fixtureConfig("appdrama");
  const env = { HUAYI_PROTOCOL_CONFIG: JSON.stringify(config) };
  const backend = testBackend(config, "https://appdrama.test", ["Dong"]);
  const lines = [{ protocol: "juzi-native", id: "juzi_RRSP" }];
  const request = async (url, options) => {
    if (url.endsWith("/category")) return envelope([1, 2].map(id => [1, encode([[3, id], [5, "影片" + id]])]));
    if (url.endsWith("/getDetail") && decryptedQuery(options.body, config.bodyKey).startsWith("id=1")) {
      throw new ProbeError("request", "http_503");
    }
    return backend.request(url, options);
  };
  const [result] = await checkSources({ lines }, { env, request });
  assert.equal(result.code, "http_503");
  assert.equal(result.status, "unchecked");
});

test("华谊超时只在找到本渠道剧集后计入失败", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const config = fixtureConfig("appdrama");
  const env = { HUAYI_PROTOCOL_CONFIG: JSON.stringify(config) };
  const lines = [{ protocol: "juzi-native", id: "juzi_Dong" }];
  for (const [endpoint, expected] of [["/getDetail", "unchecked"], ["/videoUsableUrl", "unavailable"]]) {
    const backend = testBackend(config, "https://appdrama.test", ["Dong"]);
    const request = async (url, options) => {
      if (!url.endsWith(endpoint)) return backend.request(url, options);
      context.mock.timers.tick(30_000);
      return new Promise(() => {});
    };
    const [result] = await checkSources({ lines }, { env, request });
    assert.equal(result.code, "source_timeout");
    assert.equal(result.status, expected, endpoint);
  }
});
