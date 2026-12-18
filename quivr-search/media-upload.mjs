import { createHash, randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { imageType } from "./feeds.mjs";
import { failure } from "./search-request.mjs";

// WebM needs the longest prefix to recognize its EBML DocType.
const SIGNATURE_BYTES = 64;
// ISO base media brands accepted as audio, excluding HEIC, AVIF and QuickTime.
const AUDIO_MP4_BRANDS = new Set([
  "M4A ", "M4B ", "mp41", "mp42", "isom", "iso2", "iso4", "iso5", "iso6",
  "dash", "f4a ", "3gp4", "3gp5", "3gp6",
]);

// Audio the audio-transcribe normalizer reads, sniffed from its first bytes.
function audioType(bytes) {
  if (!bytes || bytes.length < 12) return "";
  const ascii = (from, to) => bytes.subarray(from, to).toString("latin1");
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WAVE") return "audio/wav";
  if (ascii(0, 4) === "OggS") return "audio/ogg";
  if (ascii(0, 4) === "fLaC") return "audio/flac";
  // EBML whose DocType is webm (Matroska in general is not offered inline).
  if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3)
    return ascii(4, SIGNATURE_BYTES).includes("\x42\x82\x84webm") ? "audio/webm" : "";
  if (ascii(4, 8) === "ftyp") return AUDIO_MP4_BRANDS.has(ascii(8, 12)) ? "audio/mp4" : "";
  if (ascii(0, 3) === "ID3") return "audio/mpeg";
  // An MPEG layer III frame: 11 sync bits, a known version, a valid bitrate and sample rate.
  if (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0 && (bytes[1] & 0x18) !== 0x08 && (bytes[1] & 0x06) === 0x02 &&
      bytes[2] >> 4 !== 0x0f && bytes[2] >> 4 !== 0 && ((bytes[2] >> 2) & 0x03) !== 0x03)
    return "audio/mpeg";
  return "";
}

const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const PPTX = "application/vnd.openxmlformats-officedocument.presentationml.presentation";
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
// The part each Office Open XML package must hold, named in the ZIP's directory.
const OFFICE_MAIN_PARTS = [
  [DOCX, "word/document.xml"],
  [PPTX, "ppt/presentation.xml"],
  [XLSX, "xl/workbook.xml"],
];

/**
 * Documents the pdf-text and office-text normalizers read: a PDF by its
 * header, an Office file by the main part its ZIP names. Names are stored
 * uncompressed in a ZIP's headers, so a byte search finds them; an Office
 * file whose ZIP names several main parts is refused rather than guessed.
 */
function documentType(bytes, whole) {
  if (!bytes || bytes.length < 5) return "";
  if (bytes.subarray(0, 5).toString("latin1") === "%PDF-") return "application/pdf";
  if (bytes[0] !== 0x50 || bytes[1] !== 0x4b || bytes[2] !== 0x03 || bytes[3] !== 0x04) return "";
  const data = whole();
  const found = OFFICE_MAIN_PARTS.filter(([, part]) => data.includes(part, 0, "latin1"));
  return found.length === 1 ? found[0][0] : "";
}

// What each upload route accepts and how it names what it ingests.
const UPLOAD_KINDS = {
  image: {
    extensions: {
      "image/jpeg": "jpg",
      "image/png": "png",
      "image/webp": "webp",
    },
    maxBytes: 10 * 1024 * 1024,
    detect: (bytes) => imageType(bytes),
    modes: new Set(["ingest", "query"]),
    prefix: "img",
    idempotency: "upload-image",
    deadlineMs: 12000,
    transferMs: 8000,
    unsupported: "Image format not supported (JPEG, PNG or WebP expected).",
    tooLarge: "The image is larger than the 10 MB limit.",
    empty: "Empty image file.",
    mismatch: "The file’s content does not match the declared image format.",
    slow: "Checking the image took too long. Try again.",
    transferFailed: "The image transfer failed.",
    rejected: "The image was rejected during the check.",
  },
  audio: {
    extensions: {
      "audio/mpeg": "mp3",
      "audio/wav": "wav",
      "audio/mp4": "m4a",
      "audio/ogg": "ogg",
      "audio/flac": "flac",
      "audio/webm": "webm",
    },
    // At 3 Mbit/s the file fits the server's 70 s request timeout.
    maxBytes: 25 * 1024 * 1024,
    detect: audioType,
    modes: new Set(["ingest"]),
    prefix: "audio",
    idempotency: "upload-audio",
    deadlineMs: 60000,
    transferMs: 45000,
    unsupported: "Audio format not supported (MP3, WAV, M4A, OGG, FLAC or WebM expected).",
    tooLarge: "The audio file is larger than the 25 MB limit.",
    empty: "Empty audio file.",
    mismatch: "The file’s content does not match the declared audio format.",
    slow: "Checking the audio file took too long. Try again.",
    transferFailed: "The audio file transfer failed.",
    rejected: "The audio file was rejected during the check.",
  },
  document: {
    extensions: {
      "application/pdf": "pdf",
      [DOCX]: "docx",
      [PPTX]: "pptx",
      [XLSX]: "xlsx",
    },
    // The same budget as audio: the file fits the server's 70 s request timeout.
    maxBytes: 25 * 1024 * 1024,
    detect: documentType,
    modes: new Set(["ingest"]),
    prefix: "doc",
    idempotency: "upload-document",
    deadlineMs: 60000,
    transferMs: 45000,
    unsupported: "Document format not supported (PDF, DOCX, PPTX or XLSX expected).",
    tooLarge: "The document is larger than the 25 MB limit.",
    empty: "Empty document.",
    mismatch: "The file’s content does not match the declared document format.",
    slow: "Checking the document took too long. Try again.",
    transferFailed: "The document transfer failed.",
    rejected: "The document was rejected during the check.",
  },
};
const UPLOAD_POLL_MAX = 25;
const UPLOAD_POLL_DEADLINE_MS = 8500;

function sanitizeFilename(raw) {
  if (typeof raw !== "string") return "";
  const base = raw.trim().split(/[/\\]+/).pop() || "";
  const cleaned = base
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/[\x00-\x1f\x7f?#%]/g, "")
    .replace(/\s+/g, "-")
    .replace(/[^A-Za-z0-9._-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^\.+/, "")
    .replace(/^-+|-+$/g, "");
  if (!cleaned || cleaned === "." || cleaned === "..") return "";
  if (cleaned.length <= 120) return cleaned;
  const dot = cleaned.lastIndexOf(".");
  if (dot > 0 && cleaned.length - dot <= 8) {
    const ext = cleaned.slice(dot);
    return cleaned.slice(0, 120 - ext.length).replace(/-+$/, "") + ext;
  }
  return cleaned.slice(0, 120);
}

function uploadOptions(spec, params) {
  const mode = params.get("mode") || "ingest";
  if (!spec.modes.has(mode)) throw failure(400, "Invalid upload mode.");
  const key = params.get("idempotency_key");
  if (key && !/^[A-Za-z0-9:._-]{8,128}$/.test(key))
    throw failure(400, "Invalid idempotency key.");
  return { mode, key };
}

// Core needs the size and digest before it can grant a PUT. Retain the
// bounded chunks once and inspect at most the first 64 bytes for the type.
async function readMedia(req, spec) {
  const type = (req.headers["content-type"] || "").split(";", 1)[0].trim().toLowerCase();
  if (!Object.hasOwn(spec.extensions, type)) throw failure(415, spec.unsupported);
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > spec.maxBytes)
    throw failure(413, spec.tooLarge);

  const chunks = [];
  let size = 0;
  // Keep the socket writable if a streamed upload exceeds the cap.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > spec.maxBytes) throw failure(413, spec.tooLarge);
    chunks.push(chunk);
  }
  if (!size) throw failure(400, spec.empty);
  const prefixSize = Math.min(size, SIGNATURE_BYTES);
  const prefix = chunks[0].length >= prefixSize ? chunks[0] : Buffer.concat(chunks, prefixSize);
  let whole;
  const all = () => (whole ??= chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, size));
  if (spec.detect(prefix, all) !== type) throw failure(415, spec.mismatch);

  const hash = createHash("sha256");
  for (const chunk of chunks) hash.update(chunk);
  return {
    chunks,
    metadata: { size_bytes: size, sha256: hash.digest("hex"), media_type: type },
  };
}

function uploadTiming(spec) {
  const deadline = Date.now() + spec.deadlineMs;
  return {
    deadline,
    remainingMs(cap = 8000) {
      const left = deadline - Date.now();
      if (left <= 0) throw failure(503, spec.slow);
      return Math.min(cap, left);
    },
  };
}

const invalidSession = () => failure(502, "Invalid response from the engine.");
const successful = (response) => response.status >= 200 && response.status < 300;

function sessionData(response) {
  const session = response.data;
  if (!session || typeof session !== "object") throw invalidSession();
  return session;
}

function storageRequest(session, { chunks, metadata }) {
  if (session.upload_method && session.upload_method !== "PUT") throw invalidSession();
  let url;
  try {
    url = new URL(session.upload_url);
  } catch {
    throw invalidSession();
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw invalidSession();

  const headers = {};
  if (session.upload_headers && typeof session.upload_headers === "object") {
    for (const [name, value] of Object.entries(session.upload_headers)) {
      if (!name || typeof value !== "string" || name.toLowerCase() === "host") continue;
      headers[name] = value;
    }
  }

  if (chunks.length === 1) return { url, headers, body: chunks[0] };
  const length = String(metadata.size_bytes);
  const lengths = Object.keys(headers).filter((name) => name.toLowerCase() === "content-length");
  // Keep fetch's whole-body validation for conflicting signed lengths.
  // Streaming a shorter grant could write a partial object before failing.
  if (lengths.length > 1 || lengths.some((name) => headers[name] !== length))
    return { url, headers, body: Buffer.concat(chunks, metadata.size_bytes) };
  // fetch computes Content-Length for a Buffer, but not for a stream.
  if (!lengths.length) headers["Content-Length"] = length;
  return { url, headers, body: Readable.from(chunks), duplex: "half" };
}

async function transfer(session, media, spec, timing, signal) {
  const { url, ...request } = storageRequest(session, media);
  let response;
  try {
    const timeout = AbortSignal.timeout(timing.remainingMs(spec.transferMs));
    response = await fetch(url.href, {
      method: "PUT",
      ...request,
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  } catch (error) {
    if (signal?.aborted || error?.status) throw error;
    throw failure(502, spec.transferFailed);
  }
  await response.body?.cancel();
  if (response.status === 429 || response.status === 503)
    throw failure(503, "Storage is temporarily unavailable. Try again.");
  if (!response.ok) throw failure(502, spec.transferFailed);
}

function recordCommand(spec, { corpus, key, filename, blobId, type }) {
  const nonce = key || randomUUID();
  const suffix = sanitizeFilename(filename);
  const recordKey = suffix
    ? `${spec.prefix}/${nonce}/${suffix}`
    : `${spec.prefix}/${nonce}.${spec.extensions[type]}`;
  return {
    idempotency_key: `${spec.idempotency}:${nonce}`,
    source: { corpus_id: corpus, namespace: "web-app", record_key: recordKey },
    content: { kind: "blob", blob_id: blobId, media_type: type },
  };
}

export function createMediaUpload({ upstream, written, authorizeCorpus }) {
  // Only this step holds the file. Verification and ingestion need metadata.
  async function start(req, spec, signal) {
    const media = await readMedia(req, spec);
    const timing = uploadTiming(spec);
    const created = await upstream("/v0/uploads", "POST", media.metadata, timing.remainingMs(), signal);
    if (successful(created)) {
      const session = sessionData(created);
      if (typeof session.upload_id !== "string" || !session.upload_id) throw invalidSession();
      if (session.state === "awaiting_upload")
        await transfer(session, media, spec, timing, signal);
    }
    return { created, timing, metadata: media.metadata };
  }

  async function verify(created, spec, timing, signal) {
    if (!successful(created)) return created;
    const uploadId = created.data.upload_id;
    // A transient verification failure returns awaiting_upload. Confirm
    // again on the same session, without sending the bytes a second time.
    function advance(state, cap) {
      const path = `/v0/uploads/${encodeURIComponent(uploadId)}`;
      const confirm = state === "awaiting_upload";
      return upstream(
        confirm ? path + "/confirm" : path,
        confirm ? "POST" : "GET",
        undefined,
        timing.remainingMs(cap),
        signal,
      );
    }

    let response = created;
    if (created.data.state === "awaiting_upload")
      response = await advance(created.data.state, 8000);

    const pollDeadline = Math.min(timing.deadline, Date.now() + UPLOAD_POLL_DEADLINE_MS);
    for (let attempt = 0; successful(response); attempt++) {
      const session = sessionData(response);
      if (session.state === "verified") break;
      if (session.state === "rejected") throw failure(422, session.error?.message || spec.rejected);
      if (session.state === "expired") throw failure(503, "The upload session has expired. Try again.");
      const remaining = pollDeadline - Date.now();
      if (attempt >= UPLOAD_POLL_MAX || remaining <= 0) throw failure(503, spec.slow);
      const waitMs = Math.min(50 * 1.5 ** attempt, 500, remaining);
      await delay(Math.max(10, Math.round(waitMs)), undefined, { signal });
      response = await advance(session.state, 4000);
    }
    return response;
  }

  return async function uploadMedia(req, { kind, params, homeCorpus, signal }) {
    const spec = UPLOAD_KINDS[kind];
    const { mode, key } = uploadOptions(spec, params);
    const corpus = await authorizeCorpus(mode, params.get("corpus_id"), homeCorpus);
    const { created, timing, metadata } = await start(req, spec, signal);
    const verified = await verify(created, spec, timing, signal);
    if (!successful(verified)) return verified;
    const blobId = verified.data.blob_id;
    if (typeof blobId !== "string" || !blobId) throw invalidSession();

    if (mode === "query") {
      return {
        status: 200,
        data: {
          blob_id: blobId,
          media_type: metadata.media_type,
          size_bytes: metadata.size_bytes,
          sha256: metadata.sha256,
        },
      };
    }

    const command = recordCommand(spec, {
      corpus, key, filename: params.get("filename"), blobId, type: metadata.media_type,
    });
    const ingest = await written(
      await upstream("/v0/records", "POST", command, timing.remainingMs(), signal),
    );
    if (!successful(ingest)) return ingest;
    return {
      status: 202,
      data: {
        blob_id: blobId,
        receipt: ingest.data,
        record_id: ingest.data?.record_id ?? null,
      },
    };
  };
}
