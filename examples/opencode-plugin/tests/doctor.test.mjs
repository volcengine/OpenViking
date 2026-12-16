import test from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const DOCTOR = fileURLToPath(new URL("../scripts/ov-memory-doctor.mjs", import.meta.url))

function runDoctor(home) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("OPENVIKING_")))
  const run = spawnSync(process.execPath, [DOCTOR, "--offline", "--json"], {
    cwd: home,
    // Only node on PATH, so the `opencode --version` probe never starts a real host.
    env: { ...env, HOME: home, USERPROFILE: home, PATH: dirname(process.execPath) },
    encoding: "utf8",
  })
  const report = JSON.parse(run.stdout)
  const install = report.sections.find((section) => section.title === "Plugin install")
  return {
    report,
    findings: install.findings,
    problems: install.findings.filter((f) => f.level === "fail" || f.level === "warn"),
  }
}

function withHome(fn) {
  const home = mkdtempSync(join(tmpdir(), "ov-opencode-doctor-"))
  try {
    return fn(home)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

test("on a machine without the plugin the doctor fails the install checks", () => withHome((home) => {
  const { report, problems } = runDoctor(home)
  assert.equal(report.harness, "opencode")
  assert.ok(problems.some((f) => f.level === "fail" && f.title === "OpenCode does not load this plugin"), JSON.stringify(problems))
}))

test("a directory-plugin install reports no install problem", () => withHome((home) => {
  const plugins = join(home, ".config", "opencode", "plugins")
  mkdirSync(join(plugins, "openviking"), { recursive: true })
  writeFileSync(join(plugins, "openviking", "index.mjs"), "")
  // The installer's MCP fallback, in a file with a comment and a trailing comma.
  writeFileSync(join(home, ".config", "opencode", "opencode.json"),
    '{\n  // kept by the user\n  "mcp": { "openviking": { "type": "local", "command": ["node", "mcp-proxy.mjs"] }, },\n}\n')
  const { report, problems } = runDoctor(home)
  assert.equal(report.harness, "opencode")
  assert.deepEqual(problems, [])
}))

test("a wrapper beside the directory plugin is reported as loading the plugin twice", () => withHome((home) => {
  const plugins = join(home, ".config", "opencode", "plugins")
  mkdirSync(join(plugins, "openviking"), { recursive: true })
  writeFileSync(join(plugins, "openviking", "index.mjs"), "")
  writeFileSync(join(plugins, "openviking.js"), 'export { OpenVikingPlugin, default } from "./openviking/index.mjs"\n')
  writeFileSync(join(home, ".config", "opencode", "opencode.json"),
    '{\n  "mcp": { "openviking": { "type": "local", "command": ["node", "mcp-proxy.mjs"] } }\n}\n')
  const { findings, problems } = runDoctor(home)
  assert.ok(problems.some((f) => f.level === "fail" && f.title === "OpenCode loads this plugin twice"), JSON.stringify(problems))
  assert.equal(findings.some((f) => f.level === "ok" && f.title.includes("MCP server 'openviking' is registered")), false)
}))

test("a wrapper without the directory plugin fails the install check", () => withHome((home) => {
  const plugins = join(home, ".config", "opencode", "plugins")
  mkdirSync(plugins, { recursive: true })
  writeFileSync(join(plugins, "openviking.js"), 'export { OpenVikingPlugin, default } from "./openviking/index.mjs"\n')
  writeFileSync(join(home, ".config", "opencode", "opencode.json"),
    '{\n  "mcp": { "openviking": { "type": "local", "command": ["node", "mcp-proxy.mjs"] } }\n}\n')
  const { problems } = runDoctor(home)
  assert.ok(problems.some((f) => f.level === "fail" && f.title.includes("loads a plugin that is not on disk")), JSON.stringify(problems))
}))

test("a stale wrapper plus the npm package mentions both entries", () => withHome((home) => {
  const plugins = join(home, ".config", "opencode", "plugins")
  mkdirSync(plugins, { recursive: true })
  writeFileSync(join(plugins, "openviking.js"), 'export { OpenVikingPlugin, default } from "./openviking/index.mjs"\n')
  writeFileSync(join(home, ".config", "opencode", "opencode.json"),
    JSON.stringify({ plugin: ["@openviking/opencode-plugin"], mcp: { openviking: { type: "local", command: ["node", "mcp-proxy.mjs"] } } }))
  const { problems } = runDoctor(home)
  const stale = problems.find((f) => f.level === "fail" && f.title.includes("loads a plugin that is not on disk"))
  assert.ok(stale, JSON.stringify(problems))
  assert.match(stale.detail, /@openviking\/opencode-plugin/)
  assert.doesNotMatch(stale.fix, /remove @openviking/)
}))

test("a directory plugin plus the npm package is reported as loading the plugin twice", () => withHome((home) => {
  const plugins = join(home, ".config", "opencode", "plugins")
  mkdirSync(join(plugins, "openviking"), { recursive: true })
  writeFileSync(join(plugins, "openviking", "index.mjs"), "")
  writeFileSync(join(home, ".config", "opencode", "opencode.json"),
    JSON.stringify({ plugin: ["@openviking/opencode-plugin"], mcp: { openviking: { type: "local", command: ["node", "mcp-proxy.mjs"] } } }))
  const { problems } = runDoctor(home)
  assert.ok(problems.some((f) => f.level === "fail" && f.title === "OpenCode loads this plugin twice"), JSON.stringify(problems))
}))

test("wrapper, directory and npm conflicts in one failure name every entry and fix", () => withHome((home) => {
  const plugins = join(home, ".config", "opencode", "plugins")
  mkdirSync(join(plugins, "openviking"), { recursive: true })
  writeFileSync(join(plugins, "openviking", "index.mjs"), "")
  writeFileSync(join(plugins, "openviking.js"), 'export { OpenVikingPlugin, default } from "./openviking/index.mjs"\n')
  writeFileSync(join(home, ".config", "opencode", "opencode.json"),
    JSON.stringify({ plugin: ["@openviking/opencode-plugin"], mcp: { openviking: { type: "local", command: ["node", "mcp-proxy.mjs"] } } }))
  const { problems } = runDoctor(home)
  const duplicate = problems.find((f) => f.level === "fail" && f.title === "OpenCode loads this plugin twice")
  assert.ok(duplicate, JSON.stringify(problems))
  assert.match(duplicate.detail, /openviking\.js/)
  assert.match(duplicate.detail, /@openviking\/opencode-plugin/)
  assert.match(duplicate.fix, /openviking\.js/)
  assert.match(duplicate.fix, /@openviking\/opencode-plugin/)
}))

test("an npm-package install reports no install problem", () => withHome((home) => {
  mkdirSync(join(home, ".config", "opencode"), { recursive: true })
  const config = join(home, ".config", "opencode", "opencode.json")
  writeFileSync(config, JSON.stringify({ plugin: ["@openviking/opencode-plugin"] }))
  assert.deepEqual(runDoctor(home).problems, [])
  // OpenCode also accepts a [spec, options] pair and an object naming the package.
  writeFileSync(config, JSON.stringify({ plugin: [["@openviking/opencode-plugin@latest", {}]] }))
  assert.deepEqual(runDoctor(home).problems, [])
  writeFileSync(config, JSON.stringify({ plugins: [{ package: "@openviking/opencode-plugin" }] }))
  assert.deepEqual(runDoctor(home).problems, [])
}))
