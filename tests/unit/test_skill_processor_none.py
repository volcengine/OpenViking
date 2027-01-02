# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Tests for SkillProcessor None data handling.

Verifies that SkillProcessor raises a clear ValueError when
skill data is None, instead of falling through to the generic
'Unsupported data type' error.
"""

import shutil
import zipfile
from unittest.mock import AsyncMock, MagicMock

import pytest
import yaml

from openviking.server.identity import RequestContext, Role
from openviking.utils.skill_processor import SkillProcessor
from openviking_cli.exceptions import InvalidArgumentError, NotFoundError
from openviking_cli.session.user_id import UserIdentifier


class TestParseSkillNoneData:
    """SkillProcessor._parse_skill should reject None with a clear message."""

    def test_parse_skill_normalizes_hyphenated_allowed_tools(self):
        processor = SkillProcessor(vikingdb=None)
        skill_dict, _, _, _ = processor._parse_skill(
            {
                "name": "test-skill",
                "description": "A test skill",
                "allowed-tools": ["Read", "Write"],
                "tags": ["test"],
            }
        )

        assert skill_dict["allowed_tools"] == ["Read", "Write"]
        assert "allowed-tools" not in skill_dict
        assert skill_dict["tags"] == ["test"]

    def test_parse_skill_zip_returns_cleanup_path(self, tmp_path):
        processor = SkillProcessor(vikingdb=None)
        archive = tmp_path / "skill.zip"
        with zipfile.ZipFile(archive, "w") as zipf:
            zipf.writestr(
                "zip-skill/SKILL.md",
                "---\nname: zip-skill\ndescription: Zip skill\n---\n\n# Zip Skill\n",
            )
            zipf.writestr("zip-skill/helper.txt", "helper")

        skill_dict, aux_files, base_path, cleanup_path = processor._parse_skill(archive)

        assert skill_dict["name"] == "zip-skill"
        assert cleanup_path is not None
        assert cleanup_path.exists()
        assert base_path is not None
        assert base_path.exists()
        assert len(aux_files) == 1
        shutil.rmtree(cleanup_path, ignore_errors=True)

    def test_parse_skill_accepts_single_file_with_non_standard_name(self, tmp_path):
        processor = SkillProcessor(vikingdb=None)
        skill_file = tmp_path / "custom-name.md"
        skill_file.write_text(
            "---\nname: custom-name\ndescription: Custom filename skill\n---\n\n# Skill\n",
            encoding="utf-8",
        )

        skill_dict, aux_files, base_path, cleanup_path = processor._parse_skill(skill_file)

        assert skill_dict["name"] == "custom-name"
        assert skill_dict["source_path"].endswith("custom-name.md")
        assert aux_files == []
        assert base_path is None
        assert cleanup_path is None

    def test_parse_skill_prefers_source_path_hint_for_single_file(self, tmp_path):
        processor = SkillProcessor(vikingdb=None)
        uploaded_path = tmp_path / "upload_123.md"
        uploaded_path.write_text(
            "---\nname: hinted-skill\ndescription: Hint source path\n---\n\n# Skill\n",
            encoding="utf-8",
        )

        skill_dict, _, _, _ = processor._parse_skill(
            uploaded_path,
            source_path_hint="hinted-skill.md",
        )

        assert skill_dict["source_path"] == "hinted-skill.md"

    @pytest.mark.parametrize(
        ("skill_dict", "match"),
        [
            ({}, "Skill must have 'name' field"),
            ({"description": "missing name"}, "Skill must have 'name' field"),
            ({"name": ""}, "Skill 'name' must be a non-empty string"),
            ({"name": "   "}, "Skill 'name' must be a non-empty string"),
            ({"name": 123}, "Skill 'name' must be a non-empty string"),
        ],
    )
    def test_validate_skill_dict_requires_name_field(self, skill_dict, match):
        with pytest.raises(InvalidArgumentError, match=match):
            SkillProcessor(vikingdb=None)._validate_skill_dict(skill_dict)

    @pytest.mark.parametrize(
        ("data", "match"),
        [(None, "Skill data cannot be None"), (12345, "Unsupported data type")],
    )
    def test_parse_skill_unsupported_type_still_raises(self, data, match):
        with pytest.raises(ValueError, match=match):
            SkillProcessor(vikingdb=None)._parse_skill(data)


@pytest.mark.asyncio
@pytest.mark.parametrize("options", [{}, {"as_item": True}], ids=["default", "item"])
async def test_process_skill_preserves_hyphenated_allowed_tools_in_meta(options):
    viking_fs = MagicMock()
    viking_fs.exists = AsyncMock(return_value=False)
    viking_fs.read_file_bytes = AsyncMock(side_effect=NotFoundError("history", "file"))
    viking_fs.tree = AsyncMock(return_value=[])
    viking_fs.write_file = AsyncMock()
    viking_fs._ensure_access = AsyncMock()
    viking_fs._get_vector_store.return_value.get_item_roots = AsyncMock(return_value={})
    viking_fs._async_agfs.pathlock_acquire_tree = AsyncMock(return_value={"lease_ref": "test"})
    viking_fs._async_agfs.pathlock_release = AsyncMock()

    processor = SkillProcessor(vikingdb=MagicMock())
    processor._write_skill_content = AsyncMock()
    processor._enqueue_skill_package = AsyncMock()
    result = await processor.process_skill(
        data={
            "name": "dict-skill",
            "argument-hint": "[path]",
            "extra_fields": {"mode": "fast", "allowed-tools": "Bash"},
            "description": "Skill from dict",
            "content": "# Dict Skill",
            "allowed-tools": ["Read"],
            "tags": ["dict"],
        },
        viking_fs=viking_fs,
        ctx=RequestContext(user=UserIdentifier.the_default_user(), role=Role.ROOT),
        allow_local_path_resolution=False,
        **options,
    )
    get_roots = viking_fs._get_vector_store.return_value.get_item_roots
    assert get_roots.await_count == (1 if options else 0)
    assert result["name"] == "dict-skill"
    from openviking.core.skill_loader import SkillLoader

    written = processor._write_skill_content.await_args.kwargs
    written_content = SkillLoader.to_skill_md(written["skill_dict"])
    header = yaml.safe_load(written_content.split("---", 2)[1])
    assert header["allowed-tools"] == "Read" and header["tags"] == ["dict"]
    assert header["argument-hint"] == "[path]" and header["mode"] == "fast"
    assert "argument-hint" not in processor._build_skill_abstract(written["skill_dict"])
    assert written["skill_dict"]["allowed_tools"] == ["Read"]
    assert written["skill_dict"]["tags"] == ["dict"]
    ingest = processor._enqueue_skill_package.await_args.kwargs["ingest_options"]
    if options:
        assert len(ingest.item_root["item_uuids"]) == 1 and ingest.item_root["item_uuids"][0]
    else:
        assert ingest is None
    viking_fs._async_agfs.pathlock_release.assert_not_awaited()
