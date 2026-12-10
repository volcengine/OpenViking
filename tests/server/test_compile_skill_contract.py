"""Which Skills may update the pages another Skill produced."""

import pytest

from openviking.server.identity import RequestContext, Role
from openviking.service.compile_targets import CompileLifecycle


async def skill(fs, ctx, uri, front):
    await fs.write_file_bytes(f"{uri}/SKILL.md", f"---\n{front}---\n# Skill\n".encode("utf-8"), ctx=ctx)


@pytest.mark.asyncio
async def test_a_declared_contract_lets_a_skill_update_another_skills_output(client, service):
    ctx = RequestContext(user=service.user, role=Role.USER)
    fs = service.fs._viking_fs
    base = f"viking://user/{service.user.user_id}/skills"
    old, new = f"{base}/old", f"{base}/new"
    await skill(fs, ctx, old, "name: llm-wiki\ndescription: old\n")
    await skill(fs, ctx, new, f"name: llm-wiki\nformat_version: 2\nupdates_output_of: {old}\n")
    await skill(fs, ctx, f"{base}/v3", f"name: llm-wiki\nformat_version: 2\nupdates_output_of: {old}\n")
    await skill(fs, ctx, f"{base}/v4", "name: llm-wiki\nformat_version: 3\n")
    await skill(fs, ctx, f"{base}/other", "name: other-wiki\nformat_version: 2\n")
    lifecycle = CompileLifecycle(None, fs)

    # The same Skill, edited or not: incremental.
    assert await lifecycle._skill_output_contract(new, new, ctx) == (True, True)
    # A different Skill with the same declared contract: incremental.
    assert await lifecycle._skill_output_contract(new, f"{base}/v3", ctx) == (True, True)
    # The Skill it names as the one whose output it reads: incremental.
    assert await lifecycle._skill_output_contract(new, old, ctx) == (True, True)
    # A bumped contract version, or an unrelated Skill: a full compile.
    assert await lifecycle._skill_output_contract(f"{base}/v4", new, ctx) == (True, False)
    assert await lifecycle._skill_output_contract(new, f"{base}/other", ctx) == (True, False)
    # A Skill without a declaration keeps the strict rule.
    assert await lifecycle._skill_output_contract(old, old, ctx) == (False, True)
    assert await lifecycle._skill_output_contract(old, new, ctx) == (False, False)
