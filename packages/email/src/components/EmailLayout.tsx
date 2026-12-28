import * as React from "react";
import {
  Html,
  Head,
  Body,
  Container,
  Section,
  Row,
  Column,
  Text,
  Img,
  Link,
  Preview,
} from "@react-email/components";
import { theme } from "../theme";
import type { Brand } from "../brand";
import { Footer } from "./Footer";

/** A picture that fills the top of the card and links where the button does. */
export interface EmailHero {
  src: string;
  /** Also shown in its place when a mail app blocks pictures. */
  alt: string;
  href: string;
}

const card: React.CSSProperties = {
  backgroundColor: theme.card,
  borderRadius: `${theme.radiusLg}px`,
  border: `1px solid ${theme.border}`,
};

/**
 * The single branded shell every OpenVPM email uses: soft slate page, a brand
 * wordmark header, a clean white rounded card for the body, and the footer.
 * Visually matched to openvpm.com (teal-600, DM Sans heading, Inter body).
 */
export function EmailLayout({
  brand,
  preview,
  hero,
  unsubscribeUrl,
  unsubscribeLabel,
  recipientReason,
  children,
}: {
  brand: Brand;
  preview: string;
  hero?: EmailHero;
  unsubscribeUrl?: string;
  unsubscribeLabel?: string;
  recipientReason?: string;
  children: React.ReactNode;
}) {
  return (
    <Html lang="en">
      <Head>
        {hero ? (
          <style>
            {"@media (max-width:480px){.hero-body{padding:26px 22px 28px !important}}"}
          </style>
        ) : null}
      </Head>
      <Preview>{preview}</Preview>
      <Body
        style={{
          backgroundColor: theme.page,
          margin: 0,
          padding: 0,
          fontFamily: theme.fontBody,
          color: theme.text,
        }}
      >
        <Container
          style={{
            maxWidth: "600px",
            width: "100%",
            margin: "0 auto",
            padding: "32px 16px",
          }}
        >
          {/* Brand header */}
          <Section style={{ padding: "0 8px 20px" }}>
            {brand.logoUrl ? (
              <Img
                src={brand.logoUrl}
                alt={brand.name}
                height="32"
                style={{ height: "32px", width: "auto" }}
              />
            ) : (
              <Row>
                <Column style={{ width: "40px", verticalAlign: "middle" }}>
                  {/* The brand mark as a hosted PNG (most clients drop SVG). The
                      teal fill shows through when a client blocks images. */}
                  <Img
                    src={`${brand.appUrl.replace(/\/$/, "")}/email-mark.png`}
                    alt=""
                    width="32"
                    height="32"
                    style={{
                      display: "block",
                      width: "32px",
                      height: "32px",
                      borderRadius: "8px",
                      backgroundColor: theme.brand,
                    }}
                  />
                </Column>
                <Column style={{ verticalAlign: "middle" }}>
                  <Text
                    style={{
                      fontFamily: theme.fontHeading,
                      fontWeight: 700,
                      fontSize: "20px",
                      letterSpacing: "-0.4px",
                      color: theme.text,
                      margin: 0,
                    }}
                  >
                    OpenVPM
                  </Text>
                </Column>
              </Row>
            )}
          </Section>

          {/* Body card */}
          {hero ? (
            <Section style={card}>
              <Link href={hero.href} style={{ display: "block" }}>
                <Img
                  src={hero.src}
                  alt={hero.alt}
                  width="568"
                  style={{
                    display: "block",
                    width: "100%",
                    height: "auto",
                    borderRadius: `${theme.radiusLg - 1}px ${theme.radiusLg - 1}px 0 0`,
                    backgroundColor: theme.brand,
                    color: "#ffffff",
                    fontFamily: theme.fontBody,
                    fontSize: "14px",
                    lineHeight: "1.5",
                  }}
                />
              </Link>
              {/* On the cell, because Outlook ignores padding on a table. */}
              <Row>
                <Column className="hero-body" style={{ padding: "32px 40px 40px" }}>
                  {children}
                </Column>
              </Row>
            </Section>
          ) : (
            <Section style={{ ...card, padding: "40px" }}>{children}</Section>
          )}

          {/* Footer */}
          <Footer
            brand={brand}
            unsubscribeUrl={unsubscribeUrl}
            unsubscribeLabel={unsubscribeLabel}
            recipientReason={recipientReason}
          />
        </Container>
      </Body>
    </Html>
  );
}
