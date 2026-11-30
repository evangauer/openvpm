import { db } from "@openpims/db/client";
import { withSystem } from "@/lib/tenant-db";
import { loadPortalRecoveryContact, verifyPortalRecoveryContext } from "@/lib/portal/recovery";
import { portalClinicPhoneHref } from "@/lib/portal/contact";
export const dynamic = "force-dynamic";

export default async function PortalHelp({ searchParams }: { searchParams: Promise<{ clinic?: string | string[] }> }) {
  const { clinic: context } = await searchParams;
  let clinic: Awaited<ReturnType<typeof loadPortalRecoveryContact>> = null;
  if (verifyPortalRecoveryContext(context)) {
    try { clinic = await withSystem(db, tx => loadPortalRecoveryContact(tx, context)); }
    catch { console.error("[portal-help] Clinic contact temporarily unavailable"); }
  }
  const phone = clinic?.phone?.trim(), email = clinic?.email?.trim();
  const phoneHref = portalClinicPhoneHref(phone);
  const emailHref = email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? `mailto:${encodeURIComponent(email)}` : null;
  return <section className="mx-auto max-w-md space-y-5 rounded-2xl border p-6">
    <h1 className="text-2xl font-semibold">Get a new portal link</h1>
    <p>This private link may have expired, already been used, or been replaced. Ask your clinic for a new one-time link. If you already opened it on this device, you can also return to your current portal session.</p>
    {clinic ? <div className="space-y-3" aria-label="Clinic contact">
      <h2 className="font-semibold break-words">{clinic.name}</h2>
      {phone ? <p className="break-words">Phone: {phoneHref ? <a className="inline-flex min-h-11 items-center underline" href={phoneHref}>{phone}</a> : phone}</p> : null}
      {email ? <p className="break-words">Email: {emailHref ? <a className="inline-flex min-h-11 items-center underline" href={emailHref}>{email}</a> : email}</p> : null}
      {!phone && !email ? <p>Use the clinic contact details on your appointment confirmation or invoice.</p> : null}
    </div> : <p>Use the clinic phone number or email on your appointment confirmation, invoice, or the clinic's website.</p>}
    <a className="inline-flex min-h-11 items-center underline" href="/portal">Return to portal</a>
    <p className="text-sm text-muted-foreground">This page does not send a message or change access to any household's records.</p>
  </section>;
}
