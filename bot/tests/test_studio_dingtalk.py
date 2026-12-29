"""Studio-managed DingTalk: sender scope, session isolation and connection lifecycle."""

import asyncio
import json

import httpx
import pytest
import websockets
from fastapi import HTTPException
from vikingbot.bus.events import OutboundMessage
from vikingbot.bus.queue import MessageBus
from vikingbot.channels import dingtalk
from vikingbot.channels.manager import ChannelManager
from vikingbot.config.schema import Config
from vikingbot.session.manager import SessionManager
from vikingbot.studio.service import StudioService

pytest.importorskip("dingtalk_stream")

GROUP = "cid/a+b=="


class DingTalk:
    """Local stand-in for the DingTalk HTTP API and its Stream socket."""

    def __init__(self):
        self.sockets = []
        self.sent = []
        self.secrets = {"secret"}
        self.connected = asyncio.Event()

    async def serve(self, socket):
        self.sockets.append(socket)
        self.connected.set()
        await socket.wait_closed()

    def respond(self, request):
        body = json.loads(request.content)
        path = request.url.path
        if path.endswith("/accessToken"):
            if body["appSecret"] not in self.secrets:
                return httpx.Response(400, json={"code": "invalidClient"})
            return httpx.Response(200, json={"accessToken": "token", "expireIn": 7200})
        if path.endswith("/connections/open"):
            return httpx.Response(200, json={"endpoint": self.url, "ticket": "t"})
        self.sent.append((path.split("/robot/")[1], body))
        return httpx.Response(200, json={"processQueryKey": "q"})

    async def push(self, message_id, staff="staff-1", text="hello", group=False, mentioned=True):
        data = {
            "msgId": message_id,
            "msgtype": "text",
            "text": {"content": text},
            "senderStaffId": staff,
            "senderNick": "Alice",
            "conversationId": GROUP if group else "cid-direct",
            "conversationType": "2" if group else "1",
            "conversationTitle": "Team",
            "isInAtList": mentioned,
        }
        socket = self.sockets[-1]
        await socket.send(
            json.dumps(
                {
                    "type": "CALLBACK",
                    "headers": {"topic": "/v1.0/im/bot/messages/get", "messageId": message_id},
                    "data": json.dumps(data),
                }
            )
        )
        assert json.loads(await asyncio.wait_for(socket.recv(), 2))["code"] == 200


@pytest.fixture
async def platform(monkeypatch):
    fake = DingTalk()
    client = httpx.AsyncClient
    monkeypatch.setattr(
        httpx,
        "AsyncClient",
        lambda **kw: client(transport=httpx.MockTransport(fake.respond), **kw),
    )
    async with websockets.serve(fake.serve, "127.0.0.1", 0) as server:
        fake.url = f"ws://127.0.0.1:{server.sockets[0].getsockname()[1]}"
        yield fake


@pytest.fixture
async def service(tmp_path):
    result = StudioService(Config(storage_workspace=str(tmp_path)), ChannelManager(MessageBus()))
    yield result
    for channel in result.manager.channels.values():
        await channel.stop()


async def connect(service, allow_from=("staff-1", "staff-2"), account="a"):
    return await service.create(
        account,
        {
            "type": "dingtalk",
            "credentials": {"app_id": "ding", "app_secret": "secret"},
            "settings": {"allow_from": list(allow_from)},
        },
        {"account_id": account, "user_id": "bot-user", "role": "user", "api_key": "private"},
    )


def reply(event, content="answer"):
    return OutboundMessage(session_key=event.session_key, content=content, metadata=event.metadata)


async def test_group_and_direct_messages_are_isolated_and_answered_in_place(
    service, platform, tmp_path
):
    created = await connect(service)
    assert "secret" not in json.dumps(created).replace("app_secret", "")
    assert "private" not in json.dumps(created)
    await asyncio.wait_for(platform.connected.wait(), 2)
    bus = service.manager.bus
    await platform.push("m1", group=True)
    await platform.push("m1", group=True)
    await platform.push("m2", staff="staff-2", group=True)
    await platform.push("m3")
    events = [await bus.consume_inbound() for _ in range(3)]
    assert bus.inbound_size == 0
    assert len({event.session_key.chat_id for event in events}) == 3
    assert len({event.actor_peer_id for event in events}) == 3
    assert {event.openviking_connection["user_id"] for event in events} == {"bot-user"}
    assert all(event.metadata["studio_managed"] for event in events)

    sessions = SessionManager(tmp_path)
    for event in events:
        await sessions.save(sessions.get_or_create(event.session_key))

    channel = service.runtime(service.get("a", created["id"]))
    assert channel.status()["state"] == "connected"
    assert await channel.send(reply(events[0]))
    assert await channel.send(reply(events[2]))
    assert [
        (path, body.get("openConversationId"), body.get("userIds")) for path, body in platform.sent
    ] == [
        ("groupMessages/send", GROUP, None),
        ("oToMessages/batchSend", None, ["staff-1"]),
    ]
    history = service.store.conversations(created["id"])
    assert sorted(row["group_name"] for row in history) == ["", "Team", "Team"]


async def test_sender_scope_is_explicit_and_applies_immediately(service, platform):
    with pytest.raises(HTTPException) as error:
        await connect(service, allow_from=())
    assert error.value.status_code == 400
    created = await connect(service, allow_from=("staff-1",))
    await asyncio.wait_for(platform.connected.wait(), 2)
    bus = service.manager.bus
    await platform.push("m1", staff="staff-2")
    await platform.push("m2", group=True, mentioned=False)
    assert bus.inbound_size == 0
    await platform.push("m3")
    pending = await bus.consume_inbound()

    updated = await service.update(
        "a",
        created["id"],
        {"action": "settings", "revision": 1, "settings": {"allow_from": ["staff-2"]}},
    )
    assert updated["settings"] == {"allow_from": ["staff-2"]}
    # A sender removed during the run must not receive the answer.
    assert not await service.runtime(service.get("a", created["id"])).send(reply(pending))
    assert platform.sent == []

    await service.update(
        "a", created["id"], {"action": "settings", "revision": 2, "settings": {"allow_from": ["*"]}}
    )
    await platform.push("m4", staff="staff-9")
    await platform.push("m5", staff=None)
    assert (await bus.consume_inbound()).sender_id == "staff-9"
    assert bus.inbound_size == 0


async def test_pause_rotation_and_delete_close_the_socket(service, platform):
    created = await connect(service)
    await asyncio.wait_for(platform.connected.wait(), 2)
    first = platform.sockets[-1]
    with pytest.raises(HTTPException) as error:
        await service.update(
            "a",
            created["id"],
            {"action": "credentials", "revision": 1, "credentials": {"app_secret": "wrong"}},
        )
    assert error.value.status_code == 400
    assert service.get("a", created["id"])["app_secret"] == "secret"

    paused = await service.update("a", created["id"], {"action": "pause", "revision": 1})
    assert paused["status"] == {"state": "paused"}
    await asyncio.wait_for(first.wait_closed(), 2)

    platform.connected.clear()
    await service.update("a", created["id"], {"action": "resume", "revision": 2})
    await asyncio.wait_for(platform.connected.wait(), 2)
    second = platform.sockets[-1]

    platform.connected.clear()
    platform.secrets.add("rotated")
    await service.update(
        "a",
        created["id"],
        {"action": "credentials", "revision": 3, "credentials": {"app_secret": "rotated"}},
    )
    await asyncio.wait_for(second.wait_closed(), 2)
    await asyncio.wait_for(platform.connected.wait(), 2)
    third = platform.sockets[-1]
    await platform.push("m1")
    old = await service.manager.bus.consume_inbound()

    await service.update("a", created["id"], {"action": "delete", "revision": 4})
    await asyncio.wait_for(third.wait_closed(), 2)
    assert service.store.history(created["id"]) == []

    recreated = await connect(service, account="b")
    channel = service.runtime(service.get("b", recreated["id"]))
    assert not await channel.send(reply(old))


async def test_failed_connection_reports_an_error_without_secrets(service, platform):
    platform.url = "ws://127.0.0.1:1"
    created = await connect(service)
    for _ in range(100):
        status = service.public(service.get("a", created["id"]))["status"]
        if status["state"] == "error":
            break
        await asyncio.sleep(0.01)
    assert status["state"] == "error"
    assert "ticket" not in status["last_error"]


async def test_unreachable_platform_is_not_reported_as_bad_credentials(monkeypatch):
    from vikingbot.studio.providers.dingtalk import DingTalkProvider

    async def fail(*args):
        raise httpx.ConnectError("offline")

    monkeypatch.setattr(dingtalk, "request_token", fail)
    with pytest.raises(HTTPException) as error:
        await DingTalkProvider().prepare({"app_id": "ding", "app_secret": "secret"})
    assert error.value.status_code == 502
