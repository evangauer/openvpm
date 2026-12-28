import { keepTranslatedPagesWorking } from "@/lib/translated-pages";

// Next.js runs this file in the browser before the page becomes interactive,
// so the repair is ready before a browser starts translating.
keepTranslatedPagesWorking();
