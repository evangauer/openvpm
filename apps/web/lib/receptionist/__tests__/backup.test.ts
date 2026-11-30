import { describe, expect, it } from "vitest";
import {
  PRACTICE_EXPORT_AUDIT_ONLY_SECTIONS,
  PRACTICE_EXPORT_FORMAT_VERSION,
  PRACTICE_EXPORT_SECTIONS,
  sanitizePracticeExportRows,
  summarizePracticeExport,
  validatePracticeExportRestore,
} from "@/lib/backup/export";

const auditSections = ["receptionistConfigs", "receptionistCalls", "receptionistEvents", "receptionistActivity"] as const;
function emptyExport(): Record<string, unknown> {
  const practiceId = "00000000-0000-4000-8000-000000000001";
  return {
    formatVersion: PRACTICE_EXPORT_FORMAT_VERSION,
    practiceId,
    practice: { id: practiceId, name: "Synthetic Practice" },
    exportedAt: "2026-11-29T00:00:00.000Z",
    ...Object.fromEntries(PRACTICE_EXPORT_SECTIONS.map((section) => [section, []])),
    counts: Object.fromEntries(PRACTICE_EXPORT_SECTIONS.map((section) => [section, 0])),
  };
}

describe("portable receptionist audit history", () => {
  it("keeps messages and call history but removes live call authority", () => {
    const [call] = sanitizePracticeExportRows("receptionistCalls", [{
      id: "call", callerNumber: "+12025550123", status: "ended",
      leaseHash: "secret", workerId: "private-worker", leaseExpiresAt: "date",
      providerCallId: "provider-call", webhookEventId: "provider-event",
      calledNumber: "+12025550124", reservedSeconds: 300, budgetSeconds: 80, periodMonth: "2026-11",
    }]);
    expect(call).toEqual({ id: "call", callerNumber: "+12025550123", status: "ended" });
    const [event] = sanitizePracticeExportRows("receptionistEvents", [{ id: "event", callId: "call", eventId: "provider-identity", payload: { type: "message", body: "Please call back" } }]);
    expect(event).toEqual({ id: "event", callId: "call", payload: { type: "message", body: "Please call back" } });
    expect(sanitizePracticeExportRows("receptionistConfigs", [{ id: "config", enabled: true }])[0]).toEqual({ id: "config", enabled: false });
    expect(PRACTICE_EXPORT_AUDIT_ONLY_SECTIONS.receptionistCalls).toContain("owner-maintenance");
  });

  it("accepts existing v9 exports with none of the new audit sections or counts", () => {
    const previous = emptyExport();
    for (const section of auditSections) {
      delete previous[section];
      delete (previous.counts as Record<string, unknown>)[section];
    }
    expect(summarizePracticeExport(previous).missingSections).toEqual([]);
    expect(validatePracticeExportRestore(previous)).toEqual({ valid: true, errors: [] });
  });

  it("accepts the earlier three-section audit format and removes test authorization from exported settings", () => {
    const previous = emptyExport();
    delete previous.receptionistActivity;
    delete (previous.counts as Record<string, unknown>).receptionistActivity;
    expect(validatePracticeExportRestore(previous)).toEqual({ valid: true, errors: [] });
    expect(sanitizePracticeExportRows("receptionistConfigs", [{ id: "config", enabled: true, greeting: "Clinic greeting", testCallerNumber: "+12025550123", testExpiresAt: "later", testRevision: 3, approvedCallId: "test", approvedRevision: 3, approvedAt: "earlier", approvedBy: "actor" }])).toEqual([{ id: "config", enabled: false, greeting: "Clinic greeting" }]);
    expect(sanitizePracticeExportRows("receptionistActivity", [{ id: "note", callId: "call", actorId: "staff", action: "note", body: "Called back" }])).toEqual([{ id: "note", callId: "call", actorId: "staff", action: "note", body: "Called back" }]);
  });

  it("requires complete new audit sections once any receptionist history is present", () => {
    const current = emptyExport();
    expect(validatePracticeExportRestore(current)).toEqual({ valid: true, errors: [] });
    delete current.receptionistEvents;
    expect(summarizePracticeExport(current).missingSections).toContain("receptionistEvents");
    delete (current.counts as Record<string, unknown>).receptionistEvents;
    expect(validatePracticeExportRestore(current).valid).toBe(false);
  });
});
