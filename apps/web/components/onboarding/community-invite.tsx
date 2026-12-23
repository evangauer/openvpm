"use client";

import { useState } from "react";
import { ExternalLink, Globe2 } from "lucide-react";
import { COMMUNITY_URL } from "@/lib/community/options";
import { isDemoMode } from "@/lib/funnel-analytics";

export function CommunityInvite({
  dismissible = false,
}: {
  dismissible?: boolean;
}) {
  const [skipped, setSkipped] = useState(false);
  if (isDemoMode() || skipped) return null;

  return (
    <aside className="flex items-start gap-3 rounded-xl border border-teal-200 bg-teal-50/50 p-4 text-left text-sm">
      <Globe2 className="mt-0.5 size-5 shrink-0 text-teal-700" aria-hidden />
      <div>
        <p className="font-semibold text-slate-900">
          Where are you using OpenVPM?
        </p>
        <p className="mt-1 leading-5 text-slate-600">
          Share your country and how you use OpenVPM. This one-time check-in is
          optional. You decide whether your country can appear on the globe.
        </p>
        <div className="mt-2 flex flex-wrap items-center gap-x-5 gap-y-2">
          <a
            href={COMMUNITY_URL}
            target="_blank"
            rel="noopener noreferrer"
            referrerPolicy="no-referrer"
            className="inline-flex items-center gap-1 font-semibold text-teal-800 hover:underline"
          >
            Put yourself on the map
            <ExternalLink className="size-3.5" aria-hidden />
            <span className="sr-only">
              {" "}
              (opens app.openvpm.com in a new tab)
            </span>
          </a>
          {dismissible && (
            <button
              type="button"
              onClick={() => setSkipped(true)}
              className="font-medium text-slate-600 hover:underline"
            >
              Skip
            </button>
          )}
        </div>
      </div>
    </aside>
  );
}
