import { useEffect, useRef, useState } from "react";
import { Check, FileText, Plus, ArrowRight } from "@phosphor-icons/react";
import { addText, fetchReceipt } from "../lib/search";
import { randomKey } from "../lib/key";
import { Dialog } from "./Dialog";
import type { Receipt } from "../types";
const STORAGE = "quivr-demo-draft.v1";
export const DRAFT_SAVE_MS = 300;
export const RECEIPT_POLL_MS = 700;
type Draft = { text: string; key: string; receipt?: Receipt };
type Visibility = {
  readonly visibilityState: DocumentVisibilityState;
  addEventListener(type: "visibilitychange", listener: () => void): void;
  removeEventListener(type: "visibilitychange", listener: () => void): void;
};

/**
 * UTF-8 byte length with no allocation, matching TextEncoder exactly: a valid
 * surrogate pair is one 4-byte code point and a lone surrogate becomes U+FFFD
 * (3 bytes).
 */
export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/** Coalesces rapid draft snapshots into one write, with a synchronous flush. */
export function createDraftWriter<T>(
  persist: (value: T) => void,
  delay = DRAFT_SAVE_MS,
) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let pending: { value: T } | null = null;
  const flush = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (pending === null) return;
    const value = pending.value;
    pending = null;
    persist(value);
  };
  const write = (value: T) => {
    pending = { value };
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(flush, delay);
  };
  return { write, flush };
}

/**
 * Polls while the page is visible, then waits `delay` after each answer so slow
 * requests never overlap. A hidden tab holds its timer; showing it polls once
 * and resumes. Works without a document and tears down timer and listener.
 */
export function pollWhileVisible(
  refresh: () => void | Promise<void>,
  delay: number,
  source: Visibility | null = typeof document === "undefined" ? null : document,
) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  let running = false;
  function clear() {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  }
  function schedule(ms: number) {
    if (stopped) return;
    clear();
    timer = setTimeout(run, ms);
  }
  function run() {
    timer = null;
    if (stopped || running) return;
    if (source?.visibilityState === "hidden") return;
    running = true;
    Promise.resolve()
      .then(refresh)
      .catch(() => {})
      .finally(() => {
        running = false;
        schedule(delay);
      });
  }
  function onVisibility() {
    if (stopped) return;
    if (source?.visibilityState === "hidden") clear();
    else schedule(0);
  }
  if (source) source.addEventListener("visibilitychange", onVisibility);
  if (source?.visibilityState !== "hidden") schedule(0);
  return () => {
    stopped = true;
    clear();
    source?.removeEventListener("visibilitychange", onVisibility);
  };
}

function fresh(): Draft {
  return { text: "", key: randomKey() };
}
function readDraft(storage: string): Draft {
  try {
    const d = JSON.parse(sessionStorage.getItem(storage) || "null");
    return d && typeof d.text === "string" && typeof d.key === "string"
      ? d
      : fresh();
  } catch {
    return fresh();
  }
}
export function AddText({
  corpus,
  onClose,
  onOpen,
  onAdded,
}: {
  corpus: string;
  onClose: () => void;
  onOpen: (record: string, version: string) => void;
  onAdded: () => void;
}) {
  const storage = `${STORAGE}:${corpus}`;
  const [draft, setDraft] = useState<Draft>(() => readDraft(storage));
  const [sending, setSending] = useState(false);
  const sendingRef = useRef(false);
  const [error, setError] = useState("");
  const [pollAttempt, setPollAttempt] = useState(0);
  const [storageUnavailable, setStorageUnavailable] = useState(false);
  const mountedRef = useRef(true);
  const storageRef = useRef(storage);
  storageRef.current = storage;
  const writerRef = useRef<ReturnType<typeof createDraftWriter<Draft>> | null>(
    null,
  );
  if (writerRef.current === null) {
    writerRef.current = createDraftWriter<Draft>((next) => {
      try {
        sessionStorage.setItem(storageRef.current, JSON.stringify(next));
      } catch {
        if (mountedRef.current) setStorageUnavailable(true);
      }
    });
  }
  const save = (next: Draft) => {
    setDraft(next);
    writerRef.current!.write(next);
  };
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      writerRef.current?.flush();
    };
  }, []);
  useEffect(() => {
    if (typeof window === "undefined") return;
    const flush = () => writerRef.current?.flush();
    window.addEventListener("pagehide", flush);
    return () => window.removeEventListener("pagehide", flush);
  }, []);
  const bytes = utf8ByteLength(draft.text);
  const ready = draft.receipt?.availability?.searchable === true;
  const blocked = draft.receipt?.processing.state === "blocked";
  const semanticPending =
    ready && !blocked && draft.receipt?.processing.state !== "idle";
  useEffect(() => {
    const id = draft.receipt?.receipt_id;
    if (!id || blocked || (ready && !semanticPending)) return;
    const controller = new AbortController();
    const deadline = Date.now() + 90000;
    let notified = ready;
    let stop: (() => void) | null = null;
    const poll = async () => {
      try {
        const receipt = await fetchReceipt(id, controller.signal);
        if (controller.signal.aborted) return;
        const next = { ...draft, receipt };
        save(next);
        if (receipt.availability?.searchable && !notified) {
          notified = true;
          onAdded();
        }
        if (
          receipt.processing.state === "blocked" ||
          (receipt.availability?.searchable &&
            receipt.processing.state === "idle")
        ) {
          stop?.();
          return;
        }
        if (Date.now() > deadline) {
          setError(
            "Your text is saved. Processing continues; you can check its status again.",
          );
          stop?.();
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          setError(
            error instanceof Error
              ? error.message
              : "Could not check this addition.",
          );
          stop?.();
        }
      }
    };
    stop = pollWhileVisible(poll, RECEIPT_POLL_MS);
    return () => {
      stop?.();
      controller.abort();
    };
    // Poll owns the successive receipt snapshots until completion or explicit retry.
  }, [draft.receipt?.receipt_id, pollAttempt]);
  async function submit() {
    if (sendingRef.current || !draft.text.trim() || bytes > 262144) return;
    sendingRef.current = true;
    setSending(true);
    setError("");
    save(draft);
    writerRef.current?.flush();
    try {
      const receipt = await addText(draft.text, draft.key, corpus);
      save({ ...draft, receipt });
      writerRef.current?.flush();
      onAdded();
    } catch (error) {
      setError(
        error instanceof Error
          ? error.message
          : "Sending failed. Try again with the same text.",
      );
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  }
  return (
    <Dialog title="Add text" onClose={onClose}>
      <div className="add-content">
        {storageUnavailable && (
          <p className="muted" role="status">
            Your browser will not keep this draft after a reload. You can still add it.
          </p>
        )}
        {!draft.receipt ? (
          <>
            <div className="modal-icon">
              <FileText size={24} aria-hidden="true" />
            </div>
            <h2>Your texts, ready to search.</h2>
            <p className="muted">
              Paste a note, an article or a few paragraphs. Then find them again in your own words.
            </p>
            <form
              onSubmit={(event) => {
                event.preventDefault();
                void submit();
              }}
            >
              <label className="field-label" htmlFor="source-text">
                Your text
              </label>
              <textarea
                id="source-text"
                value={draft.text}
                onChange={(event) => {
                  save({ text: event.target.value, key: randomKey() });
                  setError("");
                }}
                disabled={sending}
                autoFocus
                placeholder="Paste your text here…"
                aria-describedby="text-help"
              />
              <div className="field-help" id="text-help">
                <span>Plain text · kept exactly as is</span>
                <span className={bytes > 262144 ? "error-text" : ""}>
                  {Math.ceil(bytes / 1024)} / 256 KB
                </span>
              </div>
              {bytes > 262144 && (
                <p className="error-text" role="alert">
                  This text is too long. Keep it to 256 KB at most.
                </p>
              )}
              {error && (
                <p className="error-text" role="alert">
                  {error}
                </p>
              )}
              <div className="modal-actions">
                <button className="button" type="button" onClick={onClose}>
                  Close
                </button>
                <button
                  className="button primary"
                  type="submit"
                  disabled={sending || !draft.text.trim() || bytes > 262144}
                >
                  <Plus size={17} aria-hidden="true" />
                  {sending ? "Sending…" : "Add to My documents"}
                </button>
              </div>
            </form>
          </>
        ) : (
          <>
            <div className={`modal-icon ${ready ? "success" : ""}`}>
              <Check size={25} aria-hidden="true" />
            </div>
            <h2>
              {ready
                ? "Your text is ready."
                : blocked
                  ? "Your text is kept."
                  : "Text received."}
            </h2>
            <p className="muted">
              {ready
                ? "It is now part of your search space."
                : blocked
                  ? "This content cannot be made available for search."
                  : "You can close this window. We are preparing your text for search."}
            </p>
            <ol className="ingestion-steps" aria-live="polite">
              <li data-done="true">
                <Check size={16} aria-hidden="true" />
                <span>Text saved</span>
              </li>
              <li data-done={ready}>
                <span className="step-indicator">
                  {ready ? <Check size={16} aria-hidden="true" /> : "2"}
                </span>
                <span>
                  {ready
                    ? "Available for search"
                    : blocked
                      ? "Processing blocked"
                      : "Preparing search…"}
                </span>
              </li>
              {ready && blocked && (
                <li className="muted">
                  Keyword search is still available. Search by meaning could not be prepared.
                </li>
              )}
              {semanticPending && (
                <li className="muted">
                  Keyword search is ready. Search by meaning is still being prepared.
                </li>
              )}
            </ol>
            {error && (
              <div className="notice" role="alert">
                <p>{error}</p>
                <button
                  className="button"
                  onClick={() => {
                    setError("");
                    setPollAttempt((value) => value + 1);
                  }}
                >
                  Check again
                </button>
              </div>
            )}
            <div className="modal-actions">
              <button
                className="button"
                onClick={() => {
                  save(fresh());
                  setError("");
                }}
              >
                Add another text
              </button>
              {draft.receipt.record_id && draft.receipt.version_id && (
                <button
                  className="button primary"
                  onClick={() =>
                    onOpen(
                      draft.receipt!.record_id!,
                      draft.receipt!.version_id!,
                    )
                  }
                >
                  Read the document <ArrowRight size={17} aria-hidden="true" />
                </button>
              )}
            </div>
          </>
        )}
      </div>
    </Dialog>
  );
}
