"use client";

import type { ReactNode } from "react";
import { defineCatalog } from "@/i18n/catalog";
import english from "@/messages/en/auth.json";
import { AreaMessages } from "./area-messages";

const auth = defineCatalog(
  english,
  (language) => import(`../../messages/${language}/auth.json`),
);

export function AuthMessages({ children }: { children: ReactNode }) {
  return <AreaMessages catalog={auth}>{children}</AreaMessages>;
}
