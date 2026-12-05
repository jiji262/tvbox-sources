import { isIP } from "node:net";
import { safeUrl } from "../health/http.mjs";

const LEADING_DIGITS_BEFORE_CCTV = /^\d+(?=CCTV-?)/i;
const RESOLUTION_HINT = /(?:\[|\(|\b)(2160|1080|720|576|540|480)[pP]?(?:\]|\)|\b)|(?:4K|8K)/i;

/** 提取 URL 对应的 host:port 键与 IP 版本；不合法或私网地址返回 null。 */
export function inspectStreamUrl(rawUrl, { allowPrivate = false } = {}) {
  const cleaned = String(rawUrl ?? "").trim();
  if (!cleaned || /\s/.test(cleaned)) return null;
  let parsed;
  try {
    parsed = allowPrivate ? new URL(cleaned) : safeUrl(cleaned);
  } catch {
    return null;
  }
  if (!["http:", "https:"].includes(parsed.protocol)) return null;
  if (parsed.username || parsed.password) return null;
  const hostname = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const ipVersion = isIP(hostname) === 6 ? "v6" : "v4";
  const defaultPort = parsed.protocol === "https:" ? "443" : "80";
  const port = parsed.port || defaultPort;
  const hostKey = ipVersion === "v6" ? `[${hostname}]:${port}` : `${hostname}:${port}`;
  return { url: cleaned, hostKey, ipVersion, protocol: parsed.protocol.slice(0, -1) };
}

/** 从频道名中提取上游标注的清晰度线索（如 [1080][S] / (720p) / 4K）。 */
export function extractResolutionHint(rawName) {
  const match = RESOLUTION_HINT.exec(String(rawName ?? ""));
  if (!match) return "";
  const token = match[0].replace(/[\[\]()]/g, "").toUpperCase();
  if (token === "4K" || token === "8K") return token;
  const num = match[1];
  if (num === "2160") return "4K";
  return num ? `${num}P` : "";
}

/** 解析 M3U 或 #genre# TXT 直播清单，返回规范化前的原始条目列表。 */
export function parseLivePlaylist(raw, options = {}) {
  const text = String(raw ?? "").replace(/^\uFEFF/, "");
  const lines = text.split(/\r?\n/);
  const isM3u = lines.some((line) => line.trimStart().toUpperCase().startsWith("#EXTINF"));
  return isM3u ? parseM3u(lines, options) : parseGenreTxt(lines, options);
}

function parseM3u(lines, options) {
  const items = [];
  let pending = null;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.toUpperCase().startsWith("#EXTINF")) {
      pending = parseExtinf(line);
      continue;
    }
    if (line.startsWith("#")) continue;
    if (!pending) continue;
    const info = inspectStreamUrl(line, options);
    if (info) {
      items.push({
        rawGroup: pending.group,
        rawName: pending.name,
        tvgId: pending.tvgId,
        resolutionHint: extractResolutionHint(pending.rawDisplay || pending.name),
        ...info,
      });
    }
    pending = null;
  }
  return items;
}

function parseExtinf(line) {
  const comma = line.indexOf(",");
  const display = comma >= 0 ? line.slice(comma + 1).trim() : "";
  const attrs = comma >= 0 ? line.slice(0, comma) : line;
  const tvgName = extractAttr(attrs, "tvg-name");
  const group = extractAttr(attrs, "group-title") || "其他";
  const tvgId = extractAttr(attrs, "tvg-id");
  const name = cleanName(tvgName || display);
  if (!name) return null;
  return { group: cleanName(group) || "其他", name, rawDisplay: display || tvgName, tvgId };
}

function extractAttr(text, name) {
  const regex = new RegExp(`(?:^|\\s)${name}="([^"]*)"`, "i");
  const match = regex.exec(text);
  return match ? match[1].trim() : "";
}

function parseGenreTxt(lines, options) {
  const items = [];
  let currentGroup = null;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const comma = line.indexOf(",");
    if (comma <= 0 || comma === line.length - 1) continue;
    const name = cleanName(line.slice(0, comma)).replace(LEADING_DIGITS_BEFORE_CCTV, "");
    const sourcePart = line.slice(comma + 1).trim();
    if (!name) continue;
    if (sourcePart.toLowerCase() === "#genre#") {
      currentGroup = name;
      continue;
    }
    if (!currentGroup) continue;
    for (const candidate of sourcePart.split("#")) {
      const urlPart = candidate.split("$")[0].trim();
      const info = inspectStreamUrl(urlPart, options);
      if (!info) continue;
      items.push({
        rawGroup: currentGroup,
        rawName: name,
        tvgId: "",
        resolutionHint: extractResolutionHint(name),
        ...info,
      });
    }
  }
  return items;
}

function cleanName(value) {
  return String(value ?? "")
    .replace(/<[^>]*>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .trim();
}
