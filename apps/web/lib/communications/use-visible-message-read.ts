"use client";

import { useEffect, useRef, useState, type RefObject } from "react";

/** Acknowledges only unread rows intersecting the visible viewport, including
 * clipping by their scroll container. Retries transient failures without
 * requiring a scroll or a changed polling response. No message text is stored. */
export function useVisibleMessageRead({ rootRef, scope, unreadIds, enabled = true, onVisible }: {
  rootRef: RefObject<HTMLDivElement | null>;
  scope: string | null;
  unreadIds: string[];
  enabled?: boolean;
  onVisible: (ids: string[]) => Promise<unknown>;
}) {
  const callback = useRef(onVisible);
  callback.current = onVisible;
  const [retry, setRetry] = useState(0);
  const [readError, setReadError] = useState(false);
  const idsKey = unreadIds.join(",");
  useEffect(() => {
    setReadError(false);
    const root = rootRef.current;
    if (!root || !enabled || !scope || !idsKey) return;
    const unread = new Set(idsKey.split(","));
    const visible = new Set<string>(), acknowledged = new Set<string>();
    const attempts = new Map<string, number>();
    const send = callback.current;
    let disposed = false, pending = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function flush() {
      if (disposed || pending || document.visibilityState !== "visible") return;
      const ids = [...visible].filter(id => !acknowledged.has(id) && (attempts.get(id) ?? 0) < 4).slice(0, 100);
      if (!ids.length) return;
      pending = true;
      try {
        await send(ids);
        if (disposed) return;
        ids.forEach(id => acknowledged.add(id));
        setReadError(false);
      } catch {
        if (disposed) return;
        ids.forEach(id => attempts.set(id, (attempts.get(id) ?? 0) + 1));
        setReadError(true);
      } finally {
        pending = false;
        if (!disposed) {
          clearTimeout(timer);
          const retries = Math.max(0, ...ids.map(id => attempts.get(id) ?? 0));
          timer = setTimeout(() => void flush(), retries ? 1000 * 2 ** retries : 0);
        }
      }
    }
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        const id = (entry.target as HTMLElement).dataset.messageId!;
        if (entry.isIntersecting && entry.intersectionRect.height > 0 && entry.intersectionRect.width > 0) visible.add(id);
        else visible.delete(id);
      }
      void flush();
    // A valid multiline message can be much taller than the viewport. Requiring
    // a percentage of its full height would make it impossible to acknowledge.
    }, { root: null, threshold: [0, 0.000001] });
    const observe = () => {
      observer.disconnect(); visible.clear();
      if (document.visibilityState === "visible") {
        root.querySelectorAll<HTMLElement>("[data-message-id]").forEach(element => {
          if (unread.has(element.dataset.messageId!)) observer.observe(element);
        });
      }
    };
    observe();
    document.addEventListener("visibilitychange", observe);
    return () => { disposed = true; clearTimeout(timer); observer.disconnect(); document.removeEventListener("visibilitychange", observe); };
  }, [rootRef, scope, idsKey, enabled, retry]);
  return { readError, retryRead: () => setRetry(value => value + 1) };
}
