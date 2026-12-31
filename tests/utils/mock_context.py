# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

"""Mock context utilities for testing"""

from openviking.server.identity import RequestContext, Role
from openviking_cli.session.user_id import UserIdentifier


def make_test_user(
    account_id: str = "acc1",
    user_id: str = "test_user",
) -> UserIdentifier:
    """Create a test UserIdentifier"""
    return UserIdentifier(account_id, user_id)


def make_test_ctx(
    user: UserIdentifier | None = None,
    role: Role = Role.ROOT,
    account_id: str = "acc1",
    user_id: str = "test_user",
) -> RequestContext:
    """Create a test RequestContext"""
    if user is None:
        user = make_test_user(account_id, user_id)
    return RequestContext(user=user, role=role)


def make_fake_search(*, find=None, find_skills=None, **extra):
    """Build a fake SearchService whose find_scopes dispatches to find/find_skills."""
    from types import SimpleNamespace

    async def ensure_keywords_search_supported(ctx, search_type="keywords"):
        return None

    extra.setdefault("ensure_keywords_search_supported", ensure_keywords_search_supported)
    ns = SimpleNamespace(find=find, find_skills=find_skills, **extra)

    async def find_scopes(query, ctx, scopes, *, image_url=None, search_type="semantic"):
        results = []
        for s in scopes:
            kw = {"ctx": ctx, **{k: v for k, v in s.items() if k != "kind"}}
            try:
                fn = ns.find_skills if s.get("kind") == "find_skills" else ns.find
                if fn is ns.find:
                    kw["image_url"] = image_url
                results.append(await fn(query=query, search_type=search_type, **kw))
            except Exception as exc:
                results.append(exc)
        return results

    ns.find_scopes = find_scopes
    return ns


def patch_context_search(monkeypatch, service, *, find=None, find_skills=None):
    """Patch find_scopes on a real SearchService for context assembler tests."""
    fake = make_fake_search(find=find, find_skills=find_skills)
    monkeypatch.setattr(service.search, "find_scopes", fake.find_scopes)
