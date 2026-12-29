"use client";

import { useState } from "react";
import { Activity, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { trpc } from "@/lib/trpc";
import {
  VITALS_BODY_CONDITION_MAX,
  VITALS_BODY_CONDITION_MIN,
  VITALS_CAPILLARY_REFILL_MAX_SEC,
  VITALS_CAPILLARY_REFILL_MIN_SEC,
  VITALS_CAPILLARY_REFILL_STEP,
  VITALS_HEART_RATE_MAX_BPM,
  VITALS_HEART_RATE_MIN_BPM,
  VITALS_MUCOUS_MEMBRANE_MAX_LENGTH,
  VITALS_NOTES_MAX_LENGTH,
  VITALS_PAIN_SCORE_MAX,
  VITALS_PAIN_SCORE_MIN,
  VITALS_RESPIRATORY_RATE_MAX_BPM,
  VITALS_RESPIRATORY_RATE_MIN_BPM,
  VITALS_WEIGHT_MAX_KG,
  VITALS_WEIGHT_MIN_KG,
  isVitalsOptionalBodyConditionInputValid,
  isVitalsOptionalCapillaryRefillInputValid,
  isVitalsOptionalHeartRateInputValid,
  isVitalsOptionalPainScoreInputValid,
  isVitalsOptionalRespiratoryRateInputValid,
  isVitalsOptionalTemperatureInputValid,
  isVitalsOptionalTextInputValid,
  isVitalsOptionalWeightInputValid,
} from "@/lib/records/vitals-policy";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { ClinicalCorrectionControl } from "@/components/records/clinical-correction-control";
import { cn } from "@/lib/utils";
import { useOnlineStatus } from "@/lib/use-online-status";
import { useUnsavedChangesGuard } from "@/lib/use-unsaved-changes-guard";
import { MeasurementUnit } from "@/components/records/measurement-unit";
import {
  MALFORMED_ENTRY_MESSAGE,
  useEntryUnits,
  useUnitChoice,
} from "@/lib/use-entry-units";
import { type BodyConditionScale } from "@/lib/ambulatory-workspace";
import {
  STORED_UNITS,
  temperatureInUnit,
  weightEntryText,
  formatTemperature,
  formatWeight,
  temperatureEntryBounds,
  temperatureInputToCelsius,
  weightEntryBounds,
  weightInputToKilograms,
  type ClinicUnits,
} from "@/lib/clinic-units";

type VitalsFormState = {
  temperatureC: string;
  heartRateBpm: string;
  respiratoryRateBpm: string;
  weightKg: string;
  bodyConditionScore: string;
  painScore: string;
  mucousMembrane: string;
  capillaryRefillSec: string;
  notes: string;
};

const EMPTY_VITALS_FORM: VitalsFormState = {
  temperatureC: "",
  heartRateBpm: "",
  respiratoryRateBpm: "",
  weightKg: "",
  bodyConditionScore: "",
  painScore: "",
  mucousMembrane: "",
  capillaryRefillSec: "",
  notes: "",
};

function optionalNumber(value: string): number | undefined {
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function formatRecordedAt(
  value: Date | string,
  timeZone?: string | null,
): string {
  try {
    return new Date(value).toLocaleString("en-US", {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      timeZone: timeZone ?? undefined,
    });
  } catch {
    return new Date(value).toLocaleString("en-US", {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    });
  }
}

function displayMeasurement(
  value: number | string | null | undefined,
  unit = "",
): string {
  if (value === null || value === undefined || value === "") return "—";
  return `${value}${unit}`;
}

function VitalNumberInput({
  label,
  name,
  value,
  min,
  max,
  step,
  valid,
  disabled,
  onChange,
}: {
  label: string;
  name: keyof VitalsFormState;
  value: string;
  min?: number;
  max?: number;
  step?: number | "any";
  valid: boolean;
  disabled?: boolean;
  onChange: React.ChangeEventHandler<HTMLInputElement>;
}) {
  return (
    <label className="block space-y-1 text-xs font-medium text-muted-foreground">
      {label}
      <Input
        name={name}
        type="number"
        min={min}
        max={max}
        step={step}
        value={value}
        disabled={disabled}
        aria-invalid={!valid}
        onChange={onChange}
      />
    </label>
  );
}

export function EncounterVitalsCard({
  patientId,
  appointmentId,
  canRecord,
  canCorrect,
  visitStateReady,
  visitOpen,
  timeZone,
  units,
  unitsLoading,
  onRetryUnits,
  bodyConditionScale = 9,
}: {
  patientId: string;
  appointmentId: string;
  canRecord: boolean;
  canCorrect: boolean;
  visitStateReady: boolean;
  visitOpen: boolean;
  timeZone?: string | null;
  /** Null while the clinic's units are loading or could not be loaded. */
  units: ClinicUnits | null;
  unitsLoading: boolean;
  onRetryUnits: () => void;
  bodyConditionScale?: BodyConditionScale;
}) {
  const utils = trpc.useUtils();
  const isOnline = useOnlineStatus();
  const [form, setForm] = useState<VitalsFormState>(() => ({
    ...EMPTY_VITALS_FORM,
  }));
  const { entryUnits, malformed, formProps } = useEntryUnits(units, {
    temperatureC: form.temperatureC,
    weightKg: form.weightKg,
  });
  const weightChoice = useUnitChoice(
    entryUnits?.weightEntryUnit ?? "kg",
    !!form.weightKg || malformed.includes("weightKg"),
  );
  const temperatureChoice = useUnitChoice(
    entryUnits?.temperatureUnit ?? "C",
    !!form.temperatureC || malformed.includes("temperatureC"),
  );
  const vitalsQuery = trpc.vitals.listByAppointment.useQuery({
    appointmentId,
  });
  const recordVitals = trpc.vitals.record.useMutation({
    onSuccess: async () => {
      temperatureChoice.reset();
      weightChoice.reset();
      setForm({ ...EMPTY_VITALS_FORM });
      toast.success("Visit vitals recorded");
      await Promise.all([
        utils.patients.getById.invalidate(),
        utils.vitals.listByAppointment.invalidate({ appointmentId }),
        utils.vitals.listByPatient.invalidate({ patientId }),
      ]);
    },
    onError: (error) => toast.error(error.message),
  });
  const correctVital = trpc.vitals.markEnteredInError.useMutation({
    onSuccess: async () => {
      toast.success("Vital signs retained and marked entered in error");
      await Promise.all([
        utils.patients.getById.invalidate(),
        utils.vitals.listByAppointment.invalidate({ appointmentId }),
        utils.vitals.listByPatient.invalidate({ patientId }),
      ]);
    },
    onError: (error) => toast.error(error.message),
  });

  function updateField(
    event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>,
  ) {
    const field = event.currentTarget.name as keyof VitalsFormState;
    const value = event.currentTarget.value;
    if (field === "weightKg") weightChoice.edit(value);
    if (field === "temperatureC") temperatureChoice.edit(value);
    setForm((current) => ({ ...current, [field]: value }));
  }

  const hasContent = Object.values(form).some(
    (value) => value.trim().length > 0,
  );
  useUnsavedChangesGuard(
    hasContent || malformed.length > 0,
    "Vitals have not been recorded on the server. Leave and lose these values?",
  );
  const vitalsReady = Boolean(vitalsQuery.data) && !vitalsQuery.error;
  // Without units the two inputs below are disabled, so both values are blank.
  const canonicalTemperature = entryUnits
    ? temperatureInputToCelsius(form.temperatureC, temperatureChoice.source)
    : "";
  const canonicalWeight = entryUnits
    ? weightInputToKilograms(
        form.weightKg,
        weightChoice.source,
        VITALS_WEIGHT_MIN_KG,
        VITALS_WEIGHT_MAX_KG,
      )
    : "";
  const historyUnits = units ?? STORED_UNITS;
  const canSubmit =
    canRecord &&
    isOnline &&
    vitalsReady &&
    hasContent &&
    malformed.length === 0 &&
    isVitalsOptionalTemperatureInputValid(canonicalTemperature) &&
    isVitalsOptionalHeartRateInputValid(form.heartRateBpm) &&
    isVitalsOptionalRespiratoryRateInputValid(form.respiratoryRateBpm) &&
    isVitalsOptionalWeightInputValid(canonicalWeight) &&
    isVitalsOptionalBodyConditionInputValid(
      form.bodyConditionScore,
      bodyConditionScale,
    ) &&
    isVitalsOptionalPainScoreInputValid(form.painScore) &&
    isVitalsOptionalCapillaryRefillInputValid(form.capillaryRefillSec) &&
    isVitalsOptionalTextInputValid(
      form.mucousMembrane,
      VITALS_MUCOUS_MEMBRANE_MAX_LENGTH,
    ) &&
    isVitalsOptionalTextInputValid(form.notes, VITALS_NOTES_MAX_LENGTH) &&
    !recordVitals.isPending;

  function submitVitals(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSubmit) return;
    recordVitals.mutate({
      patientId,
      appointmentId,
      temperatureC: optionalNumber(canonicalTemperature),
      heartRateBpm: optionalNumber(form.heartRateBpm),
      respiratoryRateBpm: optionalNumber(form.respiratoryRateBpm),
      weightKg: optionalNumber(canonicalWeight),
      bodyConditionScore: optionalNumber(form.bodyConditionScore),
      bodyConditionScale,
      painScore: optionalNumber(form.painScore),
      mucousMembrane: form.mucousMembrane.trim() || undefined,
      capillaryRefillSec: optionalNumber(form.capillaryRefillSec),
      notes: form.notes.trim() || undefined,
    });
  }

  const vitals = vitalsQuery.data ?? [];
  const vitalsMissing =
    !vitalsQuery.isLoading && !vitalsQuery.error && !vitalsQuery.data;

  return (
    <Card>
      <CardHeader>
        <div className="flex items-start gap-3">
          <Activity className="mt-0.5 h-5 w-5 text-primary" />
          <div>
            <CardTitle>Visit vitals</CardTitle>
            <CardDescription>
              Measurements recorded here stay attached to this appointment.
            </CardDescription>
          </div>
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        {!units && !unitsLoading ? (
          <div
            className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-destructive bg-destructive/10 px-3 py-2 text-sm text-destructive"
            role="alert"
          >
            <span>
              Clinic units could not be loaded. Recorded values are shown in C
              and kg.
              {!canRecord
                ? null
                : entryUnits
                  ? " Values you already typed keep the units shown beside them."
                  : " Load the units to enter a temperature or weight."}
            </span>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={onRetryUnits}
            >
              Try again
            </Button>
          </div>
        ) : null}
        {canRecord ? (
          <form {...formProps} onSubmit={submitVitals} className="space-y-3">
            {!isOnline ? (
              <div
                className="rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm text-amber-950 dark:text-amber-100"
                role="status"
              >
                Offline — keep this page open. Vitals stay only in this form
                until you reconnect and record them.
              </div>
            ) : null}
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
              <div>
                <VitalNumberInput
                  label={
                    entryUnits ? `Temp (${temperatureChoice.unit})` : "Temp"
                  }
                  name="temperatureC"
                  {...(entryUnits
                    ? temperatureEntryBounds(temperatureChoice.unit)
                    : { disabled: true })}
                  value={
                    temperatureChoice.switched && canonicalTemperature
                      ? String(
                          temperatureInUnit(
                            Number(canonicalTemperature),
                            temperatureChoice.unit,
                          ),
                        )
                      : form.temperatureC
                  }
                  valid={
                    !malformed.includes("temperatureC") &&
                    isVitalsOptionalTemperatureInputValid(canonicalTemperature)
                  }
                  onChange={updateField}
                />
                {entryUnits && (
                  <MeasurementUnit
                    label="Temperature unit"
                    unit={temperatureChoice.unit}
                    select={temperatureChoice.select}
                    disabled={
                      recordVitals.isPending ||
                      malformed.includes("temperatureC") ||
                      !isVitalsOptionalTemperatureInputValid(
                        canonicalTemperature,
                      )
                    }
                    preview={
                      canonicalTemperature &&
                      !(
                        malformed.includes("temperatureC") ||
                        !isVitalsOptionalTemperatureInputValid(
                          canonicalTemperature,
                        )
                      )
                        ? formatTemperature(
                            canonicalTemperature,
                            temperatureChoice.unit,
                          )
                        : ""
                    }
                  />
                )}
              </div>
              <VitalNumberInput
                label="HR (bpm)"
                name="heartRateBpm"
                min={VITALS_HEART_RATE_MIN_BPM}
                max={VITALS_HEART_RATE_MAX_BPM}
                step={1}
                value={form.heartRateBpm}
                valid={isVitalsOptionalHeartRateInputValid(form.heartRateBpm)}
                onChange={updateField}
              />
              <VitalNumberInput
                label="RR (bpm)"
                name="respiratoryRateBpm"
                min={VITALS_RESPIRATORY_RATE_MIN_BPM}
                max={VITALS_RESPIRATORY_RATE_MAX_BPM}
                step={1}
                value={form.respiratoryRateBpm}
                valid={isVitalsOptionalRespiratoryRateInputValid(
                  form.respiratoryRateBpm,
                )}
                onChange={updateField}
              />
              <div>
                <VitalNumberInput
                  label={
                    entryUnits ? `Weight (${weightChoice.unit})` : "Weight"
                  }
                  name="weightKg"
                  {...(entryUnits
                    ? weightEntryBounds(
                        weightChoice.unit,
                        VITALS_WEIGHT_MIN_KG,
                        VITALS_WEIGHT_MAX_KG,
                      )
                    : { disabled: true })}
                  {...(weightChoice.switched && canonicalWeight
                    ? { step: "any" as const, min: undefined, max: undefined }
                    : {})}
                  value={
                    weightChoice.switched && canonicalWeight
                      ? weightEntryText(canonicalWeight, weightChoice.unit)
                      : form.weightKg
                  }
                  valid={
                    !malformed.includes("weightKg") &&
                    isVitalsOptionalWeightInputValid(canonicalWeight)
                  }
                  onChange={updateField}
                />
                {entryUnits && (
                  <MeasurementUnit
                    label="Weight unit"
                    unit={weightChoice.unit}
                    select={weightChoice.select}
                    disabled={
                      recordVitals.isPending ||
                      malformed.includes("weightKg") ||
                      !isVitalsOptionalWeightInputValid(canonicalWeight)
                    }
                    preview={
                      canonicalWeight &&
                      !(
                        malformed.includes("weightKg") ||
                        !isVitalsOptionalWeightInputValid(canonicalWeight)
                      )
                        ? formatWeight(canonicalWeight, weightChoice.unit, true)
                        : ""
                    }
                  />
                )}
              </div>
              <VitalNumberInput
                label={`BCS (1-${bodyConditionScale})`}
                name="bodyConditionScore"
                min={VITALS_BODY_CONDITION_MIN}
                max={bodyConditionScale}
                step={1}
                value={form.bodyConditionScore}
                valid={isVitalsOptionalBodyConditionInputValid(
                  form.bodyConditionScore,
                  bodyConditionScale,
                )}
                onChange={updateField}
              />
              <VitalNumberInput
                label="Pain (0-10)"
                name="painScore"
                min={VITALS_PAIN_SCORE_MIN}
                max={VITALS_PAIN_SCORE_MAX}
                step={1}
                value={form.painScore}
                valid={isVitalsOptionalPainScoreInputValid(form.painScore)}
                onChange={updateField}
              />
              <VitalNumberInput
                label="CRT (sec)"
                name="capillaryRefillSec"
                min={VITALS_CAPILLARY_REFILL_MIN_SEC}
                max={VITALS_CAPILLARY_REFILL_MAX_SEC}
                step={VITALS_CAPILLARY_REFILL_STEP}
                value={form.capillaryRefillSec}
                valid={isVitalsOptionalCapillaryRefillInputValid(
                  form.capillaryRefillSec,
                )}
                onChange={updateField}
              />
              <label className="col-span-2 space-y-1 text-xs font-medium text-muted-foreground">
                Mucous membrane
                <Input
                  name="mucousMembrane"
                  value={form.mucousMembrane}
                  maxLength={VITALS_MUCOUS_MEMBRANE_MAX_LENGTH}
                  placeholder="e.g. Pink and moist"
                  onChange={updateField}
                />
              </label>
            </div>
            <label className="block space-y-1 text-xs font-medium text-muted-foreground">
              Notes
              <Textarea
                name="notes"
                value={form.notes}
                maxLength={VITALS_NOTES_MAX_LENGTH}
                rows={2}
                placeholder="Optional visit-vitals context"
                onChange={updateField}
              />
            </label>
            {malformed.length > 0 ? (
              <p className="text-xs text-destructive" role="alert">
                {MALFORMED_ENTRY_MESSAGE}
              </p>
            ) : null}
            <div className="flex justify-end">
              <Button type="submit" size="sm" disabled={!canSubmit}>
                {recordVitals.isPending ? (
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                ) : null}
                {recordVitals.isPending
                  ? "Recording..."
                  : "Record visit vitals"}
              </Button>
            </div>
          </form>
        ) : (
          <div className="rounded-md border border-border bg-muted/20 px-3 py-2 text-sm text-muted-foreground">
            {!visitStateReady
              ? "Checking whether this visit accepts new vitals..."
              : visitOpen
                ? "Only an administrator, veterinarian, or technician can record visit vitals."
                : "This visit is closed to new vitals. Recorded values remain read-only."}
          </div>
        )}

        <div className="border-t border-border pt-4">
          {vitalsQuery.error || vitalsMissing ? (
            <div className="rounded-md border border-destructive bg-destructive/10 p-3 text-sm text-destructive">
              Unable to load visit vitals. Refresh before relying on this chart.
            </div>
          ) : vitalsQuery.isLoading || unitsLoading ? (
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" />
              Loading visit vitals...
            </div>
          ) : vitals.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              No vitals recorded for this visit.
            </p>
          ) : (
            <div className="space-y-3">
              {vitals.map((vital) => (
                <div
                  key={vital.id}
                  className={cn(
                    "rounded-md border border-border bg-muted/10 p-3",
                    vital.correctionId &&
                      "border-destructive/40 bg-destructive/5",
                  )}
                >
                  <p className="mb-2 text-xs font-medium text-muted-foreground">
                    {formatRecordedAt(vital.recordedAt, timeZone)}
                  </p>
                  <dl className="grid grid-cols-3 gap-x-3 gap-y-2 text-sm sm:grid-cols-6">
                    <div>
                      <dt className="text-xs text-muted-foreground">Temp</dt>
                      <dd>
                        {formatTemperature(
                          vital.temperatureC,
                          historyUnits.temperatureUnit,
                        )}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-xs text-muted-foreground">HR</dt>
                      <dd>{displayMeasurement(vital.heartRateBpm, " bpm")}</dd>
                    </div>
                    <div>
                      <dt className="text-xs text-muted-foreground">RR</dt>
                      <dd>
                        {displayMeasurement(vital.respiratoryRateBpm, " bpm")}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-xs text-muted-foreground">Weight</dt>
                      <dd>
                        {formatWeight(
                          vital.weightKg,
                          historyUnits.weightEntryUnit,
                        )}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-xs text-muted-foreground">BCS</dt>
                      <dd>
                        {displayMeasurement(vital.bodyConditionScore)}
                        {vital.bodyConditionScore
                          ? ` / ${vital.bodyConditionScale}`
                          : ""}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-xs text-muted-foreground">Pain</dt>
                      <dd>{displayMeasurement(vital.painScore)}</dd>
                    </div>
                  </dl>
                  {vital.mucousMembrane || vital.capillaryRefillSec ? (
                    <p className="mt-2 text-xs text-muted-foreground">
                      MM {vital.mucousMembrane ?? "—"} · CRT{" "}
                      {displayMeasurement(vital.capillaryRefillSec, " sec")}
                    </p>
                  ) : null}
                  {vital.notes ? (
                    <p className="mt-2 whitespace-pre-wrap text-sm">
                      {vital.notes}
                    </p>
                  ) : null}
                  <ClinicalCorrectionControl
                    correction={
                      vital.correctionId &&
                      vital.correctionReason &&
                      vital.correctedAt
                        ? {
                            id: vital.correctionId,
                            reason: vital.correctionReason,
                            correctedAt: vital.correctedAt,
                            correctedByName: vital.correctedByName,
                          }
                        : null
                    }
                    canCorrect={canCorrect}
                    isPending={
                      correctVital.isPending &&
                      correctVital.variables?.recordId === vital.id
                    }
                    onCorrect={(reason) =>
                      correctVital.mutateAsync({
                        patientId,
                        recordId: vital.id,
                        reason,
                      })
                    }
                  />
                </div>
              ))}
            </div>
          )}
        </div>
      </CardContent>
    </Card>
  );
}
