"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import type { Session } from "next-auth";
import { SessionContext, useSession } from "next-auth/react";
import { fetchWithClientTimeout } from "@/lib/client-fetch";
import { guardSignedInPage, reloadUnlessLeaving } from "@/lib/signed-in-page";

/** Asks the server who is signed in. Null means nobody is. */
async function currentSession(): Promise<Session | null> {
  const response = await fetchWithClientTimeout("/api/auth/session", {
    cache: "no-store",
  });
  if (!response.ok) throw new Error("Could not check who is signed in");
  const session = (await response.json()) as Session | null;
  return session?.user?.id ? session : null;
}

/**
 * Takes clinic records off the screen once the person who opened them signs
 * out, and keeps their page as it is until then.
 *
 * next-auth reports "nobody is signed in" when it couldn't reach the server,
 * and never looks again. Pages would close their forms and lose what was typed,
 * so they keep the last confirmed session, and this asks the server in its place.
 */
export function SignedInPageGuard({ children }: { children: ReactNode }) {
  const reported = useSession();
  const confirmed = useRef<typeof reported | null>(null);
  const openedBy = useRef<string | null>(null);
  const [, showSession] = useState<Session | null>(null);
  if (reported.status === "authenticated") confirmed.current = reported;
  const inDoubt =
    reported.status === "unauthenticated" && confirmed.current !== null;
  const userId = reported.data?.user?.id;

  useEffect(() => {
    if (userId) openedBy.current ??= userId;
  }, [userId]);

  useEffect(
    () =>
      guardSignedInPage(
        "staff",
        async () =>
          openedBy.current !== null &&
          (await currentSession())?.user.id === openedBy.current,
      ),
    [],
  );

  // The session may have ended some other way, such as a password reset. The
  // browser asks once before this reload if something isn't saved. If someone
  // else signed in, the page shows their name, as it does when next-auth looks:
  // they are the one who saves from here on.
  useEffect(() => {
    if (!inDoubt) return;
    let checks = 0;
    let answered = 0;
    let asked = false;
    const check = () => {
      const thisCheck = ++checks;
      void currentSession().then(
        (session) => {
          if (thisCheck < answered) return;
          answered = thisCheck;
          if (session && confirmed.current?.status === "authenticated") {
            asked = false;
            confirmed.current = { ...confirmed.current, data: session };
            showSession(session);
          } else if (!asked) {
            asked = true;
            reloadUnlessLeaving();
          }
        },
        () => undefined,
      );
    };
    check();
    window.addEventListener("online", check);
    window.addEventListener("focus", check);
    return () => {
      // An answer still on its way no longer counts.
      answered = Infinity;
      window.removeEventListener("online", check);
      window.removeEventListener("focus", check);
    };
  }, [inDoubt]);

  return (
    <SessionContext.Provider
      value={inDoubt ? (confirmed.current ?? reported) : reported}
    >
      {children}
    </SessionContext.Provider>
  );
}
