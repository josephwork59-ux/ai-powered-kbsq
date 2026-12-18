"""The Office → text normalizer: optional ``title`` Part plus ``body`` Parts.

Conventions (see README.md):

* Part ``title`` (role ``title``) holds the document title from its core
  properties (``docProps/core.xml``), when present.
* A Word document (DOCX) gives ``section-<n>`` Parts: the text is cut before
  each heading, and wherever a section passes about 8 KiB.
* A presentation (PPTX) gives one ``slide-<n>`` Part per slide with text, in
  presentation order, the speaker notes after the slide's own text.
* A workbook (XLSX) gives one ``sheet-<n>`` Part per sheet with values, its
  first line the sheet's name, then one line per row, cells separated by tabs.
* Part ``source`` (role ``source``) references the input file itself, unless
  ``include_source`` is false.
* The Version extension ``office-text.document`` (schema version 1) records the
  format, the number of units (sections, slides or sheets) and those with text.

The file is a ZIP of XML parts. The plugin reads only the parts it needs,
refuses any XML part with a DTD (Office never writes one), and bounds both the
input size and the XML it decompresses, so a ZIP bomb fails early.
"""
from __future__ import annotations

import io
import posixpath
import re
import xml.etree.ElementTree as ET
import zipfile
from collections.abc import Iterable, Iterator
from pathlib import Path

from quivr_plugin import (
    BlobContent,
    ExtensionEntry,
    Invocation,
    ManifestContent,
    NormalizerResponse,
    Part,
    Plugin,
    ResponseWarning,
    TerminalError,
    TextContent,
)

MANIFEST = Path(__file__).resolve().parent.parent / "quivr-plugin.yaml"
DEFAULT_MAX_INPUT_BYTES = 32 * 1024 * 1024
DEFAULT_MAX_UNPACKED_BYTES = 128 * 1024 * 1024
# Quivr's built-in indexing reads at most 64 text Parts and 256 KiB of text per Version.
DEFAULT_MAX_PARTS = 64
DEFAULT_MAX_TEXT_BYTES = 128 * 1024
SECTION_BYTES = 8 * 1024
MAX_TITLE_CHARS = 500
MAX_TITLE_BYTES = 1024
MAX_AUTHOR_CHARS = 200
DOCUMENT = "office-text.document"

DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
PPTX = "application/vnd.openxmlformats-officedocument.presentationml.presentation"
XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
FORMATS = {DOCX: "docx", PPTX: "pptx", XLSX: "xlsx"}
MAIN_PARTS = {"docx": "word/document.xml", "pptx": "ppt/presentation.xml", "xlsx": "xl/workbook.xml"}
UNIT_NAMES = {"docx": "section", "pptx": "slide", "xlsx": "sheet"}
# An OLE compound file: what Office writes for a password-protected document.
OLE_SIGNATURE = b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1"

plugin = Plugin(MANIFEST)

_SURROGATES = re.compile("[\ud800-\udfff]")
_CONTROL = re.compile("[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")
_BLANK_LINES = re.compile(r"\n{3,}")
_INLINE_SPACE = re.compile(r"\s+")
_DTD = re.compile(rb"<!(DOCTYPE|ENTITY)", re.IGNORECASE)
_HEADING_STYLE = re.compile(r"^(heading|title|subtitle)", re.IGNORECASE)


def clean(text: str) -> str:
    """Text Quivr can index: no control characters, valid UTF-8, trimmed lines, at most one blank line in a row."""
    text = _CONTROL.sub("", _SURROGATES.sub("", text))
    lines = [line.rstrip() for line in text.replace("\r\n", "\n").replace("\r", "\n").split("\n")]
    return _BLANK_LINES.sub("\n\n", "\n".join(lines)).strip()


def _local(name: str) -> str:
    """An element or attribute name without its namespace: Strict and Transitional OOXML differ only there."""
    return name.rsplit("}", 1)[-1]


def _relationship_id(element: ET.Element) -> str:
    """The r:id of an element, whatever namespace its relationships use."""
    for name, value in element.attrib.items():
        if name.startswith("{") and _local(name) == "id":
            return value
    return ""


class _Package:
    """The ZIP package, read part by part within a decompression budget."""

    def __init__(self, data: bytes, unpacked_budget: int):
        try:
            self.zip = zipfile.ZipFile(io.BytesIO(data))
        except (zipfile.BadZipFile, ValueError, OSError) as exc:
            if data.startswith(OLE_SIGNATURE):
                raise TerminalError("encrypted_file", "the file is protected with a password") from exc
            raise TerminalError("corrupt_file", f"the file is not an Office Open XML package: {exc}") from exc
        self.names = set(self.zip.namelist())
        self.left = unpacked_budget

    def has(self, name: str) -> bool:
        return name in self.names

    def read(self, name: str) -> bytes:
        try:
            info = self.zip.getinfo(name)
        except KeyError as exc:
            raise TerminalError("corrupt_file", f"the part {name} is missing") from exc
        if info.file_size > self.left:
            raise TerminalError("file_too_large", "the file's content is larger than max_unpacked_bytes once decompressed")
        try:
            with self.zip.open(info) as handle:
                # The size in the ZIP directory can lie: read one byte past what is left.
                data = handle.read(self.left + 1)
        except (zipfile.BadZipFile, RuntimeError, OSError, EOFError, NotImplementedError) as exc:
            raise TerminalError("corrupt_file", f"the part {name} cannot be read: {exc}") from exc
        if len(data) > self.left:
            raise TerminalError("file_too_large", "the file's content is larger than max_unpacked_bytes once decompressed")
        self.left -= len(data)
        return data

    def xml(self, name: str) -> ET.Element:
        return _parse(self.read(name), name)

    def relationships(self, part: str) -> dict[str, tuple[str, str]]:
        """The Relationships of a part: id → (type, package path of the target)."""
        folder, base = posixpath.split(part)
        rels = posixpath.join(folder, "_rels", base + ".rels")
        if not self.has(rels):
            return {}
        out: dict[str, tuple[str, str]] = {}
        for rel in self.xml(rels):
            if _local(rel.tag) != "Relationship" or rel.get("TargetMode") == "External":
                continue
            target = rel.get("Target") or ""
            path = target.lstrip("/") if target.startswith("/") else posixpath.normpath(posixpath.join(folder, target))
            out[rel.get("Id") or ""] = (rel.get("Type") or "", path)
        return out


def _parse(data: bytes, name: str) -> ET.Element:
    # Office never writes a DTD; refusing one rules out entity expansion and external entities.
    if _DTD.search(data):
        raise TerminalError("corrupt_file", f"the part {name} declares a DTD, which Office files never do")
    try:
        return ET.fromstring(data)
    except ET.ParseError as exc:
        raise TerminalError("corrupt_file", f"the part {name} is not well-formed XML: {exc}") from exc


def _paragraph_text(paragraph: ET.Element) -> str:
    """The text of a w:p or a:p: runs, tabs and breaks, without nested paragraphs (text boxes are read on their own)."""
    out: list[str] = []

    def walk(element: ET.Element) -> None:
        for child in element:
            name = _local(child.tag)
            if name == "p":
                continue
            if name == "t":
                out.append(child.text or "")
            elif name == "tab":
                out.append("\t")
            elif name in ("br", "cr"):
                out.append("\n")
            else:
                walk(child)

    walk(paragraph)
    return "".join(out)


def _is_heading(paragraph: ET.Element) -> bool:
    for element in paragraph.iter():
        if _local(element.tag) in ("pStyle", "outlineLvl"):
            for name, value in element.attrib.items():
                if _local(name) == "val" and (_local(element.tag) == "outlineLvl" or _HEADING_STYLE.match(value)):
                    return True
    return False


def _docx_blocks(element: ET.Element) -> Iterator[tuple[str, bool]]:
    """The lines of a Word body in reading order, each with whether it starts a heading.

    A paragraph is one line, followed by the paragraphs of any text box inside it;
    a table row is one line, its cells separated by tabs.
    """
    for child in element:
        name = _local(child.tag)
        if name == "p":
            yield _paragraph_text(child), _is_heading(child)
            for nested in child.iter():
                if nested is not child and _local(nested.tag) == "p":
                    yield _paragraph_text(nested), False
        elif name == "tbl":
            for row in child.iter():
                if _local(row.tag) != "tr":
                    continue
                cells = []
                for cell in row:
                    if _local(cell.tag) == "tc":
                        lines = [_paragraph_text(p) for p in cell.iter() if _local(p.tag) == "p"]
                        cells.append(_INLINE_SPACE.sub(" ", " ".join(lines)).strip())
                while cells and not cells[-1]:
                    cells.pop()
                yield "\t".join(cells), False
        else:
            yield from _docx_blocks(child)


def _docx_units(package: _Package) -> Iterator[str]:
    """Sections of a Word document: cut before each heading and past SECTION_BYTES."""
    body = package.xml("word/document.xml")
    current: list[str] = []
    size = 0
    for line, heading in _docx_blocks(body):
        text = clean(line)
        if not text:
            continue
        if current and (size >= SECTION_BYTES or heading):
            yield "\n".join(current)
            current, size = [], 0
        current.append(text)
        size += len(text.encode("utf-8")) + 1
    if current:
        yield "\n".join(current)


def _drawing_text(root: ET.Element) -> str:
    lines = [_paragraph_text(p) for p in root.iter() if _local(p.tag) == "p"]
    return clean("\n".join(line for line in lines if line.strip()))


def _pptx_slides(package: _Package) -> list[str]:
    """Slide part paths in presentation order (file order when the list cannot be read)."""
    presentation = package.xml("ppt/presentation.xml")
    rels = package.relationships("ppt/presentation.xml")
    ordered = []
    for element in presentation.iter():
        if _local(element.tag) == "sldId":
            target = rels.get(_relationship_id(element))
            if target and package.has(target[1]):
                ordered.append(target[1])
    if ordered:
        return ordered
    number = lambda name: int(re.search(r"(\d+)\.xml$", name).group(1))
    return sorted((n for n in package.names if re.fullmatch(r"ppt/slides/slide\d+\.xml", n)), key=number)


def _pptx_units(package: _Package) -> Iterator[str]:
    for slide in _pptx_slides(package):
        text = _drawing_text(package.xml(slide))
        notes = ""
        for kind, target in package.relationships(slide).values():
            if kind.endswith("/notesSlide") and package.has(target):
                notes = _notes_text(package.xml(target))
                break
        yield clean("\n\n".join(t for t in (text, f"Notes: {notes}" if notes else "") if t))


def _notes_text(root: ET.Element) -> str:
    """Speaker notes: the body placeholder's text, not the slide image or the slide number."""
    for shape in root.iter():
        if _local(shape.tag) != "sp":
            continue
        kinds = [el.get("type") for el in shape.iter() if _local(el.tag) == "ph"]
        if "body" in kinds:
            return _drawing_text(shape)
    return ""


def _shared_strings(package: _Package) -> list[str]:
    if not package.has("xl/sharedStrings.xml"):
        return []
    strings = []
    for item in package.xml("xl/sharedStrings.xml"):
        if _local(item.tag) != "si":
            continue
        parts: list[str] = []

        def walk(element: ET.Element) -> None:
            for child in element:
                name = _local(child.tag)
                if name == "rPh":  # phonetic guide, not the cell's text
                    continue
                if name == "t":
                    parts.append(child.text or "")
                else:
                    walk(child)

        walk(item)
        strings.append("".join(parts))
    return strings


def _cell_value(cell: ET.Element, shared: list[str]) -> str:
    kind = cell.get("t") or "n"
    if kind == "inlineStr":
        return "".join(el.text or "" for el in cell.iter() if _local(el.tag) == "t")
    value = next((el.text or "" for el in cell if _local(el.tag) == "v"), "")
    if kind == "s":
        try:
            return shared[int(value)]
        except (ValueError, IndexError):
            return ""
    if kind == "b":
        return {"1": "TRUE", "0": "FALSE"}.get(value, value)
    if kind == "e":
        return ""
    if kind == "n":
        return _number(value)
    return value


def _number(value: str) -> str:
    """A stored number as Excel shows it by default: 48.3, not 48.300000000000004; 12, not 12.0."""
    try:
        number = float(value)
    except ValueError:
        return value
    if number != number or number in (float("inf"), float("-inf")):
        return value
    if number.is_integer() and abs(number) < 1e15:
        return str(int(number))
    return repr(round(number, 10))


def _column(reference: str | None) -> int | None:
    """The 0-based column of a cell reference such as "C12"."""
    letters = re.match(r"[A-Za-z]+", reference or "")
    if not letters:
        return None
    index = 0
    for letter in letters.group(0).upper():
        index = index * 26 + ord(letter) - 64
    return index - 1


def _is_number(text: str) -> bool:
    try:
        float(text.replace(",", ""))
        return True
    except ValueError:
        return False


def _filled(row: list[str]) -> set[int]:
    return {column for column, cell in enumerate(row) if cell}


def _fits(row: list[str], header: list[str]) -> bool:
    """Whether a row fills most of a header's columns, so its cells can be named after them."""
    columns = _filled(header)
    return len(_filled(row) & columns) >= max(2, (len(columns) * 3 + 4) // 5)


def _is_header(row: list[str], following: list[list[str]]) -> bool:
    """A row of at least three short text labels, whose next two rows fill most of
    its columns and hold a number: the top of a table, not a line of free text."""
    labels = [cell for cell in row if cell]
    if len(labels) < 3 or any(_is_number(cell) or len(cell) > 40 for cell in labels):
        return False
    after = following[:2]
    return len(after) == 2 and all(_fits(nxt, row) for nxt in after) and any(
        _is_number(cell) for nxt in after for cell in nxt)


def _sheet_lines(rows: list[list[str]]) -> list[str]:
    """One line per row. Under a header row, each cell of a row that fills most of
    its columns is named after its column ("Storage: 50 GB · Currency: EUR"), so a
    passage cut from the middle of a long table still says what every value is.
    Other rows keep tab-separated cells."""
    lines: list[str] = []
    header: list[str] | None = None
    for index, row in enumerate(rows):
        if _is_header(row, rows[index + 1:]):
            header = row
        elif header is not None and _fits(row, header):
            pairs = []
            for column, cell in enumerate(row):
                if not cell:
                    continue
                label = header[column] if column < len(header) else ""
                pairs.append(f"{label}: {cell}" if label else cell)
            lines.append(" · ".join(pairs))
            continue
        lines.append("\t".join(row).strip())
    return [line for line in lines if line]


def _xlsx_units(package: _Package) -> Iterator[str]:
    workbook = package.xml("xl/workbook.xml")
    rels = package.relationships("xl/workbook.xml")
    shared = _shared_strings(package)
    for sheet in workbook.iter():
        if _local(sheet.tag) != "sheet":
            continue
        target = rels.get(_relationship_id(sheet))
        if not target or not package.has(target[1]):
            yield ""
            continue
        rows: list[list[str]] = []
        for row in package.xml(target[1]).iter():
            if _local(row.tag) != "row":
                continue
            # Cells sit at their own column, so a blank cell keeps the others under their headers.
            cells: list[str] = []
            for cell in row:
                if _local(cell.tag) != "c":
                    continue
                column = _column(cell.get("r"))
                if column is None or column < len(cells) or column > 16383:
                    column = len(cells)
                cells.extend([""] * (column - len(cells)))
                cells.append(_INLINE_SPACE.sub(" ", _cell_value(cell, shared)).strip())
            while cells and not cells[-1]:
                cells.pop()
            if cells:
                rows.append(cells)
        name = clean(sheet.get("name") or "")
        yield clean("\n".join([name, *_sheet_lines(rows)])) if rows else ""


UNITS = {"docx": _docx_units, "pptx": _pptx_units, "xlsx": _xlsx_units}


def _core_properties(package: _Package) -> tuple[str | None, str | None]:
    """Title and first author of docProps/core.xml; advisory, so a broken part is ignored."""
    if not package.has("docProps/core.xml"):
        return None, None
    try:
        root = package.xml("docProps/core.xml")
    except TerminalError as exc:
        if exc.code == "file_too_large":
            raise
        return None, None
    found = {_local(el.tag): clean(el.text or "") for el in root if el.text}
    title = _INLINE_SPACE.sub(" ", found.get("title", "")).strip()[:MAX_TITLE_CHARS].rstrip() or None
    author = _INLINE_SPACE.sub(" ", found.get("creator", "")).strip()[:MAX_AUTHOR_CHARS] or None
    return title, author


def _assemble(units: Iterable[str], max_parts: int, budget: int):
    """Keep up to max_parts units with text within budget bytes; later units join the last one.

    Returns (kept, unit_count, text_units, merged_from, truncated_at) where kept is a
    list of (unit number, text) and the numbers are 1-based.
    """
    kept: list[tuple[int, str]] = []
    tail: list[str] = []
    remaining = budget
    count = text_units = 0
    merged_from = truncated_at = None
    for number, text in enumerate(units, start=1):
        count = number
        if not text:
            continue
        text_units += 1
        if remaining <= (2 if kept and len(kept) >= max_parts else 0):
            truncated_at = number
            break
        merging = len(kept) >= max_parts
        separator = 2 if merging else 0
        encoded = text.encode("utf-8")
        if separator + len(encoded) > remaining:
            text = encoded[: remaining - separator].decode("utf-8", errors="ignore").rstrip()
            truncated_at = number
        if text:
            if merging:
                merged_from = merged_from or number
                tail.append(text)
            else:
                kept.append((number, text))
        remaining -= separator + len(text.encode("utf-8"))
        if truncated_at:
            break
    if tail:
        last_number, last_text = kept[-1]
        kept[-1] = (last_number, "\n\n".join([last_text, *tail]))
    return kept, count, text_units, merged_from, truncated_at


@plugin.normalizer
def normalize(invocation: Invocation) -> NormalizerResponse:
    config = invocation.configuration
    max_input_bytes = config.get("max_input_bytes", DEFAULT_MAX_INPUT_BYTES)
    unpacked = config.get("max_unpacked_bytes", DEFAULT_MAX_UNPACKED_BYTES)
    max_parts = config.get("max_parts", DEFAULT_MAX_PARTS)
    budget = config.get("max_text_bytes", DEFAULT_MAX_TEXT_BYTES)
    include_source = config.get("include_source", True)

    source = invocation.request.input
    media_type = (source.media_type or "").split(";", 1)[0].strip().lower()
    kind = FORMATS.get(media_type)
    if not kind:
        raise TerminalError("unsupported_media_type", f"{source.media_type} is not a DOCX, PPTX or XLSX file")
    if source.size_bytes > max_input_bytes:
        raise TerminalError("file_too_large", f"the file is {source.size_bytes} bytes; max_input_bytes is {max_input_bytes}")
    data = invocation.read_input()
    if len(data) > max_input_bytes:
        raise TerminalError("file_too_large", f"the file is {len(data)} bytes; max_input_bytes is {max_input_bytes}")

    package = _Package(data, unpacked)
    if not package.has(MAIN_PARTS[kind]):
        others = [k for k, part in MAIN_PARTS.items() if k != kind and package.has(part)]
        hint = f"; it looks like a {others[0].upper()} file" if others else ""
        raise TerminalError("corrupt_file", f"the file has no {MAIN_PARTS[kind]}, so it is not a {kind.upper()} file{hint}")

    title, author = _core_properties(package)
    if title:
        encoded_title = title.encode("utf-8")
        limit = min(MAX_TITLE_BYTES, budget // 2)
        if len(encoded_title) > limit:
            title = encoded_title[:limit].decode("utf-8", errors="ignore").rstrip() or None
    title_bytes = len(title.encode("utf-8")) if title else 0
    effective_max_parts = min(max_parts, DEFAULT_MAX_PARTS - (1 if title else 0))
    kept, count, text_units, merged_from, truncated_at = _assemble(
        UNITS[kind](package), effective_max_parts, max(0, budget - title_bytes)
    )

    unit = UNIT_NAMES[kind]
    warnings: list[ResponseWarning] = []
    if merged_from:
        last = kept[-1][0]
        warnings.append(ResponseWarning(code="parts_merged", message=f"{unit}s from {merged_from} on were merged into Part {unit}-{last} (limit {effective_max_parts} Parts)"))
    if truncated_at:
        warnings.append(ResponseWarning(code="text_truncated", message=f"text after {budget} bytes was dropped, from {unit} {truncated_at} on"))

    parts: list[Part] = []
    if title:
        parts.append(Part(key="title", role="title", content=TextContent(text=title)))
    parts.extend(Part(key=f"{unit}-{number}", role="body", content=TextContent(text=text)) for number, text in kept)
    if not kept:
        if not include_source:
            raise TerminalError("no_text", f"the {kind.upper()} file has no text")
        warnings.append(ResponseWarning(code="no_text", message=f"the {kind.upper()} file has no text; only the source file is kept, and it is not searchable"))
    if include_source:
        parts.append(Part(key="source", role="source", content=BlobContent(blob_id=source.blob_id, media_type=source.media_type)))

    metadata: dict = {"source_type": "document"}
    submitted = (invocation.request.extensions or {}).get("quivr.metadata")
    if submitted and submitted.data.get("source_type"):
        metadata["source_type"] = submitted.data["source_type"]
    if author:
        metadata["author"] = [author]

    for warning in warnings:
        invocation.logger.warning(warning.message, extra={"code": warning.code})
    invocation.logger.info("normalized", extra={"format": kind, "units": count, "parts": len(parts)})
    return NormalizerResponse(
        manifest=ManifestContent(parts=parts),
        extensions={
            DOCUMENT: ExtensionEntry(schema_version="1", data={"format": kind, "unit_count": count, "text_units": text_units}),
            "quivr.metadata": ExtensionEntry(schema_version="1", data=metadata),
        },
        warnings=warnings or None,
    )
