// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { normalizeLarkMessage as normalizeEvent } from '../src/connectors/lark-events.mjs';
import { deterministicFilter as filterEvent } from '../src/event.mjs';
import { chatEvent, mailEvent } from './event-fixture.mjs';
const deterministicFilter = (event, config) => filterEvent(event.envelope ? event : chatEvent(event), config);

function config(overrides = {}) {
  return {
    ignoredSenderIds: new Set(),
    maxEventAgeMs: 86_400_000,
    ...overrides,
  };
}

describe('normalizeEvent', () => {
  it('preserves raw thread scope and human-readable text', () => {
    const now = Date.now();
    const event = normalizeEvent({
      schema: '2.0',
      header: {
        event_id: 'evt-1',
        event_type: 'im.message.receive_v1',
        tenant_key: 'tenant-1',
        create_time: String(now),
      },
      event: {
        sender: {
          sender_id: { open_id: 'ou-user' },
          sender_type: 'user',
        },
        message: {
          message_id: 'om-reply',
          root_id: 'om-root',
          parent_id: 'om-root',
          thread_id: 'omt-topic',
          chat_id: 'oc-chat',
          chat_type: 'group',
          message_type: 'text',
          content: JSON.stringify({ text: '帮我看一下这个问题' }),
          create_time: String(now),
        },
      },
    }, 'work');

    assert.equal(event.content, '帮我看一下这个问题');
    assert.equal(event.senderType, 'user');
    assert.equal(event.threadId, 'omt-topic');
    assert.equal(event.threadRootId, 'om-root');
    assert.equal(event.conversationKey, JSON.stringify(['work', 'conversation', 'tenant-1', 'oc-chat', 'omt-topic']));
  });

  it('keeps another bot\'s message marked as a bot even without a user id', async () => {
    const { formatInboundLine } = await import('../src/runtime-input.mjs');
    const event = normalizeEvent({
      header: { event_id: 'evt-bot', event_type: 'im.message.receive_v1', tenant_key: 'tenant-1' },
      event: {
        sender: { sender_id: {}, sender_type: 'app' },
        message: { message_id: 'om-bot', chat_id: 'oc-chat', chat_type: 'group', message_type: 'text',
          content: JSON.stringify({ text: 'build failed' }), create_time: String(Date.now()) },
      },
    });
    assert.deepEqual(event.actor, { id: 'bot', type: 'app' });
    assert.match(formatInboundLine(event), / sender=bot\] build failed$/);
  });

  it('keeps an ordinary quoted reply in the main conversation without thread_id', () => {
    const event = normalizeEvent({
      type: 'im.message.receive_v1',
      message_id: 'om-quoted',
      root_id: 'om-root',
      parent_id: 'om-root',
      chat_id: 'oc-chat',
      chat_type: 'group',
      message_type: 'text',
      content: '普通引用回复',
      sender_id: 'ou-user',
      timestamp: String(Date.now()),
    });
    assert.equal(event.threadId, null);
    assert.equal(event.threadRootId, null);
    assert.equal(event.conversationKey, JSON.stringify(['lark', 'conversation', '-', 'oc-chat', null]));
  });

  it('accepts the compact compatibility format', () => {
    const event = normalizeEvent({
      type: 'im.message.receive_v1',
      event_id: 'evt-2',
      message_id: 'om-2',
      chat_id: 'oc-2',
      chat_type: 'p2p',
      message_type: 'text',
      content: 'hello',
      sender_id: 'ou-2',
      timestamp: String(Date.now()),
    });
    assert.equal(event.content, 'hello');
    assert.equal(event.conversationKey, JSON.stringify(['lark', 'conversation', '-', 'oc-2', null]));
  });

  it('does not leak rich-text tag names into post content', () => {
    const event = normalizeEvent({
      type: 'im.message.receive_v1',
      message_id: 'om-post',
      chat_id: 'oc-post',
      chat_type: 'group',
      message_type: 'post',
      content: JSON.stringify({
        zh_cn: {
          title: '结论',
          content: [[{ tag: 'text', text: '已经完成' }]],
        },
      }),
      sender_id: 'ou-post',
      timestamp: String(Date.now()),
    });
    assert.equal(event.content, '结论\n已经完成');
  });

  it('surfaces files attached to a post with the file marker', () => {
    const event = normalizeEvent({
      type: 'im.message.receive_v1',
      message_id: 'om-post-files',
      chat_id: 'oc-post-files',
      chat_type: 'group',
      message_type: 'post',
      content: JSON.stringify({
        title: '',
        content: [[{ tag: 'text', text: '你比较懂我，你有什么建议？' }],
          [{ tag: 'text', text: '“”' }, { tag: 'at', user_id: '@_user_1', user_name: '刘智恒' },
            { tag: 'text', text: ' 怎么感觉像一个功能介绍”' }]],
        files: [
          { file_key: 'file_v3_00181_5414fdfa', file_name: 'OpenViking_AICon北京2026_v6.pptx', is_folder: false },
          { file_key: 'file_v3_00181_folder01', file_name: 'slides', is_folder: true },
        ],
      }),
      sender_id: 'ou-post',
      timestamp: String(Date.now()),
    });
    const lines = event.content.split('\n');
    assert.deepEqual(lines.slice(-2), [
      '[file file_key=file_v3_00181_5414fdfa file_name=OpenViking_AICon北京2026_v6.pptx]',
      '[file file_key=file_v3_00181_folder01 file_name=slides is_folder=true]',
    ]);
    assert.ok(lines.includes('你比较懂我，你有什么建议？'));
    assert.equal(lines.filter((line) => line.includes('OpenViking_AICon')).length, 1);
  });

  it('surfaces the image_key so view_lark_image can fetch the picture', () => {
    const event = normalizeEvent({
      type: 'im.message.receive_v1',
      message_id: 'om-image',
      chat_id: 'oc-image',
      chat_type: 'p2p',
      message_type: 'image',
      content: JSON.stringify({ image_key: 'img_v3_abc123' }),
      sender_id: 'ou-image',
      timestamp: String(Date.now()),
    });
    assert.equal(event.content, '[image image_key=img_v3_abc123]');
  });

  it('preserves image references embedded in a rich post in content order', () => {
    const event = normalizeEvent({
      type: 'im.message.receive_v1',
      message_id: 'om-post-image',
      chat_id: 'oc-post-image',
      chat_type: 'group',
      message_type: 'post',
      content: JSON.stringify({
        content: [[
          { tag: 'text', text: '先看' },
          { tag: 'img', image_key: 'img_v3_first' },
          { tag: 'text', text: '再看' },
          { tag: 'img', image_key: 'img_v3_second' },
          { tag: 'img', image_key: 'img_v3_first' },
        ]],
      }),
      sender_id: 'ou-post',
      timestamp: String(Date.now()),
    });
    assert.equal(event.content, '先看\n[image image_key=img_v3_first]\n再看\n[image image_key=img_v3_second]');
  });

  it('does not turn malformed post image keys into resource references', () => {
    const event = normalizeEvent({
      type: 'im.message.receive_v1',
      message_id: 'om-post-bad-image',
      chat_id: 'oc-post-bad-image',
      chat_type: 'group',
      message_type: 'post',
      content: JSON.stringify({ content: [[
        { tag: 'img', image_key: 'not-an-image-key' },
        { tag: 'text', text: '请看附件' },
      ]] }),
      sender_id: 'ou-post',
      timestamp: String(Date.now()),
    });
    assert.equal(event.content, '请看附件');
  });

  it('surfaces the file_key for file/audio/video/sticker messages', () => {
    const fileEvent = normalizeEvent({
      type: 'im.message.receive_v1',
      message_id: 'om-file',
      chat_id: 'oc-file',
      chat_type: 'p2p',
      message_type: 'file',
      content: JSON.stringify({ file_key: 'file_v3_abc123', file_name: 'report.pdf' }),
      sender_id: 'ou-file',
      timestamp: String(Date.now()),
    });
    assert.equal(fileEvent.content, '[file file_key=file_v3_abc123 file_name=report.pdf]');

    const audioEvent = normalizeEvent({
      type: 'im.message.receive_v1',
      message_id: 'om-audio',
      chat_id: 'oc-audio',
      chat_type: 'p2p',
      message_type: 'audio',
      content: JSON.stringify({ file_key: 'file_v3_def456', duration: 1200 }),
      sender_id: 'ou-audio',
      timestamp: String(Date.now()),
    });
    assert.equal(audioEvent.content, '[audio file_key=file_v3_def456]');

    const stickerEvent = normalizeEvent({
      type: 'im.message.receive_v1',
      message_id: 'om-sticker',
      chat_id: 'oc-sticker',
      chat_type: 'p2p',
      message_type: 'sticker',
      content: JSON.stringify({ file_key: 'v2_0e5a1b2c-3d4e-5f60-7a8b-9c0d1e2f3a4g' }),
      sender_id: 'ou-sticker',
      timestamp: String(Date.now()),
    });
    assert.equal(stickerEvent.content, '[sticker file_key=v2_0e5a1b2c-3d4e-5f60-7a8b-9c0d1e2f3a4g]');
  });

  it('turns a bodyless video-chat notice into an Agent-visible control signal', () => {
    const event = normalizeEvent({
      type: 'im.message.receive_v1',
      message_id: 'om-video-chat',
      chat_id: 'oc-video-chat',
      chat_type: 'p2p',
      message_type: 'video_chat',
      content: '{}',
      sender_id: 'ou-user',
      timestamp: String(Date.now()),
    });
    assert.equal(event.content, '[Video call]');
  });

  it('delivers readable forwarded conversations instead of filtering them as unknown', () => {
    const event = normalizeEvent({
      type: 'im.message.receive_v1',
      message_id: 'om-forward',
      chat_id: 'oc-forward',
      chat_type: 'group',
      message_type: 'merge_forward',
      content: '<forwarded_messages>\nAda: 请 review #42\n</forwarded_messages>',
      sender_id: 'ou-user',
      timestamp: String(Date.now()),
    });
    assert.match(event.content, /Ada: 请 review #42/);
    assert.equal(deterministicFilter(event, config()), null);
  });

  it('keeps a card visible even when its receive event carries no extractable body', () => {
    const event = normalizeEvent({
      type: 'im.message.receive_v1',
      message_id: 'om-card-empty',
      chat_id: 'oc-card',
      chat_type: 'group',
      message_type: 'interactive',
      content: '{}',
      sender_id: 'ou-user',
      timestamp: String(Date.now()),
    });
    assert.equal(event.content, '[card]');
  });

  it('prefers the card body when the receive event does carry one', () => {
    const event = normalizeEvent({
      type: 'im.message.receive_v1',
      message_id: 'om-card-text',
      chat_id: 'oc-card',
      chat_type: 'group',
      message_type: 'interactive',
      content: JSON.stringify({ elements: [{ tag: 'div', text: { content: '打个 reaction 就行' } }] }),
      sender_id: 'ou-user',
      timestamp: String(Date.now()),
    });
    assert.equal(event.content, '打个 reaction 就行');
  });

  // A card's text exists in up to 16 languages in one JSON, and the client
  // shows one. One locale is read, English first, then Chinese.
  it('reads the default text of a card translated per field, not every language', () => {
    const event = cardEvent({
      header: { title: { tag: 'plain_text', content: '会议室签到提醒',
        i18n_content: { zh_cn: '会议室签到提醒', en_us: 'Check-in reminder' } } },
      elements: [{
        tag: 'markdown', content: '**会议室**\n北京-F1',
        i18n_content: { zh_cn: '**会议室**\n北京-F1', en_us: '**Room**\nBeijing-F1' },
      }],
    });
    assert.equal(event.content, '会议室签到提醒\n**会议室**\n北京-F1');
  });

  it('reads the English text of a field translated without a default', () => {
    const event = cardEvent({ elements: [{ tag: 'plain_text',
      i18n_content: { zh_cn: '签到时间到', en_us: "It's time to check in" } }] });
    assert.equal(event.content, "It's time to check in");
  });

  it('reads one language of a card configured in every language', () => {
    const event = cardEvent({
      header: { title: { tag: 'plain_text', i18n: { zh_cn: '中文模板', en_us: 'English template' } } },
      i18n_elements: {
        zh_cn: [{ tag: 'markdown', content: '中文模板正文' }],
        ja_jp: [{ tag: 'markdown', content: '日本語テンプレート' }],
        en_us: [{ tag: 'markdown', content: 'English template body' }],
      },
    });
    assert.equal(event.content, 'English template\nEnglish template body');
  });

  it('falls back to Chinese, then to the card order, when there is no English', () => {
    const chinese = cardEvent({ i18n_elements: {
      ja_jp: [{ tag: 'markdown', content: '日本語テンプレート' }],
      zh_cn: [{ tag: 'markdown', content: '中文模板' }],
    } });
    assert.equal(chinese.content, '中文模板');
    const japanese = cardEvent({ i18n_elements: {
      ja_jp: [{ tag: 'markdown', content: '日本語テンプレート' }],
      ko_kr: [{ tag: 'markdown', content: '한국어 템플릿' }],
    } });
    assert.equal(japanese.content, '日本語テンプレート');
  });

  it('skips an empty language and a translated image key', () => {
    const event = cardEvent({
      i18n_elements: { en_us: [], zh_cn: [{ tag: 'markdown', content: '中文模板' }] },
      elements: [{ tag: 'img', i18n_img_key: { en_us: 'img_v3_02ce_0980b834' } }],
    });
    assert.equal(event.content, '中文模板');
  });

  it('keeps the title of a JSON 1.0 card whose header is configured per language', () => {
    const event = cardEvent({
      i18n_header: {
        zh_cn: { title: { tag: 'plain_text', content: '部署失败' } },
        en_us: { title: { tag: 'plain_text', content: 'Deployment failed' } },
      },
      i18n_elements: {
        zh_cn: [{ tag: 'markdown', content: '请重试部署' }],
        en_us: [{ tag: 'markdown', content: 'Please retry the deployment' }],
      },
    });
    assert.equal(event.content, 'Deployment failed\nPlease retry the deployment');
  });

  it('lets a translated title replace the default one instead of reading both', () => {
    const event = cardEvent({
      header: { title: { tag: 'plain_text', content: '部署失败',
        i18n: { zh_cn: '部署失败', en_us: 'Deployment failed' } } },
      elements: [{ tag: 'markdown', content: '请重试部署' }],
    });
    assert.equal(event.content, 'Deployment failed\n请重试部署');
    const chinese = cardEvent({
      header: { title: { tag: 'plain_text', content: '部署失败', i18n: { zh_cn: '部署失败' } } },
      elements: [{ tag: 'markdown', content: '请重试部署' }],
    });
    assert.equal(chinese.content, '部署失败\n请重试部署');
  });

  it('reads a header configured in one language', () => {
    const event = cardEvent({
      i18n_header: { zh_cn: { title: { tag: 'plain_text', content: '部署失败' } } },
      elements: [{ tag: 'markdown', content: '请重试部署' }],
    });
    assert.equal(event.content, '部署失败\n请重试部署');
  });

  it('reads the next language when the one before it holds no text', () => {
    const event = cardEvent({
      i18n_elements: {
        en_us: [{ tag: 'hr' }],
        zh_cn: [{ tag: 'markdown', content: '请重试部署' }],
      },
    });
    assert.equal(event.content, '请重试部署');
  });

  it('reads the field a language map replaced when that map reads nothing', () => {
    const event = cardEvent({
      i18n_elements: { en_us: [], zh_cn: [] },
      elements: [{ tag: 'markdown', content: '请重试部署' }],
    });
    assert.equal(event.content, '请重试部署');
  });

  it('reads one language of a post too, instead of both copies', () => {
    const event = normalizeEvent({
      type: 'im.message.receive_v1',
      message_id: 'om-post-i18n',
      chat_id: 'oc-post',
      chat_type: 'group',
      message_type: 'post',
      content: JSON.stringify({
        zh_cn: { title: '结论', content: [[{ tag: 'text', text: '已经完成' }]] },
        en_us: { title: 'Result', content: [[{ tag: 'text', text: 'Done' }]] },
      }),
      sender_id: 'ou-post',
      timestamp: String(Date.now()),
    });
    assert.equal(event.content, 'Result\nDone');
  });

  function cardEvent(body) {
    return normalizeEvent({
      type: 'im.message.receive_v1',
      message_id: 'om-card-i18n',
      chat_id: 'oc-card',
      chat_type: 'group',
      message_type: 'interactive',
      content: JSON.stringify(body),
      sender_id: 'ou-user',
      timestamp: String(Date.now()),
    });
  }
});

describe('deterministicFilter', () => {
  it('allows supported media and filters unsupported types and explicit deny-list senders', () => {
    const base = {
      type: 'im.message.receive_v1',
      senderType: 'user',
      senderId: 'ou-user',
      chatId: 'oc-chat',
      chatType: 'p2p',
      messageType: 'text',
      content: 'hello',
      createTimeMs: Date.now(),
    };
    assert.equal(deterministicFilter({ ...base, senderType: 'bot' }, config()), null);
    assert.equal(deterministicFilter({ ...base, senderType: 'app' }, config()), null);
    assert.equal(deterministicFilter({ ...base, messageType: 'image', content: '[image image_key=img_v3_abc123]' }, config()), null);
    assert.equal(
      deterministicFilter(base, config({ ignoredSenderIds: new Set(['ou-user']) })),
      'ignored_sender',
    );
  });

  it('considers both visible groups and P2P conversations', () => {
    const base = {
      type: 'im.message.receive_v1',
      senderType: 'user',
      senderId: 'ou-user',
      chatId: 'oc-chat',
      chatType: 'group',
      messageType: 'text',
      content: 'hello',
      createTimeMs: Date.now(),
    };
    assert.equal(deterministicFilter(base, config()), null);
    assert.equal(deterministicFilter({ ...base, chatType: 'p2p' }, config()), null);
  });

  it('delivers video-chat control signals outside the ordinary media allowlist', () => {
    const event = {
      type: 'im.message.receive_v1',
      senderType: 'user',
      senderId: 'ou-user',
      chatId: 'oc-chat',
      chatType: 'p2p',
      messageType: 'video_chat',
      content: '[Video call]',
      createTimeMs: Date.now(),
    };
    assert.equal(deterministicFilter(event, config()), null);
  });

  it('delivers cards outside the ordinary media allowlist', () => {
    const event = {
      type: 'im.message.receive_v1',
      senderType: 'user',
      senderId: 'ou-user',
      chatId: 'oc-chat',
      chatType: 'group',
      messageType: 'interactive',
      content: '[card]',
      createTimeMs: Date.now(),
    };
    assert.equal(deterministicFilter(event, config({
    })), null);
  });
});

describe('a composite interactive content string', () => {
  // The event delivers some cards not as clean JSON but as media references
  // and a client-upgrade note around the card JSON; left verbatim, every
  // language copy in that JSON reaches the journal and the OV session sync.
  const aimeCard = [
    '[image image_key=img_v3_02ad_e19fca1f]',
    '请升级至最新版本客户端，以查看内容',
    JSON.stringify({
      body: { direction: 'vertical', padding: '12px 12px 12px 12px', elements: [{
        tag: 'markdown',
        content: '朋友们好！我是 **Oncall 助手**，期待为大家效力！',
        i18n_content: {
          en_us: 'Hello friends! I am the Oncall assistant!',
          zh_cn: '朋友们好！我是 **Oncall 助手**，期待为大家效力！',
          pt_br: 'Olá amigos! Eu sou o assistente!',
          ja_jp: 'こんにちは！私はアシスタントです！',
        },
        element_id: '_2',
      }] },
      config: { enable_forward_interaction: false, streaming_mode: false },
      schema: '2.0',
    }),
  ].join('\n');

  const cardEvent = (content, messageId) => normalizeEvent({
    schema: '2.0',
    header: { event_id: `evt-${messageId}`, event_type: 'im.message.receive_v1', tenant_key: 'tenant-1' },
    event: {
      sender: { sender_id: { open_id: 'ou-user' }, sender_type: 'user' },
      message: {
        message_id: messageId,
        chat_id: 'oc-chat',
        chat_type: 'group',
        message_type: 'interactive',
        content,
        create_time: '1790000000',
      },
    },
  });

  it('reads the default content once and drops every other language', () => {
    const event = cardEvent(aimeCard, 'om-composite');
    assert.match(event.content, /朋友们好！我是 \*\*Oncall 助手\*\*/);
    assert.doesNotMatch(event.content, /Hello friends|Olá amigos|こんにちは/);
  });

  it('keeps the media reference and drops layout metadata', () => {
    const event = cardEvent(aimeCard, 'om-composite');
    assert.match(event.content, /\[image image_key=img_v3_02ad_e19fca1f\]/);
    assert.doesNotMatch(event.content, /请升级至最新版本客户端/);
    assert.doesNotMatch(event.content, /i18n_content|vertical|12px|2\.0/);
  });

  it('keeps a composite without any embedded object as it was', () => {
    const event = cardEvent('[card] 请升级至最新版本客户端，以查看内容', 'om-composite-nojson');
    assert.equal(event.content, '[card] 请升级至最新版本客户端，以查看内容');
  });

  it('reads a title-prefixed composite through the same rule', () => {
    const content = ['Oncall Notice', '请升级至最新版本客户端，以查看内容', JSON.stringify({
      i18n_elements: { zh_cn: [{ tag: 'div', text: { content: '中文正文' } }], en_us: [{ tag: 'div', text: { content: 'EN body' } }] },
    })].join('\n');
    const event = cardEvent(content, 'om-composite-title');
    assert.match(event.content, /中文正文|EN body/);
    assert.doesNotMatch(event.content, /Oncall Notice|请升级至最新版本客户端|i18n_elements/);
  });

  it('reads the translations of an empty default instead of dropping the card', () => {
    const content = JSON.stringify({
      elements: [{ tag: 'markdown', content: '', i18n_content: { zh_cn: '只有翻译的正文' } }],
    });
    const event = cardEvent(content, 'om-empty-default');
    assert.equal(event.content, '只有翻译的正文');
  });

  it('skips button and template metadata', () => {
    const content = JSON.stringify({
      template: 'blue',
      elements: [
        { tag: 'div', text: { content: '提交表单后无响应' } },
        { tag: 'button', text: { content: '提交' }, type: 'primary', size: 'medium', width: 'default' },
      ],
    });
    const event = cardEvent(content, 'om-button-card');
    assert.equal(event.content, '提交表单后无响应\n提交');
  });

  it('falls back to the card placeholder when the embedded object has no text', () => {
    const content = `请升级\n${JSON.stringify({ config: { streaming_mode: false }, schema: '2.0' })}`;
    const event = cardEvent(content, 'om-composite-notext');
    assert.equal(event.content, '[card]');
  });
});

describe('late Lark delivery', () => {
  const lag = { maxLarkDeliveryLagMs: 600_000 };
  it('keeps a Lark message redelivered hours later out of the reply path', () => {
    const now = Date.now();
    const late = chatEvent({ createTimeMs: now - 7 * 3_600_000 });
    assert.equal(filterEvent(late, config(lag), now), 'late_delivery');
    assert.equal(filterEvent(chatEvent({ createTimeMs: now - 60_000 }), config(lag), now), null);
  });
  it('leaves other connectors, non-message events and the off switch alone', () => {
    const now = Date.now();
    const at = now - 7 * 3_600_000;
    assert.equal(filterEvent(chatEvent({ source: 'slack', createTimeMs: at }), config(lag), now), null);
    assert.equal(filterEvent(mailEvent({ createTimeMs: at }), config(lag), now), null);
    assert.equal(filterEvent(chatEvent({ createTimeMs: at }), config({ maxLarkDeliveryLagMs: 0 }), now), null);
  });
});
