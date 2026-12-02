import { APPOINTMENT_NOTES_MAX_LENGTH } from "@/lib/scheduling/appointment-policy";
import type { PrevisitIntake, PrevisitIntakeFieldKey } from "@/lib/booking/previsit-intake";
import { formValueText } from "./answers";
import { PREVISIT_FIELD_IDS } from "./catalog";
import type { FormAnswers, FormSnapshot } from "./schema";

/*
 * Booking-page intake on the forms engine. The answers are saved as a form
 * submission beside the appointment, and also written into the appointment
 * note so the front desk and care team see them where they always have.
 */

/** The section id every previsit intake form built from field choices uses. */
export const PREVISIT_SECTION_ID = "previsit";
const SERVICE_ADDRESS_ID = PREVISIT_FIELD_IDS.serviceAddress;

/** Short note labels for the original intake fields, so their notes read as before. */
const NOTE_LABELS: Record<string, string> = {
  [PREVISIT_FIELD_IDS.symptoms]: "Current signs",
  [PREVISIT_FIELD_IDS.concernOnset]: "Started or changed",
  [PREVISIT_FIELD_IDS.currentMedications]: "Current medications/supplements",
  [PREVISIT_FIELD_IDS.allergies]: "Reported allergies/reactions",
  [PREVISIT_FIELD_IDS.medicalHistory]: "Relevant history",
  [PREVISIT_FIELD_IDS.diet]: "Diet",
  [PREVISIT_FIELD_IDS.handlingNotes]: "Handling/access notes",
};

const oneLine = (value: string) => value.replace(/\s+/g, " ").trim();

/**
 * The appointment note for an online request: the reason, then the service
 * address (so a field veterinarian can find the visit), then everything else
 * the owner answered. Accepted content is never truncated; an over-long note
 * is refused before anything is saved.
 */
export function preflightBookingIntakeNote(input: {
  reason: string;
  snapshot: FormSnapshot;
}):
  | { ok: true; note: string }
  | { ok: false; message: string; overBy: number; maxLength: number } {
  let note = `[Online request] ${oneLine(input.reason)}`;
  const answers = input.snapshot.flatMap((section) =>
    section.items.flatMap((item) => item.answers),
  );
  const address = answers.find((answer) => answer.id === SERVICE_ADDRESS_ID);
  if (address) {
    const text = oneLine(formValueText(address.value, address.type));
    if (text) note += ` | Service/farm address (owner-reported): ${text}`;
  }
  const reported = answers.flatMap((answer) => {
    if (answer.id === SERVICE_ADDRESS_ID) return [];
    const text = oneLine(formValueText(answer.value, answer.type, answer.unit));
    return text ? [`${NOTE_LABELS[answer.id] ?? oneLine(answer.label)}: ${text}`] : [];
  });
  if (reported.length)
    note += ` | Client-reported pre-visit history (unverified): ${reported.join(" • ")}`;
  if (note.length > APPOINTMENT_NOTES_MAX_LENGTH) {
    const overBy = note.length - APPOINTMENT_NOTES_MAX_LENGTH;
    return {
      ok: false,
      message: `Visit details are too long to send. Shorten the visit reason or optional intake answers by at least ${overBy} character${overBy === 1 ? "" : "s"}.`,
      overBy,
      maxLength: APPOINTMENT_NOTES_MAX_LENGTH,
    };
  }
  return { ok: true, note };
}

/**
 * Answers in the original `intake` shape, sent by a booking page that was
 * already open when the forms engine took over. They map one to one onto the
 * form built from the page's field choices.
 */
export function previsitIntakeAnswers(intake: PrevisitIntake): FormAnswers {
  const item: Record<string, string> = {};
  for (const [key, value] of Object.entries(intake))
    if (value) item[PREVISIT_FIELD_IDS[key as PrevisitIntakeFieldKey]] = value;
  return { [PREVISIT_SECTION_ID]: [item] };
}
