#!/usr/bin/env python3
"""Choose the experiences shown to the agent before a SpreadsheetBench rollout.

To try another recall scheme, change ``recall_experiences``: whatever pages it returns
are pushed in front of the task prompt.
"""

from __future__ import annotations

import posixpath
import re
from dataclasses import dataclass
from typing import Any

from openviking.server.config import load_server_config
from openviking.server.identity import AuthMode
from openviking.session.memory.utils.link_renderer import LinkRenderer
from openviking.session.train import Case, ExperienceSet
from openviking_cli.client.http import AsyncHTTPClient
from openviking_cli.exceptions import NotFoundError

EXPERIENCE_LIMIT = 10
REMINDER_HEADER = "[Experience Reminder]\n## Relevant Agent Experience\n\n"
SEPARATOR = "\n\n---\n\n"
_MEMORY_FIELDS_MARK = "<!-- MEMORY_FIELDS"


@dataclass(frozen=True, slots=True)
class RecalledExperience:
    uri: str
    content: str


async def recall_experiences(
    case: Case,
    *,
    query: str,
    policy_set: ExperienceSet,
    config_path: str | None,
) -> list[RecalledExperience]:
    """Return the experiences for one case.

    Train tasks read the experiences linked from their own case memory (exact
    ``task_signature``, as tau2 does). Test tasks have no case memory, so they use semantic
    search over the experience library.

    Errors are raised rather than treated as "no experience", so an unavailable OpenViking
    server cannot silently turn a memory run into a baseline run.
    """
    client = _openviking_client(policy_set, config_path)
    await client.initialize()
    try:
        if case.input["split"] == "train":
            uris = await _linked_experience_uris(client, case, policy_set.root_uri)
        else:
            uris = await _search_experience_uris(client, query, policy_set.root_uri)
        experiences = []
        for uri in uris[:EXPERIENCE_LIMIT]:
            content = (await client.read(uri)).split(_MEMORY_FIELDS_MARK)[0].strip()
            if content:
                experiences.append(RecalledExperience(uri=uri, content=content))
        return experiences
    finally:
        await client.close()


def render_reminder(experiences: list[RecalledExperience]) -> str:
    if not experiences:
        return ""
    return REMINDER_HEADER + SEPARATOR.join(item.content for item in experiences)


def _openviking_client(policy_set: ExperienceSet, config_path: str | None) -> AsyncHTTPClient:
    # Same server and identity as the trainer that commits the rollouts.
    metadata = policy_set.metadata
    trusted = load_server_config(config_path).get_effective_auth_mode() == AuthMode.TRUSTED
    return AsyncHTTPClient(
        url=metadata["openviking_url"],
        api_key=metadata.get("openviking_api_key"),
        account=metadata.get("openviking_account") if trusted else None,
        user=metadata.get("openviking_user") if trusted else None,
        profile_enabled=False,
    )


async def _linked_experience_uris(client: Any, case: Case, experiences_uri: str) -> list[str]:
    case_name = case.input.get("original_case_name") or case.name
    case_uri = f"{experiences_uri.rstrip('/').rsplit('/', 1)[0]}/cases/{case_name}.md"
    try:
        content = await client.read(case_uri)
    except NotFoundError:
        return []
    signature = f"spreadsheetbench:{case.input['split']}:{case.input['task_id']}"
    if _section(content, "Task Signature") != signature:
        return []
    case_dir = case_uri.removeprefix("viking://").rsplit("/", 1)[0]
    uris = []
    for link in LinkRenderer.iter_markdown_links(_section(content, "Linked Experiences")):
        target = LinkRenderer.normalize_markdown_target(link.target)
        uri = (
            target if "://" in target else f"viking://{posixpath.normpath(f'{case_dir}/{target}')}"
        )
        if "/memories/experiences/" in uri and uri not in uris:
            uris.append(uri)
    return uris


async def _search_experience_uris(client: Any, query: str, experiences_uri: str) -> list[str]:
    # Commits index their experiences asynchronously; search only once that is done.
    await client.wait_processed()
    try:
        result = await client.find(query=query, target_uri=experiences_uri, limit=EXPERIENCE_LIMIT)
    except NotFoundError:
        return []
    uris = []
    for memory in result.get("memories", []):
        uri = memory["uri"]
        name = uri.rsplit("/", 1)[-1]
        if name.endswith(".md") and not name.startswith(".") and uri not in uris:
            uris.append(uri)
    return uris


def _section(content: str, heading: str) -> str:
    match = re.search(rf"(?ims)^##\s+{re.escape(heading)}\s*\n(.*?)(?=^##\s+|^<!-- |\Z)", content)
    return match.group(1).strip() if match else ""
