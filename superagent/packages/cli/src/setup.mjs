// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { capabilities } from '../../daemon/src/capabilities.mjs';

import { expandHome as platformExpandHome, homeDir as platformHomeDir } from '../../daemon/src/platform/index.mjs';

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { loginWeixin } from '../../daemon/src/weixin/auth.mjs';
import { WeixinState } from '../../daemon/src/weixin/state.mjs';
import { bundledLarkCli } from '../../daemon/src/lark-cli-bin.mjs';
import { managedPiBin } from '../../daemon/src/pi-runtime.mjs';
import { LEGACY_OV_SOUL_URI, OV_SOUL_URI, rolePresetText } from '../../daemon/src/conversation-policy.mjs';
import { LarkCli } from './lark-cli.mjs';
import { instancePinyin } from './instance-pinyin.mjs';
import {
  COMMENT_EVENT, LarkCredentialsError, LarkPolicyError, LarkRegistrationError, MEETING_EVENTS, MESSAGE_EVENT, awaitsApproval, grantedUserScopes, inspectApp, lackCount,
  lacksAny, missingConfig, missingScopes, permissionsUrl, readApp, saveAsked, scanApp, tenantToken, withoutAsked,
} from './lark-app.mjs';
import {
  ROLE_PRESETS, WEB_PORT, allocatePort, availableInstanceOvConfig, dataLeftBehind, detectionEnv, instanceIdProblem, readManifest, suggestInstance, validateManifest, superagentCommand,
  superagentHome, withChangedInstance, withDefaultTempDir, withInstance, writeManifest,
} from './manifest.mjs';
import { readOVConfig } from '../../daemon/src/ov-connection.mjs';
import { OVRegistrationError, OVRegistrations, detectOpenViking, instanceOvConfig, ovMemoryPage, requestNamesUser, writeInstanceOvConfig } from './ov.mjs';
import { configureOpenViking, knownInstances, prepareInstanceOpenViking, readOVSoul, saveOVConnection, takenIdentities, writeOVSoul } from './ov-setup.mjs';
import { askOVSwitch, ovSwitchCost, saveOVSwitch } from './ov-switch.mjs';
import { RUNTIME_LABELS, detectDsh, foundRuntimes, searchRuntimes, which } from './runtimes.mjs';
import { belowMinimum, planRuntimeUpdate, runRuntimeUpdate } from './runtime-update.mjs';
import {
  collectDshModelDraft, dshSettingsDocument, validateDshModelDraft, writeDshModelDraft,
} from './dsh-model-wizard.mjs';
import { resolveRuntimeModelTarget } from '../../daemon/src/runtime-catalog.mjs';
import { WORKER_RUNTIMES } from '../../daemon/src/worker-executor.mjs';
import { ListenFile, parseListenConfig, updateListenFile } from '../../daemon/src/listen-config.mjs';
import { onboardingApplies, writeOnboardingSeed } from '../../daemon/src/onboarding.mjs';
import { ownSoulUri, seededSoul, soulRole, withNamePlaceholder } from './soul.mjs';
import {
  DSH_HOME_SHARED, defaultDshSkillRoots, dshHomePath, dshSkillDirectories, dshSkillRootChoices,
} from '../../daemon/src/dsh-config.mjs';
import { showPage, showScan, showWait } from './qr.mjs';
import { restartCommand, startCommand } from './control.mjs';
import { removeInstance } from './remove-instance.mjs';
import { autostartCommand, autostartDeclined, autostartEnabled } from './autostart.mjs';
import { openingBanner } from './banner.mjs';
import { SYMBOLS, box, padEnd, width, wrapText } from './ui.mjs';
import { LANGUAGES, language, languageChoice, list, saveLanguage, setLanguage, t, tags } from './i18n.mjs';
import { releaseInfo } from './version.mjs';
import { EmailCancelled, askEmail, emailAccountPath, emailInstanceId, mailboxesOf, writeEmailAccount } from './email.mjs';
import { GoBack, KEY_TAIL } from './prompt.mjs';
import { IM_LABELS, connectorsOf, imLabel, imList, imNames, instanceName, primaryMeaning } from './instances.mjs';
import { connectTelegram } from './telegram.mjs';
import { connectQQ } from './qq.mjs';
import { connectSlack } from './slack.mjs';
import { connectOneBot, groupDefault, policyPath } from './onebot.mjs';
import { connectDingTalk } from './dingtalk.mjs';
import { askConsent, consentAnswer, consentLater, consentOutdated, consentShown, withoutMessages } from './privacy-consent.mjs';

// `ovsa setup`: add, change or remove an instance. A new instance is asked only
// what cannot be found out or decided for it: which OpenViking keeps its
// memory, which IM to talk to it on, and the agreement to what it reads there.
// Everything else starts at a default, and is altered by changing the instance:
// a list of every setting with its current value, where the owner opens the
// ones to change and saves. Then the IM is connected (only a newly chosen one),
// the manifest is written and the instance (re)started. A new instance's OV
// config is prepared and checked before that, and removed on cancellation until
// its manifest is saved. It is also the one place that connects an IM;
// `ovsa login` only renews.

const PERMISSIONS = new URL('../../../permission.json', import.meta.url);
const { LISTEN_JUDGE_APIS, LISTEN_JUDGE_KEY_ENV, listenJudgeUrlProblem, loadSecretsFile } = createRequire(import.meta.url)('../../../deployment-config.cjs');

// A home directory may contain spaces; a command shown for copy/paste must
// quote its path. superagentCommand returns the bare name when bin is on PATH.
function displayCommand(env) {
  const command = superagentCommand(env);
  return /\s/.test(command) ? `"${command}"` : command;
}

function resolveLarkCli(env) {
  const bundled = bundledLarkCli({ env });
  return bundled === 'lark-cli' ? which('lark-cli', env) : bundled;
}

export function expandHome(value, homeDir = os.homedir()) { return platformExpandHome(value, homeDir); }

function shortenHome(value, homeDir) {
  return value.startsWith(`${homeDir}${path.sep}`) ? path.join('~', path.relative(homeDir, value)) : value;
}

// The user scopes that reach the owner's own chats and mail. Once the owner has
// granted them to an app, Feishu/Lark keeps them for it: taking them off the
// app later stops history reads but not search.
const ofChatsAndMail = (scope) => scope === 'search:message' || /^(im|mail):/.test(scope);

// What the app and the owner's login ask for, and no more than the owner agreed
// to: `bot` (larkMessageAccess) asks for no user scopes at all, and
// `capabilities` (privacyConsent) without ownerMessages for none of their chats
// and mail. Both search as the bot instead, which covers only the chats the bot
// has joined.
export function larkScopes(access = 'owner', capabilities = null) {
  const { scopes } = JSON.parse(fs.readFileSync(PERMISSIONS, 'utf8'));
  if (access !== 'bot' && (capabilities?.includes('ownerMessages') ?? true)) return { tenant: scopes.tenant, user: scopes.user };
  return {
    tenant: [...scopes.tenant, 'search:message'],
    user: access === 'bot' ? [] : scopes.user.filter((scope) => !ofChatsAndMail(scope)),
  };
}

// The same for an instance, by what its owner agreed to.
export const instanceScopes = (agent) => larkScopes(agent.larkMessageAccess, agent.privacyConsent?.capabilities);

const imChoices = () => [
  { label: IM_LABELS.lark, value: 'lark', hint: larkAccountNote() },
  { label: IM_LABELS.weixin, value: 'weixin' },
  { label: IM_LABELS.email, value: 'email',
    hint: t('IMAP/SMTP；新邮件提醒和回信确认发到主渠道', 'IMAP/SMTP; new-mail alerts and reply approvals go to the primary channel') },
  { label: 'Telegram', value: 'telegram',
    hint: t('官方 Bot API；需要 @BotFather 创建 Bot 和 token', 'official Bot API; needs a bot and its token from @BotFather') },
  { label: 'Slack', value: 'slack',
    hint: t('工作区里的 Slack App（新建或用已有的，Socket Mode）；需要粘贴两个 token', 'a new or existing app in your Slack workspace (Socket Mode); paste two tokens') },
  { label: 'QQ', value: 'qq',
    hint: t('腾讯官方机器人；需要 AppID / AppSecret 和本人私聊验证码', 'official Tencent bot; needs AppID / AppSecret and a private-chat verification code') },
  { label: IM_LABELS.onebot, value: 'onebot',
    hint: t('用 NapCat、LLOneBot 或 Lagrange 登录的普通 QQ 号；需要 WebSocket 地址、access token 和私聊口令', 'an ordinary QQ account logged in to NapCat, LLOneBot or Lagrange; needs the WebSocket address, an access token and a code in a private message') },
  { label: IM_LABELS.dingtalk, value: 'dingtalk',
    hint: t('Stream 群机器人，需要另选一个主渠道', 'Stream group bot; pick an owner-capable primary IM as well') },
].filter(choice => capabilities.connectors[choice.value] !== false);

// The IMs a new instance can start on. One is all it takes to talk to it; the
// others are added by changing the instance, as are email and DingTalk, which
// need another IM beside them.
const firstImChoices = () => [
  { label: IM_LABELS.lark, value: 'lark', hint: t('浏览器确认', 'browser confirmation') },
  { label: IM_LABELS.weixin, value: 'weixin', hint: t('手机扫码', 'scan with your phone') },
  { label: 'Slack', value: 'slack', hint: t('两个 token', 'two tokens') },
  { label: 'Telegram', value: 'telegram', hint: '@BotFather token' },
  { label: 'QQ', value: 'qq', hint: 'AppID / AppSecret' },
  { label: IM_LABELS.onebot, value: 'onebot', hint: 'NapCat / LLOneBot / Lagrange' },
].filter(choice => capabilities.connectors[choice.value] !== false);

// Where another Feishu/Lark app comes from, for an instance that exists: the
// page creates an app or picks one the owner owns or administers. Someone who
// is neither, or in a test tenant, types in the App ID and App Secret, and
// completes the app's settings in the developer console.
const larkSources = () => [
  { value: 'select', label: t('新建或选一个机器人', 'Create or pick a bot'),
    hint: t('自动配置权限和事件', 'sets up permissions and events') },
  { value: 'manual', label: t('填 App ID 和 App Secret', 'Enter an App ID and App Secret'),
    hint: t('非管理员可用，需在开放平台补齐配置', 'for non-admins, finish setup in the developer console') },
];

const larkAccessShown = (access) => (access === 'bot' ? t('仅机器人权限', 'bot only') : null);

// How the instance gets its Feishu/Lark app: `keep` the one it has, or one
// of larkSources. None without Feishu.
function larkSource(state, current) {
  if (!state.connectors.includes('lark')) return null;
  if (state.larkApp) return state.larkApp.source;
  return current && connectorsOf(current).includes('lark') ? 'keep' : 'select';
}

// The app as the settings list and the summaries show it; `needs` is what
// the current app lacks of this release (larkNeeds), when it lacks anything.
function larkAppShown(state, current, needs = null) {
  const access = larkAccessShown(state.larkApp?.access);
  return access ? t(`${larkAppSource(state, current, needs)}（${access}）`, `${larkAppSource(state, current, needs)} (${access})`)
    : larkAppSource(state, current, needs);
}

function larkAppSource(state, current, needs) {
  const source = larkSource(state, current);
  if (source === 'manual' && state.larkApp?.app) return t(`应用 ${state.larkApp.app.appId}`, `the app ${state.larkApp.app.appId}`);
  if (source === 'keep' && state.larkRepair) {
    return t(`现在的应用，保存时补齐缺的 ${needs.count} 项`, `the current app; saving adds the ${needs.count} missing`);
  }
  if (source === 'keep') return needs ? t(`现在的应用（缺 ${needs.count} 项：${needsShown(needs)}）`, `the current app (${needs.count} missing: ${needsShown(needs)})`) : t('现在的应用', 'the current app');
  return larkSources().find(({ value }) => value === source)?.label ?? t('没有接', 'none');
}

// What larkNeeds found missing, in a few words.
function needsShown({ missing, login }) {
  const scopes = missing.scopes.tenant.length + missing.scopes.user.length;
  return list([
    ...(scopes ? [t(`${scopes} 个权限`, `${scopes} ${scopes === 1 ? 'permission' : 'permissions'}`)] : []),
    ...(missing.events?.includes(MESSAGE_EVENT) ? [t('接收消息事件', 'the message event')] : []),
    ...(missing.events?.includes(COMMENT_EVENT) ? [t('文档评论事件', 'the document comment event')] : []),
    ...(missing.events?.some((event) => MEETING_EVENTS.includes(event)) ? [t('会议事件', 'the meeting events')] : []),
    ...(missing.events?.some((event) => ![MESSAGE_EVENT, COMMENT_EVENT, ...MEETING_EVENTS].includes(event))
      ? [t('撤回和表情回复事件', 'the recall and reaction events')] : []),
    ...(missing.callbacks.length ? [t('卡片回调', 'the card callback')] : []),
    ...(login.length ? [t('你的授权', 'your authorization')] : []),
  ]);
}

// An app made elsewhere may already be someone's receiver. Picking one changes
// it, on the platform's confirm page: the page adds what it lacks and
// publishes, withdrawing a version under review first (seen in the page's own
// code), and an app with a webhook keeps it.
function existingAppNotes(source) {
  return [
    ...(source === 'select' ? [t('选已有的应用时，飞书会补上缺的权限和事件，再发布一个新版本；正在审核的版本会先撤回',
      'For an app that exists, Feishu/Lark adds the permissions and events it lacks and publishes a new version; one under review is withdrawn first')] : []),
    t('这个应用不能同时被别的程序收消息，否则每条消息只会到其中一处', 'No other program may receive with the same app: each message would reach only one of them'),
    t('它要用长连接收消息，用 webhook 的先在开放平台「事件与回调」改成长连接',
      'It has to receive over the long connection: switch one on a webhook under Events & Callbacks in the developer console first'),
  ];
}

// OpenViking SuperAgent receives over the long connection only. No API tells how an app's
// events arrive; its callbacks on a webhook say it has one.
const webhookRefusal = () => t(
  '这个机器人用 webhook 收消息，接不了。在开放平台「事件与回调」把事件和回调都改成长连接再来，或者换一个机器人',
  'This bot receives over a webhook and cannot be connected. Switch its events and callbacks to the long connection under Events & Callbacks in the developer console, or pick another bot',
);

// Feishu signed in with a Doubao account makes and publishes an app, but the
// platform never gives the app a token (LarkPolicyError): it cannot run a
// bot. Said where Feishu is first offered, and again when it happens.
// Registering with a phone number makes an organization (Feishu's help
// center: 注册即视为你创建了一个企业), so that is what the owner is told.
const larkAccounts = () => t('手机号注册的飞书账号或公司的飞书账号', 'a Feishu/Lark account registered with a phone number, or a company one');

const larkAccountNote = () => t(`${larkAccounts()}，用豆包账号登录的飞书不行`,
  `${larkAccounts()}; Feishu signed in with a Doubao account will not do`);

// Why the platform gives the app no token, and what to do instead. `made`:
// the page has just made the app, which stays there unusable; `typed`: the
// App ID was typed in, so another app is what to try.
const policyRefusal = (appId, error, { made = false, typed = false } = {}) => t(
  `这个飞书账号不能运行机器人（${error.message}），用豆包账号登录的飞书就是这样。${typed
    ? `换一个${larkAccounts()}下的应用，或者先用微信等其他渠道` : `换${larkAccounts()}再来，或者先用微信等其他渠道`}${made ? `。刚建的应用 ${appId} 用不了，可以在开放平台删掉` : ''}`,
  `This Feishu/Lark account cannot run bots (${error.message}), as with Feishu signed in with a Doubao account. ${typed
    ? `Use an app of ${larkAccounts()}, or another IM such as WeChat` : `Come back with ${larkAccounts()}, or use another IM such as WeChat`}${made ? `. The app just made, ${appId}, cannot be used; you may delete it in the developer console` : ''}`,
);

const ims = (state) => state.connectors.filter((connector) => connector !== 'email');
const primaryIms = (state) => ims(state).filter((connector) => connector !== 'dingtalk');

// What an instance's Feishu/Lark set-up needs, said as what to do: the app
// lacks scopes, events or callbacks (its owner or an administrator adds them on
// a page), or only the owner's login is short of what the app has.
function larkNeedsHint(needs) {
  return lacksAny(needs.missing) ? t('飞书应用缺权限，进去补齐', 'the Feishu/Lark app lacks permissions; open to complete it')
    : t('飞书需重新授权', 'Feishu/Lark needs authorizing again');
}

// Which instance to change, or a new one. An instance whose Feishu/Lark app
// lacks what this release needs says so, apart from its IMs; its 飞书应用
// setting completes it. `lacking` (a promise, checkLarkApps) asks Feishu/Lark,
// so the menu does not wait for it.
async function chooseTarget(prompter, manifest, lacking) {
  const agents = manifest?.agents ?? [];
  if (agents.length === 0) return null;
  const choices = (found = []) => {
    const needsOf = (agent) => found.find((needs) => needs.agent.id === agent.id);
    return [
      { label: t('新建一个实例', 'Add an instance'), value: null },
      ...agents.map((agent) => ({
        label: t(`修改 ${instanceName(agent)}`, `Change ${instanceName(agent)}`),
        hint: `${tags(imNames(connectorsOf(agent), agent.emailAccounts?.length))}${needsOf(agent) ? `  ${SYMBOLS.warn} ${larkNeedsHint(needsOf(agent))}` : ''}`,
        value: agent,
      })),
      { label: t('删除一个实例', 'Remove an instance'), value: 'remove' },
    ];
  };
  return prompter.select(t('要做什么', 'What to do'), choices(), { back: false, later: lacking.then(choices) });
}

// Back to the first question, 要做什么: setup starts over from there.
class StartOver extends Error {}

// ← where a menu has a way out: the menu's answer instead of going back.
async function orElse(ask, menu, value) {
  try {
    return await ask();
  } catch (error) {
    if (menu && error instanceof GoBack) return value;
    throw error;
  }
}

// What was started earlier and is needed now: nothing shows when it is there
// already, and a spinner when it still takes a moment.
async function ready(prompter, promise, text, patienceMs = 250) {
  let timer;
  const soon = await Promise.race([
    promise.then((value) => ({ value })),
    new Promise((resolve) => { timer = setTimeout(resolve, patienceMs, null); }),
  ]).finally(() => clearTimeout(timer));
  if (soon) return soon.value;
  const spinning = prompter.spin(text);
  return promise.finally(() => spinning.stop());
}

// The runtime an instance runs on as its manifest says it, until this machine
// has been searched for it (`searched`).
function savedRuntime(agent) {
  const { runtime: id } = resolveRuntimeModelTarget(agent.model);
  return { id, label: RUNTIME_LABELS[id] ?? id, model: agent.model, available: true, kept: true, searched: false };
}

// How long setup waits at its end for an agent that is still being updated,
// before it starts the instance on the one that is there.
const UPDATE_WAIT_MS = 60_000;

// What an update came to (runRuntimeUpdate), or null when it was not waited for
// any longer: s was pressed, or `waitMs` went by. It then goes on by itself.
async function updateResult(prompter, updating, { label, stopLabel, waitMs = null }) {
  const wait = showWait(prompter, { label, stopKey: 's', stopLabel });
  let timer = null;
  const enough = new Promise((resolve) => {
    wait.pressed.then((pressed) => { if (pressed) resolve(null); });
    if (waitMs) timer = setTimeout(resolve, waitMs, null);
  });
  return Promise.race([updating, enough]).finally(() => { clearTimeout(timer); wait.stop(); });
}

// A runtime that is no longer detected stays selectable as it is.
function keptRuntime(current, runtimes) {
  if (!current || runtimes.some((runtime) => runtime.available && runtime.model === current.model)) return null;
  const id = resolveRuntimeModelTarget(current.model).runtime;
  const detected = runtimes.find(runtime => runtime.id === id);
  return {
    ...detected,
    id,
    label: t(`保持现在的（${current.model}）`, `Keep the current one (${current.model})`),
    model: current.model,
    available: detected?.available ?? true,
    note: detected?.note ?? '',
    kept: true,
  };
}

// The runtime of an instance being changed, among the ones found here.
const runtimeOf = (current, runtimes) => keptRuntime(current, runtimes)
  ?? runtimes.find((runtime) => runtime.available && runtime.model === current.model);

// The name its runtime goes by, null before one is found.
const runtimeName = ({ runtime }) => (runtime ? RUNTIME_LABELS[runtime.id] ?? runtime.label : null);

// `Codex · gpt-6.3`: the runtime, and the model when the instance names one.
function runtimeShown({ runtime, dshModel }) {
  const model = runtime.kept ? String(runtime.model).split(':').slice(1).join(':') : '';
  return `${runtimeName({ runtime })}${model ? ` · ${model}` : ''}${dshModel ? t('（保存时加 model route）', ' (adds a model route on save)') : ''}`;
}

// The answers being put together: defaults for a new instance, which gets its
// name once its OpenViking is known, or the instance's own values when changing
// one. Mailboxes change only at the end.
function initialState({ current, runtime }) {
  const connectors = current ? [...connectorsOf(current)] : ['lark'];
  const listen = current ? savedListenLevel(current) : null;
  return {
    id: current?.id ?? null,
    dataDir: current?.dataDir ?? null,
    displayName: current?.displayName ?? null,
    // The shipped role to replace the soul in OpenViking with on save, or null
    // to leave the soul as it is.
    role: null,
    // A new instance's, once its OpenViking is known (settleOV): the role it
    // has there, where its soul is kept, and the text to write there, if any.
    persona: ROLE_PRESETS[0],
    soulUri: null,
    soulText: null,
    memoryPage: null,
    workspace: current?.workspace ?? null,
    runtime,
    connectors,
    externalConnectors: current?.externalConnectors ?? [],
    channel: current?.channel ?? connectors[0],
    ovConfig: current?.ovConfig,
    // A DSH route this run adds, kept in memory until the instance is saved;
    // the route the instance's own home reports, and the home it was read from.
    dshModel: null,
    dshHomeRoute: null,
    dshProbedHome: null,
    dshHomeMode: current?.dshHomeMode === DSH_HOME_SHARED ? DSH_HOME_SHARED : 'isolated',
    dshSkillRoots: [...(current?.dshSkillRoots ?? defaultDshSkillRoots(current?.dshHomeMode))],
    switches: Object.fromEntries(Object.keys(SWITCH_DEFAULTS).map((key) => [key, current?.[key] ?? SWITCH_DEFAULTS[key]])),
    // The default listen level, listen.json's "*". A new instance's follows
    // its role (newListenLevel); `listenWas` is what an existing one had.
    listen: listen ?? newListenLevel(ROLE_PRESETS[0]),
    listenWas: listen,
    // The saved API or runtime judge and a key, if any, this run
    // saves to secrets.env with the instance ({ name, value }).
    judge: savedJudge(current),
    judgeKey: null,
    // Another Feishu/Lark app chosen for it: { source, app, access, consent }.
    larkApp: null,
    // What the owner answered for the app it has (privacy-consent.mjs), and who
    // they are, which only the manifest knows when they have not agreed.
    larkKept: { access: current?.larkMessageAccess ?? 'owner', consent: current?.privacyConsent ?? null },
    larkOwnerOpenId: current?.larkOwnerOpenId ?? null,
    mail: { kept: current ? mailboxesOf(current) : [], added: [], updated: new Map(), removed: [] },
  };
}

const mailboxList = (state) => [...state.mail.kept, ...state.mail.added];
const addressOf = (mailbox) => mailbox.account?.address ?? mailbox.address ?? mailbox.id;

// What the mailbox changes come to, for the manifest, the files and the summary.
function mailPlan(state) {
  return {
    list: mailboxList(state).map(({ id, config }) => ({ id, config })),
    write: [...state.mail.added, ...state.mail.updated.values()].map(({ config, account }) => ({ config, account })),
    removed: state.mail.removed,
    added: state.mail.added.map(addressOf),
    updated: [...state.mail.updated.values()].map(addressOf),
  };
}

function larkDisplayName(value) {
  const name = typeof value === 'string' ? value.trim() : '';
  return name.length <= 40 && !/\p{Cc}/u.test(name) ? name : '';
}

function newInstancePaths(id, env, homeDir) {
  return { id, dataDir: path.join(superagentHome(env), 'data', id), workspace: path.join(homeDir, 'superagent-workspace', id) };
}

function newLarkInstance({ name, fallback, agents, taken, profiles, pendingOV, env, homeDir }) {
  const slug = instancePinyin(name.normalize('NFKC')).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  const base = !slug ? fallback : /^[a-z]/.test(slug) ? slug : `bot-${slug}`;
  const used = new Set([...taken, ...agents.map((agent) => agent.displayName ?? agent.id)].map((value) => value.toLowerCase()));
  const logins = new Set([...profiles.map(({ name }) => name), ...agents.map(({ profile }) => profile)]
    .filter(Boolean).map((value) => value.toLowerCase()));
  const reserved = new Set(agents.flatMap(({ dataDir, workspace, ovConfig }) => [dataDir, workspace, ovConfig])
    .filter(Boolean).map((file) => path.resolve(file).toLowerCase()));
  for (let index = 1; index <= 10000; index += 1) {
    const suffix = index === 1 ? '' : `-${index}`;
    const id = base.slice(0, 32 - suffix.length).replace(/-+$/, '') + suffix;
    if (instanceIdProblem(id, { agents }) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(id)
      || used.has(id) || logins.has(`superagent-${id}`)) continue;
    const paths = newInstancePaths(id, env, homeDir);
    const target = path.join(superagentHome(env), 'ov', `${id}.json`);
    if ([paths.dataDir, paths.workspace, target].some((file) => reserved.has(file.toLowerCase())
      || (!pendingOV.has(file) && fs.lstatSync(file, { throwIfNoEntry: false })))) continue;
    return { paths, target };
  }
  throw new Error(t('找不到可用的实例标识，换个机器人名字再试', 'No free instance ID. Try another bot name.'));
}

async function askName({ prompter, current }, state) {
  const hasLark = current && connectorsOf(current).includes('lark');
  state.displayName = await prompter.text(hasLark
    ? t('机器人名字（已经建好的飞书应用名不会跟着改）', 'Bot name (the Feishu/Lark app made before keeps its name)')
    : t('机器人名字（新建的飞书应用也叫这个，@它时用这个名字）', 'Bot name (a new Feishu/Lark app is named so too, to @mention it by)'), {
    label: t('机器人名字', 'Bot name'),
    initial: state.displayName,
    validate: (value) => (value.length > 40 ? t('最多 40 个字符', 'At most 40 characters') : null),
  });
}

async function askWorkspace({ prompter, env, homeDir }, state) {
  state.workspace = path.resolve(expandHome(await prompter.text(t('工作目录（agent 在这里读写文件）', 'Workspace (where the agent reads and writes files)'), {
    label: t('工作目录', 'Workspace'),
    initial: shortenHome(state.workspace, homeDir),
    validate: (value) => {
      const resolved = path.resolve(expandHome(value, homeDir));
      if (resolved === homeDir) return t('不要直接用 home 目录，换一个子目录', 'Not the home directory itself; use a folder inside it');
      if (resolved.startsWith(`${superagentHome(env)}${path.sep}`)) return t('不能放在 ~/.ov-superagent 里', 'Not inside ~/.ov-superagent');
      return null;
    },
  }), homeDir));
}

// What each shipped role is for, as setup offers it.
const ROLE_CHOICES = () => ({
  colleague: {
    label: t('AI 同事', 'AI colleague'),
    hint: t('在工作群答疑、跟进，协同处理任务', 'answers questions and follows up on team tasks'),
  },
  qa: {
    label: t('答疑助手', 'Q&A assistant'),
    hint: t('查证后回答群里的相关问题', 'checks sources before answering relevant group questions'),
  },
});

function roleShown(state) {
  if (!state.role) return t('保持现在的 soul', 'Keep the current soul');
  return ROLE_CHOICES()[state.role].label;
}

// The role is the soul in OpenViking: a shipped role seeds it on save, or it
// is left as it is.
async function askRole(ctx, state) {
  const { prompter } = ctx;
  const read = readsOwnerChats(state);
  const choices = ROLE_CHOICES();
  const options = [
    ...ROLE_PRESETS.map((name) => ({ ...choices[name], value: name })),
    { label: t('保留当前 soul', 'Keep current soul'), value: 'keep' },
  ];
  const at = state.role ? ROLE_PRESETS.indexOf(state.role) : options.length - 1;
  const choice = await prompter.select(t('它的角色', 'Its role'), options, { initial: at, label: t('角色', 'Role') });
  state.role = choice === 'keep' ? null : choice;
  if (read && !readsOwnerChats(state)) {
    note(ctx, t('答疑助手查聊天只用机器人自己的身份，隐私授权里不再包含聊天和邮箱', 'A Q&A assistant looks things up in chats only as the bot, so Privacy consent no longer covers your chats and mail'));
  }
}

// The role it is about to have: chosen here, or else what its soul gives it;
// null for a soul of the owner's own, and for one that cannot be read.
async function roleOf({ prompter, soul, current }, state) {
  if (state.role || !current) return state.role;
  const read = async () => soulRole(await soul.read({ configPath: state.ovConfig, uri: current.soulUri ?? LEGACY_OV_SOUL_URI }));
  return ready(prompter, read().catch(() => null), t('读取它的角色', 'Reading its role'));
}

// The first lines of a soul, to show before asking to replace it.
function soulExcerpt(text, { lines = 12, chars = 800 } = {}) {
  const all = text.trim().split('\n');
  let shown = all.slice(0, lines).join('\n');
  if (shown.length > chars) shown = `${shown.slice(0, chars)}…`;
  else if (all.length > lines) shown += '\n…';
  return shown.split('\n').map((line) => `    ${line}`).join('\n');
}

// The role chosen while changing an instance becomes the soul of its OV user.
// A soul with text is shown and replaced only when the owner says so. Nothing
// here stops a save.
async function seedSoul(ctx, { role, configPath, uri }) {
  const { prompter, soul } = ctx;
  if (!role) return false;
  const label = ROLE_CHOICES()[role].label;
  let text;
  try {
    text = await soul.read({ configPath, uri });
  } catch (error) {
    prompter.warn(t(`读不到 soul（${uri}），没有改它：${error.message}`,
      `Could not read the soul (${uri}), so it is left unchanged: ${error.message}`));
    return false;
  }
  if (text.trim()) {
    prompter.info(t(`soul（${uri}）已经有内容：\n${soulExcerpt(text)}`,
      `The soul (${uri}) already has text:\n${soulExcerpt(text)}`));
    const choice = await prompter.select(t(`换成「${label}」吗？`, `Replace it with ${label}?`), [
      { label: t('保持不变', 'Leave it unchanged'), value: 'keep' },
      { label: t(`换成「${label}」`, `Replace it with ${label}`), value: 'replace' },
    ], { initial: 0, label: 'Soul', back: false });
    if (choice !== 'replace') {
      prompter.info(t('soul 保持不变', 'The soul is left unchanged'));
      return false;
    }
  }
  try {
    await step(prompter, t(`把「${label}」写入 soul`, `Writing ${label} into the soul`),
      () => soul.write({ configPath, uri, content: rolePresetText(role) }), () => t(`角色已写入 ${uri}`, `The role is in ${uri}`));
    return true;
  } catch (error) {
    prompter.warn(t(`没能写入 soul：${error.message}；之后再运行 setup 选角色`,
      `Could not write the soul: ${error.message}; run setup again and choose the role later`));
    return false;
  }
}

// The agents on this machine: the ones that can run first, then the others with
// why they cannot, which are not to be chosen.
async function askRuntime(ctx, state) {
  const { prompter, current } = ctx;
  const runtimes = await ctx.runtimes();
  const kept = keptRuntime(current, runtimes);
  const previousRuntime = state.runtime;
  const usable = runtimes.filter(({ available }) => available);
  const broken = runtimes.filter(({ available, builtIn, bin }) => !available && (builtIn || bin));
  const absent = runtimes.filter((runtime) => !usable.includes(runtime) && !broken.includes(runtime)).map(({ label }) => label);
  const choices = [...(kept ? [kept] : []), ...usable, ...broken];
  state.runtime = await prompter.select(t('Agent 运行时', 'Agent runtime'), choices.map((runtime) => ({
    label: runtime.label, value: runtime, disabled: broken.includes(runtime),
    hint: runtime.builtIn ? tags([t('内置', 'built in'), runtime.note].filter(Boolean)) : runtime.note,
  })), { initial: Math.max(0, choices.findIndex((runtime) => !broken.includes(runtime) && runtime.model === state.runtime?.model)),
    footer: absent.length ? t(`这台机器上没有 ${list(absent)}，装好并登录后会列在这里`, `Not on this machine: ${list(absent)}. Once installed and logged in they are listed here`) : '' });
  if (await askDshConfig(ctx, state) === false) { state.runtime = previousRuntime; return; }
  // DSH cannot serve a turn without a route: guide the operator into adding one
  // instead of saving an instance whose runtime has nothing to run.
  await ensureDshModel(ctx, state);
}

async function askDshConfig({ prompter, homeDir }, state) {
  if (state.runtime?.id !== 'dsh') return;
  const before = state.dshHomeMode;
  // New setup always owns an independent SDK profile. Existing shared
  // manifests remain readable until the operator edits this setting.
  const mode = 'isolated';
  if (before === DSH_HOME_SHARED && !await prompter.confirm(t(
    '迁移到实例独立 DSH 配置？不会复制共享凭据，需要验证独立目录的模型。取消则保持现有配置。',
    'Migrate to independent DSH configuration? Shared credentials are not copied; the independent model must be validated. Cancel keeps current settings.'), false)) return false;
  if (mode !== before) {
    state.dshHomeMode = mode;
    state.dshSkillRoots = defaultDshSkillRoots(mode);
    state.dshHomeRoute = null;
    state.dshProbedHome = null;
    state.runtime = { ...state.runtime, model: 'dsh', route: '', probedHome: null, kept: false };
    prompter.info(t('DSH 配置改为实例独立目录；请配置该目录的 model route，原共享配置保留。',
      'DSH now uses this instance’s independent directory; configure its model route. The old shared configuration is kept.'));
  }
  const choices = dshSkillRootChoices(mode).map((id) => {
    const [directory] = dshSkillDirectories({
      workspace: state.workspace, dataDir: state.dataDir, homeDir, mode, selected: [id],
    });
    return { label: shortenHome(directory, homeDir), value: id };
  });
  state.dshSkillRoots = await prompter.multiselect(
    t('启用哪些技能目录（独立 6 个；未勾选的不生效）',
      'Which skill directories are enabled (6 isolated; unchecked roots stay off)'),
    choices,
    { initial: choices.map((choice, index) => state.dshSkillRoots.includes(choice.value) ? index : -1).filter(index => index >= 0), min: 0,
      label: t('DSH 技能目录', 'DSH skill directories') },
  );
}

// What a step says besides asking. A new instance's steps stay on screen;
// the change list is drawn again after each setting, so there it shows
// above the list.
function note(ctx, text) {
  if (ctx.menu) ctx.notes.push(text);
  else ctx.prompter.info(text);
}

// A primary IM that was dropped moves to what is left, Feishu first.
function keepChannel(ctx, state) {
  const choices = primaryIms(state);
  if (choices.includes(state.channel)) return;
  const next = choices.includes('lark') ? 'lark' : choices[0];
  note(ctx, t(`主渠道原来是${imLabel(state.channel)}，它不再接入，改成${imLabel(next)}`,
    `The primary channel was ${imLabel(state.channel)}, which is no longer connected; it is now ${imLabel(next)}`));
  state.channel = next;
}

function dropMailboxes(state) {
  state.mail.removed.push(...state.mail.kept);
  state.mail.kept = [];
  state.mail.added = [];
  state.mail.updated.clear();
}

// One more mailbox. In the change menu, giving up on it goes back to the list.
async function addMailbox({ prompter, env, connect, menu, checkOV }, state) {
  let account;
  await checkOV();
  try {
    account = await connect.email({ prompter, taken: mailboxList(state).map(addressOf) });
  } catch (error) {
    if (menu && (error instanceof EmailCancelled || error instanceof GoBack)) return false;
    throw error;
  }
  const id = emailInstanceId(account.address, mailboxList(state).map((mailbox) => mailbox.id));
  state.mail.added.push({ id, config: emailAccountPath(env, state.id, id), account });
  return true;
}

async function addMailboxes(ctx, state) {
  do {
    if (!await addMailbox(ctx, state)) break;
  } while (await orElse(() => ctx.prompter.confirm(t('再接一个邮箱？', 'Add another mailbox?'), false), ctx.menu, false));
  const has = mailboxList(state).length > 0;
  state.connectors = state.connectors.filter((connector) => connector !== 'email').concat(has ? ['email'] : []);
}

async function askIms(ctx, state) {
  let connectors;
  for (;;) {
    const choices = imChoices();
    // An instance whose only IM is an external program can confirm this step
    // without ticking a built-in one. The default still requires one.
    const custom = (state.externalConnectors ?? []).map((item) => item.id);
    connectors = await ctx.prompter.multiselect(t('接入哪些 IM', 'Which IMs to connect'), choices,
      { initial: choices.map(({ value }, index) => (state.connectors.includes(value) ? index : -1)).filter((index) => index >= 0),
        min: custom.length > 0 ? 0 : 1 });
    if (primaryIms({ connectors }).length || custom.length > 0) {
      connectors = [...connectors, ...custom.filter((id) => !connectors.includes(id))];
      break;
    }
    if (connectors.includes('dingtalk')) {
      ctx.prompter.warn(t('钉钉群机器人需要另选一个支持 owner 私聊的主渠道。', 'DingTalk needs a separate primary IM with owner direct messages.'));
      continue;
    }
    ctx.prompter.warn(t('邮箱不能单独接：新邮件提醒和回信确认要发到飞书、微信、Telegram、Slack 或 QQ，再选一个。',
      'Email cannot be the only one: its alerts and reply approvals go to Feishu/Lark, WeChat, Telegram, Slack or QQ, so pick one of those too.'));
  }
  const before = state.connectors;
  state.connectors = connectors;
  // A newly ticked Feishu asks right away where its app comes from and how much
  // it is given. ← there leaves the IMs as they were.
  if (ctx.menu && !before.includes('lark') && connectors.includes('lark')) {
    try {
      await askLarkApp(ctx, state);
    } catch (error) {
      state.connectors = before;
      throw error;
    }
  }
  const hadEmail = before.includes('email');
  if (hadEmail && !connectors.includes('email')) dropMailboxes(state);
  if (!connectors.includes('lark')) state.larkApp = null;
  if (!connectors.includes('lark') && state.switches.meetingNotes) {
    state.switches.meetingNotes = false;
    note(ctx, t('不再接飞书，会议纪要入库随之关掉', 'Without Feishu/Lark, meeting notes are switched off'));
  }
  // When changing an instance, a newly ticked mailbox is connected right away.
  if (ctx.menu && !hadEmail && connectors.includes('email')) await addMailboxes(ctx, state);
  if (ctx.menu) keepChannel(ctx, state);
}

// Where the Feishu/Lark app comes from: a page, or the App ID and App Secret
// typed in and checked here, like a mailbox; and how much of the owner's
// Feishu/Lark it is given, asked for every app but the one the instance has.
// Giving up on either asks again where it comes from.
async function askLarkApp(ctx, state) {
  const { prompter, current } = ctx;
  if (!state.connectors.includes('lark')) {
    if (ctx.menu) note(ctx, t('没有接飞书：先在「接入的 IM」里勾上飞书', 'Feishu/Lark is not connected: tick it in Connected IMs first'));
    return;
  }
  const connected = Boolean(current && connectorsOf(current).includes('lark'));
  const needs = connected ? ctx.larkNeeds : null;
  const choices = [
    ...(needs ? [{ value: 'repair', label: t(`补齐缺的 ${needs.count} 项`, `Add the ${needs.count} missing`),
      hint: t(`${needsShown(needs)}；保存时打开飞书页面确认，你要是这个应用的所有者或管理员`,
        `${needsShown(needs)}; confirmed on a Feishu/Lark page on saving, by an owner or administrator of the app`) }] : []),
    ...(connected ? [{ value: 'keep', label: t('不换，用现在的应用', 'Keep the current app') }] : []),
    ...larkSources(),
  ];
  const chosen = state.larkRepair ? 'repair' : larkSource(state, current);
  const mark = prompter.mark();
  for (;;) {
    const source = await prompter.select(t('飞书机器人', 'Feishu/Lark bot'), choices,
      { initial: Math.max(0, choices.findIndex(({ value }) => value === chosen)) });
    state.larkRepair = source === 'repair';
    if (['keep', 'repair'].includes(source)) {
      state.larkApp = null;
      break;
    }
    try {
      const typed = source === 'manual';
      const app = typed ? await enterApp(ctx, { previous: state.larkApp?.app }) : null;
      const role = await roleOf(ctx, state);
      const { access, consent } = await ctx.agree(prompter, { role, runtime: runtimeName(state), meetings: state.switches.meetingNotes, typed });
      state.larkApp = { source, ...(app ? { app } : {}), access, consent };
      break;
    } catch (error) {
      if (!(error instanceof GoBack)) throw error;
      prompter.rewind(mark);
    }
  }
  if (state.larkApp && state.larkApp.source !== 'create') {
    for (const text of existingAppNotes(state.larkApp.source)) note(ctx, text);
  }
  if (state.larkApp) afterConsent(ctx, state);
}

// The primary IM is its own question, Feishu unless it is left out; with a
// single IM there is nothing to ask.
async function askChannel(ctx, state) {
  const choices = primaryIms(state);
  if (choices.length > 1) {
    const preferred = [state.channel, 'lark'].find((im) => choices.includes(im)) ?? choices[0];
    state.channel = await ctx.prompter.select(t(`主渠道（${primaryMeaning()}）`, `Primary channel (${primaryMeaning()})`),
      choices.map((connector) => ({ label: imLabel(connector), value: connector })),
      { initial: choices.indexOf(preferred), label: t('主渠道', 'Primary channel') });
    return;
  }
  state.channel = choices[0];
  if (ctx.menu) {
    note(ctx, t(`只接了${imLabel(state.channel)}，主渠道只能是它；要换，先在「接入的 IM」里多接一个`,
      `Only ${imLabel(state.channel)} is connected, so it is the primary channel; to change that, connect another IM first`));
  }
}

// The instance's mailboxes, from a menu until done; none yet means adding.
async function askMailboxes(ctx, state) {
  if (mailboxList(state).length === 0) {
    await addMailboxes(ctx, state);
    return;
  }
  for (;;) {
    const kept = state.mail.kept;
    const addresses = list(mailboxList(state).map(addressOf));
    const choice = await orElse(() => ctx.prompter.select(t(`邮箱（已接入：${addresses}）`, `Mailboxes (connected: ${addresses})`), [
      { label: t('不改了', 'Done'), value: { kind: 'done' } },
      { label: t('再接一个邮箱', 'Add a mailbox'), value: { kind: 'add' } },
      ...kept.map((mailbox) => ({ label: t(`更新 ${addressOf(mailbox)} 的密码`, `New password for ${addressOf(mailbox)}`), value: { kind: 'update', mailbox } })),
      ...mailboxList(state).map((mailbox) => ({ label: t(`移除 ${addressOf(mailbox)}`, `Remove ${addressOf(mailbox)}`), value: { kind: 'remove', mailbox } })),
    ], { label: t('邮箱', 'Mailboxes') }), ctx.menu, { kind: 'done' });
    if (choice.kind === 'done') break;
    if (choice.kind === 'add') await addMailbox(ctx, state);
    if (choice.kind === 'update') {
      await ctx.checkOV();
      try {
        const account = await ctx.connect.email({ prompter: ctx.prompter, fixed: choice.mailbox.account,
          taken: mailboxList(state).filter((mailbox) => mailbox !== choice.mailbox).map(addressOf) });
        state.mail.updated.set(choice.mailbox.id, { config: choice.mailbox.config, account });
      } catch (error) {
        if (!(error instanceof EmailCancelled || error instanceof GoBack)) throw error;
      }
    }
    if (choice.kind === 'remove') {
      const { mailbox } = choice;
      if (kept.includes(mailbox)) {
        kept.splice(kept.indexOf(mailbox), 1);
        state.mail.updated.delete(mailbox.id);
        state.mail.removed.push(mailbox);
      } else {
        state.mail.added.splice(state.mail.added.indexOf(mailbox), 1);
      }
    }
  }
  if (mailboxList(state).length === 0) state.connectors = state.connectors.filter((connector) => connector !== 'email');
  else if (!state.connectors.includes('email')) state.connectors.push('email');
}

// The instance's on/off settings, under 其他设置, and what each is when the
// manifest does not say. OpenViking memory has no switch here: OpenViking SuperAgent always
// owns it (agents[].ovAutoRecall stays a config-file-only option); only the
// push of its Skills does (agents[].ovSkillRecall). Nor does the per-task
// worker choice (agents[].taskWorkerChoice, on unless config.json turns it
// off): a value already saved stays as written.
const SWITCH_DEFAULTS = Object.freeze({ meetingNotes: false, ovSkillRecall: false, taskProgress: false });
// Switching one of these changes the model's policy: a new session.
const POLICY_SWITCHES = new Set(['meetingNotes']);

// The default listen levels setup offers; `smart` needs a judge backend.
const LISTEN_LEVELS = ['mention', 'smart', 'all'];
const listenLabel = (level) => ({ all: t('每条消息', 'every message'), smart: t('AI 判断相关时', 'when AI finds it relevant') })[level]
  ?? t('有人找它时', 'when someone asks for it');
const listenPath = (dataDir) => path.join(dataDir, 'listen.json');
// An AI colleague is woken in groups when addressed; a Q&A assistant answers
// questions nobody @mentions it for, so every line wakes it. A new instance
// has no judge yet: that is set by changing the instance.
const newListenLevel = (role) => (role === 'qa' ? 'all' : 'mention');
// What a saved instance's groups default to: listen.json's "*", else what the
// daemon writes there at its next start. A file setup cannot see (none yet, or
// in a data directory another user owns) sets no level. `smart` is read even
// with the judge gone from the manifest, so setup still opens to add it back;
// saving checks the level against the judge.
// TODO(2027-03-01): Remove no later than this date: the groupAddressedOnly fallback, with the manifest field.
const savedListenLevel = (agent) => (fs.existsSync(listenPath(agent.dataDir))
  ? new ListenFile({ file: listenPath(agent.dataDir), judge: true }).current().config.default : null)
  ?? (agent.groupAddressedOnly ? 'mention' : 'all');

// The judge backends setup offers, each with a model to start from.
const JUDGE_CHOICES = () => [
  { value: 'none', label: t('不用', 'None'), hint: t('关闭 AI 判断', 'disables AI filtering') },
  { value: 'systemone', label: 'System One', model: 'doubao-seed-2-1-lite-260915',
    hint: t('火山方舟或阿里云百炼', 'Volcengine Ark or Alibaba Bailian') },
  { value: 'decisions', label: 'OpenAI Decisions', model: 'gpt-6-luna' },
  { value: 'chat', label: t('OpenAI 兼容 chat', 'OpenAI-compatible chat'), model: 'doubao-seed-2-1-lite-260915',
    hint: t('默认使用火山方舟', 'defaults to Volcengine Ark') },
];
const savedJudge = agent => agent?.listenJudgeRuntime ?? agent?.listenJudge ?? null;
function judgeShown(judge) {
  if (!judge) return t('没配', 'none');
  if (judge.source === 'router') return t('跟随 Router', 'Follow Router');
  return `${judge.source ?? judge.api} · ${judge.model}`;
}

// Whether listen.json, with `listen` as its "*", would still be valid without
// a judge: an error message, or null.
function smartLeft(dataDir, listen) {
  let text = '{}';
  try { text = fs.readFileSync(listenPath(dataDir), 'utf8'); } catch (error) { if (error.code !== 'ENOENT') return error.message; }
  try {
    parseListenConfig(text, { judge: true });
    parseListenConfig(JSON.stringify({ ...JSON.parse(text), '*': listen }), { judge: false });
    return null;
  } catch (error) {
    return error.message;
  }
}

// The judge backend of the `smart` level: which API, its model, address and
// key. The key goes to secrets.env with the instance, the way runtime
// provider keys are kept. Returns why nothing changed, or null.
async function askJudge({ prompter, env }, state) {
  const choices = JUDGE_CHOICES();
  const api = await prompter.select(t('选一个判断用的小模型', 'Pick the small model that judges'), choices.map(({ model: _model, ...choice }) => choice), {
    initial: choices.findIndex(({ value }) => value === (state.judge?.api ?? 'systemone')), label: t('判断用的小模型', 'Judging model'),
  });
  if (api === 'none') {
    if (!state.judge) return null;
    const listen = state.listen === 'smart' ? 'mention' : state.listen;
    const problem = smartLeft(state.dataDir, listen);
    if (problem) {
      return t(`listen.json 里还有群在用「AI 判断相关时」（${problem}），先把那里的 smart 改掉`,
        `listen.json still needs the judge (${problem}); change its smart entries first`);
    }
    Object.assign(state, { judge: null, judgeKey: null, listen });
    return null;
  }
  const same = state.judge?.api === api ? state.judge : null;
  const defaults = LISTEN_JUDGE_APIS[api];
  const model = (await prompter.text(t('小模型的 model 名', 'The small model\'s model name'), {
    label: t('model', 'Model'), initial: same?.model ?? choices.find(({ value }) => value === api).model,
    validate: (value) => (value.trim() ? null : t('必填', 'Required')),
  })).trim();
  const baseUrl = (await prompter.text(t(`接口地址（不含结尾的 ${defaults.path}）`, `API base URL (without the ${defaults.path} at the end)`), {
    label: t('接口地址', 'Base URL'), initial: same?.baseUrl ?? defaults.baseUrl,
    validate: (value) => ({
      url: t('要一个 http(s) 地址', 'An http(s) URL'),
      path: t(`不要带结尾的 ${defaults.path}，它会自动加上`, `Leave out the ${defaults.path} at the end; it is added`),
    })[listenJudgeUrlProblem(value.trim(), api)] ?? null,
  })).trim().replace(/\/+$/, '');
  const keyEnv = await prompter.select(t('API key 放在哪个变量里', 'Which variable holds the API key'),
    LISTEN_JUDGE_KEY_ENV.map((name) => ({ label: name, value: name })), {
      initial: Math.max(0, LISTEN_JUDGE_KEY_ENV.indexOf(same?.apiKeyEnv ?? defaults.keyEnv)), label: t('API key 变量', 'API key variable'),
    });
  const saved = Boolean(String(env[keyEnv] ?? '').trim() || loadSecretsFile(env, [keyEnv])[keyEnv]);
  let key = null;
  if (!saved || await prompter.confirm(t(`已经有 ${keyEnv}，换一个？`, `${keyEnv} is set already; replace it?`), false)) {
    key = String(await prompter.secret(t(`粘贴 ${keyEnv}（保存时写入 secrets.env）`,
      `Paste ${keyEnv} (saved to secrets.env with the instance)`), { tail: KEY_TAIL, label: keyEnv }) || '').trim();
    if (!key && !saved) return t(`没有 ${keyEnv}，判断用的小模型没有改`, `No ${keyEnv}, so the judging model is unchanged`);
  }
  // Only what differs from the API's defaults is written; a threshold or a
  // request body set by hand stays while the API does.
  state.judge = {
    api, model,
    ...(baseUrl !== defaults.baseUrl ? { baseUrl } : {}),
    ...(same?.threshold != null && api !== 'chat' ? { threshold: same.threshold } : {}),
    ...(keyEnv !== defaults.keyEnv ? { apiKeyEnv: keyEnv } : {}),
    ...(same?.body ? { body: same.body } : {}),
  };
  state.judgeKey = key ? { name: keyEnv, value: key } : null;
  return null;
}

// What the owner answered for the Feishu/Lark app it is about to have: another
// one was asked about on its own, so giving that up leaves what goes for the one
// it has.
const larkAnswer = (state) => state.larkApp ?? state.larkKept;

// Whether the owner has not agreed: the bot has no access as them.
const larkBotOnly = (state) => state.connectors.includes('lark') && larkAnswer(state).access === 'bot';

// What they agreed to. Made a Q&A assistant, it leaves their chats and mail.
function agreedConsent(state) {
  const { consent } = larkAnswer(state);
  return state.role === 'qa' && consent ? withoutMessages(consent) : consent;
}

const readsOwnerChats = (state) => state.connectors.includes('lark') && Boolean(agreedConsent(state)?.capabilities.includes('ownerMessages'));

// A new AI colleague on Feishu/Lark stores the owner's meeting notes, unless
// another instance here already does; a Q&A bot, which serves other people,
// does not.
function defaultMeetingNotes(state, role, agents) {
  return role === 'colleague' && state.connectors.includes('lark') && !agents.some((agent) => agent.meetingNotes);
}

// Why meeting notes cannot be switched on here, or null.
function meetingNotesRefusal(ctx, state) {
  if (!state.connectors.includes('lark')) {
    return t('会议纪要来自飞书：先在「接入的 IM」里接上飞书', 'Meeting notes come from Feishu/Lark: connect it under Connected IMs first');
  }
  if (larkBotOnly(state)) {
    return t('会议纪要要用你的身份读：先在「隐私授权」里选同意', 'Meeting notes are read as you: agree under Privacy consent first');
  }
  const holder = (ctx.agents ?? []).find((agent) => agent.id !== state.id && agent.meetingNotes);
  return holder ? t(`会议纪要已经由 ${instanceName(holder)} 入库：一台机器上只有一个实例能开，先修改 ${holder.id} 把它关掉`,
    `${instanceName(holder)} stores the meeting notes already: only one instance on a machine can; switch it off there first`) : null;
}

const LISTEN_SETTING = () => ({ label: t('群聊回应', 'Group chats'),
  hint: t('什么样的群消息会让它处理；其他消息它也看得到，但不会因此发言',
    'which group messages it acts on; it still sees the others, but does not speak up because of them') });
const JUDGE_SETTING = () => ({ label: t('判断用的小模型', 'Judging model'),
  hint: t('「AI 判断相关时」靠它判断群里的讨论和它有没有关系', '"when AI finds it relevant" asks it whether a group discussion concerns the agent') });

const listenHint = (level, state) => ({
  mention: t('被 @、被回复、被叫名字，或接着跟它聊', '@mentioned, replied to, called by name, or talked to in a follow-up'),
  smart: t('有人找它时之外，再用一个小模型判断群里的讨论和它有没有关系，有关也会处理', 'also when a small model finds a group discussion concerns it')
    + (state.judge ? '' : t(' · 需要先配一个小模型，选它后接着配', ' · needs a small model first: choosing this sets one up next')),
  all: t('群里每句话都会处理（等群里安静几秒后一起看）', 'every message (read together once the chat goes quiet for a few seconds)'),
})[level];

// The default level, picked from all three. `smart` without a judge backend
// sets one up first, and is kept only if one was set. Returns why nothing
// changed, or null.
async function askListen(ctx, state) {
  const level = await ctx.prompter.select(t('群聊里，什么情况下处理消息（三选一）', 'In group chats, act on messages (pick one)'),
    LISTEN_LEVELS.map((value) => ({ value, label: listenLabel(value), hint: listenHint(value, state) })),
    { initial: Math.max(0, LISTEN_LEVELS.indexOf(state.listen)), label: LISTEN_SETTING().label });
  if (level === 'smart' && !state.judge) {
    const notice = await askJudge(ctx, state);
    if (!state.judge) return notice;
  }
  state.listen = level;
  return null;
}

// `workers`: a switch only an instance on the workers scheduler has.
const SWITCHES = () => [
  { key: 'meetingNotes', label: t('会议纪要入库', 'Meeting notes'),
    hint: t('你参加的飞书会议，智能纪要和文字记录存进 OpenViking；一台机器上只有一个实例能开',
      'the Feishu/Lark AI notes and transcripts of your meetings go into OpenViking; one instance per machine') },
  // Off, a Skill still shows where the work looks things up (openviking_find).
  { key: 'ovSkillRecall', label: t('Skill 自动推送', 'Skill push'),
    hint: t('找它的消息和交给 worker 的任务自动附上可能用得上的 OpenViking Skill；关着时查记忆也会带出',
      'lines that ask for it, and tasks handed to workers, come with the OpenViking Skills that may fit; off, lookups still show them') },
  // agents[].taskProgress: the worker's task_report takes public_progress
  // only when it is on; the router's policy is the same either way.
  { key: 'taskProgress', workers: true, label: t('任务中途进展', 'Mid-task updates'),
    hint: t('交给 worker 的任务做到一半有了确定的结论，先在原对话里说一声；最终结果照常',
      'when a worker\'s task reaches a verified result halfway, the requester hears it in the original chat first; the final result is unchanged') },
];

// The switches an instance has: one marked `workers` only where it runs the
// workers scheduler, as a saved instance says (workers when it does not) or
// as build() sets it for a new one.
function switchesOf(state, current) {
  const workers = current ? (current.scheduler ?? 'workers') === 'workers' : WORKER_RUNTIMES.includes(state.runtime?.id);
  return SWITCHES().filter((entry) => !entry.workers || workers);
}

const onOff = (value) => (value ? t('开', 'on') : t('关', 'off'));

function switchesShown(state, { current } = {}) {
  const on = switchesOf(state, current).filter(({ key }) => state.switches[key]).map(({ label }) => label);
  const switches = on.length ? t(`开着：${list(on)}`, `on: ${list(on)}`) : t('都关着', 'all off');
  const judge = state.judge ? ` · ${JUDGE_SETTING().label}${t('：', ': ')}${judgeShown(state.judge)}` : '';
  return `${LISTEN_SETTING().label}${t('：', ': ')}${listenLabel(state.listen)}${judge} · ${switches}`;
}

// Each switch with what it does, flipped where it is until Done; ← leaves
// them all as they were.
async function askSwitches(ctx, state) {
  const { prompter } = ctx;
  const before = { ...state.switches };
  const listenBefore = state.listen;
  const judgeBefore = { judge: state.judge, judgeKey: state.judgeKey };
  const consentBefore = { larkApp: state.larkApp, larkKept: state.larkKept };
  const notesBefore = ctx.notes.length;
  const lark = state.connectors.includes('lark');
  const mark = prompter.mark();
  let cursor = 0;
  let notice = null;
  try {
    for (;;) {
      prompter.rewind(mark);
      if (notice) prompter.warn(notice);
      notice = null;
      const switches = switchesOf(state, ctx.current);
      const listen = LISTEN_SETTING();
      const judge = JUDGE_SETTING();
      const labelWidth = Math.max(width(listen.label), width(judge.label), ...switches.map(({ label }) => width(label))) + 2;
      const choice = await prompter.select(t('其他设置（选一项修改）', 'Other settings (pick one to change it)'), [
        ...switches.map(({ key, label, hint }, index) => ({ label: padEnd(label, labelWidth), hint: `${onOff(state.switches[key])} · ${hint}`, value: index })),
        { label: padEnd(listen.label, labelWidth), hint: `${listenLabel(state.listen)} · ${listen.hint}`, value: 'listen' },
        ...(state.judge ? [{ label: padEnd(judge.label, labelWidth), hint: `${judgeShown(state.judge)} · ${judge.hint}`, value: 'judge' }] : []),
        ...(lark ? [{ label: padEnd(t('隐私授权', 'Privacy consent'), labelWidth),
          hint: `${consentShown(agreedConsent(state), { botOnly: larkBotOnly(state) })} · ${t('要不要让它用你的身份', 'whether it may act as you')}`, value: 'lark' }] : []),
        { label: t('完成', 'Done'), value: 'done' },
      ], { initial: cursor, label: t('其他设置', 'Other settings') });
      if (choice === 'done') return;
      if (choice === 'listen') {
        cursor = switches.length;
        try { notice = await askListen(ctx, state); } catch (error) { if (!(error instanceof GoBack)) throw error; }
        continue;
      }
      if (choice === 'judge') {
        cursor = switches.length + 1;
        try { notice = await askJudge(ctx, state); } catch (error) { if (!(error instanceof GoBack)) throw error; }
        continue;
      }
      if (choice === 'lark') {
        cursor = switches.length + (state.judge ? 2 : 1);
        try { await askLarkConsent(ctx, state); } catch (error) { if (!(error instanceof GoBack)) throw error; }
        continue;
      }
      const { key } = switches[choice];
      cursor = choice;
      notice = key === 'meetingNotes' && !state.switches[key] ? meetingNotesRefusal(ctx, state) : null;
      if (!notice) state.switches[key] = !state.switches[key];
    }
  } catch (error) {
    if (error instanceof GoBack) {
      Object.assign(state.switches, before);
      state.listen = listenBefore;
      Object.assign(state, judgeBefore);
      Object.assign(state, consentBefore);
      ctx.notes.length = notesBefore;
    }
    throw error;
  }
}

// Whether the owner agrees, asked again for a Feishu/Lark instance, about the
// app it is about to have. The answer it has already changes nothing, unless it
// was to an older notice.
async function askLarkConsent(ctx, state) {
  const role = await roleOf(ctx, state);
  const previous = larkAnswer(state);
  const { consent } = previous;
  const had = consentOutdated(consent) ? null : consentAnswer(consent, { role, botOnly: larkBotOnly(state) });
  const answer = await ctx.agree(ctx.prompter, {
    role, runtime: runtimeName(state), meetings: state.switches.meetingNotes, typed: state.larkApp?.source === 'manual', answer: had });
  const same = consent && previous.access === answer.access && consent.version === answer.consent.version
    && consent.capabilities.length === answer.consent.capabilities.length
    && consent.capabilities.every((capability) => answer.consent.capabilities.includes(capability));
  if (!same) {
    if (state.larkApp) state.larkApp = { ...state.larkApp, ...answer };
    else state.larkKept = answer;
  }
  afterConsent(ctx, state);
}

// What comes with either answer: where its permissions are edited later, and no
// meeting notes for a bot that cannot read them.
function afterConsent(ctx, state) {
  note(ctx, consentLater(larkAnswer(state).access));
  if (larkBotOnly(state) && state.switches.meetingNotes) {
    state.switches.meetingNotes = false;
    note(ctx, t('会议纪要要用你的身份读，会议纪要入库随之关掉', 'Meeting notes are read as you, so they are switched off'));
  }
}

// What another answer about the app the instance keeps takes: `agree` permissions
// that the app or the owner's login may be without, `decline` that login gone.
function consentChange(state, current) {
  if (larkSource(state, current) !== 'keep') return null;
  if (larkBotOnly(state)) return current.larkMessageAccess === 'bot' ? null : 'decline';
  const had = instanceScopes(current).user;
  return larkScopes('owner', agreedConsent(state)?.capabilities).user.some((scope) => !had.includes(scope)) ? 'agree' : null;
}

const SETTINGS = [
  { key: 'displayName', label: () => t('机器人名字', 'Bot name'), ask: askName, shown: (state) => state.displayName },
  { key: 'role', label: () => t('角色', 'Role'), ask: askRole, shown: (state) => roleShown(state) },
  { key: 'workspace', label: () => t('工作目录', 'Workspace'), ask: askWorkspace, shown: (state, { homeDir }) => shortenHome(state.workspace, homeDir) },
  { key: 'runtime', label: () => t('Agent 运行时', 'Agent runtime'), ask: askRuntime,
    shown: runtimeShown },
  { key: 'dshConfig', label: () => t('DSH 配置与技能', 'DSH configuration & skills'),
    ask: async (ctx, state) => { if (await askDshConfig(ctx, state) !== false) await ensureDshModel(ctx, state); },
    shown: (state) => state.runtime?.id === 'dsh'
      ? `${state.dshHomeMode === DSH_HOME_SHARED ? t('共享', 'shared') : t('独立', 'isolated')} · ${state.dshSkillRoots.length}/${dshSkillRootChoices(state.dshHomeMode).length}`
      : t('仅使用 DSH 时可改', 'available when DSH is selected') },
  { key: 'ims', label: () => t('接入的 IM', 'Connected IMs'), ask: askIms, shown: (state) => imList(state.connectors) },
  { key: 'larkApp', label: () => t('飞书应用', 'Feishu/Lark app'), ask: askLarkApp,
    shown: (state, { current, larkNeeds }) => larkAppShown(state, current, larkNeeds) },
  { key: 'channel', label: () => t('主渠道', 'Primary channel'), ask: askChannel, shown: (state) => imLabel(state.channel) },
  { key: 'mailboxes', label: () => t('邮箱', 'Mailboxes'), ask: askMailboxes,
    shown: (state) => (mailboxList(state).length ? list(mailboxList(state).map(addressOf)) : t('没有接', 'none')) },
  { key: 'ovConfig', label: () => 'OpenViking', ask: (ctx) => ctx.editOV(),
    shown: (state, { homeDir }) => shortenHome(state.ovConfig, homeDir) },
  { key: 'switches', label: () => t('其他设置', 'Other settings'), ask: askSwitches, shown: switchesShown },
];

const settingsFor = (state) => SETTINGS.filter(({ key }) => key !== 'dshConfig' || state.runtime?.id === 'dsh');
const mailChanged = (state) => state.mail.added.length + state.mail.updated.size + state.mail.removed.length > 0;

// Changing an instance: every setting with its value; the owner opens the
// ones to change, then saves. Resolves with the state to save, or null.
// The list stays in one place: before it is drawn again, the screen goes
// back to where it first was, so what a setting asked or said is gone and
// its new value shows in the list instead. `page` keeps that place, and the
// cursor, when the list is come back to from a code waiting to be scanned,
// and `page.notice`, why the scans came back, when they said.
async function editInstance(ctx, state, { describe, check, before, page }) {
  const { prompter, out, current } = ctx;
  const settings = settingsFor(state);
  page.mark ??= prompter.mark();
  let notice = page.notice ?? null;
  page.notice = null;
  for (;;) {
    prompter.rewind(page.mark);
    if (notice) prompter.warn(notice);
    for (const text of ctx.notes.splice(0)) prompter.info(text);
    notice = null;
    const changes = describe(state);
    const changed = (key, value) => value !== before[key] || (key === 'mailboxes' && mailChanged(state));
    const labels = settings.map(({ label }) => label());
    const labelWidth = Math.max(...labels.map((label) => width(label))) + 2;
    const name = t(`修改 ${instanceName(current)}`, `Change ${instanceName(current)}`);
    let choice;
    try {
      choice = await prompter.select(name, [
        ...settings.map(({ key, shown }, index) => {
          const value = shown(state, ctx);
          return { label: padEnd(labels[index], labelWidth), hint: `${value}${changed(key, value) ? t('（已改）', ' (changed)') : ''}`, value: index };
        }),
        { label: changes.length ? t(`保存（${changes.length} 项改动）`, `Save (${changes.length} ${changes.length === 1 ? 'change' : 'changes'})`) : t('保存', 'Save'),
          value: 'save', blankBefore: true },
        { label: t('放弃修改', 'Discard changes'), value: 'quit' },
      ], { initial: page.cursor ?? 0, label: name });
    } catch (error) {
      if (!(error instanceof GoBack)) throw error;
      // Back to 要做什么, unless that would drop changes nobody saved.
      if (changes.length === 0) throw new StartOver();
      notice = t(`有 ${changes.length} 项改动还没保存：选「保存」，或者「放弃修改」`,
        `${changes.length} unsaved ${changes.length === 1 ? 'change' : 'changes'}: choose Save, or Discard changes`);
      continue;
    }
    if (choice === 'quit') {
      out(t('\n已放弃，没有保存任何改动。\n', '\nDiscarded; nothing was saved.\n'));
      return null;
    }
    if (choice === 'save') {
      if (changes.length === 0) {
        out(t('\n没有改动。\n', '\nNothing changed.\n'));
        return null;
      }
      const problem = check(state);
      if (!problem) return state;
      notice = t(`这样改不行：${problem}`, `That will not work: ${problem}`);
      continue;
    }
    page.cursor = choice;
    // ← inside a setting leaves it as it was and comes back to the list.
    try {
      await settings[choice].ask(ctx, state);
    } catch (error) {
      if (!(error instanceof GoBack)) throw error;
    }
  }
}

// A new instance is asked step by step. ← goes back to the
// question before, and from the first one back to 要做什么 when there is one.
// `run` remembers the way through: the steps that asked something, and where on
// screen each began, so ← takes the screen back to how it was when that step
// was reached. A step marked `once` settles what is not asked again, so ←
// passes over it. A step that returns a number ends setup with that exit code.
async function wizard(ctx, state, steps, run) {
  const { prompter } = ctx;
  run.answered ??= [];
  run.marks ??= [];
  let index = run.at ?? 0;
  const back = (to) => {
    prompter.rewind(run.marks[to]);
    index = to;
  };
  while (index < steps.length) {
    run.marks[index] = prompter.mark();
    const asked = prompter.asked;
    try {
      const code = await steps[index].ask(ctx, state);
      if (typeof code === 'number') return code;
      if (prompter.asked !== asked && !steps[index].once) run.answered.push(index);
      index += 1;
    } catch (error) {
      if (!(error instanceof GoBack)) throw error;
      if (run.answered.length) back(run.answered.pop());
      else if (ctx.startOver) throw new StartOver();
      else back(index);
    }
  }
  return null;
}

// Back in at the last question, as it was before it was answered.
function returnToLast(prompter, run) {
  run.at = run.answered.pop();
  prompter.rewind(run.marks[run.at], { whole: true });
}

// The App ID and App Secret (developer console → 凭证与基础信息), asked until
// the platform accepts them. Declining to type them again is GoBack.
async function enterApp({ prompter, fetchImpl = globalThis.fetch }, { previous = null } = {}) {
  prompter.info(t('在飞书开放平台打开要用的应用，从「凭证与基础信息」复制下面两项',
    'In the Feishu/Lark developer console, open the app to use → Credentials & Basic Info, and copy these two'));
  const brands = [{ label: t('飞书', 'Feishu'), value: 'feishu' }, { label: t('Lark（国际版）', 'Lark (international)'), value: 'lark' }];
  let last = previous;
  for (;;) {
    const appId = await prompter.text('App ID', { initial: last?.appId ?? '',
      validate: (value) => (/^cli_[0-9a-z]+$/.test(value) ? null : t('App ID 以 cli_ 开头', 'An App ID starts with cli_')) });
    const appSecret = await prompter.secret('App Secret', { tail: KEY_TAIL });
    const brand = await prompter.select(t('租户', 'Tenant'), brands, { initial: last?.brand === 'lark' ? 1 : 0 });
    const app = { appId, appSecret, brand, ownerOpenId: null };
    const spinning = prompter.spin(t('核对 App ID 和 App Secret', 'Checking the App ID and App Secret'));
    let token;
    try {
      token = await tenantToken(app, { fetchImpl });
      spinning.succeed(t('App ID 和 App Secret 没问题', 'The App ID and App Secret check out'));
    } catch (error) {
      if (error instanceof LarkPolicyError) {
        spinning.fail(t('平台不给这个应用发访问凭证', 'The platform gives this app no token'));
        prompter.warn(policyRefusal(appId, error, { typed: true }));
      } else {
        spinning.fail(!(error instanceof LarkCredentialsError)
          ? t(`连不上飞书开放平台：${error.message}`, `Could not reach the developer platform: ${error.message}`)
          : t(`平台不认这组凭证（${error.message}）：App ID 或 App Secret 不对，或者租户选错了`,
            `The platform refused them (${error.message}): the App ID or App Secret is wrong, or the tenant is`));
      }
      last = app;
      if (!await prompter.confirm(t('重新输入？', 'Try again?'))) throw new GoBack();
      continue;
    }
    // Settings that cannot be read are checked no further here.
    const inspected = await inspectApp(app, { fetchImpl, token }).catch(() => null);
    if (inspected?.callbacks.type !== 'webhook') return app;
    prompter.warn(webhookRefusal());
    last = app;
    if (!await prompter.confirm(t('换一个应用？', 'Use another app?'))) throw new GoBack();
  }
}

// What each Feishu/Lark page is for, and what to do on it. The one that makes the
// bot is where its name is easiest to change: afterwards it takes a new version
// of the app, and an administrator's approval.
const larkPages = {
  create: ({ name }) => ({ title: t(`创建飞书机器人 ${name}`, `Create the Feishu/Lark bot ${name}`),
    todo: t('名字和头像在页面上就能改，改好点“立即创建”', 'Change its name and picture there if you like, then create it'),
    label: t('等你在页面上创建', 'Waiting for you to create it') }),
  select: () => ({ title: t('新建或选一个飞书机器人', 'Create or pick a Feishu/Lark bot'),
    todo: t('在页面上选好并确认', 'Pick one on the page and confirm') }),
  update: ({ appId }) => ({ title: t(`给飞书应用 ${appId} 补上缺的权限和事件`, `Add what the Feishu/Lark app ${appId} lacks`),
    todo: t('在页面上确认', 'Confirm on the page') }),
  agree: ({ appId }) => ({ title: t(`给飞书应用 ${appId} 加上用你的身份读写的权限`, `Let the Feishu/Lark app ${appId} ask to read and write as you`),
    todo: t('在页面上确认', 'Confirm on the page') }),
  authorize: ({ name }) => ({ title: t(`授权 ${name} 用你的身份读写飞书`, `Let ${name} read and write Feishu/Lark as you`),
    todo: t('在页面上点授权', 'Click Authorize on the page'), label: t('等你在页面上授权', 'Waiting for you to authorize it') }),
};

// What a key does while one of these pages waits: another bot by its App ID,
// which only its owner's login makes usable, or no update after all.
const larkPageKey = (mode, scopes) => {
  if (mode === 'update') return { stopKey: 's', stopLabel: t('跳过，应用不改动', 'skip it and leave the app as it is') };
  if (scopes.user.length === 0) return {};
  return { stopKey: 'm', stopLabel: t('用已有的机器人，填它的 App ID', 'use a bot that exists, by its App ID') };
};

// One page for the app: `create` or `select` (see scanApp), or `update` the
// app `appId`. canGoBack: ← while the page waits stops the registration
// (nothing changes before it is confirmed) and rejects with GoBack. m switches
// to typing the App ID and Secret of an app; while an update waits, s skips it
// and resolves with null. `says`: which of larkPages describes it.
export async function registerApp({
  plan, prompter, scopes, debug, register = null, canGoBack = false, mode = 'create', says = mode, appId = null, fetchImpl = globalThis.fetch, env = process.env,
}) {
  const controller = new AbortController();
  let page = null;
  let wantManual;
  const manual = new Promise((resolve) => { wantManual = resolve; });
  let wantBack;
  const back = new Promise((resolve) => { wantBack = resolve; });
  const created = scanApp({
    mode,
    appId,
    name: plan.displayName,
    description: t('https://openviking.ai/superagent 本机 coding agent 接入 Agent IM', 'https://openviking.ai/superagent Your local coding agent in Agent IM'),
    scopes,
    signal: controller.signal,
    ...(register ? { register } : {}),
    onQRCode: ({ url }) => {
      page?.stop();
      page = showPage(prompter, {
        url, env, ...larkPages[says]({ name: plan.displayName, appId }), ...larkPageKey(mode, scopes),
        onBack: canGoBack ? () => wantBack() : null,
      });
      page.pressed.then((pressed) => { if (pressed) wantManual(); });
    },
    onStatus: (status) => {
      if (debug) page?.say(`[registration] ${status}`);
      if (status === 'domain_switched') page?.say(t('识别到国际版 Lark 租户', 'This is a Lark (international) tenant'));
    },
  });
  try {
    const winner = await Promise.race([
      created.then((app) => ({ app })), manual.then(() => ({ manual: true })), back.then(() => ({ back: true })),
    ]);
    if (winner.app) return winner.app;
    controller.abort();
    created.catch(() => {});
    page?.stop();
    page = null;
    if (winner.back) throw new GoBack();
    if (mode === 'update') return null;
    return await enterApp({ prompter, fetchImpl });
  } finally {
    page?.stop();
  }
}

// Why the page gave no app. Feishu's own codes are access_denied (declined
// there) and expired_token (left open too long).
const registrationProblem = ({ code, message }) => ({
  access_denied: t('飞书页面上取消了', 'It was declined on the Feishu/Lark page'),
  expired_token: t('飞书页面过期了', 'The Feishu/Lark page expired'),
})[code] ?? t(`飞书没有建好机器人（${code}）：${message}`, `Feishu/Lark did not make the bot (${code}): ${message}`);

// The app from its page. A page that was declined or left open too long is
// opened again from here, or an app that exists is used instead: an
// organization can keep its members from making one.
async function appFromPage(options) {
  const { prompter, fetchImpl, canGoBack, scopes } = options;
  for (;;) {
    try {
      return await registerApp(options);
    } catch (error) {
      if (!(error instanceof LarkRegistrationError) || !prompter.tty) throw error;
      prompter.warn(registrationProblem(error));
      const next = await prompter.select(t('接下来', 'What next'), [
        { label: t('再打开一次', 'Open the page again'), value: 'again' },
        ...(scopes.user.length ? [{ label: t('用已有的机器人', 'Use a bot that exists'), hint: t('填它的 App ID 和 App Secret', 'enter its App ID and App Secret'), value: 'manual' }] : []),
        ...(canGoBack ? [{ label: t('返回', 'Go back'), value: 'back' }] : []),
      ], { back: false });
      if (next === 'back') throw new GoBack();
      if (next === 'manual') return enterApp({ prompter, fetchImpl });
    }
  }
}

// Why OV did not make the instance's user, and what to do instead.
function warnRegistration(prompter, error) {
  prompter.warn(t(`${error.message}。请换一个连接或 Key。`, `${error.message}. Choose another connection or key.`));
}

// A step with a spinner: it ends in a tick, or a cross and the error. `done`
// is what the tick says, none when null.
async function step(prompter, text, run, done = text) {
  const spinning = prompter.spin(text);
  try {
    const result = await run();
    const said = typeof done === 'function' ? done(result) : done;
    if (said === null) spinning.stop();
    else spinning.succeed(said);
    return result;
  } catch (error) {
    spinning.fail(text);
    throw error;
  }
}

// What the scopes are for, in the owner's words; a kind not listed is named by
// its first part.
const SCOPE_FEATURES = () => ({
  im: t('消息', 'messages'), vc: t('会议', 'meetings'), minutes: t('会议', 'meetings'), calendar: t('日历', 'calendar'), contact: t('通讯录', 'contacts'),
  mail: t('邮箱', 'mail'), task: t('任务', 'tasks'), search: t('搜索', 'search'),
  ...Object.fromEntries(['docs', 'docx', 'drive', 'wiki', 'sheets', 'base', 'board', 'slides', 'space'].map((kind) => [kind, t('文档', 'documents')])),
  application: t('机器人菜单和资料', 'the bot’s menu and profile'), cardkit: t('卡片', 'cards'),
});

function scopeFeatures(scopes) {
  const features = SCOPE_FEATURES();
  return [...new Set(scopes.map((scope) => scope.split(':')[0]).map((kind) => features[kind] ?? kind))];
}

// How an app stands that a page has just been confirmed for. What it still
// lacks is not asked for at every setup (saveAsked), and is said once, by what
// it is for. While a version awaits an administrator that is
// all there is to say: the approval brings what Feishu/Lark offers.
function reportConfirmed(prompter, inspected, missing) {
  if (awaitsApproval(inspected, missing)) {
    prompter.warn(t('机器人在等管理员审核，通过后就能收消息，不用重新 setup',
      'The bot awaits an administrator\'s approval; it gets messages once approved, with no need to run setup again'));
    return;
  }
  if (inspected.pendingReview) {
    prompter.info(t('新加的权限在等管理员审核，通过后自动生效', 'The permissions just added await an administrator\'s approval and work once approved'));
    return;
  }
  if (!lacksAny(missing)) return;
  const scopes = [...missing.scopes.tenant, ...missing.scopes.user];
  const events = missing.events ?? [];
  const parts = [
    ...(scopes.length ? [t(`${scopes.length} 个权限（${list(scopeFeatures(scopes))}）`, `${scopes.length} ${scopes.length === 1 ? 'permission' : 'permissions'} (${list(scopeFeatures(scopes))})`)] : []),
    ...(events.length + missing.callbacks.length ? [t(`${events.length + missing.callbacks.length} 个事件`, `${events.length + missing.callbacks.length} ${events.length + missing.callbacks.length === 1 ? 'event' : 'events'}`)] : []),
  ];
  prompter.info(t(`飞书没有开放 ${list(parts)}，用到它们的功能会用不了，其他不受影响。运行 ovsa login lark 可以看是哪些`,
    `Feishu/Lark does not offer ${list(parts)}: what needs them will not work, the rest is not affected. ovsa login lark names them`));
}

// What the app lacks of what OpenViking SuperAgent needs, said once each; resolves with it.
// `manual`: the app was not set up by a page of ours, so how its events arrive
// (which no API tells) is left for the owner to check.
export function reportApp(prompter, scopes, inspected, { manual = false } = {}) {
  const missing = missingConfig(scopes, inspected);
  if (!inspected.online) {
    prompter.warn(t('应用还没有上线版本，可能在等管理员审核。审核通过后机器人就能收消息，不用重新 setup',
      'The app has no live version yet, perhaps awaiting admin approval; the bot gets messages once it is approved, with no need to run setup again'));
  } else if (inspected.pendingReview) {
    prompter.info(t('应用有一个新版本在等管理员审核，下面缺的可能就在里面',
      'A new version of the app awaits admin approval; what is missing below may be in it'));
  }
  const absent = [...missing.scopes.tenant, ...missing.scopes.user];
  if (absent.length) {
    prompter.warn(t(`有 ${absent.length} 个权限没开通（${list(scopeFeatures(absent))}）：${list(absent)}`,
      `${absent.length} permissions are not granted (${list(scopeFeatures(absent))}): ${list(absent)}`));
  }
  if (missing.events?.includes(MESSAGE_EVENT)) {
    prompter.warn(t(`没有订阅接收消息事件（${MESSAGE_EVENT}）：机器人收不到消息`,
      `The message event (${MESSAGE_EVENT}) is not subscribed: the bot gets no messages`));
  }
  if (missing.events?.includes(COMMENT_EVENT)) {
    prompter.warn(t(`没有订阅文档评论事件（${COMMENT_EVENT}）：在飞书文档的评论里 @ 机器人，它收不到`,
      `The document comment event (${COMMENT_EVENT}) is not subscribed: the bot misses @mentions in document comments`));
  }
  const meeting = missing.events?.filter((event) => MEETING_EVENTS.includes(event)) ?? [];
  if (meeting.length) {
    prompter.warn(t(`没有订阅会议事件（${list(meeting)}）：邀请机器人入会，它收不到`,
      `The meeting events (${list(meeting)}) are not subscribed: the bot misses meeting invitations`));
  }
  const others = missing.events?.filter((event) => ![MESSAGE_EVENT, COMMENT_EVENT, ...MEETING_EVENTS].includes(event)) ?? [];
  if (others.length) {
    prompter.warn(t(`没有订阅撤回和表情回复事件（${list(others)}）：消息被撤回、被点表情，机器人都不知道`,
      `The recall and reaction events (${list(others)}) are not subscribed: the bot does not notice recalled messages or reactions`));
  }
  // No API tells how events arrive; callbacks on a webhook say the app has one.
  if (inspected.callbacks.type === 'webhook') {
    prompter.warn(t('应用的卡片回调走 webhook，事件多半也是：这样 OpenViking SuperAgent 收不到消息，卡片按钮也没反应。在开放平台「事件与回调」把事件和回调都改成长连接（原来用 webhook 的服务就收不到了）',
      'The app\'s card callbacks go to a webhook, and its events most likely do too: then OpenViking SuperAgent gets no messages and card buttons do nothing. Switch both to the long connection under Events & Callbacks in the developer console (the webhook service then stops getting them)'));
  } else if (missing.callbacks.length) {
    prompter.warn(t(`卡片回调（${list(missing.callbacks)}）没有用长连接订阅：卡片上的按钮点了没反应`,
      `The card callback (${list(missing.callbacks)}) is not subscribed over the long connection: card buttons do nothing`));
  }
  if (!lacksAny(missing)) prompter.success(t('权限和事件都齐了', 'It has every permission and event it needs'));
  if (manual) {
    prompter.info(t('事件走长连接还是 webhook 读不到：在开放平台「事件与回调 → 事件配置」确认是长连接，用 webhook 的话机器人收不到消息',
      'Whether events come over the long connection or a webhook cannot be read: check Events & Callbacks → Event configuration in the developer console says long connection, or the bot gets no messages'));
  }
  return missing;
}

// An app read right after its page was confirmed, once more when something is
// missing: the platform may still be applying the change.
const SETTLE_MS = 2_000;

export async function readSettled(read, scopes, settleMs = SETTLE_MS) {
  const inspected = await read();
  if (!inspected || !lacksAny(missingConfig(scopes, inspected))) return inspected;
  await new Promise((resolve) => { setTimeout(resolve, settleMs); });
  return await read().catch(() => null) ?? inspected;
}

// Another instance on this machine receiving with the same app gets each
// message or misses it at random. Allowed after a warning (a reinstall, a
// move); declining goes back to the questions.
async function confirmUnshared({ prompter, larkCli, appId, others }) {
  const profiles = others.length ? await larkCli.profiles().catch(() => []) : [];
  const sharing = others.filter((other) => profiles.some(({ name, appId: used }) => name === other.profile && used === appId));
  if (!sharing.length) return;
  const names = list(sharing.map(instanceName));
  prompter.warn(t(`实例 ${names} 也在用应用 ${appId}：同时运行时，每条消息只会随机推给其中一个实例。`,
    `Instance ${names} uses the app ${appId} too: while both run, each message goes to just one of them, at random.`));
  if (!await prompter.confirm(t('仍然用这个应用？', 'Use this app anyway?'), false)) throw new GoBack();
}

// The owner lets the bot act as them, on the second page. One that was declined
// or expired can be opened again: the app it is for exists already.
async function authorizeOwner({ prompter, larkCli, profile, scopes, name, env = process.env }) {
  for (;;) {
    const login = await larkCli.beginUserLogin({ profile, scopes });
    const page = showPage(prompter, { url: login.url, env, ...larkPages.authorize({ name }) });
    const failure = await larkCli.finishUserLogin({ profile, deviceCode: login.deviceCode })
      .then(() => null, (error) => error).finally(() => page.stop());
    if (!failure) return;
    if (!prompter.tty) throw failure;
    prompter.warn(t(`授权没有完成：${failure.message}`, `The authorization did not finish: ${failure.message}`));
    if (!await prompter.confirm(t('再打开一次授权页面', 'Open the page again'))) throw failure;
  }
}

// Removes the owner's login from a profile, for a bot that has only its own
// access. A logout only promises the local login is gone (lark-cli asks the
// platform to revoke the token but does not say whether it did), so that much is
// checked rather than taken on its word. Resolves with whether there was one.
export async function endOwnerLogin({ larkCli, profile }) {
  const had = await larkCli.userScopes({ profile }).catch(() => null);
  await larkCli.logoutUser({ profile });
  if ((await larkCli.userScopes({ profile }))?.length) {
    throw new Error(t(`${profile} 的用户登录没有删掉，它还能用你的身份；运行 lark-cli --profile ${profile} auth logout 后再试`,
      `The user login of ${profile} is still there, so it can still act as you; run lark-cli --profile ${profile} auth logout and try again`));
  }
  return Boolean(had?.length);
}

// The app from `source`: a page, or `app` typed in with the questions. It is
// checked against what OpenViking SuperAgent needs and written to the
// lark-cli profile. Both ask for what the owner agreed to (larkScopes): the owner
// then authorizes as a user (the second page); bot-only uses the identity from
// the first page and asks for no user authorization. Resolves with { profile,
// ownerOpenId, appId, brand, name, awaiting, asked? }, name being the app's own,
// when it could be read. `heading`: null inside a section.
export async function connectLark({
  plan, prompter, larkCli, fetchImpl, profile: initialProfile, resolveProfile, source = 'create', app: typed = null, access = 'owner', capabilities = null, others = [],
  debug = false, canGoBack = false, register = null, heading = IM_LABELS.lark, env = process.env, settleMs = SETTLE_MS,
}) {
  const scopes = larkScopes(access, capabilities);
  if (heading) prompter.section(heading);
  // Only the first page can be gone back from: once it is confirmed the app exists.
  const app = typed ?? await appFromPage({ plan, prompter, scopes, debug, canGoBack, mode: source, fetchImpl, register, env });
  // A page always says who confirmed it; an app without that was typed in.
  const manual = !app.ownerOpenId;
  const made = source === 'create' && !manual;
  if (manual && scopes.user.length === 0) {
    throw new GoBack(t('只用机器人身份时，要在飞书页面上新建或选择机器人，不能填 App ID 和 App Secret',
      'For the bot’s identity only, create or pick the bot on the Feishu/Lark page; an App ID and App Secret cannot be entered'));
  }
  let inspected = null;
  const spinning = prompter.spin(t('核对机器人', 'Checking the bot'));
  try {
    const read = () => inspectApp(app, { fetchImpl });
    inspected = manual ? await read() : await readSettled(read, scopes, settleMs);
    spinning.succeed(made ? t(`机器人 ${inspected.botName ?? plan.displayName} 已创建`, `The bot ${inspected.botName ?? plan.displayName} is made`)
      : t(`用机器人 ${inspected.botName ?? inspected.name ?? app.appId}`, `Using the bot ${inspected.botName ?? inspected.name ?? app.appId}`));
  } catch (error) {
    spinning.stop();
    // The account cannot run the bot, whatever is confirmed next with it:
    // back to the questions, saying so, before anything is written.
    if (error instanceof LarkPolicyError) {
      throw new GoBack(policyRefusal(app.appId, error, { made, typed: Boolean(typed) }));
    }
    if (error instanceof LarkCredentialsError) throw error;
    prompter.warn(t(`读不到应用的配置，跳过核对：${error.message}`, `The app's settings could not be read, so they are not checked: ${error.message}`));
  }
  // Refused before anything is written: back to the questions, for another bot.
  if (inspected?.callbacks.type === 'webhook') throw new GoBack(webhookRefusal());
  if (!made) await confirmUnshared({ prompter, larkCli, appId: app.appId, others });
  const missing = inspected && missingConfig(scopes, inspected);
  // For the caller to keep with the instance: what a page asked for (saveAsked),
  // and whether the bot has to wait for an administrator's approval.
  const about = { appId: app.appId, brand: app.brand, name: inspected?.botName ?? inspected?.name ?? null, awaiting: Boolean(inspected && awaitsApproval(inspected, missing)) };
  const profile = resolveProfile ? await resolveProfile(about.name, await larkCli.profiles()) : initialProfile;
  if (missing && !manual) {
    about.asked = { appId: app.appId, scopes, missing };
    reportConfirmed(prompter, inspected, missing);
  } else if (inspected && lacksAny(reportApp(prompter, scopes, inspected, { manual }))) {
    prompter.info(t('缺的在飞书开放平台给应用补上；你是应用的所有者或管理员的话，之后运行 ovsa setup 也能补',
      'Add what is missing in the developer console; if you own or administer the app, ovsa setup can add it later'));
  }
  if (scopes.user.length === 0) {
    // Skipping a new OAuth flow is not enough when setup reuses a profile:
    // remove its saved login while the old app credentials are still
    // configured, and once more when it points at the new app, whose login
    // lark-cli may find. Do not report bot-only if this fails.
    const had = await endOwnerLogin({ larkCli, profile });
    await larkCli.configureProfile({ profile, ...app });
    if (await endOwnerLogin({ larkCli, profile }) || had) {
      prompter.success(t(`已删除 ${profile} 本地保存的用户登录`, `Removed the saved user login from ${profile}`));
    }
    prompter.success(t('飞书已接好（仅机器人权限）', 'Feishu/Lark is connected (bot only)'));
    return { profile, ownerOpenId: app.ownerOpenId, ...about };
  }
  await larkCli.configureProfile({ profile, ...app });
  await authorizeOwner({ prompter, larkCli, profile, scopes: grantedUserScopes(scopes, inspected), name: inspected?.botName ?? plan.displayName, env });
  const ownerOpenId = await larkCli.userOpenId({ profile });
  if (!ownerOpenId) throw new Error('lark-cli authorization finished without a user identity');
  if (app.ownerOpenId && ownerOpenId !== app.ownerOpenId) {
    prompter.warn(t('两个页面确认的不是同一个飞书账号，机器人把授权的那个当作主人',
      'The two pages were confirmed by different Feishu/Lark accounts; the bot takes the one that authorized it as its owner'));
  }
  prompter.success(t('飞书已接好', 'Feishu/Lark is connected'));
  return { profile, ownerOpenId, ...about };
}

// The app as its bot reads it, through the instance's profile.
const readInstanceApp = (larkCli, agent) => readApp((pathname, query) => larkCli.get({ profile: agent.profile, pathname, query }));

// The user scopes the app has that the owner's login does not carry yet: a
// release that asks for more needs the owner to authorize again. None when
// the login cannot be read (`ovsa login lark` is for that).
async function loginLacks(larkCli, agent, scopes, inspected) {
  const granted = await larkCli.userScopes({ profile: agent.profile }).catch(() => null);
  if (!granted || !inspected) return [];
  return grantedUserScopes(scopes, inspected).filter((scope) => !granted.includes(scope));
}

// What a Feishu/Lark instance lacks of what this release asks for: the
// app's scopes, events and card callback, and the owner's login. What it was
// asked for before is left out (withoutAsked). Rejects when the app cannot be
// read.
export async function larkNeeds({ agent, larkCli, scopes = instanceScopes(agent) }) {
  const inspected = await readInstanceApp(larkCli, agent);
  const missing = withoutAsked(missingConfig(scopes, inspected), { dataDir: agent.dataDir, appId: inspected.appId });
  const login = await loginLacks(larkCli, agent, scopes, inspected);
  return { inspected, missing, login, count: lackCount(missing) + (login.length ? 1 : 0) };
}

// The app checked against what OpenViking SuperAgent needs; one `update` page adds what it
// lacks, showing the change for the owner to confirm. Resolves with
// { inspected, updated }: what was read last (null when the app's settings
// cannot be read) and whether the platform confirmed a change.
export async function completeLarkApp({
  agent, prompter, larkCli, scopes = instanceScopes(agent), register = null, env = process.env, settleMs = SETTLE_MS,
}) {
  const spinning = prompter.spin(t('核对应用的权限和事件', 'Checking the app\'s permissions and events'));
  let inspected;
  try {
    inspected = await readInstanceApp(larkCli, agent);
    spinning.succeed(t(`应用 ${inspected.appId} 已读取`, `Read the app ${inspected.appId}`));
  } catch (error) {
    spinning.warn(t(`读不到应用的配置，跳过核对：${error.message}`, `The app's settings could not be read, so they are not checked: ${error.message}`));
    return { inspected: null, updated: false };
  }
  const missing = reportApp(prompter, scopes, inspected);
  if (!lacksAny(missing)) return { inspected, updated: false };
  // The confirm page withdraws a version under review before publishing its
  // own, and the approval starts over: not by default. Neither is asking again
  // for what the platform does not offer or the owner has taken off.
  const asked = !lacksAny(withoutAsked(missing, { dataDir: agent.dataDir, appId: inspected.appId }));
  if (inspected.pendingReview) {
    prompter.warn(t('应用有一个版本正在审核：补齐时飞书会先撤回它再提交新版本，审批要重新排队',
      'A version of the app is under review: adding what is missing withdraws it first and submits a new one, so the approval starts over'));
  } else if (asked) {
    prompter.info(t('这些之前申请过：飞书没有开放，或者后来在开放平台上去掉了。确实要用再补',
      'These were asked for before: Feishu/Lark does not offer them, or they were taken off in the developer console since. Add them only if you need them'));
  }
  if (!await prompter.confirm(t('打开飞书页面补上缺的？要你是这个应用的所有者或管理员', 'Open a Feishu/Lark page to add what is missing? You need to own or administer the app'),
    !inspected.pendingReview && !asked)) {
    return { inspected, updated: false };
  }
  let updated;
  try {
    updated = await registerApp({ plan: agent, prompter, scopes, mode: 'update', appId: inspected.appId, env, ...(register ? { register } : {}) });
  } catch (error) {
    if (!(error instanceof LarkRegistrationError)) throw error;
    prompter.warn(t(`应用没有更新（${error.code}）：${error.message}`, `The app was not updated (${error.code}): ${error.message}`));
    return { inspected, updated: false };
  }
  if (!updated) {
    prompter.info(t('跳过了，应用没有改动', 'Skipped; the app is unchanged'));
    return { inspected, updated: false };
  }
  return { inspected: await afterUpdate({ agent, prompter, larkCli, scopes, settleMs }) ?? inspected, updated: true };
}

// The app once its `update` page is confirmed, null when it cannot be read.
async function afterUpdate({ agent, prompter, larkCli, scopes, settleMs }) {
  const inspected = await step(prompter, t('飞书已确认，再核对一次', 'Confirmed; checking once more'),
    () => readSettled(() => readInstanceApp(larkCli, agent), scopes, settleMs).catch(() => null), t('飞书已确认', 'Feishu/Lark confirmed it'));
  if (!inspected) return null;
  const missing = missingConfig(scopes, inspected);
  saveAsked(agent.dataDir, { appId: inspected.appId, scopes, missing });
  if (lacksAny(missing)) reportConfirmed(prompter, inspected, missing);
  else prompter.success(t('权限和事件都齐了', 'It has every permission and event it needs'));
  return inspected;
}

// The owner authorizes OpenViking SuperAgent as a user again, for the user scopes
// the app has.
export async function reauthorizeOwner({ agent, prompter, larkCli, scopes = instanceScopes(agent), inspected = null, env = process.env }) {
  if (scopes.user.length === 0) return;
  await authorizeOwner({ prompter, larkCli, profile: agent.profile, scopes: grantedUserScopes(scopes, inspected), name: agent.displayName, env });
  prompter.success(t(`${agent.displayName} 已重新授权，运行中的实例会自动用上`, `${agent.displayName} is authorized again; the running instance picks it up by itself`));
}

// After an upgrade: the app gets what it lacks on one page, then the owner
// authorizes again if their login lacks scopes the app now has. Resolves with
// whether the app changed.
export async function updateLarkApp({ agent, prompter, larkCli, scopes = instanceScopes(agent), register = null, env = process.env }) {
  const { inspected, updated } = await completeLarkApp({ agent, prompter, larkCli, scopes, register, env });
  const lacking = await loginLacks(larkCli, agent, scopes, inspected);
  if (lacking.length) {
    prompter.info(t(`你给 ${agent.displayName} 的授权还缺 ${lacking.length} 个权限（${list(scopeFeatures(lacking))}），再授权一次`,
      `Your authorization of ${agent.displayName} lacks ${lacking.length} ${lacking.length === 1 ? 'permission' : 'permissions'} (${list(scopeFeatures(lacking))}); authorize it once more`));
    await reauthorizeOwner({ agent, prompter, larkCli, scopes, inspected, env });
  }
  return updated;
}

// The owner agrees, for the app the instance has: a page adds the permissions it
// was made without, and theirs authorizes it. Until both are done nothing has
// changed, so giving up on either goes back to the settings with the reason.
// `owner`: whose the instance was as far as the manifest knew.
export async function agreeLarkApp({ agent, owner = null, prompter, larkCli, register = null, env = process.env, settleMs = SETTLE_MS }) {
  const scopes = instanceScopes(agent);
  const { profile } = agent;
  const stays = (why) => new GoBack(t(`隐私授权没有改成同意：${why}`, `Privacy consent was not changed to agreed: ${why}`));
  let inspected;
  try {
    inspected = await step(prompter, t('核对应用的权限', 'Checking the app\'s permissions'), () => readInstanceApp(larkCli, agent), null);
    if (withoutAsked(missingConfig(scopes, inspected), { dataDir: agent.dataDir, appId: inspected.appId }).scopes.user.length) {
      const confirmed = await registerApp({
        plan: agent, prompter, scopes, mode: 'update', says: 'agree', appId: inspected.appId, env, ...(register ? { register } : {}) });
      if (!confirmed) throw stays(t('跳过了飞书页面', 'the Feishu/Lark page was skipped'));
      inspected = await afterUpdate({ agent, prompter, larkCli, scopes, settleMs }) ?? inspected;
    }
    const wanted = grantedUserScopes(scopes, inspected);
    const login = await larkCli.userScopes({ profile }).catch(() => null);
    if (wanted.some((scope) => !login?.includes(scope))) await authorizeOwner({ prompter, larkCli, profile, scopes: wanted, name: agent.displayName, env });
  } catch (error) {
    if (error instanceof GoBack) throw error;
    throw stays(error instanceof LarkRegistrationError ? registrationProblem(error) : error.message);
  }
  const ownerOpenId = await larkCli.userOpenId({ profile });
  if (!ownerOpenId) throw stays(t('授权完成了，但读不到是哪个账号', 'it was authorized, but not by an account that can be read'));
  if (owner && ownerOpenId !== owner) {
    prompter.warn(t('授权的不是原来的主人，机器人现在把授权的这个账号当作主人', 'Someone else than its owner authorized it; the bot takes that account as its owner now'));
  }
  prompter.success(t('隐私授权已改成同意', 'Privacy consent is now agreed'));
}

// The owner no longer agrees, for the app the instance has: their login is all
// that lets it act as them, so it is removed here, before the manifest says so.
// It also told whose the instance is, which the manifest has to keep from then
// on: { ownerOpenId }.
export async function declineLarkApp({ agent, prompter, larkCli }) {
  const { profile } = agent;
  const ownerOpenId = await larkCli.userOpenId({ profile }).catch(() => null);
  if (!ownerOpenId) {
    throw new GoBack(t(`隐私授权没有改：读不到你现在的飞书登录，认不出谁是主人。先运行 ovsa login lark ${agent.id} 授权一次，再回来改`,
      `Privacy consent was not changed: your current login cannot be read, so nothing tells who the owner is. Run ovsa login lark ${agent.id} once, then come back`));
  }
  await endOwnerLogin({ larkCli, profile });
  prompter.success(t('你的飞书登录已删除，它只剩机器人自己的权限', 'Your Feishu/Lark login is removed; only the bot\'s own access is left'));
  // Searching as itself is a permission the app was made without.
  const inspected = await readInstanceApp(larkCli, agent).catch(() => null);
  if (inspected && missingScopes(larkScopes('bot'), inspected.granted).tenant.includes('search:message')) {
    prompter.info(t(`它还不能用自己的身份搜消息，要用就运行 ovsa login lark ${agent.id} 补上这个权限`,
      `It cannot search messages as itself yet; ovsa login lark ${agent.id} adds that permission`));
  }
  return { ownerOpenId };
}

// Every Feishu/Lark instance checked at once, for setup's first menu and the
// instance's 飞书应用 setting: the ones that lack something this release asks for. An app that cannot be
// read is left out.
export async function checkLarkApps({ env, manifest }) {
  const agents = (manifest?.agents ?? []).filter((agent) => connectorsOf(agent).includes('lark') && agent.profile);
  const bin = agents.length ? env.LARK_CLI_BIN || manifest.env?.LARK_CLI_BIN || resolveLarkCli(env) : null;
  if (!bin) return [];
  const larkCli = new LarkCli(bin);
  const checked = await Promise.all(agents.map((agent) => larkNeeds({ agent, larkCli }).then(
    (needs) => (needs.count ? { agent, ...needs } : null), () => null)));
  return checked.filter(Boolean);
}

// canGoBack: ← while the code waits stops the login before anything is bound
// and rejects with GoBack.
// The login's errors and status lines, in this run's language.
function weixinError(error) {
  const text = {
    weixin_bad_verify_code: t('验证码格式无效', 'That verification code is malformed'),
    weixin_verify_code_blocked: t('验证码错误次数过多，请稍后重新扫码', 'Too many wrong codes; scan again later'),
    weixin_bound_elsewhere: t('微信端显示已绑定，但本地没有可用凭证', 'WeChat says this account is bound, but there are no credentials here'),
    weixin_login_timeout: t('微信扫码登录超时，请重新运行', 'The WeChat login timed out; run it again'),
  }[error?.code];
  return text ? Object.assign(new Error(text), { code: error.code }) : error;
}

export async function connectWeixin({ plan, prompter, canGoBack = false, heading = IM_LABELS.weixin }) {
  if (heading) prompter.section(heading);
  fs.mkdirSync(plan.dataDir, { recursive: true, mode: 0o700 });
  const state = new WeixinState(plan.dataDir);
  const controller = new AbortController();
  let wantBack;
  const back = new Promise((resolve) => { wantBack = resolve; });
  let scan = null;
  const login = loginWeixin({
    state,
    signal: controller.signal,
    showQr: (value, { refreshed }) => {
      scan?.stop();
      scan = showScan(prompter, {
        url: value,
        where: IM_LABELS.weixin,
        title: refreshed ? t('二维码过期了，换了一张：用手机微信扫码', 'The code expired, here is a new one: scan it with WeChat on your phone')
          : t('用手机微信扫码，并在手机上确认', 'Scan with WeChat on your phone, then confirm there'),
        onBack: canGoBack ? () => wantBack() : null,
      });
    },
    // `connected` is left to the line that follows the scan.
    say: (text, { kind, accountId } = {}) => {
      if (kind === 'connected') return;
      const said = {
        scanned: t('已扫码，请在手机上确认', 'Scanned; confirm on your phone'),
        'already-bound': t(`本地已有微信账号 ${accountId} 的凭证，无需重复绑定`, `WeChat account ${accountId} is bound here already`),
      }[kind] ?? text;
      if (!scan) { prompter.info(said); return; }
      scan.say(said);
      if (kind === 'scanned') scan.status(t('等待在手机上确认', 'Waiting for you to confirm on the phone'));
    },
    readVerifyCode: () => {
      scan?.stop();
      scan = null;
      return prompter.text(t('微信显示的验证码', 'The code WeChat shows'));
    },
  }).catch((error) => { throw weixinError(error); });
  try {
    if (await Promise.race([login.then(() => false), back.then(() => true)])) {
      // Let the login see it is stopped before its state closes.
      controller.abort();
      await login.catch(() => {});
      throw new GoBack();
    }
  } finally {
    scan?.stop();
    state.close();
  }
  prompter.success(t('微信已接好', 'WeChat is connected'));
}

// No runtime can run yet: the built-in Pi logs in to a model right here,
// in Pi's own screen, and setup carries on when it quits.
export async function loginPi({ prompter, env }) {
  prompter.info(t('打开内置的 Pi：输入 /login 选模型提供方并登录，完成后输入 /quit 回到这里。',
    'Opening the built-in Pi: type /login to pick a model provider and log in, then /quit to come back here.'));
  prompter.input.pause?.();
  await new Promise((resolve) => {
    const child = spawn(process.execPath, [managedPiBin()], { stdio: 'inherit', env });
    child.once('exit', resolve);
    child.once('error', resolve);
  });
}

// A listen judge's key is kept in the same secrets.env the daemon reads, so
// the judge can use it on every later start.
function secretsFile(env) {
  const configured = String(env.OV_SUPERAGENT_SECRETS_FILE || '').trim();
  if (configured) return configured;
  return (env.HOME || env.USERPROFILE) ? path.join(env.HOME || env.USERPROFILE, '.ov-superagent', 'secrets.env') : '';
}

function saveSecret(env, name, value) {
  const file = secretsFile(env);
  if (!file) throw new Error(t('找不到 HOME，无法保存密钥', 'HOME is not set, so the key cannot be saved'));
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const lines = text.split(/\r?\n/).filter((line) => line.trim() && !line.trim().startsWith(`${name}=`));
  lines.push(`${name}=${value}`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${lines.join('\n')}\n`, { mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch {}
  return file;
}

export function greet({ larkCliBin, profile, userId, text }) {
  return new LarkCli(larkCliBin).sendText({ profile, userId, text });
}

// Weixin delivers a bot's message only after the owner has written to it
// since the scan, so the bot cannot say hello first: the owner does.
export const weixinFirstMessage = () => t(
  '在微信里先给机器人发一句话（比如「你好」）：在那之前它没法主动找你，新邮件提醒也发不到微信。',
  'Send the bot a message on WeChat first (say "hi"): until then it cannot reach you there, not even with new-mail alerts.',
);

// How messages reach the bot is the one thing no API tells (the long
// connection, the message event, a published version, no other receiver),
// so the owner writes to it and the instance's own activity feed (loopback
// /api/activity) shows whether that arrived. The listener notes where the
// feed stands when made; wait(signal) resolves true once a Feishu/Lark
// message arrives after that, false when the signal aborts.
export async function larkMessageListener({ port, fetchImpl = globalThis.fetch, intervalMs = 2_000 }) {
  const feed = async (query) => {
    const response = await fetchImpl(`http://127.0.0.1:${port}/api/activity?${query}`, { signal: AbortSignal.timeout(5_000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return (await response.json()).activities ?? [];
  };
  const latest = async () => (await feed('limit=1'))[0]?.id ?? 0;
  let cursor = await latest().catch(() => null);
  const pause = (signal) => new Promise((resolve) => {
    const timer = setTimeout(resolve, intervalMs);
    signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
  });
  return {
    async wait(signal) {
      while (!signal.aborted) {
        try {
          // Without a starting point, what is there already does not count.
          if (cursor === null) cursor = await latest();
          else {
            const activities = await feed(`after=${cursor}&limit=100`);
            if (activities.some(({ kind, metadata }) => ['message.received', 'message.ignored'].includes(kind) && metadata?.source === 'lark')) return true;
            cursor = Math.max(cursor, ...activities.map(({ id }) => id));
          }
        } catch { /* Not answering yet; ask again. */ }
        await pause(signal);
      }
      return false;
    },
  };
}

// Why the owner's message may not have arrived. The page that makes a bot sets
// up its events; an app typed in was set up by hand.
const receivingChecklist = ({ id, cli, manual }) => [
  t('公司的飞书要管理员审核机器人，审核通过前收不到消息', 'An organization’s administrator may still have to approve the bot; until then it gets no messages'),
  ...(manual ? [
    t('开放平台「事件与回调」里，事件订阅方式是长连接，订阅了接收消息（im.message.receive_v1），并且改完发布了版本',
      'Under Events & Callbacks in the developer console, events come over the long connection, the message event (im.message.receive_v1) is subscribed, and a version was published after the change'),
    t('这个应用没有同时被别的程序用来收消息', 'No other program receives with this app'),
  ] : []),
  t(`运行 ${cli} logs ${id} 看飞书连接有没有报错`, `Run ${cli} logs ${id} for errors in the Feishu/Lark connection`),
];

// Waits until the owner's answer on Feishu/Lark is seen to arrive, a few
// minutes at most; s skips. Resolves true when it arrived.
async function confirmReceiving({ prompter, listener, greeted, name, id, cli, manual, timeoutMs = 180_000 }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let skipped = false;
  const wait = showWait(prompter, { stopKey: 's', stopLabel: t('跳过', 'skip'),
    label: greeted ? t(`${name} 在飞书里跟你打招呼了，去回它一下`, `${name} said hello on Feishu/Lark; go and answer it`)
      : t(`在飞书里搜「${name}」，给它发一句`, `Search for "${name}" on Feishu/Lark and message it`) });
  wait.pressed.then((pressed) => { if (pressed) { skipped = true; controller.abort(); } });
  let arrived;
  try {
    arrived = await listener.wait(controller.signal);
  } finally {
    clearTimeout(timer);
    wait.stop();
  }
  if (arrived) {
    prompter.success(t('收到你的回复了，飞书这条路是通的', 'Your answer arrived: Feishu/Lark gets through'));
    return true;
  }
  if (skipped) return false;
  prompter.warn(t('还没收到你的消息，可能是：', 'No message from you yet. It may be that:'));
  receivingChecklist({ id, cli, manual }).forEach((line, index) => prompter.write(`    ${index + 1}. ${line}\n`));
  return false;
}

export function greeting({ name, newInstance, primary, onboarding = false }) {
  if (onboarding) {
    return t(`「${name}」已连接飞书。请回复「你好」，确认消息能双向收发。`,
      `${name} is connected to Feishu/Lark. Reply "Hi" to check that messages work both ways.`);
  }
  const hello = newInstance
    ? t(`你好，我是 ${name}，已经在你的电脑上跑起来了。直接给我发消息就行。`, `Hi, I'm ${name}, now running on your computer. Just message me here.`)
    : t(`你好，我是 ${name}，现在也能在飞书里找到我了。`, `Hi, I'm ${name}; you can reach me here too now.`);
  return primary && !newInstance
    ? `${hello}${t('以后我主动找你的消息（比如新邮件提醒）会发到这里。', ' When I need to reach you on my own (new-mail alerts, say), it will be here.')}` : hello;
}

// No runtime can run yet: say why the installed ones cannot, and offer to log
// the built-in Pi in to a model here. Resolves with the runtimes, or with the
// code setup ends with: 0 when the owner goes to log in elsewhere first, which
// is no failure, and 1 on a machine that cannot be asked, where nothing was
// configured.
async function ensureRuntime({ prompter, env, detect, connect, live }, runtimes) {
  let detected = runtimes;
  while (!detected.some((runtime) => runtime.available)) {
    const installed = detected.filter((runtime) => runtime.bin && !runtime.builtIn);
    prompter.warn(installed.length ? t('这台机器上的 agent 现在都用不了：', 'No agent on this machine can run now:')
      : t('这台机器上还没有能干活的 agent', 'This machine has no agent to do the work yet'));
    const labelWidth = Math.max(0, ...installed.map((runtime) => width(runtime.label)));
    for (const runtime of installed) prompter.write(`      ${padEnd(runtime.label, labelWidth)}  ${runtime.note}\n`);
    const later = t(`装好并登录 Codex 或 Claude Code，再运行 ${displayCommand(env)} setup`, `Install and log in to Codex or Claude Code, then run ${displayCommand(env)} setup again`);
    if (!prompter.tty || !connect.pi) {
      prompter.info(later);
      return { code: 1 };
    }
    const next = await prompter.select(t('现在怎么办', 'What now'), [
      { label: t('用内置的 Pi，现在登录一个模型', 'Use the built-in Pi and log in to a model now'), value: 'pi',
        hint: t('在 Pi 里输入 /login，登录后 /quit 回到这里', 'type /login in Pi, then /quit to come back') },
      { label: t('先退出，我去登录 Codex 或 Claude Code', 'Quit; I will log in to Codex or Claude Code'), value: 'quit' },
    ], { back: false });
    if (next === 'quit') {
      prompter.info(later);
      return { code: 0 };
    }
    // Pi takes the whole screen while it runs.
    live?.release();
    await connect.pi({ prompter, env });
    live?.resume();
    prompter.redraw();
    detected = await step(prompter, t('再看一次有哪些 agent', 'Looking for agents again'), () => detect.search({ env }).all(),
      (again) => (again.some((runtime) => runtime.available) ? null : t('还是没有能用的 agent', 'Still no usable agent')));
  }
  return { runtimes: detected };
}

// ---------------------------------------------------------------------------
// A model route for a DeepSeek Harness instance that has none
// ---------------------------------------------------------------------------

// DSH serves the model routes in its own settings document
// (`<dataDir>/dsh/home/profiles/sdk/cordis.patch.yml`). A fresh instance has
// none, and `dsh` alone resolves to the built-in `deepseek-official` route,
// which serves zero models without DEEPSEEK_API_KEY: setup accepting that
// runtime silently is how the owner's first instance ended in a restart loop
// (D6, 2026-11-07). The wizard below adds one route before the instance is
// saved, and the manifest names it.

// `dsh:<route>/<model>` is the only spelling that resolves back to the DSH
// runtime. A bare `route/model` is owned by no runtime, so
// `resolveRuntimeModelTarget` answers the DEFAULT runtime (codex) for it and the
// daemon would start the wrong agent; `dsh` alone resolves to the built-in
// route, not to the one this setup just added.
function qualifiedDshModel(route) {
  const value = `dsh:${route}`;
  return resolveRuntimeModelTarget(value).runtime === 'dsh' ? value : null;
}

// The model the manifest carries.
//
// A route this run added is named in full. Otherwise the chosen runtime's value
// is used, with two DSH-specific rules: a route out of the instance's own DSH
// home replaces the bare `dsh` alias (which resolves to the built-in route --
// the owner's restart loop), and an existing `dsh:`-qualified value (a `/model`
// choice) survives re-picking the DSH runtime untouched.
const BARE_DSH_MODELS = Object.freeze(['dsh', 'deepseek-harness']);

function manifestModel(state, current) {
  const draft = state.dshModel;
  if (draft) return qualifiedDshModel(`${draft.route}/${draft.model}`) ?? state.runtime.model;
  const runtime = state.runtime;
  if (!BARE_DSH_MODELS.includes(runtime.model)) return runtime.model;
  const existing = current?.model;
  if (typeof existing === 'string' && existing.startsWith('dsh:')) return existing;
  if (runtime.probedHome && runtime.route) return qualifiedDshModel(runtime.route) ?? runtime.model;
  return runtime.model;
}

// What to run later when no route was added here. Adding is the menu's job now
// (the flag form is gone), so the hint is the one command that opens it, plus
// what to pick once it does. `draft` is only there for the caller that had a
// draft in hand; the hint no longer prints field values, because the wizard
// will ask for them.
function dshModelHint({ env, state }) {
  const cli = displayCommand(env);
  const instance = state.id ? ` --instance ${state.id}` : '';
  return t(
    `补一个 model route：${cli} dsh model${instance}\n`
    + `  在菜单里选「添加 model」，按提示填网关地址、protocol、model id 和 credential`
    + `（和 ovsa setup 一样，写入前先用临时 DSH 验证）`,
    `Add a model route: ${cli} dsh model${instance}\n`
    + `  pick "Add a model" in the menu and answer the same questions ovsa setup asks`
    + ` (gateway URL, protocol, model id, credential; checked against a temporary DSH first)`);
}

// The routes an instance's own DSH home serves, or '' when there are none.
async function probeInstanceRoutes(ctx, state) {
  if (!ctx.detect.dsh || !state.dataDir) return '';
  try {
    const probed = await ctx.detect.dsh({
      env: ctx.probeEnv, dataDir: state.dataDir, dshHomeMode: state.dshHomeMode, homeDir: ctx.homeDir,
    });
    return typeof probed?.route === 'string' ? probed.route : '';
  } catch {
    return '';
  }
}

// The runtime hint an existing instance's own home produced, so the runtime
// list reads as configured instead of "no route".
function instanceRouteNote(route) {
  return t(`model route ${route}（实例自己的 DSH 配置）`, `model route ${route} (from the instance’s own DSH configuration)`);
}

// Re-read one existing instance's DSH routes from its own home, the way
// `ovsa dsh model list` starts a control process against it. Detection probed a
// throwaway home, so without this a configured instance would report "no route"
// even though its turns work.
async function refreshDshRoutes({ prompter, env, homeDir, detect, current, runtimes }) {
  const at = runtimes.findIndex((runtime) => runtime.id === 'dsh');
  if (at < 0 || !current?.dataDir || typeof detect.dsh !== 'function') return runtimes;
  const model = String(current.model ?? '');
  if (model !== 'dsh' && model !== 'deepseek-harness' && !model.startsWith('dsh:')) return runtimes;
  if (!fs.existsSync(dshHomePath({ dataDir: current.dataDir, mode: current.dshHomeMode, homeDir }))) return runtimes;
  let refreshed;
  try {
    refreshed = await step(prompter,
      t(`读取实例 ${current.id} 自己的 DSH model route`, `Reading the DSH model routes of instance ${current.id}`),
      () => detect.dsh({ env, dataDir: current.dataDir, dshHomeMode: current.dshHomeMode, homeDir }),
      (runtime) => (runtime.route
        ? t(`model route：${runtime.route}`, `model route: ${runtime.route}`)
        : t('实例自己的 DSH 里现在没有能服务 model 的 route', 'the instance’s own DSH serves no model route right now')));
  } catch (error) {
    prompter.warn(t(`读不了实例自己的 DSH 配置：${error.message}`,
      `Could not read the instance’s own DSH configuration: ${error.message}`));
    return runtimes;
  }
  if (!refreshed?.available) return runtimes;
  // `probedHome` records where the route came from, so the manifest decision
  // can tell "the instance really serves this" from a throwaway probe.
  const noted = { ...refreshed, probedHome: current.dataDir, note: refreshed.route ? instanceRouteNote(refreshed.route) : refreshed.note };
  return runtimes.map((runtime, index) => (index === at ? noted : runtime));
}

// The add-model step a DSH choice with no usable route gets. Skipped quietly on
// a non-interactive run (it prints the command instead of asking), and it never
// writes anything: the draft lives in `state.dshModel` until the instance is
// saved.
async function ensureDshModel(ctx, state) {
  const { prompter } = ctx;
  const runtime = state.runtime;
  if (runtime?.model !== 'dsh' || runtime.kept) {
    // Another runtime replaced the DSH choice: a DSH draft means nothing now.
    if (runtime?.model !== 'dsh') state.dshModel = null;
    return;
  }
  if (state.dshModel) return;
  let route = typeof runtime.route === 'string' ? runtime.route : null;
  if (route === null) return;
  if (route === '' && state.dataDir && fs.existsSync(dshHomePath({ dataDir: state.dataDir, mode: state.dshHomeMode, homeDir: ctx.homeDir }))) {
    // A directory that already served DSH keeps its routes there (an instance
    // being re-created over an older home, or one configured with
    // the menu after a setup that had no route). Read once: going
    // back and forth must not start a DSH process per visit, and the runtime
    // entry already carries the answer when the edit flow probed it.
    if (state.dshProbedHome !== state.dataDir && runtime.probedHome !== state.dataDir) {
      state.dshProbedHome = state.dataDir;
      const spinning = prompter.spin(t('读一下实例自己的 DSH model route', 'Reading the instance’s own DSH model routes'));
      state.dshHomeRoute = await probeInstanceRoutes(ctx, state);
      if (state.dshHomeRoute) spinning.succeed(t(`model route：${state.dshHomeRoute}`, `model route: ${state.dshHomeRoute}`));
      else spinning.stop();
    }
    route = state.dshHomeRoute ?? '';
    if (route) state.runtime = { ...runtime, route, probedHome: state.dataDir };
  }
  if (route) return;
  const hint = dshModelHint({ env: ctx.env, state });
  if (!prompter.tty) {
    // An unattended run must not save a runtime that cannot serve a turn.
    prompter.info(hint);
    throw new Error(t('DeepSeek Harness 没有可用模型，未保存任何改动。',
      'DeepSeek Harness has no usable model; nothing was saved.'));
  }
  prompter.warn(t(`DeepSeek Harness 现在没有能服务 model 的 route${runtime.note ? `（${runtime.note}）` : ''}：这样保存的实例启动后会反复重启。`,
    `DeepSeek Harness has no model route that serves a model${runtime.note ? ` (${runtime.note})` : ''}: an instance saved now would restart in a loop.`));
  if (!await prompter.confirm(t('现在添加一个 model route？', 'Add a model route now?'), true)) {
    prompter.info(hint);
    throw new Error(t('DeepSeek Harness 没有可用模型，未保存任何改动。',
      'DeepSeek Harness has no usable model; nothing was saved.'));
  }
  const draft = await collectDshModelDraft({
    prompter,
    bin: runtime.bin || 'dsh',
    env: ctx.probeEnv,
    validate: ctx.dshTools.validate,
    onDecline: () => prompter.info(dshModelHint({ env: ctx.env, state })),
  });
  if (!draft) {
    throw new Error(t('DeepSeek Harness 没有可用模型，未保存任何改动。',
      'DeepSeek Harness has no usable model; nothing was saved.'));
  }
  state.dshModel = draft;
  prompter.info(t(`保存实例时把它写进 ${dshSettingsDocument(state.dataDir, { dshHomeMode: state.dshHomeMode, homeDir: ctx.homeDir })}`,
    `It is written to ${dshSettingsDocument(state.dataDir, { dshHomeMode: state.dshHomeMode, homeDir: ctx.homeDir })} when the instance is saved`));
}

// Label/value rows: a box on a colour terminal, indented lines otherwise.
function table(prompter, title, rows) {
  const keyWidth = Math.max(...rows.map(([key]) => width(key)));
  if (prompter.fancy) {
    // The border and its padding take six columns, and the last one stays free.
    const lines = rows.flatMap(([key, value]) => wrapText(value, prompter.columns - keyWidth - 9)
      .map((row, index) => `${prompter.s.gray(padEnd(index ? '' : key, keyWidth))}  ${row}`));
    prompter.write(`\n${box(lines, { output: prompter.output, env: prompter.env, title })}\n`);
    return;
  }
  prompter.write(`\n${title}${t('：', ':')}\n${rows.map(([key, value]) => `  ${padEnd(key, keyWidth)}  ${value}`).join('\n')}\n`);
}

// Turns starting at login on, and resolves with why it could not be, or null.
// It is not asked: the first instance turns it on, and `autostart disable`
// turns it off for good, as nothing here turns it on again.
async function enableAutostart({ env, homeDir, control }) {
  let said = '';
  try {
    const code = await control.autostart(['enable'], { env, homeDir, output: { write: (text) => { said += text; } } });
    return code === 0 ? null : said.trim() || t('没有完整开启', 'not fully enabled');
  } catch (error) {
    return String(error.message).split('\n')[0];
  }
}

// The language comes first, before the boat even, as everything after it
// is said in it. Chinese unless chosen; on a terminal whose locale is not
// Chinese it is asked (see i18n.mjs), and kept for later commands when the
// owner chose it here.
async function chooseLanguage({ prompter, env, flag, persist = true }) {
  const choice = languageChoice({ env, flag });
  setLanguage(choice.language);
  if (choice.settled ? !choice.explicit : !prompter.tty) return;
  const codes = Object.keys(LANGUAGES);
  const chosen = choice.settled ? choice.language : await prompter.select('Language / 语言',
    codes.map((code) => ({ label: LANGUAGES[code], value: code })), { initial: codes.indexOf(choice.language), back: false });
  setLanguage(chosen);
  if (persist) saveLanguage(chosen, env);
}

// The boat sails above the whole setup on a colour terminal; whatever ends
// the setup, the terminal gets its whole screen back.
export async function setupCommand(options = {}) {
  const { prompter, env = process.env, banner = openingBanner, lang = null } = options;
  await chooseLanguage({ prompter, env, flag: lang, persist: options.persistLanguage });
  const live = prompter.fancy ? await banner({ output: prompter.output, input: prompter.input, env, version: releaseInfo().version }) : null;
  // What the first pass learned (the detected agents), kept when ← goes all
  // the way back to 要做什么 and setup starts over.
  const memo = {};
  // OV users an administrator key created in this run, across starting over.
  const registrations = new OVRegistrations();
  prompter.pageTop = () => live?.top() ?? null;
  try {
    for (;;) {
      const pendingOV = new Set();
      try {
        return await setupFlow({ ...options, live, memo, pendingOV, registrations });
      } catch (error) {
        if (!(error instanceof StartOver)) throw error;
      } finally {
        for (const file of pendingOV) fs.rmSync(file, { force: true });
      }
    }
  } finally {
    // Saved, cancelled or failed: a user created here that no saved instance
    // uses is deleted again, or named for the owner to remove.
    const { failed, pending } = await registrations.discard({ fetchImpl: options.fetchImpl ?? globalThis.fetch });
    if (pending.length) {
      prompter.warn(t(`OpenViking 还在删除这次 setup 创建但没有用上的用户 ${pending.join('、')}，删完之前同名用户无法再创建，稍后再重试 setup`,
        `OpenViking is still deleting the users this setup created and did not use: ${pending.join(', ')}. Until it is done the name cannot be created again; retry setup in a moment`));
    }
    if (failed.length) {
      prompter.warn(t(`OpenViking 里留下了这次 setup 创建但没有用上的用户 ${failed.join('、')}，请管理员删除`,
        `This setup created OpenViking users it did not use and could not delete: ${failed.join(', ')}. Ask an administrator to remove them`));
    }
    prompter.navigable = false;
    prompter.pageTop = null;
    live?.release();
  }
}

// How setup connects each IM and runs the instance. A caller that is not a
// terminal passes its own, without what only a terminal can do (console/setup.mjs).
export const setupConnect = Object.freeze({ lark: connectLark, weixin: connectWeixin, telegram: connectTelegram, slack: connectSlack, qq: connectQQ, onebot: connectOneBot, dingtalk: connectDingTalk, email: askEmail, greet, pi: loginPi });
export const setupControl = Object.freeze({ start: startCommand, restart: restartCommand, autostart: autostartCommand });

async function setupFlow({
  prompter,
  env = process.env,
  homeDir = platformHomeDir(env) || os.homedir(),
  fetchImpl = globalThis.fetch,
  detect = { search: searchRuntimes, openViking: detectOpenViking, larkApps: checkLarkApps, dsh: detectDsh },
  updates = { plan: planRuntimeUpdate, run: runRuntimeUpdate },
  suggest = suggestInstance,
  dshModels = null,
  configureOV = configureOpenViking,
  soul = null,
  connect = setupConnect,
  control = setupControl,
  listen = larkMessageListener,
  allocate = allocatePort,
  live = null,
  memo = {},
  pendingOV = new Set(),
  registrations,
  agree = askConsent,
}) {
  const out = (text) => prompter.write(text);
  const cli = displayCommand(env);
  // The manifest is read before detection: a binary path pinned there is what the
  // daemon runs, so the probe has to see it too.
  const { path: configPath, value: manifest } = readManifest(env);
  const others = manifest?.agents?.length > 0;
  const probeEnv = detectionEnv(env, manifest);
  // What takes a while starts here and is waited for where its answer is
  // needed, by which time it is mostly there: the agents on this machine, and
  // which Feishu/Lark apps lack what this release needs (after an upgrade).
  memo.search ??= detect.search({ env: probeEnv });
  memo.lacking ??= others && detect.larkApps ? detect.larkApps({ env, manifest }).catch(() => []) : Promise.resolve([]);
  if (memo.mark === undefined) {
    if (!prompter.fancy) out('OpenViking SuperAgent setup\n');
    memo.mark = prompter.mark();
  } else {
    prompter.rewind(memo.mark);
  }
  // ← and → move between the questions, until something outside is confirmed.
  prompter.navigable = prompter.tty;
  const current = await chooseTarget(prompter, manifest, memo.lacking);
  if (current === 'remove') {
    try {
      return await removeInstance({ prompter, manifest, configPath, env, control });
    } catch (error) {
      if (error instanceof GoBack) throw new StartOver();
      throw error;
    }
  }
  const looking = () => t('看看这台机器上有哪些 agent', 'Looking for the agents on this machine');
  // Every agent on this machine. An instance on DSH keeps its model routes in
  // its own DSH home; the search used a throwaway one and cannot see them.
  let found = null;
  const runtimesHere = () => (found ??= ready(prompter, memo.search.all(), looking())
    .then((runtimes) => refreshDshRoutes({ prompter, env: probeEnv, homeDir, detect, current, runtimes })));
  // Real DSH plumbing unless a caller (tests) replaced a piece of it.
  const dshTools = { validate: validateDshModelDraft, write: writeDshModelDraft, ...(dshModels ?? {}) };
  const ctx = {
    prompter, out, env, probeEnv, homeDir, fetchImpl, current, connect, detect, dshTools, runtimes: runtimesHere,
    soul: soul ?? { read: (input) => readOVSoul({ ...input, fetchImpl }), write: (input) => writeOVSoul({ ...input, fetchImpl }) },
    menu: Boolean(current), startOver: others, notes: [], agree,
    agents: manifest?.agents ?? [],
    larkNeeds: current
      ? (await ready(prompter, memo.lacking, t('核对飞书应用', 'Checking the Feishu/Lark app'))).find((needs) => needs.agent.id === current.id) ?? null : null,
  };
  const state = initialState({ current, runtime: current ? savedRuntime(current) : null });
  if (state.runtime?.id === 'dsh') state.runtime = runtimeOf(current, await ctx.runtimes());
  const port = current ? current.port : await allocate(manifest);
  // The connection this run chose (a new instance's, or a changed one), kept
  // for the next instance once the manifest is saved.
  let ov = null;
  ctx.editOV = async () => {
    const pending = new Set();
    try {
      let detected;
      let target;
      // A user OV would not make sends the owner back to the connections.
      for (;;) {
        detected = await configureOV({ prompter, env, homeDir, fetchImpl, detect: detect.openViking,
          preferredConfigPath: state.ovConfig, title: null, canGoBack: true,
          leaveTo: t('返回实例设置', 'Back to instance settings'),
          taken: takenIdentities({ agents: manifest.agents, exclude: current.id, homeDir }), instanceId: current.id });
        try {
          target = await prepareInstanceOpenViking({
            agent: { ...current, ovConfig: state.ovConfig }, detected, pending, env, homeDir, fetchImpl, registrations,
            detect: detect.openViking, reserved: new Set(manifest.agents.map(({ ovConfig }) => ovConfig)),
          });
          break;
        } catch (error) {
          if (!(error instanceof OVRegistrationError)) throw error;
          warnRegistration(prompter, error);
        }
      }
      if (target !== state.ovConfig && pendingOV.has(state.ovConfig)) {
        fs.rmSync(state.ovConfig, { force: true });
        pendingOV.delete(state.ovConfig);
      }
      for (const file of pending) pendingOV.add(file);
      pending.clear();
      if (target !== state.ovConfig) ov = detected;
      state.ovConfig = target;
      // Another OpenViking, not only another key: whether the conversation so
      // far goes along is asked every time (ov-switch.mjs).
      const cost = target === current.ovConfig ? null : await ovSwitchCost({ dataDir: current.dataDir, configPath: target, fetchImpl });
      state.ovSwitch = cost ? { identity: cost.identity, history: await askOVSwitch(prompter, cost) } : null;
    } finally {
      for (const file of pending) fs.rmSync(file, { force: true });
    }
  };
  const checkOV = async () => {
    const checked = await detect.openViking({ env, homeDir, fetchImpl, configPath: state.ovConfig });
    if (!checked?.usable) {
      throw new Error(t(`OpenViking (${state.id}) 不可用：${checked?.reason ?? '检查失败'}。请恢复服务后再接入 IM。`,
        `OpenViking (${state.id}) is unavailable: ${checked?.reason ?? 'check failed'}. Restore the service before connecting IMs.`));
    }
    return checked;
  };
  ctx.checkOV = checkOV;
  // The new instance's own OpenViking config, for its name and this connection;
  // going back to change the connection writes it again.
  let prepared = null;
  const prepareOV = async ({ reuse = null, target = null } = {}) => {
    if (prepared?.id !== state.id || prepared?.ov !== ov || (target && target !== state.ovConfig)) {
      for (const file of pendingOV) fs.rmSync(file, { force: true });
      pendingOV.clear();
      state.ovConfig = target ?? availableInstanceOvConfig(env, state.id, new Set(manifest?.agents.map(({ ovConfig }) => ovConfig)));
      const config = reuse ?? await instanceOvConfig({ detected: ov, instanceId: state.id, fetchImpl, registrations });
      writeInstanceOvConfig({ config, target: state.ovConfig, exclusive: true });
      pendingOV.add(state.ovConfig);
      prepared = { id: state.id, ov };
    }
    await checkOV();
  };
  const nameInstance = (options) => {
    const { id, displayName } = suggest(manifest, options);
    Object.assign(state, newInstancePaths(id, env, homeDir), { displayName });
  };
  let taken = [];
  // What a new instance is in this OpenViking follows from the connection
  // without a question: its name, its own config, and its role. A soul that is
  // there already is the role; without one it starts as an AI colleague, which
  // the owner can change in setup later.
  const settleOV = async () => {
    // Names in use elsewhere: an instance on another machine may live with the
    // same OpenViking user, and a removed one leaves its data on this one.
    taken = [...dataLeftBehind(env), ...(ov.identity?.mode === 'key' ? await knownInstances(ov, { fetchImpl }) : [])];
    if (!state.id || taken.includes(state.id)) nameInstance({ taken });
    for (let left = 3; ; left -= 1) {
      try {
        await prepareOV();
        break;
      } catch (error) {
        // OpenViking has a user of that name already: another name will do.
        if (!(error instanceof OVRegistrationError && error.taken && left > 0)) throw error;
        taken.push(state.id);
        nameInstance({ taken });
      }
    }
    // Two instances of this machine on one OpenViking user: the new one gets a
    // soul of its own, a copy, so that changing its role leaves the other's alone.
    const shared = Boolean(ov.sharedWith);
    let kept = null;
    try {
      const text = await ctx.soul.read({ configPath: state.ovConfig, uri: OV_SOUL_URI });
      if (text.trim()) kept = { text, ...seededSoul(text), role: soulRole(text) };
    } catch (error) {
      kept = {};
      prompter.warn(t(`读不到 OpenViking 里的角色设定，先不改它：${error.message}`, `Could not read the role in OpenViking, so it is left as it is: ${error.message}`));
    }
    state.persona = kept?.role ?? ROLE_PRESETS[0];
    state.presetRole = kept ? kept.role ?? null : state.persona;
    state.soulUri = shared ? ownSoulUri(state.id) : OV_SOUL_URI;
    state.soulText = !kept ? rolePresetText(state.persona) : shared && kept.text ? withNamePlaceholder(kept.text) : null;
    // The assistant this soul was written for comes back under its own name.
    if (kept?.name && !shared && kept.name !== state.displayName) {
      nameInstance({ taken, name: kept.name });
      await prepareOV();
    }
  };
  const chooseOV = async () => {
    for (;;) {
      ov = await configureOV({ prompter, env, homeDir, fetchImpl, detect: detect.openViking, title: null,
        canGoBack: others, previous: ov, taken: takenIdentities({ agents: manifest?.agents ?? [], homeDir }), instanceId: state.id });
      state.memoryPage = ovMemoryPage(ov.config?.url ?? ov.url, { fetchImpl });
      try {
        await ready(prompter, settleOV(), t('准备它的记忆', 'Preparing its memory'));
        return;
      } catch (error) {
        // A user OV would not make sends the owner back to the connections.
        if (!(error instanceof OVRegistrationError)) throw error;
        warnRegistration(prompter, error);
      }
    }
  };

  const updateLog = ({ id: runtimeId }) => path.join(superagentHome(env), 'logs', `update-${runtimeId}.log`);

  // The agent that does the work is the first one that can run, and is not
  // asked about. Codex and Claude Code are brought up to date on the way: in the
  // background, or here and now when the daemon cannot run the one there is.
  // False when it stays too old.
  const keepUpdated = async (runtime) => {
    memo.plan ??= updates.plan(runtime, { env: probeEnv, fetchImpl });
    const plan = await ready(prompter, memo.plan, t(`看看 ${runtime.label} 是不是最新的`, `Checking whether ${runtime.label} is current`));
    if (!plan) return true;
    const { from, latest, command, off } = plan;
    const old = belowMinimum(runtime);
    const how = command ? t(`，更新用 ${command.text}`, `; update it with ${command.text}`) : '';
    const tooOld = t(`${runtime.label} ${from} 太旧，跑不了${how}`, `${runtime.label} ${from} is too old to run${how}`);
    if (off || !command) {
      if (old) prompter.warn(tooOld);
      else if (!off) prompter.info(t(`${runtime.label} 是 ${from}，最新是 ${latest}，旧版本可能用不了新 model`, `${runtime.label} is ${from} and ${latest} is out; an old one may be refused the newer models`));
      return !old;
    }
    const update = () => updates.run(plan, { env: probeEnv, logFile: updateLog(runtime) });
    if (!old) {
      prompter.info(t(`${runtime.label} 是 ${from}，正在后台更新到 ${latest}`, `${runtime.label} is ${from}; updating it to ${latest} in the background`));
      memo.updating ??= new Map();
      if (!memo.updating.has(runtime.id)) memo.updating.set(runtime.id, { from, done: update() });
      return true;
    }
    const result = await updateResult(prompter, update(), { label: t(`${runtime.label} ${from} 太旧，正在更新`, `${runtime.label} ${from} is too old; updating it`),
      stopLabel: t('不等了', 'do not wait') });
    if (result && !belowMinimum({ ...runtime, version: result.version })) {
      prompter.success(t(`${runtime.label} 已更新到 ${result.version}`, `${runtime.label} is now ${result.version}`));
      return true;
    }
    prompter.warn(result ? t(`${tooOld}。这次没更新成，原因在 ${shortenHome(updateLog(runtime), homeDir)}`,
      `${tooOld}. It could not be updated now; the reason is in ${shortenHome(updateLog(runtime), homeDir)}`) : tooOld);
    return false;
  };
  const pickRuntime = async () => {
    for (;;) {
      const runtime = await ready(prompter, memo.search.best(), looking());
      if (runtime && await keepUpdated(runtime)) {
        state.runtime = runtime;
        break;
      }
      let runtimes = await ready(prompter, memo.search.all(), looking());
      if (runtime) {
        runtimes = runtimes.map((other) => (other.id === runtime.id
          ? { ...other, available: false, note: t('版本太旧', 'too old') } : other));
      } else {
        const ensured = await ensureRuntime({ prompter, env: probeEnv, detect, connect, live }, runtimes);
        if (ensured.code !== undefined) return ensured.code;
        runtimes = ensured.runtimes;
      }
      memo.search = foundRuntimes(runtimes);
      memo.plan = null;
    }
    await ensureDshModel(ctx, state);
    return null;
  };

  // The instance as the manifest will hold it.
  const build = (emailAccounts = mailPlan(state).list) => {
    const agent = {
      ...(current ?? {}),
      id: state.id,
      displayName: state.displayName,
      channel: state.channel,
      connectors: state.connectors,
      dataDir: state.dataDir,
      workspace: state.workspace,
      model: manifestModel(state, current),
    };
    // Setup pins the address: new instances take the uppercase default, while
    // an old manifest that omitted it keeps the lowercase address it used.
    // TODO(2027-03-31): Remove this implicit legacy pin no later than this date;
    // explicit soulUri values remain untouched as user configuration.
    agent.soulUri = current ? current.soulUri ?? LEGACY_OV_SOUL_URI : state.soulUri;
    // Setup only runs the dsh found on this machine (PATH or DSH_BIN). A
    // console-pinned managed copy is dropped once setup saves the instance.
    delete agent.dshVersion;
    if (state.runtime?.id === 'dsh') {
      agent.dshHomeMode = state.dshHomeMode;
      agent.dshSkillRoots = [...state.dshSkillRoots];
    } else {
      delete agent.dshHomeMode;
      delete agent.dshSkillRoots;
    }
    // The soul lives only in OpenViking; older manifests may still carry role.
    delete agent.role;
    if (state.connectors.includes('lark')) agent.profile = current?.profile ?? `superagent-${state.id}`;
    else delete agent.profile;
    if (larkBotOnly(state)) agent.larkMessageAccess = 'bot';
    else delete agent.larkMessageAccess;
    // A bot-only bot has no user login to tell its owner by: it keeps who
    // confirmed the new app's page, or whose login the app had.
    if (larkBotOnly(state) && state.larkOwnerOpenId) agent.larkOwnerOpenId = state.larkOwnerOpenId;
    else delete agent.larkOwnerOpenId;
    agent.ovConfig = state.ovConfig;
    // Retired OpenViking options: peers are gone, and remember is always on.
    delete agent.ovRecallScope;
    delete agent.ovRemember;
    // Retired switches: staged replies, natural writing and explicit silence are always on.
    delete agent.stagedReplies;
    delete agent.naturalWriting;
    delete agent.explicitSilence;
    Object.assign(agent, state.switches);
    // The default listen level is saved in listen.json instead.
    delete agent.groupAddressedOnly;
    // Keep a console-selected runtime across unrelated setup edits. Replacing
    // or removing it must never leave two active sources in the manifest.
    delete agent.listenJudge;
    delete agent.listenJudgeRuntime;
    if (state.judge?.source) agent.listenJudgeRuntime = state.judge;
    else if (state.judge) agent.listenJudge = state.judge;
    // How inputs reach the model (agents[].scheduler), chosen once, for a new
    // instance: workers on a runtime workers run on, legacy elsewhere. An edit
    // keeps what the instance has, set here or by hand. Without the field the
    // manifest defaults to workers.
    if (!current) agent.scheduler = WORKER_RUNTIMES.includes(state.runtime?.id) ? 'workers' : 'legacy';
    if (emailAccounts.length) agent.emailAccounts = emailAccounts;
    else delete agent.emailAccounts;
    if (agent.channelNames) {
      const kept = new Set([...state.connectors, ...state.mail.kept.map(({ id }) => id)]);
      agent.channelNames = Object.fromEntries(Object.entries(agent.channelNames).filter(([id]) => kept.has(id)));
      if (!Object.keys(agent.channelNames).length) delete agent.channelNames;
    }
    const consent = state.connectors.includes('lark') ? agreedConsent(state) : null;
    if (consent) agent.privacyConsent = consent;
    else delete agent.privacyConsent;
    return withDefaultTempDir(agent, { OV_SUPERAGENT_TEMP_DIR: env.OV_SUPERAGENT_TEMP_DIR ?? manifest?.env?.OV_SUPERAGENT_TEMP_DIR });
  };
  // The IMs this run connects: the new ones, and Feishu again for another app.
  const toConnect = () => {
    const before = current ? connectorsOf(current) : [];
    return ims(state).filter((im) => !before.includes(im) || (im === 'lark' && larkSource(state, current) !== 'keep'));
  };
  // Where the runtime was found. One an instance keeps has its place already.
  const pinned = () => (state.runtime.searched === false ? {} : {
    ...(state.runtime.binEnv && state.runtime.bin ? { [state.runtime.binEnv]: state.runtime.bin } : {}),
    ...(state.runtime.id === 'deerflow' && (probeEnv.DEER_FLOW_CONFIG_PATH || probeEnv.DEERFLOW_CONFIG)
      ? { DEER_FLOW_CONFIG_PATH: probeEnv.DEER_FLOW_CONFIG_PATH || probeEnv.DEERFLOW_CONFIG }
      : {}),
  });
  const manifestWith = (agent) => (current
    ? withChangedInstance(manifest, agent, pinned()) : withInstance(manifest, { ...agent, port }, pinned()));
  // The whole instance is known before any page opens, so a manifest the daemon
  // would reject fails here rather than after the owner confirmed two of them.
  const problem = (agent) => {
    try { validateManifest(configPath, manifestWith(agent)); return null; } catch (error) { return error.message; }
  };

  const askFirstIm = async () => {
    const choices = firstImChoices();
    state.channel = await prompter.select(t('在哪里和它聊天', 'Where to chat with it'), choices, {
      initial: Math.max(0, choices.findIndex(({ value }) => value === state.channel)), label: t('聊天', 'Chat'),
    });
    state.connectors = [state.channel];
  };
  // Feishu's bot is made on a page, which asks for what the owner agrees to here.
  const askAgreement = async () => {
    const meetings = defaultMeetingNotes(state, state.persona, ctx.agents);
    const agreed = state.channel === 'lark' ? await agree(prompter, { role: state.persona, runtime: runtimeName(state), meetings }) : null;
    state.larkApp = agreed ? { source: 'create', ...agreed } : null;
    if (agreed) note(ctx, consentLater(agreed.access));
    // Meeting notes are read as the owner.
    state.switches.meetingNotes = meetings && !larkBotOnly(state);
    state.listen = newListenLevel(state.persona);
    const wrong = problem(build());
    if (wrong) throw new Error(wrong);
  };
  const steps = [
    { ask: chooseOV },
    { ask: pickRuntime, once: true },
    { ask: askFirstIm },
    { ask: askAgreement },
  ];
  const run = {};
  const page = {};
  const original = current ? Object.fromEntries(settingsFor(state).map(({ key, shown }) => [key, shown(state, ctx)])) : null;
  let newIms;
  let larkCliBin;
  let agent;
  let plan;
  let lark = null;
  const resolveNewProfile = async (value, profiles = []) => {
    const displayName = larkDisplayName(value) || state.displayName;
    const { paths, target } = newLarkInstance({
      name: displayName, fallback: state.id, agents: ctx.agents, taken, profiles, pendingOV, env, homeDir,
    });
    if (paths.id !== state.id || target !== state.ovConfig) {
      const config = readOVConfig(state.ovConfig);
      const newUser = paths.id !== state.id && ov.identity?.mode !== 'register' && requestNamesUser(ov.authMode, config);
      Object.assign(state, paths);
      if (ov.sharedWith) state.soulUri = ownSoulUri(state.id);
      await prepareOV({ reuse: newUser ? null : config, target });
      if (newUser && state.soulText) {
        const existing = await ctx.soul.read({ configPath: state.ovConfig, uri: state.soulUri });
        if (existing.trim()) state.soulText = null;
      }
    }
    state.displayName = displayName;
    Object.assign(plan, { id: state.id, dataDir: state.dataDir, displayName });
    const next = build();
    const wrong = problem(next);
    if (wrong) throw new Error(wrong);
    return next.profile;
  };
  // The questions, then the pages to confirm and the codes to scan. ← while one
  // of those waits comes back to the questions; its pending OV config can still
  // be removed. Once it is confirmed (an app made, an account bound) it cannot.
  for (;;) {
    prompter.navigable = prompter.tty;
    if (current) {
      // A Feishu/Lark instance without consent, or with consent to an older
      // notice, is asked before anything else is changed; ← there goes back
      // to 要做什么, as ← on the list of settings does.
      if (state.connectors.includes('lark') && consentOutdated(agreedConsent(state)) && !page.consented) {
        page.consented = true;
        try {
          await askLarkConsent(ctx, state);
        } catch (error) {
          throw error instanceof GoBack ? new StartOver() : error;
        }
      }
      const describe = () => describeChanges(current, build(), mailPlan(state), homeDir, state);
      if (!await editInstance(ctx, state, { describe, check: () => problem(build()), before: original, page })) return 0;
      out(`\n${t(`将修改 ${instanceName(current)}：`, `Changing ${instanceName(current)}:`)}\n${describe().map((change) => `  ${change}\n`).join('')}`);
    } else {
      const code = await wizard(ctx, state, steps, run);
      if (code !== null) {
        // They leave to log in to an agent: what they typed is there next time.
        if (ov && saveOVConnection(ov, { env, homeDir })) {
          prompter.info(t('已保存 OpenViking 连接', 'OpenViking connection saved'));
        }
        return code;
      }
    }
    prompter.navigable = false;
    newIms = toConnect();
    const change = current ? consentChange(state, current) : null;

    // The release's own lark-cli, unless the manifest or environment pins another.
    larkCliBin = state.connectors.includes('lark')
      ? (env.LARK_CLI_BIN || manifest?.env?.LARK_CLI_BIN || resolveLarkCli(env))
      : null;
    if ((newIms.includes('lark') || change) && !larkCliBin) {
      out(t('\n找不到 lark-cli：这个安装不完整，重新运行安装脚本。\n', '\nlark-cli is missing: this install is incomplete, run the installer again.\n'));
      return 1;
    }
    agent = build();
    plan = { id: state.id, displayName: state.displayName, dataDir: state.dataDir };
    // Answers and mailbox setup can take a while: check again before the
    // first page or bot token, using the actual instance identity.
    if (newIms.length) await checkOV();
    // A code to scan needs the whole screen; the boat comes back afterwards.
    if (newIms.length || change) live?.release();
    try {
      let bound = false;
      // Another answer about the app the instance keeps, first: giving up on its
      // pages goes back to the settings with nothing else done.
      if (change) {
        const larkCli = new LarkCli(larkCliBin);
        const done = change === 'agree'
          ? await (connect.larkAgree ?? agreeLarkApp)({ agent, owner: current.larkOwnerOpenId, prompter, larkCli, register: connect.register, env })
          : await (connect.larkDecline ?? declineLarkApp)({ agent: current, prompter, larkCli });
        bound = true;
        state.larkOwnerOpenId = done?.ownerOpenId ?? null;
        agent = build();
      }
      const about = () => ({ plan, prompter, canGoBack: prompter.tty && !bound, ...(current ? {} : { heading: null }) });
      lark = newIms.includes('lark')
        ? await connect.lark({
          ...about(), larkCli: new LarkCli(larkCliBin), fetchImpl, profile: agent.profile, debug: Boolean(env.OV_SUPERAGENT_DEBUG),
          resolveProfile: current ? undefined : resolveNewProfile,
          source: larkSource(state, current), app: state.larkApp?.app ?? null, access: state.larkApp?.access ?? 'owner',
          capabilities: agent.privacyConsent?.capabilities ?? null,
          others: (manifest?.agents ?? []).filter((other) => other.id !== state.id && other.profile),
        })
        : null;
      if (lark) {
        bound = true;
        state.larkOwnerOpenId = lark.ownerOpenId ?? null;
        // People @ the bot by its app's name, which can be changed on the page
        // that makes it. An owner who has called an instance something else for
        // long may keep that.
        const name = larkDisplayName(lark.name);
        if (current && name && name !== state.displayName
          && await prompter.confirm(t(`这个机器人在飞书里叫「${name}」，OpenViking SuperAgent 里也这么叫它？（选否就还叫「${state.displayName}」）`,
            `This bot is called "${name}" on Feishu/Lark; call it that in OpenViking SuperAgent too? (No keeps "${state.displayName}")`))) {
          state.displayName = name;
          plan.displayName = name;
        }
        agent = build();
      }
      for (const im of ['weixin', 'telegram', 'slack', 'qq', 'onebot', 'dingtalk']) {
        if (!newIms.includes(im)) continue;
        await connect[im]({ ...about(), fetchImpl });
        bound = true;
      }
      break;
    } catch (error) {
      if (!(error instanceof GoBack)) throw error;
      live?.resume();
      // What sent it back is said where it comes back to, after the screen is
      // taken back there.
      if (current) {
        page.notice = error.notice;
        prompter.rewind(page.mark, { whole: true });
      } else {
        // A refusal is answered by another IM, not by agreeing once more.
        if (error.notice) run.answered.length = run.answered.indexOf(steps.findIndex(({ ask }) => ask === askFirstIm)) + 1;
        returnToLast(prompter, run);
        if (error.notice) prompter.warn(error.notice);
      }
    }
  }
  // The app the instance keeps gets what it lacks (a page) before the
  // instance restarts, so it starts with it.
  if (current && !newIms.includes('lark') && state.larkRepair) {
    live?.release();
    await (connect.larkApp ?? updateLarkApp)({ agent, prompter, larkCli: new LarkCli(larkCliBin), register: connect.register });
  }
  live?.resume();
  const id = state.id;
  const mail = mailPlan(state);
  for (const { config, account } of mail.write) writeEmailAccount(config, account);
  if (current) {
    const seeded = await seedSoul(ctx, { role: state.role, configPath: agent.ovConfig, uri: agent.soulUri });
    // The soul stays as it is, and with it what the app it keeps may read. A new
    // app was made for the role already.
    if (state.role && !seeded && !lark) {
      state.role = null;
      agent = build();
    }
  } else if (state.soulText) {
    await ctx.soul.write({ configPath: agent.ovConfig, uri: agent.soulUri, content: state.soulText }).catch((error) => {
      prompter.warn(t(`角色没能写进 OpenViking，之后运行 ${cli} setup 再选一次：${error.message}`,
        `Its role could not be written to OpenViking; choose it again later with ${cli} setup: ${error.message}`));
    });
  }

  fs.mkdirSync(state.workspace, { recursive: true, mode: 0o700 });
  // The DSH route stayed in memory until here: this is where the instance is
  // persisted, so nothing under its dataDir was created before it (D6). Writing
  // it first means the manifest never names a route that does not exist.
  if (state.dshModel) {
    try {
      const written = await step(prompter,
        t('把 model route 写进实例的 DSH 配置', 'Writing the model route into the instance’s DSH configuration'),
        () => ctx.dshTools.write({
          dataDir: state.dataDir, draft: state.dshModel, bin: state.runtime.bin || 'dsh', env: probeEnv,
          dshHomeMode: state.dshHomeMode, homeDir,
        }),
        (result) => t(`model route 已写入 ${shortenHome(result.settings, homeDir)}`,
          `The model route is in ${shortenHome(result.settings, homeDir)}`));
      for (const line of written.notes ?? []) prompter.info(line);
      if (!state.dshModel.keyValue) {
        prompter.info(t(`credential ${written.keyRef} 还没有值：DSH 要能解析它，这个 route 才能服务 model。运行 ${cli} dsh model key set ${written.keyRef}`,
          `The credential ${written.keyRef} has no value yet: DSH can serve this route only once it resolves it. Run ${cli} dsh model key set ${written.keyRef}`));
      }
    } catch (error) {
      // Never fall back to a manifest that names a route which was not written.
      prompter.warn(t(`model route 没能写进实例的 DSH 配置：${error.message}`,
        `Could not write the model route into the instance’s DSH configuration: ${error.message}`));
      prompter.info(dshModelHint({ env, state }));
      throw new Error(t('DSH 配置没有写好，实例未保存。', 'The DSH configuration was not written; the instance was not saved.'));
    }
  }
  if (state.judgeKey) saveSecret(env, state.judgeKey.name, state.judgeKey.value);
  // A new or changed default listen level goes into listen.json, keeping
  // whatever else the owner or the agent wrote there, and so does the legacy
  // switch the manifest drops. The file is read as the judge it was written
  // for; one removed here was checked for (askJudge).
  if (state.listen !== state.listenWas || current?.groupAddressedOnly !== undefined) {
    try {
      updateListenFile(listenPath(state.dataDir), (value) => { value['*'] = state.listen; },
        { judge: Boolean(savedJudge(current) || state.judge) });
    } catch (error) {
      throw new Error(`${error.message}: ${listenPath(state.dataDir)}`);
    }
  }
  writeManifest(configPath, manifestWith(agent), { expected: manifest });
  if (lark?.asked) saveAsked(state.dataDir, lark.asked);
  if (current && agent.ovConfig !== current.ovConfig) saveOVSwitch(state.dataDir, state.ovSwitch);
  // What the onboarding goes by (daemon onboarding.mjs): the role only when
  // the soul is one of the presets.
  if (!current) writeOnboardingSeed(state.dataDir, { role: state.presetRole });
  pendingOV.delete(agent.ovConfig);
  registrations?.keep(agent.ovConfig);
  if (ov && agent.ovConfig !== current?.ovConfig) saveOVConnection(ov, { env, homeDir });
  for (const mailbox of mail.removed) fs.rmSync(mailbox.config, { force: true });

  // An update of what it runs on is waited for, for a while: the instance then
  // starts on the new one.
  const updating = memo.updating?.get(state.runtime.id);
  if (updating) {
    const { label } = state.runtime;
    const result = await updateResult(prompter, updating.done, { label: t(`等 ${label} 更新完`, `Waiting for ${label} to finish updating`),
      stopLabel: t('先用现在的', 'use the one there is'), waitMs: updates.waitMs ?? UPDATE_WAIT_MS });
    if (!result) {
      prompter.info(t(`${label} 还在后台更新，先用现在的 ${updating.from}`, `${label} is still updating in the background; going on with ${updating.from}`));
    } else if (result.updated) prompter.success(t(`${label} 已更新到 ${result.version}`, `${label} is now ${result.version}`));
    else {
      prompter.warn(t(`${label} 没更新成，先用现在的 ${result.version}。原因在 ${shortenHome(updateLog(state.runtime), homeDir)}`,
        `${label} could not be updated; going on with ${result.version}. The reason is in ${shortenHome(updateLog(state.runtime), homeDir)}`));
    }
  }
  // pm2's own progress lines stay out of the way; the spinners say it. A start
  // that reports failures (rather than throwing) is still a failed start: every
  // failing app and its reason has to reach the owner before anything claims
  // success.
  const named = instanceName({ displayName: state.displayName, id });
  const failures = [];
  const launch = async (action, target, said) => {
    const spinning = prompter.spin(said.doing);
    let detail = '';
    let code = 1;
    try {
      code = await control[action](target, { env, stdout: { write() {} }, stderr: { write: (chunk) => { detail += chunk; } } });
    } catch (error) {
      detail ||= error.message;
    }
    if (!code) {
      if (said.done) spinning.succeed(said.done); else spinning.stop();
      return;
    }
    spinning.warn(said.failed);
    failures.push(detail.trim() || t(`${target} 没有就绪`, `${target} is not ready`));
  };
  await launch(current ? 'restart' : 'start', id, {
    doing: current ? t(`重启 ${named}`, `Restarting ${named}`) : t(`启动 ${named}`, `Starting ${named}`),
    done: current ? t(`${named} 已重启`, `${named} is running again`)
      : t(`${named} 跑起来了，用 ${runtimeName(state)} 干活`, `${named} is running, on ${runtimeName(state)}`),
    failed: t(`${named} 没有起来`, `${named} did not start`),
  });
  // The console, which also runs upgrades (it reads the manifest on every
  // request, so it needs no restart), says something only when it fails.
  if (!current && capabilities.console) {
    await launch('start', 'console', {
      doing: t('启动控制台', 'Starting the console'),
      failed: t(`控制台没有起来，之后运行 ${cli} start console`, `The console did not start; later, run ${cli} start console`),
    });
  }
  // Starting at login comes with the first instance, unasked, and is said once,
  // also when that one has yet to start. Off by `ovsa autostart disable` it
  // stays off: nothing here turns it on again.
  if (!current && !others && capabilities.autostart && control.autostart && !autostartEnabled({ homeDir, env }) && !autostartDeclined({ homeDir, env })) {
    const spinning = prompter.spin(t('设成开机自动启动', 'Setting it to start with this computer'));
    const failed = await enableAutostart({ env, homeDir, control });
    if (!failed) spinning.succeed(t(`以后开机自动启动，不想要就运行 ${cli} autostart disable`, `It now starts with this computer; ${cli} autostart disable turns that off`));
    else spinning.warn(t(`没能设成开机自动启动，之后运行 ${cli} autostart enable：${failed}`, `It could not be set to start with this computer; later, run ${cli} autostart enable: ${failed}`));
  }
  if (failures.length) {
    out(t(`\n配置已保存，但启动没有完成：\n${indented(failures)}\n运行 ${cli} logs ${id} 查看具体错误；修好后运行 ${cli} start\n`,
      `\nSaved, but the start did not finish:\n${indented(failures)}\nRun ${cli} logs ${id} for the exact error; once fixed, run ${cli} start\n`));
    return 1;
  }

  const onboarding = !current && state.channel === 'lark' && onboardingApplies({
    channel: agent.channel, scheduler: agent.scheduler, openVikingConfigPath: agent.ovConfig,
    onboarding: manifest?.env?.OV_SUPERAGENT_ONBOARDING,
  });
  let received = false;
  let greeted = false;
  if (lark?.awaiting) {
    prompter.info(t(`${state.displayName} 在等企业管理员审核，通过后在飞书里就能和它聊天`,
      `${state.displayName} waits for an administrator of your organization to approve it; then you can chat with it on Feishu/Lark`));
  } else if (lark) {
    const listener = prompter.tty ? await listen({ port, fetchImpl }) : null;
    const text = greeting({ name: state.displayName, newInstance: !current, primary: state.channel === 'lark', onboarding });
    await connect.greet({ larkCliBin, profile: lark.profile, userId: lark.ownerOpenId, text }).then(
      () => { greeted = true; },
      (error) => prompter.warn(t(`飞书打招呼的消息没发出去：${error.message}`, `The hello on Feishu/Lark did not go out: ${error.message}`)),
    );
    if (listener) received = await confirmReceiving({ prompter, listener, greeted, name: state.displayName, id, cli, manual: larkSource(state, current) === 'manual' });
  }

  // Where to go from here, one line per place; on Weixin the owner has to write first.
  const next = [];
  if (lark && !lark.awaiting) {
    next.push([IM_LABELS.lark, received ? t('接着跟它聊就行', 'carry on there')
      : greeted ? t(`它在私聊里跟你打了招呼，回它就行；没看到就搜「${state.displayName}」`, `it said hello in your chat; just answer. If you do not see it, search for "${state.displayName}"`)
        : t(`搜「${state.displayName}」，给它发消息`, `search for "${state.displayName}" and message it`)]);
  }
  if (newIms.includes('weixin')) {
    next.push([IM_LABELS.weixin, t('先给它发一句「你好」，在那之前它没法主动找你', 'say "hi" to it first; until then it cannot reach you')]);
  }
  if (newIms.includes('telegram')) next.push(['Telegram', t('在刚绑定的 Bot 私聊里给它发消息', 'message the bot you just bound')]);
  if (newIms.includes('qq')) next.push(['QQ', t('在刚绑定的机器人私聊里给它发消息', 'message the bot you just bound')]);
  if (newIms.includes('slack')) {
    next.push(['Slack', t('私聊它就行；要它参与频道，在频道里 /invite 它；命令前加个空格（ /new）',
      'message it directly; /invite it to channels it should join; put a space before commands ( /new)')]);
  }
  if (newIms.includes('dingtalk')) next.push([IM_LABELS.dingtalk,
    t('把机器人添加到企业内部群，再 @ 它发送文本。', 'Add the bot to an internal group and mention it in a text message.')]);
  if (newIms.includes('onebot')) {
    const policy = shortenHome(policyPath(plan.dataDir), homeDir);
    // What is in force: the default, or what a policy file the owner wrote says.
    const kept = groupDefault(plan.dataDir);
    next.push([IM_LABELS.onebot, kept === null ? t(`在 QQ 里私聊这个号发任务；它会跟进所在的每个群，在 ${policy} 里可以把群改成 "off"`,
      `Message the account in a private QQ chat; it follows every group it is in, and ${policy} can set a group to "off"`)
      : kept === 'invalid' ? t(`在 QQ 里私聊这个号发任务；${policy} 保留不动，它读不成有效的策略文件`,
        `Message the account in a private QQ chat; ${policy} is kept as it is, and could not be read as a valid policy`)
        : t(`在 QQ 里私聊这个号发任务；${policy} 里没写的群按 "${kept}"，写了的群各按自己那一项`,
          `Message the account in a private QQ chat; groups ${policy} does not name are "${kept}", and a group it names follows its own entry`)]);
  }
  // Its memory, where a new instance keeps it or a changed one now does.
  if (ov && agent.ovConfig !== current?.ovConfig) {
    const page = await (state.memoryPage ?? ovMemoryPage(ov.config?.url ?? ov.url, { fetchImpl }));
    const login = memoryLogin({ ov, user: readOVConfig(agent.ovConfig).user, file: shortenHome(agent.ovConfig, homeDir) });
    if (page || login) next.push([t('记忆', 'Memory'), [page, login].filter(Boolean).join('\n')]);
  }
  if (!current) {
    if (capabilities.console) next.push([t('控制台', 'Console'), `http://127.0.0.1:${WEB_PORT}`]);
    next.push([t('改设置', 'Settings'), `${cli} setup`]);
  }
  if (lark?.appId) next.push([t('改权限', 'Permissions'), permissionsUrl(lark)]);
  const title = current ? t(`${named} 已更新`, `${named} is updated`) : t(`${named} 已就绪`, `${named} is ready`);
  if (!next.length) prompter.success(title);
  else if (prompter.fancy) table(prompter, title, next);
  else out(`\n${title}\n${next.map(([key, value]) => `  ${key}${t('：', ': ')}${value.replaceAll('\n', '\n    ')}\n`).join('')}`);
  // Over ssh the addresses above are the server's own.
  const ports = env.SSH_CONNECTION ? next.flatMap(([, value]) => /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):(\d+)/.exec(value)?.[1] ?? []) : [];
  if (ports.length) {
    const forwards = ports.map((port) => `-L ${port}:127.0.0.1:${port}`).join(' ');
    prompter.info(t(`127.0.0.1 是这台服务器。想在自己电脑上打开，ssh 过来时加上：\n${forwards}`,
      `127.0.0.1 is this server. To open these on your own computer, add this to your ssh command:\n${forwards}`));
  }
  if (cli !== 'ovsa' && cli !== 'ov-superagent' && !current) {
    prompter.info(t(`这个终端还找不到 ovsa：新开一个终端就行（安装时已加进 shell 配置），或先用 ${cli}`,
      `This terminal does not know ovsa yet: open a new one (the installer added it to your shell setup), or use ${cli} for now`));
  }
  return 0;
}

const indented = (texts) => texts.flatMap((text) => text.split('\n')).map((line) => `  ${line}`).join('\n');

// How the owner gets in to read this memory, where their own key is not it: a
// user made for the instance has a key of its own, and a server that goes by
// the name in each request is told the instance's. The key itself stays off the
// screen, which is scrolled back to and shared: its file only they can read.
function memoryLogin({ ov, user, file }) {
  const named = user ? t(`用户 ${user}`, `user ${user}`) : null;
  if (ov.identity?.mode === 'register') {
    return [named, t(`Key 是 ${file} 里的 api_key`, `the key is the api_key in ${file}`)].filter(Boolean).join(t('，', ', '));
  }
  return ov.identity?.mode === 'instance' ? named : null;
}

// What the owner has to do for its Feishu/Lark app: the page that makes, picks
// or completes one, and the one that authorizes it as them.
function larkWork(state, before) {
  const pages = (larkSource(state, before) === 'manual' ? 0 : 1) + (larkBotOnly(state) || state.larkRepair ? 0 : 1);
  return pages > 1 ? t('在浏览器里确认两次', 'confirm twice in your browser') : t('在浏览器里确认一次', 'confirm once in your browser');
}

// What a change to an instance does, one line each, for the confirmation.
function describeChanges(before, after, mailboxes, homeDir, state) {
  const changes = [];
  const was = connectorsOf(before);
  if (before.ovConfig !== after.ovConfig) changes.push(t('更新 OpenViking 连接', 'Update the OpenViking connection'));
  if (before.displayName !== after.displayName) changes.push(`${t('机器人名字：', 'Bot name: ')}${before.displayName} → ${after.displayName}`);
  if (state?.role) {
    const label = roleShown(state);
    changes.push(t(`角色：把「${label}」写入 OpenViking 里的 soul（已有内容时先问你）`,
      `Role: seed ${label} into the soul in OpenViking (asks first if it has text)`));
  }
  if (before.workspace !== after.workspace) {
    const move = `${shortenHome(before.workspace, homeDir)} → ${shortenHome(after.workspace, homeDir)}`;
    changes.push(t(`工作目录：${move}（模型会开一次新的会话）`, `Workspace: ${move} (the model starts a new session)`));
  }
  if (before.model !== after.model) {
    const sameRuntime = String(before.model ?? '').split(':')[0] === String(after.model ?? '').split(':')[0];
    changes.push(sameRuntime
      ? `${t('model：', 'Model: ')}${before.model} → ${after.model}`
      : `${t('运行时：', 'Runtime: ')}${before.model} → ${after.model}`);
  }
  if (before.dshVersion && !after.dshVersion) changes.push(t(`DSH：托管 ${before.dshVersion} → 本机 dsh`, `DSH: managed ${before.dshVersion} → local dsh`));
  const beforeDshMode = before.dshHomeMode ?? 'isolated';
  const afterDshMode = after.dshHomeMode ?? 'isolated';
  if (beforeDshMode !== afterDshMode) {
    changes.push(`${t('DSH 配置目录：', 'DSH configuration: ')}${beforeDshMode} → ${afterDshMode}`);
  }
  const beforeRoots = before.dshSkillRoots ?? defaultDshSkillRoots(beforeDshMode);
  const afterRoots = after.dshSkillRoots ?? defaultDshSkillRoots(afterDshMode);
  if (JSON.stringify(beforeRoots) !== JSON.stringify(afterRoots)) {
    changes.push(t(`DSH 技能目录：${beforeRoots.length} 个 → ${afterRoots.length} 个`,
      `DSH skill roots: ${beforeRoots.length} → ${afterRoots.length}`));
  }
  if (state.listenWas !== state.listen) {
    const arrow = `${listenLabel(state.listenWas)} → ${listenLabel(state.listen)}`;
    changes.push(`${LISTEN_SETTING().label}${t('：', ': ')}${arrow}`);
  }
  if (JSON.stringify(savedJudge(before)) !== JSON.stringify(savedJudge(after))) {
    changes.push(`${JUDGE_SETTING().label}${t('：', ': ')}${judgeShown(savedJudge(before))} → ${judgeShown(savedJudge(after))}`);
  }
  if (state?.judgeKey) changes.push(t(`把 ${state.judgeKey.name} 写入 secrets.env`, `Save ${state.judgeKey.name} to secrets.env`));
  for (const { key, label } of SWITCHES()) {
    const was = before[key] ?? SWITCH_DEFAULTS[key];
    if (was === after[key]) continue;
    const arrow = `${onOff(was)} → ${onOff(after[key])}`;
    const policy = POLICY_SWITCHES.has(key);
    changes.push(t(`${label}：${arrow}${policy ? '（模型会开一次新的会话）' : ''}`, `${label}: ${arrow}${policy ? ' (the model starts a new session)' : ''}`));
  }
  for (const im of ['lark', 'weixin', 'telegram', 'slack', 'qq', 'onebot', 'dingtalk']) {
    if (!was.includes(im) && after.connectors.includes(im)) {
      changes.push(im === 'qq' ? t('接入QQ（需要 AppID / AppSecret 和私聊验证码）', 'Connect QQ (needs AppID / AppSecret and a private-chat verification code)')
        : im === 'onebot' ? t(`接入${IM_LABELS[im]}（需要 WebSocket 地址、access token 和私聊口令）`, `Connect ${IM_LABELS[im]} (needs the WebSocket address, an access token and a code)`)
        : im === 'dingtalk' ? t('接入钉钉（需要 Stream 群机器人的 AppKey 和 AppSecret）', 'Connect DingTalk (needs the Stream bot AppKey and AppSecret)')
        : im === 'telegram' ? t(`接入${IM_LABELS[im]}（需要 Bot token 和 Start 绑定）`, `Connect ${IM_LABELS[im]} (needs a bot token and Start)`)
        : im === 'slack' ? t(`接入${IM_LABELS[im]}（需要新建或选已有 App、两个 token 和私聊口令绑定）`, `Connect ${IM_LABELS[im]} (needs a new or existing app, two tokens and a code)`)
        : im === 'lark' ? t(`接入飞书（${larkWork(state, before)}）`, `Connect Feishu/Lark (${larkWork(state, before)})`)
          : t(`接入${IM_LABELS[im]}（用手机扫码）`, `Connect ${IM_LABELS[im]} (scan a code with your phone)`));
    }
    if (was.includes(im) && !after.connectors.includes(im)) changes.push(t(`不再接${IM_LABELS[im]}`, `Disconnect ${IM_LABELS[im]}`));
  }
  if (state.larkRepair && larkSource(state, before) === 'keep') {
    changes.push(t(`补齐飞书应用缺的权限和事件（${larkWork(state, before)}）`, `Complete the Feishu/Lark app (${larkWork(state, before)})`));
  }
  if (was.includes('lark') && !['keep', null].includes(larkSource(state, before))) {
    changes.push(t(`换飞书应用：${larkAppShown(state, before)}（${larkWork(state, before)}）`, `Another Feishu/Lark app: ${larkAppShown(state, before)} (${larkWork(state, before)})`));
  }
  if (after.privacyConsent && JSON.stringify(before.privacyConsent ?? null) !== JSON.stringify(after.privacyConsent)) {
    const shown = consentShown(after.privacyConsent, { botOnly: larkBotOnly(state) });
    const takes = { agree: t('（在飞书页面上确认）', ' (confirmed on Feishu/Lark pages)'), decline: t('（删除你的飞书登录）', ' (removes your Feishu/Lark login)') };
    changes.push(t(`隐私授权：${shown}`, `Privacy consent: ${shown}`) + (takes[consentChange(state, before)] ?? ''));
  }
  if ((before.channel ?? was[0]) !== after.channel) {
    changes.push(`${t('主渠道：', 'Primary channel: ')}${imLabel(before.channel ?? was[0])} → ${imLabel(after.channel)}`);
  }
  for (const address of mailboxes.added) changes.push(t(`接入邮箱 ${address}`, `Add mailbox ${address}`));
  for (const address of mailboxes.updated) changes.push(t(`更新邮箱 ${address} 的密码`, `New password for ${address}`));
  for (const mailbox of mailboxes.removed) {
    changes.push(t(`移除邮箱 ${addressOf(mailbox)}（删掉保存的密码）`, `Remove mailbox ${addressOf(mailbox)} (its saved password is deleted)`));
  }
  return changes;
}
