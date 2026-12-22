// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { cleanName, localPath, parseChat, qqId, segmentText } from './events.mjs';

// The Core's own workspace-file limit, for uploads and downloads alike.
const FILE_BYTES = 20 * 1024 * 1024;
const BASE64_CHARS = Math.ceil(FILE_BYTES / 3) * 4;
const FORWARD_NODES = 200;
const FORWARD_BYTES = 64 * 1024;

const filename = (name) => path.basename(String(name).replaceAll('\\', '/')).replace(/[\x00-\x1f\x7f]/g, '_').slice(0, 200) || 'attachment';
const httpUrl = (value) => typeof value === 'string' && /^https?:\/\//i.test(value);
const TOO_LARGE = 'downloads support files up to 20 MiB';
const LOCAL_ONLY = 'The OneBot implementation offered only a file on its own machine, which this connector cannot read: '
  + 'its operator can turn on enableLocalFile2Url in the OneBot settings; until then nothing here can fetch it';

// Media comes from QQ's servers, never from this machine or a private
// network, so an address that names one (loopback, link-local, private,
// shared or unspecified) is refused: a message cannot make the daemon fetch
// from its own network. Only literal addresses are checked; no name is resolved.
const LOCAL = new net.BlockList();
for (const [address, prefix] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.168.0.0', 16]]) LOCAL.addSubnet(address, prefix, 'ipv4');
for (const [address, prefix] of [['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10]]) LOCAL.addSubnet(address, prefix, 'ipv6');

function localHost(url) {
  const host = new URL(url).hostname.replace(/^\[(.*)\]$/, '$1').replace(/\.$/, '').toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  const type = net.isIP(host);
  // An IPv4-mapped IPv6 address is checked against the IPv4 ranges.
  return type !== 0 && LOCAL.check(host, type === 6 ? 'ipv6' : 'ipv4');
}

// Pictures QQ shows inline, told by their first bytes rather than by name.
function imageType(bytes) {
  const head = bytes.subarray(0, 12).toString('latin1');
  if (head.startsWith('\x89PNG\r\n\x1a\n')) return 'image/png';
  if (head.startsWith('\xff\xd8\xff')) return 'image/jpeg';
  if (/^GIF8[79]a/.test(head)) return 'image/gif';
  if (head.startsWith('RIFF') && head.slice(8) === 'WEBP') return 'image/webp';
  return null;
}

// Received media, told by its first bytes where that is plain.
function mediaType(bytes) {
  const image = imageType(bytes);
  if (image) return image;
  const head = bytes.subarray(0, 12).toString('latin1');
  if (head.startsWith('ID3') || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0 && (bytes[1] & 0x06) !== 0)) return 'audio/mpeg';
  if (head.startsWith('#!AMR')) return 'audio/amr';
  if (/^\x02?#!SILK/.test(head)) return 'audio/silk';
  if (head.startsWith('OggS')) return 'audio/ogg';
  if (head.startsWith('RIFF') && head.slice(8) === 'WAVE') return 'audio/wav';
  if (head.slice(4, 8) === 'ftyp') return head.slice(8) === 'M4A ' ? 'audio/mp4' : 'video/mp4';
  return 'application/octet-stream';
}

// The file the model asked to send, read without following a link.
export function readUpload(content) {
  const fd = fs.openSync(content.path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  let bytes;
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size < 1 || stat.size > FILE_BYTES) throw new Error('OneBot upload must be a nonempty regular file of at most 20 MiB');
    bytes = Buffer.alloc(stat.size);
    if (fs.readSync(fd, bytes, 0, bytes.length, 0) !== bytes.length) throw new Error('OneBot upload file changed');
  } finally { fs.closeSync(fd); }
  return { bytes, name: filename(content.name || content.path) };
}

// The bytes travel inside the segment, so the implementation never opens a
// path or an address the model chose. NapCat and LLOneBot take `base64://`
// for both segment types; a file in a message (rather than upload_group_file)
// gets a message id, so its echo is known as the agent's own and it can be
// retracted.
export function fileSegment({ bytes, name }) {
  const file = `base64://${bytes.toString('base64')}`;
  return imageType(bytes) ? { type: 'image', data: { file } } : { type: 'file', data: { file, name } };
}

async function readBounded(response, maxBytes) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('OneBot download has no body');
  const parts = [];
  let length = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > maxBytes) throw new Error('OneBot download exceeds the size limit');
      parts.push(Buffer.from(value));
    }
    return Buffer.concat(parts);
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}

// Media addresses carry download keys: they never appear in an error.
async function download(fetchImpl, url, signal) {
  try {
    signal.throwIfAborted();
    // Userinfo would turn a QQ host an address was built on into a mere name
    // before the real one (http://gchat.qpic.cn@elsewhere/).
    const parsed = new URL(url);
    if (parsed.username || parsed.password || localHost(url)) throw new Error('local address');
    const response = await fetchImpl(url, { redirect: 'error', signal });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error('download rejected');
    }
    const bytes = await readBounded(response, FILE_BYTES);
    signal.throwIfAborted();
    if (!bytes.length) throw new Error('empty download');
    return bytes;
  } catch { throw new Error('OneBot media download failed or exceeded the size limit'); }
}

function save(directory, bytes, { name, kind, mimeType }) {
  const destination = path.join(directory, createHash('sha256').update(bytes).digest('hex'));
  const temp = `${destination}.${randomUUID()}`;
  try { fs.writeFileSync(temp, bytes, { flag: 'wx', mode: 0o600 }); fs.renameSync(temp, destination); }
  finally { fs.rmSync(temp, { force: true }); }
  return { path: destination, name: filename(name), kind, mime_type: mimeType, size: bytes.length };
}

// Where an attachment of a forwarded message stands in its line. Images,
// files and videos are numbered through the whole transcript, the order
// `files` keeps them in.
function inlineMarker(files) {
  return (file) => {
    if (file.kind === 'audio') return '[voice]';
    files.push(file);
    const n = files.length;
    if (file.kind === 'image') return `[image #${n}]`;
    if (file.kind === 'video') return `[video #${n}]`;
    return `[file #${n} "${String(file.name).replace(/["[\]]/g, '_')}"]`;
  };
}

// A node's author as the forwarding client wrote it, with the QQ number it
// gave. Neither is checked: QQ lets a forward carry any name and number, so
// both are only what the forwarded chat says.
function author(node) {
  const name = cleanName(node?.sender?.card) ?? cleanName(node?.sender?.nickname) ?? cleanName(node?.nickname) ?? 'unknown';
  const id = [node?.sender?.user_id, node?.user_id, node?.uin].map(qqId).find(Boolean);
  return id ? `${name} (QQ ${id})` : name;
}

// A forwarded chat as one `name: text` line per message, bounded, and the
// attachments its lines number. NapCat answers with messages ({ sender,
// message }), LLOneBot with { sender, content }, Lagrange with node segments
// ({ data: { user_id, nickname, content } }).
async function transcript(socket, file, { chat, account, signal }) {
  const data = await socket.call('get_forward_msg', { id: file.file }, signal);
  const nodes = Array.isArray(data?.messages) ? data.messages : Array.isArray(data?.message) ? data.message : null;
  if (!nodes) throw new Error('OneBot returned an invalid forwarded chat');
  const lines = [];
  const files = [];
  let bytes = 0;
  for (const item of nodes.slice(0, FORWARD_NODES)) {
    const node = item?.type === 'node' && item.data ? item.data : item;
    const segments = node?.message ?? node?.content;
    const shown = files.length;
    const text = segmentText(segments, { chat, account, inline: inlineMarker(files) });
    const line = `${author(node)}: ${text.replace(/\n/g, '\n  ') || '[empty]'}`;
    bytes += Buffer.byteLength(line, 'utf8') + 1;
    if (bytes > FORWARD_BYTES) {
      files.length = shown;
      lines.push('[transcript truncated]');
      break;
    }
    lines.push(line);
  }
  if (nodes.length > FORWARD_NODES && lines.at(-1) !== '[transcript truncated]') {
    lines.push(`[${nodes.length - FORWARD_NODES} more messages not shown]`);
  }
  return { bytes: Buffer.from(`${lines.join('\n')}\n`, 'utf8'), files };
}

// A forwarded chat saved as its transcript, and the attachments its lines
// number, for the caller to fetch by the address each one carries.
export async function readForward({ socket, file, chat, account, directory, signal }) {
  const { bytes, files } = await transcript(socket, file, { chat, account, signal });
  return { transcript: save(directory, bytes, { name: file.name, kind: 'file', mimeType: 'text/plain; charset=utf-8' }), files };
}

// Why one way of fetching failed, in a few words: the implementation's errors
// may quote an address with its key or a path on its machine, and neither is shown.
export function reasonOf(error, action = null) {
  if (error?.local) return 'only a file on the implementation\'s machine';
  if (error?.unsupported) return 'not supported by this OneBot implementation';
  let text = String(error?.message ?? 'failed');
  if (action) text = text.replace(`OneBot ${action} `, '');
  // A path runs through spaces (Windows' "Tencent Files") and may follow
  // any character (Chinese text): it ends at a quote or the end.
  text = text.replace(/^OneBot media /, '').replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, '[url]')
    .replace(/(?:[A-Za-z]:[\\/]|[\\/](?=[^\s\\/'"]))[^'"\u0000-\u001f]*/g, '[path]').replace(/[\u0000-\u001f\u007f]+/g, ' ');
  return text.trim().slice(0, 160) || 'failed';
}

const localOnly = () => Object.assign(new Error('only a local file'), { local: true });

function decoded(base64) {
  if (base64.length > BASE64_CHARS + 4) throw new Error(TOO_LARGE);
  const bytes = Buffer.from(base64, 'base64');
  if (!bytes.length || bytes.length > FILE_BYTES) throw new Error('the answer held no valid file');
  return bytes;
}

// An answer that gives only a path on the implementation's machine, where
// enableLocalFile2Url would have given the bytes: an address it gave is that
// path, or it gave none. LLOneBot's get_file on a file gives an empty or
// http address, which that switch does not change.
const onlyLocal = (answer) => Boolean(localPath(answer?.url) || (answer?.url === undefined && localPath(answer?.file)));
const noFile = (answer) => (onlyLocal(answer) ? localOnly() : new Error('no file in the answer'));

// What an implementation answered for a file: its bytes, or the http address
// it gave. A path on its own machine is not readable from here.
async function answered(answer, { fetchImpl, signal }, { bytesToo = true } = {}) {
  if (bytesToo && typeof answer?.base64 === 'string' && answer.base64) return { bytes: decoded(answer.base64) };
  if (httpUrl(answer?.url)) return { bytes: await download(fetchImpl, answer.url, signal) };
  throw noFile(answer);
}

// A lookup by name resolves across the whole account, so an answer must be
// the size the message gave, where both say one.
function sameSize(file, answer) {
  const size = answer?.file_size === '' || answer?.file_size == null ? null : Number(answer.file_size);
  if (file.size !== null && file.size !== undefined && size !== null && size !== file.size) throw new Error('the answer named another file');
}

// The ways to fetch one attachment, in order. A file's name is the sender's
// choice, so a file is looked up by its id only. A video's and a voice's
// `file` is QQ's file name, which NapCat and LLOneBot resolve across the
// whole account (newest first, or a search): an answer to it must have the
// size the message gave, and a voice is asked for by it only after get_msg,
// which binds the name to this message again. An attachment inside a
// forwarded chat has only the address that chat gave.
function steps(file, { socket, fetchImpl, chat, signal, forwarded, refreshed = false }) {
  const context = { fetchImpl, signal };
  const event = file.url ? [{ label: 'event address', run: async () => ({ bytes: await download(fetchImpl, file.url, signal) }) }] : [];
  if (forwarded) return event;
  const ask = (action, params, read = (answer) => answered(answer, context)) => ({
    label: action, run: async () => read(await socket.call(action, params, signal)),
  });
  if (file.kind === 'image') return [...(file.file ? [ask('get_image', { file: file.file })] : []), ...event];
  if (file.kind === 'video') {
    const params = file.file ? { file: file.file } : file.fileId ? { file_id: file.fileId } : null;
    const video = (answer) => { if (params?.file) sameSize(file, answer); return answered(answer, context); };
    return [...event, ...(params ? [ask('get_file', params, video)] : [])];
  }
  if (file.kind === 'audio') {
    // NapCat converts a voice message to mp3 and returns its bytes; the
    // event's own address gives QQ's original (often SILK).
    const voice = async (answer) => {
      sameSize(file, answer);
      if (typeof answer?.base64 === 'string' && answer.base64) return { bytes: decoded(answer.base64), name: 'voice.mp3' };
      throw noFile(answer);
    };
    return [...event, ...(refreshed && file.file ? [ask('get_record', { file: file.file, out_format: 'mp3' }, voice)] : [])];
  }
  if (!file.fileId) return event;
  const { kind, id } = parseChat(chat);
  const link = (answer) => answered(answer, context, { bytesToo: false });
  return [...event,
    kind === 'group' ? ask('get_group_file_url', { group_id: Number(id), file_id: file.fileId }, link)
      : ask('get_private_file_url', { user_id: Number(id), file_id: file.fileId, ...(file.fileHash ? { file_hash: file.fileHash } : {}) }, link),
    ask('get_file', { file_id: file.fileId })];
}

// Tries each way in turn: the first bytes win, and every failure leaves its reason.
async function attempt(file, options, reasons) {
  if (file.size !== null && file.size > FILE_BYTES) {
    reasons.push(TOO_LARGE);
    return { result: null, local: false };
  }
  let local = false;
  for (const { label, run } of steps(file, options)) {
    if (options.signal.aborted) {
      reasons.push(`${label}: out of time`);
      break;
    }
    try { return { result: await run(), local }; } catch (error) {
      local ||= error?.local === true;
      reasons.push(`${label}: ${options.signal.aborted ? 'out of time' : reasonOf(error, label)}`);
    }
  }
  return { result: null, local };
}

// One attachment of a received message, saved under `directory` (a
// forwarded chat goes to readForward). When every way fails, `refresh` asks for
// the message again (QQ's download keys expire) and every way is tried once
// more. The error lists why each way failed; `reasons` carries the list alone.
export async function fetchMedia({ socket, fetchImpl, file, chat, directory, signal, refresh = null, forwarded = false }) {
  const options = { socket, fetchImpl, chat, signal, forwarded };
  const reasons = [];
  let { result, local } = await attempt(file, options, reasons);
  // A fresh copy has fresh addresses, not a smaller file.
  if (!result && refresh && !signal.aborted && !(file.size > FILE_BYTES)) {
    try {
      const fresh = await refresh(file);
      if (!fresh) throw new Error('the message no longer has this attachment');
      const retried = [];
      const again = await attempt(fresh, { ...options, refreshed: true }, retried);
      reasons.push(...retried.map((reason) => `after get_msg, ${reason}`));
      result = again.result;
      local ||= again.local;
    } catch (error) { reasons.push(`get_msg: ${signal.aborted ? 'out of time' : reasonOf(error, 'get_msg')}`); }
  }
  if (!result) {
    const why = [reasons.join('; ') || 'the message gave no address or id to fetch it by', ...(local ? [LOCAL_ONLY] : [])].join('. ');
    throw Object.assign(new Error(`OneBot could not fetch "${file.name}": ${why}`), { reasons: why });
  }
  const bytes = result.bytes;
  const kind = ['image', 'video', 'audio'].includes(file.kind) ? file.kind : 'file';
  return save(directory, bytes, { name: result.name ?? file.name, kind, mimeType: mediaType(bytes) });
}
