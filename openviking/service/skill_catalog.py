# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Publish authorized skill packages through the existing context filesystem."""

import base64
import hashlib
import json
import mimetypes
import re
from typing import TYPE_CHECKING, Any
from urllib.parse import unquote

import yaml

from openviking.core.namespace import canonical_user_root
from openviking.core.skill_loader import SkillLoader
from openviking.core.uri_validation import validate_request_viking_uri
from openviking.retrieve.skill_results import skill_root_uri
from openviking.server.identity import RequestContext
from openviking.service.skill_snapshot import list_skill_files, skill_snapshot_lock
from openviking_cli.exceptions import (
    InvalidArgumentError,
    NotFoundError,
    PermissionDeniedError,
    ResourceExhaustedError,
)

if TYPE_CHECKING:
    from openviking.service.core import OpenVikingService

_INTERNAL_FILES = frozenset({".abstract.md", ".overview.md", ".source.json"})
_MAX_FILES = 512
_MAX_BYTES = 16 * 1024 * 1024
_MAX_NODES = 4096
_PAGE_SIZE = 16


def _frontmatter(data: bytes, root: str) -> dict[str, Any]:
    try:
        header, _ = SkillLoader._split_frontmatter(data.decode("utf-8"))
        value = yaml.safe_load(header or "")
        # The wire frontmatter must be JSON, not YAML dates, sets or non-string keys.
        encoded = json.loads(json.dumps(value, allow_nan=False))
        if value != encoded:
            raise ValueError("YAML keys must be strings")
    except (UnicodeError, yaml.YAMLError, TypeError, ValueError, RecursionError) as exc:
        raise InvalidArgumentError(
            "Skill frontmatter must be a JSON-compatible YAML object"
        ) from exc
    if not isinstance(value, dict):
        raise InvalidArgumentError("Skill frontmatter must be an object")
    name, description = value.get("name"), value.get("description")
    if (
        not isinstance(name, str)
        or not re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*", name)
        or len(name) > 64
        or root.rsplit("/", 1)[-1] != name
        or not isinstance(description, str)
        or not description.strip()
        or len(description) > 1024
    ):
        raise InvalidArgumentError("Skill name, directory and description must follow Agent Skills")
    return value


class SkillCatalog:
    """Serve a caller's private and shared skills without a second index or store."""

    def __init__(self, service: "OpenVikingService", ctx: RequestContext):
        self.service = service
        self.ctx = ctx

    def _resolve(self, uri: str) -> tuple[str, str]:
        # Reject ambiguous paths before the filesystem can normalize them.
        if not isinstance(uri, str) or "://" not in uri:
            raise InvalidArgumentError("Expected a skill resource URI")
        parts = uri.split("://", 1)[1].split("/")
        if any(
            not part
            or unquote(part) in {".", ".."}
            or any(c in unquote(part) for c in "/\\%?#")
            or any(ord(c) < 32 for c in unquote(part))
            for part in parts
        ) or any(ord(c) < 32 for c in uri):
            raise InvalidArgumentError("Skill URI contains an invalid path segment")
        canonical = validate_request_viking_uri(uri, self.ctx)
        if uri != canonical:
            raise InvalidArgumentError("Use a canonical skill URI from find or skills/list")
        root = skill_root_uri(uri)
        if not root or not any(
            root.startswith(prefix + "/")
            for prefix in (f"{canonical_user_root(self.ctx)}/skills", "viking://agent/skills")
        ):
            raise InvalidArgumentError("URI is outside this caller's published skills")
        relative = uri[len(root) :].lstrip("/")
        if any(part in _INTERNAL_FILES for part in relative.split("/")):
            raise InvalidArgumentError("Generated skill metadata is not a published resource")
        return root, relative

    async def _read(self, root: str, relative: str, max_bytes: int = _MAX_BYTES) -> bytes:
        return await self.service.fs.read_file_bytes(
            f"{root}/{relative}", ctx=self.ctx, max_bytes=max_bytes
        )

    async def _files(self, root: str) -> list[str]:
        entries = await list_skill_files(
            self.service,
            self.ctx,
            root,
            node_limit=_MAX_NODES,
            level_limit=None,
            require_complete=True,
        )
        paths = [
            entry["uri"][len(root) + 1 :] for entry in entries if not entry.get("isDir", False)
        ]
        paths = sorted(path for path in paths if not _INTERNAL_FILES.intersection(path.split("/")))
        if len(paths) > _MAX_FILES:
            raise ResourceExhaustedError("Skill publication exceeds 512 files")
        return paths

    async def get(self, uri: str) -> dict[str, Any]:
        """Return the complete frontmatter and byte manifest for one published skill."""
        root, relative = self._resolve(uri)
        if relative != "SKILL.md":
            raise InvalidArgumentError("skills/get requires the skill's root SKILL.md URI")

        async def build():
            definition = await self._read(root, "SKILL.md")
            frontmatter = _frontmatter(definition, root)
            paths = await self._files(root)
            resources, total = [], 0
            for path in paths:
                self._resolve(f"{root}/{path}")
                data = (
                    definition
                    if path == "SKILL.md"
                    else await self._read(root, path, _MAX_BYTES - total)
                )
                total += len(data)
                if total > _MAX_BYTES:
                    raise ResourceExhaustedError("Skill publication exceeds 16 MiB")
                resources.append(
                    {
                        "uri": f"{root}/{path}",
                        "digest": "sha256:" + hashlib.sha256(data).hexdigest(),
                        "size": len(data),
                    }
                )
            if "SKILL.md" not in paths:
                raise NotFoundError(uri, "skill")
            return {"uri": uri, "frontmatter": frontmatter, "resources": resources}

        async with skill_snapshot_lock(self.service, self.ctx, root):
            return await build()

    def _cursor(self, kind: str, target: str, position: list[int]) -> str:
        value = [self.ctx.account_id, self.ctx.user.user_id, kind, target, position]
        return base64.urlsafe_b64encode(json.dumps(value).encode()).decode()

    def _position(self, cursor: str | None, kind: str, target: str) -> list[int]:
        if cursor is None:
            return [0, 0]
        try:
            if not isinstance(cursor, str) or len(cursor) > 4096:
                raise ValueError
            value = json.loads(base64.b64decode(cursor, altchars=b"-_", validate=True))
            position = value[4]
            if (
                value[:4] != [self.ctx.account_id, self.ctx.user.user_id, kind, target]
                or not isinstance(position, list)
                or len(position) != 2
                or any(type(n) is not int or n < 0 for n in position)
                or position[0] > 1
            ):
                raise ValueError
            return position
        except (ValueError, TypeError, IndexError, KeyError, RecursionError) as exc:
            raise InvalidArgumentError("Invalid skill pagination cursor") from exc

    async def list(self, cursor: str | None = None) -> dict[str, Any]:
        """Page through private and shared skills using existing filesystem listing."""
        source, offset = self._position(cursor, "skills", "")
        root = (f"{canonical_user_root(self.ctx)}/skills", "viking://agent/skills")[source]
        try:
            page = await self.service.fs.ls(
                root,
                ctx=self.ctx,
                output="original",
                node_limit=_PAGE_SIZE,
                offset=offset,
            )
        except (NotFoundError, PermissionDeniedError):
            page = None
        skills = []
        for entry in page.entries if page else []:
            if not entry.get("isDir", False):
                continue
            try:
                skills.append(await self.get(entry["uri"] + "/SKILL.md"))
            except (
                InvalidArgumentError,
                NotFoundError,
                PermissionDeniedError,
                ResourceExhaustedError,
            ):
                # Legacy or oversized packages remain available through ordinary OV tools.
                continue
        result: dict[str, Any] = {"skills": skills}
        if page and page.has_more:
            result["nextCursor"] = self._cursor("skills", "", [source, offset + _PAGE_SIZE])
        elif source == 0:
            result["nextCursor"] = self._cursor("skills", "", [1, 0])
        return result

    async def read(self, uri: str) -> dict[str, Any]:
        """Read one published file as exact text or base64 bytes, without secret restoration."""
        root, relative = self._resolve(uri)
        _frontmatter(await self._read(root, "SKILL.md"), root)
        if not relative:
            raise InvalidArgumentError("Use resources/directory/read for a skill directory")
        data = await self._read(root, relative)
        mime = (
            "text/markdown"
            if relative.endswith(".md")
            else (mimetypes.guess_type(relative)[0] or "application/octet-stream")
        )
        content = {"uri": uri, "mimeType": mime}
        try:
            content["text"] = data.decode("utf-8")
        except UnicodeDecodeError:
            content["blob"] = base64.b64encode(data).decode("ascii")
        return {"contents": [content]}

    async def directory(self, uri: str, cursor: str | None = None) -> dict[str, Any]:
        """List a published directory's direct children, excluding generated metadata."""
        root, _ = self._resolve(uri)
        _, offset = self._position(cursor, "directory", uri)
        frontmatter = _frontmatter(await self._read(root, "SKILL.md"), root)
        info = await self.service.fs.stat(uri, ctx=self.ctx, skip_count=True)
        if not info.get("isDir"):
            raise InvalidArgumentError("URI is not a published directory")
        page = await self.service.fs.ls(
            uri,
            ctx=self.ctx,
            output="original",
            show_all_hidden=True,
            node_limit=_PAGE_SIZE,
            offset=offset,
        )
        children, more = page.entries, page.has_more
        resources = []
        for child in children:
            if child["name"] in _INTERNAL_FILES:
                continue
            self._resolve(child["uri"])
            item = {
                "uri": child["uri"],
                "name": child["name"],
                "mimeType": "inode/directory"
                if child["isDir"]
                else (mimetypes.guess_type(child["name"])[0] or "application/octet-stream"),
            }
            if child["uri"] == root + "/SKILL.md":
                item.update(name=frontmatter["name"], description=frontmatter["description"])
            resources.append(item)
        result: dict[str, Any] = {"resources": resources}
        if more:
            result["nextCursor"] = self._cursor("directory", uri, [0, offset + _PAGE_SIZE])
        return result
