# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
import json
import struct

import pytest

from openviking.storage.vectordb import engine


@pytest.mark.parametrize("quant", ["float", "int8"])
def test_flat_snapshot_skips_spare_slots_and_preserves_next_offset(tmp_path, quant):
    config = {
        "CollectionName": "flat_snapshot",
        "IndexName": "default",
        "VectorIndex": {
            "IndexType": "flat",
            "ElementCount": 0,
            "MaxElementCount": 2,
            "Dimension": 4,
            "Distance": "ip",
            "Quant": quant,
        },
        "ScalarIndex": [],
    }
    index = engine.IndexEngine(json.dumps(config))
    first, last = engine.AddDataRequest(), engine.AddDataRequest()
    first.label, first.vector = 10, [1.0, 0.0, 0.0, 0.0]
    last.label, last.vector = 20, [0.0, 1.0, 0.0, 0.0]
    assert index.add_data([first, last]) == 0
    deleted = engine.DeleteDataRequest()
    deleted.label = last.label
    assert index.delete_data([deleted]) == 0
    assert index.dump(str(tmp_path)) > 0

    flat = tmp_path / "vector_index" / "index_flat.data"
    data = flat.read_bytes()
    header = struct.Struct("@NNN")
    capacity, width, count = header.unpack_from(data)
    assert (capacity, count) == (2, 1)
    start = header.size + count * width
    end = header.size + capacity * width
    assert data[start:end] == bytes(width)
    assert struct.unpack("@Q", data[end:]) == (2,)

    # Older writers filled the spare slots. The footer may also be absent.
    query = engine.SearchRequest()
    query.query, query.topk = first.vector, 2
    for footer, next_offset in [(data[end:], 2), (b"", 1)]:
        flat.write_bytes(data[:start] + b"\x01" * width + footer)
        reopened = engine.IndexEngine(str(tmp_path))
        assert reopened.search(query).labels == [first.label]
        assert reopened.add_data([last]) == 0
        assert reopened.search(query).labels == [first.label, last.label]
        output = tmp_path / f"appended-{next_offset}"
        assert reopened.dump(str(output)) > 0
        updated = (output / "vector_index" / "index_flat.data").read_bytes()
        assert struct.unpack("@Q", updated[end:]) == (next_offset + 1,)
