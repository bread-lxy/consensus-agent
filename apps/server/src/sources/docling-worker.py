"""Bounded, single-document Docling adapter. stdout is reserved for JSON."""
import contextlib
import json
import pathlib
import sys


def convert(path):
    try:
        with contextlib.redirect_stdout(sys.stderr):
            from docling.document_converter import DocumentConverter
            from docling_core.types.doc import TableItem
    except ImportError:
        return {"ok": False, "code": "DOCLING_NOT_INSTALLED"}
    with contextlib.redirect_stdout(sys.stderr):
        result = DocumentConverter().convert(path, max_num_pages=300, max_file_size=50 * 1024 * 1024)
        if str(result.status).split(".")[-1].lower() not in ("success", "partial_success"):
            return {"ok": False, "code": "PARSE_FAILED"}
        # Partial extraction is surfaced explicitly instead of silently publishing missing pages.
        if str(result.status).split(".")[-1].lower() == "partial_success":
            return {"ok": False, "code": "DOCLING_PARTIAL_DOCUMENT"}
        document = result.document
        parts = []
        locators = []
        offset = 0
        for item, _level in document.iterate_items():
            is_table = isinstance(item, TableItem)
            text = item.export_to_markdown(doc=document) if is_table else getattr(item, "text", "")
            if not text or not text.strip():
                continue
            pages = sorted({int(prov.page_no) for prov in getattr(item, "prov", [])})
            # JavaScript readers address UTF-16 code units, not Python Unicode code points.
            width = len(text.encode("utf-16-le")) // 2
            locator = {"kind": "table" if is_table else "text", "ref": str(item.self_ref), "pages": pages, "start": offset, "end": offset + width}
            if is_table:
                locator["cells"] = [{"row": cell.start_row_offset_idx, "column": cell.start_col_offset_idx, "text": cell.text} for cell in item.data.table_cells]
            locators.append(locator)
            parts.append(text)
            offset += width + 2
        return {"ok": True, "content": "\n\n".join(parts), "locators": locators, "pageCount": len(document.pages)}


if __name__ == "__main__":
    try:
        path = pathlib.Path(sys.argv[1])
        if not path.is_file() or path.suffix.lower() != ".pdf":
            output = {"ok": False, "code": "INVALID_DOCUMENT"}
        else:
            output = convert(path)
    except Exception:
        output = {"ok": False, "code": "PARSE_FAILED"}
    sys.stdout.write(json.dumps(output, ensure_ascii=False))
