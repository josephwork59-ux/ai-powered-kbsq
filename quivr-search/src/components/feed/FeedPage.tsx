import {
  Fragment,
  memo,
  startTransition,
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type RefObject,
} from "react";
import { Broadcast, Coins, NotePencil, Plus } from "@phosphor-icons/react";
import { APIError, search, tokenize } from "../../lib/search";
import { randomKey } from "../../lib/key";
import { asPercent, elapsed, explain, paid, type Why } from "../../lib/deep";
import type { SearchUsage } from "../../types";
import { HAND_NAMESPACE, newestFirst, type FeedItem } from "../../lib/feed";
import { createAlert, alertMessage, type Alert } from "../../lib/alerts";
import { NotationError, parse } from "../../lib/notation";
import { sourceName } from "../../lib/alertForm";
import { longTime, plural, shortTime } from "../../lib/format";
import { dayBounds, dayLabel, dayOf, moments } from "../../lib/moments";
import { fetchFeedStats, fetchTopics, hourBounds, weekBounds } from "../../lib/stats";
import { loadMuted, saveMuted } from "../../lib/muted";
import { formatAbsolute } from "../../lib/connectors";
import type { Connector } from "../../lib/connectors";
import type { useAlertList, useFeedStream } from "../../lib/workspace";
import type { useReadState } from "../../lib/readState";
import type { Doc } from "../../App";
import { Highlight } from "../Highlight";
import {
  AlertsIcon,
  CalendarIcon,
  ChevronDownIcon,
  EyeIcon,
  EyeOffIcon,
  ChecksIcon,
  CorpusIcon,
  SourcesIcon,
} from "../RailIcons";
import { EmptyState, LoadingState, Notice } from "../ui";
import { groupSources } from "../connectors/SourceList";
import { Reader } from "./Reader";
import { SideColumn } from "./SideColumn";
import { SourceLogo, logoIds } from "./SourceLogo";
import { FilterMenu, MenuOption } from "./FilterMenu";
import { onDay, useDayCounts, useDayItems, useLiveSince } from "./days";
import { useNumbers } from "../../lib/numbers";
import { exclusionNotice, type Corpus, type Exclusion } from "../../lib/corpora";

/**
 * What the feed shows: every article or the unread ones; then, when any are
 * picked, the catches of those alerts and the articles of those sources.
 */
export interface Filter {
  read: "all" | "unread";
  alerts: string[];
  sources: string[];
}
export const ALL: Filter = { read: "all", alerts: [], sources: [] };
type Facet = keyof Filter;

/** One article the search found: its best passage, in the engine's order. */
interface Hit {
  record_id: string;
  version_id: string;
  excerpt: string;
  /** Found by meaning only: the passage has none of the words typed. */
  near: boolean;
  /** Why a deep search ranked it here. */
  why: Why | null;
}

type Row = { item: FeedItem; hit?: Hit };

const SEARCH_LIMIT = 50;
const DEBOUNCE_MS = 250;
// A deep search may make a paid call: it waits for a longer pause in typing.
const DEEP_DEBOUNCE_MS = 800;
// The read-state counts keep the width of the longest one shown since the page
// loaded, three digits at least: a filter that drops one from 4205 to 225 does
// not move the bar after it.
let countDigits = 3;

const fold = (text: string) =>
  text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

const when = (item: FeedItem) => item.received_at || item.published_at || "";

/** "il y a 12 min" within the hour, then "13:42" today and "12 sept." before. */
const rowTime = (value: string, now: number) =>
  now - Date.parse(value) < 3600000 ? longTime(value, now) : shortTime(value, now);
const rowTimeOf = (item: FeedItem, now: number) => {
  const at = item.received_at || item.published_at;
  return at ? rowTime(at, now) : "";
};

export function FeedPage({
  corpus,
  corpora,
  scope,
  allCorpora,
  onCorpora,
  query,
  near,
  onNear,
  deepOffered,
  deep,
  onDeep,
  submit,
  onQuery,
  filter,
  onFilter,
  doc,
  onOpen,
  onClose,
  feed,
  alerts,
  connectors,
  onSourcesOpen,
  reading,
  scroller,
  onAdd,
  onAlerts,
  onSources,
  notify,
  onUnauthorized,
}: {
  corpus: string;
  /** The corpora the feed and the search span, the home corpus by default. */
  corpora: string[];
  /** Those corpora as the facade's ?corpora=, "" for the home corpus alone. */
  scope: string;
  /** Every corpus the app reads. */
  allCorpora: Corpus[];
  onCorpora: (ids: string[]) => void;
  query: string;
  near: boolean;
  onNear: (near: boolean) => void;
  /** The engine answers a `deep` profile served by a plugin. */
  deepOffered: boolean;
  deep: boolean;
  onDeep: (deep: boolean) => void;
  /** A submit from the search bar: run the pending search now, no debounce. */
  submit: number;
  onQuery: (query: string) => void;
  filter: Filter;
  onFilter: (filter: Filter) => void;
  doc: Doc | null;
  onOpen: (record: string, version: string) => void;
  onClose: () => void;
  feed: ReturnType<typeof useFeedStream>;
  alerts: ReturnType<typeof useAlertList>;
  connectors: Connector[];
  /** Rereads the sources, so one added elsewhere can be picked at once. */
  onSourcesOpen: () => void;
  reading: ReturnType<typeof useReadState>;
  scroller: RefObject<HTMLDivElement | null>;
  onAdd: () => void;
  onAlerts: () => void;
  onSources: (connectorId?: string) => void;
  notify: (text: string) => void;
  onUnauthorized: () => void;
}) {
  const [sort, setSort] = useState<"relevance" | "recent">("relevance");
  const [hits, setHits] = useState<Hit[] | null>(null);
  // The engine returns at most SEARCH_LIMIT passages and no total: when it
  // fills them all, more articles match than are shown.
  const [capped, setCapped] = useState(false);
  // The sources the engine ranked the hits within, or none for every source.
  const [searchedSources, setSearchedSources] = useState<string[]>([]);
  // Corpora the engine left out of the search, and why.
  const [excluded, setExcluded] = useState<Exclusion[]>([]);
  const [searching, setSearching] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [searchError, setSearchError] = useState("");
  const [degraded, setDegraded] = useState(false);
  // The shown results come from a deep search, with what it spent if said.
  const [deepShown, setDeepShown] = useState<{ usage?: SearchUsage } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [following, setFollowing] = useState(false);
  // One day of the feed, as "2026-10-03", or "" for every day.
  const [day, setDay] = useState("");
  const [muted, setMuted] = useState(loadMuted);
  // The moments of the timeline folded away, by key.
  const [folded, setFolded] = useState<Set<string>>(() => new Set());
  const [now, setNow] = useState(() => Date.now());
  const openedSubmit = useRef(submit);
  const opener = useRef<string | null>(null);
  const terms = useMemo(() => tokenize(query), [query]);
  // The feed holds the latest articles; every day's count, and the articles
  // of a day picked in the Date menu, come from Quivr.
  const { counts, refresh: refreshCounts } = useDayCounts(dayOf(now), scope, onUnauthorized);
  const liveSince = useLiveSince(feed.items);
  const dayFeed = useDayItems(query ? "" : day, scope, onUnauthorized);
  // Out of a search, every number of the filter bar and of the side column
  // is counted by the facade over every article, not over the loaded ones.
  const week = weekBounds(now);
  const hours = day ? hourBounds(day, now) : null;
  const period = day ? dayBounds(day) : {};
  const mutedList = [...muted].sort();
  const statsQuery = {
    ...period,
    buckets: hours ? hours.bounds : week,
    sources: filter.sources,
    muted: mutedList,
    alerts: filter.alerts,
    read: filter.read,
    since: reading.since,
    read_ids: reading.readIds,
  };
  const readKey = `${reading.readIds.length}:${reading.readIds.at(-1)}`;
  const counted = useNumbers(
    query ? null : JSON.stringify({ ...statsQuery, read_ids: readKey, scope }),
    (signal) => fetchFeedStats(statsQuery, scope, signal),
    onUnauthorized,
    // Counted in memory by the facade: arrivals show in the counts at once.
    feed.items,
    2000,
  );
  const topicsQuery = {
    after: day ? dayBounds(day).after : week[week.length - 1],
    before: day ? dayBounds(day).before : week[0],
    sources: filter.sources,
    muted: mutedList,
    alerts: filter.alerts,
  };
  const topics = useNumbers(
    JSON.stringify({ ...topicsQuery, scope }),
    (signal) => fetchTopics(topicsQuery, scope, signal),
    onUnauthorized,
    feed.items,
  );

  useEffect(() => {
    const clock = setInterval(() => setNow(Date.now()), 30000);
    return () => clearInterval(clock);
  }, []);
  useEffect(() => setNow(Date.now()), [feed.items]);

  // Search: lexical, or hybrid when "Similar ideas" is on. The top 50
  // passages are grouped by article, in the engine's order. Chosen sources
  // are searched on their own, so their best matches come back even when
  // other sources rank higher. A corpus the engine cannot filter yet falls
  // back to narrowing the top 50 of every source. A deep search ("Recherche
  // approfondie") always fetches hybrid candidates, then the plugin re-ranks
  // them; it is never remembered beyond this page's life.
  const sourcesKey = filter.sources.join("\n");
  const corporaKey = corpora.join(",");
  const deepOn = deepOffered && deep;
  const meaning = near || deepOn;
  useEffect(() => {
    setDegraded(false);
    if (!query) {
      openedSubmit.current = submit;
      setHits(null);
      setSearching("idle");
      return;
    }
    const controller = new AbortController();
    setSearching("loading");
    setSearchError("");
    const start = () => {
      const mode = meaning ? "hybrid" : "lexical";
      const sources = sourcesKey ? sourcesKey.split("\n") : [];
      const run = (within: string[]) =>
        search(
          query,
          mode,
          corporaKey.split(","),
          controller.signal,
          SEARCH_LIMIT,
          within,
          deepOn ? "deep" : "default",
        ).then((data) => ({ data, within }));
      run(sources)
        .catch((error) => {
          if (sources.length && error instanceof APIError && error.code === "source_filter_unavailable")
            return run([]);
          throw error;
        })
        .then(({ data, within }) => {
          const words = tokenize(query).filter((w) => w.length > 2);
          const seen = new Map<string, Hit>();
          for (const r of data.items) {
            if (seen.has(r.record_id)) continue;
            const text = fold(r.excerpt.text);
            seen.set(r.record_id, {
              record_id: r.record_id,
              version_id: r.version_id,
              excerpt: r.excerpt.text.replace(/\s+/g, " ").trim(),
              near:
                meaning &&
                words.length > 0 &&
                !words.some((w) => text.includes(w)),
              why: deepOn ? explain(r.explanation) : null,
            });
          }
          setHits([...seen.values()]);
          setDeepShown(deepOn ? { usage: data.usage } : null);
          setCapped(data.items.length >= SEARCH_LIMIT);
          setSearchedSources(within);
          setExcluded(data.excluded_corpora || []);
          setDegraded(data.retrieval_profile.degraded?.some((d) => d.reason === "vectors_unavailable") === true);
          setSearching("ready");
        })
        .catch((error) => {
          if (controller.signal.aborted) return;
          if (error instanceof APIError && error.status === 401)
            return onUnauthorized();
          setSearchError(
            deepOn && error instanceof APIError
              ? deepError(error)
              : error instanceof APIError && error.status === 503 && near
                ? "Similar-ideas search is temporarily unavailable. Search for the exact words, or try again."
                : error.message,
          );
          setSearching("error");
        });
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const immediate = submit !== openedSubmit.current;
    openedSubmit.current = submit;
    if (immediate) start();
    else timer = setTimeout(start, deepOn ? DEEP_DEBOUNCE_MS : DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [query, near, meaning, deepOn, corporaKey, sourcesKey, submit, attempt, onUnauthorized]);

  const byId = useMemo(() => {
    const map = new Map<string, FeedItem>();
    for (const item of [...feed.pending, ...feed.items])
      if (!map.has(item.record_id)) map.set(item.record_id, item);
    return map;
  }, [feed.items, feed.pending]);

  const list = alerts.list;
  const alertsById = useMemo(
    () => new Map((list?.items || []).map((a) => [a.alert_id, a])),
    [list],
  );
  // Each record's alerts once per alert list: every render asks for all rows.
  const caughtBy = useMemo(() => {
    const known = new Map<string, Alert[]>();
    return (record: string) => {
      let caught = known.get(record);
      if (!caught) {
        caught = (list?.matched[record] || [])
          .map((id) => alertsById.get(id))
          .filter((a): a is Alert => !!a);
        known.set(record, caught);
      }
      return caught;
    };
  }, [list, alertsById]);
  // Each row's time once per clock tick: formatting dates is the costliest
  // part of rendering a long list again.
  const timeOf = useMemo(() => {
    const known = new WeakMap<FeedItem, string>();
    return (item: FeedItem) => {
      let time = known.get(item);
      if (time === undefined) {
        time = rowTimeOf(item, now);
        known.set(item, time);
      }
      return time;
    };
  }, [now]);

  // The connector whose site gives each source its logo.
  const logoOf = useMemo(() => logoIds(connectors), [connectors]);
  const corpusNameOf = useMemo(
    () => new Map(allCorpora.map((c) => [c.corpus_id, c.name])),
    [allCorpora],
  );

  const base: Row[] = useMemo(() => {
    if (!query && day) {
      // A picked day: its pages from Quivr, and the live articles of that day,
      // which know of corrections the pages may not.
      const merged = new Map<string, FeedItem>();
      const shownIds = new Set(feed.items.map((item) => item.record_id));
      for (const item of feed.items)
        if (onDay(when(item), day)) merged.set(item.record_id, item);
      for (const item of dayFeed.items)
        if (!shownIds.has(item.record_id)) merged.set(item.record_id, item);
      return [...merged.values()].sort(newestFirst).map((item) => ({ item }));
    }
    if (!query) return feed.items.map((item) => ({ item }));
    if (!hits) return [];
    const words = terms.filter((w) => w.length > 2);
    const rows = hits.map((hit) => {
      const known = byId.get(hit.record_id);
      // Same subject, other words: neither the passage nor the title has one.
      const near =
        hit.near && !(known && words.some((w) => fold(known.title).includes(w)));
      return {
        hit: near === hit.near ? hit : { ...hit, near },
        item: known || {
        // An article older than the feed's window: its passage stands in.
        record_id: hit.record_id,
        version_id: hit.version_id,
        namespace: searchedSources.length === 1 ? searchedSources[0] : "",
          title: hit.excerpt.slice(0, 110),
          excerpt: hit.excerpt,
        },
      };
    });
    return sort === "recent"
      ? [...rows].sort((a, b) => when(b.item).localeCompare(when(a.item)))
      : rows;
  }, [query, day, dayFeed.items, hits, searchedSources, feed.items, byId, sort, terms]);

  // The list follows a new filter in a background render: the click that
  // picks it shows at once in the bar, the rows right after (THE-1056).
  const listed = useDeferredValue(filter);
  const stale = listed !== filter;
  // A row passes every facet of the filter but `skip`, so each facet's
  // counts read what picking it would show.
  // The pipelines below are memoized: ↑ ↓ stepping, a clock tick or an
  // arrival elsewhere renders the page again without refiltering every row.
  const isUnread = reading.isUnread;
  // The engine already searched within the chosen sources, so its hits pass
  // even when they are older than the feed and their source is unknown here.
  const engineNarrowed = !!query && searchedSources.length > 0;
  const pass = useCallback((row: Row, skip?: Facet) => {
    const id = row.item.record_id;
    if (skip !== "read") {
      if (listed.read === "unread" && !isUnread(row.item)) return false;
    }
    if (skip !== "alerts" && listed.alerts.length) {
      const caught = list?.matched[id] || [];
      if (!listed.alerts.some((a) => caught.includes(a))) return false;
    }
    if (
      skip !== "sources" &&
      listed.sources.length &&
      !engineNarrowed &&
      !listed.sources.includes(row.item.namespace)
    )
      return false;
    return true;
  }, [listed, isUnread, list, engineNarrowed]);
  // Muted sources leave the feed, not the search, unless picked.
  const shown = useMemo(
    () =>
      query
        ? base
        : base.filter(
            (r) => !muted.has(r.item.namespace) || listed.sources.includes(r.item.namespace),
          ),
    [query, base, muted, listed.sources],
  );
  const dated = useMemo(
    () => (day ? shown.filter((r) => when(r.item) && dayOf(when(r.item)) === day) : shown),
    [day, shown],
  );
  const rows = useMemo(() => dated.filter((r) => pass(r)), [dated, pass]);
  const facets = useMemo(() => {
    const facet = (skip: Facet) => dated.filter((r) => pass(r, skip)).map((r) => r.item);
    return { read: facet("read"), alerts: facet("alerts"), sources: facet("sources") };
  }, [dated, pass]);
  const readable = facets.read;
  // Every day of the list, for the date menu and the day-by-day chart.
  const span = useMemo(() => shown.filter((r) => pass(r)).map((r) => r.item), [shown, pass]);
  // Out of a search, every day Quivr holds, with the articles that arrived
  // since it counted; the loaded articles' days until it answers.
  const inQuivr = !query && !!counts;
  // liveSince is new on every render but reads only feed.items.
  const live = useMemo(() => (counts ? liveSince(counts.asOf) : []), [counts, feed.items]);
  const days = useMemo(() => {
    const days = new Map<string, number>();
    if (!query && counts) {
      for (const [d, n] of counts.days) days.set(d, n);
      for (const item of live) {
        const d = dayOf(item.received_at!);
        days.set(d, (days.get(d) || 0) + 1);
      }
    } else
      for (const item of span) {
        const at = when(item);
        if (at) days.set(dayOf(at), (days.get(dayOf(at)) || 0) + 1);
      }
    if (day && !days.has(day)) days.set(day, 0);
    return days;
  }, [query, counts, live, span, day]);
  const everyDay = inQuivr ? counts.total + live.length : span.length;
  // Without a source or alert picked, All is what Quivr holds for the period.
  const facetFree = !filter.alerts.length && !filter.sources.length;
  // In a search, the facets count the articles found; otherwise the facade
  // counts them, and they show once it answered.
  const numbers = counted?.value;
  const local = !!query;
  let allCount = numbers?.all;
  if (local) allCount = readable.length;
  else if (inQuivr && facetFree) allCount = day ? days.get(day) || 0 : everyDay;
  const unreadCount = local ? readable.filter((i) => reading.isUnread(i)).length : numbers?.unread;
  countDigits = Math.max(countDigits, String(allCount ?? "").length, String(unreadCount ?? "").length);
  // The side column's bars: Quivr's day counts without a filter, else the
  // facade's for this filter, else (in a search) the articles found. Reading
  // an article changes them only when unread articles are picked.
  const barsKey = JSON.stringify({
    ...statsQuery,
    since: filter.read === "unread" ? statsQuery.since : "",
    read_ids: filter.read === "unread" ? readKey : "",
    scope,
  });
  const lastBars = useRef<{ key: string; buckets: number[] } | null>(null);
  if (counted?.current) lastBars.current = { key: barsKey, buckets: counted.value.buckets };
  const bars = lastBars.current?.key === barsKey ? lastBars.current.buckets : null;
  let weekCounts: Map<string, number> | undefined;
  if (inQuivr && facetFree && filter.read === "all") weekCounts = days;
  else if (bars && !day) weekCounts = new Map(bars.map((n, i) => [dayOf(Date.parse(week[i + 1])), n]));
  const hourCounts =
    bars && hours
      ? hours.hours.reduce(
          (out, hour, i) => {
            out[hour] += bars[i];
            return out;
          },
          new Array<number>(hours.length).fill(0),
        )
      : undefined;
  const pick = (picked: string[], value: string) =>
    picked.includes(value) ? picked.filter((v) => v !== value) : [...picked, value];
  const alertItems = facets.alerts;
  const sourceItems = facets.sources;
  const grouped = useMemo(
    () => groupSources(connectors).map((c) => c.source_namespace),
    [connectors],
  );
  const sourceRows = [
    ...grouped,
    ...(sourceItems.some((i) => i.namespace === HAND_NAMESPACE) ||
    filter.sources.includes(HAND_NAMESPACE) ||
    muted.has(HAND_NAMESPACE)
      ? [HAND_NAMESPACE]
      : []),
  ];
  const named = (list: string[], one: (v: string) => string, many: string) =>
    list.length === 0 ? undefined : list.length === 1 ? one(list[0]) : `${list.length} ${many}`;
  const everyAlert = (list?.items || []).map((a) => a.alert_id);
  const anyFilter =
    filter.read !== "all" || !!day || filter.alerts.length > 0 || filter.sources.length > 0;
  const mute = (namespace: string) => {
    const next = new Set(muted);
    if (!next.delete(namespace)) next.add(namespace);
    setMuted(next);
    saveMuted(next);
  };
  const pickDay = (value: string) => {
    setDay(value);
    scroller.current?.scrollTo({ top: 0 });
  };
  const timeline = useMemo(
    () => (query ? [] : moments(rows, (r) => when(r.item) || undefined, now)),
    [query, rows, now],
  );
  // Coming back to the Feed, or from a search to the feed, mounts the rows
  // the window shows at once and the others right after, without holding
  // the frame that answers the click.
  const listing = query ? "search" : "feed";
  const [complete, setComplete] = useState("");
  useEffect(() => startTransition(() => setComplete(listing)), [listing]);
  let left = complete === listing ? Infinity : Math.ceil(window.innerHeight / ROW_MIN_HEIGHT);
  const take = (list: Row[]) => {
    const shown = list.slice(0, Math.max(0, left));
    left -= shown.length;
    return shown;
  };
  const toggle = (key: string) =>
    setFolded((current) => {
      const next = new Set(current);
      if (!next.delete(key)) next.add(key);
      return next;
    });

  // ↑ ↓ open the next shown article, Escape closes it (then clears the search).
  const ids = useMemo(
    () =>
      (query ? rows : timeline.flatMap((m) => (folded.has(m.key) ? [] : m.rows))).map(
        (r) => r.item,
      ),
    [query, rows, timeline, folded],
  );
  const at = ids.findIndex((i) => i.record_id === doc?.record);
  const step = (delta: 1 | -1) => {
    if (!ids.length) return;
    const next =
      delta > 0 ? Math.min(ids.length - 1, at + 1) : Math.max(0, at < 0 ? 0 : at - 1);
    opener.current = ids[next].record_id;
    onOpen(ids[next].record_id, ids[next].version_id);
    document
      .querySelector(`[data-record="${CSS.escape(ids[next].record_id)}"]`)
      ?.scrollIntoView({ block: "nearest" });
  };
  // The listener is attached once; it reads the current list and handlers
  // through this ref, written after each commit.
  const keys = useRef({ doc, query, ids, step, onClose, onQuery });
  useLayoutEffect(() => {
    keys.current = { doc, query, ids, step, onClose, onQuery };
  });
  useEffect(() => {
    const listener = (event: KeyboardEvent) => {
      const { doc, query, ids, step, onClose, onQuery } = keys.current;
      const target = event.target as HTMLElement;
      const typing =
        ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName) ||
        target.isContentEditable;
      // An open filter menu handles its own keys.
      if (document.querySelector("dialog[open]") || target.closest(".menu:has(.menu-panel)"))
        return;
      if (event.key === "Escape") {
        if (doc) {
          event.preventDefault();
          onClose();
        } else if (query && !typing) onQuery("");
        return;
      }
      if (typing || (event.key !== "ArrowDown" && event.key !== "ArrowUp"))
        return;
      if (!ids.length) return;
      event.preventDefault();
      step(event.key === "ArrowDown" ? 1 : -1);
    };
    window.addEventListener("keydown", listener);
    return () => window.removeEventListener("keydown", listener);
  }, []);

  // Closing the reader from the keyboard puts focus back on the article's
  // row; closing it with the mouse leaves focus where the click put it.
  const keyboard = useRef(false);
  useEffect(() => {
    const key = () => (keyboard.current = true);
    const pointer = () => (keyboard.current = false);
    window.addEventListener("keydown", key, true);
    window.addEventListener("pointerdown", pointer, true);
    return () => {
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("pointerdown", pointer, true);
    };
  }, []);
  const wasOpen = useRef(!!doc);
  useEffect(() => {
    if (wasOpen.current && !doc && opener.current && keyboard.current)
      document
        .querySelector<HTMLAnchorElement>(
          `[data-record="${CSS.escape(opener.current)}"] .row-link`,
        )
        ?.focus();
    wasOpen.current = !!doc;
  }, [doc]);

  // A click on the article already open closes it.
  const open = (item: FeedItem) => {
    opener.current = item.record_id;
    if (doc?.record === item.record_id) onClose();
    else onOpen(item.record_id, item.version_id);
  };

  const followed = (list?.items || []).some(
    (a) => fold(a.name) === fold(query),
  );
  async function follow() {
    if (followed || following || !query) return;
    let expression;
    try {
      expression = parse(query);
    } catch (e) {
      if (!(e instanceof NotationError)) throw e;
      // Not the query notation: the whole text is one expression.
      expression = { kind: "keywords" as const, match: { term: query } };
    }
    setFollowing(true);
    try {
      await createAlert(query.slice(0, 120), expression, randomKey());
      await alerts.reload();
      notify(
        `Done: you will be notified as soon as a new article mentions “${query}”.`,
      );
    } catch (e) {
      if (e instanceof APIError && e.status === 401) onUnauthorized();
      notify(alertMessage(e));
    } finally {
      setFollowing(false);
    }
  }

  const selected = doc
    ? byId.get(doc.record) ||
      base.find((r) => r.item.record_id === doc.record)?.item
    : undefined;

  const searchTitle =
    searching === "ready"
      ? `${rows.length}${capped && rows.length === dated.length ? "+" : ""} article${rows.length === 1 ? "" : "s"} for “${query}”`
      : `“${query}”`;

  let empty: { title: string; text: string } | null = null;
  if (query && searching === "ready" && !rows.length)
    empty = base.length || searchedSources.length
      ? { title: "Nothing here for this filter.", text: "Remove a filter to see all results." }
      : {
          title: "No articles mention this.",
          text: meaning
            ? "Try another word, or create an alert: you will be notified as soon as an article mentions it."
            : "Turn on “Similar ideas” to also find articles that say it in other words.",
        };
  else if (!query && day && dayFeed.status === "ready" && !dayFeed.next && !rows.length)
    empty = base.length
      ? { title: "Nothing here for this filter.", text: "Remove a filter to see the whole day." }
      : { title: "No articles that day.", text: "Choose another day in the Date filter." };
  else if (!query && !day && feed.items.length && !rows.length)
    empty =
      filter.read === "unread" && !filter.alerts.length && !filter.sources.length
        ? { title: "You have read everything.", text: "The next articles will arrive here." }
        : { title: "Nothing here for this filter.", text: "Remove a filter to see the whole feed." };
  // The default list holds the latest articles only: the rest is a day away.
  const older = !query && !day && feed.status === "ready" && rows.length > 0 &&
    !!counts && counts.total > feed.items.length;

  // Rows only render again when what they show changes; their handlers read
  // the current filter and reader through this ref.
  const latest = useRef({ filter, onFilter, open });
  latest.current = { filter, onFilter, open };
  const pickAlert = useCallback((id: string) => {
    const { filter, onFilter } = latest.current;
    onFilter({
      ...filter,
      alerts: filter.alerts.length === 1 && filter.alerts[0] === id ? [] : [id],
    });
  }, []);
  const openItem = useCallback((item: FeedItem) => latest.current.open(item), []);
  const row = ({ item, hit }: Row) => (
    <FeedRow
      key={item.record_id}
      item={item}
      hit={hit}
      terms={terms}
      time={timeOf(item)}
      logo={logoOf.get(item.namespace)}
      source={item.namespace && sourceName(item.namespace)}
      corpusName={
        corpora.length > 1 && item.corpus_id && item.corpus_id !== corpus
          ? corpusNameOf.get(item.corpus_id)
          : undefined
      }
      unread={reading.isUnread(item)}
      selected={doc?.record === item.record_id}
      fresh={feed.fresh.has(item.record_id)}
      caught={caughtBy(item.record_id)}
      picked={listed.alerts}
      onAlert={pickAlert}
      onOpen={openItem}
    />
  );
  return (
    <main className="board feed-board" data-reading={!!doc || undefined}>
      <h1 className="visually-hidden">Feed</h1>
      <p className="visually-hidden" role="status" aria-live="polite">
        {feed.announcement}
      </p>
      <section className="panel feed-panel" aria-labelledby="feed-title">
        <div className="panel-head feed-head">
          {query ? (
            <h2 id="feed-title" className="feed-title" title={searchTitle}>
              {searchTitle}
            </h2>
          ) : (
            <h2 id="feed-title" className="visually-hidden">
              Latest articles
            </h2>
          )}
          {query && (
            <div className="search-tools">
              <button
                type="button"
                role="switch"
                aria-checked={meaning}
                aria-disabled={deepOn || undefined}
                aria-describedby={deepOn ? "near-locked" : undefined}
                className="near-switch"
                title={
                  deepOn
                    ? "Deep search always looks for similar ideas too"
                    : "Also finds articles on the same topic in other words"
                }
                onClick={() => {
                  if (!deepOn) onNear(!near);
                }}
              >
                <span className="switch-track" aria-hidden="true">
                  <span className="switch-knob" />
                </span>
                Similar ideas
              </button>
              {deepOn && (
                <span id="near-locked" className="visually-hidden">
                  Always on during a deep search.
                </span>
              )}
              {deepOffered && (
                <>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={deep}
                    aria-describedby="deep-hint"
                    className="near-switch deep-switch"
                    title={DEEP_HINT}
                    onClick={() => onDeep(!deep)}
                  >
                    <span className="switch-track" aria-hidden="true">
                      <span className="switch-knob" />
                    </span>
                    Deep search
                  </button>
                  <span id="deep-hint" className="visually-hidden">
                    {DEEP_HINT}
                  </span>
                </>
              )}
              <div className="sorts" role="group" aria-label="Sort">
                {(
                  [
                    ["relevance", "Relevance"],
                    ["recent", "Recent"],
                  ] as const
                ).map(([value, label]) => (
                  <button
                    key={value}
                    type="button"
                    aria-pressed={sort === value}
                    onClick={() => setSort(value)}
                  >
                    {label}
                  </button>
                ))}
              </div>
              {list?.available && (
                <button
                  type="button"
                  className="follow"
                  data-done={followed || undefined}
                  disabled={following}
                  aria-disabled={followed || undefined}
                  onClick={() => void follow()}
                >
                  {followed
                    ? "Alert created ✓"
                    : following
                      ? "Creating…"
                      : "Create an alert"}
                </button>
                )}
            </div>
          )}
          <div className="filters" role="group" aria-label="Filter the feed">
            <span className="segments" style={{ "--count-digits": countDigits } as CSSProperties}>
              {(
                [
                  ["all", "All", allCount],
                  ["unread", "Unread", unreadCount],
                ] as const
              ).map(([value, label, n]) => (
                <button
                  key={value}
                  type="button"
                  className="chip"
                  aria-pressed={filter.read === value}
                  onClick={() => onFilter({ ...filter, read: value })}
                >
                  {label}
                  {n !== undefined && <span className="chip-count">{n}</span>}
                </button>
              ))}
            </span>
            {allCorpora.length > 1 && (
              <FilterMenu
                title="Corpus"
                icon={<CorpusIcon size={15} />}
                summary={
                  scope
                    ? named(corpora, (id) => corpusNameOf.get(id) || id, "corpus")
                    : undefined
                }
                placeholder={corpusNameOf.get(corpus)}
              >
                {allCorpora.map((c) => (
                  <MenuOption
                    key={c.corpus_id}
                    pressed={corpora.includes(c.corpus_id)}
                    onClick={() => {
                      const next = pick(corpora, c.corpus_id);
                      // The feed always follows at least one corpus.
                      if (next.length) onCorpora(next);
                    }}
                  >
                    {c.name}
                  </MenuOption>
                ))}
              </FilterMenu>
            )}
            <FilterMenu
              title="Date"
              icon={<CalendarIcon />}
              summary={day ? dayLabel(day, now) : undefined}
              onOpen={refreshCounts}
            >
              <MenuOption single pressed={!day} onClick={() => pickDay("")} count={everyDay}>
                Every day
              </MenuOption>
              {[...days]
                .sort((a, b) => b[0].localeCompare(a[0]))
                .map(([d, n]) => (
                  <MenuOption key={d} single pressed={d === day} onClick={() => pickDay(d)} count={n}>
                    {dayLabel(d, now)}
                  </MenuOption>
                ))}
            </FilterMenu>
            {list?.available && (
              <FilterMenu
                title="Alerts"
                icon={<AlertsIcon size={15} />}
                summary={
                  everyAlert.length > 1 && filter.alerts.length === everyAlert.length
                    ? "All alerts"
                    : named(filter.alerts, (id) => alertsById.get(id)?.name || "Alert", "alerts")
                }
              >
                {everyAlert.length > 1 && (
                  <MenuOption
                    pressed={filter.alerts.length === everyAlert.length}
                    onClick={() =>
                      onFilter({
                        ...filter,
                        alerts: filter.alerts.length === everyAlert.length ? [] : everyAlert,
                      })
                    }
                    count={
                      local
                        ? alertItems.filter((i) => caughtBy(i.record_id).length > 0).length
                        : numbers?.any_alert
                    }
                  >
                    All alerts
                  </MenuOption>
                )}
                {list.items.map((a) => (
                  <MenuOption
                    key={a.alert_id}
                    pressed={filter.alerts.includes(a.alert_id)}
                    onClick={() => onFilter({ ...filter, alerts: pick(filter.alerts, a.alert_id) })}
                    count={
                      local
                        ? alertItems.filter((i) => list.matched[i.record_id]?.includes(a.alert_id)).length
                        : numbers && (numbers.alerts[a.alert_id] || 0)
                    }
                  >
                    {a.name}
                  </MenuOption>
                ))}
                {list.items.length === 0 && <p className="menu-empty">No alerts yet.</p>}
                <button type="button" className="menu-footer" onClick={onAlerts}>
                  Manage alerts
                </button>
              </FilterMenu>
            )}
            <FilterMenu
              title="Sources"
              icon={<SourcesIcon size={15} />}
              summary={named(filter.sources, sourceName, "sources")}
              onOpen={onSourcesOpen}
            >
              {sourceRows.map((ns) => {
                const silenced = muted.has(ns);
                return (
                  <div key={ns} className="menu-row" data-muted={silenced || undefined}>
                    <MenuOption
                      pressed={filter.sources.includes(ns)}
                      onClick={() => onFilter({ ...filter, sources: pick(filter.sources, ns) })}
                      count={
                        local
                          ? sourceItems.filter((i) => i.namespace === ns).length
                          : numbers && (numbers.sources[ns] || 0)
                      }
                      lead={<SourceLogo namespace={ns} connectorId={logoOf.get(ns)} size="small" />}
                    >
                      {sourceName(ns)}
                      {silenced && <span className="menu-note">Hidden from the feed</span>}
                    </MenuOption>
                    <button
                      type="button"
                      className="source-mute"
                      aria-pressed={silenced}
                      title={silenced ? "Show in the feed again" : "Hide from the feed"}
                      onClick={() => mute(ns)}
                    >
                      {silenced ? <EyeOffIcon /> : <EyeIcon />}
                      <span className="visually-hidden">
                        {silenced ? "Show again" : "Hide"} {sourceName(ns)}{" "}
                        {silenced ? "in the feed" : "from the feed"}
                      </span>
                    </button>
                  </div>
                );
              })}
              {sourceRows.length === 0 && <p className="menu-empty">No sources yet.</p>}
              <button type="button" className="menu-footer" onClick={() => onSources()}>
                Manage sources
              </button>
            </FilterMenu>
            {anyFilter && (
              <button
                type="button"
                className="link-button filters-clear"
                onClick={() => {
                  onFilter(ALL);
                  pickDay("");
                }}
              >
                Clear all
              </button>
            )}
            {/* With nothing picked it reads every article, so Quivr's count
                decides; otherwise it reads the articles shown. */}
            {(numbers && !local && !day && facetFree
              ? numbers.unread > 0
              : readable.some((i) => reading.isUnread(i))) && (
              <button
                type="button"
                className="mark-read"
                title="Mark the articles shown as read"
                // The articles shown are the ones picked once the list and
                // the search caught up with the bar.
                disabled={stale || (!!query && searching !== "ready")}
                onClick={() => {
                  // With nothing picked, every article so far, loaded or not.
                  if (numbers && !local && !day && facetFree) reading.markEverythingRead();
                  else reading.markAllRead(readable.filter((i) => reading.isUnread(i)));
                  // The button goes once all is read: the focus moves to the filters.
                  document.querySelector<HTMLElement>(".filters .chip")?.focus();
                }}
              >
                <ChecksIcon />
                Mark all as read
              </button>
            )}
          </div>
        </div>
        <div
          className="feed-scroll"
          ref={scroller}
          onScroll={(event) =>
            event.currentTarget.toggleAttribute("data-scrolled", event.currentTarget.scrollTop > 4)
          }
        >
          {!query && !day && feed.status === "loading" && <LoadingState rows={5} />}
          {!query && feed.status === "error" && (
            <Notice title="The feed cannot be shown." onRetry={feed.retry}>
              {feed.error}
            </Notice>
          )}
          {query && searching === "loading" && deepOn && (
            <p className="deep-wait" aria-hidden="true">
              Re-ranking the passages… a few seconds.
            </p>
          )}
          {query && searching === "loading" && rows.length === 0 && (
            <LoadingState
              label={
                deepOn
                  ? "Deep search in progress, a few seconds…"
                  : "Searching…"
              }
              rows={4}
            />
          )}
          {query && searching === "error" && (
            <Notice
              title="The search did not complete."
              onRetry={() => setAttempt((a) => a + 1)}
              actions={
                deepOn ? (
                  <button className="text-button" onClick={() => onDeep(false)}>
                    Back to normal search
                  </button>
                ) : (
                  near && (
                    <button className="text-button" onClick={() => onNear(false)}>
                      Search for the exact words
                    </button>
                  )
                )
              }
            >
              {searchError}
            </Notice>
          )}
          {query && searching === "ready" && degraded && (
          <Notice tone="info" title="Search by meaning is unavailable during the rebuild; the affected corpora show keyword results" />
          )}
          {!query && day && dayFeed.status === "loading" && !rows.length && (
            <LoadingState label="Loading this day’s articles…" rows={5} />
          )}
          {!query && day && dayFeed.status === "error" && (
            <Notice title="This day cannot be shown." onRetry={dayFeed.retry}>
              {dayFeed.error}
            </Notice>
          )}
          {!query && !day && feed.status === "ready" && feed.items.length === 0 && (
            <EmptyState
              className="feed-empty"
              icon={<Broadcast size={26} aria-hidden="true" />}
              title="Nothing has arrived yet."
              actions={
                <>
                  <button className="button primary" onClick={() => onSources()}>
                    <Plus size={17} weight="bold" aria-hidden="true" />
                    Add a source
                  </button>
                  <button className="button" onClick={onAdd}>
                    <NotePencil size={17} aria-hidden="true" />
                    Add text
                  </button>
                </>
              }
            >
              Add a source, such as an RSS feed, or paste a text. Each new article appears here within seconds, without reloading the page.
            </EmptyState>
          )}
          {query && (
            <div className="deep-status" role="status">
              {searching === "ready" && deepShown && (
                <DeepSummary usage={deepShown.usage} hits={hits || []} />
              )}
            </div>
          )}
          {query && searching === "ready" && excluded.length > 0 && (
            <p className="exclusion-note" role="note">
              {exclusionNotice(excluded, allCorpora)}
            </p>
          )}
          {empty && (
            <div className="feed-none">
              <h3>{empty.title}</h3>
              {empty.text && <p>{empty.text}</p>}
            </div>
          )}
          {rows.length > 0 && (!query || searching !== "error") && (
            <ol className="feed-rows" aria-label="Latest items" data-pending={stale || (!!query && searching === "loading") || undefined}>
              {query
                ? take(rows).map(row)
                : timeline.map((moment) => (
                    <Fragment key={moment.key}>
                      <li className="moment" role="none">
                        <button
                          type="button"
                          className="moment-pill"
                          aria-expanded={!folded.has(moment.key)}
                          onClick={() => toggle(moment.key)}
                        >
                          <span className="moment-chevron" aria-hidden="true">
                            <ChevronDownIcon size={13} />
                          </span>
                          {moment.label}
                          <span className="moment-count">
                            {moment.rows.length}
                            <span className="visually-hidden">
                              {" "}
                              {plural(moment.rows.length, "article").replace(/^\d+ /, "")}
                            </span>
                          </span>
                        </button>
                      </li>
                      {!folded.has(moment.key) && take(moment.rows).map(row)}
                    </Fragment>
                  ))}
            </ol>
          )}
          {!query && day && dayFeed.next && dayFeed.status !== "error" && (
            <MoreRows loading={dayFeed.status === "loading"} onMore={dayFeed.more} />
          )}
          {older && (
            <p className="feed-end">
              Older articles stay in Quivr: choose a day in the filter <strong>Date</strong> to show them.
            </p>
          )}
        </div>
      </section>
      <SideColumn
        topics={topics?.value.items || []}
        query={query}
        span={span}
        counts={query ? undefined : weekCounts}
        hours={query ? undefined : hourCounts}
        day={day}
        onDay={pickDay}
        onSearch={(text) => {
          onQuery(text);
          onClose();
        }}
        now={now}
      />
      {doc && (
        // The peek stays while articles change inside it, so it slides in once.
        <div className="peek">
          <Reader
            key={doc.record + doc.version}
            doc={doc}
            item={selected}
            corpus={corpora}
            terms={terms}
            caught={caughtBy(doc.record)}
            feedById={byId}
            logoOf={logoOf}
            onClose={onClose}
            onStep={step}
            canStep={{ back: at > 0, forward: at >= 0 && at < ids.length - 1 }}
            onOpen={(record, version) => {
              opener.current = record;
              onOpen(record, version);
            }}
            onSimilar={(text) => {
              onQuery(text);
              onNear(true);
              onFilter(ALL);
              setSort("relevance");
              onClose();
            }}
          />
        </div>
      )}
    </main>
  );
}

/**
 * The end of a picked day's loaded articles: the next page loads once it
 * scrolls into view, or on a click.
 */
function MoreRows({ loading, onMore }: { loading: boolean; onMore: () => void }) {
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const target = end.current;
    if (!target || loading) return;
    // Observing again once a page has loaded fires at once if still in view.
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) onMore();
    });
    observer.observe(target);
    return () => observer.disconnect();
  }, [loading, onMore]);
  return (
    <div className="feed-more" ref={end}>
      <button type="button" className="button" disabled={loading} onClick={onMore}>
        {loading ? "Loading…" : "Show more articles"}
      </button>
    </div>
  );
}

type RowProps = {
  item: FeedItem;
  hit?: Hit;
  terms: string[];
  /** Its age as shown: the 30 s clock redraws only the rows whose age it changes. */
  time: string;
  logo?: string;
  /** The source's name as shown, so a renamed source renders again. */
  source: string;
  /** Its corpus's name, when the feed spans several and it is not the home corpus. */
  corpusName?: string;
  unread: boolean;
  selected: boolean;
  fresh: boolean;
  caught: Alert[];
  /** The alerts the feed is filtered on. */
  picked: string[];
  /** Filters the feed on one alert, from its tag. */
  onAlert: (id: string) => void;
  onOpen: (item: FeedItem) => void;
};
// The alerts a row shows are rebuilt on every list; they are the same while
// their ids and names are.
const sameAlerts = (a: Alert[], b: Alert[]) =>
  a.length === b.length &&
  a.every((x, i) => x.alert_id === b[i].alert_id && x.name === b[i].name);
const FeedRow = memo(
  FeedRowView,
  (a, b) =>
    (Object.keys(a) as (keyof RowProps)[]).every(
      (key) => key === "caught" || a[key] === b[key],
    ) && sameAlerts(a.caught, b.caught),
);

function FeedRowView({
  item,
  hit,
  terms,
  time,
  logo,
  source,
  corpusName,
  unread,
  selected,
  fresh,
  caught,
  picked,
  onAlert,
  onOpen,
}: RowProps) {
  const at = item.received_at || item.published_at;
  const href = `?record=${encodeURIComponent(item.record_id)}&doc=${encodeURIComponent(item.version_id)}`;
  // A title cut to one line shows whole in a tooltip, on hover or focus.
  const [clipped, setClipped] = useState(false);
  const measure = (event: { currentTarget: HTMLElement }) =>
    setClipped(event.currentTarget.scrollWidth > event.currentTarget.clientWidth);
  return (
    <li
      className="row"
      data-record={item.record_id}
      data-unread={unread || undefined}
      data-selected={selected || undefined}
      data-fresh={fresh || undefined}
      data-alerted={caught.length > 0 || undefined}
      onClick={(event) => {
        if ((event.target as HTMLElement).closest("a, button")) return;
        onOpen(item);
      }}
    >
      <span className="row-node">
        {unread && <span className="row-unread" aria-hidden="true" />}
        <SourceLogo namespace={item.namespace} connectorId={logo} />
      </span>
      <div className="row-body">
        <h3
          className="row-title"
          data-clipped={clipped || undefined}
          onMouseEnter={measure}
          onFocus={measure}
        >
          <a
            className="row-link"
            href={href}
            aria-current={selected || undefined}
            onClick={(event) => {
              if (!event.metaKey && !event.ctrlKey && !event.shiftKey) {
                event.preventDefault();
                onOpen(item);
              }
            }}
          >
            <Highlight text={item.title || "Untitled"} terms={terms} />
          </a>
        </h3>
        {clipped && (
          <span className="row-tip" aria-hidden="true">
            {item.title}
          </span>
        )}
        <div className="row-meta">
          {unread && <span className="visually-hidden">Unread.</span>}
          {corpusName && <span className="row-corpus">{corpusName}</span>}
          {source && <span className="row-source">{source}</span>}
          {at ? (
            <time
              className="row-when"
              dateTime={at}
              title={
                (item.received_at ? "Arrived on " : "Published on ") +
                formatAbsolute(at)
              }
            >
              {time}
            </time>
          ) : (
            <span className="row-when" title="Already there before the feed was opened">
              —
            </span>
          )}
          {caught.length > 0 && (
            <ul className="row-tags" aria-label="Alerts triggered">
              {caught.map((a) => (
                <li key={a.alert_id}>
                  <button
                    type="button"
                    aria-pressed={picked.includes(a.alert_id)}
                    title={`See the articles caught by the alert “${a.name}”`}
                    onClick={() => onAlert(a.alert_id)}
                  >
                    <span className="row-tag-name">{a.name}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          {hit?.near && <span className="row-near">Same topic, other words</span>}
          {hit?.why && <WhyTag why={hit.why} />}
          {item.updated_at && <span className="row-updated">Corrected</span>}
        </div>
        {hit && hit.excerpt && (
          <p className="row-excerpt">
            <Highlight text={hit.excerpt} terms={terms} />
          </p>
        )}
      </div>
    </li>
  );
}

// Rows are at least this tall (66 px on a laptop, more on a phone): the first
// frame of the Feed mounts the rows that fill the window, the rest follow in
// a transition.
const ROW_MIN_HEIGHT = 60;

const DEEP_HINT =
  "Re-ranks the results by how likely they are to answer the search. Slower, a few seconds, and may make a paid call.";

function deepError(error: APIError) {
  if (error.code === "search_deadline_exceeded" || error.status === 504)
    return "The deep search took too long. Try again, or go back to the normal search.";
  if (error.code === "unsupported_profile")
    return "The engine no longer offers deep search. Go back to the normal search.";
  if (error.code === "retrieval_plugin_invalid" || error.status === 502)
    return "Re-ranking returned an invalid answer. Try again, or go back to the normal search.";
  if (error.status === 503)
    return "Deep search is temporarily unavailable. Try again, or go back to the normal search.";
  return error.message;
}

/** One line on what a deep search did: re-ranked or not, time, paid calls. */
function DeepSummary({ usage, hits }: { usage?: SearchUsage; hits: Hit[] }) {
  const fallback = hits.find((h) => h.why?.kind === "fallback")?.why;
  return (
    <div className="deep-summary" data-fallback={!!fallback || undefined}>
      <p>
        <span className="deep-summary-name">Deep search</span>
        <span aria-hidden="true"> · </span>
        <span>
          {fallback ? "not re-ranked" : "re-ranked by relevance"}
        </span>
        {usage && (
          <>
            <span aria-hidden="true"> · </span>
            <span>in {elapsed(usage.elapsed_ms)}</span>
            <span aria-hidden="true"> · </span>
            <span className="deep-paid">
              <Coins size={13} aria-hidden="true" />
              {paid(usage)}
            </span>
          </>
        )}
      </p>
      {fallback?.kind === "fallback" && (
        <p className="deep-fallback">
          Re-ranking could not be done: {fallback.reason}. The results follow the order of the similar-ideas search.
        </p>
      )}
    </div>
  );
}

/** Why a deep search ranked this article here. */
function WhyTag({ why }: { why: Why }) {
  if (why.kind === "score")
    return (
      <span
        className="row-why"
        title={`Probability, estimated by re-ranking, that this passage answers the search (${why.text})`}
      >
        <span className="why-meter" aria-hidden="true">
          <span style={{ width: `${Math.round(why.probability * 100)}%` }} />
        </span>
        {asPercent(why.probability)} likely to answer
      </span>
    );
  if (why.kind === "fallback")
    return (
      <span className="row-why" data-kind="fallback" title={why.text}>
        Not re-ranked
      </span>
    );
  return (
    <span className="row-why" data-kind="other" title={why.text}>
      {why.text.length > 80 ? why.text.slice(0, 79) + "…" : why.text}
    </span>
  );
}
