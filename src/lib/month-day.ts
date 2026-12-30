import { format, getDaysInMonth, parseISO, startOfDay } from "date-fns";

/** Fixed monthly repeats pinned to a chosen day of the month (e.g. bills on the 25th). */
export function isMonthDayRule(
  rule: { mode?: string | null; frequency: string; byMonthDay?: number | null } | null | undefined,
): boolean {
  return Boolean(rule && rule.mode === "fixed" && rule.frequency === "monthly" && rule.byMonthDay);
}

/** The given day in `base`'s month (shifted by `months`), clamped to that month's last day. */
export function monthDaySlot(base: Date, day: number, months = 0): Date {
  const first = new Date(base.getFullYear(), base.getMonth() + months, 1);
  first.setDate(Math.min(day, getDaysInMonth(first)));
  return first;
}

/** First slot on or after `from`. */
export function nextMonthDay(day: number, from: Date): Date {
  const start = startOfDay(from);
  const slot = monthDaySlot(start, day);
  return slot < start ? monthDaySlot(start, day, 1) : slot;
}

/**
 * Slot that follows `anchor`, keeping the `interval`-month phase.
 * Slots on or before `today` are passed over, so the result is always upcoming.
 */
export function advanceMonthDay(day: number, interval: number, anchor: Date, today: Date): Date {
  const step = Math.max(1, interval);
  const limit = startOfDay(today);
  let months = step;
  let slot = monthDaySlot(anchor, day, months);
  while (slot <= limit) {
    months += step;
    slot = monthDaySlot(anchor, day, months);
  }
  return slot;
}

/** 1 → "1st", 25 → "25th". */
export function ordinalDay(day: number): string {
  return format(new Date(2024, 0, day), "do");
}

export function monthDayLabel(day: number, interval = 1): string {
  return interval > 1
    ? `Every ${interval} months on the ${ordinalDay(day)}`
    : `Monthly on the ${ordinalDay(day)}`;
}

/** Stored due dates are calendar dates at UTC midnight; read them without a timezone shift. */
export function storedDate(iso: string): Date {
  return parseISO(iso.slice(0, 10));
}

export const MONTH_DAYS = Array.from({ length: 31 }, (_, i) => i + 1);
