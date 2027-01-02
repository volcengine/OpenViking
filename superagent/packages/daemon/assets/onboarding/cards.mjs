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

// What the owner reads, in Chinese and in English. Each is written for its own
// reader, not translated line by line. `limits` are characters: one sentence,
// a whole fold, and a short text (greeting, title, habit).
const TEXT = {
  zh: {
    limits: { sentence: 64, total: 120, short: 48 },
    soul: '看看 SOUL', guide: 'OVSA 怎么用', tones: '试试三种语气', todos: '找群里的待办', community: '加入社群',
    verse: ['一桨劈开江底月', '满船星斗下瞿塘'], verseGap: '　',
    picture: '山色隐入江雾，一叶小舟载着两个人。桨尖划过月影，留下一弯水纹。',
    hello: '你好，很高兴认识你。', work: '飞书近况', example: '我能做什么',
    persona: {
      intro: '每次开新对话，我都会读这份设定。称呼和语气优先按你的习惯来。',
      place: 'OpenViking　', elsewhere: '在控制台的“人设与群聊”里可以查看原文。',
      habits: '我平时怎么回你', change: '想改的话，直接跟我说',
      changes: '**称呼**　“私下叫我小林，开会叫我林老师。”\n**口头禅**　“小事办完了，回一句‘妥了’就行。”\n**表情包**　发张图，说“以后报喜就用这张。”',
    },
    tonesPage: {
      summary: '同一件事，三种语气', title: '假如我刚帮你改完一篇稿子',
      samples: ['**简短**　“改好了，正好八百字。”',
        '**轻松**　“八百字，一字不多。你写的那个笑话，我没舍得删。”',
        '**细致**　“从一千二百字精简到了八百字。开头短了一半，结尾的例子没动。”'],
      note: '这里只是试读。想保留下来，可以说“以后就用第二种”。',
    },
    sample: {
      summary: '三条群消息，一件要记得的事', title: '周末去野餐', note: '这是一段虚构的群聊，假设你是小林。',
      chat: '小夏说：“周六早上九点，公园南门见！”\n阿宁说：“南门在修路，咱们改在东门吧。”\n小夏说：“好，时间不变。小林，记得带上野餐垫呀。”',
      result: '**你只要记得**\n周六早上九点，带上野餐垫去公园东门。',
      next: '换成你的消息也行。转给我几条，问“这趟出门我得准备什么？”',
    },
    guidePage: {
      ask: '**想让我做什么，直接发消息告诉我。**\n比如：“周五的聚餐改到晚上七点，地点不变。帮我写条群通知。”',
      revise: '我会先把写好的通知发给你看。想改哪里，接着说就行，比如“语气再轻松一点”。',
      panels: [['读文档', '把方案发给我，问“明天开会，哪几件事需要我们拿主意？标一下页码。”'],
        ['看群聊', '把我拉进群，@ 我问“这周的读书会改在哪儿办了？”也可以把相关的几条消息转给我。'],
        ['查进度', '在私聊里发 `/tasks` 看后台任务的进度，发 `/status` 看我在忙什么。', '发 `/help` 可以查看其他命令。']],
      news: '想看最近有什么新功能，可以去', website: '官网',
    },
    advanced: {
      summary: '进阶用法', title: '挑一件你正好要做的事', intro: '展开就能看例子。想动手试，把材料和要求一起发给我。',
      practice: [
        ['筹备一场读书会', '把讨论记录和场地通知发给我。', '“请按时间顺序列出筹备清单，写明每件事由谁负责。还没定下来的单独列。最后帮我拟一条群通知，先别发。”'],
        ['比较两版方案', '发来新旧两份文件，告诉我哪份是新版。', '“对照两版方案，列出预算、日期和分工的变化，标明出处。哪几项值得在会上再问一句？”'],
        ['把一周的零散记录写成周报', '把这周的几条工作记录贴给我。', '“帮我写一封同事两分钟能读完的周报。把做完的、还在等的和下周要做的分开写。没把握的地方先问我。”'],
      ],
      note: '随时说“看看进阶用法”。做到一半，也可以说“接着上次的周报继续”。',
    },
  },
  en: {
    limits: { sentence: 160, total: 280, short: 90 },
    soul: 'View SOUL', guide: 'How to use OVSA', tones: 'Try three tones', todos: 'Find group to-dos', community: 'Join community',
    verse: ['One stroke parts the moon in the water;', 'the boat slips downstream, brimful of stars.'], verseGap: ' ',
    picture: 'Hills fade into river mist. Two people share a small boat, and an oar cuts through the moon’s reflection.',
    hello: 'Hello, nice to meet you.', work: 'Lately on Feishu', example: 'What I can do',
    persona: {
      intro: 'I read this at the start of every new conversation. What you like to be called and how you like me to talk come first.',
      place: 'OpenViking ', elsewhere: 'You can read the full text in the console, under “Persona & chats”.',
      habits: 'How I usually reply to you', change: 'To change something, just tell me',
      changes: '**Name** “Call me Sam in private and Dr. Lin in meetings.”\n**Catchphrase** “When a small job is done, just say ‘all set’.”\n**Sticker** Send a picture and say “use this one for good news.”',
    },
    tonesPage: {
      summary: 'Same news, three tones', title: 'Say I just finished editing your draft',
      samples: ['**Brief** “Done. Exactly 800 words.”',
        '**Playful** “800 words, not one more. I couldn’t bring myself to cut your joke.”',
        '**Thorough** “Cut from 1,200 words to 800. The opening is half as long, and the example at the end is untouched.”'],
      note: 'This is only a preview. To keep one, say “use the second one from now on”.',
    },
    sample: {
      summary: 'Three messages, one thing to remember', title: 'A weekend picnic', note: 'This group chat is made up. Imagine you are Sam.',
      chat: 'Mia: “Saturday, 9 a.m., south gate of the park!”\nLeo: “They’re digging up the road there. Let’s meet at the east gate.”\nMia: “OK, same time. Sam, please bring the picnic blanket.”',
      result: '**All you need to remember**\nSaturday, 9 a.m., east gate of the park, with the picnic blanket.',
      next: 'It works with your own messages too. Forward me a few and ask “what do I need to bring?”',
    },
    guidePage: {
      ask: '**Want something done? Just send me a message.**\nFor example: “Friday’s team dinner is now at 7 p.m., same place. Write a message to tell the group.”',
      revise: 'I’ll show you the message first. If you want changes, just say so, for example “make it a bit more casual”.',
      panels: [['Read a document', 'Send me a proposal and ask “What do we need to decide at tomorrow’s meeting? Include page numbers.”'],
        ['Catch up on a group', 'Add me to the group, @ me and ask “Where is this week’s book club meeting now?” You can also forward me the messages.'],
        ['Check progress', 'In our private chat, send `/tasks` to see background tasks, or `/status` to see what I’m working on.', 'Send `/help` for the other commands.']],
      news: 'New features are announced on the', website: 'website',
    },
    advanced: {
      summary: 'Advanced examples', title: 'Pick something you need to do anyway', intro: 'Open one to see how it works. To try it, send me the material along with your request.',
      practice: [
        ['Plan a book club meeting', 'Send me the discussion notes and the venue details.', '“List what needs to be done in date order, with who is responsible for each item. Keep anything undecided in a separate list. Then draft a message to the group, but don’t send it yet.”'],
        ['Compare two versions of a proposal', 'Send both files and tell me which one is newer.', '“Compare the two versions. List the changes in budget, dates and responsibilities, and show where each one is. Which ones should we ask about in the meeting?”'],
        ['Turn a week of notes into a report', 'Paste this week’s work notes.', '“Write a weekly report my colleagues can read in two minutes. Separate what’s done, what we’re waiting on and what’s next. Ask me about anything you’re unsure of.”'],
      ],
      note: 'Say “show me the advanced examples” any time. If you stop halfway, say “let’s continue with that weekly report”.',
    },
  },
};
const textIn = (language) => TEXT[language] ?? TEXT.zh;

// A summary is two or three complete thoughts from one source. Reject the
// whole summary when incomplete so a missing qualifier never changes its meaning.
function summary(sentences, { sentence, total }) {
  if (!Array.isArray(sentences) || sentences.length < 2 || sentences.length > 3) return '';
  const lines = sentences.map((s) => line(s, sentence));
  if (lines.includes('') || new Set(lines).size !== lines.length) return '';
  const text = lines.join('\n');
  return Array.from(text).length <= total ? text : '';
}

// A missing source calls for an example composed this turn. Never silently
// substitute a stock paragraph for an absent or malformed agent response.
function fold(key, input, t) {
  const example = input?.example !== undefined;
  const titled = key === 'knowledge' && !example;
  const title = key === 'knowledge' ? 'OpenViking' : example ? t.example : t.work;
  const subject = line(input?.subject, t.limits.short);
  const text = summary(example ? input.example : input?.facts, t.limits);
  if (!text || (example && input.facts !== undefined) ||
      (titled ? !subject : input.subject !== undefined)) {
    throw new Error(`Invalid ${key}: supply facts or example, never both, as 2–3 different one-line sentences of at most ${t.limits.sentence} characters each and ${t.limits.total} in total, without < or >${key === 'knowledge' ? `; facts need a one-line subject of at most ${t.limits.short} characters and example takes none` : ''}`);
  }
  return panel(title, titled ? `**${subject}**\n${text}` : text);
}

export function welcome({ language, greeting, knowledge, work, version = releaseInfo().version, picture = true } = {}) {
  const t = textIn(language);
  const build = /^[0-9]+[.][0-9]+[.][0-9]+(?:[-+][a-zA-Z0-9.+-]+)?$/.test(version) ? ' ' + version : '';
  return card(t.verse.join(t.verseGap), [
    ...(picture ? [{ tag: 'img', img_key: '{{image:boat}}', alt: plain(t.picture),
      scale_type: 'fit_horizontal', corner_radius: '8px', preview: false }] : []),
    md(grey(line(greeting, t.limits.short).replace(/(我是[^。！？]+)[。.]$/u, '$1') || t.hello), 'normal', 'center'),
    md(t.verse.map((v) => `**${v}**`).join('\n'), 'heading-3', 'center'),
    md(grey('OpenViking SuperAgent' + build), 'notation', 'center'),
    pair('welcome', t.soul, t.guide),
    fold('knowledge', knowledge, t),
    fold('work', work, t),
  ]);
}

// The owner opens this view to look around. No writes or implicit choices.
export function persona({ language, location, habits = [] } = {}) {
  const t = textIn(language);
  const p = t.persona;
  const place = typeof location === 'string' && /^viking:\/\/~\/[\p{L}\p{N}_./-]{1,100}$/u.test(location)
    ? p.place + '`' + location + '`' : p.elsewhere;
  const current = Array.isArray(habits) ? habits.map((s) => line(s, t.limits.short)).filter(Boolean).slice(0, 3) : [];
  return card('SOUL', [
    md('**SOUL**', 'heading-3'),
    md(p.intro),
    md(grey(place), 'notation'),
    ...(current.length ? [md(`**${p.habits}**\n` + current.map((s) => '• ' + s).join('\n'))] : []),
    md(`**${p.change}**`),
    md(p.changes),
    pair('persona', t.tones, t.guide),
  ]);
}

export function tones({ language } = {}) {
  const p = textIn(language).tonesPage;
  return card(p.summary, [
    md(`**${p.title}**`, 'heading-3'),
    ...p.samples.map((text) => md(text)),
    md(grey(p.note), 'notation'),
  ]);
}

export function sample({ language } = {}) {
  const p = textIn(language).sample;
  return card(p.summary, [
    md(`**${p.title}**`, 'heading-3'),
    md(grey(p.note), 'notation'),
    md(p.chat),
    md(p.result),
    md(grey(p.next), 'notation'),
  ]);
}

export function guide({ language } = {}) {
  const t = textIn(language);
  const p = t.guidePage;
  return card(t.guide, [
    md(`**${t.guide}**`, 'heading-3'),
    md(p.ask),
    md(p.revise),
    ...p.panels.map((texts) => panel(...texts)),
    pair('guide', t.todos, { label: t.community, url: COMMUNITY_URL }),
    md(grey(p.news) + `${t === TEXT.en ? ' ' : ''}[${p.website}](${WEBSITE_URL})`, 'notation'),
  ]);
}

export function advanced({ language } = {}) {
  const p = textIn(language).advanced;
  return card(p.summary, [
    md(`**${p.title}**`, 'heading-3'),
    md(p.intro),
    ...p.practice.map((texts) => panel(...texts)),
    md(grey(p.note), 'notation'),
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

// The schema allows the longer English texts; the page itself checks Chinese ones.
const { zh: { limits: ZH }, en: { limits: EN } } = TEXT;
const LENGTH = `at most ${ZH.total} characters in total in Chinese (${ZH.sentence} a sentence), ${EN.total} in English (${EN.sentence} a sentence)`;
const sentences = { type: 'array', minItems: 2, maxItems: 3, items: { type: 'string', minLength: 1, maxLength: EN.sentence } };
const source = (facts, example) => ({
  facts: { ...sentences, description: `2-3 complete sentences, ${LENGTH}: ${facts}` },
  example: { ...sentences, description: `Instead of facts, when nothing reliable was found: 2-3 sentences, ${LENGTH}: ${example}` },
});

// What a click on one of these cards asks for: the language of its label and
// the page that label opens, when its text is fixed. `page` is null for what
// the agent has to look up; null for a click on anything else.
export function clicked(value) {
  const label = value?.request;
  for (const [language, t] of Object.entries(TEXT)) {
    const fixed = { guide: t.guide, tones: t.tones, advanced: t.advanced.summary };
    const page = Object.keys(fixed).find((key) => fixed[key] === label);
    if (page) return { language, page, label };
    if ([t.soul, t.todos].includes(label)) return { language, page: null, label };
  }
  return null;
}

// What the agent passes to a delivery tool. The daemon lays the card out, so the
// model never writes or copies card JSON.
export const ONBOARDING_CARD = {
  type: 'object', additionalProperties: false, required: ['page'],
  description: 'Lark private chat with the owner only: a ready-made onboarding card, used as the message body in place of markdown or card. See Onboarding for when to send each page.',
  properties: {
    page: { type: 'string', enum: ['welcome', ...Object.keys(pages)] },
    language: { type: 'string', enum: Object.keys(TEXT), description: 'The language the owner is writing in: zh for Chinese, en for any other. Write every other field in it too.' },
    greeting: { type: 'string', maxLength: EN.short, description: `welcome only: one short greeting with your name. At most ${ZH.short} characters in Chinese.` },
    knowledge: { type: 'object', additionalProperties: false, description: 'welcome only, required there.', properties: {
      subject: { type: 'string', maxLength: EN.short, description: 'Title of the saved item. Required with facts, omitted with example.' },
      ...source('one item saved in OpenViking.', 'what to save in OpenViking and how it helps later.'),
    } },
    work: { type: 'object', additionalProperties: false, description: 'welcome only, required there.',
      properties: source('recent Feishu work that matters to the owner.', 'a first task and its result.') },
    location: { type: 'string', maxLength: 200, description: 'persona only: viking:// location of the persona.' },
    habits: { type: 'array', maxItems: 3, items: { type: 'string', maxLength: EN.short }, description: 'persona only, required there: up to three rules on how you reply now, from your SOUL and the owner\'s preferences; [] only if neither has any.' },
  },
};

// The language of the texts the agent wrote, when it did not name one.
function written(fields) {
  const text = JSON.stringify([fields.greeting, fields.knowledge, fields.work, fields.habits]);
  return /\p{Script=Han}/u.test(text) ? 'zh' : /"[^"]*[a-z]{2}[^"]* [^"]*"/i.test(text) ? 'en' : null;
}

// The message body for one page: { card, card_images? }. `fallback` is the
// language for when neither the agent nor its texts tell.
export function onboardingBody({ page, language, ...fields }, workspace, fallback = 'zh') {
  for (const key of Object.keys(fields)) {
    if (!PAGE_FIELDS[page]?.includes(key)) throw new Error(`onboarding_card.${key} does not belong on the ${page} page`);
  }
  // Without this the model often leaves them out, and the page looks unfinished.
  if (page === 'persona' && !fields.habits) {
    throw new Error('onboarding_card.habits is required on the persona page: up to three reply rules from your SOUL and the owner\'s preferences, or [] if neither has any');
  }
  const options = { ...fields, language: language ?? written(fields) ?? fallback };
  return page === 'welcome' ? welcomeBody(workspace, options) : { card: pages[page](options) };
}
