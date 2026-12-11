# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Run production Lua against an isolated Redis, without a second lease protocol."""

import os
import re
from pathlib import Path
from uuid import uuid4

import pytest

PROTOCOL = (
    Path(__file__).parents[2] / "crates/ragfs/src/plugins/queuefs/cache_protocol.rs"
).read_text()
PREAMBLE = PROTOCOL.split('r#"')[1].split('"#,')[0]


@pytest.fixture
def queue():
    endpoint = os.environ.get("REDIS_URL")
    if not endpoint:
        pytest.skip("isolated REDIS_URL is required")
    from redis import Redis

    redis = Redis.from_url(endpoint)
    namespace = "{receipt-" + uuid4().hex + "}:ov:queue:"
    prefix = namespace + "jobs"
    keys = [
        prefix + ":" + suffix
        for suffix in (
            "meta",
            "pending",
            "processing",
            "message_group",
            "group_active",
            "group_owner",
            "group_inflight",
            "delivery_owner",
            "ready_free",
        )
    ] + [namespace + "names", prefix + ":delivery_receipt"]

    def run(name, *args):
        match = re.search(
            rf'const {name}_SCRIPT: &str = queue_script!\(\s*r#"(.*?)"#\s*\);',
            PROTOCOL,
            re.S,
        )
        assert match, name
        return redis.eval(PREAMBLE + match[1], len(keys), *keys, *args)

    run("CREATE_QUEUE", "jobs", "1")
    try:
        yield redis, namespace, prefix, run
    finally:
        owned_keys = list(redis.scan_iter(match=namespace + "*"))
        if owned_keys:
            redis.delete(*owned_keys)
        redis.close()


@pytest.mark.parametrize("group", ["p", "s:61", "g:61"])
def test_dead_owner_recovery_fences_old_receipt_and_preserves_followers(queue, group):
    redis, namespace, prefix, run = queue
    for name in ("first", "later"):
        assert run("ENQUEUE", "jobs", name, "payload", "1", group) == 1
    old = run("DEQUEUE", prefix + ":msg:", "old-node", "123", "old")
    assert old[0] == b"first"
    assert run("CHECK_DELIVERY", "first", "old-node", "old") == 1
    redis.set(namespace + "instance:old-node:alive", "1")
    assert run("RECOVER_STALE", namespace + "instance:") == 0
    redis.delete(namespace + "instance:old-node:alive")
    assert run("RECOVER_STALE", namespace + "instance:") == 1
    for operation in ("ACK", "RETRY", "CHECK_DELIVERY"):
        assert run(operation, "first", "old-node", "old") == -1
    new = run("DEQUEUE", prefix + ":msg:", "new-node", "456", "new")
    if new[0] == b"later":
        assert run("ACK", "later", "new-node", "new") == 1
        new = run("DEQUEUE", prefix + ":msg:", "new-node", "456", "new-first")
    assert new[0] == b"first"
    for operation in ("ACK", "RETRY", "CHECK_DELIVERY"):
        assert run(operation, "first", "old-node", "old") == -1
        assert run(operation, "first", "old-node", new[2]) == -1
        assert run(operation, "first", "new-node", "") == -1
    assert run("ACK", "first", "new-node", new[2]) == 1
    assert redis.hget(prefix + ":delivery_receipt", "first") is None


def test_retry_on_same_instance_invalidates_original_receipt(queue):
    redis, _, prefix, run = queue
    run("ENQUEUE", "jobs", "stable", "payload", "1", "s:61")
    run("ENQUEUE", "jobs", "follower", "later", "1", "s:61")
    run("DEQUEUE", prefix + ":msg:", "same-node", "123", "first")
    assert run("RETRY", "stable", "same-node", "first") == 1
    new = run("DEQUEUE", prefix + ":msg:", "same-node", "456", "second")
    assert new == [b"stable", b"payload", b"second"]
    for operation in ("ACK", "RETRY", "CHECK_DELIVERY"):
        assert run(operation, "stable", "same-node", "first") == -1
    assert run("DEQUEUE", prefix + ":msg:", "peer", "456", "follower") is None
    assert run("ACK", "stable", "same-node", "second") == 1
    assert run("DEQUEUE", prefix + ":msg:", "peer", "456", "follower")[0] == b"follower"
    assert redis.zcard(prefix + ":processing") == 1


def test_dequeue_without_receipt_does_not_partially_claim(queue):
    from redis.exceptions import ResponseError

    redis, _, prefix, run = queue
    run("ENQUEUE", "jobs", "stable", "payload", "1", "p")
    with pytest.raises(ResponseError, match="requires a delivery receipt"):
        run("DEQUEUE", prefix + ":msg:", "legacy", "123")
    assert redis.zcard(prefix + ":pending") == 1
    assert redis.zcard(prefix + ":processing") == 0


def test_missing_legacy_receipt_waits_for_dead_owner(queue):
    redis, namespace, prefix, run = queue
    run("ENQUEUE", "jobs", "legacy", "payload", "1", "p")
    run("DEQUEUE", prefix + ":msg:", "node", "123", "receipt")
    redis.hdel(prefix + ":delivery_receipt", "legacy")
    heartbeat = namespace + "instance:node:alive"
    redis.set(heartbeat, "1")
    assert run("RECOVER_STALE", namespace + "instance:") == 0
    assert run("ACK", "legacy", "node", "") == -1
    redis.delete(heartbeat)
    assert run("RECOVER_STALE", namespace + "instance:") == 1
    assert run("DEQUEUE", prefix + ":msg:", "survivor", "456", "fresh")[0] == b"legacy"


def test_lost_dequeue_response_recovers_original_message_and_clear_removes_receipts(queue):
    redis, namespace, prefix, run = queue
    run("ENQUEUE", "jobs", "stable", "payload", "1", "p")
    run("DEQUEUE", prefix + ":msg:", "gone", "123", "lost-response")
    assert run("RECOVER_STALE", namespace + "instance:") == 1
    assert run("DEQUEUE", prefix + ":msg:", "survivor", "456", "new") == [
        b"stable",
        b"payload",
        b"new",
    ]
    assert run("CLEAR") == 1
    assert redis.hlen(prefix + ":delivery_receipt") == 0
    assert run("ACK", "stable", "survivor", "new") == -1
