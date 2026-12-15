"""Private file-tool workers; successful natural completion exposes their output directory."""

from __future__ import annotations

import json
from copy import copy

from vikingbot.agent.tools.compile import CompileChildTool, CompileImageReadTool
from vikingbot.agent.tools.ov_file import VikingMultiReadTool
from vikingbot.agent.tools.registry import ToolRegistry
from vikingbot.compile.models import COMPILE_DRAFT_ROOT
from vikingbot.compile.simple import CompileReadTool
from vikingbot.compile.skill_resources import EvidenceReader


async def bind_shell(runtime, registry) -> None:
    """Give the worker the shell when the Runtime lets a compile run scripts.

    The Skill the shell would be bound to is already on disk for the whole task, so the
    worker runs its scripts from that directory and no Skill is activated here.
    """
    if not runtime.exec_enabled:
        return
    if not runtime.skill_dir:
        raise ValueError("The compile pipeline must prepare the Skill before it starts workers")
    exec_tool = runtime.loop.tools.get("exec")
    if exec_tool is not None:
        registry.register(copy(exec_tool))


async def worker_tools(runtime, output_root, readonly_paths, data):
    """Return the tools of one worker and its target reader.

    The target reader is returned as well because it records the revisions of the target
    files the worker saw, which the pipeline compares before it publishes.
    """
    if not runtime.skill_dir:
        raise ValueError("The compile pipeline must prepare the Skill before it starts workers")
    registry = ToolRegistry(config=runtime.loop.config)
    # The task prepared the Skill once, so every worker reads its attachments from that copy.
    read_roots = (runtime.skill_dir,)
    for name in ("read_file", "write_file", "edit_file"):
        tool = runtime.loop.tools.get(name)
        if tool is None:
            raise ValueError(f"Compile requires {name}")
        registry.register(
            CompileChildTool(
                tool,
                output_root,
                merge_only=True,
                readonly_paths=readonly_paths,
                read_roots=read_roots,
            )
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
    await bind_shell(runtime, registry)
    return registry, target_reader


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
    registry, target_reader = await worker_tools(runtime, output_root, readonly_paths, data)
    final = await runtime.run_agent(
        stage,
        registry,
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
                + (
                    f"The Skill's files are under {runtime.skill_dir}. "
                    if runtime.skill_dir
                    else ""
                )
                + "Finish with a brief completion message after all writes succeed. "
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
