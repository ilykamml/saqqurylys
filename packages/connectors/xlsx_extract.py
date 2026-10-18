"""Read XLSX cell literals and formula source, never calculate or save a workbook."""
import datetime
import io
import json
import resource
import sys
import zipfile

import openpyxl


def main():
    resource.setrlimit(resource.RLIMIT_AS, (512 * 1024 * 1024, 512 * 1024 * 1024))
    resource.setrlimit(resource.RLIMIT_CPU, (60, 60))
    data = sys.stdin.buffer.read(32 * 1024 * 1024 + 1)
    if not data or len(data) > 32 * 1024 * 1024:
        raise ValueError("XLSX input is empty or exceeds 32 MiB")
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        entries = archive.infolist()
        if len(entries) > 10_000 or sum(entry.file_size for entry in entries) > 128 * 1024 * 1024:
            raise ValueError("XLSX ZIP inventory or expanded size limit reached")
    max_sheets, max_characters = int(sys.argv[1]), int(sys.argv[2])
    result = {"version": openpyxl.__version__, "sheets": [], "warnings": []}
    # data_only=False retains formula source, not a potentially absent/stale cache.
    workbook = openpyxl.load_workbook(io.BytesIO(data), read_only=True, data_only=False, keep_links=False)
    characters = 0
    cells = 0
    limited = False
    formulas = False
    try:
        for sheet in workbook.worksheets:
            if len(result["sheets"]) >= max_sheets:
                result["warnings"].append("XLSX sheet limit reached")
                break
            page = {"name": sheet.title, "rows": []}
            result["sheets"].append(page)
            # Do not trust producer-supplied used-range dimensions.
            sheet.reset_dimensions()
            for row_number, row in enumerate(sheet.iter_rows(), 1):
                values = []
                for cell in row:
                    cells += 1
                    if cells > 1_000_000:
                        limited = True
                        break
                    value = cell.value
                    if value is None:
                        continue
                    if cell.data_type == "f":
                        formulas = True
                        value = "[formula; not evaluated] " + (value if isinstance(value, str) else getattr(value, "text", ""))
                    elif isinstance(value, (datetime.datetime, datetime.date, datetime.time)):
                        value = value.isoformat()
                    values.append(f"{cell.coordinate}: {value}")
                text = " | ".join(values)
                if characters + len(text) + 1 > max_characters:
                    limited = True
                    break
                if text:
                    page["rows"].append({"number": row_number, "text": text})
                    characters += len(text) + 1
                if limited:
                    break
            if limited:
                result["warnings"].append("XLSX cell or text character limit reached")
                break
    finally:
        workbook.close()
    if formulas:
        result["warnings"].append("Formula source retained; formulas were not evaluated and cached results were not used")
    json.dump(result, sys.stdout, ensure_ascii=True)


if __name__ == "__main__":
    main()
