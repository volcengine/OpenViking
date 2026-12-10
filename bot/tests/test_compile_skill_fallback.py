"""A Skill that runs scripts, on an executor that may not have a shell."""

import pytest

from vikingbot.compile.models import CompileFailure, CompileRequest
from vikingbot.compile.service import _frontmatter_value, _graph_node, skill_for_executor

SCRIPTED = (
    "---\nname: llm-wiki\ndescription: compiles a wiki\nformat_version: 2\nrequires_exec: true\n"
    "fallback_skill: viking://system/compile/example-skills/llm-wiki\n---\n# LLM Wiki\n"
)
PROMPT_ONLY = "---\nname: llm-wiki\ndescription: compiles a wiki\n---\n# LLM Wiki\n"


def test_a_scripted_skill_falls_back_where_there_is_no_shell():
    assert skill_for_executor(SCRIPTED, exec_enabled=False) == "viking://system/compile/example-skills/llm-wiki"


def test_the_scripted_skill_runs_where_there_is_a_shell():
    assert skill_for_executor(SCRIPTED, exec_enabled=True) is None
    assert skill_for_executor(PROMPT_ONLY, exec_enabled=False) is None


def test_a_node_of_a_compile_graph_never_falls_back():
    # A node is one piece of a compile already split for the scripted Skill.
    with pytest.raises(CompileFailure) as failure:
        skill_for_executor(SCRIPTED, exec_enabled=False, allow_fallback=False)
    assert failure.value.code == "SKILL_REQUIRES_EXEC"


def test_a_scripted_skill_without_a_fallback_is_rejected_up_front():
    skill = SCRIPTED.replace("fallback_skill: viking://system/compile/example-skills/llm-wiki\n", "")
    with pytest.raises(CompileFailure) as failure:
        skill_for_executor(skill, exec_enabled=False)
    assert failure.value.code == "SKILL_REQUIRES_EXEC"


@pytest.mark.parametrize("text", ["# no frontmatter\n", "---\nunfinished: yes\n", SCRIPTED])
def test_frontmatter_values_are_read_only_from_the_header(text):
    assert _frontmatter_value(text, "requires_exec") == ("true" if text is SCRIPTED else None)
    assert _frontmatter_value(SCRIPTED, "missing") is None


def test_a_request_for_a_compile_node_is_recognised():
    node = {"task_id": "cmp_" + "a" * 32, "node_id": "n0003", "kind": "leaf"}
    request = CompileRequest(from_=["viking://resources/a"], to="viking://resources/out", skill="viking://skills/s", args={"compile_node": node})
    assert _graph_node(request) == node
    plain = CompileRequest(from_=["viking://resources/a"], to="viking://resources/out", skill="viking://skills/s", args={"manifest_uri": "x"})
    assert _graph_node(plain) is None
