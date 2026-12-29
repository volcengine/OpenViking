import { language, localized, t } from './i18n.js';

// Shared channel form and in-page binding flow component used by both
// "Add channel" (#/channels/new) and "New instance" Step 3 (#/instances/new).

const POLL_MS = 1000;
const SVG_NS = 'http://www.w3.org/2000/svg';

const KNOWN_EMAIL_PROVIDERS = [
  { domains: ['gmail.com', 'googlemail.com'], label: () => 'Gmail', passwordLabel: () => t("应用专用密码"),
    hint: () => t("在 Google 账号安全设置开启两步验证后生成 16 位应用专用密码（会自动去除空格）。") },
  { domains: ['qq.com'], label: () => t("QQ 邮箱"), passwordLabel: () => t("授权码"),
    hint: () => t("在网页版 QQ 邮箱设置中开启 IMAP/SMTP 服务后生成授权码。") },
  { domains: ['163.com', '126.com', 'yeah.net'], label: () => t("网易邮箱"), passwordLabel: () => t("授权码"),
    hint: () => t("在网页版邮箱「设置 → POP3/SMTP/IMAP」开启 IMAP/SMTP 服务后生成授权码。") },
];
const OAUTH_ONLY_DOMAINS = new Set(['outlook.com', 'hotmail.com', 'live.com', 'msn.com']);

const CHANNEL_INFO = localized(() => ({
  lark: { label: t("飞书 / Lark"), desc: t("在飞书页面上点创建就有机器人，不用填密钥") },
  weixin: { label: t("微信"), desc: t("手机微信扫码登录，无需手动配置密钥") },
  email: { label: t("邮箱"), desc: t("IMAP/SMTP 收发邮件，支持同时接入多个邮箱") },
  telegram: { label: 'Telegram', desc: t("BotFather 创建 Bot，填 Token 后扫码点击 Start 绑定") },
  slack: { label: 'Slack', desc: t("Socket Mode 工作区应用，填双 Token 后私聊发送口令绑定") },
  qq: { label: 'QQ', desc: t("QQ 开放平台官方机器人，填 AppID/AppSecret 后私聊发送验证码") },
  onebot: { label: t("QQ（OneBot）"), desc: t("通过 NapCat / LLOneBot / Lagrange 正向 WebSocket 接入") },
  dingtalk: { label: t("钉钉（群机器人）"), desc: t("企业内部 Stream 模式群机器人，填 AppKey/AppSecret 即可") },
}));

const PRIVACY_LABELS = localized(() => ({
  ownerDocs: [t("以你的身份读文档"), t("搜索和读取你能看到的云文档、知识库和多维表格；内容可能被引用到回复里。")],
  ownerCalendar: [t("以你的身份看日历和通讯录"), t("读取你的日程、忙闲状态和通讯录信息。")],
  ownerMessages: [t("以你的身份读聊天记录"), t("搜索和读取你所在的单聊和群聊；关闭时只读机器人所在的会话。")],
  linkAutoGrant: [t("发文档链接时给群开权限"), t("在群里发文档链接时顺带给群成员开通阅读权限；关闭时只发链接。")],
}));

// What the owner's own login lets the bot read, for a sentence.
const OWNER_READS = localized(() => ({ ownerDocs: t("文档"), ownerCalendar: t("日历"), ownerMessages: t("聊天") }));

const ERROR_TEXT = localized(() => ({
  required: t("这一项不能为空。"),
  invalid_channel_name: t("渠道名称最多 40 个字符，不能包含控制字符。"),
  invalid_email: t("请输入正确的邮箱地址。"),
  email_oauth_unsupported: t("Outlook / Hotmail 仅支持 OAuth 登录，当前暂不支持接入。"),
  email_already_connected: t("这个邮箱已经接入当前实例。"),
  invalid_port: t("端口必须是 1 到 65535 之间的整数。"),
  slack_token_rotation_unsupported: t("该应用开启了 Token Rotation（xoxe-），token 会过期，请新建未开启轮换的应用。"),
  invalid_slack_bot_token: t("Bot Token 应以 xoxb- 开头，且不能包含空格。"),
  invalid_slack_app_token: t("App-Level Token 应以 xapp- 开头，且不能包含空格。"),
  invalid_telegram_token: t("Bot Token 格式不正确，请从 BotFather 完整复制且不含空格。"),
  invalid_onebot_url: t("WebSocket 地址应以 ws:// 或 wss:// 开头，例如 ws://127.0.0.1:3001。"),
  invalid_onebot_token: t("Access Token 不能为空，且不能包含空格。"),
  invalid_lark_app_id: t("App ID 应以 cli_ 开头。"),
  privacy_consent_required: t("先确认允许机器人做哪些事。"),
  lark_cli_missing: t("当前环境缺少 lark-cli，无法接入飞书渠道，请检查安装。"),
  lark_policy_refused: t("飞书平台拒绝给该应用签发访问凭证（常见于受限账号），请更换企业账号或应用。"),
  lark_credentials_invalid: t("App ID 或 App Secret 无效，或者租户（飞书 / Lark）选错了。"),
  lark_webhook_unsupported: t("该应用当前使用 Webhook 回调，请先在开放平台将事件与回调改为长连接后再接入。"),
  lark_unreachable: t("暂时连不上飞书开放平台，请检查网络后重试。"),
  lark_registration_failed: t("飞书页面上没有完成创建，请重试。"),
  lark_user_identity_missing: t("飞书没有返回授权人的身份，请重新授权。"),
  email_auth_failed: t("IMAP / SMTP 登录失败，请确认填写的是邮箱专用密码/授权码而非网页登录密码。"),
  telegram_conflict: t("这个 Bot 正被其他程序接收消息，请先停止原程序或新建独立 Bot。"),
  telegram_webhook_active: t("这个 Bot 已配置 Webhook，请先移除 Webhook 或使用独立 Bot。"),
  slack_auth_failed: t("Slack Token 无效、已撤销或缺少必要权限，请确认应用已安装到工作区。"),
  slack_app_mismatch: t("两个 Slack Token 不属于同一个应用，请从同一个 App 复制。"),
  slack_socket_mode_off: t("这个 Slack App 未开启 Socket Mode，请在应用设置中开启。"),
  slack_conflict: t("有其他程序正在接收这个 Slack App 的事件，请使用独立应用。"),
  invalid_qq_credentials: t("QQ AppID 或 AppSecret 无效，请完整复制后重试。"),
  qq_gateway_failed: t("QQ 长连接建立失败，请检查网络、机器人上线状态和单聊权限。"),
  onebot_auth_failed: t("OneBot 拒绝了 Access Token，请核对与服务器配置一致。"),
  onebot_unreachable: t("连不上 OneBot WebSocket 服务器，请检查地址、端口及运行状态。"),
  onebot_not_logged_in: t("OneBot 未返回已登录的 QQ 号，请先在客户端中完成登录。"),
  weixin_bad_verify_code: t("微信验证码格式无效，请重新输入。"),
  weixin_verify_code_blocked: t("微信验证码错误次数过多，请稍后重新扫码。"),
  weixin_bound_elsewhere: t("微信显示已绑定但本地无可用凭证，请重试。"),
  weixin_login_timeout: t("微信扫码超时，请重新开始。"),
  bind_timeout: t("等待绑定超时，请重新发起并在有效期内完成确认。"),
  channel_already_connected: t("当前实例已经接入这个渠道。"),
  manifest_conflict: t("实例配置刚被其他操作修改过，请刷新页面后重试。"),
  ov_register_unsupported: t("这个 OpenViking 连接不能为实例新建用户，请回到第 1 步重新测试连接。"),
  busy: t("管理台正在执行另一个配置或启停任务，请等待完成后重试。"),
  api_key_required: t("请先为管理台配置 API key 后再执行写入操作。"),
  validation_failed: t("请检查标红字段后再提交。"),
  bind_failed: t("渠道连接失败，请核对参数与网络后重试。"),
}));

const WARNING_TEXT = localized(() => ({
  lark_domain_switched: t("已识别为国际版 Lark 租户。"),
  lark_inspect_skipped: t("未能读取飞书应用完整配置，已跳过权限核对。"),
  lark_missing_config: t("该飞书应用缺少部分推荐权限或事件，接入后可在飞书开放平台或实例管理里补齐。"),
  lark_unavailable: t("飞书没有开放其中几个权限，用到它们的功能会用不了，其他不受影响。"),
  lark_awaiting: t("机器人在等管理员审核，通过后自动生效，不用重新绑定。"),
  lark_different_owner_accounts: t("两个页面确认的不是同一个飞书账号，机器人把授权的那个当作主人。"),
}));

const SCAN_TITLES = localized(() => ({
  lark_create: (name) => t("创建飞书机器人 {0}", name),
  lark_select: () => t("新建或选一个飞书机器人"),
  lark_authorize: (name) => t("授权 {0} 用你的身份读写飞书", name),
  weixin_scan: () => t("用手机微信扫码并在手机上确认"),
  weixin_scan_refreshed: () => t("二维码已刷新，请用手机微信重新扫码"),
  telegram_bind: (username) => t("绑定 @{0}：扫码或打开链接，在私聊里点 Start", username || 'bot'),
  slack_bind: (target) => t("扫码或打开 Slack，向 {0} 私聊发送下方口令", target || 'Slack Bot'),
}));

// What to do on a page that is opened rather than scanned, and what is waited for.
const PAGE_TEXT = localized(() => ({
  lark_create: [t("在页面上点创建"), t("等你在页面上创建…")],
  lark_select: [t("在页面上选好并确认"), t("等你在页面上确认…")],
  lark_authorize: [t("在页面上点授权"), t("等你在页面上授权…")],
}));

const SCAN_STATUS = localized(() => ({
  waiting_scan: t("等待扫码…"),
  waiting_confirm: t("已扫码，请在手机上点确认…"),
  waiting_start: t("等待你在 Telegram 私聊点击 Start（3 分钟内）…"),
  waiting_code: t("等待你在 Slack 私聊发送口令（5 分钟内）…"),
}));

const CHALLENGE_HINTS = localized(() => ({
  slack_code_hint: t("在 Slack 私聊该机器人，完整发送下面这行口令："),
  qq_code_hint: t("3 分钟内用本人 QQ 私聊机器人，完整发送下面这行验证码（不要发到群里）："),
  onebot_code_hint: t("5 分钟内用本人 QQ 私聊目标账号，完整发送下面这行口令（不要发到群里）："),
}));

export function qrImage(matrix) {
  const size = matrix.length;
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${size} ${size}`);
  svg.setAttribute('shape-rendering', 'crispEdges');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', t("二维码"));
  const path = document.createElementNS(SVG_NS, 'path');
  let d = '';
  matrix.forEach((row, y) => {
    for (let x = 0; x < row.length; x += 1) {
      if (row[x] !== '1') continue;
      let end = x;
      while (row[end + 1] === '1') end += 1;
      d += `M${x} ${y}h${end - x + 1}v1h-${end - x + 1}z`;
      x = end;
    }
  });
  path.setAttribute('d', d);
  svg.append(path);
  return svg;
}

// A page to confirm in the browser: the button opens it in a new tab. Its code
// is folded away for who would rather use a phone, and drawn large, since the
// link of a page that makes an app carries all it asks for.
export function pageCard(h, { title, todo, status, url, where, matrix, phone, onPhone, actions = [] }) {
  return [
    h('h3', {}, title),
    todo ? h('p', { class: 'setup-todo' }, todo) : null,
    h('div', { class: 'setup-actions' },
      h('a', { class: 'btn primary', href: url, target: '_blank', rel: 'noopener noreferrer' }, t("打开{0} ↗", where)),
      h('button', { class: 'btn', type: 'button', onclick: (event) => {
        const button = event.currentTarget;
        navigator.clipboard?.writeText(url).then(() => { button.textContent = t("已复制"); }, () => {});
      } }, t("复制链接")),
      h('span', { class: 'grow' }),
      actions),
    h('div', { class: 'setup-line' }, h('span', { class: 'spin' }), h('span', {}, status)),
    h('details', { class: 'setup-phone', open: phone, ontoggle: (event) => onPhone(event.target.open) },
      h('summary', {}, t("用手机扫码")),
      h('div', { class: 'setup-qr' }, qrImage(matrix))),
  ];
}

export function channelErrorText(code, detailMessage = '') {
  const mapped = ERROR_TEXT[code];
  if (mapped) return mapped;
  return detailMessage || t("操作未成功（{0}），请稍后重试。", code || 'error');
}

function detectEmailProvider(address) {
  const lower = String(address || '').trim().toLowerCase();
  const domain = lower.split('@')[1] || '';
  if (!domain) return null;
  if (OAUTH_ONLY_DOMAINS.has(domain)) return { oauthOnly: true };
  const found = KNOWN_EMAIL_PROVIDERS.find((item) => item.domains.includes(domain));
  return found ? { ...found, oauthOnly: false } : null;
}

function isInsecureRemote() {
  return location.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
}

export function renderAuthRequiredCard(h, heading, description) {
  return h('section', { class: 'panel setup-intro form-card' },
    h('div', { class: 'setup-intro-head' }, h('h2', {}, heading)),
    h('p', {}, description),
    h('p', {}, h('span', { class: 'mono setup-command' }, 'ovsa console auth')),
    h('p', { class: 'muted' }, t("命令会生成一个 key 并重启管理台，之后刷新这个页面并登录。也可以继续在终端里运行 "),
      h('span', { class: 'mono' }, 'ovsa setup'), '。'));
}

export function createChannelForm({
  h,
  createSelect,
  channelLogo,
  mode = 'add', // 'add' | 'create'
  catalog,
  initialChannel = null,
  backHref = null,
  backLabel = null,
  onBack = null,
  submitLabel = null,
  onStart, // async ({ channelType, payload, setPrimary }) => { syncResult } | { flow }
  readFlow, // async (flowId, { version }) => flow
  submitFlowInput, // async (flowId, value) => flow
  cancelFlow, // async (flowId) => flow
  onDone, // (result) => void
  onChannelChange = null,
}) {
  const channels = catalog.channels ?? [];
  const defaultSelected = initialChannel
    || channels.find((item) => item.available !== false && (!item.connected || item.repeatable))?.id
    || channels[0]?.id
    || 'lark';

  const formState = {
    channelType: defaultSelected,
    names: new Map(),
    setPrimary: mode === 'create',
    // Per-channel values kept across switching so users don't lose typing.
    lark: {
      source: mode === 'create' ? 'create' : 'select',
      access: 'owner',
      moreOpen: false,
      appId: '',
      appSecret: '',
      brand: 'feishu',
      consentCaps: new Set((catalog.privacyConsent?.capabilities ?? [])
        .filter((c) => c.initial || (catalog.role && c.initialRoles?.includes(catalog.role))).map((c) => c.value)),
    },
    email: { address: '', password: '', customServers: false, imapHost: '', imapPort: '993', smtpHost: '', smtpPort: '465' },
    slack: { botToken: '', appToken: '' },
    telegram: { token: '' },
    qq: { appId: '', appSecret: '' },
    onebot: { url: catalog.onebot?.savedUrl || '', token: '' },
    dingtalk: { clientId: '', clientSecret: '', robotCode: '' },
  };

  let fieldErrors = {};
  let topError = '';
  let submitting = false;
  let flow = null;
  let pollTimer = null;
  let alive = true;
  let verifyCodeInputValue = '';
  let verifyCodeSending = false;
  let phoneCode = false;

  const root = h('div', { class: 'ch-form-host' });

  function stopPolling() {
    clearTimeout(pollTimer);
    pollTimer = null;
  }

  function schedulePoll() {
    stopPolling();
    if (!alive || !flow || !['running', 'committing', 'cancelling'].includes(flow.state)) return;
    pollTimer = setTimeout(poll, POLL_MS);
  }

  async function poll() {
    if (!alive || !flow) return;
    try {
      const next = await readFlow(flow.id, { version: flow.version });
      if (!alive) return;
      if (!next.unchanged && next.id === flow.id && next.version < flow.version) { schedulePoll(); return; }
      const changed = !next.unchanged || next.state !== flow.state;
      if (next.unchanged) flow.state = next.state;
      else flow = next;
      if (changed) draw();
      if (flow.state === 'done') {
        stopPolling();
        onDone?.(flow.result);
        return;
      }
    } catch (error) {
      if (!alive) return;
      if (error?.status === 404) {
        flow = { ...flow, state: 'failed', error: { code: 'bind_failed', message: t("管理台已重启，这次绑定已中止。") } };
        draw();
        return;
      }
    }
    schedulePoll();
  }

  function copyButton(text, label = t("复制")) {
    return h('button', {
      class: 'btn small',
      type: 'button',
      onclick: (event) => {
        const btn = event.currentTarget;
        navigator.clipboard?.writeText(text).then(() => {
          btn.textContent = t("已复制");
          setTimeout(() => { btn.textContent = label; }, 1600);
        }, () => {});
      },
    }, label);
  }

  function field(name, labelText, inputEl, { hint = null } = {}) {
    const err = fieldErrors[name] ? channelErrorText(fieldErrors[name]) : '';
    return h('div', { class: `form-field ${err ? 'has-error' : ''}` },
      h('label', { class: 'form-label' }, labelText),
      inputEl,
      hint ? h('div', { class: 'form-hint' }, hint) : null,
      err ? h('div', { class: 'form-error', role: 'alert' }, err) : null);
  }

  function textInput({ value, placeholder = '', onInput, type = 'text', autocomplete = 'off', mono = false, fieldKey = null }) {
    const input = h('input', {
      class: `setup-input ${mono ? 'mono' : ''}`.trim(),
      type,
      value: value ?? '',
      placeholder,
      autocomplete,
      spellcheck: 'false',
      ...(fieldKey ? { 'data-field-key': fieldKey } : {}),
      oninput: (event) => onInput(event.target.value, event.target),
    });
    return input;
  }

  function secretInput({ value, placeholder = '', onInput }) {
    let shown = false;
    const input = h('input', {
      class: 'setup-input mono',
      type: 'password',
      value: value ?? '',
      placeholder,
      autocomplete: 'new-password',
      spellcheck: 'false',
      oninput: (event) => onInput(event.target.value),
    });
    const toggle = h('button', {
      class: 'btn small secret-toggle',
      type: 'button',
      'aria-pressed': 'false',
      onclick: () => {
        shown = !shown;
        input.type = shown ? 'text' : 'password';
        toggle.setAttribute('aria-pressed', String(shown));
        toggle.textContent = shown ? t("隐藏") : t("显示");
      },
    }, t("显示"));
    return h('div', { class: 'secret-wrap' }, input, toggle);
  }

  function guideBox(title, items, extra = null) {
    return h('div', { class: 'form-guide' },
      h('div', { class: 'form-guide-title' }, title),
      h('ol', { class: 'form-guide-list' }, items.map((item) => h('li', {}, item))),
      extra);
  }

  const needsConsent = () => mode === 'create' || catalog.privacyConsent?.outdated !== false;

  function currentPayload() {
    const type = formState.channelType;
    if (type === 'lark') {
      const s = formState.lark;
      return {
        source: s.source,
        access: s.source === 'manual' ? 'owner' : s.access,
        ...(s.source === 'manual' ? { appId: s.appId, appSecret: s.appSecret, brand: s.brand } : {}),
        ...(needsConsent() ? {
          privacyConsent: {
            // The button that sends this says so, under what it covers.
            accepted: true,
            capabilities: [...s.consentCaps],
          },
        } : {}),
      };
    }
    if (type === 'email') {
      const s = formState.email;
      return {
        address: s.address,
        password: s.password,
        customServers: s.customServers,
        imapHost: s.imapHost,
        imapPort: Number(s.imapPort),
        smtpHost: s.smtpHost,
        smtpPort: Number(s.smtpPort),
      };
    }
    if (type === 'slack') return { ...formState.slack };
    if (type === 'telegram') return { ...formState.telegram };
    if (type === 'qq') return { ...formState.qq };
    if (type === 'onebot') return { ...formState.onebot };
    if (type === 'dingtalk') return { ...formState.dingtalk };
    return {};
  }

  function hasSecretField() {
    const type = formState.channelType;
    if (type === 'weixin') return false;
    if (type === 'lark') return formState.lark.source === 'manual';
    return true;
  }

  function defaultSubmitText() {
    const type = formState.channelType;
    if (type === 'lark') return needsConsent() ? t("同意，打开飞书") : t("打开飞书");
    if (submitLabel) return submitLabel(type);
    if (type === 'dingtalk' || type === 'email') return t("验证并添加渠道");
    if (type === 'weixin') return t("生成扫码二维码");
    return t("验证并获取绑定口令");
  }

  // What happens next and what the bot will read, in two lines; everything
  // that has a default is under "more settings".
  function renderLarkFields() {
    const s = formState.lark;
    const manual = s.source === 'manual';
    const botOnly = !manual && s.access === 'bot';
    const reads = botOnly ? '' : Object.keys(OWNER_READS).filter((cap) => s.consentCaps.has(cap)).map((cap) => OWNER_READS[cap]).join(t("、"));
    const lead = botOnly ? t("接下来打开一个飞书页面，建机器人。它只读自己所在的会话。")
      : manual ? t("接下来打开一个飞书页面，授权它用你的身份读写飞书。") : t("接下来打开两个飞书页面：建机器人，再授权它用你的身份读写飞书。");
    const radio = (key, options) => h('div', { class: 'setup-options', role: 'radiogroup' }, options.map(([value, title, hint]) => h('button', {
      type: 'button', class: 'setup-option', role: 'radio', 'aria-checked': String(s[key] === value),
      onclick: () => { s[key] = value; fieldErrors = {}; draw(); },
    }, h('span', { class: 'setup-mark' }), h('span', { class: 'setup-option-text' }, h('b', {}, title), hint ? h('small', {}, hint) : null))));

    const manualFields = [
      field('appId', 'App ID', textInput({
        value: s.appId, placeholder: 'cli_a1b2c3d4e5', mono: true,
        onInput: (val) => { s.appId = val; },
      }), { hint: t("在飞书开放平台的「凭证与基础信息」里，App Secret 也在那里。「事件与回调」要用长连接。") }),
      field('appSecret', 'App Secret', secretInput({
        value: s.appSecret, placeholder: t("输入 App Secret"),
        onInput: (val) => { s.appSecret = val; },
      })),
      field('brand', t("租户版本"), radio('brand', [['feishu', t("飞书（国内版）")], ['lark', t("Lark（国际版）")]])),
    ];

    const capabilities = catalog.privacyConsent?.capabilities ?? [];
    const capOptions = h('div', { class: 'setup-options', role: 'group', 'aria-label': t("允许机器人做哪些事") },
      capabilities.map((cap) => {
        const [capTitle, capHint] = PRIVACY_LABELS[cap.value] ?? [cap.value, ''];
        const disabled = botOnly && cap.owner;
        return h('button', {
          type: 'button', class: 'setup-option', role: 'checkbox', disabled, 'aria-checked': String(!disabled && s.consentCaps.has(cap.value)),
          onclick: () => {
            if (s.consentCaps.has(cap.value)) s.consentCaps.delete(cap.value);
            else s.consentCaps.add(cap.value);
            draw();
          },
        },
        h('span', { class: 'setup-mark box' }),
        h('span', { class: 'setup-option-text' }, h('b', {}, capTitle), h('small', {}, disabled ? t("仅机器人权限下不使用你的个人身份") : capHint)));
      }));

    return [
      h('div', { class: 'form-lead' },
        h('p', {}, lead),
        h('p', { class: 'muted' }, reads ? t("它会读你的{0}，发给模型，并存进你的 OpenViking。", reads) : t("读到的内容会发给模型，并存进你的 OpenViking。"), ' ',
          h('a', { class: 'link', href: `https://docs.openviking.ai/${language}/superagent/channels#lark-access`, target: '_blank', rel: 'noopener noreferrer' }, t("完整说明 ↗")))),
      h('details', {
        class: 'form-more', open: s.moreOpen || manual || Object.keys(fieldErrors).length > 0,
        ontoggle: (event) => { s.moreOpen = event.target.open; },
      },
      h('summary', {}, t("更多设置"), h('span', { class: 'muted' }, t("不改也能用"))),
      h('div', { class: 'form-section' },
        field('source', t("用哪个机器人"), radio('source', [
          ['create', t("新建一个")],
          ['select', t("在飞书页面上新建，或从你管理的应用里选")],
          ['manual', t("填 App ID 和 App Secret")],
        ])),
        manual ? manualFields : field('access', t("权限"), radio('access', [
          ['owner', t("机器人和你的身份"), t("能读你看得到的文档、日历和聊天，也能改文档和日历")],
          ['bot', t("只用机器人身份"), t("只读它所在的会话和单独给它的文档，少确认一次")],
        ])),
        needsConsent() ? field('privacyConsent', t("允许机器人做哪些事"), capOptions) : null)),
    ];
  }

  function renderEmailFields() {
    const s = formState.email;
    const detected = detectEmailProvider(s.address);
    const known = detected && !detected.oauthOnly ? detected : null;
    const showServers = s.customServers || (s.address.includes('@') && !known && !detected?.oauthOnly);
    const existing = (catalog.mailboxes ?? []).map((m) => m.address).filter(Boolean);

    const emailLayoutKey = (addr) => {
      const det = detectEmailProvider(addr);
      if (det?.oauthOnly) return 'oauth';
      if (det) return `known:${det.domains[0]}`;
      const domain = String(addr || '').trim().split('@')[1] || '';
      return domain.includes('.') ? 'custom' : 'none';
    };
    const prevKey = emailLayoutKey(s.address);

    return [
      guideBox(t("邮箱接入说明"), [
        t("SuperAgent 只读收件箱（不会标已读、移动或删除邮件）。"),
        t("回信前会先发到主渠道请你确认，同意后才会发出。"),
        existing.length ? t("当前实例已接入邮箱：{0}（可继续添加其他邮箱）。", existing.join('、')) : t("支持 Gmail、QQ 邮箱、网易 163/126/yeah 以及其他开启 IMAP/SMTP 的邮箱。"),
      ]),
      field('address', t("邮箱地址"), textInput({
        value: s.address, placeholder: 'name@example.com', mono: true, fieldKey: 'email-address',
        onInput: (val, target) => {
          s.address = val;
          const nextProv = detectEmailProvider(val);
          if (nextProv && !nextProv.oauthOnly) {
            delete fieldErrors.address;
          }
          // Only redraw when the detected provider or server-field visibility actually changes,
          // and restore focus + caret position so typing never drops a character.
          if (emailLayoutKey(val) !== prevKey) {
            const start = target?.selectionStart ?? val.length;
            const end = target?.selectionEnd ?? val.length;
            draw();
            const restored = root.querySelector('input[data-field-key="email-address"]');
            if (restored) {
              restored.focus({ preventScroll: true });
              try { restored.setSelectionRange(start, end); } catch {}
            }
          }
        },
      }), {
        hint: detected?.oauthOnly
          ? h('span', { class: 'warn-inline' }, t("Outlook / Hotmail 仅支持 OAuth 登录，暂不支持接入。"))
          : known ? t("已识别 {0}：{1}", known.label(), known.hint()) : t("输入完整邮箱地址后将自动匹配常用邮箱服务器。"),
      }),
      field('password', known ? known.passwordLabel() : t("应用专用密码 / 授权码"), secretInput({
        value: s.password, placeholder: t("填入第三方客户端专用密码，而非网页登录密码"),
        onInput: (val) => { s.password = val; },
      })),
      known ? h('div', { class: 'form-inline-toggle' },
        h('button', {
          type: 'button', class: 'link-button',
          onclick: () => { s.customServers = !s.customServers; draw(); },
        }, s.customServers ? t("收起自定义服务器（使用默认设置）") : t("手动指定 IMAP / SMTP 服务器"))) : null,
      showServers ? h('div', { class: 'form-grid-2' },
        field('imapHost', t("IMAP 服务器"), textInput({
          value: s.imapHost, placeholder: 'imap.example.com', mono: true,
          onInput: (val) => { s.imapHost = val; },
        })),
        field('imapPort', t("IMAP 端口"), textInput({
          value: s.imapPort, placeholder: '993', mono: true,
          onInput: (val) => { s.imapPort = val; },
        })),
        field('smtpHost', t("SMTP 服务器"), textInput({
          value: s.smtpHost, placeholder: 'smtp.example.com', mono: true,
          onInput: (val) => { s.smtpHost = val; },
        })),
        field('smtpPort', t("SMTP 端口"), textInput({
          value: s.smtpPort, placeholder: '465', mono: true,
          onInput: (val) => { s.smtpPort = val; },
        }))) : null,
    ];
  }

  function renderSlackFields() {
    const s = formState.slack;
    const manifestJson = JSON.stringify(catalog.slack?.manifest ?? {}, null, 2);
    return [
      guideBox(t("准备 Slack App"), [
        t("点击下方链接在工作区使用预填配置创建独立 Slack App（已开启 Socket Mode 与所需权限）。"),
        t("在 OAuth & Permissions 安装到工作区并复制 Bot User OAuth Token（xoxb-）。"),
        t("在 Basic Information → App-Level Tokens 生成带 connections:write 权限的 Token（xapp-）。"),
      ], h('div', { class: 'form-guide-actions' },
        catalog.slack?.createUrl
          ? h('a', { class: 'btn small', href: catalog.slack.createUrl, target: '_blank', rel: 'noopener noreferrer' }, t("打开预填配置创建 Slack App ↗"))
          : null,
        copyButton(manifestJson, t("复制 App Manifest JSON")),
        h('details', { class: 'form-manifest-details' },
          h('summary', {}, t("查看 Manifest JSON")),
          h('pre', { class: 'setup-text' }, manifestJson)))),
      field('botToken', 'Bot User OAuth Token (xoxb-)', secretInput({
        value: s.botToken, placeholder: 'xoxb-...',
        onInput: (val) => { s.botToken = val; },
      })),
      field('appToken', 'App-Level Token (xapp-)', secretInput({
        value: s.appToken, placeholder: 'xapp-...',
        onInput: (val) => { s.appToken = val; },
      })),
    ];
  }

  function renderTelegramFields() {
    const s = formState.telegram;
    return [
      guideBox(t("获取 Telegram Bot Token"), [
        t("在 Telegram 中向官方 BotFather 发送 /newbot 创建独立 Bot 并复制 Token。"),
        t("确认该 Bot 未被其他客户端占用且未配置 Webhook。"),
        t("提交后会生成绑定二维码与链接，在 Bot 私聊里点击 Start 即完成绑定。"),
      ]),
      field('token', 'Telegram Bot Token', secretInput({
        value: s.token, placeholder: '123456789:ABCdef...',
        onInput: (val) => { s.token = val; },
      })),
    ];
  }

  function renderQQFields() {
    const s = formState.qq;
    return [
      guideBox(t("准备 QQ 官方机器人"), [
        h('span', {}, t("在 QQ 开放平台注册开发者并创建独立机器人，复制 AppID 与 AppSecret："),
          h('a', { class: 'link', href: 'https://q.qq.com/qqbot/openclaw/', target: '_blank', rel: 'noopener noreferrer' }, 'q.qq.com/qqbot/openclaw ↗')),
        t("启用单聊消息权限并用自己的 QQ 添加该机器人。"),
        t("提交后会生成一次性验证码，在私聊中发送给机器人即可绑定主人。"),
      ]),
      field('appId', 'QQ AppID', textInput({
        value: s.appId, placeholder: t("输入 QQ AppID"), mono: true,
        onInput: (val) => { s.appId = val; },
      })),
      field('appSecret', 'QQ AppSecret', secretInput({
        value: s.appSecret, placeholder: t("输入 QQ AppSecret"),
        onInput: (val) => { s.appSecret = val; },
      })),
    ];
  }

  function renderOneBotFields() {
    const s = formState.onebot;
    return [
      guideBox(t("准备 OneBot v11 正向 WebSocket"), [
        t("在 NapCat、LLOneBot 或 Lagrange.OneBot 中登录专用 QQ 号，开启正向 WebSocket（消息格式选 array）并设置 Access Token。"),
        t("用你自己的 QQ 添加该号为好友；提交后私聊发送口令完成主人绑定。"),
      ]),
      field('url', t("WebSocket 地址"), textInput({
        value: s.url, placeholder: 'ws://127.0.0.1:3001', mono: true,
        onInput: (val) => { s.url = val; },
      }), { hint: t("以 ws:// 或 wss:// 开头，不要把 Token 拼在地址里。") }),
      field('token', 'Access Token', secretInput({
        value: s.token, placeholder: t("输入 OneBot 服务器配置的 Access Token"),
        onInput: (val) => { s.token = val; },
      })),
    ];
  }

  function renderDingTalkFields() {
    const s = formState.dingtalk;
    return [
      guideBox(t("准备钉钉企业内部群机器人"), [
        t("在钉钉开放平台创建并发布开启 Stream 模式的企业内部机器人。"),
        t("钉钉仅作为群消息附加渠道，实例主动联系主人仍走主渠道。"),
      ]),
      field('clientId', 'DingTalk AppKey', textInput({
        value: s.clientId, placeholder: t("输入 AppKey"), mono: true,
        onInput: (val) => { s.clientId = val; },
      })),
      field('clientSecret', 'DingTalk AppSecret', secretInput({
        value: s.clientSecret, placeholder: t("输入 AppSecret"),
        onInput: (val) => { s.clientSecret = val; },
      })),
      field('robotCode', 'DingTalk RobotCode', textInput({
        value: s.robotCode, placeholder: t("可选，留空默认与 AppKey 一致"), mono: true,
        onInput: (val) => { s.robotCode = val; },
      })),
    ];
  }

  function renderWeixinFields() {
    return [
      guideBox(t("微信扫码接入"), [
        t("无需提前准备密钥，点击下方按钮后将在本页直接生成微信登录二维码。"),
        t("用手机微信扫码并确认；若触发安全验证，会在本页直接弹出验证码输入框。"),
        t("接入成功后，在微信里给机器人发第一条消息即可建立会话。"),
      ]),
    ];
  }

  function renderChannelSpecificFields() {
    switch (formState.channelType) {
      case 'lark': return renderLarkFields();
      case 'weixin': return renderWeixinFields();
      case 'email': return renderEmailFields();
      case 'slack': return renderSlackFields();
      case 'telegram': return renderTelegramFields();
      case 'qq': return renderQQFields();
      case 'onebot': return renderOneBotFields();
      case 'dingtalk': return renderDingTalkFields();
      default: return [];
    }
  }

  function renderFlowPanel() {
    const info = CHANNEL_INFO[flow.channelType] ?? { label: flow.channelType };
    const isRunning = flow.state === 'running';
    const isCommitting = flow.state === 'committing';
    const isCancelling = flow.state === 'cancelling';
    const isFailed = flow.state === 'failed';
    const isCancelled = flow.state === 'cancelled';

    const scan = flow.scan;
    const challenge = flow.challenge;
    const inputReq = flow.inputRequest;

    const scanTitle = scan
      ? (SCAN_TITLES[scan.titleKey]?.(...(scan.titleArgs ?? [])) ?? scan.titleKey)
      : null;
    const scanStatusText = scan ? (SCAN_STATUS[scan.statusKey] ?? t("等待确认…")) : '';

    const warnings = (flow.warnings ?? []).map((code) => h('div', { class: 'banner warn form-flow-warn' }, WARNING_TEXT[code] ?? code));

    let bodyNode = null;
    if (isCommitting) {
      bodyNode = h('div', { class: 'form-flow-busy' },
        h('span', { class: 'spin' }),
        h('span', {}, mode === 'create' ? t("绑定完成，正在写入配置并启动新实例…") : t("绑定完成，正在写入配置并重启实例…")));
    } else if (isCancelling) {
      bodyNode = h('div', { class: 'form-flow-busy' },
        h('span', { class: 'spin' }),
        h('span', {}, t("正在取消本次绑定…")));
    } else if (isFailed) {
      bodyNode = h('div', { class: 'form-flow-end' },
        h('div', { class: 'banner bad' }, channelErrorText(flow.error?.code, flow.error?.message)),
        h('div', { class: 'setup-actions' },
          h('button', {
            type: 'button', class: 'btn primary',
            onclick: () => { flow = null; draw(); },
          }, t("返回修改并重试"))));
    } else if (isCancelled) {
      bodyNode = h('div', { class: 'form-flow-end' },
        h('div', { class: 'banner' }, t("已取消绑定，未修改任何配置。")),
        h('div', { class: 'setup-actions' },
          h('button', {
            type: 'button', class: 'btn primary',
            onclick: () => { flow = null; draw(); },
          }, t("返回表单"))));
    } else if (inputReq) {
      bodyNode = h('form', {
        class: 'form-flow-card',
        onsubmit: async (event) => {
          event.preventDefault();
          if (!verifyCodeInputValue.trim() || verifyCodeSending) return;
          verifyCodeSending = true;
          draw();
          try {
            flow = await submitFlowInput(flow.id, verifyCodeInputValue.trim());
            verifyCodeInputValue = '';
          } catch (error) {
            topError = channelErrorText(error?.code, error?.detailMessage);
          } finally {
            verifyCodeSending = false;
            if (alive) draw();
            schedulePoll();
          }
        },
      },
      h('h3', {}, t("输入微信安全验证码")),
      h('p', { class: 'muted' }, t("微信要求完成安全验证，请输入手机上显示的验证码：")),
      textInput({
        value: verifyCodeInputValue, placeholder: t("输入验证码"), mono: true,
        onInput: (val) => { verifyCodeInputValue = val; },
      }),
      h('div', { class: 'setup-actions' },
        h('button', { type: 'button', class: 'btn', onclick: handleCancelFlow }, t("取消验证")),
        h('span', { class: 'grow' }),
        h('button', { type: 'submit', class: 'btn primary', disabled: verifyCodeSending }, verifyCodeSending ? t("提交中…") : t("提交验证码"))));
    } else if (scan || challenge) {
      const scanBlock = scan?.page ? h('div', { class: 'setup-page' }, pageCard(h, {
        title: scanTitle, todo: PAGE_TEXT[scan.titleKey]?.[0], status: PAGE_TEXT[scan.titleKey]?.[1] ?? scanStatusText,
        url: scan.url, where: info.label.split(' / ')[0], matrix: scan.matrix, phone: phoneCode, onPhone: (open) => { phoneCode = open; },
      })) : scan ? h('div', { class: 'setup-scan form-scan-box' },
        h('div', { class: 'setup-qr' }, qrImage(scan.matrix)),
        h('div', { class: 'setup-scan-text' },
          h('h3', {}, scanTitle),
          h('div', { class: 'setup-line' }, h('span', { class: 'spin' }), h('span', {}, scanStatusText)),
          scan.url && /^https?:\/\//i.test(scan.url)
            ? h('div', { class: 'setup-foot' },
              t("扫不出来？"),
              ' ',
              h('a', { class: 'link', href: scan.url, target: '_blank', rel: 'noopener noreferrer' }, t("直接打开链接 ↗")),
              ' · ',
              copyButton(scan.url, t("复制链接")))
            : null)) : null;

      const challengeBlock = challenge ? h('div', { class: 'form-challenge-box' },
        h('div', { class: 'form-challenge-hint' }, CHALLENGE_HINTS[challenge.hintKey] ?? t("请向机器人私聊发送以下口令：")),
        h('div', { class: 'form-challenge-code-row' },
          h('code', { class: 'form-challenge-code' }, challenge.code),
          copyButton(challenge.code, t("复制口令"))),
        !scan ? h('div', { class: 'setup-line' }, h('span', { class: 'spin' }), h('span', {}, t("等待收到验证口令…"))) : null) : null;

      bodyNode = h('div', { class: 'form-flow-card' },
        scanBlock,
        challengeBlock,
        h('div', { class: 'setup-actions' },
          h('button', { type: 'button', class: 'btn', onclick: handleCancelFlow }, t("取消并返回修改"))));
    } else if (isRunning) {
      bodyNode = h('div', { class: 'form-flow-busy' },
        h('span', { class: 'spin' }),
        h('span', {}, t("正在连接 {0}，准备验证信息…", info.label)),
        h('button', { type: 'button', class: 'btn small', onclick: handleCancelFlow }, t("取消")));
    }

    return h('section', { class: 'panel form-card form-flow-panel' },
      h('div', { class: 'form-flow-head' },
        channelLogo(flow.channelType, 'sm'),
        h('div', { class: 'grow' },
          h('h2', {}, t("正在绑定 {0}", info.label)),
          flow.step && flow.step.total > 1 ? h('div', { class: 'muted' }, t("步骤 {0} / {1}", flow.step.current, flow.step.total)) : null)),
      topError ? h('div', { class: 'banner bad' }, topError) : null,
      ...warnings,
      bodyNode);
  }

  async function handleCancelFlow() {
    if (!flow) return;
    try {
      flow = await cancelFlow(flow.id);
      if (alive) draw();
      schedulePoll();
    } catch {
      flow = null;
      if (alive) draw();
    }
  }

  async function handleSubmit(event) {
    event.preventDefault();
    if (submitting) return;
    fieldErrors = {};
    topError = '';
    submitting = true;
    draw();
    try {
      const response = await onStart({
        channelType: formState.channelType,
        payload: currentPayload(),
        setPrimary: formState.setPrimary,
        channelName: formState.setPrimary ? '' : formState.names.get(formState.channelType) ?? '',
      });
      if (!alive) return;
      if (response?.flow) {
        flow = response.flow;
        submitting = false;
        draw();
        if (flow.state === 'done') {
          onDone?.(flow.result);
        } else {
          schedulePoll();
        }
        return;
      }
      submitting = false;
      onDone?.(response?.syncResult ?? response);
    } catch (error) {
      if (!alive) return;
      submitting = false;
      if (error?.fieldErrors) fieldErrors = error.fieldErrors;
      topError = channelErrorText(error?.code, error?.detailMessage);
      draw();
    }
  }

  function draw() {
    if (!alive) return;
    if (flow) {
      root.replaceChildren(renderFlowPanel());
      return;
    }

    const currentMeta = channels.find((item) => item.id === formState.channelType);
    const selectOptions = channels.map((item) => {
      const info = CHANNEL_INFO[item.id] ?? { label: item.id, desc: '' };
      let hint = info.desc;
      let disabled = false;
      if (item.available === false) {
        hint = t("当前环境缺少依赖，暂不可用");
        disabled = true;
      } else if (item.connected && !item.repeatable) {
        hint = t("当前实例已接入");
        disabled = true;
      } else if (item.connected && item.repeatable) {
        hint = t("已接入，可继续添加新邮箱");
      }
      return [item.id, info.label, { disabled, hint }];
    });

    const channelSelect = createSelect({
      label: t("渠道类型"),
      options: selectOptions,
      value: formState.channelType,
      className: 'channel-picker-select',
      iconFor: (id) => channelLogo(id, 'xs'),
      onChange: (next) => {
        formState.channelType = next;
        const meta = channels.find((c) => c.id === next);
        if (!meta?.canBePrimary && mode === 'add') formState.setPrimary = false;
        fieldErrors = {};
        topError = '';
        onChannelChange?.(next);
        draw();
      },
    });

    const selectedInfo = CHANNEL_INFO[formState.channelType] ?? { label: formState.channelType, desc: '' };
    const noAvailableChannel = !currentMeta || currentMeta.available === false || (currentMeta.connected && !currentMeta.repeatable);

    const primaryOption = mode === 'add'
      ? (currentMeta?.canBePrimary
        ? h('button', {
          type: 'button',
          class: 'setup-option',
          role: 'checkbox',
          'aria-checked': String(formState.setPrimary),
          onclick: () => { formState.setPrimary = !formState.setPrimary; draw(); },
        },
        h('span', { class: 'setup-mark box' }),
        h('span', { class: 'setup-option-text' },
          h('b', {}, t("同时设为实例主渠道")),
          h('small', {}, t("主渠道用于机器人主动向你发送提醒和确认消息；不勾选则保持当前主渠道不变。"))))
        : h('div', { class: 'form-hint' }, t("该渠道仅作为附加渠道接入，主动通知和审批消息仍通过当前主渠道发送。")))
      : null;

    const backButton = onBack
      ? h('button', { type: 'button', class: 'btn', onclick: onBack, disabled: submitting }, backLabel || t("← 上一步"))
      : backHref
        ? h('a', { class: 'btn', href: backHref }, backLabel || t("取消"))
        : null;

    const form = h('form', { class: 'panel form-card', onsubmit: handleSubmit },
      h('div', { class: 'form-section' },
        h('div', { class: 'form-section-head' },
          h('h2', {}, mode === 'create' ? t("在哪里和它聊天") : t("选择渠道类型")),
          h('p', { class: 'muted' }, mode === 'create'
            ? t("先接一个，其他的以后在消息渠道页添加。")
            : t("下拉选择要接入的消息平台，页面会展示对应配置项并就地完成校验或扫码绑定。"))),
        field('channelType', t("消息渠道"), channelSelect.el, { hint: selectedInfo.desc })),
      h('hr', { class: 'form-divider' }),
      h('div', { class: 'form-section' },
        h('div', { class: 'form-section-head' },
          h('div', { class: 'form-channel-heading' },
            channelLogo(formState.channelType, 'sm'),
            h('h2', {}, formState.channelType === 'lark' ? selectedInfo.label : t("{0} 配置", selectedInfo.label)))),
        mode === 'add' && !formState.setPrimary && !noAvailableChannel
          ? field('channelName', t("渠道名称（可选）"), h('input', {
            class: 'setup-input', maxlength: 40, autocomplete: 'off', 'aria-label': t("渠道名称（可选）"),
            value: formState.names.get(formState.channelType) ?? '',
            placeholder: formState.channelType === 'weixin' ? t("例如，工作微信") : t("留空使用自动名称"),
            oninput: (event) => formState.names.set(formState.channelType, event.target.value),
          }), { hint: formState.channelType === 'weixin' ? t("微信不提供个人昵称。留空时显示“微信”。") : null })
          : null,
        ...renderChannelSpecificFields()),
      primaryOption ? [h('hr', { class: 'form-divider' }), h('div', { class: 'form-section' }, primaryOption)] : null,
      isInsecureRemote() && hasSecretField()
        ? h('div', { class: 'setup-foot warn' }, t("这个页面不是 HTTPS，填写的密钥会明文经过网络。不放心的话改用 ssh 隧道或终端里的 ovsa setup。"))
        : null,
      topError ? h('div', { class: 'banner bad form-top-error', role: 'alert' }, topError) : null,
      mode === 'add'
        ? h('div', { class: 'form-foot-note muted' }, t("验证并保存后，将自动重启当前实例以加载新渠道（耗时约数秒）。")) : null,
      h('div', { class: 'setup-actions form-actions' },
        backButton,
        h('span', { class: 'grow' }),
        h('button', {
          type: 'submit',
          class: 'btn primary',
          disabled: submitting || noAvailableChannel,
        }, submitting ? t("正在验证…") : defaultSubmitText())));

    root.replaceChildren(form);
  }

  draw();

  return {
    el: root,
    getState: () => ({ channelType: formState.channelType, payload: currentPayload(), setPrimary: formState.setPrimary }),
    destroy() {
      alive = false;
      stopPolling();
    },
    relabel() {
      if (alive) draw();
    },
  };
}
