// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { createHash } from 'node:crypto';

const levels = { debug: 10, info: 20, warn: 30, error: 40 };

// Ark's current keys have a distinctive prefix and suffix. Its legacy keys
// are UUIDs, indistinguishable from ordinary IDs without credential context.
const uuid = String.raw`[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}`;
const arkKey = new RegExp(String.raw`\bark-${uuid}-[\w.-]*[\w-]`, 'gi');
const arkLabel = /(?:方舟|\bark|api)[ _-]?(?:key|密钥)["']?[ \t]*(?:(?:[=:：是为]|\bis\b)[ \t]*)?["']?/;
const legacyArkKey = new RegExp(`(${arkLabel.source})${uuid}(?![\\w-])`, 'gi');

// Match complete PEM blocks before processing individual lines. A historical
// excerpt can end before the closing marker.
const privateKey = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----|$)/g;
export const CREDENTIAL_KEY = /(?:authorization|api[ _-]?key|token|secret|credential|password|passwd|cookie|密码|口令|密钥|令牌)/i;
const tokenCount = /^(?:(?:input|cached[_-]?input|output|reasoning|prompt|completion|total)[_-]?)?tokens$|^token[_-]?count$/i;
const cookiePair = /[^\s;="'`]+=(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s;"'`]*)/;
const cookieHeader = new RegExp(String.raw`(\bcookie[ \t]*:[ \t]*)${cookiePair.source}(?:;[ \t]*${cookiePair.source})*`, 'gi');

// Match names like GITHUB_TOKEN_VALUE and dbPassword without consuming the
// rest of the line. Keep the label and adjacent URL parameters intact.
const fieldName = String.raw`(?:密码|口令|密钥|令牌|api key|secret access key|(?<![\w-])(?=[\w-]*${CREDENTIAL_KEY.source})[\w-]+)`;
const field = String.raw`${fieldName}["']?[ \t]*(?:[=:：]|[是为](?=[ \t]*["'a-z0-9]))[ \t]*(?:\r?\n[ \t]*)?`;
const flag = /--(?:password|passwd|api[-_]?key|secret[-_]?access[-_]?key|(?:(?:access|refresh)[_-]?)?token|secret|cookie)/;
const standaloneFlag = new RegExp(`^${flag.source}$`, 'i');
const valuePattern = /\\"[^\r\n]*?\\"|"(?:\\.|[^"\\\r\n])*"?|'(?:\\.|[^'\\\r\n])*'?|`[^`\r\n]*`?|\{[^{}\r\n]*\}|(?:(?!&[\w.-]+=)[^\s,"'}，。；;、])+/;
const credential = new RegExp(String.raw`(authorization["']?[ \t]*[:=][ \t]*|(?:${field}|${flag.source}[ \t]+)(?:Bearer[ \t]+)?)(${valuePattern.source})`, 'gi');

function maskField(match, label, value, offset, text) {
  const key = label.split(/["'=：: \t]/, 1)[0];
  if (tokenCount.test(key) && /^\d+$/.test(value)) return match;
  if (/^(?:api[_-]?key[_-]?id|password[_-]?hint)$/i.test(key)) return match;
  const quote = value.match(/^(?:\\"|["'`])/)?.[0] ?? '';
  const fragment = !quote && /[?&]/.test(text[offset - 1]) ? value.match(/#.*$/)?.[0] : '';
  return label + quote + '[REDACTED]' + (value.endsWith(quote) ? quote : '') + (fragment ?? '');
}

// Only what is a key by its own format, whatever stands around it: safe on
// source code, where `token = next()` is no secret.
export function redactKeys(text) {
  return text
    .replace(privateKey, '[REDACTED]')
    .replace(arkKey, '[REDACTED]')
    .replace(/\b(?:AKLT[A-Za-z0-9_-]{12,}={0,2}|(?:AKIA|ASIA)[A-Z0-9]{16}\b)/g, '[REDACTED]')
    .replace(/\b(?:sk-|t-|oc_sk_|ovgm_|apikey_(?!id_))[A-Za-z0-9_-]{12,}\b/g, '[REDACTED]')
    .replace(/\b(?:github_pat_|gh[pousr]_|xox[baprs]-)[A-Za-z0-9_-]{12,}/g, '[REDACTED]')
    .replace(/\beyJ[\w-]{8,}\.eyJ[\w-]{8,}\.[\w-]{8,}/g, '[REDACTED]');
}

function redactText(text) {
  return redactKeys(text
    .replace(privateKey, '[REDACTED]')
    .replace(/(\bBearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[REDACTED]')
    .replace(/(\bauthorization[ \t]*:[ \t]*(?:Basic|Token)[ \t]+)[^\s"']+/gi, '$1[REDACTED]')
    .replace(cookieHeader, '$1[REDACTED]')
    .replace(credential, maskField)
    .replace(/(\b[a-z][\w+.-]{0,31}:\/\/[^:/?#@\s]*:)[^/?#@\s]+@/gi, '$1[REDACTED]@')
    .replace(legacyArkKey, '$1[REDACTED]'));
}

export function redactSensitive(value) {
  const text = String(value);
  // Tool arguments are often already serialized. Work on decoded strings so
  // escaped quotes in a command cannot break the JSON or hide fields like covers.
  if (/^\s*[\[{]/.test(text) && /[\]}]\s*$/.test(text)) {
    try {
      let changed = false;
      const cleaned = JSON.parse(text, function (key, item, context) {
        const previous = Array.isArray(this) ? this[Number(key) - 1] : undefined;
        const afterFlag = typeof previous === 'string' && standaloneFlag.test(previous);
        const secret = CREDENTIAL_KEY.test(key) && !(typeof item === 'number' && tokenCount.test(key));
        let safe = item;
        if (afterFlag || secret) safe = '[REDACTED]';
        else if (typeof item === 'string') safe = redactSensitive(item);
        // Re-encoding a masked sibling must not round large numeric IDs.
        else if (typeof item === 'number' && !Number.isSafeInteger(item)) return JSON.rawJSON(context.source);
        if (safe !== item) changed = true;
        return safe;
      });
      return changed ? JSON.stringify(cleaned) : text;
    } catch { /* A bracketed message or a partial record is ordinary text. */ }
  }
  return redactText(text);
}

function cleanError(value) {
  const text = value instanceof Error ? (value.stack || value.message) : String(value);
  return redactSensitive(text)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
    .slice(0, 4000);
}

function cleanValue(value, seen = new WeakSet(), depth = 0) {
  if (value instanceof Error) return cleanError(value);
  if (typeof value === 'bigint') return Number(value);
  if (typeof value === 'string') {
    const cleaned = redactSensitive(value);
    return cleaned.length > 4000 ? `${cleaned.slice(0, 4000)}…` : cleaned;
  }
  if (value && typeof value === 'object') {
    if (depth >= 8) return '[TRUNCATED]';
    if (seen.has(value)) return '[CIRCULAR]';
    seen.add(value);
    if (Array.isArray(value)) return value.map((item) => cleanValue(item, seen, depth + 1));
    const cleaned = {};
    for (const [key, child] of Object.entries(value)) cleaned[key] = cleanField(key, child, seen, depth + 1);
    return cleaned;
  }
  return value;
}

// A field named like a secret is withheld whatever its value; any other value
// is redacted by pattern.
function cleanField(key, value, seen, depth) {
  return CREDENTIAL_KEY.test(key) ? '[REDACTED]' : cleanValue(value, seen, depth);
}

export function safeError(error) {
  return redactSensitive(error instanceof Error ? error.message : String(error));
}

// For errors that may embed Lark identifiers (chat/message/user ids) in their
// text: redact them alongside the generic sensitive patterns.
export function safeChatLookupError(error) {
  return safeError(error)
    .replace(/\b(?:om|oc|ou|on|omt|cli)_[A-Za-z0-9_-]{6,}\b/g, '[LARK_ID]');
}

export function opaqueRef(value) {
  if (!value) return undefined;
  return createHash('sha256').update(String(value)).digest('hex').slice(0, 12);
}

export function createLogger(level = 'info', base = {}) {
  const threshold = levels[level] ?? levels.info;

  function emit(kind, message, fields = {}) {
    if (levels[kind] < threshold) return;
    const record = {
      time: new Date().toISOString(),
      level: kind,
      message: cleanValue(message),
    };
    for (const [key, value] of Object.entries({ ...base, ...fields })) {
      if (value !== undefined) record[key] = cleanField(key, value);
    }
    const stream = kind === 'error' ? process.stderr : process.stdout;
    stream.write(`${JSON.stringify(record)}\n`);
  }

  return {
    debug: (message, fields) => emit('debug', message, fields),
    info: (message, fields) => emit('info', message, fields),
    warn: (message, fields) => emit('warn', message, fields),
    error: (message, fields) => emit('error', message, fields),
    child: (fields) => createLogger(level, { ...base, ...fields }),
  };
}
