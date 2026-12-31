import React, { useEffect, useId, useRef } from "react";

const FIELD = "input:not([disabled]), select:not([disabled]), textarea:not([disabled]), button:not([disabled])";
/** What the keyboard can reach in `box`: `:disabled` also covers a control its fieldset turned off. */
const reachable = (box: HTMLElement, what: string) =>
  [...box.querySelectorAll<HTMLElement>(what)].filter((el) => !el.matches(":disabled") && el.checkVisibility({ visibilityProperty: true }));

// A modal dialog: labelled by its title, closed by Escape or the backdrop,
// focus moved inside on open, kept inside while open and handed back to the
// opener on close. `keepOpen` is for a dialog that shows a secret once: only
// its own button closes it, so a stray tap or key loses nothing.
export function Dialog({ title, onClose, children, wide = false, keepOpen = false }: {
  title: string;
  onClose: () => void;
  children: React.ReactNode;
  wide?: boolean;
  keepOpen?: boolean;
}) {
  const titleId = useId();
  const box = useRef<HTMLDivElement>(null);
  const close = useRef<(() => void) | null>(onClose);
  close.current = keepOpen ? null : onClose;

  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    // An (i) button is help, not the first thing to act on, so it never takes the opening focus.
    const first = reachable(box.current!, FIELD).find((el) => !el.matches(".info-tip"));
    (first ?? box.current)?.focus();
    const onKey = (e: KeyboardEvent) => {
      // A question asked from this dialog opens above it: only the top one answers the keyboard.
      if ([...document.querySelectorAll(".modal")].at(-1) !== box.current) return;
      if (e.key === "Escape") {
        e.stopPropagation();
        close.current?.();
      } else if (e.key === "Tab") {
        const all = reachable(box.current!, `a[href], summary, ${FIELD}`);
        const edge = e.shiftKey ? all[0] : all.at(-1);
        const inside = box.current!.contains(document.activeElement);
        if (all.length > 0 && (!inside || document.activeElement === edge || document.activeElement === box.current && e.shiftKey)) {
          e.preventDefault();
          (e.shiftKey ? all.at(-1) : all[0])!.focus();
        }
      }
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      opener?.focus();
    };
  }, []);

  return (
    <div className="modal-overlay" onClick={(e) => { if (e.target === e.currentTarget) close.current?.(); }}>
      <div
        ref={box}
        className={`modal${wide ? " modal-wide" : ""}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
      >
        <h2 id={titleId} className="modal-title">{title}</h2>
        {children}
      </div>
    </div>
  );
}
