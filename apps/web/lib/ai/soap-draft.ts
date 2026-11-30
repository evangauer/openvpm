import { generateText } from "ai";
import {
  configuredModel,
  configuredModelId,
  thinkingProviderOptions,
} from "@/lib/agent/runner";
import { modelUsageFromSdk, type ModelUsage } from "@/lib/ai/model-usage";
import { SOAP_SECTION_MAX_LENGTH } from "@/lib/records/soap-content";

/**
 * One-shot AI draft of a SOAP visit note. Unlike ai.createSoapFromAI (the
 * inbound hook external scribes POST finished notes to), this generates a
 * DRAFT from chart context and returns it to the editor without saving
 * anything; the clinician reviews, edits, and saves.
 */

export const SOAP_DRAFT_MAX_OUTPUT_TOKENS = 1024;
export const SOAP_DRAFT_VISIT_CONTEXT_MAX_LENGTH = 2000;

export const SOAP_DRAFT_SYSTEM_PROMPT = `You draft veterinary SOAP notes for a clinician to review and edit.
Rules:
- Return ONLY a JSON object with the string keys "subjective", "objective", "assessment", and "plan". Each value is one string of plain text (use line breaks for separate findings or steps), never a nested object or list. No markdown fences, no commentary.
- Ground every statement in the provided chart context. NEVER invent exam findings, vitals, doses, or owner reports.
- Where information is missing, write a short prompt for the clinician instead (for example "Owner reports: [add]").
- Keep each section short, factual, and clinical.`;

export interface SoapDraft {
  subjective: string;
  objective: string;
  assessment: string;
  plan: string;
}

export interface SoapDraftContext {
  patient: {
    name: string;
    species: string | null;
    breed: string | null;
    sex: string | null;
    dob: string | null;
  };
  allergies: Array<{ allergen: string; severity: string | null }>;
  activeProblems: Array<{ description: string; status: string | null }>;
  latestVitals: {
    temperatureC: string | number | null;
    heartRateBpm: number | null;
    respiratoryRateBpm: number | null;
    weightKg: string | number | null;
  } | null;
  visitContext?: string;
}

function line(label: string, value: string | number | null | undefined): string {
  return value === null || value === undefined || value === ""
    ? ""
    : `${label}: ${value}\n`;
}

/**
 * The patient, allergy, problem-list and vitals lines shared by every AI SOAP
 * draft prompt. Starts with "Patient:" and ends with a newline.
 */
export function buildSoapChartContextBlock(
  context: Omit<SoapDraftContext, "visitContext">,
  vitalsHeading = "Most recent vitals",
): string {
  const { patient, allergies, activeProblems, latestVitals } = context;
  let prompt = "Patient:\n";
  prompt += line("Name", patient.name);
  prompt += line("Species", patient.species);
  prompt += line("Breed", patient.breed);
  prompt += line("Sex", patient.sex);
  prompt += line("Date of birth", patient.dob);

  if (allergies.length > 0) {
    prompt += "\nKnown allergies:\n";
    for (const allergy of allergies) {
      prompt += `- ${allergy.allergen}${allergy.severity ? ` (${allergy.severity})` : ""}\n`;
    }
  }

  if (activeProblems.length > 0) {
    prompt += "\nProblem list:\n";
    for (const problem of activeProblems) {
      prompt += `- ${problem.description}${problem.status ? ` [${problem.status}]` : ""}\n`;
    }
  }

  if (latestVitals) {
    prompt += `\n${vitalsHeading}:\n`;
    prompt += line("Temperature (C)", latestVitals.temperatureC);
    prompt += line("Heart rate (bpm)", latestVitals.heartRateBpm);
    prompt += line("Respiratory rate (bpm)", latestVitals.respiratoryRateBpm);
    prompt += line("Weight (kg)", latestVitals.weightKg);
  }
  return prompt;
}

export function buildSoapDraftPrompt(context: SoapDraftContext): string {
  let prompt = "Draft a SOAP note for this veterinary visit.\n\n";
  prompt += buildSoapChartContextBlock(context);

  if (context.visitContext) {
    prompt += `\nVisit context from staff:\n${context.visitContext}\n`;
  }

  prompt +=
    "\nReturn the JSON object with subjective, objective, assessment, and plan.";
  return prompt;
}

/** "heartRate" and "heart_rate" both read as "Heart rate". */
function sectionLabel(key: string): string {
  const words = key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .trim()
    .toLowerCase();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : "";
}

/**
 * A section as plain text. The model is asked for a string, but it sometimes
 * answers with a list of steps or an object of findings ("weight", "heart
 * rate"). That content is the note, so it is written out line by line rather
 * than dropped. Nesting deeper than a clinician would write is cut off.
 */
function sectionText(value: unknown, depth = 0): string {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (!value || typeof value !== "object" || depth >= 3) return "";
  if (Array.isArray(value)) {
    return value
      .map((item) => sectionText(item, depth + 1))
      .filter(Boolean)
      .join("\n");
  }
  return Object.entries(value as Record<string, unknown>)
    .map(([key, entry]) => {
      const text = sectionText(entry, depth + 1);
      if (!text) return "";
      const label = sectionLabel(key);
      if (!label) return text;
      // A nested list or group goes under its label, one item per line.
      return text.includes("\n") ? `${label}:\n${text}` : `${label}: ${text}`;
    })
    .filter(Boolean)
    .join("\n");
}

function draftSection(value: unknown): string {
  return sectionText(value).slice(0, SOAP_SECTION_MAX_LENGTH);
}

/**
 * Parse the model's response into the four SOAP sections. Tolerates markdown
 * fences and prose around the JSON object. Returns null when no usable
 * object is found or every section is empty.
 */
export function parseSoapDraft(text: string): SoapDraft | null {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end <= start) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }

  const record = parsed as Record<string, unknown>;
  const draft: SoapDraft = {
    subjective: draftSection(record.subjective),
    objective: draftSection(record.objective),
    assessment: draftSection(record.assessment),
    plan: draftSection(record.plan),
  };

  const hasContent = Object.values(draft).some((section) => section.length > 0);
  return hasContent ? draft : null;
}

export class SoapDraftUnavailableError extends Error {
  constructor() {
    super("The AI draft did not come back in a usable shape. Try again.");
    this.name = "SoapDraftUnavailableError";
  }
}

/** Receives the provider's token usage for the usage ledger. */
export interface ModelUsageOptions {
  onUsage?: (usage: ModelUsage) => void;
}

/** Generate a SOAP draft. Throws AgentNotConfiguredError when no AI key is set. */
export async function draftSoapNote(
  context: SoapDraftContext,
  options: ModelUsageOptions = {},
): Promise<SoapDraft> {
  const modelId = configuredModelId();
  const result = await generateText({
    model: configuredModel(),
    system: SOAP_DRAFT_SYSTEM_PROMPT,
    prompt: buildSoapDraftPrompt(context),
    maxOutputTokens: SOAP_DRAFT_MAX_OUTPUT_TOKENS,
    providerOptions: thinkingProviderOptions(modelId, "low"),
  });
  // A paid-for response counts even if it cannot be parsed into a draft.
  options.onUsage?.(modelUsageFromSdk(modelId, result.usage));

  const draft = parseSoapDraft(result.text);
  if (!draft) {
    throw new SoapDraftUnavailableError();
  }
  return draft;
}
