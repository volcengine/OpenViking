import test from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { injectV2Context, startV2Plugin } from "../lib/v2-plugin.mjs"
import { resolveV2MemoryBudget } from "../lib/context-budget.mjs"
import { estimateContextTokens } from "../../agent-hook-plugin/lib/context-budget.mjs"
import { readRequestBody, scrubOpenVikingEnv, withMockOpenViking, writeJson } from "../../memory-plugin-shared/testing/support.mjs"

const pluginRoot = fileURLToPath(new URL("..", import.meta.url))
const BUNDLED_SKILLS = ["openviking-memory", "openviking-rule-search", "openviking-skills", "ov-experience-memory", "ov-memory-doctor"]

// Every path the plugin writes or reads points into a fresh directory, and the
// server is a loopback mock.
async function withPluginEnv(url, fn, plugin = {}) {
  const restore = scrubOpenVikingEnv()
  const dir = await mkdtemp(join(tmpdir(), "ov-oc-v2-"))
  try {
    const ovcli = join(dir, "ovcli.conf")
    await writeFile(ovcli, JSON.stringify({ url, plugin: { dataDir: join(dir, "data"), repoContext: false, ...plugin } }))
    Object.assign(process.env, {
      OPENVIKING_CLI_CONFIG_FILE: ovcli,
      OPENVIKING_CONFIG_FILE: join(dir, "ov.conf"),
      OPENVIKING_HOME: join(dir, "home"),
      OPENVIKING_HOOK_STATE_DIR: join(dir, "hook-state"),
      OPENVIKING_PENDING_DIR: join(dir, "pending"),
      OPENVIKING_STATE_DIR: join(dir, "state"),
      HOME: join(dir, "home"),
    })
    return await fn(dir)
  } finally {
    restore()
    await rm(dir, { recursive: true, force: true })
  }
}

function contextFixture({ messages = [], events = [] } = {}) {
  const hooks = {}
  const registered = []
  const skillSources = []
  return {
    hooks,
    registered,
    skillSources,
    ctx: {
      skill: {
        transform: async (callback) => callback({
          list: () => skillSources,
          get: (id) => skillSources.find((skill) => skill.id === id),
          add: (skill) => skillSources.push(skill),
        }),
      },
      location: { directory: "/repo/a" },
      mcp: {
        transform: async (callback) => callback({
          get: () => undefined,
          set: (name, config) => registered.push([name, config]),
        }),
      },
      tool: { hook: async (name, fn) => { hooks[name] = fn } },
      session: {
        hook: async (name, fn) => { hooks[name] = fn },
        context: async () => messages,
        get: async ({ sessionID }) => ({ data: { id: sessionID, location: { directory: "/repo/a" } } }),
      },
      event: { subscribe: () => (async function* replay() { yield* events })() },
    },
  }
}

const unreachable = "http://127.0.0.1:9"

test("v2 budgets the resolved model, system, tools and historical injections", async () => {
  const ctx = { model: { list: async () => ({ data: [{ providerID: "p", id: "small", limit: { context: 1000, input: 600, output: 100 } }] }) } }
  const event = { model: { providerID: "p", modelID: "small" }, system: [], messages: [], tools: [] }
  const budget = await resolveV2MemoryBudget(ctx, event)
  assert.ok(budget > 500 && budget <= 600)
  assert.equal(await resolveV2MemoryBudget({}, event), undefined)
  const metadata = { openviking: { context: ["old memory", "oversized ".repeat(100)] } }
  const messages = [{ role: "user", content: [{ type: "text", text: "question" }], metadata }]
  injectV2Context({ messages }, { getRepoSystemPrompt: () => "" }, 40)
  assert.match(messages[0].content[0].text, /old memory/)
  assert.doesNotMatch(messages[0].content[0].text, /oversized/)
  assert.equal(metadata.openviking.context.length, 2)
});

test("startV2Plugin registers the MCP server, the bundled skills and the v2 hooks", async () => {
  await withPluginEnv(unreachable, async () => {
    const { ctx, hooks, registered, skillSources } = contextFixture()
    const cleanup = await startV2Plugin(ctx, { pluginRoot })
    assert.deepEqual(skillSources.map((skill) => skill.id).sort(), BUNDLED_SKILLS)
    for (const skill of skillSources) {
      assert.ok(skill.description.length > 20 && !skill.description.includes("\n"))
      assert.match(skill.content, /^\s*# /)
    }
    assert.equal(registered[0][0], "openviking")
    assert.equal(registered[0][1].codemode, false)
    assert.deepEqual(Object.keys(hooks).sort(), ["compaction", "context", "execute.after", "execute.before", "prompt"])
    await cleanup()
  })
})

test("v2 defers recall until the model is resolved and rechecks retries without mutating stored metadata", async () => {
  let searches = 0
  let profileReads = 0
  await withMockOpenViking(async (req, res) => {
    if (req.url.includes("/search/")) {
      searches++
      await readRequestBody(req)
      writeJson(res, { status: "ok", result: { rendered: "remember the build command ".repeat(40), entries: [], stats: {} } })
    } else if (req.url.includes("/content/read")) {
      profileReads++
      writeJson(res, { status: "ok", result: "- profile prefers concise answers" })
    } else writeJson(res, { status: "ok", result: {} })
  }, async url => {
    await withPluginEnv(url, async () => {
      const { ctx, hooks } = contextFixture()
      const models = [
        { providerID: "p", id: "large", limit: { context: 5000, output: 100 } },
        { providerID: "p", id: "small", limit: { context: 1, output: 0 } },
        { providerID: "p", id: "profile-only", limit: { context: 0, output: 0 } },
      ]
      ctx.model = { list: async () => ({ data: models }) }
      const cleanup = await startV2Plugin(ctx, { pluginRoot })
      const prompt = { sessionID: "s1", messageID: "m1", prompt: { text: "how do we build the project?" } }
      await hooks.prompt(prompt)
      assert.equal(searches, 0)
      const stored = structuredClone(prompt.metadata)
      const event = { sessionID: "s1", model: { providerID: "p", modelID: "large" }, system: [], messages: [
        { role: "user", content: [{ type: "text", text: prompt.prompt.text }], metadata: prompt.metadata },
      ] }
      await hooks.context(event)
      assert.ok(searches > 0)
      assert.match(event.messages[0].content[0].text, /remember the build command/)
      assert.deepEqual(prompt.metadata, stored)
      const count = searches
      const reads = profileReads
      const profile = event.messages[0].content[0].text.match(/<openviking-context source="session-start">[\s\S]*?<\/openviking-context>/)[0]
      const baseMessages = structuredClone(event.messages)
      baseMessages[0].content = baseMessages[0].content.filter(part => part.metadata?.openviking !== true)
      models[2].limit.context = estimateContextTokens([event.system, baseMessages, event.tools])
        + estimateContextTokens(profile + "\n\n")
        + estimateContextTokens({ type: "text", text: "", metadata: { openviking: true } }) + 16
      event.model.modelID = "profile-only"
      await hooks.context(event)
      assert.match(event.messages[0].content[0].text, /profile prefers concise answers/)
      assert.doesNotMatch(event.messages[0].content[0].text, /remember the build command/)
      assert.equal(searches, count)
      assert.equal(profileReads, reads)
      event.model.modelID = "small"
      await hooks.context(event)
      assert.equal(event.messages[0].content.length, 1)
      assert.equal(event.messages[0].content[0].text, prompt.prompt.text)
      assert.equal(searches, count)
      assert.equal(profileReads, reads)
      event.model.modelID = "large"
      await hooks.context(event)
      assert.match(event.messages[0].content[0].text, /remember the build command/)
      assert.equal(searches, count)
      await cleanup()
    })
  })
})

for (const disabled of [false, true]) {
  test(`bundled skills follow MCP registration when transforms run after setup, disabled=${disabled}`, async () => {
    await withPluginEnv(unreachable, async () => {
      const { ctx } = contextFixture()
      const transforms = []
      ctx.mcp.transform = async (callback) => { transforms.push(callback) }
      ctx.skill.transform = async (callback) => { transforms.push(callback) }
      const cleanup = await startV2Plugin(ctx, { pluginRoot })
      const [mcp, skill] = transforms
      const skills = new Map()
      mcp({ get: () => (disabled ? { disabled: true } : undefined), set: () => {} })
      skill({ list: () => [...skills.values()], get: (id) => skills.get(id), add: (value) => skills.set(value.id, value) })
      assert.deepEqual([...skills.keys()].sort(), disabled ? [] : BUNDLED_SKILLS)
      await cleanup()
    })
  })
}

test("existing skills override bundled skills by ID or name", async () => {
  await withPluginEnv(unreachable, async () => {
    const { ctx, skillSources } = contextFixture()
    skillSources.push(
      { id: "project-memory", name: "openviking-memory", path: "/p/SKILL.md", content: "" },
      { id: "openviking-skills", name: "Custom skills", path: "/q/SKILL.md", content: "" },
    )
    const cleanup = await startV2Plugin(ctx, { pluginRoot })
    assert.deepEqual(skillSources.map((skill) => skill.id).sort(), [
      "openviking-rule-search", "openviking-skills", "ov-experience-memory", "ov-memory-doctor", "project-memory",
    ])
    await cleanup()
  })
})

test("tool hooks apply the flow's deny, session fill and notice", async () => {
  await withPluginEnv(unreachable, async () => {
    const { ctx, hooks } = contextFixture()
    const cleanup = await startV2Plugin(ctx, { pluginRoot })
    await assert.rejects(
      () => hooks["execute.before"]({ sessionID: "ses_1", tool: "read", input: { filePath: "viking://resources/a" } }),
      /openviking_read/,
    )
    const input = { query: "x" }
    await hooks["execute.before"]({ sessionID: "ses_1", tool: "openviking_session_history", input })
    assert.equal(input.session, "oc-ses_1")

    const original = [{ type: "text", text: "out" }, { type: "image", data: "x" }]
    const result = { content: structuredClone(original) }
    await hooks["execute.after"]({ status: "completed", sessionID: "ses_1", tool: "shell", input: { command: "cat viking://resources/a" }, result })
    assert.deepEqual(result.content.slice(0, 2), original)
    assert.match(result.content[2].text, /openviking_read/)
    await cleanup()
  })
})

test("prompt context reaches the user message once, with only the newest start block", () => {
  const start = '<openviking-context source="session-start">\nprofile\n</openviking-context>'
  const older = { role: "user", content: [{ type: "text", text: start, metadata: { openviking: true } }] }
  const message = { role: "user", content: [{ type: "text", text: "q" }], metadata: { openviking: { context: [start] } } }
  const event = { system: [], messages: [older, message] }
  const repoContext = { getRepoSystemPrompt: () => "repo prompt" }
  injectV2Context(event, repoContext)
  injectV2Context(event, repoContext)
  assert.equal(message.content.length, 2)
  assert.equal(message.content[0].text, start)
  assert.deepEqual(older.content, [])
  assert.deepEqual(event.system, [{ type: "text", text: "repo prompt" }])
})

test("execution ends capture each message once and session deletion commits", async () => {
  const bodies = []
  await withMockOpenViking(async (req, res) => {
    const body = await readRequestBody(req)
    if (req.method !== "GET") bodies.push([req.method, new URL(req.url, "http://x").pathname, body])
    writeJson(res, { status: "ok", result: {} })
  }, async (url) => {
    await withPluginEnv(url, async () => {
      const done = { id: "ses_a", type: "session.execution.succeeded", data: { sessionID: "ses_a" } }
      const { ctx } = contextFixture({
        messages: [
          { id: "msg_user", type: "user", text: "question" },
          { id: "msg_assistant", type: "assistant", content: [{ type: "text", text: "answer" }] },
        ],
        events: [
          { type: "session.created", data: { sessionID: "ses_a", location: { directory: "/repo/a" } } },
          { type: "session.created", data: { sessionID: "ses_b", location: { directory: "/repo/b" } } },
          done,
          { type: "session.execution.succeeded", data: { sessionID: "ses_b" } },
          done,
          { type: "session.deleted", data: { sessionID: "ses_a" } },
        ],
      })
      const cleanup = await startV2Plugin(ctx, { pluginRoot })
      await cleanup()
    })
  })
  const writes = bodies.filter(([, path]) => path.includes("/messages"))
  assert.equal(writes.length, 1)
  assert.match(writes[0][1], /\/sessions\/oc-ses_a\/messages/)
  assert.deepEqual(writes[0][2].messages.map((message) => message.role), ["user", "assistant"])
  assert.ok(bodies.some(([method, path]) => method === "POST" && path === "/api/v1/sessions/oc-ses_a/commit"))
  assert.ok(!bodies.some(([, path]) => path.includes("ses_b")))
})

test("dispose commits a session that captured something", async () => {
  const bodies = []
  await withMockOpenViking(async (req, res) => {
    await readRequestBody(req)
    if (req.method !== "GET") bodies.push([req.method, new URL(req.url, "http://x").pathname])
    writeJson(res, { status: "ok", result: {} })
  }, async (url) => {
    await withPluginEnv(url, async () => {
      const { ctx } = contextFixture({
        messages: [{ id: "msg_user", type: "user", text: "question" }],
        events: [{ type: "session.execution.succeeded", data: { sessionID: "ses_a" } }],
      })
      await (await startV2Plugin(ctx, { pluginRoot }))()
    })
  })
  assert.ok(bodies.some(([, path]) => path.includes("/sessions/oc-ses_a/messages")))
  assert.ok(bodies.some(([method, path]) => method === "POST" && path === "/api/v1/sessions/oc-ses_a/commit"))
})
