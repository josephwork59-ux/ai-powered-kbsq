import { useEffect, useRef, useState, type DragEvent } from "react";
import { ArrowRight, Check, FileText, FolderPlus, UploadSimple, Warning, X } from "@phosphor-icons/react";
import {
  DOCUMENT_ACCEPT,
  DOCUMENT_FORMATS_LABEL,
  documentFileProblem,
  documentFormatLabel,
  folderDepth,
  folderName,
  folderPathProblem,
  inferDocumentType,
  joinFolder,
  type Folder,
} from "../lib/documents";
import { createFolder, fetchFolders, uploadDocument } from "../lib/documentRequests";
import { randomKey } from "../lib/key";
import { APIError, fetchReceipt } from "../lib/search";
import { formatBytes } from "../lib/upload";
import { Dialog } from "./Dialog";
import "./UploadImage.css";
import "./audio/audio.css";
import "./UploadDocument.css";

// Extraction runs after the upload; a long document takes a moment.
const POLL_DEADLINE_MS = 120_000;
const MAX_FILES = 20;
const HOME_NAME = "My documents";
// The folder picked last, kept in this browser so a series of imports lands together.
const FOLDER_KEY = "quivr-app-upload-folder";

type State = "waiting" | "sending" | "processing" | "ready" | "blocked" | "failed";
interface Item {
  key: string;
  file: File;
  state: State;
  sent: number;
  error?: string;
  receiptId?: string;
  recordId?: string | null;
}

const rememberedFolder = () => {
  try {
    return localStorage.getItem(FOLDER_KEY) || "";
  } catch {
    return "";
  }
};
const rememberFolder = (corpus: string) => {
  try {
    localStorage.setItem(FOLDER_KEY, corpus);
  } catch {
    // Private browsing: the choice lasts for this dialog only.
  }
};

/**
 * Imports documents (PDF, DOCX, PPTX, XLSX) into My documents or one of its
 * folders. A folder is a corpus named after its path, created here on
 * demand. The facade checks each file's bytes match its format, runs the
 * engine's verified upload session and ingests the Blob; the pdf-text and
 * office-text normalizers then make its text searchable. Files go one at a
 * time, each followed by its receipt until it is searchable.
 */
export function UploadDocument({
  corpus: home,
  onClose,
  onOpen,
  onAdded,
  onUnauthorized,
}: {
  corpus: string;
  onClose: () => void;
  onOpen?: (record: string) => void;
  onAdded: (folder: string) => void;
  onUnauthorized?: () => void;
}) {
  const [items, setItems] = useState<Item[]>([]);
  const [folders, setFolders] = useState<Folder[]>([]);
  const [target, setTarget] = useState(home);
  const [naming, setNaming] = useState(false);
  const [folderInput, setFolderInput] = useState("");
  const [creating, setCreating] = useState(false);
  const [folderError, setFolderError] = useState("");
  const [dragging, setDragging] = useState(false);
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const folderField = useRef<HTMLInputElement>(null);
  const controller = useRef<AbortController | null>(null);
  const polls = useRef(new Map<string, AbortController>());

  useEffect(() => {
    const loading = new AbortController();
    fetchFolders(loading.signal)
      .then((list) => {
        setFolders(list.items);
        const kept = rememberedFolder();
        if (kept && list.items.some((folder) => folder.corpus_id === kept)) setTarget(kept);
      })
      .catch((err) => {
        if (loading.signal.aborted) return;
        if (err instanceof APIError && err.status === 401) return onUnauthorized?.();
        setFolderError("Folders could not be listed. Documents go to My documents.");
      });
    return () => {
      loading.abort();
      controller.current?.abort();
      for (const poll of polls.current.values()) poll.abort();
    };
  }, []);

  useEffect(() => {
    if (naming) folderField.current?.focus();
  }, [naming]);

  const patch = (key: string, change: Partial<Item>) =>
    setItems((list) => list.map((item) => (item.key === key ? { ...item, ...change } : item)));

  const targetPath = target === home ? "" : folders.find((folder) => folder.corpus_id === target)?.path || "";
  const targetLabel = targetPath ? `${HOME_NAME} / ${targetPath}` : HOME_NAME;
  const newPath = joinFolder(targetPath, folderInput);
  const waiting = items.filter((item) => item.state === "waiting");
  const finished = items.length > 0 && items.every((item) => !["waiting", "sending"].includes(item.state));

  function add(files: FileList | File[] | null | undefined) {
    if (!files || sending) return;
    const picked = Array.from(files);
    const room = MAX_FILES - items.filter((item) => item.state === "waiting").length;
    const refused: string[] = [];
    const next: Item[] = [];
    for (const file of picked.slice(0, Math.max(0, room))) {
      const problem = documentFileProblem(file);
      if (problem) refused.push(`${file.name}: ${problem}`);
      else next.push({ key: randomKey(), file, state: "waiting", sent: 0 });
    }
    if (picked.length > room) refused.push(`At most ${MAX_FILES} files at a time.`);
    setNotice(refused.join(" "));
    setItems((list) => [...list, ...next]);
    if (input.current) input.current.value = "";
  }

  async function makeFolder() {
    const problem = folderPathProblem(folderInput) || folderPathProblem(newPath);
    if (problem) {
      setFolderError(problem);
      return;
    }
    setCreating(true);
    setFolderError("");
    try {
      const made = await createFolder(newPath);
      setFolders((list) =>
        list.some((folder) => folder.corpus_id === made.corpus_id)
          ? list
          : [...list, made].sort((a, b) => a.path.localeCompare(b.path)),
      );
      setTarget(made.corpus_id);
      rememberFolder(made.corpus_id);
      setNaming(false);
      setFolderInput("");
    } catch (err) {
      if (err instanceof APIError && err.status === 401) return onUnauthorized?.();
      setFolderError(err instanceof Error ? err.message : "The folder could not be created.");
    } finally {
      setCreating(false);
    }
  }

  // The receipt of one file, until it is searchable and processed, or blocked.
  function follow(key: string, receiptId: string) {
    const polling = new AbortController();
    polls.current.set(key, polling);
    const deadline = Date.now() + POLL_DEADLINE_MS;
    const poll = async () => {
      try {
        const next = await fetchReceipt(receiptId, polling.signal);
        if (polling.signal.aborted) return;
        if (next.processing.state === "blocked") return patch(key, { state: "blocked" });
        if (next.availability?.searchable && next.processing.state === "idle") return patch(key, { state: "ready" });
        if (Date.now() > deadline) return;
        setTimeout(() => !polling.signal.aborted && void poll(), 1000);
      } catch (err) {
        if (polling.signal.aborted) return;
        if (err instanceof APIError && err.status === 401) return onUnauthorized?.();
      }
    };
    void poll();
  }

  async function submit() {
    if (sending || !waiting.length) return;
    setSending(true);
    setNotice("");
    const current = new AbortController();
    controller.current = current;
    rememberFolder(target);
    let added = false;
    try {
      for (const item of waiting) {
        if (current.signal.aborted) return;
        patch(item.key, { state: "sending", sent: 0, error: undefined });
        try {
          const result = await uploadDocument(item.file, {
            corpusId: target,
            idempotencyKey: item.key,
            signal: current.signal,
            onProgress: (sent) => patch(item.key, { sent }),
          });
          if (current.signal.aborted) return;
          added = true;
          patch(item.key, { state: "processing", sent: 1, receiptId: result.receipt.receipt_id, recordId: result.record_id });
          if (result.receipt.receipt_id) follow(item.key, result.receipt.receipt_id);
        } catch (err) {
          if (current.signal.aborted) return;
          if (err instanceof APIError && err.status === 401) return onUnauthorized?.();
          patch(item.key, { state: "failed", error: err instanceof Error ? err.message : "Sending failed." });
        }
      }
    } finally {
      if (controller.current === current) controller.current = null;
      setSending(false);
      if (added) onAdded(target);
    }
  }

  const dragOver = (event: DragEvent) => {
    event.preventDefault();
    event.stopPropagation();
    if (!sending) setDragging(true);
  };

  const single = items.length === 1 ? items[0] : null;

  return (
    <Dialog title="Import documents" closeLabel="Close document import" onClose={onClose}>
      <div className="add-content upload-documents">
        <div className={`modal-icon ${finished && items.every((item) => item.state === "ready") ? "success" : ""}`}>
          <FileText size={24} aria-hidden="true" />
        </div>
        <h2>Your own documents, searchable.</h2>
        <p className="muted">
          Import {DOCUMENT_FORMATS_LABEL} files (25 MB each). They are checked, saved and read: every slide, sheet and
          section becomes searchable. They stay in your Quivr.
        </p>

        <div className="folder-picker">
          <label className="field-label" htmlFor="upload-folder">
            Save to
          </label>
          <div className="folder-row">
            <select
              id="upload-folder"
              value={target}
              disabled={sending}
              onChange={(event) => {
                setTarget(event.target.value);
                setFolderError("");
              }}
            >
              <option value={home}>{HOME_NAME}</option>
              {folders.map((folder) => (
                <option key={folder.corpus_id} value={folder.corpus_id}>
                  {`${" ".repeat(folderDepth(folder.path))}${folderName(folder.path)}`}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="button"
              disabled={sending || naming}
              onClick={() => {
                setNaming(true);
                setFolderError("");
              }}
            >
              <FolderPlus size={17} aria-hidden="true" />
              New subfolder
            </button>
          </div>
          {naming && (
            <form
              className="folder-new"
              onSubmit={(event) => {
                event.preventDefault();
                void makeFolder();
              }}
            >
              <label className="visually-hidden" htmlFor="upload-folder-name">
                New subfolder name
              </label>
              <input
                id="upload-folder-name"
                ref={folderField}
                type="text"
                value={folderInput}
                maxLength={330}
                placeholder="Name, or a path such as Finance/2026"
                disabled={creating}
                onChange={(event) => {
                  setFolderInput(event.target.value);
                  setFolderError("");
                }}
                onKeyDown={(event) => {
                  if (event.key === "Escape") {
                    event.stopPropagation();
                    setNaming(false);
                    setFolderInput("");
                  }
                }}
              />
              <button type="submit" className="button primary" disabled={creating || !folderInput.trim()}>
                {creating ? "Creating…" : "Create"}
              </button>
              <button
                type="button"
                className="button upload-icon-button"
                aria-label="Cancel the new subfolder"
                onClick={() => {
                  setNaming(false);
                  setFolderInput("");
                  setFolderError("");
                }}
              >
                <X size={16} aria-hidden="true" />
              </button>
              {folderInput.trim() && (
                <p className="folder-preview muted">
                  Creates {HOME_NAME} / {newPath}
                </p>
              )}
            </form>
          )}
          {folderError && (
            <p className="error-text" role="alert">
              {folderError}
            </p>
          )}
        </div>

        <input
          ref={input}
          type="file"
          multiple
          accept={DOCUMENT_ACCEPT}
          aria-label="Choose documents"
          className="visually-hidden"
          disabled={sending}
          onChange={(event) => add(event.target.files)}
        />
        <div
          className="upload-dropzone"
          data-dragging={dragging || undefined}
          data-disabled={sending || undefined}
          data-compact={items.length > 0 || undefined}
          onDragEnter={dragOver}
          onDragOver={dragOver}
          onDragLeave={(event) => {
            event.preventDefault();
            if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false);
          }}
          onDrop={(event) => {
            event.preventDefault();
            event.stopPropagation();
            setDragging(false);
            add(event.dataTransfer.files);
          }}
          onClick={() => !sending && input.current?.click()}
        >
          <UploadSimple size={items.length ? 18 : 24} aria-hidden="true" />
          <span className="upload-dropzone-title">
            {items.length ? "Add more files" : "Drop documents here or browse your files"}
          </span>
          {!items.length && (
            <>
              <span className="upload-dropzone-hint">{DOCUMENT_FORMATS_LABEL} · 25 MB each · up to {MAX_FILES} at a time</span>
              <button
                type="button"
                className="button"
                data-autofocus
                onClick={(event) => {
                  event.stopPropagation();
                  input.current?.click();
                }}
              >
                Choose files
              </button>
            </>
          )}
        </div>
        {notice && (
          <p className="error-text" role="alert">
            {notice}
          </p>
        )}

        {items.length > 0 && (
          <ul className="upload-list" aria-live="polite">
            {items.map((item) => (
              <li key={item.key} data-state={item.state}>
                <span className="upload-list-icon" aria-hidden="true">
                  {item.state === "ready" ? <Check size={18} /> : item.state === "failed" || item.state === "blocked" ? <Warning size={18} /> : <FileText size={18} />}
                </span>
                <span className="upload-preview-meta">
                  <span className="upload-preview-name">{item.file.name}</span>
                  <span className="upload-preview-info">
                    {item.error ||
                      `${documentFormatLabel(inferDocumentType(item.file))} · ${formatBytes(item.file.size)} · ${stateLabel(item)}`}
                  </span>
                  {item.state === "sending" && (
                    <span
                      className="upload-audio-bar"
                      role="progressbar"
                      aria-label={`Uploading ${item.file.name}`}
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={item.sent >= 1 ? undefined : Math.round(item.sent * 100)}
                      data-indeterminate={item.sent >= 1 || undefined}
                    >
                      <span style={{ width: `${Math.round(item.sent * 100)}%` }} />
                    </span>
                  )}
                </span>
                {item.state === "waiting" && !sending && (
                  <button
                    type="button"
                    className="button upload-icon-button"
                    aria-label={`Remove ${item.file.name}`}
                    onClick={() => setItems((list) => list.filter((other) => other.key !== item.key))}
                  >
                    <X size={16} aria-hidden="true" />
                  </button>
                )}
                {item.state === "failed" && !sending && (
                  <button type="button" className="button" onClick={() => patch(item.key, { state: "waiting", error: undefined })}>
                    Retry
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}

        <div className="modal-actions">
          <button className="button" type="button" onClick={onClose}>
            {finished ? "Done" : "Close"}
          </button>
          {single?.recordId && onOpen && single.state !== "waiting" && single.state !== "failed" ? (
            <button type="button" className="button primary" onClick={() => onOpen(single.recordId!)}>
              Read the document <ArrowRight size={17} aria-hidden="true" />
            </button>
          ) : (
            <button className="button primary" type="button" disabled={sending || !waiting.length} onClick={() => void submit()}>
              <UploadSimple size={17} aria-hidden="true" />
              {sending
                ? "Sending…"
                : waiting.length > 1
                  ? `Import ${waiting.length} files into ${targetLabel}`
                  : `Import into ${targetLabel}`}
            </button>
          )}
        </div>
      </div>
    </Dialog>
  );
}

function stateLabel(item: Item) {
  switch (item.state) {
    case "waiting":
      return "ready to send";
    case "sending":
      return item.sent >= 1 ? "checking and saving…" : `sending… ${Math.round(item.sent * 100)}%`;
    case "processing":
      return "reading the text…";
    case "ready":
      return "searchable";
    case "blocked":
      return "saved, but its text cannot be read for search";
    default:
      return "";
  }
}
