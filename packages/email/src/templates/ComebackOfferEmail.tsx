import * as React from "react";
import type { Brand } from "../brand";
import { A, P, PersonalNote } from "../components/PersonalNote";

/**
 * How far the clinic got before it left:
 * - active: added its own clients and visits during a free trial
 * - tried: had a free trial and added little
 * - registered: signed up and stopped before paying
 */
export type ComebackOfferAudience = "active" | "tried" | "registered";

export interface ComebackOfferEmailProps {
  brand: Brand;
  audience: ComebackOfferAudience;
  practiceName: string;
  greetingName: string | null;
  senderName: string | null;
  /** When the clinic was last here, e.g. "last year". */
  when: string;
  /** Visit forms and the role guides both arrived after the clinic left. */
  newSinceThen: boolean;
  billingUrl: string;
  unsubscribeUrl?: string;
}

export function comebackOfferSubject(): string {
  return "Another look at OpenVPM for 99 cents?";
}

const PREVIEW: Record<ComebackOfferAudience, string> = {
  active: "Your records are still there. Your first month back is $0.99.",
  tried: "Everything you set up is still there. Your first month back is $0.99.",
  registered: "Everything you entered is saved. Your first month is $0.99.",
};

/** One personal note to a clinic that left without subscribing. */
export function ComebackOfferEmail({
  brand,
  audience,
  practiceName,
  greetingName,
  senderName,
  when,
  newSinceThen,
  billingUrl,
  unsubscribeUrl,
}: ComebackOfferEmailProps) {
  const registered = audience === "registered";
  return (
    <PersonalNote
      brand={brand}
      preview={PREVIEW[audience]}
      greetingName={greetingName}
      senderName={senderName}
      unsubscribeUrl={unsubscribeUrl}
      recipientReason={
        registered
          ? `You're receiving this because you signed up ${practiceName} for OpenVPM.`
          : `You're receiving this because you tried ${practiceName} on OpenVPM.`
      }
    >
      {audience === "active" ? (
        <P>
          You tried OpenVPM for {practiceName} {when} and added your own clients
          and visits. They&apos;re all still there, and they&apos;re still
          yours. You can export them any time.
        </P>
      ) : null}
      {audience === "tried" ? (
        <P>
          You tried OpenVPM for {practiceName} {when}. Everything you set up is
          still there, and it&apos;s still yours.
        </P>
      ) : null}
      {registered ? (
        <P>
          You started setting up {practiceName} {when} but didn&apos;t get to
          the last step. Everything you entered is saved.
        </P>
      ) : null}
      <P>
        {newSinceThen ? "Since then, we've added" : "OpenVPM now has"} visit
        forms that owners fill out online before they come in, and step-by-step
        guides for every role. AI is built in too, so you can ask about a
        patient&apos;s history and get an answer from your own records.
      </P>
      <P>
        If you&apos;d like another look, your{" "}
        {registered ? "first month" : "first month back"} is $0.99 per location.
        After that it&apos;s $99 a month per location, with unlimited staff.
        Cancel any time.
      </P>
      <P>
        <A href={billingUrl}>
          {registered
            ? `Finish setting up ${practiceName}`
            : `Turn ${practiceName} back on`}
        </A>
      </P>
      <P>
        If something got in your way last time, just reply and tell me. I read
        every reply.
      </P>
    </PersonalNote>
  );
}
