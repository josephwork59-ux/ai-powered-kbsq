// Plugins (THE-797): every plugin the engine runs, with a state in words
// (healthy, degraded, down, idle) judged on its last minutes of calls, its
// calls per minute, p95 and error rate over the chosen window, an error-rate
// sparkline and its last error. A row opens on the detail per operation and
// what the error means; connector plugins list the sources they collect.
import { useEffect, useId, useState } from "react";
import {
  CaretDown,
  CheckCircle,
  MoonStars,
  WarningCircle,
  XCircle,
} from "@phosphor-icons/react";
import { AdminSection, WindowPicker, type SectionProps } from "./AdminSection";
import { useActivePlugins } from "./activePlugins";
import "../../health.css";
import { HealthBadge, displayState } from "../connectors/HealthBadge";
import { groupSources } from "../../lib/connectors";
import { useAdminStats, type StatsKinds, type StatsWindow } from "../../lib/adminStats";
import { duration, short } from "../../lib/admin";
import { useConnectorList } from "../../lib/workspace";
import { longTime } from "../../lib/format";
import { displayName } from "../../lib/sourceNames";
import type { Connector } from "../../lib/connectors";
import {
  byConcern,
  errorMeaning,
  OPERATIONS,
  pluginRows,
  roleLabel,
  type PluginRow,
  type PluginState,
} from "../../lib/health";

const STATES: Record<PluginState, { label: string; Icon: typeof CheckCircle }> =
  {
    ok: { label: "Operational", Icon: CheckCircle },
    degraded: { label: "Degraded", Icon: WarningCircle },
    down: { label: "Down", Icon: XCircle },
    idle: { label: "Idle", Icon: MoonStars },
  };

const integer = new Intl.NumberFormat("en-GB");
const decimal1 = new Intl.NumberFormat("en-GB", { maximumFractionDigits: 1 });
const decimal0 = new Intl.NumberFormat("en-GB", { maximumFractionDigits: 0 });

const percent = (rate: number) =>
  rate === 0
    ? "0 %"
    : rate < 0.001
      ? "< 0,1 %"
      : `${(rate < 0.1 ? decimal1 : decimal0).format(rate * 100)}%`;
const perMinute = (n: number) =>
  n === 0
    ? "0"
    : n < 0.1
      ? "< 0,1"
      : (n < 10 ? decimal1 : decimal0).format(n);

export function Plugins({
  onUnauthorized,
  bare,
  connectors,
}: SectionProps & {
  /** The sources the page already reads; read here only when omitted. */
  connectors?: Connector[];
}) {
  const [window, setWindow] = useState<StatsWindow>("1h");
  const [open, setOpen] = useState<string | null>(null);
  const active = useActivePlugins(onUnauthorized);
  const stats = useAdminStats("plugins", window, onUnauthorized);
  // The last hour judges each plugin's state; over 1 h it is `stats` itself,
  // so a second poll of the same numbers runs only for another window.
  const [hourData, setHourData] = useState<PluginStats | null>(null);
  useEffect(() => {
    if (stats.data?.window === "1h") setHourData(stats.data);
  }, [stats.data]);
  const own = useConnectorList(onUnauthorized, connectors === undefined);
  const sourceList = connectors ?? own.connectors;
  const status =
    active.status !== "ready"
      ? active.status
      : stats.data && stats.status === "loading"
        ? "ready"
        : stats.status;
  const rows = pluginRows(
    active.items || [],
    stats.data,
    stats.data?.window === "1h" ? stats.data : hourData,
  ).sort(byConcern);
  const counts = rows.reduce<Record<PluginState, number>>(
    (c, r) => ({ ...c, [r.state]: c[r.state] + 1 }),
    { ok: 0, degraded: 0, down: 0, idle: 0 },
  );
  const troubled = counts.down + counts.degraded;
  return (
    <>
      {window !== "1h" && (
        <HourStats onUnauthorized={onUnauthorized} onData={setHourData} />
      )}
      <AdminSection
        id="plugins"
        title="Plugins"
        bare={bare}
        status={status}
        error={active.status !== "ready" ? active.error : stats.error}
        onRetry={active.status !== "ready" ? active.reload : stats.reload}
        aside={
          <>
            {rows.length > 0 && (
              <span
                className="list-count"
                data-tone={troubled ? "warn" : "ok"}
                role="status"
              >
                {troubled
                  ? `${troubled} to watch out of ${rows.length}`
                  : `${rows.length} plugin${rows.length === 1 ? "" : "s"}, no problems`}
              </span>
            )}
            <WindowPicker
              value={window}
              onChange={setWindow}
              label="Period for plugins"
            />
          </>
        }
      >
        {rows.length === 0 ? (
          <p className="plug-empty">
            No active plugins: this deployment declares none, and no calls were counted in this period.
          </p>
        ) : (
          <>
            <div className="plug-columns" aria-hidden="true">
              <span>Plugin</span>
              <span className="num">Calls / min</span>
              <span className="num">p95</span>
              <span className="num">Errors</span>
              <span>Trend</span>
              <span>Last error</span>
            </div>
            <ul
              className="plug-list"
              aria-label="Plugins"
              data-refreshing={stats.status === "loading" ? "" : undefined}
            >
              {rows.map((row) => (
                <PluginLine
                  key={row.plugin_id}
                  row={row}
                  window={stats.data?.window ?? window}
                  sources={sourcesOf(row, sourceList)}
                  open={open === row.plugin_id}
                  onToggle={() =>
                    setOpen((o) => (o === row.plugin_id ? null : row.plugin_id))
                  }
                />
              ))}
            </ul>
          </>
        )}
      </AdminSection>
    </>
  );
}

type PluginStats = StatsKinds["plugins"];

/** Polls the last hour's plugin numbers while another window is shown. */
function HourStats({
  onUnauthorized,
  onData,
}: {
  onUnauthorized: () => void;
  onData: (data: PluginStats | null) => void;
}) {
  const { data } = useAdminStats("plugins", "1h", onUnauthorized);
  useEffect(() => {
    if (data) onData(data);
  }, [data, onData]);
  return null;
}

/** The home corpus's sources a connector plugin collects, by kind. */
function sourcesOf(row: PluginRow, connectors: Connector[]) {
  const kinds = row.roles
    .filter((r) => r.startsWith("connector:"))
    .map((r) => r.slice("connector:".length));
  if (!kinds.length) return [];
  return groupSources(connectors.filter((c) => kinds.includes(c.kind)));
}

const WINDOW_WORDS: Record<StatsWindow, string> = {
  "1h": "over 1 h",
  "24h": "over 24 h",
  "7d": "over 7 days",
};

function PluginLine({
  row,
  window,
  sources,
  open,
  onToggle,
}: {
  row: PluginRow;
  window: StatsWindow;
  sources: Connector[];
  open: boolean;
  onToggle: () => void;
}) {
  const id = useId();
  const state = STATES[row.state];
  const lastSuccess = sources
    .map((c) => c.health.last_success_at)
    .filter((at): at is string => !!at)
    .sort()
    .at(-1);
  const readToday = sources.reduce(
    (n, c) => n + (c.health.usage?.items_read || 0),
    0,
  );
  const reads = sources.some((c) => c.health.usage);
  const failing = sources.filter((c) =>
    ["failing", "access_error"].includes(displayState(c)),
  ).length;
  return (
    <li className="plug" data-state={row.state} data-open={open || undefined}>
      <button
        type="button"
        className="plug-row"
        aria-expanded={open}
        aria-controls={id}
        onClick={onToggle}
      >
        <span className="plug-who">
          <span className="plug-state" data-state={row.state}>
            <state.Icon size={14} weight="bold" aria-hidden="true" />
            {state.label}
          </span>
          <span className="plug-name">
            <span className="plug-id">{row.plugin_id}</span>
            {row.version && <span className="plug-version">{row.version}</span>}
          </span>
          <span className="plug-role">
            {row.roles.length
              ? roleLabel(row.roles)
              : "No longer in the active plan"}
            {sources.length > 0 && (
              <>
                {" · "}
                {sources.length} source{sources.length === 1 ? "" : "s"}
                {lastSuccess &&
                  ` · last successful check ${longTime(lastSuccess)}`}
                {reads &&
                  ` · ${integer.format(readToday)} read today`}
                {failing > 0 && (
                  <span className="plug-failing">
                    {" · "}
                    {failing} failing
                  </span>
                )}
              </>
            )}
          </span>
        </span>
        <span className="num plug-metric" data-label="Calls / min">
          <span className="visually-hidden">, calls per minute: </span>
          {perMinute(row.per_minute)}
        </span>
        <span className="num plug-metric" data-label="p95">
          <span className="visually-hidden">, p95: </span>
          {row.p95 !== undefined ? short(row.p95) : "—"}
        </span>
        <span
          className="num plug-metric plug-rate"
          data-label="Errors"
          data-bad={row.error_rate >= 0.05 || undefined}
        >
          <span className="visually-hidden">, errors: </span>
          {row.count ? percent(row.error_rate) : "—"}
        </span>
        <Spark values={row.spark} tips={row.sparkTips} window={window} />
        <span className="plug-last">
          <span className="visually-hidden">, last error: </span>
          {row.last_error_code ? (
            <>
              <code>{row.last_error_code}</code>
              <span className="plug-when">{longTime(row.last_error_at!)}</span>
            </>
          ) : (
            <span className="plug-none">none</span>
          )}
        </span>
        <CaretDown size={14} className="plug-caret" aria-hidden="true" />
      </button>
      <div className="plug-detail" id={id} hidden={!open}>
        <p className="plug-reason">
          <strong>{state.label}.</strong>{" "}
          {row.reason || "No calls in this period."}
        </p>
        {row.last_error_code && (
          <p className="plug-meaning">
            Last error <code>{row.last_error_code}</code>{" "}
            {longTime(row.last_error_at!)}. {errorMeaning(row.last_error_code)}
          </p>
        )}
        {row.operations.length > 0 && (
          <table className="plug-ops">
            <caption className="visually-hidden">
              Calls from {row.plugin_id} by operation {WINDOW_WORDS[window]}
            </caption>
            <thead>
              <tr>
                <th scope="col">Operation</th>
                <th scope="col" className="num">
                  Calls
                </th>
                <th scope="col" className="num">
                  Errors
                </th>
                <th scope="col" className="num">
                  p50
                </th>
                <th scope="col" className="num">
                  p95
                </th>
                <th scope="col">Last error</th>
              </tr>
            </thead>
            <tbody>
              {row.operations.map((op) => (
                <tr key={op.operation + op.version}>
                  <th scope="row">
                    {OPERATIONS[op.operation] || op.operation}
                    {op.version !== row.version && (
                      <span className="plug-version">{op.version}</span>
                    )}
                  </th>
                  <td className="num">{integer.format(op.count)}</td>
                  <td className="num">{integer.format(op.errors)}</td>
                  <td className="num">
                    {op.p50 !== undefined ? duration(op.p50) : "—"}
                  </td>
                  <td className="num">
                    {op.p95 !== undefined ? duration(op.p95) : "—"}
                  </td>
                  <td>
                    {op.last_error_code ? (
                      <>
                        <code>{op.last_error_code}</code>{" "}
                        <span className="plug-when">
                          {longTime(op.last_error_at!)}
                        </span>
                      </>
                    ) : (
                      "—"
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {row.others.length > 0 && (
          <p className="plug-note">
            Also called {WINDOW_WORDS[window]} in version{" "}
            {row.others.join(", ")}.
          </p>
        )}
        {sources.length > 0 && (
          <ul
            className="plug-sources"
            aria-label={`Sources collected by ${row.plugin_id}`}
          >
            {sources.map((c) => (
              <li key={c.connector_id}>
                <span className="plug-source-name">{displayName(c.source_namespace)}</span>
                <HealthBadge state={displayState(c)} />
                <span className="plug-source-meta">
                  <span className="plug-when">
                    {c.health.last_success_at
                      ? `successful check ${longTime(c.health.last_success_at)}`
                      : "no successful check"}
                  </span>
                  {c.health.usage && (
                    <span className="plug-when">
                      {integer.format(c.health.usage.items_read)} read today
                    </span>
                  )}
                  {c.health.last_error && (
                    <span className="plug-when">
                      <code>{c.health.last_error.code}</code>{" "}
                      {longTime(c.health.last_error.at)}
                    </span>
                  )}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </li>
  );
}

/**
 * The error share of each bucket of the window: a bar per bucket that had
 * calls, taller as more of them failed; a dot where there were none.
 */
function Spark({
  values,
  tips,
  window,
}: {
  values: (number | null)[];
  tips: string[];
  window: StatsWindow;
}) {
  const width = 96;
  const height = 24;
  const n = Math.max(values.length, 1);
  const step = width / n;
  const called = values.filter((v) => v !== null) as number[];
  const worst = called.length ? Math.max(...called) : 0;
  const label = !called.length
    ? `No calls ${WINDOW_WORDS[window]}`
    : worst === 0
      ? `No errors ${WINDOW_WORDS[window]}`
      : `Error rate ${WINDOW_WORDS[window]}: up to ${percent(worst)}${values.at(-1) ? `, ${percent(values.at(-1)!)} just now` : ""}`;
  return (
    <span className="plug-spark" data-tips>
      <svg
        width={width}
        height={height}
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label={label}
      >
        <line
          x1="0"
          x2={width}
          y1={height - 0.5}
          y2={height - 0.5}
          className="spark-base"
        />
        {values.map((v, i) =>
          v === null ? (
            <rect key={i} x={i * step} width={step} y="0" height={height} className="spark-idle" data-tip={tips[i]} />
          ) : (
            <rect
              data-tip={tips[i]}
              key={i}
              x={i * step + step * 0.15}
              width={Math.max(step * 0.7, 1)}
              y={height - 1 - Math.max(v * (height - 2), 1.5)}
              height={Math.max(v * (height - 2), 1.5)}
              rx={Math.min(1, step * 0.3)}
              className={v > 0 ? "spark-bad" : "spark-ok"}
            />
          ),
        )}
      </svg>
    </span>
  );
}
