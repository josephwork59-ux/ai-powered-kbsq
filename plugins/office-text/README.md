# office-text

A Quivr normalizer for Office Open XML files: Word (`.docx`), PowerPoint
(`.pptx`) and Excel (`.xlsx`). It turns each file into text Parts so the file
is found by its words. It is built with the [Python Plugin SDK](../../sdks/python/README.md)
and needs nothing beyond the Python standard library.

## Output

| Format | Part keys | Content |
| --- | --- | --- |
| all | `title` (role `title`) | `docProps/core.xml` title, when present |
| DOCX | `section-<n>` (role `body`) | Paragraphs in order, a table row per line with cells separated by tabs, cut before each heading and past about 8 KiB |
| PPTX | `slide-<n>` (role `body`) | Each slide's text in presentation order, then `Notes: ` and its speaker notes |
| XLSX | `sheet-<n>` (role `body`) | The sheet name, then one line per row. Under a table's header row, each value is named after its column (`Storage: 50 GB · Currency: EUR`); other rows keep cells separated by tabs |
| all | `source` (role `source`) | A Blob Part referencing the input file; omitted when `include_source` is `false` |

- `n` counts every section, slide or sheet, so `slide-4` is the fourth slide
  even when slide 3 has no text.
- The Version extension `office-text.document` (schema version `1`) holds
  `format` (`docx`, `pptx` or `xlsx`), `unit_count` and `text_units`.
- The reserved `quivr.metadata` extension records `source_type: "document"`
  (or the one submitted) and the core properties' creator as `author`.
- Not read: headers, footers, footnotes, comments, charts, embedded objects
  and images. There is no OCR. Legacy binary files (`.doc`, `.ppt`, `.xls`)
  are a different format and are not routed to this plugin.

## Warnings and errors

| Case | Result |
| --- | --- |
| More units with text than `max_parts` | Later ones join the last Part. Warning `parts_merged` |
| More text than `max_text_bytes` | Reading stops once the budget is full. Warning `text_truncated` |
| No text at all | Only the `source` Part, warning `no_text`; with `include_source: false`, terminal error `no_text` |
| Input larger than `max_input_bytes`, or XML larger than `max_unpacked_bytes` once decompressed | Terminal error `file_too_large` |
| Password-protected file | Terminal error `encrypted_file` |
| Not a ZIP package, a missing main part, malformed XML, or an XML part with a DTD | Terminal error `corrupt_file` |

Office never writes a DTD, so refusing one rules out entity expansion and
external entities. The decompression budget stops ZIP bombs before they are read.

## Configuration

Every field is optional.

| Field | Default | Range | Meaning |
| --- | --- | --- | --- |
| `max_input_bytes` | 33554432 | 1024–104857600 | Largest file read |
| `max_unpacked_bytes` | 134217728 | 65536–536870912 | Largest total XML read once decompressed |
| `max_parts` | 64 | 1–64 | Section, slide or sheet Parts kept (63 with a `title`) |
| `max_text_bytes` | 131072 | 1024–262144 | UTF-8 bytes of title and body text kept in total |
| `include_source` | `true` | | Add the `source` Blob Part |

The limits of Quivr's indexing are the same as for [pdf-text](../pdf-text/README.md#limits).

## Run and test

```sh
quivr plugin dev --port 9901 plugins/office-text
python3 -m unittest discover -s tests   # from plugins/office-text, with the SDK installed
python3 scripts/make_fixtures.py        # rebuild fixtures/ after changing the builders
```
