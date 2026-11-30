import { expect, it } from "vitest";
import { portalClinicPhoneHref } from "../contact";

it.each([
  ["(555) 867-5309", "tel:5558675309"],
  ["+1 (555) 867-5309 ext 123", "tel:+15558675309;ext=123"],
  ["5558675309 extension 123", "tel:5558675309;ext=123"],
  ["5558675309 x45", "tel:5558675309;ext=45"],
  ["5558675309 Ext. 12", "tel:5558675309;ext=12"],
  ["5558675309#12", "tel:5558675309;ext=12"],
  ["5558675309 or 5558675310", null],
  ["call 5558675309", null],
  ["5558675309,123", null],
  ["5558675309 ext", null],
  ["", null],
])("preserves the dial target for %s", (input, expected) => {
  expect(portalClinicPhoneHref(input)).toBe(expected);
});
