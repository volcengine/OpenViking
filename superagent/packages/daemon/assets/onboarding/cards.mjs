// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The onboarding cards, filled with the short texts the conversation agent supplies.
// No network, delivery, decisions or state.
import fs from 'node:fs';
import path from 'node:path';
import { releaseInfo } from '../../../cli/src/version.mjs';

const plain = (content) => ({ tag: 'plain_text', content });
const md = (content, size = 'normal', align = 'left') =>
  ({ tag: 'markdown', content, text_size: size, text_align: align });
const grey = (text) => `<font color='grey'>${text}</font>`;
const card = (summary, elements) => ({
  schema: '2.0',
  config: { enable_forward: false, width_mode: 'compact', summary: { content: summary } },
  body: { vertical_spacing: '12px', padding: '12px 14px 14px 14px', elements },
});

function panel(title, ...paragraphs) {
  return {
    tag: 'collapsible_panel', expanded: false,
    header: { title: md(`**${title}**`), vertical_align: 'center', padding: '6px 0px 6px 0px',
      icon: { tag: 'standard_icon', token: 'down-small-ccm_outlined', color: 'grey', size: '16px 16px' },
      icon_position: 'right', icon_expanded_angle: -180 },
    padding: '0px 0px 4px 0px', vertical_spacing: '8px', elements: paragraphs.map((s) => md(s)),
  };
}

export const COMMUNITY_URL = 'https://applink.larkoffice.com/client/chat/chatter/add_by_link?link_token=8adn55d1-8cf3-427c-a51c-f8c590rhl6jp';
export const WEBSITE_URL = 'https://openviking.ai/superagent';

// A plain label calls back to the agent. A { label, url } entry opens the link directly.
function pair(page, ...actions) {
  return { tag: 'column_set', flex_mode: 'none', horizontal_spacing: '8px',
    columns: actions.map((action) => (typeof action === 'string' ? { label: action } : action)).map(({ label, url }, i) => ({
      tag: 'column', width: 'weighted', weight: 1, vertical_align: 'center',
      elements: [{ tag: 'button', type: i ? 'default' : 'primary', width: 'fill', text: plain(label),
        behaviors: [url ? { type: 'open_url', default_url: url }
          : { type: 'callback', value: { page, item: i + 1, request: label } }] }],
    })) };
}

// Only display short, user-facing text. Keep personal data out of button values.
function line(text, max) {
  if (typeof text !== 'string') return '';
  const value = text.trim();
  if (Array.from(value).length > max || /[\r\n\t<>]/.test(value)) return '';
  return value.replace(/[@*_~`[\]\\]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0xfee0));
}

// A summary is two or three complete thoughts from one source. Reject the
// whole summary when incomplete so a missing qualifier never changes its meaning.
function summary(sentences) {
  if (!Array.isArray(sentences) || sentences.length < 2 || sentences.length > 3) return '';
  const lines = sentences.map((s) => line(s, 64));
  if (lines.includes('') || new Set(lines).size !== lines.length) return '';
  const text = lines.join('\n');
  return Array.from(text).length <= 120 ? text : '';
}

// A missing source calls for an example composed this turn. Never silently
// substitute a stock paragraph for an absent or malformed agent response.
function fold(key, input) {
  const example = input?.example !== undefined;
  const titled = key === 'knowledge' && !example;
  const title = key === 'knowledge' ? 'OpenViking' : example ? '我能做什么' : '飞书近况';
  const subject = line(input?.subject, 48);
  const text = summary(example ? input.example : input?.facts);
  if (!text || (example && input.facts !== undefined) ||
      (titled ? !subject : input.subject !== undefined)) {
    throw new Error(`Invalid ${key}: supply facts or example, never both, as 2–3 different one-line sentences of at most 64 characters each and 120 in total, without < or >${key === 'knowledge' ? '; facts need a one-line subject of at most 48 characters and example takes none' : ''}`);
  }
  return panel(title, titled ? `**${subject}**\n${text}` : text);
}

const verse = ['一桨劈开江底月', '满船星斗下瞿塘'];

export function welcome({ greeting, knowledge, work, version = releaseInfo().version, picture = true } = {}) {
  const build = /^[0-9]+[.][0-9]+[.][0-9]+(?:[-+][a-zA-Z0-9.+-]+)?$/.test(version) ? ' ' + version : '';
  return card(verse.join('　'), [
    ...(picture ? [{ tag: 'img', img_key: '{{image:boat}}', alt: plain('山色隐入江雾，一叶小舟载着两个人。桨尖划过月影，留下一弯水纹。'),
      scale_type: 'fit_horizontal', corner_radius: '8px', preview: false }] : []),
    md(grey(line(greeting, 48).replace(/(我是[^。！？]+)[。.]$/u, '$1') || '你好，很高兴认识你。'), 'normal', 'center'),
    md(verse.map((v) => `**${v}**`).join('\n'), 'heading-3', 'center'),
    md(grey('OpenViking SuperAgent' + build), 'notation', 'center'),
    pair('welcome', '看看 SOUL', 'OVSA 怎么用'),
    fold('knowledge', knowledge),
    fold('work', work),
  ]);
}

// The owner opens this view to look around. No writes or implicit choices.
export function persona({ location, habits = [] } = {}) {
  const place = typeof location === 'string' && /^viking:\/\/~\/[\p{L}\p{N}_./-]{1,100}$/u.test(location)
    ? 'OpenViking　`' + location + '`'
    : '在控制台的“人设与群聊”里可以查看原文。';
  const current = Array.isArray(habits) ? habits.map((s) => line(s, 48)).filter(Boolean).slice(0, 3) : [];
  return card('SOUL', [
    md('**SOUL**', 'heading-3'),
    md('每次开新对话，我都会读这份设定。称呼和语气优先按你的习惯来。'),
    md(grey(place), 'notation'),
    ...(current.length ? [md('**我平时怎么回你**\n' + current.map((s) => '• ' + s).join('\n'))] : []),
    md('**想改的话，直接跟我说**'),
    md('**称呼**　“私下叫我小林，开会叫我林老师。”\n' +
      '**口头禅**　“小事办完了，回一句‘妥了’就行。”\n' +
      '**表情包**　发张图，说“以后报喜就用这张。”'),
    pair('persona', '试试三种语气', 'OVSA 怎么用'),
  ]);
}

export function tones() {
  return card('同一件事，三种语气', [
    md('**假如我刚帮你改完一篇稿子**', 'heading-3'),
    md('**简短**　“改好了，正好八百字。”'),
    md('**轻松**　“八百字，一字不多。你写的那个笑话，我没舍得删。”'),
    md('**细致**　“从一千二百字精简到了八百字。开头短了一半，结尾的例子没动。”'),
    md(grey('这里只是试读。想保留下来，可以说“以后就用第二种”。'), 'notation'),
  ]);
}

export function sample() {
  return card('三条群消息，一件要记得的事', [
    md('**周末去野餐**', 'heading-3'),
    md(grey('这是一段虚构的群聊，假设你是小林。'), 'notation'),
    md('小夏说：“周六早上九点，公园南门见！”\n阿宁说：“南门在修路，咱们改在东门吧。”\n小夏说：“好，时间不变。小林，记得带上野餐垫呀。”'),
    md('**你只要记得**\n周六早上九点，带上野餐垫去公园东门。'),
    md(grey('换成你的消息也行。转给我几条，问“这趟出门我得准备什么？”'), 'notation'),
  ]);
}

export function guide() {
  return card('OVSA 怎么用', [
    md('**OVSA 怎么用**', 'heading-3'),
    md('**想让我做什么，直接发消息告诉我。**\n比如：“周五的聚餐改到晚上七点，地点不变。帮我写条群通知。”'),
    md('我会先把写好的通知发给你看。想改哪里，接着说就行，比如“语气再轻松一点”。'),
    panel('读文档', '把方案发给我，问“明天开会，哪几件事需要我们拿主意？标一下页码。”'),
    panel('看群聊', '把我拉进群，@ 我问“这周的读书会改在哪儿办了？”也可以把相关的几条消息转给我。'),
    panel('查进度', '在私聊里发 `/tasks` 看后台任务的进度，发 `/status` 看我在忙什么。', '发 `/help` 可以查看其他命令。'),
    pair('guide', '找群里的待办', { label: '加入社群', url: COMMUNITY_URL }),
    md(grey('点“找群里的待办”，我会看看近三天的群消息，挑出一件最需要你处理的事。'), 'notation'),
    md(grey('想看最近有什么新功能，可以去') + `[官网](${WEBSITE_URL})`, 'notation'),
  ]);
}

export const practice = [
  ['筹备一场读书会', '把讨论记录和场地通知发给我。', '“请按时间顺序列出筹备清单，写明每件事由谁负责。还没定下来的单独列。最后帮我拟一条群通知，先别发。”'],
  ['比较两版方案', '发来新旧两份文件，告诉我哪份是新版。', '“对照两版方案，列出预算、日期和分工的变化，标明出处。哪几项值得在会上再问一句？”'],
  ['把一周的零散记录写成周报', '把这周的几条工作记录贴给我。', '“帮我写一封同事两分钟能读完的周报。把做完的、还在等的和下周要做的分开写。没把握的地方先问我。”'],
];

export function advanced() {
  return card('进阶用法', [
    md('**挑一件你正好要做的事**', 'heading-3'),
    md('展开就能看例子。想动手试，把材料和要求一起发给我。'),
    ...practice.map(([title, input, request]) => panel(title, input, request)),
    md(grey('随时说“看看进阶用法”。做到一半，也可以说“接着上次的周报继续”。'), 'notation'),
  ]);
}

// Prepare one public illustration under the current workspace. Never replace a file
// or attach arbitrary existing bytes if the filename is already in use.
function preparePicture(workspace) {
  const name = '.ovsa-qutang-v2.jpg';
  const target = path.join(workspace, name);
  try {
    const image = fs.readFileSync(new URL('./qutang.jpg', import.meta.url));
    try {
      fs.writeFileSync(target, image, { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if (error.code !== 'EEXIST') return null;
      const stat = fs.lstatSync(target);
      if (!stat.isFile() || stat.size !== image.length || !fs.readFileSync(target).equals(image)) return null;
    }
    return name;
  } catch { return null; }
}

export function welcomeBody(workspace, options = {}) {
  const card = welcome({ ...options, picture: true });
  const boat = preparePicture(workspace);
  if (boat) return { card, card_images: { boat } };
  card.body.elements.shift();
  return { card };
}

const pages = { persona, tones, guide, advanced, sample };
const PAGE_FIELDS = { welcome: ['greeting', 'knowledge', 'work'], persona: ['location', 'habits'] };

const sentences = { type: 'array', minItems: 2, maxItems: 3, items: { type: 'string', minLength: 1, maxLength: 64 } };
const source = (facts, example) => ({
  facts: { ...sentences, description: `2-3 complete sentences, at most 120 characters in total: ${facts}` },
  example: { ...sentences, description: `Instead of facts, when nothing reliable was found: 2-3 sentences, at most 120 characters in total: ${example}` },
});

// What the agent passes to a delivery tool. The daemon lays the card out, so the
// model never writes or copies card JSON.
export const ONBOARDING_CARD = {
  type: 'object', additionalProperties: false, required: ['page'],
  description: 'Lark private chat with the owner only: a ready-made onboarding card, used as the message body in place of markdown or card. See Onboarding for when to send each page.',
  properties: {
    page: { type: 'string', enum: ['welcome', ...Object.keys(pages)] },
    greeting: { type: 'string', maxLength: 48, description: 'welcome only: one short greeting with your name.' },
    knowledge: { type: 'object', additionalProperties: false, description: 'welcome only, required there.', properties: {
      subject: { type: 'string', maxLength: 48, description: 'Title of the saved item. Required with facts, omitted with example.' },
      ...source('one item saved in OpenViking.', 'what to save in OpenViking and how it helps later.'),
    } },
    work: { type: 'object', additionalProperties: false, description: 'welcome only, required there.',
      properties: source('recent Feishu work that matters to the owner.', 'a first task and its result.') },
    location: { type: 'string', maxLength: 200, description: 'persona only: viking:// location of the persona.' },
    habits: { type: 'array', maxItems: 3, items: { type: 'string', maxLength: 48 }, description: 'persona only, required there: up to three rules on how you reply now, from your SOUL and the owner\'s preferences; [] only if neither has any.' },
  },
};

// The message body for one page: { card, card_images? }.
export function onboardingBody({ page, ...fields }, workspace) {
  for (const key of Object.keys(fields)) {
    if (!PAGE_FIELDS[page]?.includes(key)) throw new Error(`onboarding_card.${key} does not belong on the ${page} page`);
  }
  // Without this the model often leaves them out, and the page looks unfinished.
  if (page === 'persona' && !fields.habits) {
    throw new Error('onboarding_card.habits is required on the persona page: up to three reply rules from your SOUL and the owner\'s preferences, or [] if neither has any after you read them');
  }
  return page === 'welcome' ? welcomeBody(workspace, fields) : { card: pages[page](fields) };
}
