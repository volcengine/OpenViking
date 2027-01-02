# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import re
from copy import copy

MAX_TABLE_GRID_CELLS = 100_000
MAX_TABLE_EXPANDED_CHARS = 400_000


def combine_headers(rows) -> list[str]:
    return [" / ".join(dict.fromkeys(v for v in col if v)) for col in zip(*rows, strict=False)]


def _norm_br(raw: str) -> str:
    return "<br>".join(filter(None, (" ".join(p.split()) for p in raw.split("\x00"))))


def _cell_text(cell):
    cell = copy(cell)
    for t in reversed(cell.find_all("table")):
        rows = [r.find_all(["th", "td"], recursive=False) for r in t.find_all("tr")]
        flat = (" / ".join(c.get_text(" ", strip=True) for c in cs) for cs in rows)
        t.replace_with(" ".join(filter(None, flat)))
    for br in cell.find_all("br"):
        br.replace_with("\x00")
    for img in cell.find_all("img", src=True):
        alt = img.get("alt", "").replace("]", r"\]")
        img.replace_with(f"![{alt}]({img['src'].replace('|', '%7C')})")
    for code in cell.find_all("code"):
        if text := " ".join(code.get_text().replace("\x00", " ").split()):
            f = "`" * (1 + max(map(len, re.findall(r"`+", text)), default=0))
            p = " " if "`" in (text[0], text[-1]) else ""
            code.replace_with(f"{f}{p}{text}{p}{f}")
        else:
            code.decompose()
    for a in cell.find_all("a", href=True):
        href = a["href"].replace("|", "%7C")
        a.replace_with(f"[{_norm_br(a.get_text()) or href}]({href})")
    return re.sub(r"(\\*)\|", lambda m: "\\" * (2 * len(m[1]) + 1) + "|", _norm_br(cell.get_text()))


def _span(val: str, limit: int) -> int:
    return limit + 1 if len(val) > 8 else (max(1, int(val)) if val.isdecimal() else 1)


def expand_html_table_grid(
    table, max_cells: int = MAX_TABLE_GRID_CELLS, max_chars: int = MAX_TABLE_EXPANDED_CHARS
) -> str:
    from bs4 import BeautifulSoup

    root = BeautifulSoup(table, "html.parser").find("table") if isinstance(table, str) else table
    if not root or root.name != "table":
        return ""
    rows = [tr for tr in root.find_all("tr") if tr.find_parent("table") is root]
    height, width, headers, chars, grid = len(rows), 0, 0, 0, {}

    def plain():
        return "\n".join(
            filter(None, (" ".join(r.get_text(" ", strip=True).split()) for r in rows))
        )

    if height > max_cells:
        return plain()
    groups = [r.find_parent(["thead", "tbody", "tfoot", "table"]) for r in rows]
    for y, row in enumerate(rows):
        cells = row.find_all(["th", "td"], recursive=False)
        is_th = groups[y].name == "thead" or (bool(cells) and all(c.name == "th" for c in cells))
        headers += int(y == headers and is_th)
        rem = next((k for k in range(y + 1, height) if groups[k] is not groups[y]), height) - y
        x = 0
        for cell in cells:
            while (y, x) in grid:
                x += 1
            vw, vh = str(cell.get("colspan", "")).strip(), str(cell.get("rowspan", "")).strip()
            w, h = _span(vw, max_cells), rem if vh == "0" else min(rem, _span(vh, max_cells))
            width = max(width, x + w)
            if width * height > max_cells or len(grid) + w * h > max_cells:
                return plain()
            slots = {(i, j) for i in range(y, y + h) for j in range(x, x + w)}
            txt = _cell_text(cell)
            chars += len(txt) * len(slots)
            if chars > max_chars or any(pos in grid for pos in slots):
                return plain()
            grid.update(dict.fromkeys(slots, txt))
    if not width:
        return plain()
    m, hr = [[grid.get((i, j), "") for j in range(width)] for i in range(height)], max(1, headers)
    out = [combine_headers(m[:hr]), ["---"] * width, *m[hr:]]
    return "\n".join("| " + " | ".join(r) + " |" for r in out)
