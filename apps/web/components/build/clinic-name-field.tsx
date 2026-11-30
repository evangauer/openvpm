"use client";

import {
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
} from "react";
import { MapPin } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  CLINIC_LOOKUP_MAX_QUERY,
  CLINIC_LOOKUP_MIN_QUERY,
  type ClinicSuggestion,
} from "@/lib/build/clinic-lookup";

const LOOKUP_DELAY_MS = 220;

function newSession(): string | undefined {
  try {
    return crypto.randomUUID();
  } catch {
    return undefined;
  }
}

/**
 * The clinic's name. With lookup on, typing offers matching businesses so a
 * clinic can pick itself; typing a name by hand always works too.
 */
export function ClinicNameField({
  id,
  inputRef,
  value,
  onChange,
  lookup,
  className,
}: {
  id: string;
  inputRef?: RefObject<HTMLInputElement | null>;
  value: string;
  onChange: (name: string) => void;
  /** Whether business suggestions are available on this deployment. */
  lookup: boolean;
  className?: string;
}) {
  const listId = useId();
  const [suggestions, setSuggestions] = useState<ClinicSuggestion[]>([]);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  // One token per stretch of typing, renewed once a business is picked.
  const session = useRef<string | undefined>(undefined);
  // The name last picked or dismissed; it needs no further suggestions.
  const settled = useRef<string | null>(null);
  const typed = useRef(false);

  useEffect(() => {
    const query = value.trim();
    if (
      !lookup ||
      !typed.current ||
      query.length < CLINIC_LOOKUP_MIN_QUERY ||
      query.length > CLINIC_LOOKUP_MAX_QUERY ||
      settled.current === value
    ) {
      setSuggestions([]);
      setOpen(false);
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => {
      session.current ??= newSession();
      const params = new URLSearchParams({ q: query });
      if (session.current) params.set("session", session.current);
      fetch(`/api/growth/clinic-lookup?${params}`, { signal: controller.signal })
        .then((response) => (response.ok ? response.json() : null))
        .then((body: { suggestions?: ClinicSuggestion[] } | null) => {
          const found = body?.suggestions ?? [];
          setSuggestions(found);
          setActive(-1);
          setOpen(found.length > 0);
        })
        .catch(() => {
          // No suggestions; the name can still be typed.
        });
    }, LOOKUP_DELAY_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [value, lookup]);

  const pick = (suggestion: ClinicSuggestion) => {
    settled.current = suggestion.name;
    session.current = undefined;
    setOpen(false);
    setSuggestions([]);
    onChange(suggestion.name);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (!open || suggestions.length === 0) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      // -1 is the field itself: the name exactly as typed.
      setActive(
        (current) =>
          ((current + 1 + step + suggestions.length + 1) %
            (suggestions.length + 1)) -
          1,
      );
    } else if (event.key === "Enter" && active >= 0) {
      // Enter on a highlighted business picks it; otherwise it continues.
      event.preventDefault();
      pick(suggestions[active]!);
    } else if (event.key === "Escape") {
      event.preventDefault();
      settled.current = value;
      setOpen(false);
    }
  };

  return (
    <div className="relative">
      <input
        ref={inputRef}
        id={id}
        value={value}
        onChange={(event) => {
          typed.current = true;
          onChange(event.target.value);
        }}
        onKeyDown={onKeyDown}
        onFocus={() => setOpen(suggestions.length > 0)}
        // Let a click on a suggestion land before the list closes.
        onBlur={() => setTimeout(() => setOpen(false), 120)}
        maxLength={120}
        placeholder="Neighborhood Veterinary"
        autoComplete={lookup ? "off" : "organization"}
        enterKeyHint="next"
        role={lookup ? "combobox" : undefined}
        aria-expanded={lookup ? open : undefined}
        aria-controls={lookup ? listId : undefined}
        aria-autocomplete={lookup ? "list" : undefined}
        aria-activedescendant={
          open && active >= 0 ? `${listId}-${active}` : undefined
        }
        className={className}
      />
      {open ? (
        <div className="absolute inset-x-0 top-full z-30 mt-1.5 overflow-hidden rounded-xl border border-slate-200 bg-white shadow-[0_16px_40px_-12px_rgba(15,23,42,0.28)]">
          <ul id={listId} role="listbox" aria-label="Matching businesses">
            {suggestions.map((suggestion, i) => (
              <li
                key={suggestion.id}
                id={`${listId}-${i}`}
                role="option"
                aria-selected={i === active}
                // Keep focus in the field so the list doesn't close first.
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => pick(suggestion)}
                onMouseEnter={() => setActive(i)}
                className={cn(
                  "flex cursor-pointer items-center gap-3 px-3.5 py-2.5",
                  i === active && "bg-slate-50",
                )}
              >
                <span
                  className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg"
                  style={{
                    background: "color-mix(in srgb, var(--b) 10%, white)",
                    color: "var(--b)",
                  }}
                  aria-hidden="true"
                >
                  <MapPin className="h-4 w-4" />
                </span>
                <span className="min-w-0">
                  <span className="block truncate text-[15px] font-medium text-slate-900">
                    {suggestion.name}
                  </span>
                  {suggestion.detail ? (
                    <span className="block truncate text-[13px] text-slate-500">
                      {suggestion.detail}
                    </span>
                  ) : null}
                </span>
              </li>
            ))}
          </ul>
          <p className="flex items-center justify-between gap-3 border-t border-slate-100 px-3.5 py-2 text-xs text-slate-500">
            <span>Pick yours, or keep typing.</span>
            {/* Google's required attribution for Places suggestions. */}
            <span
              translate="no"
              className="shrink-0 whitespace-nowrap"
              style={{
                fontFamily: "Roboto, Arial, sans-serif",
                fontWeight: 400,
                fontSize: 12,
                letterSpacing: "normal",
                color: "#5e5e5e",
              }}
            >
              Google Maps
            </span>
          </p>
        </div>
      ) : null}
    </div>
  );
}
