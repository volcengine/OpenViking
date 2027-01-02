# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import pytest
from knowledge_graph import KnowledgeGraphError, generate


def test_relation_pages_render_like_flat_graph_and_validate_before_publish(tmp_path):
    entities = tmp_path / "entities"
    entities.mkdir()
    for name in ("a", "b"):
        (entities / f"{name}.md").write_text(
            f"---\nid: {name}\ntitle: {name}\n---\n", encoding="utf-8"
        )
    first = '{"from":"a","relation":"uses","to":"b","evidence":["one"]}'
    second = '{"from":"b","relation":"uses","to":"a","evidence":["two"]}'
    flat = tmp_path / "relations.jsonl"
    flat.write_text(f"{first}\n{second}\n", encoding="utf-8")
    output = generate(tmp_path, tmp_path / "graph.html")
    expected = output.read_bytes()

    pages = tmp_path / "relations"
    pages.mkdir()
    (pages / "a.md").write_text(f"```jsonl\n{first}\n```\n", encoding="utf-8")
    (pages / "b.md").write_text(f"```jsonl\n{second}\n```\n", encoding="utf-8")
    with pytest.raises(KnowledgeGraphError, match="relations[.]jsonl"):
        generate(tmp_path, output)
    flat.unlink()
    assert generate(tmp_path, output).read_bytes() == expected

    (pages / "b.md").write_text(f"```jsonl\n{first}\n```\n", encoding="utf-8")
    with pytest.raises(KnowledgeGraphError, match="b[.]md"):
        generate(tmp_path, output)
    assert output.read_bytes() == expected
