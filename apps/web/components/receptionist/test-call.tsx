"use client";

import { useState } from "react";
import Link from "next/link";
import { CheckCircle2, PhoneCall } from "lucide-react";
import { toast } from "sonner";
import { trpc } from "@/lib/trpc";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { FormField } from "@/components/ui/form-field";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { receptionistSelectClass, type ReceptionistSetup } from "./setup-types";
import { receptionistCallPath } from "./presentation";

export function ReceptionistTestCall({
  data,
  onApproved,
}: {
  data: ReceptionistSetup;
  onApproved: () => void;
}) {
  const utils = trpc.useUtils();
  const [callerNumber, setCallerNumber] = useState("");
  const [selectedCall, setSelectedCall] = useState("");
  const [reviewedCallId, setReviewedCallId] = useState<string | null>(null);
  const [checks, setChecks] = useState({
    greeting: false,
    practiceInformation: false,
    messageCapture: false,
    handoff: false,
  });
  const refresh = () =>
    utils.receptionist.getConfig.invalidate({
      locationId: data.config.locationId,
    });
  const start = trpc.receptionist.startTest.useMutation({
    onSuccess: async () => {
      await refresh();
      toast.success(
        "Test window opened. Call your receptionist from the number you entered.",
      );
    },
    onError: (e) => toast.error(e.message),
  });
  const cancel = trpc.receptionist.cancelTest.useMutation({
    onSuccess: async () => {
      await refresh();
      toast.success("Test window closed");
    },
    onError: (e) => toast.error(e.message),
  });
  const approve = trpc.receptionist.approveTest.useMutation({
    onSuccess: async () => {
      await refresh();
      toast.success("Test review saved");
      onApproved();
    },
    onError: (e) => toast.error(e.message),
  });
  const completed = data.recentTestCalls.filter(
    (call) => call.status === "ended",
  );
  // Selection text is only a lookup key. Links and mutations use the record
  // returned for this practice, never an arbitrary value from the DOM.
  const selectedRecord = selectedCall
    ? completed.find((call) => call.id === selectedCall)
    : completed[0];
  const callId = selectedRecord?.id ?? "";
  const labels = {
    greeting:
      "The greeting and AI disclosure were clear, and interruptions worked.",
    practiceInformation:
      "Hours, practice answers, and emergency directions matched our approved information.",
    messageCapture:
      "The caller's message and contact details appeared correctly in the inbox.",
    handoff: data.config.transferNumber
      ? "A staff member answered the transfer successfully."
      : "The receptionist captured a request without promising a confirmed appointment.",
  };
  const busy = start.isPending || cancel.isPending || approve.isPending;
  return (
    <div className="flex flex-col gap-5">
      {data.approvedTest?.revision === data.revision ? (
        <div
          role="status"
          className="flex items-start gap-3 rounded-lg border border-primary/25 bg-primary/5 p-4"
        >
          <CheckCircle2
            className="mt-0.5 size-5 shrink-0 text-primary"
            aria-hidden="true"
          />
          <div>
            <p className="font-medium">
              Draft {data.revision} has a reviewed test call
            </p>
            <p className="mt-1 text-sm text-muted-foreground">
              You can activate this version when all connection checks are
              ready.
            </p>
          </div>
        </div>
      ) : null}
      <Card>
        <CardHeader>
          <CardTitle>Try a call before going live</CardTitle>
          <CardDescription>
            Only your test caller hears this draft. Other callers keep using the
            published version, or your carrier fallback if the receptionist is
            paused.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-5">
          {data.testWindow ? (
            <div className="flex flex-col gap-3 rounded-md border border-border p-4">
              <p className="text-sm font-medium">
                Test calls are open for {data.testWindow.callerNumber}
              </p>
              <p className="text-sm text-muted-foreground">
                Call {data.phoneNumbers.join(" or ")} before{" "}
                {new Date(data.testWindow.expiresAt).toLocaleTimeString(
                  undefined,
                  {
                    timeZone: data.timezone,
                    hour: "numeric",
                    minute: "2-digit",
                  },
                )}{" "}
                ({data.timezone}). Use the exact caller number you registered.
              </p>
              <Button
                variant="outline"
                className="self-start"
                disabled={busy}
                onClick={() =>
                  cancel.mutate({ locationId: data.config.locationId })
                }
              >
                Close test window
              </Button>
            </div>
          ) : (
            <form
              className="flex flex-col gap-3"
              onSubmit={(event) => {
                event.preventDefault();
                start.mutate({
                  locationId: data.config.locationId,
                  callerNumber,
                  expectedRevision: data.revision,
                });
              }}
            >
              <FormField
                label="Your test caller number"
                htmlFor="receptionist-test-caller"
                description="Use the mobile or desk phone you will call from, including the country code."
              >
                <Input
                  id="receptionist-test-caller"
                  type="tel"
                  value={callerNumber}
                  onChange={(e) => setCallerNumber(e.target.value)}
                  placeholder="+12025550123"
                  pattern="\+[1-9][0-9]{7,14}"
                  maxLength={16}
                  required
                />
              </FormField>
              <Button
                type="submit"
                className="self-start"
                disabled={busy || !data.readiness.canTest}
              >
                <PhoneCall className="mr-2 size-4" aria-hidden="true" />
                {start.isPending ? "Opening test window…" : "Open test window"}
              </Button>
              {!data.readiness.canTest ? (
                <p role="status" className="text-sm text-muted-foreground">
                  Complete the connection and practice information checks before
                  opening a test window.
                </p>
              ) : null}
            </form>
          )}
          <div className="rounded-md bg-muted p-4">
            <h3 className="text-sm font-semibold">During your test call</h3>
            <ol className="mt-3 list-decimal space-y-2 pl-5 text-sm text-muted-foreground">
              <li>Listen to the greeting, then interrupt with a question.</li>
              <li>
                Ask about opening hours, a practice FAQ, and your emergency
                contact instructions.
              </li>
              <li>
                Leave a made-up message and callback number. Check that they
                appear in the call inbox.
              </li>
              <li>
                {data.config.transferNumber
                  ? "Ask to speak to staff and have a team member answer the transfer."
                  : "Make an appointment request and check that the receptionist says staff must confirm it."}
              </li>
            </ol>
            <p className="mt-3 text-xs text-muted-foreground">
              Use synthetic details. Test calls count toward voice usage.
              Opening a test window does not place an outbound call or change
              your carrier routing.
            </p>
          </div>
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>Review the completed test</CardTitle>
          <CardDescription>
            Check the call outcome in the inbox and confirm what you heard.
            Saving another draft requires a new test.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          {completed.length ? (
            <>
              <FormField
                label="Completed test call"
                htmlFor="receptionist-review-call"
              >
                <select
                  id="receptionist-review-call"
                  value={callId}
                  className={receptionistSelectClass}
                  onChange={(e) => {
                    setSelectedCall(e.target.value);
                    setReviewedCallId(null);
                    setChecks({
                      greeting: false,
                      practiceInformation: false,
                      messageCapture: false,
                      handoff: false,
                    });
                  }}
                >
                  <option value="" disabled>
                    Choose a completed test call
                  </option>
                  {completed.map((call) => (
                    <option key={call.id} value={call.id}>
                      {new Date(call.startedAt).toLocaleString(undefined, {
                        timeZone: data.timezone,
                      })}{" "}
                      · {call.callerNumber || "Test caller"}
                    </option>
                  ))}
                </select>
              </FormField>
              {selectedRecord ? (
                <Link
                  className="text-sm font-medium text-primary underline underline-offset-4"
                  href={receptionistCallPath(selectedRecord.id)}
                >
                  Review test call in inbox
                </Link>
              ) : (
                <p role="status" className="text-sm text-muted-foreground">
                  Choose an available completed test call before reviewing it.
                </p>
              )}
              <fieldset
                disabled={busy || !selectedRecord}
                className="flex flex-col gap-3"
              >
                <legend className="mb-3 text-sm font-medium">
                  I checked this call and confirm:
                </legend>
                {Object.entries(labels).map(([key, label]) => (
                  <label
                    key={key}
                    className="flex items-start gap-3 text-sm leading-relaxed"
                  >
                    <Checkbox
                      className="mt-1"
                      checked={
                        reviewedCallId === callId &&
                        checks[key as keyof typeof checks]
                      }
                      onChange={(e) => {
                        setChecks((current) => ({
                          ...(reviewedCallId === callId
                            ? current
                            : {
                                greeting: false,
                                practiceInformation: false,
                                messageCapture: false,
                                handoff: false,
                              }),
                          [key]: e.target.checked,
                        }));
                        setReviewedCallId(callId);
                      }}
                    />
                    {label}
                  </label>
                ))}
              </fieldset>
              <Button
                className="self-start"
                disabled={
                  busy ||
                  !selectedRecord ||
                  reviewedCallId !== callId ||
                  !Object.values(checks).every(Boolean)
                }
                onClick={() => {
                  if (!selectedRecord || reviewedCallId !== selectedRecord.id)
                    return;
                  approve.mutate({
                    locationId: data.config.locationId,
                    callId: selectedRecord.id,
                    expectedRevision: data.revision,
                    checks: {
                      greeting: true,
                      practiceInformation: true,
                      messageCapture: true,
                      handoff: true,
                    },
                  });
                }}
              >
                {approve.isPending ? "Saving review…" : "Approve test call"}
              </Button>
            </>
          ) : (
            <p className="rounded-md border border-dashed border-border p-5 text-sm text-muted-foreground">
              Your completed test call will appear here automatically. Finish
              the call before reviewing it.
            </p>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
