// Documents added through the app: PDF, Word, PowerPoint and Excel files, sent
// to My documents or one of its folders. A folder is a corpus of its own named
// after its path ("My documents / Finance / 2026"); the facade lists and
// creates them. Pure helpers; the requests are in documentRequests.ts.

// The facade reads an upload whole within its 70 s request timeout.
export const MAX_DOCUMENT_BYTES = 25 * 1024 * 1024;
const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const PPTX = "application/vnd.openxmlformats-officedocument.presentationml.presentation";
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
/** The formats the pdf-text and office-text normalizers read, by extension. */
export const DOCUMENT_TYPES: Record<string, string> = {
  pdf: "application/pdf",
  docx: DOCX,
  pptx: PPTX,
  xlsx: XLSX,
};
const FORMAT_NAMES: Record<string, string> = {
  "application/pdf": "PDF",
  [DOCX]: "Word",
  [PPTX]: "PowerPoint",
  [XLSX]: "Excel",
};
export const DOCUMENT_ACCEPT = [
  ...Object.keys(DOCUMENT_TYPES).map((ext) => `.${ext}`),
  ...Object.values(DOCUMENT_TYPES),
].join(",");
export const DOCUMENT_FORMATS_LABEL = "PDF, DOCX, PPTX or XLSX";
// Older binary formats look alike by name but are a different format.
const LEGACY = new Set(["doc", "ppt", "xls"]);

/** The media type of a document, from its declared type, else its extension; "" if refused. */
export function inferDocumentType(file: { name: string; type: string }): string {
  const declared = (file.type || "").split(";", 1)[0].trim().toLowerCase();
  if (FORMAT_NAMES[declared]) return declared;
  const ext = file.name.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] || "";
  return DOCUMENT_TYPES[ext] || "";
}

/** "Word" for a DOCX file. */
export const documentFormatLabel = (mediaType: string) => FORMAT_NAMES[mediaType] || "Document";

/** Why a file cannot be imported, or "" when it can. */
export function documentFileProblem(file: { name: string; type: string; size: number }): string {
  const ext = file.name.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] || "";
  if (!inferDocumentType(file)) {
    if (LEGACY.has(ext)) return `.${ext} is an older format. Save it as .${ext}x first, then import it.`;
    return `Format not supported. Choose a ${DOCUMENT_FORMATS_LABEL} file.`;
  }
  if (file.size === 0) return "This file is empty.";
  if (file.size > MAX_DOCUMENT_BYTES) return "This file is larger than the 25 MB limit.";
  return "";
}

/** A folder of My documents. `path` reads "Finance / 2026". */
export interface Folder {
  corpus_id: string;
  path: string;
}

export interface Folders {
  home: { corpus_id: string; name: string };
  items: Folder[];
}

/** The longest folder path a person may type, as the facade checks it. */
export const MAX_FOLDER_DEPTH = 5;
export const MAX_FOLDER_SEGMENT = 64;

/**
 * What is wrong with a folder path as typed ("Finance / 2026" or
 * "Finance/2026"), or "" when it is fine. The facade checks it again.
 */
export function folderPathProblem(path: string): string {
  const segments = path.split("/").map((segment) => segment.replace(/\s+/g, " ").trim());
  if (!segments.some(Boolean)) return "Name the folder.";
  if (segments.some((segment) => !segment)) return "A folder name cannot be empty.";
  if (segments.length > MAX_FOLDER_DEPTH) return `Folders go at most ${MAX_FOLDER_DEPTH} levels deep.`;
  if (segments.some((segment) => segment.length > MAX_FOLDER_SEGMENT))
    return `A folder name is at most ${MAX_FOLDER_SEGMENT} characters.`;
  if (segments.some((segment) => segment === "." || segment === "..")) return "A folder cannot be named . or ..";
  return "";
}

/** A path typed inside a parent folder: "2026" in "Finance" is "Finance / 2026". */
export const joinFolder = (parent: string, name: string) =>
  [parent, name]
    .flatMap((part) => part.split("/"))
    .map((segment) => segment.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join(" / ");

/** How deep a folder sits under My documents: 1 for "Finance", 2 for "Finance / 2026". */
export const folderDepth = (path: string) => path.split(" / ").length;

/** The folder's own name, its last segment. */
export const folderName = (path: string) => path.split(" / ").pop() || path;
