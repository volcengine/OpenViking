# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Offline connector tests with a fake client and minimal message types."""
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
        proto = types.ModuleType("larkx.proto")
        proto.decoders = types.SimpleNamespace(
            enum_to_int=int, MSG_TYPE_NAMES={4: "TEXT"},
            decode_message_content=lambda typ, raw: (raw.decode(), {}),
        )
        anchor = types.SimpleNamespace(FromString=lambda raw: types.SimpleNamespace(href=raw.decode()))
        fake = {
            "larkx": types.ModuleType("larkx"), "larkx.proto": proto,
            "larkx.proto.proto_pb2": types.SimpleNamespace(AtProperty=AtProperty),
            "larkx.proto.gateway": types.SimpleNamespace(resolve_type=lambda name: anchor),
            "google.protobuf.message": types.SimpleNamespace(DecodeError=ValueError),
        }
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

    def open_topic(self):
        self.receive(message("/agent check", msg_id="call", anchor="conversation", root_id="root"))
        self.client.get_chat_info = mock.Mock(return_value={"chatMode": 3, "lastThreadPosition": 33})
        self.client.pull_history = mock.Mock(side_effect=AssertionError("no ordinary positions"))
        self.root = self.item("root", -1)
        self.thread = {"id": "conversation", "channelId": "c1", "rootMessageId": "root", "isVisible": True}
        self.replies = [self.item("late", 8), self.item("early", 3), self.item("late", 8)]
        self.client.api = mock.Mock(side_effect=self.read_api)

    def item(self, key, position, **fields):
        row = {"id": key, "fromId": "2", "chatId": "c1", "channelId": "c1", "type": 4, "content": key.encode(),
               "threadId": "conversation", "threadPosition": position}
        if position >= 0:
            row["rootId"] = "root"
        return {**row, **fields}

    def read_api(self, method, args):
        if method == "messages.PullMessagesByIdsRequest":
            self.assertEqual(args, {"messageIds": ["root"]})
            return {"messages": {"root": self.root}}
        self.assertEqual(method, "thread.PullThreadsByIDsRequest")
        self.assertEqual(args["threadIds"], ["conversation"])
        self.assertLessEqual(args["lastMessageCount"], 49)
        return {"threads": {"conversation": self.thread},
                "threadMessages": {"conversation": {"lastMessages": self.replies}}}

    def thread_ids(self, target="root", limit=20):
        page = self.c.action("thread.messages", {"thread_id": target, "limit": limit})
        return [m["message_id"] for m in page["messages"]]

    def test_topic_chat_uses_called_roots_without_empty_positions(self):
        self.open_topic()
        self.receive(message("/agent again", msg_id="call2", anchor="conversation", root_id="root"))
        page = self.c.action("chat.messages", {"chat_id": "c1"})
        self.assertEqual([(m["message_id"], m["thread_id"]) for m in page["messages"]], [("root", "root")])
        self.client.pull_history.assert_not_called()
        self.client.api.assert_called_once()

    def test_empty_chat_makes_no_position_request(self):
        self.receive(message("/agent here"))
        self.client.get_chat_info = mock.Mock(return_value={})
        self.client.pull_history = mock.Mock(side_effect=AssertionError("empty positions"))
        self.assertEqual(self.c.history({"chat_id": "c1"})["messages"], [])

    def test_only_called_topics_can_be_read_and_restart_resets_scope(self):
        self.open_topic()
        with self.assertRaises(ValueError):
            self.thread_ids("foreign")
        with self.assertRaises(ValueError):
            self.thread_ids("conversation")  # the public scope is the root or the call, never an arbitrary topic id
        fresh = connector.Connector(self.client)
        with self.assertRaises(ValueError):
            fresh.action("thread.messages", {"thread_id": "root"})
        self.client.api.assert_not_called()

    def test_thread_keeps_root_and_recent_replies_in_order(self):
        self.open_topic()
        self.assertEqual(self.thread_ids(), ["root", "early", "late"])
        self.assertEqual(self.thread_ids("call", 2), ["root", "late"])
        self.assertEqual(self.thread_ids(limit=1), ["root"])
        self.assertEqual(self.client.sent, [])

    def test_thread_caps_overlong_response(self):
        self.open_topic()
        self.replies = [self.item(str(i), i) for i in range(70)]
        self.assertEqual(self.thread_ids(limit=100), ["root"] + [str(i) for i in range(21, 70)])

    def test_thread_excludes_foreign_hidden_and_removed_replies(self):
        self.open_topic()
        self.replies = [self.item("keep", 0)]
        for i, fields in enumerate([{"channelId": "c2"}, {"chatId": "c2"}, {"rootId": "elsewhere"},
                                    {"threadId": "other"}, {"isVisible": False}, {"isVisibleV2": False},
                                    {"isNoTraceRemoved": True}]):
            self.replies.append(self.item(f"drop{i}", i + 1, **fields))
        self.assertEqual(self.thread_ids(), ["root", "keep"])

    def test_foreign_or_hidden_root_is_not_expanded(self):
        self.open_topic()
        for change in ({"chatId": "c2"}, {"isVisible": False}, {"rootId": "another"}):
            self.root = self.item("root", -1, **change)
            self.assertEqual(self.thread_ids(), [])
        self.assertTrue(all(call.args[0] == "messages.PullMessagesByIdsRequest"
                            for call in self.client.api.call_args_list))

    def test_mismatched_topic_rejected(self):
        self.open_topic()
        self.thread["channelId"] = "c2"
        with self.assertRaises(ValueError):
            self.thread_ids()

    def test_rendered_order_and_labeled_links(self):
        rich = {"innerText": "See PR 7", "anchorIds": ["a", "b"],
                "elements": {"dictionary": {"a": {"property": b"https://example.org/pr/7"},
                                             "b": {"property": b"file:///private"}}}}
        msg = {"msg_type_name": "POST", "content_data": {"richText": rich}, "content": "7 See"}
        self.assertEqual(self.c._text(msg), "See PR 7\nhttps://example.org/pr/7")
        rich["innerText"] = "See https://example.org/pr/7说明"
        self.assertEqual(self.c._text(msg), "See https://example.org/pr/7\n说明")

    def test_history_does_not_add_delivery_actions(self):
        self.assertEqual(set(connector.MANIFEST["queries"]), {"chat.messages", "thread.messages"})
        self.assertEqual(set(connector.MANIFEST["actions"]), {"message.reply"})


if __name__ == "__main__":
    unittest.main()
