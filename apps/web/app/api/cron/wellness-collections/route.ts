import { NextResponse } from "next/server";
import { db } from "@openpims/db/client";
import { cronAuthError } from "@/lib/cron-auth";
import { runWellnessCollections } from "@/lib/wellness/collections";
export const dynamic = "force-dynamic";
export const maxDuration = 300;
export async function GET(request: Request) {
  const error = cronAuthError(request);
  if (error) return error;
  const result = await runWellnessCollections(db);
  return NextResponse.json(result, { status: result.errors ? 503 : 200 });
}
