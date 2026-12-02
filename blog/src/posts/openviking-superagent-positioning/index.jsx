import React from 'react';
import { Article, Lead, P, H2, Ul, Li } from '../../blog-components';
import { Chat, ChatStyles } from '../openviking-superagent-group-bot/chat.jsx';
import { BODY, META, HANDOFF } from './copy.js';
import { inline } from './inline.jsx';
import {
  ArchitectureMap, RuntimeFigure, PropertyMatrix, LossyFigure, EmailFlow, InboxToggle, RouterDiagram, Closing, FigureStyles,
} from './figures.jsx';

const SLUG = 'openviking-superagent-positioning';
const LLM_PATH = `/post/${SLUG}/llm.txt`;
const COVER = `/assets/covers/${SLUG}.webp`;
const CARD_COVER = `/assets/covers/${SLUG}-card.webp`;

const WIDGETS = {
  arch: () => <ArchitectureMap />,
  runtime: () => <RuntimeFigure />,
  matrix: () => <PropertyMatrix />,
  lossy: () => <LossyFigure />,
  email: () => <EmailFlow />,
  inbox: () => <InboxToggle />,
  router: () => <RouterDiagram />,
  handoff: () => <Chat chat={HANDOFF} />,
  closing: () => <Closing />,
};

function Block({ b }) {
  if (b.lead) return <Lead>{inline(b.lead)}</Lead>;
  if (b.h2) return <H2 id={b.id}>{b.h2}</H2>;
  if (b.p) return <P>{inline(b.p)}</P>;
  if (b.ul) return <Ul>{b.ul.map((t) => <Li key={t}>{inline(t)}</Li>)}</Ul>;
  if (b.widget) return WIDGETS[b.widget]();
  return null;
}

function PositioningPost({ lang }) {
  const blocks = BODY[lang] ?? BODY.en;
  return (
    <Article>
      <ChatStyles />
      <FigureStyles />
      {blocks.map((b, i) => <Block key={i} b={b} />)}
    </Article>
  );
}

export default {
  id: SLUG,
  Component: PositioningPost,
  meta: {
    title: META.title,
    description: META.description,
    cover: COVER,
    cardCover: CARD_COVER,
    publishedAt: '2026-12-02',
    readingTime: { en: 6, zh: 5 },
    category: { zh: '设计', en: 'Design' },
    tags: ['openviking', 'superagent', 'agents', 'context'],
    languages: ['en', 'zh'],
    llmPath: LLM_PATH,
    authors: [{ name: 'Zhiheng Liu', github: 'ZaynJarvis', role: { en: 'Engineer', zh: '工程师' } }],
  },
};
