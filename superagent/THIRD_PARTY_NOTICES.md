# Third-Party Notices

OpenViking SuperAgent is licensed under the GNU Affero General Public License v3.0; see
[LICENSE](./LICENSE). The source tree and the release archives also contain the
third-party software below. Each part stays under its own license.

| Component | Where | License |
|---|---|---|
| Node.js (version in `package.json` `superagent.node`) | release: `node/` | MIT, with the licenses of its bundled parts in `node/LICENSE` |
| File tools (docx, exceljs, pptxgenjs, xlsx-calc, pdf-lib, pngjs, image-size, @xmldom/xmldom, jszip) | release: `node_modules/` | MIT (JSZip used under MIT) |
| File rendering (docx-preview, pdfjs-dist, playwright-core) | release: `node_modules/` | Apache-2.0 |
| [resvg-wasm](https://github.com/yisibl/resvg-js) | release: `node_modules/@resvg/resvg-wasm` | MPL-2.0 |
| jpeg-js | release: `node_modules/jpeg-js` | BSD-3-Clause |
| npm production dependencies | release: `node_modules/` | each package's own license, kept in its directory |
| pm2 and @pm2/agent, run as a separate process manager | release: `node_modules/pm2`, `node_modules/@pm2/agent` | AGPL-3.0 |
| lark-cli binary ([larksuite/cli](https://github.com/larksuite/cli)) | release: `node_modules/@larksuite/cli/bin/lark-cli` | MIT |
| Slack CLI ([slackapi/slack-cli](https://github.com/slackapi/slack-cli)) | release: `bin/slack`, license in `bin/slack.LICENSE` | Apache-2.0 |
| ripgrep ([BurntSushi/ripgrep](https://github.com/BurntSushi/ripgrep)) | release: `bin/rg` (`bin/rg.exe` on Windows), license in `bin/rg.LICENSE` | MIT (dual-licensed MIT or Unlicense; used under MIT) |
| Weixin protocol code derived from [Tencent/openclaw-weixin](https://github.com/Tencent/openclaw-weixin) | source: `packages/daemon/src/weixin/` | MIT; see `NOTICE.md` and `LICENSE.openclaw-weixin` there |
| Claude Code stream-json adapter derived from [ZaynJarvis/zouk-daemon](https://github.com/ZaynJarvis/zouk-daemon) 0.6.0 | source: `packages/daemon/src/runtime/drivers/claude.mjs` | MIT |
| Listen judge rules adapted from the gate prompt of [ZaynJarvis/zouk-daemon](https://github.com/ZaynJarvis/zouk-daemon) 0.15.0 | source: `packages/daemon/src/listen-judge.mjs` | MIT |
| Pi ([earendil-works/pi](https://github.com/earendil-works/pi), `@earendil-works/pi-coding-agent`, `pi-ai`) | release: `node_modules/@earendil-works/` | MIT |
| DeerFlow brand mark derived from [bytedance/deer-flow](https://github.com/bytedance/deer-flow) (`frontend/public/images/deer.svg`) | source: `packages/console/console/brand/deerflow.svg` | MIT |

`npm ls --omit=dev --all` lists the exact npm dependency tree of a checkout.
