"""Build the committed fixtures: python3 scripts/make_fixtures.py (from plugins/office-text).

The builders write minimal, valid Office Open XML packages with fixed ZIP dates,
so the bytes are the same on every run. Tests import them to build variants.
"""
from __future__ import annotations

import io
import zipfile
from pathlib import Path
from xml.sax.saxutils import escape

ROOT = Path(__file__).resolve().parent.parent
REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
PKG_REL = "http://schemas.openxmlformats.org/package/2006/relationships"
W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
A = "http://schemas.openxmlformats.org/drawingml/2006/main"
P = "http://schemas.openxmlformats.org/presentationml/2006/main"
S = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
DATE = (2026, 1, 1, 0, 0, 0)


def package(parts: dict[str, str | bytes]) -> bytes:
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as archive:
        for name, content in parts.items():
            info = zipfile.ZipInfo(name, DATE)
            info.compress_type = zipfile.ZIP_DEFLATED
            archive.writestr(info, content.encode("utf-8") if isinstance(content, str) else content)
    return out.getvalue()


def core(title: str | None = None, author: str | None = None) -> str:
    fields = ""
    if title:
        fields += f"<dc:title>{escape(title)}</dc:title>"
    if author:
        fields += f"<dc:creator>{escape(author)}</dc:creator>"
    return ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" '
            f'xmlns:dc="http://purl.org/dc/elements/1.1/">{fields}</cp:coreProperties>')


def rels(targets: list[tuple[str, str, str]]) -> str:
    body = "".join(f'<Relationship Id="{i}" Type="{REL}/{t}" Target="{escape(target)}"/>' for i, t, target in targets)
    return f'<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="{PKG_REL}">{body}</Relationships>'


def build_docx(paragraphs: list[tuple[str, str]], title: str | None = None, author: str | None = None) -> bytes:
    """paragraphs: (style, text); style "" for body text, "Heading1" for a heading. A tab in text becomes w:tab."""
    body = ""
    for style, text in paragraphs:
        props = f'<w:pPr><w:pStyle w:val="{style}"/></w:pPr>' if style else ""
        runs = "<w:tab/>".join(f'<w:t xml:space="preserve">{escape(chunk)}</w:t>' for chunk in text.split("\t"))
        body += f"<w:p>{props}<w:r>{runs}</w:r></w:p>"
    document = f'<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="{W}"><w:body>{body}</w:body></w:document>'
    parts = {"word/document.xml": document}
    if title or author:
        parts["docProps/core.xml"] = core(title, author)
    return package(parts)


def _shape(paragraphs: list[str], placeholder: str = "") -> str:
    ph = f'<p:nvSpPr><p:nvPr><p:ph type="{placeholder}"/></p:nvPr></p:nvSpPr>' if placeholder else ""
    text = "".join(f"<a:p><a:r><a:t>{escape(p)}</a:t></a:r></a:p>" for p in paragraphs)
    return f"<p:sp>{ph}<p:txBody>{text}</p:txBody></p:sp>"


def build_pptx(slides: list[list[str]], notes: dict[int, str] | None = None, order: list[int] | None = None) -> bytes:
    """slides: the text paragraphs of each slide file; order: file indexes in presentation order."""
    notes = notes or {}
    order = order if order is not None else list(range(len(slides)))
    parts: dict[str, str] = {}
    for index, paragraphs in enumerate(slides, start=1):
        parts[f"ppt/slides/slide{index}.xml"] = (
            f'<?xml version="1.0" encoding="UTF-8"?><p:sld xmlns:p="{P}" xmlns:a="{A}"><p:cSld><p:spTree>'
            f"{_shape(paragraphs)}</p:spTree></p:cSld></p:sld>")
        if index - 1 in notes:
            parts[f"ppt/slides/_rels/slide{index}.xml.rels"] = rels([("rId1", "notesSlide", f"../notesSlides/notesSlide{index}.xml")])
            parts[f"ppt/notesSlides/notesSlide{index}.xml"] = (
                f'<?xml version="1.0" encoding="UTF-8"?><p:notes xmlns:p="{P}" xmlns:a="{A}"><p:cSld><p:spTree>'
                f'{_shape([], "sldImg")}{_shape([notes[index - 1]], "body")}{_shape([str(index)], "sldNum")}'
                "</p:spTree></p:cSld></p:notes>")
    ids = "".join(f'<p:sldId id="{256 + n}" r:id="rId{i + 1}"/>' for n, i in enumerate(order))
    parts["ppt/presentation.xml"] = (
        f'<?xml version="1.0" encoding="UTF-8"?><p:presentation xmlns:p="{P}" xmlns:r="{REL}">'
        f"<p:sldIdLst>{ids}</p:sldIdLst></p:presentation>")
    parts["ppt/_rels/presentation.xml.rels"] = rels([(f"rId{i + 1}", "slide", f"slides/slide{i + 1}.xml") for i in range(len(slides))])
    return package(parts)


def build_xlsx(sheets: list[tuple[str, list[list[str | int | float]]]]) -> bytes:
    """sheets: (name, rows); strings go to sharedStrings, numbers stay numbers ("" leaves a blank cell)."""
    shared: list[str] = []
    parts: dict[str, str] = {}
    for index, (_, rows) in enumerate(sheets, start=1):
        xml_rows = ""
        for r, row in enumerate(rows, start=1):
            cells = ""
            for column, value in enumerate(row):
                ref = f'r="{chr(65 + column)}{r}"'
                if value == "":
                    continue
                if isinstance(value, (int, float)):
                    cells += f"<c {ref}><v>{value!r}</v></c>" if isinstance(value, float) else f"<c {ref}><v>{value}</v></c>"
                else:
                    if value not in shared:
                        shared.append(value)
                    cells += f'<c {ref} t="s"><v>{shared.index(value)}</v></c>'
            xml_rows += f'<row r="{r}">{cells}</row>'
        parts[f"xl/worksheets/sheet{index}.xml"] = (
            f'<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="{S}"><sheetData>{xml_rows}</sheetData></worksheet>')
    items = "".join(f"<si><t>{escape(s)}</t></si>" for s in shared)
    parts["xl/sharedStrings.xml"] = f'<?xml version="1.0" encoding="UTF-8"?><sst xmlns="{S}">{items}</sst>'
    listed = "".join(f'<sheet name="{escape(name)}" sheetId="{i}" r:id="rId{i}"/>' for i, (name, _) in enumerate(sheets, start=1))
    parts["xl/workbook.xml"] = (
        f'<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="{S}" xmlns:r="{REL}"><sheets>{listed}</sheets></workbook>')
    parts["xl/_rels/workbook.xml.rels"] = rels([(f"rId{i}", "worksheet", f"worksheets/sheet{i}.xml") for i in range(1, len(sheets) + 1)])
    return package(parts)


def sample_docx() -> bytes:
    return build_docx(
        [("Title", "Harbour lighting plan"), ("", "The quay lamps switch to amber at dusk."),
         ("Heading1", "Budget"), ("", "Replacing the lamps costs\t42,000 per year.")],
        title="Harbour lighting plan", author="Example Author")


def sample_pptx() -> bytes:
    return build_pptx([["Quarterly review"], ["Ferry routes", "Two new crossings"]], notes={1: "Mention the winter timetable."})


def sample_xlsx() -> bytes:
    return build_xlsx([("Routes", [["Route", "Crossings"], ["North", 12], ["South", 9]]), ("Empty", [])])


FILES = {"fixtures/sample.docx": sample_docx, "fixtures/sample.pptx": sample_pptx, "fixtures/sample.xlsx": sample_xlsx}

if __name__ == "__main__":
    for relative, build in FILES.items():
        (ROOT / relative).write_bytes(build())
        print(relative)
