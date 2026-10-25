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


@pytest.mark.asyncio
@pytest.mark.parametrize("existing", [False, True])
@pytest.mark.parametrize("output_format", ["python", "json"])
async def test_real_prefetch_projects_source_only_for_existing_python_updates(
    monkeypatch, existing, output_format
):
    from types import SimpleNamespace

    from openviking.session.memory.experience import experience_context as provider_module
    from openviking.session.memory.experience.experience_context import (
        AgentExperienceContextProvider,
        _experience_prefetch_code,
        _experience_read_values,
    )
    from openviking.session.memory.extraction_output_protocol import (
        create_extraction_output_protocol,
    )
    from openviking.session.memory.tools import MemoryEvalFunction, MemoryEvalTool
    from openviking.session.train import Case, Rubric, Trajectory
    from openviking.session.train.components.trajectory_observation import TRAJECTORY_FORMAT
    from tests.session.train.test_fakes import render_trajectory_template

    _, context, _ = make_context(ORIGINAL, "sed")
    if not existing:
        context.read_file_contents.clear()
    protocol = create_extraction_output_protocol(output_format, python_edit_mode="sed")
    protocol.render_contract(context)
    read_calls, codes = [], []

    async def read(ctx, kwargs):
        read_calls.append(kwargs)
        assert kwargs == {"uri": URI}
        if not existing:
            return {"error": "File not found: " + URI}
        return _experience_read_values(context.read_file_contents[URI])

    evaluator = MemoryEvalTool()
    read_spec = MemoryEvalFunction(
        name="read",
        signature="read(uri)",
        description="fixed frozen snapshot",
        allowed_arguments=frozenset({"uri"}),
        required_arguments=frozenset({"uri"}),
        kind="read",
        executor=read,
    )
    eval_context = SimpleNamespace(
        memory_eval_bindings={}, memory_eval_functions={"read": read_spec}
    )

    async def evaluate(code):
        codes.append(code)
        return await evaluator._execute_restricted(eval_context, code=code)

    cfg = SimpleNamespace(memory=MemoryConfig(extraction_output_format=output_format))
    monkeypatch.setattr(provider_module, "get_openviking_config", lambda: cfg)
    trajectory = Trajectory(
        name="frozen",
        uri="viking://user/default/memories/trajectories/frozen.md",
        outcome="failure",
        content="# Session Context\n\n# Trajectory\n\n1. A failed action.\n",
        metadata={"case_name": "airline_customer_service", "trajectory_format": TRAJECTORY_FORMAT},
    )
    trajectory.content = render_trajectory_template(trajectory)
    provider = AgentExperienceContextProvider(
        messages=[],
        case=Case("airline_customer_service", "signature", {}, Rubric("r", "", [])),
        target_uri=URI,
        source_session_uri="viking://session/frozen",
        exp_oid="a" * 40 if existing else None,
        trajectories=[trajectory],
    )
    provider._eval_memory = evaluate
    tool_messages = await provider.prefetch()
    rendered = protocol.render_prefetch_messages(tool_messages, context)
    messages = provider.format_prefetch_messages(rendered)
    bind_content = existing and output_format == "python"
    assert codes == [_experience_prefetch_code(URI, bind_content=bind_content)]
    assert len(read_calls) == 1  # Projection adds no read, write or model request.
    if bind_content:
        assert protocol.get_memory_eval_bindings(context)["original_content"] == ORIGINAL
        assert (
            "Value variables (already defined): original_content" in protocol.render_binding_index()
        )
        assert ORIGINAL not in protocol.render_binding_index()
        from openviking.session.memory.utils.line_numbers import (
            render_source_index,
            source_line_offsets,
        )

        assert protocol.get_memory_eval_bindings(context)["original_line_starts"] == [
            0,
            *source_line_offsets(ORIGINAL),
        ]
        assert protocol.get_memory_eval_bindings(context)[
            "original_line_ends"
        ] == source_line_offsets(ORIGINAL)
        assert sum(m["content"].count(render_source_index(ORIGINAL)) for m in messages) == 1
        assert any(
            "`original_line_starts` and `original_line_ends`" in m["content"] for m in messages
        )
        code = (
            "experience.content.overwrite(original_content.replace('old', 'new', 1))\nsdk.commit()"
        )
        result = await execute_program(code, protocol, context)
        assert result["error"] is None and result["after"] == AFTER
        _, error = protocol.parse("original_content = 'replacement'\nsdk.commit()", context)
        assert error is None  # A local shadow does not mutate the trusted snapshot.
        assert protocol.get_memory_eval_bindings(context)["original_content"] == ORIGINAL
        assert context.read_file_contents[URI].content == ORIGINAL
    else:
        assert not any(
            "`original_line_starts` and `original_line_ends`" in m["content"] for m in messages
        )
        assert "original_content" not in protocol.render_binding_index()
        assert "original_content" not in codes[0]


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["edit", "sed", "overwrite"])
async def test_eval_reuses_the_native_source_projection_without_copying_the_source(mode):
    protocol, context, messages = build_messages(DATA, mode)
    assert protocol.get_memory_eval_bindings(context)["original_content"] == ORIGINAL
    assert "Value variables (already defined): original_content" in protocol.render_binding_index()
    from openviking.session.memory.utils.line_numbers import render_source_index

    assert sum(m["content"].count(render_source_index(ORIGINAL)) for m in messages) == 1
    code = "experience.content.overwrite(original_content.replace('old', 'new', 1))\nsdk.commit()"
    assert ORIGINAL not in code
    result = await execute_program(code, protocol, context)
    assert result["error"] is None and result["after"] == AFTER
    assert context.read_file_contents[URI].content == ORIGINAL


@pytest.mark.asyncio
async def test_source_index_can_execute_all_frozen_edits_without_copying_the_source():
    from openviking.session.memory.extraction_output_protocol.python_protocol import (
        quote_sdk_string,
    )

    for case in load_dataset():
        protocol, context, _ = build_messages(case["input"], "sed")
        pieces, cursor = [], 0
        for change in case["input"]["changes"]:
            start, end = change["start_line"], change["end_line"]
            pieces.extend(
                [
                    f"original_content[original_line_ends[{cursor}]:original_line_starts[{start}]]",
                    quote_sdk_string(change["replacement_text"]),
                ]
            )
            cursor = end
        pieces.append(f"original_content[original_line_ends[{cursor}]:]")
        program = "experience.content.overwrite(" + " + ".join(pieces) + ")\nsdk.commit()"
        result = await execute_program(program, protocol, context)
        assert result["error"] is None, (case["id"], result["error"])
        assert result["after"] == case["snapshot"]["after"]
        assert context.read_file_contents[URI].content == case["input"]["original_text"]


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
        ("edit", "sdk.read(uri='viking://other/private.md')", "parse_or_editor"),
        ("sed", "sdk.create_experiences(content='new')", "parse_or_editor"),
        ("edit", "experience.delete()", "scope"),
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
    assert report["run_settings"]["editor_contract_source"] == "production"
    row = report["results"][0]
    assert row["response"] == program
    assert row["finish_reason"] == finish_reason
    assert row["model_elapsed_seconds"] >= 0
    assert row["queue_seconds"] >= 0
    assert row["correct"] is (finish_reason == "stop")


@pytest.mark.parametrize("mode", ["edit", "sed", "overwrite"])
def test_strict_method_restriction_is_rendered_by_the_production_protocol(mode):
    from tests.eval_edit_sed import PERMISSIVE_EDITOR_RULE

    protocol, context, messages = build_messages(DATA, mode, strict_method=True)
    prompt = messages[0]["content"]
    assert protocol.render_contract(context) in prompt
    method = "edit()/drop()" if mode == "edit" else mode + "()"
    assert f"requires ONLY experience.content.{method}" in prompt
    assert PERMISSIVE_EDITOR_RULE not in prompt
    assert f"### obj.field.{mode}(" in prompt
    expected = {"edit", "drop"} if mode == "edit" else {mode}
    assert set(protocol.field_write_methods) == expected
    for other in {"edit", "drop", "sed", "overwrite"} - expected:
        assert f"### obj.field.{other}(" not in prompt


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


@pytest.mark.asyncio
async def test_local_string_helpers_use_production_validation():
    code = (
        f"source_text = {ORIGINAL!r}\n"
        "experience.content.overwrite(source_text.replace('old', 'new', 1))\nsdk.commit()"
    )
    assert program_method(code) == "overwrite"
    protocol, context, _ = make_context(ORIGINAL, "overwrite")
    result = await execute_program(code, protocol, context, required_method="overwrite")
    assert result["error"] is None and result["after"] == AFTER


@pytest.mark.asyncio
async def test_unknown_helper_is_rejected_by_production_without_executing_it():
    protocol, context, _ = make_context(ORIGINAL, "overwrite")
    result = await execute_program(
        "source_text = open('/tmp/forbidden')\nexperience.content.overwrite(source_text)",
        protocol,
        context,
        required_method="overwrite",
    )
    assert result["stage"] == "parse_or_editor"
    assert "not allowed" in result["error"]
    assert result["after"] is None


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


def test_sed_patterns_and_literal_replacements_use_the_real_engine():
    from openviking.session.memory.extraction_output_protocol.sed import substitute

    assert substitute("thing.call(arg)", "s@^thing[.]call[(]arg[)]$@updated@") == "updated"
    assert substitute("old", "1s@^.*$@thing.call(arg)@") == "thing.call(arg)"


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


@pytest.mark.asyncio
async def test_local_empty_string_replacement_uses_existing_sdk():
    data = {
        "original_text": "# old\n" + ORIGINAL,
        "changes": [{"start_line": 1, "end_line": 1, "replacement_text": ""}],
    }
    protocol, context, _ = build_messages(data, "edit", strict_method=True)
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


@pytest.mark.parametrize("mode", ["edit", "sed", "overwrite"])
@pytest.mark.parametrize("strict", [False, True])
def test_eval_uses_complete_production_contract_verbatim(mode, strict):
    from tests.eval_edit_sed import INSTRUCTION, PERMISSIVE_EDITOR_RULE

    protocol, context, messages = build_messages(DATA, mode, strict_method=strict)
    instruction = INSTRUCTION
    if strict or mode == "overwrite":
        method = "edit()/drop()" if mode == "edit" else mode + "()"
        instruction = instruction.replace(
            PERMISSIVE_EDITOR_RULE,
            f"This baseline requires ONLY experience.content.{method} for writing. "
            "Other editor methods documented in the generic SDK contract are NOT allowed "
            "for this task. Do not switch methods when an edit is difficult.\n",
        )
    assert messages[0]["content"] == (
        instruction
        + "\n"
        + protocol.render_contract(context)
        + "\n"
        + protocol.render_binding_index()
    )


@pytest.mark.parametrize("mode", ["edit", "sed", "overwrite"])
def test_production_contract_changes_reach_eval_without_a_second_prompt_copy(monkeypatch, mode):
    from openviking.session.memory.extraction_output_protocol.python_protocol import (
        PythonExtractionOutputProtocol,
    )

    original = PythonExtractionOutputProtocol.render_contract
    marker = "PRODUCTION_CONTRACT_REGRESSION_SENTINEL"

    def render(protocol, context):
        return original(protocol, context) + "\n" + marker

    monkeypatch.setattr(PythonExtractionOutputProtocol, "render_contract", render)
    _, _, messages = build_messages(DATA, mode, strict_method=True)
    assert messages[0]["content"].count(marker) == 1


@pytest.mark.parametrize("mode", ["edit", "sed", "overwrite"])
def test_eval_does_not_compute_private_editor_hints_from_the_task(mode):
    _, _, baseline = build_messages(DATA, mode, strict_method=True)
    changed = copy.deepcopy(DATA)
    changed["original_text"] = "first\nlast"
    changed["changes"] = [
        {"start_line": 2, "end_line": 1, "replacement_text": "prefix\n"},
        {"start_line": 2, "end_line": 2, "replacement_text": "replacement"},
    ]
    original = copy.deepcopy(changed)
    _, _, messages = build_messages(changed, mode, strict_method=True)
    assert messages[0] == baseline[0]
    assert messages[1] != baseline[1]
    assert changed == original
    for private_hint in (
        "Original character slices",
        "Original selected-line terminators",
        "Original source_text trailing LF count",
        "Requested operations:",
    ):
        assert private_hint not in messages[0]["content"]
