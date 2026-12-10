import { differenceInCalendarDays } from "date-fns";

type SuggestTask = {
  id: string;
  title: string;
  goalId: string | null;
  kind: string;
  dueAt?: string | null;
  nextDueAt?: string | null;
  rollingDue?: boolean;
  repeatMode: "habit" | "rolling" | "fixed" | null;
  createdAt: string;
  pinnedToday: boolean;
};

type SuggestStream = {
  id: string;
  name: string;
  color: string;
  pressure: number;
  sortOrder: number;
  tasks: SuggestTask[];
};

export type SuggestedTask = SuggestTask & {
  streamName: string;
  streamColor: string;
};

/** Same nudge Pick 3 uses inside a stream: backlog order, then a due date, a goal, and age. */
function scoreTask(task: SuggestTask, position: number, today: Date) {
  let score = -position * 3;
  const due = task.dueAt ?? task.nextDueAt ?? null;
  if (due) {
    const days = differenceInCalendarDays(new Date(due), today);
    if (days <= 0) score += 50;
    else if (days <= 3) score += 20;
  }
  if (task.goalId) score += 5;
  score += Math.min(14, differenceInCalendarDays(today, new Date(task.createdAt))) * 0.5;
  return score;
}

/**
 * One task from each stream that still needs something today, neediest stream first.
 * Tasks already shown as due or overdue are skipped so the suggestion is the next one.
 */
export function suggestForToday(streams: SuggestStream[], excluded: Set<string>, today = new Date()) {
  const ranked = [...streams].sort((a, b) => b.pressure - a.pressure || a.sortOrder - b.sortOrder);
  const out: SuggestedTask[] = [];
  for (const stream of ranked) {
    const best = stream.tasks
      .map((task, position) => ({ task, position }))
      .filter(({ task }) => {
        if (excluded.has(task.id) || task.pinnedToday) return false;
        if (task.kind === "flex") return true;
        return task.repeatMode === "rolling" && Boolean(task.rollingDue);
      })
      .sort((a, b) => scoreTask(b.task, b.position, today) - scoreTask(a.task, a.position, today))[0];
    if (!best) continue;
    out.push({
      ...best.task,
      streamName: stream.name,
      streamColor: stream.color,
    });
  }
  return out;
}
