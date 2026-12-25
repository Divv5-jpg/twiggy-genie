import { clearedSessionCookie } from "@/lib/auth";
import { errorResponse } from "@/lib/errors";

export const runtime = "nodejs";

export async function POST() {
  try {
    return Response.json({ ok: true }, { headers: { "set-cookie": clearedSessionCookie() } });
  } catch (err) {
    return errorResponse(err);
  }
}
