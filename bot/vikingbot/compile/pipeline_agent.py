"""Private file-tool workers; successful natural completion exposes their output directory."""

from __future__ import annotations

import json
from copy import copy

from vikingbot.agent.remote_skills import ActiveRemoteSkill, SkillRuntimeContext
from vikingbot.agent.tools.compile import CompileChildTool, CompileImageReadTool
from vikingbot.agent.tools.ov_file import VikingMultiReadTool
from vikingbot.agent.tools.registry import ToolRegistry
from vikingbot.compile.models import COMPILE_DRAFT_ROOT
from vikingbot.compile.simple import CompileReadTool
from vikingbot.compile.skill_resources import EvidenceReader


async def bind_shell(runtime, registry):
    """Give the worker the shell when the Runtime lets a compile run scripts.

    The shell is bound to the Skill, so that a Skill script the worker names by its
    Skill-relative path is run from the copy the Runtime keeps. Returns the Skill's
    runtime context and the active Skill, or (None, None) when there is no shell.
    """
    if not runtime.exec_enabled:
        return None, None
    exec_tool = runtime.loop.tools.get("exec")
    if exec_tool is None:
        return None, None
    skill_runtime = SkillRuntimeContext(
        config=runtime.loop.config,
        sandbox_manager=runtime.loop.sandbox_manager,
        session_key=runtime.session_key,
        workspace_id=runtime.loop.sandbox_manager.to_workspace_id(runtime.session_key),
        openviking_connection=runtime.connection,
        actor_peer_id=(runtime.connection or {}).get("actor_peer_id"),
        reject_unlisted_exec_paths=False,
    )
    active = await skill_runtime.activate_from_read(f"{runtime.request.skill}/SKILL.md", runtime.skill)
    if active is None:
        raise ValueError("Expected a remote Skill definition")
    registry.register(copy(exec_tool))
    return skill_runtime, active


async def worker_tools(runtime, output_root, readonly_paths, data):
    """Return the tools of one worker, the Skill its shell is bound to, and the target reader.

    The target reader is returned as well because it records the revisions of the target
    files the worker saw, which the pipeline compares before it publishes.
    """
    registry = ToolRegistry(config=runtime.loop.config)
    for name in ("read_file", "write_file", "edit_file"):
        tool = runtime.loop.tools.get(name)
        if tool is None:
            raise ValueError(f"Compile requires {name}")
        registry.register(
            CompileChildTool(tool, output_root, merge_only=True, readonly_paths=readonly_paths)
        )
    reader = EvidenceReader(
        runtime.files,
        data,
        recovery_evidence=(
            runtime.recovery_evidence if (runtime.changes or {}).get("recovery_sources") else None
        ),
    )
    if reader.allowed:
        registry.register(reader)
    multi_read = VikingMultiReadTool(config=runtime.loop.config, client=runtime.client)
    target_reader = CompileImageReadTool(multi_read, {}, target=runtime.target)
    registry.register(
        CompileReadTool(
            target_reader,
            roots=[runtime.request.skill, runtime.target],
            recovery_roots=[],
        )
    )
    search = runtime.loop.tools.get("openviking_search")
    if search is not None:

        async def search_target(tool_context=None, **arguments):
            arguments["target_uri"] = runtime.target
            return await search.execute(tool_context, **arguments)

        scoped = copy(search)
        scoped.execute = search_target
        registry.register(scoped)
    skill_runtime, active = await bind_shell(runtime, registry)
    return registry, skill_runtime, active, target_reader


async def skill_location(runtime, skill_runtime, active: ActiveRemoteSkill) -> str:
    """Say where the Skill's files are on disk, so a worker stops looking for them.

    The Skill is not in the worker's directory: its files are put on disk when it is
    materialized. A worker that does not know that lists directories, searches the
    machine and finally copies the script into its own output.
    """
    skill_dir = await skill_runtime.materialize(active)
    return (
        f"\nThe Skill's files are on disk under {skill_dir}; a Skill script is at "
        f"{skill_dir}/scripts/<name>.py. Do not look for them elsewhere, and never copy "
        "one into the output directory."
    )


async def write_drafts(runtime, system, data, *, stage, worker, attempt_id):
    """Run the worker and return its output root, summary and observed target revisions."""
    root = f"{COMPILE_DRAFT_ROOT}/{attempt_id}"
    output_root = f"{root}/output"
    sandbox = runtime.files.sandbox
    assignment = dict(data)
    assignment["documents"] = []
    readonly_paths = {"assignment.json": f"{root}/assignment.json"}
    for index, document in enumerate(data.get("documents", [])):
        path = f"inputs/{index}.md"
        await sandbox.write_file(
            f"{root}/{path}", await sandbox.read_file(document["workspace_path"])
        )
        assignment["documents"].append(
            {
                "path": document["path"],
                "content_file": path,
                "worker_summary": document["worker_summary"],
            }
        )
        readonly_paths[path] = f"{root}/{path}"
    await sandbox.write_file(f"{root}/assignment.json", json.dumps(assignment, ensure_ascii=False))
    registry, skill_runtime, active, target_reader = await worker_tools(
        runtime, output_root, readonly_paths, data
    )
    if skill_runtime is not None:
        system += await skill_location(runtime, skill_runtime, active)
    final = await runtime.run_agent(
        stage,
        registry,
        skill_runtime=skill_runtime,
        worker=worker,
        attempt_id=attempt_id,
        messages=[
            {
                "role": "system",
                "content": system + "\nRead assignment.json with read_file. "
                "Read all assigned materials. For large files, read in pages with read_file "
                "or openviking_multi_read using offset and limit; continue from the next offset. "
                "assignment.json and assigned inputs/ paths "
                "are read-only. Use write_file and edit_file for deliverable Markdown, "
                "with paths relative to the publication destination. Read and edit your "
                "outputs using the same paths. Write only deliverables, without scratch files. "
                f"The current time is {runtime.timestamp}; do not run a command to read it. "
                "Finish with a brief completion message after all writes succeed. "
                "A completion message alone does not produce files.",
            },
            {
                "role": "user",
                "content": "Process assignment.json and write the requested Markdown files.",
            },
        ],
    )
    if final is None:
        raise ValueError(f"{stage}: worker exhausted its turn budget before completion")
    return output_root, final, target_reader.target_revisions
