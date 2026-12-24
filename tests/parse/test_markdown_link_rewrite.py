# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Tests for MarkdownParser relative-link rewriting on ingest."""

from pathlib import Path
from unittest.mock import patch
from urllib.parse import quote

import pytest

from openviking.parse.output import LocalParseOutputStore
from openviking.parse.parsers.base_parser import BaseParser
from openviking.parse.parsers.directory import DirectoryParser
from openviking.parse.parsers.markdown import MarkdownParser, _RewriteContext


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "other_content",
    ["", "[example](./linked.md#section\ncontinued)", "[example](./linked.md?query\ncontinued)"],
)
async def test_parse_rewrites_rendered_links_and_preserves_examples(tmp_path, other_content):
    (tmp_path / "linked.md").write_text("# Linked\n", encoding="utf-8")
    code = f"```markdown\n[example](./linked.md)\n```\n\n`[inline](./linked.md)`\n\n{other_content}"
    source = tmp_path / "guide.md"
    source.write_text(f"# Guide\n\n{code}\n\n[Open `linked.md`](./linked.md)", encoding="utf-8")
    output = tmp_path / "parsed"

    await MarkdownParser().parse(
        source,
        split_content=False,
        enable_link_rewrite=True,
        link_rewrite_root=str(tmp_path),
        parse_output_store=LocalParseOutputStore(str(output)),
    )

    [document] = list(output.rglob("*.md"))
    assert (
        document.read_text(encoding="utf-8")
        == f"# Guide\n\n{code}\n\n[Open `linked.md`](../linked/)"
    )


class TestRewriteRelativeLinks:
    def _parser(self) -> MarkdownParser:
        return MarkdownParser()

    def _make_tree(self, tmp_path: Path) -> Path:
        """构造与真实 knowledge 同形的小目录，返回入库根 (knowledge/)。"""
        kb = tmp_path / "knowledge"
        tgt = kb / "目录甲" / "目录乙" / "目录丙"
        tgt.mkdir(parents=True)
        (tgt / "文档.md").write_text("# 目标\n\n内容", encoding="utf-8")
        (kb / "img").mkdir()
        (kb / "img" / "a.png").write_bytes(b"\x89PNG\r\n\x1a\n")
        (kb / "文档.md").write_text("placeholder", encoding="utf-8")
        return kb

    async def _rewrite(self, parser, kb, content, section_subpath=""):
        rewrite_ctx = _RewriteContext(
            source_path=str(kb / "文档.md"),
            doc_name="文档",
            root_dir="viking://temp/test/文档",
            import_root=str(kb),
            base_dir=kb,
            allowed_media_dirs=None,
            split_content=True,
            adaptive_flatten_requested=False,
            flatten_single_output=False,
        )
        return await parser._rewrite_relative_links(
            content,
            section_subpath=section_subpath,
            rewrite_ctx=rewrite_ctx,
        )

    async def test_md_target_becomes_directory(self, tmp_path: Path):
        kb = self._make_tree(tmp_path)
        out = await self._rewrite(
            self._parser(),
            kb,
            "见 [x](./目录甲/目录乙/目录丙/文档.md)",
        )
        assert out == "见 [x](../目录甲/目录乙/目录丙/文档/)"

    async def test_nonempty_subpath_adds_one_more_parent(self, tmp_path: Path):
        kb = self._make_tree(tmp_path)
        out = await self._rewrite(
            self._parser(),
            kb,
            "[x](./目录甲/目录乙/目录丙/文档.md)",
            section_subpath="二、示例小节",
        )
        assert out == "[x](../../目录甲/目录乙/目录丙/文档/)"

    async def test_image_not_ingestable_depth_adjusted(self, tmp_path: Path):
        # img/a.png is a stub (no decodable pixels) so #2429's _ingest_local_images
        # will not take it; the rewrite must then depth-adjust it like any relative
        # link so it stays valid after the doc moves into its directory.
        kb = self._make_tree(tmp_path)
        out = await self._rewrite(self._parser(), kb, "![p](./img/a.png)")
        assert out == "![p](../img/a.png)"

    async def test_external_anchor_absolute_unchanged(self, tmp_path: Path):
        kb = self._make_tree(tmp_path)
        p = self._parser()
        for link in (
            "https://x.com/a",
            "viking://resources/x",
            "#sec",
            "/abs/p.md",
            "mailto:a@b.c",
        ):
            content = f"[t]({link})"
            assert await self._rewrite(p, kb, content) == content

    async def test_missing_target_unchanged(self, tmp_path: Path):
        kb = self._make_tree(tmp_path)
        out = await self._rewrite(self._parser(), kb, "[t](./nope.md)")
        assert out == "[t](./nope.md)"

    async def test_directory_target_depth_adjusted(self, tmp_path: Path):
        # A link to a sibling directory keeps its path, but the source's added depth
        # shifts the prefix (the directory itself is translated on ingest).
        kb = self._make_tree(tmp_path)
        out = await self._rewrite(self._parser(), kb, "[d](./img)")
        assert out == "[d](../img)"

    async def test_sibling_md_without_dot_prefix(self, tmp_path: Path):
        kb = self._make_tree(tmp_path)
        out = await self._rewrite(
            self._parser(),
            kb,
            "[x](目录甲/目录乙/目录丙/文档.md)",
        )
        assert out == "[x](../目录甲/目录乙/目录丙/文档/)"

    async def test_target_outside_import_root_unchanged(self, tmp_path: Path):
        kb = self._make_tree(tmp_path)
        (tmp_path / "outside.md").write_text("# o", encoding="utf-8")
        out = await self._rewrite(self._parser(), kb, "[t](../outside.md)")
        assert out == "[t](../outside.md)"

    async def test_fragment_kept_for_small_file(self, tmp_path: Path):
        # Small target stays a single file <dir>/<dir>.md, so its in-file #anchor
        # still resolves: point at the file and keep the fragment.
        kb = self._make_tree(tmp_path)
        out = await self._rewrite(
            self._parser(),
            kb,
            "[x](./目录甲/目录乙/目录丙/文档.md#流程)",
        )
        assert out == "[x](../目录甲/目录乙/目录丙/文档/文档.md#流程)"

    async def test_query_suffix_kept_for_small_file(self, tmp_path: Path):
        kb = self._make_tree(tmp_path)
        out = await self._rewrite(
            self._parser(),
            kb,
            "[x](./目录甲/目录乙/目录丙/文档.md?v=1)",
        )
        assert out == "[x](../目录甲/目录乙/目录丙/文档/文档.md?v=1)"

    async def test_split_target_keeps_raw_and_encoded_fragments(self, tmp_path: Path):
        kb = self._make_tree(tmp_path)
        target = kb / "目录甲" / "目录乙" / "目录丙" / "big.md"
        target.write_text(
            "\n\n".join(
                f"## {title}\n\n" + "正文内容。" * 240
                for title in ("第1章 部署", "第2章 监控", "第3章 排查", "Logs & Metrics")
            ),
            encoding="utf-8",
        )
        fragment = "第3章-排查"
        encoded_fragment = quote(fragment)
        source = kb / "文档.md"
        source.write_text(
            f"[raw](./目录甲/目录乙/目录丙/big.md#{fragment})\n"
            f"[encoded](./目录甲/目录乙/目录丙/big.md#{encoded_fragment})\n"
            "[Logs](./目录甲/目录乙/目录丙/big.md#logs--metrics)\n"
            f'[titled](./目录甲/目录乙/目录丙/big.md#{fragment} "查看 (排查)")\n'
            "[page](./目录甲/目录乙/目录丙/big.md '整篇文档')",
            encoding="utf-8",
        )

        parser = MarkdownParser()
        output = tmp_path / "out"
        store = LocalParseOutputStore(str(output))
        result = await parser.parse(
            source,
            enable_link_rewrite=True,
            link_rewrite_root=str(kb),
            parse_output_store=store,
        )

        assert result.artifact_ref is not None
        assert list(output.iterdir()) == [Path(result.artifact_ref.root)]
        content = await store.read_bytes(result.artifact_ref, "文档/文档.md")
        raw, encoded, logs, titled, page = content.decode().splitlines()
        directory = "../目录甲/目录乙/目录丙/"
        section = "big/第3章_排查.md"
        assert raw == f"[raw]({directory}{section}#{fragment})"
        assert encoded == f"[encoded]({directory}{section}#{encoded_fragment})"
        assert titled == f'[titled]({directory}{section}#{fragment} "查看 (排查)")'
        assert page == f"[page]({directory}big/ '整篇文档')"
        logs_prefix = f"[Logs]({directory}big/"
        assert logs.startswith(logs_prefix)
        logs_file, logs_fragment = logs.removeprefix(logs_prefix).removesuffix(")").split("#")
        assert logs_fragment == "logs--metrics"

        parsed_target = await parser.parse(target, parse_output_store=store)
        assert parsed_target.artifact_ref is not None
        assert (
            "## 第3章 排查"
            in (await store.read_bytes(parsed_target.artifact_ref, section)).decode()
        )
        assert (
            "## Logs & Metrics"
            in (await store.read_bytes(parsed_target.artifact_ref, f"big/{logs_file}")).decode()
        )

    async def test_split_target_resolves_closing_hashes_and_falls_back_for_missing_anchor(
        self, tmp_path: Path
    ):
        kb = self._make_tree(tmp_path)
        big = kb / "目录甲" / "目录乙" / "目录丙" / "big.md"
        big.write_text(
            "# Target ##\n\n" + "A" * 1200 + "\n\n# Other\n\n" + "B" * 1200,
            encoding="utf-8",
        )
        out = await self._rewrite(
            self._parser(),
            kb,
            "[found](./目录甲/目录乙/目录丙/big.md#target) "
            "[missing](./目录甲/目录乙/目录丙/big.md#不存在的章节)",
        )
        assert out == (
            "[found](../目录甲/目录乙/目录丙/big/Target.md#target) "
            "[missing](../目录甲/目录乙/目录丙/big/)"
        )

    async def test_multiple_links_on_one_line(self, tmp_path: Path):
        kb = self._make_tree(tmp_path)
        src, dst = "./目录甲/目录乙/目录丙/文档.md", "../目录甲/目录乙/目录丙/文档/"
        out = await self._rewrite(
            self._parser(),
            kb,
            f"a [1]({src}) b ![p](./img/a.png) [![s](./img/a.png)]({src}) "
            f"[see [1]]({src}) [a [b]({src}) c](x.md) [list[0]({src})",
        )
        assert out == (
            f"a [1]({dst}) b ![p](../img/a.png) [![s](../img/a.png)]({dst}) "
            f"[see [1]]({dst}) [a [b]({dst}) c](x.md) [list[0]({dst})"
        )

    async def test_future_bare_file_layout_points_at_file(self, tmp_path: Path):
        """前瞻：若 MarkdownParser 改为小 .md 不再拆成目录（in-memory parse 得到裸
        文件 layout），重写自动指向文件而非目录——落点完全由 layout 决定、无目录化假设。
        无需改 _rewrite_single_link，只要 parse_content 的产物变了就自动跟随。"""
        kb = self._make_tree(tmp_path)
        p = self._parser()

        async def fake_bare_layout(_path, _context):
            # 模拟未来：目标入库为单个裸文件，无 <dir>/ 包裹
            return {"文档.md": "# 目标\n\n内容"}

        p._target_split_files = fake_bare_layout  # type: ignore[method-assign]
        base = "./目录甲/目录乙/目录丙/文档.md"
        # 无 suffix → 文件本身（无尾斜杠），而非 文档/ 目录
        assert await self._rewrite(p, kb, f"[x]({base})") == "[x](../目录甲/目录乙/目录丙/文档.md)"
        # ?query → 文件 + 保留查询串
        assert (
            await self._rewrite(p, kb, f"[x]({base}?v=1)")
            == "[x](../目录甲/目录乙/目录丙/文档.md?v=1)"
        )
        # #anchor → 文件 + 保留锚点（裸单文件内任意锚点仍有效）
        assert (
            await self._rewrite(p, kb, f"[x]({base}#任意)")
            == "[x](../目录甲/目录乙/目录丙/文档.md#任意)"
        )


class TestSectionSubpath:
    def _parser(self) -> MarkdownParser:
        return MarkdownParser()

    def test_file_directly_under_root_is_empty(self):
        root = "viking://temp/x/文档"
        assert self._parser()._section_subpath(f"{root}/文档.md", root) == ""

    def test_file_in_subdir(self):
        root = "viking://temp/x/文档"
        uri = f"{root}/二、示例小节/sec_1.md"
        assert self._parser()._section_subpath(uri, root) == "二、示例小节"

    def test_file_in_nested_subdir(self):
        root = "viking://temp/x/文档"
        uri = f"{root}/a/b/sec.md"
        assert self._parser()._section_subpath(uri, root) == "a/b"


class FakeVikingFS:
    """Minimal VikingFS mock that records calls and supports merge ops."""

    def __init__(self):
        self.dirs = []
        self.files = {}
        self._temp_counter = 0

    async def mkdir(self, uri, exist_ok=False, **kw):
        if uri not in self.dirs:
            self.dirs.append(uri)

    async def write(self, uri, data):
        if isinstance(data, str):
            data = data.encode("utf-8")
        self.files[uri] = data
        return uri

    async def write_file(self, uri, content, **kw):
        if isinstance(content, str):
            content = content.encode("utf-8")
        self.files[uri] = content

    async def write_file_bytes(self, uri, content, **kw):
        self.files[uri] = content

    async def read(self, uri, offset=0, size=-1):
        return self.files.get(uri, b"")

    async def read_file(self, uri, **kw):
        if uri not in self.files:
            raise FileNotFoundError(uri)
        data = self.files[uri]
        return data.decode("utf-8") if isinstance(data, bytes) else data

    async def glob(self, pattern, uri="", **kw):
        # Mirror VikingFS.glob enough for _ingest_local_images, which only ever asks
        # for recursive Markdown files under a root: list files matching the suffix.
        suffix = pattern.rsplit("*", 1)[-1]
        prefix = uri.rstrip("/") + "/"
        matches = [u for u in self.files if u.startswith(prefix) and u.endswith(suffix)]
        return {"matches": matches}

    async def rm(self, uri, **kw):
        self.files.pop(uri, None)

    async def stat(self, uri, **kw):
        if uri not in self.files:
            raise FileNotFoundError(uri)
        return {"name": uri.rsplit("/", 1)[-1], "isDir": False}

    async def ls(self, uri, node_limit=None, show_all_hidden=False, **kw):
        prefix = uri.rstrip("/") + "/"
        children = {}
        for key in list(self.files.keys()) + self.dirs:
            if key.startswith(prefix):
                rest = key[len(prefix) :]
                if rest:
                    child_name = rest.split("/")[0]
                    is_deeper = "/" in rest[len(child_name) :]
                    child_full = f"{prefix}{child_name}"
                    is_dir = children.get(child_name, False) or is_deeper or child_full in self.dirs
                    children[child_name] = is_dir
        result = []
        for name in sorted(children):
            # Mirror VikingFS._ls_original: hidden FILES are filtered unless
            # show_all_hidden is set; directories are always listed.
            if not children[name] and name.startswith(".") and not show_all_hidden:
                continue
            child_uri = f"{uri.rstrip('/')}/{name}"
            result.append(
                {
                    "name": name,
                    "uri": child_uri,
                    "isDir": children[name],
                    "type": "directory" if children[name] else "file",
                }
            )
        return result

    async def move_file(self, from_uri, to_uri):
        if from_uri in self.files:
            self.files[to_uri] = self.files.pop(from_uri)

    async def delete_temp(self, temp_uri):
        prefix = temp_uri.rstrip("/") + "/"
        to_del = [k for k in self.files if k == temp_uri or k.startswith(prefix)]
        for k in to_del:
            del self.files[k]
        self.dirs = [d for d in self.dirs if d != temp_uri and not d.startswith(prefix)]

    def create_temp_uri(self):
        self._temp_counter += 1
        return f"viking://temp/md_{self._temp_counter}"


def _decode(v):
    return v.decode("utf-8") if isinstance(v, bytes) else v


class TestParseContentRewiring:
    async def test_no_split_probe_rewrites_anchor_to_actual_single_file(
        self,
        tmp_path: Path,
    ):
        kb = tmp_path / "knowledge"
        kb.mkdir()
        manual = kb / "manual.md"
        manual.write_text(
            "# 安装\n\n" + ("这是一段足够长的安装说明。" * 1200),
            encoding="utf-8",
        )
        index = kb / "index.md"
        index.write_text("[安装说明](manual.md#安装)", encoding="utf-8")

        fake = FakeVikingFS()
        with patch.object(BaseParser, "_get_viking_fs", return_value=fake):
            await MarkdownParser().parse(
                str(index),
                enable_link_rewrite=True,
                link_rewrite_root=str(kb),
                split_content=False,
            )

        written = [_decode(value) for uri, value in fake.files.items() if uri.endswith(".md")]
        assert written == ["[安装说明](../manual/manual.md#安装)"]

    async def test_parse_content_rewrites_link_when_enabled(self, tmp_path: Path):
        kb = tmp_path / "knowledge"
        tgt = kb / "目录甲" / "目录乙" / "目录丙"
        tgt.mkdir(parents=True)
        (tgt / "文档.md").write_text("# 目标\n\n内容", encoding="utf-8")
        src = kb / "文档.md"
        src.write_text("见 [x](./目录甲/目录乙/目录丙/文档.md)", encoding="utf-8")

        fake = FakeVikingFS()
        with patch.object(BaseParser, "_get_viking_fs", return_value=fake):
            await MarkdownParser().parse(
                str(src), enable_link_rewrite=True, link_rewrite_root=str(kb)
            )

        written = [_decode(c) for u, c in fake.files.items() if "见" in _decode(c)]
        assert written, fake.files
        assert "../目录甲/目录乙/目录丙/文档/" in written[0]

    async def test_parse_content_no_rewrite_when_disabled(self, tmp_path: Path):
        kb = tmp_path / "knowledge"
        tgt = kb / "目录甲" / "目录乙" / "目录丙"
        tgt.mkdir(parents=True)
        (tgt / "文档.md").write_text("# 目标\n\n内容", encoding="utf-8")
        src = kb / "文档.md"
        src.write_text("见 [x](./目录甲/目录乙/目录丙/文档.md)", encoding="utf-8")

        fake = FakeVikingFS()
        with patch.object(BaseParser, "_get_viking_fs", return_value=fake):
            await MarkdownParser().parse(str(src))  # rewrite disabled by default

        written = [_decode(c) for u, c in fake.files.items() if "见" in _decode(c)]
        assert written, fake.files
        assert "./目录甲/目录乙/目录丙/文档.md" in written[0]

    async def test_no_rewrite_without_import_root(self, tmp_path: Path):
        # enable_link_rewrite=True but no link_rewrite_root (the single-file path):
        # without an ingest root there is nothing to bound against, so do NOT rewrite.
        kb = tmp_path / "knowledge"
        tgt = kb / "目录甲" / "目录乙" / "目录丙"
        tgt.mkdir(parents=True)
        (tgt / "文档.md").write_text("# 目标\n\n内容", encoding="utf-8")
        src = kb / "文档.md"
        src.write_text("见 [x](./目录甲/目录乙/目录丙/文档.md)", encoding="utf-8")

        fake = FakeVikingFS()
        with patch.object(BaseParser, "_get_viking_fs", return_value=fake):
            await MarkdownParser().parse(str(src), enable_link_rewrite=True)

        written = [_decode(c) for u, c in fake.files.items() if "见" in _decode(c)]
        assert written, fake.files
        assert "./目录甲/目录乙/目录丙/文档.md" in written[0]


class TestDirectoryEndToEnd:
    async def test_no_split_flat_markdown_keeps_cross_file_link_valid(self, tmp_path: Path):
        kb = tmp_path / "knowledge"
        kb.mkdir()
        (kb / "target.md").write_text("# 目标\n\n内容", encoding="utf-8")
        (kb / "source.md").write_text(
            "见 [目标](target.md#目标)",
            encoding="utf-8",
        )

        fake = FakeVikingFS()
        with patch.object(BaseParser, "_get_viking_fs", return_value=fake):
            result = await DirectoryParser().parse(str(kb), split_content=False)

        root = f"{result.temp_dir_path}/{kb.name}"
        assert _decode(fake.files[f"{root}/source.md"]) == "见 [目标](target.md#目标)"
        assert _decode(fake.files[f"{root}/target.md"]) == "# 目标\n\n内容"

    async def test_no_split_wrapped_source_links_to_flat_target(self, tmp_path: Path):
        kb = tmp_path / "knowledge"
        kb.mkdir()
        _write_valid_png(kb / "cover.png")
        (kb / "target.md").write_text("# 目标\n\n内容", encoding="utf-8")
        (kb / "source.md").write_text(
            "![封面](cover.png)\n\n见 [目标](target.md#目标)",
            encoding="utf-8",
        )

        fake = FakeVikingFS()
        with patch.object(BaseParser, "_get_viking_fs", return_value=fake):
            result = await DirectoryParser().parse(str(kb), split_content=False)

        root = f"{result.temp_dir_path}/{kb.name}"
        source = _decode(fake.files[f"{root}/source/source.md"])
        assert "见 [目标](../target.md#目标)" in source
        assert f"{root}/target.md" in fake.files

    async def test_no_split_flat_source_links_to_wrapped_target(self, tmp_path: Path):
        kb = tmp_path / "knowledge"
        kb.mkdir()
        _write_valid_png(kb / "cover.png")
        (kb / "target.md").write_text(
            "# 目标\n\n![封面](cover.png)",
            encoding="utf-8",
        )
        (kb / "source.md").write_text(
            "见 [目标](target.md#目标)",
            encoding="utf-8",
        )

        fake = FakeVikingFS()
        with patch.object(BaseParser, "_get_viking_fs", return_value=fake):
            result = await DirectoryParser().parse(str(kb), split_content=False)

        root = f"{result.temp_dir_path}/{kb.name}"
        source = _decode(fake.files[f"{root}/source.md"])
        assert source == "见 [目标](target/target.md#目标)"
        assert f"{root}/target/cover.png" in fake.files

    async def test_directory_ingest_rewrites_cross_file_link(self, tmp_path: Path):
        kb = tmp_path / "knowledge"
        tgt = kb / "目录甲" / "目录乙" / "目录丙"
        tgt.mkdir(parents=True)
        (tgt / "文档.md").write_text("# 目标\n\n内容", encoding="utf-8")
        (kb / "文档.md").write_text("见 [x](./目录甲/目录乙/目录丙/文档.md)", encoding="utf-8")

        fake = FakeVikingFS()
        with patch.object(BaseParser, "_get_viking_fs", return_value=fake):
            await DirectoryParser().parse(str(kb))

        written = [_decode(c) for c in fake.files.values() if "见" in _decode(c)]
        assert written, fake.files
        assert "../目录甲/目录乙/目录丙/文档/" in written[0]

    async def test_directory_flat_mode_does_not_rewrite(self, tmp_path: Path):
        # preserve_structure=False -> rewrite disabled -> links left untouched.
        kb = tmp_path / "knowledge"
        sub = kb / "sub"
        sub.mkdir(parents=True)
        (sub / "target.md").write_text("# 目标\n\n内容", encoding="utf-8")
        (kb / "root.md").write_text("见 [x](./sub/target.md)", encoding="utf-8")

        fake = FakeVikingFS()
        with patch.object(BaseParser, "_get_viking_fs", return_value=fake):
            await DirectoryParser().parse(str(kb), preserve_structure=False)

        written = [_decode(c) for c in fake.files.values() if "见" in _decode(c)]
        assert written, fake.files
        assert "./sub/target.md" in written[0]


def _write_valid_png(path: Path, size=(20, 20)) -> None:
    from PIL import Image

    Image.new("RGB", size, color=(120, 30, 30)).save(path)


class TestImageLinkSplit:
    """Ownership split for image embeds during link rewriting:

    - Images that #2429's _ingest_local_images WILL take (resolvable within
      base_dir/allowed_media_dirs and passing validation) are left untouched —
      ingestion copies them next to the section and rewrite_image_uris later
      turns them into viking:// URIs.
    - Images it will NOT take (outside base_dir, missing, or failing validation)
      get the same depth adjustment as document links so the relative path stays
      valid after the doc moves into its ingest directory.
    """

    async def test_ingestable_image_left_untouched_and_copied(self, tmp_path: Path):
        kb = tmp_path / "kb"
        (kb / "img").mkdir(parents=True)
        _write_valid_png(kb / "img" / "photo.png")
        (kb / "guide.md").write_text("# Guide\n", encoding="utf-8")
        src = kb / "page.md"
        src.write_text(
            "![p](./img/photo.png)\n\n"
            "![remote](https://example.com/a.png)\n\n"
            '[![badge](./img/photo.png)](guide.md "View")',
            encoding="utf-8",
        )

        fake = FakeVikingFS()
        with patch.object(BaseParser, "_get_viking_fs", return_value=fake):
            await MarkdownParser().parse(
                str(src), enable_link_rewrite=True, link_rewrite_root=str(kb)
            )

        md = [_decode(c) for u, c in fake.files.items() if u.endswith(".md")]
        assert md and "![p](./img/photo.png)" in md[0], fake.files
        assert "![remote](https://example.com/a.png)" in md[0]
        assert '[![badge](./img/photo.png)](../guide/ "View")' in md[0]
        assert not any(u.endswith("/a.png") for u in fake.files)
        assert any(u.endswith("/photo.png") for u in fake.files), fake.files
        assert any(u.endswith(".image_mappings.json") for u in fake.files), fake.files

    async def test_angle_bracket_image_destination_with_spaces_is_ingested(self, tmp_path: Path):
        kb = tmp_path / "kb"
        image_dir = kb / "resource name" / "images"
        image_dir.mkdir(parents=True)
        _write_valid_png(image_dir / "photo.png")
        src = kb / "page.md"
        image_ref = "<resource name/images/photo.png>"
        src.write_text(f"![p]({image_ref})", encoding="utf-8")

        fake = FakeVikingFS()
        with patch.object(BaseParser, "_get_viking_fs", return_value=fake):
            await MarkdownParser().parse(
                str(src), enable_link_rewrite=True, link_rewrite_root=str(kb)
            )

        md = [_decode(c) for u, c in fake.files.items() if u.endswith(".md")]
        assert md and f"![p]({image_ref})" in md[0], fake.files
        assert any(u.endswith("/photo.png") for u in fake.files), fake.files
        mapping = [_decode(c) for u, c in fake.files.items() if u.endswith(".image_mappings.json")]
        assert mapping and image_ref in mapping[0], fake.files

    async def test_image_outside_base_dir_depth_adjusted(self, tmp_path: Path):
        # The md lives in kb/sub; the image lives in kb/img — outside base_dir
        # (= the md's own directory) but inside the import root. #2429 cannot
        # take it, so the link must be depth-adjusted to stay valid.
        kb = tmp_path / "kb"
        (kb / "img").mkdir(parents=True)
        (kb / "sub").mkdir()
        _write_valid_png(kb / "img" / "photo.png")
        src = kb / "sub" / "page.md"
        src.write_text("![p](../img/photo.png)", encoding="utf-8")

        fake = FakeVikingFS()
        with patch.object(BaseParser, "_get_viking_fs", return_value=fake):
            await MarkdownParser().parse(
                str(src), enable_link_rewrite=True, link_rewrite_root=str(kb)
            )

        md = [_decode(c) for u, c in fake.files.items() if u.endswith(".md")]
        assert md and "![p](../../img/photo.png)" in md[0], fake.files
        assert not any(u.endswith("/photo.png") for u in fake.files), fake.files

    async def test_html_img_ingested_and_left_for_rewrite(self, tmp_path: Path):
        # HTML <img src="..."> embeds get the same treatment as ![...] embeds:
        # ingestable ones are copied next to the section and recorded in the
        # mapping sidecar, with the tag itself left untouched.
        kb = tmp_path / "kb"
        (kb / "img").mkdir(parents=True)
        _write_valid_png(kb / "img" / "photo.png")
        src = kb / "page.md"
        src.write_text('<img src="./img/photo.png" width="80%">', encoding="utf-8")

        fake = FakeVikingFS()
        with patch.object(BaseParser, "_get_viking_fs", return_value=fake):
            await MarkdownParser().parse(
                str(src), enable_link_rewrite=True, link_rewrite_root=str(kb)
            )

        md = [_decode(c) for u, c in fake.files.items() if u.endswith(".md")]
        assert md and '<img src="./img/photo.png" width="80%">' in md[0], fake.files
        assert any(u.endswith("/photo.png") for u in fake.files), fake.files
        mapping = [_decode(c) for u, c in fake.files.items() if u.endswith(".image_mappings.json")]
        assert mapping and "./img/photo.png" in mapping[0], fake.files

    async def test_html_img_outside_import_root_depth_adjusted(self, tmp_path: Path):
        # An <img> pointing outside base_dir (and no allowed_media_dirs) is not
        # ingestable -> it gets the same depth adjustment as document links,
        # other attributes preserved.
        kb = tmp_path / "kb"
        (kb / "img").mkdir(parents=True)
        (kb / "sub").mkdir()
        _write_valid_png(kb / "img" / "photo.png")
        src = kb / "sub" / "page.md"
        src.write_text('<img src="../img/photo.png" width="80%">', encoding="utf-8")

        fake = FakeVikingFS()
        with patch.object(BaseParser, "_get_viking_fs", return_value=fake):
            await MarkdownParser().parse(
                str(src), enable_link_rewrite=True, link_rewrite_root=str(kb)
            )

        md = [_decode(c) for u, c in fake.files.items() if u.endswith(".md")]
        assert md and '<img src="../../img/photo.png" width="80%">' in md[0], fake.files

    async def test_directory_ingest_image_within_import_root_becomes_viking(self, tmp_path: Path):
        # Directory ingest passes the import root as allowed_media_dirs, so an
        # image outside the md's own dir but inside the ingested tree IS taken:
        # copied next to the section and rewritten to a viking:// URI.
        from openviking.parse.image_rewrite import rewrite_image_uris

        kb = tmp_path / "kb"
        (kb / "images").mkdir(parents=True)
        (kb / "guides").mkdir()
        _write_valid_png(kb / "images" / "photo.png")
        (kb / "guides" / "page.md").write_text(
            '![p](../images/photo.png)\n\n<img src="../images/photo.png" width="80%">',
            encoding="utf-8",
        )

        fake = FakeVikingFS()
        with patch.object(BaseParser, "_get_viking_fs", return_value=fake):
            result = await DirectoryParser().parse(str(kb))

            temp = result.temp_dir_path
            entries = await fake.ls(temp)
            doc_dirs = [e for e in entries if e["isDir"]]
            root = f"viking://resources/{doc_dirs[0]['name']}"
            src_prefix = doc_dirs[0]["uri"].rstrip("/") + "/"
            for u in list(fake.files):
                if u.startswith(src_prefix):
                    fake.files[f"{root}/{u[len(src_prefix) :]}"] = fake.files[u]

            import openviking.parse.image_rewrite as image_rewrite_mod

            with patch.object(image_rewrite_mod, "get_viking_fs", return_value=fake):
                stats = await rewrite_image_uris(root, lease_ref=None)

        assert stats["references_rewritten"] == 2, stats
        page = _decode(fake.files[f"{root}/guides/page/page.md"])
        assert f"![p]({root}/guides/page/photo.png)" in page, page
        assert f'<img src="{root}/guides/page/photo.png" width="80%">' in page, page

    @pytest.mark.parametrize("split_content", [True, False])
    async def test_image_titles_preserved_through_ingest_and_rewrite(
        self, tmp_path: Path, split_content: bool
    ):
        from openviking.parse.image_rewrite import rewrite_image_uris

        kb = tmp_path / "kb"
        (kb / "assets").mkdir(parents=True)
        _write_valid_png(kb / "assets" / "system.png")
        _write_valid_png(kb / "assets" / "diagram (draft).png")
        _write_valid_png(kb / "assets" / "query.png")
        _write_valid_png(kb / "assets" / "编码 #%.png")
        _write_valid_png(kb / "assets" / "right.png")
        _write_valid_png(kb / 'assets/photo "draft".png')
        (kb / "index.md").write_text(
            '![plain](./assets/system.png "System architecture")\n\n'
            "![paren](./assets/diagram (draft).png 'Draft diagram')\n\n"
            '![query](./assets/query.png?rev=1 "Query%20title")\n\n'
            f"![fragment](./assets/{quote('编码 #%.png', safe='')}#preview 'Fragment title')\n\n"
            '![quoted-paren](./assets/right.png "right)paren")\n\n'
            '![quoted-path](./assets/photo "draft".png "Caption")',
            encoding="utf-8",
        )

        fake = FakeVikingFS()
        with patch.object(BaseParser, "_get_viking_fs", return_value=fake):
            result = await DirectoryParser().parse(str(kb), split_content=split_content)

            temp = result.temp_dir_path
            entries = await fake.ls(temp)
            doc_dirs = [entry for entry in entries if entry["isDir"]]
            root = f"viking://resources/{doc_dirs[0]['name']}"
            src_prefix = doc_dirs[0]["uri"].rstrip("/") + "/"
            for uri in list(fake.files):
                if uri.startswith(src_prefix):
                    fake.files[f"{root}/{uri[len(src_prefix) :]}"] = fake.files[uri]

            import openviking.parse.image_rewrite as image_rewrite_mod

            with patch.object(image_rewrite_mod, "get_viking_fs", return_value=fake):
                stats = await rewrite_image_uris(root, lease_ref=None)

        assert stats["references_rewritten"] == 6, stats
        page = _decode(fake.files[f"{root}/index/index.md"])
        assert f'![plain]({root}/index/system.png "System architecture")' in page, page
        assert f"![paren]({root}/index/diagram_%28draft%29.png 'Draft diagram')" in page, page
        assert f'![query]({root}/index/query.png "Query%20title")' in page, page
        assert f"![fragment]({root}/index/编码_%23%25.png 'Fragment title')" in page, page
        assert f'![quoted-paren]({root}/index/right.png "right)paren")' in page, page
        assert f'![quoted-path]({root}/index/photo_%22draft%22.png "Caption")' in page, page

    async def test_code_examples_are_not_mapped_but_backticks_in_a_path_are(self, tmp_path: Path):
        kb = tmp_path / "kb"
        (kb / "assets").mkdir(parents=True)
        _write_valid_png(kb / "assets" / "secret.png")
        _write_valid_png(kb / "assets" / "se`cret`.png")
        (kb / "index.md").write_text(
            '`![inline](./assets/secret.png "Inline example")`\n\n'
            "```markdown\n![fenced](./assets/secret.png 'Fenced example')\n```\n\n"
            '![crossing](./assets/se`cret`.png "Crossing example")',
            encoding="utf-8",
        )

        fake = FakeVikingFS()
        with patch.object(BaseParser, "_get_viking_fs", return_value=fake):
            await DirectoryParser().parse(str(kb))

        assert any(uri.endswith("/secret.png") for uri in fake.files), fake.files
        assert any(uri.endswith("/se`cret`.png") for uri in fake.files), fake.files
        mappings = [
            _decode(content)
            for uri, content in fake.files.items()
            if uri.endswith(".image_mappings.json")
        ]
        assert mappings and "./assets/se`cret`.png" in mappings[0], fake.files
        assert "./assets/secret.png" not in mappings[0], fake.files
        pages = [_decode(content) for uri, content in fake.files.items() if uri.endswith(".md")]
        assert pages == [
            '`![inline](./assets/secret.png "Inline example")`\n\n'
            "```markdown\n![fenced](./assets/secret.png 'Fenced example')\n```\n\n"
            '![crossing](./assets/se`cret`.png "Crossing example")'
        ]

    async def test_escaped_image_marker_is_not_ingested(self, tmp_path: Path):
        kb = tmp_path / "kb"
        (kb / "assets").mkdir(parents=True)
        _write_valid_png(kb / "assets" / "literal.png")
        _write_valid_png(kb / "assets" / "real.png")
        (kb / "index.md").write_text(
            r"\![literal](./assets/literal.png)"
            "\n"
            r"\\![real](./assets/real.png)",
            encoding="utf-8",
        )

        fake = FakeVikingFS()
        with patch.object(BaseParser, "_get_viking_fs", return_value=fake):
            await DirectoryParser().parse(str(kb))

        mappings = [
            _decode(content)
            for uri, content in fake.files.items()
            if uri.endswith(".image_mappings.json")
        ]
        assert mappings and "./assets/real.png" in mappings[0], fake.files
        assert "./assets/literal.png" not in mappings[0], fake.files

    async def test_same_image_with_distinct_suffixes_keeps_each_mapping(self, tmp_path: Path):
        from openviking.parse.image_rewrite import rewrite_image_uris

        kb = tmp_path / "kb"
        (kb / "assets").mkdir(parents=True)
        _write_valid_png(kb / "assets" / "shared.png")
        (kb / "index.md").write_text(
            "![one](./assets/shared.png?v=1)\n![two](./assets/shared.png?v=2#preview)",
            encoding="utf-8",
        )

        fake = FakeVikingFS()
        with patch.object(BaseParser, "_get_viking_fs", return_value=fake):
            result = await DirectoryParser().parse(str(kb))

            temp = result.temp_dir_path
            entries = await fake.ls(temp)
            doc_dirs = [entry for entry in entries if entry["isDir"]]
            root = f"viking://resources/{doc_dirs[0]['name']}"
            src_prefix = doc_dirs[0]["uri"].rstrip("/") + "/"
            for uri in list(fake.files):
                if uri.startswith(src_prefix):
                    fake.files[f"{root}/{uri[len(src_prefix) :]}"] = fake.files[uri]

            import openviking.parse.image_rewrite as image_rewrite_mod

            with patch.object(image_rewrite_mod, "get_viking_fs", return_value=fake):
                stats = await rewrite_image_uris(root, lease_ref=None)

        assert stats["references_rewritten"] == 2, stats
        page = _decode(fake.files[f"{root}/index/index.md"])
        assert page.count(f"({root}/index/shared.png)") == 2, page

    async def test_protected_malformed_image_does_not_consume_later_image(self, tmp_path: Path):
        kb = tmp_path / "kb"
        (kb / "assets").mkdir(parents=True)
        _write_valid_png(kb / "assets" / "image.png")
        (kb / "index.md").write_text(
            "`![code](ignored(` ![ok](./assets/image.png))) `",
            encoding="utf-8",
        )

        fake = FakeVikingFS()
        with patch.object(BaseParser, "_get_viking_fs", return_value=fake):
            await DirectoryParser().parse(str(kb))

        mappings = [
            _decode(content)
            for uri, content in fake.files.items()
            if uri.endswith(".image_mappings.json")
        ]
        assert mappings and "./assets/image.png" in mappings[0], fake.files

    async def test_invalid_image_depth_adjusted(self, tmp_path: Path):
        # In base_dir but not a decodable image -> ingest skips it -> depth-adjust.
        kb = tmp_path / "kb"
        (kb / "img").mkdir(parents=True)
        (kb / "img" / "bad.png").write_bytes(b"\x89PNG\r\n\x1a\n")
        src = kb / "page.md"
        src.write_text("![p](./img/bad.png)", encoding="utf-8")

        fake = FakeVikingFS()
        with patch.object(BaseParser, "_get_viking_fs", return_value=fake):
            await MarkdownParser().parse(
                str(src), enable_link_rewrite=True, link_rewrite_root=str(kb)
            )

        md = [_decode(c) for u, c in fake.files.items() if u.endswith(".md")]
        assert md and "![p](../img/bad.png)" in md[0], fake.files
        assert not any(u.endswith(".image_mappings.json") for u in fake.files), fake.files


class TestRewriteImageUris:
    """rewrite_image_uris must consume every .image_mappings.json in the tree,
    interpreting each one in the coordinate system of the directory holding it
    (the doc root the parser wrote it to), not only at the resource root."""

    def _patched(self, fake):
        import openviking.parse.image_rewrite as image_rewrite_mod

        return patch.object(image_rewrite_mod, "get_viking_fs", return_value=fake)

    def test_terminal_parenthesized_filename_mapping_wins(self):
        from openviking.parse.image_rewrite import _rewrite_content

        content = "![p](photo.png (copy))"
        rewritten, count = _rewrite_content(
            content,
            "viking://resources/doc",
            {"photo.png_(copy)"},
            {"photo.png (copy)": "photo.png_(copy)"},
        )

        assert count == 1
        assert rewritten == "![p](viking://resources/doc/photo.png_%28copy%29)"

    def test_quoted_title_may_contain_right_parenthesis(self):
        from openviking.parse.image_rewrite import _rewrite_content

        content = '![x](image.png "right)paren")'
        rewritten, count = _rewrite_content(
            content,
            "viking://resources/doc",
            {"image.png"},
            {"image.png": "image.png"},
        )

        assert count == 1
        assert rewritten == '![x](viking://resources/doc/image.png "right)paren")'

    def test_escaped_and_nested_alt_brackets_are_rewritten(self):
        from openviking.parse.image_rewrite import _rewrite_content

        content = r"![a \] b [nested]](image.png)"
        rewritten, count = _rewrite_content(
            content,
            "viking://resources/doc",
            {"image.png"},
            {"image.png": "image.png"},
        )

        assert count == 1
        assert rewritten == r"![a \] b [nested]](viking://resources/doc/image.png)"

    def test_path_sanitizer_drops_ascii_separators_and_brackets(self):
        parser = MarkdownParser()

        assert parser._sanitize_for_path(r"abc\\def[ghi]") == "abcdefghi"

    def test_malformed_image_scanner_makes_monotonic_progress(self):
        from openviking.parse.image_rewrite import _rewrite_content

        malformed_documents = [
            "![x](" * 20_000,
            "![x](\n" * 20_000,
            "![unterminated\n" * 20_000,
            "![x](unterminated " * 20_000,
            "![unterminated " * 20_000,
            "![bad](broken 'unterminated ![ok](foo')" * 20_000,
        ]
        for content in malformed_documents:
            assert _rewrite_content(content, "viking://resources/doc", set(), {}) == (
                content,
                0,
            )

    def test_scanner_and_rewrite_growth_are_linear(self):
        from time import perf_counter

        from openviking.parse.image_rewrite import (
            _iter_markdown_images,
            _rewrite_content,
        )

        def measure_scanner(repetitions: int) -> float:
            content = "![outer ![inner](x)](y) " * repetitions
            started = perf_counter()
            assert sum(1 for _ in _iter_markdown_images(content)) == repetitions
            return perf_counter() - started

        small = min(measure_scanner(5_000) for _ in range(2))
        large = min(measure_scanner(20_000) for _ in range(2))
        assert large < small * 6 + 0.05

        def measure_rewrite(repetitions: int) -> float:
            content = "`![code](ignored(` ![ok](image.png)\n" * repetitions
            started = perf_counter()
            _rewritten, count = _rewrite_content(
                content,
                "viking://resources/doc",
                {"image.png"},
                {"image.png": "image.png"},
            )
            assert count == repetitions
            return perf_counter() - started

        small = min(measure_rewrite(1_000) for _ in range(2))
        large = min(measure_rewrite(4_000) for _ in range(2))
        assert large < small * 6 + 0.05

    def test_deeply_nested_candidates_do_not_copy_overlapping_payloads(self):
        from openviking.parse.image_rewrite import (
            _iter_markdown_images,
            _rewrite_content,
        )

        depth = 20_000
        content = "![x](" * depth + "image.png" + ")" * depth
        matches = list(_iter_markdown_images(content))
        assert len(matches) == 1
        match = matches[0]
        payload = content[match.payload_start : match.payload_end]
        assert payload.startswith("![x](")
        assert payload.endswith(")")

        assert _rewrite_content(
            content,
            "viking://resources/doc",
            {"image.png"},
            {"image.png": "image.png"},
        ) == (content, 0)

    def test_nested_alt_mapping_misses_have_linear_growth(self):
        from time import perf_counter

        from openviking.parse.image_rewrite import _rewrite_content

        def measure(depth: int) -> float:
            content = "![a " * depth + "leaf" + "](missing.png)" * depth
            started = perf_counter()
            assert _rewrite_content(content, "viking://resources/doc", set(), {}) == (
                content,
                0,
            )
            return perf_counter() - started

        small = min(measure(1_000) for _ in range(2))
        large = min(measure(4_000) for _ in range(2))
        assert large < small * 6 + 0.05

    def test_nested_alt_uses_outer_syntax_regardless_of_mappings(self):
        from openviking.parse.image_rewrite import _rewrite_content

        content = "![outer ![inner](inner.png)](outer.png)"
        assert _rewrite_content(
            content,
            "viking://resources/doc",
            {"inner.png"},
            {"inner.png": "inner.png"},
        ) == (content, 0)
        assert _rewrite_content(
            content,
            "viking://resources/doc",
            {"inner.png", "outer.png"},
            {
                "inner.png": "inner.png",
                "outer.png": "outer.png",
            },
        ) == (
            "![outer ![inner](inner.png)](viking://resources/doc/outer.png)",
            1,
        )

    def test_nested_image_text_in_destination_keeps_outer_syntax(self):
        from openviking.parse.image_rewrite import _rewrite_content

        content = "![outer](assets/foo![bar](baz).png)"
        assert _rewrite_content(
            content,
            "viking://resources/doc",
            {"baz.png"},
            {"baz": "baz.png"},
        ) == (content, 0)
        assert _rewrite_content(
            content,
            "viking://resources/doc",
            {"outer.png"},
            {"assets/foo![bar](baz).png": "outer.png"},
        ) == ("![outer](viking://resources/doc/outer.png)", 1)

    def test_valid_image_after_malformed_image_is_still_rewritten(self):
        from openviking.parse.image_rewrite import _rewrite_content

        malformed_prefixes = [
            "![bad alt\n",
            '![bad](broken "unterminated)\n',
            "![bad](broken((\n",
            "![bad alt ",
            '![bad](broken "unterminated) ',
            "![bad](broken(( ",
            "![bad](broken 'unterminated ",
        ]
        for malformed_prefix in malformed_prefixes:
            content = malformed_prefix + "  ![ok](image.png)"
            rewritten, count = _rewrite_content(
                content,
                "viking://resources/doc",
                {"image.png"},
                {"image.png": "image.png"},
            )

            assert count == 1
            assert rewritten == (malformed_prefix + "  ![ok](viking://resources/doc/image.png)")

    def test_confirmed_multiline_title_does_not_expose_nested_candidate(self):
        from openviking.parse.image_rewrite import _rewrite_content

        content = '![outer](image.png "line\n![inner](other.png")'
        assert _rewrite_content(
            content,
            "viking://resources/doc",
            {"image.png", 'other.png"'},
            {
                "image.png": "image.png",
                'other.png"': 'other.png"',
            },
        ) == ('![outer](viking://resources/doc/image.png "line\n![inner](other.png")', 1)

    def test_confirmed_title_precedence_does_not_depend_on_outer_mapping(self):
        from openviking.parse.image_rewrite import _rewrite_content

        content = "![bad](broken 'unterminated) ![ok](foo')"
        assert _rewrite_content(
            content,
            "viking://resources/doc",
            {"image.png"},
            {"foo'": "image.png"},
        ) == (content, 0)

    def test_malformed_title_cannot_borrow_across_blank_line_or_fence(self):
        from openviking.parse.image_rewrite import _rewrite_content

        documents = [
            "![bad](broken 'unterminated\n\n![ok](foo')",
            '![bad](broken "unterminated\n```markdown\n")\n```\n![ok](image.png)',
        ]
        mappings = [
            ({"image.png"}, {"foo'": "image.png"}),
            ({"image.png"}, {"image.png": "image.png"}),
        ]
        expected = [
            "![bad](broken 'unterminated\n\n![ok](viking://resources/doc/image.png)",
            '![bad](broken "unterminated\n```markdown\n")\n```\n'
            "![ok](viking://resources/doc/image.png)",
        ]
        for content, (available, path_mappings), rewritten in zip(
            documents, mappings, expected, strict=True
        ):
            assert _rewrite_content(
                content,
                "viking://resources/doc",
                available,
                path_mappings,
            ) == (rewritten, 1)

    def test_valid_multiline_title_after_malformed_image_is_rewritten_normally(self):
        from openviking.parse.image_rewrite import _rewrite_content

        malformed_prefix = "![bad alt\n"
        content = malformed_prefix + '![outer](image.png "line one\n![literal] line two")'
        rewritten, count = _rewrite_content(
            content,
            "viking://resources/doc",
            {"image.png"},
            {"image.png": "image.png"},
        )

        assert count == 1
        assert rewritten == (
            malformed_prefix
            + '![outer](viking://resources/doc/image.png "line one\n![literal] line two")'
        )

    def test_complete_image_text_inside_a_valid_title_stays_title_text(self):
        from openviking.parse.image_rewrite import _rewrite_content

        content = '![outer](image.png "see ![icon](other.png)")'
        rewritten, count = _rewrite_content(
            content,
            "viking://resources/doc",
            {"image.png", "other.png"},
            {
                "image.png": "image.png",
                "other.png": "other.png",
            },
        )

        assert count == 1
        assert rewritten == ('![outer](viking://resources/doc/image.png "see ![icon](other.png)")')

    def test_image_text_inside_an_unresolved_valid_title_is_not_rewritten(self):
        from openviking.parse.image_rewrite import _rewrite_content

        content = '![outer](missing.png "see ![icon](other.png)")'
        assert _rewrite_content(
            content,
            "viking://resources/doc",
            {"other.png"},
            {"other.png": "other.png"},
        ) == (content, 0)

    def test_incomplete_image_text_inside_a_valid_title_stays_title_text(self):
        from openviking.parse.image_rewrite import _rewrite_content

        content = '![outer](image.png "see ![icon](other.png")'
        rewritten, count = _rewrite_content(
            content,
            "viking://resources/doc",
            {"image.png", 'other.png"'},
            {
                "image.png": "image.png",
                'other.png"': 'other.png"',
            },
        )

        assert count == 1
        assert rewritten == ('![outer](viking://resources/doc/image.png "see ![icon](other.png")')

    def test_quoted_filename_chunk_before_terminal_title_is_rewritten(self):
        from openviking.parse.image_rewrite import _rewrite_content

        content = '![x](photo "draft".png "Caption")'
        rewritten, count = _rewrite_content(
            content,
            "viking://resources/doc",
            {'photo_"draft".png'},
            {'photo "draft".png': 'photo_"draft".png'},
        )

        assert count == 1
        assert rewritten == '![x](viking://resources/doc/photo_%22draft%22.png "Caption")'

    def test_html_image_text_inside_a_markdown_title_is_not_rewritten(self):
        from openviking.parse.image_rewrite import _rewrite_content

        content = "![outer](image.png 'see <img src=\"other.png\">')"
        rewritten, count = _rewrite_content(
            content,
            "viking://resources/doc",
            {"image.png", "other.png"},
            {
                "image.png": "image.png",
                "other.png": "other.png",
            },
        )

        assert count == 1
        assert rewritten == (
            "![outer](viking://resources/doc/image.png 'see <img src=\"other.png\">')"
        )

    def test_html_image_text_inside_a_parenthesized_title_is_not_rewritten(self):
        from openviking.parse.image_rewrite import _rewrite_content

        content = '![outer](image.png (see <img src="other.png">))'
        rewritten, count = _rewrite_content(
            content,
            "viking://resources/doc",
            {"image.png", "other.png"},
            {
                "image.png": "image.png",
                "other.png": "other.png",
            },
        )

        assert count == 1
        assert rewritten == (
            '![outer](viking://resources/doc/image.png (see <img src="other.png">))'
        )

    def test_html_image_text_inside_markdown_alt_is_not_rewritten_separately(self):
        from openviking.parse.image_rewrite import _rewrite_content

        content = '![outer <img src="inner.png">](outer.png)'
        rewritten, count = _rewrite_content(
            content,
            "viking://resources/doc",
            {"outer.png", "inner.png"},
            {
                "outer.png": "outer.png",
                "inner.png": "inner.png",
            },
        )

        assert count == 1
        assert rewritten == ('![outer <img src="inner.png">](viking://resources/doc/outer.png)')

    def test_html_tag_owns_markdown_shaped_text_inside_its_attributes(self):
        from openviking.parse.image_rewrite import _rewrite_content

        content = '<img alt="![inner](inner.png)" src="outer.png">'
        rewritten, count = _rewrite_content(
            content,
            "viking://resources/doc",
            {"outer.png", "inner.png"},
            {
                "outer.png": "outer.png",
                "inner.png": "inner.png",
            },
        )

        assert count == 1
        assert rewritten == (
            '<img alt="![inner](inner.png)" src="viking://resources/doc/outer.png">'
        )

    def test_backticks_inside_an_image_do_not_make_the_opener_code(self):
        from openviking.parse.image_rewrite import _rewrite_content

        content = '![`alt`](image.png "use `code`")'
        rewritten, count = _rewrite_content(
            content,
            "viking://resources/doc",
            {"image.png"},
            {"image.png": "image.png"},
        )

        assert count == 1
        assert rewritten == ('![`alt`](viking://resources/doc/image.png "use `code`")')

    def test_code_span_brackets_inside_alt_text_are_opaque_to_pairing(self):
        from openviking.parse.image_rewrite import _rewrite_content

        content = "![alt `[`](image.png)"
        rewritten, count = _rewrite_content(
            content,
            "viking://resources/doc",
            {"image.png"},
            {"image.png": "image.png"},
        )

        assert count == 1
        assert rewritten == "![alt `[`](viking://resources/doc/image.png)"

    def test_protected_malformed_image_does_not_suppress_a_real_image(self):
        from openviking.parse.image_rewrite import _rewrite_content

        content = "`![code](ignored(` ![ok](image.png))) `"
        rewritten, count = _rewrite_content(
            content,
            "viking://resources/doc",
            {"image.png"},
            {"image.png": "image.png"},
        )

        assert count == 1
        assert rewritten == ("`![code](ignored(` ![ok](viking://resources/doc/image.png))) `")

    def test_escaped_image_marker_requires_an_even_backslash_run(self):
        from openviking.parse.image_rewrite import _rewrite_content

        content = r"\![literal](literal.png) \\![real](image.png)"
        rewritten, count = _rewrite_content(
            content,
            "viking://resources/doc",
            {"literal.png", "image.png"},
            {
                "literal.png": "literal.png",
                "image.png": "image.png",
            },
        )

        assert count == 1
        assert rewritten == (
            r"\![literal](literal.png) \\![real](viking://resources/doc/image.png)"
        )

    def test_escaped_parenthesis_and_apostrophe_destinations_are_rewritten(self):
        from openviking.parse.image_rewrite import _rewrite_content

        content = r"![escaped](foo\)bar.png) ![apostrophe](it's.png)"
        rewritten, count = _rewrite_content(
            content,
            "viking://resources/doc",
            {"escaped.png", "apostrophe.png"},
            {
                r"foo\)bar.png": "escaped.png",
                "it's.png": "apostrophe.png",
            },
        )

        assert count == 2
        assert rewritten == (
            "![escaped](viking://resources/doc/escaped.png) "
            "![apostrophe](viking://resources/doc/apostrophe.png)"
        )

    def test_title_splitter_handles_long_non_title_payload(self):
        from openviking.parse.image_rewrite import _split_markdown_image_target

        cases = {
            'assets/image.png "Double title"': ("assets/image.png", ' "Double title"'),
            "assets/image.png 'Single title'": ("assets/image.png", " 'Single title'"),
            "assets/image.png (Parenthesized title)": (
                "assets/image.png",
                " (Parenthesized title)",
            ),
            r'assets/image.png "Escaped \" quote"': (
                "assets/image.png",
                r' "Escaped \" quote"',
            ),
            r'assets/image.png "unterminated\"': (
                r'assets/image.png "unterminated\"',
                "",
            ),
        }
        for payload, expected in cases.items():
            assert _split_markdown_image_target(payload) == expected

        payload = "assets/" + (" " * 100_000) + "image.png"
        assert _split_markdown_image_target(payload) == (payload, "")

    def test_artifact_query_and_fragment_titles_survive_rewrite(self, tmp_path: Path):
        from openviking.parse.image_rewrite import (
            _rewrite_content,
            build_artifact_image_mappings,
        )

        (tmp_path / "image.png").write_bytes(b"image")
        content = (
            '![query](image.png?rev=1 "Query title")\n'
            "![fragment](image.png#preview 'Fragment title')"
        )
        (tmp_path / "doc.md").write_text(content, encoding="utf-8")

        mappings = build_artifact_image_mappings(tmp_path)["doc.md"]
        assert mappings == {
            "image.png?rev=1": "image.png",
            "image.png#preview": "image.png",
        }
        rewritten, count = _rewrite_content(
            content,
            "viking://resources/doc",
            {"image.png"},
            mappings,
        )

        assert count == 2
        assert '![query](viking://resources/doc/image.png "Query title")' in rewritten
        assert "![fragment](viking://resources/doc/image.png 'Fragment title')" in rewritten

    def test_protected_span_overlap_is_detected(self):
        from openviking.parse.image_rewrite import (
            _iter_unprotected_html_images,
            _protected_ranges,
            _rewrite_content,
            _span_intersects_protected_ranges,
        )

        protected = [(10, 20), (30, 40)]
        assert _span_intersects_protected_ranges(5, 15, protected)
        assert _span_intersects_protected_ranges(15, 25, protected)
        assert not _span_intersects_protected_ranges(5, 10, protected)
        assert not _span_intersects_protected_ranges(20, 30, protected)

        html = '<img alt="example" src="image.png">'
        assert not list(_iter_unprotected_html_images(html, [(5, 15)]))

        content = '![ok](image.png)\n![example](image.png "`code`")'
        ranges = _protected_ranges(content)
        assert all(left[1] < right[0] for left, right in zip(ranges, ranges[1:], strict=False))
        rewritten, count = _rewrite_content(
            content,
            "viking://resources/doc",
            {"image.png"},
            {"image.png": "image.png"},
        )
        assert count == 2
        assert rewritten == (
            "![ok](viking://resources/doc/image.png)\n"
            '![example](viking://resources/doc/image.png "`code`")'
        )

    async def test_nested_mapping_consumed(self):
        from openviking.parse.image_rewrite import rewrite_image_uris

        root = "viking://resources/res"
        fake = FakeVikingFS()
        fake.files = {
            f"{root}/index/index.md": "![p](./assets/logo.png)".encode(),
            f"{root}/index/logo.png": b"img",
            f"{root}/index/.image_mappings.json": (
                '{"index.md": {"./assets/logo.png": "logo.png"}}'.encode()
            ),
        }

        with self._patched(fake):
            stats = await rewrite_image_uris(root, lease_ref=None)

        assert stats == {"files_processed": 1, "references_rewritten": 1}
        assert _decode(fake.files[f"{root}/index/index.md"]) == (f"![p]({root}/index/logo.png)")
        assert f"{root}/index/.image_mappings.json" not in fake.files

    async def test_split_doc_mapping_keys_resolved(self):
        # Keys produced for a split document are paths relative to the doc root
        # holding the mapping (possibly several levels deep).
        from openviking.parse.image_rewrite import rewrite_image_uris

        root = "viking://resources/res"
        fake = FakeVikingFS()
        fake.files = {
            f"{root}/big/标题/章一/部分_1.md": "![p](./assets/d.jpg)".encode(),
            f"{root}/big/标题/章一/d.jpg": b"img",
            f"{root}/big/.image_mappings.json": (
                '{"标题/章一/部分_1.md": {"./assets/d.jpg": "d.jpg"}}'.encode()
            ),
        }

        with self._patched(fake):
            stats = await rewrite_image_uris(root, lease_ref=None)

        assert stats == {"files_processed": 1, "references_rewritten": 1}
        assert _decode(fake.files[f"{root}/big/标题/章一/部分_1.md"]) == (
            f"![p]({root}/big/标题/章一/d.jpg)"
        )
        assert f"{root}/big/.image_mappings.json" not in fake.files

    async def test_root_mapping_still_works(self):
        # Single-file ingest leaves the mapping at the resource root; that layout
        # must keep working unchanged.
        from openviking.parse.image_rewrite import rewrite_image_uris

        root = "viking://resources/doc"
        fake = FakeVikingFS()
        fake.files = {
            f"{root}/doc.md": "![p](./assets/logo.png)".encode(),
            f"{root}/logo.png": b"img",
            f"{root}/.image_mappings.json": (
                '{"doc.md": {"./assets/logo.png": "logo.png"}}'.encode()
            ),
        }

        with self._patched(fake):
            stats = await rewrite_image_uris(root, lease_ref=None)

        assert stats == {"files_processed": 1, "references_rewritten": 1}
        assert _decode(fake.files[f"{root}/doc.md"]) == f"![p]({root}/logo.png)"
        assert f"{root}/.image_mappings.json" not in fake.files

    async def test_merge_temp_carries_sidecar_but_not_other_hidden_files(self):
        # _merge_temp must carry the declared .image_mappings.json sidecar, but
        # keep filtering every other hidden file a parser (or anything else)
        # may have left in its temp tree.
        src = "viking://temp/one"
        dest = "viking://temp/dir/docs"
        fake = FakeVikingFS()
        fake.files = {
            f"{src}/doc/doc.md": b"![p](./a.png)",
            f"{src}/doc/a.png": b"img",
            f"{src}/doc/.image_mappings.json": b'{"doc.md": {"./a.png": "a.png"}}',
            f"{src}/doc/.stray_hidden": b"must not be merged",
        }

        await DirectoryParser._merge_temp(fake, src, dest)

        assert f"{dest}/doc/.image_mappings.json" in fake.files, fake.files
        assert f"{dest}/doc/doc.md" in fake.files
        assert not any(u.endswith(".stray_hidden") for u in fake.files), fake.files

    async def test_flatten_single_output_does_not_overwrite_existing_destination(self):
        fake = FakeVikingFS()
        src = "viking://temp/source"
        wrapper = f"{src}/report"
        dest = "viking://resources/import"
        await fake.mkdir(src)
        await fake.mkdir(wrapper)
        await fake.mkdir(dest)
        await fake.write_file(f"{wrapper}/report.md", b"new")
        await fake.write_file(f"{dest}/report.md", b"existing")

        await DirectoryParser._merge_temp(
            fake,
            src,
            dest,
            flatten_single_output=True,
        )

        assert fake.files[f"{dest}/report.md"] == b"existing"
        assert fake.files[f"{dest}/report/report.md"] == b"new"

    async def test_flatten_single_output_keeps_wrapper_with_mapping_sidecar(self):
        fake = FakeVikingFS()
        src = "viking://temp/source"
        wrapper = f"{src}/report"
        dest = "viking://resources/import"
        await fake.mkdir(src)
        await fake.mkdir(wrapper)
        await fake.mkdir(dest)
        await fake.write_file(f"{wrapper}/report.md", b"body")
        await fake.write_file(
            f"{wrapper}/.image_mappings.json",
            b'{"report.md": {}}',
        )

        await DirectoryParser._merge_temp(
            fake,
            src,
            dest,
            flatten_single_output=True,
        )

        assert fake.files[f"{dest}/report/report.md"] == b"body"
        assert f"{dest}/report/.image_mappings.json" in fake.files

    async def test_sync_path_carries_nested_mappings_to_target(self):
        # Re-ingest of an existing resource goes through SemanticProcessor's
        # temp->target sync, which MOVES the visible files into the target and
        # skips hidden ones: afterwards the temp tree holds ONLY the
        # .image_mappings.json sidecars (the md files are gone). They must
        # still be carried over so the rewrite happens in the target tree.
        import openviking.storage.queuefs.semantic_processor as sp_mod
        from openviking.storage.queuefs.semantic_processor import SemanticProcessor

        root = "viking://temp/sync_src"
        target = "viking://resources/res"
        fake = FakeVikingFS()
        fake.files = {
            # temp tree after sync: visible files moved away, sidecar left behind
            f"{root}/index/.image_mappings.json": (
                '{"index.md": {"./assets/logo.png": "logo.png"}}'.encode()
            ),
            # target tree after sync: visible files only, no hidden sidecar
            f"{target}/index/index.md": "![p](./assets/logo.png)".encode(),
            f"{target}/index/logo.png": b"img",
        }

        processor = SemanticProcessor.__new__(SemanticProcessor)
        with (
            patch.object(sp_mod, "get_viking_fs", return_value=fake),
            patch.object(
                __import__("openviking.parse.image_rewrite", fromlist=["x"]),
                "get_viking_fs",
                return_value=fake,
            ),
        ):
            await processor._rewrite_target_image_uris(root, target)

        assert _decode(fake.files[f"{target}/index/index.md"]) == (f"![p]({target}/index/logo.png)")

    @pytest.mark.parametrize("split_content", [True, False])
    async def test_directory_ingest_images_become_viking_uris(
        self,
        tmp_path: Path,
        split_content: bool,
    ):
        # End to end: directory ingest -> persist -> rewrite. Every md referencing
        # an ingestable image must end up with a viking:// URI.
        from openviking.parse.image_rewrite import rewrite_image_uris

        kb = tmp_path / "kb"
        (kb / "assets").mkdir(parents=True)
        _write_valid_png(kb / "assets" / "logo.png")
        (kb / "index.md").write_text("![logo](./assets/logo.png)", encoding="utf-8")
        (kb / "guide.md").write_text("![logo2](./assets/logo.png)", encoding="utf-8")

        fake = FakeVikingFS()
        with patch.object(BaseParser, "_get_viking_fs", return_value=fake):
            result = await DirectoryParser().parse(
                str(kb),
                split_content=split_content,
            )

            # Simulate finalize_from_temp + persist_temp_tree: the single doc dir
            # under the temp root is mirrored onto the final resource root.
            temp = result.temp_dir_path
            entries = await fake.ls(temp)
            doc_dirs = [e for e in entries if e["isDir"]]
            assert len(doc_dirs) == 1, entries
            root = f"viking://resources/{doc_dirs[0]['name']}"
            src_prefix = doc_dirs[0]["uri"].rstrip("/") + "/"
            for u in list(fake.files):
                if u.startswith(src_prefix):
                    fake.files[f"{root}/{u[len(src_prefix) :]}"] = fake.files[u]

            with self._patched(fake):
                stats = await rewrite_image_uris(root, lease_ref=None)

        assert stats["files_processed"] == 2, stats
        index_md = _decode(fake.files[f"{root}/index/index.md"])
        guide_md = _decode(fake.files[f"{root}/guide/guide.md"])
        assert f"![logo]({root}/index/logo.png)" in index_md, index_md
        assert f"![logo2]({root}/guide/logo.png)" in guide_md, guide_md
        assert not any(
            u.endswith(".image_mappings.json") and u.startswith(root) for u in fake.files
        ), fake.files
