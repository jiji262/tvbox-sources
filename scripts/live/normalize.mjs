import { createHash } from "node:crypto";

const NOISE_BRACKETS = /\[[^\]]*\]|\([^)]*\)|（[^）]*）|【[^】]*】/g;
const NOISE_SUFFIX = /(?:超清|高清|标清|蓝光|流畅|测试|备用\d*|FHD|UHD|HD|SD|1080P?|720P?|576P?|540P?|480P?)$/gi;
const CETV_PATTERN = /^CETV[-_\s]?([1-4])$/i;

function normalizeKey(value) {
  return String(value ?? "")
    .replace(NOISE_BRACKETS, "")
    .replace(/\s+/g, "")
    .replace(/[·•★☆]/g, "")
    .replace(NOISE_SUFFIX, "")
    .trim()
    .toUpperCase();
}

/** 构造频道归一化索引：优先命中标准频道表，未命中频道仍保留并分配稳定 tvg-id。 */
export function createChannelNormalizer(catalog) {
  const groupOrder = new Map((catalog.groupOrder ?? []).map((g, i) => [g, i]));
  const byKey = new Map();
  const byId = new Map();

  (catalog.channels ?? []).forEach((ch, index) => {
    const entry = { id: ch.id, group: ch.group, name: ch.name, order: index, pinnedUrls: ch.pinnedUrls ?? [] };
    byId.set(ch.id, entry);
    for (const raw of [ch.name, ...(ch.aliases ?? [])]) {
      const key = normalizeKey(raw);
      if (key && !byKey.has(key)) byKey.set(key, entry);
    }
  });

  function resolve(rawName, rawGroup = "其他") {
    const stripped = stripDisplayNoise(rawName);
    const key = normalizeKey(stripped);
    if (!key) return null;

    const exact = byKey.get(key);
    if (exact) return exact;

    // 兜底匹配 CCTV-1..17 / CCTV-5+ / CCTV-4K / CETV-1..4 的各种变体（不误伤 CCTV5P / CCTV20241 等）
    if (/^CCTV[-_\s]?5(?:P|PLUS|\+)/i.test(key) && byId.has("cctv5plus")) {
      return byId.get("cctv5plus");
    }
    const cctv = /^CCTV[-_\s]?(\d{1,2}\+?|[48]K)(?:[\u4e00-\u9fa5\s]*)$/i.exec(key);
    if (cctv) {
      const suffix = cctv[1].toUpperCase();
      const id = suffix === "5+" ? "cctv5plus" : `cctv${suffix.toLowerCase()}`;
      if (byId.has(id)) return byId.get(id);
    }
    const cetv = CETV_PATTERN.exec(key);
    if (cetv) {
      const id = `cetv${cetv[1]}`;
      if (byId.has(id)) return byId.get(id);
    }

    // 非常见或地方频道：保留但归一化分组和稳定 ID
    const group = normalizeGroup(rawGroup, stripped);
    const slug = stableSlug(stripped);
    return {
      id: `ch-${slug}`,
      group,
      name: stripped,
      order: 10_000,
    };
  }

  function compareChannels(a, b) {
    const ga = groupOrder.get(a.group) ?? 99;
    const gb = groupOrder.get(b.group) ?? 99;
    if (ga !== gb) return ga - gb;
    const oa = byId.get(a.id)?.order ?? 10_000;
    const ob = byId.get(b.id)?.order ?? 10_000;
    if (oa !== ob) return oa - ob;
    return a.name.localeCompare(b.name, "zh-CN");
  }

  return { resolve, compareChannels, byId };
}

function stripDisplayNoise(rawName) {
  let name = String(rawName ?? "").trim();
  // 保留 "CCTV-5+" 中的 + 和 "4K"/"8K"，去掉 [1080][S]、(720p) 等括号后缀
  name = name.replace(NOISE_BRACKETS, "").trim();
  // 去掉尾部标清/高清/HD 标记（但不误伤 CCTV-4K / 8K）
  if (!/[48]K$/i.test(name)) {
    name = name.replace(/(?:\s|-)*(?:超清|高清|标清|蓝光|FHD|UHD|HD|SD|1080P?|720P?|576P?|540P?|480P?)$/i, "").trim();
  }
  return name.replace(/\s+/g, " ").trim();
}

function normalizeGroup(rawGroup, name) {
  const g = String(rawGroup ?? "").trim();
  if (/^CCTV|^CGTN|^CETV/i.test(name)) return "央视频道";
  if (/^凤凰|翡翠|明珠|TVB|三立|中天|东森|民视|澳视|港澳|台湾/.test(name) || /港澳|台湾/.test(g)) return "港澳台";
  if (/卫视/.test(name)) return "卫视频道";
  if (/少儿|卡通|动漫|炫动/.test(name) || /少儿|卡通|动画/.test(g)) return "少儿动画";
  if (/央视/.test(g) && !/卫视/.test(g)) return "央视频道";
  if (/^卫视/.test(g)) return "卫视频道";
  if (/数字|体育|影院|电影|剧场|纪实|财经|特色/.test(g)) return "数字特色";
  if (/地方|省市|本地/.test(g)) return "地方台";
  return "其他";
}

function stableSlug(name) {
  const ascii = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  const hash = createHash("sha1").update(name.toLowerCase()).digest("hex").slice(0, 8);
  return ascii ? `${ascii.slice(0, 24)}-${hash}` : hash;
}
