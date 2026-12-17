import { useEffect, useRef, useState, type DragEvent } from "react";
import {
  ArrowRight,
  Check,
  Image as ImageIcon,
  UploadSimple,
} from "@phosphor-icons/react";
import { APIError, fetchReceipt } from "../lib/search";
import { randomKey } from "../lib/key";
import {
  MAX_IMAGE_BYTES,
  formatBytes,
  inferImageType,
  uploadImage,
} from "../lib/upload";
import { Dialog } from "./Dialog";
import type { Receipt } from "../types";
import "./UploadImage.css";

const ACCEPT = ".jpg,.jpeg,.png,.webp,image/jpeg,image/png,image/webp";

export function UploadImage({
  corpus,
  onClose,
  onOpen,
  onAdded,
  onUnauthorized,
}: {
  corpus: string;
  onClose: () => void;
  onOpen?: (record: string, version: string) => void;
  onAdded: () => void;
  onUnauthorized?: () => void;
}) {
  const [file, setFile] = useState<File | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string>("");
  const [dragging, setDragging] = useState(false);
  const [sending, setSending] = useState(false);
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [error, setError] = useState("");
  const [pollAttempt, setPollAttempt] = useState(0);

  const inputRef = useRef<HTMLInputElement>(null);
  const uploadKeyRef = useRef<string>(randomKey());
  const sendingRef = useRef(false);
  const uploadControllerRef = useRef<AbortController | null>(null);
  const readerRef = useRef<FileReader | null>(null);

  useEffect(() => {
    return () => {
      uploadControllerRef.current?.abort();
      readerRef.current?.abort();
    };
  }, []);

  const ready = receipt?.availability?.searchable === true;
  const blocked = receipt?.processing?.state === "blocked";
  const semanticPending =
    ready && !blocked && receipt?.processing?.state !== "idle";

  useEffect(() => {
    const id = receipt?.receipt_id;
    if (!id || blocked || (ready && !semanticPending)) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const deadline = Date.now() + 90000;
    let notified = ready;
    const poll = async () => {
      try {
        const next = await fetchReceipt(id, controller.signal);
        if (controller.signal.aborted) return;
        setReceipt(next);
        if (next.availability?.searchable && !notified) {
          notified = true;
          onAdded();
        }
        if (
          next.processing.state === "blocked" ||
          (next.availability?.searchable && next.processing.state === "idle")
        )
          return;
        if (Date.now() > deadline) {
          setError(
            "Your image is saved. Processing continues; you can check its status again.",
          );
          return;
        }
        timer = setTimeout(poll, 700);
      } catch (err) {
        if (controller.signal.aborted) return;
        if (err instanceof APIError && err.status === 401) {
          onUnauthorized?.();
          return;
        }
        setError(
          err instanceof Error
            ? err.message
            : "Could not check this import.",
        );
      }
    };
    void poll();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
    // Poll owns the successive receipt snapshots until completion or explicit retry.
  }, [receipt?.receipt_id, pollAttempt]);

  function clearSelection() {
    readerRef.current?.abort();
    readerRef.current = null;
    uploadKeyRef.current = randomKey();
    setFile(null);
    setPreviewUrl("");
    setError("");
    if (inputRef.current) inputRef.current.value = "";
  }

  function pickFile(candidate: File | null | undefined) {
    if (!candidate || sendingRef.current) return;
    setError("");
    const mediaType = inferImageType(candidate);
    if (!mediaType) {
      clearSelection();
      setError(
        "Format not supported. Choose a JPEG, PNG or WebP image.",
      );
      return;
    }
    if (candidate.size === 0) {
      clearSelection();
      setError("This file is empty.");
      return;
    }
    if (candidate.size > MAX_IMAGE_BYTES) {
      clearSelection();
      setError("This image is larger than the 10 MB limit.");
      return;
    }

    readerRef.current?.abort();
    const reader = new FileReader();
    readerRef.current = reader;
    uploadKeyRef.current = randomKey();
    setFile(candidate);
    setPreviewUrl("");
    reader.onload = () => {
      if (readerRef.current !== reader) return;
      if (typeof reader.result === "string" && reader.result.startsWith("data:"))
        setPreviewUrl(reader.result);
    };
    reader.onerror = () => {
      if (readerRef.current !== reader) return;
      setPreviewUrl("");
    };
    // CSP restricts img-src to 'self' and data:, so previews use data URLs only.
    reader.readAsDataURL(candidate);
  }

  function onDragOver(event: DragEvent) {
    event.preventDefault();
    event.stopPropagation();
    if (!sending) setDragging(true);
  }

  function onDragLeave(event: DragEvent) {
    event.preventDefault();
    event.stopPropagation();
    if (!event.currentTarget.contains(event.relatedTarget as Node | null))
      setDragging(false);
  }

  function onDrop(event: DragEvent) {
    event.preventDefault();
    event.stopPropagation();
    setDragging(false);
    if (sending) return;
    const dropped = event.dataTransfer.files?.[0];
    pickFile(dropped);
  }

  async function submit() {
    if (sendingRef.current || !file) return;
    sendingRef.current = true;
    setSending(true);
    setError("");
    const controller = new AbortController();
    uploadControllerRef.current = controller;
    try {
      const result = await uploadImage(file, {
        mode: "ingest",
        corpusId: corpus,
        idempotencyKey: uploadKeyRef.current,
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      setReceipt(result.receipt);
      onAdded();
    } catch (err) {
      if (controller.signal.aborted) return;
      if (err instanceof APIError && err.status === 401) {
        onUnauthorized?.();
        return;
      }
      setError(
        err instanceof Error
          ? err.message
          : "Sending failed. Try again with this image.",
      );
    } finally {
      if (uploadControllerRef.current === controller)
        uploadControllerRef.current = null;
      sendingRef.current = false;
      setSending(false);
    }
  }

  const resetAll = () => {
    setReceipt(null);
    clearSelection();
  };

  return (
    <Dialog
      title="Import an image"
      closeLabel="Close image import"
      onClose={onClose}
    >
      <div className="add-content">
        {!receipt ? (
          <>
            <div className="modal-icon">
              <ImageIcon size={24} aria-hidden="true" />
            </div>
            <h2>Your images, ready to search.</h2>
            <p className="muted">
              Import a JPEG, PNG or WebP image (10 MB max). It will be checked, saved and indexed in your space.
            </p>
            <form
              onSubmit={(event) => {
                event.preventDefault();
                void submit();
              }}
            >
              <input
                ref={inputRef}
                id="upload-image-file"
                type="file"
                accept={ACCEPT}
                aria-label="Choose an image"
                className="visually-hidden"
                disabled={sending}
                onChange={(event) => pickFile(event.target.files?.[0])}
              />
              {!file ? (
                <div
                  className="upload-dropzone"
                  data-dragging={dragging || undefined}
                  data-disabled={sending || undefined}
                  onDragEnter={onDragOver}
                  onDragOver={onDragOver}
                  onDragLeave={onDragLeave}
                  onDrop={onDrop}
                  onClick={() => !sending && inputRef.current?.click()}
                >
                  <UploadSimple size={24} aria-hidden="true" />
                  <span className="upload-dropzone-title">
                    Drop an image here or browse your files
                  </span>
                  <span className="upload-dropzone-hint">
                    JPEG, PNG or WebP · 10 MB maximum
                  </span>
                  <button
                    type="button"
                    className="button"
                    data-autofocus
                    disabled={sending}
                    onClick={(event) => {
                      event.stopPropagation();
                      inputRef.current?.click();
                    }}
                  >
                    Choose an image
                  </button>
                </div>
              ) : (
                <div className="upload-preview">
                  {previewUrl && (
                    <img
                      src={previewUrl}
                      alt={file.name}
                      className="upload-preview-img"
                    />
                  )}
                  <div className="upload-preview-meta">
                    <span className="upload-preview-name">{file.name}</span>
                    <span className="upload-preview-info">
                      {inferImageType(file)} · {formatBytes(file.size)}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="button"
                    disabled={sending}
                    onClick={clearSelection}
                  >
                    Change
                  </button>
                </div>
              )}
              {sending && (
                <p className="upload-progress" role="status" aria-live="polite">
                  Uploading and checking the image…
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
                  disabled={sending || !file}
                >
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
            <h2>
              {ready
                ? "Your image is ready."
                : blocked
                  ? "Your image is kept."
                  : "Image received."}
            </h2>
            <p className="muted">
              {ready
                ? "It is now part of your search space."
                : blocked
                  ? "This content cannot be made available for search."
                  : "You can close this window. We are preparing your image for search."}
            </p>
            {file && previewUrl && (
              <div className="upload-preview">
                <img
                  src={previewUrl}
                  alt={file.name}
                  className="upload-preview-img"
                />
                <div className="upload-preview-meta">
                  <span className="upload-preview-name">{file.name}</span>
                  <span className="upload-preview-info">
                    {formatBytes(file.size)}
                  </span>
                </div>
              </div>
            )}
            <ol className="ingestion-steps" aria-live="polite">
              <li data-done="true">
                <Check size={16} aria-hidden="true" />
                <span>Image saved</span>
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
                  The image is available, but semantic indexing could not be prepared.
                </li>
              )}
              {semanticPending && (
                <li className="muted">
                  The image is saved. Multimodal indexing is still being prepared.
                </li>
              )}
            </ol>
            {error && (
              <div className="notice" role="alert">
                <p>{error}</p>
                <button
                  type="button"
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
              <button type="button" className="button" onClick={resetAll}>
                Import another image
              </button>
              {receipt.record_id && receipt.version_id && onOpen ? (
                <button
                  type="button"
                  className="button primary"
                  onClick={() => onOpen(receipt.record_id!, receipt.version_id!)}
                >
                  Read the document <ArrowRight size={17} aria-hidden="true" />
                </button>
              ) : (
                <button
                  type="button"
                  className="button primary"
                  onClick={onClose}
                >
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
