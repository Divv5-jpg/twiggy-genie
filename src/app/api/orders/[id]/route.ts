import { requireUser } from "@/lib/api";
import { trackOrder } from "@/lib/commerce";
import { errorResponse } from "@/lib/errors";

export const runtime = "nodejs";

export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireUser(req);
    const { id } = await ctx.params;
    return Response.json({ order: await trackOrder(user, id) });
  } catch (err) {
    return errorResponse(err);
  }
}
