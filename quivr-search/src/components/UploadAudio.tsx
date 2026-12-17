import { useEffect, useRef, useState, type DragEvent } from "react";
import { ArrowRight, Check, FileAudio, UploadSimple } from "@phosphor-icons/react";
import {
  AUDIO_ACCEPT,
  AUDIO_FORMATS_LABEL,
  AudioUploadError,
  audioFileProblem,
  formatLabel,
  inferAudioType,
  uploadAudio,
} from "../lib/audio";
import { randomKey } from "../lib/key";
import { APIError, fetchReceipt } from "../lib/search";
import { formatBytes } from "../lib/upload";
import type { Receipt } from "../types";
import { Dialog } from "./Dialog";
import "./UploadImage.css";
import "./audio/audio.css";

// Transcription runs after the upload: a long recording takes a while.
const POLL_DEADLINE_MS = 180_000;

/**
 * Imports an audio file into the home corpus (THE-32683). The facade checks
 * the file's bytes match its format, runs the engine's verified upload
 * session and ingests the Blob; the audio-transcribe normalizer then makes
 * its transcript searchable. The dialog shows the bytes sent, then follows
 * the receipt until the recording is searchable.
 */
export function UploadAudio({
  corpus,
  onClose,
  onOpen,
  onAdded,
  onUnauthorized,
}: {
  corpus: string;
  onClose: () => void;
  onOpen?: (record: string) => void;
  onAdded: () => void;
  onUnauthorized?: () => void;
}) {
  const [file, setFile] = useState<File | null>(null);
  const [dragging, setDragging] = useState(false);
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState(0);
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [error, setError] = useState("");
  const [pollAttempt, setPollAttempt] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const uploadKey = useRef(randomKey());
  const controller = useRef<AbortController | null>(null);

  useEffect(() => () => controller.current?.abort(), []);

  const ready = receipt?.availability?.searchable === true;
  const blocked = receipt?.processing?.state === "blocked";
  const transcribing = !!receipt && !ready && !blocked;

  // The receipt, until the recording is searchable and processed, or blocked.
  useEffect(() => {
    const id = receipt?.receipt_id;
    if (!id || blocked || (ready && receipt?.processing?.state === "idle")) return;
    const polling = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const deadline = Date.now() + POLL_DEADLINE_MS;
    let notified = ready;
    const poll = async () => {
      try {
        const next = await fetchReceipt(id, polling.signal);
        if (polling.signal.aborted) return;
        setReceipt(next);
        if (next.availability?.searchable && !notified) {
          notified = true;
          onAdded();
        }
        if (next.processing.state === "blocked" || (next.availability?.searchable && next.processing.state === "idle")) return;
        if (Date.now() > deadline) {
          setError("Your file is saved. Transcription continues; you can check its status again.");
          return;
        }
        timer = setTimeout(poll, 1000);
      } catch (err) {
        if (polling.signal.aborted) return;
        if (err instanceof APIError && err.status === 401) return onUnauthorized?.();
        setError(err instanceof Error ? err.message : "Could not check this import.");
      }
    };
    void poll();
    return () => {
      polling.abort();
      clearTimeout(timer);
    };
    // The poll owns the successive receipt snapshots until completion or an explicit retry.
  }, [receipt?.receipt_id, pollAttempt]);

  function clear() {
    uploadKey.current = randomKey();
    setFile(null);
    setError("");
    setSent(0);
    if (input.current) input.current.value = "";
  }

  function pick(candidate: File | null | undefined) {
    if (!candidate || sending) return;
    const problem = audioFileProblem(candidate);
    if (problem) {
      clear();
      setError(problem);
      return;
    }
    uploadKey.current = randomKey();
    setError("");
    setSent(0);
    setFile(candidate);
  }

  const dragOver = (event: DragEvent) => {
    event.preventDefault();
    event.stopPropagation();
    if (!sending) setDragging(true);
  };

  async function submit() {
    if (sending || !file) return;
    setSending(true);
    setError("");
    setSent(0);
    const current = new AbortController();
    controller.current = current;
    try {
      const result = await uploadAudio(file, {
        corpusId: corpus,
        idempotencyKey: uploadKey.current,
        signal: current.signal,
        onProgress: setSent,
      });
      if (current.signal.aborted) return;
      setReceipt(result.receipt);
      onAdded();
    } catch (err) {
      if (current.signal.aborted) return;
      if (err instanceof AudioUploadError && err.status === 401) return onUnauthorized?.();
      setError(err instanceof Error ? err.message : "Sending failed. Try again with this file.");
    } finally {
      if (controller.current === current) controller.current = null;
      setSending(false);
    }
  }

  const percent = Math.round(sent * 100);
  // Every byte sent, the facade still verifies the upload before it answers.
  const verifying = sending && sent >= 1;
  const fileFacts = file ? `${formatLabel(inferAudioType(file))} · ${formatBytes(file.size)}` : "";

  return (
    <Dialog title="Import an audio file" closeLabel="Close audio import" onClose={onClose}>
      <div className="add-content">
        {!receipt ? (
          <>
            <div className="modal-icon">
              <FileAudio size={24} aria-hidden="true" />
            </div>
            <h2>Your recordings, searchable word by word.</h2>
            <p className="muted">
              Import a file {AUDIO_FORMATS_LABEL} (25 MB max). It will be checked, saved and transcribed: each passage becomes searchable and plays from the exact moment it is spoken.
            </p>
            <form
              onSubmit={(event) => {
                event.preventDefault();
                void submit();
              }}
            >
              <input
                ref={input}
                type="file"
                accept={AUDIO_ACCEPT}
                aria-label="Choose an audio file"
                className="visually-hidden"
                disabled={sending}
                onChange={(event) => pick(event.target.files?.[0])}
              />
              {!file ? (
                <div
                  className="upload-dropzone"
                  data-dragging={dragging || undefined}
                  data-disabled={sending || undefined}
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
                    pick(event.dataTransfer.files?.[0]);
                  }}
                  onClick={() => !sending && input.current?.click()}
                >
                  <UploadSimple size={24} aria-hidden="true" />
                  <span className="upload-dropzone-title">Drop an audio file here or browse your files</span>
                  <span className="upload-dropzone-hint">{AUDIO_FORMATS_LABEL} · 25 MB maximum</span>
                  <button
                    type="button"
                    className="button"
                    data-autofocus
                    onClick={(event) => {
                      event.stopPropagation();
                      input.current?.click();
                    }}
                  >
                    Choose a file
                  </button>
                </div>
              ) : (
                <div className="upload-preview">
                  <span className="upload-audio-icon" aria-hidden="true">
                    <FileAudio size={30} />
                  </span>
                  <div className="upload-preview-meta">
                    <span className="upload-preview-name">{file.name}</span>
                    <span className="upload-preview-info">{fileFacts}</span>
                  </div>
                  <button type="button" className="button" disabled={sending} onClick={clear}>
                    Change
                  </button>
                </div>
              )}
              {sending && (
                <div className="upload-audio-progress">
                  <div
                    className="upload-audio-bar"
                    role="progressbar"
                    aria-label="Uploading the audio file"
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={verifying ? undefined : percent}
                    aria-valuetext={verifying ? "Checking" : `${percent}%`}
                    data-indeterminate={verifying || undefined}
                  >
                    <span style={{ width: verifying ? "100%" : `${percent}%` }} />
                  </div>
                  <p className="upload-progress" role="status" aria-live="polite">
                    {verifying ? "Checking and saving the file…" : `Uploading the file… ${percent}%`}
                  </p>
                </div>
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
                <button className="button primary" type="submit" disabled={sending || !file}>
                  <UploadSimple size={17} aria-hidden="true" />
                  {sending ? "Sending…" : "Import into My documents"}
                </button>
              </div>
            </form>
          </>
        ) : (
          <>
            <div className={`modal-icon ${ready ? "success" : ""}`}>
              <Check size={25} aria-hidden="true" />
            </div>
            <h2>{ready ? "Your recording is ready." : blocked ? "Your file is kept." : "File received."}</h2>
            <p className="muted">
              {ready
                ? "Its transcript is searchable: a passage you find plays from the moment it is spoken."
                : blocked
                  ? "This file cannot be transcribed for search."
                  : "You can close this window. Transcription continues in the background."}
            </p>
            {file && (
              <div className="upload-preview">
                <span className="upload-audio-icon" aria-hidden="true">
                  <FileAudio size={30} />
                </span>
                <div className="upload-preview-meta">
                  <span className="upload-preview-name">{file.name}</span>
                  <span className="upload-preview-info">{fileFacts}</span>
                </div>
              </div>
            )}
            <ol className="ingestion-steps" aria-live="polite">
              <li data-done="true">
                <Check size={16} aria-hidden="true" />
                <span>File checked and saved</span>
              </li>
              <li data-done={ready}>
                <span className="step-indicator">{ready ? <Check size={16} aria-hidden="true" /> : "2"}</span>
                <span>{ready ? "Transcribed and available for search" : blocked ? "Transcription blocked" : "Transcribing…"}</span>
              </li>
            </ol>
            {transcribing && !error && <div className="upload-audio-bar" data-indeterminate aria-hidden="true"><span /></div>}
            {error && (
              <div className="notice" role="alert">
                <p>{error}</p>
                <button
                  type="button"
                  className="button"
                  onClick={() => {
                    setError("");
                    setPollAttempt((n) => n + 1);
                  }}
                >
                  Check again
                </button>
              </div>
            )}
            <div className="modal-actions">
              <button
                type="button"
                className="button"
                onClick={() => {
                  setReceipt(null);
                  clear();
                }}
              >
                Import another file
              </button>
              {receipt.record_id && onOpen ? (
                <button type="button" className="button primary" onClick={() => onOpen(receipt.record_id!)}>
                  Read the document <ArrowRight size={17} aria-hidden="true" />
                </button>
              ) : (
                <button type="button" className="button primary" onClick={onClose}>
                  Close
                </button>
              )}
            </div>
          </>
        )}
      </div>
    </Dialog>
  );
}
