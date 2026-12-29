import { timelineScroll } from './timeline-scroll.js';
import { localized, t } from './i18n.js';

// An instance as a process: start, stop, restart, upgrade and its log. The
// server runs each action as a job (src/console/service.mjs); this page asks
// for one, follows it, and says how it ended.

const JOB_POLL_MS = 1000;
// How long the page waits for a console that said it moves to another release.
const CONSOLE_MOVE_MS = 120_000;
const LOG_POLL_MS = 2000;
const LOG_MAX_ROWS = 2000;

const PROCESS = localized(() => ({
  online: [t("运行中"), 'ok'], stopped: [t("已停止"), ''], stopping: [t("停止中"), 'warn'], launching: [t("启动中"), 'info'],
  'one-launch-status': [t("启动中"), 'info'], 'waiting restart': [t("等待重启"), 'warn'], errored: [t("反复退出，已不再自动重启"), 'bad'],
  absent: [t("未启动"), ''], unknown: [t("读不到进程列表"), 'warn'],
}));

// What each action is called, what it costs (said before it is confirmed), and how its job reads.
const ACTIONS = localized(() => ({
  start: { label: t("启动"), running: t("正在启动…"), failed: t("启动没有成功") },
  stop: {
    label: t("停止"), confirm: t("确认停止"), tone: 'danger', running: t("正在停止…"), failed: t("停止没有成功"),
    cost: t("停止后这个实例不再收发消息，运行中的任务会等到下次启动再继续。"),
  },
  restart: {
    label: t("重启"), confirm: t("确认重启"), running: t("正在重启…"), failed: t("重启没有成功"),
    cost: t("重启会打断正在处理的消息，大约半分钟内不收发消息；运行中的任务在重启后接着做。"),
  },
  upgrade: {
    label: t("升级"), confirm: t("确认升级"), running: t("正在升级…"), failed: t("升级没有完成"),
    cost: t("下载最新版本并重启到新版本，已是最新时什么都不动。换了版本后管理台自己也会重启，页面会断开几秒。"),
  },
}));

const REFUSED = localized(() => ({
  api_key_required: t("这个管理台没有设置 API key，只能查看。在这台机器上运行 ovsa console auth 设置后再操作。"),
  upgrade_unavailable: t("当前平台不支持自动升级，请重新运行安装程序后重启。"),
  busy: t("管理台正在执行另一个启停或升级，等它结束再试。"),
  console_restarting: t("管理台正在重启，稍后再试。"),
  control_unavailable: t("这个管理台不能启停实例。"),
  instance_not_found: t("实例不存在或已被移除。"),
  network: t("连不上管理台服务。"),
}));

export function createServiceControl({ h, client, show, pageHead, refreshButton, errorText, time, clock, kvRow, instanceName, instances, alive, onSettled, onUnauthorized }) {
  // One block per instance, kept across the overview's refreshes so that a
  // confirmation in progress and a job being followed stay on the page.
  const blocks = new Map();

  function jobText(job) {
    const action = ACTIONS[job.action] ?? { running: t("正在执行…"), failed: t("没有成功") };
    const scope = job.all ? t("（全部实例）") : '';
    if (job.status === 'running') {
      if (job.action === 'upgrade' && job.phase === 'publishing') return ['info', t("正在下载并检查最新版本…{0}", scope)];
      if (job.action === 'upgrade' && job.phase === 'rolling') return ['info', t("正在把实例切到新版本…{0}", scope)];
      return ['info', `${action.running}${scope}`];
    }
    const when = time(job.finishedAt);
    if (job.status === 'failed') return ['bad', `${action.failed}${scope}（${when}）：${job.error ?? t("原因未知")}`];
    const result = job.result ?? {};
    const version = result.version ?? '';
    if (job.action === 'stop') return ['', t("已停止（{0}）", when)];
    if (job.action === 'start') return ['ok', result.unchanged ? t("已经在运行，没有改动（{0}）", when) : t("已启动并就绪（{0}）", when)];
    if (job.action === 'restart') return ['ok', t("已重启并就绪{0}（{1}）", scope, when)];
    if (result.skippedOlder) return ['', t("发布通道的版本{0}比当前的旧，保持 {1} 不动（{2}）", result.staleVersion ? ` ${result.staleVersion} ` : '', version, when)];
    const moved = result.unchanged ? t("已经是最新版本 {0}，没有重启", version) : t("已升级到 {0} 并就绪", version);
    const runtimes = result.runtimes?.length ? t("。同时更新了 {0}", result.runtimes.join(', ')) : '';
    return ['ok', `${moved}${scope}（${when}）${runtimes}${result.restartsConsole ? t("。管理台正在切到新版本，页面稍后自动刷新。") : ''}`];
  }

  function createBlock(instance) {
    const rows = h('div', {});
    const controls = h('div', { class: 'service-controls' });
    const note = h('div', { class: 'service-note', role: 'status', 'aria-live': 'polite', hidden: true });
    const node = h('div', { class: 'service' }, rows, controls, note);
    let data = null;
    let failure = null;
    // The action being confirmed, and the one whose request is on its way.
    let confirming = null;
    let sending = false;
    let refusal = null;
    let timer = null;
    let reading = false;
    // The job that said the console moves to another release: once the console
    // that answers no longer knows it, the page it serves is the new one.
    let consoleMoves = null;
    let movesUntil = 0;
    let stopEscape = null;

    const say = (tone, ...content) => {
      note.className = `service-note ${tone}`;
      note.replaceChildren(...content.filter((item) => item != null).map((item) => (typeof item === 'string' ? h('span', {}, item) : item)));
      note.hidden = false;
    };

    async function act(action, body = {}) {
      confirming = null;
      refusal = null;
      sending = true;
      draw();
      try {
        const answer = await client.instance(instance).service[action](body);
        data = { ...data, job: answer.job, busy: null };
      } catch (error) {
        if (error?.status === 401) { onUnauthorized(); return; }
        refusal = REFUSED[error?.code] ?? t("没有执行（{0} {1}）", error?.status || '', error?.code || '');
      } finally {
        sending = false;
      }
      draw();
      follow();
    }

    function confirmRow(name) {
      const action = ACTIONS[name];
      const others = instances().filter((item) => item.id !== instance).length;
      const all = name === 'upgrade' && others > 0
        ? h('input', { type: 'checkbox', id: `service-all-${instance}` }) : null;
      const cancel = () => { confirming = null; draw(); controls.querySelector(`[data-action="${name}"]`)?.focus(); };
      // Escape leaves the confirmation wherever the focus is.
      const onKey = (event) => { if (event.key === 'Escape') cancel(); };
      document.addEventListener('keydown', onKey);
      stopEscape = () => document.removeEventListener('keydown', onKey);
      // What it costs is said where the action's button was, the buttons below it: the second click of a double
      // click lands on the text.
      const row = h('div', { class: 'service-confirm' },
        h('p', {}, action.cost),
        all ? h('label', { class: 'service-all', for: all.id }, all, t("同时升级其他 {0} 个实例", others)) : null,
        h('div', { class: 'service-confirm-actions' },
          h('button', { class: 'btn small', type: 'button', onclick: cancel }, t("取消")),
          h('button', { class: `btn small ${action.tone === 'danger' ? 'danger' : 'primary'}`, type: 'button', 'data-confirm': name,
            onclick: () => act(name, all?.checked ? { all: true } : {}) }, action.confirm)));
      return row;
    }

    function draw() {
      stopEscape?.();
      stopEscape = null;
      if (!data) {
        rows.replaceChildren(kvRow(t("进程"), failure ? h('span', { class: 'muted' }, errorText(failure)) : h('span', { class: 'muted' }, t("读取中…"))));
        controls.replaceChildren();
        note.hidden = true;
        return;
      }
      const [stateText, tone] = PROCESS[data.process.state] ?? [data.process.state, ''];
      const { version } = data.process;
      const installed = data.installed.version;
      const behind = version && installed && version !== installed;
      rows.replaceChildren(
        kvRow(t("进程"), h('span', { class: 'service-state' }, h('span', { class: `chip ${tone}` }, stateText),
          data.process.since ? h('span', { class: 'muted num' }, t("{0} 启动", time(data.process.since, { date: true }))) : null,
          data.process.restarts ? h('span', { class: 'muted num', title: t("pm2 记录的重启次数，包含升级和手动重启") }, t("重启过 {0} 次", data.process.restarts)) : null)),
        kvRow(t("版本"), h('span', { class: 'service-state' }, h('span', { class: 'version-pill num' }, version ?? installed ?? '—'),
          behind ? h('span', { class: 'chip warn', title: t("已安装的版本比这个实例运行的新，重启或升级后切过去") }, t("已安装 {0}", installed)) : null)));

      const job = data.job;
      const working = job?.status === 'running';
      const state = data.process.state;
      const names = (state === 'unknown' ? [] : ['online', 'stopping', 'launching', 'one-launch-status', 'waiting restart'].includes(state)
        ? ['restart', 'stop', 'upgrade'] : ['start', 'upgrade'])
        .filter((name) => name !== 'upgrade' || data.upgradeAvailable !== false);
      const blocked = !data.writable || working || sending || Boolean(data.busy);
      if (confirming && (blocked || !names.includes(confirming))) confirming = null;
      const logs = h('a', { class: 'link service-logs', href: '#/logs' }, t("查看日志 ›"));
      if (confirming) {
        controls.replaceChildren(confirmRow(confirming));
        controls.querySelector('[data-confirm]').focus();
      } else {
        controls.replaceChildren(...(data.controllable ? names.map((name) => h('button', {
          class: `btn small ${ACTIONS[name].tone ?? ''}`, type: 'button', disabled: blocked, 'data-action': name,
          onclick: () => {
            refusal = null;
            if (!ACTIONS[name].confirm) { act(name); return; }
            confirming = name;
            draw();
          } }, ACTIONS[name].label)) : []), logs);
      }

      if (refusal) say('bad', refusal);
      // What is being confirmed says what it costs; how the last job went is not about it.
      else if (confirming) note.hidden = true;
      else if (working) say('info', h('span', { class: 'spin' }), jobText(job)[1]);
      else if (sending) say('info', h('span', { class: 'spin' }), t("正在提交…"));
      // The upgrade that makes the console restart says so itself, with how it went.
      else if (data.busy && !(data.busy === 'restarting' && job?.result?.restartsConsole)) say('', { job: t("管理台正在启停或升级另一个实例，结束后这里可以操作。"), updating: t("管理台正在更新自己，结束后这里可以操作。"), restarting: t("管理台正在重启，页面稍后恢复。") }[data.busy]);
      else if (!data.controllable) say('', REFUSED.control_unavailable);
      else if (!data.writable) say('', t("只读：给管理台设置 API key 后才能启停和升级（在这台机器上运行 "), h('span', { class: 'mono' }, 'ovsa console auth'), '）。');
      else if (job) say(...jobText(job), job.status === 'failed' ? h('a', { class: 'link service-why', href: '#/logs' }, t("看日志 ›")) : null);
      else if (state === 'unknown') say('', t("读不到 pm2 的进程列表，暂时不能启停。"));
      else note.hidden = true;
    }

    // Follows a running job, or a console that is busy, until it has ended.
    function follow() {
      clearTimeout(timer);
      // A console that never restarted is not waited for forever.
      if (consoleMoves !== null && Date.now() > movesUntil) consoleMoves = null;
      const pending = data?.job?.status === 'running' || Boolean(data?.busy) || consoleMoves !== null;
      if (pending && node.isConnected) timer = setTimeout(refresh, JOB_POLL_MS);
    }

    async function refresh() {
      if (reading) return;
      reading = true;
      const wasWorking = data?.job?.status === 'running';
      try {
        const next = await client.instance(instance).service.read();
        failure = null;
        if (consoleMoves !== null && next.job?.id !== consoleMoves) { location.reload(); return; }
        data = next;
        if (consoleMoves === null && wasWorking && next.job?.status === 'succeeded' && next.job.result?.restartsConsole) {
          consoleMoves = next.job.id;
          movesUntil = Date.now() + CONSOLE_MOVE_MS;
        }
      } catch (error) {
        if (error?.status === 401) { onUnauthorized(); return; }
        // A console that is restarting does not answer for a few seconds: keep what is shown.
        if (!data) failure = error;
      } finally {
        reading = false;
      }
      if (!confirming) draw();
      follow();
      if (wasWorking && data?.job?.status !== 'running') onSettled();
    }

    draw();
    return { node, refresh };
  }

  // The rows and buttons for the overview's instance panel.
  function panel(instance) {
    if (!blocks.has(instance)) blocks.set(instance, createBlock(instance));
    const block = blocks.get(instance);
    // Read once it is on the page: following a job needs the node attached.
    queueMicrotask(() => block.refresh());
    return block.node;
  }

  // ------------------------------------------------------------ logs

  const LEVEL = { error: 'bad', warn: 'warn', info: 'info', debug: 'faint' };

  // Tokenize JSON-like structured log payloads (including truncated lines ending
  // with `…`) into syntax-highlighted spans without altering row.textContent.
  const JSON_TOKEN = /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false)\b|\b(null)\b|((?<!\w)-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b)|([{}\[\]:,])/g;
  const PLAIN_TOKEN = /("(?:\\.|[^"\\])*")|(\b[A-Za-z_][A-Za-z0-9_.-]*)(=)|(\b(?:true|false)\b)|(\bnull\b)|(\b\d+(?:\.\d+)?(?:ms|s)?\b)/g;

  function highlightJson(text) {
    const frag = document.createDocumentFragment();
    let last = 0;
    JSON_TOKEN.lastIndex = 0;
    let match;
    while ((match = JSON_TOKEN.exec(text)) !== null) {
      if (match.index > last) frag.append(text.slice(last, match.index));
      const [full, str, colon, bool, nil, num, punc] = match;
      if (str !== undefined) {
        frag.append(h('span', { class: colon ? 'log-tok-key' : 'log-tok-str' }, str));
        if (colon) frag.append(h('span', { class: 'log-tok-punc' }, colon));
      } else if (bool !== undefined) {
        frag.append(h('span', { class: 'log-tok-bool' }, bool));
      } else if (nil !== undefined) {
        frag.append(h('span', { class: 'log-tok-null' }, nil));
      } else if (num !== undefined) {
        frag.append(h('span', { class: 'log-tok-num' }, num));
      } else if (punc !== undefined) {
        frag.append(h('span', { class: 'log-tok-punc' }, punc));
      } else {
        frag.append(full);
      }
      last = match.index + full.length;
    }
    if (last < text.length) frag.append(text.slice(last));
    return frag;
  }

  function highlightPlain(text, jsonArray = false) {
    const trimmed = text.trimStart();
    if (jsonArray || trimmed.startsWith('{')) return highlightJson(text);
    if (trimmed.startsWith('[')) {
      try {
        JSON.parse(trimmed);
        return highlightJson(text);
      } catch {
        // A plain log message can start with a timestamp or a level in brackets.
      }
    }
    const frag = document.createDocumentFragment();
    let last = 0;
    PLAIN_TOKEN.lastIndex = 0;
    let match;
    while ((match = PLAIN_TOKEN.exec(text)) !== null) {
      if (match.index > last) frag.append(text.slice(last, match.index));
      const [full, str, key, eq, bool, nil, num] = match;
      if (str !== undefined) frag.append(h('span', { class: 'log-tok-str' }, str));
      else if (key !== undefined) {
        frag.append(h('span', { class: 'log-tok-key' }, key), h('span', { class: 'log-tok-punc' }, eq));
      } else if (bool !== undefined) frag.append(h('span', { class: 'log-tok-bool' }, bool));
      else if (nil !== undefined) frag.append(h('span', { class: 'log-tok-null' }, nil));
      else if (num !== undefined) frag.append(h('span', { class: 'log-tok-num' }, num));
      else frag.append(full);
      last = match.index + full.length;
    }
    if (last < text.length) frag.append(text.slice(last));
    return frag;
  }

  function logRow(line) {
    const levelClass = LEVEL[String(line.level ?? '').toLowerCase()] ?? '';
    const hasDetail = Boolean(line.detail);
    return h('div', { class: `log-row ${levelClass}`.trim() },
      h('span', { class: 'log-time num' }, line.at ? clock(line.at) : ''),
      h('span', { class: 'log-level' }, line.level ?? ''),
      h('span', { class: 'log-text' },
        hasDetail ? h('span', { class: 'log-event' }, line.text) : highlightPlain(line.text, line.jsonArray),
        hasDetail ? h('span', { class: 'log-detail' }, ' ', highlightJson(line.detail)) : null));
  }

  async function renderLogs(seq, instance, readLogs = client.instance(instance).logs) {
    let stream = 'out';
    let live = true;
    let next = null;
    let previous = null;
    let sequence = 0;
    let query = '';
    let reading = false;
    let problem = null;
    const list = h('div', { class: 'log-list', tabindex: '0', role: 'log', 'aria-label': t("实例日志") });
    const empty = h('div', { class: 'empty log-empty', role: 'status', hidden: true });
    const earlier = h('div', { class: 'log-earlier', hidden: true }, t("更早的日志没有加载：在这台机器上运行 "),
      h('span', { class: 'mono' }, `ovsa logs ${instance}`), t(" 查看完整输出。"));
    const historyLabel = t("加载更早的日志");
    const more = h('button', { type: 'button', class: 'btn small history-action', hidden: true, onclick: () => loadOlder(true) }, historyLabel);
    const scroll = timelineScroll(list, { loadOlder });
    const tabs = h('div', { class: 'pill-tabs', role: 'tablist' });
    const foot = h('div', { class: 'panel-foot' });
    const liveButton = h('button', { class: 'btn', type: 'button', onclick: () => { live = !live; drawChrome(); } });
    const filter = h('input', { type: 'search', placeholder: t("筛选已加载的日志"), 'aria-label': t("筛选已加载的日志"),
      oninput: () => {
        query = filter.value.trim().toLowerCase();
        applyFilter();
        drawChrome();
      } });
    const matches = (row) => !query || row.textContent.toLowerCase().includes(query);
    let logMissing = false;
    let loaded = false;
    let matched = 0;
    let gen = 0;

    function applyFilter() {
      let visible = 0;
      for (const row of list.children) {
        const showRow = matches(row);
        row.hidden = !showRow;
        if (showRow) visible += 1;
      }
      matched = visible;
      if (visible > 0) {
        empty.hidden = true;
        return;
      }
      if (list.children.length > 0 && query) {
        empty.hidden = false;
        empty.textContent = t("没有匹配的日志。");
      } else if (loaded && !problem) {
        empty.hidden = false;
        empty.textContent = logMissing ? t("还没有这个日志文件：实例可能从未启动过。") : t("这个日志现在是空的。");
      } else {
        empty.hidden = true;
      }
    }

    const streamTabs = [['out', t("输出")], ['err', t("错误输出")]].map(([key, label]) => {
      const tab = h('button', { class: 'pill-tab', role: 'tab', type: 'button', onclick: () => {
        if (stream === key) return;
        stream = key;
        gen += 1;
        next = null;
        previous = null;
        more.hidden = true;
        earlier.hidden = true;
        loaded = false;
        matched = 0;
        problem = null;
        empty.hidden = true;
        list.replaceChildren();
        drawChrome();
        load();
      } }, label);
      tabs.append(tab);
      return [key, tab];
    });

    function drawChrome() {
      for (const [key, tab] of streamTabs) {
        tab.classList.toggle('active', stream === key);
        tab.setAttribute('aria-selected', String(stream === key));
      }
      liveButton.setAttribute('aria-pressed', String(live));
      liveButton.replaceChildren(h('span', { class: `dot ${live ? 'ok' : ''}` }), live ? t(" 实时更新中") : t(" 已暂停"));
      const count = query ? t("匹配 {0} / {1} 行", matched, list.childElementCount) : t("已加载 {0} 行", list.childElementCount);
      foot.replaceChildren(h('span', { class: 'num' }, count), problem
        ? h('span', { class: 'log-problem', role: 'status' }, problem)
        : h('span', {}, t("凭证类内容已打码。")));
    }

    function logRows(lines) {
      return lines.map((line) => {
        const row = logRow(line);
        row.dataset.timelineKey = ++sequence;
        row.hidden = !matches(row);
        return row;
      });
    }

    function showReadError(error) {
      if (error?.status === 401) { onUnauthorized(); return; }
      problem = error?.code === 'log_unreadable' ? t("读不到日志文件。") : t("读取失败：{0}", errorText(error));
      applyFilter();
    }

    async function loadOlder(fromButton = false) {
      if (reading || !previous || !alive(seq)) return;
      reading = true;
      more.disabled = true;
      more.textContent = t("加载中…");
      const initialTop = list.scrollTop;
      const reqGen = gen;
      try {
        const page = await readLogs({ stream, before: previous });
        if (!alive(seq) || reqGen !== gen) return;
        problem = null;
        const position = scroll.capture();
        const added = logRows(page.lines);
        list.prepend(...added);
        previous = page.previous ?? null;
        more.hidden = !previous;
        earlier.hidden = Boolean(previous) || !page.earlier;
        applyFilter();
        scroll.restore(position, { prepend: true });
        if (fromButton && position.top === initialTop && position.top > list.clientHeight) {
          const lastAdded = added.findLast((row) => !row.hidden);
          if (lastAdded) list.scrollTop += lastAdded.getBoundingClientRect().bottom -
            list.getBoundingClientRect().top - list.clientHeight;
        }
      } catch (error) {
        if (alive(seq) && reqGen === gen) showReadError(error);
      } finally {
        reading = false;
        more.disabled = false;
        more.textContent = historyLabel;
        if (alive(seq)) {
          drawChrome();
          if (reqGen !== gen) load();
        }
      }
    }

    async function load() {
      if (reading) return;
      reading = true;
      const asked = stream;
      const reqGen = gen;
      try {
        const page = await readLogs({ stream: asked, after: next });
        if (!alive(seq) || reqGen !== gen) return;
        problem = null;
        loaded = true;
        const position = scroll.capture();
        if (!page.continues) {
          list.replaceChildren();
          previous = page.previous ?? null;
          more.hidden = !previous;
          earlier.hidden = Boolean(previous) || !page.earlier;
        }
        list.append(...logRows(page.lines));
        next = position.pinned && list.childElementCount > 4000 ? null : page.next || null;
        logMissing = Boolean(page.missing);
        applyFilter();
        if (!page.continues) scroll.latest();
        else scroll.restore(position);
      } catch (error) {
        if (alive(seq) && reqGen === gen) showReadError(error);
      } finally {
        reading = false;
        if (alive(seq)) drawChrome();
        // A tab picked while this read was on its way.
        if (alive(seq) && reqGen !== gen) load();
      }
    }

    drawChrome();
    show(
      pageHead(t("实例日志"), [instanceName(), t("实例进程最近写出的内容")], h('div', { class: 'head-actions' }, liveButton,
        refreshButton(() => load()))),
      h('section', { class: 'panel log-panel' },
        h('div', { class: 'log-bar' }, tabs, h('div', { class: 'log-tools' }, more,
          h('form', { class: 'mini-search', onsubmit: (event) => event.preventDefault() }, filter))),
        earlier, h('div', { class: 'log-reading-area' }, list, empty), foot));
    await load();
    const timer = setInterval(() => {
      if (!alive(seq)) { clearInterval(timer); return; }
      if (live && !document.hidden) load();
    }, LOG_POLL_MS);
  }

  return { panel, renderLogs };
}
