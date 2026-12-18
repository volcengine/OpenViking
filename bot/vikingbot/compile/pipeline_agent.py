"""Private file-tool workers; successful natural completion exposes their output directory."""

from __future__ import annotations

import json
from copy import copy

from vikingbot.agent.tools.base import Tool
from vikingbot.agent.tools.compile import CompileChildTool, CompileImageReadTool
from vikingbot.agent.tools.ov_file import VikingMultiReadTool
from vikingbot.agent.tools.registry import ToolRegistry
from vikingbot.compile.models import COMPILE_DRAFT_ROOT
from vikingbot.compile.renderer import validate_relative_file_path
from vikingbot.compile.simple import CompileReadTool
from vikingbot.compile.skill_resources import EvidenceReader

# Avoid repeating a tool schema across turns just to save a short write.
_MIN_REUSE_CHARS = 1024


class AssignedDraftReuse(Tool):
    """Copy only an assigned snapshot into the worker's own output directory."""

    name = "reuse_draft"
    description = (
        "After checking all evidence, copy an unchanged assignment.json draft to its original "
        "output path. Use write_file for changes."
    )
    parameters = {
        "type": "object",
        "properties": {
            "content_file": {"type": "string"},
        },
        "required": ["content_file"],
        "additionalProperties": False,
    }

    def __init__(self, sandbox, drafts, writer):
        self.sandbox = sandbox
        self.drafts = drafts
        self.writer = writer

    async def execute(self, tool_context=None, *, content_file):
        if content_file not in self.drafts:
            raise ValueError("Draft is outside this Reduce assignment")
        path, snapshot = self.drafts[content_file]
        path = validate_relative_file_path(path)
        content = (await self.sandbox.read_file_bytes(snapshot)).decode("utf-8")
        if not path.lower().endswith(".md") or not content.strip():
            raise ValueError("Reused draft must be nonempty UTF-8 Markdown")
        return await self.writer.execute(tool_context, path=path, content=content)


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
    return registry, target_reader


async def write_drafts(runtime, system, data, *, stage, worker, attempt_id):
    """Run the worker and return its output root, summary and observed target revisions."""
    root = f"{COMPILE_DRAFT_ROOT}/{attempt_id}"
    output_root = f"{root}/output"
    sandbox = runtime.files.sandbox
    assignment = dict(data)
    allow_reuse = assignment.pop("allow_draft_reuse", False)
    assigned = {}
    assignment["documents"] = []
    readonly_paths = {"assignment.json": f"{root}/assignment.json"}
    for index, document in enumerate(data.get("documents", [])):
        path = f"inputs/{index}.md"
        body = await sandbox.read_file(document["workspace_path"])
        await sandbox.write_file(f"{root}/{path}", body)
        assignment["documents"].append(
            {
                "path": document["path"],
                "content_file": path,
                "worker_summary": document["worker_summary"],
            }
        )
        readonly_paths[path] = f"{root}/{path}"
        if allow_reuse and len(body) >= _MIN_REUSE_CHARS:
            assigned[path] = (document["path"], readonly_paths[path])
    await sandbox.write_file(f"{root}/assignment.json", json.dumps(assignment, ensure_ascii=False))
    registry, target_reader = await worker_tools(runtime, output_root, readonly_paths, data)
    if assigned:
        registry.register(AssignedDraftReuse(sandbox, assigned, registry.get("write_file")))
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
                f"The Skill's files are under {runtime.skill_dir}. "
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
