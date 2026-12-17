// The Admin tab (THE-796): one line on whether all is well, the pipeline
// (where documents spend their time, step by step, and the plugins running
// each), then what goes through it: the live flow of the latest documents
// (one document's timeline opens beside it), with the plugins, the usage and
// the documents stored per day a click away, and the day at a glance beside. The page holds on one
// screen; the flow scrolls inside. Read-only.
import {
  Suspense,
  lazy,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import {
  CheckCircle,
  Pulse,
  WarningCircle,
  XCircle,
  Moon,
} from "@phosphor-icons/react";
import { EmptyState, Notice } from "../ui";
import {
  STEPS,
  acceptedAt,
  duration,
  short,
  slower,
  sourceName,
  titleOf,
  useAdminStream,
  verdict,
  type AdminRow,
  type AdminStats,
  type Cell,
} from "../../lib/admin";
import { TimelinePanel } from "./TimelinePanel";
import { Glance } from "./Glance";
import { SourceLogo, logoIds } from "../feed/SourceLogo";
import type { Connector } from "../../lib/connectors";
import { Bottlenecks } from "./Bottlenecks";
import { AdminSection } from "./AdminSection";

// The sections behind a tab load only when their tab opens (or is pointed at):
// opening Admin downloads the flow, not every panel up front.
const SECTION_LOADERS = {
  plugins: () => import("./Plugins").then((m) => ({ default: m.Plugins })),
  usage: () => import("./Usage").then((m) => ({ default: m.Usage })),
  search: () => import("./SearchPhases").then((m) => ({ default: m.SearchPhases })),
  history: () => import("./History").then((m) => ({ default: m.History })),
};
const Plugins = lazy(SECTION_LOADERS.plugins);
const Usage = lazy(SECTION_LOADERS.usage);
const SearchPhases = lazy(SECTION_LOADERS.search);
const History = lazy(SECTION_LOADERS.history);
const preload = (key: string) =>
  void SECTION_LOADERS[key as keyof typeof SECTION_LOADERS]?.().catch(() => {});

/** While a tab's code loads: the section's own loading frame, so nothing jumps. */
function SectionLoading({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <Suspense fallback={<AdminSection id={id} title={title} bare status="loading" />}>{children}</Suspense>
  );
}

// The tabs of the panel under the pipeline. Plugins, usage and the documents
// stored are sections
// of their own (admin/, built on AdminSection), shown without their frame.
const TABS = [
  { key: "flow", label: "Flow", title: "What is moving through the pipeline" },
  { key: "plugins", label: "Plugins", title: "Plugins" },
  { key: "usage", label: "Usage", title: "Usage" },
  { key: "search", label: "Search", title: "Phases of a search" },
  { key: "history", label: "Stored", title: "Stored documents" },
] as const;
type Tab = (typeof TABS)[number]["key"];

const clock = new Intl.DateTimeFormat("en-GB", {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});
// The live dot pulses this long after an update.
const ACTIVE_MS = 2500;
// A lost stream is reported after this long, so a reconnection that works at
// once shows nothing.
const BANNER_DELAY_MS = 4000;

export function AdminView({
  titles,
  connectors,
  selected,
  onSelect,
  onOpen,
  onAdd,
  onSources,
  onUnauthorized,
}: {
  /** Titles the Feed already knows, for documents without a title Part. */
  titles: Map<string, string>;
  /** The sources, for their logos. */
  connectors: Connector[];
  selected: string | null;
  onSelect: (version: string | null) => void;
  onOpen: (record: string, version: string) => void;
  onAdd: () => void;
  onSources: () => void;
  onUnauthorized: () => void;
}) {
  const admin = useAdminStream(onUnauthorized);
  const active = useRecent(admin.lastEvent, ACTIVE_MS);
  const offline = useLater(
    admin.status === "ready" && (!admin.connected || !admin.live),
    BANNER_DELAY_MS,
  );
  const logoOf = useMemo(() => logoIds(connectors), [connectors]);
  // A document opened from elsewhere (its timeline) shows in the flow's tab.
  const [tab, setTab] = useState<Tab>("flow");
  useEffect(() => {
    if (selected) setTab("flow");
  }, [selected]);

  const showUsage = useCallback(() => setTab("usage"), []);

  // WAI-ARIA tabs: arrows move between tabs (wrapping), Home and End jump to
  // the first and last; the tab reached opens and takes the focus.
  const onTabKey = useCallback((event: KeyboardEvent<HTMLButtonElement>) => {
    const at = TABS.findIndex((x) => x.key === event.currentTarget.dataset.tab);
    const to =
      event.key === "ArrowRight"
        ? (at + 1) % TABS.length
        : event.key === "ArrowLeft"
          ? (at + TABS.length - 1) % TABS.length
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? TABS.length - 1
              : -1;
    if (to < 0 || at < 0) return;
    event.preventDefault();
    const next = TABS[to];
    setTab(next.key);
    preload(next.key);
    document.getElementById(`admin-tab-${next.key}`)?.focus();
  }, []);

  return (
    <main className="board admin-board" aria-labelledby="admin-title">
      <header className="admin-head">
        <h1 id="admin-title">Admin</h1>
        {admin.status === "ready" && (
          <span
            className="admin-live"
            data-state={
              !admin.connected
                ? "off"
                : !admin.live
                  ? "polling"
                  : active
                    ? "active"
                    : "live"
            }
          >
            <span className="admin-live-dot" aria-hidden="true" />
            {!admin.connected
              ? "Reconnecting…"
              : admin.live
                ? "Live"
                : "Every 5 s"}
          </span>
        )}
        <span className="admin-scope">My documents · read-only</span>
      </header>
      <p className="visually-hidden" role="status" aria-live="polite">
        {admin.announcement}
      </p>
      {admin.status === "loading" ? (
        <AdminSkeleton />
      ) : admin.status === "unavailable" ? (
        <Notice
          tone="info"
          title="Monitoring is not enabled on this deployment."
        >
          {admin.error}
        </Notice>
      ) : admin.status === "error" ? (
        <Notice title="Monitoring unavailable." onRetry={admin.reload}>
          {admin.error}
        </Notice>
      ) : (
        <>
          <Bottlenecks
            onUnauthorized={onUnauthorized}
            stats={admin.stats}
            bare
            lead={admin.stats && <StatusLine stats={admin.stats} />}
          />
          <div className="admin-lower">
          <div className="panel admin-tabs">
            <div className="admin-tabs-head">
              <h2 id="admin-tabs-title">{TABS.find((t) => t.key === tab)?.title}</h2>
              {tab === "flow" && admin.rows.length > 0 && (
                <span className="admin-tabs-count">
                  {admin.rows.length} latest document
                  {admin.rows.length === 1 ? "" : "s"}
                </span>
              )}
              <div className="admin-tablist segmented" role="tablist" aria-label="What to show">
                {TABS.map((t) => (
                  <button
                    key={t.key}
                    type="button"
                    role="tab"
                    id={`admin-tab-${t.key}`}
                    data-tab={t.key}
                    aria-selected={tab === t.key}
                    aria-controls={`admin-panel-${t.key}`}
                    tabIndex={tab === t.key ? 0 : -1}
                    onClick={() => setTab(t.key)}
                    onPointerEnter={() => preload(t.key)}
                    onFocus={() => preload(t.key)}
                    onKeyDown={onTabKey}
                  >
                    {t.label}
                  </button>
                ))}
              </div>
            </div>
            <div
              className="admin-tabpanel"
              role="tabpanel"
              id={`admin-panel-${tab}`}
              aria-labelledby={`admin-tab-${tab}`}
            >
              {tab === "plugins" && (
                <SectionLoading id="plugins" title="Plugins">
                  <Plugins
                    onUnauthorized={onUnauthorized}
                    stats={admin.stats}
                    connectors={connectors}
                    bare
                  />
                </SectionLoading>
              )}
              {tab === "usage" && (
                <SectionLoading id="usage" title="Usage">
                  <Usage onUnauthorized={onUnauthorized} stats={admin.stats} bare />
                </SectionLoading>
              )}
              {tab === "search" && (
                <SectionLoading id="search-phases" title="Phases of a search">
                  <SearchPhases onUnauthorized={onUnauthorized} bare />
                </SectionLoading>
              )}
              {tab === "history" && (
                <SectionLoading id="history" title="Stored documents">
                  <History onUnauthorized={onUnauthorized} bare />
                </SectionLoading>
              )}
              {tab === "flow" && (
                <FlowSection
                  rows={admin.rows}
                  fresh={admin.fresh}
                  busy={admin.busy}
                  offline={offline}
                  connected={admin.connected}
                  titles={titles}
                  logoOf={logoOf}
                  selected={selected}
                  onSelect={onSelect}
                  onOpen={onOpen}
                  onAdd={onAdd}
                  onSources={onSources}
                  onUnauthorized={onUnauthorized}
                />
              )}
            </div>
          </div>
          <Glance onUnauthorized={onUnauthorized} onDetail={showUsage} />
          </div>
        </>
      )}
    </main>
  );
}

/**
 * The flow tab: the latest documents and the timeline of the one opened. It
 * alone holds the 1 s clock, so the rest of the page does not repaint with it,
 * and only the rows still under way receive the time.
 */
function FlowSection({
  rows,
  fresh,
  busy,
  offline,
  connected,
  titles,
  logoOf,
  selected,
  onSelect,
  onOpen,
  onAdd,
  onSources,
  onUnauthorized,
}: {
  rows: AdminRow[];
  fresh: Set<string>;
  busy: number;
  offline: boolean;
  connected: boolean;
  titles: Map<string, string>;
  logoOf: Map<string, string>;
  selected: string | null;
  onSelect: (version: string | null) => void;
  onOpen: (record: string, version: string) => void;
  onAdd: () => void;
  onSources: () => void;
  onUnauthorized: () => void;
}) {
  const running = rows.some(hasRun);
  const now = useNow(running);
  const row = rows.find((r) => r.version_id === selected);

  const close = useCallback(() => {
    const version = selected;
    onSelect(null);
    // Back to the row that opened the panel, or to the flow if it left.
    requestAnimationFrame(() =>
      (
        document.querySelector<HTMLElement>(
          `[data-version="${CSS.escape(version || "")}"]`,
        ) || document.getElementById("flow-title")
      )?.focus(),
    );
  }, [selected, onSelect]);

  return (
    <div className="admin-main" data-open={selected ? "" : undefined}>
      <section className="admin-flow" aria-labelledby="flow-title">
        <h2 id="flow-title" className="visually-hidden" tabIndex={-1}>
          Live flow
        </h2>
        {offline && (
          <p className="admin-banner" role="status">
            <span className="admin-banner-dot" aria-hidden="true" />
            {!connected
              ? "Connection to monitoring lost. Reconnecting automatically…"
              : "The change stream is down: the list updates every 5 s in the meantime."}
          </p>
        )}
        {busy > 0 && (
          <p className="admin-banner" data-tone="busy" role="status">
            High volume: {busy} documents in 10 s. The list keeps the 50 most recent, without animation.
          </p>
        )}
        {rows.length === 0 ? (
          <EmptyState
            className="admin-empty"
            icon={<Pulse size={26} aria-hidden="true" />}
            title="No documents yet"
            actions={
              <>
                <button type="button" className="button primary" onClick={onAdd}>
                  Add text
                </button>
                <button type="button" className="button" onClick={onSources}>
                  Add a source
                </button>
              </>
            }
          >
            Each document appears here as soon as it is received, then moves forward step by step: read, split, searchable, vectors, alerts. Add a text to watch it go through.
          </EmptyState>
        ) : (
          <div className="flow-table">
            <ol className="flow-rows" aria-label="Latest documents">
              {rows.map((r) => (
                <FlowRow
                  key={r.version_id}
                  row={r}
                  title={titleOf(r, titles)}
                  fresh={fresh.has(r.version_id)}
                  selected={r.version_id === selected}
                  now={live(r) ? now : 0}
                  logo={logoOf.get(r.source_namespace)}
                  onSelect={onSelect}
                />
              ))}
            </ol>
          </div>
        )}
      </section>
      {selected && (
        <TimelinePanel
          key={selected}
          version={selected}
          row={row}
          titles={titles}
          now={now}
          onClose={close}
          onOpen={onOpen}
          onUnauthorized={onUnauthorized}
        />
      )}
    </div>
  );
}

const hasRun = (row: AdminRow) => row.flow.some((c) => c.state === "run");

/**
 * Whether a row shows the time passing: a step running, or a document still on
 * its way (its wait so far). Finished rows get a constant, so the clock's tick
 * leaves them, memoized, untouched.
 */
const live = (row: AdminRow) =>
  hasRun(row) ||
  (row.state !== "quarantined" &&
    row.state !== "withdrawn" &&
    !row.steps.retrieval_ready_at);

/** The current time, ticking every second while a step is running. */
function useNow(ticking: boolean) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    setNow(Date.now());
    if (!ticking) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [ticking]);
  return now;
}

/** True for `ms` after each change of `at`. */
function useRecent(at: number, ms: number) {
  const [recent, setRecent] = useState(false);
  useEffect(() => {
    if (!at) return;
    setRecent(true);
    const timer = setTimeout(() => setRecent(false), ms);
    return () => clearTimeout(timer);
  }, [at, ms]);
  return recent;
}

/** True once `condition` has held for `ms`. */
function useLater(condition: boolean, ms: number) {
  const [later, setLater] = useState(false);
  useEffect(() => {
    if (!condition) return setLater(false);
    const timer = setTimeout(() => setLater(true), ms);
    return () => clearTimeout(timer);
  }, [condition, ms]);
  return later;
}

const HEALTH_ICONS = {
  ok: CheckCircle,
  quiet: Moon,
  warn: WarningCircle,
  bad: XCircle,
};

/**
 * The page's state on one line: the verdict, then the hour's numbers
 * (received to searchable, documents per minute, waiting, errors).
 */
function StatusLine({ stats }: { stats: AdminStats }) {
  const { tone, text } = verdict(stats);
  const Icon = HEALTH_ICONS[tone];
  const cut = text.indexOf(": ");
  const head = cut > 0 ? text.slice(0, cut) : text.replace(/\.$/, "");
  // All well, the numbers say the rest; otherwise the sentence does.
  const rest = cut > 0 && tone !== "ok" ? text.slice(cut + 2) : "";
  const perMinute = stats.per_minute.toLocaleString("en-GB", { maximumFractionDigits: 1 });
  return (
    <section className="admin-status" data-tone={tone} aria-labelledby="health-title">
      <h2 id="health-title" className="visually-hidden">
        Status of the last hour
      </h2>
      <p className="admin-status-line">
        <Icon size={20} weight="fill" aria-hidden="true" />
        <b>{head}</b>
        {rest && <span className="admin-status-rest">{rest}</span>}
        <span className="admin-status-figures">
          {stats.searchable_p95_ms !== null && (
            <span data-tone={slower(stats) ? "warn" : undefined}>
              Received → searchable in {short(stats.searchable_p95_ms)} (p95
              {stats.searchable_day_p95_ms !== null && `, ${short(stats.searchable_day_p95_ms)} over 24 h`})
            </span>
          )}
          <span>
            {perMinute} document{stats.per_minute === 1 ? "" : "s"}/min
          </span>
          <span data-tone={stats.stuck ? "warn" : undefined}>
            {stats.waiting} waiting
            {stats.stuck ? `, ${stats.stuck} slower than usual` : ""}
          </span>
          <span data-tone={stats.errors ? "bad" : undefined}>
            {stats.errors} error{stats.errors === 1 ? "" : "s"}
          </span>
        </span>
      </p>
    </section>
  );
}

const FlowRow = memo(function FlowRow({
  row,
  title,
  fresh,
  selected,
  now,
  logo,
  onSelect,
}: {
  row: AdminRow;
  title: string;
  fresh: boolean;
  selected: boolean;
  now: number;
  /** The connector whose site gives the source its logo. */
  logo?: string;
  onSelect: (version: string) => void;
}) {
  const at = acceptedAt(row);
  const accepted = Date.parse(at);
  const ready = row.steps.retrieval_ready_at
    ? Date.parse(row.steps.retrieval_ready_at)
    : undefined;
  const failed = row.state === "quarantined";
  const withdrawn = row.state === "withdrawn";
  const total = ready !== undefined ? ready - accepted : undefined;
  const waited =
    !failed && !withdrawn && total === undefined ? now - accepted : undefined;
  return (
    <li data-fresh={fresh || undefined}>
      <button
        type="button"
        className="flow-grid flow-row"
        data-version={row.version_id}
        data-selected={selected || undefined}
        data-state={failed ? "error" : withdrawn ? "withdrawn" : undefined}
        aria-expanded={selected}
        aria-controls={selected ? "timeline-panel" : undefined}
        onClick={() => onSelect(row.version_id)}
      >
        <span className="flow-doc">
          <span className="flow-logo" title={sourceName(row.source_namespace)}>
            <SourceLogo namespace={row.source_namespace} connectorId={logo} size="small" />
          </span>
          <span className="flow-title">{title}</span>
          <span className="flow-meta">
            <span className="flow-source visually-hidden">{sourceName(row.source_namespace)}</span>
            {at && (
              <time
                dateTime={at}
                title={`Received at ${clock.format(new Date(at))}`}
              >
                {clock.format(new Date(at))}
              </time>
            )}
            {failed && (
              <span className="flow-badge" data-tone="bad">
                Failed
              </span>
            )}
            {withdrawn && <span className="flow-badge">Withdrawn</span>}
            {row.replaced && (
              <span className="flow-badge">Replaced</span>
            )}
          </span>
        </span>
        {row.flow.map((cell, index) => (
          <StepCell
            key={cell.key}
            cell={cell}
            label={STEPS[index].long}
            now={now}
          />
        ))}
        <span className="flow-total">
          {total !== undefined ? (
            <span className="flow-total-value">{short(total)}</span>
          ) : failed ? (
            <span className="flow-total-note" data-tone="bad">
              failed
            </span>
          ) : waited !== undefined && waited >= 1000 ? (
            <span className="flow-total-note">{short(waited)}…</span>
          ) : (
            <span className="flow-total-note">—</span>
          )}
        </span>
      </button>
    </li>
  );
});

function StepCell({
  cell,
  label,
  now,
}: {
  cell: Cell;
  label: string;
  now: number;
}) {
  let state = cell.state;
  let text = cell.ms !== undefined ? short(cell.ms) : "";
  let hint = "";
  const usual =
    cell.limit === null
      ? ""
      : `usually ${short(cell.limit)} at most (p95 over 24 h)`;
  if (cell.state === "run") {
    const since = cell.since ? Date.parse(cell.since) : NaN;
    const waited = Number.isNaN(since) ? 0 : Math.max(0, now - since);
    const late = cell.limit !== null && waited > cell.limit;
    text = waited >= 1000 || late ? short(waited) : "";
    if (late) {
      state = "slow";
      hint = `running for ${short(waited)}, longer than usual`;
    } else
      hint = waited >= 1000 ? `running for ${short(waited)}` : "in progress";
  } else if (cell.state === "done") hint = `in ${duration(cell.ms ?? 0)}`;
  else if (cell.state === "slow")
    hint = `in ${duration(cell.ms ?? 0)}, slow: ${usual}`;
  else if (cell.reason === "no_alert")
    hint = "no alert follows this corpus";
  else if (cell.state === "none") hint = "not recorded";
  else if (cell.state === "error") hint = "failed, document quarantined";
  else hint = "to come";
  if (cell.state === "error") text = "failed";
  return (
    <span
      className="cell"
      data-state={state}
      data-running={cell.state === "run" || undefined}
      title={`${label[0].toUpperCase()}${label.slice(1)}: ${hint}`}
    >
      <span className="visually-hidden">
        {label}: {hint}
      </span>
      <span className="cell-body" aria-hidden="true">
        {state === "slow" && <WarningCircle size={13} weight="bold" />}
        {cell.state === "run" && state !== "slow" && (
          <span className="cell-pulse" />
        )}
        {text && <span className="cell-text">{text}</span>}
        {cell.state === "none" &&
          (cell.reason === "no_alert" ? (
            <span className="cell-text cell-note">No alerts</span>
          ) : (
            <span className="cell-text">—</span>
          ))}
      </span>
    </span>
  );
}

function AdminSkeleton() {
  return (
    <div className="admin-skeleton" aria-busy="true">
      <p role="status" className="visually-hidden">
        Loading monitoring…
      </p>
      <div className="admin-top" aria-hidden="true">
        <div className="panel skeleton-block skeleton-health" />
        <div className="panel skeleton-block skeleton-chart" />
      </div>
      <div className="panel skeleton-rows" aria-hidden="true">
        {Array.from({ length: 6 }, (_, i) => (
          <div key={i} className="skeleton-row">
            <span />
            <span />
            <span />
            <span />
            <span />
            <span />
          </div>
        ))}
      </div>
    </div>
  );
}
