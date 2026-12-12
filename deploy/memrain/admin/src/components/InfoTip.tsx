import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { GLOSSARY, METRIC_HELP } from "../lib/glossary.ts";
import type { MetricId } from "../lib/glossary.ts";
import { buildHash } from "../lib/route.ts";
import { fitSpan } from "../lib/chart.ts";

const POP_WIDTH = 300;
const GUTTER = 16;
const GAP = 8;
const HOVER_CLOSE_MS = 150;

type Props =
  | { id: MetricId }
  /**
   * A short label for the button's name ("About <label>") and the explanation itself.
   * `textId` names the explanation so a field can point its own aria-describedby at it.
   */
  | { label: string; children: ReactNode; textId?: string };

// A small "i" button that explains the thing next to it. The explanation shows
// as a tooltip on mouse hover or keyboard focus, and stays open after a click or
// tap until Escape (focus stays on the button), a click elsewhere, or a second
// click. The button is described by the text even while it is closed. Built from
// spans so it can sit in a heading, a table header or a label; the popover is
// fixed-positioned so a scrolling table never clips it, and it is kept on screen.
export function InfoTip(props: Props) {
  const help = "id" in props ? METRIC_HELP[props.id] : null;
  const label = help ? help.label : (props as { label: string }).label;
  const text = help ? help.text : (props as { children: ReactNode }).children;
  const term = help ? GLOSSARY.find((g) => g.id === help.term) : undefined;
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const pinned = useRef(false);
  // Set while Escape hands focus back to the button, so that focus doesn't reopen the tip.
  const refocus = useRef(false);
  const timer = useRef<number | undefined>(undefined);
  const popId = useId();
  const ownTextId = useId();
  const textId = ("textId" in props && props.textId) || ownTextId;
  const wrap = useRef<HTMLSpanElement>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const pop = useRef<HTMLSpanElement>(null);

  const show = () => {
    window.clearTimeout(timer.current);
    setOpen(true);
  };
  const close = () => {
    window.clearTimeout(timer.current);
    pinned.current = false;
    setOpen(false);
  };

  // Place the popover under the button (above it when there is no room below),
  // never wider than the screen and never past either edge.
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      if (!btn.current) return;
      const r = btn.current.getBoundingClientRect();
      const vw = document.documentElement.clientWidth;
      const vh = window.innerHeight;
      const width = Math.min(POP_WIDTH, vw - 2 * GUTTER);
      const height = pop.current?.offsetHeight ?? 0;
      const below = r.bottom + GAP;
      const above = r.top - GAP - height;
      // Below if it fits, else above if that fits, else as low as it can go (it scrolls inside when taller than the screen).
      const top = below + height <= vh - GAP ? below : above >= GAP ? above : Math.max(GAP, vh - GAP - height);
      setPos({ left: fitSpan(r.left - GAP, width, GUTTER, vw - GUTTER), top });
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!wrap.current?.contains(e.target as Node)) close();
    };
    // Escape closes an open tip wherever focus is, and only the tip: caught before a dialog's
    // own Escape handler, so the first Escape never also closes the dialog around it.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      const inside = wrap.current?.contains(document.activeElement) ?? false;
      close();
      if (inside) {
        refocus.current = true;
        btn.current?.focus();
        refocus.current = false;
      }
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [open]);

  useEffect(() => () => window.clearTimeout(timer.current), []);

  return (
    <span
      className="info"
      ref={wrap}
      onPointerEnter={(e) => {
        if (e.pointerType === "mouse") show();
      }}
      onPointerLeave={(e) => {
        // A tip that is pinned, or open because the button has keyboard focus, stays open.
        if (e.pointerType !== "mouse" || pinned.current || wrap.current?.contains(document.activeElement)) return;
        timer.current = window.setTimeout(() => setOpen(false), HOVER_CLOSE_MS);
      }}
      onBlur={(e) => {
        // Clicking the popover's text moves focus nowhere; a pinned tip stays open until a click outside.
        if (e.relatedTarget === null && pinned.current) return;
        if (!wrap.current?.contains(e.relatedTarget as Node | null)) close();
      }}
    >
      <button
        ref={btn}
        type="button"
        className="info-tip"
        aria-label={`About ${label}`}
        aria-describedby={textId}
        aria-expanded={open}
        aria-controls={popId}
        onFocus={(e) => {
          if (!refocus.current && e.currentTarget.matches(":focus-visible")) show();
        }}
        onClick={() => {
          if (open && pinned.current) close();
          else {
            pinned.current = true;
            show();
          }
        }}
      >
        i
      </button>
      <span
        id={popId}
        ref={pop}
        className="info-pop"
        style={pos ? { left: pos.left, top: pos.top } : undefined}
        hidden={!open}
      >
        <span id={textId} className="info-text">{text}</span>
        {term && (
          <a className="info-link" href={buildHash({ name: "glossary", param: term.id })} onClick={close}>
            See “{term.term}” in the glossary
          </a>
        )}
      </span>
    </span>
  );
}
