import { expect, test, type Page } from "@playwright/test";

/**
 * Translates the page the way Chrome does. It marks the page as translated and
 * reads each new piece of text once. The translation comes a moment later: an
 * element with the translated words goes in, and the text goes out. If the
 * words have changed by then, Chrome doesn't notice. It also misses changes
 * that come together with one on an element that has "translate" in its class,
 * and it looks only once inside an element with a tooltip.
 *
 * Sometimes Chrome gives up. It then takes its translations out again and puts
 * back the words that it read.
 */
function translate(givesUp: boolean) {
  const seen = new WeakSet<Node>();
  const finished = new WeakSet<Node>();
  const readNewText = () => {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    const texts: { text: Text; words: string; translation: Element }[] = [];
    while (walker.nextNode()) {
      const text = walker.currentNode as Text;
      const skip = "script, style, textarea, font, [translate=no]";
      if (!text.data.trim() || seen.has(text)) continue;
      if (text.parentElement?.closest(skip)) continue;
      const tooltip = text.parentElement?.closest("[title]");
      if (tooltip && finished.has(tooltip)) continue;
      seen.add(text);
      const translation = document.createElement("font");
      const inner = document.createElement("font");
      translation.style.verticalAlign = inner.style.verticalAlign = "inherit";
      inner.textContent = `[${text.data.trim()}]`;
      translation.append(inner);
      texts.push({ text, words: text.data, translation });
    }
    document.querySelectorAll("[title]").forEach((element) => finished.add(element));
    setTimeout(() => {
      const inPage = texts.filter(({ text }) => text.parentNode);
      for (const { text, translation } of inPage) text.before(translation);
      for (const { text } of inPage) text.remove();
      if (!givesUp) return;
      noticeChanges.disconnect();
      for (const { text, words, translation } of inPage) {
        text.data = words;
        translation.replaceWith(text);
      }
      document.documentElement.classList.remove("translated-ltr");
    }, 300);
  };
  const noticeChanges = new MutationObserver((records) => {
    const missed = records.some(({ target }) => {
      return target instanceof Element && target.className.toString().includes("translate");
    });
    if (!missed) setTimeout(readNewText, 30);
  });
  document.documentElement.classList.add("translated-ltr");
  setTimeout(() => {
    readNewText();
    noticeChanges.observe(document.body, {
      characterData: true,
      childList: true,
      subtree: true,
    });
  }, 30);
}

/** Chrome's translator runs outside the page's own scripts. */
async function translateLikeChrome(page: Page, { givesUp = false } = {}) {
  const browser = await page.context().newCDPSession(page);
  const { frameTree } = await browser.send("Page.getFrameTree");
  const { executionContextId } = await browser.send("Page.createIsolatedWorld", {
    frameId: frameTree.frame.id,
    worldName: "translator",
  });
  await browser.send("Runtime.evaluate", {
    contextId: executionContextId,
    expression: `(${translate})(${givesUp})`,
  });
}

test.describe("Pages translated by the browser", () => {
  test.skip(({ browserName }) => browserName !== "chromium", "Uses Chrome's own tools.");
  test.use({ viewport: { width: 1280, height: 900 } });

  let errorScreens = 0;
  test.beforeEach(async ({ page }) => {
    errorScreens = 0;
    await page.route("**/api/error-report", async (route) => {
      errorScreens += 1;
      await route.fulfill({ json: { ok: true } });
    });
    await page.route("**/api/funnel-event", (route) => route.fulfill({ status: 202, json: { ok: true } }));
    await page.addInitScript(() => {
      window.localStorage.setItem("openvpm.cookie-consent.v1", "essential");
    });
  });

  test("signup keeps working, and its button keeps up", async ({ page }) => {
    let answerSignup = () => {};
    const signupAnswered = new Promise<void>((resolve) => { answerSignup = resolve; });
    await page.route("**/api/trpc/auth.register**", async (route) => {
      await signupAnswered;
      await route.fulfill({ status: 503, json: [] });
    });

    await page.goto("/register");
    const button = page.locator('button[type="submit"]');
    const heading = page.getByRole("heading", { level: 1 });
    const welcome = (await heading.innerText()).trim();
    await page.getByLabel(/practice name/i).fill("Test Animal Hospital");
    await page.getByLabel(/work email/i).fill("owner@example.test");
    await page.getByLabel("Clinic country", { exact: true }).selectOption("US");
    await page.getByLabel(/password/i).fill("TestPassword123!");
    await expect(button).toBeEnabled();
    const ready = (await button.innerText()).trim();
    // Many of the app's buttons have a class like this one, and many of its
    // links have a tooltip.
    await button.evaluate((element) => element.classList.add("hover:-translate-y-0.5"));
    await heading.evaluate((element) => element.setAttribute("title", "Tooltip"));

    await translateLikeChrome(page);
    await expect(button).toHaveText(`[${ready}]`);

    await button.click();
    await expect(button).toHaveText("[Creating your workspace]");
    answerSignup();
    await expect(button).toHaveText(`[${ready}]`);
    await expect(heading).toHaveText(`[${welcome}]`);
    await expect(page.getByLabel(/practice name/i)).toHaveValue("Test Animal Hospital");
    expect(errorScreens).toBe(0);
  });

  test("a late translation never covers newer words", async ({ page }) => {
    await page.goto("/register");
    const field = page.getByLabel(/practice name/i);
    const preview = page.locator("aside");
    await expect(preview).toContainText("Neighborhood Veterinary");

    // By now, Chrome has read the page and its translation is on its way.
    await translateLikeChrome(page);
    await page.waitForTimeout(100);
    await field.fill("Early Bird Vets");
    await expect(preview).toContainText("[Early Bird Vets]");

    for (const name of ["Test Animal Hospital", "Sample Pet Clinic", "Example Vets"]) {
      await field.clear();
      await field.pressSequentially(name, { delay: 40 });
      // The new words show right away, and their translation follows.
      await expect(preview).toContainText(name, { timeout: 250 });
      await expect(preview).toContainText(`[${name}]`);
    }
    expect(errorScreens).toBe(0);
  });

  test("no words are lost or old when Chrome gives up", async ({ page }) => {
    await page.goto("/register");
    const heading = page.getByRole("heading", { level: 1 });
    const welcome = await heading.innerText();
    const preview = page.locator("aside");

    await translateLikeChrome(page, { givesUp: true });
    await page.waitForTimeout(100);
    await page.getByLabel(/practice name/i).fill("Early Bird Vets");
    await expect(page.locator("html")).not.toHaveClass(/translated/);
    await expect(heading).toHaveText(welcome);
    await expect(preview).toContainText("Early Bird Vets");
    expect(errorScreens).toBe(0);
  });
});
