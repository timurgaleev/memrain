import { useId, type ReactNode } from "react";
import type { NavItem, NavTab } from "../lib/nav.ts";
import { buildHash } from "../lib/route.ts";

const hrefOf = (t: NavTab) => buildHash({ name: t.name, param: null });

/** The pages of one sidebar item: links above the page title, under their headings; on a phone one picker. */
export function PageTabs({ item, open, count }: { item: NavItem; open: NavTab; count: (t: NavTab) => ReactNode }) {
  const id = useId();
  const groups = [...new Set(item.tabs.map((t) => t.group ?? ""))].map((g) => [g, item.tabs.filter((t) => (t.group ?? "") === g)] as const);
  const option = (t: NavTab) => <option key={t.name} value={hrefOf(t)}>{t.label}</option>;
  return (
    <>
      <nav className={`subnav subnav-wide${groups.length > 1 ? " subnav-groups" : ""}`} aria-label={item.label}>
        {groups.map(([group, tabs]) => {
          const links = tabs.map((t) => (
            <a key={t.name} href={hrefOf(t)} className={`subnav-item${t === open ? " active" : ""}`} aria-current={t === open ? "page" : undefined}>
              <span className="nav-label">{t.label}</span>
              {count(t)}
            </a>
          ));
          return group === "" ? links : (
            <div key={group} className="subnav-group" role="group" aria-label={group}>
              <span className="subnav-title" aria-hidden="true">{group}</span>
              <div className="subnav-links">{links}</div>
            </div>
          );
        })}
      </nav>
      <div className="section-picker">
        <label htmlFor={id}>Section</label>
        <select id={id} value={hrefOf(open)} onChange={(e) => { window.location.hash = e.target.value; }}>
          {groups.map(([group, tabs]) => group === "" ? tabs.map(option) : <optgroup key={group} label={group}>{tabs.map(option)}</optgroup>)}
        </select>
      </div>
    </>
  );
}
