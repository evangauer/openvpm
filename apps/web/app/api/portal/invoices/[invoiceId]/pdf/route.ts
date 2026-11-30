import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { db } from "@openpims/db/client";
import { withSystem } from "@/lib/tenant-db";
import {
  portalSessionTokenFromCookie,
  resolvePortalSession,
} from "@/lib/portal/session";
import { portalRateLimitKey } from "@/lib/portal/tokens";
import { rateLimit } from "@/lib/rate-limit";
import {
  loadOwnerInvoice,
  ownerInvoicePdfData,
} from "@/lib/billing/owner-invoice";
export const dynamic = "force-dynamic";
const headers = {
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
};
const denied = () =>
  NextResponse.json({ error: "Invoice unavailable" }, { status: 404, headers });
export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ invoiceId: string }> },
) {
  const { invoiceId } = await params,
    token = portalSessionTokenFromCookie(req.headers.get("cookie"));
  if (!token || !z.string().guid().safeParse(invoiceId).success)
    return denied();
  if (
    !(
      await rateLimit({
        key: portalRateLimitKey("portal-invoice-pdf", token),
        limit: 60,
        windowMs: 60_000,
      })
    ).success
  )
    return NextResponse.json(
      { error: "Please wait before trying again." },
      { status: 429, headers },
    );
  return withSystem(db, async (tx) => {
    const session = await resolvePortalSession(tx, token);
    if (!session) return denied();
    let invoice;
    try {
      invoice = await loadOwnerInvoice(tx, session.client, invoiceId);
    } catch {
      return denied();
    }
    const { generateInvoicePdf } = await import("@/lib/pdf");
    const pdf = generateInvoicePdf(ownerInvoicePdfData(invoice));
    return new NextResponse(Buffer.from(pdf.output("arraybuffer")), {
      headers: {
        ...headers,
        "Content-Type": "application/pdf",
        "Content-Disposition": `attachment; filename="invoice.pdf"`,
      },
    });
  });
}
