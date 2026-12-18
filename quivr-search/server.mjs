// Same-origin app entrypoint. Core credentials and corpus scope stay server-side.
import http from "node:http";
import https from "node:https";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import zlib from "node:zlib";
import { readFile, readdir, rename, writeFile } from "node:fs/promises";
import { dirname, extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { feedGuard, parseSuggestions } from "./feeds.mjs";
import { createFeed } from "./feed.mjs";
import { boundsOf, createCatalog, statsQuery, topicsQuery } from "./catalog.mjs";
import { alertRoutes } from "./alerts.mjs";
import { createAdmin } from "./admin.mjs";
import { createPhaseWindow } from "./phases.mjs";
import { activePlugins } from "./admin-plugins.mjs";
import { corporaPicker, createViews } from "./views.mjs";
import { HOME_NAME, homeCorpora } from "./corpora.mjs";
import { createExplorer, createHistory, FROM_SEARCH_CACHE, predicatesOf } from "./explore.mjs";
import { serializeError } from "./search-request.mjs";
import { createImages } from "./images.mjs";
import { createMediaUpload } from "./media-upload.mjs";
import { createPartContent } from "./part-content.mjs";
import { createRecordReads } from "./record-reads.mjs";
import { buildPageCsp, parseThumbnailImgOrigins } from "./csp.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "dist");
const core = process.env.QUIVR_API_URL?.replace(/\/$/, "");
const key = process.env.QUIVR_API_KEY;
const rawAdminURL = (process.env.QUIVR_ADMIN_URL || "").trim();
const rawAdminKey = (process.env.QUIVR_ADMIN_KEY || "").trim();
if (Boolean(rawAdminURL) !== Boolean(rawAdminKey))
  throw new Error(
    "Configure QUIVR_ADMIN_URL and QUIVR_ADMIN_KEY together, or omit both",
  );
const adminCore = rawAdminURL ? rawAdminURL.replace(/\/$/, "") : core;
const adminKey = rawAdminKey || key;
const password = process.env.APP_PASSWORD;
const host = process.env.HOST || "127.0.0.1";
const port = Number(process.env.PORT || 5183);
const secure = process.env.APP_SECURE_COOKIE === "true";
// Tests only: how long the Admin tab reuses a read of the engine's rollups.
const statsMs = Number(process.env.APP_STATS_MS);
if (!core || !key || (!password && host !== "127.0.0.1"))
  throw new Error(
    "Configure QUIVR_API_URL, QUIVR_API_KEY and APP_PASSWORD for public serving",
  );
// The home corpus, and the other corpora the app reads (THE-1171): searched,
// followed in the feed and browsed in the Explorer, never written to. A corpus
// that stops being read takes its feed, index and Admin view with it.
const corpora = homeCorpora({
  upstream: (...args) => upstream(...args),
  configured: process.env.QUIVR_APP_CORPORA,
  onDropped: (ids) => {
    const dropped = new Set(ids);
    recordReads.dropCorpora(dropped);
    searchProfiles = undefined;
    logoOwnershipRevision++;
    for (const [id, owner] of logoOwners) {
      if (dropped.has(owner.corpusId)) logoOwners.delete(id);
    }
    partContent.dropCorpora(dropped);
    explorer.dropCorpora(dropped);
    images.dropCorpora(dropped);
    for (const id of ids) {
      liveFeeds.get(id)?.stop();
      liveFeeds.delete(id);
      catalogs.delete(id);
      if (admin?.corpus === id) admin = undefined;
    }
    for (const [recordId, entry] of recordCorpora) {
      if (dropped.has(entry.corpusId)) recordCorpora.delete(recordId);
    }
  },
});
// Sources (THE-732): feed discovery under the private-address refusal,
// deployment-provided suggestions, and removed sources hidden from lists.
const feeds = feedGuard({
  privateOrigins: (process.env.APP_FEED_PRIVATE_ORIGINS || "").split(","),
});
const suggestions = parseSuggestions(
  process.env.APP_FEED_SUGGESTIONS,
  console.warn,
);
// Source logos: the icon of the site behind each RSS source, fetched under
// the same refusal and served from this origin (the page's CSP keeps images
// same-origin). Kept a day once found, an hour when the site has none.
const LOGO_TTL = 86400000;
const LOGO_MISS_TTL = 3600000;
const MAX_LOGOS = 200;
const MAX_LOGO_CACHE_BYTES = 16 << 20;
const logos = new Map();
const logoOwners = new Map();
const LOGO_OWNER_TTL = 60_000;
let logoOwnershipRevision = 0;
let logoBytes = 0;
function evictLogo(key) {
  logoBytes -= logos.get(key)?.logo?.bytes.length || 0;
  logos.delete(key);
}
function logoFor(feedURL) {
  const known = logos.get(feedURL);
  if (known && (known.pending || Date.now() < known.until)) return known.pending || known.logo;
  const pending = feeds
    .logo(feedURL)
    .catch(() => null)
    .then((logo) => {
      evictLogo(feedURL);
      logos.set(feedURL, { logo, until: Date.now() + (logo ? LOGO_TTL : LOGO_MISS_TTL) });
      logoBytes += logo?.bytes.length || 0;
      // Oldest first, until both the count and the bytes fit.
      for (const [key, entry] of logos) {
        if (logos.size <= MAX_LOGOS && logoBytes <= MAX_LOGO_CACHE_BYTES) break;
        if (key !== feedURL && !entry.pending) evictLogo(key);
      }
      return logo;
    });
  evictLogo(feedURL);
  logos.set(feedURL, { pending });
  return pending;
}
const stateFile = process.env.APP_STATE_FILE;
let removed = new Set();
// Alerts (THE-734) created by the app, oldest first, and when each was
// created here: the core does not date Subscriptions.
let alertIDs = [];
// Keyed by ids and namespaces people choose: maps without a prototype, so
// a namespace such as "__proto__" is an ordinary key.
let alertDates = Object.create(null);
// Names people gave their sources, by Source Namespace: the core names a
// source by its namespace only, which Records and alerts already use.
let sourceNames = Object.create(null);
if (stateFile)
  try {
    const saved = JSON.parse(await readFile(stateFile, "utf8"));
    removed = new Set(saved.removed || []);
    alertIDs = Array.isArray(saved.alerts) ? saved.alerts : [];
    if (saved.created && typeof saved.created === "object")
      alertDates = Object.assign(Object.create(null), saved.created);
    if (saved.names && typeof saved.names === "object")
      sourceNames = Object.assign(Object.create(null), saved.names);
  } catch (error) {
    if (error.code !== "ENOENT")
      console.warn("APP_STATE_FILE is unreadable; starting empty.");
  }
async function saveState() {
  if (!stateFile) return;
  const data = JSON.stringify({
    removed: [...removed],
    alerts: alertIDs,
    created: alertDates,
    names: sourceNames,
  });
  try {
    await writeFile(stateFile + ".tmp", data);
    await rename(stateFile + ".tmp", stateFile);
  } catch {
    // The removal still holds in memory until the next restart.
    console.warn("APP_STATE_FILE could not be written.");
  }
}
let admin;
// The phases of the searches this facade relayed, for the Admin tab.
const searchPhases = createPhaseWindow();
// One feed and one index per corpus read, made on first use.
const liveFeeds = new Map();
const catalogs = new Map();
// The Versions the app read of each Record, for the Explorer's history.
const history = createHistory();
const recordReads = createRecordReads();
// Every article of a corpus, indexed for the app's numbers (THE-1038).
// Alerts watch the home corpus only.
const catalogFor = (corpus) => {
  if (!catalogs.has(corpus))
    catalogs.set(
      corpus,
      createCatalog({
        upstream,
        corpus,
        caught: () => (corpus === corpora.home() ? alerts.matched(corpus) : {}),
        ready: () => feedFor(corpus).ready(),
        // Reuse the records and versions the feed, Explorer and Images readers
        // already cached instead of reading each Version again for the index.
        records: recordReads,
      }),
    );
  return catalogs.get(corpus);
};
const feedFor = (corpus) => {
  if (!liveFeeds.has(corpus))
    liveFeeds.set(
      corpus,
      createFeed({
        core,
        key,
        corpus,
        upstream,
        index: catalogFor(corpus),
        onVersion: history.note,
        records: recordReads,
      }),
    );
  return liveFeeds.get(corpus);
};
// The index, with the feed's change stream keeping it current.
const indexFor = (corpus) => {
  feedFor(corpus).start();
  return catalogFor(corpus);
};
const readable = (options) => corpora.readable(options);
const UPLOAD_ROUTES = {
  "/app/uploads/image": "image",
  "/app/uploads/audio": "audio",
  "/app/uploads/document": "document",
};
const uploadMedia = createMediaUpload({
  upstream,
  written,
  // Queries read any corpus the app reads; additions go to My documents or one of its folders.
  async authorizeCorpus(mode, requested, home) {
    const corpus = requested || home;
    const allowed = mode === "query" ? (await readable()).includes(corpus) : await corpora.writable(corpus);
    if (!allowed) throw fail(403, "Corpus not allowed.");
    return corpus;
  },
});
const picked = corporaPicker({ readable, home: corpora.home });
const views = createViews({ feedFor, indexFor, upstream });
const explorer = createExplorer({
  upstream: (...args) => upstream(...args),
  readable,
  picked,
  home: corpora.home,
  history,
  records: recordReads,
  profiles: () => profiles("/v0/search/profiles"),
  facetAccuracy: process.env.QUIVR_APP_FACET_ACCURACY,
});
const thumbnailImgOrigins = parseThumbnailImgOrigins(
  process.env.QUIVR_THUMBNAIL_IMG_ORIGINS,
  (token) =>
    console.warn(
      `QUIVR_THUMBNAIL_IMG_ORIGINS: ignoring invalid origin ${JSON.stringify(token)}`,
    ),
);
const pageCsp = buildPageCsp(thumbnailImgOrigins);
const images = createImages({
  upstream: (...args) => upstream(...args),
  readable,
  history,
  records: recordReads,
  thumbnailOrigins: thumbnailImgOrigins,
});
// The plugins the engine runs, for the Admin tab's Plugins section (THE-797).
const plugins = activePlugins({ upstream: (...args) => upstream(...args) });
// The Admin tab (THE-796) follows the Feed's change stream of the home corpus.
const adminFor = (corpus) =>
  (admin ||= {
    corpus,
    view: createAdmin({
      upstream,
      corpus,
      follow: (watcher) => feedFor(corpus).watch(watcher),
      statsMs: statsMs > 0 ? statsMs : undefined,
    }),
  }).view;
const alerts = alertRoutes({
  records: recordReads,
  upstream: (...args) => upstream(...args),
  jsonBody: (req) => jsonBody(req),
  fail: (status, message) => fail(status, message),
  evaluator: process.env.QUIVR_APP_ALERTS_EVALUATOR,
  owner: "quivr-web-app",
  // Described alerts (THE-763) need a classifier behind the alerts plugin; the
  // deployment says so here rather than the facade probing the core with a
  // throwaway Subscription.
  described: ["1", "true"].includes(process.env.APP_DESCRIBED_ALERTS || ""),
  registry: {
    ids: () => [...alertIDs],
    created: (id) => alertDates[id],
    add: async (ids, at) => {
      alertIDs = [...alertIDs, ...ids.filter((id) => !alertIDs.includes(id))];
      if (at) for (const id of ids) alertDates[id] ||= at;
      await saveState();
    },
    remove: async (ids) => {
      alertIDs = alertIDs.filter((id) => !ids.includes(id));
      for (const id of ids) delete alertDates[id];
      await saveState();
    },
  },
});
const equal = (a, b) =>
  timingSafeEqual(
    createHash("sha256").update(a).digest(),
    createHash("sha256").update(b).digest(),
  );
const sign = (value) =>
  createHmac("sha256", key + (password || ""))
    .update("quivr-app-session:" + value)
    .digest("hex");
const fail = (status, message) => Object.assign(new Error(message), { status });
// A write for a home corpus that is no longer the app's (its databases were
// reset): the page reloads its session on this code.
const changed = () =>
  Object.assign(fail(409, "My documents was reset. The page is reloading."), {
    code: "home_corpus_changed",
  });
// The engine's answer to a write on the home corpus; a 404 because the
// corpus is gone forgets it.
async function written(response) {
  if ([404, 409].includes(response.status) && !(await corpora.confirm({ fresh: true }))) throw changed();
  return response;
}
async function jsonBody(req) {
  if (!req.headers["content-type"]?.startsWith("application/json"))
    throw fail(415, "JSON request expected.");
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1 << 20) throw fail(413, "The text is too large.");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw fail(400, "Invalid request.");
  }
}
// What the request being answered waited on in the core, for its
// Server-Timing header: calls made and time spent in them.
const coreTime = new AsyncLocalStorage();
async function upstream(path, method = "GET", body, timeout = 8000, signal) {
  const spent = coreTime.getStore();
  const started = performance.now();
  try {
    return await upstreamCall(path, method, body, timeout, signal);
  } catch (error) {
    signal?.throwIfAborted();
    throw error;
  } finally {
    if (spent) {
      spent.calls++;
      spent.ms += performance.now() - started;
    }
  }
}
function readBounded(stream, limit) {
  return new Promise((resolve, reject) => {
    if (stream.destroyed) {
      reject(stream.errored || new Error("Upstream response closed prematurely"));
      return;
    }
    const chunks = [];
    let size = 0;
    const cleanup = () => {
      stream.off("data", onData);
      stream.off("end", onEnd);
      stream.off("error", onError);
      stream.off("close", onClose);
    };
    const onData = (chunk) => {
      size += chunk.length;
      if (size > limit) {
        cleanup();
        stream.on("error", () => {});
        stream.destroy();
        reject(
          Object.assign(fail(502, "Invalid response from the engine."), {
            oversized: true,
          }),
        );
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => {
      cleanup();
      resolve(chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, size));
    };
    const onError = (error) => {
      cleanup();
      reject(error);
    };
    const onClose = () => {
      if (!stream.readableEnded) {
        cleanup();
        reject(stream.errored || new Error("Upstream response closed prematurely"));
      }
    };
    stream.on("data", onData);
    stream.on("end", onEnd);
    stream.on("error", onError);
    stream.on("close", onClose);
  });
}
async function upstreamCall(path, method, body, timeout, signal) {
  const isAdmin = path === "/v0/admin" || path.startsWith("/v0/admin/");
  const targetCore = isAdmin ? adminCore : core;
  const targetKey = isAdmin ? adminKey : key;
  const response = await coreRequest(targetCore + path, {
    method,
    headers: {
      Authorization: `Bearer ${targetKey}`,
      "Content-Type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout),
    web: false,
  });
  // One lookup answers up to 100 Records and Versions, each read alone
  // within the 2 MiB bound; a larger answer is dropped and the Explorer
  // reads them one by one instead.
  const limit = path === "/v0/records/lookup" ? 32 << 20 : 2 << 20;
  const raw = await readBounded(response.body, limit);
  const data = JSON.parse(raw.toString("utf8"));
  const rawTiming = response.headers["server-timing"];
  return {
    status: response.status,
    data,
    serverTiming:
      rawTiming == null
        ? null
        : Array.isArray(rawTiming)
          ? rawTiming.join(", ")
          : rawTiming,
  };
}
// A single revalidation owns the profile snapshot for this engine key.
const PROFILE_FRESH_MS = 60_000;
const PROFILE_STALE_MS = 5 * 60_000;
let searchProfiles;
function profiles(path) {
  const entry = searchProfiles ??= {};
  const age = Date.now() - entry.readAt;
  if (age < PROFILE_FRESH_MS) return entry.response;
  entry.pending ??= upstream(path).then((response) => {
    if (response.status === 200) {
      // Server-Timing describes the current request, not the cached core read.
      entry.response = { status: 200, data: response.data };
      entry.readAt = Date.now();
    }
    return response;
  }).finally(() => {
    entry.pending = undefined;
  });
  if (age < PROFILE_STALE_MS) {
    void entry.pending.catch(() => {});
    return entry.response;
  }
  return entry.pending;
}

// Share one in-flight `start(signal)` among concurrent callers of `key`. A
// caller leaving rejects only its own wait; the shared work is aborted once
// every caller has left before it settled.
function joinFlight(flights, key, start, signal) {
  signal?.throwIfAborted();
  let entry = flights.get(key);
  if (!entry) {
    const controller = new AbortController();
    entry = { controller, waiters: 0, done: false, promise: null };
    flights.set(key, entry);
    const current = entry;
    entry.promise = (async () => {
      try {
        return await start(controller.signal);
      } finally {
        current.done = true;
        if (flights.get(key) === current) flights.delete(key);
      }
    })();
    entry.promise.catch(() => {});
  }
  entry.waiters++;
  let settled = false;
  let rejectWaiter;
  const release = (abortReason) => {
    if (settled) return;
    settled = true;
    if (signal) signal.removeEventListener("abort", onAbort);
    entry.waiters--;
    if (entry.waiters === 0 && abortReason !== undefined && !entry.done) {
      if (flights.get(key) === entry) flights.delete(key);
      entry.controller.abort(abortReason);
    }
  };
  const onAbort = () => {
    const reason = signal.reason;
    release(reason);
    rejectWaiter(reason);
  };
  return new Promise((resolve, reject) => {
    rejectWaiter = reject;
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    entry.promise.then(
      (value) => {
        if (settled) return;
        release();
        resolve(value);
      },
      (error) => {
        if (settled) return;
        release();
        reject(error);
      },
    );
  });
}

const CONTENT_VARIANTS = new Set(["original", "thumbnail", "preview"]);
function decodeSegment(raw) {
  let decoded;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    throw fail(400, "Invalid identifier.");
  }
  if (
    !decoded ||
    decoded === "." ||
    decoded === ".." ||
    decoded.includes("/") ||
    decoded.includes("\\") ||
    /[\x00-\x1f\x7f]/.test(decoded)
  )
    throw fail(400, "Invalid identifier.");
  return decoded;
}
// Node's built-in fetch does not expose its Agent in Node 22. Reuse the
// standard HTTP(S) agents for bounded JSON and part reads. Change streams
// keep their separate transport, so they do not hold these slots open.
const agentOptions = {
  keepAlive: true,
  keepAliveMsecs: 60_000,
  timeout: 60_000,
  maxSockets: 64,
};
const httpAgent = new http.Agent(agentOptions);
const httpsAgent = new https.Agent(agentOptions);
const decompressors = new Map([
  ["br", zlib.createBrotliDecompress],
  ["deflate", zlib.createInflate],
  ["gzip", zlib.createGunzip],
  ["x-gzip", zlib.createGunzip],
]);

function coreRequest(url, { method, headers, body, signal, web = true }) {
  const target = new URL(url);
  const transport = target.protocol === "https:" ? https : http;
  return new Promise((resolve, reject) => {
    const request = transport.request(target, {
      method,
      headers: { "Accept-Encoding": "identity", ...headers },
      signal,
      agent: transport === https ? httpsAgent : httpAgent,
    }, (response) => {
      const status = response.statusCode;
      if (status === 401) {
        searchProfiles = undefined;
        logoOwners.clear();
        logoOwnershipRevision++;
      }
      if (status >= 300 && status < 400 && status !== 304) {
        response.destroy();
        reject(new Error("Unexpected upstream redirect"));
        return;
      }
      const rawEncoding = status === 204 || status === 304 ? "" : response.headers["content-encoding"];
      const codings = rawEncoding
        ? (Array.isArray(rawEncoding) ? rawEncoding.join(",") : rawEncoding)
            .split(",")
            .map((coding) => coding.trim().toLowerCase())
            .filter((coding) => coding && coding !== "identity")
            .reverse()
        : [];
      if (codings.some((coding) => !decompressors.has(coding))) {
        response.destroy();
        reject(new Error("Unsupported upstream content encoding"));
        return;
      }
      let body = response;
      if (codings.length) {
        const decoders = codings.map((coding) => decompressors.get(coding)());
        body = decoders.at(-1);
        void pipeline(response, ...decoders).catch(() => {});
      }
      if (!web) {
        resolve({ status, headers: response.headers, body });
        return;
      }
      resolve({ status, headers: new Headers(response.headers), body: Readable.toWeb(body) });
    });
    request.on("error", (error) => reject(signal?.aborted ? signal.reason : error));
    request.end(body);
  });
}

async function upstreamStream(path, { ifNoneMatch, range, signal, streaming = false } = {}) {
  const headers = {
    Authorization: `Bearer ${key}`,
    ...(ifNoneMatch ? { "If-None-Match": ifNoneMatch } : {}),
    ...(range ? { Range: range } : {}),
  };
  if (!streaming) {
    const timeout = AbortSignal.timeout(30000);
    return coreRequest(core + path, { headers, signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  }
  // An original streams as long as the player reads it, at its pace: only
  // the answer's head is bounded; the reader leaving ends the body.
  const waiting = new AbortController();
  const timer = setTimeout(() => waiting.abort(new DOMException("The upstream did not answer in time.", "TimeoutError")), 30000);
  try {
    return await coreRequest(core + path, { headers, signal: signal ? AbortSignal.any([signal, waiting.signal]) : waiting.signal });
  } finally {
    clearTimeout(timer);
  }
}
const SESSION_COOKIE = "quivr_app=";
function authenticated(req) {
  if (!password) return true;
  const cookie =
    req.headers.cookie
      ?.split("; ")
      .find((value) => value.startsWith(SESSION_COOKIE))
      ?.slice(SESSION_COOKIE.length) || "";
  const [expires, signature = ""] = cookie.split(".");
  return (
    Number(expires) > Date.now() &&
    Number(expires) < Date.now() + 86401000 &&
    equal(signature, sign(expires))
  );
}
// Answers are compressed when the browser accepts it: brotli, else gzip.
const brotli = promisify(zlib.brotliCompress);
const gzip = promisify(zlib.gzip);
const COMPRESS_MIN = 1024;
const ACCEPT_BR = /(?:^|,)\s*br\s*(?:,|$)/i;
const ACCEPT_GZIP = /(?:^|,)\s*gzip\s*(?:,|$)/i;
const ACCEPT_PARAM_SEP = /\s*;\s*/;
const Q_ZERO = /^q=0(\.0*)?$/;
function encoding(req) {
  const raw = req.headers["accept-encoding"];
  if (!raw) return "";
  if (!raw.includes(";")) {
    if (ACCEPT_BR.test(raw)) return "br";
    if (ACCEPT_GZIP.test(raw)) return "gzip";
    return "";
  }
  // Codings the client accepts, "br;q=0" (refused) left out.
  let hasGzip = false;
  for (const part of raw.split(",")) {
    const [name, q] = part.trim().split(ACCEPT_PARAM_SEP);
    if (q && Q_ZERO.test(q)) continue;
    const coding = name.toLowerCase();
    if (coding === "br") return "br";
    if (coding === "gzip") hasGzip = true;
  }
  return hasGzip ? "gzip" : "";
}
async function compress(body, coding) {
  if (coding === "br")
    return brotli(body, {
      params: {
        [zlib.constants.BROTLI_PARAM_QUALITY]: 2,
        [zlib.constants.BROTLI_PARAM_SIZE_HINT]: body.length,
      },
    });
  return gzip(body);
}
const MAX_COMPRESSED_JSON_ENTRIES = 64;
const MAX_COMPRESSED_JSON_BYTES = 4 << 20;
const compressedJson = new Map();
let compressedJsonBytes = 0;
function getCompressedJson(key) {
  const hit = compressedJson.get(key);
  if (!hit) return undefined;
  compressedJson.delete(key);
  compressedJson.set(key, hit);
  return hit;
}
function rememberCompressedJson(key, bytes) {
  if (bytes.length > MAX_COMPRESSED_JSON_BYTES) return;
  const prev = compressedJson.get(key);
  if (prev) {
    compressedJsonBytes -= prev.length;
    compressedJson.delete(key);
  }
  compressedJson.set(key, bytes);
  compressedJsonBytes += bytes.length;
  while (
    compressedJson.size > MAX_COMPRESSED_JSON_ENTRIES ||
    compressedJsonBytes > MAX_COMPRESSED_JSON_BYTES
  ) {
    const oldest = compressedJson.keys().next().value;
    compressedJsonBytes -= compressedJson.get(oldest).length;
    compressedJson.delete(oldest);
  }
}
const tag = (body) =>
  `"${createHash("sha256").update(body).digest("base64url").slice(0, 27)}"`;
const fresh = (req, etag) =>
  (req.headers["if-none-match"] || "")
    .split(",")
    .some((value) => value.trim().replace(/^W\//, "") === etag.replace(/^W\//, ""));
// A JSON answer. A successful read carries an ETag and is revalidated on each
// use, so a browser reading the same snapshot or list again gets a 304; a
// caller may opt a dynamic answer out of that hashing.
async function send(res, status, data, headers = {}, options = {}) {
  const req = res.req;
  const body = Buffer.from(JSON.stringify(data));
  const head = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...headers,
  };
  if (status === 413) head.Connection ??= "close";
  const spent = coreTime.getStore();
  // The engine's phases, when it sent any, then the facade's own core time.
  if (spent && (spent.calls || options.reportCoreTiming))
    head["Server-Timing"] = [
      headers["Server-Timing"],
      `core;dur=${spent.ms.toFixed(1)};desc="${spent.calls} call${spent.calls === 1 ? "" : "s"}"`,
    ]
      .filter(Boolean)
      .join(", ");
  head.Vary ??= "Accept-Encoding";
  let encoded;
  if (status === 200 && req.method === "GET") {
    // The same JSON can be sent as identity, gzip or Brotli. A dynamic
    // search answer has no stable validator to earn the SHA-256.
    const validated = options.etag !== false;
    if (validated) head.ETag = `W/${tag(body)}`;
    head["Cache-Control"] = headers["Cache-Control"] ?? "private, no-cache";
    if (validated && fresh(req, head.ETag)) {
      res.writeHead(304, head);
      res.end();
      return;
    }
    if (body.length >= COMPRESS_MIN) {
      const coding = encoding(req);
      if (coding) {
        let compressed;
        if (validated) {
          const cacheKey = `${head.ETag}:${coding}`;
          compressed = getCompressedJson(cacheKey);
          if (!compressed) {
            compressed = await compress(body, coding);
            rememberCompressedJson(cacheKey, compressed);
          }
        } else {
          compressed = await compress(body, coding);
        }
        head["Content-Encoding"] = coding;
        head["Content-Length"] = compressed.length;
        res.writeHead(status, head);
        res.end(compressed);
        return;
      }
      encoded = null;
    }
  }
  await reply(res, status, head, body, encoded);
}
// `encoded`: the body's compressed forms, or null for one sent as is.
async function reply(res, status, head, body, encoded) {
  const coding =
    body.length >= COMPRESS_MIN && encoded !== null ? encoding(res.req) : "";
  head.Vary ??= "Accept-Encoding";
  if (coding) {
    body = encoded?.[coding] || (await compress(body, coding));
    head["Content-Encoding"] = coding;
  }
  head["Content-Length"] = body.length;
  res.writeHead(status, head);
  res.end(res.req.method === "HEAD" ? undefined : body);
}
// Built files, read once: the bundle does not change while the server runs
// (a new build means a new deploy). Their compressed forms come from the build
// (vite.config.ts writes file.br and file.gz); a bundle built without them is
// compressed here instead.
const files = new Map();
const BUILT_FORM = /\.(br|gz)$/;
const builtForm = (file, compressed) =>
  readFile(file).catch((error) => {
    if (error.code === "ENOENT") return compressed();
    throw error;
  });
async function builtFile(file) {
  if (files.has(file)) return files.get(file);
  const loading = readFile(file).then(async (raw) => {
    // Images and fonts are compressed already: they go as they are.
    const packed = /\.(png|woff2)$/.test(file);
    return {
      raw,
      etag: tag(raw),
      encoded: packed
        ? null
        : raw.length < COMPRESS_MIN
          ? {}
          : {
              br: await builtForm(file + ".br", () =>
                brotli(raw, {
                  params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 },
                }),
              ),
              gzip: await builtForm(file + ".gz", () => gzip(raw, { level: 9 })),
            },
    };
  });
  files.set(file, loading);
  // A missing file is not kept: it answers 404 each time it is asked.
  loading.catch(() => files.delete(file));
  return loading;
}
// Warm the cache without delaying health checks. An early request shares
// the same file reads and any fallback compression for older builds.
readdir(resolve(root, "assets"))
  .then((names) => [
    resolve(root, "index.html"),
    ...names
      .filter((name) => !BUILT_FORM.test(name))
      .map((name) => resolve(root, "assets", name)),
  ])
  .catch(() => [])
  .then((paths) => paths.forEach((path) => builtFile(path).catch(() => {})));
// Short-TTL bounded cache of verified record_id -> corpus_id mappings used by
// immutable version/part-content authorization. Every hit is still checked
// against readable() and dropped corpora are evicted immediately on onDropped.
const RECORD_AUTH_TTL_MS = 60_000;
const MAX_RECORD_AUTH = 20_000;
const recordCorpora = new Map();
const recordAuthInFlight = new Map();
const partContent = createPartContent({
  principal: createHash("sha256").update(`quivr-app-preview:${key}`).digest("base64url").slice(0, 16),
  previewTtlMs: process.env.APP_PREVIEW_TTL_MS,
  upstreamStream,
  joinFlight,
  fresh,
});

function rememberRecordCorpus(recordId, corpusId) {
  if (
    typeof recordId !== "string" ||
    !recordId ||
    typeof corpusId !== "string" ||
    !corpusId
  )
    return;
  recordCorpora.delete(recordId);
  recordCorpora.set(recordId, {
    corpusId,
    until: Date.now() + RECORD_AUTH_TTL_MS,
  });
  if (recordCorpora.size > MAX_RECORD_AUTH) {
    recordCorpora.delete(recordCorpora.keys().next().value);
  }
}

function seedRecordCorpora(items, signal) {
  if (!Array.isArray(items) || !items.length) return;
  // The corpora already resolved for this request; a revalidation may run in
  // the background, but seeding must not wait on it.
  const allowed = new Set(corpora.readableCached());
  signal?.throwIfAborted();
  for (const item of items) {
    const source = item?.source;
    const corpusId = source?.corpus_id ?? item?.corpus_id;
    if (item?.record_id && allowed.has(corpusId)) {
      rememberRecordCorpus(item.record_id, corpusId);
    }
  }
}

function fetchRecordCorpus(id, signal) {
  return joinFlight(recordAuthInFlight, id, (shared) => upstream(
    `/v0/records/${encodeURIComponent(id)}`,
    "GET",
    undefined,
    8000,
    shared,
  ), signal);
}

async function authorizeRecordCorpus(id, signal) {
  const allowed = await readable();
  signal?.throwIfAborted();
  const cached = recordCorpora.get(id);
  if (cached) {
    if (Date.now() < cached.until) {
      if (allowed.includes(cached.corpusId)) {
        recordCorpora.delete(id);
        recordCorpora.set(id, cached);
        return { status: 200, corpusId: cached.corpusId, scope: recordReads.signal([cached.corpusId]) };
      }
      // Cached corpus is no longer in readable(): evict and fail closed.
      recordCorpora.delete(id);
      throw fail(404, "Document not found.");
    }
    recordCorpora.delete(id);
  }
  const record = await fetchRecordCorpus(id, signal);
  if (record.status >= 500) return record;
  const corpusId = record.data?.source?.corpus_id;
  if (record.status !== 200 || record.data?.withdrawn || !corpusId || !(await readable()).includes(corpusId)) {
    recordReads.dropRecord(id);
    recordCorpora.delete(id);
    throw fail(404, "Document not found.");
  }
  signal?.throwIfAborted();
  rememberRecordCorpus(id, corpusId);
  return { ...record, corpusId, scope: recordReads.signal([corpusId]) };
}

async function authorizeRecord(id, signal) {
  const record = await upstream(
    `/v0/records/${encodeURIComponent(id)}`,
    "GET",
    undefined,
    8000,
    signal,
  );
  if (record.status >= 500) return record;
  const corpusId = record.data?.source?.corpus_id;
  if (record.status !== 200 || record.data?.withdrawn || !corpusId || !(await readable()).includes(corpusId)) {
    recordReads.dropRecord(id);
    recordCorpora.delete(id);
    throw fail(404, "Document not found.");
  }
  rememberRecordCorpus(id, corpusId);
  return record;
}
// The kinds of connector the sources page offers change only when an admin
// changes the engine's plugins or a connector mutation runs. A short
// stale-while-revalidate cache keeps repeated UI loads off the core, serving
// the last list while one revalidation runs in the background; a mutation
// drops it so the next load reads the engine.
const CONNECTOR_KINDS_FRESH_MS =
  Number(process.env.APP_CONNECTOR_KINDS_MS) || 60_000;
const CONNECTOR_KINDS_STALE_MS = CONNECTOR_KINDS_FRESH_MS * 5;
let connectorKinds;
function invalidateConnectorKinds() {
  connectorKinds = undefined;
}
function connectorKindsSWR(path) {
  const entry = (connectorKinds ??= {});
  const age = Date.now() - entry.readAt;
  if (age < CONNECTOR_KINDS_FRESH_MS) return entry.response;
  entry.pending ??= upstream(path).then((response) => {
    // Server-Timing describes the current request, not the cached core read.
    if (response.status === 200) {
      entry.response = { status: 200, data: response.data };
      entry.readAt = Date.now();
    }
    return response;
  }).finally(() => {
    entry.pending = undefined;
  });
  if (age < CONNECTOR_KINDS_STALE_MS && entry.response) {
    void entry.pending.catch(() => {});
    return entry.response;
  }
  return entry.pending;
}
// Connector routes are fenced to the home corpus: an instance of any other
// corpus is reported missing before a read or a mutation is relayed. Secrets
// in request bodies are relayed once and never logged or kept.
async function connectorRoute(req, path, url, corpus) {
  if (path === "/v0/connector-kinds" && req.method === "GET")
    return connectorKindsSWR(path);
  if (path === "/v0/connectors" && req.method === "GET") {
    const query = new URLSearchParams({ corpus_id: corpus });
    for (const name of ["page_cursor", "limit"]) {
      const value = url.searchParams.get(name);
      if (value) query.set(name, value);
    }
    const revision = logoOwnershipRevision;
    const page = await upstream(`${path}?${query}`);
    if (page.status === 200 && Array.isArray(page.data.items)) {
      page.data.items = page.data.items.filter((item) => !removed.has(item.connector_id)).map(named);
      if (revision === logoOwnershipRevision && corpora.home() === corpus) {
        for (const item of page.data.items) rememberLogoOwner(item, corpus);
      }
    }
    return page;
  }
  if (path === "/v0/connectors" && req.method === "POST") {
    const body = await jsonBody(req);
    if (body.corpus_id !== corpus) throw changed();
    if (body.source_namespace === "web-app")
      throw fail(422, "This namespace is reserved for added texts.");
    if (body.kind === "rss") await feeds.check(body.config?.url);
    return withName(await written(await mutateConnector(path, "POST", body)));
  }
  const match = path.match(
    /^\/v0\/connectors\/([\w-]+)(?:\/(disable|credential|schedule|runs))?$/,
  );
  const method = { disable: "POST", credential: "PUT", schedule: "PUT", runs: "POST" }[
    match?.[2]
  ];
  if (!match || req.method !== (method || "GET")) return undefined;
  const body = method ? await jsonBody(req) : undefined;
  const current = await ownConnector(match[1], corpus);
  if (current.status >= 500) return current;
  return withName(method ? await mutateConnector(path, method, body, match[1]) : current);
}
async function mutateConnector(path, method, body, id) {
  logoOwners.delete(id);
  logoOwnershipRevision++;
  invalidateConnectorKinds();
  try {
    const response = await upstream(path, method, body);
    if (method === "POST" && path === "/v0/connectors") logoOwners.delete(response.data?.connector_id);
    return response;
  } finally {
    logoOwners.delete(id);
    logoOwnershipRevision++;
  }
}
// A connector as the browser sees it: with the name given to its source.
const named = (connector) =>
  sourceNames[connector.source_namespace]
    ? { ...connector, display_name: sourceNames[connector.source_namespace] }
    : connector;
const withName = (response) =>
  response.status < 300 && response.data?.source_namespace
    ? { ...response, data: named(response.data) }
    : response;
// Renaming a source names its namespace, every instance included; an empty
// name, or the namespace itself, gives the source its own name back.
async function renameSource(req, corpus) {
  const body = await jsonBody(req);
  if (typeof body.connector_id !== "string" || typeof body.name !== "string")
    throw fail(400, "Invalid request.");
  const name = body.name.replace(/\s+/g, " ").trim();
  if (name.length > 80) throw fail(422, "A source name can have at most 80 characters.");
  const current = await ownConnector(body.connector_id, corpus);
  if (current.status >= 500) return current;
  const namespace = current.data.source_namespace;
  if (!name || name === namespace) delete sourceNames[namespace];
  else sourceNames[namespace] = name;
  await saveState();
  return {
    status: 200,
    data: { source_namespace: namespace, display_name: sourceNames[namespace] || null },
  };
}
// A connector of the home corpus that was not removed, or a 404.
async function ownConnector(id, corpus) {
  const current = await upstream(`/v0/connectors/${encodeURIComponent(id)}`);
  if (current.status >= 500) return current;
  if (
    current.status !== 200 ||
    current.data.corpus_id !== corpus ||
    removed.has(current.data.connector_id)
  )
    throw fail(404, "Connector not found.");
  return current;
}
function rememberLogoOwner(connector, corpus) {
  const { connector_id: id, corpus_id: corpusId } = connector;
  const feedURL = connector.kind === "rss" && connector.config?.url;
  if (!id || corpusId !== corpus || removed.has(id) || typeof feedURL !== "string") return;
  logoOwners.delete(id);
  logoOwners.set(id, { corpusId, feedURL, until: Date.now() + LOGO_OWNER_TTL });
  if (logoOwners.size > MAX_LOGOS) logoOwners.delete(logoOwners.keys().next().value);
}
async function connectorFeedURL(id, corpus) {
  const cached = logoOwners.get(id);
  if (cached?.corpusId === corpus && Date.now() < cached.until && !removed.has(id))
    return cached.feedURL;
  const revision = logoOwnershipRevision;
  const current = await ownConnector(id, corpus);
  if (current.status >= 500) return;
  if (revision === logoOwnershipRevision && corpora.home() === corpus)
    rememberLogoOwner(current.data, corpus);
  return current.data.kind === "rss" ? current.data.config?.url : undefined;
}
// Removing a source disables every instance of its Source Namespace (a
// resumed source has several) and hides them. The core keeps the Records.
async function removeSource(req, corpus) {
  const body = await jsonBody(req);
  if (typeof body.connector_id !== "string")
    throw fail(400, "Invalid request.");
  const current = await ownConnector(body.connector_id, corpus);
  if (current.status >= 500) return current;
  const namespace = current.data.source_namespace;
  const siblings = [];
  let cursor = "";
  for (let page = 0; page < 50; page++) {
    const query = new URLSearchParams({ corpus_id: corpus });
    if (cursor) query.set("page_cursor", cursor);
    const list = await upstream(`/v0/connectors?${query}`);
    if (list.status !== 200) return list;
    siblings.push(
      ...list.data.items.filter((c) => c.source_namespace === namespace),
    );
    cursor = list.data.next_page_cursor;
    if (!cursor) break;
  }
  for (const c of siblings.filter((c) => c.enabled)) {
    const done = await mutateConnector(
      `/v0/connectors/${encodeURIComponent(c.connector_id)}/disable`,
      "POST",
      { idempotency_key: `app-remove:${c.connector_id}` },
      c.connector_id,
    );
    if (done.status !== 200) return done;
  }
  for (const { connector_id: id } of [...siblings, current.data]) {
    removed.add(id);
    logoOwners.delete(id);
  }
  logoOwnershipRevision++;
  invalidateConnectorKinds();
  await saveState();
  return { status: 200, data: { removed: siblings.map((c) => c.connector_id) } };
}
// The research agent (agent/): bundled by `npm run build` into dist-server/agent.mjs,
// so the runtime image needs no node_modules. Loaded only when enabled; a missing
// bundle or a missing setting leaves the app running with `agent_enabled: false`.
async function lookupRecords(items, signal) {
  const response = await upstream("/v0/records/lookup", "POST", { items }, 8000, signal);
  if (response.status !== 200 || !Array.isArray(response.data?.items)) throw new Error("lookup failed");
  return response.data.items;
}
async function loadAgent() {
  if (process.env.APP_AGENT_ENABLED !== "true") return null;
  try {
    const { createResearchAgent } = await import("./dist-server/agent.mjs");
    const route = createResearchAgent({
      env: process.env,
      lookup: lookupRecords,
      seed: (items) => seedRecordCorpora(items),
      // The photos beside an answer: the Explorer's image search over the turn's corpora and predicates.
      // The browser then reads their thumbnails through the part content route, as the Explorer does.
      images: async ({ query, corpora, predicates, limit }, signal) => {
        const { data } = await images.search({ query, corpora, limit }, signal, { metadata: predicates });
        seedRecordCorpora(data.items, signal);
        return data;
      },
      // Counts and identifiers only: never questions, answers, reasoning or tool results.
      log: (entry) => console.log(JSON.stringify(entry)),
    });
    if (!route.enabled) console.warn(`Research agent disabled: ${route.config.reason}.`);
    return route;
  } catch (error) {
    console.warn(`Research agent unavailable (is dist-server/agent.mjs built? npm run build:agent): ${error.code || error.name}`);
    return null;
  }
}
const agent = await loadAgent();
const agentSession = () =>
  agent?.sessionFields() ?? { agent_enabled: false, agent_models: [], agent_default_model: "" };

// close fires on normal completion too. A client that has already gone
// away while its request was being parsed must cancel new work immediately.
function abortOnDisconnect(req, res) {
  const controller = new AbortController();
  if (res.destroyed || req.socket?.destroyed) controller.abort();
  else res.once("close", () => {
    if (!res.writableEnded) controller.abort();
  });
  return controller;
}

function noteExplorePage(page, signal) {
  seedRecordCorpora(page.items, signal);
  // Cached pages have the original engine phases. Never count them again.
  if (page[FROM_SEARCH_CACHE] || !page.timing) return "";
  const timing = Object.entries(page.timing).map(([phase, ms]) => `${phase};dur=${ms}`).join(", ");
  if (timing) searchPhases.record(timing);
  return timing;
}

async function streamExplorer(req, res, params) {
  const signal = abortOnDisconnect(req, res).signal;
  const writable = () => !signal.aborted && !res.destroyed && !res.writableEnded;
  const writeEvent = (event, data, rawFrame) => {
    if (writable()) res.write(rawFrame ?? `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  let keepalive;
  try {
    await explorer.stream(params, {
      signal,
      onStart() {
        if (!writable()) return;
        req.socket?.setNoDelay?.(true);
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Accel-Buffering": "no",
        });
        res.flushHeaders?.();
        keepalive = setInterval(() => {
          if (writable()) res.write(": keepalive\n\n");
        }, 15_000);
        keepalive.unref?.();
      },
      onEvent(event, data, rawFrame) {
        if (!writable()) return;
        if (event === "fast" || event === "deep") noteExplorePage(data, signal);
        writeEvent(event, data, rawFrame);
      },
    });
  } catch (error) {
    if (!writable()) return;
    if (!res.headersSent) throw error;
    writeEvent("error", serializeError(error));
  } finally {
    if (keepalive) clearInterval(keepalive);
    if (res.headersSent && writable()) res.end();
  }
}

let draining = false;
const server = http.createServer((req, res) =>
  coreTime.run({ calls: 0, ms: 0 }, () => handle(req, res)),
);
async function handle(req, res) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "same-origin");
  res.setHeader("Content-Security-Policy", pageCsp);
  try {
    const url = new URL(req.url, "http://localhost");
    const path = url.pathname;
    if (req.method !== "GET" && req.method !== "HEAD") {
      // Mutations must come from this origin. Browsers send Origin on every
      // non-GET fetch; Sec-Fetch-Site covers the rare client that omits it.
      // Only the login may come from a non-browser client (tests, scripts).
      const origin = req.headers.origin;
      const expected = `${secure ? "https" : "http"}://${req.headers.host}`;
      const sameOrigin = origin
        ? origin === expected
        : req.headers["sec-fetch-site"] === "same-origin" ||
          (path === "/app/login" && !req.headers["sec-fetch-site"]);
      if (!sameOrigin) throw fail(403, "Origin not allowed.");
    }
    if (path === "/healthz" && req.method === "GET") {
      res.writeHead(draining ? 503 : 204);
      res.end();
      return;
    }
    if (path === "/app/login" && req.method === "POST") {
      const body = await jsonBody(req);
      if (
        password &&
        (typeof body.password !== "string" || !equal(body.password, password))
      )
        throw fail(401, "Incorrect password.");
      const expires = String(Date.now() + 86400000);
      res.setHeader(
        "Set-Cookie",
        `${SESSION_COOKIE}${expires}.${sign(expires)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=86400${secure ? "; Secure" : ""}`,
      );
      await send(res, 200, { authenticated: true });
      return;
    }
    if (
      path === "/app/session" ||
      path === "/app/agent/stream" ||
      path.startsWith("/v0/") ||
      path.startsWith("/app/feeds/") ||
      path === "/app/sources/remove" ||
      path === "/app/sources/rename" ||
      path.startsWith("/app/sources/logo/") ||
      path === "/app/uploads/image" ||
      path === "/app/uploads/audio" ||
      path === "/app/uploads/document" ||
      path === "/app/folders" ||
      path === "/app/feed" ||
      path === "/app/feed/stream" ||
      path === "/app/feed/page" ||
      path === "/app/feed/days" ||
      path === "/app/feed/stats" ||
      path === "/app/feed/topics" ||
      path === "/app/corpora" ||
      path === "/app/explore" ||
      path.startsWith("/app/explore/") ||
      path === "/app/images/feed" ||
      path === "/app/images/search" ||
      path === "/app/sources/stats" ||
      path === "/app/alerts" ||
      path.startsWith("/app/alerts/") ||
      path === "/app/admin" ||
      path.startsWith("/app/admin/")
    ) {
      if (!authenticated(req))
        throw fail(401, "Open My documents to continue.");
      // Ordinary requests serve the known corpus while a stale check refreshes
      // in the background. Session always waits for the latest check.
      await corpora.confirm({ fresh: path === "/app/session" });
      const id = await corpora.ready();
      if (path === "/app/session" && req.method === "GET") {
        await send(res, 200, { corpus_id: id, name: HOME_NAME, ...agentSession() });
        return;
      }
      // The research agent: a UIMessageStream over server-sent events. It answers
      // its own errors before the stream starts and inside it.
      if (path === "/app/agent/stream" && req.method === "POST") {
        const body = await jsonBody(req);
        if (!agent) throw fail(503, "The agent is not enabled.");
        await agent.stream(req, res, body, { readable: await readable(), predicatesOf: (raw) => predicatesOf(raw) });
        return;
      }
      // The Feed page: a snapshot and a live stream of the corpora picked
      // (?corpora=a,b; the home corpus by default).
      if (path === "/app/feed" && req.method === "GET") {
        await send(res, 200, await views.snapshot(await picked(url.searchParams)));
        return;
      }
      if (path === "/app/feed/stream" && req.method === "GET") {
        await views.subscribe(req, res, await picked(url.searchParams));
        return;
      }
      // Older days of the feed: one period, newest first, and day counts.
      if (path === "/app/feed/page" && req.method === "GET") {
        await send(res, 200, await views.page(await picked(url.searchParams), url.searchParams));
        return;
      }
      if (path === "/app/feed/days" && req.method === "GET") {
        await send(res, 200, await views.days(await picked(url.searchParams), url.searchParams));
        return;
      }
      // The app's numbers, over every article of the corpora (catalog.mjs).
      if (path === "/app/feed/stats" && req.method === "POST") {
        const corpora = await picked(url.searchParams);
        await send(res, 200, await views.stats(corpora, statsQuery(await jsonBody(req))));
        return;
      }
      if (path === "/app/feed/topics" && req.method === "GET") {
        const corpora = await picked(url.searchParams);
        await send(res, 200, await views.topics(corpora, topicsQuery(url.searchParams)));
        return;
      }
      // The Explorer: the corpora read, a page of documents, facet values, one document.
      if (path === "/app/corpora" && req.method === "GET") {
        const fresh = url.searchParams.get("fresh") === "1";
        const waitForCounts = url.searchParams.get("counts") === "wait";
        await send(res, 200, await explorer.corpora({ fresh, waitForCounts }), {
          Vary: "Accept-Encoding, Cookie",
        });
        return;
      }
      if (path === "/app/explore/stream" && req.method === "GET") {
        await streamExplorer(req, res, url.searchParams);
        return;
      }
      if (path === "/app/explore" && req.method === "GET") {
        const signal = abortOnDisconnect(req, res).signal;
        const page = await explorer.page(url.searchParams, signal);
        const timing = noteExplorePage(page, signal);
        const searching = Boolean((url.searchParams.get("q") || "").trim());
        await send(
          res,
          200,
          page,
          timing ? { "Server-Timing": timing } : {},
          { etag: !searching, reportCoreTiming: searching },
        );
        return;
      }
      if (path === "/app/explore/facets" && req.method === "GET") {
        // A browser that leaves stops the engine's counts: it admits few at once.
        const client = abortOnDisconnect(req, res).signal;
        const facets = await explorer.facets(url.searchParams, client);
        const accuracy = url.searchParams.get("accuracy") || process.env.QUIVR_APP_FACET_ACCURACY;
        const cacheable = accuracy === "fast" &&
          !predicatesOf(url.searchParams.get("metadata")).length &&
          !url.searchParams.get("window") && !url.searchParams.get("modality");
        await send(res, 200, facets, {
          "Cache-Control": cacheable ? "private, no-cache" : "no-store",
          Vary: "Accept-Encoding, Cookie",
        }, { etag: cacheable });
        return;
      }
      const explored = path.match(/^\/app\/explore\/records\/([\w-]+)$/);
      if (explored && req.method === "GET") {
        const client = abortOnDisconnect(req, res).signal;
        const doc = await explorer.record(explored[1], client);
        if (doc?.record?.record_id && doc?.record?.source?.corpus_id) {
          seedRecordCorpora([
            {
              record_id: doc.record.record_id,
              corpus_id: doc.record.source.corpus_id,
            },
          ], client);
        }
        await send(res, 200, doc);
        return;
      }
      const part = path.match(
        /^\/app\/explore\/records\/([^/]+)\/versions\/([^/]+)\/parts\/([^/]+)\/content$/,
      );
      if (part && req.method === "GET") {
        const recordId = decodeSegment(part[1]);
        const versionId = decodeSegment(part[2]);
        const partKey = decodeSegment(part[3]);
        const rawVariant = url.searchParams.get("variant");
        const variant = rawVariant === null ? "thumbnail" : rawVariant;
        if (!CONTENT_VARIANTS.has(variant))
          throw fail(422, "Invalid content variant.");
        const transfer = abortOnDisconnect(req, res);
        const authorized = await authorizeRecordCorpus(recordId, transfer.signal);
        if (authorized.status >= 500) {
          await send(res, authorized.status, authorized.data);
          return;
        }
        await partContent.serve(req, res, {
          recordId, versionId, partKey, variant, transfer,
          corpusId: authorized.corpusId, scope: authorized.scope,
        });
        return;
      }
      if (path === "/app/images/feed" && req.method === "GET") {
        const client = abortOnDisconnect(req, res).signal;
        const feed = await images.feed(url.searchParams, client);
        seedRecordCorpora(feed.items, client);
        await send(res, 200, feed);
        return;
      }
      if (path === "/app/images/search" && req.method === "POST") {
        const client = abortOnDisconnect(req, res).signal;
        const result = await images.search(await jsonBody(req), client);
        seedRecordCorpora(result.data?.items, client);
        if (result.serverTiming) searchPhases.record(result.serverTiming);
        await send(
          res,
          200,
          result.data,
          result.serverTiming ? { "Server-Timing": result.serverTiming } : {},
        );
        return;
      }
      if (path === "/app/sources/stats" && req.method === "GET") {
        await send(res, 200, await indexFor(id).sources(boundsOf(url.searchParams.get("bounds"))));
        return;
      }
      const logo = path.match(/^\/app\/sources\/logo\/([\w-]+)$/);
      if (logo && req.method === "GET") {
        const scope = recordReads.signal([id]);
        const feedURL = await connectorFeedURL(logo[1], id);
        scope.throwIfAborted();
        const image = typeof feedURL === "string" && (await logoFor(feedURL));
        scope.throwIfAborted();
        if (removed.has(logo[1])) throw fail(404, "Connector not found.");
        // A source without a logo is not asked again for an hour, like the
        // server's own cache of misses.
        if (!image) {
          await send(
            res,
            404,
            { code: "app_request_failed", message: "Logo not found.", retryable: false },
            { "Cache-Control": `private, max-age=${LOGO_MISS_TTL / 1000}` },
          );
          return;
        }
        res.writeHead(200, {
          "Content-Type": image.type,
          "Content-Length": image.bytes.length,
          "Cache-Control": "private, max-age=86400",
          // An SVG logo opened on its own runs nothing, loads nothing and
          // cannot be framed: this replaces the pages' own policy.
          "Content-Security-Policy":
            "default-src 'none'; style-src 'unsafe-inline'; sandbox; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
        });
        res.end(image.bytes);
        return;
      }
      // The Admin tab, read-only: a snapshot, a live stream, one timeline, the
      // engine's rollups and the documents stored per day.
      if (path === "/app/admin" && req.method === "GET") {
        await send(res, 200, await adminFor(id).snapshot());
        return;
      }
      if (path === "/app/admin/stream" && req.method === "GET") {
        await adminFor(id).subscribe(req, res);
        return;
      }
      let response;
      const timeline = path.match(
        /^\/app\/admin\/documents\/([\w-]+)\/timeline$/,
      );
      const stats = path.match(/^\/app\/admin\/stats\/([\w-]+)$/);
      if (timeline && req.method === "GET")
        response = await adminFor(id).timeline(timeline[1]);
      else if (stats && req.method === "GET")
        response = await adminFor(id).stats(stats[1], url);
      else if (path === "/app/admin/search-phases" && req.method === "GET") {
        await adminFor(id).authorize();
        response = { status: 200, data: searchPhases.summary() };
      }
      else if (path === "/app/admin/history" && req.method === "GET")
        response = { status: 200, data: await adminFor(id).history(url) };
      else if (path === "/app/admin/plugins" && req.method === "GET")
        response = await plugins();
      else if (path.startsWith("/app/alerts")) {
        response = await alerts(req, path, id);
        // The list dates what each alert caught from the index.
        if (path === "/app/alerts" && req.method === "GET" && response?.data?.available) {
          response = { ...response, data: indexFor(id).alerts(response.data) };
        }
      }
      else if (path === "/app/feeds/suggestions" && req.method === "GET")
        response = { status: 200, data: { items: suggestions } };
      else if (path === "/app/feeds/discover" && req.method === "POST") {
        const body = await jsonBody(req);
        response = { status: 200, data: await feeds.discover(body.url) };
      } else if (path === "/app/sources/remove" && req.method === "POST")
        response = await removeSource(req, id);
      else if (path === "/app/sources/rename" && req.method === "POST")
        response = await renameSource(req, id);
      else if (path === "/app/folders" && req.method === "GET") {
        const items = await corpora.folders({ fresh: url.searchParams.get("fresh") === "1" });
        response = { status: 200, data: { home: { corpus_id: id, name: HOME_NAME }, items } };
      } else if (path === "/app/folders" && req.method === "POST") {
        const body = await jsonBody(req);
        const folder = await corpora.createFolder(body.path);
        response = { status: folder.created ? 201 : 200, data: { corpus_id: folder.corpus_id, path: folder.path } };
      } else if (UPLOAD_ROUTES[path] && req.method === "POST") {
        response = await uploadMedia(req, {
          kind: UPLOAD_ROUTES[path],
          params: url.searchParams,
          homeCorpus: id,
          signal: abortOnDisconnect(req, res).signal,
        });
      } else if (path === "/v0/search" && req.method === "POST") {
        const body = await jsonBody(req);
        const allowed = await readable();
        if (
          !Array.isArray(body.corpus_ids) ||
          !body.corpus_ids.length ||
          body.corpus_ids.length > 16 ||
          new Set(body.corpus_ids).size !== body.corpus_ids.length ||
          !body.corpus_ids.every((corpus) => allowed.includes(corpus))
        )
          throw fail(403, "Corpus not allowed.");
        // The body goes through unchanged, profile included. A deep search
        // may take up to the engine's 25 s hard cap before it answers.
        const client = abortOnDisconnect(req, res).signal;
        const signal = recordReads.signal(body.corpus_ids, client);
        response = await upstream(path, "POST", body, 27000, signal);
        if (response.status === 200) {
          seedRecordCorpora(response.data?.items, signal);
          searchPhases.record(response.serverTiming);
        }
      } else if (path === "/v0/search/profiles" && req.method === "GET") {
        // The profiles the engine answers: the page offers deep only when listed.
        const scope = recordReads.signal([id]);
        response = await profiles(path);
        scope.throwIfAborted();
      } else if (path === "/v0/records" && req.method === "POST") {
        const body = await jsonBody(req);
        if (body.source?.namespace !== "web-app")
          throw fail(403, "Corpus not allowed.");
        if (body.source.corpus_id !== id) throw changed();
        response = await written(await upstream(path, "POST", body));
      } else if (path.startsWith("/v0/connector")) {
        response = await connectorRoute(req, path, url, id);
      } else if (path === "/v0/changes" && req.method === "GET") {
        const query = new URLSearchParams({ corpus_id: id, limit: "100" });
        const cursor = url.searchParams.get("cursor");
        if (cursor) query.set("cursor", cursor);
        response = await upstream(`${path}?${query}`);
      } else if (req.method === "GET") {
        const record = path.match(
          /^\/v0\/records\/([\w-]+)(?:\/versions\/([\w-]+))?$/,
        );
        const receipt = path.match(/^\/v0\/ingestion-receipts\/([\w-]+)$/);
        if (record) {
          const client = abortOnDisconnect(req, res).signal;
          response = record[2]
            ? await authorizeRecordCorpus(record[1], client)
            : await authorizeRecord(record[1], client);
          if (record[2] && response.status === 200) {
            const scope = AbortSignal.any([client, response.scope]);
            scope.throwIfAborted();
            // Core rechecks record ACLs, version state and relation visibility.
            response = await upstream(path, "GET", undefined, 8000, scope);
            scope.throwIfAborted();
            if (response.status === 200)
              history.note(record[1], response.data.version_id, response.data.accepted_at);
          }
        } else if (receipt) {
          // Receipts of what the app adds: to My documents or one of its folders.
          response = await upstream(path);
          if (
            response.status < 500 &&
            (response.status !== 200 || !(await corpora.writable(response.data.source?.corpus_id)))
          )
            throw fail(404, "Added text not found.");
        }
      }
      if (!response) throw fail(404, "Page not found.");
      await send(
        res,
        response.status,
        response.data,
        response.serverTiming ? { "Server-Timing": response.serverTiming } : {},
      );
      return;
    }
    if (req.method !== "GET" && req.method !== "HEAD")
      throw fail(405, "Method not allowed.");
    const relative =
      decodeURIComponent(path) === "/"
        ? "/index.html"
        : decodeURIComponent(path);
    const file = resolve(root, "." + relative);
    // The compressed forms answer through Accept-Encoding, never by their own path.
    if (!file.startsWith(root + sep) || BUILT_FORM.test(file))
      throw fail(404, "Page not found.");
    let data;
    try {
      data = await builtFile(file);
    } catch {
      throw fail(404, "Page not found.");
    }
    const mime =
      {
        ".html": "text/html; charset=utf-8",
        ".js": "text/javascript",
        ".css": "text/css",
        ".svg": "image/svg+xml",
        ".png": "image/png",
        ".woff2": "font/woff2",
      }[extname(file)] || "application/octet-stream";
    const head = {
      "Content-Type": mime,
      "Cache-Control": relative.startsWith("/assets/")
        ? "public,max-age=31536000,immutable"
        : "no-cache",
      ETag: data.etag,
    };
    if (fresh(req, data.etag)) {
      res.writeHead(304, head);
      res.end();
      return;
    }
    await reply(res, 200, head, data.raw, data.encoded);
  } catch (error) {
    if (res.headersSent || res.destroyed) return void res.destroy();
    const { status, ...body } = serializeError(error);
    await send(res, status, body);
  }
}
// SIGTERM (a deploy or a scale-down): stop taking new connections and new turns,
// let the turns in flight finish within APP_DRAIN_MS, then close what is left (the
// long-lived Feed and Explorer streams reconnect to another instance) and exit.
const DRAIN_MS = Number(process.env.APP_DRAIN_MS) > 0 ? Number(process.env.APP_DRAIN_MS) : 25_000;
process.once("SIGTERM", async () => {
  draining = true;
  console.log("SIGTERM: draining");
  server.close();
  server.closeIdleConnections();
  await agent?.drain(DRAIN_MS);
  server.closeAllConnections();
  // Leave through the signal, as an undrained process would: process.exit() waits about
  // half a second at exit when the built static files are present (measured), and a
  // handler that costs every stop that long is not worth a clean exit code.
  process.kill(process.pid, "SIGTERM");
});
server.requestTimeout = 70_000;
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;
server.listen(port, host, () => {
  console.log(`Quivr app listening on ${host}:${server.address().port}`);
  corpora.check().then((problem) => problem && console.error(problem));
  // The production entry point warms the same request as the opening sidebar.
  if (process.env.QUIVR_APP_WARM_FACETS !== "false") {
    const warming = new AbortController();
    let warned = false;
    const warm = async () => {
      try {
        await corpora.confirm();
        await explorer.warmDefaultFacets(warming.signal);
        warned = false;
      } catch (error) {
        if (warming.signal.aborted || warned) return;
        warned = true;
        console.warn("Explorer facet warm failed, will retry at the next interval.", error.message);
      }
    };
    const timer = setInterval(warm, 5 * 60_000).unref();
    server.once("close", () => {
      clearInterval(timer);
      warming.abort();
    });
    void warm();
  }
});
