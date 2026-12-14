# OpenViking Documentation Authoring Guide

This guide defines authoring conventions for all files under `docs/`. It is read by contributors on GitHub and is excluded from the published VitePress site (`srcExclude` in `docs/.vitepress/config.ts`).

## 1. Core Principles

1. **Single source of truth**: Every topic, configuration block, and API contract has one canonical page. Link to the canonical page instead of duplicating explanations across `getting-started/`, `concepts/`, `guides/`, and `api/`.
2. **1:1 EN/ZH parity**: Every file under `docs/en/` must have a matching relative path under `docs/zh/` with equivalent structure, parameters, and links.
3. **Keep pages concise**:
   - Guides and concepts: target **≤ 500 lines**; move long field catalogs to configuration schemas and detailed endpoint contracts to `api/`.
   - Never add release-specific announcements or empty placeholder pages (`roadmap`, hand-maintained `changelog`, link-only stubs). Link to GitHub Releases instead.
4. **Preserve inbound links**: Whenever an existing published page is removed or consolidated into another page, add an entry to `docs/redirects.json` (locale-agnostic path without `.md`, e.g. `"guides/01-configuration": "configuration/01-server"`).

## 2. HTTP API & SDK Reference Format (`docs/{en,zh}/api/`)

Every mounted route in `openviking/server/routers/` (excluding internal Studio/console/debug/stats routers) and `openviking_gateway/management.py` must be documented in `api/01-overview.md` and its domain detail page.

Use this standard per-endpoint structure so every API page stays compact, scannable, and verifiable by `check-api-reference.mjs`:

```markdown
### <Endpoint Title>

`<METHOD> <PATH>` · Auth: `<USER / ADMIN / ROOT>`

One-sentence description of what the endpoint does and key behavior/limits.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `field` | Body / Query / Path | `string` | Yes / No | `—` | Concise semantics |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/... \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{...}'
```

**Response**

```json
{
  "status": "ok",
  "result": { ... }
}
```

**Response fields**: Key result fields and common error codes (`400`, `403`, `404`, `409`, etc.).

**SDK**: Python `client.method(arg1=..., arg2=...)` · TypeScript `client.method({ arg1, arg2 })` · Go `client.Method(ctx, opts)`
```

- Do **not** repeat 3–4 full-length Python/TS/Go/CLI code blocks per endpoint; keep one canonical `curl` + valid JSON response and document exact SDK method + key parameter signatures on the `**SDK**` line.
- Put shared response envelopes, authentication headers, error codes, and SDK client initialization in `api/01-overview.md`.
- Every `json` code fence must be strict valid JSON (no `//` comments or unquoted `...`; use `jsonc` only when comments are genuinely needed).

## 3. Configuration Documentation & JSON Schemas

Configuration reference pages (`configuration/01-server.md`, `configuration/02-client.md`, `gateway/13-configuration.md`) document high-frequency settings, provider endpoints, and copy-ready examples. Complete field catalogs are exported directly from Pydantic models into `docs/images/schemas/`:

- `ov.conf.schema.json` (`OpenVikingConfig`)
- `ovcli.conf.schema.json` (`OVCLIConfig`)
- `gateway.conf.schema.json` (`StandaloneGatewayConfig`)

After modifying any Pydantic config model, regenerate schemas and verify:

```bash
python3 docs/scripts/export-config-schemas.py
python3 docs/scripts/export-config-schemas.py --check
```

Note: `OpenVikingConfig` accepts `$schema`, while `OVCLIConfig` and `StandaloneGatewayConfig` reject unknown keys; instruct users to map `ovcli.conf.schema.json` and `gateway.conf.schema.json` via editor `json.schemas` settings.

## 4. Generated Contract Blocks & VitePress Gotchas

- Never hand-edit generated blocks wrapped in `<!-- host-table:start/end -->` or `<!-- host-deltas:start/end -->`; regenerate via `node examples/memory-plugin-shared/host-table.mjs`.
- Escape literal double braces like `{{ov_privacy:...}}` outside fenced code blocks with `<code v-pre>…</code>` so Vue SFC compilation does not fail.
- Quote YAML frontmatter `description:` strings whenever they contain `: `.

## 5. Local Verification Checklist

Run the full docs verification suite before opening a PR:

```bash
python3 docs/scripts/export-config-schemas.py --check
cd docs
npm run test:theme
npm run check:docs
npm run check:api
DOCS_BASE=/ npm run docs:build
DOCS_BASE=/ python3 scripts/check-built-anchors.py
```
