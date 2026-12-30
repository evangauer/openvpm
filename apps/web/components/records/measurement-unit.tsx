import {
  TEMPERATURE_UNITS,
  WEIGHT_UNITS,
  type TemperatureUnit,
  type WeightUnit,
} from "@/lib/clinic-units";

export function MeasurementUnit<T extends TemperatureUnit | WeightUnit>({
  label,
  unit,
  select,
  disabled,
  preview,
}: {
  label: string;
  unit: T;
  select: (unit: T) => void;
  disabled: boolean;
  preview: string;
}) {
  const temperature = TEMPERATURE_UNITS.some((option) => option === unit);
  const options = temperature ? TEMPERATURE_UNITS : WEIGHT_UNITS;
  return (
    <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs">
      <select
        aria-label={label}
        className="rounded-md border border-border bg-background px-2 py-1 disabled:opacity-60"
        value={unit}
        disabled={disabled}
        // A parent input handler can redraw the old unit before change fires.
        onInput={(event) => event.stopPropagation()}
        onChange={(event) => {
          const next = options.find((option) => option === event.target.value);
          if (next) select(next as T);
        }}
      >
        {options.map((option) => (
          <option key={option} value={option}>
            {temperature ? "°" : ""}
            {option}
          </option>
        ))}
      </select>
      <span className="text-muted-foreground" aria-live="polite">
        {preview && <>On save · {preview}</>}
      </span>
    </div>
  );
}
