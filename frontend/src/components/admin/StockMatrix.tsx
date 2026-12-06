"use client";

/**
 * StockGrid: how many are left of each variant combination (migration 043).
 *
 * Desktop
 *  - no variants     one number
 *  - one variant     a short list
 *  - two variants    a MATRIX (rows = first variant, columns = second)
 *  - three variants  a table with a filter and paging ("Table view" turns any matrix into it)
 * Phone (<= 640px): never a sideways-scrolling grid. Filter-first: chips pick one value of the other
 *  variants, a vertical list shows the rest with big [-] number [+] controls.
 *
 * Two ways to change stock, both batched into ONE bar (nothing is saved one number at a time):
 *  - "Receive stock"      each item shows what it has and an empty "+" box: type or tap how many ARRIVED.
 *                         Reason is always "Restock". One tap on "Add 30 items" saves.
 *  - "Set exact counts"   edit the number itself (a recount, a correction, a write-off). One reason for all,
 *                         chosen in the bar itself (the last one you used is the default).
 * SKU codes are not shown here (they are in the product's Advanced tab).
 */

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { api } from "@/lib/api";
import { Menu } from "@/components/admin/OptionMenu";
import { REASONS, RESERVED_HINT, errText, skuState, type SkuRow, type StockGroup } from "@/lib/stock";

interface Props {
  productId: number;
  productName: string;
  groups: StockGroup[];
  skus: SkuRow[];
  threshold: number;
  /** Called after changes were saved or a combination was paused / resumed */
  onChanged: () => Promise<void> | void;
}

type Mode = "set" | "receive";
const PAGE = 25;
const digits = (v: string) => v.replace(/\D/g, "").slice(0, 6);
const REASON_KEY = "inventory:lastReason";

function useIsPhone() {
  const [phone, setPhone] = useState(false);
  useEffect(() => {
    const q = window.matchMedia("(max-width: 640px)");
    const f = () => setPhone(q.matches);
    f(); q.addEventListener("change", f);
    return () => q.removeEventListener("change", f);
  }, []);
  return phone;
}

function lastReason(): string {
  try { const r = localStorage.getItem(REASON_KEY); if (r && REASONS.some(x => x.v === r && r !== "restock")) return r; } catch { /* private window */ }
  return "correction";
}

// ═══════════════════════════════════════════════════════════════
//  The editing state shared by every view
// ═══════════════════════════════════════════════════════════════

function useEditor({ productId, groups, skus, threshold, productName, onChanged }: Props) {
  const [mode, setModeState] = useState<Mode>("set");
  const [draft, setDraft] = useState<Record<string, string>>({});   // set mode: the new number as typed
  const [add, setAdd] = useState<Record<string, number>>({});       // receive mode: how many arrived
  const [reason, setReasonState] = useState("correction");
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [flashed, setFlashed] = useState<Set<string>>(new Set());
  useEffect(() => { setReasonState(lastReason()); }, []);

  const position = (s: SkuRow) => groups.map(g => g.options.findIndex(o => s.option_ids.includes(o.id)));
  const live = useMemo(() => skus.filter(s => s.status !== "retired").sort((a, b) => {
    const pa = position(a), pb = position(b);
    for (let i = 0; i < pa.length; i++) if (pa[i] !== pb[i]) return pa[i] - pb[i];
    return 0;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [skus, groups]);

  const optionOf = (g: StockGroup, s: SkuRow) => g.options.find(o => s.option_ids.includes(o.id));
  const labelOf = (s: SkuRow) => groups.map(g => optionOf(g, s)?.label).filter(Boolean).join(" · ") || productName;
  const notSold = (s: SkuRow) => s.status === "paused" || groups.some(g => optionOf(g, s)?.status === "paused");

  const typed = (s: SkuRow) => (draft[s.id] !== undefined && draft[s.id] !== "" ? Number(draft[s.id]) : null);
  const setChanges = live.filter(s => typed(s) !== null && typed(s) !== s.stock);
  const addChanges = live.filter(s => (add[s.id] ?? 0) > 0);
  const addTotal = addChanges.reduce((n, s) => n + (add[s.id] ?? 0), 0);
  const pending = mode === "set" ? setChanges.length : addChanges.length;
  /** What the number will be once saved */
  const after = (s: SkuRow) => (mode === "receive" ? s.stock + (add[s.id] ?? 0) : typed(s) ?? s.stock);
  const isChanged = (s: SkuRow) => (mode === "receive" ? (add[s.id] ?? 0) > 0 : setChanges.includes(s));
  /** The state of an item: the server's for the saved number, computed for a number being typed */
  const stateOf = (s: SkuRow, n: number = s.stock) => skuState(s, threshold, n);
  const colorOf = (st: "in" | "low" | "out") => (st === "out" ? "var(--danger)" : st === "low" ? "var(--warning, #f59e0b)" : "var(--text)");
  const color = (s: SkuRow, n: number = s.stock) => colorOf(stateOf(s, n));
  const reservedOf = (s: SkuRow) => s.reserved_quantity ?? 0;

  function setMode(m: Mode) { if (pending > 0) return; setModeState(m); setResult(null); }
  function bump(s: SkuRow, d: number) {
    if (mode === "receive") setAdd(a => ({ ...a, [s.id]: Math.max(0, (a[s.id] ?? 0) + d) }));
    else setDraft(x => ({ ...x, [s.id]: String(Math.max(0, (typed(s) ?? s.stock) + d)) }));
  }
  function type(s: SkuRow, v: string) {
    const d = digits(v);
    if (mode === "receive") setAdd(a => ({ ...a, [s.id]: d === "" ? 0 : Number(d) }));
    else setDraft(x => ({ ...x, [s.id]: d }));
  }
  /** Receive mode: +n to several items at once */
  function addTo(list: SkuRow[], n: number) {
    if (!(n > 0)) return;
    setAdd(a => { const x = { ...a }; for (const s of list) if (!notSold(s)) x[s.id] = (x[s.id] ?? 0) + n; return x; });
  }
  function discard() { setDraft({}); setAdd({}); setNote(""); }
  function setReason(r: string) { setReasonState(r); }

  async function pause(s: SkuRow, to: "active" | "paused") {
    setResult(null);
    try { await api.patch(`/products/${productId}/skus/${s.id}`, { status: to }); await onChanged(); }
    catch (e) { setResult({ ok: false, text: errText(e) }); }
  }

  async function save() {
    const list = mode === "receive" ? addChanges : setChanges;
    const useReason = mode === "receive" ? "restock" : reason;
    setSaving(true); setResult(null);
    const failed: { s: SkuRow; why: string }[] = [];
    const done: SkuRow[] = [];
    let itemsAdded = 0;
    for (const s of list) {
      try {
        const body = mode === "receive"
          ? { change: add[s.id], reason: useReason, note: note.trim() || undefined }
          : { new_count: typed(s), reason: useReason, note: note.trim() || undefined };
        await api.post(`/products/${productId}/skus/${s.id}/adjust`, body);
        done.push(s);
        if (mode === "receive") itemsAdded += add[s.id];
        if (mode === "receive") setAdd(a => { const x = { ...a }; delete x[s.id]; return x; });
        else setDraft(d => { const x = { ...d }; delete x[s.id]; return x; });
      } catch (e) { failed.push({ s, why: errText(e) }); }
    }
    if (mode === "set") { try { localStorage.setItem(REASON_KEY, reason); } catch { /* private window */ } }
    await onChanged();
    setSaving(false); setNote("");
    setFlashed(new Set(done.map(s => s.id)));
    setTimeout(() => setFlashed(new Set()), 2200);
    if (failed.length) {
      setResult({ ok: false, text: `Saved ${done.length} of ${list.length}. Not saved: ${failed.map(f => `${labelOf(f.s)} (${f.why})`).join("; ")}` });
    } else {
      setResult({ ok: true, text: mode === "receive"
        ? `Stock updated: ${itemsAdded} item${itemsAdded === 1 ? "" : "s"} added to ${done.length} combination${done.length === 1 ? "" : "s"}`
        : `Stock updated: ${done.length} item${done.length === 1 ? "" : "s"} changed` });
      setTimeout(() => setResult(r => (r && r.ok ? null : r)), 7000);
    }
  }

  return { mode, setMode, live, optionOf, labelOf, notSold, typed, after, isChanged, color, stateOf, reservedOf, bump, type, addTo, discard, pause, save,
    pending, addTotal, add, draft, reason, setReason, note, setNote, saving, result, flashed, threshold, groups };
}
type Editor = ReturnType<typeof useEditor>;

// ═══════════════════════════════════════════════════════════════
//  One number: [-] 12 [+]  (in receive mode: "has 12" and an empty "+" box)
// ═══════════════════════════════════════════════════════════════

function Qty({ s, ed, size = "sm", cell, reservedNote = true }: { s: SkuRow; ed: Editor; size?: "sm" | "lg"; cell?: string; reservedNote?: boolean }) {
  const receive = ed.mode === "receive";
  const changed = ed.isChanged(s);
  const n = ed.after(s);
  const shown = receive ? ((ed.add[s.id] ?? 0) > 0 ? String(ed.add[s.id]) : "") : (ed.draft[s.id] ?? String(s.stock));
  const lg = size === "lg";
  const h = lg ? 40 : 28;
  const stepBtn = (label: string, d: number, aria: string) => (
    <button type="button" tabIndex={-1} aria-label={`${aria} ${ed.labelOf(s)}`} onClick={() => ed.bump(s, d)} className="sg-step"
      style={{ width: lg ? 40 : 17, height: h, border: "1px solid var(--border)", background: "var(--bg-secondary)", color: "var(--text-muted)", fontSize: lg ? 20 : 12, fontWeight: 700, lineHeight: 1, padding: 0, cursor: "pointer", borderRadius: d < 0 ? "7px 0 0 7px" : "0 7px 7px 0" }}>{label}</button>
  );
  const st = ed.stateOf(s, n);
  const bg = changed ? "#fef9c3" : receive ? "var(--bg-card)" : st === "out" ? "#fef2f2" : st === "low" ? "#fffbeb" : "var(--bg-card)";
  const held = ed.reservedOf(s);
  return (
    <div className={ed.flashed.has(s.id) ? "sg-flash" : undefined} style={{ display: "inline-flex", flexDirection: "column", alignItems: "center", gap: 2 }}>
      {receive && <span style={{ fontSize: lg ? 12 : 10, color: ed.color(s), fontWeight: 600 }}>{s.stock === 0 ? "sold out" : `has ${s.stock}`}</span>}
      <div style={{ display: "inline-flex" }}>
        {stepBtn("−", -1, "One less of")}
        <input type="text" inputMode="numeric" pattern="[0-9]*" data-cell={cell} aria-label={receive ? `Add to ${ed.labelOf(s)}` : `Stock ${ed.labelOf(s)}`}
          placeholder={receive ? "+" : undefined} value={shown} onChange={e => ed.type(s, e.target.value)} onFocus={e => e.target.select()}
          style={{ width: lg ? 64 : 38, height: h, textAlign: "center", fontWeight: 700, fontSize: lg ? 17 : 13, border: `1px solid ${changed ? "var(--accent, #103562)" : "var(--border)"}`, borderLeft: 0, borderRight: 0, background: bg, color: receive ? (changed ? "var(--success)" : "var(--text)") : ed.color(s, n), padding: 0, borderRadius: 0 }} />
        {stepBtn("+", 1, "One more of")}
      </div>
      {reservedNote && held > 0 && <span data-testid="reserved-note" title={RESERVED_HINT} style={{ fontSize: lg ? 11 : 10, color: "var(--text-muted)", whiteSpace: "nowrap" }}>{held} reserved</span>}
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════
//  The grid
// ═══════════════════════════════════════════════════════════════

export function StockGrid(props: Props) {
  const ed = useEditor(props);
  const phone = useIsPhone();
  const [asTable, setAsTable] = useState(false);
  const root = useRef<HTMLDivElement>(null) as React.RefObject<HTMLDivElement>;
  const { groups } = props;

  const head = (
    <ModeBar ed={ed} extra={!phone && groups.length === 2 ? <ViewToggle label={asTable ? "Matrix view" : "Table view"} onClick={() => setAsTable(v => !v)} /> : undefined} />
  );

  if (groups.length === 0) {
    const s = ed.live[0];
    return (
      <Shell root={root} head={head} ed={ed}>
        {!s ? <p style={muted}>Nothing to count yet. Save the product first.</p> : (
          <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
            <span style={{ fontWeight: 600, fontSize: 13 }}>Available</span>
            <Qty s={s} ed={ed} size="lg" cell="0-0" />
            {ed.stateOf(s) === "out" && !ed.isChanged(s) && <span style={{ color: "var(--danger)", fontWeight: 600, fontSize: 12 }}>Sold out</span>}
            {ed.stateOf(s) === "low" && !ed.isChanged(s) && <span style={{ color: "var(--warning, #f59e0b)", fontWeight: 600, fontSize: 12 }}>Low stock</span>}
          </div>
        )}
        {ed.mode === "receive" && s && <BulkAdd ed={ed} scopes={[]} />}
      </Shell>
    );
  }

  if (phone) return <Shell root={root} head={head} ed={ed}><PhoneView ed={ed} /></Shell>;

  if (groups.length === 1) {
    return (
      <Shell root={root} head={head} ed={ed}>
        {ed.mode === "receive" && <BulkAdd ed={ed} scopes={[{ label: "Every item", skus: ed.live }]} />}
        <div style={{ border: "1px solid var(--border)", borderRadius: 10, maxWidth: 520 }}>
          {ed.live.map((s, i) => (
            <ListRow key={s.id} s={s} ed={ed} label={ed.optionOf(groups[0], s)?.label ?? ed.labelOf(s)} cell={`${i}-0`} border={i > 0} />
          ))}
        </div>
      </Shell>
    );
  }

  if (groups.length === 2 && !asTable) return <Shell root={root} head={head} ed={ed}><Matrix ed={ed} root={root} /></Shell>;
  return <Shell root={root} head={head} ed={ed}><TableView ed={ed} /></Shell>;
}

// ── mode bar: Receive stock | Set exact counts ──
function ModeBar({ ed, extra }: { ed: Editor; extra?: ReactNode }) {
  const lock = ed.pending > 0;
  const tab = (m: Mode, label: string, hint: string) => (
    <button type="button" aria-pressed={ed.mode === m} data-testid={`mode-${m}`} disabled={lock && ed.mode !== m} onClick={() => ed.setMode(m)} title={lock && ed.mode !== m ? "Save or discard your changes first" : hint}
      className={ed.mode === m ? "btn-primary" : "btn-outline"} style={{ fontSize: 12, padding: "5px 12px", ...(ed.mode !== m && m === "receive" ? { fontWeight: 700, borderColor: "var(--accent, #103562)", color: "var(--accent, #103562)" } : {}) }}>{label}</button>
  );
  return (
    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap", marginBottom: 8 }}>
      <div style={{ display: "flex", gap: 6 }} role="group" aria-label="How to change stock">
        {tab("receive", "Receive stock", "A delivery arrived: type how many of each")}
        {tab("set", "Set exact counts", "A recount or a correction: type the real number")}
      </div>
      {extra}
    </div>
  );
}

function Shell({ root, head, ed, children }: { root: React.RefObject<HTMLDivElement>; head: ReactNode; ed: Editor; children: ReactNode }) {
  return (
    <div ref={root} style={{ marginTop: 10 }}>
      <style>{`.sg-flash input{animation:sgflash 2s ease-out}@keyframes sgflash{0%{background:#bbf7d0;box-shadow:0 0 0 3px #86efac}100%{box-shadow:0 0 0 0 transparent}}.sg-step:hover{background:#e5e7eb!important;color:var(--text)!important}.sg-dots{opacity:0;transition:opacity .1s}.sg-cell:hover .sg-dots,.sg-cell:focus-within .sg-dots{opacity:1}`}</style>
      {ed.result && (
        <p role="status" data-testid="save-result" style={{ fontSize: 13, fontWeight: 600, margin: "0 0 8px", padding: "8px 12px", borderRadius: 8, background: ed.result.ok ? "#dcfce7" : "#fee2e2", color: ed.result.ok ? "#166534" : "#991b1b", border: `1px solid ${ed.result.ok ? "#86efac" : "#fca5a5"}` }}>
          {ed.result.ok ? "✓ " : ""}{ed.result.text}
        </p>
      )}
      {head}
      {children}
      <SaveBar ed={ed} />
    </div>
  );
}

/** The one bar for every change */
function SaveBar({ ed }: { ed: Editor }) {
  const [noting, setNoting] = useState(false);
  if (ed.pending === 0) return null;
  const receive = ed.mode === "receive";
  const label = receive ? `Add ${ed.addTotal} item${ed.addTotal === 1 ? "" : "s"}` : `Save ${ed.pending} change${ed.pending === 1 ? "" : "s"}`;
  return (
    <div data-testid="save-bar" style={{ position: "sticky", bottom: 0, marginTop: 10, padding: "8px 12px", background: "var(--bg-card)", border: "1px solid var(--accent, #103562)", borderRadius: 10, boxShadow: "0 -4px 14px rgba(0,0,0,.1)", display: "grid", gap: 6, zIndex: 4 }}>
      <div style={{ display: "flex", gap: 8, alignItems: "center", justifyContent: "space-between", flexWrap: "wrap" }}>
        <span style={{ fontSize: 13, fontWeight: 600 }}>
          {receive ? `Receiving ${ed.addTotal} item${ed.addTotal === 1 ? "" : "s"} · ${ed.pending} combination${ed.pending === 1 ? "" : "s"}` : `${ed.pending} unsaved change${ed.pending === 1 ? "" : "s"}`}
        </span>
        <span style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
          {!receive && (
            <select className="admin-input" aria-label="Reason" value={ed.reason} onChange={e => ed.setReason(e.target.value)} style={{ fontSize: 12, height: 30, padding: "2px 8px", width: "auto" }} data-testid="reason">
              {REASONS.filter(r => r.v !== "restock").map(r => <option key={r.v} value={r.v}>{r.l}</option>)}
            </select>
          )}
          <button type="button" className="btn-outline" style={{ fontSize: 12 }} disabled={ed.saving} onClick={ed.discard}>Discard</button>
          <button type="button" className="btn-primary" style={{ fontSize: 12 }} disabled={ed.saving} data-testid="save-changes" onClick={ed.save}>{ed.saving ? "Saving…" : label}</button>
        </span>
      </div>
      {noting
        ? <input className="admin-input" aria-label="Note" value={ed.note} maxLength={200} autoFocus onChange={e => ed.setNote(e.target.value)} placeholder="e.g. delivery from the supplier" style={{ fontSize: 12, height: 30 }} />
        : <button type="button" onClick={() => setNoting(true)} style={{ ...linkBtn, justifySelf: "start" }}>{receive ? "Reason: Restock · add a note" : "Add a note"}</button>}
    </div>
  );
}

/** Receive mode: "+N to [every item | row | column]" */
function BulkAdd({ ed, scopes }: { ed: Editor; scopes: { label: string; skus: SkuRow[] }[] }) {
  const [n, setN] = useState("");
  const [scope, setScope] = useState(0);
  if (scopes.length === 0) return null;
  return (
    <div data-testid="bulk-add" style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap", margin: "0 0 8px", fontSize: 12 }}>
      <span style={{ fontWeight: 600 }}>Add the same number to</span>
      <select className="admin-input" aria-label="Which items" value={scope} onChange={e => setScope(Number(e.target.value))} style={{ fontSize: 12, height: 30, padding: "2px 8px", width: "auto", maxWidth: 200 }}>
        {scopes.map((s, i) => <option key={i} value={i}>{s.label}</option>)}
      </select>
      <input type="text" inputMode="numeric" aria-label="How many" placeholder="+" value={n} onChange={e => setN(digits(e.target.value))} style={{ width: 52, height: 30, textAlign: "center", border: "1px solid var(--border)", borderRadius: 7, fontWeight: 700 }}
        onKeyDown={e => { if (e.key === "Enter" && Number(n) > 0) { ed.addTo(scopes[scope].skus, Number(n)); setN(""); } }} />
      <button type="button" className="btn-outline" style={{ fontSize: 12 }} disabled={!(Number(n) > 0)} onClick={() => { ed.addTo(scopes[scope].skus, Number(n)); setN(""); }}>Apply</button>
    </div>
  );
}

function ListRow({ s, ed, label, cell, border, size = "sm" }: { s: SkuRow; ed: Editor; label: string; cell: string; border: boolean; size?: "sm" | "lg" }) {
  const off = ed.notSold(s);
  return (
    <div data-testid="list-row" style={{ display: "flex", alignItems: "center", gap: 10, padding: size === "lg" ? "10px 12px" : "6px 12px", borderTop: border ? "1px solid var(--border)" : 0, opacity: off ? 0.6 : 1 }}>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontWeight: 600, fontSize: size === "lg" ? 15 : 13, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{label}</div>
        {!off && ed.mode !== "receive" && ed.stateOf(s) === "out" && <div style={{ fontSize: 11, color: "var(--danger)", fontWeight: 600 }}>Sold out</div>}
        {!off && ed.mode !== "receive" && ed.stateOf(s) === "low" && <div style={{ fontSize: 11, color: "var(--warning, #f59e0b)", fontWeight: 600 }}>Low stock</div>}
        {!off && ed.reservedOf(s) > 0 && <div data-testid="reserved-note" title={RESERVED_HINT} style={{ fontSize: 11, color: "var(--text-muted)" }}>{ed.reservedOf(s)} reserved</div>}
        {off && <div style={{ fontSize: 11, color: "var(--text-muted)" }}>Not sold</div>}
      </div>
      {off
        ? (s.status === "paused" && <button type="button" className="btn-outline" style={{ fontSize: 12 }} onClick={() => ed.pause(s, "active")}>Sell again</button>)
        : <Qty s={s} ed={ed} size={size} cell={cell} reservedNote={false} />}
      {!off && (
        <Menu label={`Actions for ${ed.labelOf(s)}`} style={{ fontSize: 16, padding: "2px 6px" }} items={[{ label: "Stop selling this combination", hint: "Keeps its stock", onSelect: () => ed.pause(s, "paused") }]} />
      )}
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════
//  Desktop: the matrix (two variants)
// ═══════════════════════════════════════════════════════════════

function Matrix({ ed, root }: { ed: Editor; root: React.RefObject<HTMLDivElement> }) {
  const [rg, cg] = ed.groups;
  const cell = (r: number, c: number) => ed.live.find(s => s.option_ids.includes(r) && s.option_ids.includes(c));
  const val = (s?: SkuRow) => (s && !ed.notSold(s) ? ed.after(s) : 0);
  const rowTotal = (r: number) => cg.options.reduce((n, c) => n + val(cell(r, c.id)), 0);
  const colTotal = (c: number) => rg.options.reduce((n, r) => n + val(cell(r.id, c)), 0);
  const grand = ed.live.reduce((n, s) => n + val(s), 0);
  const scopes = [
    { label: "Every item", skus: ed.live },
    ...rg.options.map(r => ({ label: `All ${rg.name.toLowerCase()}: ${r.label}`, skus: ed.live.filter(s => s.option_ids.includes(r.id)) })),
    ...cg.options.map(c => ({ label: `All ${cg.name.toLowerCase()}: ${c.label}`, skus: ed.live.filter(s => s.option_ids.includes(c.id)) })),
  ];
  const receive = ed.mode === "receive";
  const focusNext = (e: React.KeyboardEvent, ri: number, ci: number) => {
    if (e.key === "Enter") { e.preventDefault(); (root.current?.querySelector(`[data-cell="${ri + 1}-${ci}"]`) as HTMLInputElement | null)?.focus(); }
  };
  return (
    <>
      {receive && <BulkAdd ed={ed} scopes={scopes} />}
      <div style={{ overflow: "auto", maxHeight: "min(62vh, 640px)", border: "1px solid var(--border)", borderRadius: 10 }} data-testid="stock-matrix" tabIndex={-1}>
        <table style={{ borderCollapse: "separate", borderSpacing: 0, fontSize: 12, width: "max-content", minWidth: "100%" }}>
          <thead>
            <tr>
              <th style={corner}>{rg.name} <span style={{ color: "var(--text-muted)", fontWeight: 400 }}>↓ · {cg.name} →</span></th>
              {cg.options.map(c => <th key={c.id} style={{ ...colHead, opacity: c.status === "paused" ? 0.5 : 1 }}>{c.label}</th>)}
              <th style={{ ...colHead, color: "var(--text-muted)" }}>Total</th>
            </tr>
          </thead>
          <tbody>
            {rg.options.map((r, ri) => (
              <tr key={r.id}>
                <th style={{ ...rowHead, opacity: r.status === "paused" ? 0.5 : 1 }}>{r.label}</th>
                {cg.options.map((c, ci) => {
                  const s = cell(r.id, c.id);
                  if (!s) return <td key={c.id} style={cellBox}><span style={dash}>—</span></td>;
                  if (ed.notSold(s)) {
                    const canResume = s.status === "paused";
                    return (
                      <td key={c.id} style={{ ...cellBox, background: "var(--bg-secondary)" }}>
                        <button type="button" data-testid="cell-paused" disabled={!canResume} onClick={() => ed.pause(s, "active")}
                          title={canResume ? "Not sold. Click to sell this combination again" : "One of its options is paused (see Variants & choices)"}
                          style={{ ...dash, background: "none", border: "none", cursor: canResume ? "pointer" : "default", width: 58 }}>—</button>
                      </td>
                    );
                  }
                  return (
                    <td key={c.id} style={cellBox} className="sg-cell" onKeyDown={e => focusNext(e, ri, ci)}>
                      <div style={{ position: "relative", display: "inline-block" }}>
                        <Qty s={s} ed={ed} cell={`${ri}-${ci}`} />
                        <span className="sg-dots" style={{ position: "absolute", top: -6, right: -8 }}>
                          <Menu label={`Actions for ${ed.labelOf(s)}`} testId="cell-menu" style={{ fontSize: 13, padding: "0 3px", background: "var(--bg-card)", border: "1px solid var(--border)", borderRadius: 6 }}
                            items={[{ label: "Stop selling this combination", hint: "Keeps its stock", onSelect: () => ed.pause(s, "paused") }]} />
                        </span>
                      </div>
                    </td>
                  );
                })}
                <td style={{ ...cellBox, fontWeight: 700, color: "var(--text-muted)" }}>{rowTotal(r.id)}</td>
              </tr>
            ))}
            <tr>
              <th style={{ ...rowHead, color: "var(--text-muted)" }}>Total</th>
              {cg.options.map(c => <td key={c.id} style={{ ...cellBox, fontWeight: 700, color: "var(--text-muted)" }}>{colTotal(c.id)}</td>)}
              <td style={{ ...cellBox, fontWeight: 800 }}>{grand}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <p style={{ ...muted, marginTop: 6 }}>{receive ? "Type how many arrived in each box (or tap +). Nothing is saved until you press the button below." : `Red: sold out. Orange: low (${ed.threshold} or fewer by default). A dash: not sold. Small grey numbers are reserved: ${RESERVED_HINT.toLowerCase()}.`}</p>
    </>
  );
}

// ═══════════════════════════════════════════════════════════════
//  Desktop: the table (three variants, or "Table view")
// ═══════════════════════════════════════════════════════════════

function TableView({ ed }: { ed: Editor }) {
  const [filter, setFilter] = useState("");
  const [page, setPage] = useState(0);
  const rows = ed.live.map((s, i) => ({ s, i, text: ed.labelOf(s).toLowerCase() })).filter(r => !filter.trim() || r.text.includes(filter.trim().toLowerCase()));
  const pages = Math.max(1, Math.ceil(rows.length / PAGE));
  const shown = rows.slice(page * PAGE, page * PAGE + PAGE);
  const scopes = [{ label: filter.trim() ? `Items shown by the filter (${rows.length})` : "Every item", skus: rows.map(r => r.s) }];
  const sticky = { position: "sticky" as const, top: 0, background: "var(--bg-card)", zIndex: 1 };
  return (
    <>
      {ed.mode === "receive" && <BulkAdd ed={ed} scopes={scopes} />}
      {ed.live.length > 12 && (
        <input className="admin-input" aria-label="Filter combinations" placeholder="Filter, e.g. 44mm or Black" value={filter} onChange={e => { setFilter(e.target.value); setPage(0); }}
          style={{ maxWidth: 260, fontSize: 12, height: 32, marginBottom: 8 }} data-testid="stock-filter" />
      )}
      <div style={{ overflow: "auto", maxHeight: 460, border: "1px solid var(--border)", borderRadius: 10 }} data-testid="stock-table" className="sg-table">
        <style>{`.sg-table td{padding:5px 10px !important}.sg-table th{padding:8px 10px !important}`}</style>
        <table className="admin-table" style={{ fontSize: 12 }}>
          <thead><tr>
            {ed.groups.map(g => <th key={g.id} style={sticky}>{g.name}</th>)}
            <th style={{ ...sticky, width: 110 }}>{ed.mode === "receive" ? "Add" : "Available"}</th>
            <th style={sticky} title={RESERVED_HINT}>Reserved</th>
            <th style={sticky}>Low-stock warning</th>
            <th style={sticky}>Status</th><th style={{ ...sticky, width: 36 }} />
          </tr></thead>
          <tbody>
            {shown.map(({ s, i }) => {
              const off = ed.notSold(s);
              return (
                <tr key={s.id} data-testid="sku-row" style={{ opacity: off ? 0.6 : 1 }}>
                  {ed.groups.map(g => <td key={g.id} style={{ fontWeight: 600 }}>{ed.optionOf(g, s)?.label ?? "—"}</td>)}
                  <td>{off ? <span style={dash}>—</span> : <Qty s={s} ed={ed} cell={`${i + 1}-0`} reservedNote={false} />}</td>
                  <td data-testid="reserved-cell" style={{ color: ed.reservedOf(s) > 0 ? "var(--text)" : "var(--text-muted)" }} title={RESERVED_HINT}>{off ? "—" : ed.reservedOf(s)}</td>
                  <td style={{ color: "var(--text-muted)" }}>{(() => { const lvl = s.effective_low_stock_threshold ?? ed.threshold; return lvl > 0 ? `at ${lvl} or fewer${s.low_stock_threshold != null ? " (own)" : ""}` : "off"; })()}</td>
                  <td>{off ? <span className="badge badge-pending">Not sold</span> : ed.stateOf(s) === "out" ? <span className="badge badge-cancelled">Sold out</span> : ed.stateOf(s) === "low" ? <span className="badge badge-pending">Low</span> : <span className="badge badge-delivered">On sale</span>}</td>
                  <td><Menu label={`Actions for ${ed.labelOf(s)}`} items={[s.status === "paused"
                    ? { label: "Sell this combination again", onSelect: () => ed.pause(s, "active") }
                    : { label: "Stop selling this combination", hint: "Keeps its stock", onSelect: () => ed.pause(s, "paused") }]} /></td>
                </tr>
              );
            })}
            {rows.length === 0 && <tr><td colSpan={ed.groups.length + 5} style={{ textAlign: "center", color: "var(--text-muted)", padding: 14 }}>No combinations{filter ? " match" : " yet. Add options and save the product"}.</td></tr>}
          </tbody>
        </table>
      </div>
      {pages > 1 && (
        <div style={{ display: "flex", gap: 8, alignItems: "center", justifyContent: "flex-end", marginTop: 6, fontSize: 12 }}>
          <span style={muted}>{rows.length} combinations · page {page + 1} of {pages}</span>
          <button type="button" className="btn-outline" style={{ fontSize: 12 }} disabled={page === 0} onClick={() => setPage(page - 1)}>Previous</button>
          <button type="button" className="btn-outline" style={{ fontSize: 12 }} disabled={page >= pages - 1} onClick={() => setPage(page + 1)}>Next</button>
        </div>
      )}
    </>
  );
}

// ═══════════════════════════════════════════════════════════════
//  Phone: filter-first. Chips choose, a vertical list edits. No sideways scrolling.
// ═══════════════════════════════════════════════════════════════

function PhoneView({ ed }: { ed: Editor }) {
  const groups = ed.groups;
  const [listIdx, setListIdx] = useState(0);                // which variant is the list; the others are chips
  const [picked, setPicked] = useState<Record<number, number>>({});   // chip group id -> option id
  const list = groups[Math.min(listIdx, groups.length - 1)];
  const chipGroups = groups.filter(g => g.id !== list.id);

  // Which sold-out / low items sit behind a chip (so the merchant sees where to look)
  const flagsFor = (g: StockGroup, optId: number) => {
    const others = chipGroups.filter(c => c.id !== g.id && picked[c.id]).map(c => picked[c.id]);
    const skus = ed.live.filter(s => !ed.notSold(s) && s.option_ids.includes(optId) && others.every(o => s.option_ids.includes(o)));
    return { out: skus.filter(s => ed.stateOf(s) === "out").length, low: skus.filter(s => ed.stateOf(s) === "low").length };
  };

  // Default: the first value of each chip group
  useEffect(() => {
    setPicked(p => { const n = { ...p }; for (const g of chipGroups) if (!n[g.id] || !g.options.some(o => o.id === n[g.id])) n[g.id] = g.options.find(o => o.status !== "paused")?.id ?? g.options[0]?.id; return n; });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [listIdx, groups.map(g => g.id).join(",")]);

  const chipIds = chipGroups.map(g => picked[g.id]).filter(Boolean);
  const rowFor = (optId: number) => ed.live.find(s => s.option_ids.includes(optId) && chipIds.every(c => s_has(s, c)));
  const rowsShown = list.options.map(o => ({ o, s: rowFor(o.id) })).filter(r => r.s) as { o: StockGroup["options"][number]; s: SkuRow }[];
  const inView = rowsShown.map(r => r.s);
  const totalHere = inView.reduce((n, s) => n + (ed.notSold(s) ? 0 : ed.after(s)), 0);
  const totalAll = ed.live.reduce((n, s) => n + (ed.notSold(s) ? 0 : ed.after(s)), 0);
  const chipName = chipGroups.map(g => g.options.find(o => o.id === picked[g.id])?.label).filter(Boolean).join(" · ");

  return (
    <div data-testid="phone-view">
      {groups.length > 1 && (
        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", marginBottom: 8, fontSize: 12 }}>
          <span style={{ color: "var(--text-muted)" }}>Show a list of</span>
          {groups.map((g, i) => (
            <button key={g.id} type="button" aria-pressed={i === listIdx} onClick={() => setListIdx(i)} data-testid={`list-by-${i}`}
              className={i === listIdx ? "btn-primary" : "btn-outline"} style={{ fontSize: 12, padding: "3px 10px" }}>{g.name}</button>
          ))}
        </div>
      )}
      {chipGroups.map(g => (
        <div key={g.id} style={{ marginBottom: 8 }}>
          <div style={{ fontSize: 11, fontWeight: 700, color: "var(--text-muted)", marginBottom: 4 }}>{g.name}</div>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }} role="group" aria-label={g.name}>
            {g.options.map(o => {
              const f = flagsFor(g, o.id);
              const on = picked[g.id] === o.id;
              return (
                <button key={o.id} type="button" aria-pressed={on} data-testid="chip" onClick={() => setPicked(p => ({ ...p, [g.id]: o.id }))}
                  style={{ minHeight: 36, padding: "4px 12px", borderRadius: 18, border: `1px solid ${on ? "var(--accent, #103562)" : "var(--border)"}`, background: on ? "var(--accent, #103562)" : "var(--bg-card)", color: on ? "#fff" : "var(--text)", fontSize: 13, fontWeight: 600, display: "inline-flex", alignItems: "center", gap: 5, opacity: o.status === "paused" ? 0.5 : 1 }}>
                  {o.label}
                  {f.out > 0 && <span title={`${f.out} sold out`} style={badge("#dc2626")}>{f.out}</span>}
                  {f.low > 0 && <span title={`${f.low} low`} style={badge("#f59e0b")}>{f.low}</span>}
                </button>
              );
            })}
          </div>
        </div>
      ))}
      {ed.mode === "receive" && <BulkAdd ed={ed} scopes={[{ label: chipName ? `Everything in ${chipName}` : "Every item", skus: inView }, { label: "Every item", skus: ed.live }]} />}
      <div style={{ border: "1px solid var(--border)", borderRadius: 12 }}>
        {rowsShown.map(({ o, s }, i) => <ListRow key={s.id} s={s} ed={ed} label={o.label} cell={`${i}-0`} border={i > 0} size="lg" />)}
        {rowsShown.length === 0 && <p style={{ ...muted, padding: 12 }}>No combinations here.</p>}
      </div>
      <p style={{ ...muted, marginTop: 8 }}>
        {chipName ? <>In {chipName}: <b style={{ color: "var(--text)" }}>{totalHere}</b> · </> : null}All: <b style={{ color: "var(--text)" }}>{totalAll}</b>
        {" · "}<span style={{ color: "#dc2626" }}>●</span> sold out <span style={{ color: "#f59e0b" }}>●</span> low
      </p>
    </div>
  );
}

const s_has = (s: SkuRow, id: number) => s.option_ids.includes(id);
const badge = (bg: string): React.CSSProperties => ({ background: bg, color: "#fff", borderRadius: 9, minWidth: 18, height: 18, fontSize: 11, fontWeight: 700, display: "inline-flex", alignItems: "center", justifyContent: "center", padding: "0 5px" });

function ViewToggle({ label, onClick }: { label: string; onClick: () => void }) {
  return <button type="button" onClick={onClick} style={{ ...linkBtn, color: "var(--text-muted)" }}>{label}</button>;
}

const muted: React.CSSProperties = { fontSize: 11, color: "var(--text-muted)" };
const linkBtn: React.CSSProperties = { background: "none", border: "none", cursor: "pointer", fontSize: 11, textDecoration: "underline", color: "var(--accent, #103562)", padding: 0 };
const dash: React.CSSProperties = { color: "var(--text-muted)", fontSize: 14, display: "inline-block", textAlign: "center" };
const corner: React.CSSProperties = { position: "sticky", top: 0, left: 0, zIndex: 3, background: "var(--bg-secondary)", textAlign: "left", padding: "8px 10px", borderBottom: "1px solid var(--border)", borderRight: "1px solid var(--border)", whiteSpace: "nowrap", fontWeight: 700 };
const colHead: React.CSSProperties = { position: "sticky", top: 0, zIndex: 2, background: "var(--bg-secondary)", padding: "8px 6px", borderBottom: "1px solid var(--border)", textAlign: "center", whiteSpace: "nowrap", fontWeight: 700, minWidth: 72 };
const rowHead: React.CSSProperties = { position: "sticky", left: 0, zIndex: 1, background: "var(--bg-secondary)", textAlign: "left", padding: "4px 10px", borderBottom: "1px solid var(--border)", borderRight: "1px solid var(--border)", whiteSpace: "nowrap", fontWeight: 600, minWidth: 90 };
const cellBox: React.CSSProperties = { padding: "4px 3px", textAlign: "center", borderBottom: "1px solid var(--border)" };
