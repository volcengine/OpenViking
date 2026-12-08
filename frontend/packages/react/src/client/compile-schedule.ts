/** Apply the default only when a weekly compile schedule has no weekday. */
export function resolveCompileScheduleWeekday<T extends number>(
  weekday: T | null | undefined,
): T | 1 {
  return weekday ?? 1;
}
