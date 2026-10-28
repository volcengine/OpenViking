# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Sed is a selectable Python DSL editor, not a shell or an unconditional overwrite."""

from __future__ import annotations

import subprocess
import threading
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from pydantic import ValidationError

from openviking.session.memory.dataclass import ResolvedOperations
from openviking.session.memory.extract_loop import ExtractLoop
from openviking.session.memory.extraction_output_protocol import (
    create_extraction_output_protocol,
    sed,
)
from openviking.session.memory.merge_op import FieldType, PatchOp
from openviking.session.memory.page_id_map import PageIdMap
from openviking_cli.utils.config.memory_config import MemoryConfig
from tests.session.memory.test_extraction_output_protocol import (
    _bind,
    _context,
    _existing_preference,
    _preference_schema,
)

URI = "viking://user/alice/memories/preferences/editor.md"


def _bound(original="Editor: Vim\nTheme: dark", *, edit_mode="sed"):
    context = _context(
        [_preference_schema()], files=[_existing_preference(URI, "editor", original)]
    )
    protocol = create_extraction_output_protocol("python", python_edit_mode=edit_mode)
    _bind(protocol, context)
    return protocol, context


def _content_patch(operations):
    return operations.model_dump()["preferences"][0]["content"]


def test_default_and_explicit_editor_configuration():
    assert MemoryConfig().python_edit_mode == "overwrite"
    assert MemoryConfig.from_dict({}).python_edit_mode == "overwrite"
    assert create_extraction_output_protocol("python").edit_mode == "overwrite"
    from openviking.session.memory.extraction_output_protocol.python_protocol import (
        PythonExtractionOutputProtocol,
    )

    assert PythonExtractionOutputProtocol().edit_mode == "overwrite"
    assert MemoryConfig(python_edit_mode="overwrite").python_edit_mode == "overwrite"
    for mode in ("edit", "sed"):
        assert MemoryConfig(python_edit_mode=mode).python_edit_mode == mode
    assert create_extraction_output_protocol("python", python_edit_mode="edit").edit_mode == "edit"
    assert PythonExtractionOutputProtocol(edit_mode="edit").edit_mode == "edit"
    with pytest.raises(ValidationError):
        MemoryConfig(python_edit_mode="both")
    with pytest.raises(ValueError, match="Unsupported Python edit mode"):
        create_extraction_output_protocol("python", python_edit_mode="both")
    # The setting is Python-only; JSON keeps its established edit contract.
    context = _context([_preference_schema()])
    a = create_extraction_output_protocol("json", python_edit_mode="sed")
    b = create_extraction_output_protocol("json", python_edit_mode="edit")
    assert a.render_contract(context) == b.render_contract(context)


@pytest.mark.parametrize(
    "mode,methods,prefer_sed,overwrite_available",
    [
        ("sed", None, True, True),
        ("sed", ("sed",), True, False),
        ("sed", ("overwrite",), False, True),
        ("edit", None, False, True),
    ],
)
def test_incremental_sed_guidance_matches_available_methods(
    mode, methods, prefer_sed, overwrite_available
):
    protocol = create_extraction_output_protocol(
        "python", python_edit_mode=mode, field_write_methods=methods
    )
    contract = protocol.render_contract(_context([_preference_schema()]))
    preference = "Prefer sed() for incremental updates to existing text."
    fallback = "Use overwrite() only when the requested change cannot be expressed safely"
    strict = "This invocation only permits sed() for string-field edits;"
    prohibition = "do not use overwrite(), edit(), drop(), or another write method"
    assert contract.count(preference) == int(prefer_sed)
    assert (fallback in contract) == (prefer_sed and overwrite_available)
    assert (strict in contract) == (prefer_sed and not overwrite_available)
    assert (prohibition in contract) == (prefer_sed and not overwrite_available)


@pytest.mark.parametrize("mode", ["sed", "edit"])
def test_only_selected_editor_is_advertised_and_accepted(mode):
    protocol, context = _bound(edit_mode=mode)
    contract = protocol.render_contract(context)
    rules = protocol.render_reference_rules(context)
    if mode == "sed":
        assert "### obj.field.sed(script)" in contract
        assert "obj.field.edit/drop/overwrite" not in contract
        assert "### obj.field.edit" not in contract
        assert "obj.content.drop(" not in rules and "canonical.content.edit(" not in rules
        rejected = "preferences_1.content.edit(search='Vim', replace='Emacs')"
        assert "field.sed(script)" in protocol.render_patch_repair([])
    else:
        assert "### obj.field.edit" in contract
        assert "### obj.field.sed" not in contract
        rejected = "preferences_1.content.sed(r's/Vim/Emacs/')"
    operations, error = protocol.parse(rejected, context)
    assert operations is None and "disabled" in error


@pytest.mark.parametrize(
    ("original", "script", "expected"),
    [
        ("lead_in, tail = 0.55, 1.6", r"s/0\.55, 1\.6/0.50, 1.45/", "lead_in, tail = 0.50, 1.45"),
        ("aa\naa\n", "s/a/b/", "ba\nba\n"),
        ("aa\naa\n", "s/a/b/g", "bb\nbb\n"),
        ("aa\naa\n", "2s/a/b/", "aa\nba\n"),
        ("aa\naa", "1s/^/prefix /", "prefix aa\naa"),
        ("foo/路径", r"s|foo/路径|bar/中文|", "bar/中文"),
        ("foo/bar", r"s/foo\/bar/baz/", "baz"),
        ("name: Bob", r"s/\(name\): \(.*\)/\2 (&)/", "Bob (name: Bob)"),
        ("a", r"s/a/\&/", "&"),
        ("a", r"s/a/one\ntwo/", "one\ntwo"),
        ("a\r\nx\r\n", "s/a/b/", "b\r\nx\r\n"),
        ("a\nx", "s/a/b/", "b\nx"),
        ("\ufeffa\nx", "s/^a/b/", "\ufeffb\nx"),
        ("a", "s/a//", ""),
    ],
)
def test_real_pythonsed_substitution(original, script, expected):
    assert sed.substitute(original, script) == expected


@pytest.mark.parametrize(
    "script",
    [
        "",
        "sed -i 's/a/b/'",
        "s//b/",
        "s/a/b/e",
        "s/a/b/w /tmp/leak",
        "s/a/b/;w /tmp/leak",
        "s/a/b/g\nw /tmp/leak",
        "s/a/b/p",
        "s/a/b/2",
        ":loop;b loop",
        "r /etc/passwd",
        "w /tmp/leak",
        "0s/a/b/",
        "-1s/a/b/",
        "1,2s/a/b/",
        "1!s/a/b/",
        "123s",
        "123s/",
        "s/a/b/g# comment",
        "s/a/b/\x00",
        "s/a/b/gg",
        "s/a/b/i",
        "s/a/b/;s/b/c/",
        "s/a/unfinished",
    ],
)
def test_unsafe_or_unsupported_scripts_never_execute(script):
    with patch.object(sed.subprocess, "run") as run:
        with pytest.raises(ValueError):
            sed.substitute("a", script)
        run.assert_not_called()


@pytest.mark.parametrize(
    "original,script",
    [("a", "s/z/b/"), ("a", "s/a/a/"), ("", "s/^/b/"), ("a", "2s/a/b/")],
)
def test_noop_is_not_success(original, script):
    with pytest.raises(ValueError, match="no changes"):
        sed.substitute(original, script)


def test_invalid_regex_is_not_partial_success():
    with pytest.raises(ValueError, match="PythonSed failed"):
        sed.substitute("a", "s/[/b/")


def test_timeout_terminates_worker_and_reports_error(monkeypatch):
    def timeout(*args, **kwargs):
        assert kwargs["timeout"] == sed.SED_TIMEOUT_SECONDS
        assert kwargs.get("shell", False) is False
        raise subprocess.TimeoutExpired(args[0], kwargs["timeout"])

    monkeypatch.setattr(sed.subprocess, "run", timeout)
    with pytest.raises(ValueError, match="timeout"):
        sed.substitute("a", "s/a/b/")


def test_real_pathological_regex_is_bounded(monkeypatch):
    monkeypatch.setattr(sed, "SED_TIMEOUT_SECONDS", 0.5)
    with pytest.raises(ValueError, match="timeout|resource limit"):
        sed.substitute("a" * 100 + "!", r"s/\(a\+\)\+$/b/")


def test_input_and_output_limits():
    with pytest.raises(ValueError, match="at most"):
        sed.substitute("a" * (sed.MAX_TEXT_SIZE + 1), "s/a/b/")
    with pytest.raises(ValueError, match="at most"):
        sed.substitute("a", "s/a/" + "b" * sed.MAX_SCRIPT_SIZE + "/")
    with pytest.raises(ValueError, match="size limit"):
        sed.substitute("a" * 1001, "s/a/" + "b" * 1000 + "/g")


@pytest.mark.asyncio
@pytest.mark.parametrize("original", ["Vim\nTheme: dark", "\ufeffVim\r\nTheme: dark\r\n"])
@pytest.mark.parametrize("script", ["s/Vim/Emacs/", "1s/Vim/Emacs/"])
async def test_sed_compiles_to_guarded_patch_and_preserves_unrelated_content(original, script):
    protocol, context = _bound(original)
    operations, error = protocol.parse(f"preferences_1.content.sed(r'''{script}''')", context)
    assert error is None
    patch_value = _content_patch(operations)
    assert patch_value["blocks"][0]["search"] == original.removeprefix("\ufeff")
    assert context.read_file_contents[URI].plain_content() == original
    candidate = await PatchOp(FieldType.STRING).apply_checked(original, patch_value)
    assert candidate == original.replace("Vim", "Emacs")
    with pytest.raises(ValueError, match="changed since it was read"):
        await PatchOp(FieldType.STRING).apply_checked(
            "Editor: VSCode", patch_value, require_exact=True
        )


@pytest.mark.parametrize(
    "program",
    [
        "preferences_1.content.drop(text='Vim')",
        "preferences_1.content.sed(script='s/Vim/Emacs/')",
        "preferences_1.content.sed('s/Vim/Emacs/', expect=1)",
        "preferences_1.content.sed('s/Vim/Emacs/').overwrite('X')",
        "preferences_1.content.overwrite('X').sed('s/X/Y/')",
        "preferences_1.content.sed('s/Vim/Emacs/').sed('s/dark/light/')",
        "preferences_1.content.sed('s/Vim/Emacs/')\npreferences_1.content.sed('s/dark/light/')",
        "preferences_1.content.sed('s/Vim/Emacs/')\npreferences_1.update(content='X')",
        "preferences_1.content.sed('s/Vim/Emacs/')\npreferences_1.content.overwrite('X')",
        "preferences_1.update(content='X')\npreferences_1.content.sed('s/X/Y/')",
        "preferences_1.score.sed('s/0/1/')",
    ],
)
def test_unsupported_or_mixed_field_writes_fail_without_mutation(program):
    protocol, context = _bound()
    operations, error = protocol.parse(program, context)
    assert operations is None and error
    assert context.read_file_contents[URI].plain_content() == "Editor: Vim\nTheme: dark"


def test_create_and_overwrite_remain_available_but_new_objects_cannot_sed():
    protocol, context = _bound()
    operations, error = protocol.parse(
        "preferences_1.content.overwrite('whole new value')", context
    )
    assert error is None and _content_patch(operations) == "whole new value"
    operations, error = protocol.parse(
        "x = sdk.create_preferences(topic='x', content='old', score=0)", context
    )
    assert error is None and operations is not None
    operations, error = protocol.parse(
        "x = sdk.create_preferences(topic='x', content='old', score=0)\nx.content.sed('s/old/new/')",
        context,
    )
    assert operations is None and "existing PATCH string" in error


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", [None, "overwrite", "sed", "edit"])
@pytest.mark.parametrize("override", [None, "overwrite", "sed", "edit"])
async def test_extract_loop_passes_config_to_protocol(mode, override):
    provider = MagicMock()
    provider.instruction.return_value = "Test extraction"
    provider.format_prefetch_messages.side_effect = lambda messages: messages
    provider.get_memory_schemas.return_value = [_preference_schema()]
    provider.get_output_language.return_value = "en"
    provider.get_tools.return_value = []
    provider.get_extract_context.return_value = SimpleNamespace(page_id_map=PageIdMap())
    provider.read_file_contents = {}
    provider.prefetch = AsyncMock(return_value=[])
    completion = AsyncMock(return_value="sdk.commit()")
    loop = ExtractLoop(
        vlm=SimpleNamespace(model="test", get_completion_async=completion),
        viking_fs=MagicMock(),
        context_provider=provider,
        max_iterations=1,
        python_edit_mode=override,
    )
    empty = ResolvedOperations(upsert_operations=[], delete_file_contents=[], errors=[])
    loop.resolve_operations = AsyncMock(return_value=(empty, []))
    loop._check_unread_existing_files = AsyncMock(return_value={})
    config = SimpleNamespace(
        memory=SimpleNamespace(link_enabled=False, extraction_output_format="python")
    )
    if mode is not None:
        config.memory.python_edit_mode = mode
    from openviking.session.memory.extraction_output_protocol.python_protocol import (
        PythonExtractionOutputProtocol,
    )

    parse_threads = []
    original_parse = PythonExtractionOutputProtocol.parse

    def tracked_parse(self, *args, **kwargs):
        parse_threads.append(threading.get_ident())
        return original_parse(self, *args, **kwargs)

    with (
        patch("openviking.session.memory.extract_loop.get_openviking_config", return_value=config),
        patch("openviking_cli.utils.config.get_openviking_config", return_value=config),
        patch.object(PythonExtractionOutputProtocol, "parse", tracked_parse),
    ):
        result, _ = await loop.run()
    assert parse_threads and threading.get_ident() not in parse_threads
    assert result is empty
    expected = override if override is not None else mode or "overwrite"
    assert loop._output_protocol.edit_mode == expected
    prompt = completion.await_args.kwargs["messages"][0]["content"]
    assert ("### obj.field.sed(script)" in prompt) is (expected == "sed")
    assert ("### obj.field.edit(search=..., replace=...)" in prompt) is (expected == "edit")
    assert getattr(config.memory, "python_edit_mode", None) == mode


def test_potential_expansion_is_rejected_before_worker_allocation():
    with patch.object(sed.subprocess, "run") as run:
        with pytest.raises(ValueError, match="potential sed expansion"):
            sed.substitute("a" * 100_000, "s/a/" + "b" * 200 + "/g")
        run.assert_not_called()


@pytest.mark.asyncio
async def test_sed_candidate_still_passes_complete_dag_gate():
    from test_content_gate import SOURCE, batch, file, loop, operation, registry

    context = _context([registry().get("experiences")], files=[file()])
    protocol = create_extraction_output_protocol("python", python_edit_mode="sed")
    _bind(protocol, context)
    # Legal sed syntax that would break the embedded DAG string is not a legal memory update.
    parsed, error = protocol.parse(
        "experiences_1.content.sed(r'''s/old reminder/broken\\nreminder/''')", context
    )
    assert error is None
    candidate = parsed.model_dump()["experiences"][0]["content"]
    validation = await loop()._validate_content_gates(batch(operation(candidate)))
    assert validation
    assert context.read_file_contents[file().uri].plain_content() == SOURCE


def test_sed_errors_do_not_force_literal_edit_on_retry():
    protocol, context = _bound()
    operations, error = protocol.parse("preferences_1.content.sed('s/missing/new/')", context)
    assert operations is None and "no changes" in error
    assert "field.sed(script)" in protocol.render_patch_repair([])
    operations, error = protocol.parse("preferences_1.content.sed('s/Vim/Emacs/')", context)
    assert error is None and operations is not None


def test_sed_alias_cannot_write_the_same_field_twice():
    protocol, context = _bound()
    operations, error = protocol.parse(
        "alias = preferences_1\n"
        "preferences_1.content.sed('s/Vim/Emacs/')\n"
        "alias.content.sed('s/dark/light/')",
        context,
    )
    assert operations is None and "only write" in error


def test_sed_can_edit_independent_objects_and_keep_scalar_updates():
    context = _context(
        [_preference_schema()],
        files=[
            _existing_preference(URI, "editor", "Vim"),
            _existing_preference(URI.replace("editor.md", "theme.md"), "theme", "dark"),
        ],
    )
    protocol = create_extraction_output_protocol("python", python_edit_mode="sed")
    _bind(protocol, context)
    operations, error = protocol.parse(
        "preferences_1.content.sed(r'''s/Vim/Emacs/''')\n"
        "preferences_2.content.sed(r'''s/dark/light/''')\n"
        "preferences_1.update(score=1)\nsdk.commit()",
        context,
    )
    assert error is None
    changes = operations.model_dump()["preferences"]
    assert len(changes) == 2
    assert changes[0]["content"]["blocks"][0]["replace"] == "Emacs"
    assert changes[0]["score"] == 1
    assert changes[1]["content"]["blocks"][0]["replace"] == "light"


def test_non_global_literal_replacement_is_not_budgeted_at_every_character():
    original = "target " + "a" * 40_000
    replacement = "b" * 2_000
    assert sed.substitute(original, "s/target/" + replacement + "/") == original.replace(
        "target", replacement, 1
    )


def test_non_global_literal_replacement_still_enforces_actual_output_limit():
    # No single substituted line is oversized, but the complete candidate is.
    with pytest.raises(ValueError, match="size limit"):
        sed.substitute("a\n" * 1100, "s/a/" + "b" * 1000 + "/")


@pytest.mark.parametrize("script", [r"s/a/&" + "b" * 200 + "/", r"s/\(a\)/\1" + "b" * 200 + "/"])
def test_non_global_capture_replacements_keep_conservative_allocation_guard(script):
    with patch.object(sed.subprocess, "run") as run:
        with pytest.raises(ValueError, match="potential sed expansion"):
            sed.substitute("a" * 100_000, script)
        run.assert_not_called()


@pytest.mark.parametrize(
    "original,script,expected",
    [
        ("a\nb\nc", "1s/a/A/\n3s/c/C/", "A\nb\nC"),
        ("a\nb\nc", "1s@a@a\\ninserted@\n3s@c@C@", "a\ninserted\nb\nC"),
        ("a\nb", "\n 1s/a/A/ \n\n2s/b/B/\n", "A\nB"),
    ],
)
def test_batch_sed_uses_distinct_original_input_lines(original, script, expected):
    assert sed.substitute(original, script) == expected


@pytest.mark.parametrize(
    "script",
    [
        "1s/a/A/\n1s/A/B/",
        "s/a/A/\n2s/b/B/",
        "1s/a/A/\ns/b/B/",
        "1s/a/A/\n2r /etc/passwd",
        "1s/a/A/\nw /tmp/leak",
        "1s/a/A/\n2s/b/B/e",
        "1s/a/A/\n2s/b/B/w /tmp/leak",
        "1s/a/A/\n2,3s/b/B/",
        "1s/a/A/\n2s/b/missing",
    ],
)
def test_invalid_batch_is_rejected_before_any_worker_starts(script):
    with patch.object(sed.subprocess, "run") as run:
        with pytest.raises(ValueError):
            sed.substitute("a\nb\nc", script)
        run.assert_not_called()


def test_batch_budget_checks_global_flags_on_every_command():
    script = "1s/a/" + "b" * 200 + "/g\n2s/x/y/"
    with patch.object(sed.subprocess, "run") as run:
        with pytest.raises(ValueError, match="potential sed expansion"):
            sed.substitute("a" * 100_000 + "\nx", script)
        run.assert_not_called()


@pytest.mark.asyncio
async def test_batch_sed_keeps_atomicity_and_original_field_precondition():
    original = "Editor: Vim\nTheme: dark"
    protocol, context = _bound(original)
    script = "1s/Vim/Emacs/\n2s/dark/light/"
    program = f"preferences_1.content.sed({script!r})"
    operations, error = protocol.parse(program, context)
    assert error is None
    patch_value = _content_patch(operations)
    assert context.read_file_contents[URI].plain_content() == original
    assert await PatchOp(FieldType.STRING).apply_checked(original, patch_value) == (
        "Editor: Emacs\nTheme: light"
    )
    with pytest.raises(ValueError, match="changed since it was read"):
        await PatchOp(FieldType.STRING).apply_checked("changed", patch_value, require_exact=True)
    protocol, context = _bound(original)
    bad_script = "1s/Vim/Emacs/\n2s/[/broken/"
    operations, error = protocol.parse(f"preferences_1.content.sed({bad_script!r})", context)
    assert operations is None and error
    assert context.read_file_contents[URI].plain_content() == original


@pytest.mark.asyncio
async def test_production_sed_contract_describes_and_executes_native_batch_example():
    original = "one\nold\nthree\nfour\nfive"
    protocol, context = _bound(original)
    contract = protocol.render_contract(context)
    assert "No addresses, multiple commands" not in contract
    assert "positive integer before s" in contract
    assert "distinct positive input-line addresses" in contract
    assert "Range addresses, semicolon-separated commands, file access, exec" in contract
    assert "Each command occupies ONE physical script line" in contract
    assert "A real newline separates commands only AFTER" in contract
    example = contract.split("Batch example (replace obj with a bound memory): ", 1)[1]
    example = example.split("\nOnly existing PATCH", 1)[0]
    program = example.replace("obj.content", "preferences_1.content") + "\nsdk.commit()"
    operations, error = protocol.parse(program, context)
    assert error is None
    candidate = await PatchOp(FieldType.STRING).apply_checked(original, _content_patch(operations))
    assert candidate == "one\nnew\nthree\nfour\nprefix\nfive"
    assert context.read_file_contents[URI].plain_content() == original


@pytest.mark.parametrize(
    "edit_mode,methods",
    [
        ("edit", ("edit", "drop")),
        ("edit", ("overwrite",)),
        ("sed", ("sed",)),
        ("sed", ("overwrite",)),
    ],
)
def test_field_method_scope_is_shared_by_contract_schema_parser_and_repair(edit_mode, methods):
    context = _context([_preference_schema()], files=[_existing_preference(URI, "editor", "Vim")])
    protocol = create_extraction_output_protocol(
        "python", python_edit_mode=edit_mode, field_write_methods=methods
    )
    _bind(protocol, context)
    contract = protocol.render_contract(context)
    assert "editable string: obj.field." + "/".join(methods) in contract
    programs = {
        "edit": "preferences_1.content.edit(search='Vim', replace='Emacs')",
        "drop": "preferences_1.content.drop(text='Vim')",
        "sed": "preferences_1.content.sed('s/Vim/Emacs/')",
        "overwrite": "preferences_1.content.overwrite('Emacs')",
    }
    for method, program in programs.items():
        operations, error = protocol.parse(program, context)
        assert (error is None) is (method in methods)
        assert (operations is not None) is (method in methods)
        if method in methods:
            assert f"### obj.field.{method}(" in contract
            assert f"field.{method}(" in protocol.render_patch_repair([])
            assert f"field.{method}(" in protocol.render_reference_rules(context)
        else:
            assert "disabled" in error
            assert f"### obj.field.{method}(" not in contract
            assert f"field.{method}(" not in protocol.render_patch_repair([])
            assert f"field.{method}(" not in protocol.render_reference_rules(context)


@pytest.mark.parametrize(
    "mode,methods", [("sed", ("edit",)), ("edit", ("sed",)), ("edit", ()), ("sed", ("unknown",))]
)
def test_invalid_field_method_scope_is_rejected(mode, methods):
    with pytest.raises(ValueError, match="Unsupported field write methods"):
        create_extraction_output_protocol(
            "python", python_edit_mode=mode, field_write_methods=methods
        )


def test_python_field_scope_cannot_be_silently_applied_to_json():
    with pytest.raises(ValueError, match="only to the Python protocol"):
        create_extraction_output_protocol("json", field_write_methods=("overwrite",))


@pytest.mark.asyncio
async def test_production_overwrite_example_is_a_valid_full_value_write():
    original = "header\nold\nfooter"
    context = _context(
        [_preference_schema()], files=[_existing_preference(URI, "editor", original)]
    )
    protocol = create_extraction_output_protocol(
        "python", python_edit_mode="sed", field_write_methods=("overwrite",)
    )
    _bind(protocol, context)
    contract = protocol.render_contract(context)
    example = contract.split("Full-value example (source has no final LF):\n```python\n", 1)[
        1
    ].split("\n```", 1)[0]
    operations, error = protocol.parse(
        example.replace("obj.content", "preferences_1.content"), context
    )
    assert error is None
    candidate = await PatchOp(FieldType.STRING).apply_checked(original, _content_patch(operations))
    assert candidate == "header\nnew\nfooter"
    assert context.read_file_contents[URI].plain_content() == original


@pytest.mark.parametrize(
    "source,script,expected",
    [
        ("one\n# old\n", r"2s@^.*$@# new\n# next@", "one\n# new\n# next\n"),
        ("one\n# old", r"2s@^.*$@# new\n# next\n@", "one\n# new\n# next\n"),
    ],
)
def test_production_sed_line_ending_examples_match_native_behavior(source, script, expected):
    protocol, context = _bound(source)
    contract = protocol.render_contract(context)
    assert f"r'''{script}'''" in contract
    assert sed.substitute(source, script) == expected
