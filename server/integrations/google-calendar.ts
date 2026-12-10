import { google, calendar_v3 } from "googleapis";
import { fromZonedTime } from "date-fns-tz";
import { prisma } from "../db/client";

function oauthClient() {
  return new google.auth.OAuth2(
    process.env.AUTH_GOOGLE_ID,
    process.env.AUTH_GOOGLE_SECRET,
    `${process.env.AUTH_URL ?? "http://localhost:3000"}/api/auth/callback/google`,
  );
}

export async function upsertGoogleCalendarTokens(
  userId: string,
  tokens: {
    access_token?: string | null;
    refresh_token?: string | null;
    expiry_date?: number | null;
    scope?: string | null;
  },
) {
  if (!tokens.access_token) return;
  await prisma.googleCalendarToken.upsert({
    where: { userId },
    create: {
      userId,
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token ?? null,
      expiresAt: tokens.expiry_date ? new Date(tokens.expiry_date) : null,
      scope: tokens.scope ?? null,
    },
    update: {
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token ?? undefined,
      expiresAt: tokens.expiry_date ? new Date(tokens.expiry_date) : null,
      scope: tokens.scope ?? undefined,
    },
  });
}

function isValidTimeZone(timeZone: string) {
  try {
    Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
}

async function loadCalendarCredentials(userId: string) {
  const stored = await prisma.googleCalendarToken.findUnique({ where: { userId } });
  if (stored?.accessToken && stored.refreshToken) return stored;

  // Auth.js keeps the Google refresh token on Account. The calendar row can
  // miss it, and then an expired access token can never be renewed.
  const account = await prisma.account.findFirst({
    where: { userId, provider: "google" },
    select: {
      access_token: true,
      refresh_token: true,
      expires_at: true,
      scope: true,
    },
  });
  if (!account?.access_token && !stored?.accessToken) return stored;
  if (!account?.access_token) return stored;

  await upsertGoogleCalendarTokens(userId, {
    access_token: account.access_token,
    refresh_token: account.refresh_token ?? stored?.refreshToken,
    expiry_date: account.expires_at ? account.expires_at * 1000 : stored?.expiresAt?.getTime(),
    scope: account.scope ?? stored?.scope,
  });
  return prisma.googleCalendarToken.findUnique({ where: { userId } });
}

async function getAuthedCalendar(userId: string) {
  const stored = await loadCalendarCredentials(userId);
  if (!stored?.accessToken) return null;

  const client = oauthClient();
  client.setCredentials({
    access_token: stored.accessToken,
    refresh_token: stored.refreshToken,
    expiry_date: stored.expiresAt?.getTime(),
  });

  client.on("tokens", async (tokens) => {
    await upsertGoogleCalendarTokens(userId, tokens);
  });

  return google.calendar({ version: "v3", auth: client });
}

async function userTimezone(userId: string) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { timezone: true },
  });
  return user?.timezone ?? "America/New_York";
}

/** Parse Google all-day date (YYYY-MM-DD) as midnight in the user's timezone. */
function allDayInstant(dateStr: string, timeZone: string) {
  return fromZonedTime(`${dateStr}T00:00:00.000`, timeZone);
}

async function listEventsInWindow(
  calendar: calendar_v3.Calendar,
  calendarId: string,
  timeMin: Date,
  timeMax: Date,
) {
  const events: calendar_v3.Schema$Event[] = [];
  let pageToken: string | undefined;
  do {
    const res = await calendar.events.list({
      calendarId,
      timeMin: timeMin.toISOString(),
      timeMax: timeMax.toISOString(),
      singleEvents: true,
      orderBy: "startTime",
      maxResults: 250,
      pageToken,
    });
    for (const ev of res.data.items ?? []) {
      if (ev.id && ev.start && ev.end) events.push(ev);
    }
    pageToken = res.data.nextPageToken ?? undefined;
  } while (pageToken);
  return events;
}

export async function syncGoogleCalendar(
  userId: string,
  daysAhead = 14,
  timeZone?: string | null,
) {
  const calendar = await getAuthedCalendar(userId);
  if (!calendar) {
    return { synced: 0, error: "NO_TOKEN" as const };
  }
  const gcal = calendar;

  let userTz = await userTimezone(userId);
  if (timeZone && isValidTimeZone(timeZone) && timeZone !== userTz) {
    userTz = timeZone;
    await prisma.user.update({ where: { id: userId }, data: { timezone: timeZone } });
  }

  // Sync window in the user's local day, not the server's UTC midnight.
  const todayKey = new Intl.DateTimeFormat("en-US", {
    timeZone: userTz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  })
    .formatToParts(new Date())
    .reduce<Record<string, string>>((acc, part) => {
      if (part.type !== "literal") acc[part.type] = part.value;
      return acc;
    }, {});
  const todayDate = `${todayKey.year}-${todayKey.month}-${todayKey.day}`;
  const timeMin = allDayInstant(todayDate, userTz);
  const [y, m, d] = todayDate.split("-").map(Number);
  const endKey = new Date(Date.UTC(y, m - 1, d + daysAhead)).toISOString().slice(0, 10);
  const timeMax = allDayInstant(endKey, userTz);

  // Get all calendars the user has access to, including ones hidden in the
  // Google Calendar sidebar. `primary` is always fetched too — calendarList
  // sometimes omits it or returns it under an email id that comes back empty.
  let calendars;
  try {
    const calendarList = await gcal.calendarList.list({
      showHidden: true,
      maxResults: 250,
    });
    calendars = calendarList.data.items ?? [];
    console.log(`[syncGoogleCalendar] Found ${calendars.length} calendars`);
  } catch (err: unknown) {
    const e = err as { code?: number; message?: string; response?: { status?: number } };
    const status = e.code ?? e.response?.status;
    const message = e.message ?? "";
    if (status === 401 || message.includes("invalid_grant") || message.includes("Invalid Credentials")) {
      console.error("[syncGoogleCalendar] Calendar token needs re-auth");
      return { synced: 0, error: "NEED_REAUTH" as const };
    }
    if (status === 403 || message.includes("insufficient authentication scopes")) {
      console.error("[syncGoogleCalendar] Insufficient scope - user needs to re-authenticate");
      return { synced: 0, error: "INSUFFICIENT_SCOPE" as const };
    }
    throw err;
  }
  
  let synced = 0;
  let fetchFailed = false;
  const allEvents: calendar_v3.Schema$Event[] = [];
  const seenEventIds = new Set<string>();

  async function collect(calendarId: string, label: string) {
    try {
      const events = await listEventsInWindow(gcal, calendarId, timeMin, timeMax);
      console.log(`[syncGoogleCalendar] Found ${events.length} events in ${label}`);
      for (const ev of events) {
        if (!ev.id || seenEventIds.has(ev.id)) continue;
        seenEventIds.add(ev.id);
        allEvents.push(ev);
      }
    } catch (err) {
      fetchFailed = true;
      console.error(`[syncGoogleCalendar] Failed to fetch events from calendar ${calendarId}:`, err);
    }
  }

  await collect("primary", "primary");

  // Fetch events from all calendars
  for (const cal of calendars) {
    if (!cal.id || cal.primary) continue;
    
    // Skip calendars that have limited access
    if (cal.accessRole === "freeBusyReader") {
      console.log(`[syncGoogleCalendar] Skipping calendar ${cal.summary} (accessRole=${cal.accessRole})`);
      continue;
    }

    // Skip Google public holiday calendars (e.g. Holidays in Ukraine).
    // Their events clutter My Day and aren't actionable.
    if (cal.id.includes("holiday@group.v.calendar.google.com")) {
      console.log(`[syncGoogleCalendar] Skipping holiday calendar ${cal.summary} (${cal.id})`);
      continue;
    }
    
    // Note: We don't skip based on cal.selected because some calendars (like Family)
    // might have selected=undefined or false but still contain events we want to sync

    console.log(`[syncGoogleCalendar] Fetching events from calendar: ${cal.summary} (${cal.id})`);
    await collect(cal.id, cal.summary ?? cal.id);
  }
  
  console.log(`[syncGoogleCalendar] Total events collected: ${allEvents.length}`);

  const seenIds: string[] = [];

  // Store all events
  for (const ev of allEvents) {
    if (!ev.id || !ev.start || !ev.end) continue;
    const allDay = Boolean(ev.start.date && !ev.start.dateTime);
    // Timed events: Google already sends RFC3339 with offset.
    // All-day events: date-only strings mean that calendar date in the user's
    // timezone. Google's end.date is exclusive (next day). Parsing as UTC
    // midnight made holidays show as "7:00 PM – 6:59 PM" in US Eastern.
    const start = ev.start.dateTime
      ? new Date(ev.start.dateTime)
      : allDayInstant(ev.start.date!, userTz);
    const end = ev.end.dateTime
      ? new Date(ev.end.dateTime)
      : allDayInstant(ev.end.date!, userTz);

    seenIds.push(ev.id);
    await prisma.calendarEventCache.upsert({
      where: { userId_googleEventId: { userId, googleEventId: ev.id } },
      create: {
        userId,
        googleEventId: ev.id,
        title: ev.summary ?? "(No title)",
        location: ev.location ?? null,
        description: ev.description ?? null,
        start,
        end,
        allDay,
        moveable: false,
        syncedAt: new Date(),
      },
      update: {
        title: ev.summary ?? "(No title)",
        location: ev.location ?? null,
        description: ev.description ?? null,
        start,
        end,
        allDay,
        syncedAt: new Date(),
        // preserve attentionMode override
      },
    });
    synced++;
  }

  // Drop cache rows Google no longer returns in this window (deleted / moved).
  // Half-open overlap: start < timeMax && end > timeMin (all-day end is exclusive).
  // A failed calendar list is incomplete — deleting the rest would wipe today's
  // events that we simply didn't fetch.
  // An empty result is how a bad token or an empty first page used to erase
  // the cached day. Only drop rows when Google actually returned events.
  if (fetchFailed || seenIds.length === 0) {
    console.log(
      `[syncGoogleCalendar] Skipping stale deletion (fetchFailed=${fetchFailed}, seen=${seenIds.length})`,
    );
  } else {
    const staleWhere = {
      userId,
      start: { lt: timeMax },
      end: { gt: timeMin },
      ...(seenIds.length > 0 ? { googleEventId: { notIn: seenIds } } : {}),
    };
    const removed = await prisma.calendarEventCache.deleteMany({ where: staleWhere });
    if (removed.count > 0) {
      console.log(`[syncGoogleCalendar] Removed ${removed.count} stale cached events`);
    }
  }

  return { synced, error: null };
}

export async function listCalendarEvents(userId: string, from: Date, to: Date) {
  return prisma.calendarEventCache.findMany({
    where: {
      userId,
      start: { lte: to },
      // Google all-day end is exclusive (next midnight); don't use >= or
      // yesterday's all-day holidays leak onto today.
      end: { gt: from },
    },
    orderBy: { start: "asc" },
  });
}

export async function updateEventAttentionMode(
  userId: string,
  eventId: string,
  attentionMode: "full" | "partial" | "idle",
) {
  return prisma.calendarEventCache.updateMany({
    where: { id: eventId, userId },
    data: { attentionMode },
  });
}

export async function hasCalendarConnection(userId: string) {
  const token = await prisma.googleCalendarToken.findUnique({
    where: { userId },
    select: { id: true, scope: true },
  });
  if (!token) return { connected: false as const, canWrite: false as const };
  const scope = token.scope ?? "";
  const canWrite =
    scope.includes("auth/calendar.events") ||
    (scope.includes("auth/calendar") && !scope.includes("calendar.readonly"));
  return { connected: true as const, canWrite };
}

export async function createGoogleCalendarEvent(
  userId: string,
  input: {
    title: string;
    description?: string | null;
    start: Date;
    end: Date;
    allDay?: boolean;
    /** YYYY-MM-DD when allDay */
    date?: string;
  },
) {
  const calendar = await getAuthedCalendar(userId);
  if (!calendar) {
    return { error: "NO_TOKEN" as const, event: null };
  }

  try {
    let requestBody: {
      summary: string;
      description: string;
      start: { date?: string; dateTime?: string };
      end: { date?: string; dateTime?: string };
    };

    if (input.allDay && input.date) {
      const [y, m, d] = input.date.split("-").map(Number);
      const next = new Date(y, m - 1, d + 1);
      const endDate = `${next.getFullYear()}-${String(next.getMonth() + 1).padStart(2, "0")}-${String(next.getDate()).padStart(2, "0")}`;
      requestBody = {
        summary: input.title,
        description: input.description
          ? `${input.description}\n\n(Scheduled from Daylock)`
          : "Scheduled from Daylock",
        start: { date: input.date },
        end: { date: endDate },
      };
    } else {
      requestBody = {
        summary: input.title,
        description: input.description
          ? `${input.description}\n\n(Scheduled from Daylock)`
          : "Scheduled from Daylock",
        start: { dateTime: input.start.toISOString() },
        end: { dateTime: input.end.toISOString() },
      };
    }

    const res = await calendar.events.insert({
      calendarId: "primary",
      requestBody,
    });

    const ev = res.data;
    if (!ev.id || !ev.start || !ev.end) {
      return { error: "CREATE_FAILED" as const, event: null };
    }

    const tz = await userTimezone(userId);
    const allDay = Boolean(ev.start.date && !ev.start.dateTime);
    const start = ev.start.dateTime
      ? new Date(ev.start.dateTime)
      : allDayInstant(ev.start.date ?? input.date!, tz);
    const end = ev.end.dateTime
      ? new Date(ev.end.dateTime)
      : allDayInstant(ev.end.date ?? input.date!, tz);

    const cached = await prisma.calendarEventCache.upsert({
      where: { userId_googleEventId: { userId, googleEventId: ev.id } },
      create: {
        userId,
        googleEventId: ev.id,
        title: ev.summary ?? input.title,
        location: ev.location ?? null,
        description: ev.description ?? null,
        start,
        end,
        allDay,
        moveable: false,
        attentionMode: "full",
        syncedAt: new Date(),
      },
      update: {
        title: ev.summary ?? input.title,
        start,
        end,
        allDay,
        syncedAt: new Date(),
      },
    });

    return { error: null, event: cached, googleEventId: ev.id };
  } catch (err) {
    console.error("createGoogleCalendarEvent failed", err);
    return { error: "CREATE_FAILED" as const, event: null };
  }
}
