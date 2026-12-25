import { requireUser } from "@/lib/api";
import { cancelOrder } from "@/lib/commerce";
import { errorResponse } from "@/lib/errors";

export const runtime = "nodejs";

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireUser(req);
    const { id } = await ctx.params;
    return Response.json({ order: await cancelOrder(user, id) });
  } catch (err) {
    return errorResponse(err);
  }
}
