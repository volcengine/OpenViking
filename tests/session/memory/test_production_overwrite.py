from __future__ import annotations

from types import SimpleNamespace

import pytest
from pydantic import ValidationError

from openviking.session.memory.extract_loop import ExtractLoop
from openviking.session.memory.extraction_output_protocol import create_extraction_output_protocol
from openviking.session.memory_policy import MemoryPolicy
from openviking_cli.exceptions import InvalidArgumentError
from openviking_cli.utils.config.memory_config import MemoryConfig
from tests.session.memory.test_python_sed import URI, _bound


def test_production_defaults_to_overwrite_only():
    assert MemoryConfig().python_edit_mode == "overwrite"
    protocol = create_extraction_output_protocol("python")
    assert protocol.edit_mode == "overwrite"
    assert protocol.field_write_methods == ("overwrite",)


@pytest.mark.parametrize("mode", ["drop", "both"])
def test_entrypoints_reject_unknown_editors(mode):
    with pytest.raises(ValidationError):
        MemoryConfig(python_edit_mode=mode)
    with pytest.raises(InvalidArgumentError, match="must be overwrite"):
        MemoryPolicy(python_edit_mode=mode)
    with pytest.raises(ValueError, match="must be overwrite"):
        ExtractLoop(vlm=SimpleNamespace(model="test"), viking_fs=object(), python_edit_mode=mode)


@pytest.mark.parametrize("mode", ["overwrite", "edit", "sed"])
def test_explicit_editor_configuration_is_preserved(mode):
    assert MemoryConfig(python_edit_mode=mode).python_edit_mode == mode
    assert MemoryPolicy(python_edit_mode=mode).python_edit_mode == mode
    assert create_extraction_output_protocol("python", python_edit_mode=mode).edit_mode == mode


@pytest.mark.parametrize(
    "program",
    [
        "preferences_1.content.edit(search='Vim', replace='Emacs')",
        "preferences_1.content.drop(text='Vim')",
        "preferences_1.content.sed('s/Vim/Emacs/')",
    ],
)
def test_default_mode_rejects_disabled_field_methods(program):
    protocol, context = _bound(edit_mode="overwrite")
    original = context.read_file_contents[URI].content
    operations, error = protocol.parse(program + "\nsdk.commit()", context)
    assert operations is None and error
    assert context.read_file_contents[URI].content == original


def test_scalar_updates_remain_available():
    protocol, context = _bound(edit_mode="overwrite")
    operations, error = protocol.parse("preferences_1.update(score=1)\nsdk.commit()", context)
    assert error is None
    assert operations.model_dump()["preferences"][0]["score"] == 1


@pytest.mark.parametrize("error", [None, "unterminated string literal"])
def test_overwrite_prompts_and_retries_do_not_reintroduce_disabled_methods(error):
    protocol, context = _bound(edit_mode="overwrite")
    prompts = [
        protocol.render_contract(context),
        protocol.render_reference_rules(context),
        protocol.render_format_retry(error),
        protocol.render_patch_repair([]),
    ]
    for prompt in prompts:
        for method in ("edit", "drop", "sed"):
            assert f"field.{method}(" not in prompt
            assert f"content.{method}(" not in prompt
        assert "search=/replace=/text=" not in prompt
    assert "field.overwrite()" in protocol.render_format_retry(error)
