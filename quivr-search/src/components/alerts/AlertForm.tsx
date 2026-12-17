import { useEffect, useId, useMemo, useRef, useState } from "react";
import { APIError } from "../../lib/search";
import { randomKey } from "../../lib/key";
import {
  DESCRIPTION,
  alertMessage,
  createAlert,
  editAlert,
  type Alert,
  type AlertExpression,
} from "../../lib/alerts";
import type { FeedItem } from "../../lib/feed";
import { print } from "../../lib/notation";
import { sourceName } from "../../lib/alertForm";
import { EMPTY_FORM, build, fieldTerms, positiveTerms, unbuild } from "../../lib/queryBuilder";
import { FilterMenu, MenuOption } from "../feed/FilterMenu";
import { SourceLogo } from "../feed/SourceLogo";
import { DescribedIcon, KeywordsIcon, PlusIcon, SourcesIcon } from "../RailIcons";
import { QueryPreview, useParsed } from "./QueryPreview";
import { QueryBuilder } from "./QueryBuilder";
import { QueryEditor } from "./QueryEditor";
import { DescribedNote } from "./DescribedNote";
import { AlertPreview } from "./AlertPreview";

type Kind = "keywords" | "described";

const KINDS: [Kind, string, string][] = [
  ["keywords", "Specific words", "as soon as these words appear"],
  ["described", "A described topic", "Quivr understands the meaning"],
];

/**
 * Writes or edits an alert: keywords in a guided form like a search engine's
 * advanced search (all these words, this exact phrase, any of these words,
 * none of these words), its query and what it will catch shown live; or the
 * same query written by hand, the form taking it back while it fits; or a
 * described subject when the deployment has a classifier. Its name is the
 * title, filled from the words until it is written. Under it, what the alert
 * would have caught among the newest articles.
 */
export function AlertForm({
  described,
  editing,
  sources,
  logoOf,
  feedItems,
  onSaved,
  onCancel,
  onUnauthorized,
}: {
  described: boolean;
  editing: Alert | null;
  /** Source Namespaces an alert can watch. */
  sources: string[];
  logoOf: Map<string, string>;
  /** The feed's articles, to date the preview's articles. */
  feedItems: FeedItem[];
  onSaved: (alert: Alert, created: boolean) => void;
  onCancel: () => void;
  onUnauthorized: () => void;
}) {
  const id = useId();
  const [kind, setKind] = useState<Kind>("keywords");
  // The guided form's fields; its sources are `watched`, shared with described alerts.
  const [fields, setFields] = useState(EMPTY_FORM);
  const [watched, setWatched] = useState<string[]>([]);
  const [advanced, setAdvanced] = useState(false);
  const [query, setQuery] = useState("");
  const [description, setDescription] = useState("");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // One key per alert being written, so a retried submit is not a second alert.
  const idempotency = useRef(randomKey());
  const parsed = useParsed(query);
  // Switching between the guided form and the advanced query removes the
  // button pressed: focus goes to the first field of the side shown.
  const switched = useRef(false);
  useEffect(() => {
    if (!switched.current) return;
    switched.current = false;
    document.getElementById(advanced ? "alert-query" : `${id}-all`)?.focus();
  }, [advanced]);

  const reset = (next: Alert | null) => {
    setError("");
    idempotency.current = randomKey();
    setName(next?.name || "");
    setDescription(next?.kind === "described" ? next.expression.description : "");
    setKind(next?.kind === "described" ? "described" : "keywords");
    const form = next?.kind === "keywords" ? unbuild(next.expression.match) : null;
    setFields(form || EMPTY_FORM);
    setWatched(next?.kind === "described" ? next.expression.sources || [] : form?.sources || []);
    const needsAdvanced = next?.kind === "keywords" && !form;
    setAdvanced(needsAdvanced);
    setQuery(needsAdvanced && next?.kind === "keywords" ? (print(next.expression.match) ?? "") : "");
  };
  useEffect(() => reset(editing), [editing]);

  const changed = () => {
    setError("");
    if (!editing) idempotency.current = randomKey();
  };
  const built = useMemo(() => build({ ...fields, sources: watched }), [fields, watched]);
  const builtQuery = built ? (print(built.match) ?? "") : "";
  const isDescribed = kind === "described";
  const expression: AlertExpression | null = useMemo(() => {
    if (isDescribed) {
      return description.trim().length >= DESCRIPTION.min
        ? { kind: "described", description: description.trim(), ...(watched.length ? { sources: watched } : {}) }
        : null;
    }
    if (advanced) return parsed.state === "valid" ? parsed.expression : null;
    return built;
  }, [isDescribed, description, watched, advanced, parsed, built]);
  // The raw query goes back to the form only when the form shows it as it is.
  const fitting = advanced && parsed.state === "valid" ? unbuild(parsed.expression.match) : null;
  const terms = useMemo(
    () => (expression?.kind === "keywords" ? positiveTerms(expression.match) : []),
    [expression],
  );
  const allSources = useMemo(() => [...new Set([...sources, ...watched])], [sources, watched]);
  const fallbackName = (isDescribed ? description : advanced ? query : terms.join(", ")).trim().slice(0, 80);

  async function submit() {
    if (busy) return;
    if (!expression) {
      setError(
        isDescribed
          ? `Describe the topic in at least ${DESCRIPTION.min} characters.`
          : advanced
            ? parsed.state === "invalid"
              ? parsed.message
              : "Write the query to watch."
            : "Fill in “All of these words”, “This exact phrase” or “At least one of these words”.",
      );
      return;
    }
    setBusy(true);
    setError("");
    try {
      const saved = editing
        ? await editAlert(editing.alert_id, expression, name.trim() || editing.name)
        : await createAlert(name.trim() || fallbackName, expression, idempotency.current);
      onSaved(saved, !editing);
      reset(null);
    } catch (e) {
      if (e instanceof APIError && e.status === 401) onUnauthorized();
      setError(alertMessage(e, expression.kind));
    } finally {
      setBusy(false);
    }
  }

  const sourcesMenu = (
    <FilterMenu
      title="Watched sources"
      icon={<SourcesIcon size={15} />}
      placeholder="All sources"
      summary={
        watched.length === 0
          ? undefined
          : watched.length === 1
            ? sourceName(watched[0])
            : `${watched.length} sources`
      }
    >
      <MenuOption
        single
        pressed={watched.length === 0}
        onClick={() => {
          setWatched([]);
          changed();
        }}
      >
        All sources
      </MenuOption>
      {allSources.map((ns) => (
        <MenuOption
          key={ns}
          pressed={watched.includes(ns)}
          lead={<SourceLogo namespace={ns} connectorId={logoOf.get(ns)} size="small" />}
          onClick={() => {
            setWatched(watched.includes(ns) ? watched.filter((w) => w !== ns) : [...watched, ns]);
            changed();
          }}
        >
          {sourceName(ns)}
        </MenuOption>
      ))}
    </FilterMenu>
  );

  return (
    <form
      className="alert-form"
      aria-labelledby={`${id}-title`}
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <div className="af-title">
        <span className="kind-tile" data-kind={kind} aria-hidden="true">
          {isDescribed ? <DescribedIcon size={18} /> : <KeywordsIcon size={18} />}
        </span>
        <div className="af-title-text">
          <h2 id={`${id}-title`} tabIndex={-1}>
            {editing ? "Edit the alert" : "New alert"}
          </h2>
          <label className="visually-hidden" htmlFor={`${id}-name`}>
            Alert name
          </label>
          <input
            id={`${id}-name`}
            className="af-name"
            value={name}
            maxLength={120}
            placeholder={fallbackName || "Unnamed"}
            title="The alert’s name; by default, what it watches"
            onChange={(event) => {
              setName(event.target.value);
              changed();
            }}
          />
        </div>
      </div>
      {described ? (
        <div className="af-kinds" role="group" aria-label="Alert type">
          {KINDS.map(([value, label, hint]) => (
            <button
              key={value}
              type="button"
              className="af-kind"
              aria-pressed={kind === value}
              disabled={!!editing && kind !== value}
              onClick={() => {
                setKind(value);
                changed();
              }}
            >
              <span className="kind-tile" aria-hidden="true">
                {value === "described" ? <DescribedIcon size={16} /> : <KeywordsIcon size={16} />}
              </span>
              <span>
                <b>{label}</b>
                <span className="af-kind-hint">{hint}</span>
              </span>
            </button>
          ))}
        </div>
      ) : (
        <p className="form-note alert-kind-off">
          Alerts on a topic described in a sentence are not enabled on this deployment: they need an external classifier.
        </p>
      )}
      {isDescribed ? (
        <div className="af-sentence">
          <p className="af-line">Notify me when an article mentions</p>
          <label className="visually-hidden" htmlFor={`${id}-description`}>
            Describe the topic in a sentence
          </label>
          <textarea
            id={`${id}-description`}
            className="af-describe"
            value={description}
            maxLength={DESCRIPTION.max}
            rows={2}
            placeholder="strikes in ports"
            aria-describedby="alert-described-note"
            onChange={(event) => {
              setDescription(event.target.value);
              changed();
            }}
          />
          <DescribedNote id="alert-described-note" />
          <div className="af-line af-sources">in {sourcesMenu}</div>
        </div>
      ) : advanced ? (
        <QueryEditor
          value={query}
          onChange={(next) => {
            setQuery(next);
            changed();
          }}
          parsed={parsed}
          footer={
            parsed.state === "empty" || fitting ? (
              <button
                type="button"
                className="link-button"
                onClick={() => {
                  // An empty query clears the form, except what wrote no query
                  // in it (only words to avoid, sources): that comes back as it was.
                  setFields(fitting || (built ? EMPTY_FORM : fields));
                  setWatched(fitting?.sources || (built ? [] : watched));
                  switched.current = true;
                  setAdvanced(false);
                  changed();
                }}
              >
                Back to the guided form
              </button>
            ) : (
              <p className="form-note query-unfit">
                {parsed.state === "valid"
                  ? "The guided form cannot show this query: it stays as it is here."
                  : "Fix the query to go back to the guided form."}
              </p>
            )
          }
        />
      ) : (
        <>
          <QueryBuilder
            id={id}
            form={fields}
            onChange={(next) => {
              setFields(next);
              changed();
            }}
            sourcesMenu={sourcesMenu}
          />
          <div className="query-built">
            <div className="query-built-head">
              <span className="query-built-label">Query</span>
              <button
                type="button"
                className="link-button"
                onClick={() => {
                  setQuery(builtQuery);
                  switched.current = true;
                  setAdvanced(true);
                  changed();
                }}
              >
                Write an advanced query
              </button>
            </div>
            {built && <code className="query-built-code">{builtQuery}</code>}
            <QueryPreview
              id={`${id}-sentence`}
              parsed={built ? { state: "valid", expression: built } : { state: "empty" }}
              empty={
                fieldTerms(fields.none).length
                  ? "Also add words to look for: “None of these words” alone would catch everything else."
                  : "The query and what it will catch appear here as you fill in the fields."
              }
            />
          </div>
        </>
      )}
      {!isDescribed && !advanced && !expression && (
        <p className="alert-preview alert-preview-title" data-empty="true">
          Fill in a field to see what the alert would have caught.
        </p>
      )}
      {(isDescribed || !advanced || expression) && (
        <AlertPreview
          expression={expression}
          onDemand={isDescribed}
          terms={terms}
          logoOf={logoOf}
          feedItems={feedItems}
          onUnauthorized={onUnauthorized}
        />
      )}
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      <div className="form-actions af-actions">
        <button className="button primary" data-ready={!!expression || undefined} disabled={busy}>
          {!editing && <PlusIcon size={16} />}
          {busy ? (editing ? "Saving…" : "Creating…") : editing ? "Save" : "Create the alert"}
        </button>
        <button type="button" className="button quiet" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}
