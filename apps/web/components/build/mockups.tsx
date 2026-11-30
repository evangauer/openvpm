"use client";

import {
  createContext,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { AnimatePresence, motion } from "motion/react";
import {
  BarChart3,
  BatteryFull,
  Calendar,
  Check,
  ClipboardList,
  FileText,
  LayoutDashboard,
  Lock,
  MessageSquare,
  MousePointer2,
  PawPrint,
  Receipt,
  Signal,
  Users,
  Wifi,
  type LucideIcon,
} from "lucide-react";
import { cn } from "@/lib/utils";

/** The app's own sidebar icons, so the mockup reads as the real product. */
const MODULE_ICONS: Record<string, LucideIcon> = {
  Dashboard: LayoutDashboard,
  Patients: PawPrint,
  Clients: Users,
  Schedule: Calendar,
  Records: FileText,
  Billing: Receipt,
  Inbox: MessageSquare,
  Whiteboard: ClipboardList,
  Reports: BarChart3,
};

/**
 * Every scene draws on the same fixed canvas, scaled to fill its column, so
 * windows, phones, and cards keep their proportions from scene to scene and
 * grow with the screen.
 */
export const CANVAS_WIDTH = 640;
const DEVICE_HEIGHT = 340;
const LABEL_HEIGHT = 32;
const CANVAS_HEIGHT = LABEL_HEIGHT + DEVICE_HEIGHT;
/** The frame around the canvas: its padding on each side. */
const STAGE_PADDING = 20;
const STAGE_PADDING_NARROW = 12;

/**
 * The room a scene's picture has to draw in. The walkthrough measures the
 * picture's column; a null height means the column grows with its content
 * (phones), so only the width limits the picture.
 */
export interface StageRoom {
  width: number;
  height: number | null;
  /** How far the canvas may grow past its drawn size. */
  maxScale: number;
}

const StageRoomContext = createContext<StageRoom | null>(null);
export const StageRoomProvider = StageRoomContext.Provider;

/** Measures an element for `StageRoomProvider`. */
export function useStageRoom<T extends HTMLElement>(): [
  RefObject<T | null>,
  { width: number; height: number },
] {
  const ref = useRef<T>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    const measure = () =>
      setSize((prev) =>
        prev.width === node.clientWidth && prev.height === node.clientHeight
          ? prev
          : { width: node.clientWidth, height: node.clientHeight },
      );
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  return [ref, size];
}

/** Widths that fit a window and a phone side by side on the canvas. */
export const WINDOW_WIDTH = 424;
export const PHONE_WIDTH = 184;

/** "CA" for "Cedar Animal Hospital"; a stand-in until a logo is uploaded. */
export function clinicInitials(name: string): string {
  const letters = name.match(/\b[A-Za-z]/g) ?? [];
  return (letters.slice(0, 2).join("") || "C").toUpperCase();
}

export function ClinicMark({
  name,
  logo,
  size = 22,
  className,
}: {
  name: string;
  logo?: string | null;
  size?: number;
  className?: string;
}) {
  const radius = Math.round(size * 0.25);
  if (logo) {
    return (
      // eslint-disable-next-line @next/next/no-img-element -- local data URL preview
      <img
        src={logo}
        alt=""
        width={size}
        height={size}
        className={cn("shrink-0 border border-slate-200 bg-white object-contain", className)}
        style={{ width: size, height: size, borderRadius: radius }}
      />
    );
  }
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center justify-center font-semibold text-white transition-colors duration-500",
        className,
      )}
      style={{
        width: size,
        height: size,
        borderRadius: radius,
        fontSize: Math.round(size * 0.4),
        background: "var(--b)",
      }}
    >
      {clinicInitials(name)}
    </span>
  );
}

/**
 * Someone using the product in a scene: a staff member's mouse or a client's
 * finger, labeled with who it is.
 */
export interface StagePointerSpec {
  id: string;
  /** Who is clicking, shown beside the pointer. */
  who: string;
  kind: "mouse" | "touch";
  /** The `data-point` it rests on; null while it is out of the picture. */
  at: string | null;
  /** How many times it has clicked so far. */
  clicks: number;
}

const POINTER_TRAVEL = { duration: 0.45, ease: [0.22, 1, 0.36, 1] as const };

function StagePointer({
  canvas,
  spec,
}: {
  canvas: RefObject<HTMLDivElement | null>;
  spec: StagePointerSpec;
}) {
  const [spot, setSpot] = useState<{ x: number; y: number } | null>(null);
  useLayoutEffect(() => {
    const root = canvas.current;
    const target = spec.at
      ? root?.querySelector<HTMLElement>(`[data-point="${spec.at}"]`)
      : null;
    if (!root || !target) {
      setSpot(null);
      return;
    }
    // Both boxes are measured scaled; the pointer is placed on the unscaled
    // canvas, resting toward a control's lower right so its label stays readable.
    const frame = root.getBoundingClientRect();
    const box = target.getBoundingClientRect();
    const scale = frame.width / CANVAS_WIDTH || 1;
    // Small targets are covered either way; aim for their middle.
    const [fx, fy] =
      box.width / scale < 40
        ? [0.5, 0.5]
        : spec.kind === "mouse"
          ? [0.62, 0.6]
          : [0.8, 0.62];
    setSpot({
      x: (box.left - frame.left + box.width * fx) / scale,
      y: (box.top - frame.top + box.height * fy) / scale,
    });
  }, [canvas, spec.at, spec.kind]);

  const mouse = spec.kind === "mouse";
  const color = mouse ? "var(--b)" : "#0f172a";
  return (
    <AnimatePresence>
      {spot ? (
        <motion.div
          key={spec.id}
          className="pointer-events-none absolute left-0 top-0 z-20"
          initial={{ x: spot.x + 26, y: spot.y + 34, opacity: 0 }}
          animate={{ x: spot.x, y: spot.y, opacity: 1 }}
          exit={{ opacity: 0, transition: { duration: 0.2 } }}
          transition={POINTER_TRAVEL}
          aria-hidden="true"
        >
          {spec.clicks > 0 ? (
            <motion.span
              key={spec.clicks}
              className="absolute -left-3 -top-3 h-6 w-6 rounded-full border-2"
              style={{ borderColor: color }}
              initial={{ scale: 0.3, opacity: 0.7 }}
              animate={{ scale: 1.5, opacity: 0 }}
              transition={{ duration: 0.5, ease: "easeOut" }}
            />
          ) : null}
          <motion.span
            key={`press-${spec.clicks}`}
            className="absolute left-0 top-0 block"
            style={{ originX: 0, originY: 0 }}
            initial={false}
            animate={spec.clicks > 0 ? { scale: [1, 0.78, 1] } : undefined}
            transition={{ duration: 0.28, ease: "easeOut" }}
          >
            {mouse ? (
              <MousePointer2
                className="h-[18px] w-[18px] -translate-x-[3px] -translate-y-[3px] drop-shadow-[0_1px_2px_rgba(15,23,42,0.35)]"
                fill={color}
                stroke="white"
                strokeWidth={1.5}
              />
            ) : (
              <span className="block h-[18px] w-[18px] -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white bg-slate-900/35 shadow-[0_1px_4px_rgba(15,23,42,0.35)]" />
            )}
          </motion.span>
          <span
            className={cn(
              "absolute whitespace-nowrap rounded-md rounded-tl-[3px] px-1.5 py-[2px] text-[9.5px] font-semibold leading-[14px] text-white shadow-[0_1px_3px_rgba(15,23,42,0.25)]",
              mouse ? "left-3 top-3.5" : "left-2.5 top-2.5",
            )}
            style={{ background: color }}
          >
            {spec.who}
          </span>
        </motion.div>
      ) : null}
    </AnimatePresence>
  );
}

/**
 * A scene's picture: a label row (the time of day in the story) and the
 * product on a fixed canvas. The whole picture scales as one, as large as its
 * column allows.
 */
export function Stage({
  label,
  icon: Icon,
  pointers,
  children,
}: {
  label: string;
  icon?: LucideIcon;
  /** Who is using the product in this picture, and where. */
  pointers?: StagePointerSpec[];
  children: ReactNode;
}) {
  const room = useContext(StageRoomContext);
  const self = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLDivElement>(null);
  const [selfWidth, setSelfWidth] = useState(0);
  // Outside the walkthrough's measured column, fit the picture's own width.
  useLayoutEffect(() => {
    const node = self.current;
    if (room || !node?.parentElement) return;
    const parent = node.parentElement;
    const measure = () => setSelfWidth(parent.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(parent);
    return () => observer.disconnect();
  }, [room]);

  const canvasHeight = CANVAS_HEIGHT;
  const width = room?.width ?? selfWidth;
  const padding =
    width > 0 && width < 520 ? STAGE_PADDING_NARROW : STAGE_PADDING;
  // The frame's border takes a pixel on each side.
  const byWidth = width > 0 ? (width - padding * 2 - 2) / CANVAS_WIDTH : 1;
  const byHeight =
    room?.height != null && room.height > 0
      ? (room.height - padding * 2 - 2) / canvasHeight
      : Infinity;
  const scale = Math.max(
    0.3,
    Math.min(byWidth, byHeight, room?.maxScale ?? 1),
  );

  return (
    <div
      ref={self}
      className="mx-auto rounded-2xl border border-slate-200 bg-slate-50"
      style={{
        padding,
        width: CANVAS_WIDTH * scale + padding * 2 + 2,
        maxWidth: "100%",
      }}
    >
      <div
        className="relative"
        style={{ width: CANVAS_WIDTH * scale, height: canvasHeight * scale }}
      >
        <div
          ref={canvas}
          className="absolute left-0 top-0 origin-top-left"
          style={{
            width: CANVAS_WIDTH,
            height: canvasHeight,
            transform: `scale(${scale})`,
          }}
        >
          <div
            className="flex items-start gap-1.5 text-xs font-medium text-slate-500"
            style={{ height: LABEL_HEIGHT }}
          >
            {Icon ? (
              <Icon className="mt-px h-3.5 w-3.5" aria-hidden="true" />
            ) : null}
            <AnimatePresence mode="wait" initial={false}>
              <motion.span
                key={label}
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
              >
                {label}
              </motion.span>
            </AnimatePresence>
          </div>
          <div
            className="flex items-stretch justify-center gap-6"
            style={{ height: DEVICE_HEIGHT }}
          >
            {children}
          </div>
          {pointers?.map((spec) => (
            <StagePointer key={spec.id} canvas={canvas} spec={spec} />
          ))}
        </div>
      </div>
    </div>
  );
}

export interface StoryWin {
  /** Who the first card speaks for, e.g. the client's name. */
  clientLabel: string;
  /** What the client gets out of this moment. */
  client: string;
  /** What the vet and team get. */
  you: string;
}

function WindowBar({ url }: { url?: string }) {
  return (
    <div className="relative flex h-7 shrink-0 items-center gap-1.5 border-b border-slate-100 bg-slate-50 px-3">
      <span className="h-2 w-2 rounded-full bg-slate-200" />
      <span className="h-2 w-2 rounded-full bg-slate-200" />
      <span className="h-2 w-2 rounded-full bg-slate-200" />
      {url ? (
        <span className="absolute left-1/2 flex max-w-[60%] -translate-x-1/2 items-center gap-1 truncate rounded-md bg-white px-2.5 py-0.5 text-[10px] text-slate-500 ring-1 ring-slate-200">
          <Lock className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
          <span className="truncate">{url}</span>
        </span>
      ) : null}
    </div>
  );
}

const windowFrame =
  "flex h-full shrink-0 flex-col overflow-hidden rounded-xl border border-slate-200 bg-white text-slate-800 shadow-[0_1px_2px_rgba(15,23,42,0.04),0_12px_28px_-16px_rgba(15,23,42,0.25)]";

/** The OpenVPM workspace: the clinic's sidebar and one page. */
export function AppWindow({
  clinicName,
  logo,
  modules,
  active,
  title,
  actions,
  width = WINDOW_WIDTH,
  children,
}: {
  clinicName: string;
  logo?: string | null;
  modules: string[];
  active: string;
  title: ReactNode;
  actions?: ReactNode;
  width?: number;
  children: ReactNode;
}) {
  return (
    <div className={windowFrame} style={{ width }}>
      <WindowBar />
      <div className="flex min-h-0 flex-1">
        <aside className="flex w-[128px] shrink-0 flex-col border-r border-slate-100">
          <div className="flex h-11 items-center gap-2 border-b border-slate-100 px-2.5">
            <ClinicMark name={clinicName} logo={logo} size={22} />
            <span className="line-clamp-2 text-[11px] font-semibold leading-tight">
              {clinicName}
            </span>
          </div>
          <ul className="space-y-0.5 p-1.5">
            {modules.map((module, i) => {
              const Icon = MODULE_ICONS[module] ?? FileText;
              const on = module === active;
              return (
                <motion.li
                  key={module}
                  initial={{ opacity: 0, x: -4 }}
                  animate={{ opacity: 1, x: 0 }}
                  transition={{ delay: i * 0.03 }}
                  className={cn(
                    "flex items-center gap-2 rounded-md px-2 py-[5px] text-[11px] font-medium transition-colors duration-500",
                    on ? "text-[var(--b)]" : "text-slate-500",
                  )}
                  style={
                    on
                      ? { background: "color-mix(in srgb, var(--b) 10%, white)" }
                      : undefined
                  }
                >
                  <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  {module}
                </motion.li>
              );
            })}
          </ul>
        </aside>
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-slate-100 px-4">
            <span className="truncate font-heading text-[13px] font-semibold">
              {title}
            </span>
            {actions}
          </div>
          <div className="relative min-h-0 flex-1 overflow-hidden p-3.5">
            {children}
          </div>
        </div>
      </div>
    </div>
  );
}

/** A browser or mail window without the workspace sidebar. */
export function BrowserWindow({
  url,
  width = WINDOW_WIDTH,
  className,
  children,
}: {
  url?: string;
  width?: number;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div className={windowFrame} style={{ width }}>
      <WindowBar url={url} />
      <div className={cn("relative min-h-0 flex-1 overflow-hidden", className)}>
        {children}
      </div>
    </div>
  );
}

/** A client's phone. `time` is the story clock, shown in the status bar. */
export function Phone({
  time = "9:41",
  dark = false,
  children,
  overlay,
}: {
  time?: string;
  /** A darker status bar for screens with a gray background. */
  dark?: boolean;
  children: ReactNode;
  overlay?: ReactNode;
}) {
  return (
    <div
      className="shrink-0 rounded-[30px] bg-slate-900 p-[6px] shadow-[0_12px_28px_-14px_rgba(15,23,42,0.45)]"
      style={{ width: PHONE_WIDTH, height: DEVICE_HEIGHT }}
    >
      <div
        className={cn(
          "relative flex h-full flex-col overflow-hidden rounded-[24px] text-[11px] text-slate-800",
          dark ? "bg-slate-50" : "bg-white",
        )}
      >
        <div className="flex h-6 shrink-0 items-center justify-between px-4 pt-0.5 text-[9.5px] font-semibold">
          <span>{time}</span>
          <span className="flex items-center gap-0.5" aria-hidden="true">
            <Signal className="h-2.5 w-2.5" />
            <Wifi className="h-2.5 w-2.5" />
            <BatteryFull className="h-3 w-3" />
          </span>
        </div>
        <div className="relative min-h-0 flex-1 overflow-hidden">{children}</div>
        {overlay}
      </div>
    </div>
  );
}

/** The client portal's header, as clinics' clients see it. */
export function PortalHeader({
  clinicName,
  logo,
}: {
  clinicName: string;
  logo?: string | null;
}) {
  return (
    <div className="flex items-center gap-2 border-b border-slate-100 bg-white px-3 py-2">
      <ClinicMark name={clinicName} logo={logo} size={28} />
      <div className="min-w-0">
        <div className="truncate text-[11px] font-semibold">{clinicName}</div>
        <div
          className="text-[10px] font-medium transition-colors duration-500"
          style={{ color: "var(--b)" }}
        >
          Pet Portal
        </div>
      </div>
    </div>
  );
}

/** The public booking page's header card. */
export function BookingHeader({
  clinicName,
  logo,
}: {
  clinicName: string;
  logo?: string | null;
}) {
  return (
    <div className="flex items-center gap-2.5 rounded-xl bg-white p-2.5 shadow-[0_1px_2px_rgba(15,23,42,0.06)]">
      <ClinicMark name={clinicName} logo={logo} size={30} className="rounded-lg" />
      <div className="min-w-0">
        <div className="truncate text-[11.5px] font-bold">{clinicName}</div>
        <div className="text-[10px] text-slate-500">Request an appointment</div>
      </div>
    </div>
  );
}

export function PhoneOverlay({
  on,
  title,
  detail,
}: {
  on: boolean;
  title: string;
  detail: ReactNode;
}) {
  return (
    <AnimatePresence>
      {on ? (
        <motion.div
          className="absolute inset-0 flex flex-col items-center justify-center gap-1.5 bg-white p-4 text-center"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
        >
          <motion.span
            className="mb-1 flex h-11 w-11 items-center justify-center rounded-full text-white"
            style={{ background: "var(--b)" }}
            initial={{ scale: 0.4, opacity: 0 }}
            animate={{ scale: 1, opacity: 1 }}
            transition={{ type: "spring", stiffness: 380, damping: 22, delay: 0.08 }}
          >
            <Check className="h-5 w-5" strokeWidth={3} aria-hidden="true" />
          </motion.span>
          <b className="text-[12.5px]">{title}</b>
          <span className="leading-4 text-slate-500">{detail}</span>
        </motion.div>
      ) : null}
    </AnimatePresence>
  );
}

/** A status pill in the app's style: a colored dot and a label. */
export function StatusPill({
  label,
  tone,
}: {
  label: string;
  tone: "gray" | "blue" | "amber" | "green" | "brand";
}) {
  const dot = {
    gray: "#94a3b8",
    blue: "#3b82f6",
    amber: "#f59e0b",
    green: "#22c55e",
    brand: "var(--b)",
  }[tone];
  return (
    <motion.span
      key={label}
      initial={{ opacity: 0.4 }}
      animate={{ opacity: 1 }}
      className="inline-flex shrink-0 items-center gap-1 rounded-full border border-slate-200 bg-white px-2 py-0.5 text-[10px] font-medium text-slate-600"
    >
      <span className="h-1.5 w-1.5 rounded-full" style={{ background: dot }} />
      {label}
    </motion.span>
  );
}
