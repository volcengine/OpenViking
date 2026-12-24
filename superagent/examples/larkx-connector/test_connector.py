# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Offline: a fake client, and a stand-in for the one LarkAgentX class the connector reads."""
import asyncio
import io
import json
import sys
import types
import unittest
from unittest import mock

import connector


class AtProperty:
    def ParseFromString(self, raw):
        self.userId = raw.decode()


class Client:
    auth = types.SimpleNamespace(user_id="1")

    def __init__(self):
        self.sent, self.result = [], "900"

    def send_msg(self, text, chat, root_id=None):
        self.sent.append((text, chat, root_id))
        return self.result

    def get_chat_info(self, chat):
        return {"lastMessagePosition": 3}

    def get_user_name(self, user, chat):
        return f"user {user}"

    def pull_history(self, chat, positions):
        return [{"msg_id": p, "from_id": "2", "msg_type_name": "TEXT", "content": f"line {p}"} for p in positions]


def message(text, sender="1", at=None, **fields):
    elements = {"e": {"tag": 5, "property": at.encode()}} if at else {}
    return {"msg_id": "10", "chat_id": "c1", "from_id": sender, "msg_type_name": "TEXT", "content": text, "anchor": "",
            "create_time": 1796900000, "content_data": {"richText": {"elements": {"dictionary": elements}}}, **fields}


class ConnectorTest(unittest.TestCase):
    def setUp(self):
        fake = {"larkx": types.ModuleType("larkx"), "larkx.proto": types.ModuleType("larkx.proto"),
                "larkx.proto.proto_pb2": types.SimpleNamespace(AtProperty=AtProperty)}
        self.enterContext(mock.patch.dict(sys.modules, fake))
        self.out = io.StringIO()
        self.enterContext(mock.patch.object(connector, "OUT", self.out))
        self.client = Client()
        self.c = connector.Connector(self.client)

    def receive(self, msg):
        asyncio.run(self.c.on_message(msg))
        return [json.loads(line) for line in self.out.getvalue().splitlines()]

    def test_only_the_persons_own_call_starts_the_agent(self):
        for msg in (message("hello"), message("@me help", sender="2", at="1"), message("/agent help", sender="2"),
                    message("@all hi", at="all", at_me=True), message("/agents"), message("x", at="1", msg_type_name="CARD")):
            self.assertEqual(self.receive(msg), [])

    def test_self_mention_and_prefix_become_owner_events(self):
        event, = self.receive(message("@me answer him", at="1"))
        self.assertEqual((event["actor"]["id"], event["content"]["text"]), ("1", "@me answer him"))
        self.assertEqual(event["conversation"], {"id": "c1", "type": "group", "thread_id": None})
        self.assertEqual(event["occurred_at"], 1796900000000)
        self.assertEqual(self.receive(message("/agent answer him"))[1]["content"]["text"], "answer him")

    def test_reply_stays_where_the_person_called(self):
        with self.assertRaises(ValueError):
            self.c.action("message.reply", {"message_id": "10", "content": {"text": "hi"}})
        self.receive(message("/agent a"))
        reply = {"message_id": "10", "content": {"text": "hi"}}
        self.assertEqual(self.c.action("message.reply", reply), {"message_id": "900", "chat_id": "c1"})
        self.c.action("message.reply", {**reply, "reply_in_thread": True})
        self.receive(message("/agent b", msg_id="11", anchor="t7", root_id="7"))
        self.c.action("message.reply", {**reply, "message_id": "11"})
        self.assertEqual([root for _, _, root in self.client.sent], [None, "10", "7"])

    def test_unconfirmed_send_fails_and_a_reply_cannot_call_the_agent(self):
        self.receive(message("/agent a"))
        for result in (None, "-1"):
            self.client.result = result
            with self.assertRaises(RuntimeError):
                self.c.action("message.reply", {"message_id": "10", "content": {"text": "hi"}})
        with self.assertRaises(ValueError):
            self.c.action("message.reply", {"message_id": "10", "content": {"text": "/agent loop"}})

    def test_history_is_limited_to_chats_the_person_called_from(self):
        with self.assertRaises(ValueError):
            self.c.action("chat.messages", {"chat_id": "c1"})
        self.receive(message("/agent a"))
        page = self.c.action("chat.messages", {"chat_id": "c1", "limit": 2})
        self.assertEqual([m["content"] for m in page["messages"]], ["line 3", "line 2"])
        self.assertEqual(page["messages"][0]["sender"], {"id": "2", "name": "user 2"})


if __name__ == "__main__":
    unittest.main()
