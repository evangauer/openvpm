import { describe, expect, it } from "vitest";
import {
  hasSoapContent,
  normalizeSoapSection,
  SOAP_SECTION_MAX_LENGTH,
  soapLengthMessage,
  soapSectionHtml,
  soapSectionText,
  soapVisibleText,
} from "../soap-content";
import { DAMAGED_NOTES, SAVED_NOTES, TYPED_NOTES } from "./saved-notes";

describe("SOAP content helpers", () => {
  it("treats empty rich-text markup as empty clinical content", () => {
    expect(soapSectionText("<p><br></p>")).toBe("");
    expect(soapSectionText("<ul><li>&nbsp;</li></ul>")).toBe("");
    expect(normalizeSoapSection("<p> &nbsp; </p>")).toBeUndefined();
  });

  it("detects meaningful text inside rich-text markup and entities", () => {
    expect(soapSectionText("<p>Eating &amp; drinking normally</p>")).toBe(
      "Eating & drinking normally"
    );
    expect(
      hasSoapContent({
        subjective: "<p><br></p>",
        objective: "<p>Temp 101.2F</p>",
      })
    ).toBe(true);
  });

  it("keeps results written with < and > in the note", () => {
    expect(soapSectionText("BUN <30, ALT >100")).toBe("BUN <30, ALT >100");
    expect(soapSectionText("T4 </= 0.8, USG > 1.040")).toBe(
      "T4 </= 0.8, USG > 1.040"
    );
    expect(soapSectionText("<p>BUN &lt;30, <STRONG>ALT</STRONG> &gt;100</p>")).toBe(
      "BUN <30, ALT >100"
    );
    expect(soapSectionText("Resting<br/>well<!-- draft -->")).toBe("Resting well");
  });

  it.each(TYPED_NOTES)("keeps %s as typed, also in the editor", (text) => {
    expect(soapSectionText(text)).toBe(text);
    const editorHtml = soapSectionHtml(text);
    expect(editorHtml).not.toMatch(/<(?!\/?p>)/);
    expect(soapSectionText(editorHtml)).toBe(text);
  });

  it.each([...SAVED_NOTES, ...DAMAGED_NOTES])(
    "reads only the text of %s, also in the editor",
    (saved, says) => {
      expect(soapSectionText(saved)).toBe(says);
      // The editor also says where a named link goes.
      const inEditor = soapSectionText(soapSectionHtml(saved));
      expect(inEditor.replace(" (https://example.com/?a=1&b=>2)", "")).toBe(says);
    },
  );

  it("keeps the address of a named link, as the editor has no links", () => {
    const inEditor = (href: string, name: string) =>
      soapSectionText(
        soapSectionHtml(`<p>See <a target="_blank" href="${href}">${name}</a></p>`),
      );
    expect(inEditor("https://example.com/care?a=1&amp;b=&lt;2>", "<b>Handout</b>")).toBe(
      "See Handout (https://example.com/care?a=1&b=<2>)",
    );
    expect(inEditor("mailto:lab@example.com?subject=T4", "The lab")).toBe(
      "See The lab (lab@example.com)",
    );
    for (const [href, name] of [
      // The name already says it.
      ["http://example.com/", "Example.com"],
      ["https://example.com/care", "https://example.com/care"],
      ["mailto:lab@example.com?subject=T4", "lab@example.com"],
      ["tel:+15555550123", "(555) 555-0123"],
      // These lead nowhere outside the page they came from.
      ["/a.pdf", "Labs"],
      ["#top", "Top"],
      ["javascript:alert(1)", "Labs"],
    ] as const) {
      expect(inEditor(href, name)).toBe(`See ${name}`);
    }
    for (const address of [
      "file:///C:/Labs/T4.pdf",
      "//example.com/t4",
      "ftp://example.com/t4",
    ]) {
      expect(inEditor(address, "T4")).toBe(`See T4 (${address})`);
    }
    expect(inEditor("tel:+15555550123", "the lab")).toBe("See the lab (+15555550123)");
    expect(inEditor("sms:5555550123?body=T4", "the lab")).toBe("See the lab (5555550123)");
    expect(inEditor("https://example.com/care", "example.<b>com</b>/care")).toBe(
      "See example. com /care",
    );
  });

  it("finds a link's own address, also when the link was never closed", () => {
    expect(
      soapSectionHtml('<a title="or href=/b" href="https://example.com/a">Labs</a>'),
    ).toBe(
      '<a title="or href=/b" href="https://example.com/a">Labs (https://example.com/a)</a>',
    );
    expect(
      soapSectionHtml(
        '<a name="x">Plan</a> <a href="https://example.com/1">One<a href="https://example.com/2">Two</a> <a href="https://example.com/3">Cut',
      ),
    ).toBe(
      '<a name="x">Plan</a> <a href="https://example.com/1">One (https://example.com/1) <a href="https://example.com/2">Two (https://example.com/2)</a> <a href="https://example.com/3">Cut (https://example.com/3)',
    );
  });

  it("gives the editor only tags that keep words in their place", () => {
    const formatted =
      '<h2>Plan</h2><ol start="3"><li>Rest</li></ol><a href="https://example.com/?a=>1">example.com/?a=&gt;1</a><P STYLE=\'margin: 0\'>BAR<BR /></P>';
    expect(soapSectionHtml(formatted)).toBe(formatted);
    expect(
      soapSectionHtml(
        "<title>Exam</title><table><tr><td>T4</td><td>2.1</td></tr></table><b>HR</b>\n<b>120</b>",
      ),
    ).toBe("<div>Exam</div> <div>T4  2.1 </div> <b>HR</b> <b>120</b>");
    // An editor stops at an open comment, and drops everything behind it.
    expect(soapSectionHtml("<p>BAR</p><!-- a > <p>Murmur</p>")).toBe(
      "<p>BAR</p>&lt;!-- a &gt; <p>Murmur</p>",
    );
    // It would read on to the next quote, and drop the text before it.
    expect(soapSectionHtml('<p class="mb-2>Grade 3 murmur</p><p class="x">BAR</p>')).toBe(
      '<p>Grade 3 murmur</p><p class="x">BAR</p>',
    );
  });

  it("says which sections are too long to save", () => {
    const plan = "x".repeat(SOAP_SECTION_MAX_LENGTH);
    expect(soapLengthMessage({ subjective: null, plan })).toBeNull();
    expect(
      soapLengthMessage({ objective: `${plan}x`, plan: plan + "x".repeat(1_499) }),
    ).toBe(
      "Objective is 1 character too long to save. Plan is 1,499 characters too long to save.",
    );
  });

  it("shows a note that holds an impossible character code", () => {
    expect(soapSectionText("HR&#x20;120 &#99999999; BPM &#xFFFFFFFF;")).toBe(
      "HR 120 BPM",
    );
  });

  it("reads the character codes of old Windows pages as browsers do", () => {
    expect(soapSectionText("<p>5&#150;10 mg, owner&#x92;s dog</p>")).toBe(
      "5–10 mg, owner’s dog",
    );
  });

  it("keeps line breaks where they are shown or edited", () => {
    const typed = "Rest for 5 days\nRecheck ALT >100\r\n\r\nCall Friday";
    expect(soapVisibleText(typed)).toBe(typed);
    expect(soapVisibleText("<p>ALT &gt;100</p>")).toBe("ALT >100");
    expect(soapSectionHtml(typed)).toBe(
      "<p>Rest for 5 days<br>Recheck ALT &gt;100</p><p>Call Friday</p>",
    );
    expect(soapSectionHtml("<p>BUN <30</p>")).toBe("<p>BUN &lt;30</p>");
    // A browser reads "&para" and "&deg" as "¶" and "°", which nobody typed.
    expect(soapSectionHtml("Fleas&parasites, 20&deg;C, 5 &lt; 7 &amp; up")).toBe(
      "<p>Fleas&amp;parasites, 20&amp;deg;C, 5 &lt; 7 &amp; up</p>",
    );
    expect(soapSectionHtml("<p>20&deg;C, R&D</p>")).toBe("<p>20&deg;C, R&amp;D</p>");
    expect(soapSectionHtml(null)).toBe("");
  });
});
