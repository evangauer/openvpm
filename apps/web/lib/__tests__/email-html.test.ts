import { describe, expect, it } from "vitest";
import { emailHtml, mailableName } from "@/lib/email-html";

describe("emailHtml", () => {
  it("escapes every value that is not already email markup", () => {
    const typed = `<a href="https://evil.example">Click & win</a>`;
    expect(emailHtml`<p>${typed}</p>`.toString()).toBe(
      "<p>&lt;a href=&quot;https://evil.example&quot;&gt;Click &amp; win&lt;/a&gt;</p>",
    );
  });

  it("keeps nested markup, lists and numbers, and drops empty values", () => {
    const lines = ["one", "<two>"].map((line) => emailHtml`<br/>${line}`);
    expect(
      emailHtml`<p>${emailHtml`<b>${"A & B"}</b>`}${lines}${3}${null}${undefined}${false}</p>`.toString(),
    ).toBe("<p><b>A &amp; B</b><br/>one<br/>&lt;two&gt;3</p>");
  });
});

describe("mailableName", () => {
  it.each([
    "Ada Lovelace",
    "St. Mary's",
    "J. Smith",
    "Dr. J. R. Smith",
    "Paws & Claws Inc.",
    "24/7 Vet",
    "Route 66 Animal Hospital",
    "O'Brien-Núñez",
    "Клініка «Лапа»",
    "どうぶつ病院",
    "Jane Smith, D.V.M.",
    "Rex 12/25/2020",
    "Rex 28.12.26",
    "Check-in 2026-12-28",
    "👨‍👩‍👧 Family",
    "می‌خواهم",
  ])("keeps %s", (name) => {
    expect(mailableName(name, "there")).toBe(name);
  });

  it.each([
    "https://evil.example",
    "Visit evil.example",
    "Account locked: evil.example/login",
    "www.evil",
    "evil.example.",
    "Your account is locked. Go to evil.example.",
    "evil.example.uk.",
    "evil．example",
    "evil。example",
    "evil\u200d.example",
    "198.51.100.7/login",
    "приклад.укр",
    "someone@evil.example",
    "Call 1-800-555-0100",
    "Call +1 (800) 555 0100 now",
    "Call 800–555–0100",
    "Call ８００ ５５５ ０１００",
    // Not dates, though a part of them looks like one.
    "Call 06-12-34-56-78",
    "Call 01-02-03-04-05",
    "Call 28.12.26 55 01",
    "Call 12.34.5678",
    "x".repeat(81),
    "   ",
    null,
    undefined,
  ])("replaces %s", (name) => {
    expect(mailableName(name, "there")).toBe("there");
  });

  it.each([
    ["St.Mary's Animal Hospital", "St. Mary's Animal Hospital"],
    ["J.R.Smith", "J. R. Smith"],
    ["Mr.Whiskers", "Mr. Whiskers"],
  ])("puts the missing space in %s", (name, shown) => {
    expect(mailableName(name, "there")).toBe(shown);
  });

  it("puts a name on one line", () => {
    expect(mailableName("Ada\r\n\u0000\u202e Lovelace ", "there")).toBe(
      "Ada Lovelace",
    );
  });
});
