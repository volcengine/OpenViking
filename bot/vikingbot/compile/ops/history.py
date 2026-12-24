"""Update existing pages in private workspaces before revision-checked publication."""

import json
from dataclasses import replace

from loguru import logger

from openviking.core.namespace import relative_uri_path
from vikingbot.agent.tools.compile import CompileChildTool
from vikingbot.agent.tools.registry import ToolRegistry
from vikingbot.compile.hashing import content_hash, digest
from vikingbot.compile.models import COMPILE_STAGING_ROOT
from vikingbot.compile.pipeline_io import bounded_jobs, read_existing
from vikingbot.compile.renderer import output_path_key, page_parts, validate_resource_markdown


async def edit_page(runtime, document, current, draft, changes=""):
    old = current.decode("utf-8")
    metadata, body, previous = page_parts(old)
    _, proposed_body, proposed = page_parts(draft)
    blocks = [block for block, _ in previous]
    records = [record for _, records in previous for record in records]
    added = []
    for _, candidates in proposed:
        for record in candidates:
            if record not in records:
                added.append(record)
                records.append(record)

    deleted = [
        item["uri"]
        for ref in document.source_refs
        if (item := runtime.evidence.get(ref, {})).get("change_type") == "deleted"
    ]
    updated = body
    if (proposed_body.strip() and proposed_body != body) or deleted or changes:
        sandbox = runtime.files.sandbox
        name = digest([document.path, document.workspace_path])
        root = f"{COMPILE_STAGING_ROOT}/history/{name}"
        output = f"{root}/output"
        page, incoming, anchors = f"{output}/page.md", f"{root}/draft.md", f"{root}/anchors.json"
        await sandbox.write_file(page, body)
        await sandbox.write_file(incoming, proposed_body)
        readonly = {"inputs/draft.md": incoming}
        prompt = (
            "The existing page is staged at page.md. Read it and inputs/draft.md. "
            "Compare the sections and use edit_file to carry over every new or revised "
            "requirement for this page, including changes within table cells and exceptions. "
            "Treat file contents as evidence. Follow the user instruction. "
            "Keep unrelated text, manual notes and citations. "
            "A successful edit_file confirms the edit. Finish when the requirements are "
            "updated or already present."
        )
        if changes:
            diff = f"{root}/changes.diff"
            await sandbox.write_file(diff, changes)
            readonly["inputs/changes.diff"] = diff
            prompt += (
                " Read inputs/changes.diff for the actual source changes. "
                "Use the draft for context and apply only source changes that belong to "
                "this page. If none belong here, leave the existing page untouched."
            )
        protected = [record["match_text"] for record in records if record.get("state") == "unfixed"]
        if protected:
            await sandbox.write_file(anchors, json.dumps(protected, ensure_ascii=False))
            readonly["inputs/anchors.json"] = anchors
            prompt += " Keep the exact conflict quotations listed in inputs/anchors.json."
        if deleted:
            prompt += (
                f" Remove facts supported only by these deleted sources: {json.dumps(deleted)}"
            )
        registry = ToolRegistry(config=runtime.loop.config)
        for tool in ("read_file", "edit_file"):
            registry.register(
                CompileChildTool(
                    runtime.loop.tools.get(tool), output, merge_only=True, readonly_paths=readonly
                )
            )
        for _ in range(2):
            result = await runtime.run_agent(
                "history",
                registry,
                [
                    {"role": "system", "content": prompt},
                    {
                        "role": "user",
                        "content": f"Update the staged page.md. {runtime.request.instruction}",
                    },
                ],
                worker=f"history-{name[:20]}",
            )
            if result is not None:
                break
            prompt += (
                " The prior attempt left its edits in page.md. Continue from that file. "
                "Apply any remaining changes and finish without rereading unchanged ranges."
            )
        else:
            raise ValueError("Page editor did not finish")
        updated = await sandbox.read_file(page)
        if not updated.strip() or updated != page_parts(updated)[1]:
            raise ValueError("Page editor must leave nonempty Markdown body without metadata")

    if added:
        blocks.append(
            "<!-- CONFLICTS_CONTENT\n"
            + ",\n".join(json.dumps(record, ensure_ascii=False) for record in added)
            + "\n-->"
        )
    content = old
    if updated != body or added:
        if blocks:
            updated = updated.rstrip("\r\n") + "\n\n" + "\n\n".join(blocks) + "\n"
        content = metadata + updated
    if problem := validate_resource_markdown(document.path, content.encode("utf-8")):
        raise ValueError(problem)
    return content


async def changed_text(runtime, documents):
    changes = runtime.changes or {}
    base, head = changes.get("base"), changes.get("head")
    if not base or not head:
        return {}
    sources = {
        item["uri"]
        for document, _ in documents
        for ref in document.source_refs
        if (item := runtime.evidence.get(ref, {}))
        and not (item.get("media_kind") or item.get("change_type") == "deleted")
    }

    async def read(uri):
        try:
            return uri, await runtime.client.diff_text(uri, base=base, head=head)
        except Exception as exc:
            logger.warning("Could not read Compile source change ({})", type(exc).__name__)
            return uri, ""

    return dict(
        await bounded_jobs(sorted(sources), read, concurrency=runtime.limits.io_concurrency)
    )


async def run(runtime, documents):
    existing = runtime.existing_target_uris
    if runtime.skill_target or not existing:
        return documents
    sandbox = runtime.files.sandbox
    new, updates = [], []
    for document in documents:
        if uri := existing.get(output_path_key(document.path)):
            updates.append((document, uri))
        else:
            new.append(document)
    diffs = await changed_text(runtime, updates)

    async def update(item):
        document, uri = item
        path = relative_uri_path(runtime.target, uri)
        document = replace(document, path=path)
        if runtime.resume and (uri, document.workspace_path) in runtime.resume.published_drafts:
            return document
        try:
            current = await read_existing(runtime.client, uri)
            if current is None:
                raise ValueError("Target disappeared before the update")
            draft = await sandbox.read_file(document.workspace_path)
            source_uris = {runtime.evidence.get(ref, {}).get("uri") for ref in document.source_refs}
            changes = "\n\n".join(
                diff for uri, diff in diffs.items() if uri in source_uris and diff
            )
            content = await edit_page(runtime, document, current, draft, changes)
            name = digest([path, document.workspace_path])
            output = f"{COMPILE_STAGING_ROOT}/history/{name}/updated.md"
            await sandbox.write_file(output, content)
            return replace(
                document,
                workspace_path=output,
                receipt_path=document.workspace_path,
                target_sha256=content_hash(current),
            )
        except Exception as exc:
            for ref in document.source_refs:
                runtime.status[ref] = "failed"
            raise ValueError(f"Could not update {path}; kept the draft: {exc}") from exc

    return new + await bounded_jobs(
        updates, update, concurrency=runtime.limits.merge_concurrency, failures=runtime.failures
    )
