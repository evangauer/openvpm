import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import * as schema from "../../../../packages/db/schema/index";
import { disposableClinic } from "./helpers/disposable-clinic";
import { hashPortalSessionToken } from "@/lib/portal/tokens";
vi.mock("@/lib/rate-limit", () => ({ rateLimit: vi.fn(async () => ({ success: true })) }));
const run = process.env.VISIBLE_MESSAGES_DB_INTEGRATION === "1" ? describe.sequential : describe.skip;
run("visible message acknowledgments with real sessions and restricted RLS", () => {
  it("changes only explicit eligible rows, preserves replay timestamps and rejects other households/roles", async () => {
    const f = await disposableClinic();
    try {
      const [practice, foreignPractice] = await f.ownerDb.insert(schema.practices).values([{ name: "Fictional Messages", timezone: "UTC" }, { name: "Foreign Fictional", timezone: "UTC" }]).returning();
      const [a,b,c,deletedClient] = await f.ownerDb.insert(schema.clients).values([
        { practiceId: practice!.id, firstName: "Casey", lastName: "Fictional" },
        { practiceId: practice!.id, firstName: "Other", lastName: "Household" },
        { practiceId: foreignPractice!.id, firstName: "Foreign", lastName: "Household" },
        { practiceId: practice!.id, firstName: "Archived", lastName: "Household", deletedAt: new Date() },
      ]).returning();
      const [desk] = await f.ownerDb.insert(schema.users).values({ practiceId: practice!.id, name: "Fictional Desk", email: "desk@example.invalid", passwordHash: "not-a-login", role: "front_desk" }).returning();
      const tokens = [a,b,c].map(() => randomBytes(32).toString("hex"));
      const sessions = await f.ownerDb.insert(schema.portalSessions).values([a,b,c].map((client,i) => ({ practiceId: client!.practiceId, clientId: client!.id, tokenHash: hashPortalSessionToken(tokens[i]!), expiresAt: new Date(Date.now()+3600000) }))).returning();
      const base = { practiceId: practice!.id, clientId: a!.id, channel: "portal" as const, direction: "outbound" as const, status: "sent" as const, content: "Fictional persisted message" };
      const oldRead = new Date("2026-01-01T12:00:00Z");
      const rows = await f.ownerDb.insert(schema.communications).values([
        base, base, { ...base, direction: "inbound" }, { ...base, direction: "inbound" },
        { ...base, channel: "email" }, { ...base, channel: "sms" }, { ...base, deletedAt: new Date() },
        { ...base, status: "read", readAt: oldRead }, { ...base, clientId: b!.id },
        { ...base, practiceId: foreignPractice!.id, clientId: c!.id },
        { ...base, clientId: b!.id, direction: "inbound" },
        { ...base, practiceId: foreignPractice!.id, clientId: c!.id, direction: "inbound" },
        { ...base, direction: "inbound", deletedAt: new Date() },
      ]).returning();
      const [{ portalRouter }, { communicationsRouter }] = await Promise.all([import("../routers/portal"), import("../routers/communications")]);
      const owner = (i = 0) => portalRouter.createCaller({ db: f.db, portalSessionToken: tokens[i], ip: "127.0.0.1" } as never);
      const staff = (role = "front_desk", practiceId = practice!.id) => communicationsRouter.createCaller({ db: f.db, session: { user: { ...desk, role, practiceId } } } as never);
      const readRows = () => f.ownerDb.select().from(schema.communications);
      const initial = await readRows();
      const fetched = await owner().getMessages({});
      expect(fetched.items.map(row => row.id)).toEqual(expect.arrayContaining(rows.slice(0,4).map(row => row.id)));
      expect(fetched.items.map(row => row.id)).not.toEqual(expect.arrayContaining([rows[8]!.id]));
      expect(await readRows()).toEqual(initial);
      const negatives = rows.slice(2).map(row => row.id);
      expect(await owner().markMessagesRead({ messageIds: [rows[0]!.id,...negatives] })).toEqual({ success: true, updated: 1 });
      const after = await readRows();
      expect(after.find(row => row.id===rows[0]!.id)?.readAt).toBeInstanceOf(Date);
      for (const original of initial.slice(1)) expect(after.find(row => row.id===original.id)?.readAt).toEqual(original.readAt);
      expect(await owner().markMessagesRead({ messageIds: [rows[0]!.id] })).toMatchObject({ updated: 0 });
      expect((await readRows()).find(row=>row.id===rows[0]!.id)?.readAt).toEqual(after.find(row=>row.id===rows[0]!.id)?.readAt);
      expect(await owner(1).markMessagesRead({ messageIds: [rows[1]!.id] })).toMatchObject({ updated: 0 });
      expect(await owner(2).markMessagesRead({ messageIds: [rows[1]!.id] })).toMatchObject({ updated: 0 });
      const staffIds = [rows[2]!.id, rows[0]!.id, ...rows.slice(4).map(row => row.id)];
      await expect(staff("viewer").markClientRead({ clientId:a!.id, messageIds:staffIds })).rejects.toMatchObject({ code:"FORBIDDEN" });
      await expect(staff().markClientRead({ clientId:c!.id, messageIds:staffIds })).rejects.toMatchObject({ code:"NOT_FOUND" });
      await expect(staff().markClientRead({ clientId:deletedClient!.id, messageIds:staffIds })).rejects.toMatchObject({ code:"NOT_FOUND" });
      expect(await staff().markClientRead({ clientId:a!.id, messageIds:staffIds })).toEqual({ ok:true, updated:1 });
      const staffAfter = await readRows();
      expect(staffAfter.find(row=>row.id===rows[2]!.id)?.readAt).toBeInstanceOf(Date);
      for (const original of after.filter(row=>row.id!==rows[2]!.id)) expect(staffAfter.find(row=>row.id===original.id)?.readAt).toEqual(original.readAt);
      expect(await staff().markClientRead({ clientId:a!.id, messageIds:staffIds })).toMatchObject({ updated:0 });
      const conversations = await staff().listConversations({ inboxFilter:"all", limit:50, offset:0 });
      expect(Number(conversations.items.find(row=>row.clientId===a!.id)?.unreadCount)).toBe(1);
      await f.ownerDb.update(schema.portalSessions).set({ revokedAt: new Date() }).where(eq(schema.portalSessions.id,sessions[0]!.id));
      await expect(owner().markMessagesRead({ messageIds:[rows[1]!.id] })).rejects.toMatchObject({code:"UNAUTHORIZED"});
      await f.ownerDb.update(schema.portalSessions).set({ expiresAt:new Date(Date.now()-1000) }).where(eq(schema.portalSessions.id,sessions[1]!.id));
      await expect(owner(1).getMessages({})).rejects.toMatchObject({code:"UNAUTHORIZED"});
      expect((await readRows()).find(row=>row.id===rows[1]!.id)?.readAt).toBeNull();
    } finally { await f.close(); }
  },180000);
});
