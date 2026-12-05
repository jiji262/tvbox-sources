import { createDecipheriv } from "node:crypto";
import { isIP } from "node:net";
import { safeUrl } from "../health/http.mjs";

const MAX_REDIRECTS = 5;
const MAX_PLAYLIST_DEPTH = 3;
const PLAYLIST_MAX_BYTES = 256 * 1024;
const MEDIA_SAMPLE_BYTES = 128 * 1024;
const MEDIA_READ_MAX_MS = 2500;
const TS_PACKET_BYTES = 188;
const USER_AGENT = "Lavf/58.76.100";

const PLACEHOLDER_HOSTS = new Set(["yun2.jiexicn.top"]);

export class LiveProbeError extends Error {
  constructor(stage, code, { hostError = false } = {}) {
    super(code);
    this.stage = stage;
    this.code = code;
    this.hostError = hostError;
  }
}

/**
 * L1 直播流探活：跟随重定向并做 SSRF 校验，验证真实 HLS 分片或直连 TS/FLV/fMP4 媒体流，
 * 返回首字节延迟（ttfbMs）与实测吞吐速率（speedKbps）。
 */
export async function probeLiveStream(url, options = {}) {
  const started = Date.now();
  const timeoutMs = options.timeoutMs ?? 5000;
  const totalTimeoutMs = options.totalTimeoutMs ?? 9000;
  const allowPrivate = options.allowPrivate === true;
  const fetchImpl = options.fetch ?? fetch;
  const totalSignal = AbortSignal.any([options.signal, AbortSignal.timeout(totalTimeoutMs)].filter(Boolean));

  try {
    let currentUrl = url;
    let firstTtfbMs = null;

    for (let depth = 0; depth < MAX_PLAYLIST_DEPTH; depth++) {
      const response = await fetchStream(currentUrl, {
        fetchImpl, timeoutMs, signal: totalSignal, allowPrivate,
        maxBytes: PLAYLIST_MAX_BYTES, maxReadMs: MEDIA_READ_MAX_MS,
        stopOnMediaBytes: MEDIA_SAMPLE_BYTES,
      });
      if (firstTtfbMs === null) firstTtfbMs = response.ttfbMs;

      const contentType = (response.contentType ?? "").toLowerCase();
      if (isRejectedContentType(contentType)) {
        throw new LiveProbeError("media", "rejected_content_type");
      }

      const textHead = response.bytes.subarray(0, 512).toString("utf8").replace(/^\uFEFF/, "").trimStart();
      if (looksLikeHtmlOrJson(textHead)) {
        throw new LiveProbeError("media", "html_or_json_body");
      }

      if (textHead.startsWith("#EXTM3U")) {
        const parsed = parseHlsPlaylist(response.bytes.toString("utf8").replace(/^\uFEFF/, ""), response.finalUrl);
        if (parsed.type === "master") {
          currentUrl = parsed.targetUrl;
          continue;
        }
        if (!parsed.segmentUrl) {
          throw new LiveProbeError("media", "empty_playlist");
        }
        const segment = await fetchStream(parsed.segmentUrl, {
          fetchImpl, timeoutMs, signal: totalSignal, allowPrivate,
          maxBytes: MEDIA_SAMPLE_BYTES, maxReadMs: MEDIA_READ_MAX_MS,
          stopOnMediaBytes: MEDIA_SAMPLE_BYTES,
        });
        let mediaBytes = segment.bytes;
        if (parsed.aesKey) {
          mediaBytes = await decryptAes128(mediaBytes, parsed.aesKey, {
            fetchImpl, timeoutMs, signal: totalSignal, allowPrivate,
          });
        }
        const format = detectMediaFormat(mediaBytes);
        if (!format) {
          throw new LiveProbeError("media", "invalid_segment_data");
        }
        return {
          ok: true,
          protocol: `hls-${format}`,
          ttfbMs: firstTtfbMs,
          speedKbps: segment.speedKbps,
          finalUrl: response.finalUrl,
          finalIpVersion: detectUrlIpVersion(segment.finalUrl) === "v6" ? "v6" : detectUrlIpVersion(response.finalUrl),
          elapsedMs: Date.now() - started,
        };
      }

      // 非 M3U8：直接校验裸流（MPEG-TS / FLV / fMP4）
      const format = detectMediaFormat(response.bytes);
      if (!format) {
        throw new LiveProbeError("media", "invalid_stream_data");
      }
      return {
        ok: true,
        protocol: `direct-${format}`,
        ttfbMs: firstTtfbMs,
        speedKbps: response.speedKbps,
        finalUrl: response.finalUrl,
        finalIpVersion: detectUrlIpVersion(response.finalUrl),
        elapsedMs: Date.now() - started,
      };
    }

    throw new LiveProbeError("media", "playlist_too_deep");
  } catch (error) {
    if (error instanceof LiveProbeError) {
      return {
        ok: false,
        stage: error.stage,
        code: error.code,
        hostError: error.hostError,
        elapsedMs: Date.now() - started,
      };
    }
    const classified = classifyNetworkError(error);
    return {
      ok: false,
      stage: "request",
      code: classified.code,
      hostError: classified.hostError,
      elapsedMs: Date.now() - started,
    };
  }
}

async function fetchStream(rawUrl, { fetchImpl, timeoutMs, signal, allowPrivate, maxBytes, maxReadMs, stopOnMediaBytes }) {
  let current = checkUrl(rawUrl, allowPrivate);
  rejectPlaceholder(current);

  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
    const reqStart = Date.now();
    const reqSignal = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)].filter(Boolean));
    const response = await fetchImpl(current, {
      method: "GET",
      headers: {
        "User-Agent": USER_AGENT,
        Accept: "*/*",
      },
      redirect: "manual",
      signal: reqSignal,
    });
    const ttfbMs = Math.max(1, Date.now() - reqStart);

    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel();
      const location = response.headers.get("location");
      if (!location) throw new LiveProbeError("request", "redirect_without_location");
      current = checkUrl(new URL(location, current).toString(), allowPrivate);
      rejectPlaceholder(current);
      continue;
    }

    if (!response.ok) {
      await response.body?.cancel();
      throw new LiveProbeError("request", `http_${response.status}`);
    }

    const contentType = response.headers.get("content-type") ?? "";
    const isPlaylistType = /mpegurl|m3u8|text\/plain/i.test(contentType);
    const limit = isPlaylistType ? maxBytes : Math.min(maxBytes, stopOnMediaBytes ?? maxBytes);
    const readStart = Date.now();
    const bytes = await readBounded(response, limit, maxReadMs);
    const readDurationMs = Math.max(1, Date.now() - readStart);
    const speedKbps = Math.round((bytes.length / 1024) / (readDurationMs / 1000));

    return {
      bytes,
      status: response.status,
      contentType,
      finalUrl: current.toString(),
      ttfbMs,
      speedKbps,
    };
  }

  throw new LiveProbeError("request", "too_many_redirects");
}

async function readBounded(response, limitBytes, maxReadMs) {
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  const deadline = Date.now() + maxReadMs;
  try {
    while (total < limitBytes) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      const readPromise = reader.read();
      const { value, done } = await raceTimeout(readPromise, remaining);
      if (done || !value) break;
      const slice = value.subarray(0, limitBytes - total);
      chunks.push(slice);
      total += slice.length;
      // 读到足够判断文本/M3U8 以外的数据且超过时间片也及时收手
      if (total >= limitBytes) break;
    }
  } catch (error) {
    // 若已经读到了足够判定格式的数据，提前超时不算失败
    if (total === 0) throw error;
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks);
}

function raceTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ done: true, value: null }), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function checkUrl(rawUrl, allowPrivate) {
  if (allowPrivate) {
    const parsed = new URL(rawUrl);
    if (!["http:", "https:"].includes(parsed.protocol)) {
      throw new LiveProbeError("request", "unsafe_url");
    }
    return parsed;
  }
  try {
    return safeUrl(rawUrl);
  } catch {
    throw new LiveProbeError("request", "unsafe_url");
  }
}

function rejectPlaceholder(url) {
  if (PLACEHOLDER_HOSTS.has(url.hostname) && url.pathname === "/api/zhuanma/index.m3u8") {
    throw new LiveProbeError("media", "transcoding_placeholder");
  }
}

function isRejectedContentType(contentType) {
  return contentType.includes("text/html")
    || contentType.includes("application/json")
    || contentType.includes("image/");
}

function looksLikeHtmlOrJson(textHead) {
  if (!textHead) return false;
  return /^(?:<!doctype\s+html|<html|<head|<body|<script|\{)/i.test(textHead);
}

export function parseHlsPlaylist(text, baseUrl) {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);

  // Master Playlist：优先选择码率最高的子流
  if (lines.some((line) => line.startsWith("#EXT-X-STREAM-INF:"))) {
    let bestUrl = null;
    let bestBandwidth = -1;
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i].startsWith("#EXT-X-STREAM-INF:")) continue;
      const bwMatch = /BANDWIDTH=(\d+)/i.exec(lines[i]);
      const bandwidth = bwMatch ? Number(bwMatch[1]) : 0;
      const nextUri = lines.slice(i + 1).find((line) => !line.startsWith("#"));
      if (nextUri && bandwidth >= bestBandwidth) {
        bestBandwidth = bandwidth;
        bestUrl = new URL(nextUri, baseUrl).toString();
      }
    }
    if (bestUrl) return { type: "master", targetUrl: bestUrl };
  }

  // Media Playlist：提取所有分片，取最后一个（最新直播分片）
  const segments = [];
  let mediaSequence = 0;
  let currentKey = null;
  for (const line of lines) {
    if (line.startsWith("#EXT-X-MEDIA-SEQUENCE:")) {
      const seq = Number(line.slice("#EXT-X-MEDIA-SEQUENCE:".length).trim());
      if (Number.isFinite(seq) && seq >= 0) mediaSequence = seq;
    } else if (line.startsWith("#EXT-X-KEY:")) {
      currentKey = line;
    } else if (!line.startsWith("#")) {
      segments.push({
        uri: new URL(line, baseUrl).toString(),
        keyLine: currentKey,
        sequence: mediaSequence + segments.length,
      });
    }
  }

  if (segments.length === 0) return { type: "media", segmentUrl: null, aesKey: null };
  const chosen = segments[segments.length - 1];
  let aesKey = null;
  if (chosen.keyLine && chosen.keyLine.includes("METHOD=AES-128")) {
    const uriMatch = /URI="([^"]+)"/.exec(chosen.keyLine);
    const ivMatch = /IV=0x([a-fA-F0-9]+)/.exec(chosen.keyLine);
    if (uriMatch) {
      aesKey = {
        keyUrl: new URL(uriMatch[1], baseUrl).toString(),
        ivHex: ivMatch ? ivMatch[1] : BigInt(chosen.sequence).toString(16),
      };
    }
  }
  return { type: "media", segmentUrl: chosen.uri, aesKey };
}

async function decryptAes128(bytes, aesKey, { fetchImpl, timeoutMs, signal, allowPrivate }) {
  const keyResp = await fetchStream(aesKey.keyUrl, {
    fetchImpl, timeoutMs, signal, allowPrivate, maxBytes: 32, maxReadMs: timeoutMs, stopOnMediaBytes: 32,
  });
  if (keyResp.bytes.length !== 16) {
    throw new LiveProbeError("media", "invalid_hls_key");
  }
  const usable = bytes.subarray(0, bytes.length - (bytes.length % 16));
  if (usable.length < 16) throw new LiveProbeError("media", "invalid_segment_data");
  const iv = Buffer.from(aesKey.ivHex.padStart(32, "0").slice(-32), "hex");
  const decipher = createDecipheriv("aes-128-cbc", keyResp.bytes, iv).setAutoPadding(false);
  return decipher.update(usable);
}

/** 识别真实视频封装：MPEG-TS、FLV 或 fMP4。 */
export function detectMediaFormat(bytes) {
  if (!bytes || bytes.length < 12) return null;
  // FLV: "FLV\x01"
  if (bytes[0] === 0x46 && bytes[1] === 0x4c && bytes[2] === 0x56 && bytes[3] === 0x01) {
    return "flv";
  }
  // fMP4 / MP4 box
  const boxType = bytes.toString("ascii", 4, 8);
  if (boxType === "ftyp" || boxType === "styp" || boxType === "moof" || boxType === "sidx") {
    return "mp4";
  }
  // MPEG-TS: 连续 3 个 188 字节对齐的 0x47 同步字节（或扫描前 4KB 找对齐点）
  const scanLimit = Math.min(bytes.length - TS_PACKET_BYTES * 2, 4096);
  for (let i = 0; i < scanLimit; i++) {
    if (bytes[i] === 0x47
      && bytes[i + TS_PACKET_BYTES] === 0x47
      && bytes[i + TS_PACKET_BYTES * 2] === 0x47) {
      return "ts";
    }
  }
  return null;
}

function detectUrlIpVersion(rawUrl) {
  try {
    const host = new URL(rawUrl).hostname.replace(/^\[|\]$/g, "").toLowerCase();
    return isIP(host) === 6 ? "v6" : "v4";
  } catch {
    return "v4";
  }
}

function classifyNetworkError(error) {
  const name = error?.name ?? "";
  const causeCode = error?.cause?.code ?? error?.code ?? "";
  const message = String(error?.message ?? "");
  if (name === "TimeoutError" || name === "AbortError" || /timeout|aborted/i.test(message)) {
    return { code: "timeout", hostError: true };
  }
  if (["ENOTFOUND", "EAI_AGAIN"].includes(causeCode)) {
    return { code: "dns_error", hostError: true };
  }
  if (["ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH"].includes(causeCode)) {
    return { code: "connect_refused", hostError: true };
  }
  if (["ECONNRESET", "ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_SOCKET"].includes(causeCode)) {
    return { code: "connect_error", hostError: true };
  }
  if (/CERT|TLS|SSL/i.test(causeCode) || /certificate|tls|ssl/i.test(message)) {
    return { code: "tls_error", hostError: true };
  }
  return { code: "network_error", hostError: false };
}
