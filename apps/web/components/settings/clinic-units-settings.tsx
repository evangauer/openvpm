"use client";

import { Loader2, Ruler, Save } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  changedClinicUnits,
  clinicUnits,
  type ClinicUnits,
  type TemperatureUnit,
  type WeightUnit,
} from "@/lib/clinic-units";
import { trpc } from "@/lib/trpc";

const WEIGHT_UNIT_LABELS: Record<WeightUnit, string> = {
  kg: "Kilograms (kg)",
  lb: "Pounds (lb)",
  oz: "Ounces (oz)",
  g: "Grams (g)",
};

const TEMPERATURE_UNIT_LABELS: Record<TemperatureUnit, string> = {
  C: "Celsius (C)",
  F: "Fahrenheit (F)",
};

export function ClinicUnitsSettingsCard({ settings }: { settings: unknown }) {
  const utils = trpc.useUtils();
  // Only unsaved choices are kept here, so the rest follows the saved settings.
  const [draft, setDraft] = useState<Partial<ClinicUnits>>({});
  const saved = clinicUnits(settings);
  const changes = changedClinicUnits(saved, draft);
  // Forget a choice once it is the saved unit, so it cannot return as an
  // unsaved change when the saved unit changes again.
  if (Object.keys(changes).length < Object.keys(draft).length) {
    setDraft(changes);
  }
  const current: ClinicUnits = { ...saved, ...changes };
  const update = trpc.settings.updateClinicUnits.useMutation({
    onSuccess: async () => {
      await Promise.all([
        utils.settings.getPractice.invalidate(),
        utils.records.settings.invalidate(),
      ]);
      setDraft({});
      toast.success("Clinic units saved");
    },
    onError: (error) => toast.error(error.message),
  });

  return (
    <section className="space-y-5 rounded-lg border border-border bg-card p-6 xl:col-span-2">
      <div className="flex items-start gap-3">
        <div className="rounded-md bg-primary/10 p-2 text-primary">
          <Ruler className="h-5 w-5" />
        </div>
        <div>
          <h3 className="text-sm font-semibold">Clinic units</h3>
          <p className="mt-1 text-xs leading-5 text-muted-foreground">
            Used to enter and show weight and temperature on patient charts and
            visits. Changing units never changes a recorded measurement.
          </p>
        </div>
      </div>

      <div className="grid gap-4 sm:grid-cols-2">
        <label className="space-y-1.5">
          <span className="text-sm font-medium">Weight</span>
          <select
            className="flex h-10 w-full rounded-md border border-input bg-background px-3 text-sm"
            value={current.weightEntryUnit}
            disabled={update.isPending}
            onChange={(event) => {
              const weightEntryUnit = event.target.value as WeightUnit;
              setDraft(changedClinicUnits(saved, { ...draft, weightEntryUnit }));
            }}
          >
            {Object.entries(WEIGHT_UNIT_LABELS).map(([unit, label]) => (
              <option key={unit} value={unit}>
                {label}
              </option>
            ))}
          </select>
        </label>

        <label className="space-y-1.5">
          <span className="text-sm font-medium">Temperature</span>
          <select
            className="flex h-10 w-full rounded-md border border-input bg-background px-3 text-sm"
            value={current.temperatureUnit}
            disabled={update.isPending}
            onChange={(event) => {
              const temperatureUnit = event.target.value as TemperatureUnit;
              setDraft(changedClinicUnits(saved, { ...draft, temperatureUnit }));
            }}
          >
            {Object.entries(TEMPERATURE_UNIT_LABELS).map(([unit, label]) => (
              <option key={unit} value={unit}>
                {label}
              </option>
            ))}
          </select>
        </label>
      </div>

      <div className="flex justify-end">
        <Button
          type="button"
          disabled={update.isPending || Object.keys(changes).length === 0}
          onClick={() => update.mutate(changes)}
        >
          {update.isPending ? (
            <Loader2 className="mr-2 h-4 w-4 animate-spin" />
          ) : (
            <Save className="mr-2 h-4 w-4" />
          )}
          Save clinic units
        </Button>
      </div>
    </section>
  );
}
