"""The root index of a complex compile: built once from every page, not per worker."""

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from vikingbot.compile.hashing import content_hash
from vikingbot.compile.models import COMPILE_STAGING_ROOT
from vikingbot.compile.ops import finalize
from vikingbot.compile.renderer import render_root_index, validate_declared_okf_markdown
from vikingbot.compile.results import Document

from openviking_cli.exceptions import NotFoundError

TARGET = "viking://resources/wiki"
INDEX_PATH = f"{COMPILE_STAGING_ROOT}/index.md"


def page(title, description="About the page.", page_type="concept"):
    return f"---\ntype: {page_type}\ntitle: {title}\ndescription: {description}\n---\n\n# {title}\n"


@pytest.fixture
def runtime():
    drafts = {}
    sandbox = SimpleNamespace(
        read_file_bytes=AsyncMock(side_effect=lambda path: drafts[path].encode()),
        write_file=AsyncMock(side_effect=lambda path, text: drafts.__setitem__(path, text)),
    )
    client = SimpleNamespace(
        list_resources=AsyncMock(return_value=[]),
        download_bytes=AsyncMock(side_effect=NotFoundError("file")),
    )
    return SimpleNamespace(
        target=TARGET,
        client=client,
        files=SimpleNamespace(sandbox=sandbox),
        limits=SimpleNamespace(io_concurrency=1),
        drafts=drafts,
    )


async def test_the_index_lists_the_compiled_pages_and_the_one_already_in_the_target(runtime):
    old_index = b"---\ntype: index\ntitle: Old\n---\n\n# Old\n"
    runtime.drafts["a.md"] = page("A", "About A.", "entity")
    runtime.client.list_resources.return_value = [
        {"uri": f"{TARGET}/old.md", "isDir": False},
        {"uri": f"{TARGET}/index.md", "isDir": False},
    ]

    def download(uri):
        if uri == f"{TARGET}/index.md":
            return old_index
        if uri == f"{TARGET}/old.md":
            return page("Old", "About the old page.").encode()
        raise NotFoundError("file")

    runtime.client.download_bytes.side_effect = download

    documents = await finalize.add_root_index(runtime, [Document("a.md", "a.md")])

    # The untouched page stays listed, and the write is conditioned on the index just read.
    assert "- [A](<a.md>) — About A." in runtime.drafts[INDEX_PATH]
    assert "- [Old](<old.md>) — About the old page." in runtime.drafts[INDEX_PATH]
    assert documents[-1].target_sha256 == content_hash(old_index)

    # Under an OKF config pages are grouped by directory instead of by type.
    runtime.directory_rule = "engineering/release: publishing images"
    runtime.drafts["engineering/a.md"] = page("A", "About A.", "entity")
    await finalize.add_root_index(runtime, [Document("engineering/a.md", "engineering/a.md")])
    assert "## engineering" in runtime.drafts[INDEX_PATH]
    assert "## Entity" not in runtime.drafts[INDEX_PATH]


def test_the_index_groups_pages_by_type_and_names_its_subject():
    pages = {
        "entity/Wix.md": ("entity", "Wix", "The Wix platform."),
        "method/Add a video.md": ("method", "Add a video [Wix]", "How to add\na video."),
    }

    text = render_root_index(pages)

    assert validate_declared_okf_markdown(f"{TARGET}/index.md", text.encode()) == "index"
    assert "## Entity" in text and "## Method" in text
    assert "- [Add a video \\[Wix\\]](<method/Add a video.md>) — How to add a video." in text
