import { requireUser, readJson } from "@/lib/api";
import { updateUserProfile } from "@/lib/auth";
import { errorResponse } from "@/lib/errors";

export const runtime = "nodejs";

export async function GET(req: Request) {
  try {
    const user = await requireUser(req);
    return Response.json({ user });
  } catch (err) {
    return errorResponse(err);
  }
}

export async function PATCH(req: Request) {
  try {
    const user = await requireUser(req);
    const body = await readJson(req);
    const updated = await updateUserProfile(user.id, {
      name: typeof body.name === "string" ? body.name : body.name === null ? null : undefined,
      diet: typeof body.diet === "string" ? body.diet : undefined,
      allergens: Array.isArray(body.allergens) ? (body.allergens as string[]) : undefined,
      city: typeof body.city === "string" ? body.city : undefined,
      address: typeof body.address === "string" ? body.address : undefined,
      budget: typeof body.budget === "number" ? body.budget : undefined,
    });
    return Response.json({ user: updated });
  } catch (err) {
    return errorResponse(err);
  }
}
