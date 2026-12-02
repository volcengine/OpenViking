import { card } from './console-hitl.mjs';

const { readGroup } = await import(
  `${process.env.OV_UI_TEST_HOOKS}/console-hitl-protocol.js`
);

export const source = 'viking://resources/source';
export const target = 'viking://resources/output';
export const skill = 'viking://system/skills/wiki/SKILL.md';
export const blocked = [
  'viking://system',
  'viking://system/private',
  'viking://SYSTEM/private/',
  'viking://%73ystem/private',
  'viking://%73%79%73%74%65%6d/private',
  'viking://%53%59%53%54%45%4D/private',
];
export const group = (sourceUris = [source], destination = target) =>
  readGroup(
    {
      schema_version: '1.0',
      cards: [
        card('compile_source', 'Sources', { suggested_values: sourceUris }),
        card('compile_target', 'Target', { suggested_value: destination }),
        card('compile_skill', 'Skill', {
          candidates: [{ uri: skill, label: 'Wiki' }],
        }),
      ],
    },
    'call',
  );
