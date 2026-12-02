import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Visit form",
  description: "Answer your veterinary clinic's questions online",
  referrer: "no-referrer",
  robots: { index: false, follow: false, nocache: true },
};

/** Public visit forms: no sign-in, and embeddable in a clinic's website. */
export default function PublicFormLayout({ children }: { children: React.ReactNode }) {
  return children;
}
