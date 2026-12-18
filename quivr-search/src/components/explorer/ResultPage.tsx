import type { ReactNode, Ref } from "react";
import { Image as ImageIcon, Waveform } from "@phosphor-icons/react";
import { countLabel } from "../../lib/explore";
import { PhotoSkeleton } from "../images/PhotoGrid";
import { EmptyState, Notice } from "../ui";
import { WireSkeleton } from "./WireList";
import type { useExplorerResults } from "./useExplorerResults";

const labels = {
  text: { error: "The documents cannot be shown.", more: "Show more documents", unit: "document" },
  image: { error: "The images cannot be shown.", more: "Show more images", unit: "image" },
  audio: { error: "The recordings cannot be shown.", more: "Show more recordings", unit: "recording" },
};
type PageMode = keyof typeof labels | "similar";

function emptyMessage(mode: PageMode, filtered: boolean, imagesAbove: boolean): [title: string, detail: string] {
  if (mode === "similar") {
    return ["No similar images.", "Try another reference image, or include the other corpora."];
  }
  if (mode === "audio") {
    if (filtered) {
      return ["No passages match these criteria.", "Try other words, widen the period or remove a filter."];
    }
    return [
      "No recordings yet.",
      "Import an MP3, WAV, M4A, OGG, FLAC or WebM file from the Sources tab: its transcript makes it searchable, passage by passage.",
    ];
  }
  if (imagesAbove) return ["No texts match these criteria.", "The images found are available above."];
  if (filtered) {
    return [
      mode === "image" ? "No images match these criteria." : "No documents match these criteria.",
      "Widen the period or remove a filter to see more documents.",
    ];
  }
  if (mode === "image") {
    return ["No images yet.", "Import a JPEG, PNG or WebP image from the Sources tab, or connect an image folder."];
  }
  return ["No documents yet.", "This corpus’s documents will appear here as soon as they arrive."];
}

/** The view supplies the actions that can relax its current filters. */
export function EmptyResults({ mode, filtered, imagesAbove, children }: {
  mode: PageMode;
  filtered: boolean;
  imagesAbove: boolean;
  children: ReactNode;
}) {
  const [title, detail] = emptyMessage(mode, filtered, imagesAbove);
  const Icon = mode === "audio" ? Waveform : mode === "text" ? null : ImageIcon;
  return (
    <EmptyState className="empty-state" icon={Icon && <Icon size={26} aria-hidden="true" />} title={title} actions={children}>
      {detail}
    </EmptyState>
  );
}

/** Keep existing cards mounted during refresh. Only the first read replaces
 * them with a skeleton, and a later page can fail without losing the list. */
export function ResultPage({
  mode, results, shown, sentinel, clearImage, empty, children,
}: {
  mode: PageMode;
  results: ReturnType<typeof useExplorerResults>;
  shown: number;
  sentinel: Ref<HTMLDivElement>;
  clearImage: () => void;
  empty: ReactNode;
  children: ReactNode;
}) {
  const similar = mode === "similar";
  const gallery = similar || mode === "image";
  const label = labels[similar ? "image" : mode];
  const status = similar ? results.foundStatus : results.status;
  if (status === "error") {
    return (
      <Notice
        title={label.error}
        onRetry={results.retryList}
        actions={similar ? (
          <button type="button" className="button" onClick={clearImage}>
            Back to the gallery
          </button>
        ) : undefined}
      >
        {similar ? results.foundError : results.error}
      </Notice>
    );
  }
  if (!shown && (status === "loading" || (!similar && !results.pageCurrent))) {
    return gallery ? <PhotoSkeleton /> : <WireSkeleton />;
  }

  // A similar-image search has its own results and never uses a browse cursor.
  const { more, loadMore } = results;
  const next = !similar && results.pageCurrent && results.nextCursor ? (
    <div className="explorer-more" ref={sentinel}>
      {more === "error" ? (
        <>
          <p className="error-text" role="alert">
            The rest cannot be shown.
          </p>
          <button type="button" className="button" onClick={loadMore}>
            Try again
          </button>
        </>
      ) : (
        <button type="button" className="link-button" disabled={more === "loading"} onClick={loadMore}>
          {more === "loading" ? "Loading…" : label.more}
        </button>
      )}
    </div>
  ) : null;

  if (!shown && !next) return empty;
  // An older corpus can return a whole page of captions without any media.
  if (!shown && gallery) {
    return (
      <EmptyState icon={<ImageIcon size={26} aria-hidden="true" />} title="No images on this page." actions={next}>
        The next pages may contain images.
      </EmptyState>
    );
  }
  return (
    <div data-pending={status === "loading" || undefined} className="explorer-rows">
      {mode === "image" && results.page?.low_confidence && (
        <Notice tone="info" title="No exact match">
          Here are the closest images.
        </Notice>
      )}
      {children}
      {next || (!similar && shown > 0 && (
        <p className="explorer-end">
          {gallery ? "End of the gallery" : "End of the list"} · {countLabel(shown)} {label.unit}{shown === 1 ? "" : "s"}
        </p>
      ))}
    </div>
  );
}
