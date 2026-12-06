"use client";

/**
 * Menu: a small dropdown opened from a button (the ⋮ of an option row, "+ Add a variant", ...).
 * Drawn on the page itself (portal, fixed position) so it is never clipped by a scrolling form.
 * Keyboard: Enter / Space / ArrowDown opens, arrows move, Enter chooses, Escape and a click outside close.
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";

export type MenuItem =
  | { label: string; hint?: string; danger?: boolean; disabled?: boolean; keepOpen?: boolean; onSelect: () => void }
  | { section: string };

interface Props {
  items: MenuItem[];
  /** Less common entries, hidden behind a "Browse all templates" row at the end of the menu (opens in place). */
  more?: MenuItem[];
  moreLabel?: string;
  /** What the trigger button shows. Default: ⋮ */
  children?: ReactNode;
  label?: string;
  className?: string;
  style?: CSSProperties;
  disabled?: boolean;
  testId?: string;
  align?: "left" | "right";
}

export function Menu({ items: shown, more, moreLabel = "Browse all templates", children, label = "More actions", className, style, disabled, testId, align = "right" }: Props) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number; up: boolean } | null>(null);
  const [active, setActive] = useState(0);
  const [expanded, setExpanded] = useState(false);
  const items: MenuItem[] = !more?.length ? shown
    : expanded ? [...shown, { section: "All templates" }, ...more]
    : [...shown, { label: moreLabel, hint: `${more.length} more`, keepOpen: true, onSelect: () => setExpanded(true) }];
  const btn = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);

  const selectable = items.map((it, i) => ("section" in it || it.disabled ? -1 : i)).filter(i => i >= 0);

  const close = useCallback((refocus = true) => { setOpen(false); if (refocus) btn.current?.focus(); }, []);

  useLayoutEffect(() => {
    if (!open || !btn.current) return;
    const r = btn.current.getBoundingClientRect();
    const height = list.current?.offsetHeight ?? 220;
    const width = list.current?.offsetWidth ?? 220;
    const up = r.bottom + height + 8 > window.innerHeight && r.top > height + 8;
    let left = align === "right" ? r.right - width : r.left;
    left = Math.max(8, Math.min(left, window.innerWidth - width - 8));
    setPos({ top: up ? r.top - height - 4 : r.bottom + 4, left, up });
  }, [open, align, items.length]);

  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => {
      if (list.current?.contains(e.target as Node) || btn.current?.contains(e.target as Node)) return;
      close(false);
    };
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); close(); } };
    const scroll = () => close(false);
    document.addEventListener("mousedown", away);
    document.addEventListener("keydown", esc, true);
    window.addEventListener("resize", scroll);
    return () => { document.removeEventListener("mousedown", away); document.removeEventListener("keydown", esc, true); window.removeEventListener("resize", scroll); };
  }, [open, close]);

  useEffect(() => { if (open) { setExpanded(false); setActive(selectable[0] ?? 0); setTimeout(() => list.current?.focus(), 0); } }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  function key(e: React.KeyboardEvent) {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const at = selectable.indexOf(active);
      const next = selectable[(at + (e.key === "ArrowDown" ? 1 : -1) + selectable.length) % selectable.length];
      setActive(next);
    } else if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      const it = items[active];
      if (it && !("section" in it) && !it.disabled) { if (!it.keepOpen) close(); it.onSelect(); }
    } else if (e.key === "Tab") close(false);
  }

  return (
    <>
      <button ref={btn} type="button" disabled={disabled} aria-haspopup="menu" aria-expanded={open} aria-label={children ? undefined : label} title={children ? undefined : label}
        data-testid={testId} className={className}
        onClick={() => setOpen(o => !o)}
        onKeyDown={e => { if (e.key === "ArrowDown" && !open) { e.preventDefault(); setOpen(true); } }}
        style={children ? style : { background: "none", border: "none", cursor: disabled ? "default" : "pointer", fontSize: 18, lineHeight: 1, padding: "2px 8px", color: "var(--text-muted)", borderRadius: 6, ...style }}>
        {children ?? "⋮"}
      </button>
      {open && typeof document !== "undefined" && createPortal(
        <div ref={list} role="menu" tabIndex={-1} onKeyDown={key} data-testid="menu-list"
          style={{
            position: "fixed", top: pos?.top ?? -9999, left: pos?.left ?? -9999, zIndex: 300, minWidth: 190, maxWidth: 280, maxHeight: "60vh", overflowY: "auto",
            background: "var(--bg-card)", border: "1px solid var(--border)", borderRadius: 10, boxShadow: "var(--shadow-xl, 0 10px 30px rgba(0,0,0,.2))", padding: 4, outline: "none",
          }}>
          {items.map((it, i) => "section" in it
            ? <div key={i} style={{ fontSize: 10, fontWeight: 700, textTransform: "uppercase", color: "var(--text-muted)", padding: "8px 10px 4px" }}>{it.section}</div>
            : (
              <button key={i} type="button" role="menuitem" disabled={it.disabled} tabIndex={-1}
                onMouseEnter={() => setActive(i)} onClick={() => { if (!it.keepOpen) close(); it.onSelect(); }}
                style={{
                  display: "block", width: "100%", textAlign: "left", background: active === i ? "var(--bg-secondary)" : "none", border: "none", cursor: it.disabled ? "default" : "pointer",
                  padding: "8px 10px", borderRadius: 6, fontSize: 13, color: it.danger ? "var(--danger)" : "var(--text)", opacity: it.disabled ? 0.45 : 1,
                }}>
                {it.label}
                {it.hint && <span style={{ display: "block", fontSize: 11, color: "var(--text-muted)", marginTop: 1 }}>{it.hint}</span>}
              </button>
            ))}
        </div>, document.body)}
    </>
  );
}
