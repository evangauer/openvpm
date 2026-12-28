import { expect, it } from "vitest";
import { pageSearchParams } from "../registration-entry";

it("forwards repeated and encoded query values and skips missing values", () => {
  expect(pageSearchParams({ source: "a&b", tag: ["1", "2"], missing: undefined }).toString())
    .toBe("source=a%26b&tag=1&tag=2");
});
