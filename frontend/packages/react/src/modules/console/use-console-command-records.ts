import { useMonitoringBinding } from '../../shared/monitoring/context.js';
import { readData, tagData } from '../../shared/monitoring/data.js';
import type { Locale } from '../../shared/locale.js';
import { formatConsoleTaskResult } from './task-records.js';
import type { ConsoleResult } from './types.js';

export function useConsoleCommandRecords(
  records: ConsoleResult['records'],
  locale: Locale,
) {
  const commandRecords = records.map((record) =>
    formatConsoleTaskResult(record, locale),
  );
  const monitoring = useMonitoringBinding();
  tagData(monitoring, commandRecords, readData(monitoring, [records]));
  return commandRecords;
}
