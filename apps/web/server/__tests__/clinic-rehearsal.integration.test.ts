import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  clients,
  patients,
  practices,
  users,
  vaccinationRecords,
  soapNotes,
  wellnessEnrollments,
  invoices,
} from "@openpims/db";
import { disposableClinic } from "./helpers/disposable-clinic";
import { rehearseClinic } from "@/lib/import/clinic-rehearsal";

vi.mock("@/lib/webhook-dispatcher", () => ({ dispatchWebhookEvent: vi.fn() }));
describe.skipIf(process.env.CLINIC_REHEARSAL_DB_TEST !== "1")(
  "Clinic switch on disposable PostgreSQL",
  () => {
    it("checks the source, previews, commits and replays reviewed owner, patient and history imports", async () => {
      const fixture = await disposableClinic();
      const original = process.env.DATABASE_URL;
      process.env.DATABASE_URL = fixture.appUrl;
      try {
        const { dataRouter } = await import("../routers/data");
        const [clinic] = await fixture.ownerDb
          .insert(practices)
          .values({ name: "Synthetic switch clinic" })
          .returning();
        const [admin] = await fixture.ownerDb
          .insert(users)
          .values({
            practiceId: clinic!.id,
            name: "Synthetic Admin",
            email: randomUUID() + "@example.invalid",
            passwordHash: "synthetic-not-a-login",
            role: "admin",
          })
          .returning();
        const caller = dataRouter.createCaller({
          db: fixture.db,
          session: {
            expires: "2099-01-01",
            user: {
              id: admin!.id,
              practiceId: clinic!.id,
              name: admin!.name,
              email: admin!.email,
              role: admin!.role,
            },
          },
        });
        const sources = {
          clients: {
            expected: "2",
            csv: "Client ID,First Name,Last Name\nc1,One,Family\nc2,Two,Family",
          },
          patients: {
            expected: "2",
            csv: "Patient ID,Client ID,Name,Species\np1,c1,Sam,Dog\np2,c2,Sam,Cat",
          },
          vaccinations: {
            expected: "1",
            csv: "Patient ID,Vaccine,Date Given\np1,Test,2024-03-04",
          },
          notes: {
            expected: "1",
            csv: "Patient ID,Visit Date,Subjective\np2,2024-03-05,Synthetic history",
          },
          wellness: {
            expected: "1",
            csv: "Enrollment ID,Patient ID,Plan,Interval,Amount\nw1,p2,Standard,monthly,30.50",
          },
          balances: { expected: "1", csv: "Client ID,Balance\nc1,11.02" },
        };
        expect(
          rehearseClinic(sources, {
            monthly: "30.50",
            annual: "0",
            balances: "11.02",
          }).ready,
        ).toBe(true);
        for (const [source, run] of [
          [sources.clients, caller.importClientsCsv],
          [sources.patients, caller.importPatientsCsv],
          [sources.vaccinations, caller.importVaccinationsCsv],
          [sources.notes, caller.importSoapNotesCsv],
        ] as const) {
          const input = {
            csv: source.csv,
            source: "ezyvet",
            migrationProtocol: "reviewed-v1" as const,
          };
          const preview = await run({ ...input, dryRun: true });
          expect(preview.errors).toEqual([]);
          if (!("previewToken" in preview) || !preview.previewToken)
            throw new Error("Missing preview token");
          const commit = {
            ...input,
            previewToken: preview.previewToken,
            dryRun: false,
          };
          await expect(run(commit)).resolves.toMatchObject({
            imported: Number(source.expected),
          });
          await expect(run(commit)).resolves.toMatchObject({
            alreadyCommitted: true,
          });
          await expect(run({ ...input, dryRun: true })).resolves.toMatchObject({
            willInsert: 0,
          });
        }
        const owners = await fixture.ownerDb.select().from(clients);
        const pets = await fixture.ownerDb.select().from(patients);
        expect(owners).toHaveLength(2);
        expect(pets).toHaveLength(2);
        const dog = pets.find((p) => p.species === "canine")!;
        const cat = pets.find((p) => p.species === "feline")!;
        expect(dog.clientId).not.toBe(cat.clientId);
        expect(
          await fixture.ownerDb
            .select({ id: vaccinationRecords.patientId })
            .from(vaccinationRecords),
        ).toEqual([{ id: dog.id }]);
        expect(
          await fixture.ownerDb
            .select({ id: soapNotes.patientId })
            .from(soapNotes),
        ).toEqual([{ id: cat.id }]);
        expect(
          await fixture.ownerDb.select().from(wellnessEnrollments),
        ).toHaveLength(0);
        expect(await fixture.ownerDb.select().from(invoices)).toHaveLength(0);
      } finally {
        process.env.DATABASE_URL = original;
        await fixture.close();
      }
    }, 180_000);
  },
);
