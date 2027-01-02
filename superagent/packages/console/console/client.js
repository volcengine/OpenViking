// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The client for the console API (src/console/api.mjs): one method per route.
// It has no dependency on the page, so another frontend can take this file as
// it is, in a browser or on a server (pass baseUrl there).
//
// A console opened to other machines has an API key (`ovsa console auth`):
// pass it as apiKey, or a function that returns the current one, and every
// request carries it as `Authorization: Bearer <key>`.
//
//   const client = createConsoleClient();
//   const { instances } = await client.instances();
//   const alpha = client.instance(instances[0].id);
//   const status = await alpha.status();
//
// Every method resolves to the route's JSON body and rejects with a
// ConsoleError: status is the HTTP status (0 when the server did not answer)
// and code the API's error code:
//   network               the console server did not answer
//   invalid_query (400)   a query parameter is not what the route takes
//   unauthorized (401)    the console has an API key and the request's is missing or wrong
//   forbidden (403)       the console has no API key and the request did not come from this machine
//   api_key_required (403)  setup on a console that has no API key
//   instance_not_found, task_not_found, chat_not_found, setup_not_found, not_found (404)
//   not_open (409)        an answer to a setup question that is no longer the open one
//   database_missing, database_unreadable (503)   the instance has no readable database
//   internal_error (500)
//
// Times are milliseconds since the epoch. Lists page backwards: pass a
// response's nextBefore as `before` for the older page; null means no more.

export class ConsoleError extends Error {
  constructor(status, code, details = null) {
    super(code);
    this.status = status;
    this.code = code;
    if (details) {
      if (details.fieldErrors) this.fieldErrors = details.fieldErrors;
      if (details.message) this.detailMessage = details.message;
    }
  }
}

/**
 * @typedef {{ id: string, displayName: string, channel: string, connectors: string[], scheduler: 'workers' | 'legacy', isDefault: boolean }} Instance
 * @typedef {{ runtime: string | null, model: string | null, effort: string | null, epoch: number | null }} RouterSettings
 * @typedef {{ runtime: string | null, followsRouter: boolean, model: string | null, effort: string | null, slots: number, reservedSlots: number,
 *   unavailable: { until: number, reason: string } | null }} WorkerSettings
 * @typedef {{ id: string, primary: boolean, channelName?: string, account?: string | null, nickname?: string, state: 'connected' | 'offline' | 'unknown' | 'stopped' | string, retryAt: number | null, error: string | null }} Connector
 *
 * @typedef {object} Status
 * @property {Instance} instance
 * @property {number} generatedAt
 * @property {{ reachable: boolean, failure: 'network' | 'unauthorized' | 'malformed' | null, httpStatus: number | null,
 *   status: 'ready' | 'degraded' | 'starting' | 'unhealthy' | null, uptimeSeconds: number | null, activeTurns: number | null }} service
 *   What the daemon's /health said, or why it could not be read.
 * @property {'offline' | 'unknown' | 'starting' | 'working' | 'idle'} routerState
 * @property {Connector[]} connectors
 * @property {RouterSettings} router
 * @property {WorkerSettings | null} worker  null unless the scheduler is 'workers', like tasks.
 * @property {{ running: number, waiting: number, ended: number,
 *   slots: { used: number, of: number, reserved: number, reservedOf: number } } | null} tasks
 * @property {number} queued  Inputs waiting for the router.
 *
 * @typedef {object} SetupSession
 * @property {string} id
 * @property {'running' | 'cancelling' | 'done' | 'stopped' | 'cancelled' | 'failed'} state
 *   done: saved and running. stopped: ended without that (declined, or the start failed; the entries say which).
 * @property {string} [error]  With 'failed'.
 * @property {number} version  Changes with anything below.
 * @property {{ kind: 'section' | 'text' | 'info' | 'warn' | 'success' | 'fail' | 'spin' | 'answer', text: string,
 *   step?: number, total?: number, label?: string }[]} entries
 *   What a terminal would show, in order: 'spin' is work in progress, 'answer' a question already answered (label).
 * @property {{ id: string, type: 'text' | 'secret' | 'confirm' | 'select' | 'multiselect', label: string, back: boolean,
 *   initial?: string | boolean | number[], choices?: { label: string, hint?: string, disabled?: boolean }[], min?: number,
 *   footer?: string, error?: string } | null} question  The open question.
 * @property {{ title: string, url: string, where: string, status: string, notes: string[], matrix: string[] } | null} scan
 *   A code to scan: `matrix` is its rows of '0' and '1' (quiet zone included), `url` what it encodes.
 * @property {{ keys: { key: string, label: string }[], back: boolean } | null} keys  Buttons while setup waits.
 *
 * @typedef {object} Runtime
 * @property {{ id: string, displayName: string, workspace: string | null, defaultWorkspace: boolean,
 *   soul: { kind: 'default' | 'file' | 'openviking', uri: string | null }, ov: 'local' | 'remote' | null }} basics
 * @property {RouterSettings} router
 * @property {WorkerSettings | null} worker
 * @property {string} scheduler
 * @property {string} channel
 * @property {string[]} connectors
 * @property {boolean} [availabilityPending]
 * @property {{ id: string, current: boolean, available: boolean | null, model: string | null, effort: string | null }[]} runtimes
 *
 * @typedef {object} Round  One inbound message and what the router did with it.
 * @property {number} id  The activity id; what `before` pages by.
 * @property {number | null} seq  Open its turn with activity({ seq }).
 * @property {number} at
 * @property {string} chat  A key for grouping consecutive rounds of one chat.
 * @property {string | null} chatId
 * @property {string | null} source  The connector: 'lark', 'weixin', …
 * @property {'p2p' | 'group' | 'timer' | string | null} sourceType
 * @property {string | null} sourceName  The group's name.
 * @property {string | null} sender
 * @property {string} text
 * @property {string | null} messageType
 * @property {'reply' | 'task' | 'silent' | 'held' | 'reaction' | 'recorded' | 'covered' | 'queued' | 'processing' | 'missing' | 'unrecorded'} decision
 * @property {string | null} group  Rounds one decision settled share a group.
 * @property {number | null} epoch  The router session the message went to.
 * @property {{ id: string, title: string, status: string, runtime: string | null, reopened: boolean }[]} tasks
 * @property {{ outboxId: number | null, state: 'sent' | 'queued' | 'uncertain' | 'blocked' | 'failed' | 'silent', action: string | null,
 *   text: string, reaction: string | null, reason: string | null, at: number }[]} replies
 * @property {{ kind: 'tool' | 'task', label: string, at: number }[]} steps
 * @property {number} tools
 * @property {number | null} durationMs
 * @property {string | null} runtime
 * @property {boolean} started
 * @property {boolean} missing
 *
 * @typedef {{ rounds: Round[], nextBefore: number | null, router: RouterSettings, currentEpoch: number | null,
 *   context: { runtime: string | null, inputTokens: number | null, cachedInputTokens: number | null, contextWindow: number | null,
 *     remaining: number | null, epoch: number | null, at: number } | null }} Conversation
 *
 * @typedef {object} Activity  One row of the daemon's activity journal.
 * @property {number} id
 * @property {string} kind  'message.received', 'agent.turn_started', 'agent.tool_called', 'delivery.sent', 'task.created', …
 * @property {string} category
 * @property {string} severity
 * @property {string} title
 * @property {string} summary
 * @property {string | null} status
 * @property {number | null} inboundSeq
 * @property {number | null} outboxId
 * @property {string | null} sourceType
 * @property {string | null} sourceName
 * @property {string | null} chatId
 * @property {string | null} source
 * @property {number} at
 * @property {object} detail  Per kind: toolName, input, output, runtime, inboundSeqs, durationMs, …
 *
 * @typedef {{ activities: Activity[], nextBefore: number | null,
 *   focus: { seq: number | null, missing?: true, from?: number, to?: number | null, truncated?: boolean } | null }} ActivityPage
 *   activities are oldest first; focus is set when one message's turn was asked for.
 *
 * @typedef {{ id: string, title: string, status: 'running' | 'waiting' | 'done' | 'blocked' | 'dropped' | 'failed' | 'stopped' | string,
 *   runtime: string | null, workerProfile: string | null, model: string | null, effort: string | null, requester: string | null, turns: number,
 *   createdAt: number, updatedAt: number, endedAt: number | null }} TaskSummary
 *
 * @typedef {TaskSummary & {
 *   note: string, request: string, summary: string, draft: string, question: string, artifacts: string[],
 *   rounds: { round: number, requester: string | null, openedAt: number, endedAt: number | null, outcome: string | null }[],
 *   inputs: { role: string, round?: number | null, text: string, at: number, deliveredAt: number | null }[],
 *   reports: { state: string, summary: string, at: number, settledAt: number | null }[],
 *   finalReport: { state: string, draft: string, at: number } | null,
 *   timeline: { kind: 'task.created' | 'task.turn_started' | 'task.turn_completed' | 'task.reported' | 'task.reopened' | 'task.ended'
 *     | 'task.runtime_switched' | 'task.delivered' | 'task.unrelayed' | 'task.report_settled' | 'task.report_silent' | 'task.report_handed_back' | 'task.report_queued' | 'task.report_sent' | 'task.report_uncertain' | 'task.report_failed', detail: string, at: number }[],
 *   hasSession: boolean }} Task
 *
 * @typedef {{ runtime: string | null, state: 'ok' | 'none' | 'missing' | 'unsupported',
 *   nextBefore?: string | null, oversized?: boolean,
 *   entries: { role: 'input' | 'worker' | 'tool' | string, text: string,
 *     totalCalls?: number, omittedCalls?: number, toolCounts?: Record<string, number>,
 *     calls?: { name: string, args: unknown }[] }[] }} TaskSession
 *
 * @typedef {{ reachable: boolean, failure: string | null, displayName: string, writable: boolean, revision: string, connectors: Connector[] }} Channels
 *
 * @typedef {object} LarkProfile  The Lark bot and the groups it is in, as Lark says now.
 * @property {'ok' | 'unknown'} state  'unknown': the instance has no Lark connector or profile.
 * @property {number} [checkedAt]
 * @property {{ name: string | null, avatar: boolean } | null} bot
 * @property {'ok' | 'forbidden' | 'failed'} [botState]
 * @property {{ state: 'ok' | 'forbidden' | 'failed' | 'unknown', hasMore: boolean,
 *   items: { id: string, name: string | null, avatar: boolean }[] }} chats
 *
 * @typedef {{ id: string, source: string | null, type: 'group' | 'p2p' | 'doc_comment' | string | null, name: string | null, peer?: string | null,
 *   received: number, sent: number, week: number, lastAt: number | null, preview: string, previewFromBot: boolean }} ChatSummary
 * @typedef {{ chats: ChatSummary[],
 *   sources: Record<string, { groups: number, direct: number, documents: number, week: number, lastAt: number | null }> }} Chats
 *
 * @typedef {{ id: string, at: number, text: string } & (
 *   { from: 'bot', reply: boolean, uncertain: boolean, recalled: boolean }
 *   | { from: 'person' | 'other-bot', sender: string | null, senderId: string | null, messageType: string | null, thread: boolean, reactions: string[] }
 * )} ChatMessage
 * @typedef {{ id: string, source: string | null, type: string | null, name: string | null, peer: string | null, received: number,
 *   botName: string, messages: ChatMessage[], nextBefore: number | null }} Chat
 *
 * @typedef {{ count: number, lastAt: number | null }} Archive  entries in one of the daemon's archives in OpenViking
 * @typedef {{ id: number, seq: number | null, at: number, from: string | null, source: string | null, chatType: string | null,
 *   chatName: string | null, ownerFiles: number, senderFiles: number, search: 'unknown' | 'off' | 'hits' | 'none' | 'timeout' | 'failed',
 *   hits: { uri: string, category: string, score: number }[] }} AttachedMemory  what the daemon attached to one line
 * @typedef {{ state: 'ok' | 'not_configured' | 'unreachable' | 'unauthorized' | 'error',
 *   sync: { synced: number, archived: number, archivedAt: number | null, pending: number } | null,
 *   stored: { mail: Archive | null, meetings: Archive | null } | null,
 *   soul: { kind: 'default' | 'file' | 'openviking', uri: string | null, readable: boolean | null },
 *   attached: AttachedMemory[] }} OpenViking
 *
 * @typedef {{ id: string, title: string, text: string, timezone: string, nextRunAt: number, schedule: object, maxRuns: number | null,
 *   runCount: number, lastRunAt: number | null, createdAt: number,
 *   delivery: { mode: 'owner' } | { mode: 'chat', source: string | null, chatId: string | null, chatName?: string | null, chatType?: string | null } }} Timer
 * @typedef {{ storage: 'sqlite' | 'ov', state: 'ok' | 'not_configured' | 'error', timers: Timer[] }} Timers
 *
 * @typedef {object} ServiceJob  A start, stop, restart or upgrade the console ran or is running.
 * @property {string} id
 * @property {'start' | 'stop' | 'restart' | 'upgrade'} action
 * @property {boolean} all  It is for every instance, not this one alone.
 * @property {'running' | 'succeeded' | 'failed'} status
 * @property {'publishing' | 'rolling' | null} phase  Of a running upgrade: fetching the release, then restarting onto it.
 * @property {number} createdAt
 * @property {number | null} finishedAt
 * @property {string | null} error
 * @property {{ version: string | null, unchanged: boolean, published: boolean, skippedOlder: boolean,
 *   staleVersion: string | null, restartsConsole: boolean } | null} result  `unchanged`: already running or already
 *   on the release, left alone. `restartsConsole`: the console moves to the new release and will not answer for a moment.
 *
 * @typedef {object} Service
 * @property {boolean} writable  This console has an API key, so it may change things.
 * @property {boolean} controllable  This console can run jobs at all.
 * @property {boolean} upgradeAvailable  Automatic upgrades are supported on this platform.
 * @property {{ state: 'online' | 'stopped' | 'stopping' | 'launching' | 'errored' | 'one-launch-status' | 'waiting restart' | 'absent' | 'unknown',
 *   since: number | null, restarts: number, version: string | null }} process  What pm2 says. `absent`: not in its
 *   list; `unknown`: pm2 could not be asked.
 * @property {{ version: string | null }} installed  The release a start or restart uses.
 * @property {ServiceJob | null} job  The running job that covers this instance, else the last one.
 * @property {'job' | 'updating' | 'restarting' | null} busy  What else keeps an action from starting now.
 *
 * @typedef {{ stream: 'out' | 'err', missing: boolean, continues: boolean, earlier: boolean, next: number,
 *   lines: { at: number | null, level: string | null, text: string, detail: string }[] }} Logs
 */

export function createConsoleClient({ baseUrl = '', source = null, apiKey = null, fetch = globalThis.fetch } = {}) {
  function url(path, query = {}) {
    query ??= {};
    const params = new URLSearchParams(Object.entries(query).filter(([, value]) => value != null));
    const target = source ? `/api/sources/${encodeURIComponent(source)}${path.slice('/api'.length)}` : path;
    return `${baseUrl}${target}${params.size ? `?${params}` : ''}`;
  }

  // `body`, when given, is sent as JSON with POST.
  async function request(path, query, body, extraHeaders = null) {
    const key = typeof apiKey === 'function' ? apiKey() : apiKey;
    try {
      return await fetch(url(path, query), {
        headers: {
          ...(key ? { authorization: `Bearer ${key}` } : {}),
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          ...(extraHeaders ?? {}),
        },
        ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
      });
    } catch {
      throw new ConsoleError(0, 'network');
    }
  }

  async function get(path, query, sent) {
    const response = await request(path, query, sent);
    const body = await response.json().catch(() => null);
    if (!response.ok) throw new ConsoleError(response.status, body?.error ?? 'error', body);
    if (!body || typeof body !== 'object') throw new ConsoleError(response.status, 'malformed');
    return body;
  }

  return {
    sources: () => get('/api/sources'),
    addSource: (input) => get('/api/sources', undefined, input),
    deleteSource: (id) => get(`/api/sources/${encodeURIComponent(id)}/delete`, undefined, {}),
    /** @returns {Promise<{ instances: Instance[] }>} */
    instances: () => get('/api/instances'),

    /**
     * `ovsa setup` from the page: add, change or remove instances. One setup runs at a time, on the server; the
     * page shows its SetupSession and answers it. Needs a console with an API key (`writable`).
     */
    setup: {
      /** @returns {Promise<{ writable: boolean, session: SetupSession | null }>} The running setup, or the last one. */
      state: () => get('/api/setup'),
      /** Starts a setup on an instance (`{ change: id }` or `{ remove: id }`), or returns the one that runs. @returns {Promise<SetupSession>} */
      start: (language, target) => get('/api/setup/sessions', undefined, { ...(language ? { language } : {}), ...(target ? { target } : {}) }),
      /**
       * With `version` (the one the page has), `{ id, state, version, unchanged: true }` while nothing changed.
       * @returns {Promise<SetupSession | { id: string, state: string, version: number, unchanged: true }>}
       */
      read: (id, { version } = {}) => get(`/api/setup/sessions/${id}`, { version: version || undefined }),
      /**
       * Answers the open question: `{ question, value }` (text and secret: a string; confirm: a boolean; select: the
       * choice's index; multiselect: indexes) or `{ question, back: true }`. Presses a button of `keys`: `{ key }` or
       * `{ back: true }`. An answer the question does not take comes back with `question.error`.
       * @returns {Promise<SetupSession>}
       */
      answer: (id, answer) => get(`/api/setup/sessions/${id}/answer`, undefined, answer),
      /** @returns {Promise<SetupSession>} */
      cancel: (id) => get(`/api/setup/sessions/${id}/cancel`, undefined, {}),
    },

    /** Standalone form-based instance creation (#/instances/new). */
    newInstance: {
      preflight: ({ refresh = false } = {}) => get('/api/setup/new-instance/preflight', refresh ? { refresh: '1' } : {}),
      checkOv: (body) => get('/api/setup/new-instance/check-ov', undefined, body),
      checkDsh: (body) => get('/api/setup/new-instance/check-dsh', undefined, body),
      startFlow: (body) => get('/api/setup/new-instance/flows', undefined, body),
      readFlow: (id, { version } = {}) => get(`/api/setup/new-instance/flows/${id}`, { version: version || undefined }),
      submitFlowInput: (id, value) => get(`/api/setup/new-instance/flows/${id}/input`, undefined, { value }),
      cancelFlow: (id) => get(`/api/setup/new-instance/flows/${id}/cancel`, undefined, {}),
    },

    /** The routes of one instance. */
    instance(id) {
      const base = `/api/instances/${encodeURIComponent(id)}`;
      return {
        quality: range => get(`${base}/quality`, {
          ...(range && typeof range === 'object' ? {start:range.start,end:range.end} : {days:range}),
          // Older remote Consoles may otherwise attach stored model reports.
          mode:source ? 'rules' : undefined,
        }),
        analysis: source ? null : {
          history: options => get(`${base}/quality/analysis/history`,null,options),
        },
        /** @returns {Promise<Status>} */
        status: () => get(`${base}/status`),
        /** @returns {Promise<Runtime>} */
        runtime: (query) => get(`${base}/runtime`, query),
        dsh: () => get(`${base}/dsh`),
        saveDsh: payload => get(`${base}/dsh`, null, payload),
        /** Conditional conversation read with weak ETag / 304 support for lightweight polling. */
        conversationSnapshot: async ({ before, ifNoneMatch } = {}) => {
          const response = await request(
            `${base}/conversation`,
            { before },
            undefined,
            ifNoneMatch ? { 'if-none-match': ifNoneMatch } : null,
          );
          const etag = response.headers?.get?.('etag') ?? null;
          if (response.status === 304) {
            return { unchanged: true, etag: etag ?? ifNoneMatch ?? null, data: null };
          }
          const body = await response.json().catch(() => null);
          if (!response.ok) throw new ConsoleError(response.status, body?.error ?? 'error', body);
          if (!body || typeof body !== 'object') throw new ConsoleError(response.status, 'malformed');
          return { unchanged: false, etag, data: body };
        },
        /** The page ending at a message seq, or an older page by receipt activity id. @returns {Promise<Conversation | null>} */
        conversation: async ({ before, seq } = {}) => {
          if (seq == null) return get(`${base}/conversation`, { before });
          // The existing conversation cursor is exclusive and uses activity IDs.
          // Resolve the message through the trace API so this also works on older remote consoles.
          const { activities } = await get(`${base}/activity`, { seq });
          const receipt = activities.findLast((row) => row.kind === 'message.received' && row.inboundSeq === seq);
          if (receipt && Number.isSafeInteger(receipt.id + 1)) {
            const page = await get(`${base}/conversation`, { before: receipt.id + 1 });
            if (page.rounds.some((round) => round.seq === seq)) return page;
          }
          // IM messages are stored independently of their receipt in the activity journal.
          const review = await get(`${base}/review-case`, { seq }).catch((error) => {
            if (error.code === 'review_case_not_found') return null;
            if (['remote_review_unavailable', 'not_found'].includes(error.code)) {
              throw new ConsoleError(404, 'conversation_lookup_unavailable');
            }
            throw error;
          });
          if (!review) return null;
          if (review.anchor?.seq !== seq) throw new ConsoleError(502, 'malformed');
          throw new ConsoleError(404, 'conversation_trace_unavailable');
        },
        /**
         * The newest page, or one of: `before` an id (the older page), `after` an id (rows since, for polling),
         * `seq` (the turn that took that message up).
         * @returns {Promise<ActivityPage>}
         */
        activity: ({ before, after, seq, input } = {}) => get(`${base}/activity`, { before, after, seq, input }),
        /** Every live task and the most recent ended ones. @returns {Promise<{ enabled: boolean, tasks: TaskSummary[] }>} */
        tasks: () => get(`${base}/tasks`),
        /** @returns {Promise<Task>} */
        task: (taskId) => get(`${base}/tasks/${encodeURIComponent(taskId)}`),
        /** @returns {Promise<TaskSession>} */
        taskSession: (taskId, { before } = {}) => get(`${base}/tasks/${encodeURIComponent(taskId)}/session`, { before }),
        /** Stops a running, queued, or waiting task. */
        stopTask: (taskId, body = {}) => get(`${base}/tasks/${encodeURIComponent(taskId)}/stop`, undefined, body),
        reviewFlow: (options) => get(`${base}/review-flow`, options),
        reviewInbox: (options) => get(`${base}/review-inbox`, options),
        reviewCase: (options) => get(`${base}/review-case`, options),
        /** @returns {Promise<Channels>} */
        channels: () => get(`${base}/channels`),
        channelCatalog: () => get(`${base}/channels/catalog`),
        renameChannel: (body) => get(`${base}/channels/name`, undefined, body),
        addChannel: (body) => get(`${base}/channels`, undefined, body),
        startChannelFlow: (body) => get(`${base}/channels/flows`, undefined, body),
        readChannelFlow: (flowId, { version } = {}) => get(`${base}/channels/flows/${flowId}`, { version: version || undefined }),
        submitChannelFlowInput: (flowId, value) => get(`${base}/channels/flows/${flowId}/input`, undefined, { value }),
        cancelChannelFlow: (flowId) => get(`${base}/channels/flows/${flowId}/cancel`, undefined, {}),
        /** @returns {Promise<LarkProfile>} */
        lark: () => get(`${base}/channels/lark`),
        /**
         * The Lark bot's avatar, or a group's, where LarkProfile says there is one. An <img> cannot send the key,
         * so this is the image itself: show it with URL.createObjectURL.
         * @returns {Promise<Blob>}
         */
        async larkAvatar(chatId) {
          const response = await request(`${base}/channels/lark/avatar`, { chat: chatId });
          if (!response.ok) throw new ConsoleError(response.status, 'not_found');
          return response.blob();
        },
        /** @returns {Promise<Chats>} */
        chats: () => get(`${base}/chats`),
        /** `before` is a time. @returns {Promise<Chat>} */
        chat: (chatId, { before } = {}) => get(`${base}/chats/${encodeURIComponent(chatId)}`, { before }),
        /** @returns {Promise<OpenViking>} */
        openviking: (query) => get(`${base}/openviking`, query),
        memoryInput: (activity) => get(`${base}/openviking/input-memory`, { activity }),
        memorySoul: () => get(`${base}/openviking/soul`),
        memoryArchive: (kind, id) => get(`${base}/openviking/archives/${kind}`, { id }),
        workerDefaults: () => get(base + '/worker'),
        updateWorkerDefaults: (change) => get(base + '/worker', undefined, change),
        workerModels: (runtime) => get(base + '/worker/models', { runtime }),
        workerSkills: () => get(base + '/worker/skills'),
        governance: ({ statusOnly = false } = {}) => get(`${base}/governance`, statusOnly ? { view: 'status' } : undefined),
        saveGovernance: (change) => get(`${base}/governance`, undefined, change),
        workerProfiles: () => get(`${base}/worker-profiles`),
        updateWorkerProfiles: (change) => get(`${base}/worker-profiles`, undefined, change),
        routerControls: (query) => get(`${base}/router`, query),
        updateRouter: (change) => get(`${base}/router`, undefined, change),
        updateScheduler: (change) => get(`${base}/router/scheduler`, undefined, change),
        /** @returns {Promise<Timers>} */
        timers: () => get(`${base}/timers`),
        /**
         * The instance as a process. The four actions start a job on the server and answer `{ job }` at once; `read`
         * follows it. They need a `writable` console (403 `api_key_required`) that runs jobs (503
         * `control_unavailable`), and one job runs at a time (409 `busy`; 503 `console_restarting` while the console
         * moves to another release).
         */
        service: {
          /** @returns {Promise<Service>} */
          read: () => get(`${base}/service`),
          /** Starts it from the installed release; one already running is left alone. @returns {Promise<{ job: ServiceJob }>} */
          start: () => get(`${base}/service/start`, undefined, {}),
          /** Stops it, and keeps it stopped until it is started. @returns {Promise<{ job: ServiceJob }>} */
          stop: () => get(`${base}/service/stop`, undefined, {}),
          /** @returns {Promise<{ job: ServiceJob }>} */
          restart: () => get(`${base}/service/restart`, undefined, {}),
          /**
           * Publishes the latest release and restarts the instance onto it; with `all`, every instance. Nothing
           * restarts when it is already on it. A console left behind by the release restarts itself afterwards.
           * @returns {Promise<{ job: ServiceJob }>}
           */
          upgrade: ({ all = false } = {}) => get(`${base}/service/upgrade`, undefined, all ? { all: true } : {}),
        },
        /**
         * The end of one of the instance's log files, at most a few hundred lines. `after` is the `next` of the read
         * before: the answer is then what was written since (`continues`), or the end again when the file was
         * rotated or grew past one read.
         * @returns {Promise<Logs>}
         */
        logs: ({ stream = 'out', after, before } = {}) => get(`${base}/logs`, { stream, after: after || undefined, before }),
      };
    },
  };
}
