# Provider catalog

`providers.v1.json` lists the model providers you can use as an OpenViking Context API upstream: their API addresses, key pages, and icons. OpenViking Studio bundles it at build time; other product UIs load it at runtime. It is published with the docs site:

- Catalog: `https://docs.openviking.net/providers/providers.v1.json`
- Icons: `https://docs.openviking.net/providers/icons/<file>`

`docs.openviking.net` sends CORS headers to listed origins only. A browser UI on any other origin should fetch the same path from `https://docs.openviking.ai`, which allows all origins. Icons shown with `<img>` work from either host.

## Fields

Array order is display order, for providers and for plans.

| Field | Required | Meaning |
|---|---|---|
| `id` | yes | Stable kebab-case id |
| `family` | yes | Shared by the `cn` and `intl` entries of one company |
| `region` | yes | `cn` (mainland China site) or `intl` (international site) |
| `name.en`, `name.zh` | yes | Display names, different for each entry |
| `website`, `docs_url`, `api_key_url` | yes | Product page, API docs, and the page where a user creates a key |
| `icon`, `icon_dark` | `icon` only | File names under `icons/`; `icon_dark` exists when the mark is unreadable on a dark background |
| `vendor` | yes | Context API upstream `vendor`: `generic`, `anthropic`, `openai`, `deepseek`, `ark`, or `byteplus` |
| `plans[].id` | yes | `payg`, `coding`, `agent`, or `token`; the first plan is the default |
| `plans[].name.en`, `plans[].name.zh` | yes | Display names |
| `plans[].coding_plan` | yes | `true` for subscriptions the vendor restricts to coding tools |
| `plans[].docs_url`, `plans[].api_key_url` | no | Override the provider's links for this plan |
| `plans[].protocols` | yes | The protocols the plan serves: `chat` (OpenAI Chat Completions), `responses` (OpenAI Responses), `anthropic` (Anthropic Messages); the first is the default |
| `protocols.*.base_url`, `endpoint`, `models_url` | yes | See below |
| `protocols.*.key_header` | no | `authorization`, `x-api-key`, or `api-key`; present only when the upstream needs something other than the Context API default |

## URL rules

- `base_url` is the value for the upstream's `base_url`. For `chat` and `responses` it includes the provider's version segment, if there is one; for `anthropic` it stops before `/v1`.
- `endpoint` is the full inference URL: `base_url` plus `/chat/completions`, `/responses`, or `/v1/messages`.
- `models_url` is a `GET` URL that takes the same API key and returns `{"data": [{"id": ...}]}`, or `null` when none is known. It may be the list of another protocol on the same provider, and may include models the plan does not serve. Some lists are public, so a successful response does not prove that a key is valid.
- Every URL is `https`, without query parameters or referral codes. API URLs have no trailing slash.

## Add or change a provider

1. Take every address from the vendor's official documentation, and link those pages in the PR.
2. Edit `providers.v1.json`. Give a company's mainland and international sites separate entries with the same `family`. Volcano Engine stays first among `cn` entries and BytePlus first among `intl` entries.
3. Add the icon as an SVG with a `viewBox`, no fixed size, no scripts, and no external references. Give monochrome marks an explicit dark fill and add a `-dark.svg` copy with a light fill. Record the source below.
4. Run `node docs/scripts/check-providers.mjs`. CI runs it as part of `npm run check:docs`.

The catalog holds no prices, model ids, or context windows.

## Versioning

Within v1, fields are only added, ids are never renamed, and wrong values may be corrected; readers should ignore fields they do not know. A breaking change ships as `providers.v2.json` beside this file.

## Icon sources

Unless noted, icons come from [`@lobehub/icons-static-svg`](https://www.npmjs.com/package/@lobehub/icons-static-svg) 1.107.0 (MIT), with the fixed `1em` size and inline style removed. Files with a `-dark.svg` copy replace `currentColor` with `#000000` and `#ffffff`.

| File | Source |
|---|---|
| `volcengine.svg` | `volcengine-color.svg` |
| `deepseek.svg` | `deepseek-color.svg` |
| `moonshot.svg`, `moonshot-dark.svg` | `kimi-color.svg` |
| `zhipu.svg` | `zhipu-color.svg` |
| `minimax.svg` | `minimax-color.svg`, copied from `docs/images/integrations/minimax.svg` |
| `alibaba.svg` | `bailian-color.svg` |
| `siliconflow.svg` | `siliconcloud-color.svg` |
| `xiaomi-mimo.svg`, `xiaomi-mimo-dark.svg` | `xiaomimimo.svg` |
| `openai.svg`, `openai-dark.svg` | `openai.svg` |
| `anthropic.svg`, `anthropic-dark.svg` | `anthropic.svg` |
| `gemini.svg` | `gemini-color.svg` |
| `xai.svg`, `xai-dark.svg` | `xai.svg` |
| `openrouter.svg`, `openrouter-dark.svg` | `openrouter.svg` |
| `zai.svg`, `zai-dark.svg` | `zai.svg` |
| `byteplus.svg` | Not from the package: [BytePlus ModelArk console icon](https://res.gcloudcache.com/bp-fe/console-ark/ark-new-main/byteplusIcon.svg), a vendor asset not covered by the package licence, with the `viewBox` padded to a square |
| `martllm.svg`, `martllm-dark.svg` | Not from the package: the [MartLLM logo](https://martllm.com/logo.svg), a vendor asset not covered by the package licence, with `currentColor` replaced by `#000000` and `#ffffff` |

Logos are trademarks of their respective owners; their use here identifies the provider and does not imply endorsement.
