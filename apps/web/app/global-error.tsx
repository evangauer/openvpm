"use client";

import { AppErrorView } from "@/components/common/app-error-view";
import { LanguageProvider } from "@/components/i18n/language-provider";
import "@/styles/globals.css";

export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <html lang="en">
      <body>
        <LanguageProvider>
          <AppErrorView error={error} reset={reset} source="global-error" />
        </LanguageProvider>
      </body>
    </html>
  );
}
