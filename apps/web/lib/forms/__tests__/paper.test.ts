import { describe, expect, it } from "vitest";
import { formIssues, starterForm } from "@/lib/forms";
import { paperAnswers, paperPrompt, paperValue } from "@/lib/forms/paper";

const newClient = starterForm("new-client")!.form;
const field = (section: number, id: string) => newClient.sections[section]!.fields.find((item) => item.id === id)!;

describe("reading a paper form", () => {
  it("asks for every question by id, with its choices, and never for file questions", () => {
    const prompt = paperPrompt(newClient);
    expect(prompt).toContain("Section pets: Your pets (repeats: one item per pet, up to 5)");
    expect(prompt).toContain("- species: Species (one of: Dog | Cat | Bird");
    expect(prompt).toContain("- seen_elsewhere: Has this pet seen another veterinarian? (yes/no)");
    expect(prompt).not.toContain("- records:");
  });

  it("keeps only answers that fit their questions", () => {
    const reply = `Here you go:
    {"contact":[{"first_name":" Dana ","last_name":"Rivera","phone":"518 555 0142","email":"dana@example.com","nickname":"D"}],
     "pets":[{"pet_name":"Biscuit","species":"Dog","sex":"neutered male","dob":"6/1/2019","weight":"44 lbs","seen_elsewhere":"yes"},
             {"pet_name":"Miso","species":"kitty cat","sex":"F"}],
     "visit":[{"referral":"A billboard","reason":"Annual exam"}],
     "ignored":[{"x":1}]}`;
    const answers = paperAnswers(newClient, reply);
    expect(answers.contact).toEqual([
      { first_name: "Dana", last_name: "Rivera", phone: "(518) 555-0142", email: "dana@example.com" },
    ]);
    expect(answers.pets).toEqual([
      { pet_name: "Biscuit", species: "canine", sex: "male_neutered", dob: "06/01/2019", weight: "44", seen_elsewhere: true },
      { pet_name: "Miso", species: "feline", sex: "female" },
    ]);
    // A choice that isn't on the form is left for staff, not guessed.
    expect(answers.visit).toEqual([{ reason: "Annual exam" }]);
    expect(answers.ignored).toBeUndefined();
    expect(formIssues(newClient, { answers })).toEqual([]);
  });

  it("reads an address written on one line", () => {
    expect(paperValue(field(0, "address"), "10 Farm Road, Albany, ny 12207")).toEqual({
      line1: "10 Farm Road",
      line2: "",
      city: "Albany",
      state: "NY",
      postalCode: "12207",
    });
  });

  it("returns nothing for a reply that isn't JSON", () => {
    expect(paperAnswers(newClient, "I can't read this page.")).toEqual({});
  });
});
