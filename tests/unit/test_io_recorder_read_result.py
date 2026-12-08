# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import json

import pytest

from openviking.eval.recorder.recorder import IORecorder
from openviking.storage.read_result import ReadResult


@pytest.mark.parametrize("meta", [None, {"timestamp_version": None}, {"timestamp_version": 0}])
def test_recorded_read_result_keeps_content_and_metadata(tmp_path, meta):
    record_file = tmp_path / "io.jsonl"
    recorder = IORecorder(enabled=True, record_file=str(record_file))
    content = '中文\n"quoted"\n'
    recorder.record_fs(
        operation="read_file",
        request={"uri": "viking://resources/file.md"},
        response=ReadResult(content, meta),
    )
    record = json.loads(record_file.read_text())
    assert record["success"] is True
    assert record["response"] == {"content": content, "meta": meta}
