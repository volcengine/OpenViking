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

    def history(self, args):
        chat, limit = args["chat_id"], int(args.get("limit") or 20)
        if chat not in {c for c, _ in self.routes.values()}:
            raise ValueError("only a chat the signed-in person called the agent from can be read")
        last = int((self.client.get_chat_info(chat) or {}).get("lastMessagePosition") or 0)
        found = self.client.pull_history(chat, range(max(1, last - limit + 1), last + 1))
        names = {u: self.client.get_user_name(u, chat) for u in {str(m["from_id"]) for m in found}}
        return {"has_more": False, "messages": [{
            "message_id": str(m["msg_id"]), "chat_id": chat, "msg_type": m["msg_type_name"].lower(),
            "sender": {"id": str(m["from_id"]), "name": names[str(m["from_id"])]}, "content": m["content"],
        } for m in reversed(found)]}

    def action(self, name, args):
        handler = {"message.reply": self.reply, "chat.messages": self.history}.get(name)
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
    "protocol_version": "0.2", "name": NAME, "version": "larkagentx-97ad48e", "capabilities": ["events", "actions"],
    "actions": {"message.reply": {"content": ["markdown"], "thread": True, "max_text_chars": MAX_CHARS}},
    "queries": ["chat.messages"], "auth_schema": {}, "config_schema": {},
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
