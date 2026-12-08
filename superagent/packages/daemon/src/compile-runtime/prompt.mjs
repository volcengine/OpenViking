// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { cliShellCommand } from '../agent-clis.mjs';

// VikingBot's default when a Compile has no instruction of its own.
export const DEFAULT_COMPILE_INSTRUCTION = "Follow the loaded Skill's instructions to transform the provided source materials "
  + 'into the outputs required by the Skill.';

// What the CLI is told for one Compile task. The Skill goes in as text and
// its attachments as local files (skill/), the way VikingBot hands them to its
// own agent; nothing is installed as a CLI-native skill, since each task can
// carry a different Skill, and the same Skill changes between runs.
export function compilePrompt({ request, skill, attachments, ovBin }) {
  const ov = cliShellCommand(ovBin);
  const plan = request.changes;
  const incremental = plan?.execution?.mode === 'incremental' && plan.diff_dirs.length > 0;
  const sources = request.from.map((uri) => {
    if (!incremental) return `- ${uri}`;
    return plan.diff_dirs.includes(uri) ? `- ${uri} (changed files only, see below)` : `- ${uri} (new source: process all of it)`;
  });
  const lines = [
    '# OpenViking Compile task',
    '',
    'You are running one OpenViking Compile task, non-interactively: nobody will answer questions.',
    'Read the source directories, follow the Skill, and write its outputs into the target directory.',
    '',
    '## Inputs',
    '',
    'Source directories (read only, never write or delete anything in them):',
    ...sources,
    '',
    `Target directory (write every output here, and nowhere else): ${request.to}`,
    `Skill: ${skill.uri}`,
    '',
    'Instruction:',
    request.instruction || DEFAULT_COMPILE_INSTRUCTION,
    '',
  ];
  if (incremental) {
    lines.push(
      '## Incremental run',
      '',
      'The target already holds the outputs of the last successful run. Only these sources changed since then;',
      'update the outputs they feed, and remove or rewrite outputs that cite a deleted source:',
      '',
      '```',
      `${ov} snapshot diff-paths --paths ${plan.diff_dirs.join(',')} --from ${plan.base} --to ${plan.head} -o json`,
      `${ov} snapshot diff <file-uri> --from ${plan.base} --to ${plan.head}`,
      '```',
      '',
      'Leave outputs that no changed source feeds as they are.',
      '',
    );
  } else {
    lines.push(
      '## Full run',
      '',
      'Process every source. Outputs already in the target from an earlier run may be replaced; delete the ones',
      'this run no longer produces.',
      '',
    );
  }
  lines.push(
    '## OpenViking commands',
    '',
    'You reach OpenViking only through this command line; it is already signed in as the user who asked for',
    'the Compile. Do not use any other OpenViking tool, MCP server or plugin.',
    '',
    '```',
    `${ov} ls <dir-uri> -o json            # list a directory`,
    `${ov} tree <dir-uri>                  # whole subtree`,
    `${ov} read <file-uri>                 # read text`,
    `${ov} grep <pattern> --uri <dir-uri>  # search text`,
    `${ov} mkdir <dir-uri>`,
    `${ov} write <file-uri> --from-file <local-file> --mode create   # new file`,
    `${ov} write <file-uri> --from-file <local-file>                 # replace a file`,
    `${ov} rm <file-uri>                   # only inside the target`,
    '```',
    '',
    'Draft files in the current directory first, then write them with --from-file. Run a command with --help',
    'when you need its other options.',
    '',
    '## Skill',
    '',
  );
  if (attachments.length) {
    lines.push('The Skill\'s attachments are copied to these local files (relative to the current directory):', '');
    lines.push(...attachments.map((file) => `- skill/${file}`), '');
  }
  if (skill.skipped.length) {
    lines.push(`Attachments not copied (too large or over the limit), readable with ${ov} read:`, '');
    lines.push(...skill.skipped.map((uri) => `- ${uri}`), '');
  }
  lines.push('SKILL.md:', '', '````markdown', skill.text.trim(), '````', '');
  lines.push(
    '## Finish',
    '',
    'When every output is written, end with a short plain-text summary: which files you created, replaced',
    'and deleted under the target, and anything you could not do.',
  );
  return lines.join('\n');
}
