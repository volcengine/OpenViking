# OpenViking Install And Package Contract

This document records the install/package contract that the OpenViking OpenClaw plugin must keep stable.

This contract covers npm/ClawHub packages and the source manifest consumed by the backup installer.

## Required Package Entries

The plugin package must include:

| Entry | Why it is required |
| --- | --- |
| `dist/` | Compiled runtime loaded by OpenClaw. |
| `dist/index.js` | Main extension entry. |
| `dist/commands/setup.js` | Setup entry used by OpenClaw. |
| `package.json` | OpenClaw package metadata and runtime dependencies. |
| `openclaw.plugin.json` | Plugin manifest. |
| `install-manifest.json` | Install-time file contract. |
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

`install-manifest.json` defines the source files and metadata required by the OpenClaw install flow. When a new runtime source module is imported by `index.ts` or setup code, add it to `files.required`.

Required entries should include core runtime modules such as:

- `index.ts`
- `config.ts`
- `context-engine.ts`
- `host.mjs`
- `decode.mjs`
- `flow-runtime.ts`
- `mcp-connection.ts`
- `shared/` (the committed transitive shared-flow modules)
- `commands/setup.ts`
- `package.json`
- `openclaw.plugin.json`

Optional entries are for files that improve the installed plugin but are not needed to load the runtime, such as lockfiles or extra docs.

## Verification Checklist

Before publishing or merging package-contract changes, run:

```bash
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
- install manifest required files exist,
- runtime dependencies and overrides are present,
- both release packaging paths strip `devDependencies` before `npm pack`.

## Version and MCP contract

The package engine and OpenClaw compatibility metadata, install manifest, and generated release metadata must agree on the minimum OpenClaw version, 2026.8.1.

The plugin manifest declares `mcpServers.openviking`; the runtime resolver supplies its URL and headers per requester. Do not embed credentials in that declaration. `contracts.tools` is empty because tool names and schemas are obtained from the server. Retired configuration keys remain in the config schema for upgrade compatibility.

The build must copy `host.mjs`, `decode.mjs`, and their shared imports into the runtime package alongside compiled `flow-runtime.js`. Merely compiling TypeScript does not copy `.mjs` files. Keep generated `shared/` sources committed for source-ref installs.
