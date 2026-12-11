# OpenViking Install And Package Contract

This document records the install/package contract that the OpenViking OpenClaw plugin must keep stable.

This contract covers npm/ClawHub packages.

## Required Package Entries

The plugin package must include:

| Entry | Why it is required |
| --- | --- |
| `dist/` | Compiled runtime loaded by OpenClaw. |
| `dist/index.js` | Main extension entry. |
| `dist/commands/setup.js` | Setup entry used by OpenClaw. |
| `package.json` | OpenClaw package metadata and runtime dependencies. |
| `openclaw.plugin.json` | Plugin manifest. |
| `install-manifest.json` | Plugin identity and compatibility metadata. |
| `README.md`, `INSTALL.md`, `INSTALL-ZH.md` | User-facing install and usage docs. |
| `skills/` | Packaged OpenViking skills. |

Helper modules added under `plugin/` must be listed in the package `files` contract or included by a package-level directory rule.

## OpenClaw Metadata

`package.json` must keep these OpenClaw fields valid:

```json
{
  "openclaw": {
    "extensions": ["./dist/index.js"],
    "setupEntry": "./dist/commands/setup.js"
  }
}
```

The `setupEntry` must point at compiled JavaScript, not source TypeScript.

## Runtime Dependencies

Runtime dependencies must include everything the compiled plugin imports at runtime. Development-only test/build packages belong in `devDependencies` in the source manifest.

Published npm and ClawHub artifacts must remove the `devDependencies` field after `npm ci` and before `npm pack`. OpenClaw installs the extracted artifact as a project root, and `npm install --omit=dev` still resolves the root development dependency graph. Shipping that graph can therefore trigger npm Arborist peer-resolution failures even though none of those packages are needed at runtime.

The package currently keeps an `axios` override to avoid installing vulnerable or incompatible transitive versions through OpenClaw packaging.

## Install Manifest

`install-manifest.json` records the plugin identity (`plugin`), `pluginVersion`, and the `compatibility` versions. Setup reads the OpenViking compatibility range from it, and `scripts/generate-release-manifest.mjs` reads the compatibility floors from it. `pluginVersion` must equal the `package.json` `version`.

## Verification Checklist

Before publishing or merging package-contract changes, run:

```bash
node ../memory-plugin-shared/sync.mjs
npm test -- tests/ut/package-install-contract.test.ts
npm run typecheck
npm run build
git diff --check
```

The package contract test should verify:

- compiled extension entry exists after build,
- compiled setup entry exists after build,
- `openclaw.extensions` and `openclaw.setupEntry` point to `dist/*.js`,
- package `files` include runtime assets and docs,
- runtime dependencies and overrides are present,
- both release packaging paths strip `devDependencies` before `npm pack`.

## Version and MCP contract

The package engine and OpenClaw compatibility metadata, install manifest, and generated release metadata must agree on the minimum OpenClaw version, 2026.8.1.

The plugin manifest declares `mcpServers.openviking`; the runtime resolver supplies its URL and headers per requester. Do not embed credentials in that declaration. `contracts.tools` is empty because tool names and schemas are obtained from the server. Retired configuration keys remain in the config schema for upgrade compatibility.

The build must copy `host.mjs`, `decode.mjs`, and their shared imports into the runtime package alongside compiled `flow-runtime.js`. Merely compiling TypeScript does not copy `.mjs` files. `shared/` is not committed: `npm run prepack` and `build.sh` generate it.
