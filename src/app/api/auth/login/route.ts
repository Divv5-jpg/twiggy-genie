import { createSessionToken, findUserByEmail, issueMcpToken, mapUser, sessionCookie, verifyPassword } from "@/lib/auth";
import { AppError, errorResponse } from "@/lib/errors";
import { readJson } from "@/lib/api";

export const runtime = "nodejs";

export async function POST(req: Request) {
  try {
    const body = await readJson(req);
    const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
    const password = typeof body.password === "string" ? body.password : "";
    const row = email ? await findUserByEmail(email) : null;
    if (!row || !(await verifyPassword(password, row.password_hash))) {
      throw new AppError("UNAUTHENTICATED", "Incorrect email or password.");
    }
    const user = mapUser(row);
    const sessionToken = await createSessionToken(user.id);
    const mcpToken = await issueMcpToken(user.id);
    return Response.json({ user, mcpToken }, { headers: { "set-cookie": sessionCookie(sessionToken) } });
  } catch (err) {
    return errorResponse(err);
  }
}
