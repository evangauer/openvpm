import type { Metadata } from "next";
import Image from "next/image";
import { COMMUNITY_URL } from "@/lib/community/options";
import { communityEnabled } from "@/lib/community/checkins";
import { communityCountries } from "@/lib/community/countries";
import { CheckinForm } from "./checkin-form";

export const dynamic = "force-dynamic";
export const metadata: Metadata = {
  title: "OpenVPM around the world",
  referrer: "no-referrer",
  robots: { index: false, follow: false },
};

export default function CommunityPage() {
  return (
    <main
      id="main-content"
      className="min-h-screen bg-slate-50 px-4 py-6 text-slate-900 sm:py-12"
    >
      <div className="mx-auto max-w-xl">
        <a
          href="https://openvpm.com/#community"
          rel="noreferrer"
          className="mb-5 inline-flex items-center gap-2 text-lg font-bold tracking-tight"
        >
          <Image src="/favicon.svg" alt="" width={32} height={32} unoptimized />
          OpenVPM
        </a>
        <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm sm:p-8">
          <p className="mb-2 text-sm font-semibold text-teal-700">
            Community check-in
          </p>
          {communityEnabled() ? (
            <CheckinForm countries={communityCountries()} />
          ) : (
            <>
              <h1 className="text-2xl font-bold">
                Where are you using OpenVPM?
              </h1>
              <p className="mt-3 text-sm">
                This installation does not collect check-ins.
              </p>
              <a
                className="mt-4 inline-block font-medium text-teal-700 underline"
                href={COMMUNITY_URL}
                rel="noreferrer"
              >
                Open the optional form on app.openvpm.com
              </a>
            </>
          )}
        </section>
        <a
          href="https://openvpm.com/#community"
          rel="noreferrer"
          className="mt-5 block text-center text-sm font-medium text-teal-700 hover:underline"
        >
          See OpenVPM around the world →
        </a>
      </div>
    </main>
  );
}
