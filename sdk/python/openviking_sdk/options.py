# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: Apache-2.0

from __future__ import annotations

from typing import Any, Dict, List, Literal, Mapping, Optional, TypedDict, Union

ExtraFields = Mapping[str, Any]
TargetURI = Union[str, List[str]]
Level = Union[int, str, List[int]]
TimeField = Literal["updated_at", "created_at"]
ProcessingMode = Literal["semantic_and_vectors", "vectors_only"]


class _ExtraOptions(TypedDict, total=False):
    extra: ExtraFields


class FindOptions(_ExtraOptions, total=False):
    image: Any
    node_limit: int
    score_threshold: float
    filter: Dict[str, Any]
    context_type: Any
    include_provenance: bool
    tags: List[str]
    since: str
    until: str
    time_field: TimeField
    level: Level
    read_content: bool
    telemetry: Any
    events_time_decay_protection: Optional[str]
    search_as_item: bool
    args: Dict[str, Any]


class SearchOptions(FindOptions, total=False):
    search_type: Literal["semantic", "keywords"]


class SearchContextOptions(_ExtraOptions, total=False):
    search_type: Literal["semantic", "keywords"]
    image: Any
    node_limit: int
    score_threshold: float
    filter: Dict[str, Any]
    context_type: Any
    include_provenance: bool
    tags: List[str]
    since: str
    until: str
    time_field: TimeField
    events_time_decay_protection: Optional[str]
    query_expansion: Literal["off", "auto"]
    max_tokens: int
    quotas: Dict[str, int]
    purpose: Literal["chat", "coding"]
    detail: Union[str, Dict[str, str]]
    dedup_turns: int
    exclude_uris: List[str]
    peer_scope: Literal["actor", "all"]
    other_peer_penalty: Union[float, Dict[str, float]]
    rewrite: Union[bool, Literal["auto"]]
    rewrite_max_bullets: int
    telemetry: Any


class AddResourceOptions(_ExtraOptions, total=False):
    as_item: bool
    item_attrs: Dict[str, str]
    acl: Dict[str, Any]
    reason: str
    instruction: str
    create_parent: bool
    strict: bool
    ignore_dirs: str
    include: str
    exclude: str
    directly_upload_media: bool
    preserve_structure: bool
    watch_interval: float
    args: Dict[str, Any]
    telemetry: Any
    processing_mode: ProcessingMode
    add_type: str
    tags: List[str]
    tag_mode: Literal["replace", "append", "clear"]


class _SkillOptions(_ExtraOptions, total=False):
    telemetry: Any
    target_uri: str


class AddSkillOptions(_SkillOptions, total=False):
    as_item: bool


class UpdateSkillOptions(_SkillOptions, total=False):
    source_metadata: Dict[str, Any]


class WriteOptions(_ExtraOptions, total=False):
    expected_timestamp_version: Optional[int]
    use_snapshot: bool
    acl: Dict[str, Any]
    telemetry: Any
    processing_mode: ProcessingMode
    tags: List[str]
    tag_mode: Literal["replace", "append", "clear"]
    resolve_conflicts: bool
    defer_processing: bool


class _BatchWriteOperationOptional(TypedDict, total=False):
    content: str
    content_base64: str
    mode: Literal["replace", "append", "create", "upsert"]
    expected_sha256: str
    expected_timestamp_version: Optional[int]
    if_absent: bool
    resolve_conflicts: bool
    tags: List[str]
    tag_mode: Literal["replace", "append", "clear"]
    acl: Dict[str, Any]


class BatchWriteOperation(_BatchWriteOperationOptional):
    uri: str


class BatchWriteOptions(_ExtraOptions, total=False):
    use_snapshot: bool
    telemetry: Any
    processing_mode: ProcessingMode
    # Return target-state conflicts without overwriting them or blocking compatible writes.
    skip_conflicts: bool
    # Save content without scheduling semantic or vector work.
    defer_processing: bool


class _RequiredMCPToolMount(TypedDict):
    tool_uri: str
    node_uri: str
    title: str


class MCPToolMount(_RequiredMCPToolMount, total=False):
    description: str
    timeout_seconds: int
    arguments: Mapping[str, Any]
    tags: List[str]


class CompileOptions(_ExtraOptions, total=False):
    instruction: str
    args: Dict[str, Any]


class RuleCompileSource(AddResourceOptions, total=False):
    resource_uri: str
    path: str
    temp_file_id: str
    to: str
    parent: str
    wait: bool
    internal_task: bool
    source_name: str
    is_active: bool


class RuleCompileOptions(_ExtraOptions, total=False):
    sources: List[Union[str, RuleCompileSource]]


class RuleSearchOptions(_ExtraOptions, total=False):
    rule_probability_threshold: float


class SetTagsOptions(_ExtraOptions, total=False):
    telemetry: Any


class ReindexOptions(_ExtraOptions, total=False):
    force: bool
    tags: List[str]
    tag_mode: Literal["replace", "append", "clear"]


class ListPage(TypedDict):
    result: List[Any]
    has_more: bool


class TreePage(TypedDict):
    result: List[Dict[str, Any]]
    has_more: bool


class CreateSessionOptions(_ExtraOptions, total=False):
    memory_policy: Dict[str, Any]
    auto_commit_policy: Optional[Dict[str, Any]]
    memory_extraction_config: Dict[str, Any]
    telemetry: Any


class UpdateSessionConfigOptions(_ExtraOptions, total=False):
    auto_commit_policy: Optional[Dict[str, Any]]
    memory_extraction_config: Dict[str, Any]
    telemetry: Any


class _RequiredMessage(TypedDict):
    role: str


class Message(_RequiredMessage, total=False):
    content: str
    parts: List[Any]
    created_at: str
    peer_id: str
    turn_id: str
    message_kind: Literal["user_query", "assistant_step", "tool_transport", "checkpoint"]
    source_message_ids: List[str]
    telemetry: Any


class AddMessageOptions(_ExtraOptions, total=False):
    created_at: str
    peer_id: str
    turn_id: str
    message_kind: Literal["user_query", "assistant_step", "tool_transport", "checkpoint"]
    source_message_ids: List[str]
    telemetry: Any


class BatchAddMessagesOptions(_ExtraOptions, total=False):
    telemetry: Any


class RememberMessage(TypedDict):
    role: Literal["user", "assistant"]
    content: str


class RememberOptions(_ExtraOptions, total=False):
    telemetry: Any


class CommitSessionOptions(_ExtraOptions, total=False):
    enable_working_memory: Optional[bool]
    retention_mode: Literal["turn_budget"]
    keep_recent_turn_count: int
    retained_message_token_budget: int
    min_raw_tail_steps: int
    event_tags: List[str]
    telemetry: Any


class ExperienceTrajectoryOptions(TypedDict, total=False):
    limit: int
    offset: int
    start_date: str
    end_date: str


class ExperienceOutcomeOptions(TypedDict, total=False):
    start_date: str
    end_date: str


class ResolveAssetsOptions(_ExtraOptions, total=False):
    catalog_yaml: str
    manifest_label: str
    catalog_label: str


class AssetGitAuth(TypedDict, total=False):
    username: str
    token: str


class PreflightAssetOptions(_ExtraOptions, total=False):
    branch: str
    commit: str
    auth_config: AssetGitAuth


class SearchContextEntry(TypedDict, total=False):
    uri: str
    category: str
    score: float
    detail: str
    text: str
    origin: str


class SearchContextResult(TypedDict, total=False):
    entries: List[SearchContextEntry]
    rendered: str
    digest: str
    stats: Dict[str, Any]
