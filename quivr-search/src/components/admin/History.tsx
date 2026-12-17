// The documents stored in the home corpus (THE-1034): the total since the
// first document, today's count, the days without any, and one column per
// day with its exact count on hover, on focus and in the table by day. A day
// without a document shows as zero, so a gap in the history stands out.
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { AdminSection, type SectionProps } from "./AdminSection";
import { count, plural } from "../../lib/usage";
import {
  dayLabel,
  dayName,
  dayTick,
  useHistory,
  type History as HistoryData,
} from "../../lib/history";
import "../../usage.css";

// About this many dates under the columns.
const TICKS = 6;

export function History({ onUnauthorized, bare }: SectionProps) {
  const history = useHistory(onUnauthorized);
  return (
    <AdminSection
      id="history"
      title="Stored documents"
      bare={bare}
      status={history.data ? "ready" : history.status}
      error={history.error}
      onRetry={history.reload}
    >
      {history.data && <Stored data={history.data} />}
    </AdminSection>
  );
}

const documents = (n: number) => plural(n, "document");

function Stored({ data }: { data: HistoryData }) {
  const { days } = data;
  const [detailsOpen, setDetailsOpen] = useState(false);
  const today = days.at(-1)?.count ?? 0;
  // Today is not empty yet: only the days before it count as gaps.
  const past = days.slice(0, -1);
  const empty = past.filter((d) => d.count === 0).length;
  return (
    <div className="history">
      <div className="history-figures">
        <Figure
          value={count(data.total)}
          unit={data.total === 1 ? "document" : "documents"}
          detail={
            data.truncated
              ? "stored, withdrawn included"
              : `stored since ${dayName(data.first_day)}, withdrawn included`
          }
        />
        <Figure
          value={count(today)}
          unit="today"
          detail={`${dayLabel(data.today)}, until now`}
        />
        <Figure
          value={count(empty)}
          unit={empty === 1 ? "day without documents" : "days without documents"}
          detail={`before today, out of ${plural(past.length, "day")}`}
          tone={empty ? "warn" : undefined}
        />
      </div>
      <DayColumns days={days} />
      <p className="history-note">
        A document counts on the day Quivr received its current version, in the time zone {data.time_zone}: a correction moves it to the day of its new version. Withdrawn documents still count.
        {data.undated > 0 &&
          ` The total also includes ${documents(data.undated)} with no current version, and so no day.`}
        {data.truncated &&
          ` Days before ${dayName(data.first_day)} are not shown: one year at most.`}
      </p>
      <details
        className="history-days"
        onToggle={(event) => setDetailsOpen(event.currentTarget.open)}
      >
        <summary>Details by day ({plural(days.length, "day")})</summary>
        <table className="history-table">
          <caption className="visually-hidden">
            Stored documents per day, newest to oldest
          </caption>
          <thead>
            <tr>
              <th scope="col">Day</th>
              <th scope="col">Documents</th>
            </tr>
          </thead>
          {detailsOpen && (
            <tbody>
              {[...days].reverse().map((d) => (
                <tr
                  key={d.day}
                  data-empty={(d.count === 0 && d.day !== data.today) || undefined}
                >
                  <th scope="row">{dayLabel(d.day)}</th>
                  <td>{count(d.count)}</td>
                </tr>
              ))}
            </tbody>
          )}
        </table>
      </details>
    </div>
  );
}

function Figure({
  value,
  unit,
  detail,
  tone,
}: {
  value: string;
  unit: string;
  detail: string;
  tone?: "warn";
}) {
  return (
    <p className="usage-figure" data-tone={tone}>
      <span className="usage-figure-value">{value}</span>{" "}
      <span className="usage-figure-unit">{unit}</span>{" "}
      <span className="usage-figure-detail">{detail}</span>
    </p>
  );
}

/**
 * One column per day, scaled to the busiest; an empty day keeps a flat mark
 * on the baseline. Pointing at a column, or moving with the arrow keys once
 * the chart has focus, shows its day and its count.
 */
function DayColumns({ days }: { days: HistoryData["days"] }) {
  const [point, setPoint] = useState<number | null>(null);
  // Set only by the keyboard, so pointing with a mouse announces nothing.
  const [spoken, setSpoken] = useState<number | null>(null);
  const columnsRef = useRef<HTMLDivElement>(null);
  const max = useMemo(
    () => Math.max(1, ...days.map((d) => d.count)),
    [days],
  );
  const peak = useMemo(
    () => days.findIndex((d) => d.count === max),
    [days, max],
  );
  const summary = useMemo(
    () =>
      peak >= 0
        ? `Stored documents per day, from ${dayName(days[0].day)} to today: at most ${documents(max)} (${dayLabel(days[peak].day)}). Details by day follow the chart.`
        : `Stored documents per day, from ${dayName(days[0].day)} to today: none.`,
    [days, max, peak],
  );
  const { step, labels } = useMemo(() => {
    const step = Math.max(1, Math.ceil(days.length / TICKS));
    const ticks = days
      .map((_, i) => i)
      .filter((i) => i % step === 0 && (i === 0 || days.length - i >= step / 2));
    return {
      step,
      labels: ticks.map((i) => ({ index: i, label: dayTick(days[i].day) })),
    };
  }, [days]);
  const left = point === null ? 0 : ((point + 0.5) / days.length) * 100;
  // The gaps between columns narrow as days add up, so a year still fits.
  const columns = useMemo(
    () => ({
      gridTemplateColumns: `repeat(${days.length}, minmax(0, 1fr))`,
      gap: days.length > 120 ? 0 : days.length > 60 ? 1 : undefined,
    }),
    [days.length],
  );
  // Hover changes only the tooltip and the highlight on one bar, so the 366
  // columns are built once and the active child is marked directly.
  const bars = useMemo(
    () =>
      days.map((d, i) => (
        <div
          key={d.day}
          className="usage-slot"
          data-index={i}
          data-current={i === days.length - 1 || undefined}
          data-day={d.day}
        >
          {d.count > 0 ? (
            <div
              className="usage-stack"
              style={{ height: `${(d.count / max) * 100}%` }}
            >
              <span className="usage-segment" style={{ flexGrow: 1 }} />
            </div>
          ) : (
            <span className="history-zero" />
          )}
        </div>
      )),
    [days, max],
  );
  useLayoutEffect(() => {
    const slot = columnsRef.current?.querySelector<HTMLElement>(
      `[data-index="${point}"]`,
    );
    slot?.setAttribute("data-point", "true");
    return () => slot?.removeAttribute("data-point");
  }, [point, bars]);
  const describe = (i: number) =>
    `${dayLabel(days[i].day)}: ${days[i].count ? documents(days[i].count) : "no documents"}`;
  return (
    <div className="usage-chart history-chart">
      <div
        ref={columnsRef}
        className="usage-columns"
        role="img"
        aria-label={summary}
        tabIndex={0}
        style={columns}
        onMouseMove={(event) => {
          const slot = (event.target as HTMLElement).closest<HTMLElement>(
            "[data-index]",
          );
          if (!slot) return;
          const i = Number(slot.dataset.index);
          setPoint((current) => (current === i ? current : i));
        }}
        onMouseLeave={() => setPoint(null)}
        onBlur={() => {
          setPoint(null);
          setSpoken(null);
        }}
        onKeyDown={(event) => {
          const last = days.length - 1;
          const moves: Record<string, (p: number | null) => number> = {
            ArrowLeft: (p) => Math.max(0, (p ?? last + 1) - 1),
            ArrowRight: (p) => Math.min(last, (p ?? last) + 1),
            Home: () => 0,
            End: () => last,
          };
          if (event.key === "Escape") return setPoint(null);
          const move = moves[event.key];
          if (!move) return;
          event.preventDefault();
          const next = move(point);
          setPoint(next);
          setSpoken(next);
        }}
      >
        {bars}
        {point !== null && (
          <div
            className="usage-tip"
            aria-hidden="true"
            style={{ left: `clamp(84px, ${left}%, calc(100% - 84px))` }}
          >
            <p className="usage-tip-range">{dayLabel(days[point].day)}</p>
            <p className="usage-tip-total">
              {days[point].count ? documents(days[point].count) : "No documents"}
            </p>
          </div>
        )}
      </div>
      <p className="visually-hidden" aria-live="polite">
        {spoken === null ? "" : describe(spoken)}
      </p>
      <div className="usage-axis" aria-hidden="true" style={columns}>
        {labels.map(({ index, label }) => (
          <span
            key={index}
            style={{ gridColumn: `${index + 1} / span ${Math.min(step, days.length - index)}` }}
          >
            {label}
          </span>
        ))}
      </div>
    </div>
  );
}
