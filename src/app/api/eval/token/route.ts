import { randomBytes, randomUUID } from "node:crypto";
import { createUser, hashPassword } from "@/lib/auth";
import { AppError, errorResponse } from "@/lib/errors";
import { readJson } from "@/lib/api";

export const runtime = "nodejs";

/**
 * Contract endpoint for automated evaluation.
 * POST /api/eval/token { diet, allergens, city, budget } -> { token }
 * Creates a fresh isolated user with that profile; the token is the MCP bearer token.
 */
export async function POST(req: Request) {
  try {
    const body = await readJson(req);
    const diet = typeof body.diet === "string" ? body.diet : "nonveg";
    const allergens = Array.isArray(body.allergens) ? (body.allergens as unknown[]).filter((a): a is string => typeof a === "string") : [];
    const city = typeof body.city === "string" ? body.city : "Bengaluru";
    const budget = typeof body.budget === "number" ? body.budget : 500;
    if (!["veg", "jain", "eggetarian", "nonveg"].includes(diet.toLowerCase())) {
      throw new AppError("VALIDATION_ERROR", "diet must be one of veg, jain, eggetarian, nonveg.");
    }

    const user = await createUser({
      email: `eval+${randomUUID()}@eval.twiggy.local`,
      passwordHash: await hashPassword(randomBytes(18).toString("hex")),
      name: "Eval User",
      diet,
      allergens,
      city,
      budget,
    });
    return Response.json(
      {
        token: user.mcpToken,
        userId: user.id,
        profile: { diet: user.diet, allergens: user.allergens, city: user.city, budget: user.budget },
      },
      { status: 201 },
    );
  } catch (err) {
    return errorResponse(err);
  }
}
