import { readJson, requireUser } from "@/lib/api";
import { addToCart, clearCart, updateCartItem, viewCart } from "@/lib/commerce";
import { AppError, errorResponse } from "@/lib/errors";

export const runtime = "nodejs";

export async function GET(req: Request) {
  try {
    const user = await requireUser(req);
    return Response.json(await viewCart(user));
  } catch (err) {
    return errorResponse(err);
  }
}

export async function POST(req: Request) {
  try {
    const user = await requireUser(req);
    const body = await readJson(req);
    const restaurantId = typeof body.restaurantId === "string" ? body.restaurantId : "";
    if (!restaurantId) throw new AppError("VALIDATION_ERROR", "restaurantId is required.");
    type Item = { dishId: string; quantity?: number };
    let items: Item[] = [];
    if (Array.isArray(body.items)) {
      items = body.items as Item[];
    } else if (typeof body.dishId === "string") {
      items = [{ dishId: body.dishId, quantity: typeof body.quantity === "number" ? body.quantity : undefined }];
    }
    if (items.length === 0) throw new AppError("VALIDATION_ERROR", "items or dishId is required.");
    const cart = await addToCart(user, {
      restaurantId,
      items,
      clearExisting: body.clearExisting === true,
    });
    return Response.json(cart);
  } catch (err) {
    return errorResponse(err);
  }
}

export async function PATCH(req: Request) {
  try {
    const user = await requireUser(req);
    const body = await readJson(req);
    const dishId = typeof body.dishId === "string" ? body.dishId : "";
    const quantity = typeof body.quantity === "number" ? body.quantity : NaN;
    if (!dishId) throw new AppError("VALIDATION_ERROR", "dishId is required.");
    return Response.json(await updateCartItem(user, dishId, quantity));
  } catch (err) {
    return errorResponse(err);
  }
}

export async function DELETE(req: Request) {
  try {
    const user = await requireUser(req);
    return Response.json(await clearCart(user));
  } catch (err) {
    return errorResponse(err);
  }
}
