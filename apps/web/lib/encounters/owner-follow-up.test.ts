import { expect, it } from "vitest";
import { ownerFollowUp } from "./owner-follow-up";
const signed = {
  followUpDisposition: "scheduled",
  followUpResolution: null,
  followUpDueDate: null,
};
const date = (d: Date | string) => String(d);
it.each(["cancelled", "no_show", "unknown"])(
  "omits a stale %s booking from the handout",
  (status) => {
    expect(
      ownerFollowUp(signed, { status, startTime: "Stale date" }, date, date),
    ).toBe("Contact the clinic to confirm follow-up");
  },
);
it("uses the replacement date and distinguishes a due date from a booking", () => {
  expect(
    ownerFollowUp(
      { ...signed, followUpResolution: "scheduled" },
      { status: "confirmed", startTime: "New date" },
      date,
      date,
    ),
  ).toBe("New date");
  expect(
    ownerFollowUp(
      {
        ...signed,
        followUpDisposition: "needed",
        followUpDueDate: "2027-01-01",
      },
      null,
      date,
      date,
    ),
  ).toBe("Needed by 2027-01-01");
  expect(
    ownerFollowUp(
      { ...signed, followUpResolution: "completed" },
      null,
      date,
      date,
    ),
  ).toBe("Completed");
});
