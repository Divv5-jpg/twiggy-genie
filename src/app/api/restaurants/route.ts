import { boolParam, numParam, requireUser } from "@/lib/api";
import { searchRestaurants } from "@/lib/commerce";
import { errorResponse } from "@/lib/errors";

export const runtime = "nodejs";

export async function GET(req: Request) {
  try {
    const user = await requireUser(req);
    const u = new URL(req.url);
    const sort = u.searchParams.get("sort");
    const result = await searchRestaurants(user, {
      query: u.searchParams.get("query") ?? undefined,
      city: u.searchParams.get("city") ?? undefined,
      cuisine: u.searchParams.get("cuisine") ?? undefined,
      veg: boolParam(u.searchParams.get("veg")),
      maxPrice: numParam(u.searchParams.get("maxPrice")),
      minRating: numParam(u.searchParams.get("minRating")),
      maxEtaMinutes: numParam(u.searchParams.get("maxEtaMinutes")),
      sort: sort === "rating" || sort === "price" || sort === "eta" ? sort : undefined,
      limit: numParam(u.searchParams.get("limit")),
      includeClosed: boolParam(u.searchParams.get("includeClosed")),
    });
    return Response.json(result);
  } catch (err) {
    return errorResponse(err);
  }
}
