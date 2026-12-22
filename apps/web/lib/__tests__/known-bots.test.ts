import { describe, expect, it } from "vitest";
import { isKnownBot } from "../known-bots";

const CHROME =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";

describe("isKnownBot", () => {
  it.each([
    "Mozilla/5.0 (Linux; Android 6.0.1; Nexus 5X Build/MMB29P) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
    "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm) Chrome/140.0.0.0 Safari/537.36",
    "Mozilla/5.0 (compatible; Yahoo! Slurp; http://help.yahoo.com/help/us/ysearch/slurp)",
    "Mozilla/5.0 (Linux; Android 5.0) AppleWebKit/537.36 (KHTML, like Gecko; compatible; Bytespider) Mobile Safari/537.36",
    "Mozilla/5.0 (compatible; HubSpot Crawler; +https://www.hubspot.com)",
    "Mozilla/5.0 (compatible; Google-NotebookLM)",
    "facebookexternalhit/1.1",
    "meta-externalagent/1.1",
    "meta-webindexer/1.1",
    CHROME.replace("Chrome/", "HeadlessChrome/"),
    `${CHROME} Chrome-Lighthouse`,
    `"${CHROME}"`,
  ])("recognizes %s", (userAgent) => {
    expect(isKnownBot(userAgent)).toBe(true);
  });

  it.each([
    CHROME,
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.6 Mobile/15E148 Safari/604.1",
    // Opened from a link inside the Facebook app.
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/22G86 [FBAN/FBIOS;FBAV/530.0.0.0;FBDV/iPhone15,3]",
    "Mozilla/5.0 (Linux; Android 13; CUBOT NOTE 50) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36",
    // The demo server reports a visitor who chose a role.
    "node",
    "",
    null,
    undefined,
  ])("keeps %s", (userAgent) => {
    expect(isKnownBot(userAgent)).toBe(false);
  });
});
