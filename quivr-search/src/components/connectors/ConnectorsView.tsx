import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Key } from "@phosphor-icons/react";
import { APIError } from "../../lib/search";
import {
  connectorMessage,
  createConnector,
  disableConnector,
  fetchConnector,
  fetchConnectors,
  fetchKinds,
  fetchSuggestions,
  pollChanges,
  removeSource,
  renameSource,
  requestRun,
  type Connector,
  type FeedChoice,
  type KindCatalog,
} from "../../lib/connectors";
import { healthLabel } from "./HealthBadge";
import { Dialog } from "../Dialog";
import { NO_ARTICLES, groupSources, nameOf, type SourceStats } from "./SourceList";
import { SourceList } from "./SourceCards";
import { AudioUploadIcon, FileUploadIcon, ImageUploadIcon, PlusIcon, TextAddIcon } from "../RailIcons";
import { InBar, LoadingState, Notice, type Bar } from "../ui";
import type { FeedItem } from "../../lib/feed";
import { needsCheck } from "../../lib/format";
import { displayState } from "./HealthBadge";
import { useNumbers } from "../../lib/numbers";
import { fetchSourceStats, weekBounds } from "../../lib/stats";
import "../../sources.css";

const LIVE_INTERVAL = 5000;
// How often a retried source is read until its check is recorded.
const RETRY_POLL = 2000;

const UploadImage = lazy(() =>
  import("../UploadImage").then((m) => ({ default: m.UploadImage })),
);
const UploadAudio = lazy(() =>
  import("../UploadAudio").then((m) => ({ default: m.UploadAudio })),
);
// The source dialogs are read only when opened, so the list's chunk stays small.
const AddSource = lazy(() =>
  import("./AddSource").then((m) => ({ default: m.AddSource })),
);
const CreateConnector = lazy(() =>
  import("./CreateConnector").then((m) => ({ default: m.CreateConnector })),
);
const ConnectorDetail = lazy(() =>
  import("./ConnectorDetail").then((m) => ({ default: m.ConnectorDetail })),
);

// A retried source is read every RETRY_POLL until its check is recorded; the
// wait ends early when the view (or a newer retry) aborts it.
function sleep(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const done = () => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    };
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

type Status = "loading" | "ready" | "unavailable" | "error";

/**
 * The page as last shown. Coming back to it, it shows at once (no loading
 * flash between two pages), then reads its sources again.
 */
let visited: {
  corpus: string;
  catalog: KindCatalog;
  connectors: Connector[];
  suggestions: FeedChoice[];
  /** Each source's numbers, for the week they were counted over. */
  numbers?: { key: string; value: Awaited<ReturnType<typeof fetchSourceStats>> };
} | null = null;

export function ConnectorsView({
  corpus,
  bar,
  feedItems,
  initialSelected,
  onChanged,
  onAdd,
  onImportDocuments,
  onOpen,
  onOpenRecord,
  notify,
  onUnauthorized,
}: {
  corpus: string;
  /** The top bar’s places this page fills. */
  bar: Bar;
  /** The feed's latest articles: their arrival counts again. */
  feedItems: FeedItem[];
  /** A source to open on arrival (from the feed's "Renew"). */
  initialSelected: string | null;
  onChanged: () => void;
  onAdd: () => void;
  /** Opens Import documents: PDF and Office files into My documents or a subfolder. */
  onImportDocuments?: () => void;
  onOpen?: (record: string, version: string) => void;
  /** Opens a Record on its own page in the Explorer (an imported recording). */
  onOpenRecord?: (record: string) => void;
  notify: (text: string) => void;
  onUnauthorized: () => void;
}) {
  const seen = visited?.corpus === corpus ? visited : null;
  const [status, setStatus] = useState<Status>(seen ? "ready" : "loading");
  const [error, setError] = useState("");
  const [catalog, setCatalog] = useState<KindCatalog | null>(seen?.catalog ?? null);
  const [connectors, setConnectors] = useState<Connector[]>(seen?.connectors ?? []);
  const [selected, setSelected] = useState<string | null>(initialSelected);
  const [creating, setCreating] = useState(false);
  const [uploadingImage, setUploadingImage] = useState(false);
  const [uploadingAudio, setUploadingAudio] = useState(false);
  const [announcement, setAnnouncement] = useState("");
  const [now, setNow] = useState(Date.now());
  const [attempt, setAttempt] = useState(0);
  const [suggestions, setSuggestions] = useState<FeedChoice[]>(seen?.suggestions ?? []);
  const [highlight, setHighlight] = useState<string | null>(null);
  // Adding a source happens in a dialog, from the header's button or the "+" card.
  const [adding, setAdding] = useState(false);
  const openAdd = useCallback(() => setAdding(true), []);
  const states = useRef(new Map<string, string>());
  const sourcesPage = useRef<HTMLElement>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  // The retry poll in flight, aborted when the page goes or a newer retry starts.
  const retryController = useRef<AbortController | null>(null);
  useEffect(() => () => retryController.current?.abort(), []);
  // The card is gone: keyboard focus lands on the list (or on "Add a
  // source" without one), once the settings it was removed from have closed
  // and handed the focus back.
  const [removals, setRemovals] = useState(0);
  useEffect(() => {
    if (removals) (sourcesPage.current?.querySelector<HTMLElement>(".source-cards") ?? addButton.current)?.focus();
  }, [removals]);

  const failed = useCallback(
    (e: unknown) => {
      if (e instanceof APIError && e.status === 401) onUnauthorized();
      else if (e instanceof APIError && e.status === 403)
        setStatus("unavailable");
      else {
        setError(connectorMessage(e));
        // Sources on screen (a return visit) stay, with a notice above them;
        // without them, the page is the error.
        setStatus((s) => (s === "ready" ? s : "error"));
      }
    },
    [onUnauthorized],
  );

  // Announces health transitions politely, without reading every refresh.
  const track = useCallback((list: Connector[]) => {
    const changes: string[] = [];
    for (const c of list) {
      const before = states.current.get(c.connector_id);
      if (before && before !== c.health.state)
        changes.push(`${nameOf(c)}: ${healthLabel(c.health.state)}`);
      states.current.set(c.connector_id, c.health.state);
    }
    if (changes.length) setAnnouncement(changes.join(". "));
  }, []);

  const reload = useCallback(
    async (signal?: AbortSignal) => {
      const list = await fetchConnectors(signal);
      // An attempt that failed meanwhile keeps its error and its list.
      if (signal?.aborted) return;
      track(list);
      setConnectors(list);
      setError("");
    },
    [track],
  );

  const upsert = useCallback(
    (next: Connector) => {
      track([next]);
      setConnectors((list) =>
        list.some((c) => c.connector_id === next.connector_id)
          ? list.map((c) => (c.connector_id === next.connector_id ? next : c))
          : [...list, next].sort((a, b) =>
              a.connector_id.localeCompare(b.connector_id),
            ),
      );
    },
    [track],
  );

  const drop = useCallback((ids: string[]) => {
    setConnectors((list) => list.filter((c) => !ids.includes(c.connector_id)));
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    // Coming back, the last sources stay on screen while they are read again.
    setStatus((s) => (s === "ready" ? s : "loading"));
    Promise.all([
      fetchKinds(controller.signal),
      reload(controller.signal),
      // Suggestions are optional: the page works without them.
      fetchSuggestions(controller.signal).catch(() => ({ items: [] })),
    ])
      .then(([kinds, , offered]) => {
        setCatalog(kinds);
        setSuggestions(offered.items);
        setError("");
        setStatus("ready");
      })
      .catch((e) => {
        if (controller.signal.aborted) return;
        failed(e);
        // The other reads of this attempt stop: a late answer must not undo
        // the failure (the list's read clears the error).
        controller.abort();
      });
    return () => controller.abort();
  }, [reload, failed, attempt]);

  // Live health: follow connector.* events of the change feed and reread the
  // instances they name. Without change-feed access, reread the list instead.
  useEffect(() => {
    if (status !== "ready") return;
    const controller = new AbortController();
    let cursor: string | null = null;
    let feed = true;
    let refreshed = Date.now();
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      if (!document.hidden) {
        try {
          if (!feed) await reload(controller.signal);
          else {
            // Drain the feed; advance the cursor only once the instances named
            // by a page were reread, so a failed refetch retries that page.
            // Health events only mark state changes; a new article or a
            // successful run of an already active source changes no state.
            // Other events of the corpus (Records arriving) and a slow
            // timer reread the list so "last article" stays current.
            let arrivals = false;
            for (let pages = 0; pages < 10; pages++) {
              const page = await pollChanges(cursor, controller.signal);
              const started = cursor !== null;
              const ids = new Set<string>();
              let created = !started;
              for (const event of page.items) {
                if (!event.type.startsWith("connector.")) {
                  arrivals ||= started;
                  continue;
                }
                if (event.type === "connector.created") created = true;
                else ids.add(event.resource.id);
              }
              if (created) {
                await reload(controller.signal);
                refreshed = Date.now();
              }
              for (const id of ids)
                await fetchConnector(id, controller.signal).then(
                  upsert,
                  (e) => {
                    // An instance no longer visible (removed elsewhere) leaves
                    // the list and must not stall the feed.
                    if (!(e instanceof APIError && e.status === 404)) throw e;
                    drop([id]);
                  },
                );
              cursor = page.next_cursor;
              if (!page.has_more) break;
            }
            if (arrivals || Date.now() - refreshed > LIVE_INTERVAL * 3) {
              await reload(controller.signal);
              refreshed = Date.now();
            }
          }
        } catch (e) {
          if (controller.signal.aborted) return;
          if (e instanceof APIError && (e.status === 409 || e.status === 410)) {
            cursor = null;
          } else if (e instanceof APIError && e.status === 403) {
            feed = false;
          } else if (e instanceof APIError && e.status === 401) {
            onUnauthorized();
            return;
          }
        }
      }
      timer = setTimeout(tick, feed ? LIVE_INTERVAL : LIVE_INTERVAL * 3);
    };
    void tick();
    const clock = setInterval(() => setNow(Date.now()), 30000);
    return () => {
      controller.abort();
      clearTimeout(timer);
      clearInterval(clock);
    };
  }, [status, reload, upsert, drop, onUnauthorized]);

  const kindOf = useCallback(
    (name: string) => catalog?.items.find((k) => k.kind === name),
    [catalog],
  );
  const current = useMemo(
    () => connectors.find((c) => c.connector_id === selected),
    [connectors, selected],
  );
  const sources = useMemo(() => groupSources(connectors), [connectors]);

  // Row actions report failures in plain words; a lost session logs out.
  const guarded = useCallback(
    async (action: () => Promise<void>) => {
      try {
        await action();
      } catch (e) {
        if (e instanceof APIError && e.status === 401) onUnauthorized();
        throw new Error(connectorMessage(e, catalog?.min_interval_seconds));
      }
    },
    [onUnauthorized, catalog?.min_interval_seconds],
  );
  const onPause = useCallback(
    (c: Connector) =>
      guarded(async () => {
        upsert(await disableConnector(c.connector_id, `pause:${c.connector_id}`));
        notify(`“${nameOf(c)}” paused: no new articles until you resume it.`);
        onChanged();
      }),
    [guarded, upsert, notify, onChanged],
  );
  // Asks the core to check the source now, then follows the instance until
  // that check is recorded (its health is evaluated again), a minute past
  // the moment the core scheduled it at most. Leaving the page, or retrying
  // again, aborts the wait so no answer lands on an unmounted view.
  const onRetry = useCallback(
    (c: Connector) =>
      guarded(async () => {
        const id = c.connector_id;
        retryController.current?.abort();
        const controller = new AbortController();
        retryController.current = controller;
        const { run_at } = await requestRun(id, `retry:${id}:${Date.now()}`);
        notify(`Another check of “${nameOf(c)}” was requested.`);
        const deadline = Math.max(Date.parse(run_at), Date.now()) + 60_000;
        try {
          while (Date.now() < deadline) {
            await sleep(RETRY_POLL, controller.signal);
            const fresh = await fetchConnector(id, controller.signal);
            if (fresh.health.evaluated_at === c.health.evaluated_at) continue;
            upsert(fresh);
            notify(
              displayState(fresh) === "active"
                ? `“${nameOf(c)}” is responding again.`
                : `“${nameOf(c)}” is still not responding.`,
            );
            return;
          }
        } catch (e) {
          if (controller.signal.aborted) return;
          throw e;
        } finally {
          if (retryController.current === controller) retryController.current = null;
        }
      }),
    [guarded, notify, upsert],
  );
  // The core cannot re-enable an instance: resuming creates a new one on the
  // same Source Namespace, so collected Records keep their identity.
  const onResume = useCallback(
    (c: Connector) =>
      guarded(async () => {
        const next = await createConnector({
          idempotency_key: `resume:${c.connector_id}`,
          corpus_id: corpus,
          source_namespace: c.source_namespace,
          kind: c.kind,
          config: c.config,
          schedule: c.schedule,
        });
        upsert({ ...next, display_name: next.display_name ?? c.display_name });
        notify(`Collection for “${nameOf(c)}” has resumed.`);
        onChanged();
      }),
    [guarded, corpus, upsert, notify, onChanged],
  );
  const onRemove = useCallback(
    (c: Connector) =>
      guarded(async () => {
        const { removed } = await removeSource(c.connector_id);
        drop([...removed, c.connector_id]);
        notify(`“${nameOf(c)}” removed. Articles already received stay in the feed.`);
        onChanged();
        setRemovals((n) => n + 1);
      }),
    [guarded, drop, notify, onChanged],
  );

  // The name is the facade's, for every instance of the source.
  const onRename = useCallback(
    (c: Connector, name: string) =>
      guarded(async () => {
        const { display_name } = await renameSource(c.connector_id, name);
        setConnectors((list) =>
          list.map((x) => (x.source_namespace === c.source_namespace ? { ...x, display_name } : x)),
        );
        notify(
          display_name
            ? `“${nameOf(c)}” is now called “${display_name}”.`
            : `“${nameOf(c)}” is using its original name again, “${c.source_namespace}”.`,
        );
        onChanged();
      }),
    [guarded, notify, onChanged],
  );

  // Each source's numbers, counted by the facade over every article.
  const week = useMemo(() => weekBounds(now), [now]);
  const weekKey = week.join(",");
  const counted = useNumbers(
    weekKey,
    (signal) => fetchSourceStats(week, signal),
    onUnauthorized,
    feedItems,
    undefined,
    seen?.numbers,
  );
  const countedCurrent = counted?.current ?? false;
  const countedValue = counted?.value ?? null;
  // Remembered for the next visit, with the numbers of this week.
  useEffect(() => {
    if (status !== "ready" || !catalog) return;
    const numbers =
      countedCurrent && countedValue ? { key: weekKey, value: countedValue } : seen?.numbers;
    visited = { corpus, catalog, connectors, suggestions, numbers };
  }, [
    status,
    catalog,
    corpus,
    connectors,
    suggestions,
    seen,
    countedCurrent,
    countedValue,
    weekKey,
  ]);
  // Only numbers for this week; while the facade still indexes, a source it
  // has not reached yet stays uncounted rather than zero.
  const stats = useMemo(
    () =>
      countedCurrent && countedValue
        ? new Map<string, SourceStats>(
            Object.entries(countedValue.sources).map(([namespace, s]) => [
              namespace,
              { all: s.all, caught: s.caught, week: [...s.days].reverse(), first: s.first },
            ]),
          )
        : null,
    [countedCurrent, countedValue],
  );
  const whole = countedCurrent && !!countedValue && !countedValue.building;
  const toCheck = useMemo(
    () => sources.filter((c) => needsCheck(displayState(c))).length,
    [sources],
  );

  return (
    <main
      className="board board-single sources-board"
    >
      <h1 className="visually-hidden">Sources</h1>
      <p className="visually-hidden" role="status" aria-live="polite">
        {announcement}
      </p>
      {status !== "ready" && (
        <section className="panel panel-pad">
          {status === "loading" && (
            <LoadingState label="Loading sources…" />
          )}
          {status === "unavailable" && (
            <Notice
              tone="info"
              title="Connectors are not enabled on this deployment."
            >
              The administrator can enable them on the server. The feed, search and adding texts remain available. You can also{" "}
              <button
                type="button"
                className="link-button"
                onClick={() => setUploadingImage(true)}
              >
                import an image
              </button>
              {onImportDocuments && (
                <>
                  {" "}or{" "}
                  <button type="button" className="link-button" onClick={onImportDocuments}>
                    import documents
                  </button>
                </>
              )}
              .
            </Notice>
          )}
          {status === "error" && (
            <Notice
              title="The sources could not be loaded."
              onRetry={() => setAttempt((n) => n + 1)}
            >
              {error}
            </Notice>
          )}
        </section>
      )}
      {status === "ready" && catalog && (
        <section className="sources-page" aria-labelledby="sources-title" ref={sourcesPage}>
          {/* The counts and "Add a source" sit in the top bar. */}
          <h2 id="sources-title" className="visually-hidden">
            Your sources
          </h2>
          <InBar to={bar.meta}>
            {sources.length > 0 && (
              <span className="head-count">
                {sources.length}
                <span className="visually-hidden"> source{sources.length === 1 ? "" : "s"}</span>
              </span>
            )}
            {toCheck > 0 && (
              <span className="list-count" data-tone="warn">
                {toCheck} to check
              </span>
            )}
          </InBar>
          <InBar to={bar.actions}>
            {catalog.items.length > 0 ? (
              <button type="button" className="button alerts-new" ref={addButton} onClick={openAdd}>
                <PlusIcon size={16} />
                <span className="bar-action-label">Add a source</span>
              </button>
            ) : (
              <button type="button" className="button alerts-new" onClick={() => setUploadingImage(true)}>
                <PlusIcon size={16} />
                <span className="bar-action-label">Import an image</span>
              </button>
            )}
          </InBar>
          {error && (
            <Notice title="The sources could not be refreshed." onRetry={() => setAttempt((n) => n + 1)}>
              {error} The sources shown are from the last successful read.
            </Notice>
          )}
          {sources.length === 0 && !catalog.items.length ? (
            <p className="list-empty">
              No source type is available on this deployment. You can still{" "}
              <button
                type="button"
                className="link-button"
                onClick={() => setUploadingImage(true)}
              >
                import an image
              </button>
              {onImportDocuments && (
                <>
                  {" "}or{" "}
                  <button type="button" className="link-button" onClick={onImportDocuments}>
                    import documents
                  </button>
                </>
              )}
              .
            </p>
          ) : (
            <SourceList
              sources={sources}
              kindOf={kindOf}
              stats={stats}
              whole={whole}
              highlight={highlight}
              now={now}
              onOpen={setSelected}
              onRename={onRename}
              onPause={onPause}
              onRetry={onRetry}
              onResume={onResume}
              onRemove={onRemove}
              extra={[
                <div key="source" className="add-card">
                  <button type="button" className="add-cta" onClick={openAdd}>
                    <span className="add-plus" aria-hidden="true">
                      <PlusIcon size={22} />
                    </span>
                    <span className="add-label">Add a source</span>
                    <span className="add-hint">
                      {catalog.items.some((k) => k.kind === "rss")
                        ? "A site, a newspaper or an RSS feed"
                        : catalog.items.length
                          ? "A text or a connector of another type"
                          : "A text added manually"}
                    </span>
                  </button>
                </div>,
                <div key="text" className="add-card">
                  <button type="button" className="add-cta" onClick={onAdd}>
                    <span className="add-plus" aria-hidden="true">
                      <TextAddIcon size={22} />
                    </span>
                    <span className="add-label">Add text</span>
                    <span className="add-hint">Paste a note, an article or a transcript</span>
                  </button>
                </div>,
                ...(onImportDocuments
                  ? [
                      <div key="documents" className="add-card">
                        <button type="button" className="add-cta" onClick={onImportDocuments}>
                          <span className="add-plus" aria-hidden="true">
                            <FileUploadIcon size={22} />
                          </span>
                          <span className="add-label">Import documents</span>
                          <span className="add-hint">PDF, Word, PowerPoint or Excel files</span>
                        </button>
                      </div>,
                    ]
                  : []),
                <div key="image" className="add-card">
                  <button type="button" className="add-cta" onClick={() => setUploadingImage(true)}>
                    <span className="add-plus" aria-hidden="true">
                      <ImageUploadIcon size={22} />
                    </span>
                    <span className="add-label">Import an image</span>
                    <span className="add-hint">JPEG, PNG or WebP photos</span>
                  </button>
                </div>,
                <div key="audio" className="add-card">
                  <button type="button" className="add-cta" onClick={() => setUploadingAudio(true)}>
                    <span className="add-plus" aria-hidden="true">
                      <AudioUploadIcon size={22} />
                    </span>
                    <span className="add-label">Import an audio file</span>
                    <span className="add-hint">MP3, WAV, M4A and other recordings</span>
                  </button>
                </div>,
              ]}
            />
          )}
        </section>
      )}
      {adding && catalog && (
        <Suspense
          fallback={
            <Dialog
              title="Add a source"
              closeLabel="Close adding a source"
              onClose={() => setAdding(false)}
            >
              <LoadingState label="Loading the add-source form…" rows={2} />
            </Dialog>
          }
        >
          <Dialog title="Add a source" closeLabel="Close adding a source" onClose={() => setAdding(false)}>
            <div className="add-modal">
              {catalog.items.some((k) => k.kind === "rss") ? (
                <AddSource
                  catalog={catalog}
                  corpus={corpus}
                  suggestions={suggestions}
                  existing={connectors}
                  onCreated={(c, message) => {
                    upsert(c);
                    // Added: the dialog closes on the new card.
                    setAdding(false);
                    setHighlight(c.connector_id);
                    notify(message);
                    onChanged();
                  }}
                />
              ) : (
                <p className="form-note">News feeds are not available on this deployment.</p>
              )}
              <div className="form-aside">
                <p>
                  You can also{" "}
                  <button
                    type="button"
                    className="link-button"
                    onClick={() => {
                      setAdding(false);
                      onAdd();
                    }}
                  >
                    add a text manually
                  </button>
                  {" "}or{" "}
                  <button
                    type="button"
                    className="link-button"
                    onClick={() => {
                      setAdding(false);
                      setUploadingImage(true);
                    }}
                  >
                    import an image
                  </button>
                  , for example a note, a press release or a photo: it will appear in the feed under “Added manually”.
                </p>
                {catalog.items.length > 0 && (
                  <p>
                    <button
                      type="button"
                      className="link-button"
                      onClick={() => {
                        setAdding(false);
                        setCreating(true);
                      }}
                    >
                      Add a connector of another type
                    </button>
                  </p>
                )}
                {catalog.credential_deposits === "unavailable" && (
                  <p className="inline-note">
                    <Key size={16} aria-hidden="true" /> Adding credentials is disabled on this deployment: only sources that need no credential can be added.
                  </p>
                )}
              </div>
            </div>
          </Dialog>
        </Suspense>
      )}
      {creating && catalog && (
        <Suspense
          fallback={
            <Dialog
              title="Add a connector"
              closeLabel="Close adding a connector"
              onClose={() => setCreating(false)}
            >
              <LoadingState label="Loading the add-connector form…" rows={3} />
            </Dialog>
          }
        >
          <CreateConnector
            catalog={catalog}
            corpus={corpus}
            onClose={() => setCreating(false)}
            onCreated={(c) => {
              upsert(c);
              setCreating(false);
              setSelected(c.connector_id);
              onChanged();
            }}
          />
        </Suspense>
      )}
      {uploadingAudio && (
        <Suspense
          fallback={
            <div className="toast-region" role="status">
              <p className="toast">Loading…</p>
            </div>
          }
        >
          <UploadAudio
            corpus={corpus}
            onClose={() => setUploadingAudio(false)}
            onAdded={() => {
              onChanged();
              notify("Audio file imported. It appears in Explorer once it is transcribed.");
            }}
            onOpen={
              onOpenRecord
                ? (record) => {
                    setUploadingAudio(false);
                    onOpenRecord(record);
                  }
                : undefined
            }
            onUnauthorized={onUnauthorized}
          />
        </Suspense>
      )}
      {uploadingImage && (
        <Suspense
          fallback={
            <div className="toast-region" role="status">
              <p className="toast">Loading…</p>
            </div>
          }
        >
          <UploadImage
            corpus={corpus}
            onClose={() => setUploadingImage(false)}
            onAdded={() => {
              onChanged();
              notify("Image imported. It appears in Explorer once it is indexed.");
            }}
            onOpen={
              onOpen
                ? (record, version) => {
                    setUploadingImage(false);
                    onOpen(record, version);
                  }
                : undefined
            }
            onUnauthorized={onUnauthorized}
          />
        </Suspense>
      )}
      {current && catalog && (
        <Suspense
          fallback={
            <Dialog
              title="Settings"
              label={`Settings for ${nameOf(current)}`}
              closeLabel="Close settings"
              onClose={() => setSelected(null)}
              wide
            >
              <LoadingState label="Loading settings…" rows={3} />
            </Dialog>
          }
        >
          <ConnectorDetail
            connector={current}
            kind={kindOf(current.kind)}
            catalog={catalog}
            stats={stats && (stats.get(current.source_namespace) || (whole ? NO_ARTICLES : null))}
            now={now}
            onClose={() => setSelected(null)}
            onChanged={(c) => {
              upsert(c);
              onChanged();
            }}
            onRename={onRename}
            onRemove={onRemove}
          />
        </Suspense>
      )}
    </main>
  );
}
