"use client";

import * as React from "react";
import { IntlProvider } from "use-intl";
import type { Catalog, MessageTree } from "@/i18n/catalog";
import { useCatalog, useLanguage } from "./language-provider";

const Inherited = React.createContext<MessageTree>({});

/** Gives the pages inside it the text of one area. Areas can be nested. */
export function AreaMessages({
  catalog,
  children,
}: {
  catalog: Catalog;
  children: React.ReactNode;
}) {
  const { language } = useLanguage();
  const inherited = React.useContext(Inherited);
  const own = useCatalog(catalog, language);
  const messages = React.useMemo(
    () => ({ ...inherited, ...own }),
    [inherited, own],
  );
  return (
    <Inherited.Provider value={messages}>
      <IntlProvider
        locale={language}
        messages={messages}
        // Clinic dates and times are formatted by `lib/locale`, not here.
        timeZone="UTC"
      >
        {children}
      </IntlProvider>
    </Inherited.Provider>
  );
}
