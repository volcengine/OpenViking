import type { CommandConsoleCommandDefinition } from '../../components/command-console/index.js';
import { ConsoleCommandError } from './command-messages.js';
import { parseArguments, type Argument } from './command-parser.js';
import { tokenizeArguments } from './command-tokenizer.js';

export function resolveCommandUriArguments(
  text: string,
  positional: readonly Argument[] = [],
  flags: readonly Argument[] = [],
): ReturnType<
  NonNullable<CommandConsoleCommandDefinition['resolveUriArguments']>
> {
  const ranges: { start: number; end: number; uri: string }[] = [];
  try {
    parseArguments(
      tokenizeArguments(text, true),
      positional,
      flags,
      (argument, value, token, offset) => {
        const isList =
          argument.kind === 'uri-list' || argument.kind === 'uri-or-list';
        if (!isList && argument.kind !== 'uri' && argument.name !== 'uri')
          return;

        // Quotes and escapes may separate the items of a URI list.
        const sourceIndex = (index: number) =>
          token.positions?.[index] ?? token.start + index;
        for (const part of isList ? value.split(',') : [value]) {
          const uri = part.trim();
          if (uri.startsWith('viking://')) {
            const start = offset + part.length - part.trimStart().length;
            ranges.push({
              start: sourceIndex(start),
              end: sourceIndex(start + uri.length - 1) + 1,
              uri,
            });
          }
          offset += part.length + 1;
        }
      },
    );
  } catch (error) {
    // Drafts may be incomplete or invalid. Keep ranges for arguments already recognized.
    if (!(error instanceof ConsoleCommandError)) throw error;
  }
  return ranges;
}
