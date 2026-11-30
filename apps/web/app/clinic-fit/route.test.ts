import { NextRequest } from "next/server";
import { describe, expect, it } from "vitest";
import { GET } from "./route";

describe("GET /clinic-fit", () => {
  it("sends visitors to the readiness guide on the website", () => {
    const response = GET(new NextRequest("https://app.openvpm.com/clinic-fit"));

    expect(response.status).toBe(308);
    expect(response.headers.get("location")).toBe(
      "https://openvpm.com/clinic-fit",
    );
  });

  it("keeps campaign attribution and drops everything else", () => {
    const response = GET(
      new NextRequest(
        "https://app.openvpm.com/clinic-fit?utm_source=email&utm_medium=email&utm_campaign=newsletter_welcome_2&email=doctor%40example.com&next=https%3A%2F%2Fattacker.example",
      ),
    );
    const location = new URL(response.headers.get("location")!);

    expect(`${location.origin}${location.pathname}`).toBe(
      "https://openvpm.com/clinic-fit",
    );
    expect(Object.fromEntries(location.searchParams)).toEqual({
      utm_source: "email",
      utm_medium: "email",
      utm_campaign: "newsletter_welcome_2",
    });
  });
});
