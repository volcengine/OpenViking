# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Run native document conversion off the service event loop."""

import asyncio
import threading

import pytest

from openviking.parse.decode_budget import MiB, ProcessDecodeBudget, decode_budget
from openviking.parse.output import LocalParseOutputStore
from openviking.parse.parsers import PDFParser, ZipParser
from openviking.parse.parsers.anydoc import AnyDocParser
from openviking.parse.parsers.anydoc_converter import AnyDocConverter
from openviking.parse.parsers.media import ImageParser
from openviking_cli.utils.config.parser_config import AnydocConfig, ParserConfig


async def test_anydoc_converts_a_spreadsheet_off_event_loop_with_configured_row_limit(
    tmp_path, monkeypatch
):
    source = tmp_path / "sales.csv"
    source.write_text("Product,Revenue\nApple,11\nPear,22\nPlum,33\n", encoding="utf-8")
    loop_thread = threading.get_ident()
    convert = AnyDocConverter.convert

    def observe_conversion(converter, *args, **kwargs):
        assert threading.get_ident() != loop_thread
        return convert(converter, *args, **kwargs)

    monkeypatch.setattr(AnyDocConverter, "convert", observe_conversion)
    store = LocalParseOutputStore(str(tmp_path / "artifacts"))
    parser = AnyDocParser(anydoc_config=AnydocConfig(max_table_rows=2))

    result = await parser.parse(source, parse_output_store=store)

    assert result.source_format == "csv"
    assert result.artifact_ref is not None
    artifact = await store.read_bytes(result.artifact_ref, "sales/sales.md")
    assert b"Product" in artifact and b"Apple" in artifact
    assert b"Plum" not in artifact


async def test_decode_budget_and_parser_limits(tmp_path, monkeypatch):
    b, h, o, go, end = ProcessDecodeBudget(4), [], [], threading.Event(), threading.Event()
    kw = {"max_budget_bytes": 2, "on_handed": lambda: h.append("h"), "on_abandon": h.append}
    t1 = asyncio.create_task(b.run(3, lambda: (go.set(), end.wait(5), "x")[2], **kw))
    assert await asyncio.to_thread(go.wait, 3)
    t2 = asyncio.create_task(b.run(4, lambda: o.append(1) or 1))
    await asyncio.sleep(0.01)
    t3 = asyncio.create_task(b.run(1, lambda: o.append(2) or 2))
    await asyncio.sleep(0.02)
    assert not t3.done() and b._reserved == 2 and (t1.cancel() or True)
    with pytest.raises(asyncio.CancelledError):
        await t1
    with pytest.raises(asyncio.TimeoutError):
        await asyncio.to_thread(asyncio.run, asyncio.wait_for(b.run(1, int), 0.05))
    assert h == ["h"] and not o and (end.set() or True)
    assert (await t2, await t3, o, h) == (1, 2, [1, 2], ["h", "x"])
    for bad in (True, 0, -1, 1.5):
        for cls in (ImageParser, ZipParser):
            with pytest.raises(ValueError):
                cls(ParserConfig(max_concurrent_decode_mib=bad))
    (f := tmp_path / "a.bin").write_bytes(b"x")
    c, seen = ParserConfig(max_concurrent_decode_mib=7), []

    async def stop(s, fn, *a, max_budget_bytes, **k):
        return seen.append((max_budget_bytes, s)) or (_ for _ in ()).throw(RuntimeError("x"))

    monkeypatch.setattr(decode_budget, "run", stop)
    for fn in (PDFParser(c)._convert_local, ImageParser(c).parse, ZipParser(c).parse):
        with pytest.raises(RuntimeError):
            await fn(f)
    assert seen == [(7 * MiB, m * MiB) for m in (64, 16, 32)]
