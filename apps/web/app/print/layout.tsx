import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Print",
  robots: { index: false, follow: false, nocache: true },
};

/** Signed-in pages made to be printed: no app chrome. */
export default function PrintLayout({ children }: { children: React.ReactNode }) {
  return <div className="min-h-screen bg-white text-black">{children}</div>;
}
