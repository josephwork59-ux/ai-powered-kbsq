// The requests behind document imports: the folders of My documents and the
// upload of one file through the facade's verified upload session.
import type { Receipt } from "../types";
import { documentFileProblem, inferDocumentType, type Folder, type Folders } from "./documents";
import { APIError, request } from "./search";


export const fetchFolders = (signal?: AbortSignal, fresh = false) =>
  request<Folders>(`/app/folders${fresh ? "?fresh=1" : ""}`, undefined, signal);

export const createFolder = (path: string, signal?: AbortSignal) =>
  request<Folder>("/app/folders", { path }, signal);

export interface DocumentUploadResult {
  blob_id: string;
  receipt: Receipt;
  record_id: string | null;
}

/**
 * Sends a document to the facade, which checks its bytes match its format,
 * runs the engine's verified upload session and ingests the Blob into the
 * corpus given. An XHR, not fetch, so the bytes sent report their progress.
 */
export function uploadDocument(
  file: File,
  {
    corpusId,
    idempotencyKey,
    signal,
    onProgress,
  }: {
    corpusId: string;
    idempotencyKey: string;
    signal?: AbortSignal;
    /** The share of the file sent, 0 to 1. */
    onProgress?: (sent: number) => void;
  },
): Promise<DocumentUploadResult> {
  const problem = documentFileProblem(file);
  if (problem) return Promise.reject(new APIError(415, problem, false));
  const params = new URLSearchParams({ mode: "ingest", corpus_id: corpusId, idempotency_key: idempotencyKey });
  if (file.name) params.set("filename", file.name);
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", `/app/uploads/document?${params}`);
    xhr.setRequestHeader("Content-Type", inferDocumentType(file));
    xhr.responseType = "text";
    xhr.timeout = 180_000;
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) onProgress?.(Math.min(1, event.loaded / event.total));
    };
    const abort = () => xhr.abort();
    signal?.addEventListener("abort", abort, { once: true });
    const settle = () => signal?.removeEventListener("abort", abort);
    xhr.onabort = () => {
      settle();
      reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
    };
    xhr.onerror = () => {
      settle();
      reject(new APIError(503, "Connection interrupted. Try again in a moment.", true));
    };
    xhr.ontimeout = () => {
      settle();
      reject(new APIError(503, "Sending took too long. Try again.", true));
    };
    xhr.onload = () => {
      settle();
      let data: Record<string, unknown> = {};
      try {
        data = JSON.parse(xhr.responseText || "{}") as Record<string, unknown>;
      } catch {
        data = {};
      }
      if (xhr.status < 200 || xhr.status >= 300) {
        if (data.code === "home_corpus_changed") location.reload();
        reject(
          new APIError(
            xhr.status,
            typeof data.message === "string" && data.message ? data.message : "Sending the document failed.",
            data.retryable === true,
          ),
        );
        return;
      }
      if (!data.receipt || typeof data.receipt !== "object") {
        reject(new APIError(502, "Incomplete response from the server.", false));
        return;
      }
      resolve(data as unknown as DocumentUploadResult);
    };
    if (signal?.aborted) {
      abort();
      return;
    }
    xhr.send(file);
  });
}
