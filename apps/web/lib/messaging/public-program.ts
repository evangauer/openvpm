import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import { db } from "@openpims/db/client";
import { messagingRegistrations, practices } from "@openpims/db";
import { appBaseUrl } from "@/lib/app-url";
import { withSystem } from "@/lib/tenant-db";
import {
  isDesignatedStaffPilot,
  staffPilotEnrollmentOpen,
} from "./staff-pilot";
import { getStaffPilotNumberInTransaction } from "./staff-pilot-sender";

const practiceIdSchema = z.string().guid();

export type PublicMessagingProgram = {
  practiceId: string;
  displayName: string;
  businessPhone: string | null;
  website: string | null;
} & (
  | { programKind: "clinic" }
  | {
      programKind: "staff_pilot";
      senderE164: string | null;
      enrollmentOpen: boolean;
    }
);

function publicHttpsUrlOrNull(value: string | null): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}

export function messagingProgramUrls(
  practiceId: string,
  baseUrl = appBaseUrl(),
) {
  const safePracticeId = practiceIdSchema.parse(practiceId);
  const base = new URL(baseUrl);
  const programUrl = new URL(
    `/sms/${encodeURIComponent(safePracticeId)}`,
    base,
  ).toString();

  return {
    programUrl,
    privacyPolicyUrl: new URL("privacy", `${programUrl}/`).toString(),
    termsUrl: new URL("terms", `${programUrl}/`).toString(),
    optInUrl: new URL("opt-in", `${programUrl}/`).toString(),
  };
}

/**
 * Load only public program details. Legal names, addresses, EINs, and registration
 * contacts intentionally never cross this boundary.
 */
export async function getPublicMessagingProgram(
  practiceId: string,
): Promise<PublicMessagingProgram | null> {
  const parsed = practiceIdSchema.safeParse(practiceId);
  if (!parsed.success) return null;

  return withSystem(db, async (tx) => {
    const [row] = await tx
      .select({
        practiceId: practices.id,
        practiceName: practices.name,
        practicePhone: practices.phone,
        practiceWebsite: practices.website,
        registrationDisplayName: messagingRegistrations.displayName,
        registrationBusinessPhone: messagingRegistrations.businessPhone,
        registrationWebsite: messagingRegistrations.website,
        programKind: messagingRegistrations.programKind,
        registrationDeletedAt: messagingRegistrations.deletedAt,
      })
      .from(practices)
      .leftJoin(
        messagingRegistrations,
        eq(messagingRegistrations.practiceId, practices.id),
      )
      .where(
        and(
          eq(practices.id, parsed.data),
          eq(practices.country, "US"),
          isNull(practices.deletedAt),
        ),
      )
      .limit(1);

    if (!row) return null;
    const staffDesignated = isDesignatedStaffPilot(row.practiceId);
    if (row.programKind === "staff_pilot" || staffDesignated) {
      if (
        !staffDesignated ||
        row.programKind !== "staff_pilot" ||
        !row.registrationDisplayName?.trim() ||
        row.registrationDeletedAt
      ) {
        return null;
      }
      const number = await getStaffPilotNumberInTransaction(tx, row.practiceId);
      return {
        practiceId: row.practiceId,
        programKind: "staff_pilot",
        displayName: row.registrationDisplayName.trim(),
        businessPhone: null,
        website: publicHttpsUrlOrNull(row.registrationWebsite),
        senderE164: number?.senderE164 ?? null,
        enrollmentOpen: Boolean(
          number?.active &&
          staffPilotEnrollmentOpen(row.practiceId, number.locationId),
        ),
      };
    }
    const registered = !row.registrationDeletedAt;
    return {
      practiceId: row.practiceId,
      programKind: "clinic",
      displayName:
        (registered && row.registrationDisplayName) || row.practiceName,
      businessPhone:
        (registered && row.registrationBusinessPhone) ||
        row.practicePhone ||
        null,
      website: publicHttpsUrlOrNull(
        (registered && row.registrationWebsite) || row.practiceWebsite,
      ),
    };
  });
}
