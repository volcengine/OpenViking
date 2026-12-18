# OpenViking Frontend

The `frontend/` workspace of OpenViking. It holds the React library [`@openviking/react`](./packages/react/README.md), the SVG icon sources it ships, and the Rspress site that documents them. This README is for contributors; to use the library, start from the package README.

Agent-facing development constraints are in [AGENTS.md](./AGENTS.md).

## Layout

- [`packages/react`](./packages/react): the `@openviking/react` source. Business components are in `src/components/`, blocks in `src/modules/`, the request client in `src/client/` and internal shared code in `src/shared/`.
- [`packages/icons`](./packages/icons): SVG sources with their provenance and licenses.
- [`docs`](./docs): the Rspress site. Pages are in `docs/docs/zh/` and `docs/docs/en/`, runnable examples in `docs/docs/_demos/`, and the sidebar in `docs/sidebar.ts`.
- [`.changeset`](./.changeset/README.md): release notes and the npm release process.

For the lists of business components and blocks, see the [business component](./docs/docs/en/components/index.mdx) and [block](./docs/docs/en/modules/index.mdx) overviews, or list the two source directories.

## Development

Use Node.js `^20.19.0 || >=22.12.0` (the `engines` field in `package.json`); CI runs Node.js 22.

```bash
cd frontend
npm ci
npm run dev
```

Open the `/ui/` address that Rspress prints. `npm run dev` builds the library, then runs the Rslib watcher and the Rspress server together. Demos import the library's built package exports, with no source aliases or TypeScript paths, so they update when the watcher rebuilds. The language menu in the navigation switches between Simplified Chinese at `/ui/` and English at `/ui/en/`.

```bash
npm run lint         # Rslint rules and types, then the Prettier check, for the whole workspace
npm run lint:fix     # The same, applying fixes and formatting
npm run typecheck    # tsc --noEmit for the library, the build configuration and the docs
npm test             # Build the library, then run the Node tests, including the public package entries
npm run build        # Build the library and the static docs
npm run preview      # Serve the built docs at /ui/
npm run changeset    # Add a release note for @openviking/react
npm run pack:react   # Build and pack @openviking/react from an isolated staging directory (dist-only manifest)
npm run publish:react # Build and publish @openviking/react from an isolated staging directory (dist-only manifest)
```

Workspace consumers in this monorepo (such as Console and Workbench with EdenX `experiments.sourceBuild: true` and TypeScript `customConditions: ["source"]`) resolve `@openviking/react` directly to `packages/react/src/` via the `source` export condition and `**/*.less` side-effect declaration. Published npm tarballs and registry metadata strictly follow the `dist/` contract without `src/`, `source` conditions, or `**/*.less` — always pack or publish via `pack:release` / `publish:release` (or `pack:react` / `publish:react`), which stage a clean manifest in a temporary directory without mutating the working tree. Do not run bare `npm publish` directly from `packages/react`.

`dev`, `lint`, `lint:fix`, `typecheck`, `test` and `build` run `npm run build:lib` first, so the docs and the tests consume the library's built output. `npm run check` is an alias for `lint`, and `npm run` lists every script. The library is built into `packages/react/dist/` and the docs into `docs/doc_build/`.

The Node test runner limits each test process to 512 MiB of V8 old space and 16 MiB per semi-space, with at most four test files running concurrently. A separate parent timer stops the test process tree after ten minutes (exit code 124), including synchronously blocked workers. On macOS/Linux it kills the isolated process group; on Windows it uses `taskkill /T /F`. Interrupts also stop the test tree. These are test execution guards, not a total RSS limit.

The React package runs its Node checks one file at a time. Dialog tests check focus, scroll locking and cleanup. Skill upload tests verify the submitted destination, while scope and filter tests use keyboard navigation. Inspect the React warning output even on a passing run. Its regression tests include standalone activation, theme changes, loading placeholders, preview keyboard navigation and retrying a failed root refresh. Check the warning output as well as the test counts. The Console delivery tests exercise the public editor and a controlled service. The reference navigation test uses the built Console and FileBrowser with controlled history. Keep production CSS and bundler checks separate from DOM behavior tests.

After `npm run build:lib`, run selected tests with `node scripts/test.mjs packages/react/test/viking-bot-directory-errors.test.mjs`. Keep DOM identity and absence assertions boolean, for example `assert.equal(document.activeElement === trigger, true)`: Node's assertion diff can deeply inspect jsdom and React references when DOM objects are passed directly. Simulated user clicks that test focus restoration must call `focus()` before `click()`.

For translation tests, initialize i18next through `@openviking/react/i18n` for public SDK entries or through [the private test helper](packages/react/test/helpers/internal-i18n.mjs) for hooks built by the test runner. Use `changeLanguage` inside React `act` for mounted views. The `locale` prop still controls formatting and layout.

The collapsed notification count uses explicit English `_one` and `_other` forms. A host that overrides only the base key leaves both forms in effect; to customize the English count label, override the two plural forms and keep the `{count}` placeholder.

Pass files, directories or quoted globs after `--` to limit formatting and lint rules; type checking always covers the whole configured projects:

```bash
npm run lint -- packages/react/src/index.ts
npm run lint:fix -- 'docs/docs/_demos/**/*.tsx'
```

Run commands from `frontend/` and format only the files you changed: the repository root has its own `docs/`, `README.md` and `AGENTS.md`, so a relative path from the wrong directory touches the product documentation. See [Verification and delivery](./AGENTS.md#验证与交付).

## Add a business component or block

1. Create `packages/react/src/components/<name>/` for a business component, or `packages/react/src/modules/<name>/` for a block. The directory name is kebab-case and the entry file has the same name (`<name>.tsx`). `index.ts` is the only export point and `style.css` is the stylesheet entry. Keep the implementation, styles and private subcomponents beside them, and put tests in `packages/react/test/`.
2. Add the entries. In `packages/react/package.json`, add the JS entry and its `style.css` to `exports`. In `packages/react/rslib.config.ts`, add the JS entry and the stylesheet. Import the stylesheet from `components/style.css` or `modules/style.css`, and export the main component and its `<Name>Props` from `src/index.ts`, unless it depends on an optional peer dependency, as `FilePreview` does. Copy the pattern of an existing entry.
3. Document it. Add a page under `docs/docs/zh/components/` (or `modules/`) and the matching page under `docs/docs/en/`, list it on the category overview, and register it once in `docs/sidebar.ts`, which serves both languages. Put runnable examples in `docs/docs/_demos/`, importing from the public package exports. For a component, also add a short `README.md` and `README_CN.md` in its directory: a one-line description, the public entry and a link to the docs. The [documentation conventions](./AGENTS.md#文档写法) apply to all of these.
4. When the change should ship to npm, run `npm run changeset`, select `@openviking/react`, choose the bump and add both `en-US` and `zh-CN` notes to the generated file. Run `npm run check:release-notes` and commit the file. See [React releases](./.changeset/README.md) for the format and release process.
5. Run `npm run lint`, `npm run typecheck`, `npm test` and `npm run build`, then open the example in a browser (`npm run dev`) and try it.

## Continuous integration and deployment

- The [UI workflow](../.github/workflows/ui.yml) lints, type-checks, tests and builds the workspace for pull requests and pushes that touch `frontend/**`, through the shared [build action](../.github/actions/build-ui/action.yml).
- The product documentation workflows ([GitHub Pages](../.github/workflows/docs.yml) and [TOS](../.github/workflows/docs-tos.yml)) also watch `frontend/**`. They build both sites and copy this site's output into the product documentation's `ui/` directory before publishing. On GitHub Pages, `/ui/` is part of the existing complete site artifact; on TOS, it is uploaded to the existing documentation bucket with the existing repository secrets.
- A branch push does not publish the production website; production publication follows the `main` workflows. The domain, the Pages environment rules and the TOS secrets are repository administration settings.
- The [release workflow](../.github/workflows/react-release.yml) publishes source changes on `main` as npm betas. Merging a prepared stable release request into official `main` triggers the stable release after its checks. See the Changesets README for the release workflow. Local builds and tests never publish.

Do not deploy this site as a second independent GitHub Pages site in this repository: a new artifact would replace the product documentation. The deployment rules are in [Static deployment](./AGENTS.md#静态部署).

## License

The workspace inherits the repository's AGPL-3.0-only license. See [LICENSE](../LICENSE).

## Public Props checks

The UI workspace lint command enables five Rslint rules under `ov-ui/`. They check field order, boolean names, controlled groups, slots and naming. See [the contributor guide](./AGENTS.md) for scope and the checks that require review. Run the React package tests after building to verify the public contracts.

## Minimal examples

The [React package guide](./packages/react/README.md#minimal-integration) covers local drafts, static trees and selection. The [component examples](./docs/docs/en/components/index.mdx) and [module examples](./docs/docs/en/modules/index.mdx) use public package entries.

The first example on each details page uses the public API. When a preview requires site data, copy the standalone TSX instead. Link to the monitoring catalogue from the [monitoring guide](./docs/docs/en/guide/monitoring.mdx). Edit event tables via the analytics and monitoring generators. Check links to collapsed sections from search and from a fresh tab.

## TypeScript consumer checks

Build the React package before running the handwritten JSX checks in [handwritten.test.mjs](./packages/react/test/handwritten.test.mjs). They compile the public examples and verify strict CSS imports, valid host integrations and rejected prop combinations. See the [quick start](./docs/docs/en/guide/getting-started.mdx) for the entry points.

## Stylesheet builds

Each CSS export is independently loadable. Rslib discovers entries through the React manifest. Keep local, unconditional CSS imports on their own lines. The per-entry loader resolves their relative assets and expands shared files once. Put optional Agentic Less imports in the matching `style.agentic.less`, shared with `style.source.less`. Verify the built exports with `packages/react/test/style-contract.test.mjs`.

The private Agentic UI fork prepares PDF and spreadsheet assets by default for React. Its full build uses `ensureAssets.mjs --all` for CAD and 3D as well. Keep the associated workers, fonts, and license files together. The sender uses named optional exports instead of attaching every tool to its component. The private ConversationHistory component was removed. MediaPreview remains available for attachments.

## React 19 release checks

Use React and React DOM 19 together. Run the React build before the tests. The public-types script follows the compiler graph from every exported type entry, including styles, and trims unused declarations from dist. Run the React 19 contract tests after building. Validate keyboard focus, callback cleanup, the named conversation log, busy transitions and the editable textbox in the consuming app. The private viewer build retains CAD and 3D resources for full-viewer hosts.
