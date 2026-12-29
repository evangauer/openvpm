import { randomUUID } from "node:crypto";
import { APICallError } from "ai";
import { describe, expect, it, vi } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { NextRequest } from "next/server";
import * as schema from "../../../../packages/db/schema/index";
import { createRouter, type TRPCContext } from "../trpc";
import { disposableClinic } from "./helpers/disposable-clinic";
import {
  bytesToBase64,
  encodeWav,
  SCRIBE_SAMPLE_RATE,
  SCRIBE_SEGMENT_MAX_BASE64_LENGTH,
} from "@/lib/scribe/audio";
import { withSystem, withTenant } from "@/lib/tenant-db";

/**
 * Scribe inside a visit, against a real database with row-level security and
 * the restricted application role. Only the AI provider calls are stubbed.
 */

const mocks = vi.hoisted(() => ({
  transcribeScribeSegment: vi.fn(),
  draftScribeNote: vi.fn(),
}));
vi.mock("@/lib/scribe/transcribe", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/scribe/transcribe")>()),
  transcribeScribeSegment: mocks.transcribeScribeSegment,
  isScribeAudioConfigured: () => true,
}));
vi.mock("@/lib/scribe/draft", () => ({
  draftScribeNote: mocks.draftScribeNote,
}));

const AUDIO = bytesToBase64(
  encodeWav(new Int16Array(SCRIBE_SAMPLE_RATE).fill(900)),
);

const integration =
  process.env.SCRIBE_DB_INTEGRATION === "1" ? describe : describe.skip;

const DEVICE_A = "a".repeat(48);
const DEVICE_B = "b".repeat(48);

integration("Scribe in a visit", () => {
  it("keeps the transcript with its visit and clinic, meters on the server, binds the phone link, and never outlives the note", async () => {
    vi.stubEnv("NEXT_PUBLIC_SCRIBE_ENABLED", "true");
    vi.stubEnv("AI_MODEL", "gemini-2.5-flash");
    vi.stubEnv("GOOGLE_VERTEX_API_KEY", "test-only");
    const fixture = await disposableClinic();
    const originalUrl = process.env.DATABASE_URL;
    // The phone route and the rate limiter use the app's own connection.
    process.env.DATABASE_URL = fixture.appUrl;
    try {
      const { scribeRouter } = await import("../routers/scribe");
      const { recordsRouter } = await import("../routers/records");
      const phoneRoute = await import("@/app/api/scribe-capture/[token]/route");
      const photoRoute = await import("@/app/api/capture/[token]/route");
      const recordings = await import("@/lib/scribe/recordings");
      const store = await import("@/lib/scribe/visit-store");

      const db = fixture.ownerDb;
      const [practice, otherPractice] = await db
        .insert(schema.practices)
        .values(
          ["Primary", "Other"].map((name) => ({
            name: `Synthetic ${name}`,
            country: "US",
            currency: "usd",
            taxRatePercent: "0.00",
            settings: { scribe: { enabled: true } },
          })),
        )
        .returning();
      const people = await db
        .insert(schema.users)
        .values(
          [
            { practiceId: practice!.id, role: "veterinarian" as const },
            { practiceId: practice!.id, role: "front_desk" as const },
            { practiceId: otherPractice!.id, role: "admin" as const },
            { practiceId: practice!.id, role: "admin" as const },
          ].map((person) => ({
            ...person,
            name: "Synthetic clinician",
            email: `${randomUUID()}@example.invalid`,
            passwordHash: "synthetic",
          })),
        )
        .returning();
      const [vet, frontDesk, outsider, admin] = people;
      const [client] = await db
        .insert(schema.clients)
        .values({
          practiceId: practice!.id,
          firstName: "Synthetic",
          lastName: "Owner",
        })
        .returning();
      const [patient] = await db
        .insert(schema.patients)
        .values({
          practiceId: practice!.id,
          clientId: client!.id,
          name: "Bella",
          species: "canine",
        })
        .returning();
      const [otherPatient] = await db
        .insert(schema.patients)
        .values({
          practiceId: practice!.id,
          clientId: client!.id,
          name: "Synthetic sibling",
          species: "feline",
        })
        .returning();
      await db.insert(schema.patientAllergies).values({
        patientId: patient!.id,
        allergen: "Penicillin",
        severity: "severe",
      });
      await db.insert(schema.locations).values({
        practiceId: practice!.id,
        name: "Synthetic Location",
        isPrimary: true,
      });
      const now = Date.now();
      const visits = await db
        .insert(schema.appointments)
        .values(
          [0, 1, 2].map(() => ({
            practiceId: practice!.id,
            patientId: patient!.id,
            clientId: client!.id,
            doctorId: vet!.id,
            startTime: new Date(now - 10 * 60_000),
            endTime: new Date(now + 20 * 60_000),
            status: "in_exam" as const,
          })),
        )
        .returning();
      const [visit, staleVisit, longVisit] = visits;

      const router = createRouter({
        scribe: scribeRouter,
        records: recordsRouter,
      });
      const caller = (actor = vet!) =>
        router.createCaller({
          db: fixture.db,
          session: {
            expires: "2099-01-01",
            user: {
              id: actor.id,
              practiceId: actor.practiceId,
              name: actor.name,
              email: actor.email,
              role: actor.role,
            },
          },
        } as TRPCContext);
      const segmentsFor = (appointmentId: string) =>
        db
          .select({
            text: schema.scribeTranscriptSegments.text,
            source: schema.scribeTranscriptSegments.source,
          })
          .from(schema.scribeTranscriptSegments)
          .where(
            and(
              eq(schema.scribeTranscriptSegments.practiceId, practice!.id),
              eq(schema.scribeTranscriptSegments.appointmentId, appointmentId),
            ),
          )
          .orderBy(schema.scribeTranscriptSegments.createdAt);
      /** A phone that loses its connection halfway through a part. */
      const phoneCutShort = (token: string) =>
        phoneRoute.POST(
          new NextRequest(`http://localhost/api/scribe-capture/${token}`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-scribe-device": DEVICE_A,
            },
            body: new ReadableStream({
              pull(controller) {
                controller.error(new Error("aborted"));
              },
            }),
            duplex: "half",
          } as ConstructorParameters<typeof NextRequest>[1]),
          { params: Promise.resolve({ token }) },
        );
      const phonePost = (
        token: string,
        body: unknown,
        device: string | null = DEVICE_A,
      ) =>
        phoneRoute.POST(
          new NextRequest(`http://localhost/api/scribe-capture/${token}`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              ...(device ? { "x-scribe-device": device } : {}),
            },
            body: typeof body === "string" ? body : JSON.stringify(body),
          }),
          { params: Promise.resolve({ token }) },
        );

      // --- Recording in the chart -----------------------------------------
      mocks.transcribeScribeSegment
        .mockResolvedValueOnce("Owner says Bella has not eaten for three days.")
        .mockResolvedValueOnce("Temperature is 39.1. Starting maropitant.");
      const recordingKey = randomUUID();
      const first = {
        appointmentId: visit!.id,
        patientId: patient!.id,
        clientKey: randomUUID(),
        recordingKey,
        audio: AUDIO,
      };
      expect(await caller().scribe.transcribeVisitSegment(first)).toEqual({
        text: "Owner says Bella has not eaten for three days.",
      });
      // A chart opened before an update names only the visit.
      const { patientId: _patientId, ...withoutPatient } = first;
      expect(await caller().scribe.transcribeVisitSegment(withoutPatient)).toEqual({
        text: "Owner says Bella has not eaten for three days.",
      });
      expect(
        (await caller().scribe.visitTranscript({ appointmentId: visit!.id })).segments,
      ).toHaveLength(1);
      // A retried upload is stored once and does not call the provider again.
      expect(await caller().scribe.transcribeVisitSegment(first)).toEqual({
        text: "Owner says Bella has not eaten for three days.",
      });
      await caller().scribe.transcribeVisitSegment({
        ...first,
        clientKey: randomUUID(),
      });
      expect(mocks.transcribeScribeSegment).toHaveBeenCalledTimes(2);
      // The second part is given the end of the first for continuity.
      expect(mocks.transcribeScribeSegment.mock.calls[1]![0]).toMatchObject({
        previousTail: "Owner says Bella has not eaten for three days.",
        patientName: "Bella",
      });

      const transcript = await caller().scribe.visitTranscript({
        appointmentId: visit!.id,
        patientId: patient!.id,
      });
      expect(transcript.state).toBe("open");
      expect(transcript.segments.map((s) => s.text)).toEqual([
        "Owner says Bella has not eaten for three days.",
        "Temperature is 39.1. Starting maropitant.",
      ]);

      // --- Metering is the server's own count of audio ---------------------
      const recordingRows = () =>
        db
          .select({
            key: schema.scribeRecordings.recordingKey,
            audioSeconds: schema.scribeRecordings.audioSeconds,
            meteredMinutes: schema.scribeRecordings.meteredMinutes,
            source: schema.scribeRecordings.source,
          })
          .from(schema.scribeRecordings)
          .where(eq(schema.scribeRecordings.practiceId, practice!.id));
      // Two one-second parts round up to one minute; the retry added nothing.
      expect(await recordingRows()).toEqual([
        { key: recordingKey, audioSeconds: 2, meteredMinutes: 1, source: "browser" },
      ]);
      // Ten more minutes in the same recording is ten more minutes, exactly.
      const more = await withTenant(fixture.db, practice!.id, (tx) =>
        recordings.addRecordingAudio(tx, {
          practiceId: practice!.id,
          userId: vet!.id,
          appointmentId: visit!.id,
          recordingKey,
          source: "browser",
          seconds: 600,
        }),
      );
      expect(more).toEqual({
        recordingId: expect.any(String),
        audioSeconds: 602,
        minutesDue: 10,
        first: false,
      });

      // One audit entry for the recording: who, which visit, no words.
      const audit = await db
        .select({
          action: schema.auditLog.action,
          entityId: schema.auditLog.entityId,
          changes: schema.auditLog.changes,
        })
        .from(schema.auditLog)
        .where(eq(schema.auditLog.practiceId, practice!.id));
      expect(audit).toEqual([
        { action: "recorded", entityId: visit!.id, changes: { fromPhone: 0 } },
      ]);

      // --- Another patient's chart cannot reach this visit ----------------
      const wrongChart = { appointmentId: visit!.id, patientId: otherPatient!.id };
      await expect(
        caller().scribe.visitTranscript(wrongChart),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        caller().scribe.transcribeVisitSegment({
          ...first,
          patientId: otherPatient!.id,
          clientKey: randomUUID(),
        }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        caller().scribe.draftVisitNote(wrongChart),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        caller().scribe.startPhoneRecording(wrongChart),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        caller().scribe.clearVisitTranscript(wrongChart),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      // Nothing was stored, sent or cleared for the wrong chart.
      expect((await segmentsFor(visit!.id)).map((s) => s.text)).toEqual([
        "Owner says Bella has not eaten for three days.",
        "Temperature is 39.1. Starting maropitant.",
      ]);
      expect(mocks.transcribeScribeSegment).toHaveBeenCalledTimes(2);

      // --- Other people, other clinics, other devices ---------------------
      await expect(
        caller(outsider!).scribe.visitTranscript({ appointmentId: visit!.id, patientId: patient!.id }),
      ).rejects.toThrow(/not found/i);
      await expect(
        caller(outsider!).scribe.transcribeVisitSegment({
          ...first,
          clientKey: randomUUID(),
        }),
      ).rejects.toThrow();
      await expect(
        caller(frontDesk!).scribe.visitTranscript({ appointmentId: visit!.id, patientId: patient!.id }),
      ).rejects.toThrow();
      // A second device cannot start recording a visit that is being recorded.
      await expect(
        caller(admin!).scribe.transcribeVisitSegment({
          ...first,
          clientKey: randomUUID(),
          recordingKey: randomUUID(),
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      // Nor can it borrow the first device's recording.
      await expect(
        caller(admin!).scribe.transcribeVisitSegment({
          ...first,
          clientKey: randomUUID(),
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      expect(mocks.transcribeScribeSegment).toHaveBeenCalledTimes(2);

      // --- Drafting uses the chart -----------------------------------------
      mocks.draftScribeNote.mockResolvedValueOnce({
        subjective: "Not eating for three days.",
        objective: "T 39.1",
        assessment: "",
        plan: "Maropitant.",
      });
      await caller().scribe.draftVisitNote({ appointmentId: visit!.id, patientId: patient!.id });
      const draftInput = mocks.draftScribeNote.mock.calls[0]![0];
      expect(draftInput.transcript).toContain("Starting maropitant");
      expect(draftInput.chart.patient.name).toBe("Bella");
      // A chart opened before an update can still write its note.
      mocks.draftScribeNote.mockResolvedValueOnce({
        subjective: "Not eating for three days.",
        objective: "",
        assessment: "",
        plan: "",
      });
      expect(
        await caller().scribe.draftVisitNote({ appointmentId: visit!.id }),
      ).toMatchObject({ subjective: "Not eating for three days." });
      expect(draftInput.chart.allergies).toEqual([
        { allergen: "Penicillin", severity: "severe" },
      ]);
      // One the provider refused isn't counted with the day's two drafts.
      mocks.draftScribeNote.mockRejectedValueOnce(
        new APICallError({
          message: "Overloaded",
          url: "https://ai.example.com",
          requestBodyValues: {},
          statusCode: 529,
        }),
      );
      await expect(
        caller().scribe.draftVisitNote({ appointmentId: visit!.id }),
      ).rejects.toMatchObject({ message: "Could not draft the note. Try again." });
      const [drafts] = await db
        .select({ count: schema.rateLimitBuckets.count })
        .from(schema.rateLimitBuckets)
        .where(
          eq(
            schema.rateLimitBuckets.key,
            `scribe-included-draft:${practice!.id}:${visit!.id}`,
          ),
        );
      expect(drafts).toEqual({ count: 2 });

      // --- The phone link ----------------------------------------------------
      const phone = await caller().scribe.startPhoneRecording({
        appointmentId: visit!.id,
        patientId: patient!.id,
      });
      const token = phone.url.match(/\/scribe-capture\/([0-9a-f]{64})$/)?.[1];
      expect(token).toBeTruthy();
      const links = await db
        .select({ purpose: schema.captureSessions.purpose })
        .from(schema.captureSessions)
        .where(eq(schema.captureSessions.appointmentId, visit!.id));
      expect(links).toEqual([{ purpose: "scribe" }]);
      expect(
        (await caller().scribe.visitTranscript({ appointmentId: visit!.id, patientId: patient!.id }))
          .phoneRecording,
      ).toMatchObject({ connected: false });

      // A recording link cannot upload photos, and a made-up link is nothing.
      const asPhoto = await photoRoute.POST(
        new NextRequest(`http://localhost/api/capture/${token}`, {
          method: "POST",
          body: new FormData(),
        }),
        { params: Promise.resolve({ token: token! }) },
      );
      expect(asPhoto.status).toBe(404);
      expect((await phonePost("f".repeat(64), { action: "check" })).status).toBe(404);
      expect((await phonePost("not-a-token", { action: "check" })).status).toBe(404);

      // No device secret, no entry. The first phone to arrive owns the link.
      expect((await phonePost(token!, { action: "check" }, null)).status).toBe(400);
      expect((await phonePost(token!, { action: "check" })).status).toBe(200);
      expect((await phonePost(token!, { action: "check" })).status).toBe(200);
      expect((await phonePost(token!, { action: "check" }, DEVICE_B)).status).toBe(409);
      expect(
        (await phonePost(token!, { audio: AUDIO, clientKey: randomUUID() }, DEVICE_B))
          .status,
      ).toBe(409);
      expect((await phonePost(token!, { action: "finish" }, DEVICE_B)).status).toBe(409);
      expect(
        (await caller().scribe.visitTranscript({ appointmentId: visit!.id, patientId: patient!.id }))
          .phoneRecording,
      ).toMatchObject({ connected: true });

      // Malformed and oversized requests are refused before any AI call.
      expect((await phonePost(token!, "{not json")).status).toBe(400);
      expect(
        (await phonePost(token!, { audio: "aGVsbG8=", clientKey: randomUUID() })).status,
      ).toBe(400);
      expect(
        (await phonePost(token!, { audio: AUDIO, clientKey: randomUUID(), index: 1 }))
          .status,
      ).toBe(400);
      expect(
        (
          await phonePost(
            token!,
            JSON.stringify({
              audio: "A".repeat(SCRIBE_SEGMENT_MAX_BASE64_LENGTH + 8192),
              clientKey: randomUUID(),
            }),
          )
        ).status,
      ).toBe(413);
      // A refusal ends the recording; after this the phone sends it again.
      expect((await phoneCutShort(token!)).status).toBe(503);
      expect(mocks.transcribeScribeSegment).toHaveBeenCalledTimes(2);

      // While the chart was recording a moment ago, the phone has to wait.
      const tooSoon = await phonePost(token!, {
        audio: AUDIO,
        clientKey: randomUUID(),
      });
      expect(tooSoon.status).toBe(409);
      await db
        .update(schema.scribeRecordings)
        .set({ updatedAt: new Date(now - 10 * 60_000) })
        .where(eq(schema.scribeRecordings.recordingKey, recordingKey));

      mocks.transcribeScribeSegment.mockResolvedValueOnce(
        "Bland diet for five days.",
      );
      const sent = await phonePost(token!, { audio: AUDIO, clientKey: randomUUID() });
      expect(sent.status).toBe(200);
      // The phone learns that a part arrived, never what was said.
      const sentBody = await sent.text();
      expect(JSON.parse(sentBody)).toEqual({ ok: true, heardSpeech: true });
      expect(sentBody).not.toContain("Bland");
      expect((await segmentsFor(visit!.id)).at(-1)).toEqual({
        text: "Bland diet for five days.",
        source: "phone",
      });
      // The link is its own recording, whatever the phone claims.
      expect(
        (await recordingRows()).find((row) => row.source === "phone"),
      ).toMatchObject({ audioSeconds: 1, meteredMinutes: 1 });

      // --- A part still being transcribed when the note is finalized --------
      mocks.transcribeScribeSegment.mockImplementationOnce(async () => {
        await caller().records.createSoapNote({
          patientId: patient!.id,
          appointmentId: visit!.id,
          subjective: "Not eating for three days.",
          objective: "T 39.1",
          assessment: "Gastroenteritis",
          plan: "Maropitant.",
        });
        return "Words that arrived after the note was signed.";
      });
      const late = await phonePost(token!, { audio: AUDIO, clientKey: randomUUID() });
      expect(late.status).toBe(404);
      // Finalizing deleted the transcript, and the late part was not stored.
      expect(await segmentsFor(visit!.id)).toEqual([]);
      const after = await caller().scribe.visitTranscript({
        appointmentId: visit!.id,
        patientId: patient!.id,
      });
      expect(after).toMatchObject({ state: "finalized", phoneRecording: null });
      // The visit is still "in exam", but Scribe is done with it.
      await expect(
        caller().scribe.transcribeVisitSegment({
          ...first,
          clientKey: randomUUID(),
        }),
      ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
      await expect(
        caller().scribe.startPhoneRecording({ appointmentId: visit!.id, patientId: patient!.id }),
      ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
      await expect(
        caller().scribe.draftVisitNote({ appointmentId: visit!.id, patientId: patient!.id }),
      ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
      expect((await phonePost(token!, { action: "check" })).status).toBe(404);

      // --- Clean-up of transcripts a visit left behind ---------------------
      const twoDaysAgo = new Date(now - 48 * 60 * 60_000);
      const part = (appointmentId: string, createdAt: Date, text: string) => ({
        practiceId: practice!.id,
        appointmentId,
        createdBy: vet!.id,
        clientKey: randomUUID(),
        source: "browser",
        text,
        createdAt,
      });
      await db.insert(schema.scribeTranscriptSegments).values([
        part(staleVisit!.id, twoDaysAgo, "left behind"),
        // A long stay: its early part is old, but it is still being recorded.
        part(longVisit!.id, twoDaysAgo, "start of a long stay"),
        part(longVisit!.id, new Date(now), "still going"),
      ]);
      const removed = await withSystem(fixture.db, (tx) =>
        store.purgeStaleScribeTranscripts(tx),
      );
      expect(removed).toBe(1);
      expect(await segmentsFor(staleVisit!.id)).toEqual([]);
      expect((await segmentsFor(longVisit!.id)).map((s) => s.text)).toEqual([
        "start of a long stay",
        "still going",
      ]);

      // --- Turning Scribe off deletes what it held --------------------------
      await caller().scribe.startPhoneRecording({ appointmentId: longVisit!.id, patientId: patient!.id });
      expect(await caller(admin!).scribe.setEnabled({ enabled: false })).toEqual({
        enabled: false,
      });
      expect(await segmentsFor(longVisit!.id)).toEqual([]);
      const openLinks = await db
        .select({ id: schema.captureSessions.id })
        .from(schema.captureSessions)
        .where(
          and(
            eq(schema.captureSessions.practiceId, practice!.id),
            eq(schema.captureSessions.purpose, "scribe"),
            sql`${schema.captureSessions.deletedAt} is null`,
          ),
        );
      expect(openLinks).toEqual([]);
      await expect(
        caller().scribe.visitTranscript({ appointmentId: longVisit!.id, patientId: patient!.id }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      // Signing the note is audited by id alone.
      const signed = await db
        .select({
          entityType: schema.auditLog.entityType,
          changes: schema.auditLog.changes,
        })
        .from(schema.auditLog)
        .where(
          and(
            eq(schema.auditLog.practiceId, practice!.id),
            eq(schema.auditLog.action, "createSoapNote"),
          ),
        );
      expect(signed).toHaveLength(1);
      expect(signed[0]).toMatchObject({
        entityType: "records",
        changes: { patientId: patient!.id, appointmentId: visit!.id },
      });
      expect(Object.keys(signed[0]!.changes as object).sort()).toEqual([
        "appointmentId",
        "noteId",
        "patientId",
      ]);

      // Nothing said or written in any of this reached the audit trail.
      const trail = JSON.stringify(
        await db
          .select({ changes: schema.auditLog.changes })
          .from(schema.auditLog)
          .where(eq(schema.auditLog.practiceId, practice!.id)),
      ).toLowerCase();
      for (const spoken of [
        "bella",
        "maropitant",
        "bland",
        "eaten",
        "not eating",
        "gastroenteritis",
        "t 39.1",
      ]) {
        expect(trail).not.toContain(spoken);
      }
    } finally {
      process.env.DATABASE_URL = originalUrl;
      vi.unstubAllEnvs();
      await fixture.close();
    }
  }, 240_000);

  it("writes Scribe minutes and their usage record together, idempotently, with location-scaled overage", async () => {
    vi.stubEnv("HOSTED_BILLING_ENABLED", "true");
    const fixture = await disposableClinic();
    try {
      const { recordUsageEvent, practiceUsageSummary } = await import(
        "@/lib/billing/usage"
      );
      const recordings = await import("@/lib/scribe/recordings");
      const db = fixture.ownerDb;
      const now = Date.now();
      const [practice] = await db
        .insert(schema.practices)
        .values({
          name: "Synthetic Usage",
          country: "US",
          currency: "usd",
          taxRatePercent: "0.00",
          subscriptionTier: "cloud",
          billingStatus: "active",
          billingCadence: "month",
          usagePeriodStart: new Date(now - 24 * 60 * 60_000),
          usagePeriodEnd: new Date(now + 24 * 60 * 60_000),
          billedLocationQuantity: 2,
        })
        .returning();
      const [vet] = await db
        .insert(schema.users)
        .values({
          practiceId: practice!.id,
          role: "veterinarian",
          name: "Synthetic clinician",
          email: `${randomUUID()}@example.invalid`,
          passwordHash: "synthetic",
        })
        .returning();
      const usageRows = () =>
        db
          .select({
            sourceKey: schema.usageRecords.sourceKey,
            billable: schema.usageRecords.billableQuantity,
            overage: schema.usageRecords.overageQuantity,
          })
          .from(schema.usageRecords)
          .where(eq(schema.usageRecords.practiceId, practice!.id));

      // Two locations include 600 Scribe minutes; 598 are already used.
      const first = await withTenant(fixture.db, practice!.id, (tx) =>
        recordUsageEvent(tx, {
          practiceId: practice!.id,
          feature: "scribe_audio",
          sourceKey: "recording:seed:1",
          quantity: 598,
        }),
      );
      expect(first).toMatchObject({ limit: 600, overageQuantity: 0 });

      // The counter and its usage record commit together or not at all.
      const recordingKey = randomUUID();
      await expect(
        withTenant(fixture.db, practice!.id, async (tx) => {
          const added = await recordings.addRecordingAudio(tx, {
            practiceId: practice!.id,
            userId: vet!.id,
            appointmentId: null,
            recordingKey,
            source: "browser",
            seconds: 290,
          });
          await recordUsageEvent(tx, {
            practiceId: practice!.id,
            feature: "scribe_audio",
            sourceKey: `recording:${added!.recordingId}:${added!.audioSeconds}`,
            quantity: added!.minutesDue,
          });
          throw new Error("request failed after metering");
        }),
      ).rejects.toThrow("request failed after metering");
      expect(await recordings.findRecording(db, practice!.id, recordingKey)).toBeNull();
      expect(await usageRows()).toHaveLength(1);

      // 290 seconds is 5 minutes: 2 included, 3 over the allowance.
      const recordPart = () =>
        withTenant(fixture.db, practice!.id, async (tx) => {
          const added = await recordings.addRecordingAudio(tx, {
            practiceId: practice!.id,
            userId: vet!.id,
            appointmentId: null,
            recordingKey,
            source: "browser",
            seconds: 290,
          });
          return recordUsageEvent(tx, {
            practiceId: practice!.id,
            feature: "scribe_audio",
            sourceKey: `recording:${added!.recordingId}:290`,
            quantity: added!.minutesDue,
          });
        });
      await expect(recordPart()).resolves.toMatchObject({
        usedBefore: 598,
        usedAfter: 603,
        overageQuantity: 3,
      });

      // The same source key again is never counted twice.
      const replayKey = (await usageRows()).find((row) =>
        row.sourceKey.endsWith(":290"),
      )!.sourceKey;
      await expect(
        withTenant(fixture.db, practice!.id, (tx) =>
          recordUsageEvent(tx, {
            practiceId: practice!.id,
            feature: "scribe_audio",
            sourceKey: replayKey,
            quantity: 5,
          }),
        ),
      ).resolves.toBeNull();
      const rows = await usageRows();
      expect(rows).toHaveLength(2);
      expect(rows.reduce((sum, row) => sum + row.overage, 0)).toBe(3);

      const scribeSummary = async () => {
        const summary = await withTenant(fixture.db, practice!.id, (tx) =>
          practiceUsageSummary(tx, practice!.id),
        );
        return summary?.units.find((unit) => unit.unit === "scribe_minute");
      };

      // The subscription does not carry the overage prices yet, so nothing
      // above the allowance is charged and the clinic is shown no overage.
      expect(await scribeSummary()).toMatchObject({
        used: 603,
        limit: 600,
        overageUnits: 0,
        overageUsd: 0,
        warning: 0,
      });

      // Once it does, the same usage reads as overage.
      await db
        .update(schema.practices)
        .set({ usageMetersAttachedAt: new Date(now - 60 * 60_000) })
        .where(eq(schema.practices.id, practice!.id));
      expect(await scribeSummary()).toMatchObject({
        used: 603,
        limit: 600,
        overageUnits: 3,
        overageUsd: 0.09,
      });
    } finally {
      vi.unstubAllEnvs();
      await fixture.close();
    }
  }, 240_000);
});
