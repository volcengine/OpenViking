"""Private file-tool workers; successful natural completion exposes their output directory."""

from __future__ import annotations

import json
import posixpath
import re
from collections.abc import Iterable
from copy import copy
from functools import partial

from loguru import logger

from openviking.core.namespace import classify_uri
from vikingbot.agent.tools.base import Tool
from vikingbot.agent.tools.compile import CompileChildTool, CompileImageReadTool
from vikingbot.agent.tools.ov_file import VikingMultiReadTool
from vikingbot.agent.tools.registry import ToolRegistry
from vikingbot.compile import citations
from vikingbot.compile.loop import CompileReadTool
from vikingbot.compile.models import COMPILE_DRAFT_ROOT, RESULT_JSON
from vikingbot.compile.page_plan import PAGE_TYPES, document_id
from vikingbot.compile.renderer import (
    ROOT_INDEX_PATH,
    declared_frontmatter,
    normalize_conflict_blocks,
    repair_conflict_anchors,
    validate_resource_markdown,
)
from vikingbot.compile.skill_resources import EvidenceReader


class InvalidDraft(ValueError):
    """An invalid or unfinished worker draft that can be regenerated in isolation."""


class RecoveryReadTool(Tool):
    """Record a complete read of a recovery shard bundle as recovery evidence."""

    def __init__(self, tool, *, bundle: str, refs: Iterable[str], evidence: set[str]):
        self.tool = tool
        self.bundle = bundle
        self.refs = tuple(refs)
        self.evidence = evidence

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
        while path.startswith("./"):
            path = path[2:]
        if (
            path == self.bundle
            and kwargs.get("offset", 1) == 1
            and kwargs.get("limit") is None
            and isinstance(result, str)
            and not result.startswith("Error")
        ):
            self.evidence.update(self.refs)
        return result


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
        # Consecutive identical rejections of one page; a third drops unanchored conflicts.
        self._rejections: dict[str, tuple[str, int]] = {}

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

        Markers stay in the page until the pipeline resolves them in-process.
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
        assigned_uris = {source.uri for source in self.sources.values()}
        skipped = []
        for item in result["skipped"]:
            source = item.get("source") if isinstance(item, dict) else None
            if isinstance(source, str) and source in assigned_uris:
                skipped.append(item)
                continue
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
        path = str(kwargs.get("path", ""))
        should_check = (
            self.checks
            and self.tool.name in {"write_file", "edit_file"}
            and (path.lower().endswith(".md") or path.rsplit("/", 1)[-1] == RESULT_JSON)
        )
        previous: bytes | None = None
        if should_check and path:
            try:
                previous = await self.sandbox.read_file_bytes(path)
            except Exception:
                previous = None
        result = await self.tool.execute(tool_context, **kwargs)
        if not (should_check and result.startswith("Successfully ")):
            return result
        try:
            content = await self.sandbox.read_file_bytes(path)
            is_result = path.rsplit("/", 1)[-1] == RESULT_JSON
            stored = (
                self._stored_result(content.decode("utf-8"))
                if is_result
                else self._stored_page(content.decode("utf-8"))
            )
            if not is_result:
                stored = repair_conflict_anchors(stored)
                rejection = validate_resource_markdown(path, stored.encode("utf-8"))
                if rejection and rejection.startswith("CONFLICTS_CONTENT"):
                    previous_rejection, failures = self._rejections.get(path, ("", 0))
                    failures = failures + 1 if previous_rejection == rejection else 1
                    if failures >= 3:
                        stored = normalize_conflict_blocks(
                            repair_conflict_anchors(stored, drop_unmatched=True)
                        )
                        rejection = validate_resource_markdown(path, stored.encode("utf-8"))
                        logger.warning(
                            "Dropped unanchored conflict records from {}: {}",
                            path,
                            rejection or "page is valid",
                        )
                        failures = 0
                    if rejection:
                        self._rejections[path] = (rejection, failures)
                if rejection:
                    raise ValueError(rejection)
                self._rejections.pop(path, None)
        except ValueError:
            if previous is None:
                await self.sandbox.remove_tree(path)
            else:
                await self.sandbox.write_file_bytes(path, previous)
            raise
        if stored.encode("utf-8") != content:
            await self.sandbox.write_file(path, stored)
        return result


async def worker_tools(
    runtime, output_root, readonly_paths, data, sources=None, *, bundle=None, bundle_refs=()
):
    """Return the tools of one worker and its target reader.

    The target reader is returned as well because it records the revisions of the target
    files the worker saw, which the pipeline compares before it publishes. A worker whose
    assignment lists sources writes citations as markers, which its file tools resolve.
    """
    if not runtime.skill_dir:
        raise ValueError("The compile pipeline must prepare the Skill before it starts workers")
    registry = ToolRegistry(config=runtime.loop.config)
    # The task prepared the Skill once, so every worker reads its attachments from that copy.
    read_roots = (runtime.skill_dir,)
    recovery = (runtime.changes or {}).get("recovery_sources")
    for name in ("read_file", "write_file", "edit_file"):
        tool = runtime.loop.tools.get(name)
        if tool is None:
            raise ValueError(f"Compile requires {name}")
        child = CompileChildTool(
            StoredPageTool(tool, runtime.files.sandbox, runtime.target, sources=sources),
            output_root,
            merge_only=True,
            readonly_paths=readonly_paths,
            read_roots=read_roots,
        )
        if name == "read_file" and recovery and bundle:
            child = RecoveryReadTool(
                child,
                bundle=bundle,
                refs=bundle_refs,
                evidence=runtime.recovery_evidence,
            )
        registry.register(child)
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
    if getattr(runtime, "exec_enabled", False):
        exec_tool = runtime.loop.tools.get("exec")
        if exec_tool is not None:
            registry.register(exec_tool)
    return registry, target_reader


_PAGE_LINK = re.compile(r"\]\(<?([a-z0-9_\-./ ]+\.md)(#[^)>]*)?>?\)", re.IGNORECASE)
_CONFLICT_BLOCK = re.compile(r"(<!--\s*CONFLICTS_CONTENT\b.*?-->)", re.DOTALL)
_SOURCE_LINK = re.compile(r"(?<=\]\()viking://[^)\r\n]+|viking://[^\s)>\]\"']+")


def uses_markers(runtime) -> bool:
    """Return whether the workers of this compile cite sources with short markers."""
    return bool(
        runtime.profile
        and runtime.profile.cite_markers
        and classify_uri(runtime.target).context_type == "resource"
    )


def assigned_sources(runtime, inputs, drafts) -> dict[str, citations.Source]:
    """Return the sources of one assignment keyed by URI, each with its citation number.

    Ranges of one file share a number, so a page cites a file once however many ranges the
    file was read in. The number follows the order of the assignment. The label of a file is
    its document's title, with the file's position when the document has several files.
    """
    # Map supplies source metadata. Reduce inherits the links in its read-only drafts.
    uris = [
        item["payload"]["uri"]
        for item in inputs
        if "id" in item and item["payload"].get("change_type") != "deleted"
    ]
    if not uris:
        uris = [uri for draft in drafts for uri in _SOURCE_LINK.findall(draft)]
    uris = list(dict.fromkeys(uris))
    groups: dict[str, list[str]] = {}
    for uri in uris:
        groups.setdefault(document_id(uri, runtime.request.from_), []).append(uri)
    labels: dict[str, str] = {}
    for document, files in groups.items():
        title = runtime.titles.get(document) or files[0].rsplit("/", 1)[-1].removesuffix(".md")
        for position, uri in enumerate(files, 1):
            labels[uri] = title if len(files) == 1 else f"{title} (part {position})"
    return citations.sources_of(uris, labels)


async def _write_bundle(runtime, root, inputs, sources) -> str | None:
    """Write a shard's text sources into one line-numbered file, so a worker reads its shard once.

    Image sources cannot be bundled; the file names the read_evidence ID that shows each one.
    """
    if not inputs or not all("id" in item for item in inputs):
        return None
    sections = []
    for number, item in enumerate(inputs, 1):
        source = await runtime.files.get(f"sources/{item['id']}")
        if source is None:
            raise ValueError("Assigned source is missing")
        uri = source["uri"]
        header = f"## Source {number} of {len(inputs)}: {uri}"
        if source.get("change_type") == "deleted":
            sections.append(
                f"{header}\nDeletion notice, not source text or evidence for new facts.\n"
                f"{source.get('text', '')}"
            )
            continue
        if sources and uri in sources:
            header += f"\nCite it as {citations.marker(sources[uri].number)}."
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


def planned_pages(runtime) -> list[str]:
    """Return the paths of the subjects planned for this compile."""
    page_plan = getattr(runtime, "page_plan", None)
    planned = [page.path for page in page_plan.pages] if page_plan is not None else []
    for shard in getattr(runtime, "shard_pages", None) or ():
        planned += [page["path"] for page in shard if isinstance(page, dict) and page.get("path")]
    return planned


def linkable_pages(runtime, texts, planned) -> set[str]:
    """Return the pages a worker's links may name.

    A worker writes each page at its subject's planned path, or beside it in the same
    directory, so every planned path names a page. The directory of a type in front of a
    planned path counts too, so a link written before the page moved keeps naming it.
    """
    known_paths = set(texts) | set(planned)
    for path in planned:
        known_paths.update(f"{kind}/{path}" for kind in PAGE_TYPES)
    if getattr(runtime, "writes_root_index", False) or (
        getattr(runtime, "profile", None) and runtime.profile.root_index
    ):
        known_paths.add(ROOT_INDEX_PATH)
    return known_paths


def named_page(path, target, known_paths) -> str | None:
    """Return the page a link names, or None when it names no page of this Wiki.

    The page is the one the link resolves to. A worker that counts the parent directories
    of its page wrong names the same page by its path from the Wiki root, which counts too.
    """
    file = target.split("#", 1)[0]
    resolved = posixpath.normpath(posixpath.join(posixpath.dirname(path), file))
    if resolved in known_paths:
        return resolved
    while file.startswith(("./", "../")):
        file = file.split("/", 1)[1]
    return file if file in known_paths else None


async def relink_pages(runtime, output_root: str) -> None:
    """Point each link at its page's path relative to the page that carries the link."""
    sandbox = runtime.files.sandbox
    pages = {}
    for entry in await sandbox.list_files(output_root, max_entries=None):
        if entry.path.lower().endswith(".md"):
            # Keyed by the page's path from the Wiki root, as a link names it.
            pages[entry.path[len(output_root) + 1 :]] = (
                entry.path,
                (await sandbox.read_file_bytes(entry.path)).decode("utf-8"),
            )
    known_paths = linkable_pages(runtime, pages, planned_pages(runtime))
    relinked = []
    for path, (stored, text) in pages.items():
        parts = _CONFLICT_BLOCK.split(text)
        # Only even parts lie outside conflict blocks, which quote sources verbatim.
        for index in range(0, len(parts), 2):
            parts[index] = _PAGE_LINK.sub(
                partial(_relative_link, path=path, known_paths=known_paths), parts[index]
            )
        if "".join(parts) != text:
            await sandbox.write_file(stored, "".join(parts))
            relinked.append(path)
    if relinked:
        logger.info("Links pointed at their pages in: {}", ", ".join(sorted(relinked)))


def _relative_link(match, path, known_paths) -> str:
    page = named_page(path, match.group(1), known_paths)
    if page is None:
        return match.group(0)
    target = posixpath.relpath(page, posixpath.dirname(path)) + (match.group(2) or "")
    if target == match.group(1) + (match.group(2) or ""):
        return match.group(0)
    return f"](<{target}>)" if match.group(0).startswith("](<") else f"]({target})"


def sibling_planned_page(path: str, planned: list[str]) -> str | None:
    """Return the planned page this page sits beside, or None when it sits elsewhere.

    A subject with several kinds of knowledge has its pages beside the subject's planned path
    in the same directory, each file name starting with the subject's name, such as
    ``release/a.md`` and ``release/a-runbook.md``.
    """
    directory, _, name = path.rpartition("/")
    key = (name[:-3] if name.casefold().endswith(".md") else name).casefold()
    for subject in planned:
        other_directory, _, other_name = subject.rpartition("/")
        if other_directory.casefold() != directory.casefold():
            continue
        other_key = other_name[:-3] if other_name.casefold().endswith(".md") else other_name
        if key.startswith(other_key.casefold()) and key != other_key.casefold():
            return subject
    return None


async def output_problems(runtime, output_root, sources, *, merging: bool) -> list[str]:
    """Check the worker's pages against its source catalog and local link targets.

    Map workers can explain skipped sources. A merge must retain every cited source.
    """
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
    skipped = {} if merging else skipped_sources(manifest)
    # Before the citation script runs a page cites by marker; after it, by link.
    cited = citations.cited_uris(pages)
    uncited = [
        citations.marker(source.number)
        for source in sources
        if source.uri not in cited
        and citations.marker(source.number) not in pages
        and source.uri not in skipped
    ]
    if uncited:
        problems.append(
            "No page you wrote cites these assigned sources: "
            + ", ".join(uncited)
            + (
                ". Keep each citation."
                if merging
                else ". Cite each or list it under skipped in result.json."
            )
        )
    planned = planned_pages(runtime)
    if planned and not merging:
        # A worker writes each page at its subject's planned path, or beside it in the same
        # planned directory with the subject's name as a prefix when the subject holds several
        # kinds of knowledge. The page's type is declared only in its frontmatter.
        subjects = {subject.casefold(): subject for subject in planned}
        misplaced, untyped = {}, []
        for path, text in texts.items():
            declared = str((declared_frontmatter(path, text.encode("utf-8")) or {}).get("type", ""))
            declared = declared.strip("\"'").casefold()
            if declared not in PAGE_TYPES:
                untyped.append(path)
                continue
            if path.casefold() in subjects or sibling_planned_page(path, planned):
                continue
            # Written under a directory of its own, typically the directory of a type in front
            # of the subject's path: name the planned path of the subject.
            target = subjects.get(path.partition("/")[2].casefold())
            if target is None:
                named = [
                    candidate
                    for key, candidate in subjects.items()
                    if key.rpartition("/")[2] == path.casefold().rpartition("/")[2]
                ]
                target = named[0] if len(named) == 1 else None
            misplaced[path] = target
        if misplaced:
            targets = ", ".join(sorted({target for target in misplaced.values() if target}))
            problems.append(
                "These pages are not at the planned path of their subject: "
                + ", ".join(sorted(misplaced))
                + (". Write them at " + targets if targets else "")
                + ". Write each page at its subject's planned path, or beside it in the same "
                "directory with the subject's name as a prefix, with its type only in the "
                "frontmatter."
            )
        if untyped:
            problems.append(
                "These pages declare a type other than entity, concept, method, comparison and "
                "analysis: "
                + ", ".join(sorted(untyped))
                + ". Give each page one of these types in its frontmatter."
            )
    if not runtime.target_has_content:
        known_paths = linkable_pages(runtime, texts, planned)
        missing = set()
        for path, text in texts.items():
            for link in _PAGE_LINK.finditer(_CONFLICT_BLOCK.sub("", text)):
                target = link.group(1)
                if named_page(path, target, known_paths) is None and not target.startswith("#"):
                    missing.add(f"{path} -> {target}")
        if missing:
            problems.append(
                "These links point to pages that do not exist: "
                + ", ".join(sorted(missing))
                + ". Remove them or link to a page you wrote."
            )
    return problems


async def resolve_output_citations(
    runtime, output_root: str, sources: dict[int, citations.Source]
) -> None:
    """Resolve ``[[sN]]`` markers to links and rebuild Sources in-process for every draft page."""
    pages = [
        entry.path
        for entry in await runtime.files.sandbox.list_files(output_root, max_entries=None)
        if entry.path.lower().endswith(".md")
    ]
    for page in pages:
        raw = (await runtime.files.sandbox.read_file_bytes(page)).decode("utf-8")
        try:
            resolved = citations.resolve(raw, sources)
        except ValueError as exc:
            raise InvalidDraft(f"Failed to resolve citations on {page}: {exc}") from exc
        resolved = normalize_conflict_blocks(repair_conflict_anchors(resolved))
        if resolved != raw:
            await runtime.files.sandbox.write_file(page, resolved)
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
    inputs = data.get("inputs", [])
    documents = data.get("documents", [])
    drafts = [await sandbox.read_file(doc["workspace_path"]) for doc in documents]
    markers = uses_markers(runtime)
    numbered = assigned_sources(runtime, inputs, drafts) if markers or inputs else {}
    sources = (
        {source.number: source for source in numbered.values()} if markers and numbered else None
    )
    for index, (document, draft) in enumerate(zip(documents, drafts, strict=True)):
        path = f"inputs/{index}.md"
        if sources is not None:
            # A merge copies short markers; the Sources list is rebuilt after the merge.
            draft = citations.strip_sources_section(citations.to_markers(draft, sources))
        await sandbox.write_file(f"{root}/{path}", draft)
        assignment["documents"].append(
            {
                "path": document["path"],
                "content_file": path,
                "worker_summary": document["worker_summary"],
            }
        )
        readonly_paths[path] = f"{root}/{path}"
    bundle = (
        await _write_bundle(runtime, root, inputs, numbered if markers else None)
        if stage == "map"
        else None
    )
    if bundle:
        assignment["bundle"] = bundle
        readonly_paths[bundle] = f"{root}/{bundle}"
    bundle_refs = (
        [
            item["id"]
            for item in inputs
            if isinstance(item, dict)
            and "id" in item
            and (item.get("payload") or {}).get("media_kind") != "image"
        ]
        if bundle
        else ()
    )
    await sandbox.write_file(f"{root}/assignment.json", json.dumps(assignment, ensure_ascii=False))
    registry, target_reader = await worker_tools(
        runtime,
        output_root,
        readonly_paths,
        data,
        sources,
        bundle=bundle,
        bundle_refs=bundle_refs,
    )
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
    merging = len(documents) > 1
    for _ in range(2):
        if final is None:
            raise InvalidDraft(f"{stage}: worker exhausted its turn budget before completion")
        if not sources:
            break
        problems = await output_problems(runtime, output_root, numbered.values(), merging=merging)
        if not problems:
            break
        messages = runtime.loop.context.add_assistant_message(messages, final, [])
        messages.append(
            {
                "role": "user",
                "content": " ".join(problems) + " Then finish with a brief completion message.",
            }
        )
        final = await runtime.run_agent(
            stage, registry, worker=worker, attempt_id=attempt_id, messages=messages
        )
    if final is None:
        raise InvalidDraft(f"{stage}: worker exhausted its turn budget before completion")
    await relink_pages(runtime, output_root)
    if sources is not None:
        # The pages are complete: resolve markers into links and rebuild Sources in-process.
        await resolve_output_citations(runtime, output_root, sources)
        # Only resolved citations survive the handoff to the next worker.
        problems = await output_problems(runtime, output_root, numbered.values(), merging=merging)
        if problems:
            raise InvalidDraft(" ".join(problems))
    return output_root, final, target_reader.target_revisions
