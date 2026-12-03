import { randomUUID } from "node:crypto";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "@openpims/db";
import type { Database } from "@openpims/db/client";
import { withSystem, withTenant } from "@/lib/tenant-db";
import { livePublicForm } from "@/lib/forms/live";
import { STARTER_FORMS } from "@/lib/forms";
import {
  remainingPreviewAllotments,
  reservePreview,
  verifyPreviewRecipient,
} from "../preview-reservations";
import {
  PREVIEW_ENDED,
  PREVIEW_LIMITS,
  PREVIEW_VERIFY_ADMIN,
  previewLimitMessage,
  type PreviewResource,
} from "../preview-allotments";

// Point explicitly at an already-migrated disposable database with RLS applied.
const url = process.env.PREVIEW_ALLOTMENT_TEST_DATABASE_URL;
describe.skipIf(!url)("preview reservations in Postgres", () => {
  const id = randomUUID(),
    other = randomUUID(),
    formId = randomUUID();
  const token = randomUUID().replaceAll("-", "");
  const link = `test-${randomUUID()}`;
  const address = `owner-${id}@example.invalid`;
  let pool: ReturnType<typeof postgres>, db: Database;

  function tenant<T>(practiceId: string, work: (tx: Database) => Promise<T>) {
    return withTenant(db, practiceId, async (tx) => {
      await tx.execute(sql`set local role openpims_app`);
      return work(tx);
    });
  }
  beforeAll(async () => {
    const target = new URL(url!);
    if (
      !["localhost", "127.0.0.1"].includes(target.hostname) ||
      !/^\/ovpm_preview_allots_/.test(target.pathname)
    ) {
      throw new Error("Use a local disposable ovpm_preview_allots_ database");
    }
    pool = postgres(url!, { max: 6 });
    db = drizzle(pool, { schema });
    await withSystem(db, async (tx) => {
      await tx.insert(schema.practices).values(
        [id, other].map((practiceId) => ({
          id: practiceId,
          name: "Synthetic Preview Clinic",
          previewEndsAt: new Date(Date.now() + 3600000),
        })),
      );
      await tx
        .insert(schema.users)
        .values({
          practiceId: id,
          name: "Synthetic registrar",
          email: `admin-${id}@example.invalid`,
          passwordHash: "fixture",
          role: "admin",
        });
      await tx
        .insert(schema.clients)
        .values({
          practiceId: id,
          firstName: "Synthetic",
          lastName: "Owner",
          email: address,
        });
      const definition = STARTER_FORMS.find(
        (item) => item.form.use === "link",
      )!.form;
      await tx
        .insert(schema.forms)
        .values({
          practiceId: id,
          id: formId,
          linkId: link,
          name: definition.name,
          definition,
          status: "published",
          publishedAt: new Date(),
        });
    });
  });
  beforeEach(() => {
    vi.stubEnv("HOSTED_BILLING_ENABLED", "true");
    vi.stubEnv("HOSTED_PREVIEW_ALLOTMENTS_ENABLED", "true");
  });
  afterEach(() => vi.unstubAllEnvs());
  afterAll(async () => {
    if (!pool) return;
    try {
      await withSystem(db, async (tx) => {
        for (const practiceId of [id, other]) {
          for (const table of [
            schema.previewReservations,
            schema.forms,
            schema.clients,
            schema.users,
          ]) {
            await tx.delete(table).where(eq(table.practiceId, practiceId));
          }
          await tx
            .delete(schema.practices)
            .where(eq(schema.practices.id, practiceId));
        }
      });
    } finally {
      await pool.end();
    }
  });

  it.each(Object.keys(PREVIEW_LIMITS) as PreviewResource[])(
    "serializes the last %s unit and accepts an identical retry",
    async (resource) => {
      const key = randomUUID();
      const fill = () =>
        tenant(other, (tx) =>
          reservePreview(
            tx,
            other,
            resource,
            PREVIEW_LIMITS[resource] - 1,
            key,
          ),
        );
      await fill();
      await fill();
      const race = await Promise.allSettled(
        Array.from({ length: 4 }, () =>
          tenant(other, (tx) => reservePreview(tx, other, resource)),
        ),
      );
      expect(
        race.filter((result) => result.status === "fulfilled"),
      ).toHaveLength(1);
      for (const result of race)
        if (result.status === "rejected")
          expect(result.reason.message).toBe(previewLimitMessage(resource));
      expect(
        (await tenant(other, (tx) => remainingPreviewAllotments(tx, other)))[
          resource
        ],
      ).toBe(0);
      expect(
        await tenant(id, (tx) =>
          tx
            .select()
            .from(schema.previewReservations)
            .where(eq(schema.previewReservations.practiceId, other)),
        ),
      ).toEqual([]);
    },
  );

  it("requires the original registrar and an eligible client of the same clinic", async () => {
    const verify = (email: string) =>
      tenant(id, (tx) => verifyPreviewRecipient(tx, id, email));
    await withSystem(db, (tx) =>
      tx
        .insert(schema.users)
        .values({
          practiceId: id,
          name: "Another admin",
          role: "admin",
          email: `second-${id}@example.invalid`,
          emailVerifiedAt: new Date(),
          passwordHash: "fixture",
        }),
    );
    await expect(verify(address)).rejects.toThrow(PREVIEW_VERIFY_ADMIN);
    await withSystem(db, (tx) =>
      tx
        .update(schema.users)
        .set({ emailVerifiedAt: new Date() })
        .where(
          and(
            eq(schema.users.practiceId, id),
            eq(schema.users.email, `admin-${id}@example.invalid`),
          ),
        ),
    );
    await expect(verify(address.toUpperCase())).resolves.toBeUndefined();
    await withSystem(db, (tx) =>
      tx
        .insert(schema.clients)
        .values({
          practiceId: other,
          firstName: "Other",
          lastName: "Owner",
          email: "another@example.invalid",
        }),
    );
    await expect(verify("another@example.invalid")).rejects.toThrow(
      "client records",
    );
    await expect(verify("missing@example.invalid")).rejects.toThrow(
      "client records",
    );
  });

  it("resolves only issued links in preview and preserves them after conversion", async () => {
    const read = (value: string) =>
      withSystem(db, (tx) => livePublicForm(tx, value));
    expect(await read(link)).toBeNull();
    expect(await read(`${link}.${token}`)).toBeNull();
    await tenant(id, (tx) =>
      reservePreview(tx, id, "forms", 1, `${formId}:${token}`),
    );
    expect((await read(`${link}.${token}`))?.requestId).toBe(token);
    vi.stubEnv("HOSTED_PREVIEW_ALLOTMENTS_ENABLED", "false");
    expect(await read(`${link}.${token}`)).toBeNull();
    vi.stubEnv("HOSTED_BILLING_ENABLED", "false");
    expect(await read(link)).toBeTruthy();
    vi.stubEnv("HOSTED_BILLING_ENABLED", "true");
    vi.stubEnv("HOSTED_PREVIEW_ALLOTMENTS_ENABLED", "true");
    await withSystem(db, (tx) =>
      tx
        .update(schema.practices)
        .set({ previewEndsAt: new Date(0) })
        .where(eq(schema.practices.id, id)),
    );
    expect(await read(`${link}.${token}`)).toBeNull();
    for (const resource of Object.keys(PREVIEW_LIMITS) as PreviewResource[]) {
      await expect(
        tenant(id, (tx) => reservePreview(tx, id, resource)),
      ).rejects.toThrow(PREVIEW_ENDED);
    }
    await withSystem(db, (tx) =>
      tx
        .update(schema.practices)
        .set({
          billingStatus: "trialing",
          trialEndsAt: new Date(Date.now() + 86400000),
        })
        .where(eq(schema.practices.id, id)),
    );
    expect(await read(link)).toBeTruthy();
    expect(await read(`${link}.${token}`)).toBeTruthy();
    expect(await tenant(id, (tx) => reservePreview(tx, id, "ai"))).toBe(false);
  });
});
