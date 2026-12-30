import { language, localized, t } from './i18n.js';
import { channelErrorText, createChannelForm, renderAuthRequiredCard } from './channel-form.js';

// Standalone 3-step "New instance" form page (#/instances/new):
// Step 1: OpenViking memory connection
// Step 2: Bot basics & Agent runtime (with inline DSH route verification)
// Step 3: Primary channel selection (dropdown) & in-page binding + start

const SETTLE_POLL_MS = 1200;

const ROLE_INFO = localized(() => ({
  colleague: [t("AI 同事"), t("你的 AI 分身：在工作群里像你一样答疑、跟进，和同事及其他机器人协作。")],
  qa: [t("答疑助手"), t("在答疑群里查证后回答问题，注意隐私，无关话题不接。")],
  keep: [t("保持当前 soul"), t("不写入预设，OpenViking 里已有的 soul 内容保持不变。")],
}));

const HOSTED_OV = localized(() => ({
  volcengine: { name: t("火山引擎"), console: t("OpenViking 火山引擎控制台 ↗") },
  byteplus: { name: 'BytePlus', console: t("OpenViking BytePlus 控制台 ↗") },
}));

const INSTANCE_ERRORS = localized(() => ({
  required: t("这一项不能为空。"),
  invalid_ov_url: t("请输入有效的 http:// 或 https:// OpenViking 地址。"),
  ov_config_unreadable: t("无法读取指定的配置文件，请检查路径与 JSON 格式。"),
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
    ovMode: 'hosted', // 'candidate' | 'hosted' | 'manual' | 'file'
    ovCandidateId: '',
    ovHostedProvider: 'volcengine', // 'volcengine' | 'byteplus'
    ovHostedKey: '',
    ovManualUrl: 'http://127.0.0.1:1933',
    ovManualKey: '',
    ovManualAccount: '',
    ovManualUser: '',
    ovManualAgent: '',
    ovFilePath: '',
    ovVerified: null,
    identityMode: 'key',
    ovChecking: false,
    ovError: '',
    ovFieldErrors: {},

    // Step 2: Bot & Runtime
    id: '',
    displayName: 'Vika',
    workspace: '',
    workspaceEdited: false,
    role: 'colleague',
    soulAction: 'keep',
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

  function resetDraft(data) {
    preflight = data;
    step = 1;
    const readyCandidate = (data.ovCandidates ?? []).find((item) => item.usable);
    draft.ovMode = readyCandidate ? 'candidate' : 'hosted';
    draft.ovCandidateId = readyCandidate?.id ?? '';
    draft.ovHostedProvider = language === 'zh' ? 'volcengine' : 'byteplus';
    draft.ovHostedKey = '';
    draft.ovManualUrl = data.localOvUrl || 'http://127.0.0.1:1933';
    draft.ovManualKey = '';
    draft.ovManualAccount = '';
    draft.ovManualUser = '';
    draft.ovManualAgent = '';
    draft.ovFilePath = '';
    draft.ovVerified = null;
    draft.identityMode = 'key';
    draft.ovChecking = false;
    draft.ovError = '';
    draft.ovFieldErrors = {};

    draft.id = data.suggestedId || 'primary';
    draft.displayName = data.isFirst ? 'Vika' : data.suggestedId;
    draft.workspace = `${data.workspaceBase}/${draft.id}`;
    draft.workspaceEdited = false;
    draft.role = 'colleague';
    draft.soulAction = 'keep';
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
      [2, t("机器人与运行时")],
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
      let body;
      if (draft.ovMode === 'candidate') {
        body = { mode: 'candidate', candidateId: draft.ovCandidateId, instanceId: draft.id };
      } else if (draft.ovMode === 'hosted') {
        body = { mode: 'hosted', provider: draft.ovHostedProvider, apiKey: draft.ovHostedKey, instanceId: draft.id };
      } else if (draft.ovMode === 'manual') {
        body = {
          mode: 'manual',
          url: draft.ovManualUrl,
          apiKey: draft.ovManualKey,
          account: draft.ovManualAccount,
          user: draft.ovManualUser,
          agent: draft.ovManualAgent,
          instanceId: draft.id,
        };
      } else {
        body = { mode: 'file', configPath: draft.ovFilePath, instanceId: draft.id };
      }
      const res = await client.newInstance.checkOv(body);
      if (!alive) return;
      draft.ovChecking = false;
      if (!res.usable) {
        draft.ovVerified = null;
        draft.ovError = res.reason || t("OpenViking 连接测试失败，请检查地址与凭据。");
        draw();
        return;
      }
      draft.ovVerified = res;
      draft.identityMode = res.defaultIdentityMode || 'key';
      if (res.hostedUserHint) draft.ovHostedProvider = res.hostedUserHint;
      if (advance && (res.identityChoices?.length ?? 0) <= 1 && !res.hostedUserHint) {
        step = 2;
      }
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

  function hostedConsoleLink(provider) {
    const { consoleUrl } = preflight.hostedOvServices.find(({ id }) => id === provider);
    return h('a', { class: 'link', href: consoleUrl, target: '_blank', rel: 'noopener noreferrer' }, HOSTED_OV[provider].console);
  }

  function renderStep1() {
    const candidates = preflight.ovCandidates ?? [];
    const options = [
      ...candidates.map((cand) => {
        const selected = draft.ovMode === 'candidate' && draft.ovCandidateId === cand.id;
        const status = cand.usable ? t("可用") : (cand.reason || t("不可用"));
        const extra = [cand.url, cand.user ? `user=${cand.user}` : null, cand.sharedWith ? t("{0} 也在用", cand.sharedWith) : null, status].filter(Boolean).join(' · ');
        return h('button', {
          type: 'button',
          class: 'setup-option',
          role: 'radio',
          'aria-checked': String(selected),
          onclick: () => {
            draft.ovMode = 'candidate';
            draft.ovCandidateId = cand.id;
            draft.ovVerified = null;
            draft.ovError = '';
            draft.ovFieldErrors = {};
            draw();
          },
        },
        h('span', { class: 'setup-mark' }),
        h('span', { class: 'setup-option-text' },
          h('b', {}, cand.label),
          h('small', {}, extra)));
      }),
      ...[
        ['hosted', t("OpenViking 托管服务"), t("推荐 · 接入简单，只需填入控制台生成的 API Key")],
        ['manual', t("手动填写开源版 / 自建地址与凭据"), t("支持本机或远端 OpenViking 服务地址、自定义端口及可选身份字段")],
        ['file', t("指定已有 OV 配置文件路径"), t("从本机已有的 JSON 配置文件读取连接参数")],
      ].map(([modeVal, title, desc]) => h('button', {
        type: 'button',
        class: 'setup-option',
        role: 'radio',
        'aria-checked': String(draft.ovMode === modeVal),
        onclick: () => {
          draft.ovMode = modeVal;
          draft.ovVerified = null;
          draft.ovError = '';
          draft.ovFieldErrors = {};
          draw();
        },
      },
      h('span', { class: 'setup-mark' }),
      h('span', { class: 'setup-option-text' }, h('b', {}, title), h('small', {}, desc)))),
    ];

    let modeInputs = null;
    if (draft.ovMode === 'hosted') {
      modeInputs = h('div', { class: 'form-subcard' },
        field(draft.ovFieldErrors, 'provider', t("云服务商"), h('div', { class: 'seg-pill form-seg', role: 'radiogroup', 'aria-label': t("云服务商") },
          preflight.hostedOvServices.map(({ id }) => h('button', {
            type: 'button', class: draft.ovHostedProvider === id ? 'active' : '', role: 'radio', 'aria-checked': String(draft.ovHostedProvider === id),
            onclick: () => {
              if (draft.ovHostedProvider === id) return;
              draft.ovHostedProvider = id;
              draft.ovHostedKey = '';
              draft.ovVerified = null;
              draft.ovError = '';
              draft.ovFieldErrors = {};
              draw();
            },
          }, HOSTED_OV[id].name)))),
        field(draft.ovFieldErrors, 'apiKey', t("OpenViking API Key"), secretInput({
          value: draft.ovHostedKey, placeholder: t("粘贴 OpenViking 控制台 → 用户管理 → API Key"),
          onInput: (val) => { draft.ovHostedKey = val; draft.ovVerified = null; },
        }), {
          hint: h('span', {}, t("还没有密钥？前往 "),
            hostedConsoleLink(draft.ovHostedProvider),
            t("。想让助手的记忆和你自己的分开，先在控制台 → 用户管理 给助手新建一个用户，这里填它的 API Key。")),
        }));
    } else if (draft.ovMode === 'manual') {
      modeInputs = h('div', { class: 'form-subcard' },
        field(draft.ovFieldErrors, 'url', 'OpenViking URL', textInput({
          value: draft.ovManualUrl, placeholder: 'http://127.0.0.1:1933', mono: true,
          onInput: (val) => { draft.ovManualUrl = val; draft.ovVerified = null; },
        })),
        field(draft.ovFieldErrors, 'apiKey', t("API Key（可选）"), secretInput({
          value: draft.ovManualKey, placeholder: t("如服务不需要认证可留空"),
          onInput: (val) => { draft.ovManualKey = val; draft.ovVerified = null; },
        })),
        h('div', { class: 'form-grid-3' },
          field(draft.ovFieldErrors, 'account', t("Account（可选）"), textInput({
            value: draft.ovManualAccount, placeholder: t("默认留空"), mono: true,
            onInput: (val) => { draft.ovManualAccount = val; draft.ovVerified = null; },
          })),
          field(draft.ovFieldErrors, 'user', t("User（可选）"), textInput({
            value: draft.ovManualUser, placeholder: t("默认留空"), mono: true,
            onInput: (val) => { draft.ovManualUser = val; draft.ovVerified = null; },
          })),
          field(draft.ovFieldErrors, 'agent', t("Agent（可选）"), textInput({
            value: draft.ovManualAgent, placeholder: t("默认留空"), mono: true,
            onInput: (val) => { draft.ovManualAgent = val; draft.ovVerified = null; },
          }))));
    } else if (draft.ovMode === 'file') {
      modeInputs = h('div', { class: 'form-subcard' },
        field(draft.ovFieldErrors, 'configPath', t("配置文件路径"), textInput({
          value: draft.ovFilePath, placeholder: '~/.openviking/ovcli.conf', mono: true,
          onInput: (val) => { draft.ovFilePath = val; draft.ovVerified = null; },
        })));
    }

    const verified = draft.ovVerified;
    const identityBlock = verified && ((verified.identityChoices?.length ?? 0) > 1 || verified.hostedUserHint)
      ? h('div', { class: 'form-subcard' },
        h('div', { class: 'form-label' }, t("这个实例在 OpenViking 中的身份")),
        h('div', { class: 'setup-options', role: 'radiogroup' },
          verified.identityChoices.map((choice) => {
            let label = choice.mode;
            let hint = '';
            if (choice.mode === 'register') {
              label = t("为这个实例新建独立用户（{0}）", choice.derivedUser);
              hint = t("用管理员 Key 自动创建独立用户，管理员 Key 不会落盘保存。");
            } else if (choice.mode === 'shared') {
              label = t("共用 {0}（{1} 也在用）", choice.user || t("当前用户"), choice.sharedWith || '');
              hint = t("两个实例会共享同一份 OpenViking 记忆空间。");
            } else if (choice.mode === 'key') {
              label = t("直接以 {0} 运行", choice.user || t("当前 Key 身份"));
              hint = choice.admin
                ? (verified.hostedUserHint ? t("使用该管理员身份运行，和用这把 Key 的其他地方共用记忆。") : t("使用该管理员身份运行。"))
                : t("使用该 API Key 对应的用户身份。");
            }
            return h('button', {
              type: 'button', class: 'setup-option', role: 'radio', 'aria-checked': String(draft.identityMode === choice.mode),
              onclick: () => { draft.identityMode = choice.mode; draw(); },
            }, h('span', { class: 'setup-mark' }), h('span', { class: 'setup-option-text' }, h('b', {}, label), h('small', {}, hint)));
          })),
        // A hosted service makes users only in its console: how to give the
        // assistant one there, in place of creating it here.
        verified.hostedUserHint
          ? h('p', { class: 'muted' }, t("想让助手的记忆和你自己的分开：{0} OpenViking 托管服务不能在这里新建用户，请先在 ", HOSTED_OV[verified.hostedUserHint].name),
            hostedConsoleLink(verified.hostedUserHint),
            t(" → 用户管理 给助手新建一个用户，再选「OpenViking 托管服务」，填入它的 API Key 并测试连接。"))
          : null)
      : null;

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
          h('h2', {}, t("连接 OpenViking 记忆")),
          h('p', { class: 'muted' }, t("实例的长期记忆、会话归档和角色设定都会保存在 OpenViking 中。"))),
        h('button', {
          type: 'button', class: 'btn small', disabled: draft.ovChecking,
          onclick: async () => {
            draft.ovChecking = true; draw();
            try {
              const next = await client.newInstance.preflight({ refresh: true });
              if (alive) {
                preflight = next;
                draft.ovVerified = null;
                if (draft.ovMode === 'candidate') {
                  const firstReady = (next.ovCandidates ?? []).find((c) => c.usable) ?? next.ovCandidates?.[0];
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
    verified ? h('div', { class: 'banner ok form-ov-ok' }, t("已验证连接：{0}", verified.url)) : null,
    verified?.legacySoulWarning ? h('div', { class: 'banner warn' }, t("当前 OpenViking 版本为 {0}（低于 0.5.5），记忆抽取链路可能覆盖角色 soul，建议升级。", verified.version)) : null,
    identityBlock,
    isInsecureRemote() && (draft.ovMode === 'hosted' || draft.ovMode === 'manual')
      ? h('div', { class: 'setup-foot warn' }, t("这个页面不是 HTTPS，填写的密钥会明文经过网络。不放心的话改用 ssh 隧道或终端里的 ovsa setup。"))
      : null,
    draft.ovError ? h('div', { class: 'banner bad', role: 'alert' }, draft.ovError) : null,
    h('div', { class: 'setup-actions form-actions' },
      h('a', { class: 'btn', href: '#/status' }, t("取消")),
      h('span', { class: 'grow' }),
      !verified
        ? h('button', { type: 'submit', class: 'btn primary', disabled: draft.ovChecking }, draft.ovChecking ? t("正在测试连接…") : t("测试并继续"))
        : [
          h('button', { type: 'button', class: 'btn', disabled: draft.ovChecking, onclick: () => void verifyOv({ advance: false }) }, t("重新测试")),
          h('button', { type: 'submit', class: 'btn primary' }, t("下一步：机器人与运行时")),
        ]));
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

  function validateStep2() {
    const errors = {};
    const id = draft.id.trim();
    if (!id || !/^[a-z][a-z0-9-]{0,31}$/.test(id)) errors.id = t("只能用小写字母、数字和 -，以字母开头，最多 32 个字符。");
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

    const roleOptions = (preflight.roles ?? ['colleague', 'qa', 'keep']).map((key) => {
      const [title, desc] = ROLE_INFO[key] ?? [key, ''];
      return h('button', {
        type: 'button', class: 'setup-option', role: 'radio', 'aria-checked': String(draft.role === key),
        onclick: () => { draft.role = key; draw(); },
      }, h('span', { class: 'setup-mark' }), h('span', { class: 'setup-option-text' }, h('b', {}, title), h('small', {}, desc)));
    });

    const soulConflictBlock = draft.ovVerified?.soulExists && draft.identityMode !== 'register' && draft.role !== 'keep'
      ? h('div', { class: 'form-subcard' },
        h('div', { class: 'form-label' }, t("目标 OpenViking 路径已有 Soul 内容")),
        draft.ovVerified.soulExcerpt ? h('pre', { class: 'setup-text form-soul-excerpt' }, draft.ovVerified.soulExcerpt) : null,
        h('div', { class: 'seg-pill form-seg', role: 'radiogroup', 'aria-label': t("Soul 写入方式") },
          h('button', {
            type: 'button', class: draft.soulAction === 'keep' ? 'active' : '', role: 'radio', 'aria-checked': String(draft.soulAction === 'keep'),
            onclick: () => { draft.soulAction = 'keep'; draw(); },
          }, t("保留已有内容")),
          h('button', {
            type: 'button', class: draft.soulAction === 'replace' ? 'active' : '', role: 'radio', 'aria-checked': String(draft.soulAction === 'replace'),
            onclick: () => { draft.soulAction = 'replace'; draw(); },
          }, t("用所选角色覆盖"))))
      : null;

    const runtimeCards = h('div', { class: 'setup-options', role: 'radiogroup', 'aria-label': t("Agent 运行时") },
      runtimes.map((rt) => h('button', {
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
        h('small', {}, rt.note || (rt.available ? t("可用") : t("当前不可用")))),
      h('span', { class: `chip ${rt.available ? 'ok' : ''}` }, rt.available ? t("可用") : t("不可用")))));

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
        h('h2', {}, t("机器人基础信息")),
        h('p', { class: 'muted' }, t("设置这个实例的名称、标识、角色预设和工作目录。"))),
      h('div', { class: 'form-grid-2' },
        field(draft.step2FieldErrors, 'displayName', t("机器人名称"), textInput({
          value: draft.displayName, placeholder: 'Vika',
          onInput: (val) => { draft.displayName = val; },
        }), { hint: t("展示在管理台，新建飞书应用时也会默认使用该名称（最多 40 字）。") }),
        field(draft.step2FieldErrors, 'id', t("实例 ID"), textInput({
          value: draft.id, placeholder: preflight.suggestedId || 'primary', mono: true,
          onInput: (val) => {
            draft.id = val;
            if (!draft.workspaceEdited) draft.workspace = `${preflight.workspaceBase}/${val.trim() || preflight.suggestedId}`;
          },
        }), { hint: t("用于命令与目录名（小写字母、数字和 -，首实例默认 primary）。") })),
      field(draft.step2FieldErrors, 'workspace', t("工作目录"), textInput({
        value: draft.workspace, placeholder: `${preflight.workspaceBase}/${draft.id || 'primary'}`, mono: true,
        onInput: (val) => { draft.workspace = val; draft.workspaceEdited = true; },
      }), { hint: t("Agent 读写代码的默认工作区，不能直接设为用户主目录或 ~/.ov-superagent。") }),
      field(draft.step2FieldErrors, 'role', t("默认角色"), h('div', { class: 'setup-options', role: 'radiogroup' }, roleOptions)),
      soulConflictBlock),
    h('hr', { class: 'form-divider' }),
    h('div', { class: 'form-section' },
      h('div', { class: 'form-section-head-row' },
        h('div', { class: 'form-section-head' },
          h('h2', {}, t("Agent 运行时")),
          h('p', { class: 'muted' }, t("选择驱动这个实例的本地 Coding Agent 运行时。"))),
        h('button', {
          type: 'button', class: 'btn small', disabled: draft.refreshingRuntimes,
          onclick: async () => {
            draft.refreshingRuntimes = true; draw();
            try {
              const next = await client.newInstance.preflight({ refresh: true });
              if (alive) {
                preflight = next;
                if (!next.runtimes.some((r) => r.id === draft.runtimeId && r.available)) {
                  draft.runtimeId = next.runtimes.find((r) => r.available)?.id ?? draft.runtimeId;
                }
              }
            } catch {}
            draft.refreshingRuntimes = false;
            if (alive) draw();
          },
        }, draft.refreshingRuntimes ? t("检测中…") : t("重新检测"))),
      !anyAvailable ? h('div', { class: 'banner warn' }, t("当前未检测到可用运行时，请先在终端登录 Codex、Claude Code 或其他受支持运行时后再点“重新检测”。")) : null,
      runtimeCards,
      draft.step2FieldErrors.runtimeId ? h('div', { class: 'form-error', role: 'alert' }, instErr(draft.step2FieldErrors.runtimeId)) : null,
      dshBlock),
    draft.step2Error ? h('div', { class: 'banner bad', role: 'alert' }, draft.step2Error) : null,
    h('div', { class: 'setup-actions form-actions' },
      h('button', { type: 'button', class: 'btn', onclick: () => { step = 1; draw(); } }, t("← 上一步")),
      h('span', { class: 'grow' }),
      h('button', { type: 'submit', class: 'btn primary', disabled: !anyAvailable }, t("下一步：选择主渠道"))));
  }

  // ---- Step 3: Primary channel (embeds shared channel-form.js)

  function renderStep3Summary() {
    const rt = (preflight.runtimes ?? []).find((item) => item.id === draft.runtimeId);
    const [roleLabel] = ROLE_INFO[draft.role] ?? [draft.role];
    return h('section', { class: 'panel form-summary-strip' },
      h('div', { class: 'form-summary-item' }, h('small', {}, t("实例")), h('b', {}, `${draft.displayName.trim()} (${draft.id.trim()})`)),
      h('div', { class: 'form-summary-item' }, h('small', {}, 'OpenViking'), h('b', { class: 'mono' }, draft.ovVerified?.url || '—')),
      h('div', { class: 'form-summary-item' }, h('small', {}, t("运行时")), h('b', {}, rt?.label || draft.runtimeId)),
      h('div', { class: 'form-summary-item' }, h('small', {}, t("角色")), h('b', {}, roleLabel)));
  }

  function renderStep3() {
    activeChannelForm?.destroy?.();
    const summarySlot = h('div', {}, renderStep3Summary());

    const catalogForCreate = {
      channels: preflight.channels ?? [],
      privacyConsent: preflight.privacyConsent,
      // What the consent starts with depends on the role chosen in step 2.
      role: draft.role,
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
        : channelType === 'lark'
          ? t("开始扫码授权并创建实例")
          : t("验证绑定并创建实例")),
      onStart: async ({ channelType, payload }) => {
        const flow = await client.newInstance.startFlow({
          revision: preflight.revision,
          id: draft.id.trim(),
          displayName: draft.displayName.trim(),
          workspace: draft.workspace.trim(),
          role: draft.role === 'keep' ? null : draft.role,
          soulAction: draft.soulAction,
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
          h('div', { class: `form-settle-row ${startStep[1]}` }, badge(startStep[1]), h('span', {}, startStep[0]))),
        result.firstMessageHint
          ? h('div', { class: 'banner warn form-done-tip' }, t("最后一步：请用手机微信给该机器人发送一条消息，以建立会话连接。"))
          : null,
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
