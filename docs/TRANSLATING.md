# Translating OpenVPM

The interface is in English today. Its first screens can now be translated:
sign-in, "Page not found" and "Something went wrong". You can help by
translating their text, or by moving the text of another screen into the
translation files.

[I18N.md](I18N.md#message-catalog) explains how this works and why.

## Translate the interface

The text is in `apps/web/messages/<language>/<area>.json`, with one file for
each area of the app. English is the source. Text that is missing or empty in
your language shows in English, so you can translate a little at a time.

1. Say in your [language thread](#join-a-language-effort) which area you take.
2. Copy the keys you want to translate from `messages/en/<area>.json` to the
   file of your language, and translate the text after each key.
3. Keep the names in braces, such as `{count}`. The app fills them in. Give a
   plural every form your language needs. This is one text in English and in
   Ukrainian:

   ```text
   {count, plural, one {# minute} other {# minutes}}
   {count, plural, one {# хвилину} few {# хвилини} many {# хвилин} other {# хвилини}}
   ```

4. Run `pnpm i18n:check`. It finds text that would show up wrong, and says how
   much of each language is translated.
5. See your text in the app. Run `pnpm dev`, open the sign-in page and pick
   your language below the form.
6. Say in the pull request whether a native speaker wrote or read the text. The
   Spanish and Italian text in the repository is a machine draft that still
   needs one.

### Add a language

1. Add it to `LANGUAGES` in `apps/web/i18n/config.ts` with the name its
   speakers use and `reviewed: false`.
2. Create `apps/web/messages/<language>/` with a `root.json` and an
   `auth.json`.

Clinics are offered a language once it is marked `reviewed: true`. That needs a
native speaker who has read all of it, and text for the screens a clinic uses
every day. Until then, only `pnpm dev` shows it.

### Make a screen translatable

1. Move the text of the screen to `messages/en/<area>.json`. Name each text by
   its purpose, such as `auth.signIn.submit`. Leave the other languages to
   people who speak them.
2. Read the text in a client component:

   ```tsx
   const t = useTranslations("auth.signIn");
   return <button>{t("submit")}</button>;
   ```

3. For a new area, copy `apps/web/components/i18n/auth-messages.tsx`, put it in
   the layout of those pages, and add the English file to
   `apps/web/i18n/global.ts`. A misspelled key is then a type error.

`root.json` is the exception. It has the few sentences that every page loads,
such as the error page, so keep it small. Its text cannot have values or
plurals, and components show it with `<RootText id="errorTitle" />`.

Never read the language from a cookie or header on the server. It would make
every page slower for every clinic.

## Join a language effort

| Language | BCP-47 tag | Coordination |
| --- | --- | --- |
| Spanish (Latin America) | `es-419` | [Issue #346](https://github.com/evangauer/openvpm/issues/346) |
| Italian | `it` | [Discussion #34](https://github.com/evangauer/openvpm/discussions/34) |
| Ukrainian | `uk` | [Issue #544](https://github.com/evangauer/openvpm/issues/544) |

Use `es-419`, not `es-LA`. A UI language tag is separate from a country and
its formatting locale: for example, `es-MX`, `es-VE`, and `it-IT`. A language
does not automatically enable a country for clinic signup or payments.

## Terminology glossaries

A glossary keeps everyone who translates a language using the same words, and
it needs no code. Coordinate in
[glossary issue #351](https://github.com/evangauer/openvpm/issues/351) and the
language thread above, then cover one workflow in a small PR.

Each glossary is at `docs/i18n/<language>/glossary.md`. The
[Ukrainian glossary](i18n/uk/glossary.md) is an example. A
`docs/i18n/README.md` can list the language folders, BCP-47 tags, and
contributor or maintainer contacts. Use an agreed public GitHub handle or
language thread; do not publish someone else's contact details.

Use a table like this, filling the translation and notes columns:

| English term | Translation | Notes / regional variants |
| --- | --- | --- |
| Patient | | |
| Client / animal owner | | |
| Appointment | | |
| SOAP note | | |
| Invoice | | |
| Vaccine certificate | | |
| Controlled drug | | |

Keep the English term as the baseline. Explain clinical meaning and regional
variants instead of translating word for word. A glossary needs normal review;
it does not need the approval required for a new clinic region.

## Formatting changes are region contributions

The existing implementation is in `apps/web/lib/locale/`:

- `format.ts`: `COUNTRY_LOCALE`, `localeForCountry`, `formatCurrency`,
  `formatDate`, and `regionDefaults`.
- `clinic-regions.ts`: `CLINIC_REGION_CODES` and `CLINIC_REGION_OPTIONS`, the
  countries selectable at signup, onboarding, and in settings, plus the
  `CLINIC_TIMEZONES` those screens offer. Current regions are US, CA, GB, IE,
  AU, JP, and MX.
- `useCurrency.ts`: the currency formatter bound to a practice.
- `__tests__/format.test.ts` and `__tests__/clinic-regions.test.ts`: checks for
  formatting and selectable regions.

`COUNTRY_LOCALE` also maps Italy (`it-IT`) for formatting, but Italy is not a
selectable clinic region. Unknown countries fall back to `en-US` formatting and
the US defaults (USD, 8% default tax, `America/New_York`). Those application
defaults are not tax or legal advice. Adding a `COUNTRY_LOCALE` entry alone
does not make a country available to clinics.

**Get maintainer sign-off in the issue before coding a new region.** A region
addition opens hosted signup for that country. Coordinate Latin American
Spanish region work in [#349](https://github.com/evangauer/openvpm/issues/349).
The Japan and Mexico regions provide regional defaults and formatting, not a
translated UI, and do not approve other country launches. A region PR should
cover:

1. `apps/web/lib/locale/format.ts`: formatting locale and `regionDefaults`
   (currency, timezone, and default tax rate with a cited authoritative source).
2. `apps/web/lib/locale/clinic-regions.ts`: selectable codes, labels, and any
   new `CLINIC_TIMEZONES` entries.
3. The settings `CURRENCIES` list in `apps/web/app/(dashboard)/settings/page.tsx`,
   if the region adds a currency.
4. The `country` enum in `apps/web/app/api-docs/page.tsx`.
5. Formatting and region tests in `apps/web/lib/locale/__tests__/`.

Check the currency's Stripe minor-unit rules with a maintainer. Card checkout
currently allows only USD, GBP, EUR, CAD, and AUD. JPY and MXN checkout remain
disabled: adding regional formatting does not establish safe payment handling.
Flag this in the issue rather than enabling payments as part of a translation
PR. See [I18N.md](I18N.md) for the Japan and Mexico details.

## Writing formatting tests

Use the Node version pinned in `.nvmrc` (currently Node.js 24.22.1). ICU versions
can change formatting and whitespace, so verify exact output on that runtime,
and choose values that demonstrate grouping.

`formatCurrency` always groups thousands, so the Italian mapping formats
`formatCurrency(1234.5, "eur", "IT")` as `"1.234,50 €"`. Plain
`Intl.NumberFormat("it-IT", …)` prints `"1234,50 €"` for the same value,
because CLDR does not group four-digit Italian amounts by default. The
separator before `€` is a non-breaking space. `formatDate("2026-03-05", "IT")`
produces `"05/03/2026"`.

Do not assume all Spanish locales format numbers alike: `es-MX` and `es-VE`
use different decimal and grouping conventions. Test the exact locale added.

## Workflow and checks

1. Claim the relevant issue or coordinate in the language thread. Wait for
   maintainer approval before a region addition.
2. Follow [CONTRIBUTING.md](../CONTRIBUTING.md) for setup. Branch from
   `development`, open the PR into `development`, and sign off each commit
   (`git commit -s`).
3. Keep each PR to one glossary, one region, or one area of text. Link its
   issue and include reproducible verification.
4. Run the checks appropriate to the change:

   ```bash
   pnpm --filter @openpims/web exec vitest run lib/locale
   pnpm i18n:check
   pnpm type-check
   pnpm test
   pnpm build
   ```

For docs-only changes, check relative paths, anchors, and external links.
Code changes must preserve English behavior and its fallback. Do not add
tax, legal, prescription, or reporting rules to translation files. Justify
new dependencies; schema changes belong only in a scoped locale-settings PR.

Workflow runs for a first-time contributor may need a maintainer's approval
before they start. A missing preview deployment is not evidence that code
checks passed. Report the actual check results, and ask a maintainer about an
unavailable required check.
