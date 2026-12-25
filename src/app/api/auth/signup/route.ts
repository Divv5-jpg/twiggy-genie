import { createSessionToken, createUser, hashPassword, sessionCookie } from "@/lib/auth";
import { AppError, errorResponse } from "@/lib/errors";
import { readJson } from "@/lib/api";

export const runtime = "nodejs";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export async function POST(req: Request) {
  try {
    const body = await readJson(req);
    const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
    const password = typeof body.password === "string" ? body.password : "";
    if (!EMAIL_RE.test(email)) throw new AppError("VALIDATION_ERROR", "Enter a valid email address.");
    if (password.length < 8) throw new AppError("VALIDATION_ERROR", "Password must be at least 8 characters.");

    const existing = await import("@/lib/auth").then((m) => m.findUserByEmail(email));
    if (existing) throw new AppError("VALIDATION_ERROR", "An account with this email already exists.", undefined, 409);

    const user = await createUser({
      email,
      passwordHash: await hashPassword(password),
      name: typeof body.name === "string" ? body.name : null,
      diet: typeof body.diet === "string" ? body.diet : undefined,
      allergens: Array.isArray(body.allergens) ? (body.allergens as string[]) : undefined,
      city: typeof body.city === "string" ? body.city : undefined,
      address: typeof body.address === "string" ? body.address : undefined,
      budget: typeof body.budget === "number" ? body.budget : undefined,
    });
    const token = await createSessionToken(user.id);
    return Response.json(
      { user, mcpToken: user.mcpToken },
      { status: 201, headers: { "set-cookie": sessionCookie(token) } },
    );
  } catch (err) {
    return errorResponse(err);
  }
}
