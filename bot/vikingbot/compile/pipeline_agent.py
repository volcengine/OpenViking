"""Private file-tool workers; successful natural completion exposes their output directory."""

from __future__ import annotations

import json
import posixpath
import re
from collections.abc import Iterable
from copy import copy

from loguru import logger

from openviking.core.namespace import classify_uri, relative_uri_path
from openviking.session.memory.utils.content_visibility import visible_content
from openviking.utils.token_estimation import estimate_text_tokens
from openviking_cli.exceptions import OpenVikingError
from vikingbot.agent.tools.base import Tool
from vikingbot.agent.tools.compile import CompileChildTool, CompileImageReadTool
from vikingbot.agent.tools.ov_file import VikingMultiReadTool
from vikingbot.agent.tools.registry import ToolRegistry
from vikingbot.compile import citations
from vikingbot.compile.hashing import content_hash
from vikingbot.compile.loop import CompileReadTool
from vikingbot.compile.models import COMPILE_DRAFT_ROOT, RESULT_JSON, AgentJob
from vikingbot.compile.page_plan import document_id
from vikingbot.compile.rate_limit import retry_rate_limited
from vikingbot.compile.renderer import (
    normalize_conflict_blocks,
    normalize_resource_markdown,
    output_path_key,
    validate_relative_file_path,
    validate_resource_markdown,
)
from vikingbot.compile.skill_resources import EvidenceReader
from vikingbot.compile.sources import IMAGE_ABSTRACT_REPRESENTATION

LONG_WRITE_GUIDANCE = (
    "Write only the next one or two Markdown sections per tool call. For a new long page, "
    "write its first sections with a unique temporary end marker. Then use edit_file to replace "
    "the marker with the next sections and the marker. Remove it in the last edit. "
    "Do not regenerate the whole page or omit facts just to fit a single tool call. "
)


class InvalidDraft(ValueError):
    """An invalid or unfinished worker draft that can be regenerated in isolation."""


class WorkerTurnBudget(InvalidDraft):
    """A worker stopped before handing off its files."""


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

    def __init__(self, tool, sandbox, target, sources=None, warnings=None, rejections=None):
        self.tool, self.sandbox = tool, sandbox
        self.checks = classify_uri(target).context_type == "resource"
        # Sources the page may cite by marker; None when the worker writes without markers.
        self.sources = sources
        self.warnings = warnings
        # Consecutive identical rejections of one page; a third drops unanchored conflicts.
        self._rejections: dict[str, tuple[str, int]] = rejections if rejections is not None else {}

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
        content = await self.sandbox.read_file_bytes(path)
        try:
            stored = self.stored(path, content)
        except ValueError:
            if previous is None:
                await self.sandbox.remove_tree(path)
            else:
                await self.sandbox.write_file_bytes(path, previous)
            raise
        if stored != content:
            await self.sandbox.write_file_bytes(path, stored)
        return result

    def stored(self, path, content: bytes) -> bytes:
        """Return a page or manifest as publication keeps it, refusing what publication refuses."""
        is_result = path.rsplit("/", 1)[-1] == RESULT_JSON
        if not self.checks or not (is_result or path.lower().endswith(".md")):
            return content
        text = content.decode("utf-8")
        if is_result:
            return self._stored_result(text).encode("utf-8")
        stored = normalize_resource_markdown(self._stored_page(text))
        rejection = validate_resource_markdown(path, stored.encode("utf-8"))
        if rejection and rejection.startswith("CONFLICTS_CONTENT"):
            previous_rejection, failures = self._rejections.get(path, ("", 0))
            failures = failures + 1 if previous_rejection == rejection else 1
            if failures >= 3:
                stored = normalize_resource_markdown(stored, drop_unmatched=True)
                rejection = validate_resource_markdown(path, stored.encode("utf-8"))
                if not rejection:
                    logger.warning("Dropped unanchored conflict records from {}", path)
                    if self.warnings is not None:
                        self.warnings.append(f"Dropped unanchored conflict records from {path}")
                failures = 0
            if rejection:
                self._rejections[path] = (rejection, failures)
        if rejection:
            raise ValueError(rejection)
        self._rejections.pop(path, None)
        return stored.encode("utf-8")


async def worker_tools(runtime, job):
    """Return the tools of one worker job and its target reader.

    The target reader is returned as well because it records the revisions of the target
    files the worker saw, which the pipeline compares before it publishes. A worker whose
    assignment lists sources writes citations as markers, which its file tools resolve.
    """
    if not runtime.skill_dir:
        raise ValueError("The compile pipeline must prepare the Skill before it starts workers")
    # Each staged file of the job is readable under the attempt root of its output directory.
    root = posixpath.dirname(job.output)
    assignment = json.loads(job.files["assignment.json"])
    bundle = assignment.get("bundle")
    registry = ToolRegistry(config=runtime.loop.config)
    # The task prepared the Skill once, so every worker reads its attachments from that copy.
    read_roots = (runtime.skill_dir,)
    recovery = (runtime.changes or {}).get("recovery_sources")
    rejections: dict[str, tuple[str, int]] = {}
    for name in ("read_file", "write_file", "edit_file"):
        tool = runtime.loop.tools.get(name)
        if tool is None:
            raise ValueError(f"Compile requires {name}")
        child = CompileChildTool(
            StoredPageTool(
                tool,
                runtime.files.sandbox,
                runtime.target,
                sources=job.cite,
                warnings=runtime.warnings,
                rejections=rejections,
            ),
            job.output,
            merge_only=True,
            readonly_paths={path: f"{root}/{path}" for path in job.files},
            read_roots=read_roots,
        )
        if name == "read_file" and recovery and bundle:
            child = RecoveryReadTool(
                child,
                bundle=bundle,
                refs=[
                    item["id"]
                    for item in assignment.get("inputs", [])
                    if isinstance(item, dict)
                    and "id" in item
                    and (item.get("payload") or {}).get("media_kind") != "image"
                ],
                evidence=runtime.recovery_evidence,
            )
        registry.register(child)
    reader = EvidenceReader(
        runtime.files,
        assignment,
        recovery_evidence=(
            runtime.recovery_evidence if (runtime.changes or {}).get("recovery_sources") else None
        ),
    )
    if reader.allowed:
        registry.register(reader)
    multi_read = VikingMultiReadTool(config=runtime.loop.config, client=runtime.client)
    target_reader = CompileImageReadTool(multi_read, {}, target=runtime.target)
    if assignment.get("draft_only") and not runtime.skill_target:
        return registry, target_reader
    # Skill workers can read existing attachments to record their revisions before replacing them.
    registry.register(
        CompileReadTool(
            target_reader,
            roots=[runtime.request.skill, runtime.target],
            recovery_roots=[],
        )
    )
    search = runtime.loop.tools.get("openviking_search")
    # Wiki Map can read known pages. Shuffle owns the search for matching topics.
    if search is not None and (job.stage != "map" or runtime.skill_target):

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


_SOURCE_LINK = re.compile(r"(?<=\]\()viking://[^)\r\n]+|viking://[^\s)>\]\"']+")


def uses_markers(runtime) -> bool:
    """Return whether workers may cite assigned sources with short [[sN]] markers."""
    return classify_uri(runtime.target).context_type == "resource"


def assigned_sources(runtime, inputs, drafts) -> dict[str, citations.Source]:
    """Return the sources of one assignment keyed by URI, rolled up to document granularity.

    All files and ranges belonging to one document share a single citation number, canonical
    document URI, title, and optional Skill-declared metadata suffix so split documents never
    appear as repeated ``(part N)`` entries in ``## Sources``.
    """
    # Map supplies source metadata. Reduce inherits the links in its read-only drafts.
    uris = [
        item["payload"]["uri"]
        for item in inputs
        if "id" in item and item["payload"].get("change_type") != "deleted"
    ]
    if not uris:
        uris = [
            citations._canonical_uri(uri) for draft in drafts for uri in _SOURCE_LINK.findall(draft)
        ]
    uris = list(dict.fromkeys(uris))
    known_docs = runtime.titles.keys()
    source_metas = getattr(runtime, "source_metas", None) or {}
    by_doc: dict[str, citations.Source] = {}
    mapped: dict[str, citations.Source] = {}
    for uri in uris:
        doc = document_id(uri, runtime.request.from_, known_docs=known_docs)
        source = by_doc.get(doc)
        if source is None:
            title = runtime.titles.get(doc) or doc.rsplit("/", 1)[-1].removesuffix(".md")
            meta = source_metas.get(doc, "")
            source = citations.Source(len(by_doc) + 1, doc, title, meta)
            by_doc[doc] = source
            mapped[doc] = source
        mapped[uri] = source
    return mapped


async def _write_bundle(runtime, root, inputs, sources) -> str | None:
    """Write a shard's text sources into one line-numbered file, so a worker reads its shard once."""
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
        image_abstract = source.get("representation") == IMAGE_ABSTRACT_REPRESENTATION
        source_kind = "image abstract" if image_abstract else "original file"
        position = f"Lines {source['start_line']}-{source['end_line']} of the {source_kind}."
        if source.get("continues_before"):
            position = "This source continues an earlier one. " + position
        if source.get("continues_after"):
            position += " The file continues in another source."
        body = "\n".join(
            f"L{source['start_line'] + index}: {line}"
            for index, line in enumerate(source["text"].splitlines())
        )
        if image_abstract:
            header += (
                "\nSource type: VLM image abstract"
                f"\nParent document: {document_id(uri, runtime.request.from_)}"
                f"\nImage URI: {uri}"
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
        resolved = normalize_resource_markdown(resolved)
        if resolved != raw:
            await runtime.files.sandbox.write_file(page, resolved)
        # Replacing markers can invalidate a conflict record's exact match in the body.
        rejection = validate_resource_markdown(
            page, await runtime.files.sandbox.read_file_bytes(page)
        )
        if rejection:
            raise InvalidDraft(rejection)


async def existing_targets(runtime, assignment, files) -> dict[str, str]:
    """Stage the existing target pages an assignment names and return their revisions.

    Only a runner that cannot report the target pages the worker read gets every page the
    assignment names, so each draft it returns is published against the revision staged here.
    """
    uris = list(assignment.get("historical_files") or [])
    for page in assignment.get("pages") or []:
        uri = runtime.existing_target_uris.get(output_path_key(page["path"]))
        if uri:
            uris.append(uri)
    revisions = {}
    for uri in dict.fromkeys(uris):
        relative = relative_uri_path(runtime.target, uri)
        if not relative or any(part.startswith(".") for part in relative.split("/")):
            continue
        try:
            raw = await retry_rate_limited(lambda uri=uri: runtime.client.download_bytes(uri))
        except OpenVikingError as exc:
            if exc.code != "NOT_FOUND":
                raise
            continue
        try:
            text = raw.decode("utf-8")
        except UnicodeDecodeError:
            continue
        files[f"target/{relative}"] = visible_content(text, uri=uri)
        revisions[uri] = content_hash(raw)
    return revisions


_INLINE_FILE_OPEN = re.compile(
    r"^[ \t]*(?:<<<FILE(?:_PATH)?(?:\s+path)*\s*(?:=|:|>|\s)\s*([^\r\n>]+?)\s*>{1,4}|"
    r"=====\s*FILE\s+([^\r\n=]+?)\s*=====)[ \t]*$",
    re.MULTILINE,
)
_INLINE_FILE_BLOCK = re.compile(
    r"^[ \t]*(?:<<<FILE(?:_PATH)?(?:\s+path)*\s*(?:=|:|>|\s)\s*([^\r\n>]+?)\s*>{1,4}[ \t]*\r?\n"
    r"(.*?)"
    r"^[ \t]*<<<END_FILE>>>[ \t]*$|"
    r"=====\s*FILE\s+([^\r\n=]+?)\s*=====[ \t]*\r?\n"
    r"(.*?)"
    r"^[ \t]*=====\s*END\s+FILE\s*=====[ \t]*$)",
    re.MULTILINE | re.DOTALL,
)


def parse_inline_files(text: str) -> tuple[dict[str, str], bool]:
    """Parse delimited file blocks from a single-shot reply.

    Supports ``<<<FILE path="...">>> ... <<<END_FILE>>>`` (including minor spacing, quote,
    ``FILE_PATH``, or ``>``..``>>>>`` variations) and ``===== FILE path ===== ... ===== END FILE =====``.
    Returns ``(files, complete)`` where ``complete`` is False when an opened block has no
    matching closing delimiter (for example due to output truncation).
    """
    if not text:
        return {}, False
    open_count = len(_INLINE_FILE_OPEN.findall(text))
    if open_count == 0:
        return {}, False
    parsed: dict[str, str] = {}
    match_count = 0
    for match in _INLINE_FILE_BLOCK.finditer(text):
        match_count += 1
        raw_path = (match.group(1) or match.group(3) or "").strip().strip("\"'` ")
        while raw_path.startswith("./"):
            raw_path = raw_path[2:]
        if raw_path.startswith("path "):
            raw_path = raw_path[5:].strip().strip("\"'` ")
        if not raw_path:
            return {}, False
        content = match.group(2) if match.group(1) is not None else match.group(4)
        parsed[raw_path] = content
    return parsed, bool(parsed) and match_count == open_count


def _can_single_shot(runtime, stage, assignment, inputs, files, bundle) -> bool:
    """Return whether a remote worker job has all needed context inline for single-shot delivery."""
    if getattr(runtime.runner, "file_tools", True) or runtime.skill_target:
        return False
    if stage not in {"map", "reduce", "summary"}:
        return False
    if any(
        isinstance(item, dict) and (item.get("payload") or {}).get("media_kind") == "image"
        for item in inputs
    ):
        return False
    if bundle and "read_evidence(" in files.get(bundle, ""):
        return False
    if (
        assignment.get("draft_only")
        or stage in {"reduce", "summary"}
        or not runtime.target_has_content
    ):
        return True
    return False


async def _try_single_shot(
    runtime,
    *,
    system: str,
    reading: str,
    marker_hint: str,
    files: dict[str, str],
    output_root: str,
    sources,
    stage: str,
    worker: str,
    attempt_id: str,
) -> str | None:
    """Try delivering files in a single inline model call; return reply text or None to fall back."""
    sandbox = runtime.files.sandbox
    single_shot_system = (
        system
        + "\n"
        + reading
        + marker_hint
        + "assignment.json and assigned inputs/ paths are read-only. "
        "IMPORTANT: You have NO shell or file tools in this step. Do NOT call tools, "
        "run shell commands, or output tool-call prose. Output EVERY deliverable file "
        "directly in this single response using this exact delimiter format:\n"
        '<<<FILE path="relative/path.md">>>\n'
        "<complete file content>\n"
        "<<<END_FILE>>>\n"
        "Rules:\n"
        '- Every file MUST start with <<<FILE path="...">>> on its own line and end with '
        "<<<END_FILE>>> on its own line.\n"
        "- Paths must be relative to the publication destination (never prefix with to/).\n"
        "- Output only .md files and the optional result.json at the root.\n"
        "- Include every required file in full without truncating or omitting facts."
    )
    messages = [
        {"role": "system", "content": single_shot_system},
        {
            "role": "user",
            "content": (
                "Process assignment.json and output every deliverable file directly using "
                '<<<FILE path="relative/path.md">>> ... <<<END_FILE>>> blocks (no tool calls). '
                f"The current time is {runtime.timestamp}."
            ),
        },
    ]
    inline_job = AgentJob(
        stage=stage,
        worker=worker,
        attempt_id=f"{attempt_id}-inline",
        messages=messages,
        files=files,
        output=None,
        max_iterations=1,
        cite=sources,
        reads=(),
    )
    try:
        reply = await runtime.run_agent(inline_job)
    except Exception as exc:
        logger.warning(
            "Single-shot delivery failed, falling back to agent runner: stage={} worker={} error={}",
            stage,
            worker,
            str(exc)[:300] or type(exc).__name__,
        )
        return None
    raw_reply = reply.text or ""
    parsed, complete = parse_inline_files(raw_reply)
    if not complete or not parsed:
        head = raw_reply[:160].replace("\n", "\\n")
        tail = raw_reply[-160:].replace("\n", "\\n") if len(raw_reply) > 160 else ""
        logger.warning(
            "Single-shot output incomplete or unparseable, falling back to agent runner: "
            "stage={} worker={} blocks={} complete={} len={} head={!r} tail={!r}",
            stage,
            worker,
            len(parsed),
            complete,
            len(raw_reply),
            head,
            tail,
        )
        return None
    tool = StoredPageTool(
        None,
        sandbox,
        runtime.target,
        sources=sources,
        warnings=runtime.warnings,
    )
    try:
        for relative, content in parsed.items():
            clean_rel = validate_relative_file_path(relative)
            path = f"{output_root}/{clean_rel}"
            stored = tool.stored(path, content.encode("utf-8"))
            await sandbox.write_file_bytes(path, stored)
        if sources is not None:
            await resolve_output_citations(runtime, output_root, sources)
    except (ValueError, InvalidDraft) as exc:
        await sandbox.remove_tree(output_root)
        logger.warning(
            "Single-shot output failed validation, falling back to agent runner: "
            "stage={} worker={} error={}",
            stage,
            worker,
            str(exc)[:300],
        )
        return None
    logger.info(
        "Single-shot delivery succeeded: stage={} worker={} files={}",
        stage,
        worker,
        len(parsed),
    )
    return f"Single-shot delivered {len(parsed)} file(s)."


async def write_drafts(runtime, system, data, *, stage, worker, attempt_id):
    """Run the worker and return its output root, summary and observed target revisions."""
    root = f"{COMPILE_DRAFT_ROOT}/{attempt_id}"
    output_root = f"{root}/output"
    sandbox = runtime.files.sandbox
    assignment = dict(data)
    assignment["documents"] = []
    # The job carries each staged file by the path the worker sees it under.
    files: dict[str, str] = {}
    if "summary_inventory" in assignment:
        path = "inputs/summary_inventory.jsonl"
        content = "\n".join(
            json.dumps(item, ensure_ascii=False) for item in assignment.pop("summary_inventory")
        )
        await sandbox.write_file(f"{root}/{path}", content)
        assignment["summary_inventory_file"] = path
        files[path] = content
    if "previous_reports" in assignment:
        staged_prev: dict[str, str] = {}
        for report_path, report_text in assignment.pop("previous_reports").items():
            staged = f"inputs/previous/{report_path}"
            await sandbox.write_file(f"{root}/{staged}", report_text)
            files[staged] = report_text
            staged_prev[report_path] = staged
        assignment["previous_summary_files"] = staged_prev
    inputs = data.get("inputs", [])
    documents = data.get("documents", [])
    drafts = [await sandbox.read_file(doc["workspace_path"]) for doc in documents]
    file_tools = getattr(runtime.runner, "file_tools", True)
    if file_tools and stage == "reduce" and sum(map(estimate_text_tokens, drafts)) >= 25_000:
        system += "\nFor each long output page, write it in sections from the start. "
        system += LONG_WRITE_GUIDANCE
    markers = uses_markers(runtime)
    numbered = assigned_sources(runtime, inputs, drafts) if markers or inputs else {}
    sources = (
        {source.number: source for source in numbered.values()} if markers and numbered else None
    )
    bundled_drafts = []
    for index, (document, draft) in enumerate(zip(documents, drafts, strict=True)):
        path = f"inputs/{index}.md"
        if sources is not None:
            # Compress numbered citations to short markers; non-marker Skills and drafts whose
            # only links live inside a Sources section are passed through untouched.
            draft = citations.compress_draft(draft, sources, uri_map=numbered)
        await sandbox.write_file(f"{root}/{path}", draft)
        assignment["documents"].append(
            {
                "path": document["path"],
                "content_file": path,
                **({"worker_summary": document["worker_summary"]} if "path" not in data else {}),
            }
        )
        files[path] = draft
        if file_tools and len(documents) > 4:
            bundled_drafts.append(f"--- Draft {index + 1}: {document['path']} ---\n{draft}")
    if bundled_drafts:
        path = "inputs/drafts.md"
        content = "\n\n".join(bundled_drafts)
        await sandbox.write_file(f"{root}/{path}", content)
        assignment["draft_bundle"] = path
        files[path] = content
    bundle = (
        await _write_bundle(runtime, root, inputs, numbered if markers else None)
        if stage == "map"
        else None
    )
    if bundle:
        assignment["bundle"] = bundle
        files[bundle] = await sandbox.read_file(f"{root}/{bundle}")
    if sources:
        assignment["source_markers"] = {
            citations.marker(number): source.uri for number, source in sources.items()
        }
    files["assignment.json"] = json.dumps(assignment, ensure_ascii=False)
    await sandbox.write_file(f"{root}/assignment.json", files["assignment.json"])
    if file_tools:
        reading = (
            "Read assignment.json with read_file, then read the whole shard bundle it names with "
            "one read_file call. "
            if bundle
            else "Read assignment.json and its draft_bundle once with read_file. "
            "The bundle contains all assigned Markdown drafts. "
            if bundled_drafts
            else "Read assignment.json with read_file. "
            "Read input paths as listed, for example content_file may be inputs/0.md. "
            "The document path is for output. If a read fails, check assignment.json. "
            "Use offset and limit to continue reading a large file. "
        )
        writing = "Use write_file and edit_file for deliverable Markdown, "
        skill = f"The Skill's files are under {runtime.skill_dir}. "
    else:
        # A remote agent has its own tools and gets every staged file in its run message.
        reading = "The run message holds assignment.json and every assigned material in full. "
        writing = "Deliverable Markdown goes in this run's output, "
        skill = ""
    marker_hint = (
        "When citing an assigned source, you may use its short marker such as [[s1]]; "
        "the pipeline expands markers into links automatically. "
        if sources is not None
        else ""
    )
    revisions: dict[str, str] = {}
    if not runtime.runner.tracks_target_reads:
        revisions.update(await existing_targets(runtime, assignment, files))
    if _can_single_shot(runtime, stage, assignment, inputs, files, bundle):
        single_shot_summary = await _try_single_shot(
            runtime,
            system=system,
            reading=reading,
            marker_hint=marker_hint,
            files=files,
            output_root=output_root,
            sources=sources,
            stage=stage,
            worker=worker,
            attempt_id=attempt_id,
        )
        if single_shot_summary is not None:
            return output_root, single_shot_summary, revisions
    messages = [
        {
            "role": "system",
            "content": system
            + "\n"
            + reading
            + marker_hint
            + "assignment.json and assigned inputs/ paths "
            "are read-only. "
            + writing
            + "with paths relative to the publication destination. Write only .md files and "
            "the optional result.json at the root. Never prefix paths with to/. Read and edit your "
            "outputs using the same paths. Write multiple independent deliverable files in "
            "parallel within a single response when convenient, and write only deliverables, "
            "without scratch files. "
            + skill
            + "Finish with a brief completion message after all writes succeed. "
            "A completion message alone does not produce files.",
        },
        {
            "role": "user",
            "content": (
                "Process assignment.json and write the requested Markdown files. "
                f"The current time is {runtime.timestamp}; do not run a command to read it."
            ),
        },
    ]
    draft_only = bool(assignment.get("draft_only")) and not runtime.skill_target
    reads = (runtime.request.skill,) if draft_only else (runtime.request.skill, runtime.target)
    job = AgentJob(
        stage=stage,
        worker=worker,
        attempt_id=attempt_id,
        messages=messages,
        files=files,
        output=output_root,
        max_iterations=runtime.turn_budget,
        cite=sources,
        reads=reads,
    )
    reply = await runtime.run_agent(job)
    for uri, revision in reply.target_revisions.items():
        revisions.setdefault(uri, revision)
    final = reply.text
    if final is None:
        raise WorkerTurnBudget(f"{stage}: worker exhausted its turn budget before completion")
    if sources is not None:
        # Resolve any [[sN]] markers into links and rebuild Sources in-process; pages without
        # markers are left untouched.
        await resolve_output_citations(runtime, output_root, sources)
    return output_root, final, revisions
