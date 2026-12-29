import { afterEach, describe, expect, it, vi } from "vitest";
import { savedLanguage, saveLanguage } from "../saved-language";

function browser(storage: Partial<Storage>) {
  vi.stubGlobal("window", { localStorage: storage });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("saved language", () => {
  it("remembers the choice in this browser", () => {
    vi.stubEnv("NODE_ENV", "development");
    const saved = new Map<string, string>();
    browser({
      getItem: (key) => saved.get(key) ?? null,
      setItem: (key, value) => void saved.set(key, value),
    });
    expect(savedLanguage()).toBe("en");
    saveLanguage("es-419");
    expect(savedLanguage()).toBe("es-419");
  });

  it.each(["fr", "", "constructor"])("ignores the unknown value %j", (value) => {
    browser({ getItem: () => value });
    expect(savedLanguage()).toBe("en");
  });

  it("returns to English when the language is not offered anymore", () => {
    browser({ getItem: () => "es-419" });
    vi.stubEnv("NODE_ENV", "production");
    expect(savedLanguage()).toBe("en");
  });

  it("works in a browser that blocks storage", () => {
    const blocked = () => {
      throw new Error("blocked");
    };
    browser({ getItem: blocked, setItem: blocked });
    expect(() => saveLanguage("it")).not.toThrow();
    expect(savedLanguage()).toBe("en");
  });
});
