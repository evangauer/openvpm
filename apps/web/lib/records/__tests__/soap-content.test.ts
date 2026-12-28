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
      expect(soapSectionText(soapSectionHtml(saved))).toBe(says);
    },
  );

  it("gives the editor only tags that keep words in their place", () => {
    const formatted =
      '<h2>Plan</h2><ol start="3"><li>Rest</li></ol><a href="https://example.com/?a=>1">Handout</a><P STYLE=\'margin: 0\'>BAR<BR /></P>';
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
