export const DELIVERY_FEE = 20;
export const CONFIRMATION_TTL_MINUTES = 10;
export const EXPLICIT_CONFIRMATION_THRESHOLD = 2000;
export const DEFAULT_BUDGET = 500;
export const MAX_LINE_QUANTITY = 50;

/** Simulator offsets (seconds after placed_at) for each order status. */
export const STATUS_OFFSETS: Record<string, number> = {
  PLACED: 0,
  ACCEPTED: 30,
  PREPARING: 90,
  OUT_FOR_DELIVERY: 300,
  DELIVERED: 900,
};

export const DIETS = ["veg", "jain", "eggetarian", "nonveg"] as const;
export type Diet = (typeof DIETS)[number];

export const KNOWN_ALLERGENS = [
  "peanut",
  "tree_nut",
  "dairy",
  "gluten",
  "soy",
  "egg",
  "shellfish",
] as const;

export type OrderStatus =
  | "PLACED"
  | "ACCEPTED"
  | "PREPARING"
  | "OUT_FOR_DELIVERY"
  | "DELIVERED"
  | "CANCELLED";
