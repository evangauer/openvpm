import {
  PREVISIT_INTAKE_FIELD_DEFINITIONS,
  type PrevisitIntakeFieldKey,
} from "@/lib/booking/previsit-intake";
import {
  FormSchema,
  type Form,
  type FormFieldInput,
  type FormInput,
  type FormSectionInput,
} from "./schema";

/*
 * Starter forms a clinic can copy and edit. The questions are a starting point
 * for general practice; what a clinic asks, and the consent wording it shows,
 * are the clinic's to review.
 */

const contactSection: FormSectionInput = {
  id: "contact",
  title: "About you",
  record: "client",
  fields: [
    { id: "first_name", label: "First name", type: "text", required: true },
    { id: "last_name", label: "Last name", type: "text", required: true },
    { id: "phone", label: "Mobile phone", type: "phone", required: true },
    { id: "email", label: "Email", type: "email" },
    { id: "address", label: "Home address", type: "address" },
  ],
};

const petFields = (extra: FormFieldInput[] = []): FormFieldInput[] => [
  { id: "pet_name", label: "Pet's name", type: "text", required: true },
  { id: "species", label: "Species", type: "species", required: true },
  { id: "breed", label: "Breed", type: "text" },
  { id: "sex", label: "Sex", type: "sex" },
  { id: "dob", label: "Date of birth (an estimate is fine)", type: "date" },
  ...extra,
];

const petSection = (
  repeat: boolean,
  extra: FormFieldInput[] = [],
  title = "Your pet",
): FormSectionInput => ({
  id: "pets",
  title: repeat ? "Your pets" : title,
  record: "patient",
  repeat: repeat ? { noun: "pet", min: 1, max: 5, title: ["pet_name"] } : null,
  fields: petFields(extra),
});

const medicationsField: FormFieldInput = {
  id: "medications",
  label: "Current medications or supplements",
  help: "Names, doses and timing if you know them.",
  type: "longtext",
};

/** Form field ids for the original booking-page intake fields. */
export const PREVISIT_FIELD_IDS: Record<PrevisitIntakeFieldKey, string> = {
  serviceAddress: "service_address",
  symptoms: "symptoms",
  concernOnset: "concern_onset",
  currentMedications: "current_medications",
  allergies: "allergies",
  medicalHistory: "medical_history",
  diet: "diet",
  handlingNotes: "handling_notes",
};

export interface StarterForm {
  key: string;
  /** One line for the template picker. */
  summary: string;
  form: Form;
}

const starter = (key: string, summary: string, form: FormInput): StarterForm => ({
  key,
  summary,
  form: FormSchema.parse(form),
});

export const STARTER_FORMS: readonly StarterForm[] = [
  starter("new-client", "Owner contact details and pet history before a first visit.", {
    name: "New client and pet",
    title: "Welcome to our clinic",
    intro: "Tell us about you and your pets so we're ready for your first visit.",
    sections: [
      contactSection,
      petSection(true, [
        { id: "color", label: "Color or markings", type: "text" },
        { id: "microchip", label: "Microchip number", type: "text" },
        { id: "weight", label: "Approximate weight", type: "weight", unit: "lb" },
        {
          id: "seen_elsewhere",
          label: "Has this pet seen another veterinarian?",
          type: "yesno",
        },
        {
          id: "previous_vet",
          label: "Previous clinic's name",
          type: "text",
          showIf: { field: "seen_elsewhere", equals: true },
        },
        {
          id: "records",
          label: "Vaccine or medical records",
          help: "Photos or PDFs from your previous clinic, if you have them.",
          type: "file",
          showIf: { field: "seen_elsewhere", equals: true },
        },
        medicationsField,
        { id: "allergies", label: "Known allergies or reactions", type: "longtext" },
      ]),
      {
        id: "visit",
        title: "Your visit",
        fields: [
          { id: "reason", label: "What brings you in?", type: "longtext" },
          {
            id: "referral",
            label: "How did you hear about us?",
            type: "select",
            options: ["Friend or family", "Search", "Social media", "Another clinic", "Other"],
          },
        ],
      },
    ],
    consent: "By sending this form, you confirm the information is accurate to the best of your knowledge.",
  }),
  starter("refill-request", "An owner asks for a prescription refill for clinic review.", {
    name: "Prescription refill request",
    title: "Request a refill",
    intro: "Our veterinarians review every request. We'll contact you when it's ready or if the pet needs to be seen first.",
    sections: [
      contactSection,
      petSection(false),
      {
        id: "refill",
        title: "Medication",
        fields: [
          { id: "medication", label: "Medication name and strength", type: "text", required: true },
          { id: "directions", label: "How it's given now", type: "longtext" },
          {
            id: "fulfillment",
            label: "How would you like to get it?",
            type: "select",
            required: true,
            options: ["Pick up at the clinic", "Send to my pharmacy"],
          },
          {
            id: "pharmacy",
            label: "Pharmacy name and phone",
            type: "text",
            required: true,
            showIf: { field: "fulfillment", equals: "Send to my pharmacy" },
          },
          { id: "changes", label: "Any changes in your pet's health since the last visit?", type: "longtext" },
        ],
      },
    ],
    confirmation: {
      title: "Thank you. We have your request.",
      body: "Refills are usually reviewed within one business day.",
    },
  }),
  starter("boarding-grooming", "Care instructions and vaccine proof before a stay or groom.", {
    name: "Boarding and grooming",
    title: "Before your pet's stay",
    sections: [
      contactSection,
      {
        id: "emergency",
        title: "While your pet is with us",
        fields: [
          { id: "emergency_contact", label: "Emergency contact name", type: "text", required: true },
          { id: "emergency_phone", label: "Emergency contact phone", type: "phone", required: true },
          {
            id: "care_limit",
            label: "If your pet needs urgent care and we can't reach you, we may spend up to",
            type: "select",
            options: ["$250", "$500", "$1,000", "Whatever is needed"],
          },
        ],
      },
      petSection(true, [
        { id: "feeding", label: "Food, amount and schedule", type: "longtext" },
        medicationsField,
        {
          id: "vaccines",
          label: "Vaccine records",
          help: "A photo or PDF is fine. Or bring a copy at drop-off.",
          type: "file",
        },
        { id: "behavior", label: "Anything we should know about handling?", type: "longtext" },
      ]),
    ],
  }),
  starter("surgery-anesthesia", "History and day-of instructions before a procedure.", {
    name: "Surgery and anesthesia",
    title: "Before your pet's procedure",
    sections: [
      contactSection,
      petSection(false, [
        { id: "weight", label: "Approximate weight", type: "weight", unit: "lb" },
        medicationsField,
      ]),
      {
        id: "procedure",
        title: "Day of the procedure",
        fields: [
          { id: "fasted", label: "Will your pet have no food after midnight?", type: "yesno", required: true },
          { id: "meds_today", label: "Medications given the morning of the procedure", type: "longtext" },
          { id: "recent_illness", label: "Any vomiting, diarrhea, coughing or other illness this week?", type: "yesno", required: true },
          {
            id: "recent_illness_details",
            label: "Tell us more",
            type: "longtext",
            showIf: { field: "recent_illness", equals: true },
          },
          { id: "bloodwork", label: "I'd like pre-anesthetic bloodwork", type: "yesno" },
          { id: "day_phone", label: "Best number to reach you today", type: "phone", required: true },
        ],
      },
    ],
    consent: "The veterinarian will review anesthesia risks with you at drop-off.",
  }),
  starter("previsit-history", "Visit history on a booking page. Owner and pet come from the booking.", previsitIntakeFormInput()),
];

export function starterForm(key: string): StarterForm | undefined {
  return STARTER_FORMS.find((item) => item.key === key);
}

/* ---------------------------------------------------------- previsit intake */


function previsitIntakeFormInput(
  keys: readonly PrevisitIntakeFieldKey[] = PREVISIT_INTAKE_FIELD_DEFINITIONS.map(({ key }) => key),
): FormInput {
  const enabled = new Set(keys);
  return {
    name: "Previsit intake",
    use: "booking",
    title: "Before the visit",
    intro:
      "Optional. Share where the visit should happen and anything that would help us prepare. These are owner-reported details and stay unverified until the care team reviews them.",
    sections: [
      {
        id: "previsit",
        title: "Before the visit",
        fields: PREVISIT_INTAKE_FIELD_DEFINITIONS.filter(({ key }) => enabled.has(key)).map(
          ({ key, label, placeholder }) => ({
            id: PREVISIT_FIELD_IDS[key],
            label,
            help: placeholder,
            type: "longtext" as const,
          }),
        ),
      },
    ],
  };
}

/**
 * The booking form equivalent to a booking page's original intake field
 * choices, so pages set up before visit forms keep asking the same questions.
 * Null when no fields were switched on.
 */
export function previsitIntakeForm(keys: readonly PrevisitIntakeFieldKey[]): Form | null {
  if (!keys.length) return null;
  return FormSchema.parse(previsitIntakeFormInput(keys));
}
