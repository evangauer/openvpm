"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useSession } from "next-auth/react";
import {
  Bot,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  AlertTriangle,
  CreditCard,
  Wrench,
  Loader2,
  Sparkles,
} from "lucide-react";
import { trpc } from "@/lib/trpc";
import { cn } from "@/lib/utils";
import { AgentMarkdown } from "@/components/common/agent-markdown";
import { AgentObservations } from "@/components/common/agent-observations";
import {
  projectAgentObservations,
  type AgentObservation,
} from "@/lib/agent/observations";
import {
  EMPTY_AGENT_CONTEXT,
  AGENT_HISTORY_MESSAGE_MAX_LENGTH,
  type AgentConversationContext,
  type AgentEntity,
} from "@/lib/agent/context";
import {
  AGENT_CONVERSATION_CLEARED,
  AGENT_ABSOLUTE_MS,
  AGENT_IDLE_MS,
  clearAgentConversation,
  readAgentConversation,
  writeAgentConversation,
} from "@/lib/agent/conversation";
import { useUnsavedChangesGuard } from "@/lib/use-unsaved-changes-guard";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/common/empty-state";
import {
  emitGuideSignal,
  GUIDE_SIGNALS,
} from "@/components/tour/guide-signals";
import {
  AGENT_INSTRUCTION_MAX_LENGTH,
  isAgentInstructionValid,
} from "@/lib/agent/policy";

const SUGGESTIONS = [
  "Which patients are overdue for vaccinations?",
  "Summarize today's appointments.",
  "What's the carprofen dose for a 12 kg dog?",
  "Pull a clinical summary for the next patient checked in.",
];

type ToolCall = {
  name: string;
  input: unknown;
  result?: unknown;
  error?: string | null;
};
type ChatMessage = {
  id: number;
  role: "user" | "assistant";
  content: string;
  toolCalls?: ToolCall[];
  isError?: boolean;
  observations?: AgentObservation[];
};

function canRunAgentRole(role?: string | null): boolean {
  return role === "admin" || role === "veterinarian";
}

export default function AgentPage() {
  const router = useRouter();
  const { data: session, status } = useSession();

  if (status === "loading") {
    return (
      <div className="mx-auto max-w-3xl rounded-lg border border-border bg-card p-4 text-sm text-muted-foreground">
        <div className="flex items-center gap-2">
          <Loader2 className="h-4 w-4 animate-spin" />
          Checking agent access...
        </div>
      </div>
    );
  }

  if (!canRunAgentRole(session?.user?.role)) {
    return (
      <div className="mx-auto max-w-3xl">
        <EmptyState
          icon={Bot}
          title="Agent access is restricted"
          description="Only administrators and veterinarians can run the OpenVPM Agent."
          action={{
            label: "Back to dashboard",
            onClick: () => router.push("/"),
          }}
        />
      </div>
    );
  }

  return (
    <AgentRunner
      key={`${session?.user?.id}:${session?.user?.practiceId}:${session?.user?.sessionVersion}:${session?.user?.agentSessionId}`}
      isAdmin={session?.user?.role === "admin"}
    />
  );
}

function AgentRunner({ isAdmin }: { isAdmin: boolean }) {
  const router = useRouter();
  const { data: currentSession } = useSession();
  const currentUser = currentSession?.user;
  const expectedScope = currentUser?.agentSessionId
    ? `${currentUser.practiceId}:${currentUser.id}:${currentUser.sessionVersion ?? 0}:${currentUser.agentSessionId}`
    : null;
  const status = trpc.agent.status.useQuery();
  const run = trpc.agent.run.useMutation();
  const resume = trpc.agent.resume.useQuery(
    { sessionId: currentUser?.agentSessionId ?? null },
    {
      staleTime: 0,
      gcTime: 0,
      refetchOnMount: "always",
      refetchOnWindowFocus: true,
    },
  );
  const [conversationContext, setConversationContext] =
    useState<AgentConversationContext>(EMPTY_AGENT_CONTEXT);
  const [entities, setEntities] = useState<AgentEntity[]>([]);
  const [restored, setRestored] = useState(false);
  const [recoveryNotice, setRecoveryNotice] = useState("");
  const [storageAvailable, setStorageAvailable] = useState(true);
  const timestamps = useRef({
    createdAt: Date.now(),
    lastActivityAt: Date.now(),
  });
  const generation = useRef(0);
  const activeScope = useRef<string | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [instruction, setInstruction] = useState("");
  const [allowWrites, setAllowWrites] = useState(false);
  const idRef = useRef(0);
  const scrollRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const prefilled = useRef(false);

  function clearConversation(notice = "Conversation cleared.") {
    generation.current += 1;
    try {
      clearAgentConversation(window.sessionStorage);
    } catch {
      /* Storage unavailable. */
    }
    timestamps.current = { createdAt: Date.now(), lastActivityAt: Date.now() };
    setMessages([]);
    setInstruction("");
    setEntities([]);
    setConversationContext(EMPTY_AGENT_CONTEXT);
    setAllowWrites(false);
    setRecoveryNotice(notice);
  }
  function activity() {
    timestamps.current.lastActivityAt = Date.now();
  }

  useEffect(() => {
    const externalClear = () => {
      clearConversation(
        "Conversation cleared for sign out or an access change.",
      );
      activeScope.current = null;
      setRestored(false);
    };
    window.addEventListener(AGENT_CONVERSATION_CLEARED, externalClear);
    return () =>
      window.removeEventListener(AGENT_CONVERSATION_CLEARED, externalClear);
  }, []);

  useEffect(() => {
    if (!resume.data || resume.isFetching) return;
    const scope = resume.data.scope;
    if (scope !== expectedScope) {
      clearConversation(
        "Session changed. Verify access before restoring a conversation.",
      );
      setRestored(false);
      return;
    }
    if (restored && activeScope.current === scope) return;
    if (restored) clearConversation("Session changed. Conversation cleared.");
    activeScope.current = scope;
    try {
      const saved = readAgentConversation(window.sessionStorage, scope);
      if (saved) {
        timestamps.current = {
          createdAt: saved.createdAt,
          lastActivityAt: saved.lastActivityAt,
        };
        setMessages(saved.messages);
        setInstruction(saved.draft);
        // Historical replies remain visible; current patient choices must be refreshed from the server before any new write.
        setEntities([]);
        setConversationContext({ ...saved.context, selectedPatientId: null });
        idRef.current = Math.max(0, ...saved.messages.map((m) => m.id));
        setRecoveryNotice(
          saved.interrupted
            ? "An earlier run was interrupted. Check the chart before repeating any write; it may already have completed."
            : "Conversation restored for this login. Clinical facts in earlier replies may have changed; ask to refresh them.",
        );
      }
    } catch {
      setStorageAvailable(false);
    }
    setAllowWrites(false);
    setRestored(true);
  }, [resume.data, resume.isFetching, restored, expectedScope]);

  useEffect(() => {
    if (!resume.error) return;
    clearConversation(
      "Conversation cleared because access could not be verified.",
    );
    setRestored(false);
  }, [resume.error]);

  useEffect(() => {
    if (!restored || !activeScope.current) return;
    try {
      setStorageAvailable(
        writeAgentConversation(window.sessionStorage, {
          version: 1,
          scope: activeScope.current,
          ...timestamps.current,
          messages: messages
            .slice(-20)
            .map(({ id, role, content, isError, observations }) => ({
              id,
              role,
              content: content.slice(0, AGENT_HISTORY_MESSAGE_MAX_LENGTH),
              isError,
              observations,
            })),
          draft: instruction,
          context: conversationContext,
          entities,
          interrupted: run.isPending,
        }),
      );
    } catch {
      setStorageAvailable(false);
    }
  }, [
    messages,
    instruction,
    conversationContext,
    entities,
    restored,
    run.isPending,
  ]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      if (
        Date.now() - timestamps.current.lastActivityAt >= AGENT_IDLE_MS ||
        Date.now() - timestamps.current.createdAt >= AGENT_ABSOLUTE_MS
      ) {
        clearConversation(
          "Conversation expired and was cleared from this tab.",
        );
      }
    }, 15_000);
    return () => {
      window.clearInterval(timer);
      generation.current += 1;
    };
  }, []);
  useUnsavedChangesGuard(
    run.isPending ||
      ((!storageAvailable || !resume.data?.scope) &&
        (messages.length > 0 || instruction.length > 0)),
    run.isPending
      ? "An Agent run is still in progress. Leaving can lose its result. Check the chart before repeating a write."
      : "Conversation recovery is unavailable. Leave and discard this conversation?",
  );

  // One-shot ?ask= prefill (guides deep-link here with a ready question).
  // The param is stripped right away so a refresh will not re-fill.
  useEffect(() => {
    if (!restored || prefilled.current || typeof window === "undefined") return;
    prefilled.current = true;
    const ask = new URLSearchParams(window.location.search).get("ask");
    if (ask?.trim()) {
      activity();
      setInstruction(ask.trim().slice(0, AGENT_INSTRUCTION_MAX_LENGTH));
      router.replace("/agent");
      textareaRef.current?.focus();
    }
  }, [router, restored]);

  const statusMissing = !status.isLoading && !status.error && !status.data;
  const verifiedAgentStatus =
    status.error || statusMissing || !status.data ? null : status.data;
  const configured = verifiedAgentStatus
    ? verifiedAgentStatus.configured
    : false;
  const canUseAi = verifiedAgentStatus?.canUseAi ?? false;
  const needsBillingSetup = verifiedAgentStatus?.needsBillingSetup ?? false;
  const canRun = !status.isLoading && configured && canUseAi;
  const instructionInvalid =
    instruction.length > 0 && !isAgentInstructionValid(instruction);
  const submitDisabled =
    !canRun ||
    !isAgentInstructionValid(instruction) ||
    run.isPending ||
    !restored ||
    Boolean(resume.error);
  const hasConversation = messages.length > 0;
  const lastReplyId = [...messages]
    .reverse()
    .find((m) => m.role === "assistant" && !m.isError)?.id;

  // Signal the tour AFTER the reply is committed to the DOM so its next step
  // can spotlight the answer. Firing from onSuccess ran before render, and
  // the tour moved on from a reply that was not on screen yet.
  const signaledReplyId = useRef<number | null>(null);
  useEffect(() => {
    if (lastReplyId == null || signaledReplyId.current === lastReplyId) return;
    signaledReplyId.current = lastReplyId;
    emitGuideSignal(GUIDE_SIGNALS.agentRunSucceeded);
  }, [lastReplyId]);

  useEffect(() => {
    if (!canRun && allowWrites) {
      setAllowWrites(false);
    }
  }, [allowWrites, canRun]);

  // Auto-scroll to the newest message (or the typing indicator) as it arrives.
  useEffect(() => {
    scrollRef.current?.scrollTo({
      top: scrollRef.current.scrollHeight,
      behavior: "smooth",
    });
  }, [messages, run.isPending]);

  function nextId() {
    idRef.current += 1;
    return idRef.current;
  }

  function submit() {
    if (submitDisabled) return;
    activity();
    const runGeneration = generation.current;
    const text = instruction.trim();
    // Send a trailing window of the conversation for multi-turn context.
    const history = messages
      .filter((m) => !m.isError)
      .slice(-12)
      .filter((m) => m.content.trim())
      .map((m) => ({
        role: m.role,
        content: m.content.slice(0, AGENT_HISTORY_MESSAGE_MAX_LENGTH),
      }));
    const writes = allowWrites;
    setMessages((prev) => [
      ...prev,
      { id: nextId(), role: "user", content: text },
    ]);
    setInstruction("");
    if (textareaRef.current) textareaRef.current.style.height = "auto";
    run.mutate(
      {
        instruction: text,
        allowWrites: writes,
        conversationContext,
        history: history.length > 0 ? history : undefined,
      },
      {
        onSuccess: (data) => {
          if (generation.current !== runGeneration) return;
          activity();
          setConversationContext(data.context);
          setEntities(data.entities);
          setMessages((prev) => [
            ...prev,
            {
              id: nextId(),
              role: "assistant",
              content: data.text,
              toolCalls: data.toolCalls,
              observations: projectAgentObservations(data.toolCalls),
            },
          ]);
        },
        onError: (err) => {
          if (generation.current !== runGeneration) return;
          activity();
          setMessages((prev) => [
            ...prev,
            {
              id: nextId(),
              role: "assistant",
              content: err.message,
              isError: true,
            },
          ]);
        },
        onSettled: () => setAllowWrites(false),
      },
    );
  }

  function pickSuggestion(text: string) {
    activity();
    setInstruction(text);
    textareaRef.current?.focus();
  }

  const statusBanner = status.isLoading ? (
    <div className="mb-4 flex items-center gap-2 rounded-lg border border-border bg-muted/40 p-4 text-sm text-muted-foreground">
      <Loader2 className="h-4 w-4 animate-spin" />
      Checking agent configuration…
    </div>
  ) : status.error ? (
    <div className="mb-4 flex items-start gap-3 rounded-lg border border-destructive/30 bg-destructive/5 p-4 text-sm text-destructive">
      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
      <div>
        <p className="font-medium">Could not check agent status</p>
        <p className="mt-1">{status.error.message}</p>
        <Button
          variant="outline"
          size="sm"
          className="mt-3"
          onClick={() => void status.refetch()}
        >
          Retry
        </Button>
      </div>
    </div>
  ) : statusMissing ? (
    <div className="mb-4 flex items-start gap-3 rounded-lg border border-destructive/30 bg-destructive/5 p-4 text-sm text-destructive">
      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
      <div>
        <p className="font-medium">Agent status is unavailable</p>
        <p className="mt-1">
          We could not confirm the agent is ready. Retry before running.
        </p>
        <Button
          variant="outline"
          size="sm"
          className="mt-3"
          onClick={() => void status.refetch()}
        >
          Retry
        </Button>
      </div>
    </div>
  ) : needsBillingSetup ? (
    <div className="mb-4 flex items-start gap-3 rounded-lg border border-primary/20 bg-primary/5 p-4 text-sm">
      <CreditCard className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
      <div>
        <p className="font-medium">Add a card to try AI</p>
        <p className="mt-1 text-muted-foreground">
          {verifiedAgentStatus?.accessMessage}
        </p>
        {isAdmin ? (
          <Button
            size="sm"
            className="mt-3"
            onClick={() => router.push("/settings?tab=billing")}
          >
            Add a card
          </Button>
        ) : (
          <p className="mt-2 text-muted-foreground">
            Ask a practice administrator to add the card.
          </p>
        )}
      </div>
    </div>
  ) : !canUseAi ? (
    <div className="mb-4 flex items-start gap-3 rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-800">
      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
      <p>
        {verifiedAgentStatus?.accessMessage ??
          "OpenVPM AI is not available for this workspace."}
      </p>
    </div>
  ) : !configured ? (
    <div className="mb-4 flex items-start gap-3 rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-800">
      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
      {verifiedAgentStatus?.hosted ? (
        // Hosted clinics can't fix a platform key. Keep it human; ops sees
        // the missing config through /api/health checks.
        <p>
          The agent is not available right now. We are on it. Please check back
          soon.
        </p>
      ) : (
        <p>
          Configure Google Vertex AI with{" "}
          <code className="break-all font-mono">GOOGLE_VERTEX_PROJECT</code>,{" "}
          <code className="break-all font-mono">GOOGLE_VERTEX_LOCATION</code>,{" "}
          and service-account credentials for Gemini, or set{" "}
          <code className="break-all font-mono">ANTHROPIC_API_KEY</code> for an
          explicit Claude model.
        </p>
      )}
    </div>
  ) : null;

  return (
    <div className="mx-auto flex h-[calc(100vh-8rem)] max-w-3xl flex-col">
      {/* Header */}
      <div className="mb-4 flex items-center gap-3">
        <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-primary/10 text-primary">
          <Bot className="h-5 w-5" />
        </div>
        <div>
          <h1 className="font-heading text-2xl font-semibold">OpenVPM Agent</h1>
          <p className="text-sm text-muted-foreground">
            Ask about your clinic. It can look things up and, with your okay, do
            the work.
          </p>
        </div>
      </div>

      {statusBanner}
      <div className="mb-3 space-y-2 text-xs text-muted-foreground">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <details className="max-w-full">
            <summary className="min-h-11 cursor-pointer py-3">
              Conversation recovery
            </summary>
            <p>
              Recoverable in this tab for 30 minutes of inactivity (4 hours
              maximum). Cleared on sign out. This browser stores only the
              bounded conversation and displayed sources, not full chart
              results.
            </p>
          </details>
          <Button
            variant="outline"
            size="sm"
            className="min-h-11"
            onClick={() => {
              if (
                window.confirm(
                  run.isPending
                    ? "Clear this conversation? The in-progress run may still complete; check the chart before repeating it."
                    : "Clear this conversation and draft?",
                )
              )
                clearConversation();
            }}
          >
            Clear conversation
          </Button>
        </div>
        {recoveryNotice && <p role="status">{recoveryNotice}</p>}
        {!storageAvailable || (restored && !resume.data?.scope) ? (
          <p role="status">
            Recovery is unavailable for this login or browser. You will be
            warned before leaving.
          </p>
        ) : null}
        {resume.error ? (
          <p role="alert">
            Could not verify conversation access.{" "}
            <button
              className="underline min-h-11"
              onClick={() => void resume.refetch()}
            >
              Retry access check
            </button>
          </p>
        ) : null}
        {restored &&
        !resume.error &&
        entities.some((entity) => entity.kind === "patient") ? (
          <fieldset className="rounded-lg border p-2">
            <legend className="px-1 font-medium">Patient for this run</legend>
            <div className="flex max-h-40 flex-wrap gap-2 overflow-y-auto">
              {entities
                .filter((entity) => entity.kind === "patient")
                .map((entity) => (
                  <button
                    key={entity.id}
                    type="button"
                    aria-pressed={
                      conversationContext.selectedPatientId === entity.id
                    }
                    disabled={run.isPending}
                    className={cn(
                      "min-h-11 rounded-lg border px-3 py-2 text-left",
                      conversationContext.selectedPatientId === entity.id &&
                        "border-primary bg-primary/10 text-foreground",
                    )}
                    onClick={() => {
                      activity();
                      setAllowWrites(false);
                      setConversationContext((prev) => ({
                        ...prev,
                        selectedPatientId: entity.id,
                      }));
                    }}
                  >
                    <span className="block font-medium">
                      {entity.label} · {entity.species}
                    </span>
                    <span>{entity.ownerName}</span>
                  </button>
                ))}
              {conversationContext.selectedPatientId && (
                <button
                  className="min-h-11 underline"
                  disabled={run.isPending}
                  onClick={() => {
                    activity();
                    setAllowWrites(false);
                    setConversationContext((prev) => ({
                      ...prev,
                      selectedPatientId: null,
                    }));
                  }}
                >
                  Clear selection
                </button>
              )}
            </div>
          </fieldset>
        ) : null}
      </div>

      {/* Conversation */}
      <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto">
        {!restored || resume.error ? (
          <p className="p-4 text-sm text-muted-foreground">
            {resume.error
              ? "Conversation hidden until access is verified."
              : "Checking conversation access…"}
          </p>
        ) : !hasConversation ? (
          <div className="flex min-h-full flex-col items-center justify-center px-4 py-4 text-center">
            <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl bg-primary/10 text-primary">
              <Sparkles className="h-6 w-6" />
            </div>
            <h2 className="mt-4 font-heading text-xl font-semibold">
              What can I help you with?
            </h2>
            <p className="mt-1 max-w-md text-sm text-muted-foreground">
              AI is built into OpenVPM. Ask a question in plain words, or start
              with one of these.
            </p>
            <div className="mt-6 grid w-full max-w-xl gap-2 sm:grid-cols-2">
              {SUGGESTIONS.map((s) => (
                <button
                  key={s}
                  type="button"
                  onClick={() => pickSuggestion(s)}
                  disabled={!canRun}
                  className="rounded-xl border border-border bg-card p-3 text-left text-sm text-foreground transition-colors hover:border-primary/40 hover:bg-accent/40 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {s}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className="space-y-4 pb-2">
            {messages.map((m) =>
              m.id === lastReplyId ? (
                // The tour's reply beat spotlights the newest good answer.
                <div key={m.id} data-tour="agent-reply">
                  <MessageBubble message={m} />
                </div>
              ) : (
                <MessageBubble key={m.id} message={m} />
              ),
            )}
            {run.isPending ? <TypingIndicator /> : null}
          </div>
        )}
      </div>

      {/* Composer */}
      <div className="mt-3 shrink-0">
        <div
          data-tour="agent-input"
          className="rounded-2xl border border-border bg-card p-2 shadow-sm focus-within:border-primary/40"
        >
          <textarea
            ref={textareaRef}
            value={instruction}
            onChange={(e) => {
              activity();
              setInstruction(e.target.value);
              const el = e.target;
              el.style.height = "auto";
              el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                submit();
              }
            }}
            aria-label="Message the Agent"
            rows={1}
            maxLength={AGENT_INSTRUCTION_MAX_LENGTH}
            aria-invalid={instructionInvalid || undefined}
            disabled={!canRun || run.isPending}
            placeholder={
              canRun
                ? "Ask the agent anything…  (Enter to send, Shift+Enter for a new line)"
                : needsBillingSetup
                  ? "Add a card to try AI."
                  : "The agent is not available right now."
            }
            className="max-h-40 w-full resize-none bg-transparent px-3 py-2 text-sm outline-none placeholder:text-muted-foreground"
          />
          <div className="flex items-center justify-between gap-3 px-1">
            <label className="flex items-center gap-2 text-xs text-muted-foreground">
              <input
                type="checkbox"
                checked={allowWrites}
                onChange={(e) => setAllowWrites(e.target.checked)}
                disabled={
                  !canRun ||
                  run.isPending ||
                  !conversationContext.selectedPatientId ||
                  !restored ||
                  Boolean(resume.error)
                }
                className="h-4 w-3.5 rounded border-border"
              />
              Allow writes: appointments and patient vitals
            </label>
            <Button
              type="button"
              size="icon"
              onClick={submit}
              disabled={submitDisabled}
              aria-label="Send"
              className="h-11 w-11 shrink-0 rounded-full"
            >
              {run.isPending ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <ArrowUp className="h-4 w-4" />
              )}
            </Button>
          </div>
        </div>
        {!conversationContext.selectedPatientId ? (
          <p className="mt-2 text-xs text-muted-foreground">
            Ask to find a patient, then select the correct pet before enabling
            writes.
          </p>
        ) : null}
        {allowWrites ? (
          <div className="mt-2 flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <p>
              Write mode can create appointments or record patient vitals. It
              turns off automatically after this run.
            </p>
          </div>
        ) : null}
      </div>
    </div>
  );
}

function MessageBubble({ message }: { message: ChatMessage }) {
  const [traceOpen, setTraceOpen] = useState(false);
  const isUser = message.role === "user";

  return (
    <div className={cn("flex", isUser ? "justify-end" : "justify-start")}>
      <div
        className={cn(
          "max-w-[85%] rounded-2xl px-4 py-2.5 text-sm leading-relaxed",
          isUser
            ? "bg-primary text-primary-foreground"
            : message.isError
              ? "border border-destructive/30 bg-destructive/5 text-destructive"
              : "bg-muted text-foreground",
        )}
      >
        {isUser || message.isError ? (
          <div className="whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
            {message.content}
          </div>
        ) : (
          <AgentMarkdown text={message.content} />
        )}
        {message.observations?.map((observation, index) => (
          <AgentObservations key={index} result={observation} />
        ))}

        {message.toolCalls && message.toolCalls.length > 0 ? (
          <div className="mt-3 border-t border-border/60 pt-2">
            <button
              type="button"
              onClick={() => setTraceOpen((o) => !o)}
              className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground hover:text-foreground"
            >
              {traceOpen ? (
                <ChevronDown className="h-3.5 w-3.5" />
              ) : (
                <ChevronRight className="h-3.5 w-3.5" />
              )}
              <Wrench className="h-3.5 w-3.5" />
              {message.toolCalls.length} tool call
              {message.toolCalls.length === 1 ? "" : "s"}
            </button>
            {traceOpen ? (
              <ul className="mt-2 space-y-2">
                {message.toolCalls.map((call, i) => (
                  <li
                    key={i}
                    className={cn(
                      "rounded-md border p-2 font-mono text-xs",
                      call.error
                        ? "border-destructive/30 bg-destructive/5 text-destructive"
                        : "border-border bg-surface text-muted-foreground",
                    )}
                  >
                    <div className="font-semibold text-foreground">
                      {call.name}
                    </div>
                    <div className="mt-1 break-all">
                      {JSON.stringify(call.input)}
                    </div>
                    {call.error ? (
                      <div className="mt-1">⚠ {call.error}</div>
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}

function TypingIndicator() {
  return (
    <div className="flex justify-start">
      <div className="flex items-center gap-1.5 rounded-2xl bg-muted px-4 py-3">
        {[0, 1, 2].map((i) => (
          <span
            key={i}
            className="h-1.5 w-1.5 animate-pulse rounded-full bg-muted-foreground/60"
            style={{ animationDelay: `${i * 0.15}s` }}
          />
        ))}
      </div>
    </div>
  );
}
