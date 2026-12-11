"""A large compile whose Runtime cannot run the Skill's scripts asks the caller before it starts."""

import pytest

from openviking.server.identity import RequestContext, Role

SKILL = "viking://system/compile/example-skills/llm-wiki"
SOURCE = "viking://resources/many-notes"
TARGET = "viking://resources/many-notes-wiki"


class _RuntimeWithoutAShell:
    async def get_capabilities(self, connection=None):
        return {"exec_enabled": False}


async def write_sources(service, ctx, count):
    for index in range(count):
        # Three levels deep, as a real corpus is.
        await service.viking_fs.write_file(f"{SOURCE}/topic/{index % 3}/note-{index}.md", "note", ctx=ctx)


@pytest.mark.asyncio
async def test_source_files_are_counted_on_the_default_store_up_to_the_limit(client, service):
    ctx = RequestContext(user=service.user, role=Role.ROOT)
    await write_sources(service, ctx, 7)
    count = service.compile._count_source_files

    assert await count([SOURCE], ctx, 100) == 7
    # Counting stops once the limit is reached, and every source directory counts once.
    assert 3 <= await count([SOURCE], ctx, 3) <= 7
    assert await count([SOURCE, SOURCE], ctx, 100) == 14


@pytest.mark.asyncio
async def test_a_large_compile_without_scripts_is_refused_until_the_caller_confirms(client, service):
    ctx = RequestContext(user=service.user, role=Role.ROOT)
    service.compile.configure_local_backend("http://localhost:1", "")
    service.compile._client = lambda: _RuntimeWithoutAShell()
    await write_sources(service, ctx, 100)
    body = {"from": [SOURCE], "to": TARGET, "skill": SKILL}

    refused = await client.post("/api/v1/compile", json=body)

    # The refusal comes before any task exists, so the caller can simply send the request again.
    assert refused.status_code == 412, refused.text
    error = refused.json()["error"]
    assert error["code"] == "FAILED_PRECONDITION"
    assert error["details"] == {
        "reason": "confirm_no_shell",
        "file_count": 100,
        "threshold": 100,
        "skill": SKILL,
    }
    assert "confirm_no_shell" in error["message"]

    # Once the caller confirms, the same request passes the gate.
    from openviking.service.compile_service import CompileInputs

    confirmed = await service.compile._normalize_request(
        CompileInputs.model_validate(body | {"args": {"confirm_no_shell": True}}), ctx
    )
    await service.compile._check_runtime_scripts(confirmed, {"account_id": ctx.account_id}, ctx, "manual")
