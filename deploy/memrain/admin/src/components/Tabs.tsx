import { useId, useRef, type ReactNode } from "react";
import { nextTab } from "../lib/tabs.ts";

/**
 * A row of tabs and the selected tab's panel. Only the selected panel is
 * rendered, so a tab's data loads when it is opened; only the selected tab
 * points at it with aria-controls. Arrow keys, Home and End
 * move between tabs, as the WAI-ARIA tabs pattern expects.
 */
export function Tabs({ label, titles, selected, onSelect, page = false, children }: {
  label: string;
  titles: readonly string[];
  selected: number;
  onSelect: (i: number) => void;
  /** The tabs split a whole page: they stand above its title, where the links between pages stand, and on a phone are one picker like them. */
  page?: boolean;
  children: ReactNode;
}) {
  const base = useId();
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const onKeyDown = (e: React.KeyboardEvent) => {
    const n = nextTab(e.key, selected, titles.length);
    if (n === null) return;
    e.preventDefault();
    onSelect(n);
    refs.current[n]?.focus();
  };
  return (
    <>
      <div className={`tabs${page ? " tabs-page" : ""}`} role="tablist" aria-label={label} onKeyDown={onKeyDown}>
        {titles.map((t, i) => (
          <button
            key={t}
            ref={(el) => { refs.current[i] = el; }}
            type="button"
            role="tab"
            id={`${base}-tab-${i}`}
            className={`tab${i === selected ? " active" : ""}`}
            aria-selected={i === selected}
            aria-controls={i === selected ? `${base}-panel` : undefined}
            tabIndex={i === selected ? 0 : -1}
            onClick={() => onSelect(i)}
          >
            {t}
          </button>
        ))}
      </div>
      {page && (
        <div className="section-picker">
          <label htmlFor={`${base}-pick`}>Section</label>
          <select id={`${base}-pick`} value={selected} onChange={(e) => onSelect(Number(e.target.value))}>
            {titles.map((t, i) => <option key={t} value={i}>{t}</option>)}
          </select>
        </div>
      )}
      <div role="tabpanel" id={`${base}-panel`} aria-labelledby={`${base}-tab-${selected}`} className={page ? undefined : "tab-panel"}>
        {children}
      </div>
    </>
  );
}
