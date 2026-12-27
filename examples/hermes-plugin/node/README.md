# @openviking/hermes-plugin

Node bridge for the [OpenViking context plugin for Hermes Agent](https://github.com/volcengine/OpenViking/tree/main/examples/hermes-plugin). It runs OpenViking's shared context flow (capture, recall, profile injection and commits) for the plugin, one Hermes event per process.

You do not install this package yourself. `hermes memory setup` installs the version the plugin needs, or prints the command to run on Hermes releases that cannot install it. The plugin starts `run.mjs <event>` with the event payload on standard input; the package has no other entry point.

User guide: [Hermes Agent](https://github.com/volcengine/OpenViking/blob/main/docs/en/agent-integrations/05-hermes.md).

Requires Node.js 22.19 or newer.

## License

Apache-2.0. The Hermes plugin that uses this package is MIT.
