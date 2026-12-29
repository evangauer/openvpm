/** Clinic staff and pet owners sign in separately, so each has its own signals. */
export type SignInArea = "staff" | "portal";

const CHECK_LIMIT_MS = 5_000;
// A busy tablet can take a while to draw once. Drawing normally ends the wait.
const DRAW_LIMIT_MS = 1_000;
const TAB_REPLY_LIMIT_MS = 300;

/** Tabs of one browser talk through storage, which every tab can hear. */
function signalKey(
  area: SignInArea,
  signal: "signed-out" | "unsaved-asked" | "unsaved-found",
): string {
  return `openvpm:${area}:${signal}`;
}

function newSignal(): string {
  return `${Date.now()}.${Math.random()}`;
}

// Browsers can block storage. Tabs then can't reach each other, and the check
// with the server still decides what each page shows.
function readSignal(page: Window, key: string): string | null {
  try {
    return page.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function sendSignal(page: Window, key: string, value: string): void {
  try {
    page.localStorage.setItem(key, value);
  } catch {
    // See above.
  }
}

const leaving = new WeakSet<Window>();

/**
 * Lets a page close without "Leave site?" once leaving is certain: the question
 * would keep its records on screen. Chrome asks a page's listeners in the order
 * they were added, so this one has to be there before any form's.
 */
export function listenBeforeForms(page: Window): void {
  page.addEventListener("beforeunload", (event) => {
    if (leaving.has(page)) event.stopImmediatePropagation();
  });
}
if (typeof window !== "undefined") listenBeforeForms(window);

/**
 * Takes a page's records off the screen for good, then goes elsewhere. Safari
 * stops drawing a page once it asks for the next one, so the empty page has to
 * be on the screen before that. A tab in the background draws nothing, and
 * goes after a moment.
 */
export function leaveSignedInPage(
  goElsewhere: () => void,
  page: Window = window,
): void {
  leaving.add(page);
  page.document.documentElement.style.opacity = "0";
  void new Promise<void>((resolve) => {
    // A timer set while drawing runs once that has reached the screen.
    page.requestAnimationFrame(() => page.setTimeout(resolve, 0));
    page.setTimeout(resolve, DRAW_LIMIT_MS);
  }).then(goElsewhere);
}

/** Loads a page again, unless that would replace where it is already going. */
export function reloadUnlessLeaving(page: Window = window): void {
  if (!leaving.has(page)) page.location.reload();
}

/** Forms answer this the way they answer the browser when a page closes. */
function hasUnsavedChanges(page: Window): boolean {
  return !page.dispatchEvent(new Event("beforeunload", { cancelable: true }));
}

/**
 * Keeps records off the screen of a shared computer after sign-out.
 *
 * Browsers keep a page in memory after someone leaves it and can show it again
 * on Back without asking the server. This hides the page as the browser puts
 * it away and shows it again only while the same person is signed in. When the
 * server can't be reached, the page comes back unless someone signed out in
 * this browser since it was opened, so a lost connection never costs a signed-in
 * person their work. Other open tabs leave as soon as someone signs out.
 *
 * `stillSignedIn` rejects when it gets no answer. Returns a function that
 * removes the listeners.
 */
export function guardSignedInPage(
  area: SignInArea,
  stillSignedIn: () => Promise<boolean>,
  page: Window = window,
): () => void {
  const root = page.document.documentElement;
  const signedOutKey = signalKey(area, "signed-out");
  const lastSignOut = readSignal(page, signedOutKey);
  let visit = 0;

  const leave = () => leaveSignedInPage(() => page.location.reload(), page);

  function handlePageHide(event: PageTransitionEvent) {
    // An answer still on its way was about this visit, not the next one.
    visit += 1;
    // `persisted` is false when the browser discards the page for good.
    // Opacity, unlike visibility, can't be undone by an element further down.
    if (event.persisted) root.style.opacity = "0";
  }

  function handlePageShow(event: PageTransitionEvent) {
    if (!event.persisted) return;
    if (leaving.has(page) || readSignal(page, signedOutKey) !== lastSignOut) {
      leave();
      return;
    }
    const thisVisit = visit;
    const noAnswer = new Promise<null>((resolve) => {
      page.setTimeout(() => resolve(null), CHECK_LIMIT_MS);
    });
    void Promise.race([stillSignedIn().catch(() => null), noAnswer]).then(
      (signedIn) => {
        if (thisVisit !== visit) return;
        if (signedIn === false) leave();
        else root.style.removeProperty("opacity");
      },
    );
  }

  function handleSignal(event: StorageEvent) {
    if (!event.newValue) return;
    if (event.key === signedOutKey) leave();
    if (
      event.key === signalKey(area, "unsaved-asked") &&
      hasUnsavedChanges(page)
    ) {
      sendSignal(page, signalKey(area, "unsaved-found"), event.newValue);
    }
  }

  page.addEventListener("pagehide", handlePageHide);
  page.addEventListener("pageshow", handlePageShow);
  page.addEventListener("storage", handleSignal);
  return () => {
    page.removeEventListener("pagehide", handlePageHide);
    page.removeEventListener("pageshow", handlePageShow);
    page.removeEventListener("storage", handleSignal);
  };
}

/** Tells this browser's other tabs, and pages it keeps in memory. */
export function announceSignOut(area: SignInArea, page: Window = window): void {
  sendSignal(page, signalKey(area, "signed-out"), newSignal());
}

/** Whether this tab or another one holds changes the server doesn't have. */
export async function unsavedChangesInAnyTab(
  area: SignInArea,
  page: Window = window,
): Promise<boolean> {
  if (hasUnsavedChanges(page)) return true;
  const question = newSignal();
  return new Promise((resolve) => {
    const finish = (found: boolean) => {
      page.clearTimeout(limit);
      page.removeEventListener("storage", handleReply);
      resolve(found);
    };
    const handleReply = (event: StorageEvent) => {
      if (
        event.key === signalKey(area, "unsaved-found") &&
        event.newValue === question
      ) {
        finish(true);
      }
    };
    const limit = page.setTimeout(() => finish(false), TAB_REPLY_LIMIT_MS);
    page.addEventListener("storage", handleReply);
    sendSignal(page, signalKey(area, "unsaved-asked"), question);
  });
}
