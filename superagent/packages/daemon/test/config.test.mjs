// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getConfig, privateRegularFile, projectDir } from '../src/config.mjs';
import { RESERVED_SLOTS, WORKER_SLOTS } from '../src/tasks.mjs';
import { managedPiBin } from '../src/pi-runtime.mjs';

const saved = new Map();

function setEnv(name, value) {
  if (!saved.has(name)) saved.set(name, process.env[name]);
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

afterEach(() => {
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  saved.clear();
});

describe('configuration safety', { concurrency: false }, () => {
  it('validates primary, backup and failback timeout without changing backend model defaults', () => {
    setEnv('OV_SUPERAGENT_PRIMARY_RUNTIME', undefined);
    setEnv('OV_SUPERAGENT_FALLBACK_RUNTIME', undefined);
    setEnv('OV_SUPERAGENT_FALLBACK_RETURN_AFTER_MS', undefined);
    setEnv('FALLBACK_MODEL', undefined);
    assert.equal(getConfig().primaryRuntime, '');
    assert.equal(getConfig().fallbackRuntime, '', 'no backup unless one is configured');
    assert.equal(getConfig().fallbackReturnAfterMs, 600_000);
    assert.equal(getConfig().fallbackModel, '', 'a backup names no model of its own either');
    setEnv('OV_SUPERAGENT_PRIMARY_RUNTIME', 'traex');
    setEnv('OV_SUPERAGENT_FALLBACK_RUNTIME', 'pi');
    setEnv('OV_SUPERAGENT_FALLBACK_RETURN_AFTER_MS', '2000');
    assert.equal(getConfig().primaryRuntime, 'traex');
    assert.equal(getConfig().fallbackRuntime, 'pi');
    assert.equal(getConfig().fallbackModel, '');
    assert.equal(getConfig().fallbackReturnAfterMs, 2000);
    setEnv('OV_SUPERAGENT_FALLBACK_RETURN_AFTER_MS', '-1');
    assert.throws(() => getConfig(), /FALLBACK_RETURN_AFTER_MS/);
    setEnv('OV_SUPERAGENT_FALLBACK_RETURN_AFTER_MS', '600000');
    setEnv('OV_SUPERAGENT_FALLBACK_RUNTIME', 'missing');
    assert.throws(() => getConfig(), /FALLBACK_RUNTIME/);
  });
  it('resolves relative CLI overrides against the connector cwd while preserving names and absolute paths', () => {
    const absolute = path.resolve(projectDir, '/opt/custom tools/renamed-cli');
    for (const [envKey, configKey] of [['LARK_CLI_BIN', 'larkCliBin'], ['SLACK_CLI_BIN', 'slackCliBin']]) {
      for (const [value, expected] of [
        ['custom-cli', 'custom-cli'],
        [absolute, absolute],
        ['./custom tools/renamed-cli', path.join(projectDir, 'custom tools', 'renamed-cli')],
        ['custom tools/renamed-cli', path.join(projectDir, 'custom tools', 'renamed-cli')],
        [path.join('custom tools', 'renamed-cli'), path.join(projectDir, 'custom tools', 'renamed-cli')],
      ]) {
        setEnv(envKey, value);
        assert.equal(getConfig()[configKey], expected);
      }
    }
  });

  it('defaults mid-task updates off and turns them on with the instance switch only', () => {
    setEnv('OV_SUPERAGENT_TASK_PROGRESS_ENABLED', undefined);
    assert.equal(getConfig().taskProgressEnabled, false);
    setEnv('OV_SUPERAGENT_TASK_PROGRESS_ENABLED', 'true');
    assert.equal(getConfig().taskProgressEnabled, true);
    assert.equal('taskProgressIntervalMs' in getConfig(), false, 'the pace is the gate\'s, not a setting');
  });

  it('defaults timer storage to OV and accepts only OV or SQLite', () => {
    setEnv('OV_SUPERAGENT_TIMER_STORAGE', undefined);
    assert.equal(getConfig().timerStorage, 'ov');
    assert.equal(getConfig().instanceId, 'default');
    setEnv('OV_SUPERAGENT_TIMER_STORAGE', 'sqlite');
    assert.equal(getConfig().timerStorage, 'sqlite');
    setEnv('OV_SUPERAGENT_TIMER_STORAGE', 'other');
    assert.throws(() => getConfig(), /OV_SUPERAGENT_TIMER_STORAGE/);
  });

  it('defaults compact tools on and allows explicit boolean disable', () => {
    setEnv('OV_SUPERAGENT_COMPACT_TOOLS', undefined);
    assert.equal(getConfig().compactTools, true);
    for (const off of ['0', 'false', 'off', 'no', 'FALSE']) {
      setEnv('OV_SUPERAGENT_COMPACT_TOOLS', off);
      assert.equal(getConfig().compactTools, false, `off=${off}`);
    }
    for (const on of ['1', 'true', 'on', 'yes']) {
      setEnv('OV_SUPERAGENT_COMPACT_TOOLS', on);
      assert.equal(getConfig().compactTools, true, `on=${on}`);
    }
    setEnv('OV_SUPERAGENT_COMPACT_TOOLS', 'maybe');
    assert.throws(() => getConfig(), /OV_SUPERAGENT_COMPACT_TOOLS must be a boolean/);
    setEnv('OV_SUPERAGENT_COMPACT_TOOLS', undefined);
  });

  it('accepts QQ as the primary channel without putting credentials in config', () => {
    setEnv('OV_SUPERAGENT_CHANNEL', 'qq');
    setEnv('OV_SUPERAGENT_CONNECTORS_JSON', '["qq","telegram"]');
    const config = getConfig();
    assert.equal(config.channel, 'qq');
    assert.deepEqual(config.connectors, ['qq', 'telegram']);
    assert.equal(config.qqAppSecret, undefined);
  });

  it('accepts OneBot as the primary channel and next to the QQ bot connector', () => {
    setEnv('OV_SUPERAGENT_CHANNEL', 'onebot');
    setEnv('OV_SUPERAGENT_CONNECTORS_JSON', '["onebot","qq"]');
    const config = getConfig();
    assert.equal(config.channel, 'onebot');
    assert.deepEqual(config.connectors, ['onebot', 'qq']);
    setEnv('OV_SUPERAGENT_CONNECTORS_JSON', '["onebot","matrix"]');
    assert.throws(() => getConfig(), /unsupported connector/);
  });

  it('accepts an external connector program as a channel without treating it as a built-in', () => {
    setEnv('OV_SUPERAGENT_CHANNEL', 'mattermost');
    setEnv('OV_SUPERAGENT_CONNECTORS_JSON', '["mattermost","lark"]');
    setEnv('OV_SUPERAGENT_EXTERNAL_CONNECTORS_JSON', JSON.stringify([
      { id: 'mattermost', command: '/usr/local/bin/ovsa-mattermost', args: ['--once'] },
    ]));
    const config = getConfig();
    assert.equal(config.channel, 'mattermost');
    assert.deepEqual(config.connectors, ['mattermost', 'lark']);
    assert.deepEqual(config.externalConnectors, [{
      id: 'mattermost', command: path.normalize('/usr/local/bin/ovsa-mattermost'), args: ['--once'], prompt: null,
    }]);
    setEnv('OV_SUPERAGENT_CHANNEL', 'lark');
    setEnv('OV_SUPERAGENT_CONNECTORS_JSON', '["lark"]');
    setEnv('OV_SUPERAGENT_EXTERNAL_CONNECTORS_JSON', JSON.stringify([{ id: 'lark', command: '/bin/true' }]));
    assert.throws(() => getConfig(), /built-in/);
    setEnv('OV_SUPERAGENT_EXTERNAL_CONNECTORS_JSON', JSON.stringify([{ id: 'discord', command: 'ovsa-discord' }]));
    setEnv('OV_SUPERAGENT_CONNECTORS_JSON', '["discord"]');
    setEnv('OV_SUPERAGENT_CHANNEL', 'discord');
    assert.throws(() => getConfig(), /absolute path/);
    setEnv('OV_SUPERAGENT_EXTERNAL_CONNECTORS_JSON', JSON.stringify([{ id: 'discord', command: '/usr/local/bin/ovsa-discord' }]));
    setEnv('OV_SUPERAGENT_CONNECTORS_JSON', '["lark"]');
    setEnv('OV_SUPERAGENT_CHANNEL', 'lark');
    assert.throws(() => getConfig(), /not listed/);
    setEnv('OV_SUPERAGENT_EXTERNAL_CONNECTORS_JSON', JSON.stringify([
      { id: 'discord', command: '/usr/local/bin/ovsa-discord' },
      { id: 'discord', command: '/usr/local/bin/ovsa-other' },
    ]));
    setEnv('OV_SUPERAGENT_CONNECTORS_JSON', '["discord"]');
    setEnv('OV_SUPERAGENT_CHANNEL', 'discord');
    assert.throws(() => getConfig(), /two connectors called discord/);
    setEnv('OV_SUPERAGENT_EXTERNAL_CONNECTORS_JSON', JSON.stringify([{ id: 'timer', command: '/bin/true' }]));
    setEnv('OV_SUPERAGENT_CONNECTORS_JSON', '["timer"]');
    setEnv('OV_SUPERAGENT_CHANNEL', 'timer');
    assert.throws(() => getConfig(), /reserved/);
    const missing = path.join(os.tmpdir(), 'ovsa-missing-prompt.md');
    setEnv('OV_SUPERAGENT_EXTERNAL_CONNECTORS_JSON', JSON.stringify([{ id: 'discord', command: '/usr/local/bin/ovsa-discord', prompt: missing }]));
    setEnv('OV_SUPERAGENT_CONNECTORS_JSON', '["discord"]');
    setEnv('OV_SUPERAGENT_CHANNEL', 'discord');
    assert.throws(() => getConfig(), /prompt does not exist/);
    const promptDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsa-prompt-'));
    const prompt = path.join(promptDir, 'rules.md');
    fs.writeFileSync(prompt, 'rules');
    try {
      setEnv('OV_SUPERAGENT_EXTERNAL_CONNECTORS_JSON', JSON.stringify([{ id: 'discord', command: '/usr/local/bin/ovsa-discord', prompt }]));
      assert.equal(getConfig().externalConnectors[0].prompt, prompt);
      setEnv('OV_SUPERAGENT_EXTERNAL_CONNECTORS_JSON', JSON.stringify([{ id: 'discord', command: '/usr/local/bin/ovsa-discord', prompt: promptDir }]));
      assert.throws(() => getConfig(), /regular file/);
    } finally {
      fs.rmSync(promptDir, { recursive: true, force: true });
    }
  });

  it('moves temporary files independently of persistent data and ignores TMPDIR', () => {
    setEnv('OV_SUPERAGENT_DATA_DIR', '/root/.local/share/superagent-primary');
    setEnv('OV_SUPERAGENT_WORKSPACE', '/work/superagent-primary');
    setEnv('OV_SUPERAGENT_TEMP_DIR', undefined);
    setEnv('TMPDIR', '/tmp/system-temp');
    const original = getConfig();
    // The manifest's data directory keeps its POSIX form, but the default temp
    // directory is a local path this host joins itself.
    assert.equal(original.dataDir, '/root/.local/share/superagent-primary');
    assert.equal(original.tempDir, path.join(original.dataDir, 'tmp'));
    setEnv('OV_SUPERAGENT_TEMP_DIR', '/tmp/superagent-primary/');
    const configured = getConfig();
    assert.equal(configured.tempDir.startsWith('/') ? path.posix.resolve(configured.tempDir) : path.resolve(configured.tempDir), '/tmp/superagent-primary');
    for (const field of ['dataDir', 'databasePath', 'lockPath', 'workspace']) {
      assert.equal(configured[field], original[field]);
    }
    setEnv('OV_SUPERAGENT_TEMP_DIR', '');
    assert.equal(getConfig().tempDir, original.tempDir);
    setEnv('OV_SUPERAGENT_TEMP_DIR', 'relative/tmp');
    assert.throws(() => getConfig(), /OV_SUPERAGENT_TEMP_DIR must be an absolute path/);
  });

  it('accepts Telegram as primary and alongside existing connectors without putting keys in config', () => {
    setEnv('OV_SUPERAGENT_CHANNEL', 'telegram');
    setEnv('OV_SUPERAGENT_CONNECTORS_JSON', '["telegram","weixin"]');
    const config = getConfig();
    assert.equal(config.channel, 'telegram');
    assert.deepEqual(config.connectors, ['telegram', 'weixin']);
    assert.equal(config.telegramToken, undefined);
  });
  it('accepts Slack and a bot reply fuse that defaults to 20 and can be turned off', () => {
    setEnv('OV_SUPERAGENT_CHANNEL', 'slack');
    setEnv('OV_SUPERAGENT_CONNECTORS_JSON', '["slack","lark"]');
    setEnv('OV_SUPERAGENT_BOT_REPLY_FUSE', undefined);
    const config = getConfig();
    assert.equal(config.channel, 'slack');
    assert.equal(config.botReplyFuse, 20);
    setEnv('OV_SUPERAGENT_BOT_REPLY_FUSE', '0');
    assert.equal(getConfig().botReplyFuse, 0);
    setEnv('OV_SUPERAGENT_BOT_REPLY_FUSE', '-1');
    assert.throws(() => getConfig(), /OV_SUPERAGENT_BOT_REPLY_FUSE/);
  });
  it('defaults timer occurrence checks to five minutes and allows an override', () => {
    setEnv('OV_SUPERAGENT_TIMER_OCCURRENCE_CHECK_DELAY_MS', undefined);
    assert.equal(getConfig().timerOccurrenceCheckDelayMs, 300_000);
    setEnv('OV_SUPERAGENT_TIMER_OCCURRENCE_CHECK_DELAY_MS', '120000');
    assert.equal(getConfig().timerOccurrenceCheckDelayMs, 120_000);
    setEnv('OV_SUPERAGENT_TIMER_OCCURRENCE_CHECK_DELAY_MS', '999');
    assert.throws(() => getConfig(), /OV_SUPERAGENT_TIMER_OCCURRENCE_CHECK_DELAY_MS/);
  });
  it('offers an undecided input twice by default, with a bounded override', () => {
    setEnv('OV_SUPERAGENT_DECISION_REMINDER_LIMIT', undefined);
    assert.equal(getConfig().decisionReminderLimit, 2);
    setEnv('OV_SUPERAGENT_DECISION_REMINDER_LIMIT', '5');
    assert.equal(getConfig().decisionReminderLimit, 5);
    setEnv('OV_SUPERAGENT_DECISION_REMINDER_LIMIT', '0');
    assert.equal(getConfig().decisionReminderLimit, 0);
    setEnv('OV_SUPERAGENT_DECISION_REMINDER_LIMIT', '-1');
    assert.throws(() => getConfig(), /OV_SUPERAGENT_DECISION_REMINDER_LIMIT/);
  });
  it('runs the workers scheduler unless the instance picks legacy or the inbox', () => {
    setEnv('OV_SUPERAGENT_SCHEDULER', undefined);
    assert.equal(getConfig().scheduler, 'workers');
    setEnv('OV_SUPERAGENT_SCHEDULER', 'legacy');
    assert.equal(getConfig().scheduler, 'legacy');
    setEnv('OV_SUPERAGENT_SCHEDULER', 'inbox');
    assert.equal(getConfig().scheduler, 'inbox');
    setEnv('OV_SUPERAGENT_SCHEDULER', 'workers');
    assert.equal(getConfig().scheduler, 'workers');
    setEnv('OV_SUPERAGENT_SCHEDULER', 'parallel');
    assert.throws(() => getConfig(), /OV_SUPERAGENT_SCHEDULER must be one of: legacy, inbox, workers/);
    setEnv('OV_SUPERAGENT_SCHEDULER', undefined);
  });
  it('loads profile instructions and local skill references only for the configured daemon', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-profile-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const instructionsFile = path.join(dir, 'role.md');
    const skill = path.join(dir, 'SKILL.md');
    fs.writeFileSync(instructionsFile, 'Check for data skew.');
    fs.writeFileSync(skill, 'Local skill');
    const key = 'OV_SUPERAGENT_WORKER_PROFILES_JSON';
    setEnv(key, undefined);
    assert.deepEqual(getConfig().workerProfiles, []);
    setEnv(key, 'bad');
    assert.throws(() => getConfig(), /WORKER_PROFILES_JSON/);
    setEnv(key, JSON.stringify([{ id: 'data', description: 'SQL', runtime: 'codex', instructionsFile, skills: [skill] }]));
    const [profile] = getConfig().workerProfiles;
    assert.equal(profile.instructions, 'Check for data skew.');
    assert.deepEqual(profile.skills, [skill]);
    assert.deepEqual(getConfig().unavailableWorkerProfiles, []);
    // A file removed after the profile was saved disables that profile; the
    // daemon still starts, and says why (actions/service.mjs).
    fs.unlinkSync(skill);
    const config = getConfig();
    assert.deepEqual(config.workerProfiles, []);
    assert.deepEqual(config.unavailableWorkerProfiles, [{ id: 'data', reason: `missing skill ${skill}` }]);
  });

  it('lets a task choose its own worker only on an instance that turns it on', () => {
    setEnv('OV_SUPERAGENT_TASK_WORKER_CHOICE', undefined);
    assert.equal(getConfig().taskWorkerChoice, true);
    setEnv('OV_SUPERAGENT_TASK_WORKER_CHOICE', 'true');
    assert.equal(getConfig().taskWorkerChoice, true);
    setEnv('OV_SUPERAGENT_TASK_WORKER_CHOICE', 'false');
    assert.equal(getConfig().taskWorkerChoice, false);
    setEnv('OV_SUPERAGENT_TASK_WORKER_CHOICE', undefined);
  });
  it('decides onboarding automatically unless the deployment turns it on or off', () => {
    setEnv('OV_SUPERAGENT_ONBOARDING', undefined);
    assert.equal(getConfig().onboarding, 'auto');
    setEnv('OV_SUPERAGENT_ONBOARDING', 'off');
    assert.equal(getConfig().onboarding, 'off');
    setEnv('OV_SUPERAGENT_ONBOARDING', 'always');
    assert.throws(() => getConfig(), /OV_SUPERAGENT_ONBOARDING must be one of: auto, on, off/);
    setEnv('OV_SUPERAGENT_ONBOARDING', undefined);
  });
  it('takes the worker slots from the instance, the built-in counts by default', () => {
    setEnv('OV_SUPERAGENT_WORKER_SLOTS', undefined);
    setEnv('OV_SUPERAGENT_WORKER_RESERVED_SLOTS', undefined);
    assert.equal(getConfig().workerSlots, WORKER_SLOTS);
    assert.equal(getConfig().workerReservedSlots, RESERVED_SLOTS);
    setEnv('OV_SUPERAGENT_WORKER_SLOTS', '8');
    setEnv('OV_SUPERAGENT_WORKER_RESERVED_SLOTS', '2');
    assert.equal(getConfig().workerSlots, 8);
    assert.equal(getConfig().workerReservedSlots, 2);
    setEnv('OV_SUPERAGENT_WORKER_SLOTS', '0');
    assert.throws(() => getConfig(), /OV_SUPERAGENT_WORKER_SLOTS must be an integer between 1 and 64/);
    setEnv('OV_SUPERAGENT_WORKER_SLOTS', 'many');
    assert.throws(() => getConfig(), /OV_SUPERAGENT_WORKER_SLOTS must be an integer between 1 and 64/);
    setEnv('OV_SUPERAGENT_WORKER_SLOTS', undefined);
    setEnv('OV_SUPERAGENT_WORKER_RESERVED_SLOTS', '5');
    assert.equal(getConfig().workerReservedSlots, 5, 'the reserved slots come on top of the others, so they may outnumber them');
    setEnv('OV_SUPERAGENT_WORKER_RESERVED_SLOTS', '65');
    assert.throws(() => getConfig(), /OV_SUPERAGENT_WORKER_RESERVED_SLOTS must be an integer between 0 and 64/);
    setEnv('OV_SUPERAGENT_WORKER_RESERVED_SLOTS', undefined);
  });
  it('reminds about a fence-blocked input after a minute by default, with a bounded override', () => {
    setEnv('OV_SUPERAGENT_DECISION_REMINDER_LIMIT', undefined);
    setEnv('OV_SUPERAGENT_DECISION_REMINDER_DELAY_MS', undefined);
    assert.equal(getConfig().decisionReminderDelayMs, 60_000);
    setEnv('OV_SUPERAGENT_DECISION_REMINDER_DELAY_MS', '5000');
    assert.equal(getConfig().decisionReminderDelayMs, 5_000);
    setEnv('OV_SUPERAGENT_DECISION_REMINDER_DELAY_MS', '10');
    assert.throws(() => getConfig(), /OV_SUPERAGENT_DECISION_REMINDER_DELAY_MS/);
    setEnv('OV_SUPERAGENT_DECISION_REMINDER_DELAY_MS', undefined);
  });
  it('searches OV per line only on an instance that opts in; preferences need no switch', () => {
    setEnv('OV_SUPERAGENT_OV_AUTO_RECALL', undefined);
    assert.equal(getConfig().ovAutoRecall, false);
    setEnv('OV_SUPERAGENT_OV_AUTO_RECALL', 'true');
    assert.equal(getConfig().ovAutoRecall, true);
    assert.equal('ovRecallScope' in getConfig(), false);
    assert.equal('ovRemember' in getConfig(), false);
    setEnv('OV_SUPERAGENT_OV_AUTO_RECALL', undefined);
  });
  it('discovers OpenViking Skills per line unless the instance turns it off', () => {
    setEnv('OV_SUPERAGENT_OV_SKILL_RECALL', undefined);
    assert.equal(getConfig().ovSkillRecall, false);
    setEnv('OV_SUPERAGENT_OV_SKILL_RECALL', 'true');
    assert.equal(getConfig().ovSkillRecall, true);
    setEnv('OV_SUPERAGENT_OV_SKILL_RECALL', 'sometimes');
    assert.throws(() => getConfig(), /OV_SUPERAGENT_OV_SKILL_RECALL must be a boolean/);
    setEnv('OV_SUPERAGENT_OV_SKILL_RECALL', undefined);
  });
  it('enables extended OpenViking search (grep/glob) unless the instance turns it off', () => {
    setEnv('OV_SUPERAGENT_OV_EXTENDED_SEARCH', undefined);
    assert.equal(getConfig().ovExtendedSearch, true);
    setEnv('OV_SUPERAGENT_OV_EXTENDED_SEARCH', 'false');
    assert.equal(getConfig().ovExtendedSearch, false);
    setEnv('OV_SUPERAGENT_OV_EXTENDED_SEARCH', '0');
    assert.equal(getConfig().ovExtendedSearch, false);
    setEnv('OV_SUPERAGENT_OV_EXTENDED_SEARCH', 'true');
    assert.equal(getConfig().ovExtendedSearch, true);
    setEnv('OV_SUPERAGENT_OV_EXTENDED_SEARCH', 'maybe');
    assert.throws(() => getConfig(), /OV_SUPERAGENT_OV_EXTENDED_SEARCH must be a boolean/);
    setEnv('OV_SUPERAGENT_OV_EXTENDED_SEARCH', undefined);
  });
  it('enables layered OpenViking read/list unless the instance turns it off', () => {
    setEnv('OV_SUPERAGENT_OV_LAYERED_READ', undefined);
    assert.equal(getConfig().ovLayeredRead, true);
    setEnv('OV_SUPERAGENT_OV_LAYERED_READ', 'false');
    assert.equal(getConfig().ovLayeredRead, false);
    setEnv('OV_SUPERAGENT_OV_LAYERED_READ', '0');
    assert.equal(getConfig().ovLayeredRead, false);
    setEnv('OV_SUPERAGENT_OV_LAYERED_READ', 'true');
    assert.equal(getConfig().ovLayeredRead, true);
    setEnv('OV_SUPERAGENT_OV_LAYERED_READ', 'invalid');
    assert.throws(() => getConfig(), /OV_SUPERAGENT_OV_LAYERED_READ must be a boolean/);
    setEnv('OV_SUPERAGENT_OV_LAYERED_READ', undefined);
  });
  it('reads Lark messages with the owner\'s visibility unless the instance keeps to the bot\'s chats', () => {
    setEnv('OV_SUPERAGENT_LARK_MESSAGE_ACCESS', undefined);
    assert.equal(getConfig().larkMessageAccess, 'owner');
    setEnv('OV_SUPERAGENT_LARK_MESSAGE_ACCESS', 'bot');
    assert.equal(getConfig().larkMessageAccess, 'bot');
    setEnv('OV_SUPERAGENT_LARK_MESSAGE_ACCESS', 'everyone');
    assert.throws(() => getConfig(), /OV_SUPERAGENT_LARK_MESSAGE_ACCESS must be one of: owner, bot/);
    setEnv('OV_SUPERAGENT_LARK_MESSAGE_ACCESS', undefined);
  });
  it('reads the owner\'s privacy consent as a capability list, or null when none was recorded', () => {
    setEnv('OV_SUPERAGENT_PRIVACY_CONSENT_JSON', undefined);
    assert.equal(getConfig().privacyConsent, null);
    setEnv('OV_SUPERAGENT_PRIVACY_CONSENT_JSON', '["ownerDocs","linkAutoGrant"]');
    assert.deepEqual(getConfig().privacyConsent, ['ownerDocs', 'linkAutoGrant']);
    setEnv('OV_SUPERAGENT_PRIVACY_CONSENT_JSON', undefined);
  });
  it('knows a bot-only owner only by a well-formed open_id', () => {
    setEnv('OV_SUPERAGENT_LARK_OWNER_OPEN_ID', undefined);
    assert.equal(getConfig().larkOwnerOpenId, null);
    setEnv('OV_SUPERAGENT_LARK_OWNER_OPEN_ID', 'ou_owner12345678');
    assert.equal(getConfig().larkOwnerOpenId, 'ou_owner12345678');
    setEnv('OV_SUPERAGENT_LARK_OWNER_OPEN_ID', 'someone');
    assert.throws(() => getConfig(), /OV_SUPERAGENT_LARK_OWNER_OPEN_ID must be a Feishu\/Lark open_id/);
    setEnv('OV_SUPERAGENT_LARK_OWNER_OPEN_ID', undefined);
  });
  it('lets a deployment choose the voice-message trade-offs', () => {
    setEnv('OV_SUPERAGENT_LARK_VOICE_EXACT_DURATION', undefined);
    setEnv('OV_SUPERAGENT_LARK_VOICE_FILE_FALLBACK', undefined);
    assert.equal(getConfig().larkVoiceExactDuration, false);
    assert.equal(getConfig().larkVoiceFileFallback, false);
    setEnv('OV_SUPERAGENT_LARK_VOICE_EXACT_DURATION', 'true');
    setEnv('OV_SUPERAGENT_LARK_VOICE_FILE_FALLBACK', 'true');
    assert.equal(getConfig().larkVoiceExactDuration, true);
    assert.equal(getConfig().larkVoiceFileFallback, true);
    setEnv('OV_SUPERAGENT_LARK_VOICE_EXACT_DURATION', 'sometimes');
    assert.throws(() => getConfig(), /OV_SUPERAGENT_LARK_VOICE_EXACT_DURATION must be a boolean/);
    setEnv('OV_SUPERAGENT_LARK_VOICE_EXACT_DURATION', undefined);
    setEnv('OV_SUPERAGENT_LARK_VOICE_FILE_FALLBACK', undefined);
  });
  it('stores meeting notes only on an instance that opts in and has Feishu/Lark', () => {
    setEnv('OV_SUPERAGENT_MEETING_NOTES', undefined);
    assert.equal(getConfig().meetingNotes, false);
    setEnv('OV_SUPERAGENT_MEETING_NOTES', 'true');
    setEnv('OV_SUPERAGENT_CONNECTORS_JSON', '["lark"]');
    assert.equal(getConfig().meetingNotes, true);
    setEnv('OV_SUPERAGENT_CHANNEL', 'weixin');
    setEnv('OV_SUPERAGENT_CONNECTORS_JSON', '["weixin"]');
    assert.equal(getConfig().meetingNotes, false);
  });
  it('takes mailboxes only with private account files, and never as the primary IM', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-email-config-'));
    const accountFile = path.join(directory, 'email.json');
    const otherFile = path.join(directory, 'other.json');
    fs.writeFileSync(accountFile, '{}', { mode: 0o644 });
    // The refusal fixture must remain public even under a restrictive umask.
    if (process.platform !== 'win32') fs.chmodSync(accountFile, 0o644);
    fs.writeFileSync(otherFile, '{}', { mode: 0o600 });
    setEnv('OV_SUPERAGENT_CHANNEL', 'lark');
    setEnv('OV_SUPERAGENT_CONNECTORS_JSON', '["lark","email"]');
    const accounts = (list) => setEnv('OV_SUPERAGENT_EMAIL_ACCOUNTS_JSON', JSON.stringify(list));
    try {
      setEnv('OV_SUPERAGENT_EMAIL_ACCOUNTS_JSON', undefined);
      assert.throws(() => getConfig(), /OV_SUPERAGENT_EMAIL_ACCOUNTS_JSON must list the mailboxes/);
      accounts([{ id: 'email-gmail', config: accountFile }]);
      if (process.platform !== 'win32') {
        assert.throws(() => getConfig(), /email account file of email-gmail must have mode 0600/);
      }
      // Posix enforces the mode bits; Windows (no file modes) accepts the file.
      assert.throws(() => privateRegularFile(accountFile, 'account', true), /account must have mode 0600/);
      assert.equal(privateRegularFile(accountFile, 'account', false), accountFile);
      fs.chmodSync(accountFile, 0o600);
      accounts([{ id: 'email-gmail', config: accountFile }, { id: 'email-gmail', config: otherFile }]);
      assert.throws(() => getConfig(), /invalid or repeated mailbox id/);
      accounts([{ id: 'gmail', config: accountFile }]);
      assert.throws(() => getConfig(), /invalid or repeated mailbox id/);
      accounts([{ id: 'email-gmail', config: accountFile }, { id: 'email-qq', config: otherFile }]);
      assert.deepEqual([getConfig().connectors, getConfig().emailAccounts],
        [['lark', 'email'], [{ id: 'email-gmail', configFile: accountFile }, { id: 'email-qq', configFile: otherFile }]]);
      setEnv('OV_SUPERAGENT_CHANNEL', 'email');
      assert.throws(() => getConfig(), /OV_SUPERAGENT_CHANNEL/);
    } finally {
      setEnv('OV_SUPERAGENT_EMAIL_ACCOUNTS_JSON', undefined);
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('rejects a mismatched daemon and lark-cli profile', () => {
    setEnv('OV_SUPERAGENT_LARK_PROFILE', 'cli_expected');
    setEnv('LARKSUITE_CLI_PROFILE', 'cli_wrong');
    assert.throws(() => getConfig(), /must match LARKSUITE_CLI_PROFILE/);
  });

  it('rejects a non-loopback health server', () => {
    setEnv('OV_SUPERAGENT_HOST', '0.0.0.0');
    assert.throws(() => getConfig(), /loopback/);
  });

  it('rejects writable workspaces that contain the daemon', () => {
    setEnv('OV_SUPERAGENT_WORKSPACE', path.dirname(projectDir));
    assert.throws(() => getConfig(), /running daemon directory/);
  });

  it('rejects an out-of-range codex effort', () => {
    setEnv('OV_SUPERAGENT_CODEX_EFFORT', 'turbo');
    assert.throws(() => getConfig(), /OV_SUPERAGENT_CODEX_EFFORT/);
  });

  it('accepts the codex effort levels its model catalogue offers', () => {
    for (const level of ['max', 'ultra']) {
      setEnv('OV_SUPERAGENT_CODEX_EFFORT', level);
      assert.equal(getConfig().codexEffort, level);
    }
  });

  it('does not read the removed Codex model environment variable', () => {
    setEnv('OV_SUPERAGENT_MODEL', undefined);
    setEnv('OV_SUPERAGENT_CODEX_MODEL', 'gpt-5.6-sol');
    const config = getConfig();
    assert.equal(config.initialModel, '');
    assert.equal(Object.hasOwn(config, 'codexModel'), false);
  });

  it('accepts the Antigravity CLI path', () => {
    setEnv('AGY_BIN', undefined);
    assert.equal(getConfig().agyBin, 'agy');
    setEnv('AGY_BIN', '/opt/agy/bin/agy');
    assert.equal(getConfig().agyBin, '/opt/agy/bin/agy');
    setEnv('AGY_BIN', undefined);
  });

  it('does not read the retired per-runtime model environment variables', () => {
    // `"model": "<runtime>:<model>"` replaces them (deployment-config.cjs folds a
    // manifest that still sets one).
    setEnv('OV_SUPERAGENT_MODEL', undefined);
    const names = ['CLAUDE', 'PI', 'OPENCODE', 'AGY', 'QODER', 'COPILOT', 'DROID', 'DEERFLOW'];
    for (const name of names) setEnv(`OV_SUPERAGENT_${name}_MODEL`, 'some-model');
    try {
      const config = getConfig();
      assert.equal(config.initialModel, '');
      for (const runtime of ['claude', 'pi', 'opencode', 'agy', 'qoder', 'copilot', 'droid', 'deerflow']) {
        assert.equal(Object.hasOwn(config, `${runtime}Model`), false, runtime);
      }
    } finally {
      for (const name of names) setEnv(`OV_SUPERAGENT_${name}_MODEL`, undefined);
    }
  });

  it('accepts TraeX CLI path and reasoning effort', () => {
    setEnv('TRAEX_BIN', '/opt/local/bin/traecli');
    setEnv('TRAECLI_BIN', '/ignored/traecli');
    setEnv('OV_SUPERAGENT_TRAEX_EFFORT', 'xhigh');
    const config = getConfig();
    assert.equal(config.traexBin, '/opt/local/bin/traecli');
    assert.equal(config.traexEffort, 'xhigh');

    setEnv('TRAEX_BIN', undefined);
    assert.equal(getConfig().traexBin, '/ignored/traecli');

    // Unset, the first TraeX command name on PATH wins.
    setEnv('TRAECLI_BIN', undefined);
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-traex-path-'));
    const savedPath = process.env.PATH;
    try {
      fs.writeFileSync(path.join(bin, 'trae-cli'), '#!/bin/sh\n', { mode: 0o755 });
      process.env.PATH = bin;
      assert.equal(getConfig().traexBin, 'trae-cli');
      fs.writeFileSync(path.join(bin, 'traecli'), '#!/bin/sh\n', { mode: 0o755 });
      assert.equal(getConfig().traexBin, 'traecli');
      process.env.PATH = '';
      assert.equal(getConfig().traexBin, 'traex');
    } finally {
      process.env.PATH = savedPath;
      fs.rmSync(bin, { recursive: true, force: true });
    }

    setEnv('OV_SUPERAGENT_TRAEX_EFFORT', 'turbo');
    assert.throws(() => getConfig(), /OV_SUPERAGENT_TRAEX_EFFORT/);
  });

  it('accepts Pi CLI path and thinking-level effort', () => {
    setEnv('PI_BIN', undefined);
    assert.equal(getConfig().piBin, managedPiBin());
    setEnv('PI_BIN', '/opt/homebrew/bin/pi');
    setEnv('OV_SUPERAGENT_PI_EFFORT', 'xhigh');
    const config = getConfig();
    assert.equal(config.piBin, '/opt/homebrew/bin/pi');
    assert.equal(config.piEffort, 'xhigh');
    setEnv('OV_SUPERAGENT_PI_EFFORT', 'turbo');
    assert.throws(() => getConfig(), /OV_SUPERAGENT_PI_EFFORT/);
  });

});

describe('release-owned prompts and the instance role', () => {
  it('reads every prompt from the release and has no mutable kernel paths', () => {
    const config = getConfig();
    assert.equal(config.promptDir, path.join(projectDir, 'packages', 'daemon', 'agent'));
    assert.equal(config.soulUri, 'viking://~/SOUL.md');
    assert.equal('rolePromptPath' in config, false);
    assert.equal('kernelInnerPath' in config, false);
    assert.equal('kernelOuterPath' in config, false);
    assert.equal('kernelOuterDataPath' in config, false);
  });

  it('keeps the soul at OV_SUPERAGENT_SOUL_URI (viking:// or a local file) when set, and ignores the retired role variable', () => {
    setEnv('OV_SUPERAGENT_ROLE', '/srv/superagent/roles/beta.md');
    assert.equal('rolePromptPath' in getConfig(), false);
    setEnv('OV_SUPERAGENT_SOUL_URI', 'viking://~/memories/team-soul.md');
    assert.equal(getConfig().soulUri, 'viking://~/memories/team-soul.md');
    setEnv('OV_SUPERAGENT_SOUL_URI', '/srv/soul.md');
    assert.equal(getConfig().soulUri, '/srv/soul.md');
    for (const value of ['souls/mine.md', 'https://example.com/soul.md', 'viking://~/my soul.md']) {
      setEnv('OV_SUPERAGENT_SOUL_URI', value);
      assert.throws(() => getConfig(), /OV_SUPERAGENT_SOUL_URI must be a viking:\/\/ address or an absolute file path/);
    }
  });

  it('reads listen.json from the data directory and the legacy group switch for its default', () => {
    assert.equal(getConfig().listenFile, path.join(getConfig().dataDir, 'listen.json'));
    setEnv('OV_SUPERAGENT_GROUP_ADDRESSED_ONLY', undefined);
    assert.equal(getConfig().groupAddressedOnly, false);
    setEnv('OV_SUPERAGENT_GROUP_ADDRESSED_ONLY', 'true');
    assert.equal(getConfig().groupAddressedOnly, true);
    setEnv('OV_SUPERAGENT_GROUP_ADDRESSED_ONLY', 'maybe');
    assert.throws(() => getConfig(), /OV_SUPERAGENT_GROUP_ADDRESSED_ONLY must be a boolean/);
    setEnv('OV_SUPERAGENT_GROUP_ADDRESSED_ONLY', undefined);
  });

  it('reads the listen judge with its key from the environment, and fails start when the key is missing', () => {
    setEnv('OV_SUPERAGENT_LISTEN_JUDGE_JSON', undefined);
    assert.equal(getConfig().listenJudge, null);
    const judge = { api: 'systemone', model: 'doubao-seed-2-1-lite-260915', baseUrl: 'https://ark.cn-beijing.volces.com/api/v1', threshold: 0.5, apiKeyEnv: 'ARK_API_KEY' };
    setEnv('OV_SUPERAGENT_LISTEN_JUDGE_JSON', JSON.stringify(judge));
    setEnv('ARK_API_KEY', ' ark-key ');
    assert.deepEqual(getConfig().listenJudge, {
      api: 'systemone', model: 'doubao-seed-2-1-lite-260915', baseUrl: 'https://ark.cn-beijing.volces.com/api/v1', threshold: 0.5, apiKey: 'ark-key',
    });
    setEnv('OV_SUPERAGENT_LISTEN_JUDGE_JSON', JSON.stringify({ ...judge, api: 'chat', body: { thinking: { type: 'disabled' } } }));
    assert.deepEqual(getConfig().listenJudge.body, { thinking: { type: 'disabled' } });
    setEnv('ARK_API_KEY', undefined);
    assert.throws(() => getConfig(), /listenJudge needs ARK_API_KEY/);
    setEnv('ARK_API_KEY', 'ark-key');
    for (const broken of ['{', '{}', JSON.stringify({ ...judge, api: 'other' }), JSON.stringify({ ...judge, threshold: 0 })]) {
      setEnv('OV_SUPERAGENT_LISTEN_JUDGE_JSON', broken);
      assert.throws(() => getConfig(), /OV_SUPERAGENT_LISTEN_JUDGE_JSON is invalid/);
    }
    setEnv('OV_SUPERAGENT_LISTEN_JUDGE_JSON', undefined);
  });

  it('has no switch for natural writing, explicit silence or staged replies: they are always on', () => {
    for (const name of ['OV_SUPERAGENT_NATURAL_WRITING', 'OV_SUPERAGENT_EXPLICIT_SILENCE', 'OV_SUPERAGENT_STAGED_REPLIES']) {
      setEnv(name, 'maybe');
    }
    const config = getConfig();
    for (const key of ['naturalWriting', 'explicitSilence', 'stagedReplies']) assert.equal(key in config, false, key);
    for (const name of ['OV_SUPERAGENT_NATURAL_WRITING', 'OV_SUPERAGENT_EXPLICIT_SILENCE', 'OV_SUPERAGENT_STAGED_REPLIES']) {
      setEnv(name, undefined);
    }
  });
});
