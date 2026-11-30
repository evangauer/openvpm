import { NextResponse, type NextRequest } from "next/server";
import { buildClinicFitWebsiteUrl } from "@/lib/funnel-analytics";

/**
 * The readiness guide lives on the public website, where it keeps the site
 * menu and a logo that leads home. Links that still point here, from older
 * emails and bookmarks, are sent there.
 */
export function GET(request: NextRequest) {
  return NextResponse.redirect(
    buildClinicFitWebsiteUrl(request.nextUrl.searchParams),
    308,
  );
}
