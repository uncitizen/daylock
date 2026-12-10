import { requireUser, jsonOk } from "@/lib/api";
import { syncGoogleCalendar } from "@server/integrations/google-calendar";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  const authResult = await requireUser();
  if ("error" in authResult) return authResult.error;

  const body = await req.json().catch(() => ({}));
  const timeZone = typeof body?.timeZone === "string" ? body.timeZone : null;
  const result = await syncGoogleCalendar(authResult.userId, 14, timeZone);
  return jsonOk(result);
}
