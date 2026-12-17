import { test, expect } from "@playwright/test";
import { parse, print } from "../src/lib/notation";
import { EMPTY_FORM, build, fieldTerms, unbuild } from "../src/lib/queryBuilder";
import { explain } from "../src/lib/explain";

// The guided form of a keyword alert writes the plugin's notation, and reads
// back any query of its shape, so the form and the advanced query stay in sync.

test("each field of the guided form writes its part of the query", () => {
  const form = {
    all: "storm, Storm  tempest",
    phrase: ' "flower market" ',
    any: 'hail "gale force',
    none: "football",
    sources: ["Local weather"],
  };
  expect(print(build(form)!.match)).toBe(
    'storm AND tempest AND "flower market" AND (hail OR "gale force") AND source:"Local weather" AND NOT football',
  );
  expect(fieldTerms(' ,; "" ')).toEqual([]);
  // Quotes as phones and French keyboards type them keep a phrase too.
  expect(fieldTerms("“gale force” “flower market” storm")).toEqual(["gale force", "flower market", "storm"]);
  // Only words to avoid would catch everything else: not an alert yet.
  expect(build({ ...EMPTY_FORM, none: "football" })).toBeNull();
});

test("a query shaped like the form goes back to it, the others stay advanced queries", () => {
  const fits: [string, Partial<typeof EMPTY_FORM>][] = [
    ["storm NOT football hail", { all: "storm hail", none: "football" }],
    ['election "second round" "grand tour"', { all: 'election "grand tour"', phrase: "second round" }],
    ["storm OR hail OR wind", { any: "storm hail wind" }],
    ["(port OR quay) (source:a OR source:b)", { any: "port quay", sources: ["a", "b"] }],
  ];
  for (const [query, expected] of fits)
    expect(unbuild(parse(query).match), query).toEqual({ ...EMPTY_FORM, ...expected });
  for (const query of [
    "(port OR quay) AND strike AND NOT (football OR rugby)",
    "(a OR b) AND (c OR d)",
    "(a b) OR c",
    "NOT football",
    "storm storm",
    // Two bare source filters ask for both at once, not for any of them.
    "storm source:a source:b",
    "author:x storm",
  ])
    expect(unbuild(parse(query).match), query).toBeNull();
});

test("the sentence says in plain words what the alert will catch", () => {
  const cases: [string, string][] = [
    [
      'election presidential "second round" NOT football NOT rugby',
      "Articles that contain “election”, “presidential” and the phrase “second round”, except those that mention “football” or “rugby”.",
    ],
    ["storm OR hail", "Articles that contain “storm” or “hail”."],
    [
      'tempest AND (hail OR wind) AND source:"Local weather"',
      "Articles that contain “tempest” and at least one of the words “hail” or “wind”, from “Local weather”.",
    ],
    [
      "(port AND strike) OR airport NOT (football OR rugby)",
      "Articles that contain either (all of “port” and “strike”), or (“airport” but without “football” or “rugby”).",
    ],
    // A group is never read as going on into what follows it.
    [
      "(storm OR (hail wind)) tempest",
      "Articles that contain “tempest” and either “storm”, or (all of “hail” and “wind”).",
    ],
    [
      "(storm OR hail) (port OR quay)",
      "Articles that contain (at least one of the words “storm” or “hail”) and at least one of the words “port” or “quay”.",
    ],
    ["NOT NOT storm", "Articles that contain “storm”."],
    // Two source filters ask for both: only the first reads "from".
    [
      "storm source:a (source:b OR source:c)",
      "Articles that contain “storm” and either the source “b”, or the source “c”, from “a”.",
    ],
    [
      "tempest NOT (port quay) NOT NOT NOT hail",
      "Articles that contain “tempest”, except those that mention (all of “port” and “quay”) or “hail”.",
    ],
  ];
  // The sentence as plain text, keywords in quotes.
  const sentence = (query: string) =>
    explain(parse(query).match)
      .map((p) => (typeof p === "string" ? p : `“${p.keyword}”`))
      .join("");
  for (const [query, expected] of cases) expect(sentence(query), query).toBe(expected);
});
