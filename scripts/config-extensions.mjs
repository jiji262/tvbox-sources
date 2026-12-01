// sources.json 的可选扩展块校验：drama.subo、features.shortDrama。
// 校验器与告警回调由 build.mjs 注入，错误统一进入同一份错误列表。

const MAX_VERSION_CODE = 2_147_483_647;
// App 按 32 位整数读分类号，超出的会被丢掉
const MAX_CATEGORY_ID = 2_147_483_647;
// App 拒收嵌套超过这个层数的配置（根对象算第 1 层）
export const MAX_NESTING_DEPTH = 32;
const MAX_SUBO_URLS = 5;
const MAX_CATEGORY_IDS = 20;
const MAX_MESSAGE_LENGTH = 120;
const MAX_EXTRA_CHANNELS = 200;
const KNOWN_FEATURES = new Set(["shortDrama"]);

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

function checkBoolean(block, key, where, fail) {
  if (block[key] !== undefined && typeof block[key] !== "boolean") fail(`${where}.${key}: 必须是 true 或 false`);
}

function checkCategoryIds(value, where, fail) {
  const valid = Array.isArray(value) && value.length >= 1 && value.length <= MAX_CATEGORY_IDS
    && value.every((item) => Number.isInteger(item) && item > 0 && item <= MAX_CATEGORY_ID)
    && new Set(value).size === value.length;
  if (!valid) fail(`${where}: 必须是 1-${MAX_CATEGORY_IDS} 个不重复的正整数`);
}

function validateSubo(subo, { fail, checkUrlList }) {
  const where = "drama.subo";
  if (!isObject(subo)) return fail(`${where}: 必须是对象`);
  checkBoolean(subo, "enabled", where, fail);
  if (subo.baseUrls !== undefined) {
    const urls = checkUrlList(subo.baseUrls, `${where}.baseUrls`, { allowQuery: false });
    if (Array.isArray(subo.baseUrls) && (urls.length < 1 || urls.length > MAX_SUBO_URLS)) {
      fail(`${where}.baseUrls: 必须是 1-${MAX_SUBO_URLS} 个地址`);
    }
  }
  for (const key of ["humanCategoryIds", "comicCategoryIds"]) {
    if (subo[key] !== undefined) checkCategoryIds(subo[key], `${where}.${key}`, fail);
  }
}

function validateMessage(message, where, fail) {
  if (typeof message !== "string" || message === "" || message.trim() !== message) {
    fail(`${where}: 必须是非空字符串且不能有首尾空白`);
  } else if (message.length > MAX_MESSAGE_LENGTH) {
    // 按 UTF-16 单位计，和 App 截断时的算法一致（表情算两个）
    fail(`${where}: 最长 ${MAX_MESSAGE_LENGTH} 个字符`);
  }
}

function validateShortDrama(block, { fail }) {
  const where = "features.shortDrama";
  if (!isObject(block)) return fail(`${where}: 必须是对象`);
  checkBoolean(block, "enabled", where, fail);
  const min = block.minVersionCode;
  const minValid = min === undefined || (Number.isInteger(min) && min >= 0 && min <= MAX_VERSION_CODE);
  if (!minValid) fail(`${where}.minVersionCode: 必须是 0-${MAX_VERSION_CODE} 的整数`);
  if (block.message !== undefined) validateMessage(block.message, `${where}.message`, fail);
  else if (block.enabled === false || (minValid && min > 0)) fail(`${where}.message: 停用或设置最低版本时必填，用于向用户说明原因`);
}

// 对象和数组的最大嵌套层数；标量不算层
export function nestingDepth(value) {
  if (value === null || typeof value !== "object") return 0;
  let deepest = 0;
  for (const child of Array.isArray(value) ? value : Object.values(value)) deepest = Math.max(deepest, nestingDepth(child));
  return deepest + 1;
}

function validateExtraChannels(channels, { fail, checkUrlList }) {
  const where = "live.extraChannels";
  if (!Array.isArray(channels) || channels.length > MAX_EXTRA_CHANNELS) {
    return fail(`${where}: 必须是最多 ${MAX_EXTRA_CHANNELS} 个频道的数组`);
  }
  const ids = new Set();
  channels.forEach((channel, index) => {
    const path = `${where}[${index}]`;
    if (!isObject(channel)) return fail(`${path}: 频道必须是对象`);
    if (typeof channel.id !== "string" || !/^[A-Za-z0-9_.-]{1,64}$/.test(channel.id) || ids.has(channel.id)) {
      fail(`${path}.id: 需要唯一且有效的频道 ID`);
    }
    ids.add(channel.id);
    for (const key of ["group", "name"]) {
      if (typeof channel[key] !== "string" || !channel[key].trim()) fail(`${path}.${key}: 不能为空`);
    }
    checkUrlList([channel.url], `${path}.url`);
  });
}

export function validateExtensions(config, helpers) {
  const { fail, warn } = helpers;
  if (nestingDepth(config) > MAX_NESTING_DEPTH) fail(`配置嵌套超过 ${MAX_NESTING_DEPTH} 层，App 会拒收整份配置`);
  if (config.live?.extraChannels !== undefined) validateExtraChannels(config.live.extraChannels, helpers);
  if (config.drama !== undefined) {
    if (!isObject(config.drama)) fail("drama: 必须是对象");
    else if (config.drama.subo !== undefined) validateSubo(config.drama.subo, helpers);
  }
  if (config.features === undefined) return;
  if (!isObject(config.features)) return fail("features: 必须是对象");
  for (const key of Object.keys(config.features)) {
    if (!KNOWN_FEATURES.has(key)) warn(`features.${key}: 不是当前已知的功能开关，会被忽略`);
  }
  if (config.features.shortDrama !== undefined) validateShortDrama(config.features.shortDrama, helpers);
}
