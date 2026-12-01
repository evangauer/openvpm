"use client";

import { useEffect, useRef, useState, type ComponentType } from "react";
import { AnimatePresence, motion } from "motion/react";
import {
  Check,
  CreditCard,
  FileText,
  Moon,
  RotateCcw,
  Sunrise,
  type LucideIcon,
} from "lucide-react";
import { cn } from "@/lib/utils";
import {
  BUILD_PRACTICE_PROFILES,
  BUILD_STORY_CHAPTERS,
  type BuildStoryChapter,
} from "@/lib/build/catalog";
import type { StoryWin } from "./mockups";
import {
  BookStage,
  bookWin,
  brandName,
  PaidStage,
  paidWin,
  RemindStage,
  remindWin,
  VisitStage,
  visitWin,
  type BuildState,
  type SceneProps,
} from "./scenes";

interface Chapter {
  /** When in the sample day this happens. */
  time: string;
  icon: LucideIcon;
  title: (draft: BuildState) => string;
  /** What the client gets, and what the clinic gets. */
  win: (draft: BuildState) => StoryWin;
  /** What a clinic should know before counting on this. */
  note?: string;
  Stage: ComponentType<SceneProps>;
  /** How long the chapter's picture takes to play, in ms. */
  playMs: number;
}

const sample = (draft: BuildState) =>
  BUILD_PRACTICE_PROFILES[draft.practiceType].sample;

export const STORY_CHAPTERS: Record<BuildStoryChapter, Chapter> = {
  book: {
    time: "Monday, 9:41 PM",
    icon: Moon,
    title: () => "A client books while you're off the clock.",
    win: bookWin,
    Stage: BookStage,
    playMs: 3200,
  },
  remind: {
    time: "Tuesday, 8:00 AM",
    icon: Sunrise,
    title: () => "Reminders go out on their own.",
    win: remindWin,
    note: "Texting needs separate activation after your first paid invoice and carrier approval.",
    Stage: RemindStage,
    playMs: 4900,
  },
  visit: {
    time: "Tuesday, 9:00 AM",
    icon: FileText,
    title: (draft) => `Scribe drafts the note while you examine ${sample(draft).pet}.`,
    win: visitWin,
    note: "Scribe requires clinic approval from OpenVPM and activation by a clinic admin.",
    Stage: VisitStage,
    playMs: 5200,
  },
  paid: {
    time: "Tuesday, 9:42 AM",
    icon: CreditCard,
    title: () => "Paid on the spot.",
    win: paidWin,
    note: "Payments go to your own Stripe account.",
    Stage: PaidStage,
    playMs: 2100,
  },
};

/** Time to take in a chapter's payoff before the next one starts. */
const HOLD_MS = 2600;

export interface StoryPlayback {
  index: number;
  chapter: BuildStoryChapter;
  /** Changes whenever a chapter starts or replays. */
  playId: number;
  /** The current chapter's picture has finished playing. */
  settled: boolean;
  /** The last chapter has played through. */
  finished: boolean;
  /** How long the current chapter stays up, in ms. */
  durationMs: number;
  select: (index: number) => void;
  replay: () => void;
}

/**
 * Plays the clinic day one chapter after another. Reduced motion shows each
 * chapter's end state and leaves moving on to the visitor.
 */
export function useStoryPlayback({
  still,
  onChapter,
}: {
  still: boolean;
  /** Called once each time a chapter comes up, for analytics. */
  onChapter: (chapter: BuildStoryChapter) => void;
}): StoryPlayback {
  const [index, setIndex] = useState(0);
  const [playId, setPlayId] = useState(0);
  const [settled, setSettled] = useState(still);
  const [finished, setFinished] = useState(false);
  const chapter = BUILD_STORY_CHAPTERS[index]!;
  const { playMs } = STORY_CHAPTERS[chapter];

  const report = useRef(onChapter);
  report.current = onChapter;
  useEffect(() => {
    report.current(chapter);
  }, [chapter]);

  useEffect(() => {
    setSettled(still);
    if (still) return;
    const settle = setTimeout(() => setSettled(true), playMs);
    const next = setTimeout(() => {
      if (index < BUILD_STORY_CHAPTERS.length - 1) {
        setIndex(index + 1);
        setPlayId((id) => id + 1);
      } else {
        setFinished(true);
      }
    }, playMs + HOLD_MS);
    return () => {
      clearTimeout(settle);
      clearTimeout(next);
    };
  }, [index, playId, playMs, still]);

  const start = (next: number) => {
    setFinished(false);
    setIndex(next);
    setPlayId((id) => id + 1);
  };

  return {
    index,
    chapter,
    playId,
    settled,
    finished,
    durationMs: playMs + HOLD_MS,
    select: start,
    replay: () => start(finished ? 0 : index),
  };
}

/** The story's text: every chapter in view, the playing one opened up. */
export function StoryChapters({
  draft,
  playback,
  still,
}: {
  draft: BuildState;
  playback: StoryPlayback;
  still: boolean;
}) {
  const current = useRef<HTMLLIElement>(null);
  // Side by side, the text column scrolls on its own; keep the playing
  // chapter in it. Stacked, the page scrolls and the picture stays put.
  useEffect(() => {
    if (!window.matchMedia("(min-width: 1024px)").matches) return;
    const timer = setTimeout(
      () => current.current?.scrollIntoView({ block: "nearest" }),
      320,
    );
    return () => clearTimeout(timer);
  }, [playback.index]);
  return (
    <div>
      <h1 className="text-sm font-semibold uppercase tracking-[0.08em] text-slate-500">
        A day at {brandName(draft)}
      </h1>
      <ol className="mt-3 space-y-1.5 lg:mt-4 [@media(max-height:720px)]:lg:mt-2 [@media(max-height:720px)]:lg:space-y-1">
        {BUILD_STORY_CHAPTERS.map((id, i) => {
          const chapter = STORY_CHAPTERS[id];
          const on = i === playback.index;
          const played = i < playback.index || (playback.finished && !on);
          const Icon = chapter.icon;
          const win = chapter.win(draft);
          const landed = playback.settled || still;
          return (
            <li
              key={id}
              ref={on ? current : undefined}
              className={cn(
                "rounded-2xl border transition-colors duration-300",
                on ? "border-slate-200 bg-slate-50" : "border-transparent",
              )}
            >
              <button
                type="button"
                onClick={() => playback.select(i)}
                aria-current={on ? "step" : undefined}
                className={cn(
                  "group flex w-full gap-3.5 rounded-2xl px-3.5 text-left",
                  on
                    ? "items-start pb-2 pt-3"
                    : "items-center py-2 [@media(max-height:720px)]:lg:py-1.5",
                )}
              >
                <span
                  className={cn(
                    "flex shrink-0 items-center justify-center rounded-xl transition-colors duration-300",
                    on ? "mt-0.5 h-9 w-9" : "mx-0.5 h-8 w-8",
                  )}
                  style={
                    on
                      ? { background: "var(--b)", color: "white" }
                      : played
                        ? {
                            background: "color-mix(in srgb, var(--b) 12%, white)",
                            color: "var(--b)",
                          }
                        : { background: "#f1f5f9", color: "#94a3b8" }
                  }
                  aria-hidden="true"
                >
                  {played ? (
                    <Check className="h-4 w-4" strokeWidth={3} />
                  ) : (
                    <Icon className="h-[18px] w-[18px]" />
                  )}
                </span>
                <span className="min-w-0 flex-1">
                  {on ? (
                    <span className="block text-xs font-medium text-slate-500">
                      {chapter.time}
                    </span>
                  ) : null}
                  <span
                    className={cn(
                      "block font-heading tracking-tight transition-colors",
                      on
                        ? "mt-0.5 text-[clamp(1.45rem,min(2.1vw,4.6vh),2.25rem)] font-semibold leading-[1.15] text-slate-900"
                        : "text-[clamp(1.05rem,1.2vw,1.25rem)] font-medium leading-snug text-slate-500 group-hover:text-slate-900",
                    )}
                  >
                    {chapter.title(draft)}
                  </span>
                </span>
              </button>
              <AnimatePresence initial={false}>
                {on ? (
                  <motion.div
                    key="detail"
                    initial={still ? false : { height: 0, opacity: 0 }}
                    animate={{ height: "auto", opacity: 1 }}
                    exit={still ? undefined : { height: 0, opacity: 0 }}
                    transition={{ duration: 0.28, ease: [0.22, 1, 0.36, 1] }}
                    className="overflow-hidden"
                  >
                    <div className="pb-3.5 pl-[64px] pr-4">
                      <ul className="space-y-1.5 [@media(max-height:720px)]:space-y-1">
                        {[
                          { who: win.clientLabel, text: win.client },
                          { who: "For you", text: win.you },
                        ].map((line) => (
                          <li
                            key={line.who}
                            className="flex gap-2.5 text-[15px] leading-6 text-slate-600 2xl:text-base [@media(max-height:720px)]:lg:text-sm [@media(max-height:720px)]:lg:leading-[22px]"
                          >
                            <Check
                              className="mt-1 h-4 w-4 shrink-0 transition-colors duration-500"
                              strokeWidth={3}
                              style={{ color: landed ? "var(--b)" : "#cbd5e1" }}
                              aria-hidden="true"
                            />
                            <span>
                              <span className="font-medium text-slate-900">
                                {line.who}:
                              </span>{" "}
                              {line.text}
                            </span>
                          </li>
                        ))}
                      </ul>
                      {chapter.note ? (
                        <p className="mt-2 text-[13px] leading-5 text-slate-500">
                          {chapter.note}
                        </p>
                      ) : null}
                      {!still ? (
                        <div className="mt-3 flex items-center gap-3">
                          <span
                            className="block h-1 flex-1 overflow-hidden rounded-full bg-slate-200"
                            aria-hidden="true"
                          >
                            <motion.span
                              key={playback.playId}
                              className="block h-full origin-left rounded-full"
                              style={{ background: "var(--b)" }}
                              initial={{ scaleX: playback.finished ? 1 : 0 }}
                              animate={{ scaleX: 1 }}
                              transition={{
                                duration: playback.durationMs / 1000,
                                ease: "linear",
                              }}
                            />
                          </span>
                          <button
                            type="button"
                            onClick={playback.replay}
                            className="inline-flex shrink-0 items-center gap-1.5 text-[13px] font-medium text-slate-500 hover:text-slate-800"
                          >
                            <RotateCcw className="h-3.5 w-3.5" />
                            {playback.finished ? "Play the day again" : "Replay"}
                          </button>
                        </div>
                      ) : null}
                    </div>
                  </motion.div>
                ) : null}
              </AnimatePresence>
            </li>
          );
        })}
      </ol>
    </div>
  );
}

/** The story's picture: the playing chapter, in the clinic's own brand. */
export function StoryPicture({
  playback,
  ...props
}: Omit<SceneProps, "playId"> & { playback: StoryPlayback }) {
  const { Stage } = STORY_CHAPTERS[playback.chapter];
  return (
    <AnimatePresence mode="wait" initial={false}>
      <motion.div
        key={playback.chapter}
        initial={props.still ? false : { opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={props.still ? undefined : { opacity: 0 }}
        transition={{ duration: 0.18 }}
        className="w-full"
      >
        <Stage {...props} playId={playback.playId} />
      </motion.div>
    </AnimatePresence>
  );
}
