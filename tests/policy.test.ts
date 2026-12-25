import { describe, expect, it } from "vitest";
import { dishAllergens, dishViolations, isSafeForProfile, normalizeAllergens, normalizeDiet } from "../src/lib/policy";

const base = { id: "D1", name: "Test Dish", vegType: "veg", jainFriendly: false, allergens: [] as string[] };

describe("policy: diet", () => {
  it("normalizes diets", () => {
    expect(normalizeDiet("veg")).toBe("veg");
    expect(normalizeDiet("vegetarian")).toBe("veg");
    expect(normalizeDiet("Jain")).toBe("jain");
    expect(normalizeDiet("eggetarian")).toBe("eggetarian");
    expect(normalizeDiet("nonveg")).toBe("nonveg");
    expect(normalizeDiet("")).toBe("nonveg");
  });

  it("enforces veg, jain, eggetarian, nonveg", () => {
    const veg = { ...base, vegType: "veg" };
    const jain = { ...base, vegType: "veg", jainFriendly: true };
    const egg = { ...base, vegType: "egg" };
    const nonveg = { ...base, vegType: "nonveg" };

    expect(isSafeForProfile(veg, { diet: "veg", allergens: [] })).toBe(true);
    expect(isSafeForProfile(egg, { diet: "veg", allergens: [] })).toBe(false);
    expect(isSafeForProfile(nonveg, { diet: "veg", allergens: [] })).toBe(false);

    expect(isSafeForProfile(jain, { diet: "jain", allergens: [] })).toBe(true);
    expect(isSafeForProfile(veg, { diet: "jain", allergens: [] })).toBe(false);

    expect(isSafeForProfile(egg, { diet: "eggetarian", allergens: [] })).toBe(true);
    expect(isSafeForProfile(nonveg, { diet: "eggetarian", allergens: [] })).toBe(false);

    expect(isSafeForProfile(nonveg, { diet: "nonveg", allergens: [] })).toBe(true);
  });
});

describe("policy: allergens", () => {
  it("normalizes allergen aliases", () => {
    expect(normalizeAllergens(["Peanut", "groundnut", "milk", "wheat", "tree-nut"])).toEqual([
      "peanut",
      "dairy",
      "gluten",
      "tree_nut",
    ]);
  });

  it("rejects dishes tagged with the user's allergen", () => {
    const dish = { ...base, name: "Pad Thai", allergens: ["peanut", "egg"] };
    const v = dishViolations(dish, { diet: "nonveg", allergens: ["peanut"] });
    expect(v.map((x) => x.code)).toEqual(["ALLERGEN_CONFLICT"]);
    expect(v[0].allergen).toBe("peanut");
  });

  it("rejects dishes named after the allergen even when the tag is missing", () => {
    expect(dishAllergens({ ...base, name: "Peanut Chikki", allergens: [] })).toContain("peanut");
    expect(dishAllergens({ ...base, name: "Paneer Butter Masala", allergens: [] })).toEqual(
      expect.arrayContaining(["dairy"]),
    );
    expect(isSafeForProfile({ ...base, name: "Chilli Paneer", allergens: [] }, { diet: "veg", allergens: ["dairy"] })).toBe(false);
    expect(isSafeForProfile({ ...base, name: "Egg Fried Rice", allergens: [] }, { diet: "nonveg", allergens: ["egg"] })).toBe(false);
    expect(isSafeForProfile({ ...base, name: "Prawn Curry", allergens: [] }, { diet: "nonveg", allergens: ["shellfish"] })).toBe(false);
    expect(isSafeForProfile({ ...base, name: "Fish Fry", allergens: [] }, { diet: "nonveg", allergens: ["shellfish"] })).toBe(true);
  });

  it("does not flag safe names (eggless, dosa for gluten, pani puri for gluten)", () => {
    expect(dishAllergens({ ...base, name: "Eggless Chocolate Cake", allergens: [] })).not.toContain("egg");
    expect(dishAllergens({ ...base, name: "Mysore Masala Dosa", allergens: [] })).not.toContain("gluten");
    expect(dishAllergens({ ...base, name: "Pani Puri", allergens: [] })).not.toContain("gluten");
  });

  it("reports both diet and allergen violations", () => {
    const dish = { ...base, name: "Prawn Curry", vegType: "nonveg", allergens: ["shellfish"] };
    const v = dishViolations(dish, { diet: "jain", allergens: ["shellfish"] });
    expect(v.map((x) => x.code).sort()).toEqual(["ALLERGEN_CONFLICT", "DIET_VIOLATION"]);
  });

  it("allows dishes from the real dataset that are tagged safe", async () => {
    const dataset = (await import("../data/twiggy_genie_v1/dishes.json")).default as {
      id: string;
      name: string;
      veg_type: string;
      jain_friendly: boolean;
      allergens: string[];
    }[];
    const d1 = dataset.find((d) => d.id === "D0001")!;
    const dish = { id: d1.id, name: d1.name, vegType: d1.veg_type, jainFriendly: d1.jain_friendly, allergens: d1.allergens };
    expect(isSafeForProfile(dish, { diet: "veg", allergens: ["peanut", "gluten", "dairy"] })).toBe(true);
  });
});
