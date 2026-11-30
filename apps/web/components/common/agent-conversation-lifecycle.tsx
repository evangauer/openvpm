"use client";
import { useEffect } from "react";
import { useSession } from "next-auth/react";
import {
  clearAgentConversation,
  readAgentConversation,
} from "@/lib/agent/conversation";

/** Purge on logout/identity changes and while other app pages remain open. */
export function AgentConversationLifecycle() {
  const { data: session, status } = useSession();
  const user = session?.user;
  const scope = user?.agentSessionId
    ? `${user.practiceId}:${user.id}:${user.sessionVersion ?? 0}:${user.agentSessionId}`
    : null;
  useEffect(() => {
    if (status === "loading") return;
    const purge = () => {
      if (status !== "authenticated" || !scope) clearAgentConversation();
      else {
        try {
          readAgentConversation(window.sessionStorage, scope);
        } catch {
          /* Private browser storage may be disabled. */
        }
      }
    };
    purge();
    const timer = window.setInterval(purge, 30_000);
    window.addEventListener("focus", purge);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", purge);
    };
  }, [scope, status]);
  return null;
}
