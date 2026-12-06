"use client";

/**
 * StockGrid: how many are left of each variant combination (migration 043).
 *
 *  - no variants        one number
 *  - one variant        a short list (option, stock, status)
 *  - two variants       a MATRIX: rows = first variant, columns = second, a number in every cell
 *  - three variants     a table, one row per combination, with a filter and paging
 *  - "Table view"       any matrix can be shown as the table instead
 *
 * Typing in cells only marks them as changed. One bar at the bottom ("Save 3 changes") asks for ONE reason
 * and applies every change. SKU codes are not shown here at all (they are in the product's Advanced tab).
 */

import { useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { api } from "@/lib/api";
import { Modal } from "@/components/ui/Modal";
import { Menu } from "@/components/admin/OptionMenu";
import { REASONS, errText, type SkuRow, type StockGroup } from "@/lib/stock";

interface Props {
  productId: number;
  productName: string;
  groups: StockGroup[];
  skus: SkuRow[];
  threshold: number;
  /** Called after changes were saved or a combination was paused / resumed */
  onChanged: () => Promise<void> | void;
}

const PAGE = 25;
const digits = (v: string) => v.replace(/\D/g, "").slice(0, 6);

export function StockGrid({ productId, productName, groups, skus, threshold, onChanged }: Props) {
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [asTable, setAsTable] = useState(false);
  const [filter, setFilter] = useState("");
  const [page, setPage] = useState(0);
  const [saving, setSaving] = useState(false);
  const [asking, setAsking] = useState(false);
  const [reason, setReason] = useState("correction");
  const [note, setNote] = useState("");
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const root = useRef<HTMLDivElement>(null) as React.RefObject<HTMLDivElement>;

  // In the order the options are listed (not by code), so the table reads like the variants editor
  const position = (s: SkuRow) => groups.map(g => g.options.findIndex(o => s.option_ids.includes(o.id)));
  const live = skus.filter(s => s.status !== "retired").sort((a, b) => {
    const pa = position(a), pb = position(b);
    for (let i = 0; i < pa.length; i++) if (pa[i] !== pb[i]) return pa[i] - pb[i];
    return 0;
  });
  const changes = live.filter(s => draft[s.id] !== undefined && draft[s.id] !== "" && Number(draft[s.id]) !== s.stock);
  const valueOf = (s: SkuRow) => (draft[s.id] !== undefined && draft[s.id] !== "" ? Number(draft[s.id]) : s.stock);

  const optionOf = (g: StockGroup, s: SkuRow) => g.options.find(o => s.option_ids.includes(o.id));
  const labelOf = (s: SkuRow) => groups.map(g => optionOf(g, s)?.label).filter(Boolean).join(" · ") || productName;
  const notSold = (s: SkuRow) => s.status === "paused" || groups.some(g => optionOf(g, s)?.status === "paused");

  const color = (n: number) => (n === 0 ? "var(--danger)" : n <= threshold ? "var(--warning, #f59e0b)" : "var(--text)");
  const setCell = (id: string, v: string) => setDraft(d => ({ ...d, [id]: digits(v) }));

  async function pause(s: SkuRow, to: "active" | "paused") {
    setResult(null);
    try { await api.patch(`/products/${productId}/skus/${s.id}`, { status: to }); await onChanged(); }
    catch (e) { setResult({ ok: false, text: errText(e) }); }
  }

  async function saveAll() {
    setSaving(true); setResult(null);
    const failed: { s: SkuRow; why: string }[] = [];
    let done = 0;
    for (const s of changes) {
      try {
        await api.post(`/products/${productId}/skus/${s.id}/adjust`, { new_count: Number(draft[s.id]), reason, note: note.trim() || undefined });
        done += 1;
        setDraft(d => { const n = { ...d }; delete n[s.id]; return n; });
      } catch (e) { failed.push({ s, why: errText(e) }); }
    }
    await onChanged();
    setSaving(false); setAsking(false); setNote(""); setReason("correction");
    setResult(failed.length
      ? { ok: false, text: `Saved ${done} of ${changes.length} changes. Not saved: ${failed.map(f => `${labelOf(f.s)} (${f.why})`).join("; ")}` }
      : { ok: true, text: `${done} change${done === 1 ? "" : "s"} saved` });
  }

  const cellInput = (s: SkuRow, ri: number, ci: number) => {
    const v = draft[s.id] ?? String(s.stock);
    const changed = changes.includes(s);
    return (
      <input type="text" inputMode="numeric" pattern="[0-9]*" data-cell={`${ri}-${ci}`} aria-label={`Stock ${labelOf(s)}`} value={v}
        onChange={e => setCell(s.id, e.target.value)} onFocus={e => e.target.select()}
        onKeyDown={e => {
          if (e.key === "Enter") { e.preventDefault(); (root.current?.querySelector(`[data-cell="${ri + 1}-${ci}"]`) as HTMLInputElement | null)?.focus(); }
        }}
        style={{ width: 58, height: 30, textAlign: "center", fontWeight: 700, fontSize: 13, borderRadius: 6, border: `1px solid ${changed ? "var(--accent, #103562)" : "var(--border)"}`,
          background: changed ? "#fef9c3" : s.stock === 0 && !changed ? "#fef2f2" : s.stock <= threshold && !changed ? "#fffbeb" : "var(--bg-card)", color: color(valueOf(s)), padding: 0 }} />
    );
  };

  // ── no variants: one number ──
  if (groups.length === 0) {
    const s = live[0];
    return (
      <Shell root={root} saveBar={saveBar()}>
        {!s ? <p style={muted}>Nothing to count yet. Save the product first.</p> : (
          <label style={{ display: "flex", alignItems: "center", gap: 10, fontSize: 13 }}>
            <span style={{ fontWeight: 600 }}>In stock</span>
            <input type="text" inputMode="numeric" data-cell="0-0" aria-label="Stock" value={draft[s.id] ?? String(s.stock)} onChange={e => setCell(s.id, e.target.value)} onFocus={e => e.target.select()}
              style={{ width: 90, height: 38, fontSize: 18, fontWeight: 700, textAlign: "center", borderRadius: 8, border: `1px solid ${changes.includes(s) ? "var(--accent, #103562)" : "var(--border)"}`, background: changes.includes(s) ? "#fef9c3" : "var(--bg-card)", color: color(valueOf(s)) }} />
            {s.stock === 0 && !changes.includes(s) && <span style={{ color: "var(--danger)", fontWeight: 600, fontSize: 12 }}>Sold out</span>}
            {s.stock > 0 && s.stock <= threshold && !changes.includes(s) && <span style={{ color: "var(--warning, #f59e0b)", fontWeight: 600, fontSize: 12 }}>Low stock</span>}
          </label>
        )}
      </Shell>
    );
  }

  // ── two variants: the matrix ──
  if (groups.length === 2 && !asTable) {
    const [rg, cg] = groups;
    const cell = (r: number, c: number) => live.find(s => s.option_ids.includes(r) && s.option_ids.includes(c));
    const rowTotal = (r: number) => cg.options.reduce((n, c) => { const s = cell(r, c.id); return n + (s && !notSold(s) ? valueOf(s) : 0); }, 0);
    const colTotal = (c: number) => rg.options.reduce((n, r) => { const s = cell(r.id, c); return n + (s && !notSold(s) ? valueOf(s) : 0); }, 0);
    const grand = live.filter(s => !notSold(s)).reduce((n, s) => n + valueOf(s), 0);
    return (
      <Shell root={root} saveBar={saveBar()} head={<ViewToggle label="Table view" onClick={() => setAsTable(true)} />}>
        <div style={{ overflow: "auto", maxHeight: "min(62vh, 640px)", border: "1px solid var(--border)", borderRadius: 10 }} data-testid="stock-matrix" tabIndex={-1}>
          <table style={{ borderCollapse: "separate", borderSpacing: 0, fontSize: 12, width: "max-content", minWidth: "100%" }}>
            <thead>
              <tr>
                <th style={{ ...corner }}>{rg.name} <span style={{ color: "var(--text-muted)", fontWeight: 400 }}>↓ · {cg.name} →</span></th>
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
                    if (notSold(s)) {
                      const canResume = s.status === "paused";
                      return (
                        <td key={c.id} style={{ ...cellBox, background: "var(--bg-secondary)" }}>
                          <button type="button" data-testid="cell-paused" disabled={!canResume} onClick={() => pause(s, "active")}
                            title={canResume ? "Not sold. Click to sell this combination again" : "One of its options is paused (see Variants & choices)"}
                            style={{ ...dash, background: "none", border: "none", cursor: canResume ? "pointer" : "default", width: 58 }}>—</button>
                        </td>
                      );
                    }
                    return (
                      <td key={c.id} style={cellBox} className="sg-cell">
                        <div style={{ position: "relative", display: "inline-block" }}>
                          {cellInput(s, ri, ci)}
                          <span className="sg-dots" style={{ position: "absolute", top: -6, right: -8 }}>
                            <Menu label={`Actions for ${labelOf(s)}`} testId="cell-menu" style={{ fontSize: 13, padding: "0 3px", background: "var(--bg-card)", border: "1px solid var(--border)", borderRadius: 6 }}
                              items={[{ label: "Stop selling this combination", hint: "Keeps its stock", onSelect: () => pause(s, "paused") }]} />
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
        <style>{`.sg-dots{opacity:0;transition:opacity .1s}.sg-cell:hover .sg-dots,.sg-cell:focus-within .sg-dots{opacity:1}`}</style>
        <p style={{ ...muted, marginTop: 6 }}>Red: sold out. Orange: {threshold} or fewer left. A dash: not sold.</p>
      </Shell>
    );
  }

  // ── list / table: one row per combination ──
  const rows = live.map((s, i) => ({ s, i, text: labelOf(s).toLowerCase() })).filter(r => !filter.trim() || r.text.includes(filter.trim().toLowerCase()));
  const pages = Math.max(1, Math.ceil(rows.length / PAGE));
  const shown = rows.slice(page * PAGE, page * PAGE + PAGE);
  return (
    <Shell root={root} saveBar={saveBar()} head={groups.length === 2 ? <ViewToggle label="Matrix view" onClick={() => setAsTable(false)} /> : undefined}>
      {live.length > 12 && (
        <input className="admin-input" aria-label="Filter combinations" placeholder="Filter, e.g. 44mm or Black" value={filter} onChange={e => { setFilter(e.target.value); setPage(0); }}
          style={{ maxWidth: 260, fontSize: 12, height: 32, marginBottom: 8 }} data-testid="stock-filter" />
      )}
      <div style={{ overflow: "auto", maxHeight: 460, border: "1px solid var(--border)", borderRadius: 10 }} data-testid="stock-table" className="sg-table">
        <style>{`.sg-table td{padding:5px 10px !important}.sg-table th{padding:8px 10px !important}`}</style>
        <table className="admin-table" style={{ fontSize: 12 }}>
          <thead><tr>
            {groups.map(g => <th key={g.id} style={{ position: "sticky", top: 0, background: "var(--bg-card)", zIndex: 1 }}>{g.name}</th>)}
            <th style={{ width: 90, position: "sticky", top: 0, background: "var(--bg-card)", zIndex: 1 }}>In stock</th>
            <th style={{ position: "sticky", top: 0, background: "var(--bg-card)", zIndex: 1 }}>Status</th><th style={{ width: 36, position: "sticky", top: 0, background: "var(--bg-card)", zIndex: 1 }} />
          </tr></thead>
          <tbody>
            {shown.map(({ s, i }) => {
              const off = notSold(s);
              return (
                <tr key={s.id} data-testid="sku-row" style={{ opacity: off ? 0.6 : 1 }}>
                  {groups.map(g => <td key={g.id} style={{ fontWeight: 600 }}>{optionOf(g, s)?.label ?? "—"}</td>)}
                  <td>{off ? <span style={dash}>—</span> : cellInput(s, i + 1, 0)}</td>
                  <td>{off ? <span className="badge badge-pending">Not sold</span> : s.stock === 0 ? <span className="badge badge-cancelled">Sold out</span> : s.stock <= threshold ? <span className="badge badge-pending">Low</span> : <span className="badge badge-delivered">On sale</span>}</td>
                  <td><Menu label={`Actions for ${labelOf(s)}`} items={[s.status === "paused"
                    ? { label: "Sell this combination again", onSelect: () => pause(s, "active") }
                    : { label: "Stop selling this combination", hint: "Keeps its stock", onSelect: () => pause(s, "paused") }]} /></td>
                </tr>
              );
            })}
            {rows.length === 0 && <tr><td colSpan={groups.length + 3} style={{ textAlign: "center", color: "var(--text-muted)", padding: 14 }}>No combinations{filter ? " match" : " yet. Add options and save the product"}.</td></tr>}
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
    </Shell>
  );

  /** The one bar for every change, and the one reason dialog */
  function saveBar(): ReactNode {
    return (
      <>
        {result && <p role="alert" data-testid="save-result" style={{ fontSize: 12, marginTop: 8, color: result.ok ? "var(--success)" : "var(--danger)" }}>{result.text}</p>}
        {changes.length > 0 && (
          <div data-testid="save-bar" style={{ position: "sticky", bottom: 0, marginTop: 10, display: "flex", gap: 8, alignItems: "center", justifyContent: "space-between", padding: "8px 12px", background: "var(--bg-card)", border: "1px solid var(--accent, #103562)", borderRadius: 10, boxShadow: "0 -4px 14px rgba(0,0,0,.08)" }}>
            <span style={{ fontSize: 13, fontWeight: 600 }}>{changes.length} unsaved change{changes.length === 1 ? "" : "s"}</span>
            <span style={{ display: "flex", gap: 8 }}>
              <button type="button" className="btn-outline" style={{ fontSize: 12 }} onClick={() => setDraft({})}>Discard</button>
              <button type="button" className="btn-primary" style={{ fontSize: 12 }} data-testid="save-changes" onClick={() => setAsking(true)}>Save {changes.length} change{changes.length === 1 ? "" : "s"}</button>
            </span>
          </div>
        )}
        {typeof document !== "undefined" && createPortal(
          <Modal open={asking} onClose={() => !saving && setAsking(false)} maxWidth={420}>
            <div data-testid="adjust-dialog">
              <h3 style={{ fontSize: 16, fontWeight: 700, marginBottom: 4 }}>Why is the stock changing?</h3>
              <ul style={{ fontSize: 12, color: "var(--text-muted)", margin: "6px 0 12px", paddingLeft: 16, maxHeight: 130, overflowY: "auto" }}>
                {changes.map(s => <li key={s.id}>{labelOf(s)}: <b style={{ color: "var(--text)" }}>{s.stock}</b> → <b style={{ color: "var(--text)" }}>{draft[s.id]}</b></li>)}
              </ul>
              <label style={lbl}>Reason (for all {changes.length})</label>
              <select className="admin-input" value={reason} onChange={e => setReason(e.target.value)} aria-label="Reason">
                {REASONS.map(r => <option key={r.v} value={r.v}>{r.l}</option>)}
              </select>
              <label style={{ ...lbl, marginTop: 10 }}>Note (optional)</label>
              <input className="admin-input" value={note} maxLength={200} onChange={e => setNote(e.target.value)} placeholder="e.g. delivery from the supplier" />
              <div style={{ display: "flex", gap: 8, marginTop: 16 }}>
                <button type="button" className="btn-outline" style={{ flex: 1 }} disabled={saving} onClick={() => setAsking(false)}>Cancel</button>
                <button type="button" className="btn-primary" style={{ flex: 1 }} disabled={saving} data-testid="confirm-save" onClick={saveAll}>{saving ? "Saving…" : "Save"}</button>
              </div>
            </div>
          </Modal>, document.body)}
      </>
    );
  }
}

function Shell({ root, head, saveBar, children }: { root: React.RefObject<HTMLDivElement>; head?: ReactNode; saveBar: ReactNode; children: ReactNode }) {
  return (
    <div ref={root} style={{ marginTop: 10 }}>
      {head && <div style={{ display: "flex", justifyContent: "flex-end", marginBottom: 4 }}>{head}</div>}
      {children}
      {saveBar}
    </div>
  );
}

function ViewToggle({ label, onClick }: { label: string; onClick: () => void }) {
  return <button type="button" onClick={onClick} style={{ background: "none", border: "none", cursor: "pointer", fontSize: 11, color: "var(--text-muted)", textDecoration: "underline", padding: 0 }}>{label}</button>;
}

const muted: React.CSSProperties = { fontSize: 11, color: "var(--text-muted)" };
const lbl: React.CSSProperties = { display: "block", fontSize: 11, fontWeight: 600, color: "var(--text-muted)", marginBottom: 4 };
const dash: React.CSSProperties = { color: "var(--text-muted)", fontSize: 14, display: "inline-block", textAlign: "center" };
const corner: React.CSSProperties = { position: "sticky", top: 0, left: 0, zIndex: 3, background: "var(--bg-secondary)", textAlign: "left", padding: "8px 10px", borderBottom: "1px solid var(--border)", borderRight: "1px solid var(--border)", whiteSpace: "nowrap", fontWeight: 700 };
const colHead: React.CSSProperties = { position: "sticky", top: 0, zIndex: 2, background: "var(--bg-secondary)", padding: "8px 6px", borderBottom: "1px solid var(--border)", textAlign: "center", whiteSpace: "nowrap", fontWeight: 700, minWidth: 64 };
const rowHead: React.CSSProperties = { position: "sticky", left: 0, zIndex: 1, background: "var(--bg-secondary)", textAlign: "left", padding: "4px 10px", borderBottom: "1px solid var(--border)", borderRight: "1px solid var(--border)", whiteSpace: "nowrap", fontWeight: 600, minWidth: 90 };
const cellBox: React.CSSProperties = { padding: "4px 3px", textAlign: "center", borderBottom: "1px solid var(--border)" };
