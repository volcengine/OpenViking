"""Private file-tool workers; successful natural completion exposes their output directory."""

from __future__ import annotations

import json
import posixpath
import re
from copy import copy

from openviking.core.namespace import classify_uri
from vikingbot.agent.tools.base import Tool
from vikingbot.agent.tools.compile import CompileChildTool, CompileImageReadTool
from vikingbot.agent.tools.ov_file import VikingMultiReadTool
from vikingbot.agent.tools.registry import ToolRegistry
from vikingbot.compile.loop import CompileReadTool
from vikingbot.compile.models import COMPILE_DRAFT_ROOT, RESULT_JSON
from vikingbot.compile.renderer import normalize_conflict_blocks, validate_resource_markdown
from vikingbot.compile.skill_resources import EvidenceReader


class StoredPageTool(Tool):
    """A file tool that refuses a page storage would refuse, so its worker corrects the page at once.

    It wraps the file tools inside CompileChildTool, so the path is already the worker's
    workspace path.
    """

    def __init__(self, tool, sandbox, target):
        self.tool, self.sandbox = tool, sandbox
        self.checks = classify_uri(target).context_type == "resource"

    @property
    def name(self):
        return self.tool.name

    @property
    def description(self):
        return self.tool.description

    @property
    def parameters(self):
        return self.tool.parameters

    async def execute(self, tool_context, **kwargs):
        result = await self.tool.execute(tool_context, **kwargs)
        path = str(kwargs.get("path", ""))
        if (
            self.checks
            and self.tool.name in {"write_file", "edit_file"}
            and result.startswith("Successfully ")
            and (path.lower().endswith(".md") or path.rsplit("/", 1)[-1] == RESULT_JSON)
        ):
            content = await self.sandbox.read_file_bytes(path)
            if self.checks and path.lower().endswith(".md"):
                normalized = normalize_conflict_blocks(content.decode("utf-8")).encode("utf-8")
                if normalized != content:
                    await self.sandbox.write_file(path, normalized.decode("utf-8"))
                    content = normalized
            if path.rsplit("/", 1)[-1] == RESULT_JSON:
                try:
                    rejection = (
                        None if isinstance(json.loads(content), dict) else "must be a JSON object"
                    )
                except ValueError as exc:
                    rejection = f"is not valid JSON ({exc})"
                rejection = f"{RESULT_JSON} {rejection}" if rejection else None
            else:
                rejection = validate_resource_markdown(path, content)
            if rejection:
                raise ValueError(rejection)
        return result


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
                StoredPageTool(tool, runtime.files.sandbox, runtime.target),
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


_PAGE_LINK = re.compile(r"\]\(<?([a-z0-9_\-./ ]+\.md)(?:#[^)>]*)?>?\)", re.IGNORECASE)
_CONFLICT_BLOCK = re.compile(r"<!--\s*CONFLICTS_CONTENT\b(.*?)-->", re.DOTALL)
_SOURCE_LINK = re.compile(r"viking://[^\s)>\]\"']+")


async def _write_bundle(runtime, root, data) -> str | None:
    """Write a shard's text sources into one line-numbered file, so a worker reads its shard once.

    Image sources cannot be bundled; the file names the read_evidence ID that shows each one.
    """
    inputs = data.get("inputs", [])
    if not inputs or not all("id" in item for item in inputs):
        return None
    sections = []
    for number, item in enumerate(inputs, 1):
        source = await runtime.files.get(f"sources/{item['id']}")
        if source is None:
            raise ValueError("Assigned source is missing")
        header = f"## Source {number} of {len(inputs)}: {source['uri']}"
        if source.get("image"):
            sections.append(
                f'{header}\nImage source: view it with read_evidence(source_range="{item["id"]}").'
            )
            continue
        position = f"Lines {source['start_line']}-{source['end_line']} of the original file."
        if source.get("continues_before"):
            position = "This source continues an earlier one. " + position
        if source.get("continues_after"):
            position += " The file continues in another source."
        body = "\n".join(
            f"L{source['start_line'] + index}: {line}"
            for index, line in enumerate(source["text"].splitlines())
        )
        sections.append(
            "\n".join(part for part in (header, position, source.get("context"), body) if part)
        )
    path = "inputs/shard.md"
    await runtime.files.sandbox.write_file(f"{root}/{path}", "\n\n".join(sections) + "\n")
    return path


def skipped_sources(manifest) -> dict:
    """Return the URIs a worker's result.json declares as skipped, with the reason."""
    skipped = {}
    for item in (manifest or {}).get("skipped") or []:
        if isinstance(item, dict) and isinstance(item.get("source"), str):
            skipped[item["source"]] = str(item.get("reason") or "")
    return skipped


async def output_problems(runtime, output_root, data, stage) -> list[str]:
    """Return what a worker must still correct in its output: sources no page cites, links to
    pages that do not exist when the target has no pages, and sources a merge dropped."""
    sandbox = runtime.files.sandbox
    pages, manifest, texts = "", None, {}
    for entry in await sandbox.list_files(output_root, max_entries=None):
        content = (await sandbox.read_file_bytes(entry.path)).decode("utf-8", "replace")
        if entry.path == f"{output_root}/{RESULT_JSON}":
            try:
                manifest = json.loads(content)
            except ValueError:
                manifest = None
        elif entry.path.lower().endswith(".md"):
            pages += content
            texts[entry.path[len(output_root) + 1 :]] = content
    problems = []
    skipped = skipped_sources(manifest)
    uncited = []
    for item in data.get("inputs", []):
        source = await runtime.files.get(f"sources/{item['id']}") if "id" in item else None
        if source and source["uri"] not in pages and source["uri"] not in skipped:
            uncited.append(source["uri"])
    if uncited:
        problems.append("No page you wrote cites these assigned sources: " + ", ".join(uncited))
    if stage == "reduce":
        # A merged page keeps every source its drafts cited.
        known = {
            metadata["uri"]
            for metadata in runtime.evidence.values()
            if not metadata.get("change_type")
        }
        cited = set()
        for document in data.get("documents", []):
            draft = await sandbox.read_file_bytes(document["workspace_path"])
            cited.update(
                link.rstrip(".,;:")
                for link in _SOURCE_LINK.findall(draft.decode("utf-8", "replace"))
                if link.rstrip(".,;:") in known
            )
        kept = set(_SOURCE_LINK.findall(pages))
        dropped = sorted(cited - kept)
        if dropped:
            problems.append(
                "The drafts cite these sources but your pages do not: "
                + ", ".join(dropped)
                + ". Add each one to the page that uses its content and to its Sources list."
            )
    if not runtime.target_has_content:
        missing = set()
        for path, text in texts.items():
            for target in _PAGE_LINK.findall(_CONFLICT_BLOCK.sub("", text)):
                resolved = posixpath.normpath(
                    posixpath.join(posixpath.dirname(path), target.split("#", 1)[0])
                )
                if resolved not in texts and not target.startswith("#"):
                    missing.add(f"{path} -> {target}")
        if missing:
            problems.append(
                "These links point to pages that do not exist: "
                + ", ".join(sorted(missing))
                + ". Remove them or link to a page you wrote."
            )
    return problems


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
    bundle = await _write_bundle(runtime, root, data) if stage == "map" else None
    if bundle:
        assignment["bundle"] = bundle
        readonly_paths[bundle] = f"{root}/{bundle}"
    await sandbox.write_file(f"{root}/assignment.json", json.dumps(assignment, ensure_ascii=False))
    registry, target_reader = await worker_tools(runtime, output_root, readonly_paths, data)
    reading = (
        "Read assignment.json with read_file, then read the whole shard bundle it names with "
        "one read_file call. View image sources with read_evidence. "
        if bundle
        else "Read assignment.json with read_file. "
        "Read all assigned materials. For large files, read in pages with read_file "
        "or openviking_multi_read using offset and limit; continue from the next offset. "
    )
    messages = [
        {
            "role": "system",
            "content": system + "\n" + reading + "assignment.json and assigned inputs/ paths "
            "are read-only. Use write_file and edit_file for deliverable Markdown, "
            "with paths relative to the publication destination. Read and edit your "
            "outputs using the same paths. Write one file per response, and only "
            "deliverables, without scratch files. "
            f"The current time is {runtime.timestamp}; do not run a command to read it. "
            f"The Skill's files are under {runtime.skill_dir}. "
            + "Finish with a brief completion message after all writes succeed. "
            "A completion message alone does not produce files.",
        },
        {
            "role": "user",
            "content": "Process assignment.json and write the requested Markdown files.",
        },
    ]
    final = await runtime.run_agent(
        stage, registry, worker=worker, attempt_id=attempt_id, messages=messages
    )
    # A page the pipeline would drop for a missing citation is corrected while the worker
    # still holds the sources in its context.
    for _ in range(2):
        if final is None:
            raise ValueError(f"{stage}: worker exhausted its turn budget before completion")
        problems = (
            await output_problems(runtime, output_root, data, stage)
            if classify_uri(runtime.target).context_type == "resource"
            else []
        )
        if not problems:
            break
        messages = runtime.loop.context.add_assistant_message(messages, final, [])
        messages.append(
            {
                "role": "user",
                "content": " ".join(problems)
                + ". Read each uncited source and add what it states to the page about its "
                "subject, citing its URI, or list it under skipped in result.json with the "
                "reason. Then finish with a brief completion message.",
            }
        )
        final = await runtime.run_agent(
            stage, registry, worker=worker, attempt_id=attempt_id, messages=messages
        )
    if final is None:
        raise ValueError(f"{stage}: worker exhausted its turn budget before completion")
    return output_root, final, target_reader.target_revisions
