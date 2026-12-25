import { afterEach, describe, expect, it, vi } from "vitest";
import {
  checkConfiguration,
  readDeploymentKeys,
  summarizeConfiguration,
} from "../../scripts/check-email-configuration";

const { begin, query, end } = vi.hoisted(() => ({
  begin: vi.fn(),
  query: vi.fn(),
  end: vi.fn(),
}));

vi.mock("postgres", () => ({ default: () => ({ begin, end }) }));

const env = {
  DIAGNOSE_DATABASE_URL:
    "postgresql://operator:fake-password@localhost/fixture",
  FIRST: "first synthetic configuration value".repeat(2),
  SECOND: "second synthetic configuration value".repeat(2),
};
const keys = readDeploymentKeys(["FIRST", "SECOND"], env);
const fixture = {
  currentKey: keys[1],
  previousKey: null,
  rotating: false,
  preferences: 1,
  optOuts: 1,
  archived: 0,
  events: 2,
  aliases: 0,
  unrelatedPreferences: 0,
  unrelatedEvents: 0,
  unrelatedAliases: 0,
};
const empty = { ...fixture, preferences: 0, optOuts: 0, events: 0 };

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
  vi.unstubAllEnvs();
});

describe("email configuration check", () => {
  it("identifies supplied configurations by position and reports only counts", () => {
    const row = { ...fixture, unexpectedField: "private metadata" };
    const report = summarizeConfiguration(row, keys);
    expect(report).toMatchObject({
      outcome: "candidate_matches",
      currentMatches: [2],
      previousMatches: [],
      counts: { optOuts: 1, preferences: 1 },
    });
    for (const value of [...Object.values(env), ...keys, row.unexpectedField]) {
      expect(JSON.stringify(report)).not.toContain(value);
    }
  });

  it("distinguishes empty registries, mismatches and stored history", () => {
    expect(
      summarizeConfiguration({ ...empty, currentKey: null }, keys).outcome,
    ).toBe("registry_empty");
    expect(summarizeConfiguration(empty, keys.slice(0, 1)).outcome).toBe(
      "no_match_no_history",
    );
    for (const history of [
      fixture,
      { ...empty, archived: 1 },
      { ...empty, events: 1 },
    ]) {
      expect(summarizeConfiguration(history, keys.slice(0, 1)).outcome).toBe(
        "no_match_with_history",
      );
      expect(
        summarizeConfiguration({ ...history, currentKey: null }, keys).outcome,
      ).toBe("review_required");
    }
  });

  it.each(["unrelatedPreferences", "unrelatedEvents", "unrelatedAliases"])(
    "stops even on a key match when %s is nonzero",
    (count) => {
      const report = summarizeConfiguration({ ...fixture, [count]: 1 }, keys);
      expect(report.outcome).toBe("review_required");
    },
  );

  it("keeps both sides of a registered rotation visible without clearing it", () => {
    const rotation = {
      ...fixture,
      rotating: true,
      previousKey: keys[0],
      aliases: 3,
    };
    expect(summarizeConfiguration(rotation, keys)).toMatchObject({
      outcome: "rotation_in_progress",
      currentMatches: [2],
      previousMatches: [1],
    });
    expect(
      summarizeConfiguration({ ...rotation, rotating: false }, keys).outcome,
    ).toBe("review_required");
    expect(
      summarizeConfiguration({ ...rotation, previousKey: keys[1] }, keys)
        .outcome,
    ).toBe("review_required");
  });

  it("does not silently substitute a runtime key or use the app database", async () => {
    vi.stubEnv("EMAIL_PREFERENCE_IDENTITY_SECRET", env.FIRST);
    for (const names of [
      [],
      ["UNKNOWN"],
      ["FIRST", "FIRST"],
      ["DIAGNOSE_DATABASE_URL"],
      [env.FIRST],
    ]) {
      expect(() => readDeploymentKeys(names, env)).toThrow();
    }
    await expect(
      checkConfiguration(["--candidate", "FIRST"], {
        FIRST: env.FIRST,
        DATABASE_URL: env.DIAGNOSE_DATABASE_URL,
      }),
    ).rejects.toThrow();
    expect(begin).not.toHaveBeenCalled();
  });

  it("abandons a filtered snapshot before reading any records", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    begin.mockImplementation((_mode, callback) => callback(query));
    query.mockResolvedValueOnce([{ complete: false }]);
    expect(await checkConfiguration(["--candidate", "SECOND"], env)).toBe(1);
    expect(begin).toHaveBeenCalledWith(
      "isolation level repeatable read read only",
      expect.any(Function),
    );
    expect(query).toHaveBeenCalledTimes(1);
    expect(log).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith(expect.stringContaining("No report"));
    expect(end).toHaveBeenCalledOnce();
  });

  it("returns a non-success status for an opt-out outside the registered keys", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    begin.mockImplementation((_mode, callback) => callback(query));
    query
      .mockResolvedValueOnce([{ complete: true }])
      .mockResolvedValueOnce([{ ...fixture, unrelatedPreferences: 1 }]);
    expect(await checkConfiguration(["--candidate", "SECOND"], env)).toBe(2);
    expect(JSON.parse(log.mock.calls[0][0])).toMatchObject({
      outcome: "review_required",
      counts: { unrelatedPreferences: 1 },
    });
    expect(end).toHaveBeenCalledOnce();
  });
});
