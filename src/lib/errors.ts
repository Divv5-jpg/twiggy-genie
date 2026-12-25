export type ErrorCode =
  | "UNAUTHENTICATED"
  | "FORBIDDEN"
  | "VALIDATION_ERROR"
  | "NOT_FOUND"
  | "CLOSED_RESTAURANT"
  | "DIET_VIOLATION"
  | "ALLERGEN_CONFLICT"
  | "CART_EMPTY"
  | "CART_RESTAURANT_CONFLICT"
  | "INVALID_QUANTITY"
  | "CONFIRMATION_REQUIRED"
  | "INVALID_CONFIRMATION"
  | "CONFIRMATION_EXPIRED"
  | "CONFIRMATION_USED"
  | "CART_CHANGED"
  | "ORDER_NOT_CANCELLABLE"
  | "INTERNAL";

export class AppError extends Error {
  code: ErrorCode;
  status: number;
  details?: unknown;
  constructor(code: ErrorCode, message: string, details?: unknown, status?: number) {
    super(message);
    this.name = "AppError";
    this.code = code;
    this.details = details;
    this.status = status ?? defaultStatus(code);
  }
}

function defaultStatus(code: ErrorCode): number {
  switch (code) {
    case "UNAUTHENTICATED":
      return 401;
    case "FORBIDDEN":
      return 403;
    case "NOT_FOUND":
      return 404;
    case "CONFIRMATION_REQUIRED":
    case "CART_EMPTY":
      return 409;
    case "INTERNAL":
      return 500;
    default:
      return 400;
  }
}

export function errorResponse(err: unknown): Response {
  if (err instanceof AppError) {
    return Response.json(
      { error: { code: err.code, message: err.message, details: err.details ?? null } },
      { status: err.status },
    );
  }
  console.error("[twiggy] unexpected error", err);
  return Response.json(
    { error: { code: "INTERNAL", message: "Something went wrong.", details: null } },
    { status: 500 },
  );
}
