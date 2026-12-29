"""DingTalk credentials, sender scope and a stoppable Stream connection for Studio."""

import asyncio
import hashlib
import json
import uuid
from dataclasses import replace
from datetime import datetime, timezone
from urllib.parse import quote, quote_plus, unquote

import httpx
from fastapi import HTTPException
from loguru import logger

from vikingbot.bus.events import InboundMessage
from vikingbot.channels import dingtalk
from vikingbot.config.schema import DingTalkChannelConfig, SessionKey

EVERYONE = "*"


def now():
    return datetime.now(timezone.utc).isoformat()


def conversation_id(message):
    """Isolate each sender, also inside a group.

    DingTalk group IDs are base64 and can contain "/", but the session key becomes
    a file name. Quoting is reversible, so replies can recover the original IDs.
    """
    staff = quote(message.sender_staff_id, safe="")
    if message.conversation_type == "2":
        return quote(message.conversation_id, safe="") + "#" + staff
    return staff


class DingTalkProvider:
    type = "dingtalk"

    def runtime_key(self, record):
        return "dingtalk__" + record["app_id"]

    def validate_settings(self, value):
        # Every permitted sender acts as the bound OpenViking user, so the scope
        # must be explicit. "*" opts in to everyone in the organization.
        staff = value.get("allow_from") if isinstance(value, dict) else None
        if (
            not isinstance(staff, list)
            or not staff
            or set(value) != {"allow_from"}
            or not all(isinstance(item, str) and item.strip() for item in staff)
        ):
            raise HTTPException(400, "Specify the allowed DingTalk staff IDs, or * for everyone")
        return {"allow_from": list(dict.fromkeys(item.strip() for item in staff))}

    def apply_settings(self, service, record):
        allowed = record["settings"]["allow_from"]
        runtime = service.runtime(record)
        if runtime:
            runtime.config.allow_from = list(allowed)

    async def prepare(self, body):
        if not dingtalk.DINGTALK_AVAILABLE:
            raise HTTPException(503, "Install dingtalk-stream on the Bot server")
        key = str(body.get("app_id", "")).strip()
        secret = str(body.get("app_secret", "")).strip()
        if not key or not secret or len(secret) > 4096:
            raise HTTPException(400, "AppKey and AppSecret are required")
        try:
            async with httpx.AsyncClient(timeout=15) as http:
                result = await dingtalk.request_token(http, key, secret)
        except httpx.HTTPStatusError as exc:
            if exc.response.status_code >= 500:
                raise HTTPException(502, "DingTalk is unavailable; retry later") from exc
            raise HTTPException(400, "DingTalk rejected the application credentials") from exc
        except (httpx.HTTPError, ValueError) as exc:
            raise HTTPException(502, "Cannot reach DingTalk; retry later") from exc
        if not isinstance(result, dict) or not result.get("accessToken"):
            raise HTTPException(400, "DingTalk rejected the application credentials")
        return {"app_id": key, "app_secret": secret, "bot_name": f"DingTalk · {key}"}

    async def credentials(self, record, body):
        fields = await self.prepare(
            {
                "app_id": record["app_id"],
                "app_secret": body.get("app_secret") or record["app_secret"],
            }
        )
        return {**record, **fields}

    def public_fields(self, record):
        return {"app_id": record["app_id"], "settings": record["settings"]}

    def onboarding(self, record, runtime, body):
        raise HTTPException(400, "Unknown action")

    def install(self, service, record, *, openviking_connection):
        config = DingTalkChannelConfig(
            client_id=record["app_id"],
            client_secret=record["app_secret"],
            allow_from=list(record["settings"]["allow_from"]),
            memory_peer=[],
            memory_user=[],
        )
        channel = StudioDingTalkChannel(
            config,
            service.manager.bus,
            connection_id=record["id"],
            openviking_connection=openviking_connection,
            store=service.store,
            workspace_path=service.config.workspace_path,
        )
        service.manager.add_channel(channel)
        return channel


class StudioDingTalkChannel(dingtalk.DingTalkChannel):
    def __init__(self, config, bus, *, connection_id, openviking_connection, store, **kwargs):
        super().__init__(config, bus, **kwargs)
        self.connection_id = connection_id
        self.openviking_connection = openviking_connection
        self.store = store
        self._session_prefix = f"studio:{connection_id}:"
        self._runner = None
        self.state = "connecting"
        self.last_received = None
        self.last_sent = None
        self.last_error = None

    def status(self):
        return {
            "state": self.state,
            "last_received": self.last_received,
            "last_sent": self.last_sent,
            "last_error": self.last_error,
        }

    def permits(self, staff):
        # Guests have no staff ID, so "*" never extends past the organization.
        allowed = self.config.allow_from
        return bool(staff) and (EVERYONE in allowed or staff in allowed)

    async def start(self):
        """Own the connection loop; use the SDK only for its wire protocol.

        The SDK's start() catches cancellation and reconnects, so a paused or
        deleted connection would keep receiving messages.
        """
        import websockets

        self._runner = asyncio.current_task()
        self._running = True
        client = dingtalk.DingTalkStreamClient(
            dingtalk.Credential(self.config.client_id, self.config.client_secret)
        )
        topic = dingtalk.ChatbotMessage.TOPIC
        client.register_callback_handler(topic, StudioHandler(self))
        client.pre_start()
        async with httpx.AsyncClient(timeout=15) as http:
            self._http = http
            while self._running:
                delay = 1
                try:
                    response = await http.post(
                        client.OPEN_CONNECTION_API,
                        json={
                            "clientId": self.config.client_id,
                            "clientSecret": self.config.client_secret,
                            "subscriptions": [{"type": "CALLBACK", "topic": topic}],
                        },
                    )
                    response.raise_for_status()
                    data = response.json()
                    url = f"{data['endpoint']}?ticket={quote_plus(data['ticket'])}"
                    async with websockets.connect(url) as socket:
                        client.websocket = socket
                        self.state = "connected"
                        self.last_error = None
                        async for frame in socket:
                            result = await client.route_message(json.loads(frame))
                            if result == client.TAG_DISCONNECT:
                                break
                    self.state = "connecting"
                except Exception as exc:
                    # Type only: the message can contain the endpoint and its ticket.
                    self.state = "error"
                    self.last_error = type(exc).__name__
                    delay = 5
                await asyncio.sleep(delay)

    async def stop(self):
        self._running = False
        self.state = "paused"
        if self._runner:
            self._runner.cancel()
            await asyncio.gather(self._runner, return_exceptions=True)
            self._runner = None

    async def receive(self, message):
        staff = message.sender_staff_id
        text = (message.text.content or "").strip() if message.text else ""
        group = message.conversation_type == "2"
        if not self._running or not text or not message.message_id or not self.permits(staff):
            return
        if group and not (message.is_in_at_list and message.conversation_id):
            return
        self.last_received = now()
        conversation = conversation_id(message)
        chat_type = "group" if group else "p2p"
        group_name = (message.conversation_title or "") if group else ""
        inserted = self.store.append(
            self.connection_id,
            conversation,
            message.message_id,
            {
                "role": "user",
                "content": text,
                "sender": message.sender_nick or "",
                "sender_id": staff,
                "time": self.last_received,
                "status": "received",
                "chat_type": chat_type,
                "title": group_name,
                "group_name": group_name,
            },
        )
        if not inserted:
            return
        peer = "dingtalk-" + hashlib.sha256(conversation.encode()).hexdigest()[:24]
        await self.bus.publish_inbound(
            InboundMessage(
                sender_id=staff,
                sender_name=message.sender_nick,
                content=text,
                session_key=SessionKey(
                    type=self.name,
                    channel_id=self.channel_id,
                    chat_id=self._session_prefix + conversation,
                ),
                actor_peer_id=peer,
                metadata={"studio_managed": True, "chat_type": chat_type},
                openviking_connection=self.openviking_connection,
            )
        )

    async def send(self, msg):
        chat_id = msg.session_key.chat_id
        # A replaced connection must never deliver an old in-flight response.
        if (
            not self._running
            or not msg.is_normal_message
            or not msg.content
            or not chat_id.startswith(self._session_prefix)
        ):
            return False
        conversation = chat_id.removeprefix(self._session_prefix)
        group, _, staff = conversation.rpartition("#")
        staff = unquote(staff)
        if not self.permits(staff):
            return False
        if group:
            accepted = await self._deliver(
                "groupMessages/send",
                {"openConversationId": unquote(group)},
                msg.content,
                title="VikingBot",
            )
        else:
            key = msg.session_key.model_copy(update={"chat_id": staff})
            accepted = await super().send(replace(msg, session_key=key))
        if accepted:
            self.last_sent = now()
        self.store.append(
            self.connection_id,
            conversation,
            msg.response_id or str(uuid.uuid4()),
            {
                "role": "assistant",
                "content": msg.content,
                "sender": "VikingBot",
                "time": now(),
                "status": "sent" if accepted else "send_failed",
            },
        )
        return accepted


class StudioHandler(dingtalk.CallbackHandler):
    def __init__(self, channel):
        super().__init__()
        self.channel = channel

    async def process(self, message):
        try:
            await self.channel.receive(dingtalk.ChatbotMessage.from_dict(message.data))
        except Exception as exc:
            # Acknowledge it anyway; otherwise DingTalk redelivers a bad message forever.
            logger.error(f"DingTalk message could not be processed: {type(exc).__name__}")
        return dingtalk.AckMessage.STATUS_OK, "OK"
