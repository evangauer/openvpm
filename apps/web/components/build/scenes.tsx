"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { motion } from "motion/react";
import {
  CalendarCheck,
  Check,
  CreditCard,
  Dog,
  FileText,
  HeartPulse,
  Home,
  ImagePlus,
  Leaf,
  LifeBuoy,
  Loader2,
  Mic,
  Moon,
  PawPrint,
  Plus,
  MessageSquare,
  Sun,
  Sunrise,
  Truck,
  Users,
  X,
  type LucideIcon,
} from "lucide-react";
import { cn } from "@/lib/utils";
import {
  BUILD_BRAND_COLORS,
  BUILD_PRACTICE_PROFILES,
  BUILD_PRACTICE_TYPES,
  BUILD_SERVICE_MAX,
  BUILD_SYSTEM_LABELS,
  type BuildPracticeType,
  type BuildSystem,
} from "@/lib/build/catalog";
import { suggestBookingSlug } from "@/lib/booking/page-config";
import { processLogo } from "@/lib/build/logo";
import { ClinicNameField } from "./clinic-name-field";
import {
  AppWindow,
  BookingHeader,
  BrowserWindow,
  CANVAS_WIDTH,
  ClinicMark,
  Phone,
  PhoneOverlay,
  PortalHeader,
  Stage,
  StatusPill,
  type StagePointerSpec,
  type StoryWin,
} from "./mockups";

export interface BuildServiceChoice {
  name: string;
  price: number;
  on: boolean;
}

export interface BuildState {
  practiceType: BuildPracticeType;
  /** Only drafts from the earlier walkthrough carry this; setup asks now. */
  currentSystem?: BuildSystem;
  clinicName: string;
  brandColor: string;
  services: BuildServiceChoice[];
  /** A small PNG data URL of their logo, kept in this browser only. */
  logo: string | null;
}

export interface SceneProps {
  draft: BuildState;
  update: (patch: Partial<BuildState>) => void;
  /** Moves on, for controls that can finish a scene from the keyboard. */
  onContinue?: () => void;
  /** Changes on every visit or replay, restarting the scene's animation. */
  playId: number;
  /** Reduced motion: show each scene's end state without animating. */
  still: boolean;
  /** Whether typing a clinic name can suggest matching businesses. */
  clinicLookup?: boolean;
}

export function servicesFor(type: BuildPracticeType): BuildServiceChoice[] {
  return BUILD_PRACTICE_PROFILES[type].services.map((service) => ({
    ...service,
    on: true,
  }));
}

/** Whether a service is one we recommend for this practice type. */
export function isRecommended(type: BuildPracticeType, name: string): boolean {
  const key = name.trim().toLowerCase();
  return BUILD_PRACTICE_PROFILES[type].services.some(
    (service) => service.name.toLowerCase() === key,
  );
}

/** The clinic's name inside a sentence: "Let's build your clinic…". */
export function displayName(draft: BuildState): string {
  return draft.clinicName.trim() || "your clinic";
}

/** The clinic's name as it appears on its own screens. */
export function brandName(draft: BuildState): string {
  return draft.clinicName.trim() || "Your clinic";
}

export function sampleFor(draft: BuildState) {
  const sample = BUILD_PRACTICE_PROFILES[draft.practiceType].sample;
  const selected = draft.services.filter((service) => service.on);
  const charges = sample.charges.flatMap((line) => {
    const service = selected.find(
      (candidate) => candidate.name.trim().toLowerCase() === line.label.toLowerCase(),
    );
    return service ? [{ label: service.name, price: service.price }] : [];
  });
  // A custom-only catalog still gets a useful preview, without inventing fees.
  return {
    ...sample,
    charges: charges.length ? charges : selected.slice(0, 3).map((service) => ({
      label: service.name,
      price: service.price,
    })),
  };
}

export function sampleTotal(draft: BuildState): number {
  return sampleFor(draft).charges.reduce((sum, line) => sum + line.price, 0);
}

export function money(value: number): string {
  return `$${value.toLocaleString("en-US", {
    minimumFractionDigits: value % 1 ? 2 : 0,
    maximumFractionDigits: 2,
  })}`;
}

/** The system an earlier draft said it was moving from, when it named one. */
function namedSystem(draft: BuildState): string | null {
  const system = draft.currentSystem;
  return !system || system === "paper" || system === "other"
    ? null
    : BUILD_SYSTEM_LABELS[system];
}

/**
 * Steps through a scene's beats: `at[i]` is when beat i+1 begins (ms after
 * the scene starts). Returns how many beats have played.
 */
function useBeats(at: readonly number[], playId: number, still: boolean) {
  const [beat, setBeat] = useState(still ? at.length : 0);
  useEffect(() => {
    if (still) {
      setBeat(at.length);
      return;
    }
    setBeat(0);
    const timers = at.map((ms, i) => setTimeout(() => setBeat(i + 1), ms));
    return () => timers.forEach(clearTimeout);
    // The beat schedule is static per scene; replay keys off playId.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playId, still]);
  return beat;
}

/** Types `text` out from `startMs`, a few characters at a time. */
function useTyped(
  text: string,
  startMs: number,
  playId: number,
  still: boolean,
  step = 3,
) {
  const chars = Array.from(text);
  const [count, setCount] = useState(still ? chars.length : 0);
  useEffect(() => {
    const total = Array.from(text).length;
    if (still) {
      setCount(total);
      return;
    }
    setCount(0);
    let i = 0;
    let timer: ReturnType<typeof setTimeout>;
    const start = setTimeout(function tick() {
      i = Math.min(total, i + step);
      setCount(i);
      if (i < total) timer = setTimeout(tick, 28);
    }, startMs);
    return () => {
      clearTimeout(start);
      clearTimeout(timer);
    };
  }, [text, startMs, playId, still, step]);
  return { shown: chars.slice(0, count).join(""), done: count >= chars.length, count };
}

/** One move in a pointer's script, `ms` after the scene starts. */
interface PointerStep {
  ms: number;
  /** Where it heads next; null takes it out of the picture. */
  to?: string | null;
  click?: boolean;
}

/**
 * Plays someone using the product: where their pointer rests and how often
 * it has clicked. Reduced motion leaves the pointer out.
 */
function usePointer(
  who: { id: string; who: string; kind: StagePointerSpec["kind"] },
  script: readonly PointerStep[],
  playId: number,
  still: boolean,
): StagePointerSpec {
  const [state, setState] = useState<{ at: string | null; clicks: number }>({
    at: null,
    clicks: 0,
  });
  useEffect(() => {
    setState({ at: null, clicks: 0 });
    if (still) return;
    const timers = script.map((step) =>
      setTimeout(
        () =>
          setState((prev) => ({
            at: step.to === undefined ? prev.at : step.to,
            clicks: prev.clicks + (step.click ? 1 : 0),
          })),
        step.ms,
      ),
    );
    return () => timers.forEach(clearTimeout);
    // The script is static per scene; replay keys off playId.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playId, still]);
  return { ...who, ...state };
}

// ---------------------------------------------------------------------------
// The sample clinic day every scene shares
// ---------------------------------------------------------------------------

const TYPE_COLORS = {
  recheck: "#65a30d",
  dental: "#0891b2",
  vaccination: "#2563eb",
} as const;

interface DayVisit {
  /** Hours after 8 AM. */
  start: number;
  length: number;
  time: string;
  pet: string;
  owner: string;
  type: string;
  color: string;
}

const DOCTOR = "Dr. Reyes";

/** Who answers the clinic's messages: the front desk, or a solo vet. */
function inboxStaff(type: BuildPracticeType): string {
  return type === "mobile" ? DOCTOR : "Alex · Front desk";
}

/** The other patients on Tuesday's schedule, around the sample visit. */
function otherVisits(draft: BuildState): DayVisit[] {
  if (draft.practiceType === "equine") {
    return [
      { start: 0, length: 0.5, time: "8:00 AM", pet: "Duke", owner: "Chen", type: "Coggins Test", color: TYPE_COLORS.vaccination },
      { start: 2, length: 1, time: "10:00 AM", pet: "Bramble", owner: "Brooks", type: "Dental Float", color: TYPE_COLORS.dental },
      { start: 3.25, length: 0.5, time: "11:15 AM", pet: "Willow", owner: "Patel", type: "Recheck", color: TYPE_COLORS.recheck },
    ];
  }
  return [
    { start: 0, length: 0.5, time: "8:00 AM", pet: "Luna", owner: "Chen", type: "Recheck", color: TYPE_COLORS.recheck },
    { start: 2, length: 1, time: "10:00 AM", pet: "Mango", owner: "Brooks", type: "Dental", color: TYPE_COLORS.dental },
    { start: 3.25, length: 0.5, time: "11:15 AM", pet: "Olive", owner: "Patel", type: "Vaccination", color: TYPE_COLORS.vaccination },
  ];
}

function sampleVisit(draft: BuildState, type?: string): DayVisit {
  const sample = sampleFor(draft);
  return {
    start: 1,
    length: 0.75,
    time: "9:00 AM",
    pet: sample.pet,
    owner: "Lee",
    type: type ?? sample.visit,
    color: "var(--b)",
  };
}

function patientLine(type: BuildPracticeType): string {
  if (type === "equine") return "Equine · Quarter Horse · 9 yrs";
  if (type === "shelter") return "Canine · Mixed breed · about 2 yrs";
  return "Canine · Golden Retriever · 4 yrs";
}

function Label({ children }: { children: ReactNode }) {
  return (
    <p className="mb-2 mt-5 text-[15px] font-medium text-slate-700 first:mt-0 [@media(max-height:720px)]:mt-4">
      {children}
    </p>
  );
}

function Chip({
  on,
  onClick,
  icon: Icon,
  children,
}: {
  on: boolean;
  onClick: () => void;
  icon?: LucideIcon;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={on}
      className={cn(
        "inline-flex h-9 items-center gap-2 rounded-lg border px-3 text-sm transition-colors 2xl:h-10 2xl:text-[15px]",
        on
          ? "border-[var(--b)] bg-[color-mix(in_srgb,var(--b)_8%,white)] font-medium text-slate-900"
          : "border-slate-200 bg-white text-slate-600 hover:border-slate-300 hover:text-slate-900",
      )}
    >
      {Icon ? (
        <Icon
          className="h-4 w-4 shrink-0"
          style={on ? { color: "var(--b)" } : undefined}
          aria-hidden="true"
        />
      ) : null}
      {children}
    </button>
  );
}

// ---------------------------------------------------------------------------
// 1. Welcome: the day the walkthrough is about to show
// ---------------------------------------------------------------------------

interface DayMoment {
  day: string;
  time: string;
  icon: LucideIcon;
  title: string;
  detail: string;
  /** How the moment ends, shown once it plays. */
  done: string;
}

/** The four moments of the sample day, one per story chapter. */
export function dayMoments(draft: BuildState): DayMoment[] {
  const sample = sampleFor(draft);
  return [
    {
      day: "Mon",
      time: "9:41 PM",
      icon: Moon,
      title: `${sample.owner} books ${sample.pet}'s visit online`,
      detail: "From your booking page, with no phone call.",
      done: "On your schedule",
    },
    {
      day: "Tue",
      time: "8:00 AM",
      icon: Sunrise,
      title: "A reminder goes out on its own",
      detail: `${sample.owner} replies, and it lands in your inbox.`,
      done: "Confirmed",
    },
    {
      day: "Tue",
      time: "9:00 AM",
      icon: FileText,
      title: "The visit note drafts itself",
      detail: "You review and sign. Charges are on the invoice.",
      done: "Ready to sign",
    },
    {
      day: "Tue",
      time: "9:42 AM",
      icon: CreditCard,
      title: `${sample.owner} pays from their phone`,
      detail: `${money(sampleTotal(draft))} by card, recorded for you.`,
      done: "Paid",
    },
  ];
}

const MOMENT_HEIGHT = 76;

export function WelcomeStage({ draft, playId, still }: SceneProps) {
  const moments = dayMoments(draft);
  // Each moment arrives, then resolves, one after the next.
  const beat = useBeats(
    [350, 900, 1350, 1900, 2350, 2900, 3350, 3900],
    playId,
    still,
  );
  const arrived = Math.min(moments.length, Math.ceil(beat / 2));
  return (
    <Stage
      label="A day at your clinic"
      icon={Sun}
    >
      <ol className="relative flex w-full flex-col justify-between">
        <span
          className="absolute w-px bg-slate-200"
          style={{ left: 83.5, top: MOMENT_HEIGHT / 2, bottom: MOMENT_HEIGHT / 2 }}
          aria-hidden="true"
        />
        <motion.span
          className="absolute w-px origin-top"
          style={{
            left: 83.5,
            top: MOMENT_HEIGHT / 2,
            bottom: MOMENT_HEIGHT / 2,
            background: "var(--b)",
          }}
          initial={false}
          animate={{
            scaleY: Math.max(0, arrived - 1) / (moments.length - 1),
          }}
          transition={{ duration: still ? 0 : 0.45, ease: "easeOut" }}
          aria-hidden="true"
        />
        {moments.map((moment, i) => {
          const on = beat >= i * 2 + 1;
          const done = beat >= i * 2 + 2;
          const Icon = moment.icon;
          return (
            <li
              key={moment.time}
              className="grid grid-cols-[64px_16px_1fr] items-center gap-x-3"
              style={{ height: MOMENT_HEIGHT }}
            >
              <div
                className={cn(
                  "text-right leading-tight transition-colors duration-300",
                  on ? "text-slate-700" : "text-slate-400",
                )}
              >
                <div className="text-[10px] font-medium uppercase tracking-wide text-slate-400">
                  {moment.day}
                </div>
                <div className="text-[12.5px] font-semibold tabular-nums">
                  {moment.time}
                </div>
              </div>
              <span
                className="relative z-10 mx-auto h-3 w-3 rounded-full border-2 bg-white transition-colors duration-300"
                style={{
                  borderColor: on ? "var(--b)" : "#cbd5e1",
                  background: done ? "var(--b)" : "white",
                }}
                aria-hidden="true"
              />
              <motion.div
                initial={false}
                animate={{ opacity: on ? 1 : 0.5, x: on ? 0 : 8 }}
                transition={{ duration: still ? 0 : 0.35, ease: "easeOut" }}
                className={cn(
                  "flex h-full items-center gap-3 rounded-xl border bg-white px-3.5 transition-shadow duration-300",
                  on
                    ? "border-slate-200 shadow-[0_1px_2px_rgba(15,23,42,0.04),0_10px_24px_-16px_rgba(15,23,42,0.3)]"
                    : "border-slate-200",
                )}
              >
                <motion.span
                  className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[10px]"
                  style={{
                    background: "color-mix(in srgb, var(--b) 10%, white)",
                    color: "var(--b)",
                  }}
                  initial={false}
                  animate={{ scale: on ? 1 : 0.88 }}
                  transition={{ type: "spring", stiffness: 380, damping: 20 }}
                  aria-hidden="true"
                >
                  <Icon className="h-5 w-5" />
                </motion.span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[13.5px] font-semibold text-slate-900">
                    {moment.title}
                  </span>
                  <span className="block truncate text-[11.5px] text-slate-500">
                    {moment.detail}
                  </span>
                </span>
                <motion.span
                  className="inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-1 text-[10.5px] font-semibold"
                  style={{
                    background: "color-mix(in srgb, var(--b) 12%, white)",
                    color: "color-mix(in srgb, var(--b) 78%, black)",
                  }}
                  initial={false}
                  animate={done ? { opacity: 1, scale: 1 } : { opacity: 0, scale: 0.8 }}
                  transition={{ type: "spring", stiffness: 420, damping: 24 }}
                >
                  <Check className="h-3 w-3" strokeWidth={3} aria-hidden="true" />
                  {moment.done}
                </motion.span>
              </motion.div>
            </li>
          );
        })}
      </ol>
    </Stage>
  );
}

// ---------------------------------------------------------------------------
// 2. Brand: the clinic's name, kind of practice, color, and logo
// ---------------------------------------------------------------------------

/** The same icons the app uses for each kind of practice. */
const PRACTICE_ICONS: Record<BuildPracticeType, LucideIcon> = {
  companion: Dog,
  mobile: Truck,
  equine: Leaf,
  specialty: HeartPulse,
  shelter: Home,
};

export function BrandControls({
  draft,
  update,
  onContinue,
  clinicLookup = false,
}: SceneProps) {
  const fileRef = useRef<HTMLInputElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const customColor = !BUILD_BRAND_COLORS.some(
    (color) => color.toLowerCase() === draft.brandColor.toLowerCase(),
  );

  // Ready to type on arrival, on devices with a keyboard; on phones the
  // keyboard would cover the preview.
  useEffect(() => {
    if (!window.matchMedia("(hover: hover) and (pointer: fine)").matches) return;
    const timer = setTimeout(
      () => nameRef.current?.focus({ preventScroll: true }),
      350,
    );
    return () => clearTimeout(timer);
  }, []);

  const onFile = async (file: File | undefined) => {
    if (!file) return;
    setBusy(true);
    setNote(null);
    try {
      const logo = await processLogo(file);
      update(
        logo.color
          ? { logo: logo.dataUrl, brandColor: logo.color }
          : { logo: logo.dataUrl },
      );
      setNote(logo.color ? "We matched your color to your logo." : null);
    } catch (error) {
      setNote(error instanceof Error ? error.message : "That image didn't work.");
    } finally {
      setBusy(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  };

  return (
    <div>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          onContinue?.();
        }}
      >
        <label
          htmlFor="build-clinic-name"
          className="mb-2 block text-[15px] font-medium text-slate-700"
        >
          Clinic name
        </label>
        <ClinicNameField
          inputRef={nameRef}
          id="build-clinic-name"
          value={draft.clinicName}
          onChange={(clinicName) => update({ clinicName })}
          lookup={clinicLookup}
          className="h-14 w-full rounded-xl border border-slate-200 bg-white px-4 text-lg font-medium [@media(max-height:720px)]:h-12 outline-none transition-colors placeholder:font-normal placeholder:text-slate-400 focus:border-[var(--b)] focus:ring-2 focus:ring-[color-mix(in_srgb,var(--b)_20%,white)]"
        />
      </form>
      <Label>What kind of practice?</Label>
      <div className="flex flex-wrap gap-2">
        {BUILD_PRACTICE_TYPES.map((type) => (
          <Chip
            key={type}
            on={draft.practiceType === type}
            icon={PRACTICE_ICONS[type]}
            onClick={() =>
              update({
                practiceType: type,
                services: [
                  ...servicesFor(type),
                  ...draft.services.filter(
                    (service) =>
                      !isRecommended(draft.practiceType, service.name) &&
                      !isRecommended(type, service.name),
                  ),
                ].slice(0, BUILD_SERVICE_MAX),
              })
            }
          >
            {BUILD_PRACTICE_PROFILES[type].label}
          </Chip>
        ))}
      </div>
      <Label>Color and logo</Label>
      <div className="flex flex-wrap items-center gap-2">
        {BUILD_BRAND_COLORS.map((color) => (
          <button
            key={color}
            type="button"
            aria-label={`Use ${color}`}
            aria-pressed={draft.brandColor === color}
            onClick={() => update({ brandColor: color })}
            className={cn(
              "h-9 w-9 rounded-full border-2 border-white ring-1 ring-slate-200 transition-shadow",
              draft.brandColor === color && "ring-2 ring-slate-900",
            )}
            style={{ background: color }}
          />
        ))}
        {/* Their own color: a dashed "+" until one is picked, then a swatch. */}
        <label
          className={cn(
            "relative inline-flex h-9 w-9 cursor-pointer items-center justify-center rounded-full transition-colors focus-within:ring-2 focus-within:ring-slate-900",
            customColor
              ? "border-2 border-white ring-2 ring-slate-900"
              : "border-[1.5px] border-dashed border-slate-300 bg-white text-slate-500 hover:border-slate-400 hover:text-slate-800",
          )}
          style={customColor ? { background: draft.brandColor } : undefined}
          title={customColor ? "Change your color" : "Add your own color"}
        >
          <span className="sr-only">
            {customColor ? "Change your color" : "Add your own color"}
          </span>
          {customColor ? null : (
            <Plus className="h-4 w-4" strokeWidth={2.25} aria-hidden="true" />
          )}
          <input
            type="color"
            value={draft.brandColor}
            onChange={(event) => update({ brandColor: event.target.value })}
            className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
          />
        </label>
        <span className="mx-1 hidden h-6 w-px bg-slate-200 sm:block" aria-hidden="true" />
        <input
          ref={fileRef}
          type="file"
          accept="image/png,image/jpeg,image/webp,image/svg+xml"
          className="sr-only"
          onChange={(event) => void onFile(event.target.files?.[0])}
          aria-label="Upload your logo"
        />
        {draft.logo ? (
          <span className="inline-flex items-center gap-3">
            <ClinicMark name={brandName(draft)} logo={draft.logo} size={36} />
            <button
              type="button"
              onClick={() => fileRef.current?.click()}
              className="text-sm font-medium text-slate-700 underline-offset-4 hover:underline"
            >
              Change
            </button>
            <button
              type="button"
              onClick={() => update({ logo: null })}
              className="inline-flex items-center gap-1 text-sm text-slate-500 hover:text-slate-800"
            >
              <X className="h-3.5 w-3.5" />
              Remove
            </button>
          </span>
        ) : (
          <button
            type="button"
            onClick={() => fileRef.current?.click()}
            disabled={busy}
            className="inline-flex h-9 items-center gap-2 rounded-lg border border-dashed border-slate-300 bg-white px-3 text-sm font-medium text-slate-700 transition-colors hover:border-slate-400"
          >
            {busy ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <ImagePlus className="h-4 w-4" />
            )}
            Add your logo
          </button>
        )}
      </div>
      {note ? <p className="mt-2 text-sm text-slate-500">{note}</p> : null}
    </div>
  );
}

export function BrandStage({ draft }: SceneProps) {
  const name = brandName(draft);
  const sample = sampleFor(draft);
  const dueLabel = sample.due
    .replace(/^an? /, "")
    .replace(/^./, (c) => c.toUpperCase());
  return (
    <Stage
      label="What your clients see"
    >
      <BrowserWindow className="bg-slate-50">
        <div className="flex items-center gap-2.5 border-b border-slate-100 bg-white px-4 py-2.5">
          <ClinicMark name={name} logo={draft.logo} size={26} />
          <div className="min-w-0 text-[11px] leading-4">
            <div className="truncate font-semibold">{name}</div>
            <div className="truncate text-slate-500">
              {sample.pet}&apos;s visit is tomorrow
            </div>
          </div>
          <span className="ml-auto text-[10px] text-slate-400">8:00 AM</span>
        </div>
        <div className="mx-auto mt-4 w-[300px] overflow-hidden rounded-lg border border-slate-200 bg-white">
          <div
            className="h-1.5 transition-colors duration-500"
            style={{ background: "var(--b)" }}
          />
          <div className="px-5 py-4 text-[11px] leading-[17px] text-slate-600">
            <div className="mb-3 flex items-center gap-2">
              <ClinicMark name={name} logo={draft.logo} size={24} />
              <b className="truncate text-[12px] text-slate-900">{name}</b>
            </div>
            <p className="font-semibold text-slate-900">Hi {sample.owner},</p>
            <p className="mt-1">
              {sample.pet}&apos;s {sample.visit.toLowerCase()} is tomorrow,
              Tuesday at 9:00 AM. Reply to this email if you need to change it.
            </p>
            <span
              className="mt-3 inline-block rounded-md px-3 py-1.5 text-[10.5px] font-semibold text-white transition-colors duration-500"
              style={{ background: "var(--b)" }}
            >
              View appointment
            </span>
          </div>
        </div>
      </BrowserWindow>
      <Phone time="8:00" dark>
        <PortalHeader clinicName={name} logo={draft.logo} />
        <div className="space-y-2 p-2.5">
          <div className="px-0.5 text-[12px] font-semibold">
            Welcome back, {sample.owner}
          </div>
          <div className="rounded-lg border border-slate-200 bg-white p-2.5">
            <div className="text-[9.5px] font-medium text-slate-500">Upcoming</div>
            <div className="mt-0.5 font-medium">
              {sample.pet} · {sample.visit}
            </div>
            <div className="text-[10px] text-slate-500">Tue, 9:00 AM</div>
          </div>
          <div className="flex items-center justify-between gap-2 rounded-lg border border-slate-200 bg-white p-2.5">
            <div className="min-w-0">
              <div className="text-[9.5px] font-medium text-slate-500">Due soon</div>
              <div className="truncate font-medium">{dueLabel}</div>
            </div>
            <span
              className="rounded-md px-2 py-1 text-[10px] font-semibold text-white transition-colors duration-500"
              style={{ background: "var(--b)" }}
            >
              Book
            </span>
          </div>
          <div className="flex items-center justify-between rounded-lg border border-slate-200 bg-white p-2.5">
            <div>
              <div className="text-[9.5px] font-medium text-slate-500">Balance</div>
              <div className="font-medium">$0.00</div>
            </div>
            <StatusPill label="Paid up" tone="green" />
          </div>
        </div>
      </Phone>
    </Stage>
  );
}

export function bookingSlug(draft: BuildState): string {
  return suggestBookingSlug(brandName(draft)) || "your-clinic";
}

// ---------------------------------------------------------------------------
// 3. The story: a day at the clinic, with a win for the client and for you.
// ---------------------------------------------------------------------------

export function bookWin(draft: BuildState): StoryWin {
  const { owner, pet } = sampleFor(draft);
  return {
    clientLabel: `For ${owner}`,
    client: "Booked at 9:41 PM in under a minute. No phone call.",
    you: `On your schedule with ${pet}'s chart started.`,
  };
}

const HOUR_HEIGHT = 60;

function ScheduleBlock({ visit, fresh = false }: { visit: DayVisit; fresh?: boolean }) {
  const height = visit.length * HOUR_HEIGHT - 3;
  return (
    <motion.div
      initial={fresh ? { opacity: 0, scale: 0.92 } : false}
      animate={{ opacity: 1, scale: 1 }}
      transition={{ type: "spring", stiffness: 360, damping: 26 }}
      className="absolute left-1 right-1 overflow-hidden rounded-md px-2 py-1 text-[10.5px]"
      style={{
        top: visit.start * HOUR_HEIGHT + 1,
        height,
        background: `color-mix(in srgb, ${visit.color} 13%, white)`,
        borderLeft: `3px solid ${visit.color}`,
      }}
    >
      <div className="flex items-center gap-1.5 font-medium">
        <span
          className="h-1.5 w-1.5 shrink-0 rounded-full"
          style={{ background: fresh ? "#f59e0b" : "#22c55e" }}
        />
        <span className="truncate">{visit.pet}</span>
        {fresh ? (
          <span className="ml-auto shrink-0 text-[9.5px] font-medium text-slate-500">
            Booked online
          </span>
        ) : null}
      </div>
      {height >= 36 ? (
        <div className="mt-0.5 truncate text-slate-500">
          {visit.type} · {visit.time.replace(" AM", "")}
        </div>
      ) : null}
    </motion.div>
  );
}

export function BookStage({ draft, playId, still }: SceneProps) {
  const beat = useBeats([900, 1700, 2500, 2900, 3600], playId, still);
  const name = brandName(draft);
  const offered = draft.services.filter((service) => service.on);
  const first = offered[0]?.name ?? sampleFor(draft).visit;
  const profile = BUILD_PRACTICE_PROFILES[draft.practiceType];
  const fresh = sampleVisit(draft, first);
  const client = usePointer(
    { id: "client", who: sampleFor(draft).owner, kind: "touch" },
    [
      { ms: 150, to: "service" },
      { ms: 880, click: true },
      { ms: 1150, to: "slot" },
      { ms: 1680, click: true },
      { ms: 1950, to: "request" },
      { ms: 2480, click: true },
      { ms: 2900, to: null },
    ],
    playId,
    still,
  );
  return (
    <Stage
      label="Monday, 9:41 PM"
      icon={Moon}
      pointers={[client]}
    >
      <AppWindow
        clinicName={name}
        logo={draft.logo}
        modules={profile.modules}
        active="Schedule"
        title="Tuesday"
        actions={
          <span className="flex rounded-md border border-slate-200 text-[10px] font-medium">
            <span className="rounded-l-md bg-slate-100 px-2 py-0.5">Day</span>
            <span className="px-2 py-0.5 text-slate-500">Week</span>
          </span>
        }
      >
        <div className="flex">
          <div className="w-10 shrink-0">
            {["8 AM", "9 AM", "10 AM", "11 AM"].map((hour) => (
              <div
                key={hour}
                className="text-[9.5px] text-slate-400"
                style={{ height: HOUR_HEIGHT }}
              >
                {hour}
              </div>
            ))}
          </div>
          <div className="relative flex-1 border-l border-slate-100" style={{ height: HOUR_HEIGHT * 4 }}>
            {[0, 1, 2, 3].map((hour) => (
              <div key={hour}>
                <div
                  className="absolute left-0 right-0 border-t border-slate-100"
                  style={{ top: hour * HOUR_HEIGHT }}
                />
                <div
                  className="absolute left-0 right-0 border-t border-dashed border-slate-100"
                  style={{ top: hour * HOUR_HEIGHT + HOUR_HEIGHT / 2 }}
                />
              </div>
            ))}
            {otherVisits(draft).map((visit) => (
              <ScheduleBlock key={visit.pet} visit={visit} />
            ))}
            {beat >= 4 ? <ScheduleBlock visit={fresh} fresh /> : null}
          </div>
        </div>
      </AppWindow>
      <Phone
        time="9:41"
        dark
        overlay={
          <PhoneOverlay
            on={beat >= 4}
            title="Request sent"
            detail={
              <>
                Tue, 9:00 AM · {first}
                <br />
                {name} will confirm shortly.
              </>
            }
          />
        }
      >
        <div className="space-y-2 p-2.5">
          <BookingHeader clinicName={name} logo={draft.logo} />
          <div className="rounded-xl bg-white p-2.5 shadow-[0_1px_2px_rgba(15,23,42,0.06)]">
            <div className="mb-1 text-[10px] font-medium text-slate-600">
              Appointment type
            </div>
            <div
              data-point="service"
              className={cn(
                "truncate rounded-md border px-2 py-1.5 text-[10.5px] transition-colors",
                beat >= 1 ? "border-[var(--b)] text-slate-900" : "border-slate-200 text-slate-400",
              )}
            >
              {beat >= 1 ? first : "Choose a service"}
            </div>
            <div className="mb-1 mt-2.5 text-[10px] font-medium text-slate-600">
              Tuesday
            </div>
            <div className="grid grid-cols-3 gap-1">
              {["8:30", "9:00", "9:30", "1:00", "2:30", "4:00"].map((slot) => {
                const picked = slot === "9:00" && beat >= 2;
                return (
                  <span
                    key={slot}
                    data-point={slot === "9:00" ? "slot" : undefined}
                    className={cn(
                      "rounded-md border py-1 text-center text-[10px] transition-colors",
                      picked ? "border-[var(--b)] text-white" : "border-slate-200",
                    )}
                    style={picked ? { background: "var(--b)" } : undefined}
                  >
                    {slot}
                  </span>
                );
              })}
            </div>
            <motion.div
              data-point="request"
              className="mt-2.5 rounded-lg py-1.5 text-center text-[10.5px] font-semibold text-white"
              style={{ background: "var(--b)" }}
              animate={{ scale: beat === 3 ? 0.96 : 1 }}
            >
              Request appointment
            </motion.div>
          </div>
        </div>
      </Phone>
    </Stage>
  );
}

export function remindWin(draft: BuildState): StoryWin {
  const { owner } = sampleFor(draft);
  return {
    clientLabel: `For ${owner}`,
    client: "A friendly heads-up from you, right on time.",
    you: "Reminders went out on their own. Replies land in your inbox.",
  };
}

const CLIENT_REPLY = "Awesome, thank you! 😊";

export function RemindStage({ draft, playId, still }: SceneProps) {
  // The reminder lands, the client replies, and the front desk reads it.
  const beat = useBeats([500, 2700, 3200, 4500], playId, still);
  const reply = useTyped(CLIENT_REPLY, 1500, playId, still, 1);
  const client = usePointer(
    { id: "client", who: sampleFor(draft).owner, kind: "touch" },
    [
      { ms: 950, to: "reply" },
      { ms: 1450, click: true },
      { ms: 2150, to: "send" },
      { ms: 2680, click: true },
      { ms: 3000, to: null },
    ],
    playId,
    still,
  );
  const staff = usePointer(
    { id: "staff", who: inboxStaff(draft.practiceType), kind: "mouse" },
    [
      { ms: 3450, to: "thread" },
      { ms: 4480, click: true },
    ],
    playId,
    still,
  );
  const name = brandName(draft);
  const sample = sampleFor(draft);
  const profile = BUILD_PRACTICE_PROFILES[draft.practiceType];
  const reminder = `Hi ${sample.owner}, this is ${name}. ${sample.pet}'s ${sample.visit.toLowerCase()} is tomorrow at 9:00 AM. See you then!`;
  const replied = beat >= 2;
  const threads = [
    {
      who: `${sample.owner} Lee`,
      text: beat >= 3 ? CLIENT_REPLY : `${sample.pet}'s visit is tomorrow at 9:00 AM`,
      time: beat >= 3 ? "8:01 AM" : "8:00 AM",
      unread: beat === 3,
      confirmed: beat >= 4,
      point: "thread",
    },
    { who: "Maria Chen", text: "Thanks, see you Thursday", time: "7:52 AM", unread: false },
    { who: "Jordan Brooks", text: "Could we move to 11 instead?", time: "Mon", unread: false },
  ];
  return (
    <Stage
      label="Tuesday, 8:00 AM"
      icon={Sunrise}
      pointers={[client, staff]}
    >
      <AppWindow
        clinicName={name}
        logo={draft.logo}
        modules={profile.modules}
        active="Inbox"
        title="Inbox"
      >
        <div className="mb-2.5 grid grid-cols-2 gap-2">
          <div className="rounded-lg border border-slate-200 px-2.5 py-2">
            <div className="text-[10px] text-slate-500">Reminders sent</div>
            <div className="mt-0.5 flex items-center justify-between">
              <b className="font-heading text-[14px]">12</b>
              <StatusPill label="Sent" tone="green" />
            </div>
          </div>
          <div className="rounded-lg border border-slate-200 px-2.5 py-2">
            <div className="truncate text-[10px] text-slate-500">{sample.recall.split(" · ")[0]}</div>
            <div className="mt-0.5 flex items-center justify-between">
              <b className="font-heading text-[14px]">{sample.recall.split(" · ")[1]?.split(" ")[0]}</b>
              <StatusPill label="Sending" tone="brand" />
            </div>
          </div>
        </div>
        <div className="overflow-hidden rounded-lg border border-slate-200">
          {threads.map((thread) => (
            <motion.div
              layout
              key={thread.who}
              data-point={thread.point}
              className={cn(
                "flex items-center gap-2.5 border-b border-slate-100 px-2.5 py-2 transition-colors duration-300 last:border-b-0",
                thread.confirmed && "bg-slate-50",
              )}
            >
              <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-slate-100 text-[9.5px] font-semibold text-slate-600">
                {thread.who.split(" ").map((part) => part[0]).join("")}
              </span>
              <span className="min-w-0 flex-1">
                <span className="flex items-center justify-between text-[10.5px]">
                  <span className={thread.unread ? "font-semibold" : "font-medium"}>
                    {thread.who}
                  </span>
                  <span className="text-[9.5px] text-slate-400">{thread.time}</span>
                </span>
                <span
                  className={cn(
                    "block truncate text-[10.5px]",
                    thread.unread ? "text-slate-900" : "text-slate-500",
                  )}
                >
                  {thread.text}
                </span>
              </span>
              {thread.unread ? (
                <span
                  className="h-2 w-2 shrink-0 rounded-full"
                  style={{ background: "var(--b)" }}
                />
              ) : null}
              {thread.confirmed ? (
                <StatusPill label="Confirmed" tone="green" />
              ) : null}
            </motion.div>
          ))}
        </div>
      </AppWindow>
      <Phone time="8:00">
        <div className="flex flex-col items-center gap-0.5 border-b border-slate-100 pb-1.5">
          <ClinicMark name={name} logo={draft.logo} size={26} className="rounded-full" />
          <span className="max-w-[150px] truncate text-[9.5px] font-medium">{name}</span>
        </div>
        <div className="flex flex-col gap-1.5 px-2.5 pt-2.5">
          <motion.div
            initial={false}
            animate={beat >= 1 ? { opacity: 1, y: 0 } : { opacity: 0, y: 6 }}
            className="max-w-[86%] self-start rounded-2xl rounded-bl-md bg-slate-100 px-2.5 py-1.5 text-[10.5px] leading-[15px]"
          >
            {reminder}
          </motion.div>
          <motion.div
            initial={false}
            animate={replied ? { opacity: 1, y: 0 } : { opacity: 0, y: 6 }}
            className="max-w-[92%] self-end whitespace-nowrap rounded-2xl rounded-br-md bg-[#0a84ff] px-2.5 py-1.5 text-[10.5px] leading-[15px] text-white"
          >
            {CLIENT_REPLY}
          </motion.div>
        </div>
        <div className="absolute inset-x-2 bottom-2 flex items-center gap-1.5 rounded-full border border-slate-200 px-2.5 py-1.5 text-[10.5px]">
          <span data-point="reply" className={cn("flex-1 truncate", !reply.count || replied ? "text-slate-400" : "text-slate-900")}>
            {replied || !reply.count ? "Text message" : reply.shown}
          </span>
          <span
            data-point="send"
            className={cn(
              "flex h-4 w-4 items-center justify-center rounded-full text-white transition-colors",
              reply.count && !replied ? "bg-[#0a84ff]" : "bg-slate-200",
            )}
            aria-hidden="true"
          >
            <svg viewBox="0 0 10 10" className="h-2.5 w-2.5" fill="currentColor">
              <path d="M5 1.5 8.5 5H6v3.5H4V5H1.5z" />
            </svg>
          </span>
        </div>
      </Phone>
    </Stage>
  );
}

export function visitWin(draft: BuildState): StoryWin {
  const { pet } = sampleFor(draft);
  return {
    clientLabel: `For ${pet}`,
    client: "Your full attention, not your keyboard.",
    you: "The note was drafted for you. Review it, sign it, done.",
  };
}

/**
 * The vet starts the note; it finishes typing by about 3.2s. Charges follow,
 * and the vet sends the visit to checkout.
 */
const VISIT_BEATS = [600, 3400, 3800, 4200, 4900] as const;

export function VisitStage({ draft, playId, still }: SceneProps) {
  const sample = sampleFor(draft);
  const sections = sample.soap.map((line) => {
    const at = line.indexOf(": ");
    return at > 0
      ? { letter: line.slice(0, at), text: line.slice(at + 2) }
      : { letter: "", text: line };
  });
  const joined = sections.map((section) => section.text).join("\u0000");
  const typed = useTyped(joined, 900, playId, still);
  const parts = typed.shown.split("\u0000");
  const beat = useBeats(VISIT_BEATS, playId, still);
  const profile = BUILD_PRACTICE_PROFILES[draft.practiceType];
  const vet = usePointer(
    { id: "vet", who: DOCTOR, kind: "mouse" },
    [
      { ms: 80, to: "scribe" },
      { ms: 580, click: true },
      { ms: 4050, to: "checkout" },
      { ms: 4880, click: true },
    ],
    playId,
    still,
  );
  const sent = beat >= 5;
  const status =
    sent
      ? { label: "Ready for checkout", tone: "green" as const }
      : beat >= 1
        ? { label: "In exam", tone: "brand" as const }
        : { label: "Checked in", tone: "amber" as const };
  const charges = sample.charges.slice(0, Math.max(0, beat - 1));
  const total = charges.reduce((sum, line) => sum + line.price, 0);
  return (
    <Stage
      label="Tuesday, 9:00 AM"
      icon={Sun}
      pointers={[vet]}
    >
      <AppWindow
        clinicName={brandName(draft)}
        logo={draft.logo}
        modules={profile.modules}
        active="Records"
        title={sample.visit}
        actions={<StatusPill label={status.label} tone={status.tone} />}
        width={CANVAS_WIDTH}
      >
        <div className="mb-3 flex items-center gap-2.5">
          <span
            className="flex h-8 w-8 items-center justify-center rounded-full"
            style={{ background: "color-mix(in srgb, var(--b) 12%, white)", color: "var(--b)" }}
          >
            <PawPrint className="h-4 w-4" aria-hidden="true" />
          </span>
          <div className="text-[10.5px] leading-4">
            <div className="text-[12.5px] font-semibold">{sample.pet}</div>
            <div className="text-slate-500">
              {patientLine(draft.practiceType)} · {sample.owner} Lee
            </div>
          </div>
        </div>
        <div className="grid grid-cols-[1fr_168px] gap-3">
          <div className="rounded-lg border border-slate-200 p-2.5">
            <div className="mb-1.5 flex items-center justify-between">
              <span className="text-[11px] font-semibold">SOAP note</span>
              {beat >= 1 ? (
                <span data-point="scribe" className="text-[9.5px] text-slate-500">
                  {typed.done ? "Drafted for you · review to sign" : "Drafting from the exam…"}
                </span>
              ) : (
                <span
                  data-point="scribe"
                  className="inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[9.5px] font-semibold"
                  style={{ borderColor: "var(--b)", color: "var(--b)" }}
                >
                  <Mic className="h-2.5 w-2.5" aria-hidden="true" />
                  Start Scribe
                </span>
              )}
            </div>
            <div className="space-y-1.5">
              {sections.map((section, i) => (
                <div key={section.letter || i} className="flex gap-2 text-[10.5px] leading-[15px]">
                  <span className="w-3 shrink-0 font-semibold text-slate-400">
                    {section.letter}
                  </span>
                  <span className="min-h-[15px] text-slate-700">
                    {parts[i] ?? ""}
                    {!typed.done && parts.length - 1 === i ? (
                      <span
                        className="ml-px inline-block h-3 w-px translate-y-0.5 animate-pulse"
                        style={{ background: "var(--b)" }}
                      />
                    ) : null}
                  </span>
                </div>
              ))}
            </div>
          </div>
          <div className="flex flex-col rounded-lg border border-slate-200 p-2.5">
            <span className="mb-1.5 text-[11px] font-semibold">Charges</span>
            {charges.map((line) => (
              <motion.div
                key={line.label}
                initial={{ opacity: 0, y: 3 }}
                animate={{ opacity: 1, y: 0 }}
                className="flex justify-between border-b border-slate-100 py-1 text-[10.5px]"
              >
                <span className="truncate pr-2">{line.label}</span>
                <span className="tabular-nums">{money(line.price)}</span>
              </motion.div>
            ))}
            <div className="mt-auto flex justify-between pt-1.5 text-[11px] font-semibold">
              <span>Total</span>
              <span className="tabular-nums">{money(total)}</span>
            </div>
            <div
              data-point="checkout"
              className={cn(
                "mt-2 flex items-center justify-center gap-1 rounded-md py-1.5 text-[10.5px] font-semibold transition-colors duration-300",
                sent ? "" : beat >= 4 ? "text-white" : "bg-slate-100 text-slate-400",
              )}
              style={
                sent
                  ? {
                      background: "color-mix(in srgb, var(--b) 12%, white)",
                      color: "color-mix(in srgb, var(--b) 80%, black)",
                    }
                  : beat >= 4
                    ? { background: "var(--b)" }
                    : undefined
              }
            >
              {sent ? (
                <>
                  <Check className="h-3 w-3" strokeWidth={3} aria-hidden="true" />
                  Sent to checkout
                </>
              ) : (
                "Send to checkout"
              )}
            </div>
          </div>
        </div>
      </AppWindow>
    </Stage>
  );
}

const COLLECTED_BEFORE = 1092;

export function paidWin(draft: BuildState): StoryWin {
  const { owner } = sampleFor(draft);
  return {
    clientLabel: `For ${owner}`,
    client: "Paid from their phone in one tap.",
    you: `${money(sampleTotal(draft))} collected before they left. Nothing to chase.`,
  };
}

export function PaidStage({ draft, playId, still }: SceneProps) {
  const beat = useBeats([1200, 1500, 2600], playId, still);
  const sample = sampleFor(draft);
  const total = sampleTotal(draft);
  const after = COLLECTED_BEFORE + total;
  const [collected, setCollected] = useState(still ? after : COLLECTED_BEFORE);
  useEffect(() => {
    if (beat < 2) {
      setCollected(still ? after : COLLECTED_BEFORE);
      return;
    }
    let value = COLLECTED_BEFORE;
    let timer: ReturnType<typeof setTimeout>;
    const step = () => {
      value = Math.min(after, value + Math.max(1, Math.round(total / 18)));
      setCollected(value);
      if (value < after) timer = setTimeout(step, 16);
    };
    step();
    return () => clearTimeout(timer);
  }, [beat, still, after, total]);

  const name = brandName(draft);
  const profile = BUILD_PRACTICE_PROFILES[draft.practiceType];
  const paid = beat >= 2;
  const client = usePointer(
    { id: "client", who: sample.owner, kind: "touch" },
    [
      { ms: 250, to: "pay" },
      { ms: 1180, click: true },
      { ms: 1500, to: null },
    ],
    playId,
    still,
  );
  const invoices = [
    { id: "#1042", who: `${sample.owner} Lee`, amount: total, paid },
    { id: "#1041", who: "Maria Chen", amount: 86, paid: true },
    { id: "#1040", who: "Jordan Brooks", amount: 412, paid: true },
  ];
  return (
    <Stage
      label="Tuesday, 9:42 AM"
      icon={Sun}
      pointers={[client]}
    >
      <AppWindow
        clinicName={name}
        logo={draft.logo}
        modules={profile.modules}
        active="Billing"
        title="Billing"
      >
        <div className="mb-3 grid grid-cols-2 gap-2">
          <div className="rounded-lg border border-slate-200 px-2.5 py-2">
            <div className="text-[10px] text-slate-500">Collected today</div>
            <div className="font-heading text-[17px] font-semibold tabular-nums">
              ${collected.toLocaleString("en-US")}
            </div>
          </div>
          <div className="rounded-lg border border-slate-200 px-2.5 py-2">
            <div className="text-[10px] text-slate-500">Open invoices</div>
            <div className="font-heading text-[17px] font-semibold tabular-nums">
              {paid ? 0 : 1}
            </div>
          </div>
        </div>
        <div className="overflow-hidden rounded-lg border border-slate-200">
          <div className="grid grid-cols-[40px_1fr_44px_56px] gap-2 border-b border-slate-100 bg-slate-50 px-2.5 py-1.5 text-[9.5px] font-medium text-slate-500">
            <span>Invoice</span>
            <span>Client</span>
            <span className="text-right">Total</span>
            <span>Status</span>
          </div>
          {invoices.map((invoice) => (
            <div
              key={invoice.id}
              className="grid grid-cols-[40px_1fr_44px_56px] items-center gap-2 border-b border-slate-100 px-2.5 py-2 text-[10.5px] last:border-b-0"
            >
              <span className="text-slate-500">{invoice.id}</span>
              <span className="truncate">{invoice.who}</span>
              <span className="text-right tabular-nums">{money(invoice.amount)}</span>
              <span className="justify-self-start">
                <StatusPill
                  label={invoice.paid ? "Paid" : "Open"}
                  tone={invoice.paid ? "green" : "amber"}
                />
              </span>
            </div>
          ))}
        </div>
      </AppWindow>
      <Phone
        time="9:42"
        dark
        overlay={
          <PhoneOverlay
            on={paid}
            title={`Paid ${money(total)}`}
            detail={`Receipt sent to ${sample.owner}.`}
          />
        }
      >
        <PortalHeader clinicName={name} logo={draft.logo} />
        <div className="p-2.5">
          <div className="rounded-lg border border-slate-200 bg-white p-2.5">
            <div className="flex items-baseline justify-between">
              <b className="text-[11.5px]">Invoice #1042</b>
              <span className="text-[9.5px] text-slate-500">Today</span>
            </div>
            <div className="mb-1.5 text-[10px] text-slate-500">
              {sample.pet} · {sample.visit}
            </div>
            {sample.charges.map((line) => (
              <div
                key={line.label}
                className="flex justify-between border-b border-slate-100 py-1 text-[10.5px]"
              >
                <span className="truncate pr-2">{line.label}</span>
                <span className="tabular-nums">{money(line.price)}</span>
              </div>
            ))}
            <div className="mt-1.5 flex justify-between text-[11px] font-semibold">
              <span>Total</span>
              <span className="tabular-nums">{money(total)}</span>
            </div>
          </div>
          <motion.div
            data-point="pay"
            className="mt-2.5 rounded-lg py-2 text-center text-[11px] font-semibold text-white"
            style={{ background: "var(--b)" }}
            animate={{ scale: beat === 1 ? 0.96 : 1 }}
          >
            Pay {money(total)}
          </motion.div>
        </div>
      </Phone>
    </Stage>
  );
}

// ---------------------------------------------------------------------------
// 4. The gate: what's waiting inside
// ---------------------------------------------------------------------------

interface ScenePoint {
  icon: LucideIcon;
  text: string;
}

/** Features and activation requirements shown before Cloud checkout. */
export function GateSummary({ draft }: SceneProps) {
  const offered = draft.services.filter((service) => service.on).length;
  const included: ScenePoint[] = [
    { icon: Users, text: "Unlimited staff, with no per-seat fees" },
    { icon: CalendarCheck, text: "Online booking, email reminders, and a branded client portal" },
    { icon: FileText, text: "Scribe drafts SOAP notes after OpenVPM approves your clinic and an admin turns it on" },
    { icon: CreditCard, text: "Card payments straight to your own Stripe account" },
    {
      icon: LifeBuoy,
      text: namedSystem(draft)
        ? `Help moving your records from ${namedSystem(draft)}`
        : "Help bringing your clients, pets, and history with you",
    },
    { icon: MessageSquare, text: "Texting needs separate activation after your first paid invoice and carrier approval" },
  ];
  return (
    <div>
      <p className="mb-3 text-[13px] font-semibold uppercase tracking-[0.06em] text-slate-500">
        Your Cloud plan
      </p>
      <ul className="space-y-2.5 [@media(max-height:720px)]:lg:space-y-1.5">
        {included.map(({ icon: Icon, text }) => (
          <li
            key={text}
            className="flex items-start gap-3 text-[15px] leading-6 text-slate-700"
          >
            <span
              className="mt-px flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-white shadow-[0_1px_2px_rgba(15,23,42,0.08)] transition-colors duration-500"
              style={{ color: "var(--b)" }}
              aria-hidden="true"
            >
              <Icon className="h-3.5 w-3.5" />
            </span>
            {text}
          </li>
        ))}
      </ul>
      <p className="mt-6 border-t border-slate-900/5 pt-4 text-[13px] leading-5 text-slate-500 [@media(max-height:720px)]:lg:hidden">
        Already set up: {draft.logo ? "your logo and color" : "your color"},{" "}
        {offered} service{offered === 1 ? "" : "s"}, and your booking page at
        /book/{bookingSlug(draft)}.
      </p>
    </div>
  );
}
