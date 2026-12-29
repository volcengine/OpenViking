// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Shared channel onboarding backend for both:
// 1. Adding a channel to an existing instance (#/channels/new)
// 2. Binding the primary channel while creating a new instance (#/instances/new)
//
// Sync channels (dingtalk, email) validate credentials and commit in one POST.
// Interactive channels (lark, weixin, slack, telegram, qq, onebot) run inside a
// single typed flow session polled by version, sharing concurrency locks with
// setup and service jobs.

import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { updateManifest } from '../../../daemon/src/deployment-manifest.mjs';
import { capabilities } from '../../../daemon/src/capabilities.mjs';
import { bundledLarkCli } from '../../../daemon/src/lark-cli-bin.mjs';
import { qrMatrix } from '../../../cli/src/qr-code.mjs';
import { readManifest } from '../../../cli/src/manifest.mjs';
import { emailAccountPath, emailInstanceId, mailboxesOf, providerFor, readEmailAccount } from '../../../cli/src/email.mjs';
import { appManifest, createAppUrl } from '../../../cli/src/slack.mjs';
import { consentChoices, consentOutdated, PRIVACY_CAPABILITIES, PRIVACY_CONSENT_VERSION } from '../../../cli/src/privacy-consent.mjs';
import { which } from '../../../cli/src/runtimes.mjs';

const require = createRequire(import.meta.url);
const {
  BUILTIN_CHANNELS,
  BUILTIN_CONNECTORS,
  resolveDeploymentManifestPath,
} = require('../../../../deployment-config.cjs');

const OAUTH_ONLY_EMAIL_DOMAINS = new Set(['outlook.com', 'hotmail.com', 'live.com', 'msn.com']);
const ONEBOT_STARTER_POLICY = '{\n  "groups": {\n    "*": "on"\n  }\n}\n';
const DEFAULT_IDLE_MS = 15 * 60_000;

export class FlowError extends Error {
  constructor(status, code, details = null) {
    super(code);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function manifestRevision(value) {
  if (!value) return 'empty';
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function channelRevision(agent) {
  return manifestRevision([agent.id, agent.dataDir, agent.channel, agent.connectors, agent.emailAccounts, agent.channelNames]);
}

function channelName(value) {
  if (typeof value !== 'string' || value.trim().length > 40 || /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(value)) {
    throw new FlowError(400, 'validation_failed', { fieldErrors: { channelName: 'invalid_channel_name' } });
  }
  return value.trim();
}

function setChannelName(agent, id, name) {
  if (name) (agent.channelNames ??= {})[id] = name;
  else if (agent.channelNames) {
    delete agent.channelNames[id];
    if (!Object.keys(agent.channelNames).length) delete agent.channelNames;
  }
}

export function qrRows(url) {
  return qrMatrix(url).map((row) => row.map((dark) => (dark ? '1' : '0')).join(''));
}

export function resolveLarkCliBin(env = process.env, manifest = null) {
  const configured = env.LARK_CLI_BIN || manifest?.env?.LARK_CLI_BIN;
  if (configured) return configured;
  const bundled = bundledLarkCli({ env });
  return bundled === 'lark-cli' ? which('lark-cli', env) : bundled;
}

function savedOneBotUrl(dataDir) {
  if (!dataDir) return '';
  const dbPath = path.join(dataDir, 'onebot.sqlite3');
  if (!fs.existsSync(dbPath)) return '';
  try {
    // Lightweight lazy probe only when the state file exists.
    return '';
  } catch {
    return '';
  }
}

function trimString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function validPort(value) {
  const num = Number(value);
  return Number.isInteger(num) && num >= 1 && num <= 65_535;
}

function validOneBotUrl(raw) {
  try {
    const parsed = new URL(raw);
    return (parsed.protocol === 'ws:' || parsed.protocol === 'wss:') && Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

export function validateChannelInput(type, payload = {}, {
  takenEmails = [],
  requireConsent = true,
  larkCliAvailable = true,
} = {}) {
  if (!BUILTIN_CONNECTORS.includes(type) || capabilities.connectors[type] === false) {
    throw new FlowError(400, 'unsupported_channel');
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new FlowError(400, 'invalid_body');
  }
  const fieldErrors = {};

  if (type === 'dingtalk') {
    const clientId = trimString(payload.clientId);
    const clientSecret = trimString(payload.clientSecret);
    const robotCode = trimString(payload.robotCode) || clientId;
    if (!clientId) fieldErrors.clientId = 'required';
    if (!clientSecret) fieldErrors.clientSecret = 'required';
    if (Object.keys(fieldErrors).length) throw new FlowError(400, 'validation_failed', { fieldErrors });
    return { clientId, clientSecret, robotCode };
  }

  if (type === 'email') {
    const address = trimString(payload.address).toLowerCase();
    const rawPassword = typeof payload.password === 'string' ? payload.password : '';
    const customServers = payload.customServers === true;
    if (!address || !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(address)) {
      fieldErrors.address = 'invalid_email';
    } else {
      const domain = address.split('@')[1] ?? '';
      if (OAUTH_ONLY_EMAIL_DOMAINS.has(domain)) fieldErrors.address = 'email_oauth_unsupported';
      else if (takenEmails.includes(address)) fieldErrors.address = 'email_already_connected';
    }
    const provider = address.includes('@') ? providerFor(address) : null;
    const password = provider ? rawPassword.replace(/\s+/g, '') : rawPassword.trim();
    if (!password) fieldErrors.password = 'required';

    let imap;
    let smtp;
    if (provider && !customServers) {
      imap = { host: provider.imap, port: 993 };
      smtp = { host: provider.smtp, port: 465 };
    } else {
      const imapHost = trimString(payload.imapHost);
      const smtpHost = trimString(payload.smtpHost);
      const imapPort = payload.imapPort ?? 993;
      const smtpPort = payload.smtpPort ?? 465;
      if (!imapHost) fieldErrors.imapHost = 'required';
      if (!validPort(imapPort)) fieldErrors.imapPort = 'invalid_port';
      if (!smtpHost) fieldErrors.smtpHost = 'required';
      if (!validPort(smtpPort)) fieldErrors.smtpPort = 'invalid_port';
      imap = { host: imapHost, port: Number(imapPort) };
      smtp = { host: smtpHost, port: Number(smtpPort) };
    }
    if (Object.keys(fieldErrors).length) throw new FlowError(400, 'validation_failed', { fieldErrors });
    return { address, password, imap, smtp, providerKind: provider?.kind ?? null };
  }

  if (type === 'slack') {
    const botToken = trimString(payload.botToken);
    const appToken = trimString(payload.appToken);
    if (!botToken) fieldErrors.botToken = 'required';
    else if (/^xoxe[.-]/.test(botToken)) fieldErrors.botToken = 'slack_token_rotation_unsupported';
    else if (!/^xoxb-[A-Za-z0-9-]+$/.test(botToken)) fieldErrors.botToken = 'invalid_slack_bot_token';
    if (!appToken) fieldErrors.appToken = 'required';
    else if (!/^xapp-[A-Za-z0-9-]+$/.test(appToken)) fieldErrors.appToken = 'invalid_slack_app_token';
    if (Object.keys(fieldErrors).length) throw new FlowError(400, 'validation_failed', { fieldErrors });
    return { botToken, appToken };
  }

  if (type === 'telegram') {
    const token = trimString(payload.token);
    if (!token || /\s/.test(token) || !token.includes(':')) fieldErrors.token = 'invalid_telegram_token';
    if (Object.keys(fieldErrors).length) throw new FlowError(400, 'validation_failed', { fieldErrors });
    return { token };
  }

  if (type === 'qq') {
    const appId = trimString(payload.appId);
    const appSecret = trimString(payload.appSecret);
    if (!appId || /\s/.test(appId)) fieldErrors.appId = 'required';
    if (!appSecret || /\s/.test(appSecret)) fieldErrors.appSecret = 'required';
    if (Object.keys(fieldErrors).length) throw new FlowError(400, 'validation_failed', { fieldErrors });
    return { appId, appSecret };
  }

  if (type === 'onebot') {
    const url = trimString(payload.url);
    const token = trimString(payload.token);
    if (!url || !validOneBotUrl(url)) fieldErrors.url = 'invalid_onebot_url';
    if (!token || /\s/.test(token)) fieldErrors.token = 'invalid_onebot_token';
    if (Object.keys(fieldErrors).length) throw new FlowError(400, 'validation_failed', { fieldErrors });
    return { url, token };
  }

  if (type === 'weixin') {
    return {};
  }

  if (type === 'lark') {
    if (!larkCliAvailable) throw new FlowError(503, 'lark_cli_missing');
    // A new bot, one picked on the Feishu/Lark page, or one typed in.
    const source = ['manual', 'create'].includes(payload.source) ? payload.source : 'select';
    const access = source === 'manual' ? 'owner' : (payload.access === 'bot' ? 'bot' : 'owner');
    let app = null;
    if (source === 'manual') {
      const appId = trimString(payload.appId);
      const appSecret = trimString(payload.appSecret);
      const brand = payload.brand === 'lark' ? 'lark' : 'feishu';
      if (!appId || !/^cli_[0-9a-z]+$/.test(appId)) fieldErrors.appId = 'invalid_lark_app_id';
      if (!appSecret) fieldErrors.appSecret = 'required';
      app = { appId, appSecret, brand, ownerOpenId: null };
    }
    let privacyConsent = null;
    if (requireConsent) {
      const consent = payload.privacyConsent;
      if (!consent || typeof consent !== 'object' || consent.accepted !== true) {
        fieldErrors.privacyConsent = 'privacy_consent_required';
      } else {
        const rawCaps = Array.isArray(consent.capabilities) ? consent.capabilities : [];
        const allowed = new Set(consentChoices({ botOnly: access === 'bot' }).filter((item) => !item.disabled).map((item) => item.value));
        const filtered = PRIVACY_CAPABILITIES.filter((cap) => allowed.has(cap) && rawCaps.includes(cap));
        privacyConsent = {
          version: PRIVACY_CONSENT_VERSION,
          acceptedAt: new Date().toISOString(),
          capabilities: filtered,
        };
      }
    }
    if (Object.keys(fieldErrors).length) throw new FlowError(400, 'validation_failed', { fieldErrors });
    return { source, access, app, privacyConsent };
  }

  throw new FlowError(400, 'unsupported_channel');
}

function defaultDrivers({ fetchImpl = globalThis.fetch } = {}) {
  return {
    async verifyDingTalk(credentials, dataDir) {
      const { DingTalkClient } = await import('../../../daemon/src/dingtalk/client.mjs');
      fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      const stagingDir = fs.mkdtempSync(path.join(dataDir, '.dingtalk-'));
      const staged = path.join(stagingDir, 'dingtalk.json');
      try {
        fs.writeFileSync(staged, `${JSON.stringify(credentials)}\n`, { mode: 0o600, flag: 'wx' });
        await new DingTalkClient({ dataDir: stagingDir }).preflight();
        fs.renameSync(staged, path.join(dataDir, 'dingtalk.json'));
      } finally {
        fs.rmSync(staged, { force: true });
        fs.rmSync(stagingDir, { recursive: true, force: true });
      }
    },

    async verifyEmail(account) {
      const { verifyAccount } = await import('../../../daemon/src/email/client.mjs');
      return verifyAccount({ ...account, user: account.address });
    },

    async verifyLarkManualApp(app) {
      const { inspectApp, LarkCredentialsError, LarkPolicyError, tenantToken } = await import('../../../cli/src/lark-app.mjs');
      let token;
      try {
        token = await tenantToken(app, { fetchImpl });
      } catch (error) {
        if (error instanceof LarkPolicyError) throw new FlowError(400, 'lark_policy_refused', { message: error.message });
        if (error instanceof LarkCredentialsError) throw new FlowError(400, 'lark_credentials_invalid', { message: error.message });
        throw new FlowError(502, 'lark_unreachable', { message: String(error?.message ?? error) });
      }
      const inspected = await inspectApp(app, { fetchImpl, token }).catch(() => null);
      if (inspected?.callbacks.type === 'webhook') {
        throw new FlowError(400, 'lark_webhook_unsupported');
      }
      return { token, inspected };
    },

    async bindLark({ plan, input, profile, larkCliBin, signal, onScan, onStep, onWarning }) {
      const [{ inspectApp, grantedUserScopes, lacksAny, LarkCredentialsError, LarkPolicyError, LarkRegistrationError, missingConfig, saveUnavailable, scanApp },
        { LarkCli }, { larkScopes, readSettled }] = await Promise.all([
        import('../../../cli/src/lark-app.mjs'),
        import('../../../cli/src/lark-cli.mjs'),
        import('../../../cli/src/setup.mjs'),
      ]);
      const scopes = larkScopes(input.access);
      const totalSteps = input.source === 'manual' ? 1 : (input.access === 'bot' ? 1 : 2);
      const larkCli = new LarkCli(larkCliBin);

      let app = input.app;
      if (!app) {
        onStep(1, totalSteps, 'lark_app');
        try {
          app = await scanApp({
            mode: input.source,
            name: plan.displayName,
            description: 'https://openviking.ai/superagent Your local coding agent in Agent IM',
            scopes,
            signal,
            onQRCode: ({ url, expiresIn }) => {
              onScan({
                titleKey: input.source === 'create' ? 'lark_create' : 'lark_select',
                titleArgs: [plan.displayName],
                page: true,
                where: 'lark',
                url,
                matrix: qrRows(url),
                expiresAt: Date.now() + (Number(expiresIn) || 300) * 1000,
                notes: [],
              });
            },
            onStatus: (status) => {
              if (status === 'domain_switched') onWarning('lark_domain_switched');
            },
          });
        } catch (error) {
          if (signal.aborted) throw error;
          if (error instanceof LarkRegistrationError) {
            throw new FlowError(400, 'lark_registration_failed', { message: error.message });
          }
          throw error;
        }
      }

      let inspected = null;
      try {
        const read = () => inspectApp(app, { fetchImpl });
        inspected = input.app ? await read() : await readSettled(read, scopes);
      } catch (error) {
        if (error instanceof LarkPolicyError) throw new FlowError(400, 'lark_policy_refused', { message: error.message });
        if (error instanceof LarkCredentialsError) throw new FlowError(400, 'lark_credentials_invalid', { message: error.message });
        onWarning('lark_inspect_skipped');
      }
      if (inspected?.callbacks.type === 'webhook') {
        throw new FlowError(400, 'lark_webhook_unsupported');
      }
      const missing = inspected && missingConfig(scopes, inspected);
      if (missing && lacksAny(missing)) {
        // What a page of ours was confirmed without is not on offer, or awaits
        // an administrator: kept with the instance, so that nothing asks for it
        // again (lark-app.mjs).
        if (!input.app) saveUnavailable(plan.dataDir, app.appId, missing);
        onWarning(input.app ? 'lark_missing_config' : inspected.online && !inspected.pendingReview ? 'lark_unavailable' : 'lark_awaiting');
      }

      if (scopes.user.length === 0) {
        await larkCli.logoutUser({ profile }).catch(() => {});
        await larkCli.configureProfile({ profile, ...app });
        await larkCli.logoutUser({ profile }).catch(() => {});
        return { profile, ownerOpenId: app.ownerOpenId ?? null, appId: app.appId, appName: inspected?.botName ?? inspected?.name ?? null };
      }

      if (signal.aborted) throw signal.reason ?? new Error('aborted');
      await larkCli.configureProfile({ profile, ...app });
      if (signal.aborted) throw signal.reason ?? new Error('aborted');
      const login = await larkCli.beginUserLogin({ profile, scopes: grantedUserScopes(scopes, inspected) });
      if (signal.aborted) throw signal.reason ?? new Error('aborted');
      onStep(totalSteps, totalSteps, 'lark_authorize');
      onScan({
        titleKey: 'lark_authorize',
        titleArgs: [inspected?.botName ?? plan.displayName],
        page: true,
        where: 'lark',
        url: login.url,
        matrix: qrRows(login.url),
        expiresAt: Date.now() + 15 * 60_000,
        notes: [],
      });
      const finishPromise = larkCli.finishUserLogin({ profile, deviceCode: login.deviceCode });
      finishPromise.catch(() => {});
      await Promise.race([
        finishPromise,
        new Promise((_, reject) => {
          const abort = () => reject(signal.reason ?? new Error('aborted'));
          if (signal.aborted) abort();
          else signal.addEventListener('abort', abort, { once: true });
        }),
      ]);
      if (signal.aborted) throw signal.reason ?? new Error('aborted');
      const ownerOpenId = await larkCli.userOpenId({ profile });
      if (!ownerOpenId) throw new FlowError(502, 'lark_user_identity_missing');
      if (app.ownerOpenId && ownerOpenId !== app.ownerOpenId) {
        onWarning('lark_different_owner_accounts');
      }
      return { profile, ownerOpenId, appId: app.appId, appName: inspected?.botName ?? inspected?.name ?? null };
    },

    async bindWeixin({ dataDir, signal, onScan, onStatus, onInputRequest }) {
      const [{ loginWeixin }, { WeixinState }] = await Promise.all([
        import('../../../daemon/src/weixin/auth.mjs'),
        import('../../../daemon/src/weixin/state.mjs'),
      ]);
      fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      const state = new WeixinState(dataDir);
      try {
        await loginWeixin({
          state,
          signal,
          showQr: (url, { refreshed } = {}) => {
            onScan({
              titleKey: refreshed ? 'weixin_scan_refreshed' : 'weixin_scan',
              where: 'weixin',
              url,
              matrix: qrRows(url),
              statusKey: 'waiting_scan',
              expiresAt: Date.now() + 5 * 60_000,
              notes: [],
            });
          },
          say: (_text, { kind } = {}) => {
            if (kind === 'scanned') onStatus('waiting_confirm');
          },
          readVerifyCode: () => onInputRequest('weixin_verify_code'),
        });
      } finally {
        state.close();
      }
      return { firstMessageHint: true };
    },

    async bindTelegram({ dataDir, input, signal, onScan }) {
      const [{ loginTelegram }, { TelegramState }] = await Promise.all([
        import('../../../daemon/src/telegram/auth.mjs'),
        import('../../../daemon/src/telegram/state.mjs'),
      ]);
      fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      const state = new TelegramState(dataDir);
      const timeout = AbortSignal.timeout(180_000);
      const combined = AbortSignal.any([signal, timeout]);
      try {
        await loginTelegram({
          state,
          token: input.token,
          fetchImpl,
          signal: combined,
          onChallenge: ({ username, url }) => {
            onScan({
              titleKey: 'telegram_bind',
              titleArgs: [username],
              where: 'telegram',
              url,
              matrix: qrRows(url),
              statusKey: 'waiting_start',
              expiresAt: Date.now() + 180_000,
              notes: [],
            });
          },
        });
      } finally {
        state.close();
      }
      return {};
    },

    async bindSlack({ dataDir, plan, input, signal, onScan, onChallenge }) {
      const [{ SlackApi }, { loginSlack }, { SlackState }] = await Promise.all([
        import('../../../daemon/src/slack/api.mjs'),
        import('../../../daemon/src/slack/auth.mjs'),
        import('../../../daemon/src/slack/state.mjs'),
      ]);
      fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      const state = new SlackState(dataDir);
      const timeout = AbortSignal.timeout(300_000);
      const combined = AbortSignal.any([signal, timeout]);
      try {
        const bound = await loginSlack({
          state,
          botToken: input.botToken,
          appToken: input.appToken,
          fetchImpl,
          signal: combined,
          onChallenge: ({ code, url, botName }) => {
            const target = botName || plan.displayName;
            onScan({
              titleKey: 'slack_bind',
              titleArgs: [target],
              where: 'slack',
              url,
              matrix: qrRows(url),
              statusKey: 'waiting_code',
              expiresAt: Date.now() + 300_000,
              notes: [],
            });
            onChallenge({ code, target, expiresAt: Date.now() + 300_000, hintKey: 'slack_code_hint' });
          },
        });
        await new SlackApi(input.botToken, { fetchImpl }).send('chat.postMessage', {
          channel: bound.ownerChannel,
          text: 'Bound: you are this bot’s owner.',
        }, AbortSignal.timeout(10_000)).catch(() => {});
        return { team: bound.team || bound.teamId || null };
      } finally {
        state.close();
      }
    },

    async bindQQ({ dataDir, input, signal, onChallenge }) {
      const [{ loginQQ }, { QQState }] = await Promise.all([
        import('../../../daemon/src/qq/auth.mjs'),
        import('../../../daemon/src/qq/state.mjs'),
      ]);
      fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      const state = new QQState(dataDir);
      const timeout = AbortSignal.timeout(180_000);
      const combined = AbortSignal.any([signal, timeout]);
      try {
        await loginQQ({
          state,
          appId: input.appId,
          appSecret: input.appSecret,
          fetchImpl,
          signal: combined,
          onChallenge: ({ challenge }) => {
            onChallenge({ code: challenge, target: 'QQ', expiresAt: Date.now() + 180_000, hintKey: 'qq_code_hint' });
          },
        });
      } finally {
        state.close();
      }
      return {};
    },

    async bindOneBot({ dataDir, input, signal, onChallenge }) {
      const [{ loginOneBot }, { OneBotState }, { PolicyFile }] = await Promise.all([
        import('../../../daemon/src/onebot/auth.mjs'),
        import('../../../daemon/src/onebot/state.mjs'),
        import('../../../daemon/src/onebot/policy.mjs'),
      ]);
      fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      const state = new OneBotState(dataDir);
      const timeout = AbortSignal.timeout(300_000);
      const combined = AbortSignal.any([signal, timeout]);
      try {
        const bound = await loginOneBot({
          state,
          url: input.url,
          token: input.token,
          signal: combined,
          onChallenge: ({ code, selfId, selfName }) => {
            const target = selfName ? `${selfName} (${selfId})` : String(selfId || 'QQ');
            onChallenge({ code, target, expiresAt: Date.now() + 300_000, hintKey: 'onebot_code_hint' });
          },
        });
        const policyFile = new PolicyFile(dataDir).path;
        try { fs.writeFileSync(policyFile, ONEBOT_STARTER_POLICY, { flag: 'wx', mode: 0o600 }); } catch (error) {
          if (error.code !== 'EEXIST') throw error;
        }
        return { groups: (bound.groups ?? []).slice(0, 20), policyPath: policyFile };
      } finally {
        state.close();
      }
    },
  };
}

function classifyBindError(type, error) {
  if (error instanceof FlowError) return { code: error.code, message: error.details?.message ?? error.code };
  const msg = String(error?.message ?? error ?? '');
  if (error?.name === 'TimeoutError' || /timeout/i.test(error?.code ?? '')) {
    return { code: 'bind_timeout', message: msg };
  }
  if (type === 'telegram') {
    if (error?.code === 401 || error?.code === 404 || msg === 'Invalid Telegram bot token') return { code: 'invalid_telegram_token', message: msg };
    if (error?.code === 409) return { code: 'telegram_conflict', message: msg };
    if (/active webhook/.test(msg)) return { code: 'telegram_webhook_active', message: msg };
  }
  if (type === 'slack') {
    if (error?.auth) return { code: 'slack_auth_failed', message: msg };
    if (/belongs to another app/.test(msg)) return { code: 'slack_app_mismatch', message: msg };
    if (/Socket Mode was turned off/.test(msg)) return { code: 'slack_socket_mode_off', message: msg };
    if (/Another program is receiving/.test(msg)) return { code: 'slack_conflict', message: msg };
  }
  if (type === 'qq') {
    if (/Invalid QQ AppID or AppSecret/.test(msg)) return { code: 'invalid_qq_credentials', message: msg };
    if (/gateway/.test(msg)) return { code: 'qq_gateway_failed', message: msg };
  }
  if (type === 'onebot') {
    if (error?.auth) return { code: 'onebot_auth_failed', message: msg };
    if (/Could not connect/.test(msg)) return { code: 'onebot_unreachable', message: msg };
    if (/invalid login account/.test(msg)) return { code: 'onebot_not_logged_in', message: msg };
  }
  if (type === 'weixin' && error?.code) {
    return { code: error.code, message: msg };
  }
  if (type === 'email' && /IMAP LOGIN failed|SMTP AUTH/.test(msg)) {
    return { code: 'email_auth_failed', message: msg };
  }
  return { code: 'bind_failed', message: msg };
}

function writeEmailAccountExclusive(file, account) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, `${JSON.stringify(account, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  fs.chmodSync(file, 0o600);
}

function allocateExclusiveEmailAccount(env, agentId, address, existingIds, accountDoc) {
  const taken = [...existingIds];
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const mailboxId = emailInstanceId(address, taken);
    const accountPath = emailAccountPath(env, agentId, mailboxId);
    try {
      writeEmailAccountExclusive(accountPath, accountDoc);
      return { mailboxId, accountPath };
    } catch (error) {
      if (error?.code === 'EEXIST') {
        taken.push(mailboxId);
        continue;
      }
      throw error;
    }
  }
  throw new FlowError(409, 'manifest_conflict');
}

export function createChannelFlows({
  env = process.env,
  fetchImpl = globalThis.fetch,
  jobs = null,
  setup = null,
  drivers: customDrivers = null,
  idleMs = DEFAULT_IDLE_MS,
} = {}) {
  const drivers = { ...defaultDrivers({ fetchImpl }), ...(customDrivers ?? {}) };
  let active = null;
  let starting = false;
  const syncLocks = new Map();

  const isFlowActive = (flow) => Boolean(flow && ['running', 'committing', 'cancelling'].includes(flow.state));

  function assertExternalNotBusy() {
    const setupState = setup?.latest?.()?.state;
    if (setupState === 'running' || setupState === 'cancelling') throw new FlowError(409, 'busy');
    if (jobs?.busy?.()) throw new FlowError(409, 'busy');
  }

  function assertNotBusy() {
    assertExternalNotBusy();
    if (starting || isFlowActive(active)) throw new FlowError(409, 'busy');
  }

  // Synchronously claims the single interactive flow slot before any await so
  // concurrent start requests (e.g. manual Lark verification or new-instance
  // setup) cannot both pass the busy check and overwrite `active`.
  function reserveStart() {
    assertNotBusy();
    starting = true;
    let released = false;
    return () => {
      if (!released) {
        released = true;
        starting = false;
      }
    };
  }

  async function withInstanceSyncLock(instanceId, fn) {
    const prev = syncLocks.get(instanceId) ?? Promise.resolve();
    let releaseNext;
    const next = new Promise((resolve) => { releaseNext = resolve; });
    const tail = prev.then(() => next);
    syncLocks.set(instanceId, tail);
    await prev;
    try {
      return await fn();
    } finally {
      releaseNext();
      if (syncLocks.get(instanceId) === tail) syncLocks.delete(instanceId);
    }
  }

  function startServiceJob(action, instanceId) {
    if (!jobs) return { job: null, restartRequired: true };
    const started = jobs.start(action, instanceId);
    if (started.refused) return { job: null, restartRequired: true };
    const { id, status, phase, createdAt, finishedAt, error } = started.job;
    return {
      job: {
        id,
        action,
        all: false,
        status,
        phase: phase ?? null,
        createdAt: Date.parse(createdAt),
        finishedAt: finishedAt ? Date.parse(finishedAt) : null,
        error: error ?? null,
        result: null,
      },
      restartRequired: false,
    };
  }

  function snapshot(flow) {
    return {
      id: flow.id,
      mode: flow.mode,
      instanceId: flow.instanceId,
      channelType: flow.channelType,
      state: flow.state,
      version: flow.version,
      step: flow.step,
      scan: flow.scan,
      challenge: flow.challenge,
      inputRequest: flow.inputRequest ? { id: flow.inputRequest.id, kind: flow.inputRequest.kind, error: flow.inputRequest.error ?? null } : null,
      warnings: [...flow.warnings],
      result: flow.result,
      error: flow.error,
    };
  }

  function touch(flow) {
    flow.version += 1;
    flow.seenAt = Date.now();
  }

  function readCatalog(agent, { writable = false } = {}) {
    const { value: manifest } = readManifest(env);
    const revision = manifestRevision(manifest);
    const larkCliAvailable = Boolean(resolveLarkCliBin(env, manifest));
    const mailboxes = mailboxesOf(agent);
    return {
      writable,
      controllable: Boolean(jobs),
      revision,
      instance: {
        id: agent.id,
        displayName: agent.displayName,
        channel: agent.channel,
        connectors: [...agent.connectors],
      },
      larkCliAvailable,
      privacyConsent: {
        version: PRIVACY_CONSENT_VERSION,
        outdated: consentOutdated(agent.privacyConsent),
        current: agent.privacyConsent ?? null,
        capabilities: consentChoices({ botOnly: false }).map(({ value, owner, initial }) => ({ value, owner, initial })),
      },
      mailboxes: mailboxes.map((item) => ({ id: item.id, address: item.address })),
      slack: {
        createUrl: createAppUrl(agent.displayName),
        manifest: appManifest(agent.displayName),
      },
      onebot: {
        savedUrl: savedOneBotUrl(agent.dataDir),
      },
      channels: BUILTIN_CONNECTORS.filter((id) => capabilities.connectors[id] !== false).map((id) => ({
        id,
        canBePrimary: BUILTIN_CHANNELS.includes(id),
        repeatable: id === 'email',
        connected: agent.connectors.includes(id),
        available: id === 'lark' ? larkCliAvailable : true,
        sync: id === 'dingtalk' || id === 'email',
      })),
    };
  }

  function renameChannel(agent, body) {
    assertNotBusy();
    const name = channelName(body?.channelName);
    const id = body.connectorId;
    updateManifest(resolveDeploymentManifestPath(env), (value, deployment) => {
      const index = deployment.agents.findIndex((item) => item.id === agent.id);
      const current = deployment.agents[index];
      if (!current) throw new FlowError(404, 'instance_not_found');
      if (body.revision !== channelRevision(current)) throw new FlowError(409, 'manifest_conflict');
      if (id === current.channel || id === 'email' ||
          (!current.connectors.includes(id) && !current.emailAccounts.some((mailbox) => mailbox.id === id))) {
        throw new FlowError(400, 'invalid_channel');
      }
      setChannelName(value.agents[index], id, name);
    });
    return { saved: true, connectorId: id, channelName: name };
  }

  async function addSyncChannel(agent, body) {
    assertNotBusy();
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new FlowError(400, 'invalid_body');
    const type = trimString(body.channelType);
    const name = channelName(body.channelName ?? '');
    if (type !== 'dingtalk' && type !== 'email') throw new FlowError(400, 'async_channel_required');

    const { path: configPath, value: manifest } = readManifest(env);
    if (body.revision && body.revision !== manifestRevision(manifest)) throw new FlowError(409, 'manifest_conflict');
    if (type !== 'email' && agent.connectors.includes(type)) throw new FlowError(409, 'channel_already_connected');

    const existingMailboxes = mailboxesOf(agent);
    const takenEmails = existingMailboxes.map((item) => item.address).filter(Boolean).map((item) => item.toLowerCase());
    const validated = validateChannelInput(type, body.payload ?? {}, { takenEmails });

    let connectorId = type;
    if (type === 'dingtalk') {
      await withInstanceSyncLock(agent.id, async () => {
        const { value: latest } = readManifest(env);
        if (body.revision && body.revision !== manifestRevision(latest)) throw new FlowError(409, 'manifest_conflict');
        const freshAgent = latest?.agents?.find((item) => item.id === agent.id);
        if (!freshAgent) throw new FlowError(404, 'instance_not_found');
        const currentConnectors = Array.isArray(freshAgent.connectors) ? freshAgent.connectors : [freshAgent.channel || 'lark'];
        if (currentConnectors.includes('dingtalk')) throw new FlowError(409, 'channel_already_connected');
        try {
          await drivers.verifyDingTalk(validated, agent.dataDir);
        } catch (error) {
          const classified = classifyBindError('dingtalk', error);
          throw new FlowError(400, classified.code, { message: classified.message });
        }
        updateManifest(configPath, (value, deployment) => {
          if (body.revision && manifestRevision(value) !== body.revision) throw new FlowError(409, 'manifest_conflict');
          const index = deployment.agents.findIndex((item) => item.id === agent.id);
          if (index < 0) throw new FlowError(404, 'instance_not_found');
          const current = value.agents[index];
          const list = Array.isArray(current.connectors) ? [...current.connectors] : [current.channel || 'lark'];
          if (list.includes('dingtalk')) throw new FlowError(409, 'channel_already_connected');
          list.push('dingtalk');
          setChannelName(current, type, name);
          current.connectors = list;
        });
      });
    } else {
      let verified;
      try {
        verified = await drivers.verifyEmail(validated);
      } catch (error) {
        const classified = classifyBindError('email', error);
        throw new FlowError(400, classified.code, { message: classified.message });
      }
      const accountDoc = { address: validated.address, password: validated.password, imap: validated.imap, smtp: validated.smtp };
      // Serialize commits for the same instance, recompute mailboxId inside the
      // manifest lock, exclusively create the credential file (`wx`), and only
      // remove a file exclusively created by this request if saving fails.
      connectorId = await withInstanceSyncLock(agent.id, async () => {
        let createdAccountPath = null;
        let allocatedId = null;
        try {
          updateManifest(configPath, (value, deployment) => {
            if (body.revision && manifestRevision(value) !== body.revision) throw new FlowError(409, 'manifest_conflict');
            const index = deployment.agents.findIndex((item) => item.id === agent.id);
            if (index < 0) throw new FlowError(404, 'instance_not_found');
            const current = value.agents[index];
            const accounts = Array.isArray(current.emailAccounts) ? [...current.emailAccounts] : [];
            const latestTaken = accounts
              .map((entry) => readEmailAccount(entry.config)?.address?.toLowerCase())
              .filter(Boolean);
            if (latestTaken.includes(validated.address)) {
              throw new FlowError(400, 'validation_failed', { fieldErrors: { address: 'email_already_connected' } });
            }
            const { mailboxId, accountPath } = allocateExclusiveEmailAccount(
              env,
              agent.id,
              validated.address,
              accounts.map((entry) => entry.id),
              accountDoc,
            );
            createdAccountPath = accountPath;
            allocatedId = mailboxId;
            const list = Array.isArray(current.connectors) ? [...current.connectors] : [current.channel || 'lark'];
            if (!list.includes('email')) list.push('email');
            current.connectors = list;
            accounts.push({ id: mailboxId, config: accountPath });
            current.emailAccounts = accounts;
            setChannelName(current, mailboxId, name);
          });
          return allocatedId;
        } catch (error) {
          if (createdAccountPath) fs.rmSync(createdAccountPath, { force: true });
          throw error;
        }
      });
      const restart = startServiceJob('restart', agent.id);
      return {
        saved: true,
        connectorId,
        channelType: 'email',
        address: validated.address,
        idle: Boolean(verified?.idle),
        ...restart,
      };
    }

    const restart = startServiceJob('restart', agent.id);
    return { saved: true, connectorId, channelType: type, ...restart };
  }

  // Launches a managed single-channel binding flow for either adding a channel
  // to an existing instance or creating a brand-new instance.
  async function startBindingFlow({
    mode,
    instanceId,
    displayName,
    dataDir,
    channelType,
    validated,
    profile = null,
    larkCliBin = null,
    onCommit,
    onCleanup = null,
    reservation = null,
  }) {
    const release = reservation ?? reserveStart();
    let flow;
    let controller;
    try {
      if (channelType === 'lark' && validated.source === 'manual') {
        await drivers.verifyLarkManualApp(validated.app);
      }
      // Re-check external locks and active slot right before claiming `active`.
      assertExternalNotBusy();
      if (isFlowActive(active)) throw new FlowError(409, 'busy');

      controller = new AbortController();
      flow = {
        id: randomBytes(8).toString('hex'),
        mode,
        instanceId,
        channelType,
        state: 'running',
        version: 1,
        seenAt: Date.now(),
        step: { current: 1, total: 1, labelKey: `${channelType}_connecting` },
        scan: null,
        challenge: null,
        inputRequest: null,
        warnings: [],
        result: null,
        error: null,
        controller,
        idleTimer: null,
      };

      const idle = setInterval(() => {
        if (Date.now() - flow.seenAt > idleMs && ['running', 'cancelling'].includes(flow.state)) {
          flow.state = 'cancelling';
          touch(flow);
          controller.abort(new Error('flow_idle_timeout'));
        }
      }, Math.min(idleMs, 30_000));
      idle.unref();
      flow.idleTimer = idle;
      active = flow;
    } finally {
      release();
    }

    const callbacks = {
      onStep: (current, total, labelKey) => {
        flow.step = { current, total, labelKey };
        touch(flow);
      },
      onScan: (scan) => {
        flow.scan = scan;
        touch(flow);
      },
      onStatus: (statusKey) => {
        if (flow.scan) flow.scan = { ...flow.scan, statusKey };
        touch(flow);
      },
      onChallenge: (challenge) => {
        flow.challenge = challenge;
        touch(flow);
      },
      onWarning: (code) => {
        if (!flow.warnings.includes(code)) {
          flow.warnings.push(code);
          touch(flow);
        }
      },
      onInputRequest: (kind) => new Promise((resolve, reject) => {
        const reqId = randomBytes(4).toString('hex');
        flow.scan = null;
        flow.inputRequest = { id: reqId, kind, error: null, resolve, reject };
        touch(flow);
        const onAbort = () => {
          if (flow.inputRequest?.id === reqId) flow.inputRequest = null;
          reject(new Error('aborted'));
        };
        if (controller.signal.aborted) onAbort();
        else controller.signal.addEventListener('abort', onAbort, { once: true });
      }),
    };

    const run = async () => {
      try {
        const plan = { id: instanceId, displayName, dataDir };
        let bound = {};
        if (channelType === 'lark') {
          bound = await drivers.bindLark({
            plan, input: validated, profile: profile || `superagent-${instanceId}`, larkCliBin,
            signal: controller.signal, ...callbacks,
          });
        } else if (channelType === 'weixin') {
          bound = await drivers.bindWeixin({ dataDir, signal: controller.signal, ...callbacks });
        } else if (channelType === 'telegram') {
          bound = await drivers.bindTelegram({ dataDir, input: validated, signal: controller.signal, ...callbacks });
        } else if (channelType === 'slack') {
          bound = await drivers.bindSlack({ dataDir, plan, input: validated, signal: controller.signal, ...callbacks });
        } else if (channelType === 'qq') {
          bound = await drivers.bindQQ({ dataDir, input: validated, signal: controller.signal, ...callbacks });
        } else if (channelType === 'onebot') {
          bound = await drivers.bindOneBot({ dataDir, input: validated, signal: controller.signal, ...callbacks });
        } else {
          throw new FlowError(400, 'unsupported_channel');
        }

        if (controller.signal.aborted) throw new Error('aborted');
        flow.state = 'committing';
        flow.scan = null;
        flow.challenge = null;
        flow.inputRequest = null;
        touch(flow);

        const committed = await onCommit(bound);
        flow.state = 'done';
        flow.result = { ...bound, ...committed };
        touch(flow);
      } catch (error) {
        await onCleanup?.().catch(() => {});
        flow.scan = null;
        flow.challenge = null;
        flow.inputRequest = null;
        if (controller.signal.aborted) {
          flow.state = 'cancelled';
          flow.error = null;
        } else {
          flow.state = 'failed';
          flow.error = classifyBindError(channelType, error);
        }
        touch(flow);
      } finally {
        clearInterval(flow.idleTimer);
        flow.idleTimer = null;
      }
    };

    void run();
    // Give synchronous/immediate setup callbacks one tick to populate initial QR/challenge.
    await new Promise((resolve) => { setImmediate(resolve); });
    return snapshot(flow);
  }

  async function startAddChannelFlow(agent, body) {
    assertNotBusy();
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new FlowError(400, 'invalid_body');
    const type = trimString(body.channelType);
    const name = channelName(body.channelName ?? '');
    if (type === 'dingtalk' || type === 'email') throw new FlowError(400, 'sync_channel_required');

    const { path: configPath, value: manifest } = readManifest(env);
    if (body.revision && body.revision !== manifestRevision(manifest)) throw new FlowError(409, 'manifest_conflict');
    if (agent.connectors.includes(type)) throw new FlowError(409, 'channel_already_connected');

    const larkCliBin = type === 'lark' ? resolveLarkCliBin(env, manifest) : null;
    const setPrimary = body.setPrimary === true && BUILTIN_CHANNELS.includes(type);
    const validated = validateChannelInput(type, body.payload ?? {}, {
      requireConsent: type === 'lark' && consentOutdated(agent.privacyConsent),
      larkCliAvailable: Boolean(larkCliBin),
    });
    const profile = type === 'lark' ? (agent.profile || `superagent-${agent.id}`) : null;

    return startBindingFlow({
      mode: 'add-channel',
      instanceId: agent.id,
      displayName: agent.displayName,
      dataDir: agent.dataDir,
      channelType: type,
      validated,
      profile,
      larkCliBin,
      onCommit: async (bound) => {
        updateManifest(configPath, (value, deployment) => {
          if (body.revision && manifestRevision(value) !== body.revision) throw new FlowError(409, 'manifest_conflict');
          const index = deployment.agents.findIndex((item) => item.id === agent.id);
          if (index < 0) throw new FlowError(404, 'instance_not_found');
          const current = value.agents[index];
          const list = Array.isArray(current.connectors) ? [...current.connectors] : [current.channel || 'lark'];
          if (!list.includes(type)) list.push(type);
          current.connectors = list;
          if (setPrimary) current.channel = type;
          else setChannelName(current, type, name);
          if (type === 'lark') {
            current.profile = bound.profile || profile;
            if (validated.access === 'bot') {
              current.larkMessageAccess = 'bot';
              if (bound.ownerOpenId) current.larkOwnerOpenId = bound.ownerOpenId;
            } else {
              delete current.larkMessageAccess;
              delete current.larkOwnerOpenId;
            }
            if (validated.privacyConsent) current.privacyConsent = validated.privacyConsent;
          }
        });
        const restart = startServiceJob('restart', agent.id);
        return {
          instanceId: agent.id,
          connectorId: type,
          displayName: agent.displayName,
          primary: setPrimary || agent.channel === type,
          ...restart,
        };
      },
    });
  }

  function readFlow(id, { mode = null, instanceId = null, version = null } = {}) {
    if (!active || active.id !== id) return null;
    if (mode && active.mode !== mode) return null;
    if (instanceId && active.instanceId !== instanceId) return null;
    active.seenAt = Date.now();
    if (version !== null && active.version === version) {
      return { id: active.id, state: active.state, version: active.version, unchanged: true };
    }
    return snapshot(active);
  }

  function submitFlowInput(id, body, { mode = null, instanceId = null } = {}) {
    if (!active || active.id !== id) return null;
    if (mode && active.mode !== mode) return null;
    if (instanceId && active.instanceId !== instanceId) return null;
    if (!active.inputRequest) throw new FlowError(409, 'not_open');
    const value = trimString(body?.value);
    if (!value) throw new FlowError(400, 'invalid_body');
    const pending = active.inputRequest;
    active.inputRequest = null;
    touch(active);
    pending.resolve(value);
    return snapshot(active);
  }

  function cancelFlow(id, { mode = null, instanceId = null } = {}) {
    if (!active || active.id !== id) return null;
    if (mode && active.mode !== mode) return null;
    if (instanceId && active.instanceId !== instanceId) return null;
    if (['running', 'committing'].includes(active.state)) {
      active.state = 'cancelling';
      touch(active);
      active.controller.abort(new Error('cancelled'));
    }
    return snapshot(active);
  }

  function isBusy() {
    return starting || isFlowActive(active);
  }

  return {
    readCatalog,
    addSyncChannel,
    renameChannel,
    startAddChannelFlow,
    startBindingFlow,
    readFlow,
    submitFlowInput,
    cancelFlow,
    startServiceJob,
    assertNotBusy,
    reserveStart,
    isBusy,
  };
}
