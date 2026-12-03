# OpenViking Skills over MCP design and implementation plan

## Scope

Publish installed skills through SEP-2640.
Keep existing `find`, `search`, `read`, and `list` tools as the owners of context
retrieval and management. Clients own activation, verification, execution approval,
and session state. Compatibility targets general MCP clients, with pi as one test
subject. This increment adds no database, index, execution engine, or client changes.

The protocol baseline is MCP `2026-07-28` and the ext-skills Beta specification at
commit `c040fe23ec084fbb540390f994a50c8c75e72f7b`.

## Architecture

The current Python MCP SDK 1.x cannot decode the new requests. An independent
stateless adapter handles requests explicitly selecting the new protocol at the
same `/mcp` endpoint, behind the existing identity middleware. Other requests keep
using the SDK transport. No dependency upgrade is required.

The adapter supports `server/discover`, `skills/list`, `skills/get`, `resources/read`,
`resources/list`, `resources/templates/list`, `resources/directory/read`, `tools/list`,
and `tools/call`. The SDK's existing tool registry, validation, HTTP request context,
and result/error conversion are reused. It advertises no subscriptions, sampling,
elicitation, or server-side skill execution.

Basic usage guidance belongs in MCP server `instructions`, shared by legacy
`initialize` and stateless `server/discover`. Existing tool descriptions own
parameters and operation-specific guidance. Returning instructions does not guarantee
that the host injects them into the model. Each of `find`, `read`, and `list` also
describes skill-file access and remote `viking://` semantics, so the tool entrypoint
works when server instructions are ignored. No bootstrap skill is needed. Longer
tutorials remain in documentation and existing Agent Plugins skills. No extra
prompt methods, guidance resources, or virtual skills are introduced.

The domain catalog uses FSService `ls`, `stat`, and bounded `read_file_bytes`,
sharing the package traversal and storage lock used by REST integrity reads:

| Origin | Canonical URI |
| --- | --- |
| Current user's skills | `viking://user/{user_id}/skills/{name}/SKILL.md` |
| Account-shared skills | `viking://agent/skills/{name}/SKILL.md` |

Same-named skills remain separate entries. Cursors bind to account, user, operation,
and target URI; every request rechecks access. Enumeration uses bounded filesystem
pages, not a second catalog index. Directory changes can shift page positions;
clients should restart enumeration after changes. Each individual manifest is built
under a package lock. A directly referenced skill does not need to have appeared in
a previous list response.

`find(context_type="skill")` continues to return the same `SKILL.md` URIs.
Usage guidance occupies neither skill entries nor the vector index.
Authorization follows current namespace policy: private skills belong to the
current user and shared skills to the account. Fine-grained ACLs currently apply
only to `viking://resources`; this change does not extend them to skill namespaces.

## Cross-client compatibility and acceptance

The existing tools provide the baseline: `find(context_type="skill")` returns a
definition URI, `read` loads the workflow, and `list` finds supporting files for
selective reading. Known URIs can be read directly. This is content access, without
claiming native host skill registration or integrity verification. The Skills
extension requires host protocol negotiation, manifest loading, and file
verification. Ordinary `read` retains existing behavior and must not replace the
extension's raw-byte resource interface for digest checks.

Guidance has two delivery paths: short server instructions provide an overview;
tool descriptions provide independently understandable operations. With deferred
tool discovery, guidance arrives when the host exposes the relevant definition.
The server cannot guarantee that a host searches for tools, selects a skill, or
shows full descriptions. No vendor-specific automatic-loading metadata is added.

Acceptance matrix as of 2026-12-03; documented product support is distinct from
successful local interoperability:

| Subject | Connection and acceptance focus | Current evidence |
| --- | --- | --- |
| Claude Code / Claude products | Modern protocol and extension capabilities, enumeration, approval, definition/supporting-file loading; check version and account/session restrictions | [Claude Code documentation](https://code.claude.com/docs/en/mcp#use-skills-from-mcp-servers) lists public beta, v2.1.331+; native-host validation pending |
| VS Code Copilot | Check harness, skill setting, new session, and per-server consent; then manifests and supporting files | [Product documentation](https://code.visualstudio.com/docs/agent-customization/agent-skills#use-skills-from-an-mcp-server) currently requires Copilot harness and `chat.agentHost.mcpSkills.enabled`; native-host validation pending |
| pi coding agent | Verify tools, modern/legacy connections, and native skill registration separately | Independent HTTP communication verified; native registration tracked in [#12651](https://github.com/earendil-works/pi/issues/12651) |
| Other MCP hosts, including Cursor, Codex, and OpenCode | Start with tool discovery and skill-file access; require confirmed extension capabilities before native-skill acceptance | Remote extension support not established in this investigation; individual product tests pending |
| Official SDK clients | Independent transport, tool discovery, and file reads; newer SDKs additionally verify extension manifests and digests | Python SDK 1.27 legacy tool path validated separately; this does not establish extension support |
| stdio proxies and MCP gateways | Auth, pagination, `Mcp-*` headers, `_meta`, and custom URI forwarding, beyond tools/list | Extension forwarding through existing proxies unverified; retain ordinary tool access |

Connection configuration follows each product's format; pi's `protocol` setting is
not universal. A client negotiating the legacy protocol can still use the tools
but does not acquire the new extension merely by connecting. Official extension
matrices, implementation lists, and product documentation can lag one another:
record current product docs, exact versions, and observed results; an absent entry
does not establish lack of support.

Native-host acceptance uses the same synthetic skill fixtures: full frontmatter,
relative text references, binary files, pagination, same-named private/shared
skills, and re-verification after updates. Also verify tool access to definitions
and references with skills disabled or without using instructions. Record three
outcomes separately: protocol interoperability, tool-based content access, and
native host activation. SDK or pi results cannot substitute for another host's
native activation test.

## Publication view

- Entries contain complete frontmatter parsed from the actual stored definition,
  plus a complete file manifest with SHA-256 digests and byte lengths.
- Reads return stored bytes, preserving privacy placeholders and line endings.
  They never restore secrets or evaluate Live Context. Ordinary OV `read` retains
  its existing behavior; credentials use the existing explicit resolver.
- Generated `.abstract.md`, `.overview.md`, and `.source.json` are excluded at every
  directory level and cannot be read through the publication interface.
- Nested definitions are supporting files; this increment does not publish them
  as independently activatable skills.
- Nonconforming definitions are omitted from enumeration and rejected by direct
  access without renaming or rewriting them.
- Publication is bounded to 512 files and 16 MiB, with a separate traversal-node
  limit. Oversized trees fail rather than returning incomplete manifests.
- No publication cache is shared between users. Responses have `cacheScope: private`,
  a zero TTL, and `Cache-Control: private, no-store`.

## Implementation and acceptance

1. Write the design, plan, and bilingual client documentation.
2. Extract the shared snapshot lock and expose the existing bounded byte-read option.
3. Implement the domain catalog and provide independently understandable guidance
   in shared server instructions and existing tool descriptions.
4. Add the protocol adapter while preserving the old handshake and transport.
5. Exercise discovery, manifests, file/directory reads, and existing tools through `/mcp`.
6. Cover identity isolation, access changes, traversal, pagination, content updates,
   privacy placeholders, and the legacy handshake.
7. Verify the legacy tool path with an independent SDK, beyond pi client evidence.
8. Run focused regressions, Ruff, and type checking; record actual results and
   limitations against the compatibility matrix.

## Follow-up work

- Prioritize native activation in Claude Code and VS Code, then track pi #12651.
  Add the newer official SDK and conformance runner; record versions, settings,
  and individual results.
- Replace the temporary protocol adapter when the supported SDK supplies this
  protocol and extension, retaining the domain catalog.
- Assess retaining arbitrary author frontmatter during installation separately;
  publishing faithfully reflects the currently stored definition.
- Optimize manifests only after measurements, binding any cache to authorization
  identity and the actual publication-byte revision.

## Initial validation results

The catalog, adapter, shared snapshot/traversal helpers, server instructions, and
bilingual connection documentation are implemented.

- All 17 tests in `tests/unit/test_mcp_skills.py` pass: empty catalogs, metadata,
  exact text/binary bytes, directory/catalog pagination, user/account isolation,
  access changes, path validation, 512-file and 16-MiB boundaries, legacy handshake,
  and authentication before dispatch.
- Twelve related regressions pass in `test_mcp_tool_error_results.py`,
  `test_skill_search_contract.py`, and `test_find_skills_entrypoint.py`.
- The local pi checkout's `pi-mcp` at `21c0fea6` successfully exercised a temporary
  localhost HTTP server: modern discovery, skill enumeration, verified files,
  directory/resources reads, tool calls, and legacy auto-connect and calls. This
  verifies independent-client wire communication, not native pi skill activation.
- Official Python MCP SDK 1.27 `ClientSession` successfully exercised legacy
  initialization, tools/list, SKILL.md reads, directory listing, and reference reads
  against the same temporary HTTP server, without using server instructions.
  The existing legacy regression now covers this SDK path through the actual ASGI
  entrypoint as well. Automatic skill selection with a real model was not tested.
- Ruff, formatting, bytecode compilation, and mypy for the three new modules pass.
  Including the three existing modules reports 58 errors; shadowing them with HEAD
  reproduces the same error-message set, with no added errors.
- The documentation checker passes on the upstream-based branch: 158 English and
  158 Chinese pages, 804 strict JSON blocks, and 3,238 local links.

Local validation uses Termux CPython 3.13 and the disk-backed test filesystem.
Unused OTLP gRPC exports and the existing local code-parser shim are isolated for
imports. The catalog and protocol adapter run their actual implementation. Storage
uses a test backend; the access-change case injects a denial at the existing file
access boundary to verify that later requests recheck it. Native RAGFS, real model retrieval, the native privacy matcher, and
the complete official conformance suite remain outside this validation scope.
Production dependency validation and native-host activation tests remain follow-up
work, with individual gaps tracked in the compatibility matrix.
