import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { FormSectionFields, formErrorKey } from "@/components/forms/form-fields";
import { FormSectionSchema, previsitIntakeForm, starterForm, type FormItem, type FormSection } from "@/lib/forms";

function render(section: FormSection, items: FormItem[] = [], errors: Record<string, string> = {}) {
  return renderToStaticMarkup(
    createElement(FormSectionFields, { section, items, errors, onChange: vi.fn(), idPrefix: "t" }),
  );
}

describe("visit form fields", () => {
  it("asks a booking page's chosen intake fields, service address first", () => {
    const markup = render(previsitIntakeForm(["handlingNotes", "symptoms", "serviceAddress"])!.sections[0]!);
    expect(markup.indexOf("Service or farm address")).toBeLessThan(markup.indexOf("Current signs or symptoms"));
    expect(markup.indexOf("Current signs or symptoms")).toBeLessThan(markup.indexOf("Handling or access notes"));
    expect(markup).not.toContain("Known allergies or past reactions");
  });

  it("labels every control and ties help and errors to it", () => {
    const section = starterForm("refill-request")!.form.sections[2]!;
    const markup = render(section, [{ fulfillment: "Send to my pharmacy" }], {
      [formErrorKey("refill", 0, "medication")]: "This is required.",
    });
    const labelFor = [...markup.matchAll(/<label[^>]*for="([^"]+)"/g)].map((match) => match[1]);
    for (const id of labelFor) expect(markup).toContain(`id="${id}"`);
    expect(new Set(labelFor).size).toBe(labelFor.length);
    expect(markup).toContain('id="t-refill-0-medication-error"');
    expect(markup).toMatch(/aria-describedby="t-refill-0-medication-error"/);
    expect(markup).toContain('aria-invalid="true"');
    // The pharmacy question follows the earlier answer.
    expect(markup).toContain("Pharmacy name and phone");
    expect(render(section, [{ fulfillment: "Pick up at the clinic" }])).not.toContain("Pharmacy name and phone");
  });

  it("names each pet and offers another up to the section's limit", () => {
    const pets = starterForm("new-client")!.form.sections[1]!;
    const markup = render(pets, [{ pet_name: "Biscuit" }, {}]);
    expect(markup).toContain("Biscuit");
    expect(markup).toContain("Pet 2");
    expect(markup).toContain("Add another pet");
    expect(markup).toContain("Remove pet");
    const full = FormSectionSchema.parse({ ...pets, repeat: { noun: "pet", min: 1, max: 1 } });
    expect(render(full)).not.toContain("Add another pet");
  });
});
