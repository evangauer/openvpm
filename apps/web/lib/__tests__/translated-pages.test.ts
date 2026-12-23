import { afterEach, describe, expect, it, vi } from "vitest";

// How it treats a translated page needs a real browser. That test is
// e2e/translated-page.spec.ts.

/** Opens a page the way Next.js does, and shows what is being watched. */
async function openPage(className = "") {
  const html = { className };
  const watched: { target: unknown; options: MutationObserverInit }[] = [];
  const observers: { changed: () => void; target?: unknown }[] = [];
  vi.stubGlobal("document", { documentElement: html });
  vi.stubGlobal(
    "MutationObserver",
    class {
      private entry: (typeof observers)[number];
      constructor(callback: (records: MutationRecord[]) => void) {
        this.entry = { changed: () => callback([]) };
        observers.push(this.entry);
      }
      observe(target: unknown, options: MutationObserverInit) {
        this.entry.target = target;
        watched.push({ target, options });
      }
      disconnect() {
        this.entry.target = undefined;
      }
      takeRecords() {
        return [];
      }
    },
  );
  vi.resetModules();
  await import("../../instrumentation-client");
  return {
    watched,
    setClass(next: string) {
      html.className = next;
      for (const { target, changed } of observers) {
        if (target === html) changed();
      }
    },
  };
}

const wholePage = { characterData: true, childList: true, subtree: true };

afterEach(() => vi.unstubAllGlobals());

describe("translated pages", () => {
  it("are not watched until the browser translates one", async () => {
    const page = await openPage();
    page.setClass("dark");
    expect(page.watched).toEqual([
      { target: document.documentElement, options: { attributeFilter: ["class"] } },
    ]);
  });

  it.each(["translated-ltr", "dark translated-rtl"])(
    "are watched once the browser marks the page as %s",
    async (className) => {
      const page = await openPage("dark");
      page.setClass(className);
      page.setClass(`${className} wide`);
      expect(page.watched.slice(1)).toEqual([
        { target: document, options: wholePage },
      ]);
    },
  );

  it("are watched when the browser was faster than the app", async () => {
    const page = await openPage("translated-ltr");
    expect(page.watched.at(-1)).toEqual({ target: document, options: wholePage });
  });
});
