import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("pages stay pre-built", () => {
  // Reading a cookie or header here would build every page again for each
  // visitor, only to pick a language.
  it.each(["app/layout.tsx", "app/(auth)/login/layout.tsx"])(
    "%s does not look at the request",
    (file) => {
      const source = readFileSync(file, "utf8");
      expect(source).not.toMatch(/next\/headers|async function|await /);
    },
  );
});
