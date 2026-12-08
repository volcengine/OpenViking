"""LibreOffice helpers: recalculate a workbook and render its values.

openpyxl has no formula engine, so a formula it saved reads back as ``None`` until
another program recalculates the file.
"""

from __future__ import annotations

import os
import shutil
import subprocess
import tempfile
from pathlib import Path

import openpyxl
from openpyxl.utils.cell import range_boundaries

_SOFFICE_CANDIDATES = (
    "soffice",
    "libreoffice",
    "/Applications/LibreOffice.app/Contents/MacOS/soffice",
)
_RENDER_MAX_SHEETS = 20
_RENDER_MAX_CELLS = 500
_RENDER_MAX_CHARS = 200


def find_soffice() -> str | None:
    override = os.getenv("SSB_SOFFICE_BIN")
    for candidate in (override,) if override else _SOFFICE_CANDIDATES:
        path = shutil.which(candidate)
        if path:
            return path
    return None


def recalc_workbook(path: Path, *, timeout: int = 120) -> str:
    """Recalculate ``path`` in place. Return an error message, or "" on success."""
    soffice = find_soffice()
    if soffice is None:
        return "LibreOffice not found"
    with tempfile.TemporaryDirectory(prefix="ssb_recalc_") as temp_dir:
        command = [
            soffice,
            # Concurrent soffice processes cannot share one user profile.
            f"-env:UserInstallation=file://{temp_dir}/profile",
            "--headless",
            "--calc",
            "--convert-to",
            "xlsx:Calc MS Excel 2007 XML",
            "--outdir",
            f"{temp_dir}/out",
            str(path),
        ]
        try:
            process = subprocess.run(
                command,
                stdin=subprocess.DEVNULL,
                capture_output=True,
                text=True,
                errors="replace",
                timeout=timeout,
            )
        except (OSError, subprocess.TimeoutExpired) as exc:
            return f"{type(exc).__name__}: {exc}"[:300]
        converted = Path(temp_dir, "out", f"{path.stem}.xlsx")
        if not converted.exists():
            return f"LibreOffice wrote no file: {(process.stderr or process.stdout).strip()[-300:]}"
        shutil.move(converted, path)
    return ""


def render_workbook_values(
    path: Path,
    *,
    sheet: str | None = None,
    cell_range: str | None = None,
    timeout: int = 120,
) -> str:
    """Return the non-empty cells of a recalculated copy of ``path`` as text."""
    bounds = None
    if cell_range:
        try:
            bounds = range_boundaries(cell_range)
        except ValueError:
            return f"Error: invalid cell_range {cell_range!r} (use A1-style, e.g. 'A1:D20')."
    with tempfile.TemporaryDirectory(prefix="ssb_render_") as temp_dir:
        copy = Path(temp_dir, path.name)
        shutil.copy2(path, copy)
        error = recalc_workbook(copy, timeout=timeout)
        if error:
            return f"Error: could not recalculate the workbook ({error})."
        formulas = openpyxl.load_workbook(copy)
        values = openpyxl.load_workbook(copy, data_only=True)

    sheets = formulas.sheetnames
    if sheet:
        if sheet not in sheets:
            return f"Error: sheet {sheet!r} not found. Available sheets: {', '.join(sheets)}."
        sheets = [sheet]
    lines: list[str] = []
    count = 0
    truncated = len(sheets) > _RENDER_MAX_SHEETS
    for name in sheets[:_RENDER_MAX_SHEETS]:
        sheet_lines = []
        for cell in _cells(formulas[name], bounds):
            if count >= _RENDER_MAX_CELLS:
                truncated = True
                break
            value = _clip(values[name][cell.coordinate].value)
            if isinstance(cell.value, str) and cell.value.startswith("="):
                sheet_lines.append(f"{cell.coordinate}  {_clip(cell.value)}  -> {value}")
            else:
                sheet_lines.append(f"{cell.coordinate}  {value}")
            count += 1
        if sheet_lines:
            lines += [f"# Sheet: {name}", *sheet_lines, ""]
    if not lines:
        return "(no non-empty cells in the requested range)"
    text = "\n".join(lines).rstrip()
    if truncated:
        text += (
            f"\n\n[truncated: showing at most {_RENDER_MAX_CELLS} cells across "
            f"{_RENDER_MAX_SHEETS} sheets; narrow with 'sheet' or 'cell_range']"
        )
    return text


def _cells(worksheet, bounds):
    for row in worksheet.iter_rows():
        for cell in row:
            if cell.value is None:
                continue
            if bounds is not None:
                min_column, min_row, max_column, max_row = bounds
                if not (
                    (min_column or 1) <= cell.column <= (max_column or cell.column)
                    and (min_row or 1) <= cell.row <= (max_row or cell.row)
                ):
                    continue
            yield cell


def _clip(value) -> str:
    text = "" if value is None else str(value)
    return text if len(text) <= _RENDER_MAX_CHARS else text[:_RENDER_MAX_CHARS] + "…"
