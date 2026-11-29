import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { once } from "node:events"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { setTimeout } from "node:timers/promises"
import { fileURLToPath } from "node:url"

const host = process.env.OPENVIKING_TEST_OPENCODE_V2
const root = fileURLToPath(new URL("../../../", import.meta.url))

test("the documented OpenCode 2 source install lists one OpenViking plugin", {
  skip: !host && "Set OPENVIKING_TEST_OPENCODE_V2 to the OpenCode 2 CLI path",
}, async () => {
  const home = mkdtempSync(join(tmpdir(), "ov-opencode-source-"))
  const config = join(home, ".config")
  const project = join(home, "project")
  mkdirSync(project)
  const env = {
    PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: config,
    XDG_CACHE_HOME: join(home, "cache"), XDG_DATA_HOME: join(home, "data"), XDG_STATE_HOME: join(home, "state"),
  }

  let server
  try {
    // Run the guide's first source-install recipe and use its actual config example.
    const guide = readFileSync(new URL("../INSTALL-ZH.md", import.meta.url), "utf8")
      .split("## 安装方式三：源码安装")[1].split("\n## ")[0]
    const [, commands] = guide.match(/```bash\n(node [\s\S]*?)```/)
    execFileSync("bash", ["-e", "-c", commands], { cwd: root, env, timeout: 30000 })
    const example = guide.match(/```json\n([\s\S]*?)```/)
    if (example) writeFileSync(join(config, "opencode", "opencode.json"), example[1])

    // Extensions reads this inventory. A cold location activates plugins asynchronously.
    const password = "source-install-test"
    server = spawn(host, ["serve", "--hostname", "127.0.0.1", "--port", "0"], {
      cwd: project, env: { ...env, OPENCODE_SERVER_PASSWORD: password }, stdio: ["ignore", "pipe", "inherit"],
    })
    await once(server, "spawn")
    const signal = AbortSignal.timeout(15000)
    const lines = createInterface({ input: server.stdout, signal })
    let url
    for await (const line of lines) {
      url = line.match(/^server listening on (http:\/\/\S+)$/)?.[1]
      if (url) break
    }
    assert.ok(url, "OpenCode did not report its listening address")
    const headers = { Authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}` }
    let local = []
    for (let attempt = 0; attempt < 100 && !local.length; attempt++) {
      const response = await fetch(`${url}/api/plugin`, { headers, signal })
      assert.equal(response.status, 200)
      local = (await response.json()).data.filter((plugin) => plugin.source.type === "local")
      if (!local.length) await setTimeout(50, undefined, { signal })
    }
    assert.equal(local.length, 1, `Expected one local plugin, got ${local.map((plugin) => plugin.source.path).join(", ")}`)
    assert.equal(local[0].id, "openviking")
    assert.equal(local[0].state.status, "active", JSON.stringify(local[0]))
  } finally {
    if (server?.pid && server.exitCode === null && server.signalCode === null) {
      const exited = once(server, "exit")
      server.kill()
      await exited
    }
    rmSync(home, { recursive: true, force: true })
  }
})
