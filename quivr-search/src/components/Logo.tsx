import { FeatherFillIcon } from "./RailIcons";

/**
 * Brand lockup: accented badge + product name.
 * “Quivr” carries the brand, “Search” describes the tool.
 */
export function Brand() {
  return (
    <>
      <span className="brand-badge">
        <FeatherFillIcon className="brand-badge-icon" />
      </span>
      <span className="brand-text">
        Quivr <span>Search</span>
      </span>
    </>
  );
}
