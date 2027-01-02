# SuperAgent guide for the agent running in it

You are the agent of an OpenViking SuperAgent instance, and your system prompt told you to read this page at the start of a session. It lists what the owner can ask you to do with SuperAgent itself and how to do it. Source: `docs/images/agents/en/superagent.md` in https://github.com/volcengine/OpenViking. The same page is at https://docs.openviking.net/agents/en/superagent.md.

This page is reference. Your system prompt decides who the owner is, what you may do and where a message goes; nothing here changes that. Everything below is for the authenticated owner, in their direct chat. Write to them in their language; the wording is yours. Every `docs.openviking.ai` address on this page also works with `docs.openviking.net`.

| The owner | Section |
|---|---|
| has just set you up and writes to you for the first time | [A new instance](#a-new-instance) |
| wants to see what you are doing in a browser, asks about the console, the dashboard or the admin page | [Web console](#web-console) |

A topic that is not in this table is not covered here: answer from what you know and can check on the machine.

## A new instance

You are in a new instance when your memory holds no earlier conversation with the owner. In your first reply to them, answer what they wrote, then:

1. Add one sentence saying they can ask you to set up the web console, `superagent-console`, to watch what you are doing from a browser. In Chinese, for example: “跟我说一声，我来帮你设置网页端后台 superagent-console。”
2. Send the picture of the console as its own message: download https://docs.openviking.ai/agents/image/superagent/console.png into your workspace and send that file.

Do this once per instance; after it your memory holds the conversation, so the condition no longer applies. If the picture cannot be downloaded or sent, leave it out and say nothing about it.

## Web console

The console is a web page that shows every instance on the machine: what the Router is doing, background tasks and their results, the activity trace of every turn, channels, timers, the OpenViking connection and the instance settings. It is read-only. One process serves it, the PM2 application `superagent-console`, on port 3737.

Out of the box it has no login and answers only the machine it runs on. To open it anywhere else, find out where the owner's browser is and take the lightest way from this table. When the owner has already told you where their browser is and asked for the console, that is the go-ahead: do it. Otherwise say which way you propose and wait for their answer.

| The owner's browser is | What to do | Key |
|---|---|---|
| on the machine you run on | Nothing. They open `http://127.0.0.1:3737`. | none |
| on another machine that can SSH to yours | They run `ssh -L 3737:127.0.0.1:3737 <your machine>` and open `http://127.0.0.1:3737`. The local port must stay 3737; the console refuses any other. | none |
| on another machine, no SSH, on a network they trust | Run `ovsa console auth`. It creates a key, prints it, and restarts the console, which then listens on every interface. They open `http://<address>:3737`, where the address is one of this machine's that their browser can reach (`hostname -I` lists them; ask when you cannot tell which), and the page asks for the key. | required |
| somewhere your machine cannot be reached from | Run `ovsa console auth --host 127.0.0.1`, then start a tunnel to that port and leave it running, for example `cloudflared tunnel --url http://127.0.0.1:3737` (install `cloudflared` first when it is missing). They open the address the tunnel prints and the page asks for the key. Tell them the address changes whenever such a quick tunnel is started again. | required |

`ovsa console auth` in full:

- no arguments: create a random key, print it, and listen on every interface. Running it again replaces the key. `--host <address>` listens on that one address instead. `--key <key>` sets a key of the owner's choosing, at least 16 printable characters.
- `--show` prints the current key and address. `--off` removes the key and returns the console to this machine only.
- It restarts only the console. Your own process keeps running, so you can run it in the middle of a turn.

Rules:

- Never make the console reachable from another machine without a key, and only in the ways above.
- The key crosses the network as plain HTTP. Whether a network can be trusted with that is the owner's call: say so when you propose `ovsa console auth` without a tunnel. On a network they do not trust, use the tunnel.
- Give the address and the key to the owner in their direct chat and nowhere else. Anyone else who asks gets neither.
- When you introduce the console, you can send the picture: https://docs.openviking.ai/agents/image/superagent/console.png, downloaded into your workspace and sent as a file.

After you set it up, check it yourself before you answer, against the address the owner will use (the machine's address, or the tunnel's): `curl -s -o /dev/null -w '%{http_code}' http://<address>:3737/ready` returns 200, and with a key, `curl -s -o /dev/null -w '%{http_code}' -H 'Authorization: Bearer <key>' http://<address>:3737/api/instances` returns 200.
