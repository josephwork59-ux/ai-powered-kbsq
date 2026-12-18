"""Unit tests for office-text. Run from plugins/office-text: python3 -m unittest discover -s tests"""
import importlib.util
import io
import json
import tempfile
import unittest
import zipfile
from pathlib import Path

from quivr_plugin.testing import expect_response, invoke_fixture

from office_text.normalizer import DOCX, PPTX, XLSX, plugin

ROOT = Path(__file__).resolve().parent.parent
FIXTURES = ROOT / "fixtures"

_spec = importlib.util.spec_from_file_location("make_fixtures", ROOT / "scripts" / "make_fixtures.py")
make_fixtures = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(make_fixtures)


def body(response):
    return [(p.key, p.content.text) for p in response.manifest.parts if p.role in ("title", "body")]


class Fixtures(unittest.TestCase):
    def test_committed_fixtures_match_the_generator(self):
        for relative, build in make_fixtures.FILES.items():
            self.assertEqual((ROOT / relative).read_bytes(), build(), f"{relative}: run python3 scripts/make_fixtures.py")


class Normalizer(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)

    def invoke(self, data: bytes, media_type: str, configuration=None):
        (self.dir / "input.bin").write_bytes(data)
        fixture = {"input": {"path": "input.bin", "media_type": media_type}}
        if configuration is not None:
            fixture["configuration"] = configuration
        path = self.dir / "fixture.json"
        path.write_text(json.dumps(fixture))
        return invoke_fixture(plugin, path)

    def error_code(self, reply):
        self.assertEqual(reply.status, 422, reply.body)
        self.assertFalse(reply.body["retryable"])
        return reply.body["code"]

    def test_word_document_is_cut_into_sections_at_headings(self):
        response = expect_response(invoke_fixture(plugin, FIXTURES / "sample-docx.json"))
        self.assertEqual(body(response), [
            ("title", "Harbour lighting plan"),
            ("section-1", "Harbour lighting plan\nThe quay lamps switch to amber at dusk."),
            ("section-2", "Budget\nReplacing the lamps costs\t42,000 per year."),
        ])
        self.assertEqual(response.manifest.parts[-1].role, "source")
        self.assertEqual(response.extensions["office-text.document"].data, {"format": "docx", "unit_count": 2, "text_units": 2})
        self.assertEqual(response.extensions["quivr.metadata"].data, {"source_type": "document", "author": ["Example Author"]})

    def test_word_table_rows_are_lines_with_tab_separated_cells(self):
        W = make_fixtures.W
        cell = lambda text: f"<w:tc><w:p><w:r><w:t>{text}</w:t></w:r></w:p></w:tc>"
        table = f"<w:tbl><w:tr>{cell('Item')}{cell('Cost')}</w:tr><w:tr>{cell('Brass polish')}{cell('310')}</w:tr></w:tbl>"
        document = f'<w:document xmlns:w="{W}"><w:body><w:p><w:r><w:t>Costs</w:t></w:r></w:p>{table}</w:body></w:document>'
        response = expect_response(self.invoke(make_fixtures.package({"word/document.xml": document}), DOCX, {"include_source": False}))
        self.assertEqual(body(response), [("section-1", "Costs\nItem\tCost\nBrass polish\t310")])

    def test_presentation_follows_slide_order_and_keeps_speaker_notes(self):
        data = make_fixtures.build_pptx([["Second"], ["First"]], notes={1: "Say hello."}, order=[1, 0])
        response = expect_response(self.invoke(data, PPTX, {"include_source": False}))
        self.assertEqual(body(response), [("slide-1", "First\n\nNotes: Say hello."), ("slide-2", "Second")])

    def test_workbook_gives_one_part_per_sheet_with_values(self):
        response = expect_response(invoke_fixture(plugin, FIXTURES / "sample-xlsx.json", configuration={"include_source": False}))
        self.assertEqual(body(response), [("sheet-1", "Routes\nRoute\tCrossings\nNorth\t12\nSouth\t9")])
        self.assertEqual(response.extensions["office-text.document"].data, {"format": "xlsx", "unit_count": 2, "text_units": 1})

    def test_table_rows_name_each_value_after_its_column_and_free_text_stays_plain(self):
        rows = [
            ["Plans"],
            ["Plan", "Storage", "Currency", "Monthly", "Yearly"],
            ["Basic", "50 GB", "EUR", 4.5, 48.300000000000004],
            ["Team", "1 TB", "", 12, 130],
            ["Notes: prices include tax", "", "", "", ""],
            ["Setup", "", "", "", "On request"],
            ["Support", "", "", "", 90],
        ]
        response = expect_response(self.invoke(make_fixtures.build_xlsx([("Prices", rows)]), XLSX, {"include_source": False}))
        self.assertEqual(body(response), [("sheet-1", "\n".join([
            "Prices",
            "Plans",
            "Plan\tStorage\tCurrency\tMonthly\tYearly",
            "Plan: Basic · Storage: 50 GB · Currency: EUR · Monthly: 4.5 · Yearly: 48.3",
            "Plan: Team · Storage: 1 TB · Monthly: 12 · Yearly: 130",
            "Notes: prices include tax",
            "Setup\t\t\t\tOn request",
            "Support\t\t\t\t90",
        ]))])

    def test_units_beyond_the_limit_join_the_last_part(self):
        data = make_fixtures.build_pptx([[f"Slide {n}"] for n in range(1, 6)])
        response = expect_response(self.invoke(data, PPTX, {"max_parts": 2, "include_source": False}))
        self.assertEqual(body(response), [("slide-1", "Slide 1"), ("slide-2", "Slide 2\n\nSlide 3\n\nSlide 4\n\nSlide 5")])
        self.assertEqual([w.code for w in response.warnings], ["parts_merged"])

    def test_text_beyond_the_budget_is_dropped(self):
        data = make_fixtures.build_xlsx([(f"S{n}", [["x" * 900]]) for n in range(5)])
        response = expect_response(self.invoke(data, XLSX, {"max_text_bytes": 2000, "include_source": False}))
        self.assertLessEqual(sum(len(text.encode()) for _, text in body(response)), 2000)
        self.assertEqual([w.code for w in response.warnings], ["text_truncated"])

    def test_a_file_without_text_keeps_only_its_source(self):
        response = expect_response(self.invoke(make_fixtures.build_docx([]), DOCX))
        self.assertEqual([p.key for p in response.manifest.parts], ["source"])
        self.assertEqual([w.code for w in response.warnings], ["no_text"])
        self.assertEqual(self.error_code(self.invoke(make_fixtures.build_docx([]), DOCX, {"include_source": False})), "no_text")

    def test_unreadable_inputs_are_terminal_errors(self):
        cases = {
            "not a zip": (b"plain text, not a package", DOCX, "corrupt_file"),
            "password protected": (b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1" + b"\0" * 64, DOCX, "encrypted_file"),
            "wrong format": (make_fixtures.sample_xlsx(), DOCX, "corrupt_file"),
            "a DTD": (make_fixtures.package({"word/document.xml": '<!DOCTYPE x [<!ENTITY a "b">]><x>&a;</x>'}), DOCX, "corrupt_file"),
        }
        for name, (data, media_type, code) in cases.items():
            with self.subTest(name):
                self.assertEqual(self.error_code(self.invoke(data, media_type)), code)

    def test_decompressed_size_is_bounded(self):
        bomb = io.BytesIO()
        with zipfile.ZipFile(bomb, "w", zipfile.ZIP_DEFLATED) as archive:
            archive.writestr("word/document.xml", b"<w:document>" + b" " * 2_000_000 + b"</w:document>")
        self.assertLess(len(bomb.getvalue()), 65536)
        reply = self.invoke(bomb.getvalue(), DOCX, {"max_unpacked_bytes": 65536})
        self.assertEqual(self.error_code(reply), "file_too_large")


if __name__ == "__main__":
    unittest.main()
