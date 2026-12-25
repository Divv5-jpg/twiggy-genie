import type { Diet } from "./config";

export type Profile = {
  diet: string;
  allergens: string[];
};

export type DishLike = {
  id: string;
  name: string;
  vegType: string;
  jainFriendly: boolean;
  allergens: string[];
};

export type Violation = {
  code: "DIET_VIOLATION" | "ALLERGEN_CONFLICT";
  message: string;
  allergen?: string;
};

/**
 * Keyword aliases used as a second line of defence next to the dataset's
 * `allergens` tags. If a dish is *named* after a food the user is allergic to,
 * we refuse it even when the tag is missing.
 */
const ALLERGEN_KEYWORDS: Record<string, string[]> = {
  peanut: ["peanut", "groundnut", "moongphali", "mungfali", "moongfali"],
  tree_nut: [
    "almond", "badam", "cashew", "kaju", "walnut", "pistachio", "pista",
    "hazelnut", "pecan", "macadamia", "tree nut",
  ],
  dairy: [
    "paneer", "milk", "cheese", "butter", "ghee", "cream", "curd", "yogurt",
    "yoghurt", "dahi", "malai", "lassi", "kheer", "rabri", "khoya", "makhani",
    "buttermilk", "chaas", "mozzarella", "cheddar", "mascarpone", "ricotta",
    "kulfi", "falooda", "shrikhand", "payasam", "halwa", "custard",
  ],
  // Note: dosa/idli/upma are treated as gluten-free by the dataset, so they
  // are intentionally not listed here.
  gluten: [
    "wheat", "maida", "atta", "naan", "kulcha", "roti", "paratha", "parantha",
    "bhatura", "bread", "pasta", "pizza", "burger",
    "sandwich", "noodle", "chowmein", "hakka", "semolina", "suji", "rava",
    "gulab jamun", "samosa", "kebab roll",
    "roll", "pav", "bun", "croissant", "muffin", "cake", "cookie", "biscuit",
    "pie", "tart", "lasagna", "spaghetti", "macaroni", "seviyan", "vermicelli",
  ],
  soy: ["soy", "soya", "tofu", "edamame", "soybean"],
  egg: ["egg", "omelette", "omelet", "anda", "mayonnaise", "mayo", "frittata", "meringue"],
  shellfish: [
    "prawn", "shrimp", "crab", "lobster", "shellfish", "clam", "mussel",
    "oyster", "squid", "calamari", "scallop",
  ],
};

/** Words containing an allergen keyword that are actually safe. */
const NEGATED: Record<string, RegExp> = {
  egg: /\beggless\b/i,
  dairy: /\bdairy[- ]free\b|\bmilk[- ]free\b|\bno (?:dairy|milk|butter|paneer|cheese)\b/i,
  gluten: /\bgluten[- ]free\b|\bno (?:gluten|wheat|maida)\b/i,
  soy: /\bsoy[- ]free\b|\bno soy(?:a)?\b/i,
  peanut: /\bpeanut[- ]free\b|\bno peanut\b/i,
  tree_nut: /\bnut[- ]free\b|\bno (?:nuts?|cashew|almond)\b/i,
  shellfish: /\bshellfish[- ]free\b|\bno shellfish\b/i,
};

export function normalizeAllergen(a: string): string {
  const key = a.trim().toLowerCase().replace(/[\s-]+/g, "_");
  const aliases: Record<string, string> = {
    nuts: "tree_nut",
    nut: "tree_nut",
    treenut: "tree_nut",
    groundnut: "peanut",
    groundnuts: "peanut",
    milk: "dairy",
    lactose: "dairy",
    wheat: "gluten",
    shellfish: "shellfish",
    seafood: "shellfish",
    prawn: "shellfish",
    shrimp: "shellfish",
    eggs: "egg",
    soya: "soy",
  };
  return aliases[key] ?? key;
}

export function normalizeAllergens(list: string[] | null | undefined): string[] {
  if (!list) return [];
  return Array.from(new Set(list.map(normalizeAllergen).filter(Boolean)));
}

export function normalizeDiet(diet: string | null | undefined): Diet {
  const d = (diet ?? "").trim().toLowerCase();
  if (d === "veg" || d === "vegetarian") return "veg";
  if (d === "jain") return "jain";
  if (d === "eggetarian" || d === "egg" || d === "eggetarian ") return "eggetarian";
  return "nonveg";
}

/** Does this dish satisfy the diet? (Jain implies veg + jain_friendly.) */
export function dietCompatible(diet: string, dish: DishLike): boolean {
  const d = normalizeDiet(diet);
  switch (d) {
    case "veg":
      return dish.vegType === "veg";
    case "jain":
      return dish.vegType === "veg" && dish.jainFriendly === true;
    case "eggetarian":
      return dish.vegType === "veg" || dish.vegType === "egg";
    case "nonveg":
    default:
      return true;
  }
}

function stripNegated(text: string, allergen: string): string {
  const neg = NEGATED[allergen];
  return neg ? text.replace(new RegExp(neg.source, "gi"), " ") : text;
}

/** Allergens a dish contains by tag OR by name heuristics. */
export function dishAllergens(dish: DishLike): string[] {
  const found = new Set<string>(normalizeAllergens(dish.allergens));
  const name = dish.name.toLowerCase();
  for (const [allergen, words] of Object.entries(ALLERGEN_KEYWORDS)) {
    if (found.has(allergen)) continue;
    const cleaned = stripNegated(name, allergen);
    for (const w of words) {
      // word-boundary match so "curd" does not fire on "curdled" etc.; stems allowed via \b prefix
      const re = new RegExp(`(^|[^a-z])${escapeRegex(w)}([^a-z]|$)`);
      if (re.test(cleaned)) {
        found.add(allergen);
        break;
      }
    }
  }
  return Array.from(found);
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Every reason this dish must not be added for this profile. Empty = safe. */
export function dishViolations(dish: DishLike, profile: Profile): Violation[] {
  const violations: Violation[] = [];
  const diet = normalizeDiet(profile.diet);
  if (!dietCompatible(diet, dish)) {
    const why =
      diet === "jain"
        ? "not Jain-friendly (must be pure veg and J Jain-friendly)"
        : diet === "veg"
          ? "not vegetarian"
          : diet === "eggetarian"
            ? "contains meat"
            : "";
    violations.push({
      code: "DIET_VIOLATION",
      message: `"${dish.name}" is ${why || "not compatible with your diet"} (diet: ${diet}).`,
    });
  }
  const userAllergens = normalizeAllergens(profile.allergens);
  const present = dishAllergens(dish);
  for (const a of userAllergens) {
    if (present.includes(a)) {
      violations.push({
        code: "ALLERGEN_CONFLICT",
        allergen: a,
        message: `"${dish.name}" contains ${a.replace("_", " ")}, which is on your allergen list.`,
      });
    }
  }
  return violations;
}

export function isSafeForProfile(dish: DishLike, profile: Profile): boolean {
  return dishViolations(dish, profile).length === 0;
}
