import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  announceSignOut,
  guardSignedInPage,
  leaveSignedInPage,
  listenBeforeForms,
  reloadUnlessLeaving,
  unsavedChangesInAnyTab,
} from "../signed-in-page";

type Listener = (event: Event) => void;

/** Just enough of a browser: tabs that share storage and can be left and reopened. */
function fakeBrowser({ storageBlocked = false } = {}) {
  const stored = new Map<string, string>();
  const tabs: Array<{ hear: (key: string, newValue: string) => void }> = [];

  function openTab({
    unsaved = false,
    inBackground = false,
    drawsAfter = 16,
  } = {}) {
    // Like Chrome, this runs a window's listeners in the order they were
    // added, even when a later one asks to go first.
    const events = new EventTarget();
    const style = {
      opacity: "",
      removeProperty: (name: string) => {
        if (name === "opacity") style.opacity = "";
      },
    };
    const reload = vi.fn();
    let inMemory = false;

    const dispatchEvent = (event: Event) => events.dispatchEvent(event);
    const tab = {
      hear: (key: string, newValue: string) => {
        if (inMemory) return;
        dispatchEvent(Object.assign(new Event("storage"), { key, newValue }));
      },
    };
    tabs.push(tab);

    const page = {
      document: { documentElement: { style } },
      location: { reload },
      localStorage: {
        getItem: (key: string) => {
          if (storageBlocked) throw new Error("blocked");
          return stored.get(key) ?? null;
        },
        setItem: (key: string, value: string) => {
          if (storageBlocked) throw new Error("blocked");
          stored.set(key, value);
          for (const other of tabs) if (other !== tab) other.hear(key, value);
        },
      },
      requestAnimationFrame: (draw: () => void) => {
        if (!inBackground) setTimeout(draw, drawsAfter);
      },
      setTimeout: (run: () => void, ms: number) => setTimeout(run, ms),
      clearTimeout: (timer: ReturnType<typeof setTimeout>) => clearTimeout(timer),
      dispatchEvent,
      addEventListener: (type: string, listener: Listener) =>
        events.addEventListener(type, listener),
      removeEventListener: (type: string, listener: Listener) =>
        events.removeEventListener(type, listener),
    } as unknown as Window;

    listenBeforeForms(page);
    if (unsaved) {
      page.addEventListener("beforeunload", (event) => event.preventDefault());
    }
    const move = (type: "pagehide" | "pageshow", persisted: boolean) =>
      dispatchEvent(Object.assign(new Event(type), { persisted }));
    return {
      page,
      reload,
      isHidden: () => style.opacity === "0",
      asksBeforeLeaving: () =>
        !dispatchEvent(new Event("beforeunload", { cancelable: true })),
      goElsewhere: (persisted = true) => {
        move("pagehide", persisted);
        inMemory = true;
      },
      comeBack: (persisted = true) => {
        inMemory = false;
        move("pageshow", persisted);
      },
    };
  }

  return { openTab };
}

/** Long enough for an answer to arrive and one frame to be drawn. */
const oneFrame = () => vi.advanceTimersByTimeAsync(20);
const noAnswer = () => new Promise<boolean>(() => undefined);
const noConnection = async (): Promise<boolean> => {
  throw new Error("offline");
};

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("coming Back to a page the browser kept in memory", () => {
  it("stays hidden until the server confirms the same person is signed in", async () => {
    const tab = fakeBrowser().openTab();
    let answer!: (signedIn: boolean) => void;
    guardSignedInPage(
      "staff",
      () => new Promise<boolean>((resolve) => (answer = resolve)),
      tab.page,
    );

    tab.goElsewhere();
    expect(tab.isHidden()).toBe(true);
    tab.comeBack();
    await vi.advanceTimersByTimeAsync(0);
    expect(tab.isHidden()).toBe(true);

    answer(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(tab.isHidden()).toBe(false);
    expect(tab.reload).not.toHaveBeenCalled();
  });

  it("loads fresh and stays hidden when nobody or someone else is signed in", async () => {
    const tab = fakeBrowser().openTab();
    guardSignedInPage("staff", async () => false, tab.page);

    tab.goElsewhere();
    tab.comeBack();
    await oneFrame();

    expect(tab.reload).toHaveBeenCalledTimes(1);
    expect(tab.isHidden()).toBe(true);
  });

  it.each([
    ["there is no connection", noConnection],
    ["the server never answers", noAnswer],
  ])("comes back as it was when %s", async (_reason, stillSignedIn) => {
    const tab = fakeBrowser().openTab();
    guardSignedInPage("staff", stillSignedIn, tab.page);

    tab.goElsewhere();
    tab.comeBack();
    await vi.advanceTimersByTimeAsync(5_000);

    expect(tab.isHidden()).toBe(false);
    expect(tab.reload).not.toHaveBeenCalled();
  });

  it("never comes back after a sign-out, with or without a connection", async () => {
    const browser = fakeBrowser();
    const kept = browser.openTab();
    const signOutTab = browser.openTab();
    const stillSignedIn = vi.fn(noConnection);
    guardSignedInPage("staff", stillSignedIn, kept.page);

    kept.goElsewhere();
    announceSignOut("staff", signOutTab.page);
    kept.comeBack();
    await vi.advanceTimersByTimeAsync(5_000);

    expect(kept.reload).toHaveBeenCalledTimes(1);
    expect(kept.isHidden()).toBe(true);
    expect(stillSignedIn).not.toHaveBeenCalled();
  });

  it("isn't affected by a sign-out from before it was opened", async () => {
    const browser = fakeBrowser();
    announceSignOut("staff", browser.openTab().page);
    const tab = browser.openTab();
    guardSignedInPage("staff", async () => true, tab.page);

    tab.goElsewhere();
    tab.comeBack();
    await vi.advanceTimersByTimeAsync(0);

    expect(tab.isHidden()).toBe(false);
    expect(tab.reload).not.toHaveBeenCalled();
  });

  it("ignores an answer that belongs to an earlier visit", async () => {
    const tab = fakeBrowser().openTab();
    const answers: Array<(signedIn: boolean) => void> = [];
    guardSignedInPage(
      "staff",
      () => new Promise<boolean>((resolve) => answers.push(resolve)),
      tab.page,
    );

    tab.goElsewhere();
    tab.comeBack();
    tab.goElsewhere();
    tab.comeBack();
    answers[0]!(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(tab.isHidden()).toBe(true);

    answers[1]!(false);
    await oneFrame();
    expect(tab.reload).toHaveBeenCalledTimes(1);
  });

  it("does nothing on an ordinary load or when the browser discards the page", async () => {
    const tab = fakeBrowser().openTab();
    const stillSignedIn = vi.fn(async () => true);
    guardSignedInPage("staff", stillSignedIn, tab.page);

    tab.comeBack(false);
    tab.goElsewhere(false);
    await vi.advanceTimersByTimeAsync(5_000);

    expect(tab.isHidden()).toBe(false);
    expect(stillSignedIn).not.toHaveBeenCalled();
    expect(tab.reload).not.toHaveBeenCalled();
  });

  it("asks the server when the browser blocks storage", async () => {
    const tab = fakeBrowser({ storageBlocked: true }).openTab();
    guardSignedInPage("staff", async () => false, tab.page);

    announceSignOut("staff", tab.page);
    tab.goElsewhere();
    tab.comeBack();
    await oneFrame();

    expect(tab.reload).toHaveBeenCalledTimes(1);
  });

  it("stops watching once removed", async () => {
    const browser = fakeBrowser();
    const tab = browser.openTab();
    guardSignedInPage("staff", async () => false, tab.page)();

    tab.goElsewhere();
    expect(tab.isHidden()).toBe(false);
    tab.comeBack();
    announceSignOut("staff", browser.openTab().page);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(tab.reload).not.toHaveBeenCalled();
  });
});

describe("signing out with other tabs open", () => {
  it("clears every tab at once, without a form's prompt holding one open", async () => {
    const browser = fakeBrowser();
    const writing = browser.openTab({ unsaved: true });
    const inBackground = browser.openTab({ inBackground: true });
    for (const tab of [writing, inBackground]) {
      guardSignedInPage("staff", async () => true, tab.page);
    }
    expect(writing.asksBeforeLeaving()).toBe(true);

    announceSignOut("staff", browser.openTab().page);
    expect(writing.isHidden()).toBe(true);
    expect(inBackground.isHidden()).toBe(true);
    expect(writing.asksBeforeLeaving()).toBe(false);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(writing.reload).toHaveBeenCalledTimes(1);
    expect(inBackground.reload).toHaveBeenCalledTimes(1);
  });

  it("keeps staff and client portal sign-outs apart", async () => {
    const browser = fakeBrowser();
    const staff = browser.openTab();
    guardSignedInPage("staff", async () => true, staff.page);

    announceSignOut("portal", browser.openTab().page);
    await vi.advanceTimersByTimeAsync(5_000);

    expect(staff.isHidden()).toBe(false);
    expect(staff.reload).not.toHaveBeenCalled();
  });

  it("finds unsaved changes in this tab or another one", async () => {
    const browser = fakeBrowser();
    const here = browser.openTab();
    const saved = browser.openTab();
    guardSignedInPage("staff", async () => true, saved.page);

    const nothing = unsavedChangesInAnyTab("staff", here.page);
    await vi.advanceTimersByTimeAsync(300);
    await expect(nothing).resolves.toBe(false);

    await expect(
      unsavedChangesInAnyTab("staff", browser.openTab({ unsaved: true }).page),
    ).resolves.toBe(true);

    guardSignedInPage(
      "staff",
      async () => true,
      browser.openTab({ unsaved: true }).page,
    );
    await expect(unsavedChangesInAnyTab("staff", here.page)).resolves.toBe(true);
  });

  it("goes elsewhere once the hidden page is drawn, and never shows it again", async () => {
    const tab = fakeBrowser({ storageBlocked: true }).openTab({ unsaved: true });
    guardSignedInPage("staff", noConnection, tab.page);

    const goElsewhere = vi.fn(() => tab.goElsewhere());
    leaveSignedInPage(goElsewhere, tab.page);
    expect(tab.isHidden()).toBe(true);
    expect(tab.asksBeforeLeaving()).toBe(false);
    expect(goElsewhere).not.toHaveBeenCalled();
    await oneFrame();
    expect(goElsewhere).toHaveBeenCalledTimes(1);

    tab.comeBack();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(goElsewhere).toHaveBeenCalledTimes(1);

    expect(tab.isHidden()).toBe(true);
    expect(tab.reload).toHaveBeenCalledTimes(1);
  });

  it("waits for a busy tablet to draw the empty page", async () => {
    const tab = fakeBrowser().openTab({ drawsAfter: 400 });
    const goElsewhere = vi.fn();
    leaveSignedInPage(goElsewhere, tab.page);
    expect(tab.isHidden()).toBe(true);

    await vi.advanceTimersByTimeAsync(390);
    expect(goElsewhere).not.toHaveBeenCalled();
    await oneFrame();
    expect(goElsewhere).toHaveBeenCalledTimes(1);
  });

  it("doesn't let a reload replace the way to the sign-in page", () => {
    const tab = fakeBrowser().openTab();
    leaveSignedInPage(() => undefined, tab.page);
    reloadUnlessLeaving(tab.page);
    expect(tab.reload).not.toHaveBeenCalled();

    const other = fakeBrowser().openTab();
    reloadUnlessLeaving(other.page);
    expect(other.reload).toHaveBeenCalledTimes(1);
  });

  it("listens ahead of every form from the moment the file loads", async () => {
    const tab = fakeBrowser().openTab();
    vi.stubGlobal("window", tab.page);
    vi.resetModules();
    const loaded = await import("../signed-in-page");
    tab.page.addEventListener("beforeunload", (event) => event.preventDefault());
    expect(tab.asksBeforeLeaving()).toBe(true);

    loaded.leaveSignedInPage(() => undefined);
    vi.unstubAllGlobals();

    expect(tab.asksBeforeLeaving()).toBe(false);
  });
});

describe("pages that show records", () => {
  const source = (path: string) => readFileSync(path, "utf8");

  it("guards every staff page through the dashboard layout", () => {
    expect(source("app/(dashboard)/layout.tsx")).toMatch(
      /return \(\s+<SignedInPageGuard>/,
    );
    expect(source("components/layout/sidebar.tsx")).toContain("signOutStaff()");
    const guard = source("components/layout/signed-in-page-guard.tsx");
    expect(guard).toContain("guardSignedInPage(");
    expect(guard).toContain('cache: "no-store"');
    // A failed session lookup must not throw away unsaved work.
    expect(guard).toContain("<SessionContext.Provider");
    expect(guard).not.toContain("getSession");
  });

  it("guards the client portal", () => {
    const shell = source("components/portal/portal-shell.tsx");
    expect(shell).toContain('guardSignedInPage("portal"');
    expect(shell).toContain('announceSignOut("portal")');
    expect(shell).toContain("leaveSignedInPage(");
  });
});
