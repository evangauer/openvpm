import { describe, expect, it } from "vitest";
import {
  FormSchema,
  STARTER_FORMS,
  formAttachedUploads,
  formContact,
  formFieldError,
  formIssues,
  formPets,
  formSnapshot,
  formStored,
  formTyped,
  formValueText,
  previsitIntakeForm,
  starterForm,
  type FormAnswers,
  type FormInput,
} from "@/lib/forms";
import { PREVISIT_INTAKE_FIELD_DEFINITIONS } from "@/lib/booking/previsit-intake";

const newClient = starterForm("new-client")!.form;

const contact = {
  first_name: "Dana",
  last_name: "Rivera",
  phone: "518 555 0142",
  email: " dana@example.com ",
};

describe("form definitions", () => {
  it("parses every starter form", () => {
    expect(STARTER_FORMS.map((item) => item.key)).toEqual([
      "new-client",
      "refill-request",
      "boarding-grooming",
      "surgery-anesthesia",
      "previsit-history",
    ]);
    for (const item of STARTER_FORMS) expect(FormSchema.safeParse(item.form).success).toBe(true);
  });

  it("requires a link form to open with the owner's name and a way to reach them", () => {
    const form: FormInput = {
      name: "No contact",
      title: "No contact",
      sections: [{ id: "visit", title: "Visit", fields: [{ id: "reason", label: "Reason", type: "text" }] }],
    };
    const result = FormSchema.safeParse(form);
    expect(result.success).toBe(false);
    expect(result.error?.issues[0].message).toMatch(/contact section/);
  });

  it("accepts email in place of phone in the contact section", () => {
    const form = structuredClone(newClient);
    const fields = form.sections[0].fields;
    fields.find((field) => field.id === "phone")!.required = false;
    fields.find((field) => field.id === "email")!.required = true;
    expect(FormSchema.safeParse(form).success).toBe(true);
    fields.find((field) => field.id === "email")!.required = false;
    expect(FormSchema.safeParse(form).success).toBe(false);
  });

  it("keeps owner and pet sections off booking forms", () => {
    const result = FormSchema.safeParse({ ...newClient, use: "booking" });
    expect(result.success).toBe(false);
    expect(result.error?.issues.some((issue) => /booking page already asks/.test(issue.message))).toBe(true);
  });

  it("holds the fixed pet fields to the types the patient record stores", () => {
    const form = structuredClone(newClient);
    form.sections[1].fields.find((field) => field.id === "species")!.type = "text";
    const result = FormSchema.safeParse(form);
    expect(result.success).toBe(false);
    expect(result.error?.issues[0].message).toMatch(/species must be a species question/);
  });

  it("lets a question depend only on an earlier choice in its section", () => {
    const form = structuredClone(newClient);
    form.sections[2].fields[0].showIf = { field: "referral", equals: "Search" };
    expect(FormSchema.safeParse(form).success).toBe(false);
  });
});

describe("answers", () => {
  it("tidies answers as they're typed and keeps one spelling", () => {
    expect(formTyped("phone", "15185550142")).toBe("(518) 555-0142");
    expect(formStored("phone", "518.555.0142")).toBe("(518) 555-0142");
    expect(formTyped("date", "3142024")).toBe("03/14/2024");
    expect(formStored("date", "3/14/2024")).toBe("2024-03-14");
    expect(formStored("weight", "12.5 lbs")).toBe("12.5");
    expect(formTyped("weight", formTyped("weight", "1,2.555"))).toBe("12.55");
  });

  it("explains why an answer can't be accepted", () => {
    const field = (type: "weight" | "species" | "date") => ({
      id: "x",
      label: "X",
      help: "",
      type,
      required: true,
      options: [],
      unit: "lb" as const,
      showIf: null,
    });
    expect(formFieldError(field("weight"), "0")).toBe("Enter the weight in pounds.");
    expect(formFieldError(field("weight"), "48.2")).toBeNull();
    expect(formFieldError(field("species"), "Dog")).toBe("Choose from the list.");
    expect(formFieldError(field("species"), "canine")).toBeNull();
    expect(formFieldError(field("date"), "02/30/2024")).toBe("Enter a date as MM/DD/YYYY.");
  });

  it("asks a follow-up only when its condition is met", () => {
    const pet = { pet_name: "Biscuit", species: "canine" };
    const answers = { contact: [contact], pets: [{ ...pet, seen_elsewhere: true }] };
    const issues = formIssues(newClient, { answers });
    expect(issues).toEqual([]);
    const refill = starterForm("refill-request")!.form;
    const missingPharmacy = formIssues(refill, {
      answers: {
        contact: [contact],
        pets: [pet],
        refill: [{ medication: "Carprofen 75 mg", fulfillment: "Send to my pharmacy" }],
      },
    });
    expect(missingPharmacy).toEqual([
      { section: "refill", item: 0, field: "pharmacy", message: "This is required." },
    ]);
  });

  it("records the owner and each pet for filing", () => {
    const answers: FormAnswers = {
      contact: [contact],
      pets: [
        { pet_name: "Biscuit", species: "canine", sex: "male_neutered", weight: "44", dob: "06/01/2019" },
        { pet_name: "Miso", species: "feline" },
      ],
      visit: [{ reason: "  Annual exam  " }],
    };
    expect(formIssues(newClient, { answers })).toEqual([]);
    const snapshot = formSnapshot(newClient, { answers });
    expect(snapshot.map((section) => section.id)).toEqual(["contact", "pets", "visit"]);
    expect(snapshot[1].items.map((item) => item.title)).toEqual(["Biscuit", "Miso"]);
    expect(formContact(snapshot)).toEqual({
      firstName: "Dana",
      lastName: "Rivera",
      email: "dana@example.com",
      phone: "(518) 555-0142",
    });
    const pets = formPets(snapshot);
    // The unit travels with the answer, so a later edit to the form can't change it.
    expect(snapshot[1]!.items[0]!.answers.find((answer) => answer.id === "weight")).toMatchObject({ unit: "lb" });
    expect(pets).toHaveLength(2);
    expect(pets[0]).toMatchObject({ name: "Biscuit", species: "canine", sex: "male_neutered", dob: "2019-06-01", weightKg: 19.958 });
    expect(pets[1]).toMatchObject({ name: "Miso", species: "feline", weightKg: null });
    expect(formValueText("male_neutered", "sex")).toBe("Male, neutered");
  });
});

describe("file questions", () => {
  const boarding = starterForm("boarding-grooming")!.form;
  const base: FormAnswers = {
    contact: [contact],
    emergency: [{ emergency_contact: "Sam Rivera", emergency_phone: "5185550100" }],
    pets: [{ pet_name: "Biscuit", species: "canine" }],
  };
  const upload = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

  it("holds attached uploads by id and lists where each was attached", () => {
    const answers: FormAnswers = { ...base, pets: [{ ...base.pets![0], vaccines: [upload(1), upload(2)] }] };
    expect(formIssues(boarding, { answers })).toEqual([]);
    expect(formAttachedUploads(boarding, answers)).toEqual([
      { id: upload(1), section: "pets", item: 0, field: "vaccines" },
      { id: upload(2), section: "pets", item: 0, field: "vaccines" },
    ]);
    const snapshot = formSnapshot(boarding, { answers }, new Map([[upload(1), { name: "rabies.pdf", mimeType: "application/pdf", bytes: 2048 }]]));
    const vaccines = snapshot.find((section) => section.id === "pets")!.items[0]!.answers.find((answer) => answer.id === "vaccines")!;
    expect(vaccines.files).toEqual([{ id: upload(1), name: "rabies.pdf", mimeType: "application/pdf", bytes: 2048 }]);
    expect(formValueText(vaccines.value, "file", undefined, vaccines.files)).toBe("rabies.pdf");
  });

  it("refuses anything but a short list of upload ids", () => {
    const vaccines = (value: unknown) =>
      formIssues(boarding, { answers: { ...base, pets: [{ ...base.pets![0], vaccines: value as string[] }] } });
    expect(vaccines(["not-an-id"])[0]?.message).toBe("Attach the file again.");
    expect(vaccines([upload(1), upload(1)])[0]?.message).toBe("Attach the file again.");
    expect(vaccines([1, 2, 3, 4, 5, 6].map(upload))[0]?.message).toBe("Attach up to 5 files here.");
  });
});

describe("previsit intake on the forms engine", () => {
  it("asks exactly the fields a booking page had switched on, in catalog order", () => {
    const form = previsitIntakeForm(["diet", "serviceAddress", "symptoms"])!;
    expect(form.use).toBe("booking");
    expect(form.sections[0].fields.map((field) => field.id)).toEqual([
      "service_address",
      "symptoms",
      "diet",
    ]);
    expect(form.sections[0].fields.every((field) => !field.required && field.type === "longtext")).toBe(true);
  });

  it("asks nothing when no fields were switched on", () => {
    expect(previsitIntakeForm([])).toBeNull();
  });

  it("offers every original intake field in the starter form", () => {
    const fields = starterForm("previsit-history")!.form.sections[0].fields;
    expect(fields.map((field) => field.label)).toEqual(
      PREVISIT_INTAKE_FIELD_DEFINITIONS.map((definition) => definition.label),
    );
  });
});
