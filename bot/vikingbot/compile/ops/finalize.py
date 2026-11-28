"""Prepare safe Markdown writes from the selected completed stage."""

from openviking.core.namespace import classify_uri
from openviking.utils.path_safety import safe_join_viking_uri
from openviking_cli.exceptions import OpenVikingError
from vikingbot.compile import file_ops
from vikingbot.compile.renderer import (
    RenderedBundle,
    output_path_key,
    validate_declared_okf_markdown,
    validate_relative_file_path,
)


async def run(runtime, documents):
    """Prepare writes, counting acknowledged reused drafts and identical targets as unchanged."""
    bundle = RenderedBundle()
    contents = {}
    seen_paths: set[str] = set()
    for document in documents:
        path = validate_relative_file_path(document.path)
        key = output_path_key(path)
        if key in seen_paths:
            raise ValueError(f"Multiple output writers claim {path}")
        seen_paths.add(key)
        draft = await runtime.files.sandbox.read_file_bytes(document.workspace_path)
        content = draft.decode("utf-8")
        if not path.lower().endswith(".md") or not content.strip():
            raise ValueError(f"Output must be nonempty UTF-8 Markdown: {path}")
        uri = safe_join_viking_uri(runtime.target, path)
        if classify_uri(uri).context_type == "resource":
            try:
                validate_declared_okf_markdown(uri, draft)
            except ValueError as exc:
                runtime.warnings.append(str(exc))
                continue
        contents[path] = content
        if runtime.resume and document.workspace_path in runtime.resume.reused_paths:
            published_uri = (
                safe_join_viking_uri(runtime.target, path.split("/")[0])
                if runtime.skill_target
                else uri
            )
            if published_uri in runtime.resume.published:
                bundle.unchanged.append(uri)
                bundle.used_publication_receipt = True
                continue
        try:
            current = await runtime.client.download_bytes(uri)
        except OpenVikingError as exc:
            if exc.code != "NOT_FOUND":
                raise
            mode = "create"
        else:
            if current == draft:
                bundle.unchanged.append(uri)
                continue
            mode = "replace"
        bundle.operations.append({"uri": uri, "content": content, "mode": mode})
        (bundle.updated if mode == "replace" else bundle.created).append(uri)
        if runtime.output_format == "wiki":
            bundle.wiki_uris.append(uri)
    if runtime.skill_target and contents:
        file_ops.validate_skill_output(contents)
    return bundle
