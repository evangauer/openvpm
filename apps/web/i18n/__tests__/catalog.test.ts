import { describe, expect, it, vi } from "vitest";
import { defineCatalog, withEnglish } from "../catalog";
import { LANGUAGES, languageChoices } from "../config";

const english = {
  signIn: { submit: "Sign in", email: "Email" },
  title: "Something went wrong",
};

describe("translations", () => {
  it("shows English for a text that is missing or still empty", () => {
    expect(
      withEnglish(english, { signIn: { submit: "Accedi", email: "" } }),
    ).toEqual({
      signIn: { submit: "Accedi", email: "Email" },
      title: "Something went wrong",
    });
  });

  it("loads a language once", async () => {
    const load = vi.fn(async () => ({ default: { title: "Algo salió mal" } }));
    const catalog = defineCatalog(english, load);
    expect(load).not.toHaveBeenCalled();
    const first = catalog.load("es-419");
    expect(catalog.load("es-419")).toBe(first);
    expect(await first).toEqual({ ...english, title: "Algo salió mal" });
    expect(load).toHaveBeenCalledExactlyOnceWith("es-419");
  });

  it("stays in English when a language cannot be loaded", async () => {
    const catalog = defineCatalog(english, () =>
      Promise.reject(new Error("offline")),
    );
    expect(await catalog.load("it")).toBe(english);
  });

  it("offers clinics only languages a native speaker has reviewed", () => {
    expect(languageChoices(false)).toEqual(["en"]);
    expect(languageChoices(true)).toEqual(Object.keys(LANGUAGES));
  });
});
