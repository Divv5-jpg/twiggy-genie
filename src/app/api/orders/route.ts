import { readJson, requireUser } from "@/lib/api";
import { listOrders, placeOrder } from "@/lib/commerce";
import { AppError, errorResponse } from "@/lib/errors";

export const runtime = "nodejs";

export async function GET(req: Request) {
  try {
    const user = await requireUser(req);
    return Response.json({ orders: await listOrders(user) });
  } catch (err) {
    return errorResponse(err);
  }
}

export async function POST(req: Request) {
  try {
    const user = await requireUser(req);
    const body = await readJson(req);
    const confirmationId = typeof body.confirmationId === "string" ? body.confirmationId : "";
    if (!confirmationId) {
      throw new AppError("INVALID_CONFIRMATION", "confirmationId from preview_order is required.");
    }
    const order = await placeOrder(user, confirmationId);
    return Response.json({ order }, { status: 201 });
  } catch (err) {
    return errorResponse(err);
  }
}
