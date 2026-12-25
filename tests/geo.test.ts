import { describe, expect, it } from "vitest";
import { CITY_COORDS, dishEtaMinutes, haversineKm, travelMinutes } from "../src/lib/geo";
import { statusAt } from "../src/lib/commerce";

describe("geo / ETA", () => {
  it("has all six cities", () => {
    expect(Object.keys(CITY_COORDS).sort()).toEqual(["bengaluru", "chennai", "delhi", "hyderabad", "mumbai", "pune"]);
  });

  it("computes haversine distance in km", () => {
    const d = haversineKm({ lat: 12.9716, lng: 77.5946 }, { lat: 13.04221, lng: 77.61355 });
    expect(d).toBeGreaterThan(7);
    expect(d).toBeLessThan(10);
    expect(haversineKm({ lat: 1, lng: 1 }, { lat: 1, lng: 1 })).toBe(0);
  });

  it("travel time is ceil(km / 20 km/h * 60), at least 1 minute", () => {
    const same = travelMinutes({ lat: 12.97, lng: 77.59 }, { lat: 12.97, lng: 77.59 });
    expect(same).toBe(1);
    const from = { lat: 13.04221, lng: 77.61355 };
    const to = { lat: 12.9716, lng: 77.5946 };
    const km = haversineKm(from, to);
    expect(travelMinutes(from, to)).toBe(Math.ceil((km / 20) * 60));
  });

  it("dish ETA = prep_minutes + travel minutes", () => {
    const from = { lat: 13.04221, lng: 77.61355 };
    const to = { lat: 12.9716, lng: 77.5946 };
    const travel = travelMinutes(from, to);
    const eta = dishEtaMinutes(10, from, to);
    expect(eta).toBe(10 + travel);
    expect(Number.isInteger(eta)).toBe(true);
  });
});

describe("order lifecycle simulator", () => {
  const placed = new Date("2026-01-01T00:00:00Z");
  const at = (sec: number) => new Date(placed.getTime() + sec * 1000);

  it("advances PLACED -> ACCEPTED -> PREPARING -> OUT_FOR_DELIVERY -> DELIVERED", () => {
    expect(statusAt(placed, at(0))).toBe("PLACED");
    expect(statusAt(placed, at(29))).toBe("PLACED");
    expect(statusAt(placed, at(30))).toBe("ACCEPTED");
    expect(statusAt(placed, at(89))).toBe("ACCEPTED");
    expect(statusAt(placed, at(90))).toBe("PREPARING");
    expect(statusAt(placed, at(299))).toBe("PREPARING");
    expect(statusAt(placed, at(300))).toBe("OUT_FOR_DELIVERY");
    expect(statusAt(placed, at(899))).toBe("OUT_FOR_DELIVERY");
    expect(statusAt(placed, at(900))).toBe("DELIVERED");
    expect(statusAt(placed, at(100000))).toBe("DELIVERED");
  });
});
