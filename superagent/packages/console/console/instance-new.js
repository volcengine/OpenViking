import { localized, t } from './i18n.js';
import { channelErrorText, createChannelForm, permissionsLine, renderAuthRequiredCard } from './channel-form.js';

// Standalone 3-step "New instance" form page (#/instances/new):
// Step 1: OpenViking memory connection
// Step 2: Name & Agent runtime (with inline DSH route verification)
// Step 3: Primary channel selection (dropdown) & in-page binding + start
// Each step asks for what this machine cannot answer itself; the rest has a
// default and waits under "more settings".

const SETTLE_POLL_MS = 1200;

const ROLE_INFO = localized(() => ({
  colleague: [t("AI 同事"), t("你的 AI 分身：在工作群里像你一样答疑、跟进，和同事及其他机器人协作。")],
  qa: [t("答疑助手"), t("在答疑群里查证后回答问题，注意隐私，无关话题不接。")],
  keep: [t("保持当前 soul"), t("不写入预设，OpenViking 里已有的 soul 内容保持不变。")],
}));

const INSTANCE_ERRORS = localized(() => ({
  required: t("这一项不能为空。"),
  invalid_ov_url: t("这不像一个地址，填域名或 IP 加端口。"),
  ov_config_unreadable: t("读不了这个文件，确认路径和 JSON 格式。"),
  ov_candidate_expired: t("连接检测缓存已过期，请点击“重新检测”后再试。"),
  ov_not_verified: t("请先在第 1 步完成 OpenViking 连接测试。"),
  ov_unavailable: t("OpenViking 当前不可用，请检查服务状态后重试。"),
  display_name_too_long: t("机器人名称不能超过 40 个字符。"),
  workspace_is_home: t("不能直接使用用户主目录，请指定一个子目录。"),
  workspace_in_superagent_home: t("工作目录不能放在 ~/.ov-superagent 目录内。"),
  runtime_unavailable: t("所选运行时当前不可用，请先在终端完成安装或登录后重新检测。"),
  dsh_not_verified: t("请先完成 DSH Model Route 验证。"),
  dsh_model_required: t("DSH 当前没有可用模型路由，请填写并验证一个 Model Route。"),
  invalid_gateway_url: t("请输入有效的 http:// 或 https:// 网关地址（不含用户名密码）。"),
  invalid_dsh_api: t("请选择有效的协议类型。"),
  invalid_skill_roots: t("技能目录选择无效。"),
  invalid_primary_channel: t("新建实例需选择一个支持主渠道的消息平台。"),
  invalid_manifest: t("实例配置校验未通过，请检查填写项。"),
}));

function instErr(code, detail = '') {
  return INSTANCE_ERRORS[code] || channelErrorText(code, detail);
}

function isInsecureRemote() {
  return location.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
}

export function createInstanceNewPage({
  h,
  client,
  show,
  pageHead,
  errorText,
  createSelect,
  channelLogo,
  runtimeIcon,
  onInstancesChanged,
}) {
  let alive = false;
  let step = 1; // 1 | 2 | 3 | 4 (done)
  let preflight = null;
  let activeChannelForm = null;
  let settleTimer = null;
  let step3Chrome = null;
  let redrawDone = null;
  let redrawGate = null;

  const draft = {
    // Step 1: OpenViking
    ovMode: 'hosted',
    ovCandidateId: '',
    ovUrl: '',
    // What the server was found to need beyond its address: 'key' | 'identity'.
    ovNeeds: null,
    ovKey: '',
    ovAccount: '',
    ovUser: '',
    ovVerified: null,
    identityMode: 'key',
    ovChecking: false,
    ovError: '',
    ovFieldErrors: {},

    // Step 2: Bot & Runtime
    id: '',
    idEdited: false,
    displayName: '',
    nameEdited: false,
    moreOpen: false,
    workspace: '',
    workspaceEdited: false,
    role: 'colleague',
    ownSoul: false,
    runtimeId: '',
    dshSkillRoots: new Set(),
    dshBaseURL: '',
    dshApi: 'openai-completions',
    dshModel: '',
    dshApiKey: '',
    dshVerified: null,
    dshChecking: false,
    dshError: '',
    step2FieldErrors: {},
    step2Error: '',
    refreshingRuntimes: false,

    // Step 3: Primary channel
    selectedChannel: null,
  };

  function cleanup() {
    alive = false;
    activeChannelForm?.destroy?.();
    activeChannelForm = null;
    step3Chrome = null;
    redrawDone = null;
    redrawGate = null;
    clearTimeout(settleTimer);
    settleTimer = null;
  }

  // The name a new instance starts with, and its id. The id follows a name
  // typed over it as long as that makes one.
  function suggestName({ suggestedId, suggestedName }) {
    Object.assign(preflight, { suggestedId, suggestedName });
    draft.displayName = suggestedName;
    setId(suggestedId);
  }

  // What this machine has now, under the name already suggested.
  async function detectAgain() {
    const { suggestedId, suggestedName } = preflight;
    const next = await client.newInstance.preflight({ refresh: true });
    if (alive) preflight = { ...next, suggestedId, suggestedName };
    return alive;
  }

  function setId(id) {
    draft.id = id;
    if (!draft.workspaceEdited) draft.workspace = `${preflight.workspaceBase}/${id.trim() || preflight.suggestedId}`;
  }

  function clearOvAnswers() {
    draft.ovNeeds = null;
    draft.ovKey = '';
    draft.ovAccount = '';
    draft.ovUser = '';
  }

  function resetDraft(data) {
    preflight = data;
    step = 1;
    const readyCandidate = (data.ovCandidates ?? []).find((item) => !item.needs);
    draft.ovMode = readyCandidate ? 'candidate' : 'hosted';
    draft.ovCandidateId = readyCandidate?.id ?? '';
    draft.ovUrl = '';
    clearOvAnswers();
    draft.ovVerified = null;
    draft.identityMode = 'key';
    draft.ovChecking = false;
    draft.ovError = '';
    draft.ovFieldErrors = {};

    draft.idEdited = false;
    draft.nameEdited = false;
    draft.workspaceEdited = false;
    draft.moreOpen = false;
    suggestName(data);
    draft.role = 'colleague';
    const firstRt = (data.runtimes ?? []).find((rt) => rt.available);
    draft.runtimeId = firstRt?.id ?? (data.runtimes?.[0]?.id ?? '');
    draft.dshSkillRoots = new Set(data.defaultDshSkillRoots ?? []);
    draft.dshBaseURL = '';
    draft.dshApi = 'openai-completions';
    draft.dshModel = '';
    draft.dshApiKey = '';
    draft.dshVerified = null;
    draft.dshChecking = false;
    draft.dshError = '';
    draft.step2FieldErrors = {};
    draft.step2Error = '';
    draft.selectedChannel = null;
  }

  function renderHeader() {
    return pageHead(
      t("新建实例"),
      [t("按步骤完成记忆、运行时和主渠道配置并自动启动")],
      h('a', { class: 'btn', href: '#/status' }, t("‹ 返回概览")),
    );
  }

  function renderStepper() {
    const steps = [
      [1, t("OpenViking 记忆")],
      [2, t("名字与运行时")],
      [3, t("接入主渠道")],
    ];
    return h('nav', { class: 'stepper', 'aria-label': t("新建实例步骤") },
      steps.map(([num, label]) => {
        const done = step > num;
        const current = step === num;
        return h('div', { class: `stepper-item ${current ? 'current' : ''} ${done ? 'done' : ''}`.trim() },
          h('span', { class: 'stepper-num num' }, done ? '✓' : String(num)),
          h('span', { class: 'stepper-label' }, label));
      }));
  }

  function field(errMap, name, labelText, inputEl, { hint = null } = {}) {
    const err = errMap[name] ? instErr(errMap[name]) : '';
    return h('div', { class: `form-field ${err ? 'has-error' : ''}` },
      h('label', { class: 'form-label' }, labelText),
      inputEl,
      hint ? h('div', { class: 'form-hint' }, hint) : null,
      err ? h('div', { class: 'form-error', role: 'alert' }, err) : null);
  }

  function textInput({ value, placeholder = '', onInput, mono = false, disabled = false }) {
    return h('input', {
      class: `setup-input ${mono ? 'mono' : ''}`.trim(),
      type: 'text',
      value: value ?? '',
      placeholder,
      disabled,
      autocomplete: 'off',
      spellcheck: 'false',
      oninput: (event) => onInput(event.target.value),
    });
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

  // ---- Step 1: OpenViking

  async function verifyOv({ advance = false } = {}) {
    if (draft.ovChecking) return;
    draft.ovChecking = true;
    draft.ovError = '';
    draft.ovFieldErrors = {};
    draw();
    try {
      const res = await client.newInstance.checkOv({
        mode: draft.ovMode,
        candidateId: draft.ovMode === 'candidate' ? draft.ovCandidateId : undefined,
        url: draft.ovMode === 'manual' ? draft.ovUrl : undefined,
        apiKey: draft.ovKey,
        account: draft.ovAccount,
        user: draft.ovUser,
        instanceId: draft.id,
      });
      if (!alive) return;
      draft.ovChecking = false;
      if (!res.usable) {
        draft.ovVerified = null;
        if (res.needs === 'key' || res.needs === 'identity') draft.ovNeeds = res.needs;
        draft.ovError = ovProblem(res);
        draw();
        return;
      }
      draft.ovVerified = res;
      draft.identityMode = res.identityChoices[0].mode;
      draft.role = res.soulExists ? 'keep' : 'colleague';
      // Sharing a soul with another instance is not left folded away.
      if (soulSharer()) draft.moreOpen = true;
      if (res.suggestedId && !draft.nameEdited && !draft.idEdited) suggestName(res);
      if (advance) step = 2;
      draw();
    } catch (error) {
      if (!alive) return;
      draft.ovChecking = false;
      draft.ovVerified = null;
      if (error?.fieldErrors) draft.ovFieldErrors = error.fieldErrors;
      draft.ovError = instErr(error?.code, error?.detailMessage);
      draw();
    }
  }

  const placeName = (place) => place ?? t("火山引擎 OpenViking");

  // Why a server does not let the instance in yet. Nothing for one that only
  // needs a field the form did not show before.
  function ovProblem({ needs, refused, place, httpStatus }) {
    const at = placeName(place);
    if (needs === 'key') return refused ? t("{0} 没有接受这个 API Key（HTTP {1}），重新贴一次。", at, httpStatus ?? '-') : '';
    if (needs === 'identity') return refused ? t("{0} 没有接受这组 Account 和 User（HTTP {1}）。", at, httpStatus ?? '-') : '';
    if (!httpStatus) return t("连不上 {0}，确认它在运行，并且这台机器能访问。", at);
    return httpStatus >= 500
      ? t("{0} 出错了（HTTP {1}）。", at, httpStatus)
      : t("{0} 有响应，但不像是 OpenViking（HTTP {1}）。", at, httpStatus);
  }

  function renderStep1() {
    const candidates = preflight.ovCandidates ?? [];
    const byteplus = draft.ovMode === 'byteplus';
    const hosted = byteplus || draft.ovMode === 'hosted';
    const NEEDS = { key: t("需要 API Key"), identity: t("还差 Account 和 User"), server: t("现在连不上"), other: t("现在用不了") };
    const option = (selected, title, hint, choose) => h('button', {
      type: 'button',
      class: 'setup-option',
      role: 'radio',
      disabled: draft.ovChecking,
      'aria-checked': String(selected),
      onclick: () => {
        if (selected) return;
        choose();
        clearOvAnswers();
        draft.ovVerified = null;
        draft.ovError = '';
        draft.ovFieldErrors = {};
        draw();
      },
    },
    h('span', { class: 'setup-mark' }),
    h('span', { class: 'setup-option-text' }, h('b', {}, title), hint ? h('small', {}, hint) : null));
    const options = [
      ...candidates.map((cand) => option(draft.ovMode === 'candidate' && draft.ovCandidateId === cand.id,
        cand.local ? t("本机的 OpenViking") : t("沿用已有连接"),
        [placeName(cand.place), cand.user ? t("用户 {0}", cand.user) : null, cand.sharedWith ? t("{0} 也在用", cand.sharedWith) : null, NEEDS[cand.needs]]
          .filter(Boolean).join(' · '),
        () => { draft.ovMode = 'candidate'; draft.ovCandidateId = cand.id; draft.ovNeeds = null; })),
      option(draft.ovMode === 'hosted', t("火山引擎 OpenViking"), null, () => { draft.ovMode = 'hosted'; }),
      option(byteplus, 'BytePlus OpenViking', null, () => { draft.ovMode = 'byteplus'; }),
      option(draft.ovMode === 'manual', t("输入 OpenViking 地址"), null, () => { draft.ovMode = 'manual'; }),
    ];

    const answered = (key) => (val) => { draft[key] = val; draft.ovVerified = null; };
    const keyField = (hint = null) => field(draft.ovFieldErrors, 'apiKey', 'API Key', secretInput({
      value: draft.ovKey, placeholder: t("粘贴 API Key"), onInput: answered('ovKey'),
    }), { hint });
    const inputs = [
      draft.ovMode === 'manual' ? field(draft.ovFieldErrors, 'url', t("地址"), textInput({
        value: draft.ovUrl, placeholder: '127.0.0.1:1933', mono: true,
        // Another address may need something else.
        onInput: (val) => { answered('ovUrl')(val); draft.ovNeeds = null; },
      })) : null,
      hosted ? keyField(h('a', {
        class: 'link', href: byteplus ? preflight.byteplusOvConsoleUrl : preflight.hostedOvConsoleUrl, target: '_blank', rel: 'noopener noreferrer',
      }, t("打开控制台 ↗"))) : null,
      !hosted && draft.ovNeeds === 'key' ? keyField(t("这个服务需要 API Key。")) : null,
      draft.ovNeeds === 'identity' ? h('div', { class: 'form-grid-2' },
        field(draft.ovFieldErrors, 'account', 'Account', textInput({ value: draft.ovAccount, placeholder: 'default', mono: true, onInput: answered('ovAccount') })),
        field(draft.ovFieldErrors, 'user', 'User', textInput({ value: draft.ovUser, mono: true, onInput: answered('ovUser') }))) : null,
      draft.ovNeeds === 'identity' ? h('div', { class: 'form-hint' }, t("这个服务按 Account 和 User 区分身份（Trusted 模式）。")) : null,
    ].filter(Boolean);
    const modeInputs = inputs.length ? h('div', { class: 'form-subcard' }, inputs) : null;
    const verified = draft.ovVerified;

    return h('form', {
      class: 'panel form-card',
      onsubmit: (event) => {
        event.preventDefault();
        if (draft.ovVerified) { step = 2; draw(); }
        else void verifyOv({ advance: true });
      },
    },
    h('div', { class: 'form-section' },
      h('div', { class: 'form-section-head-row' },
        h('div', { class: 'form-section-head' },
          h('h2', {}, t("助手的记忆存在哪个 OpenViking"))),
        h('button', {
          type: 'button', class: 'btn small', disabled: draft.ovChecking,
          onclick: async () => {
            draft.ovChecking = true; draw();
            try {
              if (await detectAgain()) {
                draft.ovVerified = null;
                if (draft.ovMode === 'candidate') {
                  const found = preflight.ovCandidates ?? [];
                  const firstReady = found.find((c) => !c.needs) ?? found[0];
                  if (firstReady) draft.ovCandidateId = firstReady.id;
                  else { draft.ovMode = 'hosted'; draft.ovCandidateId = ''; }
                }
              }
            } catch {}
            draft.ovChecking = false;
            if (alive) draw();
          },
        }, t("重新检测"))),
      h('div', { class: 'setup-options', role: 'radiogroup', 'aria-label': t("选择 OpenViking 连接") }, options),
      modeInputs),
    verified ? h('div', { class: 'banner ok form-ov-ok' }, [t("已连接 {0}", placeName(verified.place)), verified.user ? t("用户 {0}", verified.user) : null].filter(Boolean).join(' · ')) : null,
    verified?.legacySoulWarning ? h('div', { class: 'banner warn' }, t("OpenViking {0} 会自动改写助手的角色设定，建议升级到 0.5.5 以上。", verified.version)) : null,
    isInsecureRemote() && (hosted || draft.ovNeeds === 'key')
      ? h('div', { class: 'setup-foot warn' }, t("这个页面不是 HTTPS，填写的密钥会明文经过网络。不放心的话改用 ssh 隧道或终端里的 ovsa setup。"))
      : null,
    draft.ovError ? h('div', { class: 'banner bad', role: 'alert' }, draft.ovError) : null,
    h('div', { class: 'setup-actions form-actions' },
      h('a', { class: 'btn', href: '#/status' }, t("取消")),
      h('span', { class: 'grow' }),
      !verified
        ? h('button', { type: 'submit', class: 'btn primary', disabled: draft.ovChecking }, draft.ovChecking ? t("正在连接…") : t("连接并继续"))
        : h('button', { type: 'submit', class: 'btn primary' }, t("下一步"))));
  }

  // ---- Step 2: Bot Basics & Runtime

  async function verifyDshRoute() {
    if (draft.dshChecking) return;
    draft.dshChecking = true;
    draft.dshError = '';
    delete draft.step2FieldErrors.dshBaseURL;
    delete draft.step2FieldErrors.dshModel;
    delete draft.step2FieldErrors.dshApiKey;
    delete draft.step2FieldErrors.dshToken;
    draw();
    try {
      const res = await client.newInstance.checkDsh({
        baseURL: draft.dshBaseURL,
        api: draft.dshApi,
        model: draft.dshModel,
        apiKey: draft.dshApiKey,
      });
      if (!alive) return;
      draft.dshChecking = false;
      if (!res.ok) {
        draft.dshVerified = null;
        draft.dshError = res.error || t("DSH 模型路由验证未通过，请核对网关地址、协议、模型名和 API Key。");
      } else {
        draft.dshVerified = res;
      }
      draw();
    } catch (error) {
      if (!alive) return;
      draft.dshChecking = false;
      draft.dshVerified = null;
      if (error?.fieldErrors) Object.assign(draft.step2FieldErrors, error.fieldErrors);
      draft.dshError = instErr(error?.code, error?.detailMessage);
      draw();
    }
  }

  const INSTANCE_ID = /^[a-z][a-z0-9-]{0,31}$/;
  const idTaken = (id) => (preflight.takenIds ?? []).includes(id);
  const idReserved = (id) => (preflight.reservedIds ?? []).includes(id);

  // The instance whose soul this one could share: it is on the same OpenViking
  // user, and a soul is there. Null otherwise.
  const soulSharer = () => (draft.ovVerified?.soulExists && draft.identityMode === 'key'
    ? draft.ovVerified.identityChoices.find((choice) => choice.mode === 'key')?.sharedWith ?? null : null);
  // A shared soul is taken as it is; a role is chosen only for one of its own.
  const chosenRole = () => (soulSharer() && !draft.ownSoul ? 'keep' : draft.role);

  // Whether saving writes the chosen role over one OpenViking has already.
  const replacesSoul = () => Boolean(draft.ovVerified?.soulExists) && draft.identityMode === 'key' && draft.role !== 'keep' && !soulSharer();

  function validateStep2() {
    const errors = {};
    const id = draft.id.trim();
    if (!INSTANCE_ID.test(id)) errors.id = t("只能用小写字母、数字和 -，以字母开头，最多 32 个字符。");
    else if (idTaken(id)) errors.id = t("已经有叫 {0} 的实例。", id);
    else if (idReserved(id)) errors.id = t("{0} 是系统用的名字，换一个。", id);
    if (!draft.displayName.trim()) errors.displayName = 'required';
    else if (draft.displayName.trim().length > 40) errors.displayName = 'display_name_too_long';
    if (!draft.workspace.trim()) errors.workspace = 'required';
    const rt = (preflight.runtimes ?? []).find((item) => item.id === draft.runtimeId);
    if (!rt || !rt.available) errors.runtimeId = 'runtime_unavailable';
    if (rt?.id === 'dsh' && !rt.route && !draft.dshVerified) {
      errors.dshToken = 'dsh_model_required';
    }
    draft.step2FieldErrors = errors;
    draft.step2Error = Object.keys(errors).length ? t("请先补全或修正标红项后再进入下一步。") : '';
    return Object.keys(errors).length === 0;
  }

  function renderStep2() {
    const runtimes = preflight.runtimes ?? [];
    const selectedRt = runtimes.find((rt) => rt.id === draft.runtimeId);
    const anyAvailable = runtimes.some((rt) => rt.available);
    // Those that can do the work, then those installed but not ready, with the
    // reason. What this machine does not have is only named.
    const listed = [...runtimes.filter((rt) => rt.available), ...runtimes.filter((rt) => !rt.available && rt.found)];
    const absent = runtimes.filter((rt) => !listed.includes(rt)).map((rt) => rt.label);
    const errors = draft.step2FieldErrors;
    const soulExists = Boolean(draft.ovVerified?.soulExists) && draft.identityMode === 'key';

    const roleOptions = (preflight.roles ?? ['colleague', 'qa', 'keep']).filter((key) => key !== 'keep' || soulExists).map((key) => {
      const [title, desc] = ROLE_INFO[key] ?? [key, ''];
      return h('button', {
        type: 'button', class: 'setup-option', role: 'radio', 'aria-checked': String(draft.role === key),
        onclick: () => { draft.role = key; draw(); },
      }, h('span', { class: 'setup-mark' }), h('span', { class: 'setup-option-text' }, h('b', {}, title), h('small', {}, desc)));
    });

    const sharer = soulSharer();
    const soulOption = (own, title, desc) => h('button', {
      type: 'button', class: 'setup-option', role: 'radio', 'aria-checked': String(draft.ownSoul === own),
      onclick: () => { draft.ownSoul = own; draw(); },
    }, h('span', { class: 'setup-mark' }), h('span', { class: 'setup-option-text' }, h('b', {}, title), h('small', {}, desc)));

    const replacedSoul = replacesSoul()
      ? h('div', { class: 'form-subcard' },
        h('div', { class: 'form-label' }, t("OpenViking 里已有的角色设定会被换掉：")),
        draft.ovVerified.soulExcerpt ? h('pre', { class: 'setup-text form-soul-excerpt' }, draft.ovVerified.soulExcerpt) : null)
      : null;

    const runtimeCards = h('div', { class: 'setup-options', role: 'radiogroup', 'aria-label': t("Agent 运行时") },
      listed.map((rt) => h('button', {
        type: 'button',
        class: 'setup-option form-runtime-option',
        role: 'radio',
        disabled: !rt.available,
        'aria-checked': String(draft.runtimeId === rt.id),
        onclick: () => {
          draft.runtimeId = rt.id;
          delete draft.step2FieldErrors.runtimeId;
          draw();
        },
      },
      h('span', { class: 'setup-mark' }),
      runtimeIcon(rt.id),
      h('span', { class: 'setup-option-text grow' },
        h('b', {}, rt.label, rt.builtIn ? h('span', { class: 'chip form-inline-chip' }, t("内置")) : null),
        rt.note ? h('small', {}, rt.note) : null))));

    const dshBlock = selectedRt?.id === 'dsh'
      ? h('div', { class: 'form-subcard' },
        h('div', { class: 'form-label' }, t("DSH 独立配置与技能目录")),
        h('div', { class: 'setup-options', role: 'group', 'aria-label': t("DSH 技能目录") },
          (preflight.dshSkillChoices ?? []).map((item) => {
            const checked = draft.dshSkillRoots.has(item.id);
            return h('button', {
              type: 'button', class: 'setup-option', role: 'checkbox', 'aria-checked': String(checked),
              onclick: () => {
                if (draft.dshSkillRoots.has(item.id)) draft.dshSkillRoots.delete(item.id);
                else draft.dshSkillRoots.add(item.id);
                draw();
              },
            }, h('span', { class: 'setup-mark box' }), h('span', { class: 'setup-option-text' }, h('b', { class: 'mono' }, item.path)));
          })),
        !selectedRt.route || draft.dshVerified
          ? h('div', { class: 'form-dsh-route' },
            h('div', { class: 'form-label' }, t("DSH Model Route（独立目录需验证一个可用模型路由）")),
            field(draft.step2FieldErrors, 'dshBaseURL', t("网关 Base URL"), textInput({
              value: draft.dshBaseURL, placeholder: 'https://api.example.com/v1', mono: true,
              onInput: (val) => { draft.dshBaseURL = val; draft.dshVerified = null; },
            })),
            h('div', { class: 'form-grid-2' },
              field(draft.step2FieldErrors, 'dshApi', t("接口协议"), createSelect({
                label: t("接口协议"),
                value: draft.dshApi,
                options: [
                  ['openai-completions', 'OpenAI Completions'],
                  ['openai-responses', 'OpenAI Responses'],
                  ['anthropic-messages', 'Anthropic Messages'],
                ],
                onChange: (val) => { draft.dshApi = val; draft.dshVerified = null; },
              }).el),
              field(draft.step2FieldErrors, 'dshModel', t("Model ID"), textInput({
                value: draft.dshModel, placeholder: 'deepseek-chat', mono: true,
                onInput: (val) => { draft.dshModel = val; draft.dshVerified = null; },
              }))),
            field(draft.step2FieldErrors, 'dshApiKey', 'API Key', secretInput({
              value: draft.dshApiKey, placeholder: t("输入模型网关 API Key"),
              onInput: (val) => { draft.dshApiKey = val; draft.dshVerified = null; },
            })),
            draft.dshVerified ? h('div', { class: 'banner ok' }, t("模型路由验证通过：{0}/{1}", draft.dshVerified.route, draft.dshVerified.model)) : null,
            draft.dshError ? h('div', { class: 'banner bad' }, draft.dshError) : null,
            draft.step2FieldErrors.dshToken ? h('div', { class: 'form-error', role: 'alert' }, instErr(draft.step2FieldErrors.dshToken)) : null,
            h('div', { class: 'form-inline-actions' },
              h('button', {
                type: 'button', class: 'btn small', disabled: draft.dshChecking,
                onclick: () => void verifyDshRoute(),
              }, draft.dshChecking ? t("验证中…") : t("验证 Model Route"))))
          : h('div', { class: 'form-hint' }, t("已检测到可用 DSH Model Route：{0}", selectedRt.route)))
      : null;

    const idInput = textInput({
      value: draft.id, placeholder: preflight.suggestedId, mono: true,
      onInput: (val) => {
        draft.idEdited = true;
        setId(val);
        workspaceInput.value = draft.workspace;
      },
    });
    const workspaceInput = textInput({
      value: draft.workspace, placeholder: `${preflight.workspaceBase}/${draft.id || preflight.suggestedId}`, mono: true,
      onInput: (val) => { draft.workspace = val; draft.workspaceEdited = true; },
    });
    const identityChoices = draft.ovVerified?.identityChoices ?? [];
    const more = h('details', {
      class: 'form-more', open: draft.moreOpen || Boolean(errors.id || errors.workspace),
      ontoggle: (event) => { draft.moreOpen = event.target.open; },
    },
    h('summary', {}, t("更多设置"), h('span', { class: 'muted' }, t("不改也能用"))),
    h('div', { class: 'form-section' },
      sharer ? field(errors, 'ownSoul', t("角色设定（SOUL）"), h('div', { class: 'setup-options', role: 'radiogroup', 'aria-label': t("角色设定（SOUL）") },
        soulOption(false, t("和 {0} 共用一份", sharer), t("放在 {0}，改了都生效。", 'viking://~/SOUL.md')),
        soulOption(true, t("单独一份"), t("放在 {0}，之后各改各的。", 'viking://~/SOUL-<id>.md')))) : null,
      sharer && !draft.ownSoul ? null : field(errors, 'role', t("角色"), h('div', { class: 'setup-options', role: 'radiogroup', 'aria-label': t("角色") }, roleOptions),
        { hint: t("接入后在聊天里也能选，或者直接告诉它。") }),
      replacedSoul,
      identityChoices.length > 1
        ? field(errors, 'identityMode', t("用谁的身份读写 OpenViking"), h('div', { class: 'setup-options', role: 'radiogroup' },
          identityChoices.map((choice) => h('button', {
            type: 'button', class: 'setup-option', role: 'radio', 'aria-checked': String(draft.identityMode === choice.mode),
            onclick: () => {
              draft.identityMode = choice.mode;
              // A user made for this instance has no role yet to keep.
              if (choice.mode !== 'key' && draft.role === 'keep') draft.role = 'colleague';
              else if (choice.mode === 'key' && draft.ovVerified?.soulExists) draft.role = 'keep';
              draw();
            },
          }, h('span', { class: 'setup-mark' }), h('span', { class: 'setup-option-text' },
            h('b', {}, choice.mode === 'key' ? t("直接用 {0}", choice.user || t("这个 Key 的用户")) : t("给这个实例新建用户")),
            h('small', {}, choice.mode === 'key'
              ? (choice.sharedWith ? t("和 {0} 共用一份记忆", choice.sharedWith) : t("你用这个 Key 也能看到它的记忆"))
              : t("记忆和你的分开"))))))) : null,
      h('div', { class: 'form-grid-2' },
        field(errors, 'id', t("实例 ID"), idInput, { hint: t("命令和目录里用它，比如 ovsa restart {0}。", preflight.suggestedId) }),
        field(errors, 'workspace', t("工作目录"), workspaceInput, { hint: t("Agent 在这里读写文件。") }))));

    return h('form', {
      class: 'panel form-card',
      onsubmit: (event) => {
        event.preventDefault();
        if (!validateStep2()) { draw(); return; }
        step = 3;
        draw();
      },
    },
    h('div', { class: 'form-section' },
      h('div', { class: 'form-section-head' },
        h('h2', {}, t("它叫什么")),
        h('p', { class: 'muted' }, t("群里 @ 它用的名字，新建的飞书应用也叫这个。"))),
      field(errors, 'displayName', t("名字"), textInput({
        value: draft.displayName, placeholder: preflight.suggestedName,
        onInput: (val) => {
          draft.displayName = val;
          draft.nameEdited = true;
          const id = val.trim().toLowerCase();
          if (!draft.idEdited) setId(INSTANCE_ID.test(id) && !idTaken(id) && !idReserved(id) ? id : preflight.suggestedId);
          idInput.value = draft.id;
          workspaceInput.value = draft.workspace;
        },
      }))),
    h('hr', { class: 'form-divider' }),
    h('div', { class: 'form-section' },
      h('div', { class: 'form-section-head-row' },
        h('div', { class: 'form-section-head' },
          h('h2', {}, t("Agent 运行时")),
          h('p', { class: 'muted' }, t("由这台机器上的哪个 agent 干活。以后在聊天里发 /runtime 也能换。"))),
        h('button', {
          type: 'button', class: 'btn small', disabled: draft.refreshingRuntimes,
          onclick: async () => {
            draft.refreshingRuntimes = true; draw();
            try {
              if (await detectAgain() && !preflight.runtimes.some((r) => r.id === draft.runtimeId && r.available)) {
                draft.runtimeId = preflight.runtimes.find((r) => r.available)?.id ?? draft.runtimeId;
              }
            } catch {}
            draft.refreshingRuntimes = false;
            if (alive) draw();
          },
        }, draft.refreshingRuntimes ? t("检测中…") : t("重新检测"))),
      !anyAvailable ? h('div', { class: 'banner warn' }, t("还没有能用的 agent，先在终端登录 Codex 或 Claude Code，再点“重新检测”。")) : null,
      runtimeCards,
      absent.length ? h('div', { class: 'form-hint' }, t("这台机器上没有 {0}，装好并登录后会列在这里。", absent.join(t("、")))) : null,
      draft.step2FieldErrors.runtimeId ? h('div', { class: 'form-error', role: 'alert' }, instErr(draft.step2FieldErrors.runtimeId)) : null,
      dshBlock),
    more,
    draft.step2Error ? h('div', { class: 'banner bad', role: 'alert' }, draft.step2Error) : null,
    h('div', { class: 'setup-actions form-actions' },
      h('button', { type: 'button', class: 'btn', onclick: () => { step = 1; draw(); } }, t("← 上一步")),
      h('span', { class: 'grow' }),
      h('button', { type: 'submit', class: 'btn primary', disabled: !anyAvailable }, t("下一步：选择主渠道"))));
  }

  // ---- Step 3: Primary channel (embeds shared channel-form.js)

  function renderStep3Summary() {
    const rt = (preflight.runtimes ?? []).find((item) => item.id === draft.runtimeId);
    const [roleLabel] = ROLE_INFO[chosenRole()] ?? [draft.role];
    return h('section', { class: 'panel form-summary-strip' },
      h('div', { class: 'form-summary-item' }, h('small', {}, t("名字")), h('b', {}, draft.displayName.trim())),
      h('div', { class: 'form-summary-item' }, h('small', {}, 'OpenViking'), h('b', {}, draft.ovVerified ? placeName(draft.ovVerified.place) : '—')),
      h('div', { class: 'form-summary-item' }, h('small', {}, t("运行时")), h('b', {}, rt?.label || draft.runtimeId)),
      h('div', { class: 'form-summary-item' }, h('small', {}, t("角色")), h('b', {}, roleLabel)));
  }

  function renderStep3() {
    activeChannelForm?.destroy?.();
    const summarySlot = h('div', {}, renderStep3Summary());

    const catalogForCreate = {
      channels: preflight.channels ?? [],
      consent: preflight.consent,
      // A Q&A assistant is offered less, chosen in step 2 or found there.
      role: chosenRole() === 'keep' ? draft.ovVerified?.soulRole : draft.role,
      slack: preflight.slack,
      mailboxes: [],
      onebot: { savedUrl: '' },
    };

    activeChannelForm = createChannelForm({
      h,
      createSelect,
      channelLogo,
      mode: 'create',
      catalog: catalogForCreate,
      initialChannel: draft.selectedChannel,
      backLabel: t("← 上一步"),
      onBack: () => {
        activeChannelForm?.destroy?.();
        activeChannelForm = null;
        step = 2;
        draw();
      },
      onChannelChange: (next) => { draft.selectedChannel = next; },
      submitLabel: (channelType) => (channelType === 'weixin'
        ? t("生成扫码二维码并创建实例")
        : t("验证绑定并创建实例")),
      onStart: async ({ channelType, payload }) => {
        const flow = await client.newInstance.startFlow({
          revision: preflight.revision,
          id: draft.id.trim(),
          displayName: draft.displayName.trim(),
          workspace: draft.workspace.trim(),
          role: chosenRole() === 'keep' ? null : draft.role,
          ownSoul: Boolean(soulSharer()) && draft.ownSoul,
          soulAction: replacesSoul() ? 'replace' : 'keep',
          ovToken: draft.ovVerified?.ovToken,
          identityMode: draft.identityMode,
          runtimeId: draft.runtimeId,
          dshSkillRoots: draft.runtimeId === 'dsh' ? [...draft.dshSkillRoots] : undefined,
          dshToken: draft.dshVerified?.dshToken,
          channelType,
          channelPayload: payload,
        });
        return { flow };
      },
      readFlow: (flowId, opts) => client.newInstance.readFlow(flowId, opts),
      submitFlowInput: (flowId, value) => client.newInstance.submitFlowInput(flowId, value),
      cancelFlow: (flowId) => client.newInstance.cancelFlow(flowId),
      onDone: (result) => {
        activeChannelForm?.destroy?.();
        activeChannelForm = null;
        step = 4;
        showDone(result);
      },
    });

    return { summarySlot, formEl: activeChannelForm.el };
  }

  // ---- Step 4: Done & start tracking

  function showDone(result) {
    let job = result.job ?? null;
    const instanceId = result.instanceId || draft.id.trim();
    const instanceApi = client.instance(instanceId);
    const card = h('section', { class: 'panel form-card form-done-card' });

    function drawDone() {
      const starting = job && job.status === 'running';
      const failed = job && job.status === 'failed';
      const startStep = result.restartRequired
        ? [t("配置已保存，请运行 ovsa start {0} 启动实例", instanceId), 'warn']
        : failed
          ? [t("实例启动失败：{0}", job.error || t("请查看实例日志")), 'bad']
          : starting
            ? [t("正在后台启动新实例并等待就绪…"), 'running']
            : [t("新实例已在后台启动并就绪"), 'ok'];

      const badge = (tone) => (tone === 'running'
        ? h('span', { class: 'spin' })
        : h('span', { class: `step-check ${tone}` }, tone === 'bad' ? '✕' : tone === 'warn' ? '!' : '✓'));

      card.replaceChildren(
        h('div', { class: 'form-done-head' },
          channelLogo(result.connectorId || 'lark', 'md'),
          h('div', { class: 'grow' },
            h('h2', {}, starting ? t("实例已创建，正在启动") : t("实例 {0} 已创建完成", result.displayName || instanceId)),
            h('p', { class: 'muted' }, t("实例 ID：{0}", instanceId)))),
        h('div', { class: 'form-settle-steps' },
          h('div', { class: 'form-settle-row ok' }, badge('ok'), h('span', {}, t("验证 OpenViking 与主渠道绑定"))),
          h('div', { class: 'form-settle-row ok' }, badge('ok'), h('span', {}, t("写入实例配置与工作区"))),
          result.memoryUser
            ? h('div', { class: 'form-settle-row ok' }, badge('ok'),
              h('span', {}, t("在 OpenViking 新建了用户 {0}，它的 Key 是 {1} 里的 api_key", result.memoryUser.user, result.memoryUser.file))) : null,
          h('div', { class: `form-settle-row ${startStep[1]}` }, badge(startStep[1]), h('span', {}, startStep[0]))),
        result.firstMessageHint
          ? h('div', { class: 'banner warn form-done-tip' }, t("最后一步：请用手机微信给该机器人发送一条消息，以建立会话连接。"))
          : null,
        permissionsLine(h, result),
        h('div', { class: 'setup-actions form-actions' },
          h('a', { class: 'btn', href: '#/channels/new' }, t("继续添加其他渠道")),
          h('span', { class: 'grow' }),
          h('a', { class: 'btn primary', href: '#/status' }, t("进入实例概览 ›"))));
    }

    async function pollStart() {
      if (!alive) return;
      try {
        if (job && job.status === 'running') {
          const svc = await instanceApi.service.read();
          if (!alive) return;
          if (svc?.job && svc.job.id === job.id) job = svc.job;
        }
      } catch {}
      if (!alive) return;
      drawDone();
      if (job && job.status === 'running') {
        settleTimer = setTimeout(pollStart, SETTLE_POLL_MS);
      } else {
        onInstancesChanged?.(instanceId);
      }
    }

    const headerSlot = h('div', {}, renderHeader());
    redrawDone = () => {
      headerSlot.replaceChildren(renderHeader());
      drawDone();
    };
    show(headerSlot, card);
    drawDone();
    onInstancesChanged?.(instanceId);
    if (job && job.status === 'running') {
      settleTimer = setTimeout(pollStart, SETTLE_POLL_MS);
    }
  }

  function draw() {
    if (!alive || !preflight) return;
    if (step === 4) return;
    step3Chrome = null;
    if (step === 3) {
      const headerSlot = h('div', {}, renderHeader());
      const stepperSlot = h('div', {}, renderStepper());
      const { summarySlot, formEl } = renderStep3();
      step3Chrome = () => {
        headerSlot.replaceChildren(renderHeader());
        stepperSlot.replaceChildren(renderStepper());
        summarySlot.replaceChildren(renderStep3Summary());
      };
      show(headerSlot, stepperSlot, summarySlot, formEl);
      return;
    }
    const content = step === 1 ? renderStep1() : renderStep2();
    show(renderHeader(), renderStepper(), content);
  }

  async function render() {
    cleanup();
    alive = true;
    let data;
    try {
      data = await client.newInstance.preflight();
    } catch (error) {
      if (!alive) return;
      if (error?.status === 401) throw error;
      show(renderHeader(), h('div', { class: 'banner bad' }, errorText(error)));
      return;
    }
    if (!alive) return;
    if (!data.writable) {
      redrawGate = () => show(
        renderHeader(),
        renderAuthRequiredCard(
          h,
          t("先给管理台设置 API key"),
          t("在网页上新建实例会改动这台机器的配置与服务，只对配置了 API key 的管理台开放。在运行 SuperAgent 的机器上执行："),
        ),
      );
      redrawGate();
      return;
    }
    resetDraft(data);
    draw();
  }

  return {
    render,
    relabel() {
      if (!alive) return false;
      if (redrawGate && !preflight) {
        redrawGate();
        return true;
      }
      if (!preflight) return false;
      if (step === 3 && activeChannelForm) {
        step3Chrome?.();
        activeChannelForm.relabel();
        return true;
      }
      if (step === 4 && redrawDone) {
        redrawDone();
        return true;
      }
      if (step < 4) {
        draw();
        return true;
      }
      return false;
    },
    leave: cleanup,
  };
}
