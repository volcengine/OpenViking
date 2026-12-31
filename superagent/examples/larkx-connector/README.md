# Reply in Feishu as yourself (experimental)

An [external connector](../../docs/external-connector.md) that lets the agent answer under your own Feishu account instead of a bot. In any of your chats, @ yourself or start a message with `/agent`, and say what you want. The agent's reply is sent as you, in the same chat or topic.

It runs [LarkAgentX](https://github.com/cv-cat/LarkAgentX), which reverse-engineers the Feishu web client. Read this first:

- The protocol is unofficial. Any Feishu change can break it, it may violate Feishu's terms of use, and the account can be flagged or restricted. For a company account, check the company's rules.
- The sign-in is a full web session. Whoever can read `STATE_DIR/credentials.json` (mode 0600) can read and write Feishu as you, and that includes the agent's own shell. To revoke it, remove the device in Feishu's signed-in devices.
- LarkAgentX has no license, so this repository does not carry its code. `setup.sh` downloads it at one pinned commit.

Register `larkx` as an optional channel alongside your existing IM. Keep a built-in channel as the primary destination for private notices. This connector only replies where you called it.

## Set up

Needs Python 3.9+ with pip, and Git. Install this example once in a persistent directory outside the release tree. Keep the private state directory outside the checkout. Use absolute paths in the instance configuration.

Run the following from the installed connector directory, replacing the example paths with your own.

```bash
./setup.sh /path/to/private/larkx-state
python3 ./connector.py /path/to/private/larkx-state login
```

Scan the QR code with the Feishu app. Add `larkx` to the existing instance in `config.json`, preserving other connectors and the primary channel. This example uses the same Python interpreter for setup and startup. Restart the instance once after registering it.

```json
{
  "connectors": ["lark", "larkx"],
  "externalConnectors": [
    {
      "id": "larkx",
      "command": "/usr/bin/python3",
      "args": ["/path/to/larkx-connector/connector.py", "/path/to/private/larkx-state"],
      "prompt": "/path/to/larkx-connector/prompt.md"
    }
  ]
}
```

## Restarts and upgrades

On each instance start, SuperAgent launches the registered program and it reuses its saved Feishu session. The setup wizard preserves existing external connectors when you edit built-in channels. A normal SuperAgent upgrade leaves a separately installed connector in place. Update the connector files separately when you want a newer version.

If Feishu signs the account out, repeat the login command with the same state directory. The chats and topics you called from are tracked only in memory. After the connector restarts, call it again in the relevant chat or topic before requesting history.

To turn it off, remove `larkx` from both lists and restart the instance.

## What it does and does not do

- Only your own calls start the agent. Other people's messages can appear as context when the agent reads history.
- In ordinary chats it reads up to 50 recent messages. In a topic group the chat view contains only the roots of topics where you called it. The thread view includes the root and up to 49 recent visible replies, in chronological order.
- A thread read checks the original chat, root and topic before returning replies. Reading history does not send a reply or mark the topic as read.
- It sends plain text. It cannot start a new chat, @ people, or send files.
- The reply goes out without a confirmation step and carries no AI marker.

## Test

```bash
python3 -m unittest test_connector.py
```
