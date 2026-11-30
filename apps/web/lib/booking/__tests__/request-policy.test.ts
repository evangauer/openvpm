import { afterEach, describe, expect, it, vi } from "vitest";
import { assertBookingSlot, assertBookingType, bookingIntakeAnswers, validateBookingIntake } from "../request-policy";
import { parseBookingPageConfig, bookingPageConfigInput } from "../page-config";
const allowed = "00000000-0000-4000-8000-000000000001";
const config = parseBookingPageConfig({ bookableTypeIds: [allowed], intakeFieldKeys: ["symptoms", "allergies"], requiredIntakeFieldKeys: ["symptoms"], hours: Array(7).fill({ open:"09:00", close:"17:00" }), leadTimeMinutes: 60 });
afterEach(() => vi.useRealTimers());
describe("shared owner request policy", () => {
  it("rejects crafted or removed visit types", () => {
    expect(() => assertBookingType(config, allowed)).not.toThrow();
    expect(() => assertBookingType(config, "00000000-0000-4000-8000-000000000002")).toThrow("Appointment type not found");
    expect(() => assertBookingType(config)).toThrow();
  });
  it("requires configured answers, rejects stale hidden answers, preserves label snapshots", () => {
    expect(() => validateBookingIntake(config, "Review", {})).toThrow("Current signs or symptoms is required");
    expect(() => validateBookingIntake(config, "Review", { symptoms:"Cough", diet:"Hay" })).toThrow("no longer enabled");
    expect(validateBookingIntake(config, "Review", { symptoms:"Cough" })).toContain("Client-reported");
    expect(bookingIntakeAnswers(config, { symptoms:"Cough" })).toEqual([
      {key:"symptoms", label:"Current signs or symptoms", answer:"Cough", required:true},
      {key:"allergies", label:"Known allergies or past reactions", answer:null, required:false},
    ]);
  });
  it("does not demand invisible required questions from malformed legacy config", () => {
    expect(parseBookingPageConfig({ intakeFieldKeys: [], requiredIntakeFieldKeys:["symptoms"] }).requiredIntakeFieldKeys).toEqual([]);
    expect(() => bookingPageConfigInput.parse({intakeFieldKeys: [], requiredIntakeFieldKeys:["symptoms"]})).toThrow();
  });
  it("enforces custom weekend hours and lead time in the clinic timezone", () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-12-05T13:30:00Z"));
    expect(() => assertBookingSlot(config, "2026-12-05", "America/New_York", {startTime:new Date("2026-12-05T14:00:00Z"),endTime:new Date("2026-12-05T14:30:00Z")})).toThrow("too soon");
    expect(() => assertBookingSlot(config, "2026-12-05", "America/New_York", {startTime:new Date("2026-12-05T15:00:00Z"),endTime:new Date("2026-12-05T15:30:00Z")})).not.toThrow();
    expect(() => assertBookingSlot(config, "2026-12-05", "America/New_York", {startTime:new Date("2026-12-05T21:45:00Z"),endTime:new Date("2026-12-05T22:15:00Z")})).toThrow("request hours");
  });
});
