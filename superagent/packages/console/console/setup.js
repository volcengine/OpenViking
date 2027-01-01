import { noticePanel, pageCard, qrImage } from './channel-form.js';
import { localized, language, t } from './i18n.js';

// The setup page: `ovsa setup` as the server runs it (src/console/setup.mjs),
// shown and answered here. The server owns the flow; this page draws what it
// says, the open question as a form, and a code to scan as an image. It changes
// and removes instances; a new one is made on its own form (#/instances/new).

const POLL_MS = 1000;
const ENTRY_ICON = { info: '·', warn: '!', success: '✓', fail: '✕' };
const ENDED = localized(() => ({
  done: ['ok', t("向导已完成。")],
  stopped: ['warn', t("向导已结束，没有全部完成，原因见上面的记录。")],
  cancelled: ['', t("已取消，没有保存任何改动。")],
  failed: ['bad', t("向导出错中止")],
}));
const SVG = 'http://www.w3.org/2000/svg';

export function createSetupPage({ h, client, show, pageHead, errorText, hasInstances, onInstancesChanged }) {
  let session = null;
  let timer = null;
  let alive = false;
  // The question whose form is on the page, so a poll does not rebuild it
  // under what is being typed.
  let formFor = null;
  let lost = false;
  // The end state the instance list was last refreshed for.
  let ended = null;
  // Whether the code of a page to open is unfolded.
  let phone = false;

  const web = (text) => /^https?:\/\//i.test(text);
  // Text with its links clickable: setup prints addresses to open.
  const linked = (text) => String(text).split(/(https?:\/\/[^\s）)，。]+)/g).map((part) => (web(part)
    ? h('a', { class: 'link', href: part, target: '_blank', rel: 'noopener noreferrer' }, part) : part));

  function stop() {
    alive = false;
    clearTimeout(timer);
    timer = null;
  }

  function schedule() {
    clearTimeout(timer);
    if (alive && session && (session.state === 'running' || session.state === 'cancelling')) timer = setTimeout(poll, POLL_MS);
  }

  async function poll() {
    if (!alive || !session) return;
    try {
      const next = await client.setup.read(session.id, { version: session.version });
      if (!alive) return;
      // An answer sent meanwhile already brought a newer state than this poll.
      if (!next.unchanged && next.id === session.id && next.version < session.version) { schedule(); return; }
      const same = next.unchanged && next.state === session.state && !lost;
      lost = false;
      if (next.unchanged) session.state = next.state;
      else session = next;
      if (!same) draw();
    } catch (error) {
      if (!alive) return;
      if (error?.status === 404) session = { ...session, state: 'failed', error: t("管理台重启过，这次向导已经结束。"), question: null, scan: null, keys: null };
      else lost = true;
      draw();
    }
    schedule();
  }

  async function send(action) {
    try {
      session = await action();
      lost = false;
    } catch (error) {
      if (error?.code !== 'not_open') lost = true;
    }
    if (!alive) return;
    draw();
    schedule();
  }
  const answer = (body) => send(() => client.setup.answer(session.id, body));

  // ---- the record

  function entryNode(entry) {
    const text = entry.text.replace(/^\n+|\s+$/g, '');
    if (entry.kind === 'section') {
      return h('h2', { class: 'setup-section' }, text, entry.step ? h('span', { class: 'num' }, `${entry.step} / ${entry.total}`) : null);
    }
    if (!text) return null;
    if (entry.kind === 'notice') return noticePanel(h, text, entry.rows);
    if (entry.kind === 'answer') return h('div', { class: 'setup-answer' }, h('span', {}, entry.label), h('b', {}, text));
    if (entry.kind === 'text') return h('div', { class: 'setup-text' }, linked(text));
    if (entry.kind === 'spin') return h('div', { class: 'setup-line' }, h('span', { class: 'spin' }), h('span', {}, text));
    return h('div', { class: `setup-line ${entry.kind}` }, h('span', { class: 'setup-icon' }, ENTRY_ICON[entry.kind]), h('span', {}, linked(text)));
  }

  // ---- the open question

  const optionText = (choice) => h('span', { class: 'setup-option-text' }, h('b', {}, choice.label), choice.hint ? h('small', {}, choice.hint) : null);

  function questionForm(question) {
    const error = h('div', { class: 'setup-error', role: 'alert' }, question.error ?? '');
    const buttons = [];
    let read = () => null;
    let body;
    let options = [];
    const submit = (value) => {
      for (const button of buttons) button.disabled = true;
      answer({ question: question.id, value });
    };
    // With one way on, the button says it: no list to pick from.
    const only = question.type === 'select' && question.choices.length === 1 ? question.choices[0] : null;
    const ok = h('button', { class: 'btn primary', type: 'submit' }, only?.label ?? t("确定"));
    buttons.push(ok);

    if (question.type === 'text' || question.type === 'secret') {
      const input = h('input', {
        class: 'setup-input', type: question.type === 'secret' ? 'password' : 'text', value: question.type === 'text' ? question.initial ?? '' : '',
        autocomplete: question.type === 'secret' ? 'new-password' : 'off', spellcheck: 'false', 'aria-label': question.label,
      });
      read = () => input.value;
      body = input;
      queueMicrotask(() => { input.focus(); input.select(); });
    } else if (question.type === 'confirm') {
      const yes = h('button', { class: `btn ${question.initial ? 'primary' : ''}`, type: 'button', onclick: () => submit(true) }, t("是"));
      const no = h('button', { class: `btn ${question.initial ? '' : 'primary'}`, type: 'button', onclick: () => submit(false) }, t("否"));
      buttons.length = 0;
      buttons.push(yes, no);
      body = null;
      queueMicrotask(() => (question.initial ? yes : no).focus());
    } else if (only) {
      body = only.hint ? h('div', { class: 'setup-foot' }, only.hint) : null;
      read = () => 0;
      queueMicrotask(() => ok.focus());
    } else {
      const multiple = question.type === 'multiselect';
      const chosen = new Set(question.initial ?? []);
      const enabled = question.choices.map((choice, index) => (choice.disabled ? -1 : index)).filter((index) => index >= 0);
      options = question.choices.map((choice, index) => h('button', {
        class: 'setup-option', type: 'button', role: multiple ? 'checkbox' : 'radio', disabled: choice.disabled,
        'aria-checked': String(chosen.has(index)), tabindex: '-1',
        onclick: () => pick(index), ondblclick: () => { if (!multiple) submit(index); },
      }, h('span', { class: `setup-mark ${multiple ? 'box' : ''}` }), optionText(choice)));
      const refresh = () => options.forEach((option, index) => option.setAttribute('aria-checked', String(chosen.has(index))));
      let cursor = [...chosen].find((index) => enabled.includes(index)) ?? enabled[0];
      const focus = (index) => {
        cursor = index;
        options.forEach((option, at) => option.setAttribute('tabindex', at === index ? '0' : '-1'));
        options[index].focus();
      };
      function pick(index) {
        if (multiple) { if (chosen.has(index)) chosen.delete(index); else chosen.add(index); } else { chosen.clear(); chosen.add(index); }
        refresh();
        focus(index);
      }
      body = h('div', {
        class: 'setup-options', role: multiple ? 'group' : 'radiogroup', 'aria-label': question.label,
        onkeydown: (event) => {
          const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
          if (!step) return;
          event.preventDefault();
          // With none chosen yet, the first key chooses the row it is on.
          const next = multiple || chosen.size ? enabled[(enabled.indexOf(cursor) + step + enabled.length) % enabled.length] : cursor;
          if (multiple) focus(next); else pick(next);
        },
      }, options);
      read = () => (multiple ? [...chosen] : [...chosen][0]);
      queueMicrotask(() => focus(cursor));
    }

    const back = question.back ? h('button', { class: 'btn', type: 'button', onclick: () => {
      for (const button of buttons) button.disabled = true;
      answer({ question: question.id, back: true });
    } }, t("← 上一步")) : null;
    const insecure = question.type === 'secret' && location.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
    const form = h('form', { class: 'setup-ask panel', onsubmit: (event) => { event.preventDefault(); if (question.type !== 'confirm') submit(read()); } },
      h('h3', {}, linked(question.label)),
      body,
      question.footer ? h('div', { class: 'setup-foot' }, linked(question.footer)) : null,
      insecure ? h('div', { class: 'setup-foot warn' }, t("这个页面不是 HTTPS，填写的密钥会明文经过网络。不放心的话改用 ssh 隧道或终端里的 ovsa setup。")) : null,
      error,
      h('div', { class: 'setup-actions' }, back, h('span', { class: 'grow' }), question.type === 'confirm' ? buttons : ok));
    form.relabel = () => {
      if (!only) ok.textContent = t("确定");
      if (back) back.textContent = t("← 上一步");
      if (question.type === 'confirm') {
        buttons[0].textContent = t("是");
        buttons[1].textContent = t("否");
      }
      const warning = form.querySelector('.setup-foot.warn');
      if (warning) warning.textContent = t("这个页面不是 HTTPS，填写的密钥会明文经过网络。不放心的话改用 ssh 隧道或终端里的 ovsa setup。");
    };
    // What is known by now of the choices: some of it is looked up while they show.
    form.setChoices = (choices) => options.forEach((option, index) => option.lastChild.replaceWith(optionText(choices[index])));
    form.setError = (text) => {
      error.textContent = text ?? '';
      for (const button of buttons) button.disabled = false;
    };
    return form;
  }

  // ---- a wait: a code to scan, or buttons only

  function waitPanel({ scan, keys }) {
    const press = (body) => send(() => client.setup.answer(session.id, body));
    const buttons = [
      ...(keys?.keys ?? []).map((item) => h('button', { class: 'btn', type: 'button', onclick: () => press({ key: item.key }) }, item.label)),
      keys?.back ? h('button', { class: 'btn', type: 'button', onclick: () => press({ back: true }) }, t("← 返回")) : null,
    ];
    if (!scan) return h('div', { class: 'setup-ask panel setup-wait' }, h('div', { class: 'setup-actions' }, buttons));
    if (scan.page) {
      return h('div', { class: 'setup-ask panel setup-page' }, pageCard(h, { ...scan, phone, onPhone: (open) => { phone = open; }, actions: buttons }),
        scan.notes.map((note) => h('div', { class: 'setup-line info' }, h('span', { class: 'setup-icon' }, '·'), h('span', {}, note))));
    }
    return h('div', { class: 'setup-ask panel setup-scan' },
      h('div', { class: 'setup-qr' }, qrImage(scan.matrix)),
      h('div', { class: 'setup-scan-text' },
        h('h3', {}, scan.title),
        h('div', { class: 'setup-line' }, h('span', { class: 'spin' }), h('span', {}, scan.status)),
        scan.notes.map((note) => h('div', { class: 'setup-line info' }, h('span', { class: 'setup-icon' }, '·'), h('span', {}, note))),
        web(scan.url)
          ? h('div', { class: 'setup-foot' }, t("扫不出来的话，在{0}里打开：", scan.where), h('a', { class: 'link', href: scan.url, target: '_blank', rel: 'noopener noreferrer' }, t("打开链接")),
            ' · ', h('button', { class: 'link-button', type: 'button', onclick: (event) => {
              navigator.clipboard?.writeText(scan.url).then(() => { event.target.textContent = t("已复制"); }, () => {});
            } }, t("复制链接")))
          : null,
        h('div', { class: 'setup-actions' }, buttons)));
  }

  // ---- the page

  function head(actions) {
    return pageHead(t("实例管理"), [], actions);
  }

  function setupIcon() {
    const svg = document.createElementNS(SVG, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    svg.innerHTML = '<path d="M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6"/>';
    return h('span', { class: 'panel-icon info' }, svg);
  }

  function intro(note = null) {
    formFor = null;
    const any = hasInstances();
    const create = h('a', { class: any ? 'btn' : 'btn primary', href: '#/instances/new' }, t("+ 新建实例"));
    const begin = any
      ? h('button', { class: 'btn primary', onclick: () => { begin.disabled = true; send(() => client.setup.start(language)); } }, t("修改或删除实例"))
      : null;
    show(head(null), note,
      h('section', { class: 'panel setup-intro' },
        h('div', { class: 'setup-intro-head' }, setupIcon(), h('h2', {}, t("新建、修改或删除实例"))),
        any ? h('p', { class: 'muted' }, t("一次只能运行一个向导，可随时取消。")) : null,
        h('div', { class: 'setup-actions' }, begin, create)));
  }

  function draw({ relabel = false } = {}) {
    if (!alive) return;
    if (!session) { intro(); return; }
    const running = session.state === 'running';
    const cancel = running ? h('button', { class: 'btn', onclick: () => send(() => client.setup.cancel(session.id)) }, t("取消向导")) : null;
    const record = h('section', { class: 'setup-record' }, session.entries.map(entryNode));
    const banner = lost ? h('div', { class: 'banner bad' }, t("和管理台的连接断了，正在重试。")) : null;

    let active;
    if (running && session.question) {
      // The same question again: keep its form and what is typed in it.
      const kept = formFor === session.question.id ? document.querySelector('.setup-ask') : null;
      if (kept?.setError) {
        if (relabel) kept.relabel();
        else {
          kept.setError(session.question.error);
          if (session.question.choices) kept.setChoices(session.question.choices);
        }
        active = kept;
      } else {
        active = questionForm(session.question);
      }
      formFor = session.question.id;
    } else {
      formFor = null;
      if (running && (session.scan || session.keys)) active = waitPanel(session);
      else if (running) active = session.entries.some((entry) => entry.kind === 'spin') ? null : h('div', { class: 'setup-line setup-busy' }, h('span', { class: 'spin' }), h('span', {}, t("处理中")));
      else if (session.state === 'cancelling') active = h('div', { class: 'setup-line setup-busy' }, h('span', { class: 'spin' }), h('span', {}, t("正在取消。已经发起的扫码要等它过期才会结束，最长 15 分钟。")));
      else {
        const [tone, text] = ENDED[session.state] ?? ENDED.failed;
        active = h('div', { class: 'setup-end' },
          h('div', { class: `banner ${tone}` }, session.state === 'failed' ? `${text}：${session.error ?? ''}` : text),
          h('div', { class: 'setup-actions' },
            h('a', { class: 'btn primary', href: '#/status' }, t("回到概览")),
            h('button', { class: 'btn', onclick: () => { session = null; draw(); } }, t("再运行一次"))));
      }
    }
    const prevBody = document.querySelector('#main .page-workspace-body');
    const usesBodyScroll = Boolean(prevBody && typeof getComputedStyle === 'function' && getComputedStyle(prevBody).overflowY !== 'visible');
    const prevTop = usesBodyScroll ? prevBody.scrollTop : 0;
    const scrolled = usesBodyScroll
      ? prevBody.scrollTop + prevBody.clientHeight >= prevBody.scrollHeight - 80
      : window.innerHeight + window.scrollY >= document.body.scrollHeight - 80;
    const focused = document.activeElement;
    show(head(cancel), banner, record, active);
    // A form that stays was taken out and put back: give it its focus again.
    if (focused && active?.contains?.(focused)) focused.focus();
    // Follow the flow down, unless the reader went back up to read.
    const nextBody = document.querySelector('#main .page-workspace-body');
    if (nextBody && typeof getComputedStyle === 'function' && getComputedStyle(nextBody).overflowY !== 'visible') {
      nextBody.scrollTop = scrolled ? nextBody.scrollHeight : prevTop;
    } else if (scrolled) {
      window.scrollTo(0, document.body.scrollHeight);
    }
    if (ended !== session.state && !running && session.state !== 'cancelling') {
      ended = session.state;
      onInstancesChanged();
    } else if (running) ended = null;
  }

  return {
    async render() {
      alive = true;
      let state;
      try {
        state = await client.setup.state();
      } catch (error) {
        if (error?.status === 401) throw error;
        show(pageHead(t("实例管理")), h('div', { class: 'banner bad' }, errorText(error)));
        return;
      }
      if (!alive) return;
      if (!state.writable) {
        show(pageHead(t("实例管理")),
          h('section', { class: 'panel setup-intro' },
            h('div', { class: 'setup-intro-head' }, setupIcon(), h('h2', {}, t("先给管理台设置 API key"))),
            h('p', {}, t("在网页上新建、修改或删除实例会改动这台机器，所以只对带 API key 的管理台开放。在运行 SuperAgent 的机器上执行：")),
            h('p', {}, h('span', { class: 'mono setup-command' }, 'ovsa console auth')),
            h('p', { class: 'muted' }, t("命令会生成一个 key 并重启管理台，之后刷新这个页面，用它登录。也可以继续在终端里用 "), h('span', { class: 'mono' }, 'ovsa setup'), '。')));
        return;
      }
      // A setup someone started is picked up where it is; one that ended is history.
      session = state.session && ['running', 'cancelling'].includes(state.session.state) ? state.session : null;
      ended = null;
      draw();
      schedule();
    },
    relabel() {
      if (!alive || !session) return false;
      draw({ relabel: true });
      return true;
    },
    leave: stop,
  };
}
