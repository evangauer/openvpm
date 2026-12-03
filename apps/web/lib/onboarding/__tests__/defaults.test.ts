import { describe, it, expect } from "vitest";
import {
  DEFAULT_APPOINTMENT_TYPES,
  DEFAULT_ROOMS,
  DEFAULT_SERVICES,
  seedPractice,
} from "../defaults";

import { appointmentTypes, rooms, services } from "@openpims/db";
import type { BuildPracticeType } from "@/lib/build/catalog";

const ROOM_TYPES = ["exam", "surgery", "treatment", "boarding"];

describe("default appointment types", () => {
  it("are non-empty and well-formed", () => {
    expect(DEFAULT_APPOINTMENT_TYPES.length).toBeGreaterThan(0);
    for (const t of DEFAULT_APPOINTMENT_TYPES) {
      expect(t.name.trim()).not.toBe("");
      expect(t.durationMinutes).toBeGreaterThan(0);
      expect(t.color).toMatch(/^#[0-9a-fA-F]{6}$/);
      expect([0, 1]).toContain(t.requiresDoctor);
      expect(ROOM_TYPES).toContain(t.defaultRoomType);
    }
  });
});

describe("default rooms", () => {
  it("have valid types and unique names", () => {
    expect(DEFAULT_ROOMS.length).toBeGreaterThan(0);
    const names = DEFAULT_ROOMS.map((r) => r.name);
    expect(new Set(names).size).toBe(names.length);
    for (const r of DEFAULT_ROOMS) expect(ROOM_TYPES).toContain(r.type);
  });
});

describe("default services", () => {
  it("have parseable, non-negative prices and names", () => {
    expect(DEFAULT_SERVICES.length).toBeGreaterThan(0);
    for (const s of DEFAULT_SERVICES) {
      expect(s.name.trim()).not.toBe("");
      const price = Number(s.defaultPrice);
      expect(Number.isFinite(price)).toBe(true);
      expect(price).toBeGreaterThanOrEqual(0);
      expect(s.defaultPrice).toMatch(/^\d+\.\d{2}$/);
      expect(typeof s.taxable).toBe("boolean");
    }
  });
});

describe("starter schedule for a builder signup", () => {
  async function seed(practiceType: BuildPracticeType, names: string[]) {
    const rows = new Map<unknown, Array<Record<string, unknown>>>();
    const db = {
      insert: (table: unknown) => ({
        values: (values: Array<Record<string, unknown>>) => {
          rows.set(table, values);
          return { returning: async () => values.map((row) => ({ id: `type-${row.name}`, name: row.name })) };
        },
      }),
    };
    const preferred = await seedPractice(db as never, {
      practiceId: "practice-1", locationId: "location-1",
      clinicModel: practiceType,
      chosenServices: names.map((name) => ({ name, price: 40 })),
    });
    return { rows, preferred };
  }

  it("offers chosen house calls and custom visits once, leaving the trip fee off the schedule", async () => {
    const { rows, preferred } = await seed("mobile", ["House-Call Exam", " trip fee ", "Rehab Session", "rehab session"]);
    expect(rows.get(appointmentTypes)).toEqual([
      expect.objectContaining({ name: "House-Call Exam", defaultRoomType: null, durationMinutes: 45 }),
      expect.objectContaining({ name: "Rehab Session", defaultRoomType: null, durationMinutes: 45 }),
    ]);
    expect(preferred).toEqual(["type-House-Call Exam", "type-Rehab Session"]);
    expect(rows.has(rooms)).toBe(false);
    expect(rows.get(services)).toHaveLength(DEFAULT_SERVICES.length);
  });

  it.each([["mobile", "House-Call Exam"], ["equine", "Farm Call"]] as const)(
    "gives a %s clinic a field visit when it chooses no bookable services",
    async (model, name) => {
      const { rows } = await seed(model, ["Trip Fee"]);
      expect(rows.get(appointmentTypes)).toEqual([expect.objectContaining({ name, defaultRoomType: null })]);
      expect(rows.has(rooms)).toBe(false);
    },
  );

  it("keeps companion rooms and starter types alongside the preferred choices", async () => {
    const { rows, preferred } = await seed("companion", ["Dental Cleaning", "Custom Visit"]);
    expect(rows.get(appointmentTypes)).toHaveLength(DEFAULT_APPOINTMENT_TYPES.length + 1);
    expect(rows.get(appointmentTypes)).toContainEqual(expect.objectContaining({ name: "Dental Cleaning", durationMinutes: 90 }));
    expect(rows.get(rooms)).toHaveLength(DEFAULT_ROOMS.length);
    expect(preferred).toEqual(["type-Dental Cleaning", "type-Custom Visit"]);
  });
});
