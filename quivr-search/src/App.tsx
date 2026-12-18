import {
  Component,
  type ComponentType,
  type ReactNode,
  lazy,
  Suspense,
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  AdminIcon,
  AgentIcon,
  AlertsIcon,
  ArrowRightIcon,
  ExplorerIcon,
  FeedIcon,
  MoonIcon,
  FileUploadIcon,
  PlusIcon,
  SearchIcon,
  SourcesIcon,
  SunIcon,
} from "./components/RailIcons";
import { Brand } from "./components/Logo";
import type { Filter } from "./components/feed/FeedPage";
import { LoadingState, Notice } from "./components/ui";
import { APIError, login, searchProfiles, session } from "./lib/search";
import { offersDeep } from "./lib/deep";
import { useAlertList, useConnectorList, useFeedStream } from "./lib/workspace";
import { countUnreadCatches } from "./lib/alerts";
import { useReadState } from "./lib/readState";
import { rememberSourceNames } from "./lib/sourceNames";
import { displayState, groupSources } from "./lib/connectors";
import { needsCheck } from "./lib/format";
import { currentTheme, onSystemTheme, saveTheme, type Theme } from "./lib/theme";
import { ChartTip } from "./components/ChartTip";
import { fetchCorpora, scopeOf, type Corpus } from "./lib/corpora";
import { clearExplorerScope, syncFacetScope } from "./lib/facetCache";
import type { SearchProfile } from "./types";
import type { AgentHandoff, AgentSession, CitationAnchor } from "./lib/agent";

// Share the opening preload with React.lazy, including its styles.
function reuseLoad<T>(load: () => Promise<T>) {
  let pending: Promise<T> | undefined;
  return () => {
    pending ??= load().catch((error) => {
      pending = undefined;
      throw error;
    });
    return pending;
  };
}

// The Feed and Alerts share the reader and the filter menus. Both load
// feed.css then alerts.css, always in that order, so alerts.css wins ties.
const loadFeedStyles = reuseLoad(() => import("./feed.css"));
const loadAlertStyles = reuseLoad(() => import("./alerts.css"));
const loadPageStyles = () => Promise.all([loadFeedStyles(), loadAlertStyles()]);
const loaders = {
  explorer: reuseLoad(() => import("./components/explorer/ExplorerView")),
  feed: reuseLoad(async () => {
    const [view] = await Promise.all([import("./components/feed/FeedPage"), loadPageStyles()]);
    return view;
  }),
  alerts: reuseLoad(async () => {
    const [view] = await Promise.all([import("./components/alerts/AlertsView"), loadPageStyles()]);
    return view;
  }),
  sources: reuseLoad(() => import("./components/connectors/ConnectorsView")),
  admin: reuseLoad(async () => {
    const [view] = await Promise.all([import("./components/admin/AdminView"), import("./admin.css")]);
    return view;
  }),
  addText: reuseLoad(() => import("./components/AddText")),
  uploadDocument: reuseLoad(() => import("./components/UploadDocument")),
  // The agent's chunk (the AI SDK, Streamdown, its styles) loads only when
  // the facade serves the agent, and never on the idle prefetch.
  agent: reuseLoad(() => import("./components/agent/AgentView")),
};
const FeedPage = lazy(() => loaders.feed().then((m) => ({ default: m.FeedPage })));
const AlertsView = lazy(() => loaders.alerts().then((m) => ({ default: m.AlertsView })));
const ConnectorsView = lazy(() =>
  loaders.sources().then((m) => ({ default: m.ConnectorsView })),
);
const AdminView = lazy(() => loaders.admin().then((m) => ({ default: m.AdminView })));
const ExplorerView = lazy(() =>
  loaders.explorer().then((m) => ({ default: m.ExplorerView })),
);
const AgentView = lazy(() => loaders.agent().then((m) => ({ default: m.AgentView })));
const AddText = lazy(() => loaders.addText().then((m) => ({ default: m.AddText })));
const UploadDocument = lazy(() => loaders.uploadDocument().then((m) => ({ default: m.UploadDocument })));
// The feed's filter with nothing picked (FeedPage's ALL), kept here so the
// shell does not load the Feed's code to reset it.
const ALL: Filter = { read: "all", alerts: [], sources: [] };

const savingData = () =>
  (navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData === true;

function prefetchTab(target: keyof typeof loaders) {
  if (!savingData()) void loaders[target]().catch(() => {});
}

function prefetchTabs() {
  if (savingData()) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let idle: number | undefined;
  let stopped = false;
  const load = async () => {
    for (const target of [...TABS.map((tab) => tab.view).filter((view) => view !== "agent"), "addText"] as const) {
      if (stopped || savingData()) return;
      await loaders[target]().catch(() => {});
    }
  };
  const schedule = () => {
    // Leave bandwidth for the first view's data and images. Hover and
    // keyboard focus can still warm any individual tab immediately.
    timer = setTimeout(() => {
      if ("requestIdleCallback" in window) idle = requestIdleCallback(() => void load(), { timeout: 4000 });
      else void load();
    }, 4000);
  };
  if (document.readyState === "complete") schedule();
  else window.addEventListener("load", schedule, { once: true });
  return () => {
    stopped = true;
    window.removeEventListener("load", schedule);
    clearTimeout(timer);
    if (idle !== undefined) cancelIdleCallback(idle);
  };
}

type Auth = "loading" | "login" | "ready" | "error";
type View = "feed" | "explorer" | "agent" | "alerts" | "sources" | "admin";
export type Doc = { record: string; version: string };

// Feed, Explorer, Alerts, Sources and the read-only Admin. The Feed is the
// home page; the Explorer searches every corpus, texts and images alike, and
// holds the former Images tab as its "Images" mode (/?view=images still
// opens it). The Agent shows only when the facade serves it.
const TABS: { view: View; label: string; href: string }[] = [
  { view: "feed", label: "Feed", href: "/" },
  { view: "explorer", label: "Explorer", href: "/?view=explorer" },
  { view: "agent", label: "Agent", href: "/?view=agent" },
  { view: "alerts", label: "Alerts", href: "/?view=alerts" },
  { view: "sources", label: "Sources", href: "/?view=sources" },
  { view: "admin", label: "Admin", href: "/?view=admin" },
];
const TAB_ICONS: Record<View, ComponentType<{ size?: number }>> = {
  feed: FeedIcon,
  explorer: ExplorerIcon,
  agent: AgentIcon,
  alerts: AlertsIcon,
  sources: SourcesIcon,
  admin: AdminIcon,
};
const TITLES: Record<View, string> = {
  feed: "Feed",
  explorer: "Explorer",
  agent: "Agent",
  alerts: "Alerts",
  sources: "Sources",
  admin: "Admin",
};

// The keys the Explorer keeps in the address (lib/explore.ts writeState).
const EXPLORER_KEYS = ["q", "f", "range", "window", "sort", "selected", "modality", "profile"];

function urlState() {
  const p = new URLSearchParams(location.search);
  const raw = p.get("view") || "";
  // The Feed is the home page (also ?view=feed, and ?view=veille of old);
  // the former Images tab's address, and ?view=audio, open the Explorer.
  const view: View =
    raw === "explorer" || raw === "images" || raw === "audio"
      ? "explorer"
      : raw === "alerts" || raw === "admin" || raw === "agent"
        ? raw
        : ["sources", "connectors"].includes(raw)
          ? "sources"
          : "feed";
  // The Explorer's own part of the address; the former Images tab opens
  // it in its Images mode, with its search and corpora.
  const explorer = new URLSearchParams();
  if (view === "explorer") {
    for (const [key, value] of p) if (EXPLORER_KEYS.includes(key)) explorer.append(key, value);
    if (raw === "images" && !explorer.has("modality")) explorer.set("modality", "image");
    if (raw === "audio" && !explorer.has("modality")) explorer.set("modality", "audio");
  }
  return {
    view,
    alert: p.get("alert"),
    // A document's timeline on the Admin tab.
    version: p.get("version"),
    // The Feed's search; the Explorer keeps its own.
    query: view === "feed" ? p.get("q") || "" : "",
    // "Similar ideas" is on unless the address turns it off.
    near: p.get("near") !== "0" && p.get("mode") !== "lexical",
    doc:
      view === "feed" && p.get("record") && p.get("doc")
        ? { record: p.get("record")!, version: p.get("doc")! }
        : null,
    // The corpora the feed or the Explorer spans: for the Explorer, every
    // corpus unless the address names some.
    corpora: (p.get("corpora") || "").split(",").filter(Boolean),
    explorer: explorer.toString(),
    // A document open in the Explorer.
    explored: view === "explorer" ? p.get("record") : null,
  };
}

// A tab whose code cannot load (offline, or a page left open across a deploy)
// says so and offers a reload, instead of emptying the whole app.
class TabBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? (
      <Notice title="This page could not load." onRetry={() => location.reload()}>
        Reload the page to get the latest version of Quivr.
      </Notice>
    ) : (
      this.props.children
    );
  }
}

// The tab the address opens on loads with the page, not after the session;
// the Agent waits for the session to say it is served.
if (urlState().view !== "agent") void loaders[urlState().view]().catch(() => {});

export default function App() {
  const [auth, setAuth] = useState<Auth>("loading");
  const [corpus, setCorpus] = useState("");
  const [agent, setAgent] = useState<AgentSession>({});
  const [authError, setAuthError] = useState("");
  const [password, setPassword] = useState("");
  const [loginBusy, setLoginBusy] = useState(false);
  const sessionRead = useRef<ReturnType<typeof session> | null>(null);
  const connect = useCallback(async () => {
    setAuthError("");
    setAuth("loading");
    try {
      sessionRead.current ??= session().finally(() => { sessionRead.current = null; });
      const config = await sessionRead.current;
      // The facade returns 200 for signed-in sessions and passwordless apps.
      setCorpus(config.corpus_id);
      const served = config as typeof config & AgentSession;
      setAgent(
        served.agent_enabled && served.agent_models?.length
          ? {
              agent_enabled: true,
              agent_models: served.agent_models,
              agent_default_model: served.agent_default_model,
            }
          : {},
      );
      setAuth("ready");
    } catch (error) {
      setAuth(
        error instanceof APIError && error.status === 401 ? "login" : "error",
      );
      setAuthError(
        error instanceof Error ? error.message : "Connection unavailable.",
      );
    }
  }, []);
  useEffect(() => {
    void connect();
  }, [connect]);
  useEffect(() => {
    const keyboard = () => {
      document.documentElement.dataset.input = "keyboard";
    };
    const pointer = () => {
      document.documentElement.dataset.input = "pointer";
    };
    window.addEventListener("keydown", keyboard);
    window.addEventListener("pointerdown", pointer);
    return () => {
      window.removeEventListener("keydown", keyboard);
      window.removeEventListener("pointerdown", pointer);
    };
  }, []);
  const onUnauthorized = useCallback(() => {
    clearExplorerScope();
    void import("./lib/history").then((cache) => cache.clearHistoryCache()).catch(() => {});
    setAuth("login");
  }, []);

  if (auth === "ready")
    return <Dashboard corpus={corpus} agent={agent} onUnauthorized={onUnauthorized} />;
  return (
    <div className="auth-page">
      <a href="/" className="brand brand-compact">
        <Brand />
      </a>
      <main className="auth-card">
        <div className="modal-icon">
          {/* Phosphor's regular LockKey (MIT), the only weight used here. */}
          <svg width={25} height={25} viewBox="0 0 256 256" fill="currentColor" aria-hidden="true">
            <path d="M128,112a28,28,0,0,0-8,54.83V184a8,8,0,0,0,16,0V166.83A28,28,0,0,0,128,112Zm0,40a12,12,0,1,1,12-12A12,12,0,0,1,128,152Zm80-72H176V56a48,48,0,0,0-96,0V80H48A16,16,0,0,0,32,96V208a16,16,0,0,0,16,16H208a16,16,0,0,0,16-16V96A16,16,0,0,0,208,80ZM96,56a32,32,0,0,1,64,0V80H96ZM208,208H48V96H208V208Z" />
          </svg>
        </div>
        <h1>Your documents.</h1>
        <p className="muted">Follow your sources. Get notified about what matters.</p>
        {auth === "loading" ? (
          <p role="status" className="auth-status">
            Connecting to your space…
          </p>
        ) : auth === "error" ? (
          <Notice title="Connection unavailable." onRetry={() => void connect()}>
            {authError}
          </Notice>
        ) : (
          <form
            onSubmit={async (event) => {
              event.preventDefault();
              if (loginBusy) return;
              setLoginBusy(true);
              setAuthError("");
              try {
                await login(password);
                setPassword("");
                await connect();
              } catch (error) {
                setAuthError(
                  error instanceof Error ? error.message : "Could not connect.",
                );
              } finally {
                setLoginBusy(false);
              }
            }}
          >
            <label className="field-label" htmlFor="password">
              Password
            </label>
            <input
              id="password"
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              autoFocus
              required
            />
            {authError && (
              <p className="error-text" role="alert">
                {authError}
              </p>
            )}
            <button className="button primary" disabled={!password || loginBusy}>
              {loginBusy ? "Connecting…" : "Open My documents"}
              <ArrowRightIcon size={17} />
            </button>
          </form>
        )}
      </main>
    </div>
  );
}

function Dashboard({
  corpus,
  agent,
  onUnauthorized,
}: {
  corpus: string;
  agent: AgentSession;
  onUnauthorized: () => void;
}) {
  const agentOn = !!agent.agent_enabled;
  const [initial] = useState(() => {
    const state = urlState();
    return state.view === "agent" && !agentOn ? { ...state, view: "feed" as View } : state;
  });
  const [view, setView] = useState<View>(initial.view);
  // The top bar's places a page fills (see InBar), held once mounted.
  const [barMeta, setBarMeta] = useState<HTMLElement | null>(null);
  const [barActions, setBarActions] = useState<HTMLElement | null>(null);
  const [barSearch, setBarSearch] = useState<HTMLElement | null>(null);
  const bar = useMemo(
    () => ({ meta: barMeta, actions: barActions, search: barSearch }),
    [barMeta, barActions, barSearch],
  );
  const [input, setInput] = useState(initial.query);
  const [searchSubmit, setSearchSubmit] = useState(0);
  const [near, setNear] = useState(initial.near);
  // "Recherche approfondie": offered when the engine serves it, off at every
  // visit, and never written to the address or to storage.
  const [profiles, setProfiles] = useState<SearchProfile[]>();
  const [deep, setDeep] = useState(false);
  const [doc, setDoc] = useState<Doc | null>(initial.doc);
  const [alert, setAlert] = useState<string | null>(initial.alert);
  const [version, setVersion] = useState<string | null>(initial.version);
  const [filter, setFilter] = useState<Filter>(ALL);
  const [paused, setPaused] = useState(false);
  const [adding, setAdding] = useState(false);
  const [importingDocuments, setImportingDocuments] = useState(false);
  const [toast, setToast] = useState<{ text: string; at: number } | null>(
    null,
  );
  const [openSource, setOpenSource] = useState<string | null>(null);
  // Every corpus the app reads; the feed and the Explorer each span some.
  const [allCorpora, setAllCorpora] = useState<Corpus[]>([]);
  // Whether the corpora were read, or could not be: the Explorer types its
  // restored filters with them, and goes on without them on a failure.
  const [corporaRead, setCorporaRead] = useState(false);
  const [explorerScope, setExplorerScope] = useState(0);
  const [feedCorpora, setFeedCorpora] = useState<string[]>(() =>
    initial.view === "feed" && initial.corpora.length ? initial.corpora : [corpus],
  );
  // The corpora the Explorer spans; none picked is "All", every corpus read.
  const [explored, setExplored] = useState<string[]>(() =>
    initial.view === "explorer" ? initial.corpora : [],
  );
  const [record, setRecord] = useState<string | null>(initial.explored);
  // The Explorer's own part of the address: its search, filters, range and
  // the document it previews (THE-1204).
  const [explorerParams, setExplorerParams] = useState(initial.explorer);
  // What the Explorer handed the Agent, until the Agent takes it.
  const [handoff, setHandoff] = useState<AgentHandoff | null>(null);
  const tookHandoff = useCallback(() => setHandoff(null), []);
  const askAgent = useCallback((next: AgentHandoff) => {
    setHandoff(next);
    setView("agent");
  }, []);
  // A citation the Agent opens in the Explorer: its exact Version and passage.
  const [recordAnchor, setRecordAnchor] = useState<CitationAnchor | null>(null);
  const fromAgent = useCallback((params: string, anchor?: CitationAnchor) => {
    if (params) setExplorerParams(params);
    setRecordAnchor(anchor || null);
    setRecord(anchor?.record || null);
    setView("explorer");
  }, []);
  // Any other document, or the list, leaves the citation behind.
  const openExplored = useCallback((id: string | null) => {
    setRecordAnchor(null);
    setRecord(id);
  }, []);
  // The Agent's page keeps the monitoring work for after its first paint.
  const focused = view === "explorer" || view === "agent";
  const scope = scopeOf(feedCorpora, corpus);
  // The corpora the Explorer reads: "All" waits for the list of corpora,
  // and is the home corpus alone when that list cannot be read.
  const explorerPicked = useMemo(
    () =>
      explored.length
        ? explored
        : allCorpora.length
          ? allCorpora.map((c) => c.corpus_id)
          : corporaRead
            ? [corpus]
            : [],
    [explored, allCorpora, corporaRead, corpus],
  );
  const searchRef = useRef<HTMLInputElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const query = input.trim();

  // Keep the opening Explorer free of monitoring work until its list paints.
  // Other views can use that data immediately, including links and badges.
  const [explorerReady, setExplorerReady] = useState(false);
  const [backgroundReady, setBackgroundReady] = useState(false);
  const explorerPainted = useCallback(() => setExplorerReady(true), []);
  useEffect(() => {
    if (backgroundReady || (view === "explorer" && !explorerReady)) return;
    let afterPaint = 0;
    const frame = requestAnimationFrame(() => {
      afterPaint = requestAnimationFrame(() => setBackgroundReady(true));
    });
    return () => {
      cancelAnimationFrame(frame);
      cancelAnimationFrame(afterPaint);
    };
  }, [backgroundReady, explorerReady, view]);
  const hold = () => paused;
  const feed = useFeedStream(hold, onUnauthorized, scope, backgroundReady || !focused);
  const alerts = useAlertList(onUnauthorized, backgroundReady || view === "feed" || view === "alerts");
  const sources = useConnectorList(onUnauthorized, backgroundReady || !focused);
  // Before any child renders: every label of a source reads these names.
  useMemo(() => rememberSourceNames(sources.connectors), [sources.connectors]);
  const reading = useReadState();
  const titles = useMemo(
    () => new Map(feed.items.map((item) => [item.record_id, item.title])),
    [feed.items],
  );

  useEffect(() => {
    if (backgroundReady) return prefetchTabs();
  }, [backgroundReady]);
  const listedFor = useRef<string | undefined>(undefined);
  const inExplorer = view === "explorer";
  // Bumped when documents are imported, since a new folder is a new corpus.
  const [corporaRevision, setCorporaRevision] = useState(0);
  const corporaChanged = useCallback(() => setCorporaRevision((n) => n + 1), []);
  useEffect(() => {
    // Recheck the readable corpus set on return to Explorer. Known values
    // can paint while this metadata request runs.
    const fresh = listedFor.current === corpus;
    if (fresh && !inExplorer && !corporaRevision) return;
    const controller = new AbortController();
    const applyCorpora = (items: Corpus[]) => {
      listedFor.current = corpus;
      const known = new Set(items.map((c) => c.corpus_id));
      if (syncFacetScope(known)) {
        // Remount the detail, gallery, audio player and live facet readers
        // together. The first corpus discovery keeps the cold list intact.
        setExplorerScope((scope) => scope + 1);
        openExplored(null);
        setExplorerParams((current) => {
          const params = new URLSearchParams(current);
          params.delete("selected");
          return params.toString();
        });
      }
      setAllCorpora(items);
      // A corpus the address names that the app no longer reads is dropped.
      setFeedCorpora((ids) => {
        const kept = ids.filter((id) => known.has(id));
        return kept.length === ids.length ? ids : kept.length ? kept : [corpus];
      });
      // Every corpus named gone: the Explorer spans them all.
      setExplored((ids) => {
        const kept = ids.filter((id) => known.has(id));
        return kept.length === ids.length ? ids : kept;
      });
      setCorporaRead(true);
    };
    Promise.resolve().then(() => {
      controller.signal.throwIfAborted();
      return fetchCorpora(controller.signal, { fresh });
    })
      .then(async ({ items, counts_refreshing }) => {
        if (controller.signal.aborted) return;
        applyCorpora(items);
        if (counts_refreshing) {
          const withCounts = await fetchCorpora(controller.signal, { waitForCounts: true });
          if (!controller.signal.aborted) applyCorpora(withCounts.items);
        }
      })
      .catch((error) => {
        if (controller.signal.aborted) return;
        if (error instanceof APIError && error.status === 401) return onUnauthorized();
        setCorporaRead(true);
      });
    return () => controller.abort();
  }, [corpus, inExplorer, onUnauthorized, openExplored, corporaRevision]);
  useEffect(() => {
    const controller = new AbortController();
    Promise.resolve().then(() => {
      controller.signal.throwIfAborted();
      return searchProfiles(controller.signal);
    })
      .then((list) => {
        if (!controller.signal.aborted) setProfiles(list.items || []);
      })
      .catch(() => {
        if (!controller.signal.aborted) setProfiles([]);
      });
    return () => controller.abort();
  }, []);

  const notify = useCallback((text: string) => {
    setToast({ text, at: Date.now() });
  }, []);
  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), 3500);
    return () => clearTimeout(timer);
  }, [toast]);

  // Opening an article marks it read in this browser: in the same render
  // when opened from a page, which answers the click once (THE-1056), and
  // after it for an article the address or an alert opens.
  const { isUnread, markRead } = reading;
  const open = useCallback((record: string, version: string) => {
    setView("feed");
    setDoc({ record, version });
    markRead({ record_id: record, version_id: version });
  }, [markRead]);
  useEffect(() => {
    if (doc) markRead({ record_id: doc.record, version_id: doc.version });
  }, [doc, markRead]);

  useEffect(() => {
    const p = new URLSearchParams();
    if (view !== "feed") p.set("view", view);
    if (view === "alerts" && alert) p.set("alert", alert);
    if (view === "admin" && version) p.set("version", version);
    if (view === "feed" && query) p.set("q", query);
    if (view === "feed" && query && !near) p.set("near", "0");
    if (view === "feed" && scope) p.set("corpora", scope);
    if (view === "explorer" && explored.length) p.set("corpora", explored.join(","));
    if (view === "explorer")
      for (const [key, value] of new URLSearchParams(explorerParams)) p.append(key, value);
    if (view === "explorer" && record) p.set("record", record);
    if (view === "feed" && doc) {
      p.set("record", doc.record);
      p.set("doc", doc.version);
    }
    history.replaceState(
      null,
      "",
      p.size ? "?" + p.toString() : location.pathname,
    );
    const explorerQuery = view === "explorer" ? new URLSearchParams(explorerParams).get("q") : "";
    document.title =
      view === "feed" && query
        ? `${query} — Quivr Watch`
        : explorerQuery
          ? `${explorerQuery} — Explorer — Quivr Watch`
          : `${TITLES[view]} — Quivr Watch`;
  }, [view, alert, version, query, near, doc, scope, explored, explorerParams, record]);

  // "/" or Ctrl/Cmd+K puts the cursor in the search box, from any page.
  useEffect(() => {
    const listener = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement;
      const typing =
        ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName) ||
        target.isContentEditable;
      if (adding || importingDocuments || document.querySelector("dialog[open]")) return;
      if (
        (event.key === "/" && !typing) ||
        ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k")
      ) {
        // The Explorer has its own search field, the Agent its question box.
        const field =
          document.querySelector<HTMLInputElement | HTMLTextAreaElement>(
            "main:not([hidden]) #explorer-search, main:not([hidden]) #agent-prompt",
          ) || searchRef.current;
        if (!field) return;
        event.preventDefault();
        field.focus();
        field.select();
      }
    };
    window.addEventListener("keydown", listener);
    return () => window.removeEventListener("keydown", listener);
  }, [adding, importingDocuments]);

  // Articles an alert caught that this browser has not read yet, dated by
  // the facade's index (every catch, not only the feed's latest articles).
  const alertCount = useMemo(
    () => countUnreadCatches(alerts.list, feed.items, isUnread),
    [alerts.list, feed.items, isUnread],
  );
  const toCheck = useMemo(
    () => groupSources(sources.connectors).filter((c) => needsCheck(displayState(c))).length,
    [sources.connectors],
  );
  const badges: Record<View, string> = {
    explorer: "",
    agent: "",
    feed: "",
    alerts: alertCount ? String(alertCount) : "",
    sources: toCheck ? String(toCheck) : "",
    admin: "",
  };
  const badgeLabels: Record<View, string> = {
    explorer: "",
    agent: "",
    feed: "",
    admin: "",
    alerts: `${alertCount} unread article${alertCount === 1 ? "" : "s"} caught by your alerts`,
    sources: `${toCheck} source${toCheck === 1 ? "" : "s"} to check`,
  };
  const liveLabel = paused ? "Paused" : feed.live ? "Live" : "Reconnecting…";
  // The tab shown follows `view` in a background render: a click on the rail
  // marks the tab at once, then the page it leaves unmounts and the new one
  // mounts without holding that frame (THE-1056). The address, the title and
  // the other state follow `view` at once.
  const page = useDeferredValue(view);
  const [theme, setTheme] = useState<Theme>(currentTheme);
  useEffect(() => onSystemTheme(setTheme), []);

  return (
    <div className="shell" data-view={view} data-alerts-pending={!alerts.ready || undefined}>
      <nav className="rail" aria-label="Sections">
        <a
          className="rail-brand"
          href="/"
          data-tip="Quivr Watch"
          onClick={(event) => {
            event.preventDefault();
            // Home: the Feed, its search, filters and reader cleared.
            setView("feed");
            setInput("");
            setDoc(null);
            setFilter(ALL);
          }}
        >
          <span className="rail-logo" aria-hidden="true" />
          <span className="visually-hidden">Quivr Watch, home</span>
        </a>
        <span className="rail-sep" aria-hidden="true" />
        {TABS.filter((tab) => tab.view !== "agent" || agentOn).map(({ view: target, label, href }) => {
          const Icon = TAB_ICONS[target];
          const tab = (
            <a
              key={target}
              href={href}
              className="rail-tab"
              data-section={target}
              data-tip={label}
              aria-current={view === target ? "page" : undefined}
              onMouseEnter={() => prefetchTab(target)}
              onFocus={() => prefetchTab(target)}
              onClick={(event) => {
                event.preventDefault();
                if (target === "alerts") setAlert(null);
                if (target === "explorer") setRecord(null);
                if (target !== view) setDoc(null);
                setView(target);
              }}
            >
              <Icon />
              <span className="visually-hidden">{label}</span>
              {badges[target] && (
                <span className="rail-badge" data-kind={target}>
                  <span aria-hidden="true">
                    {target === "alerts" ? badges[target] : ""}
                  </span>
                  <span className="visually-hidden">
                    , {badgeLabels[target]}
                  </span>
                </span>
              )}
            </a>
          );
          if (target !== "admin") return tab;
          // Admin sits at the bottom, under the two tools: adding a text
          // (mostly for apps) and pausing arrivals.
          return (
            <div key={target} className="rail-foot">
              <button
                type="button"
                className="rail-tool"
                data-tip={theme === "dark" ? "Switch to light mode" : "Switch to dark mode"}
                onClick={() => {
                  const next = theme === "dark" ? "light" : "dark";
                  saveTheme(next);
                  setTheme(next);
                }}
              >
                {theme === "dark" ? <SunIcon /> : <MoonIcon />}
                <span className="visually-hidden">
                  {theme === "dark" ? "Switch to light mode" : "Switch to dark mode"}
                </span>
              </button>
              <button
                type="button"
                className="rail-tool"
                data-tip="Add text"
                onClick={() => setAdding(true)}
              >
                <PlusIcon />
                <span className="visually-hidden">Add text</span>
              </button>
              <button
                type="button"
                className="rail-tool"
                data-tip="Import documents"
                onPointerEnter={() => prefetchTab("uploadDocument")}
                onClick={() => setImportingDocuments(true)}
              >
                <FileUploadIcon />
                <span className="visually-hidden">Import documents</span>
              </button>
              <button
                type="button"
                className="rail-tool bar-live"
                data-state={paused ? "paused" : feed.live ? "live" : "off"}
                aria-pressed={!paused}
                data-tip={paused ? "Resume arrivals" : "Pause arrivals"}
                onClick={() => {
                  if (paused) feed.showPending();
                  setPaused((p) => !p);
                  notify(
                    paused
                      ? "New articles appear again as soon as they arrive."
                      : "Arrivals paused: new articles will appear when you resume.",
                  );
                }}
              >
                <span className="bar-live-dot" aria-hidden="true" />
                <span className="visually-hidden">{liveLabel}</span>
              </button>
              <span className="rail-sep" aria-hidden="true" />
              {tab}
            </div>
          );
        })}
      </nav>
      <header className="bar">
        <span className="bar-view">
          <span className="bar-view-icon" aria-hidden="true">
            {(() => {
              const ViewIcon = TAB_ICONS[view];
              return <ViewIcon size={16} />;
            })()}
          </span>
          {TITLES[view]}
          {/* A page's own figures beside its title: its count, what needs a look. */}
          <span className="bar-meta" ref={setBarMeta} data-stale={view !== page || undefined} />
        </span>
        {/* The Explorer has its own search, at the top of its page; the
            Agent has its question box. */}
        {view === "agent" ? (
          <div className="bar-slot" />
        ) : view === "explorer" && !record ? (
          <div className="bar-slot" ref={setBarSearch} data-stale={view !== page || undefined} />
        ) : (
        <form
          role="search"
          className="bar-search"
          data-active={!!query || undefined}
          onSubmit={(event) => {
            event.preventDefault();
            setView("feed");
            setSearchSubmit((n) => n + 1);
          }}
        >
          <span className="bar-search-icon" aria-hidden="true">
            <SearchIcon size={16} />
          </span>
          <input
            ref={searchRef}
            type="search"
            aria-label="Search the feed"
            placeholder="Search for a word, a place, a person…"
            value={input}
            maxLength={500}
            onChange={(event) => {
              setInput(event.target.value);
              setView("feed");
              setDoc(null);
              // A search keeps the chosen sources, which it searches within.
              setFilter((f) =>
                f.read === "all" && !f.alerts.length ? f : { ...ALL, sources: f.sources },
              );
            }}
            onKeyDown={(event) => {
              if (event.key === "Escape" && input) {
                event.preventDefault();
                setInput("");
              }
            }}
          />
          {input ? (
            <button
              type="button"
              className="bar-clear"
              onClick={() => {
                setInput("");
                searchRef.current?.focus();
              }}
            >
              Clear
            </button>
          ) : (
            <kbd className="bar-kbd" aria-hidden="true">
              /
            </kbd>
          )}
        </form>
        )}
        {/* A page's main action, at the top right. Until the page asked for
            is drawn (`page` follows `view`), the previous page's stay hidden. */}
        <div className="bar-actions" ref={setBarActions} data-stale={view !== page || undefined} />
      </header>
      <TabBoundary key={page}>
        <Suspense fallback={<LoadingState label="Loading…" rows={4} />}>
          {page === "feed" ? (
            <FeedPage
              corpus={corpus}
              corpora={feedCorpora}
              scope={scope}
              allCorpora={allCorpora}
              onCorpora={setFeedCorpora}
              query={query}
              near={near}
              onNear={setNear}
              deepOffered={offersDeep(profiles || [])}
              deep={deep}
              onDeep={setDeep}
              submit={searchSubmit}
              filter={filter}
              onFilter={setFilter}
              doc={doc}
              onOpen={open}
              onClose={() => setDoc(null)}
              onQuery={setInput}
              feed={feed}
              alerts={alerts}
              connectors={sources.connectors}
              onSourcesOpen={() => void sources.reload()}
              reading={reading}
              scroller={scroller}
              onAdd={() => setAdding(true)}
              onAlerts={() => {
                setDoc(null);
                setView("alerts");
              }}
              onSources={(id) => {
                setDoc(null);
                setOpenSource(id || null);
                setView("sources");
              }}
              notify={notify}
              onUnauthorized={onUnauthorized}
            />
          ) : page === "alerts" ? (
            <AlertsView
              corpus={corpus}
              bar={bar}
              selected={alert}
              onSelect={setAlert}
              doc={doc}
              // Articles open in the reader over the page; the open one closes it.
              onOpen={(record, version) => setDoc(doc?.record === record ? null : { record, version })}
              onCloseDoc={() => setDoc(null)}
              onSimilar={(text) => {
                setInput(text);
                setNear(true);
                setFilter(ALL);
                setDoc(null);
                setView("feed");
              }}
              connectors={sources.connectors}
              feedItems={feed.items}
              isUnread={reading.isUnread}
              onMarkAllRead={reading.markAllRead}
              onChanged={() => void alerts.reload()}
              notify={notify}
              onUnauthorized={onUnauthorized}
            />
          ) : page === "explorer" ? (
            <ExplorerView
              key={explorerScope}
              corpus={corpus}
              corpora={allCorpora}
              corporaRead={corporaRead}
              profiles={profiles}
              picked={explorerPicked}
              all={!explored.length}
              onPicked={setExplored}
              record={record}
              onRecord={openExplored}
              onReady={explorerPainted}
              initial={explorerParams}
              onState={setExplorerParams}
              onAskAgent={agentOn ? askAgent : undefined}
              recordAnchor={recordAnchor}
              notify={notify}
              onCorporaChanged={corporaChanged}
              onUnauthorized={onUnauthorized}
            />
          ) : page === "agent" ? (
            <AgentView
              session={agent}
              corpora={allCorpora}
              handoff={handoff}
              onHandoff={tookHandoff}
              onExplorer={fromAgent}
              onUnauthorized={onUnauthorized}
            />
          ) : page === "admin" ? (
            <AdminView
              titles={titles}
              connectors={sources.connectors}
              selected={version}
              onSelect={setVersion}
              onOpen={(record, target) => {
                setVersion(null);
                open(record, target);
              }}
              onAdd={() => setAdding(true)}
              onSources={() => {
                setOpenSource(null);
                setView("sources");
              }}
              onUnauthorized={onUnauthorized}
            />
          ) : (
            <ConnectorsView
              corpus={corpus}
              bar={bar}
              feedItems={feed.items}
              initialSelected={openSource}
              onChanged={() => void sources.reload()}
              onAdd={() => setAdding(true)}
              onOpen={open}
              notify={notify}
              onUnauthorized={onUnauthorized}
            />
          )}
        </Suspense>
      </TabBoundary>
      <ChartTip />
      <div className="toast-region" role="status" aria-live="polite">
        {toast && (
          <p className="toast" key={toast.at}>
            {toast.text}
          </p>
        )}
      </div>
      {adding && (
        <TabBoundary>
          <Suspense
            fallback={
              <div className="toast-region" role="status">
                <p className="toast">Loading…</p>
              </div>
            }
          >
            <AddText
              corpus={corpus}
              onClose={() => setAdding(false)}
              onAdded={() => undefined}
              onOpen={(record, version) => {
                setAdding(false);
                open(record, version);
              }}
            />
          </Suspense>
        </TabBoundary>
      )}
      {importingDocuments && (
        <TabBoundary>
          <Suspense
            fallback={
              <div className="toast-region" role="status">
                <p className="toast">Loading…</p>
              </div>
            }
          >
            <UploadDocument
              corpus={corpus}
              onClose={() => setImportingDocuments(false)}
              onAdded={() => {
                corporaChanged();
                notify("Documents imported. They appear in Explorer once their text is read.");
              }}
              onUnauthorized={onUnauthorized}
            />
          </Suspense>
        </TabBoundary>
      )}
    </div>
  );
}
