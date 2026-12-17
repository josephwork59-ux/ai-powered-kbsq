// The light helpers about sources: failure words, stats, the week sparkline
// and names. Kept free of the source cards (SourceCards.tsx), so modules that
// only need them, such as the logos every tab shows, never pull in the
// Sources tab's card list.
import type { Connector, ConnectorKind } from "../../lib/connectors";
import { daily, dayLabel } from "../../lib/moments";
import { plural } from "../../lib/format";

// Plain words for the failure codes of the rss kind (https://docs.quivr.thevibecompany.co/guides/connect-a-source#rss-and-atom-feeds);
// other kinds fall back to their code.
export const FAILURES: Record<string, string> = {
  not_found: "feed not found (404)",
  gone: "feed removed by the site (410)",
  unauthorized: "access denied by the site",
  forbidden: "access denied by the site",
  http_status: "the site answered with an error",
  malformed_feed: "the document is not a readable feed",
  response_too_large: "feed too large",
  timeout: "the site is not responding",
  dns_error: "address not found",
  connection_error: "could not connect",
  tls_error: "invalid site certificate",
  too_many_redirects: "too many redirects",
  insecure_redirect: "insecure redirect",
  address_not_allowed: "private address refused",
};

export { groupSources } from "../../lib/connectors";

/** Resuming recreates the instance, so only credential-free ones can. */
export const resumable = (c: Connector, kind?: ConnectorKind) =>
  !c.enabled && !c.credential && kind?.credential !== "required";

/** A source's numbers, counted by the facade over all its articles. */
export interface SourceStats {
  /** Articles of the source in all. */
  all: number;
  /** Of which an alert caught. */
  caught: number;
  /** Articles per day over the last seven days, oldest first. */
  week: number[];
  /** When its oldest article arrived, in milliseconds. */
  first: number;
}

/** A source the facade counted no article for. */
export const NO_ARTICLES: SourceStats = { all: 0, caught: 0, week: [], first: Infinity };

/**
 * Articles per day over the last week, or since the source was added: a
 * resumed source is a new instance, so its first article may be older.
 */
export function weekRates(c: Connector, stats: SourceStats | null | undefined, now: number) {
  const week = daily([], now).map((d, i) => ({ ...d, count: stats?.week[i] || 0 }));
  const lastWeek = week.reduce((n, d) => n + d.count, 0);
  const start = Math.min(Date.parse(c.created_at), stats?.all ? stats.first : Infinity);
  const days = Math.min(7, Math.max(1, Math.ceil((now - start) / 86400000)));
  return { week, perDay: Math.round(lastWeek / days), most: Math.max(1, ...week.map((d) => d.count)) };
}

/** The articles received on each of the last seven days, today last. */
export function WeekSpark({
  week,
  most,
  now,
  counted = true,
}: {
  week: { day: string; count: number }[];
  most: number;
  now: number;
  /** False until the facade counted them: no day claims zero meanwhile. */
  counted?: boolean;
}) {
  return (
    <div
      className="sc-spark"
      role="img"
      tabIndex={0}
      data-tips
      aria-label={`Articles received over 7 days: ${counted ? week.map((d) => d.count).join(", ") : "counting"}`}
    >
      {week.map((d, i) => (
        <span
          key={d.day}
          data-now={i === week.length - 1 || undefined}
          data-zero={(counted && !d.count) || undefined}
          data-tip={counted ? `${dayLabel(d.day, now)} · ${plural(d.count, "article")}` : undefined}
          style={d.count ? { height: `${Math.max(8, (d.count / most) * 100)}%` } : undefined}
        />
      ))}
    </div>
  );
}

/** The name a source shows: the one given to it, else its namespace. */
export const nameOf = (c: Connector) => c.display_name || c.source_namespace;
