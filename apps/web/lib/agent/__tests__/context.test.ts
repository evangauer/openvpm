import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AgentMarkdown } from "@/components/common/agent-markdown";
import { AgentObservations } from "@/components/common/agent-observations";
import {
  agentConversationContextSchema,
  agentWriteTargetError,
  collectAgentReferences,
} from "../context";
const pet1 = "11111111-1111-4111-8111-111111111111",
  pet2 = "22222222-2222-4222-8222-222222222222";
describe("typed Agent context", () => {
  it("keeps both same-name candidates independently of answer prose, and never selects one", () => {
    const refs = collectAgentReferences(
      [],
      [
        {
          name: "find_patients",
          input: { query: "Milo" },
          result: [
            { id: pet1, name: "Milo" },
            { id: pet2, name: "Milo" },
          ],
        },
      ],
    );
    expect(refs.map((ref) => ref.id)).toEqual([pet1, pet2]);
    const context = agentConversationContextSchema.parse({
      references: refs,
      selectedPatientId: pet2,
      clinicalFacts: "fabricated",
      allowWrites: true,
    });
    expect(context).toEqual({ references: refs, selectedPatientId: pet2 });
  });
  it("rejects failed or unknown observations and deduplicates within a bounded window", () => {
    expect(
      collectAgentReferences(
        [],
        [
          {
            name: "find_patients",
            input: {},
            result: [{ id: pet1 }],
            error: "Denied",
          },
          { name: "invented", input: {}, result: { id: pet2 } },
        ],
      ),
    ).toEqual([]);
    const previous = [
      { kind: "patient" as const, id: pet1, tool: "find_patients" as const },
    ];
    expect(
      collectAgentReferences(previous, [
        {
          name: "get_patient_summary",
          input: {},
          result: { error: "Not found", patient: { id: pet2 } },
        },
      ]),
    ).toEqual(previous);
    expect(
      collectAgentReferences(previous, [
        {
          name: "get_patient_summary",
          input: {},
          result: { patient: { id: pet1 } },
        },
      ]),
    ).toEqual([{ ...previous[0], tool: "get_patient_summary" }]);
  });
  it("requires explicit exact selection for interactive writes without weakening API scopes", () => {
    expect(
      agentWriteTargetError(
        { patientId: pet1 },
        { required: true, patientId: null },
      ),
    ).toContain("Select");
    expect(
      agentWriteTargetError(
        { patientId: pet1 },
        { required: true, patientId: pet2 },
      ),
    ).toContain("does not match");
    expect(
      agentWriteTargetError({}, { required: true, patientId: pet2 }),
    ).toContain("does not match");
    expect(
      agentWriteTargetError(
        { patientId: pet2 },
        { required: true, patientId: pet2 },
      ),
    ).toBeNull();
    expect(agentWriteTargetError({}, { required: false })).toBeNull();
  });
});
describe("Agent response presentation", () => {
  it("renders readable formatting without executing HTML or loading model-authored URLs", () => {
    const html = renderToStaticMarkup(
      createElement(AgentMarkdown, {
        text: "## Findings\n**Milo**\n- Weight `12 kg`\n- Review needed\n<script>alert(1)</script><img src=x onerror=alert(1)>\n[open](javascript:alert(1)) ![x](https://example.invalid/tracker)\n<a href='data:text/html,x'>x</a>",
      }),
    );
    expect(html).toContain("<strong>Milo</strong>");
    expect(html).toContain("<ul");
    expect(html).toContain("<code");
    expect(html).toContain("&lt;script&gt;");
    expect(html).not.toMatch(/<(script|img|a|iframe)\b/);
    expect(html).not.toMatch(/<[^>]+(?:href|src)=/);
  });
  it("renders source, patient and clinic timezone from the tool result independently of prose", () => {
    const html = renderToStaticMarkup(
      createElement(AgentObservations, {
        result: {
          patient: { name: "Milo" },
          timezone: "America/New_York",
          latestWeight: {
            source: "weight_history",
            weightKg: "12.000",
            recordedAt: "2026-01-01T14:00:00Z",
          },
          latestVitals: null,
        },
      }),
    );
    expect(html).toContain("Chart sources · Milo");
    expect(html).toContain("Weight history");
    expect(html).toContain("America/New_York");
    expect(html).toContain("9:00 AM");
    expect(html).toContain("No current vitals recorded.");
  });
});
