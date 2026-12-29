// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import * as defaultPlatform from '../../daemon/src/platform/index.mjs';

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { browserCommand, openInBrowser } from './browser.mjs';
import { t } from './i18n.mjs';
import { PALETTE, SYMBOLS, colorDepth, drawsLinks, mix, stripAnsi, width } from './ui.mjs';
import { qrMatrix, qrPng, terminalQr } from './qr-code.mjs';

// What setup waits for outside the terminal. showPage is a page to confirm in
// a browser (Feishu): it opens by itself, and the link and the code are the
// ways round a browser that does not open. showScan is a code only a phone can
// take (WeChat, Telegram, Slack): it is drawn as soon as the window can hold it
// all and again when the window grows to, with a link and a PNG of the code
// beside it. Feishu's app-creation link carries the whole permission set
// (~1700 characters), so its code is wider than most terminals.

const LONG_LINK = 300;

export function qrLines(url) {
  return terminalQr(qrMatrix(url));
}

// The program that opens a link on this machine's desktop; none on a server.
export { urlOpenCommand } from '../../daemon/src/platform/index.mjs';

const FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

function oneLine(text, columns) {
  if (width(text) < columns) return text;
  let result = '';
  for (const character of stripAnsi(text)) {
    if (width(result + character) >= columns - 2) break;
    result += character;
  }
  return `${result}…`;
}

// The code as a private image file, for a window too small to draw it in.
// path is null when it could not be written; remove() is called when the
// wait is over, and runs by itself when the process ends before that.
function codeImage(matrix) {
  let directory = null;
  const remove = () => {
    process.off('exit', remove);
    try { if (directory) fs.rmSync(directory, { recursive: true, force: true }); } catch { /* Best effort on exit. */ }
  };
  try {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-qr-'));
    const file = path.join(directory, 'scan.png');
    fs.writeFileSync(file, qrPng(matrix), { mode: 0o600, flag: 'wx' });
    process.on('exit', remove);
    return { path: file, remove };
  } catch {
    remove();
    return { path: null, remove: () => {} };
  }
}

// The program that shows an image where the owner sees it: the editor whose
// terminal this is, or the desktop; none on a server.
const imageOpener = (env) => (env.TERM_PROGRAM === 'vscode' || env.VSCODE_IPC_HOOK_CLI ? 'code' : defaultPlatform.urlOpenCommand(env));

function openImage(program, file, env, unopened) {
  try {
    spawn(program, program === 'code' ? ['--reuse-window', file] : [file],
      { detached: true, stdio: 'ignore', env }).on('error', unopened).unref();
  } catch { unopened(); }
}

// The line under a page or a code while its answer is awaited: a spinner, the
// time it has taken, and the keys. `actions` ({ key: [label, run] }) run and
// keep waiting; stopKey ends the wait (`pressed` resolves with true); onBack,
// when given, runs on ← or Esc. start() draws it, once what stands above it is
// on screen.
function waitLine(prompter, { label, actions, stopKey, stopLabel, onBack }) {
  const { output, s } = prompter;
  let ticker = null;
  let frame = 0;
  let current = label;
  let watch = { pressed: new Promise(() => {}), stop() {} };
  const started = Date.now();
  const hints = [...Object.entries(actions).map(([key, [text]]) => [key, text]), ...(stopKey ? [[stopKey, stopLabel]] : []),
    ...(onBack ? [['←', t('返回', 'back')]] : [])];
  const line = () => {
    const seconds = Math.floor((Date.now() - started) / 1000);
    const clock = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
    if (!prompter.fancy) {
      const keysText = t(`（${hints.map(([key, text]) => `按 ${key} ${text}`).join('，')}）`, ` (${hints.map(([key, text]) => `${key}: ${text}`).join(', ')})`);
      return `  ${current} ${clock}${hints.length ? keysText : ''}`;
    }
    const glyph = s.paint(FRAMES[frame % FRAMES.length], mix(PALETTE.sunset, frame / 24, { cycle: true }));
    const keysText = hints.map(([key, text]) => `${s.bold(key)} ${text}`).join(s.gray(' · '));
    return `  ${glyph} ${current} ${s.gray(clock)}${hints.length ? `   ${s.gray('│')} ${keysText}` : ''}`;
  };
  const draw = () => { output.write(`\r\x1b[2K${oneLine(line(), output.columns || 80)}`); frame += 1; };
  const print = (text) => {
    if (ticker) output.write('\r\x1b[2K');
    output.write(text);
    if (ticker) draw();
  };
  return {
    print,
    say: (text) => print(prompter.fancy ? prompter.beside(s.gray(SYMBOLS.info), text) : `  ${text}\n`),
    status(next) { current = next; if (ticker) draw(); },
    start() {
      if (!prompter.tty) return;
      watch = prompter.watchKey(stopKey, { also: Object.fromEntries(Object.entries(actions).map(([key, [, run]]) => [key, run])), onBack });
      draw();
      ticker = setInterval(draw, prompter.fancy ? 90 : 1000);
    },
    get pressed() { return watch.pressed; },
    stop() {
      if (ticker) { clearInterval(ticker); ticker = null; output.write('\r\x1b[2K'); }
      watch.stop();
    },
  };
}

// The same line on its own, for something that arrives by itself; stopKey ends
// the wait. Returns { pressed, status(label), stop() }.
export function showWait(prompter, { label, stopKey, stopLabel }) {
  // A prompter that is not a terminal has a spinner and a button (web-prompter.mjs).
  if (typeof prompter.scan === 'function') {
    const spinning = prompter.spin(label);
    const watch = prompter.watchKey(stopKey);
    return { pressed: watch.pressed, status: spinning.update, stop() { watch.stop(); spinning.stop(); } };
  }
  const wait = waitLine(prompter, { label, actions: {}, stopKey, stopLabel, onBack: null });
  wait.start();
  return wait;
}

const heading = ({ fancy, s }, title) => (fancy ? `\n  ${s.accent('▣')} ${s.bold(title)}\n` : `\n${title}\n`);

// A page for the owner to confirm in a browser. It opens by itself, and only
// when it cannot does the link show; q shows the code to scan, for a browser
// that is not signed in. `todo` says what to do on the page. The other options
// and the result are showScan's.
export function showPage(prompter, {
  url, title, todo, where = t('飞书', 'Feishu/Lark'), label = t('等你在页面上确认', 'Waiting for you to confirm on the page'),
  stopKey = null, stopLabel = '', keys = {}, onBack = null, env = process.env, open = openInBrowser,
}) {
  // A prompter that is not a terminal shows the page its own way (web-prompter.mjs).
  if (typeof prompter.scan === 'function') return prompter.scan({ url, title, todo, where, label, stopKey, stopLabel, keys, onBack, page: true });
  const { output, s } = prompter;
  let image = null;
  let ended = false;
  // The address starts at the edge and is never cut by us, so that a terminal
  // that finds links by itself finds all of it, over as many rows as it takes.
  const link = () => wait.print(prompter.fancy ? `\n${s.link(s.accent(url), url)}\n\n` : `${url}\n`);
  const showCode = () => {
    const matrix = qrMatrix(url);
    const lines = terminalQr(matrix, s.enabled ? colorDepth(output, env) : 1);
    if (lines.length + 2 <= (output.rows ?? 0) && width(lines[0]) < (output.columns ?? 0)) {
      wait.print(`${lines.join('\r\n')}\r\n`);
      return;
    }
    image ??= codeImage(matrix);
    if (!image.path) { wait.say(t('这个窗口放不下二维码，按 l 用链接打开', 'This window is too small for the code; press l for the link')); return; }
    const program = imageOpener(env);
    const place = () => wait.say(t(`窗口放不下二维码，存成了图片：${image.path}`, `The window is too small for the code; it is saved as an image: ${image.path}`));
    if (!program) { place(); return; }
    openImage(program, image.path, env, place);
    wait.say(t('窗口放不下二维码，已用图片打开', 'The window is too small for the code; opened it as an image'));
  };
  const wait = waitLine(prompter, {
    label, stopKey, stopLabel, onBack,
    actions: { l: [t('链接', 'link'), link], q: [t('二维码', 'QR code'), showCode], ...keys },
  });
  const unopened = () => {
    const lead = prompter.tty ? t('这里打不开浏览器。', 'No browser opens from here. ') : '';
    if (prompter.fancy && drawsLinks(env)) {
      const word = s.link(s.underline(s.accent(t(`打开${where}`, `open ${where}`))), url);
      wait.say(t(`${lead}按住 ⌘ 或 Ctrl 点一下 ${word}，${todo}`, `${lead}⌘-click or Ctrl-click ${word}, then ${todo}`));
      return;
    }
    wait.say(t(`${lead}在你电脑上打开这个链接，${todo}：`, `${lead}Open this link on your computer, then ${todo}:`));
    link();
  };
  output.write(heading(prompter, title));
  if (prompter.tty) {
    open(url, { env, onFailed: () => { if (!ended) unopened(); } }).then((opened) => {
      if (ended) return;
      if (opened) wait.say(t(`已在浏览器打开，${todo}`, `Opened in your browser; ${todo}`));
      else unopened();
    });
  } else unopened();
  wait.start();
  return {
    pressed: wait.pressed,
    status: wait.status,
    say: wait.say,
    stop() {
      ended = true;
      wait.stop();
      image?.remove();
    },
  };
}

// A code to scan. where: what to open the link in (微信 / Telegram). stopKey: a
// key that ends the wait (resolves `pressed` with true); `keys` are more keys
// with their labels and actions, e.g. { s: ['跳过', fn] }; onBack, when given,
// runs on ← or Esc (going back while nothing is made yet).
// Returns { imagePath, pressed, status(label), say(text), stop() }.
export function showScan(prompter, {
  url, title, where = t('飞书', 'Feishu/Lark'), label = t('等待扫码', 'Waiting for the scan'),
  stopKey = null, stopLabel = '', keys = {}, onBack = null, env = process.env,
}) {
  // A prompter that is not a terminal shows the code its own way (web-prompter.mjs).
  if (typeof prompter.scan === 'function') return prompter.scan({ url, title, where, label, stopKey, stopLabel, keys, onBack });
  const { output, s } = prompter;
  const matrix = qrMatrix(url);
  const lines = terminalQr(matrix, s.enabled ? colorDepth(output, env) : 1);
  const qrWidth = Math.max(...lines.map((line) => width(line)));
  // Without keys to press, the link is printed however long it is.
  const linkShown = url.length <= LONG_LINK || !prompter.tty;
  const lead = t(`扫不出来的话，在${where}里打开：`, `Can't scan it? Open in ${where}: `);
  const linkLine = prompter.fancy ? `  ${s.gray(lead)}${s.underline(s.accent(url))}\n` : `${lead}${url}\n`;
  const below = linkShown ? linkLine : '';
  const needRows = lines.length + 2 + (linkShown ? 1 : 0);
  const fits = () => !output.isTTY || ((output.columns ?? 0) > qrWidth && (output.rows ?? 0) >= needRows);
  const image = codeImage(matrix);
  const imagePath = image.path;
  const opener = imageOpener(env);
  const wait = waitLine(prompter, {
    label, stopKey, stopLabel, onBack,
    actions: {
      ...(browserCommand(env) ? { o: [t('浏览器打开', 'open in browser'), () => {
        openInBrowser(url, { env }).then((opened) => wait.say(opened
          ? t('已在浏览器打开，按页面提示确认', 'Opened in the browser; follow the page')
          : t('浏览器打不开，用上面的二维码或链接', 'The browser did not open; use the code or the link above')));
      }] } : {}),
      ...(linkShown ? {} : { l: [t('显示链接', 'show link'), () => wait.print(linkLine)] }),
      ...(imagePath && opener ? { i: [t('看图片', 'open image'), () => openImage(opener, imagePath, env,
        () => wait.say(t(`打不开，图片在 ${imagePath}`, `Could not open it; the image is at ${imagePath}`)))] } : {}),
      ...keys,
    },
  });

  const code = `${lines.join('\r\n')}\r\n`;
  const warning = () => {
    const size = `${output.columns ?? '?'}×${output.rows ?? '?'}`;
    const text = t(`终端放不下这个二维码（要 ${qrWidth + 1}×${needRows}，现在 ${size}）：缩小字体或拉大窗口，它会自动出现`,
      `This code needs a ${qrWidth + 1}×${needRows} terminal (now ${size}): shrink the font or enlarge the window and it appears`)
      + (imagePath ? t(`；也可以打开图片 ${imagePath}`, `; or open the image ${imagePath}`) : '');
    return prompter.fancy ? `  ${s.yellow(SYMBOLS.warn)} ${text}\n` : `${text}\n`;
  };
  let shown = fits();
  output.write(heading(prompter, title));
  output.write(`${shown ? code : warning()}${below}`);

  const onResize = () => {
    const next = fits();
    if (next) wait.print(`${code}${below}`);
    else if (shown) wait.print(warning());
    shown = next;
  };
  output.on?.('resize', onResize);
  wait.start();
  return {
    imagePath,
    pressed: wait.pressed,
    status: wait.status,
    say: wait.say,
    stop() {
      output.off?.('resize', onResize);
      wait.stop();
      image.remove();
    },
  };
}
