import { formatInTimeZone } from "date-fns-tz";

export function calendarKey(date: Date, timeZone: string) {
  return formatInTimeZone(date, timeZone, "yyyy-MM-dd");
}

/**
 * Day a due instant belongs to. A date-only value stored at UTC midnight keeps
 * that UTC date when it is the user's today, so "today" is not read as yesterday evening.
 */
export function dueDayKey(date: Date, timeZone: string, todayKey: string) {
  const zoned = calendarKey(date, timeZone);
  if (zoned === todayKey) return zoned;
  const utcMidnight =
    date.getUTCHours() === 0 &&
    date.getUTCMinutes() === 0 &&
    date.getUTCSeconds() === 0 &&
    date.getUTCMilliseconds() === 0;
  if (utcMidnight && calendarKey(date, "UTC") === todayKey) return todayKey;
  return zoned;
}

/** 0 due today, 1 overdue, 2 later or undated. */
export function dueBucket(date: Date | null, timeZone: string, todayKey: string) {
  if (!date) return 2;
  const key = dueDayKey(date, timeZone, todayKey);
  if (key === todayKey) return 0;
  if (key < todayKey) return 1;
  return 2;
}

/** Due today first, then overdue with the most recent due date first. */
export function compareDue(
  aAt: Date | null,
  bAt: Date | null,
  timeZone: string,
  todayKey: string,
) {
  const ba = dueBucket(aAt, timeZone, todayKey);
  const bb = dueBucket(bAt, timeZone, todayKey);
  if (ba !== bb) return ba - bb;
  const da = aAt?.getTime() ?? 0;
  const db = bAt?.getTime() ?? 0;
  if (ba === 1) return db - da;
  if (ba === 0) return da - db;
  return 0;
}
