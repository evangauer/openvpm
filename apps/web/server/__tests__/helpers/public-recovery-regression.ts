import { and, eq } from "drizzle-orm";
import { expect } from "vitest";
import {
  appointmentTypes,
  bookingPages,
  communications,
  portalSessions,
  practices,
} from "@openpims/db";
import {
  generatePortalSessionToken,
  hashPortalSessionToken,
} from "@/lib/portal/tokens";
import type { TRPCContext } from "../../trpc";
import type { DisposableClinic } from "./disposable-clinic";
import type { runGoldenClinic } from "./golden-clinic";

// Real restricted app role and a revocable portal session established before
// the hold. Only the caller's external webhook provider is stubbed.
export async function runPublicRecoveryRegression(
  fixture: DisposableClinic,
  clinic: Awaited<ReturnType<typeof runGoldenClinic>>,
) {
  const { bookingRouter } = await import("../../routers/booking");
  const { portalRouter } = await import("../../routers/portal");
  const { ownerDb, owner, db } = fixture;
  const practiceId = clinic.practice.id;
  const slug = "synthetic-recovery";
  const [type] = await ownerDb
    .insert(appointmentTypes)
    .values({
      practiceId,
      name: "Exam",
      durationMinutes: 30,
    })
    .returning();
  const typeId = type!.id;
  await ownerDb.insert(bookingPages).values({
    practiceId,
    slug,
    published: true,
    config: {
      hours: Array(7).fill({ open: "08:00", close: "18:00" }),
      bookableTypeIds: [typeId],
      allowNewClients: true,
      leadTimeMinutes: 0,
    },
  });
  const portalSessionToken = generatePortalSessionToken();
  const lastSeenAt = new Date(Date.now() - 10 * 60_000);
  const [session] = await ownerDb
    .insert(portalSessions)
    .values({
      practiceId,
      clientId: clinic.client.id,
      tokenHash: hashPortalSessionToken(portalSessionToken),
      lastSeenAt,
      expiresAt: new Date(Date.now() + 3600000),
    })
    .returning({ id: portalSessions.id });
  const [message] = await ownerDb
    .insert(communications)
    .values({
      practiceId,
      clientId: clinic.client.id,
      channel: "portal",
      direction: "outbound",
      content: "Synthetic clinic message",
      status: "sent",
    })
    .returning({ id: communications.id });
  const portalState = async () => {
    const [state] = await ownerDb
      .select({
        lastSeenAt: portalSessions.lastSeenAt,
        status: communications.status,
        readAt: communications.readAt,
      })
      .from(portalSessions)
      .innerJoin(
        communications,
        and(
          eq(communications.practiceId, portalSessions.practiceId),
          eq(communications.clientId, portalSessions.clientId),
        ),
      )
      .where(
        and(
          eq(portalSessions.id, session!.id),
          eq(communications.id, message!.id),
        ),
      );
    return state!;
  };
  const context: TRPCContext = { db, session: null, ip: "198.51.100.6" };
  const booking = bookingRouter.createCaller(context);
  const portal = portalRouter.createCaller({ ...context, portalSessionToken });
  const date = new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10);
  const request = {
    slug,
    date,
    typeId,
    time: "10:00",
    reason: "Exam",
    contact: {
      firstName: "Synthetic",
      lastName: "New",
      email: "new@example.invalid",
    },
    pet: { name: "Synthetic Pet", species: "feline" as const },
  };
  const portalRequest = {
    patientId: clinic.patient.id,
    typeId,
    preferredDate: date,
    preferredTime: "14:00",
    reason: "Exam",
  };
  const counts = async () =>
    Array.from(
      await owner`
    select (select count(*) from clients) as clients,
           (select count(*) from patients) as patients,
           (select count(*) from appointments) as appointments,
           (select count(*) from communications) as messages,
           (select count(*) from form_submissions) as submissions`,
    );

  await booking.getPage({ slug });
  const before = await counts();
  await ownerDb
    .update(practices)
    .set({
      recoveryHold: true,
      recoveryHoldReason: "Synthetic drill",
      recoveryHoldSetAt: new Date(),
    })
    .where(eq(practices.id, practiceId));

  const unavailable = { code: "NOT_FOUND" };
  await expect(booking.getPage({ slug })).rejects.toMatchObject(unavailable);
  await expect(
    booking.availableSlots({ slug, date, typeId }),
  ).rejects.toMatchObject(unavailable);
  await expect(booking.book(request)).rejects.toMatchObject(unavailable);
  const paused = { code: "FORBIDDEN" };
  await expect(portal.requestAppointment(portalRequest)).rejects.toMatchObject(
    paused,
  );
  await expect(portal.createMessage({ content: "Held" })).rejects.toMatchObject(
    paused,
  );
  await expect(portal.markMessagesRead({})).rejects.toMatchObject(paused);
  await expect(portal.getMessages({})).resolves.toHaveProperty("items");
  expect(await counts()).toEqual(before);
  expect(await portalState()).toMatchObject({
    lastSeenAt,
    status: "sent",
    readAt: null,
  });

  await ownerDb
    .update(practices)
    .set({
      recoveryHold: false,
      recoveryHoldReleasedAt: new Date(),
    })
    .where(eq(practices.id, practiceId));
  await expect(portal.markMessagesRead({})).resolves.toMatchObject({
    updated: 1,
  });
  const resumed = await portalState();
  expect(resumed.lastSeenAt.getTime()).toBeGreaterThan(lastSeenAt.getTime());
  expect(resumed.status).toBe("read");
  expect(resumed.readAt).toBeInstanceOf(Date);
  // Leave each write transaction open while a separate connection tries to
  // acquire the lock a hold update needs. NO KEY UPDATE is compatible with
  // ordinary foreign-key locks, so those alone cannot make this test pass.
  const expectHoldToWait = async () => {
    await expect(owner`
      select id from practices where id = ${practiceId} for no key update nowait
    `).rejects.toMatchObject({ code: "55P03" });
  };
  await db.transaction(async (tx) => {
    const caller = bookingRouter.createCaller({
      ...context,
      db: tx as unknown as TRPCContext["db"],
    });
    await expect(caller.book(request)).resolves.toMatchObject({
      success: true,
    });
    await expectHoldToWait();
  });
  await db.transaction(async (tx) => {
    const caller = portalRouter.createCaller({
      ...context,
      portalSessionToken,
      db: tx as unknown as TRPCContext["db"],
    });
    await expect(
      caller.createMessage({ content: "Reopened" }),
    ).resolves.toMatchObject({ success: true });
    await expectHoldToWait();
  });
  await expect(portal.requestAppointment(portalRequest)).resolves.toMatchObject(
    { success: true },
  );
}
