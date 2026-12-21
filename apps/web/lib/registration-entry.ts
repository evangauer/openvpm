import { inBuilderArm } from "./build/catalog";

/** A page's `searchParams`, with every value kept, for reading or forwarding. */
export function pageSearchParams(
  values: Record<string, string | string[] | undefined>,
): URLSearchParams {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) {
    if (Array.isArray(value)) value.forEach((item) => params.append(key, item));
    else if (value !== undefined) params.set(key, value);
  }
  return params;
}

/** Whether `/register` hands this visitor to the clinic builder. */
export function usesClinicBuilder(input: {
  cardRequired: boolean;
  builderPercent: number;
  funnelId?: string | null;
}): boolean {
  return (
    input.cardRequired && inBuilderArm(input.funnelId, input.builderPercent)
  );
}

/**
 * Whether `/start` opens the clinic builder or hands the visitor to standard
 * signup. Emails and saved links point straight at `/start`, so the rollout
 * share has to apply there too, or lowering it would not reach those visitors.
 *
 * A saved build always reopens in the builder, and so does a card-free trial,
 * which the share does not cover. Between 0 and 100, a visitor who arrives
 * without a funnel id goes to `/register`, which gives them one and sends the
 * builder's share back here with it.
 */
export function opensClinicBuilder(input: {
  cardRequired: boolean;
  builderPercent: number;
  funnelId?: string | null;
  resuming: boolean;
}): boolean {
  return (
    !input.cardRequired ||
    input.resuming ||
    input.builderPercent >= 100 ||
    inBuilderArm(input.funnelId, input.builderPercent)
  );
}
