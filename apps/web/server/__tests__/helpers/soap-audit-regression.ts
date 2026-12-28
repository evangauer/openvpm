import { randomUUID } from "node:crypto";
import { expect } from "vitest";
import { eq } from "drizzle-orm";
import { auditLog, soapNoteAddenda } from "@openpims/db";
import { createRouter } from "../../trpc";
import type { DisposableClinic } from "./disposable-clinic";
import type { runGoldenClinic } from "./golden-clinic";

export async function runSoapAuditRegression(
  fixture: DisposableClinic,
  clinic: Awaited<ReturnType<typeof runGoldenClinic>>,
) {
  const { recordsRouter } = await import("../../routers/records");
  const router = createRouter({ records: recordsRouter });
  const { records } = router.createCaller(clinic.context());
  const patientId = clinic.patient.id;
  const noteId = clinic.soap.id;
  const addendum = {
    patientId,
    noteId,
    operationId: randomUUID(),
    content: "Synthetic private addendum",
  };
  await expect(
    records.addSoapNoteAddendum({
      ...addendum,
      content: "Pending [inaudible]",
    }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });

  // Failure to record the audit must undo the addendum, even though the
  // resolver's savepoint has already succeeded when the middleware runs.
  await fixture.owner`create function reject_soap_audit() returns trigger language plpgsql
    as $$ begin raise exception 'Synthetic audit failure'; end $$`;
  await fixture.owner`create trigger reject_soap_audit before insert on audit_log
    for each row when (new.action = 'addSoapNoteAddendum')
    execute function reject_soap_audit()`;
  await expect(records.addSoapNoteAddendum(addendum)).rejects.toThrow();
  expect(await fixture.ownerDb.select().from(soapNoteAddenda)).toHaveLength(0);
  await fixture.owner`drop trigger reject_soap_audit on audit_log`;

  const saved = await records.addSoapNoteAddendum(addendum);
  expect(saved.content).toBe(addendum.content);
  const reason = "Synthetic private correction reason";
  const replacement = {
    patientId,
    sourceNoteId: noteId,
    operationId: randomUUID(),
    reason,
    plan: "Synthetic private replacement plan",
  };
  await expect(
    records.replaceSoapNote({ ...replacement, plan: "Pending [confirm]" }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  const correction = await records.markSoapNoteEnteredInError({
    patientId,
    recordId: noteId,
    reason,
  });
  const updated = await records.replaceSoapNote(replacement);
  expect(updated.plan).toBe(replacement.plan);
  expect((await records.replaceSoapNote(replacement)).id).toBe(updated.id);

  const audits = await fixture.ownerDb
    .select()
    .from(auditLog)
    .where(eq(auditLog.practiceId, clinic.practice.id));
  const rows = (action: string) =>
    audits.filter(
      (row) => row.entityType === "records" && row.action === action,
    );
  const actor = { userId: clinic.doctor.id };
  expect(rows("addSoapNoteAddendum")).toEqual([
    expect.objectContaining({
      ...actor,
      entityId: saved.id,
      changes: { patientId, noteId },
    }),
  ]);
  expect(rows("markSoapNoteEnteredInError")).toEqual([
    expect.objectContaining({
      ...actor,
      entityId: correction.id,
      changes: { patientId, noteId, replayed: false },
    }),
  ]);
  expect(rows("replaceSoapNote")).toHaveLength(2);
  for (const replayed of [true, false]) {
    expect(rows("replaceSoapNote")).toContainEqual(
      expect.objectContaining({
        ...actor,
        entityId: updated.id,
        changes: {
          patientId,
          appointmentId: clinic.appointment.id,
          noteId: updated.id,
          sourceNoteId: noteId,
          replayed,
        },
      }),
    );
  }
  expect(rows("saveSoapDraft")).toHaveLength(2);
  for (const outcome of ["saved", "already_finalized"]) {
    expect(rows("saveSoapDraft")).toContainEqual(
      expect.objectContaining({
        ...actor,
        entityId: noteId,
        changes: {
          patientId,
          appointmentId: clinic.appointment.id,
          noteId,
          outcome,
          revision: clinic.soap.revision,
        },
      }),
    );
  }
  const serialized = JSON.stringify(audits);
  for (const text of [
    "Synthetic examination",
    "Attempt to overwrite signed note",
    addendum.content,
    reason,
    replacement.plan,
  ])
    expect(serialized).not.toContain(text);
}
