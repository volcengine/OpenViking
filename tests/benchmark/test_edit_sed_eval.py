from __future__ import annotations

import copy
import json
from collections import Counter

import pytest

from tests.eval_edit_sed import (
    DEFAULT_DATASET,
    URI,
    build_messages,
    digest,
    execute_program,
    load_dataset,
    main_async,
    make_context,
    program_method,
    requested_after,
)

ORIGINAL = (
    'dag = workflow("Support")\nready = check("Ready")\nnote = tell("old")\nready.if_true(note)\n'
)
DATA = {
    "original_text": ORIGINAL,
    "changes": [{"start_line": 3, "end_line": 3, "replacement_text": 'note = tell("new")\n'}],
}
AFTER = ORIGINAL.replace('tell("old")', 'tell("new")')


def test_twenty_real_calls_have_frozen_provenance_and_exact_gt():
    cases = load_dataset()
    assert [c["id"] for c in cases] == [f"edit_sed_{n:03d}" for n in range(1, 21)]
    assert len({c["source"]["trace_id"] for c in cases}) == 20
    assert (
        len({digest(c["snapshot"]["before"] + "\0" + c["snapshot"]["after"]) for c in cases}) == 20
    )
    assert Counter(c["source"]["historical_mode"] for c in cases) == {"edit": 10, "sed": 10}
    for case in cases:
        assert requested_after(case["input"]) == case["snapshot"]["after"]
        assert case["snapshot"]["historical_model_input"].rstrip().endswith("=== End Messages ===")
        assert case["source"]["run"].startswith("run_airline_202610")
        assert case["source"]["field"] == "content"
        assert case["snapshot"]["historical_failure"]


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["edit", "sed"])
async def test_all_frozen_reference_programs_produce_the_exact_gt(mode):
    for case in load_dataset():
        original = case["input"]["original_text"]
        protocol, context, _ = make_context(original, mode)
        reference = case["snapshot"]["references"][mode]
        result = await execute_program(reference["program"], protocol, context)
        assert result["error"] is None, (case["id"], result["error"])
        assert result["after"] == case["snapshot"]["after"]
        assert result["method"] == reference["method"]
        assert context.read_file_contents[URI].content == original


@pytest.mark.parametrize("mode", ["edit", "sed"])
def test_current_mode_contract_and_input_only_reach_model(mode):
    case = load_dataset()[0]
    protocol, context, messages = build_messages(case["input"], mode)
    assert len(messages) == 2
    assert messages[0]["role"] == "system"
    assert messages[1]["role"] == "user"
    assert "historical_failure" not in messages[1]["content"]
    assert "historical_model_input" not in messages[1]["content"]
    assert case["snapshot"]["after"] not in messages[1]["content"]
    assert case["source"]["trace_id"] not in messages[1]["content"]
    assert protocol.edit_mode == mode
    assert URI in context.read_file_contents
    expected = "### obj.field.edit" if mode == "edit" else "### obj.field.sed"
    excluded = "### obj.field.sed" if mode == "edit" else "### obj.field.edit"
    assert expected in messages[0]["content"]
    assert excluded not in messages[0]["content"]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "mode,program",
    [
        ("edit", "experience.content.edit(search='old', replace='new')\nsdk.commit()"),
        ("sed", "experience.content.sed(r'''s/old/new/''')\nsdk.commit()"),
    ],
)
async def test_native_editors_change_only_the_frozen_in_memory_content(mode, program):
    protocol, context, _ = make_context(ORIGINAL, mode)
    result = await execute_program(program, protocol, context)
    assert result == {"method": mode, "stage": None, "error": None, "after": AFTER}
    assert context.read_file_contents[URI].content == ORIGINAL


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["edit", "sed"])
async def test_existing_overwrite_is_allowed_but_not_counted_as_native(mode):
    protocol, context, _ = make_context(ORIGINAL, mode)
    result = await execute_program(
        f"experience.content.overwrite({AFTER!r})\nsdk.commit()", protocol, context
    )
    assert result["error"] is None and result["after"] == AFTER
    assert result["method"] == "overwrite"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "mode,program,stage",
    [
        ("sed", "experience.content.edit(search='old', replace='new')", "parse_or_editor"),
        ("edit", "experience.content.sed('s/old/new/')", "parse_or_editor"),
        ("sed", "experience.content.sed('s/old/new/e')", "parse_or_editor"),
        (
            "edit",
            "experience.content.edit(search='absent', replace='new')",
            "patch_or_content_gate",
        ),
        ("edit", "sdk.read(uri='viking://other/private.md')", "format_or_scope"),
        ("sed", "sdk.create_experiences(content='new')", "format_or_scope"),
        ("edit", "experience.delete()", "format_or_scope"),
        ("edit", "sdk.commit()", "scope"),
    ],
)
async def test_errors_are_reported_without_repair_fallback_or_storage_io(mode, program, stage):
    protocol, context, _ = make_context(ORIGINAL, mode)
    result = await execute_program(program, protocol, context)
    assert result["error"]
    assert result["stage"] == stage
    assert result["after"] is None
    assert context.read_file_contents[URI].content == ORIGINAL


def test_line_ranges_preserve_eof_and_use_one_original_snapshot():
    assert requested_after(DATA) == AFTER
    data = {
        "original_text": "a\nb",
        "changes": [{"start_line": 2, "end_line": 1, "replacement_text": "x\n"}],
    }
    assert requested_after(data) == "a\nx\nb"
    data = {
        "original_text": "a\nb\n",
        "changes": [{"start_line": 3, "end_line": 2, "replacement_text": "c"}],
    }
    assert requested_after(data) == "a\nb\nc"


@pytest.mark.parametrize("start,end", [(0, 0), (True, 1), (2, 9), (3, 1)])
def test_invalid_line_ranges_are_rejected(start, end):
    data = copy.deepcopy(DATA)
    data["changes"][0].update(start_line=start, end_line=end)
    with pytest.raises(ValueError):
        requested_after(data)


def test_loader_rejects_path_escape(tmp_path):
    entry = json.loads(DEFAULT_DATASET.read_text().splitlines()[0])
    entry["input_file"] = "../elsewhere.json"
    path = tmp_path / "cases.jsonl"
    path.write_text(json.dumps(entry) + "\n")
    with pytest.raises(ValueError, match="escapes"):
        load_dataset(path)


@pytest.mark.asyncio
async def test_dry_run_does_not_initialize_a_model(monkeypatch):
    from openviking_cli.utils.config.open_viking_config import OpenVikingConfigSingleton

    def forbidden(*args, **kwargs):
        raise AssertionError("dry run must not initialize model configuration")

    monkeypatch.setattr(OpenVikingConfigSingleton, "initialize", forbidden)
    assert await main_async(["--dry-run"]) == 0


@pytest.mark.asyncio
async def test_reference_report_is_explicit_and_wrong_final_text_is_not_accepted(tmp_path):
    entry = json.loads(DEFAULT_DATASET.read_text().splitlines()[0])
    source = DEFAULT_DATASET.parent
    (tmp_path / "inputs").mkdir()
    (tmp_path / "snapshots").mkdir()
    raw_input = (source / entry["input_file"]).read_bytes()
    snapshot = json.loads((source / entry["snapshot_file"]).read_text())
    snapshot["references"]["edit"]["program"] = (
        f"experience.content.overwrite({snapshot['before']!r})\nsdk.commit()"
    )
    (tmp_path / entry["input_file"]).write_bytes(raw_input)
    raw_snapshot = json.dumps(snapshot, ensure_ascii=False).encode()
    (tmp_path / entry["snapshot_file"]).write_bytes(raw_snapshot)
    entry["snapshot_sha256"] = digest(raw_snapshot)
    path = tmp_path / "cases.jsonl"
    path.write_text(json.dumps(entry) + "\n")
    output = tmp_path.parent / (tmp_path.name + "-report.json")
    assert (
        await main_async(
            ["--dataset", str(path), "--reference", "--mode", "edit", "--output", str(output)]
        )
        == 1
    )
    report = json.loads(output.read_text())
    assert report["evaluation_mode"] == "reference"
    assert report["model"] is None
    assert report["by_mode"]["edit"]["accuracy"] == 0
    assert report["results"][0]["stage"] == "result_mismatch"


@pytest.mark.asyncio
@pytest.mark.parametrize("finish_reason,expected_exit", [("stop", 0), ("length", 1)])
async def test_model_path_disables_thinking_and_keeps_failed_raw_outputs(
    tmp_path, monkeypatch, finish_reason, expected_exit
):
    from types import SimpleNamespace
    from unittest.mock import AsyncMock

    from openviking_cli.utils import config as config_module
    from openviking_cli.utils.config.open_viking_config import OpenVikingConfigSingleton

    case = load_dataset()[0]
    program = case["snapshot"]["references"]["edit"]["program"]
    model = SimpleNamespace(
        get_completion_async=AsyncMock(
            return_value=SimpleNamespace(
                content=program, finish_reason=finish_reason, tool_calls=[]
            )
        )
    )
    cfg = SimpleNamespace(
        memory=SimpleNamespace(link_enabled=False),
        vlm=SimpleNamespace(model="offline-model-stub", get_vlm_instance=lambda: model),
    )
    monkeypatch.setattr(config_module, "get_openviking_config", lambda: cfg)
    monkeypatch.setattr(OpenVikingConfigSingleton, "initialize", lambda **kwargs: cfg)
    output = tmp_path / "report.json"
    rc = await main_async(["--mode", "edit", "--case-id", case["id"], "--output", str(output)])
    assert rc == expected_exit
    kwargs = model.get_completion_async.await_args.kwargs
    assert kwargs["thinking"] is False
    assert kwargs["tools"] == []
    assert kwargs["max_tokens"] is None
    model.get_completion_async.assert_awaited_once()
    report = json.loads(output.read_text())
    assert report["evaluation_mode"] == "model"
    row = report["results"][0]
    assert row["response"] == program
    assert row["finish_reason"] == finish_reason
    assert row["model_elapsed_seconds"] >= 0
    assert row["queue_seconds"] >= 0
    assert row["correct"] is (finish_reason == "stop")


@pytest.mark.parametrize("mode", ["edit", "sed", "overwrite"])
def test_strict_baselines_advertise_exactly_the_required_editor(mode):
    from tests.eval_edit_sed import PERMISSIVE_EDITOR_RULE

    _, _, messages = build_messages(DATA, mode, strict_method=True)
    prompt = messages[0]["content"]
    method = "edit()/drop()" if mode == "edit" else mode + "()"
    assert f"requires ONLY experience.content.{method}" in prompt
    assert PERMISSIVE_EDITOR_RULE not in prompt
    for alternative in {"edit", "sed", "overwrite"} - {mode}:
        assert f"### obj.field.{alternative}(" not in prompt
        assert f"obj.content.{alternative}(" not in prompt
    assert f"### obj.field.{mode}(" in prompt


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["edit", "sed"])
async def test_strict_native_editor_does_not_accept_overwrite(mode):
    protocol, context, _ = make_context(ORIGINAL, mode)
    result = await execute_program(
        f"experience.content.overwrite({AFTER!r})\nsdk.commit()",
        protocol,
        context,
        required_method=mode,
    )
    assert result["method"] == "overwrite"
    assert result["stage"] == "wrong_editor"
    assert result["after"] is None
    assert context.read_file_contents[URI].content == ORIGINAL


@pytest.mark.asyncio
async def test_three_strict_arms_use_the_same_input_and_keep_editor_identity(tmp_path):
    output = tmp_path / "strict_reference.json"
    rc = await main_async(
        [
            "--reference",
            "--mode",
            "all",
            "--strict-method",
            "--case-id",
            "edit_sed_011",
            "--output",
            str(output),
        ]
    )
    assert rc == 0
    report = json.loads(output.read_text())
    assert report["total"] == report["completed"] == 3
    assert set(report["by_mode"]) == {"edit", "sed", "overwrite"}
    assert report["run_settings"]["strict_method"] is True
    assert len({r["request"][1]["content"] for r in report["results"]}) == 1
    assert all(r["mode"] == r["method"] == r["required_method"] for r in report["results"])


def test_edit_range_guidance_is_method_specific_and_does_not_change_the_task():
    _, _, edit = build_messages(DATA, "edit", strict_method=True)
    _, _, sed = build_messages(DATA, "sed", strict_method=True)
    _, _, overwrite = build_messages(DATA, "overwrite", strict_method=True)
    assert "COMPLETE original range" in edit[0]["content"]
    assert "terminating newline" in edit[0]["content"]
    assert "For REPLACE, do not restore an in-range comment" in edit[0]["content"]
    assert "even if it labels unchanged code" in edit[0]["content"]
    assert "For REPLACE, do not restore" not in sed[0]["content"]
    assert "For REPLACE, do not restore" in overwrite[0]["content"]
    assert "COMPLETE original range" not in sed[0]["content"]
    assert "COMPLETE original range" not in overwrite[0]["content"]
    assert edit[1] == sed[1] == overwrite[1]


def test_sed_guidance_separates_regex_from_literal_replacement_and_line_endings():
    _, _, messages = build_messages(DATA, "sed", strict_method=True)
    prompt = messages[0]["content"]
    assert "Only the pattern is a regex" in prompt
    assert "keep dots and parentheses literal in replacement_text" in prompt
    assert "^thing[.]call[(]arg[)]$" not in prompt
    assert "Use @ as delimiter" in prompt
    assert "sed already supplies that line terminator" in prompt
    assert "replacement_text new\\n uses 7s@^.*$@new@" in prompt
    _, _, edit = build_messages(DATA, "edit", strict_method=True)
    assert "including the LAST one" not in edit[0]["content"]
    assert messages[1] == edit[1]


@pytest.mark.asyncio
@pytest.mark.parametrize("override,expected", [(None, 32768), (16384, 16384)])
async def test_overwrite_output_budget_is_per_call_and_honors_cli_override(
    tmp_path, monkeypatch, override, expected
):
    from types import SimpleNamespace
    from unittest.mock import AsyncMock

    from openviking_cli.utils import config as config_module
    from openviking_cli.utils.config.open_viking_config import OpenVikingConfigSingleton

    case = load_dataset()[0]
    program = f"experience.content.overwrite({case['snapshot']['after']!r})\nsdk.commit()"
    model = SimpleNamespace(
        get_completion_async=AsyncMock(
            return_value=SimpleNamespace(content=program, finish_reason="stop", tool_calls=[])
        )
    )
    cfg = SimpleNamespace(
        memory=SimpleNamespace(link_enabled=False),
        vlm=SimpleNamespace(
            model="offline-model-stub", max_tokens=None, get_vlm_instance=lambda: model
        ),
    )
    monkeypatch.setattr(config_module, "get_openviking_config", lambda: cfg)
    monkeypatch.setattr(OpenVikingConfigSingleton, "initialize", lambda **kwargs: cfg)
    output = tmp_path / "report.json"
    args = ["--mode", "overwrite", "--case-id", case["id"], "--output", str(output)]
    if override is not None:
        args.extend(["--max-output-tokens", str(override)])
    assert await main_async(args) == 0
    assert model.get_completion_async.await_args.kwargs["max_tokens"] == expected
    assert cfg.vlm.max_tokens is None
    assert json.loads(output.read_text())["results"][0]["max_output_tokens"] == expected


@pytest.mark.parametrize("mode", ["edit", "sed", "overwrite"])
@pytest.mark.parametrize("insertion", [False, True])
def test_exact_insertion_boundary_guidance_is_only_for_edit_insertions(mode, insertion):
    data = copy.deepcopy(DATA)
    data["changes"] = [
        {"start_line": 1, "end_line": 0 if insertion else 1, "replacement_text": "# note\n"}
    ]
    _, _, messages = build_messages(data, mode, strict_method=True)
    assert ("Keep INSERT at the exact requested boundary" in messages[0]["content"]) == (
        mode == "edit" and insertion
    )


def test_overwrite_local_string_example_stays_in_existing_method_scope():
    import ast

    prompt = build_messages(DATA, "overwrite", strict_method=True)[2][0]["content"]
    marker = (
        "Syntax-only example; substitute the actual original and replacement text:\n```python\n"
    )
    example = prompt.split(marker, 1)[1].split("\n```", 1)[0]
    tree = ast.parse(example)
    assert [(node.targets[0].id, ast.literal_eval(node.value)) for node in tree.body[:3]] == [
        ("start_1", 1),
        ("end_1", 2),
        ("source_text", "ab\n\ncd"),
    ]
    assert isinstance(tree.body[3].value.args[0], ast.BinOp)
    assert "BEFORE writing source_text" in prompt
    assert "Do not estimate or recompute offsets" in prompt
    assert program_method(example) == "overwrite"
    assert "source_text is not prebound" in prompt
    assert "punctuation mark and whitespace character unchanged" in prompt
    assert "do not correct or clarify source_text" in prompt
    for mode in ("edit", "sed"):
        assert (
            "source_text is not prebound"
            not in build_messages(DATA, mode, strict_method=True)[2][0]["content"]
        )


@pytest.mark.parametrize(
    "original,ranges,slices",
    [
        ("甲\nβ", [(1, 1)], "change 1=[0:2]"),
        ("甲\nβ", [(2, 2)], "change 1=[2:3]"),
        ("甲\nβ", [(2, 1)], "change 1=[2:2]"),
        ("甲\nβ", [(3, 2)], "change 1=[3:3]"),
        ("a\r\nb", [(1, 1), (2, 2)], "change 1=[0:3]; change 2=[3:4]"),
        ("one\n", [(2, 1)], "change 1=[4:4]"),
        ("", [(1, 0)], "change 1=[0:0]"),
        ("", [], None),
    ],
)
def test_overwrite_character_offsets_use_original_text_not_replacement(original, ranges, slices):
    data = {
        "original_text": original,
        "changes": [
            {"start_line": start, "end_line": end, "replacement_text": "new\n"}
            for start, end in ranges
        ],
    }
    prompt = build_messages(data, "overwrite", strict_method=True)[2][0]["content"]
    if slices is None:
        assert "Original character slices" not in prompt
    else:
        assert f"{slices}. Empty slices are insertions." in prompt
    data["changes"] = [dict(c, replacement_text="different") for c in data["changes"]]
    assert build_messages(data, "overwrite", strict_method=True)[2][0]["content"] == prompt
    for mode in ("edit", "sed"):
        assert (
            "Original character slices"
            not in build_messages(data, mode, strict_method=True)[2][0]["content"]
        )


@pytest.mark.asyncio
@pytest.mark.parametrize("ending", ["\n", ""])
async def test_local_string_slice_overwrite_uses_existing_sdk_without_hidden_source(ending):
    from openviking.session.memory.extraction_output_protocol.python_protocol import (
        quote_sdk_string,
    )

    original = ORIGINAL.rstrip("\n") + ending
    old = 'note = tell("old")\n'
    start = original.index(old)
    end = start + len(old)
    code = (
        f"start_1 = {start}\nend_1 = {end}\n"
        + "source_text = "
        + quote_sdk_string(original)
        + "\nexperience.content.overwrite(source_text[:start_1] + "
        + quote_sdk_string('note = tell("new")\n')
        + " + source_text[end_1:])\nsdk.commit()"
    )
    protocol, context, _ = make_context(original, "overwrite")
    result = await execute_program(code, protocol, context, required_method="overwrite")
    assert result["stage"] is None
    assert result["after"] == AFTER.rstrip("\n") + ending


def test_local_string_guidance_does_not_allow_extra_string_method_calls():
    code = "source_text = 'old'\nexperience.content.overwrite(source_text.replace('old', 'new'))"
    with pytest.raises(ValueError, match="Only existing content field writes"):
        program_method(code)


@pytest.mark.asyncio
@pytest.mark.parametrize("ending", ["\n", ""])
async def test_overwrite_adjacent_literals_preserve_exact_content_without_separators(ending):
    from openviking.session.memory.extraction_output_protocol.python_protocol import (
        quote_sdk_string,
    )

    after = AFTER.rstrip("\n") + ending
    middle = len(after) // 2
    chunks = [after[:1], after[1:middle], after[middle:]]
    code = (
        "experience.content.overwrite(\n"
        + "\n".join(quote_sdk_string(chunk) for chunk in chunks)
        + "\n)\nsdk.commit()"
    )
    protocol, context, _ = make_context(ORIGINAL, "overwrite")
    result = await execute_program(code, protocol, context, required_method="overwrite")
    assert result["stage"] is None
    assert result["after"] == after


@pytest.mark.parametrize("trailing_lfs", [0, 1, 2])
def test_overwrite_guidance_describes_only_the_original_eof(trailing_lfs):
    data = copy.deepcopy(DATA)
    data["original_text"] = data["original_text"].rstrip("\n") + "\n" * trailing_lfs
    _, _, messages = build_messages(data, "overwrite", strict_method=True)
    assert f"Original source_text trailing LF count: {trailing_lfs}." in messages[0]["content"]
    assert "including all its leading and trailing linefeeds" in messages[0]["content"]
    assert (
        "Do not trim a replacement string to match source_text's ending" in messages[0]["content"]
    )
    _, _, edit = build_messages(data, "edit", strict_method=True)
    assert "Original source_text trailing LF count" not in edit[0]["content"]
    assert edit[1] == messages[1]


@pytest.mark.parametrize("mode", ["edit", "sed"])
def test_local_editors_keep_the_python_contract_without_unrelated_sdk_preamble(mode):
    _, _, messages = build_messages(DATA, mode, strict_method=True)
    _, _, overwrite = build_messages(DATA, "overwrite", strict_method=True)
    assert "restricted DSL" in messages[0]["content"]
    assert "for EVERY string literal" not in messages[0]["content"]
    assert "for EVERY string literal" in overwrite[0]["content"]
    assert messages[1] == overwrite[1]


def test_sed_patterns_and_literal_replacements_use_the_real_engine():
    from openviking.session.memory.extraction_output_protocol.sed import substitute

    assert substitute("thing.call(arg)", "s@^thing[.]call[(]arg[)]$@updated@") == "updated"
    assert substitute("old", "1s@^.*$@thing.call(arg)@") == "thing.call(arg)"


def test_strict_sed_contract_advertises_only_safe_single_line_addresses():
    _, _, messages = build_messages(DATA, "sed", strict_method=True)
    prompt = messages[0]["content"]
    assert "positive integer before s" in prompt
    assert "distinct positive input-line addresses" in prompt
    assert "Range addresses, semicolon-separated commands, file access, exec" in prompt
    assert "Put ALL changes to content in ONE sed call" in prompt
    assert (
        "use replacement_text in ONE substitution after applying the line-terminator rule" in prompt
    )
    assert "do not first reset the line and then append" in prompt
    assert "No addresses" not in prompt
    assert "7s@^.*$@new@" in prompt


@pytest.mark.parametrize("line,ending", [(1, "LF"), (2, "NONE"), (3, "NO_SOURCE_LINE")])
def test_sed_target_terminators_are_read_from_source_not_replacement(line, ending):
    data = {
        "original_text": "first\nlast",
        "changes": [{"start_line": line, "end_line": line - 1, "replacement_text": "new\n"}],
    }
    _, _, messages = build_messages(data, "sed", strict_method=True)
    assert f"Original selected-line terminators: {line}={ending}." in messages[0]["content"]
    data["changes"][0]["replacement_text"] = "different"
    _, _, changed = build_messages(data, "sed", strict_method=True)
    assert changed[0] == messages[0]


@pytest.mark.parametrize(
    "original,script,expected",
    [
        ("old\nnext", "1s@^.*$@new@", "new\nnext"),
        ("old", r"1s@^.*$@new\n@", "new\n"),
        ("old\nnext", r"1s@^@prefix\n@", "prefix\nold\nnext"),
    ],
)
def test_sed_positive_terminator_examples_use_the_native_engine(original, script, expected):
    from openviking.session.memory.extraction_output_protocol.sed import substitute

    assert substitute(original, script) == expected


@pytest.mark.parametrize("change_count", [1, 2])
def test_sed_example_uses_only_needed_command_separators(change_count):
    import ast

    from openviking.session.memory.extraction_output_protocol.sed import substitute

    data = copy.deepcopy(DATA)
    if change_count > 1:
        data["changes"].append({"start_line": 4, "end_line": 4, "replacement_text": "next\n"})
    _, _, messages = build_messages(data, "sed", strict_method=True)
    label = "Single-command" if change_count == 1 else "Batch"
    example = messages[0]["content"].split(f"{label} example: ", 1)[1].split("). Each", 1)[0] + ")"
    script = ast.literal_eval(ast.parse(example).body[0].value.args[0])
    commands = [r"2s@^.*$@# 2. New\n# 3. Next@"]
    expected = "one\n# 2. New\n# 3. Next\nthree\nfour\n"
    if change_count > 1:
        commands.append(r"5s@^@prefix\n@")
        expected += "prefix\n"
    assert script.splitlines() == commands
    assert substitute("one\n# 1. Old\nthree\nfour\nfive", script) == expected + "five"


@pytest.mark.parametrize("terminator", ["", "\n"])
def test_sed_primary_example_preserves_the_same_target_lf_with_both_source_endings(terminator):
    import ast

    from openviking.session.memory.extraction_output_protocol.sed import substitute

    data = {
        "original_text": "one\n# 1. Old" + terminator,
        "changes": [{"start_line": 2, "end_line": 2, "replacement_text": "new\n"}],
    }
    _, _, messages = build_messages(data, "sed", strict_method=True)
    example = messages[0]["content"].split("Single-command example: ", 1)[1]
    example = example.split("). Each", 1)[0] + ")"
    script = ast.literal_eval(ast.parse(example).body[0].value.args[0])
    assert substitute(data["original_text"], script) == "one\n# 2. New\n# 3. Next\n"
    prompt = messages[0]["content"]
    if terminator:
        example_input = prompt.split("Single-command example source: ", 1)[1]
        source_literal, rest = example_input.split("; replacement_text: ", 1)
        replacement_literal, result_literal = rest.split("; result: ", 1)
        original = ast.literal_eval(source_literal)
        replacement = ast.literal_eval(replacement_literal)
        after = ast.literal_eval(result_literal.split(".\nSingle-command example: ", 1)[0])
        assert original == "head\n# 1. Old\ntail"
        assert after == "head\n# 2. New\n# 3. Next\ntail"
        assert substitute(original, script) == after
    else:
        example_input = prompt.split("First-command example input line: ", 1)[1]
        source_literal, replacement_literal = example_input.split("; replacement_text: ", 1)
        original = ast.literal_eval(source_literal)
        replacement = ast.literal_eval(
            replacement_literal.split(".\nSingle-command example: ", 1)[0]
        )
        assert original == "# 1. Old"
        assert substitute("one\n" + original, script) == "one\n" + replacement
    assert replacement == "# 2. New\n# 3. Next\n"
    data["changes"][0]["replacement_text"] = "different"
    assert build_messages(data, "sed", strict_method=True)[2][0] == messages[0]


@pytest.mark.parametrize(
    "lines,has_lf,has_none", [([1], True, False), ([2], False, True), ([1, 2], True, True)]
)
def test_sed_only_shows_terminator_rules_applicable_to_selected_source(lines, has_lf, has_none):
    data = {
        "original_text": "old\nlast",
        "changes": [
            {"start_line": line, "end_line": line, "replacement_text": "new\n"} for line in lines
        ],
    }
    _, _, messages = build_messages(data, "sed", strict_method=True)
    prompt = messages[0]["content"]
    assert ("sed already supplies that line terminator" in prompt) == has_lf
    assert ("has no implicit line terminator" in prompt) == has_none
    assert (r"7s@^.*$@new\n@" in prompt) == has_none
    assert "keep all inserted linefeeds" in prompt


def test_strict_overwrite_does_not_judge_business_validity_of_requested_text():
    _, _, messages = build_messages(DATA, "overwrite", strict_method=True)
    prompt = messages[0]["content"]
    assert "Keep all still-valid existing constraints" not in prompt
    assert "Preserve every character outside the requested changes" in prompt
    _, _, native_contract = make_context(DATA["original_text"], "overwrite")
    assert "Keep all still-valid existing constraints" in native_contract


@pytest.mark.parametrize(
    "original,start,end,full_line",
    [
        ("first\nlast", 1, 1, True),
        ("first\nlast", 2, 2, False),
        ("first\nlast", 1, 0, False),
        ("first\nlast", 1, 2, False),
        ("first\nlast", 3, 2, False),
        ("first\r\nlast", 1, 1, False),
    ],
)
def test_edit_example_has_a_literal_lf_only_for_complete_lf_lines(original, start, end, full_line):
    from openviking.session.memory.extraction_output_protocol.python_protocol import _EDIT_EXAMPLE

    data = {
        "original_text": original,
        "changes": [{"start_line": start, "end_line": end, "replacement_text": "new\n"}],
    }
    _, _, messages = build_messages(data, "edit", strict_method=True)
    assert ("Whole-line replacement example" in messages[0]["content"]) == full_line
    assert (_EDIT_EXAMPLE in messages[0]["content"]) != full_line
    data["changes"][0]["replacement_text"] = "different"
    _, _, changed = build_messages(data, "edit", strict_method=True)
    assert changed[0] == messages[0]


def test_full_line_edit_example_copies_replacement_into_a_local_before_search():
    import ast

    data = {
        "original_text": "# old\n" + ORIGINAL,
        "changes": [{"start_line": 1, "end_line": 1, "replacement_text": "# new\n# next\n"}],
    }
    prompt = build_messages(data, "edit", strict_method=True)[2][0]["content"]
    example = prompt.split("Whole-line replacement example", 1)[1].split("```python\n", 1)[1]
    example = example.split("\n```", 1)[0]
    tree = ast.parse(example)
    assert tree.body[0].targets[0].id == "replacement_1"
    assert ast.literal_eval(tree.body[0].value) == "# new\n# next\n"
    assert "replacement_1 = (\n" in example
    assert "one per replacement_text line" in prompt
    assert "Copy every supplied line exactly once; do not add lines." in prompt
    call = tree.body[1].value
    kwargs = {item.arg: item.value for item in call.keywords}
    assert ast.literal_eval(kwargs["search"]) == "# old\n"
    assert isinstance(kwargs["replace"], ast.Name)
    assert kwargs["replace"].id == "replacement_1"
    assert "do not merge original text into it" in prompt
    assert prompt.index("First copy replacement_text verbatim") < prompt.index("## Output Format")
    assert prompt.count("First copy replacement_text verbatim") == 1


@pytest.mark.asyncio
async def test_full_line_edit_example_preserves_exact_lf_through_the_native_sdk():
    data = {
        "original_text": "# old\n" + ORIGINAL,
        "changes": [{"start_line": 1, "end_line": 1, "replacement_text": "# new\n# next\n"}],
    }
    protocol, context, messages = build_messages(data, "edit", strict_method=True)
    example = messages[0]["content"].split("Whole-line replacement example", 1)[1]
    code = example.split("```python\n", 1)[1].split("```", 1)[0]
    result = await execute_program(
        code.replace("obj.content", "experience.content") + "\nsdk.commit()",
        protocol,
        context,
        required_method="edit",
    )
    assert result["error"] is None
    assert result["after"] == "# new\n# next\n" + ORIGINAL


@pytest.mark.parametrize(
    "start,end,label",
    [
        (1, 0, "INSERT before original line 1"),
        (3, 3, "REPLACE original lines 3-3 (inclusive)"),
        (1, 2, "REPLACE original lines 1-2 (inclusive)"),
    ],
)
def test_operation_labels_explain_existing_ranges_without_changing_the_task(start, end, label):
    data = copy.deepcopy(DATA)
    data["changes"] = [{"start_line": start, "end_line": end, "replacement_text": "new\n"}]
    before = copy.deepcopy(data)
    _, _, edit = build_messages(data, "edit", strict_method=True)
    _, _, sed = build_messages(data, "sed", strict_method=True)
    _, _, overwrite = build_messages(data, "overwrite", strict_method=True)
    assert f"Requested operations: {label}." in edit[0]["content"]
    assert f"Requested operations: {label}." in overwrite[0]["content"]
    assert "Requested operations:" not in sed[0]["content"]
    assert edit[1] == sed[1] == overwrite[1]
    assert data == before


@pytest.mark.asyncio
async def test_linewise_edit_guidance_preserves_empty_string_replacements():
    data = {
        "original_text": "# old\n" + ORIGINAL,
        "changes": [{"start_line": 1, "end_line": 1, "replacement_text": ""}],
    }
    protocol, context, messages = build_messages(data, "edit", strict_method=True)
    assert "Use an empty string for empty replacement_text." in messages[0]["content"]
    result = await execute_program(
        "replacement = ''\n"
        "experience.content.edit(search='# old\\n', replace=replacement)\n"
        "sdk.commit()",
        protocol,
        context,
        required_method="edit",
    )
    assert result["error"] is None
    assert result["after"] == ORIGINAL


@pytest.mark.parametrize(
    "ranges,has_insertion",
    [([(1, 1)], False), ([(1, 0)], True), ([(1, 0), (3, 3)], True), ([(1, 1), (3, 3)], False)],
)
def test_edit_comment_rule_moves_after_anchor_guidance_only_for_replacements(ranges, has_insertion):
    data = copy.deepcopy(DATA)
    data["changes"] = [
        {"start_line": start, "end_line": end, "replacement_text": "new\n"} for start, end in ranges
    ]
    prompt = build_messages(data, "edit", strict_method=True)[2][0]["content"]
    comment_rule = (
        "For REPLACE, do not restore an in-range comment omitted from replacement_text, "
        "even if it labels unchanged code following the range.\n"
    )
    assert prompt.count(comment_rule) == 1
    assert (prompt.index(comment_rule) < prompt.index("For insertion, include")) == has_insertion
    assert prompt.index(comment_rule) < prompt.index("## Output Format")


@pytest.mark.parametrize("mode", ["edit", "sed", "overwrite"])
@pytest.mark.parametrize("insertion", [False, True])
def test_shared_comment_rule_is_scoped_to_overwrite_replacements(mode, insertion):
    data = copy.deepcopy(DATA)
    data["changes"] = [
        {"start_line": 1, "end_line": 0 if insertion else 1, "replacement_text": "# new\n"}
    ]
    prompt = build_messages(data, mode, strict_method=True)[2][0]["content"]
    comment_rule = (
        "For REPLACE, do not restore an in-range comment omitted from replacement_text, "
        "even if it labels unchanged code following the range.\n"
    )
    assert prompt.count(comment_rule) == int(
        mode == "edit" or (mode == "overwrite" and not insertion)
    )
    if mode == "overwrite" and not insertion:
        assert prompt.index(comment_rule) > prompt.index("Slicing and + add no separators")


@pytest.mark.parametrize(
    "ranges,expected",
    [([(1, 1)], True), ([(2, 2)], False), ([(1, 0)], False), ([(1, 1), (2, 2)], False)],
)
def test_sed_full_context_example_only_applies_to_one_lf_replacement(ranges, expected):
    data = {
        "original_text": "first\nlast",
        "changes": [
            {"start_line": start, "end_line": end, "replacement_text": "new\n"}
            for start, end in ranges
        ],
    }
    before = copy.deepcopy(data)
    prompt = build_messages(data, "sed", strict_method=True)[2][0]["content"]
    assert ("Single-command example source:" in prompt) == expected
    data["changes"][0]["replacement_text"] = "different\n\n"
    assert build_messages(data, "sed", strict_method=True)[2][0]["content"] == prompt
    assert before["original_text"] == data["original_text"]


@pytest.mark.asyncio
@pytest.mark.parametrize("ending", ["\n", "", None])
async def test_overwrite_linewise_source_preserves_blank_lines_endings_and_offsets(ending):
    from openviking.session.memory.extraction_output_protocol.python_protocol import (
        quote_sdk_string,
    )
    from tests.eval_edit_sed import physical_lines

    original = (
        ORIGINAL.replace("\nready", "\n\nready", 1).rstrip("\n") + ending
        if ending is not None
        else ""
    )
    old = 'note = tell("old")' if original else ""
    new = 'note = tell("new")' if original else ORIGINAL
    start = original.index(old)
    end = start + len(old)
    lines = physical_lines(original)
    source_literal = (
        "(\n" + "\n".join(quote_sdk_string(line) for line in lines) + "\n)"
        if lines
        else quote_sdk_string("")
    )
    code = (
        f"start_1 = {start}\nend_1 = {end}\nsource_text = {source_literal}\n"
        f"experience.content.overwrite(source_text[:start_1] + {quote_sdk_string(new)} "
        "+ source_text[end_1:])\nsdk.commit()"
    )
    protocol, context, _ = make_context(original, "overwrite")
    result = await execute_program(code, protocol, context, required_method="overwrite")
    assert result["error"] is None
    assert result["after"] == original[:start] + new + original[end:]
