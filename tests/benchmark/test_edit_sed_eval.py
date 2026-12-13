from __future__ import annotations

import copy
import json
from collections import Counter

import pytest

from openviking.models.vlm.base import VLMResponse
from openviking_cli.utils.config.memory_config import MemoryConfig
from tests.eval_edit_sed import (
    DEFAULT_DATASET,
    URI,
    build_messages,
    bundled_schema,
    call_production,
    digest,
    execute_program,
    load_dataset,
    main_async,
    make_context,
    program_method,
    requested_after,
)

ORIGINAL = (
    '(set-info :applicability "Support")\n'
    "(declare-datatypes ((Kleene 0)) (((KTrue) (KFalse) (KUnknown))))\n"
    "(declare-const _ack Bool)\n"
    "(declare-const ready Kleene)\n"
    '(set-info :check-ready "Ready")\n'
    '(set-info :tell-note "old")\n'
    "(assert (! (=> (= ready KTrue) _ack) :named note))\n"
)
DATA = {
    "original_text": ORIGINAL,
    "changes": [
        {
            "start_line": 6,
            "end_line": 6,
            "replacement_text": '(set-info :tell-note "new")\n',
        }
    ],
}
AFTER = ORIGINAL.replace('"old"', '"new"')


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
        assert protocol.get_memory_eval_bindings(context)["src"] == ORIGINAL
        assert "Value variables (already defined): src" in protocol.render_binding_index()
        assert (
            "experience.content.overwrite(src[:starts[a]] + X + src[ends[b]:])"
            in protocol.render_binding_index()
        )
        assert ORIGINAL not in protocol.render_binding_index()
        from openviking.session.memory.utils.line_numbers import (
            render_source_index,
            source_line_offsets,
        )

        assert protocol.get_memory_eval_bindings(context)["starts"] == [
            0,
            *source_line_offsets(ORIGINAL),
        ]
        assert protocol.get_memory_eval_bindings(context)["ends"] == source_line_offsets(ORIGINAL)
        assert sum(m["content"].count(render_source_index(ORIGINAL)) for m in messages) == 1
        assert any("`starts` and `ends`" in m["content"] for m in messages)
        code = "experience.content.overwrite(src.replace('old', 'new', 1))\nsdk.commit()"
        result = await execute_program(code, protocol, context)
        assert result["error"] is None and result["after"] == AFTER
        _, error = protocol.parse("src = 'replacement'\nsdk.commit()", context)
        assert error is None  # A local shadow does not mutate the trusted snapshot.
        assert protocol.get_memory_eval_bindings(context)["src"] == ORIGINAL
        assert context.read_file_contents[URI].content == ORIGINAL
    else:
        assert not any("`starts` and `ends`" in m["content"] for m in messages)
        assert "Bound-source pattern" not in protocol.render_binding_index()
        assert "src" not in protocol.render_binding_index()
        assert "src" not in codes[0]


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["edit", "sed", "overwrite"])
async def test_eval_reuses_the_native_source_projection_without_copying_the_source(mode):
    protocol, context, messages = build_messages(DATA, mode)
    bindings = protocol.get_memory_eval_bindings(context)
    assert {"src", "starts", "ends"} <= bindings.keys()
    for old_name in ("original_content", "original_line_starts", "original_line_ends"):
        assert old_name not in bindings
        assert all(old_name not in message["content"] for message in messages)
    assert protocol.get_memory_eval_bindings(context)["src"] == ORIGINAL
    assert "Value variables (already defined): src" in protocol.render_binding_index()
    from openviking.session.memory.utils.line_numbers import render_source_index

    assert sum(m["content"].count(render_source_index(ORIGINAL)) for m in messages) == 1
    code = "experience.content.overwrite(src.replace('old', 'new', 1))\nsdk.commit()"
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
        protocol, context, _ = build_messages(case["input"], "overwrite")
        pieces, cursor = [], 0
        for change in case["input"]["changes"]:
            start, end = change["start_line"], change["end_line"]
            pieces.extend(
                [
                    f"src[ends[{cursor}]:starts[{start}]]",
                    quote_sdk_string(change["replacement_text"]),
                ]
            )
            cursor = end
        pieces.append(f"src[ends[{cursor}]:]")
        program = "experience.content.overwrite(" + " + ".join(pieces) + ")\nsdk.commit()"
        result = await execute_program(program, protocol, context, required_method="overwrite")
        assert result["error"] is None, (case["id"], result["error"])
        assert result["after"] == case["snapshot"]["after"]
        assert context.read_file_contents[URI].content == case["input"]["original_text"]


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["edit", "sed", "overwrite"])
@pytest.mark.parametrize("strict", [False, True])
async def test_overwrite_example_uses_real_source_bindings_when_available(mode, strict):
    protocol, context, messages = build_messages(DATA, mode, strict_method=strict)
    pattern = "experience.content.overwrite(src[:starts[{a}]] + {X} + src[ends[{b}]:])"
    available = "overwrite" in protocol.field_write_methods
    assert (pattern.format(a="a", b="b", X="X") in protocol.render_binding_index()) == available
    assert ("X replaces ALL selected text" in protocol.render_binding_index()) == available
    assert ("Full-value example (source has no final LF)" in messages[0]["content"]) == available
    if available:
        code = (
            pattern.format(a=6, b=6, X=repr('(set-info :tell-note "new")\n')) + "\nsdk.commit()"
        )
        result = await execute_program(code, protocol, context, required_method="overwrite")
        assert result["error"] is None and result["after"] == AFTER


@pytest.mark.parametrize("missing", ["experience", "src", "starts", "ends"])
def test_overwrite_example_does_not_advertise_missing_source_bindings(missing):
    protocol, context, _ = make_context(ORIGINAL, "overwrite")
    protocol._result_bindings.pop(missing)
    assert "Bound-source pattern" not in protocol.render_binding_index()
    assert "Full-value example (source has no final LF)" in protocol.render_contract(context)


@pytest.mark.asyncio
@pytest.mark.parametrize("ending", ["\n", "\r\n", ""])
@pytest.mark.parametrize(
    "start,end,replacement",
    [
        (2, 2, ""),
        (4, 4, '(set-info :tell-note "new")\n'),
        (2, 1, "; inserted\n"),
        (6, 5, "\n; appended\n"),
    ],
    ids=["delete", "replace", "insert", "append"],
)
async def test_short_source_bindings_preserve_exact_text(ending, start, end, replacement):
    newline = "\r\n" if ending == "\r\n" else "\n"
    original = (
        newline.join(
            [
                '(set-info :applicability "Support")',
                "; old \u6ce8\u91ca",
                "(declare-const _ack Bool)",
                '(set-info :tell-note "old")',
                "(assert (! _ack :named note))",
            ]
        )
        + ending
    )
    protocol, context, _ = make_context(original, "overwrite")
    tail = f"starts[{start}]" if end < start else f"ends[{end}]"
    code = (
        f"experience.content.overwrite(src[:starts[{start}]] + {replacement!r} + src[{tail}:])\n"
        "sdk.commit()"
    )
    result = await execute_program(code, protocol, context, required_method="overwrite")
    lines = original.splitlines(keepends=True)
    expected = "".join(lines[: start - 1]) + replacement + "".join(lines[end:])
    assert result["error"] is None
    assert result["after"] == expected
    assert protocol.get_memory_eval_bindings(context)["src"] == original
    assert context.read_file_contents[URI].content == original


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
    assert len(messages) == 3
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


@pytest.mark.parametrize("strict_method", [False, True])
def test_sed_model_input_reuses_incremental_preference_without_overwrite_directive(strict_method):
    protocol, context, messages = build_messages(DATA, "sed", strict_method=strict_method)
    preference = "Prefer sed() for incremental updates to existing text."
    assert preference in protocol.render_contract(context)
    assert messages[0]["content"].count(preference) == 1
    assert "experience.content.overwrite(" not in messages[1]["content"]
    assert "For a permitted full-field write" in messages[1]["content"]
    assert "starts" in messages[1]["content"]
    if strict_method:
        assert protocol.field_write_methods == ("sed",)
        assert (
            "This invocation only permits sed() for string-field edits;" in messages[0]["content"]
        )
        assert "do not use overwrite(), edit(), drop()" in messages[0]["content"]
        assert "### obj.field.overwrite" not in messages[0]["content"]
    else:
        assert protocol.field_write_methods == ("sed", "overwrite")
        assert "Use overwrite() only when" in messages[0]["content"]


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
@pytest.mark.parametrize("finish_reason,expected_exit", [("stop", 0), ("length", 0)])
async def test_model_path_uses_native_response_handling_and_keeps_raw_outputs(
    tmp_path, monkeypatch, finish_reason, expected_exit
):
    from types import SimpleNamespace
    from unittest.mock import AsyncMock

    from openviking_cli.utils import config as config_module
    from openviking_cli.utils.config.open_viking_config import OpenVikingConfigSingleton

    case = load_dataset()[0]
    program = case["snapshot"]["references"]["edit"]["program"]
    usage = {"prompt_tokens": 321, "completion_tokens": 25, "total_tokens": 346}
    model = SimpleNamespace(
        get_completion_async=AsyncMock(
            return_value=VLMResponse(
                content=program,
                finish_reason=finish_reason,
                usage={**usage, "prompt_tokens_details": SimpleNamespace(cached_tokens=10)},
            )
        )
    )
    cfg = SimpleNamespace(
        memory=MemoryConfig(link_enabled=False, trajectory_experience_thinking=False),
        vlm=SimpleNamespace(model="offline-model-stub", get_vlm_instance=lambda: model),
    )
    monkeypatch.setattr(config_module, "get_openviking_config", lambda: cfg)
    monkeypatch.setattr(OpenVikingConfigSingleton, "initialize", lambda **kwargs: cfg)
    output = tmp_path / "report.json"
    rc = await main_async(["--mode", "edit", "--case-id", case["id"], "--output", str(output)])
    assert rc == expected_exit
    kwargs = model.get_completion_async.await_args.kwargs
    assert kwargs["thinking"] is False
    assert kwargs["tools"] is None
    assert kwargs["tool_choice"] is None
    assert kwargs["max_tokens"] == 32768
    model.get_completion_async.assert_awaited_once()
    report = json.loads(output.read_text())
    assert report["evaluation_mode"] == "model"
    assert report["run_settings"]["editor_contract_source"] == "production"
    row = report["results"][0]
    assert row["response"] == program
    assert row["finish_reason"] == finish_reason
    assert row["usage"] == usage
    assert row["model_elapsed_seconds"] >= 0
    assert row["queue_seconds"] >= 0
    assert row["correct"] is True
    assert row["request"] == kwargs["messages"]
    assert row["request"][-1]["role"] == "user"
    assert "Existing-memory access ONLY via" in row["request"][-1]["content"]
    assert "Existing-memory access ONLY via" not in row["request"][0]["content"]


@pytest.mark.parametrize("mode", ["edit", "sed", "overwrite"])
def test_strict_method_restriction_is_rendered_by_the_production_protocol(mode):
    protocol, context, messages = build_messages(DATA, mode, strict_method=True)
    prompt = messages[0]["content"]
    assert protocol.render_contract(context) in prompt
    assert f"### obj.field.{mode}(" in prompt
    expected = {"edit", "drop"} if mode == "edit" else {mode}
    assert set(protocol.field_write_methods) == expected
    for other in {"edit", "drop", "sed", "overwrite"} - expected:
        assert f"### obj.field.{other}(" not in prompt


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["edit", "sed"])
async def test_strict_native_editor_does_not_accept_overwrite(mode):
    protocol, context, _ = make_context(ORIGINAL, mode, strict_method=True)
    program = f"experience.content.overwrite({AFTER!r})\nsdk.commit()"
    operations, error = protocol.parse(program, context)
    assert operations is None
    assert "field.overwrite() is disabled" in error
    result = await execute_program(
        program,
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
@pytest.mark.parametrize("mode", ["edit", "sed", "overwrite"])
@pytest.mark.parametrize(
    "configured,override,expected", [(None, None, 32768), (8192, None, 8192), (8192, 16384, 16384)]
)
async def test_output_budget_uses_extraction_resolution_for_every_mode(
    tmp_path, monkeypatch, mode, configured, override, expected
):
    from types import SimpleNamespace
    from unittest.mock import AsyncMock

    from openviking_cli.utils import config as config_module
    from openviking_cli.utils.config.open_viking_config import OpenVikingConfigSingleton

    case = load_dataset()[0]
    program = f"experience.content.overwrite({case['snapshot']['after']!r})\nsdk.commit()"
    model = SimpleNamespace(
        max_tokens=configured,
        get_completion_async=AsyncMock(return_value=VLMResponse(content=program)),
    )
    cfg = SimpleNamespace(
        memory=MemoryConfig(link_enabled=False, trajectory_experience_thinking=False),
        vlm=SimpleNamespace(
            model="offline-model-stub", max_tokens=configured, get_vlm_instance=lambda: model
        ),
    )
    monkeypatch.setattr(config_module, "get_openviking_config", lambda: cfg)
    monkeypatch.setattr(OpenVikingConfigSingleton, "initialize", lambda **kwargs: cfg)
    output = tmp_path / "report.json"
    args = ["--mode", mode, "--case-id", case["id"], "--output", str(output)]
    if override is not None:
        args.extend(["--max-output-tokens", str(override)])
    assert await main_async(args) == 0
    assert model.get_completion_async.await_args.kwargs["max_tokens"] == expected
    assert cfg.vlm.max_tokens == configured
    assert model.max_tokens == configured
    assert json.loads(output.read_text())["results"][0]["max_output_tokens"] == expected


@pytest.mark.asyncio
@pytest.mark.parametrize("ending", ["\n", ""])
async def test_local_string_slice_overwrite_uses_existing_sdk_without_hidden_source(ending):
    from openviking.session.memory.extraction_output_protocol.python_protocol import (
        quote_sdk_string,
    )

    original = ORIGINAL.rstrip("\n") + ending
    old = '(set-info :tell-note "old")\n'
    start = original.index(old)
    end = start + len(old)
    code = (
        f"start_1 = {start}\nend_1 = {end}\n"
        + "source_text = "
        + quote_sdk_string(original)
        + "\nexperience.content.overwrite(source_text[:start_1] + "
        + quote_sdk_string('(set-info :tell-note "new")\n')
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
        "original_text": "; old\n" + ORIGINAL,
        "changes": [{"start_line": 1, "end_line": 1, "replacement_text": ""}],
    }
    protocol, context, _ = build_messages(data, "edit", strict_method=True)
    result = await execute_program(
        "replacement = ''\n"
        "experience.content.edit(search='; old\\n', replace=replacement)\n"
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
    from tests.eval_edit_sed import INSTRUCTION

    protocol, context, messages = build_messages(DATA, mode, strict_method=strict)
    assert messages[0] == protocol.render_system_message(INSTRUCTION, context)
    assert "Existing-memory access ONLY via" not in messages[0]["content"]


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


def test_real_experience_schema_and_source_view_reach_the_model():
    from openviking.session.memory.experience.experience_context import _existing_experience_message

    protocol, context, messages = build_messages(DATA, "sed")
    assert context.schemas[0] == bundled_schema()
    assert "experience_name" in messages[0]["content"]
    assert "A reusable formal guidance specification" in messages[0]["content"]
    assert messages[1] == {
        "role": "user",
        "content": _existing_experience_message(URI, {"content": ORIGINAL}, content_binding=True),
    }
    from openviking.session.memory.utils.line_numbers import render_source_index

    assert render_source_index(ORIGINAL) in messages[1]["content"]
    assert set(protocol.field_write_methods) == {"sed", "overwrite"}


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "response_kind", ["normal", "string", "length", "malformed", "empty", "tools"]
)
async def test_model_eval_delegates_once_to_native_request_and_parser(monkeypatch, response_kind):
    from types import SimpleNamespace
    from unittest.mock import AsyncMock, Mock

    import openviking.session.memory.extract_loop as loop_module
    from openviking.models.vlm.base import ToolCall
    from openviking.session.memory.extract_loop import ExtractLoop

    code = "experience.content.sed(r's/old/new/')\nsdk.commit()"
    response = {
        "normal": VLMResponse(content=code),
        "string": code,
        "length": VLMResponse(content=code, finish_reason="length"),
        "malformed": VLMResponse(content="experience.content.sed("),
        "empty": None,
        "tools": VLMResponse(tool_calls=[ToolCall(id="unexpected", name="eval", arguments={})]),
    }[response_kind]
    model = SimpleNamespace(get_completion_async=AsyncMock(return_value=response))
    protocol, context, messages = build_messages(DATA, "sed")
    frozen_messages = copy.deepcopy(messages)
    native = ExtractLoop._call_llm
    boundary_calls = []

    async def call(loop, history):
        boundary_calls.append(loop)
        return await native(loop, history)

    monkeypatch.setattr(ExtractLoop, "_call_llm", call)
    monkeypatch.setattr(loop_module, "get_viking_fs", Mock(side_effect=AssertionError("live I/O")))
    parse = Mock(wraps=protocol.parse)
    monkeypatch.setattr(protocol, "parse", parse)
    row = {"response": None}
    result = await call_production(
        model,
        "stub",
        protocol,
        context,
        messages,
        row,
        thinking=False,
        max_output_tokens=None,
        required_method=None,
    )
    assert len(boundary_calls) == 1
    model.get_completion_async.assert_awaited_once()
    request = model.get_completion_async.await_args.kwargs
    assert (
        row["request"]
        == request["messages"]
        == [*messages, {"role": "user", "content": protocol.render_binding_index()}]
    )
    assert row["request_parameters"] == {
        "tools": None,
        "tool_choice": None,
        "thinking": False,
        "max_tokens": 32768,
    }
    assert messages == frozen_messages
    assert context.read_file_contents[URI].content == ORIGINAL
    assert parse.call_count == (0 if response_kind in {"empty", "tools"} else 1)
    assert (result["after"] == AFTER) == (response_kind in {"normal", "string", "length"})
    assert row["response"] == (
        response if isinstance(response, str) else getattr(response, "content", None)
    )
    if response_kind == "tools":
        assert result["stage"] == "unexpected_tools"
        assert row["tool_calls"] == [{"id": "unexpected", "name": "eval", "arguments": {}}]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "configured_thinking,override,expected",
    [
        (False, None, False),
        (True, None, True),
        (True, "--no-thinking", False),
        (False, "--thinking", True),
    ],
)
async def test_default_run_uses_configured_capabilities_schema_and_thinking(
    tmp_path, monkeypatch, configured_thinking, override, expected
):
    from types import SimpleNamespace
    from unittest.mock import AsyncMock

    from openviking_cli.utils import config as config_module
    from openviking_cli.utils.config.open_viking_config import OpenVikingConfigSingleton

    # A custom schema must reach the request as it would in production, not be replaced
    # by the bundled schema or the former one-field benchmark schema.
    template = tmp_path / "schemas"
    template.mkdir()
    (template / "experiences.yaml").write_text(
        "memory_type: experiences\ndescription: CUSTOM_SCHEMA_PARITY_SENTINEL\n"
        "directory: viking://user/default/memories/experiences\n"
        "filename_template: '{{ experience_name }}.md'\nfields:\n"
        "  - {name: experience_name, type: string, merge_op: immutable}\n"
        "  - {name: content, type: string, merge_op: patch}\n"
    )
    case = load_dataset()[0]
    code = f"experience.content.overwrite({case['snapshot']['after']!r})\nsdk.commit()"
    model = SimpleNamespace(get_completion_async=AsyncMock(return_value=VLMResponse(content=code)))
    cfg = SimpleNamespace(
        memory=MemoryConfig(
            python_edit_mode="overwrite",
            trajectory_experience_thinking=configured_thinking,
            custom_templates_dir=str(template),
            link_enabled=True,
        ),
        vlm=SimpleNamespace(model="offline-stub", get_vlm_instance=lambda: model),
    )
    monkeypatch.setattr(config_module, "get_openviking_config", lambda: cfg)
    monkeypatch.setattr(OpenVikingConfigSingleton, "initialize", lambda **kwargs: cfg)
    output = tmp_path / "report.json"
    args = ["--case-id", case["id"], "--output", str(output)]
    if override:
        args.append(override)
    assert await main_async(args) == 0
    request = model.get_completion_async.await_args.kwargs
    assert request["thinking"] is expected
    assert "CUSTOM_SCHEMA_PARITY_SENTINEL" in request["messages"][0]["content"]
    report = json.loads(output.read_text())
    assert report["run_settings"]["profile"] == "production_capabilities"
    assert report["run_settings"]["coverage"] == "directed_edit_single_request"
    assert report["run_settings"]["thinking_override"] == (None if override is None else expected)
    row = report["results"][0]
    assert row["mode"] == "overwrite"
    assert row["required_method"] == "overwrite"
    assert row["field_write_methods"] == ["overwrite"]
    assert row["method"] == "overwrite" and row["correct"]
    assert report["by_mode"]["overwrite"]["native_editor_correct"] == 0
    assert cfg.memory.trajectory_experience_thinking is configured_thinking


LINE_REWRITE_DATASET = DEFAULT_DATASET.with_name("line_rewrite_cases.jsonl")


@pytest.mark.parametrize(
    "original,change,expected",
    [
        ("a\nb\nc\n", {"start_line": 2, "end_line": 2, "new_lines": ["B"]}, "a\nB\nc\n"),
        ("a\r\nb\r\n", {"start_line": 1, "end_line": 1, "new_lines": ["A"]}, "A\r\nb\r\n"),
        ("a\nb", {"start_line": 2, "end_line": 2, "new_lines": ["B", "C"]}, "a\nB\nC"),
        ("a\nb\n", {"start_line": 2, "end_line": 1, "new_lines": ["x"]}, "a\nx\nb\n"),
        ("a\nb", {"start_line": 3, "end_line": 2, "new_lines": ["c"]}, "a\nb\nc"),
        ("a\nb\nc\n", {"start_line": 2, "end_line": 2, "new_lines": []}, "a\nc\n"),
    ],
)
def test_new_lines_keep_the_source_line_structure(original, change, expected):
    assert requested_after({"original_text": original, "changes": [change]}) == expected


def test_new_lines_reject_embedded_terminators():
    with pytest.raises(ValueError):
        requested_after(
            {
                "original_text": "a\n",
                "changes": [{"start_line": 1, "end_line": 1, "new_lines": ["x\n"]}],
            }
        )


@pytest.mark.asyncio
async def test_line_rewrite_cases_replay_the_real_missing_terminator_failures():
    cases = load_dataset(LINE_REWRITE_DATASET)
    assert [c["id"] for c in cases] == [f"line_rewrite_{n:03d}" for n in range(1, 8)]
    assert len({c["source"]["trace_id"] for c in cases}) == 7
    for case in cases:
        assert all(
            set(ch) == {"start_line", "end_line", "new_lines"} for ch in case["input"]["changes"]
        )
        assert requested_after(case["input"]) == case["snapshot"]["after"]
        failed = case["snapshot"]["historical_failure"]["failed_attempts"][0]
        assert "invalid syntax" in failed["error"]
        protocol, context, _ = make_context(case["input"]["original_text"], "overwrite")
        program = f"experience.content.overwrite({requested_after(case['input'])!r})\nsdk.commit()"
        replay = await execute_program(program, protocol, context)
        assert replay["after"] == case["snapshot"]["after"]
        assert case["snapshot"]["historical_model_input"].rstrip().endswith("=== End Messages ===")


def test_line_rewrite_request_names_lines_without_the_replacement_text_rule():
    case = load_dataset(LINE_REWRITE_DATASET)[0]
    _, _, messages = build_messages(case["input"], "overwrite")
    assert "new_lines lists the complete new lines" in messages[2]["content"]
    assert case["snapshot"]["after"] not in messages[1]["content"]
    _, _, old = build_messages(load_dataset()[0]["input"], "overwrite")
    assert "new_lines" not in old[2]["content"]
