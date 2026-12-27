# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""User privacy config storage service."""

import json
import re
import secrets
from contextlib import asynccontextmanager
from dataclasses import replace
from typing import Any, AsyncIterator, Optional

from openviking.core.namespace import canonical_user_root
from openviking.privacy.data_policy import UserDataPolicyService
from openviking.privacy.helpers import (
    canonicalize_values,
    config_root_uri,
    current_uri,
    history_dir_uri,
    meta_uri,
    parse_version_filename,
    version_uri,
)
from openviking.privacy.models import (
    UserPrivacyConfigMeta,
    UserPrivacyConfigVersion,
    UserPrivacyFieldDeleteResult,
)
from openviking.privacy.reference import (
    contains_privacy_reference,
    parse_privacy_field_reference,
)
from openviking.privacy.validation import (
    validate_privacy_field_name,
    validate_privacy_identifier,
    validate_privacy_metadata,
    validate_privacy_values,
)
from openviking.server.identity import RequestContext
from openviking.server.user_config import (
    ResolvedPrivacyConfig,
    read_user_privacy,
    resolve_user_privacy,
)
from openviking.storage.viking_fs import LS_ALL_NODES, VikingFS
from openviking.utils.time_utils import get_current_timestamp
from openviking_cli.exceptions import AlreadyExistsError, InvalidArgumentError, NotFoundError
from openviking_cli.utils import get_logger

logger = get_logger(__name__)

# Values the seal endpoint enrolls automatically live in their own category.
# Only that endpoint writes into it; saving one under a name removes it.
AUTO_CATEGORY = "auto"
AUTO_ENROLL_RULE_LABEL = "ov.rule"
# Categories whose values the seal endpoint replaces; a write to either changes
# the revision. Earlier categories win when both hold a value.
SEALED_CATEGORIES = ("credential", AUTO_CATEGORY)
# Internal state kept beside the user's settings, outside the category namespace.
_CREDENTIAL_REVISION_FILE = "privacy_credential_revision.json"
_ENROLL_LOCK_DIR = "privacy_enroll"


class UserPrivacyConfigService:
    """Manage user-scoped privacy configs with version history."""

    def __init__(self, viking_fs: VikingFS):
        self._viking_fs = viking_fs
        self._data_policies = UserDataPolicyService(viking_fs)

    @property
    def data_policies(self) -> UserDataPolicyService:
        """Owner-scoped GLOBAL and frozen policies with shared TTL and FIFO eviction."""
        return self._data_policies

    def _credential_revision_uri(self, ctx: RequestContext) -> str:
        return f"{self._user_root(ctx)}/settings/{_CREDENTIAL_REVISION_FILE}"

    async def credential_revision(
        self, ctx: RequestContext, owner_lease_ref: Optional[dict[str, Any]] = None
    ) -> str:
        """Return the caller's persisted Credential catalog revision.

        The revision is an opaque random token shared by every worker. A user
        without one (created before revisions were persisted) gets a fresh
        token, so a value is never reused across users or re-created users.
        """
        revision = await self._read_credential_revision(ctx)
        if revision is not None:
            return revision
        async with self._exact_lock(
            ctx, self._credential_revision_uri(ctx), owner_lease_ref=owner_lease_ref
        ) as lease:
            # Another worker may have created it while this one waited.
            revision = await self._read_credential_revision(ctx)
            if revision is not None:
                return revision
            return await self._write_credential_revision(ctx, lease)

    async def _read_credential_revision(self, ctx: RequestContext) -> Optional[str]:
        try:
            content = await self._viking_fs.read_file(self._credential_revision_uri(ctx), ctx=ctx)
            revision = json.loads(content).get("revision")
        except (NotFoundError, FileNotFoundError, ValueError, AttributeError):
            return None
        return revision if isinstance(revision, str) and revision else None

    async def _write_credential_revision(
        self, ctx: RequestContext, lease: Optional[dict[str, Any]]
    ) -> str:
        revision = secrets.token_hex(16)
        await self._viking_fs.write_file(
            self._credential_revision_uri(ctx),
            json.dumps({"revision": revision}),
            ctx=ctx,
            lease_ref=lease,
        )
        return revision

    async def get_settings(self, ctx: RequestContext) -> ResolvedPrivacyConfig:
        """Return the current user's effective privacy settings."""
        from openviking.server.dependencies import get_server_config

        override = await read_user_privacy(self._viking_fs, ctx)
        server_config = get_server_config()
        defaults = server_config.user_config_defaults.privacy if server_config is not None else None
        return resolve_user_privacy(override, defaults)

    async def _bump_credential_revision(self, ctx: RequestContext, category: str) -> None:
        """Publish a new revision after a completed sealed-category write, under its lock."""
        if category in SEALED_CATEGORIES:
            async with self._exact_lock(ctx, self._credential_revision_uri(ctx)) as lease:
                await self._write_credential_revision(ctx, lease)

    def _user_root(self, ctx: RequestContext) -> str:
        return canonical_user_root(ctx)

    def _user_space(self, ctx: RequestContext) -> str:
        return self._user_root(ctx)[len("viking://user/") :]

    def get_config_root(self, ctx: RequestContext, category: str, target_key: str) -> str:
        return config_root_uri(self._user_space(ctx), category, target_key)

    async def exists(self, ctx: RequestContext, category: str, target_key: str) -> bool:
        try:
            # A Skill update may retain an empty directory solely for its
            # lock. Only persisted configuration makes the target readable.
            await self._viking_fs.stat_raw(
                current_uri(self._user_space(ctx), category, target_key),
                ctx=ctx,
            )
            return True
        except (NotFoundError, FileNotFoundError):
            return False

    async def delete(
        self,
        ctx: RequestContext,
        category: str,
        target_key: str,
        *,
        owner_lease_ref: Optional[dict[str, Any]] = None,
        wait_for_lock: bool = True,
    ) -> bool:
        root_uri = self.get_config_root(ctx, category, target_key)
        async with self._config_lock(
            ctx, category, target_key, owner_lease_ref=owner_lease_ref, wait_for_lock=wait_for_lock
        ) as lease:
            # Acquiring a path lock may materialize the target directory. Treat
            # only a persisted current snapshot as an existing privacy target,
            # so repeated deletion is idempotent and an empty lock root is not
            # reported as deleted configuration.
            if not await self.exists(ctx, category, target_key):
                return False
            if owner_lease_ref is not None:
                # An enclosing Skill update still needs this root's lock for
                # rollback. Its final cleanup removes the root if left empty.
                await self._clear_contents(ctx, category, target_key, lease)
            else:
                await self._viking_fs.rm(root_uri, recursive=True, ctx=ctx, lease_ref=lease)
            await self._bump_credential_revision(ctx, category)
            return True

    async def _clear_contents(
        self,
        ctx: RequestContext,
        category: str,
        target_key: str,
        lease_ref: Optional[dict[str, Any]],
    ) -> None:
        """Clear config data under an existing lock, preserving the locked root."""
        root = self.get_config_root(ctx, category, target_key)
        for name in (".meta.json", "current.json", "history"):
            uri = f"{root}/{name}"
            if await self._viking_fs.exists(uri, ctx=ctx):
                await self._viking_fs.rm(
                    uri, recursive=name == "history", ctx=ctx, lease_ref=lease_ref
                )

    async def _ensure_root(
        self,
        ctx: RequestContext,
        category: str,
        target_key: str,
        lease_ref: Optional[dict[str, Any]] = None,
    ) -> None:
        root_uri = self.get_config_root(ctx, category, target_key)
        await self._viking_fs.mkdir(root_uri, exist_ok=True, ctx=ctx, lease_ref=lease_ref)
        await self._viking_fs.mkdir(
            history_dir_uri(self._user_space(ctx), category, target_key),
            exist_ok=True,
            ctx=ctx,
            lease_ref=lease_ref,
        )

    @asynccontextmanager
    async def _config_lock(
        self,
        ctx: RequestContext,
        category: str,
        target_key: str,
        *,
        owner_lease_ref: Optional[dict[str, Any]] = None,
        wait_for_lock: bool = True,
    ) -> AsyncIterator[Optional[dict[str, Any]]]:
        """Keep internal mutations waiting while explicit API calls can fail on contention."""
        async with self._tree_lock(
            ctx,
            self.get_config_root(ctx, category, target_key),
            owner_lease_ref=owner_lease_ref,
            wait_for_lock=wait_for_lock,
        ) as lease:
            yield lease

    @asynccontextmanager
    async def enroll_lock(self, ctx: RequestContext) -> AsyncIterator[Optional[dict[str, Any]]]:
        """Serialize automatic Credential enrollment for one user across workers."""
        async with self._tree_lock(
            ctx, f"{self._user_root(ctx)}/settings/{_ENROLL_LOCK_DIR}"
        ) as lease:
            yield lease

    @asynccontextmanager
    async def _exact_lock(
        self, ctx: RequestContext, uri: str, owner_lease_ref: Optional[dict[str, Any]] = None
    ) -> AsyncIterator[Optional[dict[str, Any]]]:
        """Wait for a short exclusive lock on one file; concurrent writers would otherwise fail.

        A caller that already holds a lease covering ``uri`` passes it as ``owner_lease_ref``
        so the lock is acquired reentrantly instead of waiting for that lease.
        """
        uri_to_path = getattr(self._viking_fs, "_uri_to_path", None)
        agfs = getattr(self._viking_fs, "_async_agfs", None)
        acquire = getattr(agfs, "pathlock_acquire_exact", None)
        release = getattr(agfs, "pathlock_release", None)
        if not callable(uri_to_path) or not callable(acquire) or not callable(release):
            yield None
            return
        lease = await acquire(
            uri_to_path(uri, ctx=ctx), timeout_secs=30.0, owner_lease_ref=owner_lease_ref
        )
        try:
            yield lease
        finally:
            await release(lease)

    @asynccontextmanager
    async def _tree_lock(
        self,
        ctx: RequestContext,
        uri: str,
        *,
        owner_lease_ref: Optional[dict[str, Any]] = None,
        wait_for_lock: bool = True,
    ) -> AsyncIterator[Optional[dict[str, Any]]]:
        uri_to_path = getattr(self._viking_fs, "_uri_to_path", None)
        agfs = getattr(self._viking_fs, "_async_agfs", None)
        acquire = getattr(agfs, "pathlock_acquire_tree", None)
        release = getattr(agfs, "pathlock_release", None)
        if not callable(uri_to_path) or not callable(acquire) or not callable(release):
            yield None
            return
        lease = await acquire(
            uri_to_path(uri, ctx=ctx),
            timeout_secs=30.0 if wait_for_lock else 0.0,
            **({"owner_lease_ref": owner_lease_ref} if owner_lease_ref is not None else {}),
        )
        try:
            yield lease
        finally:
            await release(lease)

    async def get_meta(
        self, ctx: RequestContext, category: str, target_key: str
    ) -> Optional[UserPrivacyConfigMeta]:
        try:
            content = await self._viking_fs.read_file(
                meta_uri(self._user_space(ctx), category, target_key), ctx=ctx
            )
        except (NotFoundError, FileNotFoundError):
            return None
        return UserPrivacyConfigMeta.from_dict(json.loads(content))

    async def _save_meta(
        self,
        ctx: RequestContext,
        category: str,
        target_key: str,
        meta: UserPrivacyConfigMeta,
        lease_ref: Optional[dict[str, Any]] = None,
    ) -> None:
        meta.updated_at = get_current_timestamp()
        await self._viking_fs.write_file(
            meta_uri(self._user_space(ctx), category, target_key),
            json.dumps(meta.to_dict(), ensure_ascii=False),
            ctx=ctx,
            lease_ref=lease_ref,
        )

    async def get_current(
        self, ctx: RequestContext, category: str, target_key: str
    ) -> Optional[UserPrivacyConfigVersion]:
        try:
            content = await self._viking_fs.read_file(
                current_uri(self._user_space(ctx), category, target_key), ctx=ctx
            )
        except (NotFoundError, FileNotFoundError):
            return None
        return UserPrivacyConfigVersion.from_dict(json.loads(content))

    async def get_version(
        self, ctx: RequestContext, category: str, target_key: str, version: int
    ) -> Optional[UserPrivacyConfigVersion]:
        try:
            content = await self._viking_fs.read_file(
                version_uri(self._user_space(ctx), category, target_key, version), ctx=ctx
            )
        except (NotFoundError, FileNotFoundError):
            return None
        return UserPrivacyConfigVersion.from_dict(json.loads(content))

    async def list_categories(self, ctx: RequestContext) -> list[str]:
        uri = f"{self._user_root(ctx)}/privacy"
        try:
            entries = await self._viking_fs.ls(uri, ctx=ctx)
        except (NotFoundError, FileNotFoundError):
            return []
        return sorted(entry["name"] for entry in entries if entry.get("name"))

    async def list_targets(self, ctx: RequestContext, category: str) -> list[str]:
        validate_privacy_identifier(category, "category")
        uri = f"{self._user_root(ctx)}/privacy/{category}"
        try:
            # Every target: the matchers are built from this list, and one left
            # out would stay unreplaced. ``auto`` grows past the default page.
            entries = await self._viking_fs.ls(uri, ctx=ctx, node_limit=LS_ALL_NODES)
        except (NotFoundError, FileNotFoundError):
            return []
        return sorted(entry["name"] for entry in entries if entry.get("name"))

    async def list_versions(self, ctx: RequestContext, category: str, target_key: str) -> list[int]:
        try:
            entries = await self._viking_fs.ls(
                history_dir_uri(self._user_space(ctx), category, target_key),
                ctx=ctx,
                node_limit=LS_ALL_NODES,
            )
        except (NotFoundError, FileNotFoundError):
            return []
        versions = []
        for entry in entries:
            version = parse_version_filename(entry.get("name", ""))
            if version is not None:
                versions.append(version)
        return sorted(versions)

    async def upsert(
        self,
        ctx: RequestContext,
        category: str,
        target_key: str,
        values: dict[str, Any],
        updated_by: str = "",
        change_reason: str = "",
        labels: Optional[dict[str, Any]] = None,
        *,
        owner_lease_ref: Optional[dict[str, Any]] = None,
        preserve_fields: Optional[set[str]] = None,
        wait_for_lock: bool = True,
    ) -> UserPrivacyConfigVersion:
        values, sources = await self._resolve_value_references(ctx, category, target_key, values)
        async with self._config_lock(
            ctx, category, target_key, owner_lease_ref=owner_lease_ref, wait_for_lock=wait_for_lock
        ) as lease:
            current = await self.get_current(ctx, category, target_key)
            if preserve_fields:
                # Resolve retained references under the write lock so a Skill
                # prepared before a credential rotation keeps the latest value.
                retained = (
                    {key: value for key, value in current.values.items() if key in preserve_fields}
                    if current is not None
                    else {}
                )
                values = {**retained, **values}
            result = await self._upsert_locked(
                ctx=ctx,
                category=category,
                target_key=target_key,
                values=values,
                updated_by=updated_by,
                change_reason=change_reason,
                labels=labels,
                lease_ref=lease,
                current=current,
            )
        await self._remove_auto_enrolled_sources(ctx, sources)
        return result

    async def patch_values(
        self,
        ctx: RequestContext,
        category: str,
        target_key: str,
        updates: dict[str, Any],
        updated_by: str = "",
        change_reason: str = "",
        labels: Optional[dict[str, Any]] = None,
        *,
        wait_for_lock: bool = True,
    ) -> UserPrivacyConfigVersion:
        """Atomically update named fields, preserving independent fields with equal values."""
        updates, sources = await self._resolve_value_references(ctx, category, target_key, updates)
        async with self._config_lock(
            ctx, category, target_key, wait_for_lock=wait_for_lock
        ) as lease:
            current = await self.get_current(ctx, category, target_key)
            values = dict(current.values) if current is not None else {}
            values.update(updates)
            result = await self._upsert_locked(
                ctx=ctx,
                category=category,
                target_key=target_key,
                values=values,
                updated_by=updated_by,
                change_reason=change_reason,
                labels=labels,
                lease_ref=lease,
                current=current,
            )
        await self._remove_auto_enrolled_sources(ctx, sources)
        return result

    async def credential_warnings(
        self, ctx: RequestContext, values: dict[str, Any]
    ) -> list[dict[str, str]]:
        """Warn about weak credentials without exposing values."""
        from openviking.privacy.rules import prepare_privacy_extractor

        settings = await self.get_settings(ctx)
        discover = prepare_privacy_extractor(settings=replace(settings, never_mask=[]))
        warnings = []
        for field, value in values.items():
            if not isinstance(value, str):
                continue
            if len(value) >= 6 and re.search(r"[A-Za-z]", value) and re.search(r"[0-9]", value):
                continue
            try:
                matches = discover(value)
            except InvalidArgumentError:
                matches = []
            if len(matches) == 1 and matches[0].start == 0 and matches[0].end == len(value):
                continue
            warnings.append(
                {
                    "code": "weak_credential",
                    "field": field,
                    "reason": "Unrecognized credential format; automatic matching may mask ordinary text",
                }
            )
        return warnings

    async def insert_values(
        self,
        ctx: RequestContext,
        category: str,
        target_key: str,
        updates: dict[str, Any],
        updated_by: str = "",
        change_reason: str = "",
        labels: Optional[dict[str, Any]] = None,
        *,
        owner_lease_ref: Optional[dict[str, Any]] = None,
    ) -> UserPrivacyConfigVersion:
        """Atomically add new fields; labels apply only when creating the target."""
        async with self._config_lock(
            ctx, category, target_key, owner_lease_ref=owner_lease_ref
        ) as lease:
            current = await self.get_current(ctx, category, target_key)
            values = dict(current.values) if current is not None else {}
            if not values.keys().isdisjoint(updates):
                raise AlreadyExistsError(f"{category}/{target_key}", "privacy field")
            values.update(updates)
            return await self._upsert_locked(
                ctx=ctx,
                category=category,
                target_key=target_key,
                values=values,
                updated_by=updated_by,
                change_reason=change_reason,
                labels=labels if current is None else None,
                lease_ref=lease,
                current=current,
            )

    async def _resolve_value_references(
        self,
        ctx: RequestContext,
        category: str,
        target_key: str,
        values: dict[str, Any],
    ) -> tuple[dict[str, Any], list[tuple[str, str]]]:
        """Replace whole-value references to the caller's sealed fields by their values.

        A source may be a ``credential`` or ``auto`` field. Any other
        reference-shaped string is rejected so a reference is never stored as
        a literal secret. Returns the values to persist and the referenced
        ``(category, target_key)`` sources.
        """
        if category == AUTO_CATEGORY:
            raise InvalidArgumentError(
                f"Privacy category {AUTO_CATEGORY!r} is written only by automatic enrollment; "
                "save the value under another category, such as credential",
                details={"field": "category", "reason": "automatic_category"},
            )
        resolved = dict(values)
        sources: list[tuple[str, str]] = []
        for field, value in values.items():
            if not isinstance(value, str):
                continue
            reference = parse_privacy_field_reference(value)
            if reference is None:
                if contains_privacy_reference(value):
                    raise _reference_value_error(
                        field, "a reference must be the complete value, not part of it"
                    )
                continue
            if (
                reference.owner_user_id != ctx.user.user_id
                or reference.category not in SEALED_CATEGORIES
            ):
                raise _reference_value_error(
                    field,
                    "only references to the caller's own credential or auto fields are accepted",
                )
            source = await self.get_current(ctx, reference.category, reference.target_key)
            if source is None or reference.field not in source.values:
                raise _reference_value_error(field, "the referenced field does not exist")
            resolved[field] = source.values[reference.field]
            if (reference.category, reference.target_key) not in sources:
                sources.append((reference.category, reference.target_key))
        return resolved, sources

    async def _remove_auto_enrolled_sources(
        self,
        ctx: RequestContext,
        sources: list[tuple[str, str]],
    ) -> None:
        """Delete ``auto`` targets whose value was just saved elsewhere; keep credentials."""
        for source_category, source in sources:
            if source_category != AUTO_CATEGORY:
                continue
            try:
                await self.delete(ctx, AUTO_CATEGORY, source)
            except Exception as exc:
                # The value is saved under its new name; only log the leftover entry.
                logger.warning(
                    "privacy auto-enrolled source cleanup failed target=%s error=%s",
                    source,
                    type(exc).__name__,
                )

    async def _upsert_locked(
        self,
        *,
        ctx: RequestContext,
        category: str,
        target_key: str,
        values: dict[str, Any],
        updated_by: str,
        change_reason: str,
        labels: Optional[dict[str, Any]],
        lease_ref: Optional[dict[str, Any]],
        current: Optional[UserPrivacyConfigVersion],
    ) -> UserPrivacyConfigVersion:
        """Persist a complete snapshot while the caller holds the target lock."""
        validate_privacy_values(values, category=category)
        validate_privacy_metadata(change_reason=change_reason, labels=labels)
        await self._ensure_root(ctx, category, target_key, lease_ref)
        now = get_current_timestamp()
        meta = await self.get_meta(ctx, category, target_key)

        if current and canonicalize_values(current.values) == canonicalize_values(values):
            if meta is None:
                meta = UserPrivacyConfigMeta(
                    category=category,
                    target_key=target_key,
                    active_version=current.version,
                    latest_version=current.version,
                    created_at=now,
                )
            meta.updated_by = updated_by
            meta.last_accessed_at = now
            if labels is not None:
                meta.labels = dict(labels)
            await self._save_meta(ctx, category, target_key, meta, lease_ref)
            return current

        version_number = 1 if meta is None else meta.latest_version + 1
        version = UserPrivacyConfigVersion(
            version=version_number,
            category=category,
            target_key=target_key,
            values=dict(values),
            created_at=now,
            created_by=updated_by,
            change_reason=change_reason,
        )

        await self._viking_fs.write_file(
            version_uri(self._user_space(ctx), category, target_key, version_number),
            json.dumps(version.to_dict(), ensure_ascii=False),
            ctx=ctx,
            lease_ref=lease_ref,
        )
        await self._viking_fs.write_file(
            current_uri(self._user_space(ctx), category, target_key),
            json.dumps(version.to_dict(), ensure_ascii=False),
            ctx=ctx,
            lease_ref=lease_ref,
        )

        if meta is None:
            meta = UserPrivacyConfigMeta(
                category=category,
                target_key=target_key,
                created_at=now,
            )
        meta.active_version = version_number
        meta.latest_version = version_number
        meta.updated_by = updated_by
        meta.last_accessed_at = now
        if labels is not None:
            meta.labels = dict(labels)
        await self._save_meta(ctx, category, target_key, meta, lease_ref)
        await self._bump_credential_revision(ctx, category)
        return version

    async def activate_version(
        self,
        ctx: RequestContext,
        category: str,
        target_key: str,
        version: int,
        updated_by: str = "",
        *,
        owner_lease_ref: Optional[dict[str, Any]] = None,
        wait_for_lock: bool = True,
    ) -> UserPrivacyConfigVersion:
        async with self._config_lock(
            ctx, category, target_key, owner_lease_ref=owner_lease_ref, wait_for_lock=wait_for_lock
        ) as lease:
            meta = await self.get_meta(ctx, category, target_key)
            snapshot = await self.get_version(ctx, category, target_key, version)
            if meta is None or snapshot is None:
                raise NotFoundError(f"{category}/{target_key}/versions/{version}", "privacy config")

            await self._viking_fs.write_file(
                current_uri(self._user_space(ctx), category, target_key),
                json.dumps(snapshot.to_dict(), ensure_ascii=False),
                ctx=ctx,
                lease_ref=lease,
            )
            meta.active_version = version
            meta.updated_by = updated_by
            meta.last_accessed_at = get_current_timestamp()
            await self._save_meta(ctx, category, target_key, meta, lease)
            await self._bump_credential_revision(ctx, category)
            return snapshot

    async def delete_field(
        self,
        ctx: RequestContext,
        category: str,
        target_key: str,
        field: str,
        updated_by: str = "",
        *,
        wait_for_lock: bool = True,
    ) -> Optional[UserPrivacyFieldDeleteResult]:
        """Remove one field from the active values by publishing a new snapshot.

        Historical snapshots remain intact while the target still has fields.
        Deleting the final field removes the complete target and its history.
        """
        validate_privacy_field_name(field, location="field")
        async with self._config_lock(
            ctx, category, target_key, wait_for_lock=wait_for_lock
        ) as lease:
            meta = await self.get_meta(ctx, category, target_key)
            current = await self.get_current(ctx, category, target_key)
            if meta is None or current is None or field not in current.values:
                return None

            values = dict(current.values)
            values.pop(field)
            if not values:
                await self._viking_fs.rm(
                    self.get_config_root(ctx, category, target_key),
                    recursive=True,
                    ctx=ctx,
                    lease_ref=lease,
                )
                await self._bump_credential_revision(ctx, category)
                return UserPrivacyFieldDeleteResult(
                    category=category,
                    target_key=target_key,
                    field=field,
                    target_deleted=True,
                )

            now = get_current_timestamp()
            version_number = meta.latest_version + 1
            snapshot = UserPrivacyConfigVersion(
                version=version_number,
                category=category,
                target_key=target_key,
                values=values,
                created_at=now,
                created_by=updated_by,
                change_reason=f"delete field: {field}",
            )
            serialized = json.dumps(snapshot.to_dict(), ensure_ascii=False)
            await self._viking_fs.write_file(
                version_uri(self._user_space(ctx), category, target_key, version_number),
                serialized,
                ctx=ctx,
                lease_ref=lease,
            )
            await self._viking_fs.write_file(
                current_uri(self._user_space(ctx), category, target_key),
                serialized,
                ctx=ctx,
                lease_ref=lease,
            )
            meta.active_version = version_number
            meta.latest_version = version_number
            meta.updated_by = updated_by
            meta.last_accessed_at = now
            await self._save_meta(ctx, category, target_key, meta, lease)
            await self._bump_credential_revision(ctx, category)
            return UserPrivacyFieldDeleteResult(
                category=category,
                target_key=target_key,
                field=field,
                target_deleted=False,
                active_version=snapshot.version,
            )


def _reference_value_error(field: str, reason: str) -> InvalidArgumentError:
    return InvalidArgumentError(
        f"Invalid Privacy reference in values.{field}: {reason}.",
        details={"field": f"values.{field}", "reason": reason},
    )
