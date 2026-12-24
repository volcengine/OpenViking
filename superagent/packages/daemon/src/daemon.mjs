// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { DshSessionClient } from './dsh-client.mjs';
import { DshSessionBook } from './dsh-session-book.mjs';
import { writeDshOverlay } from './dsh-profile.mjs';
import {
  DSH_DEFAULT_MODEL, DSH_PROFILE, dshLaunchArgs, parseDshModel, sanitizeDshEnv,
} from './dsh-runtime.mjs';
import { migrateDshSettings } from './dsh-settings-migrate.mjs';
import { ensureDshSettingsApi } from './dsh-settings-api.mjs';
import { agentCliCommands } from './agent-clis.mjs';
import { agentToolEnv } from './actions/api.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Store } from './store.mjs';
import { ProcessRegistry } from './process-utils.mjs';
import { AgentRuntime } from './agent-runtime.mjs';
import { Harness } from './harness.mjs';
import { MessageInbox } from './inbox.mjs';
import { TaskManager } from './tasks.mjs';
import { WorkerExecutor, codexSessionFile } from './worker-executor.mjs';
import { AgentInformation } from './agent-information.mjs';
import { CodexUsage } from './codex-usage.mjs';
import { ClaudeUsage } from './claude-usage.mjs';
import { WorkerSettings } from './worker-settings.mjs';
import { formatInboundLine, resolveReplyTarget, senderLabel } from './runtime-input.mjs';
import { runtimeAvailability } from './runtime-availability.mjs';
import { executeCommand, skillsCommandReply, statusHeadline } from './commands.mjs';
import { COMMAND_CARD_ICON, commandFeedback } from './command-cards.mjs';
import { settingsModels, workerModels } from './settings-models.mjs';
import { SETTINGS_CARD, applySettings, listenStatusText, nextDraft, settingsCard, settledCard, statusCard, workerStatusLine } from './settings-card.mjs';
import { WORKER_CARD, applyWorkerCard, nextWorkerDraft, settledWorkerCard, workerCard } from './worker-card.mjs';
import { executePrimaryCommand } from './primary-channel.mjs';
import { executeTasksCommand, executeWorkerCommand, refreshesCard, taskStatusLine } from './task-commands.mjs';
import { applyWorkerSetting } from './worker-settings-actions.mjs';
import { ConnectorManager } from './connectors/process.mjs';
import { ActionService } from './actions/service.mjs';
import { startActionApi, stopActionApi } from './actions/api.mjs';
import { ChatRoster, registerNameResolver } from './roster.mjs';
import { ChatNameTracker } from './chat-names.mjs';
import { FailurePolicy } from './notices.mjs';
import { DecisionPolicy } from './decisions.mjs';
import { startHttpApi } from './http-api.mjs';
import { createConsoleRouter } from './console-router.mjs';
import { resolveRouterModel, resolveRuntimeModelTarget } from './runtime-catalog.mjs';
import { InstanceLock } from './lock.mjs';
import { pruneLarkMedia } from './lark-media.mjs';
import { safeChatLookupError, safeError } from './logger.mjs';
import { approvalNote } from './actions/approval.mjs';
import { CARD_BUSY, CARD_TOO_OLD, editCard, resolveCardAction, settledChoiceCard } from './card-messages.mjs';
import { LARK_MESSAGE_EVENT_KINDS, resolveLarkMessageEvent, withLastKnownName } from './lark-message-events.mjs';
import { LarkMessageEdits } from './lark-message-edits.mjs';
import { ListenFile, seedDefaultLevel } from './listen-config.mjs';
import { migrateDingTalkPolicy, migrateOneBotPolicy } from './policy-migration.mjs';
import { Listen } from './listen.mjs';
import { createJudge } from './listen-judge.mjs';
import { OWNER_NOTICE_DIR, OwnerNoticeInbox } from './owner-notices.mjs';
import { IdleLivenessExtension } from './extensions/idle-liveness.mjs';
import { isProgressOnlyTurn, TaskProgress } from './extensions/task-progress.mjs';
import { OVSessionClient, OVSessionContext } from './ov-session-context.mjs';
import { OVUnavailableError } from './ov-connection.mjs';
import { OVRecall } from './ov-recall.mjs';
import { skillSummary } from './ov-skills.mjs';
import { loadSoul, rolePrompt } from './conversation-policy.mjs';
import { TimerConnector, TimerRepository } from './timers.mjs';
import { Onboarding } from './onboarding.mjs';
import { OVTimerRepository } from './ov-timers.mjs';
import { updateRuntimePreference } from './runtime-preference.mjs';
import {
  MeetingPlugin,
} from './meeting/index.mjs';

// How often the daemon checks that each worker profile can run here: its
// runtime starts, and lists its model and effort.
const PROFILE_CHECK_MS = 10 * 60_000;

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class DisabledMeetingPlugin {
  async prepare() { return this; }
  attachHarness() { return this; }
  async start() {}
  async stop() {}
  async handleEvent() { return false; }
}

// Composition root and process lifecycle. The moving parts live in their own
// modules: the Harness owns the inbound pipe, FailurePolicy owns turn-failure
// behavior, ChatNameTracker owns background naming, http-api owns the local
// observation surface. PersonalAgentDaemon wires them together, starts them in order,
// and tears them down in reverse.
export class PersonalAgentDaemon {
  constructor(config, logger, { ovClient = null } = {}) {
    this.connectorIds = config.connectors;
    this.config = { ...config, connectors: this.connectorIds };
    this.logger = logger;
    this.lock = new InstanceLock(config.lockPath);
    this.registry = new ProcessRegistry(logger);
    this.store = null;
    this.agentRuntime = null;
    this.harness = null;
    this.connectors = null;
    this.actions = null;
    this.actionApi = null;
    this.meeting = null;
    this.timers = null;
    this.timerConnector = null;
    this.liveness = null;
    this.roster = null;
    this.chatNames = null;
    this.failurePolicy = null;
    this.decisionPolicy = null;
    this.httpServer = null;
    this.startedAt = Date.now();
    this.agentInformation = new AgentInformation({
      codex: new CodexUsage({ startedAt: this.startedAt, findRollout: (id) => codexSessionFile(process.env, id) }),
      claude: new ClaudeUsage({ startedAt: this.startedAt }),
    });
    this.ready = false;
    this.shuttingDown = false;
    // The /tasks cards being redrawn by their refresh button (refreshCard).
    this.cardRefreshes = new Map();
    // How long a card edit Lark refused for the lock waits to try again (editCard).
    this.cardEditWaitMs = 1000;
    this.shutdownPromise = null;
    this.maintenanceTimer = null;
    this.runId = randomUUID();
    this.activitySequence = 0;
    this.ovClient = ovClient;
    this.ovContext = null;
    this.ovSyncTimer = null;
    this.ovSyncBusy = false;
    // Checks whether each worker profile can run here (start).
    this.profileCheckTimer = null;
    // A soul reload waiting for the router to be idle (reloadSoulWhenIdle).
    this.soulReload = null;
    this.soulStale = false;
    // The instance's one native DSH connection (SPEC §1, §5.3). Built at startup,
    // started on the first DSH lease (or at boot when DSH is the runtime), and
    // stopped after the engine and the workers have released their leases.
    this.dshClient = null;
    this.dshStart = null;
    // Whether this client's settings migration completed and was verified. A
    // client that started but failed migration must re-run it on the next
    // ensure, not be trusted because it is already running.
    this.dshMigrated = false;
    this.dshRestarts = 0;
    this.workerExecutor = null;
  }

  // A turn's end takes its OnIt reactions down, except where a task's worker
  // is still at work: the relayed result takes those down.
  keepReactions() {
    const live = this.tasks?.liveScopes();
    return live?.size ? { keep: (scope) => live.has(scope) } : {};
  }

  // The soul changed under the running router (onboarding wrote the Q&A
  // subject into it): once the router is idle it reloads it, in a new session
  // that goes on with the conversation (AgentRuntime reload-soul). A turn that
  // started meanwhile makes it wait again; a change made while one reload is
  // under way is read by another after it.
  reloadSoulWhenIdle() {
    this.soulStale = true;
    const runtime = this.agentRuntime;
    if (this.soulReload || !runtime) return this.soulReload ?? null;
    this.soulReload = (async () => {
      while (this.soulStale && !this.shuttingDown) {
        await runtime.whenIdle();
        if (this.shuttingDown) return;
        this.soulStale = false;
        const result = await runtime.transition({ kind: 'reload-soul' });
        if (result?.reason === 'busy') this.soulStale = true;
        else this.logger.info('soul_reloaded', { unchanged: result?.unchanged === true });
      }
    })().catch((error) => {
      this.logger.warn('soul_reload_failed', { error: safeError(error) });
    }).finally(() => {
      this.soulReload = null;
    });
    return this.soulReload;
  }

  recordSystemActivity(kind, fields = {}, eventSuffix = null) {
    if (!this.store) return false;
    this.activitySequence += 1;
    try {
      return this.store.recordActivity({
        eventKey: `run:${this.runId}:${eventSuffix ?? `${kind}:${this.activitySequence}`}`,
        kind,
        summary: fields.summary,
        status: fields.status,
        conversationKey: fields.conversationKey,
        inboundSeq: fields.inboundSeq,
        metadata: fields.metadata,
        occurredAtMs: fields.occurredAtMs,
      });
    } catch (error) {
      this.logger.warn('activity_persist_failed', { kind, error: safeError(error) });
      return false;
    }
  }

  // A worker turn's Standing preferences: the owner's, and those of whoever
  // asked for the task's current round, found from the line that asked as
  // the router's recall finds them. Null without OpenViking.
  async workerPreferences(task) {
    if (!this.recall || !this.tasks) return null;
    const round = this.tasks.roundOf(task);
    const event = round?.origin_seq != null ? this.store.inboundBySeq(round.origin_seq) : null;
    return this.recall.preferencesFor(event, { owner: event ? this.connectors.isOwner(event) : false });
  }

  // A config or credential OV rejects needs the owner, so startup stops. An
  // OV that is not up yet (boot order, a blip during a restart) must not keep
  // the instance down: pm2 gives up after a few quick exits, while messages
  // can flow without history and OV sync retries once it is back.
  async checkOpenViking(client) {
    try {
      await client.check();
      await this.ovContext.bindIdentity();
      return true;
    } catch (error) {
      const status = error.httpStatus;
      const rejected = !(error instanceof OVUnavailableError)
        || (status >= 400 && status < 500 && status !== 408 && status !== 429);
      if (rejected) throw error;
      this.logger.warn('ov_unavailable_at_startup', { error: safeError(error) });
      this.recordSystemActivity('system.ov_unavailable', {
        summary: 'OpenViking 暂时连不上：先不带历史收发消息，恢复后自动同步',
        status: 'DEGRADED',
      });
      return false;
    }
  }

  // The runtime this daemon opens with, resolved the way AgentRuntime.start
  // resolves it: a persisted runtime wins, otherwise the manifest's runtime or
  // model selector. Used to start the DSH client only for an instance that
  // actually runs DSH now; another runtime must not launch a DSH process, and
  // a later switch into DSH starts it on the first lease (workers do the same
  // on their first DSH turn through `ensureClient`).
  bootRuntime() {
    if (this.store?.hasCognitionRuntime?.()) return this.store.getCognitionState().runtime;
    const initial = String(this.config.initialModel || '').trim();
    if (this.config.primaryRuntime && resolveRuntimeModelTarget(initial).runtime !== this.config.primaryRuntime) {
      return this.config.primaryRuntime;
    }
    const selector = initial || (this.config.primaryRuntime ? `${this.config.primaryRuntime}:` : '');
    return resolveRuntimeModelTarget(selector).runtime;
  }

  // The launch of the one DSH process an instance has (SPEC §5.4): the overlay
  // this module's single source writes, the instance's private DSH roots, and a
  // sanitized environment. No authority or router/task variable may reach it.
  createDshClient() {
    const patchPath = writeDshOverlay({ dataDir: this.config.dataDir });
    const env = sanitizeDshEnv(process.env, {
      ...this.config,
      profile: this.config.connectors?.includes('lark') ? this.config.profile : '',
      actions: agentToolEnv(this.config, ''),
      cliBins: agentCliCommands(this.config).map(({ bin }) => bin),
    });
    for (const key of Object.keys(env)) if (/^PERSONAL_AGENT_/i.test(key)) delete env[key];
    // Process-level defaults; each session selects its own route before its
    // first turn (SPEC §5.1), so this only has to be a servable route.
    const { provider, model } = parseDshModel(DSH_DEFAULT_MODEL);
    return new DshSessionClient({
      launch: {
        bin: this.config.dshBin || 'dsh',
        args: dshLaunchArgs({ profile: DSH_PROFILE, patchPath }),
        cwd: this.config.workspace,
        env,
      },
      handshake: { cwd: this.config.workspace, provider, model },
      logger: this.logger.child({ component: 'dsh' }),
      timeouts: { startTimeoutMs: this.config.dshStartTimeoutMs ?? 30_000 },
      recycleSealedSessions: this.config.dshRecycleSealedSessions,
      recycleIdleMs: this.config.dshRecycleIdleMs,
    });
  }

  // Start the shared client once and, still before the first lease, migrate the
  // instance's model routes into the sdk-preset profile (SPEC §5.9). The boot
  // path and the engine's first lease share one start.
  async ensureSettingsEndpoint() {
    this.dshSettingsApi = await ensureDshSettingsApi({
      current: this.dshSettingsApi, client: this.dshClient, config: this.config,
      logger: this.logger.child({ component: 'dsh-settings-api' }),
    });
    return this.dshSettingsApi;
  }

  async ensureDshClient() {
    if (this.shuttingDown) throw new Error('daemon is stopping');
    this.dshClient ??= this.createDshClient();
    if (this.dshClient.running && this.dshMigrated) {
      // A previous endpoint start may have failed after the client came up;
      // retry it here instead of leaving `ovsa dsh model` permanently blind.
      if (!this.dshSettingsApi || this.dshSettingsApi.closed) await this.ensureSettingsEndpoint();
      return this.dshClient;
    }
    this.dshStart ??= (async () => {
      if (!this.dshClient.running) await this.dshClient.start();
      if (!this.dshMigrated) {
        const migration = await migrateDshSettings({
          client: this.dshClient, config: this.config,
          logger: this.logger.child({ component: 'dsh-settings' }),
        });
        this.logger.info('dsh_settings_migrate', {
          status: migration.status, wrote: migration.wrote, missing: migration.missing,
        });
        // Only a verified migration (or no migration to do) marks the client
        // ready for work; a failure keeps the pending record for the next
        // ensure, including one in this same process.
        this.dshMigrated = true;
      }
      // `ovsa dsh model` reaches this daemon over a loopback endpoint, so the
      // CLI writes through the same DSH connection the sessions use (D7: only
      // an absent daemon falls back to a one-off DSH).
      // The endpoint lives as long as the daemon, not one DSH process: a
      // crashed DSH restarts on the same client, and a replaced client gets a
      // fresh endpoint. Closing it on connection loss would send the CLI to a
      // one-off DSH that writes a document this instance never reads.
      await this.ensureSettingsEndpoint();
      return this.dshClient;
    })().finally(() => { this.dshStart = null; });
    return this.dshStart;
  }

  async start() {
    fs.mkdirSync(this.config.dataDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(this.config.workspace, { recursive: true, mode: 0o700 });
    const replaced = this.lock.acquire();
    if (replaced) {
      this.logger.info('daemon_lock_reclaimed', {
        reason: replaced.reason,
        holder: replaced.record ? { pid: replaced.record.pid, startedAt: replaced.record.startedAt } : null,
      });
    }
    try {
      this.store = new Store(this.config.databasePath, this.logger.child({ component: 'store' }));
      // Whether this instance still gets to know its owner: decided on the
      // first start, before anything is taken in or set up.
      this.onboarding = new Onboarding({
        store: this.store,
        config: this.config,
        isOwner: (event) => this.connectors?.isOwner(event) === true,
        taskChoice: () => (this.workerSettings ? this.workerSettings.taskChoice() : this.config.taskWorkerChoice === true),
        logger: this.logger.child({ component: 'onboarding' }),
        recordActivity: (kind, fields) => this.recordSystemActivity(kind, fields),
      });
      this.onboarding.init();
      const ovClient = this.ovClient ?? new OVSessionClient(this.config.openVikingConfigPath);
      this.ovContext = new OVSessionContext(this.store, ovClient, this.logger, { dataDir: this.config.dataDir });
      this.recordSystemActivity('system.starting', {
        summary: `本机 Personal Agent 正在启动（${this.connectorIds.join('、')}）`,
        status: 'STARTING',
      }, 'starting');
      const ovReachable = await this.checkOpenViking(ovClient);
      // The soul, before any runtime assembles its policy; an OV that is down
      // gets one try, so startup does not wait on it.
      await loadSoul(this.config, ovClient, { logger: this.logger, attempts: ovReachable ? 3 : 1 });
      this.timers = this.config.timerStorage === 'sqlite'
        ? new TimerRepository(this.store.db)
        : new OVTimerRepository(ovClient, this.config.instanceId);
      if (this.config.timerStorage !== 'sqlite') {
        try {
          await this.timers.load();
        } catch (error) {
          const status = error.httpStatus;
          if (!(error instanceof OVUnavailableError)
            || (status >= 400 && status < 500 && status !== 408 && status !== 429)) throw error;
          this.logger.warn('timer_storage_unavailable_at_startup', { error: safeError(error) });
          this.recordSystemActivity('system.timers_unavailable', {
            summary: '定时器暂时不可用：继续收发消息，恢复后自动加载定时器',
            status: 'DEGRADED',
          });
        }
      }
      this.runMaintenance();
      // The connector policies' old wake settings move into listen.json once,
      // before the legacy switch below: an instance with that switch on spoke
      // only when addressed in every group, so its groups follow the seeded
      // default and none is raised above it.
      // TODO(2027-03-01): Remove no later than this date: this and policy-migration.mjs.
      if (this.connectorIds.includes('onebot')) {
        const changed = migrateOneBotPolicy(this.config.dataDir, this.config.listenFile);
        if (changed) this.logger.info('onebot_policy_migrated', changed);
      }
      if (this.connectorIds.includes('dingtalk')) {
        const changed = migrateDingTalkPolicy(this.config.dataDir, this.config.listenFile);
        if (changed) this.logger.info('dingtalk_policy_migrated', changed);
      }
      // The legacy manifest switch becomes listen.json's "*" once.
      // TODO(2027-03-01): Remove no later than this date: this and seedDefaultLevel in
      // listen-config.mjs.
      if (this.config.groupAddressedOnly && seedDefaultLevel(this.config.listenFile, { judge: Boolean(this.config.listenJudge) })) {
        this.logger.info('listen_default_migrated', { level: 'mention' });
      }
      // Read now so an invalid listen.json fails start with its message.
      this.listenFile = new ListenFile({ file: this.config.listenFile, judge: Boolean(this.config.listenJudge) });
      this.listenFile.current();

      this.connectors = new ConnectorManager(
        this.config,
        this.registry,
        this.logger.child({ component: 'connectors' }),
      );
      this.meeting = this.connectorIds.includes('lark')
        ? new MeetingPlugin({
          store: this.store,
          lark: this.connectors,
          logger: this.logger.child({ component: 'meeting' }),
        })
        : new DisabledMeetingPlugin();
      await this.meeting.prepare();
      // Best-effort member roster so inbound lines carry display names instead
      // of id stubs. The formatters read it through the process-wide resolver.
      // Past the member list's cap, a mention finds the people the chat has
      // shown by name.
      this.roster = new ChatRoster({
        fetchMembers: (chatId) => this.connectors.listChatMembers(chatId),
        seenMembers: (chatId) => this.store.chatPeople(chatId),
        logger: this.logger.child({ component: 'roster' }),
      });
      registerNameResolver((chatId, userId) => this.roster.nameForId(chatId, userId));
      // A Connector that fails check does not stop the others; it is retried
      // once subscriptions start.
      const transportInfo = await this.connectors.preflight();
      this.config.profile = transportInfo.profile;
      const checked = Object.keys(transportInfo.connectors);
      this.logger.info('connector_preflight_ok', {
        connectors: checked,
        failed: Object.keys(transportInfo.failed),
        version: transportInfo.version,
      });
      this.recordSystemActivity('system.preflight_ok', {
        summary: `${checked.join('、')} Connector 可用`,
        status: 'OK',
        metadata: { connectors: checked, version: transportInfo.version },
      }, 'preflight-ok');

      this.chatNames = new ChatNameTracker({
        store: this.store,
        lark: this.connectors,
        logger: this.logger,
        isActive: () => this.ready && !this.shuttingDown,
      });

      this.liveness = new IdleLivenessExtension({
        thresholdMs: this.config.idleReactionAfterMs ?? 600_000,
        enabled: !this.config.dryRun && this.connectorIds.includes('lark'),
      });
      // Every outbound action, from any runtime or the daemon itself, goes
      // through this one service and its outbox. Runtimes reach it over the
      // local socket via the MCP adapter.
      this.actions = new ActionService({
        config: this.config,
        store: this.store,
        connectors: this.connectors,
        roster: this.roster,
        liveness: this.liveness,
        meetingEnabled: this.connectorIds.includes('lark'),
        ovClient,
        timers: this.timers,
        listen: this.listenFile,
        onboarding: this.onboarding,
        hasTurnInput: (seq) => this.agentRuntime?.hasTurnInput(seq) === true,
        onTimersChanged: () => this.timerConnector?.wake(),
        // A stored or removed preference shows from the person's next line.
        onPreferencesChanged: () => this.harness?.recall?.forgetPreferences(),
        // An added or removed Skill: ask OV afresh whether there are any.
        onSkillsChanged: () => this.recall?.forgetSkills(),
        skillSection: (query) => this.recall?.skillSection(query) ?? null,
        onSoulChanged: () => { void this.reloadSoulWhenIdle(); },
        // A model that keeps redoing a settled decision: end its turn so the
        // inputs it holds go on (AgentRuntime.breakLoop).
        onNoProgress: (info) => this.agentRuntime?.breakLoop(info),
        onStaleDecision: (info) => this.decisionPolicy?.onStaleDecision(info),
        onDelivered: ({ convKey }) => this.harness?.listen.sent(convKey),
        logger: this.logger.child({ component: 'actions' }),
      });
      this.actionApi = await startActionApi({
        socketPath: this.config.actionSocketPath,
        service: this.actions,
        logger: this.logger.child({ component: 'action-api' }),
      });

      // The instance's one DSH connection. It is built here so the engine and
      // the workers can be handed it, started before `agentRuntime.start()` in
      // an instance that boots on DSH (that first start opens the router
      // session), and otherwise on the first DSH lease or worker turn.
      this.dshClient = this.createDshClient();
      // One session book for the router and every worker task: the router's
      // lease, each task's lease and the durable session ledger behind them
      // share one owner fence.
      this.dshSessions = new DshSessionBook({
        client: this.dshClient,
        store: this.store,
        logger: this.logger.child({ component: 'dsh-sessions' }),
      });
      // The client answers the server's own requests with a refusal; only the
      // fact is recorded, never the request's contents.
      this.dshClient.onServerRequest((frame) => {
        this.logger.info('dsh_server_request_declined', { method: frame.method });
      });
      // A process the daemon did not stop is restarted once (SPEC §5.3): the
      // engine and the workers rebuild their sessions on the new process. A
      // second loss stays down until the daemon restarts, rather than looping.
      this.dshClient.onConnectionLost((error) => {
        if (this.shuttingDown) return;
        if (this.dshRestarts >= 1) {
          this.logger.error('dsh_client_lost_not_restarted', { error: safeError(error) });
          return;
        }
        this.dshRestarts += 1;
        this.logger.warn('dsh_client_lost_restarting_once', { error: safeError(error) });
        void this.ensureDshClient().catch((restartError) => {
          this.logger.error('dsh_client_restart_failed', { error: safeError(restartError) });
        });
      });
      if (this.bootRuntime() === 'dsh') {
        await this.ensureDshClient();
      }

      this.agentRuntime = new AgentRuntime(this.config, this.store, this.logger.child({ component: 'agent-runtime' }), {
        // The runtime's DSH backend takes its sessions as leases on this client
        // (SPEC §5.3); the factory starts it first when it is still stopped.
        dshClient: this.dshClient,
        dshClientReady: () => this.ensureDshClient(),
        dshSessions: this.dshSessions,
        // A turn that ended leaves no OnIt behind, whatever it delivered, and
        // no repeated calls counted toward the loop breaker.
        onTurnFailed: (info) => {
          this.actions.resetLoopGuard();
          void this.actions.clearTemporaryReactions('turn_end', this.keepReactions());
          this.tasks?.routerTurnEnded({ receiptIds: info?.receiptIds, ok: false });
          // A turn that held only interim updates leaves nobody waiting: no
          // failure notice, and no runtime fallback for it.
          if (isProgressOnlyTurn(info)) return;
          void this.failurePolicy.onTurnFailed(info)
            .catch((error) => {
              this.logger.warn('turn_failure_handler_failed', { error: safeError(error) });
            });
        },
        onTurnSucceeded: (info) => {
          this.actions.resetLoopGuard();
          void this.actions.clearTemporaryReactions('turn_end', this.keepReactions());
          this.tasks?.routerTurnEnded({ receiptIds: info?.receiptIds, ok: true });
          this.failurePolicy.onTurnSucceeded(info);
          this.decisionPolicy?.onTurnSucceeded(info);
        },
        onTurnAbandoned: (info) => {
          this.actions.resetLoopGuard();
          void this.actions.clearTemporaryReactions('turn_end', this.keepReactions());
          this.tasks?.routerTurnEnded({ receiptIds: info?.receiptIds, ok: false });
        },
        // A turn the loop breaker ended: no failure notice, and what it held
        // and left undecided comes back once (on any instance).
        onTurnStopped: (info) => {
          this.actions.resetLoopGuard();
          void this.actions.clearTemporaryReactions('turn_end', this.keepReactions());
          this.tasks?.routerTurnEnded({ receiptIds: info?.receiptIds, ok: false });
          this.decisionPolicy?.onTurnStopped(info);
        },
        recordActivity: (kind, fields) => this.recordSystemActivity(kind, fields),
        onAvailable: () => { this.harness?.onAvailable(); },
        onAgentSession: ({ runtime, sessionId }) => this.agentInformation.track(runtime, 'primary', sessionId),
        onAgentUsage: ({ runtime, usage }) => this.agentInformation.record(runtime, 'primary', usage),
        onRuntimeSelected: (runtime) => this.failurePolicy?.onRuntimeSelected(runtime),
        refreshPolicy: (config, { keepLastOnError = false } = {}) => loadSoul(config, ovClient, {
          logger: this.logger, keepLastOnError, ...(keepLastOnError ? { attempts: 1 } : {}),
        }),
        // What a /runtime switch cut off, still undecided, goes on in the runtime that stays.
        resumeInterrupted: (cut) => this.decisionPolicy?.resumeInterrupted(cut) ?? null,
        persistRuntimePreference: this.config.manifestPath && this.config.instanceId
          ? (runtime) => updateRuntimePreference(this.config, runtime)
          : null,
      });
      this.failurePolicy = new FailurePolicy({
        config: this.config,
        store: this.store,
        actions: this.actions,
        logger: this.logger,
        runtime: this.agentRuntime,
        recordActivity: (kind, fields) => this.recordSystemActivity(kind, fields),
        isOwner: (event) => this.connectors.isOwner(event),
        mentionTarget: (event) => this.connectors.mentionTarget(event),
        isStopping: () => this.shuttingDown,
        // Without a backup the owner chooses where the agent goes: the notice
        // names the runtimes this machine can start, and the Runtime and model
        // card follows it where the owner's direct chat takes cards.
        switchOptions: () => Object.entries(this.runtimesAvailableHere())
          .filter(([, state]) => state?.available === true).map(([id]) => id),
        switchCard: () => this.ownerSettingsCard(),
      });
      // The inbox scheduler (agents[].scheduler): inputs that arrive while
      // the model works wait here, and the model reads them at a checkpoint.
      this.inbox = ['inbox', 'workers'].includes(this.config.scheduler) ? new MessageInbox({
        db: this.store.db,
        runtime: this.agentRuntime,
        capabilities: () => this.agentRuntime.snapshot().capabilities,
        logger: this.logger.child({ component: 'inbox' }),
        recordActivity: (kind, fields) => this.recordSystemActivity(kind, fields),
        maxAgeMs: this.config.maxEventAgeMs,
        isObsolete: (entry) => (entry.meta.undecided && Boolean(this.store.decisionOutcome(entry.item.seq)))
          || Boolean(this.tasks?.progress?.obsolete(entry)),
      }) : null;
      this.actions.attachInbox(this.inbox);
      // Preferences are always shown; the per-line search only with ovAutoRecall.
      // One recall serves the router's lines (Harness) and the workers'
      // policies, so a changed preference reaches both.
      this.recall = this.config.openVikingConfigPath
        ? new OVRecall({ configPath: this.config.openVikingConfigPath, autoRecall: this.config.ovAutoRecall,
          skillRecall: this.config.ovSkillRecall,
          store: this.store, logger: this.logger.child({ component: 'ov-recall' }) })
        : null;
      // The workers scheduler: tasks the router hands to worker sessions on
      // its own runtime. Their reports come back through the inbox.
      if (this.config.scheduler === 'workers') {
        const router = () => ({ runtime: this.agentRuntime.runtime, model: this.agentRuntime.model, effort: this.agentRuntime.effort });
        const executor = new WorkerExecutor({
          config: this.config,
          logger: this.logger.child({ component: 'worker' }),
          settings: router,
          preferences: (task) => this.workerPreferences(task),
          // agents[].ovSkillRecall (off by default): Skills that may fit a
          // task's request, after the brief that starts the task or a round.
          skills: async (task, query) => {
            if (!this.recall?.skillRecall) return '';
            const [skills] = await this.recall.bounded([this.recall.findSkills(query)]);
            return skillSummary(skills ?? []) ?? '';
          },
          onAgentSession: (runtime, sessionId) => this.agentInformation.track(runtime, 'worker', sessionId),
          onAgentUsage: (runtime, usage) => this.agentInformation.record(runtime, 'worker', usage),
          dshClient: this.dshClient,
          // A worker-only instance starts the shared client on its first DSH
          // task turn (the matrix router is on another runtime, so boot above
          // did not start it); every worker shares that one client.
          ensureClient: () => this.ensureDshClient(),
          sessionBook: this.dshSessions,
        });
        this.workerExecutor = executor;
        // What workers run on, apart from the router.
        this.workerSettings = new WorkerSettings({
          store: this.store, config: this.config, router, logger: this.logger.child({ component: 'worker-settings' }),
        });
        this.tasks = new TaskManager({
          runtimes: this.workerSettings,
          // agents[].taskProgress: workers' interim results, gated here and
          // sent as the router words them (extensions/task-progress.mjs).
          progress: this.config.taskProgressEnabled ? new TaskProgress({
            eventFor: (seq) => this.store.inboundBySeq(seq),
            logger: this.logger.child({ component: 'task-progress' }),
          }) : null,
          db: this.store.db,
          config: this.config,
          slots: this.config.workerSlots,
          reservedSlots: this.config.workerReservedSlots,
          executor,
          inbox: this.inbox,
          sessionBook: this.dshSessions,
          lineFor: (row) => {
            const event = this.store.inboundBySeq(row.seq);
            return formatInboundLine(event, null, {
              owner: this.connectors.isOwner(event), mention: this.connectors.mentionTarget(event),
              replyTo: resolveReplyTarget(this.store, event),
            });
          },
          logger: this.logger.child({ component: 'tasks' }),
          recordActivity: (kind, fields) => this.recordSystemActivity(kind, fields),
          reportNote: (origin) => this.onboarding.reportHint(origin),
        });
        this.actions.attachTasks(this.tasks, {
          runtime: () => this.workerSettings.forNewWork(),
          supports: (id) => executor.supports(id),
          available: (id) => this.runtimesAvailableHere()[id]?.available === true,
          modelFor: (id) => this.workerSettings.modelFor(id),
          models: (id) => workerModels(id, this.config),
          taskChoice: () => this.workerSettings.taskChoice(),
        });
        // The onboarding scan nobody started, half an hour on.
        this.onboarding.watch((seq) => this.actions.startOnboardingScanAfterWait(seq));
      }
      this.harness = new Harness({
        listen: new Listen({
          file: this.listenFile,
          store: this.store,
          agentName: this.config.agentName,
          mentionsOwner: (event) => this.connectors.mentionsOwner(event),
          release: (scope) => this.harness.release(scope),
          judge: this.config.listenJudge ? {
            ask: createJudge(this.config.listenJudge),
            threshold: this.config.listenJudge.threshold,
            api: this.config.listenJudge.api,
            model: this.config.listenJudge.model,
          } : null,
          profile: (event) => this.judgeProfile(event),
          isOwner: (event) => this.connectors.isOwner(event),
          tellOwner: (key, text) => this.actions.tellOwner('listen-judge', [key], text),
          logger: this.logger.child({ component: 'listen' }),
          recordActivity: (kind, fields) => this.recordSystemActivity(kind, fields),
        }),
        canListMessages: (event) => this.actions.supporting(event.threadId ? 'thread.messages' : 'chat.messages', 'queries')
          .includes(event.connectorInstance),
        inbox: this.inbox,
        // Lines that may belong to a task, and the onboarding guide on the
        // owner's direct lines while it is open.
        taskHint: (event, options) => [this.tasks?.hintFor(event, options), this.onboarding.hint(event, options)]
          .filter(Boolean).join('\n'),
        config: this.config,
        store: this.store,
        logger: this.logger,
        recordActivity: (kind, fields) => this.recordSystemActivity(kind, fields),
        runtime: this.agentRuntime,
        roster: this.roster,
        liveness: this.liveness,
        recall: this.recall,
        prepareEvent: (event) => event.source !== 'lark' ? event : withLastKnownName(this.store,
          event.kind === 'message.action' ? resolveCardAction(this.store.db, event, this.config.profile)
            : LARK_MESSAGE_EVENT_KINDS.has(event.kind) ? resolveLarkMessageEvent(this.store.db, event) : event),
        eventHandler: (event) => {
          // A choice on the Runtime and model card: the Core redraws or
          // applies it (handleSettingsCard); it never reaches the model.
          if (event.messageType === 'card_action' && event.data?.interaction?.value?.[SETTINGS_CARD]) {
            return (accepted) => { void this.handleSettingsCard(accepted)
              .catch((error) => this.logger.error('settings_card_failed', { error: safeError(error) })); };
          }
          // A control on the owner's /worker card: redraw or apply worker
          // settings off the ingress queue (handleWorkerCard).
          if (event.messageType === 'card_action' && event.data?.interaction?.value?.[WORKER_CARD]) {
            return (accepted) => { void this.handleWorkerCard(accepted)
              .catch((error) => this.logger.error('worker_card_failed', { error: safeError(error) })); };
          }
          // The owner answered an approval card: the Core sends or drops the
          // draft itself, off the ingress queue (an SMTP send may be slow).
          // The model then hears what actually went out.
          if (event.question?.kind === 'approval') {
            return (accepted) => { void this.actions.settleApproval(accepted)
              .then((settled) => this.harness.deliverNote(accepted, approvalNote(accepted.question.draft, settled)))
              .catch((error) => this.logger.error('approval_settle_failed', { error: safeError(error) })); };
          }
          return event.source === 'lark' && event.kind.startsWith('meeting.') && event.data.meeting
            ? (accepted) => this.meeting.handleEvent(accepted.data.meeting) : null;
        },
        onSlashCommand: (command, event, inbound) => this.handleSlashCommand(command, event, inbound),
        // The owner's answer to a numbered mail draft: the Core sends, edits or
        // drops it, and the model hears what actually went out.
        approvalReply: (text, event) => {
          const reply = this.actions.matchApprovalReply(text, event);
          return reply && { verb: reply.verb, handle: (accepted, inbound) => void this.actions
            .answerApproval({ ...accepted, seq: inbound?.seq }, reply)
            .then((note) => note && this.harness.deliverNote(accepted, note))
            .catch((error) => this.logger.error('approval_answer_failed', { error: safeError(error) })) };
        },
        onInboundChat: (chatId) => this.chatNames.schedule(chatId),
        afterEvent: (event) => {
          const card = settledChoiceCard(event);
          if (card) return editCard(this.connectors, event.parentId, card, { waitMs: this.cardEditWaitMs });
        },
        isOwner: (event) => this.connectors.isOwner(event),
        mentionTarget: (event) => this.connectors.mentionTarget(event),
        isStopping: () => this.shuttingDown,
      });
      // Checks at each successful turn's end that every input it consumed got a
      // decision of its own (a delivery or stay_silent, or covers of one), with
      // reminders if not, on a runtime with the Core tools. Recovers what a
      // loop-stopped turn left undecided on every runtime.
      this.decisionPolicy = new DecisionPolicy({
        store: this.store,
        harness: this.harness,
        logger: this.logger.child({ component: 'decisions' }),
        recordActivity: (kind, fields) => this.recordSystemActivity(kind, fields),
        decisionReminderLimit: this.config.decisionReminderLimit,
        notifyFailure: (info) => this.failurePolicy.notifyTurnFailure(info),
        isStopping: () => this.shuttingDown,
        blockedDelayMs: this.config.decisionReminderDelayMs,
      });
      this.meeting.attachHarness({ runtime: this.agentRuntime });
      await this.agentRuntime.start();
      // The example onboarding's tip on what it runs on names: looked up now
      // that the router runs on its own runtime, which new work follows (until
      // start it reports a placeholder), and while nothing waits on it (the
      // tour's guide reads it).
      if (this.onboarding.isOpen() && this.actions?.choosesWorker?.()) {
        void this.onboarding.findExample(() => this.actions.workerChoiceExample());
      }
      // Inputs the previous daemon accepted but never handed to the model,
      // and tasks whose worker it was running.
      this.inbox?.restore();
      this.harness.listen.resume();
      this.tasks?.restore();
      this.tasks?.startSweeps();
      this.timerConnector = new TimerConnector({
        repository: this.timers,
        submitEvent: (event) => this.harness.handleConnectorEvent(event),
        logger: this.logger.child({ component: 'timer' }),
        config: this.config,
        occurrenceCheckDelayMs: this.config.timerOccurrenceCheckDelayMs,
      });
      void this.meeting.start().catch((error) => {
        this.logger.warn('meeting_plugin_start_failed', { error: safeError(error) });
      });
      this.recordSystemActivity('system.subscriber_started', {
        summary: `${this.store.getCognitionState().runtime} runtime 已连接`,
        status: 'RUNNING',
      }, 'codex-connected');

      if (this.config.httpEnabled) {
        let consoleRouter;
        try {
          consoleRouter = createConsoleRouter({
            config: this.config,
            runtime: this.agentRuntime,
            available: () => this.runtimesAvailableHere(),
            ready: () => this.ready && !this.shuttingDown,
            record: (command, ok) => this.recordSystemActivity('command.executed', {
              summary: `控制台 /${command}`, status: ok ? 'OK' : 'FAILED',
            }),
            logger: this.logger,
            tasks: this.tasks,
          });
        } catch (error) {
          this.logger.warn('console_router_control_unavailable', { error: safeError(error) });
        }
        this.httpServer = await startHttpApi({
          config: this.config,
          store: this.store,
          logger: this.logger,
          serviceSnapshot: (options) => this.serviceSnapshot(options),
          consoleRouter,
          agentInformation: () => this.agentInformation.snapshot({
            runtime: this.agentRuntime.runtime, model: this.agentRuntime.model,
          }),
        });
      }
      await this.connectors.startSubscription(
        (event) => this.harness.handleConnectorEvent(event),
        (status) => this.handleConnectorStatus(status),
      );

      await delay(500);
      if (!this.connectors.anySubscriptionRunning) {
        throw new Error('every connector subscriber exited during startup');
      }

      this.store.closeRunningSubscriberActivities();
      const running = Object.entries(this.connectors.snapshot())
        .filter(([, connector]) => connector.running).map(([id]) => id);
      this.recordSystemActivity('system.subscriber_started', {
        summary: `正在接收 ${running.join('、')} 事件`,
        status: 'RUNNING',
      }, 'subscriber-started');

      this.ready = true;
      if (this.connectors.connectors.has('lark')) {
        this.larkMessageEdits = new LarkMessageEdits({
          store: this.store, tasks: this.tasks, connectors: this.connectors, logger: this.logger,
          router: (event) => this.harness.handleConnectorEvent(event),
          botId: () => this.connectors.connector('lark').self?.id,
          maxEventBytes: this.config.maxEventBytes,
        });
        this.larkMessageEdits.start();
      }
      this.chatNames.refresh();
      this.maintenanceTimer = setInterval(() => this.runMaintenance(), 86_400_000);
      this.ovSyncTimer = setInterval(() => {
        if (this.shuttingDown || this.ovSyncBusy || this.harness.pendingIngress > 0 || this.agentRuntime.turnInProgress
          || this.agentRuntime.state.queued > 0 || this.harness.groupBurst.pendingConversations > 0) return;
        this.ovSyncBusy = true;
        void this.ovContext.checkpoint(this.store.getCognitionState().epoch)
          .catch(() => this.logger.warn('ov_session_sync_failed', { error: 'OV sync will retry; local transport cursor retained' }))
          .finally(() => { this.ovSyncBusy = false; });
      }, 5_000);
      this.ovSyncTimer.unref();
      this.maintenanceTimer.unref();
      this.logger.info('daemon_ready', {
        address: this.config.httpEnabled ? `http://${this.config.host}:${this.config.port}` : 'disabled',
      });
      this.recordSystemActivity('system.ready', {
        summary: '可以接收消息并按需回复',
        status: 'READY',
      }, 'ready');
      // What the console has to tell the owner (an upgrade that ended) goes
      // out once the connectors are up.
      this.ownerNotices = new OwnerNoticeInbox({
        dir: path.join(this.config.dataDir, OWNER_NOTICE_DIR),
        actions: this.actions,
        logger: this.logger,
        recordActivity: (notice) => this.recordSystemActivity('system.owner_notice', {
          summary: notice.text.slice(0, 200),
          status: 'SENT',
          metadata: { notify: 'owner', id: notice.id, kind: notice.kind },
        }, `owner-notice:${notice.id}`),
      });
      this.ownerNotices.start();
      // Whether each worker profile can run here, now and every few minutes:
      // the router is offered only those that can, and the owner hears once
      // of each that stops (actions/service.mjs).
      if (this.config.workerProfiles?.length || this.config.unavailableWorkerProfiles?.length) {
        const checkProfiles = () => {
          if (this.shuttingDown) return;
          this.actions.checkWorkerProfiles().catch((error) => this.logger.warn('worker_profile_check_failed', { error: safeError(error) }));
        };
        checkProfiles();
        this.profileCheckTimer = setInterval(checkProfiles, PROFILE_CHECK_MS);
        this.profileCheckTimer.unref();
      }
    } catch (error) {
      this.recordSystemActivity('system.startup_failed', {
        summary: safeError(error),
        status: 'FAILED',
      }, 'startup-failed');
      await this.shutdown('startup_failure', 1);
      throw error;
    }
  }

  // Slash commands never touch the model: execute deterministically against the
  // runtime's connection state, then reply on the event's own route.
  // Local commands are a priority control plane: read-only commands such as
  // /help and /status answer alongside an active turn; session-mutating
  // commands interrupt that turn inside executeCommand before replacing the session.
  async handleSlashCommand(command, event, inbound) {
    if (this.shuttingDown) return;
    const label = command.name ? `/${command.name}` : String(event.content).trim().split(/\s+/)[0];
    this.store.appendCognitionJournal({
      kind: 'control',
      chatId: event.chatId,
      threadId: event.threadId,
      messageId: event.messageId,
      actor: event.senderId,
      text: `slash command ${String(event.content).trim()}`,
      dedupeKey: `command:${event.messageId}`,
    });
    // A press of a /tasks card's refresh button is answered off this queue.
    if (refreshesCard(event)) {
      void this.refreshCard({ command, event, inbound, label, at: Date.now() });
      return;
    }
    await this.replyCommand(await this.runCommand(command, event, inbound, label), event, inbound, command);
  }

  async runCommand(command, event, inbound, label) {
    let outcome;
    // Group task cards are scoped to this chat and have no callback controls.
    const publicView = event.chatType === 'group';
    try {
      const changesRuntime = command.name === 'new'
        || (['runtime', 'model', 'effort'].includes(command.name) && Boolean(command.arg));
      const owner = event.senderType === 'user' && this.connectors.isOwner(event);
      const listen = command.name === 'status' ? this.listenStatus(event, owner) : null;
      outcome = changesRuntime && !owner
        ? { ok: false, text: '只有已认证的 owner 可以重置会话或修改 Runtime、模型和推理档位。' }
        : await executeCommand(command, this.agentRuntime, {
        publicView,
        primary: (parsed) => executePrimaryCommand(parsed, {
          event, config: this.config, connectors: this.connectors,
        }),
        tasks: (parsed) => executeTasksCommand(parsed, { event, connectors: this.connectors, tasks: this.tasks, publicView }),
        worker: async (parsed) => {
          if (!this.tasks || !this.workerSettings) {
            return executeWorkerCommand(parsed, { event, connectors: this.connectors, tasks: null, settings: null });
          }
          return executeWorkerCommand(parsed, { event, connectors: this.connectors, tasks: this.tasks,
            settings: this.workerSettings,
            snapshot: async () => {
              const fresh = await this.agentRuntime.snapshot({ catalog: 'refresh' }).catch(() => this.agentRuntime.snapshot({ catalog: 'cached' }));
              return settingsModels(fresh, [fresh.runtime, this.workerSettings.configuredRuntime(), this.workerSettings.preferred()], this.config);
            },
            availability: this.runtimesAvailableHere(), defaults: this.workerDefaults?.() ?? null });
        },
        skills: () => this.executeSkillsCommand(event),
        statusExtra: () => [workerStatusLine(this.workerSettings ?? null), taskStatusLine(this.tasks), listenStatusText(listen)].filter(Boolean).join('\n'),
        // The status card is shared by groups and direct chats; settings stay private.
        runtimeCard: publicView ? null : async (snapshot) => settingsCard({ snapshot: await settingsModels(snapshot, [snapshot.runtime], this.config),
          saved: (runtime) => this.routerSaved(runtime), availability: this.runtimesAvailableHere() }),
        statusCard: (snapshot) => statusCard({ ...statusHeadline(snapshot), snapshot, settings: this.workerSettings ?? null,
          tasksLine: taskStatusLine(this.tasks), slots: this.tasks?.overview({ recent: 0 }).slots ?? null, listen }),
        availability: this.runtimesAvailableHere(),
      });
    } catch (error) {
      const resumed = error?.resumedInputs > 0 ? `\n被打断的 ${error.resumedInputs} 条消息已交回当前 Runtime` : '';
      outcome = { ok: false, text: `命令执行失败：${safeError(error)}${resumed}` };
    }
    this.recordSystemActivity('command.executed', {
      summary: `${label} → ${outcome.text.split('\n')[0]}`,
      status: outcome.ok ? 'OK' : 'FAILED',
      conversationKey: event.conversationKey,
      inboundSeq: inbound?.seq,
      metadata: { chatType: event.chatType },
    });
    return outcome;
  }

  async replyCommand(outcome, event, inbound, command) {
    const card = outcome.card ?? commandFeedback(command, outcome);
    const sent = await this.actions.replyToEvent({ ...event, seq: inbound?.seq }, outcome.text, 'command-reply',
      { card, headerIcon: COMMAND_CARD_ICON });
    if (!sent.ok) {
      this.recordSystemActivity('command.reply_failed', {
        summary: safeChatLookupError(sent.error),
        status: 'FAILED',
        conversationKey: event.conversationKey,
        inboundSeq: inbound?.seq,
      });
    }
  }

  // The refresh button on a /tasks card redraws that card in place, off the
  // ingress queue: waiting for Lark to take an edit of the card (editCard)
  // never holds up a message. Only the newest press on a card is drawn. A press
  // made while the card is being drawn takes the place of any still waiting,
  // and the drawing stops waiting for the card, since a newer press will draw it.
  refreshCard(press) {
    const cardId = press.event.parentId;
    const drawing = this.cardRefreshes.get(cardId);
    if (drawing) {
      if (drawing.next) this.logRefresh(drawing.next, 'replaced');
      drawing.next = press;
      return drawing.done;
    }
    const state = { next: press };
    this.cardRefreshes.set(cardId, state);
    state.done = (async () => {
      while (state.next && !this.shuttingDown) {
        const current = state.next;
        state.next = null;
        await this.drawRefresh(current, () => state.next !== null)
          .catch((error) => this.logRefresh(current, 'failed', { error: safeError(error) }));
      }
    })().finally(() => this.cardRefreshes.delete(cardId));
    return state.done;
  }

  // One press: the command runs now, so the card shows the tasks as they are
  // when it is drawn. A press only ever edits its card: the answer goes as a
  // reply only when it has no card, or when Lark says the card is too old to
  // edit. A card still busy at the last try is being pressed again; any other
  // refusal is logged, and nothing is sent.
  async drawRefresh(press, superseded) {
    const { command, event, inbound, label } = press;
    const outcome = await this.runCommand(command, event, inbound, label);
    if (!outcome.card) {
      await this.replyCommand(outcome, event, inbound, command);
      return this.logRefresh(press, 'replied');
    }
    try {
      const edit = await editCard(this.connectors, event.parentId, outcome.card, { superseded, waitMs: this.cardEditWaitMs, headerIcon: COMMAND_CARD_ICON });
      this.logRefresh(press, edit.superseded ? 'superseded' : 'redrawn', { tries: edit.tries });
    } catch (error) {
      const reason = safeError(error);
      const tooOld = CARD_TOO_OLD.test(reason);
      this.logRefresh(press, CARD_BUSY.test(reason) ? 'busy' : tooOld ? 'too_old' : 'failed', { error: reason });
      if (tooOld) await this.replyCommand(outcome, event, inbound, command);
    }
  }

  // What became of each press, and how long after it: redrawn, superseded or
  // replaced by a newer press, replied (no card), still busy at the last try,
  // too old (sent as a new card), or failed (nothing sent).
  logRefresh(press, outcome, fields = {}) {
    const level = ['redrawn', 'superseded', 'replaced', 'replied'].includes(outcome) ? 'info' : 'warn';
    this.logger[level]('command_card_refresh', { command: press.label, outcome, ms: Date.now() - press.at, ...fields });
  }

  // The model and effort the router last had on a runtime, which it takes
  // again when switched back there (agent-runtime.mjs).
  routerSaved(runtime) {
    return { model: this.store.getSetting(`${runtime}_model`) || '', effort: this.store.getSetting(`${runtime}_effort`) || '' };
  }

  // Who the agent is, for the judge asked about a line's chat: names, owner,
  // the soul's opening, open tasks, the chat and its focus. The judge
  // sanitizes and clips every string. A Lark chat's roster is warmed first,
  // as before a delivery (waited for only when the line does not name its
  // sender), so the profile, the batch and its context name their senders;
  // elsewhere the owner is named as their own lines name them.
  async judgeProfile(event) {
    if (event.source === 'lark' && event.chatId && event.chatType !== 'doc_comment') {
      const warming = this.roster?.warm(event.chatId);
      if (!event.senderName) await warming;
    }
    const instance = event.connectorInstance ?? event.source;
    const owner = this.connectors.owner(instance);
    return {
      name: this.config.agentName,
      names: this.listenFile.names(),
      owner: owner ? senderLabel({
        chatId: event.chatId, senderId: owner.id, source: event.source, senderName: this.store.latestSenderName(instance, owner.id),
      }) : '',
      role: rolePrompt(this.config),
      tasks: this.tasks ? this.tasks.workingSet().filter((task) => this.tasks.isLive(task)).map((task) => task.title) : [],
      chat: this.store.chatName(event.chatId) ?? '',
      focus: this.listenFile.focus(event.chatId) ?? '',
    };
  }

  // The listen gate's part of /status: a group sees only its own level; the
  // owner's direct chat sees every configured chat, what was held, a broken
  // listen.json, the instances whose @mentions the Core cannot see, and the
  // judge backend with its last error.
  listenStatus(event, owner) {
    const file = this.listenFile;
    if (event.chatType === 'group') return { level: file.level(event.chatId) };
    if (!owner) return null;
    const { config, error } = file.current();
    const level = file.defaultLevel();
    return {
      level,
      chats: [...config.chats].map(([chatId, entry]) => ({
        name: this.store.chatName(chatId) ?? chatId,
        level: entry.level ?? level, own: Boolean(entry.level),
      })),
      held: this.store.heldCount(Date.now() - 24 * 60 * 60 * 1_000),
      error,
      blind: this.connectors.manifests().filter(([id, manifest]) => manifest.actions['message.send'] && !this.connectors.self(id))
        .map(([id]) => id),
      judge: this.harness?.listen.judgeStatus() ?? null,
    };
  }

  // Whether each runtime in the catalogue can start here
  // (runtime-availability.mjs), asked by /runtime and by the settings card. Kept
  // for a moment like the model catalogues: a drop-down that re-probes every
  // draw would still be right, but a runtime installed a second ago should
  // show up on the next command rather than never.
  runtimesAvailableHere() {
    const now = Date.now();
    if (!this._runtimesHere || now - this._runtimesHere.at > 30_000) {
      this._runtimesHere = { at: now, value: runtimeAvailability(this.config) };
    }
    return this._runtimesHere.value;
  }

  // The Runtime and model card as /runtime draws it for the owner: what an
  // owner notice about a failing runtime offers to switch on (FailurePolicy).
  async ownerSettingsCard() {
    const snapshot = await this.agentRuntime.snapshot({ catalog: 'cached' });
    return settingsCard({ snapshot: await settingsModels(snapshot, [snapshot.runtime], this.config),
      saved: (runtime) => this.routerSaved(runtime), availability: this.runtimesAvailableHere() });
  }

  workerDefaults() {
    return { slots: this.config?.workerSlots, reservedSlots: this.config?.workerReservedSlots };
  }

  // A choice on the Runtime and model card, made in the direct chat it was
  // sent to: a runtime chosen above the form redraws the card; the form
  // submitted applies what changed, as the commands it stands for; cancel
  // closes it. The card is updated in place.
  async handleSettingsCard(event) {
    if (event.chatType !== 'p2p') return;
    const interaction = event.data.interaction;
    const action = interaction.value[SETTINGS_CARD];
    // Per card: the runtimes last chosen above its form, recorded as each choice
    // comes in (a redraw lands only after the models are read), and a sequence
    // so only the newest redraw is drawn, and none after the card is settled.
    const cards = this.settingsCards ??= new Map();
    let entry = cards.get(event.parentId);
    if (!entry) {
      entry = { draft: null, seq: 0, settled: false };
      cards.set(event.parentId, entry);
      if (cards.size > 200) cards.delete(cards.keys().next().value);
    }
    if (entry.settled) return;
    const seq = ++entry.seq;
    const superseded = () => entry.settled || entry.seq !== seq;
    let card = null;
    if (action === 'runtime') {
      const draft = nextDraft(interaction, entry.draft);
      if (!draft) return;
      entry.draft = draft;
      let snapshot = await this.agentRuntime.snapshot({ catalog: 'refresh' }).catch(() => this.agentRuntime.snapshot({ catalog: 'cached' }));
      snapshot = await settingsModels(snapshot, [snapshot.runtime, draft.router], this.config);
      if (superseded()) return;
      card = settingsCard({ snapshot, seen: interaction.value.seen, draft,
        saved: (runtime) => this.routerSaved(runtime), availability: this.runtimesAvailableHere() });
      await editCard(this.connectors, event.parentId, card, { superseded, waitMs: this.cardEditWaitMs, headerIcon: COMMAND_CARD_ICON });
      return;
    }
    if (action !== 'cancel' && action !== 'apply') return;
    // Settled from here on, so no redraw lands over it; but a card that could
    // not be settled keeps its form, and its buttons must keep working.
    entry.settled = true;
    try {
      let snapshot = await this.agentRuntime.snapshot({ catalog: 'refresh' }).catch(() => this.agentRuntime.snapshot({ catalog: 'cached' }));
      if (action === 'cancel') card = settledCard({ cancelled: true, snapshot });
      else {
        const run = (name, arg) => executeCommand({ name, arg }, this.agentRuntime).catch((error) => ({ ok: false, text: safeError(error) }));
        const result = await applySettings({ interaction, snapshot, run, latest: entry.draft });
        snapshot = await this.agentRuntime.snapshot({ catalog: 'cached' });
        card = settledCard({ ...result, snapshot });
        this.recordSystemActivity('command.executed', {
          summary: `/runtime card → ${result.stale ? 'stale' : result.steps.map((step) => `${step.ok ? '✓' : '✗'} ${step.label}`).join(', ') || 'no change'}`,
          status: result.stale || result.steps.some((step) => !step.ok) ? 'FAILED' : 'OK', conversationKey: event.conversationKey,
        });
      }
      await editCard(this.connectors, event.parentId, card, { waitMs: this.cardEditWaitMs, headerIcon: COMMAND_CARD_ICON });
    } catch (error) {
      entry.settled = false;
      throw error;
    }
  }

  async executeSkillsCommand(event) {
    if (event?.chatType !== 'p2p' || event.senderType !== 'user' || !this.connectors?.isOwner(event)) {
      return { ok: false, text: '仅限已绑定的 owner 在私聊中使用 /skills。' };
    }
    if (!this.recall) {
      return { ok: false, text: '当前实例未配置 OpenViking，无法查看 Skills。' };
    }
    try {
      const { skills } = await this.recall.listSkills();
      return skillsCommandReply({ skills, recallEnabled: this.recall.skillRecall });
    } catch (error) {
      return skillsCommandReply({ recallEnabled: this.recall.skillRecall, error: safeError(error) });
    }
  }

  // A control on the owner's /worker card in the direct chat it was sent to:
  // a runtime chosen above the form (or a model page turned) redraws the card
  // with that runtime's models and efforts; the form submitted applies only
  // what changed through the worker settings actions; cancel closes it.
  async handleWorkerCard(event) {
    if (event.chatType !== 'p2p' || event.senderType !== 'user' || !this.connectors.isOwner(event) || !this.workerSettings) return;
    const interaction = event.data.interaction;
    const action = interaction.value[WORKER_CARD];
    const cards = this.workerCards ??= new Map();
    let entry = cards.get(event.parentId);
    if (!entry) {
      entry = { draft: null, seq: 0, settled: false };
      cards.set(event.parentId, entry);
      if (cards.size > 200) cards.delete(cards.keys().next().value);
    }
    if (entry.settled) return;
    const seq = ++entry.seq;
    const superseded = () => entry.settled || entry.seq !== seq;
    const refresh = () => this.agentRuntime.snapshot({ catalog: 'refresh' })
      .catch(() => this.agentRuntime.snapshot({ catalog: 'cached' }));
    let card = null;
    if (action === 'runtime') {
      const draft = nextWorkerDraft(interaction, entry.draft);
      if (!draft) return;
      entry.draft = draft;
      let snapshot = await refresh();
      const target = draft.runtime && draft.runtime !== 'router' ? draft.runtime : snapshot.runtime;
      snapshot = await settingsModels(snapshot, [snapshot.runtime, target, this.workerSettings.configuredRuntime()], this.config);
      if (superseded()) return;
      card = workerCard({ snapshot, settings: this.workerSettings, tasks: this.tasks, draft, seen: interaction.value.seen,
        availability: this.runtimesAvailableHere(), defaults: this.workerDefaults?.() ?? null });
      await editCard(this.connectors, event.parentId, card, { superseded, waitMs: this.cardEditWaitMs, headerIcon: COMMAND_CARD_ICON });
      return;
    }
    if (action !== 'cancel' && action !== 'apply') return;
    entry.settled = true;
    try {
      let snapshot = await refresh();
      if (action === 'cancel') {
        card = settledWorkerCard({ cancelled: true, snapshot, settings: this.workerSettings, tasks: this.tasks });
      } else {
        const runWorkers = (name, value) => applyWorkerSetting(name, value, {
          settings: this.workerSettings, tasks: this.tasks, router: this.agentRuntime,
        });
        const result = await applyWorkerCard({ interaction, snapshot, settings: this.workerSettings, tasks: this.tasks,
          runWorkers, latest: entry.draft });
        snapshot = await this.agentRuntime.snapshot({ catalog: 'cached' });
        card = settledWorkerCard({ ...result, snapshot, settings: this.workerSettings, tasks: this.tasks });
        this.recordSystemActivity('command.executed', {
          summary: `/worker card → ${result.stale ? 'stale' : result.steps.map((step) => `${step.ok ? '✓' : '✗'} ${step.label}`).join(', ') || 'no change'}`,
          status: result.stale || result.steps.some((step) => !step.ok) ? 'FAILED' : 'OK', conversationKey: event.conversationKey,
        });
      }
      await editCard(this.connectors, event.parentId, card, { waitMs: this.cardEditWaitMs, headerIcon: COMMAND_CARD_ICON });
    } catch (error) {
      entry.settled = false;
      throw error;
    }
  }

  runMaintenance() {
    if (!this.store) return;
    const removed = this.store.prune(this.config.retentionMs);
    try {
      removed.larkMedia = pruneLarkMedia(this.config.tempDir, this.config.retentionMs);
    } catch (error) {
      this.logger.warn('lark_media_prune_failed', { error: safeError(error) });
    }
    if (Object.values(removed).some((count) => count > 0)) {
      this.logger.info('state_maintenance_completed', { removed });
      this.recordSystemActivity('system.maintenance', {
        summary: '历史运行状态清理完成',
        status: 'COMPLETED',
        metadata: { removed },
      });
    }
    this.chatNames?.refresh();
  }

  // One Connector down while another still serves is `degraded`, and still
  // ready: an expired Weixin login must not hold back or roll back a release.
  serviceSnapshot({ includeState = true } = {}) {
    const anyRunning = Boolean(this.connectors?.anySubscriptionRunning);
    const allRunning = Boolean(this.connectors?.subscriptionRunning);
    const healthy = !this.shuttingDown && anyRunning;
    const ready = healthy && this.ready;
    const runtime = this.agentRuntime?.snapshot();
    const resolved = runtime ? resolveRouterModel(runtime) : null;
    const body = {
      status: ready ? (allRunning ? 'ready' : 'degraded') : (healthy ? 'starting' : 'unhealthy'),
      subscriber: allRunning ? 'running' : (anyRunning ? 'degraded' : 'stopped'),
      connectors: this.connectors?.snapshot() ?? {},
      uptimeSeconds: Math.floor((Date.now() - this.startedAt) / 1000),
      activeTurns: runtime?.work.turnInProgress ? 1 : 0,
      scheduledConversations: 0,
      ...(runtime ? {
        router: {
          runtime: runtime.runtime || null,
          model: resolved.model || null,
          resolvedModel: resolved.resolvedModel || null,
          effort: runtime.effort || null,
          defaultEffort: resolved.defaultEffort || null,
        },
      } : {}),
    };
    if (includeState) body.state = this.store?.stats() ?? {};
    return { healthy, ready, body };
  }

  // A Connector going down or coming back is recorded and nothing more: the
  // ConnectorManager restarts it while the runtime and other Connectors keep
  // running. During shutdown a worker may exit first (systemd signals the
  // whole cgroup); that is not a failure.
  handleConnectorStatus(status) {
    if (this.shuttingDown) return;
    const { connector, failures } = status;
    if (status.status === 'recovered') {
      this.logger.info('connector_recovered', { connector, failures });
      this.recordSystemActivity('system.connector_recovered', {
        summary: `${connector} Connector 已恢复`,
        status: 'RUNNING',
        metadata: { connector, failures },
      });
      return;
    }
    const error = safeError(status.error || `exit ${status.code ?? status.signal ?? 'unknown'}`);
    this.logger.error('connector_failed', {
      connector, code: status.code, signal: status.signal, failures, retryInMs: status.retryInMs, error,
    });
    this.recordSystemActivity('system.connector_failed', {
      summary: `${connector} Connector 不可用，${Math.ceil(status.retryInMs / 1000)} 秒后重连：${error}`,
      status: 'FAILED',
      metadata: { connector, code: status.code, signal: status.signal, failures, retryInMs: status.retryInMs },
    });
  }

  async shutdown(reason = 'shutdown', exitCode = 0) {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.shuttingDown = true;
    this.ready = false;
    this.decisionPolicy?.stop();
    this.shutdownPromise = (async () => {
      this.logger.info('daemon_stopping', { reason });
      this.recordSystemActivity('system.stopping', {
        summary: `停止原因：${safeError(reason)}`,
        status: 'STOPPING',
        metadata: { reason: safeError(reason), exitCode },
      }, 'stopping');
      if (this.maintenanceTimer) clearInterval(this.maintenanceTimer);
      this.onboarding?.stop();
      // Before the actions close: a notice being sent finishes first.
      try { await this.ownerNotices?.stop(); } catch {}
      this.failurePolicy?.stop();
      if (this.ovSyncTimer) clearInterval(this.ovSyncTimer);
      if (this.profileCheckTimer) clearInterval(this.profileCheckTimer);
      this.profileCheckTimer = null;
      this.larkMessageEdits?.stop();
      this.timerConnector?.stop();
      this.ovContext?.stop();
      this.maintenanceTimer = null;
      registerNameResolver(null);
      try { await this.connectors?.pauseSubscriptions(); } catch (error) {
        this.logger.warn('connector_pause_failed', { error });
      }
      try {
        await this.meeting?.stop();
      } catch (error) {
        this.logger.warn('meeting_stop_failed', { error });
      }
      this.tasks?.shutdown();
      this.harness?.stop();
      // Give an in-flight turn a bounded chance to finish before the backends
      // are killed. A mid-turn kill poisons the native transcript: resuming it
      // later patches the interrupted tool call, which mutates the message
      // history and forces a full prompt-cache rewrite at write price. Inbound
      // is already paused above, so no new work can start during the drain.
      // Budget stays inside main.mjs's shutdownTimeoutMs + 2s force-exit timer.
      const drainMs = Math.max(0, Math.min((this.config.shutdownTimeoutMs ?? 20_000) - 8_000, 12_000));
      if (drainMs > 0 && this.agentRuntime?.turnInProgress) {
        this.logger.info('shutdown_turn_drain', { drainMs });
        await Promise.race([this.agentRuntime.whenIdle(), delay(drainMs)]);
      }
      try { await this.agentRuntime?.stop(); } catch (error) { this.logger.warn('agent_runtime_stop_failed', { error }); }
      // Workers first, then the router's leases are already released by the
      // engine's stop: only then is it safe to take the shared process down.
      try { await this.workerExecutor?.close(); } catch (error) { this.logger.warn('worker_executor_close_failed', { error }); }
      try { await this.dshSettingsApi?.close(); } catch (error) { this.logger.warn('dsh_settings_api_close_failed', { error }); }
      try { await this.dshClient?.stop({ graceMs: 5_000 }); } catch (error) {
        this.logger.warn('dsh_client_stop_failed', { error: safeError(error) });
      }
      try { await stopActionApi(this.actionApi); } catch (error) {
        this.logger.warn('action_api_stop_failed', { error });
      }
      this.actionApi = null;
      try { await this.actions?.close(); } catch (error) { this.logger.warn('actions_close_failed', { error }); }
      try { await this.connectors?.stop(); } catch (error) { this.logger.warn('connector_stop_failed', { error }); }
      try { await this.registry.stopAll(Math.min(3_000, this.config.shutdownTimeoutMs)); } catch {}
      if (this.httpServer) {
        await Promise.race([
          new Promise((resolve) => this.httpServer.close(resolve)),
          delay(2_000),
        ]);
      }
      this.recordSystemActivity('system.stopped', {
        summary: '本次守护进程运行已结束',
        status: 'STOPPED',
        metadata: { reason: safeError(reason), exitCode },
      }, 'stopped');
      try { this.store?.close(); } catch {}
      this.lock.release();
      process.exitCode = exitCode;
      this.logger.info('daemon_stopped', { reason, exitCode });
    })();
    return this.shutdownPromise;
  }
}
