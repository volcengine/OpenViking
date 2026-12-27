# Licensing

License identifiers in this document follow the [SPDX License List](https://spdx.org/licenses/).

The default license for this repository is **[AGPL-3.0](./LICENSE)**, which covers the OpenViking core server (`openviking/`, `openviking_gateway/`, `openviking_cli/`), frontends (`frontend/`, `web-studio/`), VikingBot (`bot/`), and any directory not explicitly listed below.

## Apache-2.0

The following directories and their subdirectories are licensed under **Apache-2.0** (unless a narrower exception is listed under MIT below):

- `sdk/` — Official client SDKs (`sdk/python/`, `sdk/typescript/`, `sdk/go/`), see [sdk/python/LICENSE](./sdk/python/LICENSE), [sdk/typescript/LICENSE](./sdk/typescript/LICENSE), and [sdk/go/LICENSE](./sdk/go/LICENSE)
- `crates/ov_cli/` and `npm/cli/` — Rust CLI (`ov`) and npm CLI distribution packages (`@openviking/cli`, `@openviking/cli-*`), see [crates/ov_cli/LICENSE](./crates/ov_cli/LICENSE) and [npm/cli/LICENSE](./npm/cli/LICENSE)
- `crates/ragfs/` and `crates/ragfs-python/` — Rust RAGFS filesystem and its Python bindings (`ragfs_python`), see [crates/ragfs/LICENSE](./crates/ragfs/LICENSE) and [crates/ragfs-python/LICENSE](./crates/ragfs-python/LICENSE)
- `agent-plugins/` — Agent Plugins 1.0 portable package, see [agent-plugins/LICENSE](./agent-plugins/LICENSE)
- `examples/` — Agent plugins, extensions, bridges, and runnable examples (excluding `examples/hermes-plugin/`), see [examples/LICENSE](./examples/LICENSE) and each package's `LICENSE`
- `examples/hermes-plugin/node/` — Node bridge package of the Hermes plugin (`@openviking/hermes-plugin`), which contains no upstream Hermes code, see [examples/hermes-plugin/node/LICENSE](./examples/hermes-plugin/node/LICENSE)
- `integrations/frameworks/langchain/` — LangChain/LangGraph adapter (`langchain-openviking`) and its runnable examples, see [integrations/frameworks/langchain/LICENSE](./integrations/frameworks/langchain/LICENSE)

## MIT

The following packages are licensed under **MIT**:

- `examples/hermes-plugin/` (excluding `examples/hermes-plugin/node/`) — Retains its upstream MIT license, see [examples/hermes-plugin/LICENSE](./examples/hermes-plugin/LICENSE)
- `integrations/frameworks/microsoft-agent-framework/` — Microsoft Agent Framework adapter (`openviking-ms-agent-framework`), see [integrations/frameworks/microsoft-agent-framework/LICENSE](./integrations/frameworks/microsoft-agent-framework/LICENSE) (its runnable examples in `examples/` use Apache-2.0)

## Third-Party and Upstream Notices

- `third_party/` — Respective original licenses of bundled third-party projects
- `bot/license/LICENSE` — Upstream MIT notice for `nanobot`, from which VikingBot was derived; VikingBot itself is distributed under the repository's default AGPL-3.0 license
- `crates/ragfs/src/BETTERLEAKS_LICENSE.txt` and `frontend/packages/react/LICENSE.arco-design` — Third-party attributions bundled with those components
