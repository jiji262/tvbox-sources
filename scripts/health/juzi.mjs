import { request, safeUrl, ProbeError } from "./http.mjs";
import { createSecurity } from "./juzi-security.mjs";
import { decode, bytes, text, number, messages } from "./proto.mjs";
import { probeMedia } from "./media.mjs";

const MAX_SAMPLES = 3;
const MAX_EPISODES = 2;
const MAX_HUAYI_TITLES = 3;
const JZ_CATEGORIES = [null, 20, 21, 22, 23];
const HUAYI_MOVIE = 21;
const HUAYI_CATEGORIES = [HUAYI_MOVIE, 22, 30, 25, 26, 27];
const PAGE_SIZE = 20;
const FORBIDDEN_HEADERS = new Set(["host", "range", "connection", "content-length", "transfer-encoding", "accept-encoding"]);

export function createJuziProbe(config, discovery, options = {}) {
  const security = createSecurity(config);
  const read = options.request ?? request;
  const huayi = config.mode === "appdrama";
  const remote = huayi ? [] : discovery?.bootstrapUrls ?? [];
  const urls = [...new Set([...remote, ...(config.bootstrapUrls ?? [])])];
  const cache = new Map();
  let samples;
  let session;
  async function prepare() {
    for (const [index, url] of urls.entries()) {
      let stage = "discovery";
      try {
        if (safeUrl(url).protocol !== "https:") continue;
        const data = JSON.parse((await read(url)).bytes.toString());
        if (data.enabled !== true) continue;
        const domain = safeUrl(data.domain);
        if (!huayi) domain.protocol = "https:";
        domain.pathname = "/"; domain.search = ""; domain.hash = "";
        stage = "handshake";
        const response = await read(new URL("/api/v5/find/app/zone", domain).toString(),
          { body: security.bootstrap(), headers: security.headers() });
        session = { domain, key: security.secondary(unwrap(response.bytes)) };
        return;
      } catch (error) {
        console.warn(JSON.stringify({ stage, bootstrapIndex: index, code: discoveryFailureCode(error) }));
      }
    }
    throw new ProbeError("bootstrap", "jz_bootstrap_failed");
  }
  async function load(endpoint, params, signal) {
    signal?.throwIfAborted();
    if (!session) throw new ProbeError("bootstrap", "jz_not_prepared");
    const response = await read(new URL(endpoint, session.domain).toString(), {
      body: security.body(params), headers: security.headers(session.key), signal,
    });
    return decode(unwrap(response.bytes));
  }
  const catalog = (endpoint, params) => {
    const id = endpoint + JSON.stringify(params);
    if (!cache.has(id)) cache.set(id, load(endpoint, params));
    return cache.get(id);
  };
  const getSamples = () => samples ??= sampleMovies(catalog, huayi);
  return { prepare, warmup: getSamples, probe: (line, probeOptions = {}) =>
    probeChannel(line, { catalog, load, read, getSamples, huayi, ...probeOptions }) };
}

function discoveryFailureCode(error) {
  if (error instanceof ProbeError) return error.code;
  if (/^[A-Z_0-9]{1,64}$/.test(error.cause?.code)) return error.cause.code;
  return error instanceof SyntaxError ? "invalid_response_format" : "network_or_protocol_error";
}

function unwrap(data) {
  const response = decode(data);
  if (number(response, 1) !== 200) throw new ProbeError("catalog", "jz_response_error");
  return bytes(response, 3);
}

async function checkSearch(catalog, movie) {
  const search = await catalog("/api/proto/v5/drama/search",
    { page: "1", pagesize: String(PAGE_SIZE), searchKeys: text(movie, 5) });
  if (!messages(search, 1).length) throw new ProbeError("search", "empty_search");
}

async function matchingEpisodes(movie, channel, { catalog, signal, searchFirst }) {
  if (searchFirst) await checkSearch(catalog, movie);
  signal?.throwIfAborted();
  const detail = await catalog("/api/proto/v5/drama/getDetail", { id: String(number(movie, 3)) });
  signal?.throwIfAborted();
  return messages(detail, 29).filter(episode => text(episode, 9) === channel && text(episode, 4));
}

async function probeChannel(line, context) {
  const { catalog, load, read, signal, getSamples, huayi, onSample } = context;
  signal?.throwIfAborted();
  const channel = /^juzi_([A-Za-z0-9_][A-Za-z0-9_.-]{0,58})$/.exec(line.id)?.[1];
  if (!channel) throw new ProbeError("catalog", "invalid_jz_channel");
  let failure = new ProbeError("details", "no_channel_sample");
  let matched = 0;
  const searchFirst = !huayi && line.searchable !== false;
  const searchAfterMatch = huayi && line.searchable !== false;
  const maxTitles = huayi ? MAX_HUAYI_TITLES : Infinity;
  for (const movie of await getSamples()) {
    if (matched >= maxTitles) break;
    signal?.throwIfAborted();
    try {
      const episodes = await matchingEpisodes(movie, channel, { catalog, signal, searchFirst });
      if (!episodes.length) continue;
      onSample?.();
      matched++;
      if (searchAfterMatch) await checkSearch(catalog, movie);
      await probeEpisodes(episodes, { channel, load, read, signal });
      return {};
    } catch (error) { signal?.throwIfAborted(); failure = error; }
  }
  throw failure;
}

async function sampleMovies(catalog, huayi) {
  const samples = new Map();
  let extraMovies = [];
  for (const typeId of huayi ? HUAYI_CATEGORIES : JZ_CATEGORIES) {
    try {
      const params = { page: "1", pagesize: String(PAGE_SIZE), ...(typeId ? { typeId1: String(typeId) } : {}) };
      const listing = await catalog("/api/proto/v5/drama/category", params);
      const movies = messages(listing, 1);
      for (const movie of movies.slice(0, MAX_SAMPLES)) samples.set(number(movie, 3), movie);
      if (huayi && typeId === HUAYI_MOVIE) extraMovies = movies.slice(MAX_SAMPLES, PAGE_SIZE);
    } catch { /* 其他分类仍可提供测试样本。 */ }
  }
  // R 等稀疏渠道在常规样本中可能缺席，复用电影页剩余条目兜底。
  for (const movie of extraMovies) samples.set(number(movie, 3), movie);
  if (!samples.size) throw new ProbeError("catalog", "no_catalog_sample");
  return [...samples.values()];
}

async function probeEpisodes(episodes, { channel, load, read, signal }) {
  let failure = new ProbeError("media", "no_playable_episode");
  for (const episode of episodes.slice(0, MAX_EPISODES)) {
    signal?.throwIfAborted();
    try {
      const playUrl = new URLSearchParams({ x: text(episode, 4) }).toString().slice(2);
      const media = await load("/api/proto/v5/videoUsableUrl", { vodPlayFrom: channel, playUrl }, signal);
      const headers = Object.fromEntries(messages(media, 6)
        .map((entry) => [text(entry, 1), text(entry, 2)]).filter(([name]) => !FORBIDDEN_HEADERS.has(name.toLowerCase())));
      await probeMedia(text(media, 1), { headers, signal, request: read });
      return;
    } catch (error) { failure = error; }
  }
  throw failure;
}
