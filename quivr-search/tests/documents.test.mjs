import assert from "node:assert/strict";
import test from "node:test";
import { documentFileProblem, folderPathProblem, inferDocumentType, joinFolder } from "../src/lib/documents.ts";

test("a document is accepted by its declared type or extension, and an older Office format says how to convert it", () => {
  const docx = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
  assert.equal(inferDocumentType({ name: "plan.docx", type: "" }), docx);
  assert.equal(inferDocumentType({ name: "scan", type: "application/pdf" }), "application/pdf");
  assert.equal(documentFileProblem({ name: "deck.pptx", type: "", size: 10 }), "");
  assert.equal(documentFileProblem({ name: "old.xls", type: "application/vnd.ms-excel", size: 10 }), ".xls is an older format. Save it as .xlsx first, then import it.");
  assert.match(documentFileProblem({ name: "notes.txt", type: "text/plain", size: 10 }), /^Format not supported/);
  assert.equal(documentFileProblem({ name: "big.pdf", type: "", size: 25 * 1024 * 1024 + 1 }), "This file is larger than the 25 MB limit.");
});

test("a subfolder typed inside a folder joins its path, and the facade's rules are checked before it is asked", () => {
  assert.equal(joinFolder("Finance", " 2026 / Q1 "), "Finance / 2026 / Q1");
  assert.equal(joinFolder("", "Contracts"), "Contracts");
  assert.equal(folderPathProblem("Finance//2026"), "A folder name cannot be empty.");
  assert.equal(folderPathProblem("a/b/c/d/e/f"), "Folders go at most 5 levels deep.");
  assert.equal(folderPathProblem("  "), "Name the folder.");
  assert.equal(folderPathProblem("Finance / 2026"), "");
});
