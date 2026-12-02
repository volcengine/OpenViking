# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Inspect existing entity directories in a separate maintenance pass."""

import json
from collections import defaultdict
from typing import Any

from pydantic import BaseModel, Field, create_model

from openviking.core.namespace import classify_uri
from openviking.core.uri_validation import validate_request_viking_uri
from openviking.server.identity import RequestContext
from openviking.session.memory.dataclass import (
    DeleteId,
    DirectoryOperation,
    MemoryTypeSchema,
    ResolvedOperations,
)
from openviking.session.memory.extraction_output_protocol.prompt_fragments import (
    DIRECTORY_INSPECTION_RULES,
)
from openviking.session.memory.session_extract_context_provider import SessionExtractContextProvider
from openviking.session.memory.tools import list_memory_directory_entries
from openviking_cli.exceptions import InvalidURIError, NotFoundError
from openviking_cli.utils import get_logger

logger = get_logger(__name__)


class EntityDirectoryContextProvider(SessionExtractContextProvider):
    """Maintain existing entity categories and resolve their card collisions."""

    def __init__(self, source: SessionExtractContextProvider, *, archive_uri: str = ""):
        super().__init__(
            messages=[],
            isolation_handler=source._isolation_handler,
            ctx=source._ctx,
            viking_fs=source._viking_fs,
            memory_registry=source._get_registry(),
            source_archive_uri=archive_uri,
            output_language_override=source.get_output_language(),
        )
        self._directory_roots: dict[str, dict[str, Any]] = {}
        self._recalled_directories: set[str] = set()
        self._candidate_listings: dict[str, dict[str, Any]] = {}

    def get_memory_schemas(self, ctx: RequestContext) -> list[MemoryTypeSchema]:
        return [
            schema
            for schema in super().get_memory_schemas(ctx)
            if schema.memory_type == "entities"
            and schema.operation_mode != "add_only"
            and schema.directory
            and "category" in schema.identity_fields(include_peer_id=False)
            and not schema.requires_messages()
        ]

    async def capture_inventory(self) -> bool:
        """Capture existing sibling directory names before this commit writes new cards."""
        user_root = ("user", self._ctx.user.user_id)
        isolation = self._isolation_handler
        for schema in self.get_memory_schemas(self._ctx):
            for uri in isolation.render_schema_directories(schema):
                scope = classify_uri(uri)
                if (
                    scope.parts[:2] != user_root
                    or scope.content_index is None
                    or scope.parts[scope.content_index :] != ("memories", "entities")
                    or (scope.content_index == 4 and not isolation.peer_memory_enabled)
                ):
                    continue
                root = uri.rstrip("/")
                listing = await self._directory_listing(root)
                if sum(entry["isDir"] for entry in listing.get("entries", ())) >= 2:
                    self._directory_roots[root] = listing
        return bool(self._directory_roots)

    def select_recalled_directories(self, recalled_memory_uris: set[str]) -> bool:
        """Select old siblings represented by the ordinary extraction's search hits."""
        parents = set()
        for uri in recalled_memory_uris:
            parent, _, name = uri.rpartition("/")
            if name.endswith(".md") and not name.startswith("."):
                parents.add(parent)
        self._recalled_directories.clear()
        for listing in self._directory_roots.values():
            siblings = {
                entry["uri"]
                for entry in listing["entries"]
                if entry["isDir"] and entry["uri"] in parents
            }
            if len(siblings) >= 2:
                self._recalled_directories.update(siblings)
        return bool(self._recalled_directories)

    async def prefetch(self) -> list[dict[str, Any]]:
        inventory = {}
        for uri, listing in sorted(self._directory_roots.items()):
            directories = [
                entry["name"]
                for entry in listing["entries"]
                if entry["uri"] in self._recalled_directories
            ]
            if directories:
                inventory[uri] = {
                    "memory_type": "entities",
                    "directories": directories,
                    "truncated": listing["truncated"],
                }
        return [
            {
                "role": "user",
                "content": "## Prefetched Memory Directory Inventory\n"
                + json.dumps(inventory, ensure_ascii=False),
            }
        ]

    def instruction(self) -> str:
        return (
            "You maintain existing entity directories. Use the directory inventory to identify "
            "merge candidates. Edit existing cards only to resolve filename collisions in a "
            "selected merge group. Preserve all distinct facts. Keep existing cards' names "
            "and categories unchanged in edits. Do not create new cards. If no directories "
            "need merging, return an empty operation set.\n"
            f"{DIRECTORY_INSPECTION_RULES}\n"
            f"Use {self.get_output_language()} for any text you add to existing cards."
        )

    def get_tools(self) -> list[str]:
        return ["read", "ls"]

    async def _directory_listing(self, uri: str) -> dict[str, Any]:
        try:
            return await list_memory_directory_entries(self.create_tool_context(), uri)
        except (NotFoundError, FileNotFoundError):
            return {"error": "Memory directory no longer exists"}
        except Exception as exc:
            logger.info(
                "memory directory listing failed error_type=%s",
                type(exc).__name__,
                extra={"degraded": True},
            )
            return {"error": "Directory listing unavailable"}

    def _visible_directory_root(self, uri: str) -> str | None:
        if uri in self._recalled_directories:
            return uri.rpartition("/")[0]
        return None

    @staticmethod
    def _listed_cards(listing: dict[str, Any]) -> list[dict[str, Any]]:
        return [
            entry
            for entry in listing.get("entries", ())
            if not entry["isDir"] and entry["name"].endswith(".md")
        ]

    async def execute_tool(self, tool_call) -> Any:
        if tool_call.name not in self.get_tools():
            return {"error": f"Unknown tool: {tool_call.name}"}
        arguments = tool_call.arguments
        if not isinstance(arguments, dict):
            return {"error": "Tool arguments must be an object"}
        try:
            uri = validate_request_viking_uri(arguments.get("uri"), self._ctx)
        except InvalidURIError:
            return {"error": "Invalid entity memory URI"}

        if tool_call.name == "ls":
            uri = uri.rstrip("/")
            if arguments.get("recursive") or self._visible_directory_root(uri) is None:
                return {"error": "List one of the selected directories from the inventory"}
            if uri not in self._candidate_listings:
                listing = await self._directory_listing(uri)
                if "error" in listing:
                    return listing
                self._candidate_listings[uri] = listing
            return self._candidate_listings[uri]

        listing = self._candidate_listings.get(uri.rpartition("/")[0], {})
        if not any(entry["uri"] == uri for entry in self._listed_cards(listing)):
            return {"error": "Read a card listed in one of the selected directories"}
        if arguments.get("offset", 0) != 0 or arguments.get("limit", -1) != -1:
            return {"error": "Read the full card without offset or limit"}
        return await super().execute_tool(tool_call)

    def _resolve_directory_merge(self, operation: DirectoryOperation) -> DirectoryOperation | None:
        try:
            source = validate_request_viking_uri(operation.source_uri, self._ctx).rstrip("/")
            target = validate_request_viking_uri(operation.target_uri, self._ctx).rstrip("/")
        except InvalidURIError:
            return None
        root = self._visible_directory_root(source)
        target_root, _, target_name = target.rpartition("/")
        if (
            not root
            or target_root != root
            or target_name.startswith(".")
            or source.casefold() == target.casefold()
        ):
            return None
        if operation.operation == "rename":
            entries = self._directory_roots[root]["entries"]
            if any(entry["name"].casefold() == target_name.casefold() for entry in entries):
                return None
        elif root != self._visible_directory_root(target):
            return None
        return operation.model_copy(update={"source_uri": source, "target_uri": target})

    def resolve_directory_merges(
        self, operations: list[DirectoryOperation]
    ) -> tuple[list[DirectoryOperation], list[str]]:
        """Return ready plans and candidate directories the model still needs to list."""
        plans: list[DirectoryOperation] = []
        for operation in operations:
            plan = self._resolve_directory_merge(operation)
            if plan is None or any(
                existing.source_uri in {plan.source_uri, plan.target_uri}
                or (
                    existing.target_uri == plan.source_uri
                    and (existing.operation != "merge" or plan.operation != "rename")
                )
                or (
                    existing.target_uri == plan.target_uri
                    and "rename" in {existing.operation, plan.operation}
                )
                for existing in plans
            ):
                continue
            plans.append(plan)

        ready = []
        unlisted = set()
        deferred_targets = set()
        for plan in plans:
            directories = {plan.source_uri}
            if plan.operation == "merge":
                directories.add(plan.target_uri)
            missing = directories - self._candidate_listings.keys()
            if plan.source_uri in deferred_targets or any(
                self._candidate_listings[uri]["truncated"] for uri in directories - missing
            ):
                deferred_targets.add(plan.target_uri)
                continue
            if missing:
                unlisted.update(missing)
                deferred_targets.add(plan.target_uri)
            else:
                ready.append(plan)
        return ready, sorted(unlisted)

    def reversed_collision_replacements(
        self, plans: list[DirectoryOperation], deletes: list[DeleteId]
    ) -> dict[str, str]:
        """Find attempts to delete the existing destination card and keep its duplicate."""
        targets = {
            (plan.source_uri, plan.target_uri) for plan in plans if plan.operation == "merge"
        }
        page_ids = self.get_extract_context().page_id_map
        reversed_pairs = {}
        for deletion in deletes:
            if deletion.delete_page_id is None or deletion.replacement_page_id is None:
                continue
            destination = page_ids.resolve(deletion.delete_page_id)
            duplicate = page_ids.resolve(deletion.replacement_page_id)
            if not destination or not duplicate:
                continue
            source_dir, _, duplicate_name = duplicate.rpartition("/")
            target_dir, _, destination_name = destination.rpartition("/")
            if (
                source_dir,
                target_dir,
            ) in targets and duplicate_name.casefold() == destination_name.casefold():
                reversed_pairs[duplicate] = destination
        return reversed_pairs

    def filter_card_operations(self, operations: ResolvedOperations) -> None:
        """Keep only in-place edits and replacement deletes of read collision cards."""
        directories_by_target = defaultdict(set)
        for plan in operations.directory_merges:
            if plan.operation == "merge":
                directories_by_target[plan.target_uri].update((plan.source_uri, plan.target_uri))

        collisions = {}
        for target, directories in directories_by_target.items():
            cards_by_name = defaultdict(set)
            for directory in directories:
                for entry in self._listed_cards(self._candidate_listings[directory]):
                    cards_by_name[entry["name"].casefold()].add(entry["uri"])
            for name, uris in cards_by_name.items():
                if len(uris) > 1:
                    collisions.update(dict.fromkeys(uris, (target, name)))

        edits = []
        rejected_edits = set()
        for op in operations.upsert_operations:
            card = op.old_memory_file_content
            if card is None or card.uri not in collisions:
                continue
            if op.uris != [card.uri] or any(
                field in op.memory_fields
                and op.memory_fields[field] != card.extra_fields.get(field)
                for field in ("name", "category")
            ):
                rejected_edits.add(card.uri)
            else:
                edits.append(op)

        operations.delete_replacements = {
            source: target
            for source, target in operations.delete_replacements.items()
            if source in collisions
            and collisions[source] == collisions.get(target)
            and source.rpartition("/")[0] != collisions[source][0]
            and source in self.read_file_contents
            and target in self.read_file_contents
            and target not in rejected_edits
        }
        survivors = set(operations.delete_replacements.values())
        operations.upsert_operations = [op for op in edits if op.uris[0] in survivors]
        operations.delete_file_contents = [
            card
            for card in operations.delete_file_contents
            if card.uri in operations.delete_replacements
        ]

    def extend_operations_model(self, operations_model: type[BaseModel]) -> type[BaseModel]:
        extended_model = create_model(
            operations_model.__name__,
            __base__=operations_model,
            directory_merges=(
                list[DirectoryOperation],
                Field(
                    default_factory=list,
                    description="Entity directory merge and rename operations for this extraction.",
                ),
            ),
        )

        def is_empty(operations: Any) -> bool:
            return not operations.directory_merges and operations_model.is_empty(operations)

        extended_model.is_empty = is_empty
        return extended_model
