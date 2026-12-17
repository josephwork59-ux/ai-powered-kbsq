import { readFileSync } from "node:fs";
import { test, expect } from "@playwright/test";
import { NotationError, parse, print } from "../src/lib/notation";

// The alerts plugin's Python parser is held to the same cases
// (plugins/alerts/tests/test_notation.py), so the app reads a query exactly
// as the plugin documents it.
const cases = JSON.parse(
  readFileSync(
    new URL(
      "../../plugins/alerts/tests/notation-cases.json",
      import.meta.url,
    ),
    "utf8",
  ),
) as { valid: { query: string; match: unknown }[]; invalid: string[] };

test("the notation reads like the plugin's reference parser", () => {
  for (const { query, match } of cases.valid)
    expect(parse(query), query).toEqual({ kind: "keywords", match });
  for (const query of cases.invalid)
    expect(() => parse(query), query.slice(0, 40)).toThrow(NotationError);
});

test("an alert rewritten as text for editing gives the same alert back", () => {
  for (const { query, match } of cases.valid) {
    const text = print(match as never);
    expect(text, query).not.toBeNull();
    expect(parse(text!).match, `${query} → ${text}`).toEqual(match);
  }
});

test("an error says where it is in the query", () => {
  // [query, the characters the message points to]
  const cases: [string, string][] = [
    ["storm AND", "AND"],
    ["storm AND (hail OR wind", "("],
    ['storm "gale force', '"gale force'],
    ["storm ) wind", ")"],
    ["storm -football", "-football"],
    ["author: storm", "author:"],
    ["storm OR OR wind", "OR"],
    // Positions count UTF-16 units, as an input's selection does.
    ["storm🌩️ AND", "AND"],
  ];
  for (const [query, marked] of cases) {
    let error: unknown;
    try {
      parse(query);
    } catch (e) {
      error = e;
    }
    expect(error, query).toBeInstanceOf(NotationError);
    const { at, end } = error as NotationError;
    expect(query.slice(at, end), query).toBe(marked);
  }
});
