import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const scripts = dirname(fileURLToPath(import.meta.url));
const publicLine = { id: "public", name: "公共源", baseUrls: ["https://public.test/"] };
const nativeLine = { id: "juzi_shvip", name: "JZ·VIP蓝光", protocol: "juzi-native" };

function checkConfig(line, defaultHomeLineId = "public", extra = {}) {
  const root = mkdtempSync(join(tmpdir(), "tvbox-config-check-"));
  try {
    mkdirSync(join(root, "scripts"));
    cpSync(join(scripts, "../updates"), join(root, "updates"), { recursive: true });
    for (const name of readdirSync(scripts).filter((name) => name.endsWith(".mjs"))) {
      copyFileSync(join(scripts, name), join(root, "scripts", name));
    }
    writeFileSync(join(root, "sources.json"), JSON.stringify({
      schemaVersion: 1, configVersion: 2026110902, defaultHomeLineId, lines: [line, publicLine],
      ...extra,
    }));
    return spawnSync(process.execPath, [join(root, "scripts/build.mjs"), "--check"], { encoding: "utf8" });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("已内置 JZ 渠道无需公开解析地址，也可作为默认源", () => {
  const result = checkConfig(nativeLine, nativeLine.id);
  assert.equal(result.status, 0, result.stderr);
});

test("家庭同步地址只接受无凭据、查询和片段的 HTTPS 地址", () => {
  const check = (familySyncUrl) => checkConfig(nativeLine, "public", { platformLive: { familySyncUrl } });
  assert.equal(check("https://family.test/base").status, 0);
  for (const invalid of ["http://family.test", "https://user:pass@family.test", "https://family.test/?", "https://family.test/#"]) {
    const result = check(invalid);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /familySyncUrl/);
  }
});

test("每个补充频道都需要稳定且唯一的 ID 和可播放的 HTTP(S) 地址", () => {
  const channel = { id: "local", group: "地方台", name: "本地台", url: "https://live.test/play.m3u8" };
  const check = (extraChannels) => checkConfig(nativeLine, "public", { live: { extraChannels } });
  assert.equal(check([channel]).status, 0);
  for (const invalid of [[channel, channel], [{ ...channel, url: "file:///private/test" }], [null]]) {
    const result = check(invalid);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /live\.extraChannels/);
  }
});

test("同协议的新 JZ 渠道无需预先编入 APK，也可作为默认源", () => {
  const result = checkConfig({ ...nativeLine, id: "juzi_remote_4k" }, "juzi_remote_4k");
  assert.equal(result.status, 0, result.stderr);
});

test("JZ 渠道必须使用非空且合法的渠道标识", () => {
  for (const id of ["juzi_", "juzi_-invalid", "other_channel"]) {
    const result = checkConfig({ ...nativeLine, id });
    assert.equal(result.status, 1, id);
    assert.match(result.stderr, /渠道标识/);
  }
});

test("JZ 渠道不能携带远程解析地址", () => {
  const result = checkConfig({ ...nativeLine, baseUrls: ["https://untrusted.test/"] });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /baseUrls/);
});

test("JZ 保留ID不能被MacCms地址覆盖", () => {
  const result = checkConfig({ ...publicLine, id: nativeLine.id });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /juzi-native/);
});

test("协议密钥不能进入公开的 JZ 元数据", () => {
  const result = checkConfig({ ...nativeLine, sharedKey: "test-not-a-secret" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /sharedKey/);
});

test("普通MacCms源保留原有校验行为", () => {
  const result = checkConfig({ ...publicLine, id: "another" });
  assert.equal(result.status, 0, result.stderr);
});

test("pinned 只接受布尔值", () => {
  const check = (pinned) => checkConfig({ ...publicLine, id: "another", pinned });
  assert.equal(check(true).status, 0);
  const result = check("yes");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /pinned: 必须是 true 或 false/);
});

test("错误ID类型返回校验错误，不中断校验器", () => {
  const result = checkConfig({ ...publicLine, id: 123 });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /id: 只能包含/);
  assert.doesNotMatch(result.stderr, /TypeError/);
});

test("JZ 共用发现入口只需配置一次且允许省略", () => {
  const result = checkConfig(nativeLine, nativeLine.id, {
    juzi: { bootstrapUrls: ["https://remote.test/discover.json"] },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(checkConfig(nativeLine).status, 0);
  assert.equal(checkConfig(nativeLine, "public", { juzi: {} }).status, 0);
});

test("JZ 发现入口拒绝 HTTP、地址凭据和片段", () => {
  for (const url of ["http://remote.test/config", "https://user:pass@remote.test/config", "https://remote.test/config#x"]) {
    const result = checkConfig(nativeLine, "public", { juzi: { bootstrapUrls: [url] } });
    assert.equal(result.status, 1, url);
    assert.match(result.stderr, /juzi.bootstrapUrls/);
  }
});

test("共用发现配置不能公开协议密钥", () => {
  const result = checkConfig(nativeLine, "public", {
    juzi: { bootstrapUrls: ["https://remote.test/config"], sharedKey: "not-a-secret" },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /sharedKey/);
});

test("JZ 发现入口拒绝错误类型、重复和过多地址", () => {
  const invalid = [null, [], { bootstrapUrls: "https://remote.test/config" },
    { bootstrapUrls: Array(2).fill("https://remote.test/config") },
    { bootstrapUrls: Array.from({ length: 11 }, (_, i) => `https://remote.test/${i}`) }];
  for (const juzi of invalid) {
    const result = checkConfig(nativeLine, "public", { juzi });
    assert.equal(result.status, 1, JSON.stringify(juzi));
    assert.match(result.stderr, /juzi/);
    assert.doesNotMatch(result.stderr, /TypeError/);
  }
});

// 应用端契约示例：drama.subo 与 features.shortDrama 两个可选块
const contract = {
  schemaVersion: 1, configVersion: 2026120101, updatedAt: "2026-12-01T09:00:00+08:00",
  defaultHomeLineId: "ruyi", configUrls: ["https://tv.navs.dpdns.org/sources.json"],
  lineDefaults: { hiddenCategoryIds: [41, 42, 43, 44], defaultTypeId: 13 },
  lines: [
    { id: "ruyi", name: "如意", protocol: "maccms-json", enabled: true, baseUrls: ["https://cj.rycjapi.com/api.php/provide/vod/"] },
    { id: "ikun", name: "iKun", protocol: "maccms-json", enabled: true, baseUrls: ["https://ikunzyapi.com/api.php/provide/vod/"] },
  ],
  contentFilter: { blockedKeywords: ["伦理"] },
  live: { sourceUrls: ["https://cdn.jsdelivr.net/gh/best-fan/iptv-sources@master/cn_all_status.m3u8"] },
  drama: { subo: {
    enabled: true,
    baseUrls: ["https://subocaiji.com/api.php/provide/vod/", "https://subo-mirror.example.com/api.php/provide/vod/"],
    humanCategoryIds: [38, 40, 37, 42, 39, 43, 41], comicCategoryIds: [45],
  } },
  features: { shortDrama: { enabled: true, minVersionCode: 10315, message: "旧版本短剧接口已失效，请更新后使用短剧" } },
};
const checkExtra = (extra) => checkConfig(contract.lines[0], "ruyi", extra);
const subo = (change) => ({ drama: { subo: { ...contract.drama.subo, ...change } } });
const shortDrama = (change) => ({ features: { shortDrama: { ...contract.features.shortDrama, ...change } } });
const expectError = (extra, pattern) => {
  const result = checkExtra(extra);
  assert.equal(result.status, 1, JSON.stringify(extra));
  assert.match(result.stderr, pattern);
  assert.doesNotMatch(result.stderr, /TypeError/);
};

test("契约示例（含 drama.subo 与 features.shortDrama）是合法配置，两个块缺省也合法", () => {
  const result = checkExtra(contract);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(checkExtra({ drama: undefined, features: undefined }).status, 0);
  assert.equal(checkExtra({ drama: {}, features: {} }).status, 0);
});

test("drama.subo 的 enabled 必须是布尔，drama 与 subo 必须是对象", () => {
  expectError(subo({ enabled: "yes" }), /drama\.subo\.enabled/);
  expectError({ drama: [] }, /drama/);
  expectError({ drama: { subo: "x" } }, /drama\.subo/);
});

test("drama.subo.baseUrls 为 1-5 个不重复且不带查询参数的 http/https 地址", () => {
  const url = (i) => `https://subo${i}.test/api.php/provide/vod/`;
  expectError(subo({ baseUrls: [] }), /drama\.subo\.baseUrls.*1-5/);
  expectError(subo({ baseUrls: [1, 2, 3, 4, 5, 6].map(url) }), /drama\.subo\.baseUrls.*1-5/);
  expectError(subo({ baseUrls: [url(1), url(1)] }), /drama\.subo\.baseUrls.*重复/);
  expectError(subo({ baseUrls: [`${url(1)}?k=1`] }), /drama\.subo\.baseUrls\[0\].*查询参数/);
  expectError(subo({ baseUrls: ["ftp://subo.test/"] }), /drama\.subo\.baseUrls\[0\]/);
  expectError(subo({ baseUrls: "https://subo.test/" }), /drama\.subo\.baseUrls/);
  assert.equal(checkExtra(subo({ baseUrls: [1, 2, 3, 4, 5].map(url) })).status, 0);
  assert.equal(checkExtra(subo({ baseUrls: ["http://subo.test/"] })).status, 0);
});

test("drama.subo 分类 ID 为 1-20 个无重复的正整数", () => {
  for (const key of ["humanCategoryIds", "comicCategoryIds"]) {
    const where = new RegExp(`drama\\.subo\\.${key}`);
    expectError(subo({ [key]: [] }), where);
    expectError(subo({ [key]: Array.from({ length: 21 }, (_, i) => i + 1) }), where);
    expectError(subo({ [key]: [1, 1] }), where);
    expectError(subo({ [key]: [0] }), where);
    expectError(subo({ [key]: [1.5] }), where);
    expectError(subo({ [key]: "38" }), where);
    assert.equal(checkExtra(subo({ [key]: Array.from({ length: 20 }, (_, i) => i + 1) })).status, 0);
  }
});

test("features.shortDrama 的 enabled、minVersionCode 类型与范围", () => {
  expectError(shortDrama({ enabled: 1 }), /features\.shortDrama\.enabled/);
  for (const value of [-1, 1.5, "1", 2147483648]) expectError(shortDrama({ minVersionCode: value }), /features\.shortDrama\.minVersionCode/);
  assert.equal(checkExtra(shortDrama({ minVersionCode: 2147483647 })).status, 0);
  expectError({ features: [] }, /features/);
  expectError({ features: { shortDrama: null } }, /features\.shortDrama/);
});

test("features.shortDrama.message 必须首尾无空白、非空且不超过 120 个字符", () => {
  for (const message of ["", " 有空格", "有空格 ", 5, "字".repeat(121)]) {
    expectError(shortDrama({ message }), /features\.shortDrama\.message/);
  }
  assert.equal(checkExtra(shortDrama({ message: "字".repeat(120) })).status, 0);
});

test("停用或设置最低版本时 message 必填，普通启用时可省略", () => {
  expectError({ features: { shortDrama: { enabled: false } } }, /features\.shortDrama\.message.*必填/);
  expectError({ features: { shortDrama: { minVersionCode: 1 } } }, /features\.shortDrama\.message.*必填/);
  assert.equal(checkExtra({ features: { shortDrama: { enabled: false, message: "维护中" } } }).status, 0);
  assert.equal(checkExtra({ features: { shortDrama: { enabled: true, minVersionCode: 0 } } }).status, 0);
  assert.equal(checkExtra({ features: { shortDrama: {} } }).status, 0);
});

test("features 下出现未知键只给 warning，不报错", () => {
  const result = checkExtra({ features: { ...contract.features, futureThing: { enabled: true } } });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /warning: features\.futureThing/);
});

// 下面几条是校验和 App 解析之间的对齐：校验放行的值，App 不能读成别的意思
test("地址末尾的空 ? 或 # 也算带了查询参数或片段（App 会丢掉这样的地址）", () => {
  const url = "https://subo1.test/api.php/provide/vod/";
  expectError(subo({ baseUrls: [`${url}?`] }), /drama\.subo\.baseUrls\[0\].*查询参数/);
  expectError(subo({ baseUrls: [`${url}#`] }), /drama\.subo\.baseUrls\[0\].*查询参数/);
  for (const suffix of ["?", "#"]) {
    const result = checkConfig({ ...contract.lines[0], baseUrls: [`https://cj.rycjapi.com/api.php/provide/vod/${suffix}`] }, "ruyi");
    assert.equal(result.status, 1, suffix);
    assert.match(result.stderr, /baseUrls\[0\].*查询参数/);
  }
});

test("分类 ID 不能超过 App 端 32 位整数的范围", () => {
  for (const key of ["humanCategoryIds", "comicCategoryIds"]) {
    expectError(subo({ [key]: [2147483648] }), new RegExp(`drama\\.subo\\.${key}`));
    assert.equal(checkExtra(subo({ [key]: [2147483647] })).status, 0);
  }
});

test("message 长度按 App 的算法计（UTF-16 单位，表情算两个），免得被截成半个字符", () => {
  expectError(shortDrama({ message: "字".repeat(119) + "😀" }), /features\.shortDrama\.message/);
  assert.equal(checkExtra(shortDrama({ message: "字".repeat(118) + "😀" })).status, 0);
});

test("嵌套超过 32 层的配置会被 App 整份拒收，构建时就拦下", () => {
  const nested = (depth) => { let value = 1; for (let i = 0; i < depth; i++) value = [value]; return value; };
  // 根对象、features、shortDrama 各占一层，再加未知字段里的数组层数
  expectError({ features: { shortDrama: { enabled: true, future: nested(30) } } }, /嵌套/);
  const allowed = checkExtra({ features: { shortDrama: { enabled: true, future: nested(29) } } });
  assert.equal(allowed.status, 0, allowed.stderr);
});
