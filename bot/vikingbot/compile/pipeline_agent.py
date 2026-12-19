"""Private file-tool workers; successful natural completion exposes their output directory."""

from __future__ import annotations

import json
import posixpath
import re
import shlex
from copy import copy

from openviking.core.namespace import classify_uri
from vikingbot.agent.tools.base import Tool
from vikingbot.agent.tools.compile import CompileChildTool, CompileImageReadTool
from vikingbot.agent.tools.ov_file import VikingMultiReadTool
from vikingbot.agent.tools.registry import ToolRegistry
from vikingbot.compile import citations
from vikingbot.compile.loop import CompileReadTool
from vikingbot.compile.models import COMPILE_DRAFT_ROOT, RESULT_JSON
from vikingbot.compile.page_plan import document_id
from vikingbot.compile.renderer import normalize_conflict_blocks, validate_resource_markdown
from vikingbot.compile.skill_resources import EvidenceReader


class InvalidDraft(ValueError):
    """An invalid or unfinished worker draft that can be regenerated in isolation."""


class StoredPageTool(Tool):
    """A file tool that refuses a page storage would refuse, so its worker corrects the page at once.

    It wraps the file tools inside CompileChildTool, so the path is already the worker's
    workspace path.
    """

    def __init__(self, tool, sandbox, target, sources=None):
        self.tool, self.sandbox = tool, sandbox
        self.checks = classify_uri(target).context_type == "resource"
        # Sources the page may cite by marker; None when the worker writes without markers.
        self.sources = sources

    @property
    def name(self):
        return self.tool.name

    @property
    def description(self):
        return self.tool.description

    @property
    def parameters(self):
        return self.tool.parameters

    def _stored_page(self, text):
        """Return the page as the worker wrote it, refusing a marker that names no source.

        Markers stay in the page: the worker runs the Skill's script to turn them into links.
        """
        if self.sources is not None:
            unknown = sorted(
                {
                    f"[[s{number}]]"
                    for number in citations.cited_numbers(text)
                    if number not in self.sources
                }
            )
            if unknown:
                raise ValueError(
                    "Unknown source markers: "
                    + ", ".join(unknown)
                    + ". Cite a source by its number from the assignment."
                )
        return normalize_conflict_blocks(text)

    def _stored_result(self, text):
        """Return result.json as it is stored, with skipped sources named by their URIs."""
        try:
            result = json.loads(text)
        except ValueError as exc:
            raise ValueError(f"{RESULT_JSON} is not valid JSON ({exc})") from exc
        if not isinstance(result, dict):
            raise ValueError(f"{RESULT_JSON} must be a JSON object")
        if self.sources is None or not isinstance(result.get("skipped"), list):
            return text
        skipped = []
        for item in result["skipped"]:
            source = item.get("source") if isinstance(item, dict) else None
            number = citations.cited_numbers(f"[[{source}]]") if source else []
            named = self.sources.get(number[0]) if number else None
            if named is None:
                raise ValueError(
                    f"{RESULT_JSON} names a skipped source that is not in the assignment: "
                    f"{source}. Name it by its number, such as s3."
                )
            skipped.append({**item, "source": named.uri})
        return json.dumps({**result, "skipped": skipped}, ensure_ascii=False, indent=2)

    async def execute(self, tool_context, **kwargs):
        result = await self.tool.execute(tool_context, **kwargs)
        path = str(kwargs.get("path", ""))
        if not (
            self.checks
            and self.tool.name in {"write_file", "edit_file"}
            and result.startswith("Successfully ")
            and (path.lower().endswith(".md") or path.rsplit("/", 1)[-1] == RESULT_JSON)
        ):
            return result
        content = await self.sandbox.read_file_bytes(path)
        is_result = path.rsplit("/", 1)[-1] == RESULT_JSON
        stored = (
            self._stored_result(content.decode("utf-8"))
            if is_result
            else self._stored_page(content.decode("utf-8"))
        )
        if not is_result:
            rejection = validate_resource_markdown(path, stored.encode("utf-8"))
            if rejection:
                raise ValueError(rejection)
        if stored.encode("utf-8") != content:
            await self.sandbox.write_file(path, stored)
        return result


async def worker_tools(runtime, output_root, readonly_paths, data):
    """Return the tools of one worker and its target reader.

    The target reader is returned as well because it records the revisions of the target
    files the worker saw, which the pipeline compares before it publishes. A worker whose
    assignment lists sources writes citations as markers, which its file tools resolve.
    """
    if not runtime.skill_dir:
        raise ValueError("The compile pipeline must prepare the Skill before it starts workers")
    numbered = await assigned_sources(runtime, data) if uses_markers(runtime) else {}
    sources = {source.number: source for source in numbered.values()} or None
    registry = ToolRegistry(config=runtime.loop.config)
    # The task prepared the Skill once, so every worker reads its attachments from that copy.
    read_roots = (runtime.skill_dir,)
    for name in ("read_file", "write_file", "edit_file"):
        tool = runtime.loop.tools.get(name)
        if tool is None:
            raise ValueError(f"Compile requires {name}")
        registry.register(
            CompileChildTool(
                StoredPageTool(tool, runtime.files.sandbox, runtime.target, sources=sources),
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
_SOURCE_LINK = re.compile(r"(?<=\]\()viking://[^)\r\n]+|viking://[^\s)>\]\"']+")


def uses_markers(runtime) -> bool:
    """Return whether the workers of this compile cite sources with markers.

    A worker writes markers when the Skill ships the script that turns them into links. A Skill
    without that script gets pages as its workers write them.
    """
    return bool(
        runtime.profile
        and runtime.profile.scripts
        and classify_uri(runtime.target).context_type == "resource"
    )


async def assigned_sources(runtime, data) -> dict[str, citations.Source]:
    """Return the sources of one assignment keyed by URI, each with its citation number.

    Ranges of one file share a number, so a page cites a file once however many ranges the
    file was read in. The number follows the order of the assignment. The label of a file is
    its document's title, with the file's position when the document has several files.
    """
    uris: list[str] = []
    for item in data.get("inputs", []):
        source = await runtime.files.get(f"sources/{item['id']}") if "id" in item else None
        if source is not None and source["uri"] not in uris:
            uris.append(source["uri"])
    if not uris:
        # A merge assignment names no inputs; its sources are those its drafts cite.
        for document in data.get("documents", []):
            draft = await runtime.files.sandbox.read_file(document["workspace_path"])
            for uri in _SOURCE_LINK.findall(draft):
                if uri not in uris:
                    uris.append(uri)
    groups: dict[str, list[str]] = {}
    for uri in uris:
        groups.setdefault(document_id(uri), []).append(uri)
    labels: dict[str, str] = {}
    for document, files in groups.items():
        title = runtime.titles.get(document) or files[0].rsplit("/", 1)[-1].removesuffix(".md")
        for position, uri in enumerate(files, 1):
            labels[uri] = title if len(files) == 1 else f"{title} (part {position})"
    return citations.sources_of(uris, labels)


async def _write_bundle(runtime, root, data) -> str | None:
    """Write a shard's text sources into one line-numbered file, so a worker reads its shard once.

    Image sources cannot be bundled; the file names the read_evidence ID that shows each one.
    """
    inputs = data.get("inputs", [])
    if not inputs or not all("id" in item for item in inputs):
        return None
    sources = await assigned_sources(runtime, data)
    sections = []
    for number, item in enumerate(inputs, 1):
        source = await runtime.files.get(f"sources/{item['id']}")
        if source is None:
            raise ValueError("Assigned source is missing")
        uri = source["uri"]
        header = (
            f"## Source {number} of {len(inputs)}: {uri}\n"
            f"Cite it as {citations.marker(sources[uri].number)}."
        )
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


async def cited_by_drafts(runtime, drafts) -> set[str]:
    """Return the URIs cited by the drafts a merge worker was given."""
    cited = set()
    for draft in drafts:
        text = await runtime.files.sandbox.read_file(draft["workspace_path"])
        cited.update(_SOURCE_LINK.findall(text))
    return {uri.rstrip(".,;:") for uri in cited}


async def output_problems(runtime, output_root, data) -> list[str]:
    """Return what a worker must still correct in its output: sources no page cites, markers
    the Skill's script has not turned into links, sources a merge dropped, and links to pages
    that do not exist when the target has no pages."""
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
    sources = (await assigned_sources(runtime, data)).values()
    # Before the citation script runs a page cites by marker; after it, by link.
    uncited = [
        citations.marker(source.number)
        for source in sources
        if source.uri not in pages
        and citations.marker(source.number) not in pages
        and source.uri not in skipped
    ]
    if uncited:
        problems.append(
            "No page you wrote cites these assigned sources: "
            + ", ".join(uncited)
            + ". Cite each with its marker or list it under skipped in result.json."
        )
    if len(data.get("documents", [])) > 1:
        # A merged page keeps every source its drafts cited.
        cited = await cited_by_drafts(runtime, data["documents"])
        dropped = [
            citations.marker(source.number)
            for source in sources
            if source.uri in cited
            and source.uri not in pages
            and citations.marker(source.number) not in pages
        ]
        if dropped:
            problems.append(
                "The drafts you merged cite these sources but your pages do not: "
                + ", ".join(dropped)
                + ". Keep a claim that cites each of them."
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


async def run_citation_script(runtime, script: str, catalog: str, output_root: str) -> None:
    """Run the Skill's citation script on every page a worker wrote.

    The script is the Skill's own: it turns the page's markers into links and writes the
    page's Sources list. A single agent that runs the whole compile runs the same script when
    it saves a page. A page the script refuses ends this worker with the script's message.
    """
    pages = [
        entry.path
        for entry in await runtime.files.sandbox.list_files(output_root, max_entries=None)
        if entry.path.lower().endswith(".md")
    ]
    for page in pages:
        command = " ".join(shlex.quote(part) for part in ("python3", script, page, catalog))
        output = await runtime.files.sandbox.execute(command, timeout=runtime.limits.script_timeout)
        # The sandbox reports a failed command with its exit code or an Error line.
        if "Exit code:" in output or output.startswith("Error:"):
            raise InvalidDraft(f"The Skill's citation script failed on {page}: {output[-400:]}")
        # Replacing markers can invalidate a conflict record's exact match in the body.
        rejection = validate_resource_markdown(
            page, await runtime.files.sandbox.read_file_bytes(page)
        )
        if rejection:
            raise InvalidDraft(rejection)


async def write_drafts(runtime, system, data, *, stage, worker, attempt_id):
    """Run the worker and return its output root, summary and observed target revisions."""
    root = f"{COMPILE_DRAFT_ROOT}/{attempt_id}"
    output_root = f"{root}/output"
    sandbox = runtime.files.sandbox
    assignment = dict(data)
    assignment["documents"] = []
    readonly_paths = {"assignment.json": f"{root}/assignment.json"}
    numbered = await assigned_sources(runtime, data) if uses_markers(runtime) else {}
    sources = {source.number: source for source in numbered.values()} or None
    for index, document in enumerate(data.get("documents", [])):
        path = f"inputs/{index}.md"
        draft = await sandbox.read_file(document["workspace_path"])
        if sources is not None:
            # A merge copies short markers; the Sources list is rebuilt after the merge.
            draft = citations.to_markers(draft, sources).split("\n## Sources", 1)[0].rstrip() + "\n"
        await sandbox.write_file(f"{root}/{path}", draft)
        assignment["documents"].append(
            {
                "path": document["path"],
                "content_file": path,
                "worker_summary": document["worker_summary"],
            }
        )
        readonly_paths[path] = f"{root}/{path}"
    catalog = f"{root}/sources.json"
    if sources is not None:
        # The catalog the Skill's citation script reads when the worker is done.
        await sandbox.write_file(
            catalog,
            json.dumps(
                {
                    "documents": [
                        {
                            "id": source.uri,
                            "title": source.title,
                            "files": [
                                {
                                    "marker": citations.marker(source.number),
                                    "uri": source.uri,
                                    "title": source.title,
                                }
                            ],
                        }
                        for source in sources.values()
                    ]
                },
                ensure_ascii=False,
            ),
        )
    bundle = await _write_bundle(runtime, root, data) if stage == "map" else None
    if stage == "map" and data.get("pages"):
        assignment["pages"] = data["pages"]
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
            "with paths relative to the publication destination. Write only .md files and "
            "the optional result.json at the root. Never prefix paths with to/. Read and edit your "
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
            raise InvalidDraft(f"{stage}: worker exhausted its turn budget before completion")
        problems = await output_problems(runtime, output_root, data) if sources is not None else []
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
        raise InvalidDraft(f"{stage}: worker exhausted its turn budget before completion")
    if sources is not None:
        # The pages are complete: the Skill's script now turns their markers into links.
        await run_citation_script(
            runtime,
            f"{runtime.skill_dir}/scripts/{runtime.profile.scripts[0]}",
            catalog,
            output_root,
        )
        # Only resolved citations survive the handoff to the next worker.
        problems = await output_problems(runtime, output_root, data)
        if problems:
            raise InvalidDraft(" ".join(problems))
    return output_root, final, target_reader.target_revisions
