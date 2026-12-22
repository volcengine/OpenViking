import { resolveConfig } from "./config.mjs";
import { promptText } from "./decode.mjs";
import host from "./host.mjs";
import { fillHistorySession, mountOpenVikingMcp } from "./mcp.mjs";
import {
  collectDeniedOvTools,
  createSessionPolicyStore,
  isOvBundledSkill,
  isOvInjectedMessage,
  isOvMcpTool,
  isOvWriteTool,
} from "./policy.mjs";
import { CREDENTIAL_ENV_VARS, loadCredentialFiles } from "./shared/credentials.mjs";
import { runStage } from "./shared/flow/index.mjs";
import { mountOpenVikingSkills } from "./skills.mjs";
import { createUriGuards } from "./uri-guard.mjs";

export const name = "openviking-memory";
export const inject = ["agents", "sessions", "tools"];

const CAPTURED_EVENTS = new Set(["user/message", "assistant/message", "tool/call", "tool/result"]);
const WRITE_EVENTS = new Set(["session/event", "compaction/start", "session/dispose"]);

export function apply(ctx, input = {}) {
  const config = resolveConfig(input);
  const log = message => ctx.logger?.debug?.(`[openviking:dsh] ${message}`);
  // True while the only thing behind `config` is the built-in default
  // (http://127.0.0.1:1933, no key): no ovcli.conf/ov.conf on disk, no
  // connection environment, and nothing in the host patch. Resolutions from
  // that state are provisional; the MCP bridge below is not mounted on them.
  // Re-checked on every session event via configFor.
  const configSourcesPresent = () => {
    const { cliPath, ovPath } = loadCredentialFiles(process.env);
    if (cliPath || ovPath) return true;
    if (input.apiKey || input.endpoint || input.account || input.user || input.peerId
      || input.authMode || input.auth_mode) return true;
    return CREDENTIAL_ENV_VARS.some(name => Boolean(process.env[name]?.trim()));
  };
  let awaitingConfig = !configSourcesPresent();
  // Set in the mount section at the end of apply; called once, when a real
  // config source shows up after a default-only boot.
  let mountDeferredMcp = null;
  // Rebuilt from the host input for the session's directory, not the config
  // merged for boot's cwd.
  const configs = new Map();
  const configFor = cwd => {
    if (awaitingConfig && configSourcesPresent()) {
      awaitingConfig = false;
      configs.clear();
      log("config source appeared after boot — re-resolving from it");
      mountDeferredMcp?.();
    }
    if (!configs.has(cwd)) configs.set(cwd, resolveConfig(input, process.env, cwd));
    return configs.get(cwd);
  };

  const policyStore = createSessionPolicyStore({ sessions: ctx.sessions });
  const policyFor = session => (session?.id ? policyStore.getSessionPolicy(session.id, session) : "normal");

  const liveAgents = new Set();
  const agentPolicyState = new Map();
  let syncingTools = false;

  const disposeAgentPolicy = agent => {
    const prev = agentPolicyState.get(agent);
    if (!prev) return;
    agentPolicyState.delete(agent);
    try { prev.dispose(); } catch { /* ignore */ }
  };

  function syncAgentPolicy(agent) {
    if (!agent?.ctx?.tools || !agent.session) return;
    const mode = policyFor(agent.session);
    if (mode === "normal") {
      disposeAgentPolicy(agent);
      return;
    }
    let available = [];
    try { available = ctx.tools?.getAll?.(agent) || []; } catch { /* root may not be ready */ }
    const deny = collectDeniedOvTools(mode, available);
    const deniedKey = deny.join(",");
    const prev = agentPolicyState.get(agent);
    if (prev && prev.mode === mode && prev.deniedKey === deniedKey) return;

    syncingTools = true;
    try {
      disposeAgentPolicy(agent);
      const dispose = agent.ctx.effect(() => {
        const cleanups = [];
        if (deny.length > 0 && typeof agent.ctx.tools.restrict === "function") {
          cleanups.push(agent.ctx.tools.restrict({ deny }));
        }
        if (typeof agent.ctx.tools.guard === "function") {
          cleanups.push(agent.ctx.tools.guard(exec => {
            const currentMode = policyFor(exec.agent?.session ?? agent.session);
            if (currentMode === "off") {
              if (isOvMcpTool(exec.name)) {
                return { reason: "Blocked by OpenViking privacy mode (off): all OpenViking tools are disabled for this session." };
              }
              if (exec.name === "skill" && isOvBundledSkill(exec.arguments?.name)) {
                return { reason: `Blocked by OpenViking privacy mode (off): OpenViking skill "${exec.arguments.name}" is disabled for this session.` };
              }
            } else if (currentMode === "read-only" && isOvMcpTool(exec.name) && isOvWriteTool(exec.name, exec.definition)) {
              return { reason: `Blocked by OpenViking privacy mode (read-only): write tool "${exec.name}" is disabled for this session.` };
            }
            return undefined;
          }));
        }
        return () => {
          for (let i = cleanups.length - 1; i >= 0; i -= 1) {
            try { cleanups[i](); } catch { /* ignore */ }
          }
        };
      }, `openvikingMemory.policy(${mode})`);
      agentPolicyState.set(agent, { mode, deniedKey, dispose });
    } finally {
      syncingTools = false;
    }
  }

  const syncAllAgents = () => {
    for (const agent of [...liveAgents]) syncAgentPolicy(agent);
  };

  function trackAgent(agent) {
    if (!agent || liveAgents.has(agent)) return;
    liveAgents.add(agent);
    agent.ctx.effect(() => () => {
      liveAgents.delete(agent);
      disposeAgentPolicy(agent);
    }, "openvikingMemory.trackAgent()");
    syncAgentPolicy(agent);
  }

  for (const agent of ctx.agents?.list?.() || []) trackAgent(agent);

  const offPolicyChange = policyStore.onChange(syncAllAgents);
  ctx.effect(() => () => {
    offPolicyChange();
    for (const agent of [...agentPolicyState.keys()]) disposeAgentPolicy(agent);
    liveAgents.clear();
  }, "openvikingMemory.disposePolicies()");

  ctx.on("tools/change", () => {
    if (!syncingTools) syncAllAgents();
  });

  const service = {
    getSessionPolicy: (sessionId, session) => policyStore.getSessionPolicy(sessionId, session),
    getOwnSessionPolicy: (sessionId, session) => policyStore.getOwnPolicy(sessionId, session),
    setSessionPolicy: (sessionId, mode) => policyStore.setSessionPolicy(sessionId, mode),
    clearSessionPolicy: sessionId => policyStore.clearSessionPolicy(sessionId),
    registerPolicyResolver: resolver => policyStore.registerPolicyResolver(resolver),
    onPolicyChange: listener => policyStore.onChange(listener),
    getPolicySnapshot: () => ({
      overrides: policyStore.snapshot(),
      liveAgents: [...liveAgents].map(agent => ({
        sessionId: agent.session?.id,
        parentSession: agent.session?.header?.parentSession ?? null,
        origin: agent.session?.header?.origin ?? null,
        policy: policyFor(agent.session),
      })),
    }),
  };
  if (typeof ctx.provide === "function") {
    ctx.provide("openvikingMemory", service);
    ctx.effect(() => () => {
      if (ctx.get?.("openvikingMemory") === service) ctx.set?.("openvikingMemory", undefined);
    }, "openvikingMemory.disposeService()");
  }

  // Called synchronously from the listeners: the flow's session lock keeps
  // calls for one session in the order they were made.
  const inFlight = new Map();
  const run = (event, session, extra = {}) => {
    const mode = policyFor(session);
    if (mode === "off") return Promise.resolve({});
    if (mode === "read-only" && WRITE_EVENTS.has(event)) return Promise.resolve({});

    const cwd = session?.header?.cwd || process.cwd();
    const baseCfg = configFor(cwd);
    const effectiveCfg = mode === "read-only"
      ? { ...baseCfg, autoCapture: false, syncTurns: false }
      : baseCfg;
    const payload = { session_id: session?.id, cwd, subagent: session?.header?.origin === "subagent", ...extra };
    const pending = runStage(host, event, payload, { cfg: effectiveCfg }).catch(error => {
      log(`${event} ${error instanceof Error ? error.message : String(error)}`);
      return {};
    });
    const list = inFlight.get(session?.id) || new Set();
    inFlight.set(session?.id, list.add(pending));
    pending.finally(() => { list.delete(pending); if (!list.size) inFlight.delete(session?.id); });
    return pending;
  };
  const open = new Map();
  const end = session => (open.delete(session.id) ? run("session/dispose", session) : undefined);
  ctx.effect(() => () => Promise.all([...open.values()].map(end)), "openvikingMemory.endSessions()");

  // DSH 0.1.5 and earlier emit `agent/created` without `source`.
  let unsupported = false;
  const started = new WeakSet();
  // The listener must resolve to undefined: any other value bails the serial
  // dispatch and skips the listeners registered after this one. AgentLoop holds
  // queued input until it settles.
  ctx.on("agent/created", async ({ agent, source, signal }) => {
    if (source === undefined) {
      if (!unsupported) ctx.logger?.warn?.("[openviking:dsh] this DeepSeek Harness version is not supported (needs 0.1.7-rc.2 or later); the OpenViking plugin stays off");
      unsupported = true;
      return undefined;
    }
    if (unsupported || started.has(agent)) return undefined;
    started.add(agent);
    trackAgent(agent);
    open.set(agent.session.id, agent.session);
    agent.ctx.effect(() => () => end(agent.session), "openvikingMemory.endSession()");
    if (policyFor(agent.session) === "off") return undefined;
    await untilAborted((async () => {
      const output = await run("agent/created", agent.session, { resumed: source, idle: agent.status === "idle" });
      const message = host.emit("agent/created", output);
      if (message && !signal?.aborted && agent.status === "idle" && policyFor(agent.session) !== "off") {
        agent.inject(message);
      }
    })(), signal);
    return undefined;
  });

  // prepend: downstream waterfall listeners run first, so this plugin sees
  // the final claimed batch and appends after every other contributor.
  ctx.on("agent/pre-step", async ({ agent, signal }, next) => {
    const decision = await next();
    if (unsupported || decision.kind !== "enter" || signal.aborted) return decision;
    if (policyFor(agent.session) === "off") {
      const cleaned = decision.messages.filter(m => !isOvInjectedMessage(m));
      return cleaned.length !== decision.messages.length ? { ...decision, messages: cleaned } : decision;
    }
    const prompt = promptText(decision.messages);
    if (!prompt) return decision;
    const output = await run("agent/pre-step", agent.session, { prompt, agent, signal });
    const message = host.emit("agent/pre-step", output);
    // Keep the rest of the decision: goal-round-driver marks its entries with
    // `startsRequestSeries`, and rebuilding the object would drop that flag.
    return message && !signal.aborted && policyFor(agent.session) !== "off"
      ? { ...decision, messages: [...decision.messages, message] }
      : decision;
  }, { prepend: true });

  ctx.on("session/event", (session, event) => {
    if (unsupported || policyFor(session) !== "normal") return;
    const kind = event?.type === "compaction/start" ? "compaction/start"
      : CAPTURED_EVENTS.has(event?.type) ? "session/event" : "";
    if (kind) run(kind, session, { event });
  });

  ctx.on("session/flush", async session => {
    await Promise.all(inFlight.get(session.id) || []);
  });

  const skipMemory = session => (
    policyFor(session) === "off"
    || (config.skipSubagentSessions && session?.header?.origin === "subagent")
  );
  const { guardVikingUri, noticeVikingUri } = createUriGuards(policyFor);
  ctx.on("tools/pre-execute", guardVikingUri);
  ctx.on("tools/post-execute", noticeVikingUri);
  ctx.on("tools/execute", (exec, next) => (
    unsupported || skipMemory(exec.agent?.session) ? next() : fillHistorySession(ctx.tools, exec, next, ctx.sessions)
  ));

  // Mounted last, and deliberately not awaited: the bridge's apply blocks on
  // its first tools/list, so a server that accepts the connection but never
  // answers would otherwise hold up every registration above it.
  // The skills tell the model to call the MCP tools, so `mcpEnabled: false`
  // leaves both out, as on OpenCode and pi.
  if (config.mcpEnabled === false) return;
  if (awaitingConfig) {
    // Mounting on the built-in default would bake http://127.0.0.1:1933 into
    // the proxy child's environment; the supervisor exhausts its reconnect
    // budget against a port nothing listens on, unregisters the tools, and
    // stays down for the rest of the process lifetime even after a real
    // config appears. Defer instead: configFor re-checks on every session
    // event and mounts here as soon as a config source shows up.
    log("no OpenViking config source at boot — deferring the MCP bridge until one appears");
    mountDeferredMcp = () => {
      log("config source appeared after boot — mounting the MCP bridge");
      mountOpenVikingMcp(ctx, resolveConfig(input, process.env));
    };
  } else {
    mountOpenVikingMcp(ctx, config);
  }
  mountOpenVikingSkills(ctx);
}

// Resolve when `promise` settles or `signal` aborts, whichever comes first. An
// abandoned startup keeps running and drops its injection.
function untilAborted(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const onAbort = () => resolve();
    signal.addEventListener("abort", onAbort, { once: true });
    promise.finally(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    });
  });
}
