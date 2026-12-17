import { Info } from "@phosphor-icons/react";

/**
 * What a described alert does with the articles: a classifier outside Quivr
 * reads them once they are enriched, so a catch can take a minute.
 */
export function DescribedNote({ id }: { id?: string }) {
  return (
    <p id={id} className="described-note">
      <Info size={16} aria-hidden="true" />
      <span>
        Jev, a classifier by TypeSafe, reads the title and text of each new article and judges whether it matches the description, even when worded differently or in another language.{" "}
        <strong>The text of articles is sent to this external service.</strong>{" "}
        An article can take a minute to appear.
      </span>
    </p>
  );
}
