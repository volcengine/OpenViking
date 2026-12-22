import test from "node:test"
import assert from "node:assert/strict"
import {
  buildGuardMessage,
  buildGuardNotice,
  denyCursorPermission,
  denyHookSpecificOutput,
  evaluateUriGuard,
  evaluateUriNotice,
  findVikingUri,
  findVikingUriInValue,
  isOvCommandArgument,
  isSkillUri,
  noticeHookSpecificOutput,
  normalizeToolName,
  preToolUseOutput,
  readToolEvent,
} from "../agent-hook-plugin/lib/uri-guard.mjs"

test("findVikingUri detects common path and URI argument keys", () => {
  assert.equal(findVikingUri({ filePath: "viking://resources/a.md" }), "viking://resources/a.md")
  assert.equal(findVikingUri({ file_path: "viking://resources/b.md" }), "viking://resources/b.md")
  assert.equal(findVikingUri({ target_uri: "viking://resources/c/" }), "viking://resources/c/")
  assert.equal(findVikingUri({ path: "/tmp/file.md" }), null)
})

test("findVikingUri detects nested command strings", () => {
  assert.equal(
    findVikingUri({ args: { command: "cat viking://resources/project/file.md" } }),
    "viking://resources/project/file.md",
  )
  assert.equal(
    findVikingUriInValue(["grep", "needle", "viking://resources/project/"]),
    "viking://resources/project/",
  )
})

test("buildGuardMessage names replacement tool and example", () => {
  const message = buildGuardMessage("viking://resources/project/file.md", {
    tool: "openviking_read",
    example: 'openviking_read(uri="viking://resources/project/file.md")',
  })

  assert.match(message, /virtual paths/)
  assert.match(message, /Use openviking_read instead/)
  assert.match(message, /Example:/)
})

test("evaluateUriGuard denies a guarded tool and passes everything else", () => {
  const denied = evaluateUriGuard("Read", { file_path: "viking://resources/a.md" })
  assert.equal(denied?.uri, "viking://resources/a.md")
  assert.match(denied?.reason ?? "", /Use OpenViking MCP read instead/)
  assert.match(denied?.reason ?? "", /Example: read\(uri="viking:\/\/resources\/a\.md"\)/)

  assert.equal(evaluateUriGuard("Read", { file_path: "/tmp/a.md" }), null)
  assert.equal(evaluateUriGuard("Task", { file_path: "viking://resources/a.md" }), null)
  assert.equal(evaluateUriGuard("Write", { file_path: "viking://resources/a.md", content: "x" })?.uri, "viking://resources/a.md")
  assert.equal(evaluateUriGuard("Write", { file_path: "/tmp/a.md", content: "see viking://resources/a.md" }), null)
})

test("a shell command that carries a viking:// URI gets a notice, never a deny", () => {
  for (const [tool, input] of [
    ["Bash", { command: "cat viking://resources/a.md" }],
    ["RunCommand", { command: "ov status && cat viking://resources/a.md" }],
    ["shell", { command: ["curl", "-d", "{\"uri\":\"viking://resources/a.md\"}", "http://127.0.0.1:1933"] }],
  ]) {
    assert.equal(evaluateUriGuard(tool, input), null, tool)
    const notice = evaluateUriNotice(tool, input)
    assert.equal(notice?.uri, "viking://resources/a.md", tool)
    assert.match(notice?.reason ?? "", /ignore this notice/, tool)
  }
  assert.equal(evaluateUriNotice("Bash", { command: "cat /tmp/a.md" }), null)
})

test("a viking:// URI the ov CLI carries is an argument, not a path to report", () => {
  for (const command of [
    "ov read viking://resources/a.md",
    "ov write \"viking://resources/a.md\" --from-file ./a.md",
    "./ov read viking://resources/a.md",
    "~/bin/ov read viking://resources/a.md",
    // The head decides, so a long argument between it and the URI changes nothing.
    `/usr/local/bin/ov add-resource https://example.com/${"x".repeat(120)} --to viking://resources/a`,
    "env OV_PROFILE=dev ov read viking://resources/a.md",
    "sudo -u alice ov read viking://resources/a.md",
    "xargs -I{} ov write {} --to viking://resources/a.md",
    "echo $(ov read viking://resources/a.md)",
    "bash -c \"ov read viking://resources/a.md\"",
    // Windows: npm installs ov.cmd, and a path with spaces is quoted.
    "ov.cmd read viking://resources/a.md",
    "C:\\Users\\me\\AppData\\Roaming\\npm\\ov.cmd read viking://resources/a.md",
    "$env:APPDATA\\npm\\ov.cmd read viking://resources/a.md",
    "& \"C:\\Program Files\\nodejs\\ov.cmd\" read viking://resources/a.md",
    "& 'C:\\Program Files\\nodejs\\ov.exe' read viking://resources/a.md",
    "\"C:\\Program Files\\nodejs\\OV.EXE\" read viking://resources/a.md",
  ]) {
    assert.equal(evaluateUriGuard("Bash", { command }), null, command)
    assert.equal(evaluateUriNotice("Bash", { command }), null, command)
    assert.equal(isOvCommandArgument(command, command.indexOf("viking://")), true, command)
  }
  assert.equal(evaluateUriNotice("shell", { command: ["ov", "read", "viking://resources/a.md"] }), null)

  // The URI has to belong to the ov command: a second command's URI is still a path.
  const mixed = "ov write viking://resources/a.md && cat viking://resources/b.md"
  assert.equal(evaluateUriNotice("Bash", { command: mixed })?.uri, "viking://resources/b.md")
  for (const command of [
    "cat viking://resources/a.md",
    "cat coverage viking://resources/a.md",
    "cat my.ov viking://resources/a.md",
    "cat ~/ov/notes.md viking://resources/a.md",
    "cat C:\\ov\\notes.md viking://resources/a.md",
    "ov-cli read viking://resources/a.md",
    "sh -c 'cat viking://resources/a.md'",
  ]) {
    assert.equal(isOvCommandArgument(command, command.indexOf("viking://")), false, command)
  }
})

test("a line continuation keeps a multi-line ov command one command", () => {
  for (const command of [
    "ov write \\\n  viking://resources/a.md \\\n  --from-file ./a.md",
    "ov write \\\r\n  viking://resources/a.md",
    "sudo \\\n  ov read viking://resources/a.md",
    "\"ov\" \\\n  read viking://resources/a.md",
    // PowerShell continues a line with a backtick.
    "ov.cmd write `\n  viking://resources/a.md `\n  --from-file .\\a.md",
  ]) {
    assert.equal(evaluateUriNotice("Bash", { command }), null, command)
  }
  // A bare line break still ends the command.
  assert.equal(evaluateUriNotice("Bash", { command: "ov status\ncat viking://resources/a.md" })?.uri, "viking://resources/a.md")
  assert.equal(evaluateUriNotice("Bash", { command: "ov status \\\ncat viking://resources/a.md" }), null)
})

test("a quoted ov command word counts once its quotes are taken off", () => {
  // Past the 80-character lookback only the command head can name ov.
  const command = `"ov" add-resource https://example.com/${"x".repeat(120)} --to viking://resources/a`
  assert.equal(isOvCommandArgument(command, command.indexOf("viking://")), true)
  assert.equal(evaluateUriNotice("Bash", { command }), null)
  const other = `"cat" https://example.com/${"x".repeat(120)} viking://resources/a`
  assert.equal(isOvCommandArgument(other, other.indexOf("viking://")), false)
})

test("a shell tool's description is prose, not part of the command", () => {
  const input = { description: "List viking://resources", command: "ov ls viking://resources" }
  assert.equal(evaluateUriNotice("Bash", input), null)
  assert.equal(evaluateUriNotice("Bash", { description: "List viking://resources", command: "ls /tmp" }), null)
  assert.equal(
    evaluateUriNotice("Bash", { description: "Read it", command: "cat viking://resources/a.md" })?.uri,
    "viking://resources/a.md",
  )
  // A file tool's description is still swept: there a URI may be a location.
  assert.equal(evaluateUriGuard("Read", { description: "viking://resources/a.md" })?.uri, "viking://resources/a.md")
})

test("a command the parse cannot follow keeps its notice", () => {
  const command = `${"$(".repeat(20000)}cat viking://resources/a.md`
  assert.equal(evaluateUriNotice("Bash", { command })?.uri, "viking://resources/a.md")
})

test("a viking:// URI inside an {{ov_privacy:...}} reference is not a path", () => {
  const ref = "{{ov_privacy:alice:viking://~/privacy/credential/github#/values/token}}"
  const command = `ov privacy run --env TOKEN='${ref}' -- sh -c 'gh api user'`
  assert.equal(findVikingUri({ command }), null)
  assert.equal(evaluateUriNotice("Bash", { command }), null)
  assert.equal(evaluateUriNotice("shell", { command: ["ov", "privacy", "run", "--env", `TOKEN=${ref}`] }), null)
  assert.deepEqual(preToolUseOutput({ tool_name: "Bash", tool_input: { command } }), {})
  // A file tool sees the same sweep.
  assert.equal(evaluateUriGuard("Read", { file_path: "/tmp/a.md", note: ref }), null)

  // A bare URI next to a reference still gets the notice, for the bare one.
  const mixed = `ov privacy run --env TOKEN='${ref}' -- sh -c 'cat viking://resources/a.md'`
  assert.equal(evaluateUriNotice("Bash", { command: mixed })?.uri, "viking://resources/a.md")
  assert.equal(evaluateUriNotice("Bash", { command: `cat viking://resources/a.md ${ref}` })?.uri, "viking://resources/a.md")
  assert.equal(evaluateUriGuard("Write", { file_path: "viking://resources/a.md", note: ref })?.uri, "viking://resources/a.md")
})

test("PowerShell tools are shell tools for a host that maps them, and unguarded otherwise", () => {
  const input = { command: "Get-Content viking://resources/a.md" }
  // The shape dsh passes for its Windows `pwsh` tool.
  const hints = { pwsh: { tool: "openviking_read", example: (uri) => `openviking_read(uris="${uri}")` } }
  assert.equal(evaluateUriGuard("pwsh", input, { hints }), null)
  assert.equal(evaluateUriNotice("pwsh", input, { hints })?.uri, "viking://resources/a.md")
  assert.equal(evaluateUriGuard("PowerShell", input, { hints: { powershell: hints.pwsh } }), null)
  assert.equal(evaluateUriNotice("PowerShell", input, { hints: { powershell: hints.pwsh } })?.uri, "viking://resources/a.md")
  // The default table names neither, so hosts that rely on it see no change.
  assert.equal(evaluateUriGuard("PowerShell", input), null)
  assert.equal(evaluateUriNotice("PowerShell", input), null)
})

test("a file tool on a viking:// path is denied, never noticed", () => {
  const input = { file_path: "viking://resources/a.md" }
  assert.equal(evaluateUriGuard("Read", input)?.uri, "viking://resources/a.md")
  assert.equal(evaluateUriNotice("Read", input), null)
  assert.equal(evaluateUriNotice("Task", { command: "viking://resources/a.md" }), null)
})

test("grep's pattern is search text while glob's pattern is a location", () => {
  assert.equal(evaluateUriGuard("Grep", { pattern: "viking://", path: "/repo" }), null)
  assert.equal(
    evaluateUriGuard("Grep", { pattern: "viking://", path: "viking://resources/project/" })?.uri,
    "viking://resources/project/",
  )
  assert.equal(evaluateUriGuard("Glob", { pattern: "viking://resources/**" })?.uri, "viking://resources/**")
})

test("buildGuardNotice names the plugin, the URI, the replacement and the way out", () => {
  const notice = buildGuardNotice("viking://resources/a.md", {
    tool: "openviking_read",
    example: 'openviking_read(uris=["viking://resources/a.md"])',
  })
  assert.match(notice, /OpenViking context plugin/)
  assert.match(notice, /viking:\/\/resources\/a\.md/)
  assert.match(notice, /use openviking_read instead/)
  assert.match(notice, /Example: openviking_read/)
  assert.match(notice, /ignore this notice/)
  assert.doesNotMatch(buildGuardNotice("viking://resources/a.md"), /Example:/)
})

test("evaluateUriGuard takes the host's own replacement tools and examples", () => {
  // The shape pi's adapter passes in.
  const hints = {
    read: { tool: "openviking_read", example: (uri) => `openviking_read(uris=["${uri}"])` },
  }
  const decision = evaluateUriGuard("read", { path: "viking://resources/a.md" }, { hints })
  assert.match(decision?.reason ?? "", /Use openviking_read instead/)
  assert.match(decision?.reason ?? "", /uris=\["viking:\/\/resources\/a\.md"\]/)
  assert.equal(evaluateUriGuard("glob", { pattern: "viking://resources/**" }, { hints }), null)
})

test("deny envelopes carry only the keys their host recognizes", () => {
  assert.deepEqual(denyHookSpecificOutput("because"), {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: "because",
    },
  })
  assert.deepEqual(denyCursorPermission("because"), { permission: "deny", user_message: "because" })
})

test("the notice envelope leaves the permission decision to the host", () => {
  assert.deepEqual(noticeHookSpecificOutput("because"), {
    hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: "because" },
  })
})

test("preToolUseOutput denies file paths, notices shell commands, and passes the rest", () => {
  const denied = preToolUseOutput({ tool_name: "Read", tool_input: { file_path: "viking://resources/a.md" } })
  assert.equal(denied.hookSpecificOutput?.permissionDecision, "deny")

  const noticed = preToolUseOutput({ tool_name: "Bash", tool_input: { command: "cat viking://resources/a.md" } })
  assert.equal(noticed.hookSpecificOutput?.permissionDecision, undefined)
  assert.match(noticed.hookSpecificOutput?.additionalContext ?? "", /ignore this notice/)

  assert.deepEqual(preToolUseOutput({ tool_name: "Bash", tool_input: { command: "ov read viking://resources/a.md" } }), {})
  assert.deepEqual(preToolUseOutput({ tool_name: "Bash", tool_input: { command: "ls" } }), {})
  assert.deepEqual(preToolUseOutput({ tool_name: "Task", tool_input: { prompt: "viking://resources/a.md" } }), {})
  assert.deepEqual(preToolUseOutput(), {})
})

test("readToolEvent accepts each host's spelling", () => {
  const input = { file_path: "/tmp/a.md" }
  for (const event of [
    { tool_name: "Read", tool_input: input },
    { toolName: "Read", toolInput: input },
    { name: "Read", input },
    { tool: "Read", input },
  ]) {
    assert.deepEqual(readToolEvent(event), { toolName: "Read", toolInput: input })
  }
  assert.deepEqual(readToolEvent({}), { toolName: undefined, toolInput: {} })
})

test("normalizeToolName trims and lowercases", () => {
  assert.equal(normalizeToolName(" Read "), "read")
})

test("a write or edit aimed at a skill points at add_skill, not the refused write tool", () => {
  const cases = [
    ["viking://~/skills/pr-review/SKILL.md", 'add_skill(data="<the full SKILL.md text>")'],
    ["viking://user/alice/skills/pr-review", 'add_skill(data="<the full SKILL.md text>")'],
    // Back to the shared root: without target_uri add_skill makes a private copy.
    ["viking://agent/skills/pr-review/SKILL.md", 'add_skill(data="<the full SKILL.md text>", target_uri="viking://agent/skills")'],
    // A helper file changes through a folder upload, not SKILL.md text.
    ["viking://agent/skills/pr-review/scripts/run.sh", 'add_skill(path="<local skill folder or .zip with the changed files>", target_uri="viking://agent/skills")'],
  ]
  for (const [uri, example] of cases) {
    assert.equal(isSkillUri(uri), true, uri)
    const { reason } = evaluateUriGuard("Write", { file_path: uri })
    assert.match(reason, /Use OpenViking MCP add_skill instead\./, uri)
    assert.ok(reason.includes(`Example: ${example}`), `${uri}: ${reason}`)
  }
  const { reason: edit } = evaluateUriGuard("Edit", { file_path: "viking://agent/skills/pr-review/SKILL.md" })
  assert.ok(edit.includes('add_skill(data="<the full edited SKILL.md text>", target_uri="viking://agent/skills")'), edit)

  assert.equal(isSkillUri("viking://resources/skills/notes.md"), false)
  const { reason } = evaluateUriGuard("Write", { file_path: "viking://~/notes/todo.md" })
  assert.match(reason, /Use OpenViking MCP write instead\./)
})
