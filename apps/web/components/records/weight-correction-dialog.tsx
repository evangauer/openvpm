"use client";

import { MeasurementUnit } from "@/components/records/measurement-unit";
import { useUnitChoice } from "@/lib/use-entry-units";
import { useState } from "react";
import { toast } from "sonner";
import { trpc } from "@/lib/trpc";
import { Button } from "@/components/ui/button";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import {
  dateTimeLocalInputUtcInstant,
  formatDateTimeLocalInputForTimeZone,
} from "@/lib/date-input";
import {
  weightEntryBounds,
  weightEntryHint,
  formatWeight,
  weightEntryText,
  type WeightUnit,
} from "@/lib/clinic-units";
import {
  correctedWeightKilograms,
  isUnchangedWeight,
  weightDisplayInput,
} from "@/lib/records/weight-display";
import {
  PATIENT_WEIGHT_MIN_KG,
  PATIENT_WEIGHT_MAX_KG,
  isPatientWeightInputValid,
} from "@/lib/records/patient-weight-policy";
import {
  CLINICAL_CORRECTION_REASON_MIN_LENGTH,
  CLINICAL_CORRECTION_REASON_MAX_LENGTH,
} from "@/lib/records/clinical-correction-policy";

export function WeightCorrectionDialog({
  patientId,
  weight,
  timeZone,
  weightUnit,
  onSaved,
}: {
  patientId: string;
  weight: { id: string; weightKg: string; recordedAt: Date | string };
  timeZone?: string | null;
  weightUnit: WeightUnit;
  onSaved: () => void;
}) {
  const [open, setOpen] = useState(false);
  // Fixed when the dialog opens, so a settings refresh cannot relabel an edit.
  const [entryUnit, setEntryUnit] = useState(weightUnit);
  const [weightInput, setWeightInput] = useState(
    weightDisplayInput(weight.weightKg, weightUnit),
  );
  const [badInput, setBadInput] = useState(false);
  const [measuredAt, setMeasuredAt] = useState("");
  const [reason, setReason] = useState("");
  const correction = trpc.patients.correctWeight.useMutation({
    onSuccess: () => {
      toast.success("Weight corrected; original preserved in the audit log");
      setOpen(false);
      onSaved();
    },
    onError: (error) => toast.error(error.message),
  });
  const instant = timeZone
    ? measuredAt ===
      formatDateTimeLocalInputForTimeZone(weight.recordedAt, timeZone)
      ? new Date(weight.recordedAt)
      : dateTimeLocalInputUtcInstant(measuredAt, timeZone)
    : null;
  const weightChoice = useUnitChoice(entryUnit, !!weightInput || badInput);
  const canonicalWeightKg = correctedWeightKilograms(
    weightInput,
    weight.weightKg,
    weightChoice.source,
  );
  // The saved weight may not fit the limits for new entries in this unit, and
  // the browser must not block correcting only its date.
  const weightLimits =
    weightChoice.switched ||
    isUnchangedWeight(weightInput, weight.weightKg, weightChoice.source)
      ? { step: "any" }
      : weightEntryBounds(
          weightChoice.unit,
          PATIENT_WEIGHT_MIN_KG,
          PATIENT_WEIGHT_MAX_KG,
        );
  const weightValid = isPatientWeightInputValid(canonicalWeightKg);
  const valid =
    weightValid &&
    instant &&
    instant.getTime() <= Date.now() &&
    reason.trim().length >= CLINICAL_CORRECTION_REASON_MIN_LENGTH;
  return (
    <>
      <Button
        variant="ghost"
        size="sm"
        disabled={!timeZone}
        onClick={() => {
          weightChoice.reset();
          setEntryUnit(weightUnit);
          setBadInput(false);
          setWeightInput(weightDisplayInput(weight.weightKg, weightUnit));
          setMeasuredAt(
            formatDateTimeLocalInputForTimeZone(weight.recordedAt, timeZone),
          );
          setReason("");
          setOpen(true);
        }}
      >
        Correct
      </Button>
      <DialogPrimitive.Root
        open={open}
        onOpenChange={(next) => {
          if (!correction.isPending) setOpen(next);
        }}
      >
        <DialogPrimitive.Portal>
          <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/50" />
          <DialogPrimitive.Content className="fixed left-1/2 top-1/2 z-50 w-[calc(100%-2rem)] max-w-lg -translate-x-1/2 -translate-y-1/2 rounded-lg border border-border bg-background p-6 shadow-lg">
            <div className="mb-4">
              <DialogPrimitive.Title className="text-lg font-semibold">
                Correct weight
              </DialogPrimitive.Title>
              <DialogPrimitive.Description className="mt-2 text-sm text-muted-foreground">
                The original measurement is preserved with your name and
                correction reason in the audit log.
              </DialogPrimitive.Description>
            </div>
            <form
              className="space-y-4"
              onSubmit={(event) => {
                event.preventDefault();
                if (!valid || !instant || correction.isPending) return;
                correction.mutate({
                  patientId,
                  weightId: weight.id,
                  weightKg: canonicalWeightKg,
                  recordedAt: instant,
                  reason: reason.trim(),
                });
              }}
            >
              <label className="block text-sm font-medium">
                Corrected weight ({weightChoice.unit})
                <input
                  className="mt-1 w-full rounded-md border bg-background p-2"
                  type="number"
                  {...weightLimits}
                  required
                  value={
                    weightChoice.switched && weightValid
                      ? weightEntryText(canonicalWeightKg, weightChoice.unit)
                      : weightInput
                  }
                  aria-invalid={!weightValid}
                  onInput={(event) =>
                    setBadInput(event.currentTarget.validity.badInput)
                  }
                  onChange={(event) => {
                    weightChoice.edit(event.target.value);
                    setWeightInput(event.target.value);
                  }}
                />
                {weightValid ? null : (
                  <span
                    className="mt-1 block text-xs font-normal text-destructive"
                    role="alert"
                  >
                    {weightEntryHint(
                      weightChoice.unit,
                      PATIENT_WEIGHT_MIN_KG,
                      PATIENT_WEIGHT_MAX_KG,
                    )}
                  </span>
                )}
              </label>
              <MeasurementUnit
                label="Weight unit"
                unit={weightChoice.unit}
                select={weightChoice.select}
                disabled={
                  correction.isPending ||
                  badInput ||
                  (!!weightInput && !weightValid)
                }
                preview={
                  canonicalWeightKg && !!weightValid
                    ? formatWeight(canonicalWeightKg, weightChoice.unit, true)
                    : ""
                }
              />
              <label className="block text-sm font-medium">
                Measured at ({timeZone})
                <input
                  className="mt-1 w-full rounded-md border bg-background p-2"
                  type="datetime-local"
                  required
                  value={measuredAt}
                  max={formatDateTimeLocalInputForTimeZone(
                    new Date(),
                    timeZone,
                  )}
                  onChange={(event) => setMeasuredAt(event.target.value)}
                />
              </label>
              <label className="block text-sm font-medium">
                Reason for correction
                <textarea
                  className="mt-1 w-full rounded-md border bg-background p-2"
                  required
                  minLength={CLINICAL_CORRECTION_REASON_MIN_LENGTH}
                  maxLength={CLINICAL_CORRECTION_REASON_MAX_LENGTH}
                  value={reason}
                  onChange={(event) => setReason(event.target.value)}
                />
              </label>
              <Button type="submit" disabled={!valid || correction.isPending}>
                {correction.isPending ? "Saving…" : "Save correction"}
              </Button>
              <Button
                type="button"
                variant="outline"
                className="ml-2"
                disabled={correction.isPending}
                onClick={() => setOpen(false)}
              >
                Cancel
              </Button>
            </form>
          </DialogPrimitive.Content>
        </DialogPrimitive.Portal>
      </DialogPrimitive.Root>
    </>
  );
}
