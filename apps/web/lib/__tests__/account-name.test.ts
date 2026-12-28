import { describe, expect, it } from "vitest";
import { greetingName, nameFromEmail } from "../account-name";

describe("nameFromEmail", () => {
  it("makes a display name from the address", () => {
    expect(nameFromEmail("jane.smith@example.com")).toBe("Jane Smith");
    expect(nameFromEmail("front-desk@example.com")).toBe("Front Desk");
    expect(nameFromEmail("info@example.com")).toBe("Info");
    expect(nameFromEmail("@example.com")).toBe("Practice Owner");
  });
});

describe("greetingName", () => {
  const greet = (name: string | null | undefined) =>
    greetingName(name, "info@example.com");

  it("greets by first name", () => {
    expect(greet("  Sam Rivera ")).toBe("Sam");
    expect(greet("Sam Rivera, DVM")).toBe("Sam");
    expect(greet("Sam")).toBe("Sam");
  });

  it("keeps a title with the last name", () => {
    expect(greet("Dr. Sam Rivera")).toBe("Dr. Rivera");
    expect(greet("Dr Sam Rivera DVM")).toBe("Dr Rivera");
    expect(greet("Dr. Sam Rivera, DVM, CVPM")).toBe("Dr. Rivera");
    expect(greet("Ms. Rivera")).toBe("Ms. Rivera");
  });

  it("has no name to use when there is only a title or nothing", () => {
    expect(greet("Dr.")).toBeNull();
    expect(greet("DVM")).toBeNull();
    expect(greet(", DVM")).toBeNull();
    expect(greet("")).toBeNull();
    expect(greet(null)).toBeNull();
    expect(greet("x".repeat(41))).toBeNull();
  });

  it("never greets by a name that was made from the address", () => {
    expect(greetingName("Info", "info@example.com")).toBeNull();
    expect(greetingName("Drsmith", "drsmith@example.com")).toBeNull();
    expect(greetingName("Front Desk", "front.desk@example.com")).toBeNull();
    expect(greetingName("Sam Rivera", "front.desk@example.com")).toBe("Sam");
  });
});
