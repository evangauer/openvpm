import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  announceSignOut: vi.fn(),
  error: vi.fn(),
  leaveSignedInPage: vi.fn((goElsewhere: () => void) => goElsewhere()),
  loading: vi.fn(() => "notice"),
  unsavedChangesInAnyTab: vi.fn(),
}));

vi.mock("sonner", () => ({
  toast: { error: mocks.error, loading: mocks.loading },
}));
vi.mock("@/lib/signed-in-page", () => ({
  announceSignOut: mocks.announceSignOut,
  leaveSignedInPage: mocks.leaveSignedInPage,
  unsavedChangesInAnyTab: mocks.unsavedChangesInAnyTab,
}));

import { signOutStaff } from "../staff-sign-out";

const confirm = vi.fn();
const assign = vi.fn();
const token = vi.fn();
const signOut = vi.fn();

const lostConnection = async () => {
  throw new TypeError("Failed to fetch");
};
/** The headers arrive, and the rest never does. */
const neverFinishes = () =>
  new Response(new ReadableStream(), {
    headers: { "Content-Type": "application/json" },
  });

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("window", { confirm, location: { assign } });
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) =>
    url === "/api/auth/csrf" ? token() : signOut(url, init),
  );
  mocks.unsavedChangesInAnyTab.mockResolvedValue(false);
  token.mockImplementation(async () => Response.json({ csrfToken: "a-token" }));
  signOut.mockImplementation(async () =>
    Response.json({ url: "https://clinic.example/login" }),
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("signOutStaff", () => {
  it("signs out and clears every tab, without asking when nothing is unsaved", async () => {
    await signOutStaff();

    expect(confirm).not.toHaveBeenCalled();
    const [url, init] = signOut.mock.calls[0]!;
    expect(url).toBe("/api/auth/signout");
    expect(init.method).toBe("POST");
    expect(Object.fromEntries(init.body)).toEqual({
      csrfToken: "a-token",
      callbackUrl: "/login",
      json: "true",
    });
    expect(mocks.announceSignOut).toHaveBeenCalledWith("staff");
    expect(assign).toHaveBeenCalledWith("/login");
    expect(mocks.error).not.toHaveBeenCalled();
  });

  it("asks before losing unsaved changes, and stays signed in on Cancel", async () => {
    mocks.unsavedChangesInAnyTab.mockResolvedValue(true);
    confirm.mockReturnValueOnce(false);
    await signOutStaff();
    expect(signOut).not.toHaveBeenCalled();
    expect(mocks.leaveSignedInPage).not.toHaveBeenCalled();

    confirm.mockReturnValueOnce(true);
    await signOutStaff();
    expect(signOut).toHaveBeenCalledTimes(1);
    expect(mocks.leaveSignedInPage).toHaveBeenCalledTimes(1);
  });

  it("signs out once when the button is pressed twice", async () => {
    await Promise.all([signOutStaff(), signOutStaff()]);
    expect(signOut).toHaveBeenCalledTimes(1);
  });

  it("clears every tab once the session ended, also when the rest of the answer never comes", async () => {
    vi.useFakeTimers();
    signOut.mockResolvedValue(neverFinishes());
    const done = signOutStaff();
    await vi.advanceTimersByTimeAsync(5_000);
    await done;

    expect(mocks.announceSignOut).toHaveBeenCalledWith("staff");
    expect(assign).toHaveBeenCalledWith("/login");
  });

  it("can be pressed again when the first answer never comes", async () => {
    vi.useFakeTimers();
    token.mockResolvedValueOnce(neverFinishes());
    const done = signOutStaff();
    await vi.advanceTimersByTimeAsync(5_000);
    await done;
    expect(signOut).not.toHaveBeenCalled();
    expect(mocks.error).toHaveBeenCalled();

    await signOutStaff();
    expect(assign).toHaveBeenCalledWith("/login");
  });

  it.each([
    ["there is no connection", () => token.mockImplementation(lostConnection)],
    ["the connection drops halfway", () => signOut.mockImplementation(lostConnection)],
    ["the server can't answer", () => signOut.mockResolvedValue(new Response(null, { status: 503 }))],
    ["something else answers", () => signOut.mockResolvedValue(new Response("<html>Blocked</html>"))],
    [
      "next-auth wants a new token",
      () =>
        signOut.mockResolvedValue(
          Response.json({ url: "https://clinic.example/api/auth/signout?csrf=true" }),
        ),
    ],
  ])("says so and keeps every page when %s", async (_reason, arrange) => {
    arrange();
    await signOutStaff();

    expect(mocks.announceSignOut).not.toHaveBeenCalled();
    expect(mocks.leaveSignedInPage).not.toHaveBeenCalled();
    expect(mocks.error).toHaveBeenCalledWith(
      "You're still signed in. Check your connection and try again.",
      { id: "notice" },
    );
  });
});
