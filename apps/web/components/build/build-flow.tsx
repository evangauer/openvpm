"use client";

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
  type ReactNode,
} from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { signIn } from "next-auth/react";
import {
  AnimatePresence,
  motion,
  MotionConfig,
  useAnimationControls,
} from "motion/react";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Check,
  Loader2,
  Lock,
} from "lucide-react";
import { cn } from "@/lib/utils";
import type { BillingCadence } from "@/lib/billing/catalog";
import { trpc } from "@/lib/trpc";
import {
  BUILD_PRACTICE_TYPES,
  BUILD_SAVE_DISCLOSURE_TEXT,
  BUILD_SAVE_DISCLOSURE_VERSION,
  BUILD_SCENE_LABELS,
  BUILD_SCENES,
  BUILD_SYSTEMS,
  buildSceneFor,
  type BuildDraft,
  type BuildSavedState,
  type BuildScene,
  type BuildStoryChapter,
} from "@/lib/build/catalog";
import {
  acquisitionFromSearchParams,
  acquisitionWithFunnelVisitorId,
} from "@/lib/acquisition";
import { FUNNEL_EVENTS } from "@/lib/funnel-analytics";
import { trackSignupFunnelEvent } from "@/lib/track-funnel-event";
import { getFunnelVisitorId } from "@/lib/funnel-visitor";
import { isSafeCheckoutRedirectUrl } from "@/lib/checkout-redirect";
import { previewArmFor } from "@/lib/billing/preview";
import {
  CLINIC_REGION_OPTIONS,
  type ClinicRegionCode,
} from "@/lib/locale/clinic-regions";
import { BrandBadge } from "@/components/brand/paw-mark";
import { UnlistedCountryNote } from "@/components/onboarding/unlisted-country-note";
import { ClinicMark, StageRoomProvider, useStageRoom } from "./mockups";
import {
  BrandControls,
  BrandStage,
  brandName,
  GateSummary,
  servicesFor,
  WelcomeStage,
  type BuildState,
  type SceneProps,
} from "./scenes";
import { StoryChapters, StoryPicture, useStoryPlayback } from "./story";

/**
 * The welcome screen's soft pastel gradient, with a touch of the OpenVPM
 * teal glowing in from the corners.
 */
const PAGE_BACKGROUND = [
  "radial-gradient(60% 55% at 100% 100%, hsl(166 91% 32% / 0.16), transparent 70%)",
  "radial-gradient(45% 40% at 0% 0%, hsl(166 91% 32% / 0.07), transparent 70%)",
  "linear-gradient(135deg, #fff7ed 0%, #f5f3ff 30%, #fdf2f8 60%, #ecfdf5 100%)",
].join(", ");

const STORAGE_KEY = "openvpm_build_v1";
/** The logo preview lives apart from the draft: it can be ~100 KB. */
const LOGO_KEY = "openvpm_build_logo";
/** Read by the workspace after checkout to upload the logo for real. */
export const PENDING_LOGO_KEY = "openvpm_build_logo_pending";

/** How far a scene's picture may grow past its drawn size on large screens. */
const PICTURE_MAX_SCALE = 2.2;
/** When the welcome picture has finished playing, in ms. */
const WELCOME_PLAY_MS = 4200;

const INITIAL_STATE: BuildState = {
  practiceType: "companion",
  clinicName: "",
  brandColor: "#0d9488",
  services: servicesFor("companion"),
  logo: null,
};

function restore(): {
  state: BuildState;
  scene: BuildScene;
  cadence: BillingCadence;
} | null {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const saved = JSON.parse(raw) as {
      state?: BuildState;
      scene?: unknown;
      cadence?: BillingCadence;
    };
    const state = saved.state;
    if (
      !state ||
      !BUILD_PRACTICE_TYPES.includes(state.practiceType) ||
      (state.currentSystem !== undefined &&
        !BUILD_SYSTEMS.includes(state.currentSystem)) ||
      typeof state.clinicName !== "string" ||
      !/^#[0-9a-fA-F]{6}$/.test(state.brandColor) ||
      !Array.isArray(state.services)
    ) {
      return null;
    }
    let logo: string | null = null;
    try {
      const storedLogo = window.localStorage.getItem(LOGO_KEY);
      if (storedLogo?.startsWith("data:image/")) logo = storedLogo;
    } catch {
      // A missing logo preview is fine.
    }
    return {
      state: { ...state, logo },
      cadence: saved.cadence === "year" ? "year" : "month",
      // Drafts from the earlier walkthrough kept a position, not a scene.
      scene: buildSceneFor(saved.scene) ?? "welcome",
    };
  } catch {
    return null;
  }
}

function toSavedState(state: BuildState): BuildSavedState {
  return {
    practiceType: state.practiceType,
    ...(state.currentSystem ? { currentSystem: state.currentSystem } : {}),
    clinicName: state.clinicName.trim(),
    brandColor: state.brandColor.toLowerCase(),
    services: state.services.map((service) => ({
      name: service.name,
      price: Math.round(service.price * 100) / 100,
      on: service.on,
    })),
  };
}

async function saveProgress(
  email: string,
  scene: BuildScene,
  state: BuildState,
): Promise<boolean> {
  try {
    const response = await fetch("/api/growth/build-save", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email,
        anonymousId: getFunnelVisitorId() ?? undefined,
        scene,
        state: toSavedState(state),
        disclosureVersion: BUILD_SAVE_DISCLOSURE_VERSION,
      }),
    });
    return response.ok;
  } catch {
    return false;
  }
}

export function toBuildDraft(state: BuildState): BuildDraft {
  return {
    practiceType: state.practiceType,
    ...(state.currentSystem ? { currentSystem: state.currentSystem } : {}),
    brandColor: state.brandColor.toLowerCase(),
    services: state.services
      .filter((service) => service.on)
      .map((service) => ({
        name: service.name,
        price: Math.round(service.price * 100) / 100,
      })),
  };
}

/** Whether the text and the picture sit side by side. */
function useSideBySide(): boolean {
  const [wide, setWide] = useState(false);
  useLayoutEffect(() => {
    const query = window.matchMedia("(min-width: 1024px)");
    const sync = () => setWide(query.matches);
    sync();
    query.addEventListener("change", sync);
    return () => query.removeEventListener("change", sync);
  }, []);
  return wide;
}

const HEADING =
  "font-heading text-[clamp(1.9rem,min(3vw,6.2vh),3.25rem)] font-semibold leading-[1.08] tracking-tight";
const LEAD = "mt-4 text-[17px] leading-7 text-slate-600 xl:text-lg xl:leading-8";

/**
 * One scene: what it says beside what it shows. Side by side the picture
 * fills the room it is given; stacked, each part takes its own height.
 */
function Columns({
  text,
  picture,
  pictureFirst = false,
}: {
  text: ReactNode;
  /** A scene's picture, or `form` for content that sets its own size. */
  picture: { stage: ReactNode } | { form: ReactNode };
  /** Stacked layouts lead with the picture. */
  pictureFirst?: boolean;
}) {
  const wide = useSideBySide();
  const [roomRef, room] = useStageRoom<HTMLDivElement>();
  return (
    <div className="flex flex-1 flex-col lg:min-h-0 lg:flex-row">
      <section
        className={cn(
          "min-w-0 px-5 py-6 sm:px-8 lg:flex lg:w-[41%] lg:max-w-[640px] lg:shrink-0 lg:flex-col lg:overflow-y-auto lg:px-10 lg:py-7 xl:px-12 [@media(max-height:720px)]:lg:py-4",
          pictureFirst && "order-2 pt-2 lg:order-none lg:pt-7",
        )}
      >
        <div className="lg:my-auto">{text}</div>
      </section>
      <section
        className={cn(
          "min-w-0 px-3 pb-6 sm:px-8 lg:min-h-0 lg:flex-1 lg:py-5 lg:pl-0 lg:pr-6 [@media(max-height:720px)]:lg:py-4",
          pictureFirst && "order-1 pt-4 lg:order-none",
        )}
      >
        {"form" in picture ? (
          <div className="flex justify-center lg:h-full lg:overflow-y-auto">
            <div className="w-full max-w-[620px] lg:my-auto">{picture.form}</div>
          </div>
        ) : (
          <div
            ref={roomRef}
            className="flex w-full items-center justify-center lg:h-full"
          >
            {room.width > 0 ? (
              <StageRoomProvider
                value={{
                  width: room.width,
                  height: wide ? room.height : null,
                  maxScale: PICTURE_MAX_SCALE,
                }}
              >
                {picture.stage}
              </StageRoomProvider>
            ) : null}
          </div>
        )}
      </section>
    </div>
  );
}

/**
 * How this signup opens its clinic: card first (Stripe Checkout), a preview
 * with no card (the preview-before-card arm), or a card-free trial.
 */
type GateMode = "card" | "preview" | "noCard";

/** What the walkthrough is about to show, before it asks for anything. */
function WelcomeText({
  trialDays,
  mode,
  previewDays,
  previewTools,
}: {
  trialDays: number;
  mode: GateMode;
  previewDays: number;
  previewTools: boolean;
}) {
  const steps = [
    {
      title: "Make it yours",
      detail: "Add your clinic's name and color. It takes a few seconds.",
    },
    {
      title: "Watch a day play out",
      detail: "A client books, gets a reminder, is seen, and pays.",
    },
    mode === "preview"
      ? {
          title: "Open your clinic",
          detail: previewTools
            ? `Use it for ${previewDays} days with no card, AI assistant and online forms included. Add a card when you're ready for your ${trialDays}-day trial.`
            : `Use it for ${previewDays} days with no card. Add one when you're ready for your ${trialDays}-day trial.`,
        }
      : {
          title: "Start your free trial",
          detail:
            mode === "noCard"
              ? `${trialDays} days free, no card needed. Your clinic opens right away.`
              : `${trialDays} days free. Your clinic opens as soon as you start.`,
        },
  ];
  return (
    <div>
      <h1 className={HEADING}>See your clinic running on OpenVPM.</h1>
      <p className={LEAD}>Here&apos;s what to expect. It takes about a minute.</p>
      <ol className="mt-6 space-y-4 xl:mt-8 xl:space-y-5">
        {steps.map((step, i) => (
          <motion.li
            key={step.title}
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.35, delay: 0.12 + i * 0.1, ease: "easeOut" }}
            className="flex gap-4"
          >
            <span
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-[15px] font-semibold"
              style={{
                background: "color-mix(in srgb, var(--b) 12%, white)",
                color: "color-mix(in srgb, var(--b) 80%, black)",
              }}
              aria-hidden="true"
            >
              {i + 1}
            </span>
            <span className="min-w-0">
              <span className="block text-[17px] font-semibold leading-6 text-slate-900 xl:text-lg">
                {step.title}
              </span>
              <span className="mt-0.5 block text-[15px] leading-6 text-slate-600 xl:text-base">
                {step.detail}
              </span>
            </span>
          </motion.li>
        ))}
      </ol>
    </div>
  );
}

/** The clinic day, one chapter after another, in the clinic's own brand. */
function StoryScene({
  props,
  onFinished,
}: {
  props: Omit<SceneProps, "playId">;
  onFinished: () => void;
}) {
  const { draft, still } = props;
  const playback = useStoryPlayback({
    still,
    onChapter: (chapter: BuildStoryChapter) =>
      trackSignupFunnelEvent(FUNNEL_EVENTS.buildChapterViewed, {
        scene: "story",
        chapter,
        model: draft.practiceType,
      }),
  });
  const finished = useRef(onFinished);
  finished.current = onFinished;
  useEffect(() => {
    if (playback.finished) finished.current();
  }, [playback.finished]);
  return (
    <Columns
      pictureFirst
      text={<StoryChapters draft={draft} playback={playback} still={still} />}
      picture={{ stage: <StoryPicture {...props} playback={playback} /> }}
    />
  );
}

/**
 * The last step: one card, with what the clinic gets on the left and the
 * account form on the right. Stacked, the form comes before the details.
 */
function GateScene({
  props,
  trialDays,
  mode,
  previewDays,
  onBack,
  children,
}: {
  props: SceneProps;
  trialDays: number;
  mode: GateMode;
  previewDays: number;
  onBack: () => void;
  children: ReactNode;
}) {
  const { draft } = props;
  return (
    <div className="flex flex-1 flex-col bg-slate-50/70 lg:min-h-0 lg:overflow-y-auto">
      <div className="mx-auto w-full max-w-[1120px] px-3 py-4 sm:px-6 lg:my-auto lg:px-8 lg:py-6 [@media(min-width:1536px)_and_(min-height:900px)]:max-w-[1280px] [@media(max-height:720px)]:lg:py-3">
        <div className="overflow-hidden rounded-3xl border border-slate-200 bg-white shadow-[0_1px_2px_rgba(15,23,42,0.04),0_24px_60px_-28px_rgba(15,23,42,0.28)] lg:grid lg:grid-cols-[5fr_6fr]">
          <aside
            className="flex flex-col px-5 pb-5 pt-4 transition-colors duration-500 sm:px-8 lg:px-10 lg:py-8 [@media(min-width:1536px)_and_(min-height:900px)]:p-14 [@media(max-height:720px)]:lg:py-5"
            style={{
              background: [
                "radial-gradient(120% 70% at 0% 0%, color-mix(in srgb, var(--b) 11%, white), transparent 70%)",
                "color-mix(in srgb, var(--b) 5%, white)",
              ].join(", "),
            }}
          >
            <button
              type="button"
              onClick={onBack}
              className="-ml-2 inline-flex h-9 items-center gap-1.5 self-start rounded-lg px-2 text-sm font-medium text-slate-600 hover:bg-white/70 hover:text-slate-900"
            >
              <ArrowLeft className="h-4 w-4" />
              Back
            </button>
            <div className="mt-3 lg:mt-5 [@media(max-height:720px)]:lg:mt-2">
              <h1 className="font-heading text-[clamp(1.7rem,min(2.6vw,5.4vh),2.75rem)] font-semibold leading-[1.1] tracking-tight">
                {brandName(draft)} is ready for you.
              </h1>
              <p className="mt-3 text-[17px] leading-7 text-slate-600 [@media(max-height:720px)]:lg:mt-2 [@media(max-height:720px)]:lg:text-base">
                {mode === "preview"
                  ? `Open it now and use it for ${previewDays} days. No card needed yet.`
                  : mode === "noCard"
                    ? `Start your ${trialDays}-day free trial and open it today. No card needed.`
                    : `Start your ${trialDays}-day free trial and open it today.`}
              </p>
            </div>
            {/* Stacked, what's included follows the form instead. */}
            <div className="mt-8 hidden lg:block [@media(max-height:720px)]:lg:mt-5">
              <GateSummary {...props} />
            </div>
          </aside>
          <div className="px-5 py-6 sm:px-8 lg:px-10 lg:py-9 [@media(min-width:1536px)_and_(min-height:900px)]:p-14 [@media(max-height:720px)]:lg:py-5">
            {children}
          </div>
          <div className="border-t border-slate-100 px-5 py-6 sm:px-8 lg:hidden">
            <GateSummary {...props} />
          </div>
        </div>
      </div>
    </div>
  );
}

const NEXT_LABEL: Record<Exclude<BuildScene, "gate">, string> = {
  welcome: "Get started",
  brand: "See it in action",
  story: "Start my free trial",
};

function nextLabel(scene: Exclude<BuildScene, "gate">, mode: GateMode): string {
  return scene === "story" && mode === "preview" ? "Open my clinic" : NEXT_LABEL[scene];
}

/**
 * "Build your clinic": a short walk through OpenVPM in the clinic's own name
 * and color, ending at the card gate. Nothing is created until the gate;
 * choices live in this browser until then.
 */
export function BuildFlow({
  trialDays,
  monthlyPriceUsd,
  annualPriceUsd,
  clinicLookup = false,
  cardRequired = true,
  previewPercent = 0,
  previewHours = 72,
  previewTools = false,
}: {
  trialDays: number;
  monthlyPriceUsd: number;
  /** Null when annual billing isn't offered. */
  annualPriceUsd: number | null;
  /** Whether clinic name suggestions are configured on this deployment. */
  clinicLookup?: boolean;
  /** False when the hosted trial starts without a card. */
  cardRequired?: boolean;
  /** Share (0-100) of card-required signups that open a preview first. */
  previewPercent?: number;
  /** How long the preview lasts before the card is needed. */
  previewHours?: number;
  /** The preview includes a starter allowance of AI, forms, email, uploads. */
  previewTools?: boolean;
}) {
  const searchParams = useSearchParams();
  const acquisition = useMemo(
    () => acquisitionFromSearchParams(searchParams),
    // Attribution is a snapshot of the landing URL.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );
  const [draft, setDraft] = useState<BuildState>(INITIAL_STATE);
  const [scene, setScene] = useState<BuildScene>("welcome");
  const [restored, setRestored] = useState(false);
  const [cadence, setCadence] = useState<BillingCadence>("month");
  const [resumeError, setResumeError] = useState<string | null>(null);
  const [playId, setPlayId] = useState(0);
  const [still, setStill] = useState(false);
  const [direction, setDirection] = useState(1);
  const [savedEmail, setSavedEmail] = useState<string | null>(null);
  const enteredAt = useRef(Date.now());
  const scroller = useRef<HTMLDivElement>(null);
  const nextButton = useAnimationControls();

  // Mirrors the server's preview-before-card assignment from the same funnel
  // id, so the copy matches what registration will do. Registration handles
  // either answer, so a mismatch can only affect wording, never the account.
  const [gateMode, setGateMode] = useState<GateMode>(
    cardRequired ? "card" : "noCard",
  );
  useEffect(() => {
    if (!cardRequired || previewPercent <= 0) return;
    const funnelId = acquisitionWithFunnelVisitorId(
      acquisition,
      getFunnelVisitorId(),
    )?.funnelId;
    if (previewArmFor(funnelId, previewPercent) === "preview") {
      setGateMode("preview");
    }
  }, [acquisition, cardRequired, previewPercent]);
  const previewDays = Math.max(1, Math.round(previewHours / 24));

  const index = BUILD_SCENES.indexOf(scene);
  const landingTracked = useRef(false);
  useEffect(() => {
    if (landingTracked.current) return;
    landingTracked.current = true;
    trackSignupFunnelEvent(FUNNEL_EVENTS.signupLand, { intent: "cloud" });
  }, []);

  useEffect(() => {
    const saved = restore();
    if (saved) {
      setDraft(saved.state);
      setScene(saved.scene);
      setCadence(saved.cadence);
    }
    try {
      setSavedEmail(window.localStorage.getItem(`${STORAGE_KEY}_email`));
    } catch {
      // Without storage the save link simply shows again.
    }
    setStill(window.matchMedia("(prefers-reduced-motion: reduce)").matches);

    // A resume link from email restores the build saved on the server.
    const token = new URLSearchParams(window.location.search).get("resume");
    if (!token) {
      setRestored(true);
      return;
    }
    void fetch(`/api/growth/build-resume?token=${encodeURIComponent(token)}`)
      .then((response) => {
        if (!response.ok) {
          setResumeError(
            response.status === 404
              ? "This saved-progress link has expired or is no longer available. You can continue with this browser’s progress, or start building your clinic below."
              : "We couldn’t load your saved progress. Try opening the link again, or continue below.",
          );
          return null;
        }
        return response.json();
      })
      .then((body: { state?: BuildSavedState; scene?: unknown } | null) => {
        if (body?.state) {
          setDraft((prev) => ({ ...prev, ...body.state, logo: prev.logo }));
          setScene(buildSceneFor(body.scene) ?? "welcome");
        }
      })
      .catch(() => setResumeError(
        "We couldn’t load your saved progress. Try opening the link again.",
      ))
      .finally(() => setRestored(true));
  }, []);

  useEffect(() => {
    if (!restored) return;
    const { logo, ...rest } = draft;
    try {
      window.localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({ state: rest, scene, cadence }),
      );
      if (logo) window.localStorage.setItem(LOGO_KEY, logo);
      else window.localStorage.removeItem(LOGO_KEY);
    } catch {
      // Progress saving is a convenience; private modes may refuse it.
    }
  }, [draft, scene, cadence, restored]);

  // Once someone saved by email, keep their saved build current as they go,
  // so the resume link and the follow-up note reflect where they stopped.
  useEffect(() => {
    if (!restored || !savedEmail) return;
    void saveProgress(savedEmail, scene, draft);
    // Re-save on scene changes only, not on every keystroke.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scene, restored, savedEmail]);

  // Draw the eye to the way forward once a scene has shown what it has.
  const nudge = useCallback(() => {
    void nextButton.start({
      scale: [1, 1.05, 1],
      transition: { duration: 0.6, repeat: 1, repeatDelay: 0.3 },
    });
  }, [nextButton]);

  useEffect(() => {
    if (!restored) return;
    enteredAt.current = Date.now();
    setPlayId((id) => id + 1);
    trackSignupFunnelEvent(FUNNEL_EVENTS.buildSceneViewed, {
      scene,
      model: draft.practiceType,
      system: draft.currentSystem,
    });
    scroller.current?.scrollTo({ top: 0 });
    if (scene !== "welcome" || still) return;
    const timer = setTimeout(nudge, WELCOME_PLAY_MS);
    return () => clearTimeout(timer);
    // Tracks entering a scene; later edits within it are not new views.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scene, restored]);

  const update = useCallback(
    (patch: Partial<BuildState>) => setDraft((prev) => ({ ...prev, ...patch })),
    [],
  );

  const rememberEmail = useCallback((email: string) => {
    setSavedEmail(email);
    try {
      window.localStorage.setItem(`${STORAGE_KEY}_email`, email);
    } catch {
      // Saved on the server either way.
    }
  }, []);

  const go = (to: number) => {
    const next = BUILD_SCENES[Math.max(0, Math.min(BUILD_SCENES.length - 1, to))]!;
    if (next === scene) return;
    const forward = BUILD_SCENES.indexOf(next) > index;
    if (forward) {
      trackSignupFunnelEvent(FUNNEL_EVENTS.buildSceneCompleted, {
        scene,
        model: draft.practiceType,
        system: draft.currentSystem,
        ms: Math.min(Date.now() - enteredAt.current, 60 * 60 * 1000),
      });
    }
    setDirection(forward ? 1 : -1);
    setScene(next);
  };

  const props: SceneProps = {
    draft,
    update,
    playId,
    still,
    onContinue: () => go(index + 1),
    clinicLookup,
  };
  const isGate = scene === "gate";
  const named = draft.clinicName.trim().length > 0;

  let content: ReactNode;
  if (scene === "welcome") {
    content = (
      <Columns
        text={
          <WelcomeText
            trialDays={trialDays}
            mode={gateMode}
            previewDays={previewDays}
            previewTools={previewTools}
          />
        }
        picture={{ stage: <WelcomeStage {...props} /> }}
      />
    );
  } else if (scene === "brand") {
    content = (
      <Columns
        text={
          <div>
            <h1 className={HEADING}>Make it yours.</h1>
            <p className={cn(LEAD, "[@media(max-height:720px)]:lg:hidden")}>
              Your name and color show up everywhere your clients do.
            </p>
            <div className="mt-6 [@media(max-height:720px)]:mt-4">
              <BrandControls {...props} />
            </div>
          </div>
        }
        picture={{ stage: <BrandStage {...props} /> }}
      />
    );
  } else if (scene === "story") {
    content = <StoryScene props={props} onFinished={nudge} />;
  } else {
    content = (
      <GateScene
        props={props}
        trialDays={trialDays}
        mode={gateMode}
        previewDays={previewDays}
        onBack={() => go(index - 1)}
      >
        <GateForm
          mode={gateMode}
          previewDays={previewDays}
          previewTools={previewTools}
          experimentRunning={cardRequired && previewPercent > 0}
          draft={draft}
          update={update}
          savedEmail={savedEmail}
          onSaved={rememberEmail}
          trialDays={trialDays}
          monthlyPriceUsd={monthlyPriceUsd}
          annualPriceUsd={annualPriceUsd}
          acquisition={acquisition}
          cadence={cadence}
          setCadence={setCadence}
        />
      </GateScene>
    );
  }

  return (
    <MotionConfig reducedMotion="user">
    <main
      id="main-content"
      className="flex h-screen h-[100dvh] flex-col p-2 text-slate-900 sm:p-4 lg:p-5"
      style={
        {
          "--b": draft.brandColor,
          background: PAGE_BACKGROUND,
        } as CSSProperties
      }
    >
      <div className="mx-auto flex min-h-0 w-full max-w-[1760px] flex-1 flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white lg:my-auto lg:max-h-[1040px]">
        <header className="flex h-14 shrink-0 items-center gap-5 border-b border-slate-100 px-4 sm:px-8 lg:px-10 xl:px-12">
          <div className="flex min-w-0 items-center gap-2.5">
            {named || scene !== "welcome" ? (
              <ClinicMark name={brandName(draft)} logo={draft.logo} size={28} />
            ) : (
              <BrandBadge className="h-7 w-7" />
            )}
            <span className="truncate font-heading text-base font-semibold">
              {named || scene !== "welcome" ? brandName(draft) : "OpenVPM"}
            </span>
          </div>
          <div
            className="ml-auto flex w-28 gap-1 sm:w-56"
            role="progressbar"
            aria-valuemin={1}
            aria-valuemax={BUILD_SCENES.length}
            aria-valuenow={index + 1}
            aria-label="Build progress"
          >
            {BUILD_SCENES.map((id, i) => (
              <span
                key={id}
                className="h-1.5 flex-1 rounded-full transition-colors duration-500"
                style={{ background: i <= index ? "var(--b)" : "#e2e8f0" }}
              />
            ))}
          </div>
          <span className="hidden whitespace-nowrap text-sm text-slate-500 sm:block">
            {index + 1} of {BUILD_SCENES.length} · {BUILD_SCENE_LABELS[scene]}
          </span>
        </header>

        {resumeError ? (
          <p role="alert" className="shrink-0 border-b border-amber-200 bg-amber-50 px-5 py-3 text-sm text-amber-900 sm:px-8 lg:px-10 xl:px-12">
            {resumeError}
          </p>
        ) : null}
        <div
          ref={scroller}
          className="relative min-h-0 flex-1 overflow-y-auto overflow-x-hidden lg:flex lg:overflow-hidden"
        >
          <AnimatePresence mode="wait" initial={false} custom={direction}>
            <motion.div
              key={scene}
              custom={direction}
              initial={still ? false : { opacity: 0, x: 24 * direction }}
              animate={{ opacity: 1, x: 0 }}
              exit={still ? undefined : { opacity: 0, x: -24 * direction }}
              transition={{ duration: 0.28, ease: [0.22, 1, 0.36, 1] }}
              className="flex min-h-full w-full flex-col lg:min-h-0 lg:flex-1"
            >
              {content}
            </motion.div>
          </AnimatePresence>
        </div>

        {isGate ? null : (
        <footer className="flex h-[68px] shrink-0 items-center justify-between gap-3 border-t border-slate-100 px-4 sm:px-8 lg:px-10 xl:px-12">
          {index > 0 ? (
            <button
              type="button"
              onClick={() => go(index - 1)}
              className="inline-flex h-11 items-center gap-2 rounded-lg px-3 text-[15px] font-medium text-slate-600 hover:bg-slate-50"
            >
              <ArrowLeft className="h-4 w-4" />
              Back
            </button>
          ) : (
            <Link
              href="/login"
              className="text-sm text-slate-500 hover:text-slate-800"
            >
              <span className="hidden sm:inline">Already have an account? </span>
              Sign in
            </Link>
          )}
            <motion.button
              type="button"
              animate={nextButton}
              onClick={() => go(index + 1)}
              className="inline-flex h-12 items-center gap-2 whitespace-nowrap rounded-xl px-6 text-base font-semibold text-white transition-[background] duration-500"
              style={{ background: "var(--b)" }}
            >
              {nextLabel(scene, gateMode)}
              <ArrowRight className="h-[18px] w-[18px]" />
            </motion.button>
        </footer>
        )}
      </div>
    </main>
    </MotionConfig>
  );
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function PlanOption({
  selected,
  onSelect,
  name,
  price,
  interval,
  detail,
  badge,
}: {
  selected: boolean;
  onSelect: () => void;
  name: string;
  price: number;
  interval: string;
  detail: string;
  badge?: string;
}) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      onClick={onSelect}
      className={cn(
        "relative rounded-xl border px-3.5 py-3 text-left transition-colors",
        selected
          ? "border-[var(--b)] bg-[color-mix(in_srgb,var(--b)_5%,white)] ring-1 ring-[var(--b)]"
          : "border-slate-200 hover:border-slate-300",
      )}
    >
      <span className="flex items-center justify-between gap-2">
        <span className="text-sm font-medium text-slate-900">{name}</span>
        {badge ? (
          <span
            className="shrink-0 whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-medium"
            style={{
              background: "color-mix(in srgb, var(--b) 12%, white)",
              color: "color-mix(in srgb, var(--b) 80%, black)",
            }}
          >
            {badge}
          </span>
        ) : null}
      </span>
      <span className="mt-1 block">
        <span className="font-heading text-2xl font-semibold tabular-nums">
          ${price.toLocaleString("en-US")}
        </span>
        <span className="text-sm text-slate-500">{interval}</span>
      </span>
      <span className="block text-xs text-slate-500 [@media(max-height:720px)]:lg:hidden">
        {detail}
      </span>
    </button>
  );
}

function GateForm({
  mode,
  previewDays,
  previewTools,
  experimentRunning,
  draft,
  update,
  savedEmail,
  onSaved,
  trialDays,
  monthlyPriceUsd,
  annualPriceUsd,
  acquisition,
  cadence,
  setCadence,
}: {
  mode: GateMode;
  previewDays: number;
  previewTools: boolean;
  /** Whether the preview-before-card experiment assigns arms right now. */
  experimentRunning: boolean;
  draft: BuildState;
  update: (patch: Partial<BuildState>) => void;
  /** The address this build is already saved under, if any. */
  savedEmail: string | null;
  onSaved: (email: string) => void;
  trialDays: number;
  monthlyPriceUsd: number;
  annualPriceUsd: number | null;
  acquisition: ReturnType<typeof acquisitionFromSearchParams>;
  cadence: BillingCadence;
  setCadence: (value: BillingCadence) => void;
}) {
  const [email, setEmail] = useState(savedEmail ?? "");
  const [password, setPassword] = useState("");
  const [country, setCountry] = useState<ClinicRegionCode | "OTHER" | "">("");
  const [error, setError] = useState("");
  // Naming the clinic earlier is optional, so the account form asks for a
  // name only when it arrived without one. It then sits beside the country
  // (the clinic), above the email and password (the account).
  const [askName] = useState(() => draft.clinicName.trim().length < 2);
  const [saving, setSaving] = useState<"idle" | "saving" | "error">("idle");
  // Saving for later stays out of the way until someone asks for it.
  const [saveOpen, setSaveOpen] = useState(false);
  const emailRef = useRef<HTMLInputElement>(null);
  const annual = annualPriceUsd !== null && cadence === "year";
  const trialEnds = useMemo(
    () =>
      new Date(Date.now() + trialDays * 24 * 60 * 60 * 1000).toLocaleDateString(
        "en-US",
        { month: "long", day: "numeric" },
      ),
    [trialDays],
  );
  const previewEnds = useMemo(
    () =>
      new Date(Date.now() + previewDays * 24 * 60 * 60 * 1000).toLocaleDateString(
        "en-US",
        { month: "long", day: "numeric" },
      ),
    [previewDays],
  );
  const then = annual
    ? `$${annualPriceUsd.toLocaleString("en-US")}/year`
    : `$${monthlyPriceUsd}/month`;
  const arm = experimentRunning
    ? mode === "preview"
      ? "preview"
      : "control"
    : "unassigned";

  const register = trpc.auth.register.useMutation({
    onSuccess: async (data) => {
      trackSignupFunnelEvent(FUNNEL_EVENTS.signupSucceeded, {
        model: draft.practiceType,
        step: "account",
        arm,
      });
      if (data.checkoutUrl && !isSafeCheckoutRedirectUrl(data.checkoutUrl)) {
        setError("Secure checkout is unavailable right now. Please try again.");
        return;
      }
      try {
        // Hand the logo to the workspace, which uploads it once the trial
        // allows file uploads.
        if (draft.logo) {
          window.localStorage.setItem(PENDING_LOGO_KEY, draft.logo);
        }
        window.localStorage.removeItem(STORAGE_KEY);
        window.localStorage.removeItem(LOGO_KEY);
        window.localStorage.removeItem(`${STORAGE_KEY}_email`);
      } catch {
        // The account exists either way.
      }
      // Sign in now, so the owner lands in the workspace instead of a login
      // form: straight away for a preview or card-free trial, and on the way
      // back from Stripe Checkout otherwise.
      const signedIn = await signIn("credentials", {
        email: email.trim().toLowerCase(),
        password,
        redirect: false,
      })
        .then((result) => result?.ok === true)
        .catch(() => false);
      if (data.checkoutUrl) {
        // A failed sign-in only means Stripe returns the owner through login.
        window.location.href = data.checkoutUrl;
        return;
      }
      // Full document navigation: a soft navigation could replay a cached
      // signed-out redirect for a brand-new account.
      window.location.assign(signedIn ? "/" : "/login");
    },
    onError: (err) => setError(err.message),
  });

  // Not ready for the trial: keep the build and send a link back to it.
  const saveForLater = async () => {
    const value = email.trim().toLowerCase();
    if (!EMAIL_PATTERN.test(value)) {
      setError("Enter your work email and we'll send you a link.");
      emailRef.current?.focus();
      return;
    }
    setError("");
    setSaving("saving");
    if (await saveProgress(value, "gate", draft)) {
      onSaved(value);
      setSaving("idle");
    } else {
      setSaving("error");
    }
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (draft.clinicName.trim().length < 2) {
      setError("Enter your clinic's name.");
      return;
    }
    if (!EMAIL_PATTERN.test(email.trim())) {
      setError("Enter your work email.");
      return;
    }
    if (password.length < 8) {
      setError("Use at least 8 characters for your password.");
      return;
    }
    if (!country) {
      setError("Choose your clinic's country.");
      return;
    }
    if (country === "OTHER") {
      setError("Hosted workspaces are not available in your country yet.");
      return;
    }
    setError("");
    const build = toBuildDraft(draft);
    trackSignupFunnelEvent(FUNNEL_EVENTS.buildGateSubmitted, {
      model: draft.practiceType,
      system: draft.currentSystem,
      services: build.services.length,
      arm,
    });
    trackSignupFunnelEvent(FUNNEL_EVENTS.signupSubmitted, {
      model: draft.practiceType,
      step: "account",
      arm,
    });
    register.mutate({
      email: email.trim().toLowerCase(),
      password,
      practiceName: draft.clinicName.trim(),
      country,
      acquisition: acquisitionWithFunnelVisitorId(
        acquisition,
        getFunnelVisitorId(),
      ),
      build,
      billingCadence: annual ? "year" : "month",
    });
  };

  const field =
    "h-12 w-full rounded-xl border border-slate-200 bg-white px-3.5 text-[15px] outline-none transition-colors placeholder:text-slate-400 focus:border-[var(--b)] focus:ring-2 focus:ring-[color-mix(in_srgb,var(--b)_20%,white)]";

  return (
    <form onSubmit={submit} noValidate>
      {annualPriceUsd !== null ? (
        <div role="radiogroup" aria-label="Plan" className="grid grid-cols-2 gap-2.5">
          <PlanOption
            selected={!annual}
            onSelect={() => setCadence("month")}
            name="Monthly"
            price={monthlyPriceUsd}
            interval="/mo"
            detail="Cancel anytime"
          />
          <PlanOption
            selected={annual}
            onSelect={() => setCadence("year")}
            name="Annual"
            price={annualPriceUsd}
            interval="/yr"
            detail={`About $${Math.round(annualPriceUsd / 12)}/mo, billed yearly`}
            badge={`Save $${(monthlyPriceUsd * 12 - annualPriceUsd).toLocaleString("en-US")}`}
          />
        </div>
      ) : (
        <div className="flex items-baseline gap-1">
          <span className="font-heading text-2xl font-semibold">${monthlyPriceUsd}</span>
          <span className="text-sm text-slate-500">/month per location</span>
        </div>
      )}

      <div className="mt-4 grid gap-2.5 sm:grid-cols-2 [@media(max-height:720px)]:lg:mt-3">
        {error ? (
          <p
            role="alert"
            className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700 sm:col-span-2"
          >
            {error}
          </p>
        ) : null}
        {askName ? (
          <input
            type="text"
            required
            autoComplete="organization"
            placeholder="Clinic name"
            maxLength={120}
            value={draft.clinicName}
            onChange={(event) => update({ clinicName: event.target.value })}
            className={cn(field, "sm:order-1")}
            aria-label="Clinic name"
          />
        ) : null}
        <input
          ref={emailRef}
          type="email"
          required
          autoComplete="email"
          placeholder="Work email"
          value={email}
          onChange={(event) => setEmail(event.target.value)}
          className={cn(field, askName ? "sm:order-3" : "sm:col-span-2")}
          aria-label="Work email"
        />
        <input
          type="password"
          required
          autoComplete="new-password"
          placeholder="Password (8+ characters)"
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          className={cn(field, askName && "sm:order-4")}
          aria-label="Password"
        />
        <select
          required
          value={country}
          onChange={(event) =>
            setCountry(event.target.value as ClinicRegionCode | "OTHER" | "")
          }
          className={cn(field, !country && "text-slate-400", askName && "sm:order-2")}
          aria-label="Clinic country"
        >
          <option value="">Clinic country</option>
          {CLINIC_REGION_OPTIONS.map((option) => (
            <option key={option.code} value={option.code} className="text-slate-900">
              {option.label}
            </option>
          ))}
          <option value="OTHER" className="text-slate-900">
            Another country
          </option>
        </select>
        {country === "OTHER" ? (
          <UnlistedCountryNote className="rounded-lg sm:order-5 sm:col-span-2" />
        ) : null}
        {country && country !== "US" && country !== "OTHER" ? (
          <div
            role="note"
            className="flex gap-2 rounded-lg border border-amber-200 bg-amber-50 p-3 text-left text-xs leading-5 text-amber-950 sm:order-5 sm:col-span-2"
          >
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            <p>
              OpenVPM can format this workspace for your region, but the
              supported design-partner rollout is currently limited to US
              clinics. Explore with sample data only; do not move live clinic
              work yet.
            </p>
          </div>
        ) : null}
      </div>

      {/* What the trial costs, and when: today, then the first charge. */}
      <dl className="mt-4 space-y-2 rounded-xl bg-slate-50 px-4 py-3.5 text-sm [@media(max-height:720px)]:lg:mt-3 [@media(max-height:720px)]:lg:space-y-1 [@media(max-height:720px)]:lg:py-2.5">
        <div className="flex items-baseline justify-between gap-3">
          <dt className="flex min-w-0 flex-wrap items-baseline gap-x-2.5">
            <span
              className="h-2 w-2 shrink-0 -translate-y-px rounded-full"
              style={{ background: "var(--b)" }}
              aria-hidden="true"
            />
            <span className="font-semibold text-slate-900">Today</span>
            <span className="w-full pl-[18px] text-slate-500 sm:w-auto sm:pl-0">
              {mode === "preview"
                ? "Your clinic opens, no card"
                : mode === "noCard"
                  ? `${trialDays}-day free trial starts, no card`
                  : `${trialDays}-day free trial starts`}
            </span>
          </dt>
          <dd className="shrink-0 font-semibold tabular-nums text-slate-900">
            $0.00
          </dd>
        </div>
        <div className="flex items-baseline justify-between gap-3">
          <dt className="flex min-w-0 flex-wrap items-baseline gap-x-2.5">
            <span
              className="h-2 w-2 shrink-0 -translate-y-px rounded-full border-[1.5px] border-slate-300 bg-white"
              aria-hidden="true"
            />
            <span className="whitespace-nowrap font-medium text-slate-700">
              {mode === "preview" ? previewEnds : trialEnds}
            </span>
            <span className="w-full pl-[18px] text-slate-500 sm:w-auto sm:pl-0">
              {mode === "preview"
                ? `add a card for your ${trialDays}-day free trial`
                : mode === "noCard"
                  ? "add a card to keep going"
                  : "unless you cancel first"}
            </span>
          </dt>
          <dd className="shrink-0 tabular-nums text-slate-600">
            {mode === "preview" ? "$0.00" : then}
          </dd>
        </div>
      </dl>

      <button
        type="submit"
        disabled={register.isPending}
        className="mt-4 inline-flex h-[54px] w-full items-center justify-center gap-2 rounded-xl text-[17px] font-semibold text-white shadow-[0_10px_24px_-12px_var(--b)] transition-[background,opacity] duration-500 hover:opacity-95 disabled:opacity-60 [@media(max-height:720px)]:lg:mt-3 [@media(max-height:720px)]:lg:h-12"
        style={{ background: "var(--b)" }}
      >
        {register.isPending ? (
          <>
            <Loader2 className="h-4 w-4 animate-spin" />
            {mode === "card" ? "Opening secure checkout" : "Opening your clinic"}
          </>
        ) : (
          <>
            {mode === "preview" ? "Open my clinic" : "Start free trial"}
            <ArrowRight className="h-4 w-4" />
          </>
        )}
      </button>
      <p className="mt-3 flex items-center gap-1.5 text-[13px] text-slate-600">
        {mode === "card" ? (
          <>
            <Lock className="h-3.5 w-3.5 shrink-0" />
            Card details are collected securely by Stripe.
          </>
        ) : (
          <>
            <Check className="h-3.5 w-3.5 shrink-0" />
            {mode === "preview"
              ? `No card needed for ${previewDays} days.`
              : "No card needed to start."}
          </>
        )}
      </p>
      <p className="mt-2 text-[11px] leading-[17px] text-slate-400">
        {mode === "preview" ? (
          <>
            {previewTools ? (
              <>
                Your clinic opens for {previewDays} days without a card, with a
                starter allowance of the AI assistant, online forms, client
                email, and uploads. Texting and card payments start with your{" "}
                {trialDays}-day free trial. After the trial,{" "}
              </>
            ) : (
              <>
                Your clinic opens for {previewDays} days without a card. Email
                and texts to clients, the AI assistant, and card payments start
                with your {trialDays}-day free trial. After the trial,{" "}
              </>
            )}
            {then.replace("/", " USD/")} per active location, plus applicable
            taxes.{" "}
          </>
        ) : mode === "noCard" ? (
          <>
            Your {trialDays}-day trial starts without a card. To keep using
            OpenVPM after it, add a card in Settings → Plan &amp; Billing:{" "}
            {then.replace("/", " USD/")} per active location, plus applicable
            taxes.{" "}
          </>
        ) : (
          <>
            After your {trialDays}-day trial, {then.replace("/", " USD/")} per
            active location, plus applicable taxes. Usage overages are billed
            monthly.{" "}
            <a href="https://openvpm.com/pricing" className="underline" target="_blank" rel="noreferrer">
              View allowances and overage rates
            </a>. Billing starts automatically.
            Cancel in Settings → Plan &amp; Billing before the trial ends to
            avoid a subscription charge.{" "}
          </>
        )}
        By continuing you agree to the{" "}
        <Link href="/legal/terms" className="underline">
          Terms of Service
        </Link>{" "}
        and{" "}
        <Link href="/legal/privacy" className="underline">
          Privacy Policy
        </Link>
        .
      </p>
      <div className="mt-4 border-t border-slate-100 pt-3.5 [@media(max-height:720px)]:lg:mt-2 [@media(max-height:720px)]:lg:border-0 [@media(max-height:720px)]:lg:pt-0">
        {savedEmail ? (
          <p role="status" className="flex items-center gap-2 text-sm text-slate-600">
            <Check className="h-4 w-4 shrink-0" style={{ color: "var(--b)" }} />
            Saved. We&apos;ll email {savedEmail} a link to pick this up.
          </p>
        ) : saveOpen ? (
          <div>
            <p className="text-[13px] leading-5 text-slate-600">
              {saving === "error"
                ? "That didn't save. Check the address and try again."
                : BUILD_SAVE_DISCLOSURE_TEXT}
            </p>
            <button
              type="button"
              onClick={() => void saveForLater()}
              disabled={saving === "saving"}
              className="mt-2 inline-flex h-9 items-center gap-2 rounded-lg border border-slate-300 px-3.5 text-sm font-medium text-slate-800 hover:border-slate-400 disabled:opacity-60"
            >
              {saving === "saving" ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : null}
              Email me my link
            </button>
          </div>
        ) : (
          <button
            type="button"
            onClick={() => setSaveOpen(true)}
            className="text-sm font-medium text-slate-600 underline-offset-4 hover:text-slate-900 hover:underline"
          >
            Not ready yet? Email me a link to finish later
          </button>
        )}
      </div>
    </form>
  );
}
