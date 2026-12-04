import { getBuiltInLabels } from './built-in-labels.js';
import { OvClientError } from '../../../client/errors.js';
import { type Locale } from '../../../shared/locale.js';

/** Only library-generated messages are translated; backend content stays intact. */
export function localizeBotError(error: Error | undefined) {
  const text = getBuiltInLabels();
  if (!(error instanceof OvClientError) || !(error.code in text)) return error;
  return new OvClientError({
    code: error.code,
    message: text[error.code as keyof typeof text],
    cause: error,
  });
}

export const asBotError = (value: unknown) =>
  value instanceof Error ? value : new Error(String(value));
