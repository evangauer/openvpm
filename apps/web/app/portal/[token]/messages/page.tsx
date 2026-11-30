"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { AlertCircle, ArrowLeft, MessageSquare, Send } from "lucide-react";
import { toast } from "sonner";
import { trpc } from "@/lib/trpc";
import { EmptyState } from "@/components/common/empty-state";
import { formatPortalDateTime } from "@/lib/portal/date";
import { useUnsavedChangesGuard } from "@/lib/use-unsaved-changes-guard";
import { COMMUNICATION_CONTENT_MAX_LENGTH } from "@/lib/communications/policy";

export default function PortalMessagesPage() {
  const [content, setContent] = useState("");
  useUnsavedChangesGuard(content.length > 0, "Discard your unsent message and leave this conversation?");
  const utils = trpc.useUtils();

  const { data, isLoading, error } = trpc.portal.getMessages.useQuery(
    {},
    { refetchInterval: 30000 }
  );
  const sendMessage = trpc.portal.createMessage.useMutation({
    onSuccess: () => {
      setContent("");
      toast.success("Message sent");
      utils.portal.getMessages.invalidate({});
    },
    onError: (err) => {
      toast.error(err.message);
    },
  });
  const markMessagesRead = trpc.portal.markMessagesRead.useMutation({
    onSuccess: () => {
      utils.portal.getMessages.invalidate({});
    },
  });

  const messages = useMemo(() => {
    return [...(data?.items ?? [])].reverse();
  }, [data?.items]);
  const conversationRef = useRef<HTMLDivElement>(null);
  const initiallyScrolled = useRef(false);
  const acknowledged = useRef(new Set<string>());
  const [readRetry, setReadRetry] = useState(0);
  const readAttempts = useRef(0);
  const trimmedContent = content.trim();
  const canSend =
    trimmedContent.length > 0 &&
    trimmedContent.length <= COMMUNICATION_CONTENT_MAX_LENGTH &&
    !sendMessage.isPending;

  useEffect(() => {
    const root = conversationRef.current;
    if (!root || messages.length === 0) return;
    if (!initiallyScrolled.current) {
      const firstUnread = root.querySelector<HTMLElement>('[data-unread="true"]');
      if (firstUnread) root.scrollTop = firstUnread.offsetTop;
      else root.scrollTop = root.scrollHeight;
      initiallyScrolled.current = true;
    }
    // A fetched message is not necessarily visible in the conversation.
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    const observer = new IntersectionObserver((entries) => {
      if (document.visibilityState !== "visible") return;
      const messageIds = entries.filter((entry) => entry.isIntersecting)
        .map((entry) => (entry.target as HTMLElement).dataset.messageId!)
        .filter((id) => !acknowledged.current.has(id));
      if (messageIds.length === 0) return;
      messageIds.forEach((id) => acknowledged.current.add(id));
      markMessagesRead.mutate({ messageIds }, {
        onSuccess: () => { readAttempts.current = 0; },
        onError: () => {
          messageIds.forEach((id) => acknowledged.current.delete(id));
          if (readAttempts.current < 3) {
            readAttempts.current += 1;
            retryTimer = setTimeout(() => setReadRetry((value) => value + 1), 1000 * 2 ** readAttempts.current);
          }
        },
      });
    }, { root: null, threshold: 0.1 });
    const observe = () => {
      observer.disconnect();
      if (document.visibilityState === "visible") {
        root.querySelectorAll('[data-unread="true"]').forEach((el) => observer.observe(el));
      }
    };
    observe();
    document.addEventListener("visibilitychange", observe);
    return () => { clearTimeout(retryTimer); observer.disconnect(); document.removeEventListener("visibilitychange", observe); };
  }, [messages, markMessagesRead.mutate, readRetry]);

  function handleSend() {
    if (!canSend) return;
    sendMessage.mutate({
      content: trimmedContent,
    });
  }

  if (isLoading) {
    return (
      <div className="flex items-center justify-center py-20">
        <div className="h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent" />
      </div>
    );
  }

  if (error || !data) {
    return (
      <div className="max-w-xl">
        <EmptyState
          className="py-12"
          icon={AlertCircle}
          title="Unable to load messages"
          description="Please refresh this page or contact your clinic if the portal link has expired."
        />
      </div>
    );
  }

  return (
    <div>
      <Link
        href="/portal"
        className="mb-6 inline-flex items-center gap-1 text-sm text-primary hover:text-primary/80"
      >
        <ArrowLeft className="h-4 w-4" aria-hidden="true" />
        Back to portal
      </Link>

      <div className="mb-8">
        <h1 className="text-2xl font-bold text-gray-900">Messages</h1>
        <p className="mt-1 text-gray-500">
          Send questions and follow-ups directly to your clinic.
        </p>
      </div>

      <div className="rounded-xl border border-gray-200 bg-white">
        <div className="flex justify-end border-b p-2"><button type="button" className="min-h-11 px-3 text-sm text-primary" onClick={() => {
          const root = conversationRef.current; if (root) root.scrollTop = root.scrollHeight;
        }}>Latest messages</button></div>
        <div ref={conversationRef} className="relative max-h-[50dvh] min-h-[220px] space-y-4 overflow-y-auto p-4">
          {messages.length === 0 ? (
            <EmptyState
              className="border-0 py-10"
              icon={MessageSquare}
              title="No portal messages yet"
              description="Messages from your clinic and your replies will appear here."
            />
          ) : (
            messages.map((message) => {
              const isClientMessage = message.direction === "inbound";
              return (
                <div
                  key={message.id}
                  data-message-id={message.id}
                  data-unread={!isClientMessage && !message.readAt && message.status !== "read"}
                  className={`flex ${isClientMessage ? "justify-end" : "justify-start"}`}
                >
                  <div
                    className={`max-w-[82%] rounded-xl px-4 py-3 text-sm ${
                      isClientMessage
                        ? "bg-primary text-primary-foreground"
                        : "border border-gray-200 bg-gray-50 text-gray-900"
                    }`}
                  >
                    {message.subject && !isClientMessage ? (
                      <p className="mb-1 text-xs font-semibold uppercase tracking-wide text-gray-500">
                        {message.subject}
                      </p>
                    ) : null}
                    <p className="whitespace-pre-wrap leading-relaxed">
                      {message.content}
                    </p>
                    <p
                      className={`mt-2 text-xs ${
                        isClientMessage
                          ? "text-primary-foreground/80"
                          : "text-gray-500"
                      }`}
                    >
                      {isClientMessage ? "You" : "Clinic"} -{" "}
                      {formatPortalDateTime(
                        message.createdAt,
                        undefined,
                        data.timezone
                      )}
                    </p>
                  </div>
                </div>
              );
            })
          )}
        </div>

        <div className="border-t border-gray-200 p-4">
          <label className="sr-only" htmlFor="portal-message-content">
            Message
          </label>
          <textarea
            id="portal-message-content"
            value={content}
            onChange={(event) => setContent(event.target.value)}
            maxLength={COMMUNICATION_CONTENT_MAX_LENGTH}
            rows={3}
            placeholder="Type your message..."
            className="w-full resize-none rounded-lg border border-gray-300 px-3 py-2 text-sm outline-none transition-colors placeholder:text-gray-400 focus:border-primary focus:ring-2 focus:ring-primary/20"
          />
          <div className="mt-3 flex items-center justify-between gap-3">
            <p className="text-xs text-gray-500">
              {trimmedContent.length}/{COMMUNICATION_CONTENT_MAX_LENGTH}
            </p>
            <button
              type="button"
              onClick={handleSend}
              disabled={!canSend}
              className="inline-flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground transition-colors hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Send className="h-4 w-4" aria-hidden="true" />
              {sendMessage.isPending ? "Sending..." : "Send"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
