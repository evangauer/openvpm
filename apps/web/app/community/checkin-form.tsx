"use client";

import { useRef, useState, type FormEvent } from "react";
import {
  Check,
  Code2,
  Compass,
  Stethoscope,
  ClipboardList,
} from "lucide-react";
import { activities, type Activity } from "@/lib/community/options";

const icons = {
  exploring: Compass,
  building: Code2,
  piloting: ClipboardList,
  running: Stethoscope,
};
const field =
  "mt-2 w-full rounded-lg border border-slate-300 bg-white px-3 py-2.5 text-base focus:outline-teal-700";
const button =
  "w-full rounded-lg bg-teal-700 px-4 py-3 text-sm font-semibold text-white hover:bg-teal-800 disabled:opacity-60";
const heading = "text-2xl font-bold tracking-tight sm:text-3xl";

export function CheckinForm({
  countries,
}: {
  countries: { code: string; name: string }[];
}) {
  const [mode, setMode] = useState<"submit" | "withdraw" | "saved" | "removed">(
    "submit",
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [receipt, setReceipt] = useState("");
  const [permission, setPermission] = useState(false);
  const pendingCode = useRef<string | null>(null);

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const form = new FormData(event.currentTarget);
    const withdrawing = mode === "withdraw";
    setBusy(true);
    setError("");
    try {
      // Reuse the receipt if the browser missed the response to a successful write.
      if (!withdrawing) pendingCode.current ??= crypto.randomUUID();
      const code = withdrawing ? receipt.trim() : pendingCode.current!;
      const mapConsent = form.has("mapConsent");
      const payload = withdrawing
        ? { action: "withdraw", code }
        : {
            action: "submit",
            code,
            country: form.get("country"),
            activity: form.get("activity"),
            mapConsent,
          };
      const response = await fetch("/api/community/check-in", {
        method: "POST",
        credentials: "omit",
        referrerPolicy: "no-referrer",
        redirect: "error",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (response.status === 429) {
        setError("Too many requests. Please try again in an hour.");
      } else if (withdrawing && [400, 404].includes(response.status)) {
        setError("We couldn’t find that code. Check it and try again.");
      } else if (response.status === 409) {
        setReceipt(code);
        setError(
          "This code was already used. Remove the earlier check-in before sending another.",
        );
        setMode("withdraw");
      } else if (response.ok && (await response.json()).ok === true) {
        setReceipt(withdrawing ? "" : code);
        setPermission(mapConsent);
        setMode(withdrawing ? "removed" : "saved");
      } else {
        setError("We couldn’t confirm your request. Please try again.");
      }
    } catch {
      setError(
        "We couldn’t confirm your request. Check your connection and try again.",
      );
    } finally {
      setBusy(false);
    }
  }

  if (mode === "removed")
    return (
      <div role="status">
        <h1 className={heading}>Check-in removed</h1>
        <p className="mt-3 text-sm leading-6">
          Your answers and map permission have been cleared. We review public
          markers separately, so changes to the globe may take time.
        </p>
      </div>
    );

  if (mode === "saved")
    return (
      <div role="status">
        <Check aria-hidden className="mb-3 text-teal-700" />
        <h1 className={heading}>Thanks for checking in!</h1>
        <p className="mt-3 text-sm leading-6">
          {permission
            ? "We’ll review your country for the globe. Your activity stays private."
            : "Your response is private. We won’t use it for the public globe."}
        </p>
        <p className="mt-5 text-sm font-semibold">Save your removal code</p>
        <p className="mt-1 text-sm text-slate-600">
          You’ll need it to remove this response later at
          app.openvpm.com/community. We can’t recover it.
        </p>
        <code className="my-3 block select-all break-all rounded-lg bg-slate-100 p-3 text-sm">
          {receipt}
        </code>
        <button
          type="button"
          className="text-sm font-medium text-teal-700 underline"
          onClick={() => setMode("withdraw")}
        >
          Remove this check-in
        </button>
      </div>
    );

  return (
    <form method="post" onSubmit={send}>
      <fieldset disabled={busy} className="min-w-0 space-y-5">
        {mode === "submit" ? (
          <>
            <div>
              <h1 className={heading}>Where are you using OpenVPM?</h1>
              <p className="mt-2 text-sm leading-6 text-slate-600">
                Share a one-time update with the OpenVPM team. No sign-in,
                clinic details or patient records. Usage statistics stay
                unchanged.
              </p>
            </div>
            <label className="block text-sm font-semibold">
              Country or territory
              <select
                name="country"
                className={field + " font-normal"}
                required
                defaultValue=""
              >
                <option value="" disabled>
                  Choose a country or territory
                </option>
                {countries.map(({ code, name }) => (
                  <option key={code} value={code}>
                    {name}
                  </option>
                ))}
              </select>
            </label>
            <fieldset>
              <legend className="mb-2 text-sm font-semibold">
                What are you doing with OpenVPM?
              </legend>
              <div className="grid gap-2">
                {Object.entries(activities).map(([value, label]) => {
                  const Icon = icons[value as Activity];
                  return (
                    <label
                      key={value}
                      className="flex cursor-pointer items-center gap-3 rounded-lg border border-slate-200 px-3 py-3 text-sm hover:border-teal-500 has-[:checked]:border-teal-600 has-[:checked]:bg-teal-50"
                    >
                      <Icon
                        size={18}
                        aria-hidden
                        className="shrink-0 text-teal-700"
                      />
                      {label}
                      <input
                        type="radio"
                        name="activity"
                        value={value}
                        required
                        className="ml-auto size-4 shrink-0 accent-teal-700"
                      />
                    </label>
                  );
                })}
              </div>
            </fieldset>
            <label className="flex cursor-pointer items-start gap-3 text-sm">
              <input
                type="checkbox"
                name="mapConsent"
                className="mt-0.5 size-4 shrink-0 accent-teal-700"
              />
              <span>
                Allow OpenVPM to show my country on the public globe after
                review. <span className="text-slate-500">(Optional)</span>
                <span className="mt-1 block text-xs leading-5 text-slate-600">
                  Only the country can appear. You’ll get a code to remove your
                  response.
                </span>
              </span>
            </label>
          </>
        ) : (
          <>
            <h1 className={heading}>Remove a check-in</h1>
            <label className="block text-sm font-semibold">
              Removal code
              <input
                type="text"
                autoComplete="off"
                spellCheck={false}
                required
                maxLength={48}
                className={field + " font-mono font-normal"}
                value={receipt}
                onChange={(event) => setReceipt(event.target.value)}
              />
            </label>
            <p className="text-sm text-slate-600">
              This clears your answers and withdraws permission to use them on
              the globe.
            </p>
          </>
        )}
        {error && (
          <p role="alert" className="text-sm text-red-700">
            {error}
          </p>
        )}
        <button type="submit" className={button}>
          {busy
            ? "Please wait…"
            : mode === "submit"
              ? "Send check-in"
              : "Confirm removal"}
        </button>
        <button
          type="button"
          className="block w-full text-sm text-slate-600 underline underline-offset-4"
          onClick={() => {
            setError("");
            setMode(mode === "submit" ? "withdraw" : "submit");
          }}
        >
          {mode === "submit"
            ? "Remove a previous check-in"
            : "Back to check-in"}
        </button>
      </fieldset>
    </form>
  );
}
