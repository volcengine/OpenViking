# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Tests for MCP to Skill converter."""

from openviking.core.mcp_converter import is_mcp_format, mcp_to_skill
from openviking.core.skill_loader import SkillLoader, validate_skill_format


class TestMcpToSkill:
    def test_simple_description_produces_valid_skill(self):
        tool = {
            "name": "review_calculator",
            "description": "Perform mathematical calculations",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "expression": {"type": "string", "description": "Expression"}
                },
                "required": ["expression"],
            },
        }
        skill = mcp_to_skill(tool)
        assert skill["name"] == "review-calculator"
        assert validate_skill_format(skill["content"], strict=False)["valid"] is True
        parsed = SkillLoader.parse(skill["content"])
        assert parsed["name"] == "review-calculator"
        assert parsed["description"] == "Perform mathematical calculations"

    def test_colon_and_multiline_description_produces_valid_yaml_frontmatter(self):
        description = "Search docs: returns matching snippets\nSupports regex."
        tool = {
            "name": "search_docs",
            "description": description,
            "inputSchema": {
                "type": "object",
                "properties": {"q": {"type": "string", "description": "Query"}},
                "required": ["q"],
            },
        }
        skill = mcp_to_skill(tool)
        validation = validate_skill_format(skill["content"], strict=False)
        assert validation["valid"] is True, validation["errors"]
        parsed = SkillLoader.parse(skill["content"])
        assert parsed["name"] == "search-docs"
        assert parsed["description"] == description

    def test_yaml_indicator_characters_in_description_roundtrip(self):
        description = "[beta] #1 query: {a: b} | 'quoted' & \"double\""
        tool = {
            "name": "special_chars",
            "description": description,
            "inputSchema": {"type": "object", "properties": {}},
        }
        skill = mcp_to_skill(tool)
        validation = validate_skill_format(skill["content"], strict=False)
        assert validation["valid"] is True, validation["errors"]
        parsed = SkillLoader.parse(skill["content"])
        assert parsed["description"] == description

    def test_is_mcp_format(self):
        assert is_mcp_format({"name": "t", "inputSchema": {}}) is True
        assert is_mcp_format({"name": "t"}) is False
