# External Connector

[Overview](../README.md) · [Connector protocol](connector-protocol.md) · [Features](usage-reference.md#a-connector-you-run-yourself)

Built-in connectors cover Feishu/Lark, WeChat, Telegram, Slack, QQ, OneBot, DingTalk groups, and email. An external connector is another program you run, for an IM those do not cover. Core starts it the same way it starts a built-in connector: one child process, protocol 0.2 on stdin and stdout, logs on stderr. The program owns the IM login, the receive loop, and any credentials. Core still owns the agent session, the OpenViking space, event deduplication, and the outbound outbox.

A connector in a Git repository is installed with `ovsa connector add` and turned on per instance ([below](#a-connector-from-git)). Any other program is added to the instance in `config.json` by hand, followed by a restart of that instance.

```json
{
  "channel": "mattermost",
  "connectors": ["mattermost"],
  "externalConnectors": [
    {
      "id": "mattermost",
      "command": "/usr/local/bin/ovsa-mattermost",
      "args": [],
      "prompt": "/usr/local/share/ovsa/mattermost.md"
    }
  ]
}
```

`id` is the connector name on inbound lines (`source=mattermost`) and must match the `name` in the program's `spec`. It starts with a lowercase letter and then uses only lowercase letters, digits, and `-`. It cannot be `lark`, `weixin`, `email`, `telegram`, `slack`, `qq`, `onebot`, `dingtalk`, or `timer` (`timer` is the internal source of reminder events). List the same id in `connectors`. `channel` may be that id when this IM should receive unsolicited notices and email approvals; the program's `spec` must then accept `message.send` with `markdown`, and `check` must report an `owner` with a direct-chat `target`.

`command` is an absolute path. Core runs it with `shell: false` and the `args` array, never through a shell. Do not put tokens in `args` or in `config.json`. Keep them in the program's own state, as the built-in connectors keep theirs under `<dataDir>/<im>/`. `prompt` is an optional absolute path to a readable markdown file with rules for this IM only. At most 16,384 characters are shown to the model. A path that does not exist or cannot be read is rejected when the instance config is loaded.

The process receives `PERSONAL_AGENT_CONNECTOR_CONFIG` as one JSON object: `channel`, `instance`, `dataDir`, `tempDir`, `projectDir`, and the usual limits. That object does not hold the Feishu profile, Lark owner, or CLI paths. A program configured by hand also inherits the daemon's environment, which may hold model API keys; one turned on with `ovsa connector on` does not. A spec, check, or start failure restarts only this process. On `check`, report `owner` and, when the IM has a bot id, `self`, the same way a built-in connector does. Send chat as `message.created` events. Accept the actions you declared, usually `message.send` and `message.reply`.

`ovsa setup` keeps an external connector that is already in the instance when you change the built-in IMs.

## A connector from Git

The code is installed once per machine. Each instance turns a connector on or off for itself, with its own variables, login and process.

```sh
ovsa connector add https://github.com/you/connectors   # install, or update when run again
ovsa connector on mattermost bob                       # one instance; restart it to apply
ovsa connector off mattermost bob
ovsa connector list
ovsa connector remove mattermost
```

`ovsa setup` lists installed connectors next to the built-in IMs under **Connected IMs**: ticking one is `on`, unticking it is `off`, and saving restarts the instance. A new instance is offered them after its chat app. Setup turns them on last, once the built-in IMs are connected and saved; one that fails is left off, and setup says how to turn it on later. To make one the primary channel, send `/primary` in its direct chat.

**add** finds `ovsa.connector.json` at the root of the repository or in the directories there, shows the commit and each connector's notice, and runs nothing until you agree. Name connectors after the address to install only those. `--ref` is a branch, a tag or a full commit (default `main`), and `--yes` installs without asking anything. The repository is an https or ssh address, or a local path, without a credential in it. Git runs as you, so a private one works where `git clone` does.

**on** asks for the connector's variables, starts it the way the instance will and checks that it answers. When a connector that was off refuses the check and has a login, it is signed in and checked again. Only then are `config.json` and the variables changed. Run it again to change variables. `--variables <file>` (`NAME=value` lines, mode 0600) answers instead.

**off** keeps the variables and the login for the next `on`.

`ovsa login larkme bob` signs an instance in again. An expired login is picked up by itself; after changing the account, restart the instance. Nothing else replaces the login of a connector that is on. A connector without a `login` script has none: run `on` again to change its token.

An update checks the new version for every instance that has the connector on, and moves those that pass at their next restart. It asks only for required variables an instance does not have yet. An instance that does not pass, or lacks one of those under `--yes`, is named and stays on the version it has: run `on` for it. Instances never fetch from Git. Earlier versions stay on disk until `remove`, which needs the connector to be off everywhere and the instances restarted since.

### The repository

A connector's directory holds the program and `ovsa.connector.json` (at most 64 KiB):

```json
{
  "schemaVersion": 1,
  "id": "mattermost",
  "runtime": "node",
  "entry": "connector.mjs",
  "notice": "What it can read and send, where data goes, what it costs.",
  "env": {
    "MATTERMOST_TOKEN": { "label": "Access token", "required": true, "secret": true },
    "MATTERMOST_NAME": { "default": "Nova" }
  }
}
```

| Field | Meaning |
| --- | --- |
| `id` | As above. It must not start with `email-` |
| `runtime` | `node` (the one SuperAgent runs on) or `python3` |
| `entry` | The program. Started with one argument, the instance's state directory, which updates keep |
| `notice` | Shown before the code is installed |
| `env` | The variables each instance is asked for: `label`, `required`, `secret`, `default` |
| `install` | Optional script, run once per installed version without arguments, for dependencies. It may write next to itself |
| `login` | Optional script, run for one instance with its state directory and variables. Exit code 0 means signed in |
| `prompt` | Optional markdown file, described above |
| `requires` | Optional built-in connectors the instance must have |

The files named here must be in the connector's directory; a link that leads out of it is refused. Scripts use the same `runtime` and run in the connector's directory. A `login` script prints a line `{"scan": "<content>", "where": "<app>"}` to have a code to scan shown, in the terminal and in the console. Print another when it expires: it replaces the first. Every other line is shown as text. The instance's values are taken out where they are recognized, except defaults and short ones that are not secret, so a script must not print a key.

### What a connector can reach

The program and its login get the variables it declares and basic system variables, and the program also gets `PERSONAL_AGENT_CONNECTOR_CONFIG`. They do not see another channel's keys. The install script gets the proxy variables and `SSL_CERT_FILE` of your shell instead, for its downloads. A program that needs `HTTPS_PROXY` or `TZ` declares it.

`on` writes the program, its directory (`cwd`), its variables file (`variables`, a name under `<dataDir>/connectors/`) and the names it declares (`env`) to the instance's `externalConnectors` entry, and Core starts the program from that. Shared code is in `~/.ov-superagent/connectors/<id>/`. An instance's variables (mode 0600) and state are in `<dataDir>/connectors/<id>-<key>/`, where the key stands for the repository and the directory in it. Core writes the errors a connector reports to its log and shows them as its status, so a program must not put a key in one. This separates environments, not users: the program runs as you and can read your files.

See [connector-protocol.md](connector-protocol.md) for the message shapes. A program that only needs to prove the pipe can answer `spec`, `check`, and `start` and then emit one `EVENT`.
