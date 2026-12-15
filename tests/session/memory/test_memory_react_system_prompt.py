# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""
Test that provider instruction correctly instructs LLM.
"""

from types import SimpleNamespace

import pytest

from openviking.message import ImagePart, Message, TextPart, ToolPart
from openviking.session.memory.session_extract_context_provider import SessionExtractContextProvider
from openviking.session.memory.vision_message_normalizer import IMAGE_DESCRIPTION_PROMPT


@pytest.fixture(autouse=True)
def _runtime_config(monkeypatch):
    config = SimpleNamespace(
        output_language_override="",
        language_fallback="en",
        memory=SimpleNamespace(
            eager_prefetch=False,
            prefetch_search_topn=5,
            link_enabled=False,
        ),
    )
    monkeypatch.setattr(
        "openviking.session.memory.session_extract_context_provider.get_openviking_config",
        lambda: config,
    )
    monkeypatch.setattr(
        "openviking.session.memory.utils.language.get_openviking_config",
        lambda: config,
    )


class TestProviderInstruction:
    """Test the provider instruction contains correct instructions."""

    def test_instruction_contains_read_before_edit_instructions(self):
        """Test that instruction explicitly tells LLM to read files before editing."""
        # Create provider with mock messages
        mock_messages = []
        provider = SessionExtractContextProvider(messages=mock_messages)

        instruction = provider.instruction()

        # Check for critical instructions
        assert (
            "Before editing ANY existing memory file, you MUST first read its complete content"
            in instruction
        )
        assert (
            "ONLY read URIs that are explicitly listed in ls/search tool results, returned by previous tool calls"
            in instruction
        )

    def test_instruction_includes_extraction_and_maintenance_objective(self):
        provider = SessionExtractContextProvider(messages=[])

        instruction = provider.instruction()

        assert (
            "You are a memory extraction and maintenance agent. Analyze the conversation "
            "together with the pre-fetched existing memories, then produce a single atomic "
            "plan to create, update, delete, or reorganize memories so that the final memory "
            "collection conforms to all enabled memory schemas." in instruction
        )

    def test_instruction_contains_output_language(self):
        """Test that instruction includes the output language setting."""
        mock_messages = []
        provider = SessionExtractContextProvider(messages=mock_messages)

        instruction = provider.instruction()

        # Check that output language instruction is present
        assert "Target Output Language" in instruction
        assert "All memory content MUST be written in" in instruction

    def test_instruction_explains_peer_memory_routing(self):
        provider = SessionExtractContextProvider(messages=[])

        instruction = provider.instruction()

        assert "Peer Memory" in instruction
        assert "Message role is authoritative for newly extracted facts" in instruction
        assert "attribute each fact to the speaker whose" in instruction
        assert "follow each enabled memory type's own schema rules" in instruction
        assert "Do not infer ownership from neighboring messages" in instruction
        assert "Facts already stored in pre-fetched or explicitly read memories" in instruction
        assert "remain valid sources for" in instruction
        assert "maintenance and may be preserved" in instruction
        assert "or moved between enabled memory" in instruction
        assert "types when required by their schemas" in instruction
        assert "same identity under the active memory schema" in instruction
        assert "shared category, or an overlapping topic" in instruction
        assert "If identity is uncertain" in instruction
        assert "compact" in instruction.lower()
        assert "only duplicate wording" in instruction.lower()

    def test_instruction_omits_resource_uri_handling_without_resource_uri(self):
        provider = SessionExtractContextProvider(
            messages=[Message(id="m1", role="user", parts=[TextPart("我喜欢越前龙马。")])]
        )

        instruction = provider.instruction()

        assert "Resource URI Handling" not in instruction
        assert "Affected memory URIs" not in instruction

    def test_instruction_includes_resource_uri_handling_for_user_scoped_resource_uri(self):
        provider = SessionExtractContextProvider(
            messages=[
                Message(
                    id="m1",
                    role="user",
                    parts=[
                        TextPart(
                            "这张图是越前龙马："
                            "viking://user/ryoma/peers/fuji/resources/images/yueqian_jpeg"
                        )
                    ],
                )
            ]
        )

        instruction = provider.instruction()

        assert "Resource URI Handling" in instruction
        assert "viking://user/{user_id}/resources/..." in instruction
        assert "viking://user/{user_id}/peers/{peer_id}/resources/..." in instruction
        assert (
            "system-generated `## Resource Deletion` block's `Affected memory URIs`" in instruction
        )


class TestSessionConversationToolFiltering:
    def test_session_conversation_omits_skill_tool_call(self):
        messages = [
            Message(
                id="m1",
                role="assistant",
                parts=[
                    TextPart("Running a skill."),
                    ToolPart(
                        tool_id="tool_1",
                        tool_name="read",
                        tool_uri="viking://user/default/sessions/test/tools/tool_1",
                        skill_uri="viking://user/skills/create_presentation",
                        tool_input={"file_path": "/skills/ppt/SKILL.md"},
                        tool_output="ok",
                        tool_status="completed",
                        duration_ms=123,
                    ),
                ],
            )
        ]
        provider = SessionExtractContextProvider(messages=messages)

        conversation = provider._assemble_conversation(messages)

        assert "ToolCall:" not in conversation
        assert "create_presentation" not in conversation
        assert "Running a skill." in conversation

    def test_session_conversation_omits_regular_tool_call(self):
        messages = [
            Message(
                id="m1",
                role="assistant",
                parts=[
                    TextPart("Running a tool."),
                    ToolPart(
                        tool_id="tool_1",
                        tool_name="read",
                        tool_uri="viking://user/default/sessions/test/tools/tool_1",
                        tool_input={"file_path": "README.md"},
                        tool_output="ok",
                        tool_status="completed",
                        duration_ms=123,
                    ),
                ],
            )
        ]
        provider = SessionExtractContextProvider(messages=messages)

        conversation = provider._assemble_conversation(messages)

        assert "ToolCall:" not in conversation
        assert "tool_name=read" not in conversation
        assert "Running a tool." in conversation

    @pytest.mark.parametrize(
        "name, inputs",
        [
            ("read", {"file_path": "/workspace/AGENTS.md"}),
            ("Read", {"path": r"C:\workspace\CLAUDE.md"}),
            ("exec_command", {"cmd": "cat AGENTS.md"}),
            ("exec_command", {"command": "cat ./AGENTS.md"}),
        ],
    )
    def test_project_instruction_evidence(self, name, inputs):
        part = ToolPart(
            tool_id="t1",
            tool_name=name,
            tool_input=inputs,
            tool_status="completed",
            tool_output='API_KEY=sk-demo-value\n{"password":"dummy example"}\n'
            "GITHUB_TOKEN=demo-token\nDB_PASSWORD=demo-pass\nOPENAI_API_KEY=demo-key\n"
            "Authorization: Bearer example123\nPROJECT RULE: always use model-B.",
        )
        messages = [Message(id="m1", role="assistant", parts=[part, TextPart("Done.")])]
        provider = SessionExtractContextProvider(messages=messages)
        prompt = provider._build_conversation_message()["content"]
        assert "always use model-B" in prompt and "Done." in prompt
        assert "## Project Instruction Evidence" in provider.instruction()
        assert "[REDACTED]" in prompt and "ToolCall:" not in prompt
        assert not any(
            value in prompt
            for value in (
                "sk-demo-value",
                "dummy example",
                "example123",
                "demo-token",
                "demo-pass",
                "demo-key",
            )
        )
        assert "Source:" not in prompt

    @pytest.mark.parametrize(
        "name, inputs, status",
        [
            ("exec_command", {"cmd": "cat AGENTS.md notes.txt"}, "completed"),
            ("exec_command", {"cmd": "cat AGENTS.md; cat notes.txt"}, "completed"),
            ("exec_command", {"cmd": "cat */AGENTS.md"}, "completed"),
            ("exec_command", {"cmd": "cat AGENTS.md", "file": "notes.txt"}, "completed"),
            ("read", {"path": "*/AGENTS.md"}, "completed"),
            ("read", {"path": ".agents/cache.txt"}, "completed"),
            ("read", {"path": "AGENTS.md", "file": "notes.txt"}, "completed"),
            ("read", {"path": "AGENTS.md"}, "error"),
            ("search", {"path": "AGENTS.md"}, "completed"),
        ],
    )
    def test_excludes_ambiguous_or_incomplete_reads(self, name, inputs, status):
        part = ToolPart(
            tool_id="t1",
            tool_name=name,
            tool_input=inputs,
            tool_status=status,
            tool_output="unrelated content",
        )
        messages = [Message(id="m1", role="assistant", parts=[part])]
        provider = SessionExtractContextProvider(messages=messages)
        assert "unrelated content" not in provider._build_conversation_message()["content"]
        assert "## Project Instruction Evidence" not in provider.instruction()

    @pytest.mark.parametrize(
        "case", ["valid", "wrong_id", "wrong_name", "duplicate", "failed", "reversed", "mixed"]
    )
    def test_split_project_read(self, case):
        # Codex emits a function_call and a separate function_call_output.
        call = ToolPart(
            tool_id="t1",
            tool_name="exec_command",
            tool_status="running",
            tool_input={"cmd": "cat AGENTS.md README.md" if case == "mixed" else "cat AGENTS.md"},
        )
        result = ToolPart(
            tool_id="other" if case == "wrong_id" else "t1",
            tool_name="read" if case == "wrong_name" else "exec_command",
            tool_status="error" if case == "failed" else "completed",
            tool_output="Use model-B.\npassword =\n  dummy-value",
        )
        messages = [
            Message(
                id="a", role="assistant", parts=[call, call] if case == "duplicate" else [call]
            ),
            Message(id="b", role="user", parts=[result]),
        ]
        if case == "reversed":
            messages.reverse()
        prompt = SessionExtractContextProvider(messages=messages)._build_conversation_message()
        assert ("Use model-B." in prompt["content"]) == (case == "valid")
        assert "dummy-value" not in prompt["content"]

    def test_project_instruction_budget_is_shared(self):
        parts = [
            ToolPart(
                tool_id=str(i),
                tool_name="read",
                tool_input={"path": "AGENTS.md"},
                tool_output=str(i) * 3000,
                tool_status="completed",
            )
            for i in range(3)
        ]
        messages = [Message(id="m1", role="assistant", parts=parts)]
        provider = SessionExtractContextProvider(messages=messages)
        assert not provider._build_prefetch_search_query()
        content = provider._build_conversation_message()["content"]
        marker = "[tool evidence truncated]"
        prompt = content[
            content.index("## Project Instruction Evidence") : content.index(marker) + len(marker)
        ]
        assert "0" * 3000 in prompt and "1" * 100 in prompt
        assert "[tool evidence truncated]" in prompt
        assert len(prompt) <= 4000

    def test_agent_provider_conversation_includes_tool_call_evidence(self):
        from openviking.session.memory.agent_trajectory_context_provider import (
            AgentTrajectoryContextProvider,
        )

        messages = [
            Message(
                id="m1",
                role="assistant",
                parts=[
                    TextPart("Checking the reservation."),
                    ToolPart(
                        tool_id="tool_1",
                        tool_name="get_reservation_details",
                        tool_input={"reservation_id": "EHGLP3"},
                        tool_output="available",
                        tool_status="completed",
                    ),
                ],
            )
        ]
        provider = AgentTrajectoryContextProvider(messages=messages)

        conversation = provider._assemble_conversation(messages)

        assert "ToolCall: tool_name=get_reservation_details" in conversation
        assert "input={'reservation_id': 'EHGLP3'}" in conversation
        assert "output=available" in conversation

    def test_assemble_conversation_uses_peer_id_when_present(self):
        messages = [
            Message(
                id="m1",
                role="user",
                parts=[TextPart("My invoice is still missing.")],
                peer_id="web-visitor-alice",
            )
        ]
        provider = SessionExtractContextProvider(messages=messages)

        conversation = provider._assemble_conversation(messages)

        assert "[0][user][web-visitor-alice]" in conversation
        assert "[0][user][default]" not in conversation

    def test_detect_language_only_uses_text_parts(self):
        messages = [
            Message(
                id="m1",
                role="assistant",
                parts=[TextPart("Please keep the memory in English.")],
            ),
            Message(
                id="m2",
                role="assistant",
                parts=[
                    ToolPart(
                        tool_id="tool_1",
                        tool_name="read",
                        tool_uri="viking://user/default/sessions/test/tools/tool_1",
                        tool_input={"file_path": "README.md"},
                        tool_output="这是中文工具输出",
                        tool_status="completed",
                    )
                ],
            ),
        ]

        provider = SessionExtractContextProvider(messages=messages)

        assert provider._detect_language() == "en"

    def test_detect_language_prefers_user_text_over_assistant_text(self):
        messages = [
            Message(
                id="m1",
                role="user",
                parts=[TextPart("请把记忆保持为中文，继续优化。")],
            ),
            Message(
                id="m2",
                role="assistant",
                parts=[TextPart("한국어 응답이 섞였습니다")],
            ),
        ]

        provider = SessionExtractContextProvider(messages=messages)

        assert provider._detect_language() == "zh-CN"

    async def test_prepare_extraction_messages_replaces_image_part_with_vlm_description(self):
        class FakeVisionVLM:
            def __init__(self):
                self.messages = None

            def is_available(self):
                return True

            async def get_vision_completion_async(self, **kwargs):
                self.messages = kwargs.get("messages")
                return "A high level image description."

        messages = [
            Message(
                id="m1",
                role="user",
                parts=[
                    TextPart("Please remember this image."),
                    ImagePart(url="https://example.com/image.png", detail="auto"),
                ],
            )
        ]
        fake_vlm = FakeVisionVLM()
        provider = SessionExtractContextProvider(
            messages=messages,
            vlm_config=fake_vlm,
            output_language_override="zh-CN",
        )

        await provider.prepare_extraction_messages()
        assert provider.get_output_language() == "zh-CN"
        prompt_message = provider._build_conversation_message()

        assert "Please remember this image." in prompt_message["content"]
        assert "A high level image description." in prompt_message["content"]
        assert "https://example.com/image.png" not in prompt_message["content"]
        assert fake_vlm.messages == [
            {
                "role": "user",
                "content": [
                    {
                        "type": "text",
                        "text": IMAGE_DESCRIPTION_PROMPT,
                    },
                    {"type": "text", "text": "Please remember this image."},
                    {
                        "type": "image_url",
                        "image_url": {
                            "url": "https://example.com/image.png",
                            "detail": "auto",
                        },
                    },
                ],
            }
        ]

    async def test_prepare_extraction_messages_skips_image_only_without_description(self):
        messages = [
            Message(
                id="m1",
                role="user",
                parts=[ImagePart(url="https://example.com/private-family-photo.png")],
            )
        ]
        provider = SessionExtractContextProvider(
            messages=messages,
            vlm_config=SimpleNamespace(is_available=lambda: False),
        )

        await provider.prepare_extraction_messages()
        prompt_message = provider._build_conversation_message()

        assert "[Image description]" not in prompt_message["content"]
        assert "https://example.com/private-family-photo.png" not in prompt_message["content"]

    async def test_prepare_extraction_messages_keeps_text_when_image_is_undescribed(self):
        messages = [
            Message(
                id="m1",
                role="user",
                parts=[
                    TextPart("Please remember the surrounding text."),
                    ImagePart(url="https://example.com/private-family-photo.png"),
                ],
            )
        ]
        provider = SessionExtractContextProvider(
            messages=messages,
            vlm_config=SimpleNamespace(is_available=lambda: False),
        )

        await provider.prepare_extraction_messages()
        prompt_message = provider._build_conversation_message()

        assert "Please remember the surrounding text." in prompt_message["content"]
        assert "[Image description]" not in prompt_message["content"]
        assert "https://example.com/private-family-photo.png" not in prompt_message["content"]

    async def test_prepare_extraction_messages_does_not_replace_caller_message_list(self):
        messages = [
            Message(
                id="m1",
                role="user",
                parts=[
                    TextPart("Please remember this image."),
                    ImagePart(url="https://example.com/image.png"),
                ],
            )
        ]
        provider = SessionExtractContextProvider(
            messages=messages,
            vlm_config=SimpleNamespace(is_available=lambda: False),
        )

        await provider.prepare_extraction_messages()

        assert len(messages) == 1
        assert any(isinstance(part, ImagePart) for part in messages[0].parts)
        assert provider.messages is not messages


def test_session_provider_empty_messages_still_uses_environment_fallback(monkeypatch):
    monkeypatch.setenv("TZ", "Asia/Shanghai")
    provider = SessionExtractContextProvider(messages=[])

    assert provider.get_output_language() == "zh-CN"
