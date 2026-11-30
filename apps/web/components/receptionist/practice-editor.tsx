"use client";

import { useState, type FormEvent } from "react";
import { Plus, Save, Trash2 } from "lucide-react";
import { toast } from "sonner";
import {
  receptionistConfigSchema,
  type ReceptionistConfigInput,
} from "@openpims/receptionist";
import { trpc } from "@/lib/trpc";
import { useUnsavedChangesGuard } from "@/lib/use-unsaved-changes-guard";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { FormField } from "@/components/ui/form-field";
import {
  Card,
  CardHeader,
  CardTitle,
  CardDescription,
  CardContent,
  CardFooter,
} from "@/components/ui/card";
import { receptionistSelectClass, type ReceptionistSetup } from "./setup-types";

export function ReceptionistPracticeEditor({
  data,
  onDirtyChanged,
  onSavingChanged,
  onSaved,
}: {
  data: ReceptionistSetup;
  onDirtyChanged: (dirty: boolean) => void;
  onSavingChanged: (saving: boolean) => void;
  onSaved: () => void;
}) {
  const utils = trpc.useUtils();
  const [baseline, setBaseline] = useState(data);
  const [form, setForm] = useState<ReceptionistConfigInput>(data.config);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const dirty = JSON.stringify(baseline.config) !== JSON.stringify(form);
  useUnsavedChangesGuard(
    dirty,
    "Your receptionist draft has unsaved changes. Leave and discard them?",
  );
  const save = trpc.receptionist.saveConfig.useMutation({
    onSuccess: async () => {
      onDirtyChanged(false);
      await Promise.all([
        utils.receptionist.getConfig.invalidate({
          locationId: form.locationId,
        }),
        utils.receptionist.availability.invalidate(),
      ]);
      toast.success("Draft saved. Test it before publishing.");
      onSaved();
    },
    onError: (error) => toast.error(error.message),
    onSettled: () => onSavingChanged(false),
  });
  function update<K extends keyof ReceptionistConfigInput>(
    key: K,
    value: ReceptionistConfigInput[K],
  ) {
    const next = { ...form, [key]: value };
    setForm(next);
    onDirtyChanged(JSON.stringify(baseline.config) !== JSON.stringify(next));
    setErrors((current) => ({ ...current, [key]: "" }));
  }
  function submit(event: FormEvent) {
    event.preventDefault();
    const parsed = receptionistConfigSchema.safeParse(form);
    if (!parsed.success) {
      const next: Record<string, string> = {};
      for (const issue of parsed.error.issues)
        next[String(issue.path[0])] ??= issue.message;
      setErrors(next);
      toast.error("Check the highlighted practice information.");
      return;
    }
    onSavingChanged(true);
    save.mutate({ ...parsed.data, expectedRevision: baseline.revision });
  }
  return (
    <form onSubmit={submit} className="flex min-w-0 flex-col gap-5">
      {data.revision !== baseline.revision ? (
        <div
          role="status"
          className="rounded-md border border-amber-500/40 bg-amber-500/5 p-4"
        >
          <p className="text-sm font-medium">
            This draft was changed in another session.
          </p>
          <p className="mt-1 text-sm text-muted-foreground">
            Your edits are still here. Copy any changes you want to keep, then
            load the latest draft before saving.
          </p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="mt-3"
            onClick={() => {
              if (
                dirty &&
                !window.confirm(
                  "Discard your unsaved edits and load the latest draft?",
                )
              )
                return;
              setBaseline(data);
              setForm(data.config);
              setErrors({});
              onDirtyChanged(false);
            }}
          >
            Load latest draft
          </Button>
        </div>
      ) : null}
      <fieldset
        disabled={save.isPending}
        className="flex min-w-0 flex-col gap-5"
      >
        <Card>
          <CardHeader>
            <CardTitle>Welcome your callers</CardTitle>
            <CardDescription>
              Write the greeting you want callers to hear. OpenVPM adds an AI
              and transcription disclosure automatically.
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-5">
            <FormField
              label="Opening greeting"
              htmlFor="receptionist-greeting"
              error={errors.greeting}
              required
            >
              <Textarea
                id="receptionist-greeting"
                value={form.greeting}
                onChange={(e) => update("greeting", e.target.value)}
                rows={3}
                maxLength={1000}
                aria-invalid={Boolean(errors.greeting)}
                required
              />
            </FormField>
            <div className="grid gap-5 md:grid-cols-[1fr_2fr]">
              <FormField
                label="Receptionist voice"
                htmlFor="receptionist-voice"
                error={errors.voice}
                description="You can hear this voice during your test call."
              >
                <select
                  id="receptionist-voice"
                  className={receptionistSelectClass}
                  value={form.voice}
                  onChange={(e) =>
                    update(
                      "voice",
                      e.target.value as ReceptionistConfigInput["voice"],
                    )
                  }
                >
                  {["Ara", "Rex", "Sal", "Eve", "Leo"].map((voice) => (
                    <option key={voice}>{voice}</option>
                  ))}
                </select>
              </FormField>
              <div className="rounded-md bg-muted p-4">
                <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  What your callers hear
                </p>
                <p className="text-sm leading-relaxed">
                  I&apos;m an AI receptionist. This conversation will be
                  transcribed for the practice team. {form.greeting}
                </p>
              </div>
            </div>
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle>Practice information</CardTitle>
            <CardDescription>
              Give your receptionist approved facts. If an answer is missing, it
              will offer a message or staff handoff.
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-5">
            <FormField
              label="Opening hours and after-hours directions"
              htmlFor="receptionist-hours"
              error={errors.hours}
              required
              description={`Use ${data.timezone}. Include days, opening and closing times, and what callers should do when you are closed.`}
            >
              <Textarea
                id="receptionist-hours"
                value={form.hours}
                onChange={(e) => update("hours", e.target.value)}
                rows={3}
                maxLength={2000}
                placeholder="Monday–Friday, 8 am–6 pm. Saturday, 9 am–noon. Closed Sunday…"
                aria-invalid={Boolean(errors.hours)}
                required
              />
            </FormField>
            <FormField
              label="Urgent and emergency contact instructions"
              htmlFor="receptionist-emergency"
              error={errors.emergencyInstructions}
              required
              description="Provide your approved emergency contact or destination and when to use it. The receptionist cannot assess urgency or give treatment advice."
            >
              <Textarea
                id="receptionist-emergency"
                value={form.emergencyInstructions}
                onChange={(e) =>
                  update("emergencyInstructions", e.target.value)
                }
                rows={3}
                maxLength={2000}
                placeholder="During opening hours, ask to speak to the team immediately. After hours, contact…"
                aria-invalid={Boolean(errors.emergencyInstructions)}
                required
              />
            </FormField>
            <fieldset className="flex min-w-0 flex-col gap-4">
              <legend className="mb-2 text-sm font-medium">
                Frequently asked questions
              </legend>
              <p className="text-sm text-muted-foreground">
                Add questions about directions, services, new clients, or what
                to bring to an appointment. Do not include patient records.
              </p>
              {form.faqs.map((faq, index) => (
                <div
                  key={index}
                  className="flex flex-col gap-3 rounded-md border border-border p-4"
                >
                  <div className="flex items-center justify-between gap-2">
                    <p className="text-sm font-medium">Question {index + 1}</p>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      aria-label={`Remove question ${index + 1}`}
                      onClick={() =>
                        update(
                          "faqs",
                          form.faqs.filter((_, item) => item !== index),
                        )
                      }
                    >
                      <Trash2 className="size-4" aria-hidden="true" />
                    </Button>
                  </div>
                  <FormField
                    label="Question"
                    htmlFor={`receptionist-question-${index}`}
                  >
                    <Input
                      id={`receptionist-question-${index}`}
                      value={faq.question}
                      maxLength={300}
                      onChange={(e) =>
                        update(
                          "faqs",
                          form.faqs.map((item, i) =>
                            i === index
                              ? { ...item, question: e.target.value }
                              : item,
                          ),
                        )
                      }
                      required
                    />
                  </FormField>
                  <FormField
                    label="Approved answer"
                    htmlFor={`receptionist-answer-${index}`}
                  >
                    <Textarea
                      id={`receptionist-answer-${index}`}
                      rows={2}
                      value={faq.answer}
                      maxLength={2000}
                      onChange={(e) =>
                        update(
                          "faqs",
                          form.faqs.map((item, i) =>
                            i === index
                              ? { ...item, answer: e.target.value }
                              : item,
                          ),
                        )
                      }
                      required
                    />
                  </FormField>
                </div>
              ))}
              {errors.faqs ? (
                <p role="alert" className="text-sm text-destructive">
                  {errors.faqs}
                </p>
              ) : null}
              <Button
                type="button"
                variant="outline"
                className="self-start"
                disabled={form.faqs.length >= 30}
                onClick={() =>
                  update("faqs", [...form.faqs, { question: "", answer: "" }])
                }
              >
                <Plus className="mr-2 size-4" aria-hidden="true" />
                Add a question
              </Button>
            </fieldset>
            <FormField
              label="Additional approved information"
              htmlFor="receptionist-information"
              error={errors.instructions}
              description="Optional directions, services and policies that do not fit a question. Only approved practice information is used."
            >
              <Textarea
                id="receptionist-information"
                value={form.instructions}
                onChange={(e) => update("instructions", e.target.value)}
                rows={4}
                maxLength={12000}
                aria-invalid={Boolean(errors.instructions)}
              />
            </FormField>
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle>Hand off to your team</CardTitle>
            <CardDescription>
              Connect callers to one approved staff number, or collect a message
              for follow-up.
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-5">
            <FormField
              label="Staff transfer number"
              htmlFor="receptionist-transfer"
              error={errors.transferNumber}
              description="Use a staffed number in international format. It must not forward back to the receptionist. Leave blank for messages only."
            >
              <Input
                id="receptionist-transfer"
                type="tel"
                value={form.transferNumber ?? ""}
                onChange={(e) =>
                  update("transferNumber", e.target.value || null)
                }
                maxLength={16}
                placeholder="+12025550123"
                aria-invalid={Boolean(errors.transferNumber)}
              />
            </FormField>
            <p className="text-sm text-muted-foreground">
              If staff cannot be reached, the receptionist offers to take a
              message. Appointment requests always require staff confirmation.
            </p>
            <details className="rounded-md border border-border p-4">
              <summary className="cursor-pointer text-sm font-medium">
                Call limits
              </summary>
              <div className="mt-4 grid gap-5 sm:grid-cols-2">
                <FormField
                  label="Maximum call length (minutes)"
                  htmlFor="receptionist-duration"
                  error={errors.maxCallSeconds}
                  description="1–15 minutes. A transfer already in progress may finish after this limit."
                >
                  <Input
                    id="receptionist-duration"
                    type="number"
                    min={1}
                    max={15}
                    step={1}
                    value={form.maxCallSeconds / 60}
                    onChange={(e) =>
                      update(
                        "maxCallSeconds",
                        Math.round(e.target.valueAsNumber * 60),
                      )
                    }
                    required
                  />
                </FormField>
                <FormField
                  label="Simultaneous practice calls"
                  htmlFor="receptionist-concurrency"
                  error={errors.maxConcurrentCalls}
                  description="Calls above this limit use your carrier's fallback."
                >
                  <Input
                    id="receptionist-concurrency"
                    type="number"
                    min={1}
                    max={5}
                    step={1}
                    value={form.maxConcurrentCalls}
                    onChange={(e) =>
                      update("maxConcurrentCalls", e.target.valueAsNumber)
                    }
                    required
                  />
                </FormField>
              </div>
            </details>
          </CardContent>
          <CardFooter className="flex flex-wrap justify-between gap-3">
            <p className="max-w-lg text-sm text-muted-foreground">
              {data.publishedRevision
                ? "Your published version keeps answering calls while you edit. Changes go live only after a new test and publication."
                : "Saving creates a draft. Your receptionist stays paused until you test and activate it."}
            </p>
            <Button type="submit" disabled={save.isPending}>
              <Save className="mr-2 size-4" aria-hidden="true" />
              {save.isPending ? "Saving draft…" : "Save draft & continue"}
            </Button>
          </CardFooter>
        </Card>
      </fieldset>
    </form>
  );
}
