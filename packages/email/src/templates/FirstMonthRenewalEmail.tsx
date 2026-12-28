import * as React from "react";
import { Section } from "@react-email/components";
import { EmailLayout } from "../components/EmailLayout";
import { Button } from "../components/Button";
import { InfoCard } from "../components/InfoCard";
import { Heading, Paragraph, Label, Stat } from "../components/Typography";
import type { Brand } from "../brand";

export interface FirstMonthRenewalEmailProps {
  brand: Brand;
  practiceName: string;
  amount: string; // first charge at the regular price, e.g. "$198.00"
  renewalDate: string; // e.g. "January 21, 2027"
  breakdown: string; // e.g. "2 locations × $99.00 a month"
  billingUrl: string;
  /** The second notice, a few days before the charge. */
  finalReminder?: boolean;
}

export function firstMonthRenewalSubject(
  p: Pick<FirstMonthRenewalEmailProps, "amount" | "renewalDate" | "finalReminder">,
): string {
  const terms = `OpenVPM plan renews on ${p.renewalDate} for ${p.amount}`;
  return p.finalReminder ? `Reminder: your ${terms}` : `Your ${terms}`;
}

/**
 * Sent before a low first month turns into the regular price: what the next
 * charge is, when it happens, and how to stop it. This is a billing notice, so
 * it goes out whatever the clinic's marketing email choice is.
 */
export function FirstMonthRenewalEmail({
  brand,
  practiceName,
  amount,
  renewalDate,
  breakdown,
  billingUrl,
}: FirstMonthRenewalEmailProps) {
  return (
    <EmailLayout
      brand={brand}
      preview={`Your next charge is ${amount} on ${renewalDate}. Cancel before then and your plan won't renew.`}
      recipientReason={`This address is the OpenVPM billing contact for ${practiceName}.`}
    >
      <Heading>Your first month ends on {renewalDate}</Heading>
      <Paragraph>
        Hi {practiceName}, your OpenVPM Cloud plan will renew on{" "}
        <strong>{renewalDate}</strong> at the regular monthly price. We&apos;ll
        charge the payment method you have on file.
      </Paragraph>

      <InfoCard tone="brand">
        <Label>Next charge</Label>
        <Stat>
          {amount} on {renewalDate}
        </Stat>
        <Paragraph muted>
          {breakdown}, plus any tax and extra usage. Your plan renews every
          month at this price until you cancel.
        </Paragraph>
      </InfoCard>

      <Paragraph>
        <strong>To keep OpenVPM</strong>, you don&apos;t need to do anything.
      </Paragraph>
      <Paragraph>
        <strong>To stop</strong>, cancel before {renewalDate}. Open Plan &amp;
        Billing, choose Manage billing, and cancel your plan there.
      </Paragraph>

      <Section style={{ margin: "24px 0 8px" }}>
        <Button href={billingUrl}>Review or cancel your plan</Button>
      </Section>

      <Paragraph muted>
        If you cancel, your workspace becomes read only when your plan ends.
        Nothing is deleted, and you can still export your data. Questions? Just
        reply to this email.
      </Paragraph>
    </EmailLayout>
  );
}
