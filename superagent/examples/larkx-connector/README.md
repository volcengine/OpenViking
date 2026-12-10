# Reply in Feishu as yourself (experimental)

An [external connector](../../docs/external-connector.md) that lets the agent answer under your own Feishu account instead of a bot. In any of your chats, @ yourself or start a message with `/agent`, and say what you want. The agent's reply is sent as you, in the same chat or topic.

It runs [LarkAgentX](https://github.com/cv-cat/LarkAgentX), which reverse-engineers the Feishu web client. Read this first:

- The protocol is unofficial. Any Feishu change can break it, it may violate Feishu's terms of use, and the account can be flagged or restricted. For a company account, check the company's rules.
- The sign-in is a full web session. Whoever can read `STATE_DIR/credentials.json` (mode 0600) can read and write Feishu as you, and that includes the agent's own shell. To revoke it, remove the device in Feishu's signed-in devices.
- LarkAgentX has no license, so this repository does not carry its code. `setup.sh` downloads it at one pinned commit.

It is off unless you add it to an instance. The daemon has no code for it.

## Set up

Needs Python 3.9+ with pip, and git. Use absolute paths, and a directory that upgrades do not replace.

```bash
./setup.sh STATE_DIR
python3 /path/to/larkx-connector/connector.py STATE_DIR login
```

The second command prints a QR code to scan with the Feishu app. Then add this to the instance in `config.json` and restart it:

```json
"connectors": ["lark", "larkx"],
"externalConnectors": [
  {
    "id": "larkx",
    "command": "/usr/bin/python3",
    "args": ["/path/to/larkx-connector/connector.py", "STATE_DIR"],
    "prompt": "/path/to/larkx-connector/prompt.md"
  }
]
```

To turn it off, remove both entries and restart.

## What it does and does not do

- Only your own messages start the agent. Other people's messages, including those that @ you, never reach it.
- It answers only messages you called it from and reads history only in those chats, newest 50 messages at most. After a restart, call it again from the chat.
- It sends plain text. It cannot start a new chat, @ people, or send files.
- The reply goes out without a confirmation step and carries no AI marker.

## Test

```bash
python3 -m unittest test_connector.py
```
