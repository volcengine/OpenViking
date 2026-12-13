"""Last outbound guard for trajectory analysis requests."""

import getpass
import re
from pathlib import Path


def action_aliases(targets):
    uris = sorted({g["experience_uri"] for t in targets for g in t.injected_actions})
    return {uri: f"experience_{i + 1}" for i, uri in enumerate(uris)}


class TrajectoryPromptModel:
    """Share one outbound filter across extraction, format retries, and local edit repairs."""

    def __init__(self, model, ctx, targets, aliases=None):
        self._model = model
        self._private = {
            s
            for s in (
                ctx.user.user_id,
                ctx.account_id,
                Path.home().name,
                getpass.getuser(),
            )
            if s and s.lower() not in {"default", "root", "admin", "user", "test", "guest"}
        }
        self._aliases = {**action_aliases(targets), **(aliases or {})}

    def __getattr__(self, name):
        return getattr(self._model, name)

    async def get_completion_async(self, **kwargs):
        def clean(value):
            if isinstance(value, dict):
                return {clean(k): clean(v) for k, v in value.items()}
            if isinstance(value, list):
                return [clean(v) for v in value]
            if not isinstance(value, str):
                return value
            for uri, alias in self._aliases.items():
                value = value.replace(uri, alias)
            value = re.sub(
                r'(?:viking|file)://[^\s"\'\\)]+|/(?:Users|home|private|var|tmp|workspace|mnt)/[^\s"\'\\)]+',
                "[private location]",
                value,
                flags=re.I,
            )
            for word in sorted(self._private, key=len, reverse=True):
                value = re.sub(
                    r"(?<![a-z0-9])" + re.escape(word) + r"(?![a-z0-9])",
                    "[private identity]",
                    value,
                    flags=re.I,
                )
            if any(
                marker in value
                for marker in ("_commit_effects_v1", ".case-plan-v1", ".recovered-observation-v1")
            ):
                raise ValueError("Private commit metadata in trajectory model request")
            return value

        return await self._model.get_completion_async(**clean(kwargs))
