import type { ReactNode } from "react";
import type { BuilderForm } from "../../lib/queryBuilder";

type Field = Exclude<keyof BuilderForm, "sources">;

// [field, label, what to type, example]
const ROWS: [Field, string, string, string][] = [
  ["all", "All of these words", "Each word must appear.", "storm thunder"],
  ["phrase", "This exact phrase", "These words, side by side and in this order.", "flower market"],
  ["any", "At least one of these words", "One is enough.", "hail wind"],
  ["none", "None of these words", "Leaves out articles that mention them.", "football advertising"],
];

/**
 * The guided form of a keyword alert, like a search engine's advanced search:
 * one labelled field per part of the query, and the sources to watch. Each
 * field is typed freely; spaces separate words, "quotes" keep a phrase.
 */
export function QueryBuilder({
  id,
  form,
  onChange,
  sourcesMenu,
}: {
  id: string;
  form: BuilderForm;
  onChange: (form: BuilderForm) => void;
  sourcesMenu: ReactNode;
}) {
  return (
    <fieldset className="query-builder">
      <legend>Find articles that contain…</legend>
      {ROWS.map(([field, label, hint, example]) => (
        <div className="qb-row" key={field} data-field={field}>
          <label htmlFor={`${id}-${field}`}>{label}</label>
          <input
            id={`${id}-${field}`}
            className="form-input"
            value={form[field]}
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            placeholder={example}
            aria-describedby={`${id}-${field}-hint`}
            onChange={(event) => onChange({ ...form, [field]: event.target.value })}
          />
          <p id={`${id}-${field}-hint`} className="qb-hint">
            {hint}
          </p>
        </div>
      ))}
      <div className="qb-row qb-sources" role="group" aria-labelledby={`${id}-sources`}>
        <span className="qb-label" id={`${id}-sources`}>
          In these sources
        </span>
        {sourcesMenu}
      </div>
    </fieldset>
  );
}
