// The corpora the demo reads (THE-1171), as the facade lists them: the demo
// corpus, where the demo writes, and the others its deployment names. Each
// carries the fields a filter can use: the common ones of every corpus and
// its own typed mappings.
import { request } from "./search";
import type { Exclusion } from "../types";

export type { Exclusion };

export type FieldType = "string" | "number" | "boolean" | "datetime" | "string_array";

export interface Field {
  /** As a filter names it: `metadata.language` for a common field, the mapping's name otherwise. */
  name: string;
  type: FieldType;
  source_pointer: string;
}

export interface Corpus {
  corpus_id: string;
  name: string;
  /** The demo corpus, where sources, alerts and added texts live. */
  demo: boolean;
  common: Field[];
  own: Field[];
  /** How many documents it holds, when the engine could count them. */
  documents?: number;
  has_images?: boolean;
  has_images_until?: number;
}

/** The common fields of every corpus (quivr.metadata), by type, as the facade declares them. */
export const COMMON_TYPES: [string, FieldType][] = [
  ["metadata.language", "string"],
  ["metadata.published_at", "datetime"],
  ["metadata.source_type", "string"],
  ["metadata.source", "string"],
  ["metadata.author", "string_array"],
  ["metadata.subjects", "string_array"],
  ["metadata.tags", "string_array"],
  ["metadata.country", "string_array"],
  ["metadata.place", "string_array"],
];

export const fetchCorpora = (signal?: AbortSignal, { fresh = false, waitForCounts = false } = {}) => {
  const params = new URLSearchParams();
  if (fresh) params.set("fresh", "1");
  if (waitForCounts) params.set("counts", "wait");
  const path = params.size ? `/demo/corpora?${params}` : "/demo/corpora";
  return request<{ items: Corpus[]; counts_refreshing?: boolean }>(
    path, undefined, signal, "GET", waitForCounts ? 40_000 : 20_000,
  );
};

const COMMON_LABELS: Record<string, string> = {
  "metadata.language": "Language",
  "metadata.published_at": "Publication date",
  "metadata.source_type": "Source type",
  "metadata.source": "Original source",
  "metadata.author": "Author",
  "metadata.subjects": "Topics",
  "metadata.tags": "Keywords",
  "metadata.country": "Country",
  "metadata.place": "Place",
};

/** A field's name for people: the common fields in French, a corpus's own as declared. */
export const fieldLabel = (name: string) =>
  COMMON_LABELS[name] ||
  name.charAt(0).toUpperCase() + name.slice(1).replace(/_/g, " ");

/**
 * The feed's `scope`: the corpora picked joined by commas, or "" when only
 * the demo corpus is (the facade's default).
 */
export const scopeOf = (picked: string[], demo: string) =>
  picked.length === 1 && picked[0] === demo ? "" : picked.join(",");

/** Items for a sentence: A, A et B, A, B et C. */
const list = (items: string[]) =>
  items.length > 1 ? `${items.slice(0, -1).join(", ")} and ${items.at(-1)}` : items[0] || "";

/** The corpora's names, for a sentence: « A », « A » et « B »… */
export function corpusNames(ids: string[], corpora: Corpus[]) {
  return list(ids.map((id) => `“${corpora.find((c) => c.corpus_id === id)?.name || id}”`));
}

/** Why the facade left a corpus out of several, for a sentence. */
const REASONS: Record<NonNullable<Exclusion["reason"]>, [string, string]> = {
  filter_too_broad: ["this filter covers too many documents there, narrow it down", "this filter covers too many documents there, narrow it down"],
  modality_filter_unavailable: [
    "it must be rebuilt to be filtered by content type",
    "they must be rebuilt to be filtered by content type",
  ],
  metadata_filter_unavailable: [
    "it must be rebuilt to be filtered by metadata",
    "they must be rebuilt to be filtered by metadata",
  ],
  unavailable: ["it is not responding right now", "they are not responding right now"],
};

/**
 * The sentences telling which corpora a filter excluded and why: corpora
 * lacking the same fields, or left out for the same reason, share one.
 */
export function exclusionNotice(excluded: Exclusion[], corpora: Corpus[]) {
  const byFields = new Map<string, Exclusion[]>();
  for (const e of excluded) {
    const key = e.fields.length || !e.reason ? [...e.fields].sort().join("\n") : `reason:${e.reason}`;
    byFields.set(key, [...(byFields.get(key) || []), e]);
  }
  return [...byFields.values()]
    .map((group) => {
      const one = group.length === 1;
      const fields = group[0].fields.map((f) => `“${fieldLabel(f)}”`);
      const reason = !fields.length && group[0].reason ? REASONS[group[0].reason] : undefined;
      const lacks = reason
        ? reason[one ? 0 : 1]
        : `${one ? "it does not have" : "they do not have"} ${fields.length > 1 ? "the fields" : "the field"} ${list(fields)}`;
      return `${one ? "The corpus" : "The corpora"} ${corpusNames(group.map((e) => e.corpus_id), corpora)} ${one ? "is excluded" : "are excluded"}: ${lacks}.`;
    })
    .join(" ");
}
