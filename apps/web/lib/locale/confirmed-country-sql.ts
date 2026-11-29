import { sql } from "drizzle-orm";

/**
 * SQL for a practice's country, but only when the clinic explicitly chose it
 * (at registration, in onboarding, or in Settings); NULL otherwise. The
 * column's 'US' default is not a choice. Mirrors
 * hasExplicitPracticeJurisdiction() and expects the practices alias `p`.
 */
export const CONFIRMED_COUNTRY_SQL = sql.raw(`case
  when nullif(btrim(p.settings -> 'onboardingState' ->> 'jurisdictionSelectedAt'), '') is not null
    and p.settings -> 'onboardingState' ->> 'jurisdictionCountry' = upper(p.country)
  then upper(p.country)
end`);
