import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";

export function BrandMark() {
  // Rendered twice (top bar + sidebar); a shared mask id breaks when the top bar copy is display:none.
  const maskId = useId();
  return (
    <svg viewBox="0 0 64 64" width="22" height="22" aria-hidden="true" fill="none" strokeWidth="6" strokeLinecap="round" strokeLinejoin="round">
      <mask id={maskId} maskUnits="userSpaceOnUse">
        <rect width="64" height="64" fill="white" />
        <path d="M27.76 36.92 42.34 22.34" stroke="black" strokeWidth="10" />
      </mask>
      <path mask={`url(#${maskId})`} className="brand-arc" d="M8 50V28a8 8 0 0 1 13.66-5.66l14.58 14.58" />
      <path className="brand-loop" d="M36.24 36.92a6 6 0 1 1-8.48 0l14.58-14.58A8 8 0 0 1 56 28v22" />
    </svg>
  );
}

const Icon = ({ d }: { d: string }) => (
  <svg viewBox="0 0 20 20" width="20" height="20" aria-hidden="true" className="icon"><path d={d} /></svg>
);

export function SearchIcon() {
  return (
    <svg viewBox="0 0 20 20" width="20" height="20" aria-hidden="true" className="icon">
      <circle cx="8.5" cy="8.5" r="5" />
      <path d="M12.3 12.3 17 17" />
    </svg>
  );
}

/**
 * The frame of the panel: a sidebar on a wide screen, and on a phone a top bar whose menu
 * button opens the same sidebar as a drawer. The drawer takes the focus while it is open and gives it back to the
 * menu button when it closes: by its Close button, Escape, a tap outside, or a page chosen in it.
 */
export function AppShell({ home, nav, foot, topbarAction, sidebarAction, children }: {
  /** Where the name in the top bar leads. */
  home: string;
  nav: ReactNode;
  foot: ReactNode;
  topbarAction?: ReactNode;
  sidebarAction?: ReactNode;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const menu = useRef<HTMLButtonElement>(null);
  const sidebar = useRef<HTMLElement>(null);
  const wasOpen = useRef(false);
  const close = useCallback(() => setOpen(false), []);

  useEffect(() => {
    if (!open) {
      if (wasOpen.current) menu.current?.focus();
      wasOpen.current = false;
      return;
    }
    wasOpen.current = true;
    (sidebar.current?.querySelector<HTMLElement>("[aria-current]") ?? sidebar.current?.querySelector<HTMLElement>("a, button"))?.focus();
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") close(); };
    // Past the phone width the sidebar is always there, so nothing behind it may stay switched off.
    const wide = window.matchMedia("(min-width: 769px)");
    window.addEventListener("keydown", onKey);
    window.addEventListener("hashchange", close);
    wide.addEventListener("change", close);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("hashchange", close);
      wide.removeEventListener("change", close);
    };
  }, [open, close]);

  return (
    <div className="app">
      <header className="topbar" inert={open}>
        <button ref={menu} className="icon-btn" aria-label="Open navigation" aria-expanded={open} aria-controls="sidebar" onClick={() => setOpen(true)}>
          <Icon d="M3 5.5h14M3 10h14M3 14.5h14" />
        </button>
        <a className="topbar-logo" href={home}><BrandMark />memrain</a>
        {topbarAction ?? <span className="topbar-gap" />}
      </header>
      {open && <div className="drawer-backdrop" onClick={close} aria-hidden="true" />}
      <nav id="sidebar" ref={sidebar} className={`sidebar${open ? " open" : ""}`} aria-label="Main">
        <div className="sidebar-logo">
          <span className="brand"><BrandMark />memrain</span>
          {sidebarAction}
          <button className="icon-btn sidebar-close" aria-label="Close navigation" onClick={close}><Icon d="M5 5l10 10M15 5 5 15" /></button>
        </div>
        {/* The page already open changes no address, so the tap itself closes the drawer. */}
        <div className="sidebar-nav" onClick={(e) => { if ((e.target as Element).closest("a")) close(); }}>{nav}</div>
        <div className="sidebar-foot">{foot}</div>
      </nav>
      <main className="main" inert={open}>{children}</main>
    </div>
  );
}
