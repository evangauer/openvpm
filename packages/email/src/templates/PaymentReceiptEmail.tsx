import * as React from "react";
import { Section, Row, Column, Link } from "@react-email/components";
import { EmailLayout } from "../components/EmailLayout";
import { Button } from "../components/Button";
import { InfoCard } from "../components/InfoCard";
import { Heading, Paragraph, Label, Stat } from "../components/Typography";
import { theme } from "../theme";
import type { Brand } from "../brand";

export interface PaymentReceiptEmailProps {
  brand: Brand;
  practiceName: string;
  amount: string; // e.g. "$99.00"
  periodLabel: string; // e.g. "June 10, 2026 – July 10, 2026"
  invoiceUrl?: string;
  billingUrl: string;
  /** The first charge at the regular price, on a first-month receipt. */
  nextCharge?: {
    amount: string; // e.g. "$198.00"
    date: string; // e.g. "July 10, 2026"
    breakdown: string; // e.g. "2 locations × $99.00 a month"
  };
}

export function PaymentReceiptEmail({
  brand,
  practiceName,
  amount,
  periodLabel,
  invoiceUrl,
  billingUrl,
  nextCharge,
}: PaymentReceiptEmailProps) {
  return (
    <EmailLayout
      brand={brand}
      preview={
        nextCharge
          ? `Your OpenVPM receipt for ${amount}. Next charge: ${nextCharge.amount} on ${nextCharge.date}.`
          : `Your OpenVPM receipt for ${amount}`
      }
    >
      <Heading>Payment received</Heading>
      <Paragraph>
        Thanks, {practiceName}. We&apos;ve received your payment. Here are the
        details for your records.
      </Paragraph>

      <InfoCard tone="success">
        <Row>
          <Column>
            <Label>Amount paid</Label>
            <Stat>{amount}</Stat>
          </Column>
          <Column style={{ textAlign: "right", verticalAlign: "top" }}>
            <Label>Billing period</Label>
            <Paragraph>{periodLabel}</Paragraph>
          </Column>
        </Row>
      </InfoCard>

      {nextCharge ? (
        <InfoCard tone="brand">
          <Label>Next charge</Label>
          <Stat>
            {nextCharge.amount} on {nextCharge.date}
          </Stat>
          <Paragraph muted>
            {nextCharge.breakdown}, plus any tax and extra usage. Your plan
            renews every month at this price until you cancel. We&apos;ll email
            you before this charge.
          </Paragraph>
        </InfoCard>
      ) : null}

      {invoiceUrl ? (
        <Section style={{ margin: "8px 0" }}>
          <Button href={invoiceUrl}>View invoice</Button>
        </Section>
      ) : null}

      <Paragraph muted>
        To see every invoice, update your payment method, or cancel your plan,
        open{" "}
        <Link href={billingUrl} style={{ color: theme.brandDark }}>
          Plan &amp; Billing
        </Link>{" "}
        and choose Manage billing. Questions? Just reply to this email.
      </Paragraph>
    </EmailLayout>
  );
}
