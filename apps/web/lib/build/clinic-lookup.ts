/**
 * Clinic name suggestions for "Build your clinic": as someone types their
 * clinic's name, offer matching businesses so they can pick theirs instead of
 * typing it out. Backed by Google Places Autocomplete (New) and off unless a
 * key is configured.
 */

export const CLINIC_LOOKUP_KEY_ENV = "GOOGLE_PLACES_API_KEY";
export const CLINIC_LOOKUP_MIN_QUERY = 3;
export const CLINIC_LOOKUP_MAX_QUERY = 80;
export const CLINIC_LOOKUP_MAX_RESULTS = 5;

const AUTOCOMPLETE_URL = "https://places.googleapis.com/v1/places:autocomplete";
const UPSTREAM_TIMEOUT_MS = 2500;
/** Places caps a bias circle at 50 km. */
const BIAS_RADIUS_METERS = 50_000;

export interface ClinicSuggestion {
  id: string;
  /** The business name, e.g. "Maple Grove Veterinary Clinic". */
  name: string;
  /** Where it is, e.g. "Elm Street, Maple Grove, MN, USA". */
  detail: string;
}

export interface ClinicLookupNear {
  latitude: number;
  longitude: number;
}

export function clinicLookupEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return Boolean(env[CLINIC_LOOKUP_KEY_ENV]?.trim());
}

/** Reads a visitor's rough location from the edge's geolocation headers. */
export function clinicLookupNear(headers: Headers): ClinicLookupNear | null {
  const latitude = Number(headers.get("x-vercel-ip-latitude") ?? NaN);
  const longitude = Number(headers.get("x-vercel-ip-longitude") ?? NaN);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;
  if (Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return null;
  return { latitude, longitude };
}

function parseSuggestions(body: unknown): ClinicSuggestion[] {
  const raw = (body as { suggestions?: unknown } | null)?.suggestions;
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const suggestions: ClinicSuggestion[] = [];
  for (const entry of raw) {
    const prediction = (entry as { placePrediction?: unknown } | null)
      ?.placePrediction as
      | {
          placeId?: unknown;
          structuredFormat?: {
            mainText?: { text?: unknown };
            secondaryText?: { text?: unknown };
          };
        }
      | undefined;
    const id = prediction?.placeId;
    const name = prediction?.structuredFormat?.mainText?.text;
    const detail = prediction?.structuredFormat?.secondaryText?.text;
    if (typeof id !== "string" || typeof name !== "string") continue;
    const trimmed = name.trim().slice(0, 120);
    if (!trimmed || seen.has(id)) continue;
    seen.add(id);
    suggestions.push({
      id,
      name: trimmed,
      detail: typeof detail === "string" ? detail.trim().slice(0, 160) : "",
    });
    if (suggestions.length >= CLINIC_LOOKUP_MAX_RESULTS) break;
  }
  return suggestions;
}

/**
 * Looks up businesses matching what was typed. Veterinary practices come
 * first; when none match, any business does, so a clinic listed under another
 * category can still find itself. Throws when the lookup itself fails.
 */
export async function lookupClinics(options: {
  query: string;
  apiKey: string;
  /** Groups one visitor's keystrokes, as Places asks. */
  sessionToken?: string;
  near?: ClinicLookupNear | null;
  fetchImpl?: typeof fetch;
}): Promise<ClinicSuggestion[]> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const ask = async (types: string[]): Promise<ClinicSuggestion[]> => {
    const response = await fetchImpl(AUTOCOMPLETE_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Goog-Api-Key": options.apiKey,
        "X-Goog-FieldMask":
          "suggestions.placePrediction.placeId,suggestions.placePrediction.structuredFormat",
      },
      body: JSON.stringify({
        input: options.query,
        includedPrimaryTypes: types,
        ...(options.sessionToken ? { sessionToken: options.sessionToken } : {}),
        ...(options.near
          ? {
              locationBias: {
                circle: { center: options.near, radius: BIAS_RADIUS_METERS },
              },
            }
          : {}),
      }),
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new Error(`Places autocomplete returned ${response.status}`);
    }
    return parseSuggestions(await response.json());
  };

  const clinics = await ask(["veterinary_care"]);
  if (clinics.length > 0) return clinics;
  // The wider search is a courtesy; without it there is simply nothing to offer.
  return ask(["establishment"]).catch(() => []);
}
