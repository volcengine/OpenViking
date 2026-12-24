"""Prepare safe Markdown writes from the selected completed stage."""

import asyncio

from openviking.core.namespace import classify_uri, relative_uri_path
from openviking.utils.path_safety import safe_join_viking_uri
from openviking_cli.exceptions import OpenVikingError
from vikingbot.compile import file_ops
from vikingbot.compile.hashing import content_hash
from vikingbot.compile.models import COMPILE_STAGING_ROOT
from vikingbot.compile.pipeline_io import read_existing
from vikingbot.compile.renderer import (
    ROOT_INDEX_PATH,
    RenderedBundle,
    declared_frontmatter,
    normalize_conflict_blocks,
    output_path_key,
    render_root_index,
    validate_relative_file_path,
    validate_resource_markdown,
)
from vikingbot.compile.results import Document


def _rejection(uri, draft):
    """Return why validation refuses a page, or None when it accepts it."""
    return validate_resource_markdown(uri, draft)


def _page_entry(target, path, draft):
    """Return the (type, title, description) a page declares, or None if it cannot be published."""
    try:
        validate_relative_file_path(path)
    except ValueError:
        return None
    if not path.lower().endswith(".md") or not draft.strip():
        return None
    uri = safe_join_viking_uri(target, path)
    if classify_uri(uri).context_type == "resource" and _rejection(uri, draft):
        return None
    frontmatter = declared_frontmatter(path, draft) or {}
    text = {name: value for name, value in frontmatter.items() if isinstance(value, str)}

    def field(name):
        """A declared string field, or the file name for a page without a title."""
        value = text.get(name, "").strip()
        if value or name != "title":
            return value
        return path.rsplit("/", 1)[-1].removesuffix(".md")

    return field("type"), field("title"), field("description")


async def _target_pages(runtime):
    """Return the URIs of the Markdown files under the target."""
    entries, offset = [], 0
    while True:
        batch = await runtime.client.list_resources(
            runtime.target, recursive=True, node_limit=500, offset=offset
        )
        if not batch:
            break
        entries.extend(batch)
        offset += len(batch)
        if len(batch) < 500:
            break
    return [
        str(entry["uri"])
        for entry in entries
        if not entry.get("isDir")
        and str(entry.get("uri", "")).lower().endswith(".md")
        and not str(entry.get("uri", "")).rsplit("/", 1)[-1].startswith(".")
    ]


async def _untouched_pages(runtime, replaced):
    """Return path -> entry for pages already in the target that this compile does not replace."""
    touched = set(replaced) | {ROOT_INDEX_PATH}

    async def kept(uri):
        path = relative_uri_path(runtime.target, uri)
        if not path or path in touched:
            return None
        draft = await read_existing(runtime.client, uri)
        if draft is None:
            return None
        entry = _page_entry(runtime.target, path, draft)
        return (path, entry) if entry is not None else None

    gate = asyncio.Semaphore(runtime.limits.io_concurrency)

    async def limited(uri):
        async with gate:
            return await kept(uri)

    found = await asyncio.gather(*map(limited, await _target_pages(runtime)))
    return dict(entry for entry in found if entry is not None)


async def add_root_index(runtime, documents):
    """Return the documents followed by the root index, written once from every page.

    The index lists each page once with its declared type, title and description. A page
    that validation rejects is left out, as it is not published.
    """
    pages = {}
    for document in documents:
        draft = await runtime.files.sandbox.read_file_bytes(document.workspace_path)
        entry = _page_entry(runtime.target, document.path, draft)
        if entry is not None:
            pages[document.path] = entry
    pages.update(await _untouched_pages(runtime, pages))
    if not pages:
        return documents
    current = await read_existing(
        runtime.client, safe_join_viking_uri(runtime.target, ROOT_INDEX_PATH)
    )
    workspace_path = f"{COMPILE_STAGING_ROOT}/{ROOT_INDEX_PATH}"
    await runtime.files.sandbox.write_file(workspace_path, render_root_index(pages))
    return [
        *documents,
        Document(
            ROOT_INDEX_PATH,
            workspace_path,
            # The pipeline read the current index, so the write is conditioned on it.
            target_sha256=content_hash(current) if current is not None else None,
        ),
    ]


async def run(runtime, documents):
    """Prepare writes while preserving edits and deletions of acknowledged, reused drafts."""
    bundle = RenderedBundle()
    contents = {}
    seen_paths: set[str] = set()
    for document in documents:
        path = validate_relative_file_path(document.path)
        key = output_path_key(path)
        if key in seen_paths:
            raise ValueError(f"Multiple output writers claim {path}")
        seen_paths.add(key)
        content = normalize_conflict_blocks(
            (await runtime.files.sandbox.read_file_bytes(document.workspace_path)).decode("utf-8")
        )
        draft = content.encode("utf-8")
        if not path.lower().endswith(".md") or not content.strip():
            raise ValueError(f"Output must be nonempty UTF-8 Markdown: {path}")
        uri = safe_join_viking_uri(runtime.target, path)
        if classify_uri(uri).context_type == "resource":
            rejection = _rejection(uri, draft)
            if rejection:
                runtime.warnings.append(rejection)
                continue
        contents[path] = content
        receipt = (uri, document.receipt_path or document.workspace_path)
        if runtime.resume and receipt in runtime.resume.published_drafts:
            bundle.used_publication_receipt = True
            try:
                is_file = not (await runtime.client.stat(uri)).get("isDir")
            except Exception as exc:
                if not isinstance(exc, OpenVikingError) or exc.code != "NOT_FOUND":
                    runtime.warnings.append(f"Could not verify published file {uri}: {exc}")
                    continue
                is_file = False
            if is_file:
                bundle.unchanged.append(uri)
            else:
                bundle.deleted_on_resume.add(uri)
            continue
        current = await read_existing(runtime.client, uri)
        if current == draft:
            bundle.unchanged.append(uri)
            continue
        mode = "create" if current is None else "replace"
        operation = {"uri": uri, "content": content, "mode": mode}
        current_sha256 = content_hash(current) if current is not None else None
        if current_sha256 != document.target_sha256:
            bundle.conflicting_uris.add(uri)
        if document.target_sha256 is None:
            operation.update(mode="create", if_absent=True)
        else:
            operation.update(mode="replace", expected_sha256=document.target_sha256)
        bundle.operations.append(operation)
        (bundle.updated if mode == "replace" else bundle.created).append(uri)
        if runtime.output_format == "wiki":
            bundle.wiki_uris.append(uri)
    if runtime.skill_target and contents:
        file_ops.validate_skill_output(contents)
    elif not runtime.skill_target:
        runtime.check_citations(contents.values())
    return bundle


async def publish(runtime, bundle):
    """Publish revision-checked writes, leaving newer targets untouched for the next compile."""
    # Batch indexing can lock even skipped URIs.
    batch = [op for op in bundle.operations if op["uri"] not in bundle.conflicting_uris]
    result = {"created": [], "updated": [], "unchanged": []}
    if batch:
        result.update(
            await runtime.client.batch_write(
                root_uri=runtime.target, operations=batch, wait=False, skip_conflicts=True
            )
        )
    conflicts = [
        {"uri": uri, "code": "CONFLICT", "message": "Target changed before publication"}
        for uri in sorted(bundle.conflicting_uris)
    ]
    result["conflicts"] = conflicts + result.get("conflicts", [])
    return result
