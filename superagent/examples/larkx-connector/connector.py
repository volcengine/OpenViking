# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""External connector that answers in Feishu as the signed-in person, through LarkAgentX.

connector.py STATE_DIR         speak connector protocol 0.2 on stdio (started by the daemon)
connector.py STATE_DIR login   sign in by QR code
"""
import asyncio
import json
import os
import sys
import threading
import time
from pathlib import Path

NAME = "larkx"
PREFIX = "/agent"
MAX_CHARS = 4000
OUT, OUT_LOCK = sys.stdout, threading.Lock()


def write(message):
    with OUT_LOCK:
        OUT.write(json.dumps({"protocol_version": "0.2", **message}, ensure_ascii=False) + "\n")
        OUT.flush()


def load_larkx(state):
    os.umask(0o077)  # LarkAgentX writes the session to STATE_DIR/credentials.json
    os.environ["LARKX_HOME"] = str(state)
    sys.path[:0] = [str(state / "LarkAgentX"), str(state / "deps")]
    import larkx
    from loguru import logger
    logger.remove()  # its log carries message text
    return larkx


def mentions_user(msg, user_id):
    """A real @ of user_id. The push's own at-me flag is also set by @all."""
    from larkx.proto.proto_pb2 import AtProperty
    rich = (msg.get("content_data") or {}).get("richText") or {}
    for element in ((rich.get("elements") or {}).get("dictionary") or {}).values():
        if element.get("tag") == 5 and element.get("property"):
            at = AtProperty()
            at.ParseFromString(element["property"])
            if at.userId == user_id:
                return True
    return False


class Connector:
    def __init__(self, client):
        self.client = client
        self.me = str(client.auth.user_id)
        self.routes = {}  # messages the person called the agent from: id -> (chat, topic root)

    def request_text(self, msg):
        """The request in the person's own message, or None. Nobody else can start the agent here."""
        if str(msg.get("from_id")) != self.me or msg.get("msg_type_name") not in ("TEXT", "POST"):
            return None
        text = (msg.get("content") or "").strip()
        if text.split(maxsplit=1)[:1] == [PREFIX]:
            return text[len(PREFIX):].strip() or "(no text)"
        return text if mentions_user(msg, self.me) else None

    async def on_message(self, msg):
        text = self.request_text(msg)
        if text is None:
            return
        mid, chat, root = str(msg["msg_id"]), str(msg["chat_id"]), str(msg.get("anchor") or "")
        if root and str(msg.get("root_id") or "0") != "0":
            root = str(msg["root_id"])  # a topic's anchor can be its thread id; a reply names the root message
        self.routes[mid] = (chat, root)
        at = int(msg.get("create_time") or time.time())
        write({
            "type": "EVENT", "connector": NAME, "instance": NAME, "id": f"message:{mid}", "kind": "message.created",
            "occurred_at": at if at > 10**12 else at * 1000,
            "subject": {"type": "conversation", "id": chat},
            "actor": {"type": "user", "id": self.me},
            "content": {"text": text},
            # Always a group: a direct chat here is the person's chat with someone else, never a private one with the agent.
            "conversation": {"id": chat, "type": "group", "thread_id": root or None},
            "message": {"id": mid, "type": "text", "mentions": [{"id": self.me}]},
            "reply_route": {"action": "message.reply", "input": {"message_id": mid}},
        })

    def reply(self, args):
        route = self.routes.get(args["message_id"])
        if route is None:
            raise ValueError("only a message the signed-in person called the agent from can be answered")
        chat, root = route
        text = args["content"]["text"]
        if text.split(maxsplit=1)[:1] == [PREFIX]:
            raise ValueError(f"a reply must not start with {PREFIX}")
        sent = self.client.send_msg(text, chat, root_id=root or (args["message_id"] if args.get("reply_in_thread") else None))
        if not sent or str(sent).startswith("-"):
            raise RuntimeError("Feishu did not confirm the message")
        return {"message_id": str(sent), "chat_id": chat}

    @staticmethod
    def _visible(raw, chat):
        # A topic id must never grant access to a different chat.
        return (str(raw.get("chatId") or raw.get("channelId") or "") == chat
                and str(raw.get("channelId") or chat) == chat
                and raw.get("isVisible") is not False and raw.get("isVisibleV2") is not False
                and not raw.get("isNoTraceRemoved"))

    @staticmethod
    def _decode(raw, root):
        from larkx.proto import decoders
        typ = decoders.enum_to_int(raw.get("type"))
        text, data = decoders.decode_message_content(typ, raw.get("content", b""))
        return {"msg_id": str(raw["id"]), "from_id": str(raw.get("fromId") or ""),
                "msg_type_name": decoders.MSG_TYPE_NAMES.get(typ, str(typ)),
                "content": text, "content_data": data, "thread_id": root}

    @staticmethod
    def _text(msg):
        # The old rich-text decoder iterates a protobuf map in arbitrary
        # order. Prefer the rendered text and preserve labelled hyperlinks.
        if msg["msg_type_name"] not in ("TEXT", "POST"):
            return msg["content"]
        data = msg.get("content_data") or {}
        rich = data.get("richText") or {}
        inner = (rich.get("innerText") or "").strip()
        text = "\n".join(s for s in (data.get("title"), inner) if s) if inner else msg["content"]
        anchors = rich.get("anchorIds") or []
        if anchors:
            from google.protobuf.message import DecodeError
            from larkx.proto.gateway import resolve_type
            anchor_type = resolve_type("entities.RichTextElement.AnchorProperty")
            elements = (rich.get("elements") or {}).get("dictionary") or {}
            for key in anchors[:32]:
                try:
                    link = anchor_type.FromString(elements[key]["property"]).href
                except (KeyError, TypeError, ValueError, DecodeError):
                    continue
                if (link.startswith(("https://", "http://")) and len(link) <= 2048
                        and not any(c.isspace() for c in link)):
                    if link not in text:
                        text += "\n" + link
                    elif inner:
                        # A paragraph break after a URL can disappear in innerText.
                        prefix, _, suffix = text.partition(link)
                        if suffix and ord(suffix[0]) >= 0x3000:
                            text = prefix + link + "\n" + suffix
        return text

    def _page(self, chat, rows):
        names = {}
        messages = []
        for m in rows:
            uid = str(m["from_id"])
            if uid not in names:
                names[uid] = self.client.get_user_name(uid, chat) or uid
            row = {"message_id": str(m["msg_id"]), "chat_id": chat,
                   "msg_type": m["msg_type_name"].lower(),
                   "sender": {"id": uid, "name": names[uid]}, "content": self._text(m)}
            if m.get("thread_id"):
                row["thread_id"] = m["thread_id"]
            messages.append(row)
        return {"has_more": False, "messages": messages}

    def _roots(self, chat, roots):
        result = self.client.api("messages.PullMessagesByIdsRequest", {"messageIds": roots}) or {}
        return {str(m["id"]): m for m in (result.get("messages") or {}).values()
                if str(m.get("id")) in roots and self._visible(m, chat)
                and str(m.get("rootId") or "0") in ("0", str(m["id"]))}

    def thread_history(self, args):
        target = str(args["thread_id"])
        routes = self.routes.copy()
        scope = {(c, r) for mid, (c, r) in routes.items() if r and target in (mid, r)}
        if len(scope) != 1:
            raise ValueError("only topics the signed-in person called the agent from can be read")
        chat, root = scope.pop()
        limit = max(1, min(50, int(args.get("limit") or 20)))
        first = self._roots(chat, [root]).get(root)
        if not first:
            return self._page(chat, [])
        rows = [self._decode(first, root)]
        if limit == 1:
            return self._page(chat, rows)
        tid = str(first.get("threadId") or root)
        result = self.client.api("thread.PullThreadsByIDsRequest", {
            "threadIds": [tid], "lastMessageCount": limit - 1,
        }) or {}
        topic = (result.get("threads") or {}).get(tid) or {}
        if not topic:
            return self._page(chat, rows)
        if (str(topic.get("channelId")) != chat or str(topic.get("rootMessageId")) != root
                or str(topic.get("id")) != tid or topic.get("isVisible") is False):
            raise ValueError("topic does not match the original chat")
        group = (result.get("threadMessages") or {}).get(tid) or {}
        recent = {}
        for m in group.get("lastMessages") or []:
            if (m.get("id") and str(m["id"]) != root and self._visible(m, chat)
                    and str(m.get("rootId")) == root and str(m.get("threadId")) == tid):
                recent[str(m["id"])] = m
        ordered = sorted(recent.values(), key=lambda m: int(m.get("threadPosition") or 0))
        rows.extend(self._decode(m, root) for m in ordered[-(limit-1):])
        return self._page(chat, rows)

    def history(self, args):
        chat = args["chat_id"]
        limit = max(1, min(50, int(args.get("limit") or 20)))
        scopes = [r for c, r in self.routes.copy().values() if c == chat]
        if not scopes:
            raise ValueError("only a chat the signed-in person called the agent from can be read")
        info = self.client.get_chat_info(chat) or {}
        last = int(info.get("lastMessagePosition") or 0)
        if not last or info.get("chatMode") in (2, 3) or info.get("type") == 3:
            # Thread groups have no ordinary positions. Never send an empty
            # position request. List only roots linked to owner invocations.
            roots = list(dict.fromkeys(r for r in reversed(scopes) if r))[:limit]
            first = self._roots(chat, roots) if roots else {}
            return self._page(chat, [self._decode(first[r], r) for r in roots if r in first])
        found = self.client.pull_history(chat, range(max(1, last - limit + 1), last + 1))
        return self._page(chat, reversed(found))

    def action(self, name, args):
        handler = {"message.reply": self.reply, "chat.messages": self.history,
                   "thread.messages": self.thread_history}.get(name)
        if handler is None:
            raise ValueError(f"unsupported action: {name}")
        return handler(args)

    def listen(self, auth_expired):
        wait = 1
        while True:
            began = time.time()
            try:
                asyncio.run(self.client.connect_websocket(self.on_message))
            except auth_expired:
                write({"type": "STATUS", "connector": NAME, "status": "failed",
                       "detail": {"error": "Feishu signed this session out; run the login command again"}})
                os._exit(1)
            except Exception as error:
                print(f"larkx connection lost: {type(error).__name__}", file=sys.stderr)
            wait = 1 if time.time() - began > 60 else min(wait * 2, 60)
            time.sleep(wait)


MANIFEST = {
    "protocol_version": "0.2", "name": NAME, "version": "larkagentx-97ad48e-topics.1", "capabilities": ["events", "actions"],
    "actions": {"message.reply": {"content": ["markdown"], "thread": True, "max_text_chars": MAX_CHARS}},
    "queries": ["chat.messages", "thread.messages"], "auth_schema": {}, "config_schema": {},
}


def serve(state):
    sys.stdout = sys.stderr  # stdout is the protocol
    larkx = connector = None
    for line in sys.stdin:
        request = json.loads(line)
        operation, payload = request["operation"], request["payload"]
        try:
            result = {}
            if operation == "spec":
                result = {"manifest": MANIFEST}
            elif operation == "check":
                larkx = larkx or load_larkx(state)
                auth = larkx.LarkAuth()
                if not auth.cookies:
                    raise RuntimeError(f"not signed in; run: {sys.executable} {os.path.abspath(__file__)} {state} login")
                connector = Connector(larkx.LarkClient(auth))
                # The same account owns the agent and is how it is @-mentioned here.
                result = {"owner": {"id": connector.me, "target": {"user_id": connector.me}}, "self": {"id": connector.me}}
            elif operation == "start":
                threading.Thread(target=connector.listen, args=(larkx.AuthExpired,), daemon=True).start()
            elif operation == "action":
                result = connector.action(payload["name"], payload["input"])
            reply = {"ok": True, "result": result}
        except Exception as error:
            reply = {"ok": False, "error": f"{type(error).__name__}: {error}"[:500]}
        write({"type": "RESULT", "request_id": request["id"], **reply})
        if operation == "stop":
            return


def login(state):
    larkx = load_larkx(state)
    import qrcode
    flow = larkx.QrLogin()
    code = qrcode.QRCode(border=1)
    code.add_data(flow.qr_content)
    code.print_ascii(invert=True)
    print("Scan with the Feishu app and confirm (3 minutes).")
    done, _ = flow.wait()
    if not done:
        sys.exit("Not signed in: the code expired or was cancelled.")
    auth = larkx.LarkAuth()
    flow.finish(auth)
    print(f"Signed in as user {auth.user_id}.")


if __name__ == "__main__":
    directory = Path(sys.argv[1]).resolve()
    login(directory) if sys.argv[2:] == ["login"] else serve(directory)
    sys.stdout.flush()
    os._exit(0)
