"""Apply bounded updates to the sections of an existing Markdown page."""

import re
from dataclasses import replace

from markdown_it import MarkdownIt

from openviking.utils.token_estimation import estimate_text_tokens
from vikingbot.compile.hashing import content_hash, digest
from vikingbot.compile.models import COMPILE_STAGING_ROOT
from vikingbot.compile.renderer import validate_resource_markdown
from vikingbot.compile.results import Document

_FRONTMATTER = re.compile(r"\A---[ \t]*\r?\n.*?\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)", re.S)


def sections(body):
    """Split at real Markdown headings while keeping the original text of each section."""
    frontmatter = match[0] if (match := _FRONTMATTER.match(body)) else ""
    text = body[len(frontmatter) :]
    lines = re.split(r"(?<=\n)", text)
    parents = []
    starts = [((), 0)]
    tokens = MarkdownIt("commonmark").parse(text)
    for index, token in enumerate(tokens):
        if token.type != "heading_open" or token.level or token.map is None:
            continue
        depth = int(token.tag[1])
        title = " ".join(tokens[index + 1].content.split()).casefold()
        parents = [(level, name) for level, name in parents if level < depth]
        parents.append((depth, title))
        starts.append((tuple(parents), token.map[0]))
    return frontmatter, [
        (key, "".join(lines[start:end]))
        for (key, start), (_, end) in zip(starts, [*starts[1:], ((), len(lines))], strict=True)
    ]


async def update_long_page(runtime, document, current, draft, budget):
    """Merge changed sections with unique heading matches and leave other bytes alone."""
    old = current.decode("utf-8")
    revision = content_hash(current)
    if not old.strip() or old == draft or draft.startswith(old.rstrip("\r\n") + "\n\n"):
        return replace(document, target_sha256=revision, strict_revision=True)
    metadata, before = sections(old)
    draft_metadata, after = sections(draft)
    by_heading = dict(before)
    changes = {key: text for key, text in after if text.strip() and by_heading.get(key) != text}
    if (
        len(by_heading) != len(before)
        or len(dict(after)) != len(after)
        or (draft_metadata and draft_metadata != metadata)
        or any(key not in by_heading for key in changes)
    ):
        raise ValueError(f"Cannot safely align sections of {document.path}; kept the draft")
    if any(
        estimate_text_tokens(by_heading[key]) + estimate_text_tokens(text) > budget
        for key, text in changes.items()
    ):
        raise ValueError(f"A section of {document.path} exceeds the Reduce budget; kept the draft")

    sandbox = runtime.files.sandbox
    root = (
        f"{COMPILE_STAGING_ROOT}/history/{digest([document.path, revision, content_hash(draft)])}"
    )
    updated = []
    for index, (key, text) in enumerate(before):
        if key in changes:
            old_path, new_path = f"{root}/{index}-old.md", f"{root}/{index}-new.md"
            await sandbox.write_file(old_path, text)
            await sandbox.write_file(new_path, changes[key])
            outputs = await runtime.generate(
                f"history-section-{digest(old_path)[:24]}",
                "Update just this Markdown section using the second input as a draft and the "
                "first as the existing section. Preserve unrelated text, edits, citations and "
                "conditions. Keep the same heading if present. Do not add headings, frontmatter, "
                "other sections, or a page title. Write the updated section to the assigned path.",
                {
                    "documents": [
                        vars(Document(document.path, old_path)),
                        vars(Document(document.path, new_path)),
                    ],
                    "draft_only": True,
                    "history_section": True,
                },
                document.source_refs,
                stage="reduce",
            )
            if len(outputs) != 1 or outputs[0].path != document.path:
                raise ValueError(f"Section worker did not return one section of {document.path}")
            replacement = await sandbox.read_file(outputs[0].workspace_path)
            replacement_metadata, replacement_sections = sections(replacement)
            # A nested heading is standalone in the worker input, so compare its own name and depth.
            headings = [item for item, _ in replacement_sections if item]
            if (
                replacement_metadata
                or headings != ([(key[-1],)] if key else [])
                or (key and replacement_sections[0][1].strip())
            ):
                raise ValueError(f"Section worker changed the structure of {document.path}")
            if index + 1 < len(before) and not replacement.endswith("\n\n"):
                replacement = replacement.rstrip("\r\n") + "\n\n"
            text = replacement
        updated.append(text)
    content = metadata + "".join(updated)
    if problem := validate_resource_markdown(document.path, content.encode("utf-8")):
        raise ValueError(f"Invalid updated page {document.path}: {problem}")
    workspace_path = f"{root}/updated.md"
    await sandbox.write_file(workspace_path, content)
    return replace(
        document, workspace_path=workspace_path, target_sha256=revision, strict_revision=True
    )
