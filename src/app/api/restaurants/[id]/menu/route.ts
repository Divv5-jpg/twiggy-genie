import { boolParam, numParam, requireUser } from "@/lib/api";
import { getMenu } from "@/lib/commerce";
import { errorResponse } from "@/lib/errors";

export const runtime = "nodejs";

export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireUser(req);
    const { id } = await ctx.params;
    const u = new URL(req.url);
    const result = await getMenu(user, id, {
      maxPrice: numParam(u.searchParams.get("maxPrice")),
      minSpiceLevel: numParam(u.searchParams.get("minSpiceLevel")),
      maxSpiceLevel: numParam(u.searchParams.get("maxSpiceLevel")),
      safeOnly: boolParam(u.searchParams.get("safeOnly")),
      vegOnly: boolParam(u.searchParams.get("vegOnly")),
      query: u.searchParams.get("query") ?? undefined,
    });
    return Response.json(result);
  } catch (err) {
    return errorResponse(err);
  }
}
