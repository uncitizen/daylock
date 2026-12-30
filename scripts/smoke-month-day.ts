import assert from "node:assert/strict";
import { addDays, format, subDays } from "date-fns";
import { prisma } from "../server/db/client";
import { ensurePersonalWorkspace } from "../server/domain/workspaces";
import { completeOccurrence, createTask, skipOccurrence, updateTask } from "../server/domain/tasks";
import { getMyDay, setRollingTaskOnMyDay } from "../server/domain/my-day";
import {
  expireSoftPastOccurrences,
  markMissedHardOccurrences,
  materializeOccurrencesForTask,
  recurrenceToday,
} from "../server/domain/recurrence";
import { advanceMonthDay, monthDaySlot, nextMonthDay } from "../src/lib/month-day";

const d = (s: string) => new Date(`${s}T00:00:00`);
const key = (x: Date | null | undefined) => (x ? format(x, "yyyy-MM-dd") : null);

async function main() {
  assert.equal(key(nextMonthDay(25, d("2026-12-30"))), "2027-01-25");
  assert.equal(key(nextMonthDay(25, d("2027-01-25"))), "2027-01-25");
  assert.equal(key(nextMonthDay(31, d("2027-02-01"))), "2027-02-28");
  assert.equal(key(advanceMonthDay(25, 1, d("2027-01-25"), d("2027-01-28"))), "2027-02-25");
  assert.equal(key(advanceMonthDay(31, 1, d("2027-02-28"), d("2027-02-28"))), "2027-03-31");
  assert.equal(key(advanceMonthDay(25, 3, d("2027-01-25"), d("2027-05-01"))), "2027-07-25");

  const user = await prisma.user.upsert({
    where: { email: "month-day-smoke@localhost" },
    create: { email: "month-day-smoke@localhost", name: "MonthDaySmoke" },
    update: {},
  });
  const wsId = await ensurePersonalWorkspace(user.id, user.name);
  const inbox = await prisma.list.findFirstOrThrow({ where: { workspaceId: wsId, isInbox: true } });
  await prisma.task.deleteMany({ where: { listId: inbox.id } });

  const today = recurrenceToday();
  const ruleOf = (taskId: string) => prisma.recurrenceRule.findUniqueOrThrow({ where: { taskId } });
  const onMyDay = async (taskId: string) =>
    (await getMyDay(user.id, today)).timeline.find((t) => t.type === "occurrence" && t.taskId === taskId);
  const monthly = (byMonthDay: number) => ({
    mode: "fixed" as const,
    frequency: "monthly" as const,
    interval: 1,
    byMonthDay,
    skippable: true,
    alarmPolicy: "none" as const,
  });

  // Converting a picked-up rolling task to a later day takes it off My Day.
  const later = addDays(today, 3).getDate() > 28 ? 1 : addDays(today, 3).getDate();
  const bill = await createTask({
    listId: inbox.id,
    title: "Pay bill",
    recurrence: { ...monthly(1), mode: "rolling", byMonthDay: null },
  });
  await setRollingTaskOnMyDay(user.id, bill.id, today, true);
  assert.ok(await onMyDay(bill.id));
  await updateTask(bill.id, { recurrence: monthly(later) });
  assert.equal(key((await ruleOf(bill.id)).nextDueAt), key(nextMonthDay(later, today)));
  assert.equal(await onMyDay(bill.id), undefined);

  // Due today: lands on My Day by itself; done moves one month ahead, once.
  const dueToday = await createTask({ listId: inbox.id, title: "Due today", recurrence: monthly(today.getDate()) });
  const chip = await onMyDay(dueToday.id);
  assert.ok(chip && chip.type === "occurrence");
  assert.equal(chip.byMonthDay, today.getDate());
  await completeOccurrence(chip.id);
  await completeOccurrence(chip.id);
  assert.equal(key((await ruleOf(dueToday.id)).nextDueAt), key(monthDaySlot(today, today.getDate(), 1)));
  assert.equal(await onMyDay(dueToday.id), undefined);

  // Left undone: carries over as overdue through the nightly job and unrelated edits.
  const past = subDays(today, 5);
  for (const skippable of [true, false]) {
    const rec = { ...monthly(past.getDate()), skippable };
    const late = await createTask({ listId: inbox.id, title: "Late", recurrence: rec });
    await prisma.recurrenceRule.update({ where: { taskId: late.id }, data: { nextDueAt: past } });
    const occ = await prisma.taskOccurrence.create({
      data: { taskId: late.id, date: past, skippableSnapshot: skippable },
    });
    await expireSoftPastOccurrences();
    await markMissedHardOccurrences();
    const carried = await onMyDay(late.id);
    assert.ok(carried && carried.type === "occurrence");
    assert.equal(carried.id, occ.id);
    assert.equal(key(carried.dueSince), key(past));

    await updateTask(late.id, { recurrence: { ...rec, windowStart: "09:00", windowEnd: "09:30" } });
    assert.equal(key((await ruleOf(late.id)).nextDueAt), key(past));

    const open = await materializeOccurrencesForTask(late.id);
    assert.ok(open);
    if (skippable) await skipOccurrence(open.id, { action: "skip" });
    else await completeOccurrence(open.id);
    assert.equal(key((await ruleOf(late.id)).nextDueAt), key(monthDaySlot(past, past.getDate(), 1)));
  }

  // Switching back to rolling clears the day.
  await updateTask(bill.id, { recurrence: { ...monthly(later), mode: "rolling" } });
  assert.equal((await ruleOf(bill.id)).byMonthDay, null);

  await prisma.task.deleteMany({ where: { listId: inbox.id } });
  console.log("month-day smoke ok");
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
