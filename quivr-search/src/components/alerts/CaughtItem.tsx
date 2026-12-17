import { memo, useId } from "react";
import {
  score,
  sourceLabel,
  whereFound,
  type CaughtArticle,
} from "../../lib/alerts";
import { shortTime } from "../../lib/format";
import { SourceLogo } from "../feed/SourceLogo";

const FIELDS: Record<string, string> = { source: "source", author: "author" };

/** What a described alert's score means, in words. */
const verdict = (value: number) =>
  value >= 0.85
    ? { label: "Very relevant", text: "Quivr read the whole article: it is squarely about your topic." }
    : value >= 0.7
      ? { label: "Relevant", text: "Quivr read the whole article: it does cover your topic." }
      : { label: "Somewhat relevant", text: "Quivr read the whole article: it touches on your topic." };

/**
 * One article an alert caught, on one line like the feed: unread dot, the
 * source's logo, the title, then the source, when it arrived and why it
 * matched (words, or a score).
 */
export const CaughtItem = memo(function CaughtItem({
  article,
  fresh,
  unread,
  open,
  arrived,
  connectorId,
  now,
  onOpen,
}: {
  article: CaughtArticle;
  fresh: boolean;
  unread: boolean;
  /** Shown in the reader right now. */
  open: boolean;
  /** When the feed saw it arrive, when it is still in the feed. */
  arrived?: string;
  connectorId?: string;
  now: number;
  /** Called with the article's record and version; kept stable so the memoized row skips re-rendering. */
  onOpen: (record: string, version: string) => void;
}) {
  const tip = useId();
  const title = article.title || (article.available ? "Untitled" : "Withdrawn article");
  const judged = article.score !== null ? verdict(article.score) : null;
  return (
    <li
      className="caught"
      data-record={article.record_id}
      data-fresh={fresh || undefined}
      data-unread={unread || undefined}
      data-open={open || undefined}
      data-scored={article.score !== null || undefined}
    >
      {unread && (
        <span className="caught-unread">
          <span className="visually-hidden">Unread</span>
        </span>
      )}
      <SourceLogo namespace={article.source} connectorId={connectorId} size="small" />
      <div className="caught-body">
        {article.available ? (
          <button type="button" className="caught-title" title={title} aria-current={open || undefined} onClick={() => onOpen(article.record_id, article.version_id)}>
            {title}
          </button>
        ) : (
          <span className="caught-title" data-unavailable="true">
            {title}
          </span>
        )}
        <div className="caught-meta">
          <span className="caught-source">{sourceLabel(article.source)}</span>
          {arrived && <span>{shortTime(arrived, now)}</span>}
          {fresh && <span className="new-badge">New</span>}
          {article.score === null && (
            <ul className="caught-why" aria-label="Words found">
              {article.terms.map((t) => (
                <li key={t.term}>
                  <span className="keyword">{t.term}</span>
                  {t.parts.length > 0 && <> in {whereFound(t.parts)}</>}
                </li>
              ))}
              {article.fields.map((f) => (
                <li key={f.field}>
                  <span className="keyword keyword-field">
                    {FIELDS[f.field] || f.field} = {String(f.value)}
                  </span>
                </li>
              ))}
              {article.terms.length === 0 && article.fields.length === 0 && <li>none of the excluded words</li>}
            </ul>
          )}
        </div>
      </div>
      {article.score !== null && judged && (
        <span className="score-wrap">
          <span className="caught-score" data-testid="caught-score" tabIndex={0} aria-describedby={tip}>
            <span className="visually-hidden">Score </span>
            {score(article.score)}
          </span>
          <span className="score-tip" role="tooltip" id={tip}>
            <b>{judged.label}</b>
            {judged.text}
            {article.threshold !== null && (
              <span className="score-tip-note">The alert keeps everything above {score(article.threshold)}.</span>
            )}
          </span>
        </span>
      )}
    </li>
  );
});
