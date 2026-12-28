import { describe, expect, it } from "vitest";
import { soapSectionText } from "../soap-content";
import {
  SOAP_NOTE_TEMPLATES,
  SOAP_TEMPLATE_PROMPT_MARKER,
  applySoapTemplateToSections,
  getSoapTemplateById,
  hasUnresolvedScribeReviewMarkers,
  hasUnresolvedSoapTemplatePrompts,
  SCRIBE_REVIEW_MARKERS,
  soapTemplateSectionsFit,
} from "../soap-templates";

describe("SOAP note templates", () => {
  it("ships structured templates with all SOAP sections populated", () => {
    expect(SOAP_NOTE_TEMPLATES.length).toBeGreaterThanOrEqual(4);
    expect(getSoapTemplateById("wellness-exam")?.name).toBe("Wellness Exam");

    for (const template of SOAP_NOTE_TEMPLATES) {
      expect(template.id).toMatch(/^[a-z0-9-]+$/);
      expect(template.name.trim()).not.toBe("");
      expect(soapTemplateSectionsFit(template)).toBe(true);
      expect(soapSectionText(template.sections.subjective)).not.toBe("");
      expect(soapSectionText(template.sections.objective)).not.toBe("");
      expect(soapSectionText(template.sections.assessment)).not.toBe("");
      expect(soapSectionText(template.sections.plan)).not.toBe("");
    }
  });

  it("uses unresolved drafting prompts instead of affirmative clinical claims", () => {
    for (const template of SOAP_NOTE_TEMPLATES) {
      for (const section of Object.values(template.sections)) {
        const sectionText = soapSectionText(section);
        const promptCount = sectionText.split(SOAP_TEMPLATE_PROMPT_MARKER).length - 1;
        const itemCount = section.match(/<li>/g)?.length ?? 0;

        expect(promptCount).toBe(itemCount);
        expect(promptCount).toBeGreaterThan(0);
        expect(sectionText).not.toMatch(
          /\b(vitals? (?:and (?:pain score|weight) )?recorded|exam performed|findings reviewed|needs assessed|procedure completed|instructions (?:reviewed|provided))\b/i
        );
      }

      expect(hasUnresolvedSoapTemplatePrompts(template.sections)).toBe(true);
    }
  });

  it("detects prompt bodies even if their visual markers are removed", () => {
    const template = getSoapTemplateById("wellness-exam");
    expect(template).toBeDefined();
    expect(hasUnresolvedSoapTemplatePrompts(template!.sections)).toBe(true);
    expect(
      hasUnresolvedSoapTemplatePrompts({
        subjective: template!.sections.subjective.replaceAll(
          SOAP_TEMPLATE_PROMPT_MARKER,
          ""
        ),
        objective: template!.sections.objective.replaceAll(
          SOAP_TEMPLATE_PROMPT_MARKER,
          ""
        ),
        assessment: template!.sections.assessment.replaceAll(
          SOAP_TEMPLATE_PROMPT_MARKER,
          ""
        ),
        plan: template!.sections.plan.replaceAll(
          SOAP_TEMPLATE_PROMPT_MARKER,
          ""
        ),
      })
    ).toBe(true);

    expect(
      hasUnresolvedSoapTemplatePrompts({
        subjective: "<p>Owner reports normal appetite.</p>",
        objective: "<p>T 101.2 F; HR 88; RR 20.</p>",
        assessment: "<p>Healthy adult dog.</p>",
        plan: "<p>Return in 12 months.</p>",
      })
    ).toBe(false);
  });

  it("fills blank SOAP sections without overwriting drafted sections by default", () => {
    const template = getSoapTemplateById("sick-visit");
    expect(template).toBeDefined();

    const next = applySoapTemplateToSections(
      {
        subjective: "<p>Owner reports coughing overnight.</p>",
        objective: "",
        assessment: "<p>Suspect respiratory disease.</p>",
        plan: "",
      },
      template!
    );

    expect(next.subjective).toBe("<p>Owner reports coughing overnight.</p>");
    expect(next.assessment).toBe("<p>Suspect respiratory disease.</p>");
    expect(next.objective).toBe(template!.sections.objective);
    expect(next.plan).toBe(template!.sections.plan);
  });

  it("can explicitly replace existing SOAP sections", () => {
    const template = getSoapTemplateById("recheck");
    expect(template).toBeDefined();

    const next = applySoapTemplateToSections(
      {
        subjective: "<p>Existing subjective.</p>",
        objective: "<p>Existing objective.</p>",
        assessment: "<p>Existing assessment.</p>",
        plan: "<p>Existing plan.</p>",
      },
      template!,
      { replaceExisting: true }
    );

    expect(next).toEqual(template!.sections);
  });
});

describe("Scribe review markers", () => {
  it("finds each marker Scribe writes, in any section and any case", () => {
    for (const marker of SCRIBE_REVIEW_MARKERS) {
      expect(
        hasUnresolvedScribeReviewMarkers({
          subjective: "Vomiting since Tuesday.",
          plan: `Maropitant 1 mg/kg ${marker.toUpperCase()} SQ once.`,
        }),
      ).toBe(true);
    }
    expect(
      hasUnresolvedScribeReviewMarkers({ objective: "Weight [add]" }),
    ).toBe(true);
  });

  it("finds markers inside formatted note text", () => {
    expect(
      hasUnresolvedScribeReviewMarkers({
        assessment: "<p>Gastroenteritis</p><ul><li>Dehydration [confirm]</li></ul>",
      }),
    ).toBe(true);
  });

  it("finds inline formatting that splits an unresolved marker", () => {
    expect(
      hasUnresolvedScribeReviewMarkers({ plan: "&#91;con<strong>firm</strong>&#93;" }),
    ).toBe(true);
  });

  it("checks visible text across editor nodes and ignores formatting attributes", () => {
    expect(hasUnresolvedScribeReviewMarkers({
      plan: '<span title="[add]">Reviewed</span>',
    })).toBe(false);
    expect(hasUnresolvedScribeReviewMarkers({
      objective: "<p>[in<em>aud</em>ible]</p>",
    })).toBe(true);
  });

  it("finds markers that hold a few words", () => {
    for (const plan of [
      "Maropitant [confirm dose] SQ",
      "<p>Maropitant [Confirm: 1 mg/kg]</p>",
      "Owner said [inaudible 0:12] overnight",
      "[add weight]",
      "Maropitant [confirm?] SQ",
      "Maropitant [confirm-dose] SQ",
      "Owner said [inaudible...] and [Inaudible\u2026]",
    ]) {
      expect(hasUnresolvedScribeReviewMarkers({ plan })).toBe(true);
    }
  });

  it("finds a marker between results written with < and >", () => {
    expect(
      hasUnresolvedScribeReviewMarkers({ objective: "BUN <30 [confirm], ALT >100" }),
    ).toBe(true);
    expect(
      hasUnresolvedScribeReviewMarkers({ objective: "T4 <LOD [confirm], TSH >0.5" }),
    ).toBe(true);
  });

  it("passes a reviewed note, including ordinary brackets", () => {
    expect(
      hasUnresolvedScribeReviewMarkers({
        subjective: "Owner reports vomiting [x3 overnight].",
        objective: "T 39.1 C [rectal], T4 [add-on], BUN <30, ALT >100",
        assessment: null,
        plan: "Recheck in 3 days [additional labs, confirmed by owner] [add'l CBC].",
      }),
    ).toBe(false);
  });
});
