from vikingbot.compile.ops.shuffle import compact_history


def test_history_compaction_preserves_conflicting_descriptions_and_row_scope():
    shared = {"uri": "shared", "description": "Substantial description. " * 20}
    distinct = [{"uri": "distinct", "description": t} for t in ("old rule", "new rule")]
    data = {
        "assignments": [
            {"document": "a", "history": [shared, distinct[0]]},
            {"document": "b", "history": [distinct[1], shared]},
        ]
    }
    result = compact_history(data, "Resolve shared entries by URI.")
    assert result["shared_history"] == {"shared": shared["description"]}
    assert result["assignments"][0]["history"] == [{"uri": "shared"}, distinct[0]]
    assert result["assignments"][1]["history"] == [distinct[1], {"uri": "shared"}]
    assert data["assignments"][0]["history"][0] == shared
