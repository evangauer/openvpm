import * as React from "react";
import type { Brand } from "../brand";
import { theme } from "../theme";
import { Button } from "../components/Button";
import { EmailLayout } from "../components/EmailLayout";
import { InfoCard } from "../components/InfoCard";
import { A, P } from "../components/PersonalNote";
import { Heading, Label } from "../components/Typography";

export interface ToolUpdateEmailProps {
  brand: Brand;
  senderName: string | null;
  unsubscribeUrl: string;
}

export function toolUpdateSubject(): string {
  return "New client forms, filled in before the visit";
}

/** A page on the website, tagged so visits from this email can be counted. */
function page(brand: Brand, path: string): string {
  const url = new URL(path, brand.marketingUrl);
  url.searchParams.set("utm_source", "email");
  url.searchParams.set("utm_medium", "email");
  url.searchParams.set("utm_campaign", "tool_update_visit_forms");
  return url.toString();
}

/** News of a new tool, for people who left their email to hear about them. */
export function ToolUpdateEmail({
  brand,
  senderName,
  unsubscribeUrl,
}: ToolUpdateEmailProps) {
  const demo = page(brand, "/tools/visit-forms#tool-demo");
  return (
    <EmailLayout
      brand={brand}
      preview="Owners answer on their phone. Your team checks it and files it."
      hero={{
        src: `${brand.appUrl.replace(/\/$/, "")}/email-visit-forms.jpg`,
        alt: "A pet owner’s form on a phone, next to the same answers ready for the clinic to file",
        href: demo,
      }}
      recipientReason="You left your email on openvpm.com to hear about updates."
      unsubscribeUrl={unsubscribeUrl}
      unsubscribeLabel="Unsubscribe"
    >
      <Heading>Let new clients do the paperwork from home</Heading>
      <P>Hi there,</P>
      <P>
        You asked to hear what’s new at OpenVPM. Our newest tool is{" "}
        <strong>Visit&nbsp;forms</strong>.
      </P>
      <P>
        Send an owner a link before the visit. They fill in the form on their
        phone and can attach things like a rabies certificate. They don’t need
        an account.
      </P>
      <P>
        Your team checks the answers and files them to the client and pet. The
        weight and attachments go on the pet’s chart too.
      </P>
      <P style={{ margin: "24px 0 8px" }}>
        <Button href={demo}>Try Visit forms</Button>
      </P>
      <P style={{ fontSize: "13px", color: theme.subtle, margin: "0 0 24px" }}>
        A made-up clinic you can click through. Nothing to sign up for.
      </P>
      <P>
        Some owners still like paper. Print the same form, then take a photo
        when it comes back. If your clinic uses AI in OpenVPM, it can type the
        answers in for your team to check.
      </P>
      <P>
        Keeping your current software? That’s fine. Owners can still fill in the
        forms, and your team copies over what you need. OpenVPM is open source,
        so you can run it yourself for free or{" "}
        <A href={page(brand, "/pricing")}>have us host it</A>.
      </P>
      <InfoCard>
        <Label>Two more to try</Label>
        <P style={{ margin: "10px 0 14px" }}>
          <A href={page(brand, "/resources/visit-form-maker.html")}>
            <strong>Free form maker</strong>
          </A>
          <br />
          Type your questions and print a blank form.
        </P>
        <P style={{ margin: 0 }}>
          <A href={page(brand, "/#scribe-demo")}>
            <strong>AI Scribe</strong>
          </A>
          <br />
          Turn a visit conversation into a draft SOAP note. It’s in a limited
          rollout, so try the sample first. Reply if you want it at your clinic.
        </P>
      </InfoCard>
      <P>Have an idea for the next tool? Just reply and tell me.</P>
      <P style={{ margin: 0 }}>
        {senderName ? (
          <>
            {senderName}
            <br />
            OpenVPM
          </>
        ) : (
          "The OpenVPM team"
        )}
      </P>
    </EmailLayout>
  );
}
