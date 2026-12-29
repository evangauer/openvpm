import type { ReactNode } from "react";
import { AuthMessages } from "@/components/i18n/auth-messages";

export default function LoginLayout({ children }: { children: ReactNode }) {
  return <AuthMessages>{children}</AuthMessages>;
}
