import { getRequestUser, type User } from "./auth";
import { AppError } from "./errors";

export async function requireUser(req: Request): Promise<User> {
  const user = await getRequestUser(req);
  if (!user) {
    throw new AppError("UNAUTHENTICATED", "Sign in or pass Authorization: Bearer <token>.");
  }
  return user;
}

export async function readJson(req: Request): Promise<Record<string, unknown>> {
  try {
    const body = await req.json();
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new AppError("VALIDATION_ERROR", "Request body must be a JSON object.");
    }
    return body as Record<string, unknown>;
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new AppError("VALIDATION_ERROR", "Request body must be valid JSON.");
  }
}

export function numParam(v: string | null): number | undefined {
  if (v === null || v === "") return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

export function boolParam(v: string | null): boolean | undefined {
  if (v === null || v === "") return undefined;
  return v === "true" || v === "1";
}
