import { createHash } from "node:crypto";

// The corpora the app reads (THE-1335): the home corpus, created by the
// app itself for what is added through it, and the corpora QUIVR_APP_CORPORA names, found through the
// engine by name or id. Nothing here outlives a reset of the engine's
// databases: a home corpus that is gone is forgotten and created again, and
// the names are revalidated on explicit refresh or when the cache expires.
export const HOME_NAME = "My documents";
// Subfolders of My documents are corpora of their own, named after their path:
// "My documents / Finance / 2026". The app reads and writes them like the home corpus.
export const FOLDER_SEPARATOR = " / ";
const FOLDER_PREFIX = HOME_NAME + FOLDER_SEPARATOR;
const MAX_FOLDER_DEPTH = 5;
const MAX_FOLDER_SEGMENT = 64;
const MAX_PAGES = 50;
const CONFIGURED_TTL_MS = 60_000;
const CHECK_MS = 30_000;
const REFRESH_MS = 25_000;
const RETRY_MS = 2_000;

const failure = (status, message) => Object.assign(new Error(message), { status });

/**
 * The segments of a folder path typed by a person ("Finance / 2026" or
 * "Finance/2026"), whitespace collapsed; a 400 failure says what is wrong.
 */
export function folderSegments(path) {
  if (typeof path !== "string") throw failure(400, "Name the folder.");
  const segments = path.split("/").map((segment) => segment.replace(/\s+/g, " ").trim());
  if (!segments.some(Boolean)) throw failure(400, "Name the folder.");
  if (segments.some((segment) => !segment)) throw failure(400, "A folder name cannot be empty.");
  if (segments.length > MAX_FOLDER_DEPTH)
    throw failure(400, `Folders go at most ${MAX_FOLDER_DEPTH} levels deep.`);
  for (const segment of segments) {
    if (segment.length > MAX_FOLDER_SEGMENT)
      throw failure(400, `A folder name is at most ${MAX_FOLDER_SEGMENT} characters.`);
    if (/[\x00-\x1f\x7f]/.test(segment)) throw failure(400, "A folder name cannot hold control characters.");
    if (segment === "." || segment === "..") throw failure(400, "A folder cannot be named . or ..");
  }
  return segments;
}

/** The folder path of a corpus name ("Finance / 2026"), or "" when it is not a folder of My documents. */
export function folderPath(name) {
  return typeof name === "string" && name.startsWith(FOLDER_PREFIX) ? name.slice(FOLDER_PREFIX.length) : "";
}

export function homeCorpora({ upstream, configured = "", onDropped = () => {} }) {
  const entries = [...new Set(configured.split(",").map((entry) => entry.trim()).filter(Boolean))];
  let home;
  // The last successful existence check and any refresh in flight.
  let checked;
  // The configured corpora found, and the lookup that refreshes them.
  let found = [];
  // The folders of My documents found: { corpus_id, path }, sorted by path.
  let folders = [];
  let expiresAt;
  let lookup;

  /** Every corpus the key can read whose id or name is an entry, and the entries that match none. */
  async function resolve() {
    const listed = [];
    let cursor = "";
    for (let page = 0; page < MAX_PAGES; page++) {
      const query = new URLSearchParams({ limit: "100" });
      if (cursor) query.set("page_cursor", cursor);
      const response = await upstream(`/v0/corpora?${query}`);
      if (response.status !== 200) throw failure(503, `HTTP ${response.status}`);
      listed.push(...response.data.items.filter((corpus) => !corpus.archived));
      cursor = response.data.next_page_cursor;
      if (!cursor) break;
    }
    const matches = (entry) => listed.filter((c) => c.corpus_id === entry || c.name === entry);
    const subfolders = listed
      .map((c) => ({ corpus_id: c.corpus_id, path: folderPath(c.name) }))
      .filter((folder) => folder.path)
      .sort((a, b) => a.path.localeCompare(b.path));
    return {
      ids: [...new Set([
        ...entries.flatMap((entry) => matches(entry).map((c) => c.corpus_id)),
        ...subfolders.map((folder) => folder.corpus_id),
      ])],
      folders: subfolders,
      missing: entries.filter((entry) => !matches(entry).length),
    };
  }
  function replace(ids) {
    const dropped = found.filter((id) => !ids.includes(id));
    found = ids;
    if (dropped.length) onDropped(dropped);
  }

  function refresh() {
    if (lookup) return lookup;
    const current = resolve()
      .then((result) => {
        // A reset invalidates any lookup started against the old corpus list.
        if (lookup !== current) return refresh();
        expiresAt = Date.now() + CONFIGURED_TTL_MS;
        folders = result.folders;
        replace(result.ids);
        return result;
      })
      .finally(() => {
        if (lookup === current) lookup = undefined;
      });
    lookup = current;
    return current;
  }
  function forget(id) {
    if (home !== id) return;
    // The configured corpora may be gone too: they are looked up again.
    const dropped = [id, ...found.filter((other) => other !== id)];
    home = undefined;
    checked = undefined;
    found = [];
    folders = [];
    expiresAt = undefined;
    lookup = undefined;
    onDropped(dropped);
  }

  return {
    /** The home corpus's id once known. */
    home: () => home,
    /** The home corpus's id, creating it (idempotently) when it is not known. */
    async ready() {
      if (home) return home;
      const response = await upstream("/v0/corpora", "POST", {
        name: HOME_NAME,
        idempotency_key: "quivr-web-home.v1",
      });
      if (response.status !== 201) throw failure(503, "My documents is getting ready. Try again in a moment.");
      home = response.data.corpus_id;
      checked = { at: Date.now() };
      return home;
    },
    /** Every corpus known readable right now, never waiting on a refresh. */
    readableCached() {
      if (!home) return [];
      return [home, ...found.filter((other) => other !== home)];
    },
    /**
     * The home corpus first, then the configured ones. The first read waits
     * for the names; once resolved, an expired list is served while one lookup
     * refreshes it. `fresh` waits for that lookup and reports its failure.
     */
    async readable({ fresh = false } = {}) {
      const id = await this.ready();
      const resolved = expiresAt !== undefined;
      // Without configured corpora, folders only add to the home corpus: an
      // ordinary read never waits for them, nor fails when the engine does not
      // list its corpora. The folders found so far are served while one lookup runs.
      if (!entries.length && !fresh) {
        if (!resolved || Date.now() >= expiresAt) void refresh().catch(() => {});
        return [id, ...found.filter((other) => other !== id)];
      }
      if (fresh || !resolved) {
        try {
          await refresh();
        } catch (error) {
          if (!entries.length) return [id, ...found.filter((other) => other !== id)];
          if (!resolved) throw error;
          if (fresh && Date.now() >= expiresAt) replace([]);
        }
      } else if (Date.now() >= expiresAt) {
        // Serve the known list while one lookup refreshes it.
        void refresh().catch(() => {});
      }
      if (home !== id) return this.readable();
      return [id, ...found.filter((other) => other !== id)];
    },
    /**
     * Check the home corpus exists. Once it is known, an ordinary read serves
     * it while a stale check refreshes in the background; `fresh` waits.
     */
    confirm({ fresh = false } = {}) {
      const id = home;
      if (!id) return Promise.resolve(true);
      const now = Date.now();
      const check = checked ?? (checked = { at: now - REFRESH_MS });
      const age = now - check.at;
      const unavailable = () => failure(503, "My documents is getting ready. Try again in a moment.");
      if (!fresh && age < REFRESH_MS) return Promise.resolve(true);
      if (!fresh && !check.promise && check.retryAt !== undefined && now < check.retryAt)
        return Promise.resolve(true);
      check.promise ??= Promise.resolve()
        .then(() => upstream(`/v0/corpora/${encodeURIComponent(id)}`))
        .catch(() => null)
        .then((response) => {
          if (response?.status === 404) {
            if (checked === check) forget(id);
            return false;
          }
          if (response?.status === 200) {
            check.at = Date.now();
            check.retryAt = undefined;
            return true;
          }
          // Preserve the identity on a transient failure and retry soon.
          check.retryAt = Date.now() + RETRY_MS;
          return null;
        })
        .finally(() => { check.promise = undefined; });
      if (!fresh) {
        // A stale corpus is good enough for this request: refresh in the background.
        void check.promise.catch(() => {});
        return Promise.resolve(true);
      }
      return check.promise.then((there) => {
        if (there === null && age >= CHECK_MS) throw unavailable();
        return there ?? true;
      });
    },
    /** The folders of My documents, { corpus_id, path } sorted by path; `fresh` waits for a new list. */
    async folders({ fresh = false } = {}) {
      await this.readable({ fresh: fresh || expiresAt === undefined });
      return folders;
    },
    /** Whether the app may add documents to this corpus: the home corpus or one of its folders. */
    async writable(corpus) {
      const id = await this.ready();
      if (corpus === id) return true;
      const known = (list) => list.some((folder) => folder.corpus_id === corpus);
      return known(await this.folders()) || known(await this.folders({ fresh: true }));
    },
    /**
     * Create a folder of My documents (idempotently, by its path, case
     * ignored) and return it. Missing parent folders are created first, so
     * every folder listed sits under one that is listed too.
     */
    async createFolder(path) {
      await this.ready();
      const segments = folderSegments(path);
      const known = await this.folders({ fresh: true });
      let made;
      for (let depth = 1; depth <= segments.length; depth++) {
        const wanted = segments.slice(0, depth).join(FOLDER_SEPARATOR);
        const existing = known.find((folder) => folder.path.toLowerCase() === wanted.toLowerCase());
        if (existing) {
          made = { ...existing, created: false };
          continue;
        }
        const name = HOME_NAME + FOLDER_SEPARATOR + wanted;
        const response = await upstream("/v0/corpora", "POST", {
          name,
          idempotency_key: `quivr-web-folder.v1:${createHash("sha256").update(name).digest("hex").slice(0, 32)}`,
        });
        if (response.status !== 201) throw failure(response.status >= 500 ? 503 : 502, "The folder could not be created. Try again.");
        made = { corpus_id: response.data.corpus_id, path: wanted, created: true };
        known.push(made);
      }
      if (made.created) {
        expiresAt = undefined;
        await this.folders({ fresh: true }).catch(() => []);
      }
      return made;
    },
    /** The startup check: one line naming QUIVR_APP_CORPORA when an entry matches no corpus. */
    async check() {
      if (!entries.length) return "";
      try {
        const { missing } = await refresh();
        if (!missing.length) return "";
        const named = missing.map((entry) => JSON.stringify(entry)).join(", ");
        return `QUIVR_APP_CORPORA: no corpus readable with QUIVR_API_KEY is named or identified ${named}; the app leaves them out.`;
      } catch (error) {
        return `QUIVR_APP_CORPORA could not be checked: the engine did not list its corpora (${error.message}).`;
      }
    },
  };
}
