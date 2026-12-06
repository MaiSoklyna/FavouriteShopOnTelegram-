"use client";

/**
 * StockPanel — a saved product's stock (migration 043).
 *
 *  - Counted in stock: one row per combination (SKU): combination, stock, low-stock warning and status; the code is automatic and read-only. Changing a number
 *    asks for a reason; every change goes to the stock history.
 *  - Made to order: nothing is counted. A daily limit, "Sold out today" and how many were ordered today.
 *  - Preparation time ("order ahead") for both.
 */

import { useCallback, useEffect, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { api } from "@/lib/api";
import { Modal } from "@/components/ui/Modal";
import { errText, leadLabel } from "@/lib/stock";

/** Dialogs are drawn on the page itself, not inside the product form (which scrolls and clips). */
const Portal = ({ children }: { children: ReactNode }) => (typeof document === "undefined" ? null : createPortal(children, document.body));

interface SkuRow {
  id: string; sku_code: string; status: "active" | "paused" | "retired"; stock: number;
  option_ids: number[]; label: string | null;
}
interface StockView {
  id: number; name: string; stock_mode: "stocked" | "made_to_order";
  daily_limit: number | null; sold_out_today: boolean; low_stock_threshold: number;
  lead_time_minutes: number | null; shop_default_lead_time_minutes: number | null;
  sold_today?: number; skus: SkuRow[]; combinations?: number;
}
interface Movement {
  id: number; created_at: string; sku_code: string | null; change: number; stock_after: number;
  reason: string; order_code?: string | null; actor_type?: string; actor_id?: number | null; note?: string | null;
}

const REASONS: { v: string; l: string }[] = [
  { v: "correction", l: "Correction (recount)" }, { v: "restock", l: "Restock (new delivery)" },
  { v: "damaged", l: "Damaged" }, { v: "lost", l: "Lost" }, { v: "returned", l: "Returned by a customer" },
];
const REASON_LABEL: Record<string, string> = {
  sale: "Sale", order_cancelled: "Order cancelled", restock: "Restock", correction: "Correction", damaged: "Damaged",
  lost: "Lost", returned: "Returned", import: "Import", opening_balance: "Starting stock", closing_balance: "Written off",
};

interface Props {
  productId: number;
  /** Called after something changed that the product list should show (e.g. the stock total) */
  onChanged?: () => void;
}

export function StockPanel({ productId, onChanged }: Props) {
  const [view, setView] = useState<StockView | null>(null);
  const [tab, setTab] = useState<"stock" | "history">("stock");
  const [error, setError] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [adjust, setAdjust] = useState<{ sku: SkuRow; to: number } | null>(null);
  const [reason, setReason] = useState("correction");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [codeDraft, setCodeDraft] = useState<Record<string, string>>({});
  const [leadValue, setLeadValue] = useState("");
  const [leadUnit, setLeadUnit] = useState<"hours" | "days">("hours");
  const [limitDraft, setLimitDraft] = useState("");
  const [confirmStop, setConfirmStop] = useState<{ left: number } | null>(null);

  const load = useCallback(async () => {
    try {
      const v = await api.get<StockView>(`/products/${productId}/stock`);
      setView(v); setError(null);
      setLimitDraft(v.daily_limit ? String(v.daily_limit) : "");
      const m = v.lead_time_minutes;
      if (m) { const days = m % 1440 === 0; setLeadUnit(days ? "days" : "hours"); setLeadValue(String(days ? m / 1440 : m / 60)); }
      else setLeadValue("");
    } catch (e) { setError(errText(e, "Could not load the stock")); }
  }, [productId]);
  useEffect(() => { setView(null); load(); }, [load]);

  const flash = (m: string) => { setMsg(m); setTimeout(() => setMsg(null), 2500); };

  async function patchSettings(body: Record<string, unknown>, done?: string) {
    setBusy(true); setError(null);
    try { await api.patch(`/products/${productId}/stock-settings`, body); await load(); if (done) flash(done); onChanged?.(); return true; }
    catch (e) { setError(errText(e)); return false; }
    finally { setBusy(false); }
  }

  async function submitAdjust() {
    if (!adjust) return;
    setBusy(true); setError(null);
    try {
      await api.post(`/products/${productId}/skus/${adjust.sku.id}/adjust`, { new_count: adjust.to, reason, note: note.trim() || undefined });
      setAdjust(null); setNote(""); setReason("correction"); setDraft(d => { const n = { ...d }; delete n[adjust.sku.id]; return n; });
      await load(); flash("Stock updated"); onChanged?.();
    } catch (e) { setError(errText(e)); }
    finally { setBusy(false); }
  }

  async function skuPatch(sku: SkuRow, body: Record<string, unknown>) {
    setError(null);
    try { await api.patch(`/products/${productId}/skus/${sku.id}`, body); await load(); return true; }
    catch (e) {
      const t = errText(e);
      setError(/locked/i.test(t) ? `${sku.sku_code}: ${t}` : t);
      setCodeDraft(d => { const n = { ...d }; delete n[sku.id]; return n; });
      return false;
    }
  }

  async function saveLead() {
    const n = Number(leadValue);
    if (!leadValue.trim()) { await patchSettings({ clear_lead_time: true }, "Preparation time cleared"); return; }
    if (!(n >= 0)) { setError("Enter a number of hours or days"); return; }
    await patchSettings({ lead_time_minutes: Math.round(n * (leadUnit === "days" ? 1440 : 60)) }, "Preparation time saved");
  }

  async function switchMode() {
    if (!view) return;
    const to = view.stock_mode === "stocked" ? "made_to_order" : "stocked";
    setBusy(true); setError(null);
    try {
      await api.patch(`/products/${productId}/stock-settings`, { stock_mode: to });
      await load(); onChanged?.();
    } catch (e) {
      const t = errText(e);
      const m = t.match(/(\d+) in stock would be written off/);
      if (m) setConfirmStop({ left: +m[1] }); else setError(t);
    } finally { setBusy(false); }
  }

  if (!view) return <p style={{ fontSize: 12, color: error ? "var(--danger)" : "var(--text-muted)" }}>{error || "Loading stock…"}</p>;
  const mto = view.stock_mode === "made_to_order";

  return (
    <div style={{ border: "1px solid var(--border)", borderRadius: 12, padding: 12 }} data-testid="stock-panel">
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <div>
          <p style={{ fontSize: 14, fontWeight: 700, color: "var(--text)" }}>Stock</p>
          <p style={{ fontSize: 12, color: "var(--text-muted)" }}>{mto ? "Made to order: nothing is counted." : `${view.skus.length} item${view.skus.length === 1 ? "" : "s"} counted in stock.`}</p>
        </div>
        <div style={{ display: "flex", gap: 4 }}>
          {(["stock", "history"] as const).map(t => (
            <button key={t} type="button" onClick={() => setTab(t)} className={tab === t ? "btn-primary" : "btn-outline"} style={{ fontSize: 12, padding: "4px 12px" }}>
              {t === "stock" ? "Stock" : "Stock history"}
            </button>
          ))}
        </div>
      </div>

      {error && <p role="alert" style={{ fontSize: 12, color: "var(--danger)", marginTop: 8 }} data-testid="stock-error">{error}</p>}
      {msg && <p style={{ fontSize: 12, color: "var(--success)", marginTop: 8 }}>{msg}</p>}

      {tab === "history" ? <History productId={productId} skus={view.skus} /> : (
        <>
          {!mto && (
            <div style={{ overflowX: "auto", marginTop: 10 }}>
              <table className="admin-table" style={{ fontSize: 12 }}>
                <thead><tr><th>Variant combination</th><th style={{ width: 110 }}>Stock</th><th>Low-stock warning</th><th>Status</th><th /></tr></thead>
                <tbody>
                  {view.skus.map(s => {
                    const low = s.stock > 0 && s.stock <= view.low_stock_threshold;
                    const value = draft[s.id] ?? String(s.stock);
                    const changed = value !== "" && Number(value) !== s.stock;
                    return (
                      <tr key={s.id} data-testid="sku-row" style={{ opacity: s.status === "paused" ? 0.6 : 1 }}>
                        <td>
                          <span style={{ fontWeight: 600 }}>{s.label || view.name}</span>
                          {/* The code is made by the system. Shown for reference only. */}
                          <span title="Made automatically" style={{ display: "block", fontFamily: "monospace", fontSize: 10, color: "var(--text-muted)" }} data-testid="sku-code">{s.sku_code}</span>
                        </td>
                        <td>
                          <div style={{ display: "flex", gap: 4, alignItems: "center" }}>
                            <input type="number" min={0} className="admin-input" aria-label={`Stock ${s.label || ""}`} value={value}
                              style={{ width: 64, height: 28, padding: "4px 6px", fontWeight: 700, color: s.stock === 0 ? "var(--danger)" : low ? "var(--warning, #f59e0b)" : "var(--text)" }}
                              onChange={e => setDraft(d => ({ ...d, [s.id]: e.target.value }))}
                              onKeyDown={e => { if (e.key === "Enter" && changed) setAdjust({ sku: s, to: Number(value) }); }} />
                            {changed && <button type="button" className="btn-primary" style={{ fontSize: 11, padding: "3px 8px" }} onClick={() => setAdjust({ sku: s, to: Number(value) })}>Set</button>}
                          </div>
                          {!changed && s.stock === 0 && <span style={{ fontSize: 10, color: "var(--danger)", fontWeight: 600 }}>Sold out</span>}
                          {!changed && low && <span style={{ fontSize: 10, color: "var(--warning, #f59e0b)", fontWeight: 600 }}>Low stock</span>}
                        </td>
                        <td style={{ color: "var(--text-muted)" }}>{view.low_stock_threshold > 0 ? `at ${view.low_stock_threshold} or fewer` : "off"}</td>
                        <td>{s.status === "paused" ? <span className="badge badge-pending">Not sold</span> : <span className="badge badge-delivered">On sale</span>}</td>
                        <td><button type="button" className="btn-outline" style={{ fontSize: 11, padding: "3px 8px" }}
                          onClick={() => skuPatch(s, { status: s.status === "paused" ? "active" : "paused" })}>{s.status === "paused" ? "Resume" : "Pause"}</button></td>
                      </tr>
                    );
                  })}
                  {view.skus.length === 0 && <tr><td colSpan={5} style={{ textAlign: "center", color: "var(--text-muted)", padding: 14 }}>No items yet. Add options and save the product.</td></tr>}
                </tbody>
              </table>
              <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, marginTop: 8 }}>
                Low-stock warning at
                <input type="number" min={0} className="admin-input" style={{ width: 60, height: 28, padding: "4px 6px" }} defaultValue={view.low_stock_threshold}
                  onBlur={e => { const n = Number(e.target.value); if (n >= 0 && n !== view.low_stock_threshold) patchSettings({ low_stock_threshold: n }, "Saved"); }} />
                or fewer (0 = off)
              </label>
              {view.skus.length > 0 && (
                <details style={{ marginTop: 10, fontSize: 12 }} data-testid="sku-advanced">
                  <summary style={{ cursor: "pointer", color: "var(--text-muted)" }}>Advanced settings</summary>
                  <p style={{ color: "var(--text-muted)", margin: "6px 0" }}>
                    SKU codes are made automatically from the product and its options (for example TSH-RED-S) and follow renames until the first sale or stock change.
                    You only need to change one if you already use your own codes.
                  </p>
                  {view.skus.map(s => (
                    <label key={s.id} style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 4 }}>
                      <span style={{ width: 150 }}>{s.label || view.name}</span>
                      <input className="admin-input" aria-label={`SKU code ${s.label || ""}`} style={{ fontFamily: "monospace", fontSize: 11, padding: "4px 6px", height: 28, width: 170 }}
                        value={codeDraft[s.id] ?? s.sku_code} onChange={e => setCodeDraft(d => ({ ...d, [s.id]: e.target.value }))}
                        onBlur={() => { const c = codeDraft[s.id]; if (c != null && c.trim() && c !== s.sku_code) skuPatch(s, { sku_code: c }); else setCodeDraft(d => { const n = { ...d }; delete n[s.id]; return n; }); }}
                        onKeyDown={e => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }} />
                    </label>
                  ))}
                </details>
              )}
            </div>
          )}

          {mto && (
            <div style={{ display: "grid", gap: 10, marginTop: 10 }} data-testid="mto-panel">
              <div style={{ display: "flex", gap: 12, alignItems: "center", flexWrap: "wrap" }}>
                <label style={{ fontSize: 12 }}>Daily limit
                  <input type="number" min={1} className="admin-input" placeholder="No limit" style={{ width: 100, marginLeft: 6, height: 30, padding: "4px 8px" }}
                    value={limitDraft} onChange={e => setLimitDraft(e.target.value)}
                    onBlur={() => { const n = Number(limitDraft); if (!limitDraft.trim()) { if (view.daily_limit) patchSettings({ clear_daily_limit: true }, "Daily limit removed"); } else if (n >= 1 && n !== view.daily_limit) patchSettings({ daily_limit: n }, "Daily limit saved"); }} />
                </label>
                <span style={{ fontSize: 12, color: "var(--text-muted)" }}>Ordered today: <b style={{ color: "var(--text)" }}>{view.sold_today ?? 0}</b>{view.daily_limit ? ` of ${view.daily_limit}` : ""}</span>
              </div>
              <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13, cursor: "pointer" }}>
                <span role="switch" aria-checked={view.sold_out_today} onClick={() => !busy && patchSettings({ sold_out_today: !view.sold_out_today })}
                  style={{ width: 40, height: 22, borderRadius: 11, background: view.sold_out_today ? "var(--danger)" : "#d1d5db", position: "relative", display: "inline-block", transition: "background .2s" }}>
                  <span style={{ width: 18, height: 18, borderRadius: "50%", background: "#fff", position: "absolute", top: 2, left: view.sold_out_today ? 20 : 2, transition: "left .2s" }} />
                </span>
                Sold out today <span style={{ fontSize: 11, color: "var(--text-muted)" }}>(back on sale tomorrow)</span>
              </label>
            </div>
          )}

          <div style={{ marginTop: 12, display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
            <label style={{ fontSize: 12 }}>Order ahead
              <input type="number" min={0} step="0.5" className="admin-input" style={{ width: 80, margin: "0 6px", height: 30, padding: "4px 8px" }}
                value={leadValue} placeholder={view.shop_default_lead_time_minutes ? leadLabel(view.shop_default_lead_time_minutes).split(" ")[0] : "none"}
                onChange={e => setLeadValue(e.target.value)} onBlur={saveLead} />
            </label>
            <select className="admin-input" aria-label="Unit" style={{ width: 90, height: 30, padding: "4px 8px", fontSize: 12 }} value={leadUnit} onChange={e => setLeadUnit(e.target.value as "hours" | "days")} onBlur={saveLead}>
              <option value="hours">hours</option><option value="days">days</option>
            </select>
            <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
              {view.lead_time_minutes ? `Customers see “Order ${leadLabel(view.lead_time_minutes)} ahead”.` : view.shop_default_lead_time_minutes ? `Empty = the shop's default (${leadLabel(view.shop_default_lead_time_minutes)}).` : "Empty = no notice needed."}
            </span>
          </div>

          <p style={{ marginTop: 12 }}>
            <button type="button" disabled={busy} onClick={switchMode} style={{ background: "none", border: "none", cursor: "pointer", fontSize: 12, textDecoration: "underline", color: "var(--accent, #103562)", padding: 0 }}>
              {mto ? "Count this product's stock instead" : "Stop counting stock (made to order)"}
            </button>
          </p>
        </>
      )}

      {/* Reason for a stock change */}
      <Portal><Modal open={!!adjust} onClose={() => setAdjust(null)} maxWidth={400}>
        {adjust && (
          <div data-testid="adjust-dialog">
            <h3 style={{ fontSize: 16, fontWeight: 700, marginBottom: 4 }}>Change the stock</h3>
            <p style={{ fontSize: 13, color: "var(--text-muted)", marginBottom: 12 }}>
              {adjust.sku.label || view.name}: <b style={{ color: "var(--text)" }}>{adjust.sku.stock}</b> → <b style={{ color: "var(--text)" }}>{adjust.to}</b>
              {" "}({adjust.to - adjust.sku.stock > 0 ? "+" : ""}{adjust.to - adjust.sku.stock})
            </p>
            <label style={lbl}>Why?</label>
            <select className="admin-input" value={reason} onChange={e => setReason(e.target.value)} aria-label="Reason">
              {REASONS.map(r => <option key={r.v} value={r.v}>{r.l}</option>)}
            </select>
            <label style={{ ...lbl, marginTop: 10 }}>Note (optional)</label>
            <input className="admin-input" value={note} maxLength={200} onChange={e => setNote(e.target.value)} placeholder="e.g. delivery from the supplier" />
            {error && <p role="alert" style={{ fontSize: 12, color: "var(--danger)", marginTop: 8 }}>{error}</p>}
            <div style={{ display: "flex", gap: 8, marginTop: 16 }}>
              <button type="button" className="btn-outline" style={{ flex: 1 }} onClick={() => { setAdjust(null); setError(null); }}>Cancel</button>
              <button type="button" className="btn-primary" style={{ flex: 1 }} disabled={busy} onClick={submitAdjust}>{busy ? "Saving…" : "Save"}</button>
            </div>
          </div>
        )}
      </Modal></Portal>

      {/* Stop counting: the stock left is written off */}
      <Portal><Modal open={!!confirmStop} onClose={() => setConfirmStop(null)} maxWidth={400}>
        {confirmStop && (
          <div style={{ textAlign: "center" }}>
            <h3 style={{ fontSize: 16, fontWeight: 700, marginBottom: 8 }}>Stop counting this product?</h3>
            <p style={{ fontSize: 13, color: "var(--text-muted)", marginBottom: 16 }}>
              {confirmStop.left} in stock will be written off, and its options become choices. You can count stock again later; it starts from 0.
            </p>
            <div style={{ display: "flex", gap: 8 }}>
              <button type="button" className="btn-outline" style={{ flex: 1 }} onClick={() => setConfirmStop(null)}>Cancel</button>
              <button type="button" className="btn-primary" style={{ flex: 1 }} onClick={async () => { setConfirmStop(null); await patchSettings({ stock_mode: "made_to_order", confirm_write_off: true }); }}>Write off and stop counting</button>
            </div>
          </div>
        )}
      </Modal></Portal>
    </div>
  );
}

function History({ productId, skus }: { productId: number; skus: SkuRow[] }) {
  const PAGE = 15;
  const [rows, setRows] = useState<Movement[]>([]);
  const [offset, setOffset] = useState(0);
  const [skuId, setSkuId] = useState("");
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    setLoading(true);
    api.get<{ items: Movement[] }>(`/products/${productId}/stock-history`, { params: { limit: PAGE + 1, offset, sku_id: skuId || undefined } })
      .then(r => { setRows(r.items); setErr(null); })
      .catch(e => setErr(errText(e, "Could not load the history")))
      .finally(() => setLoading(false));
  }, [productId, offset, skuId]);

  const more = rows.length > PAGE;
  const shown = rows.slice(0, PAGE);
  const when = (iso: string) => { const d = new Date(iso); return isNaN(+d) ? iso : d.toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }); };

  return (
    <div style={{ marginTop: 10 }} data-testid="stock-history">
      {skus.length > 1 && (
        <select className="admin-input" aria-label="Item" style={{ maxWidth: 220, fontSize: 12, marginBottom: 8 }} value={skuId} onChange={e => { setSkuId(e.target.value); setOffset(0); }}>
          <option value="">All items</option>
          {skus.map(s => <option key={s.id} value={s.id}>{s.label || s.sku_code}</option>)}
        </select>
      )}
      {err && <p style={{ fontSize: 12, color: "var(--danger)" }}>{err}</p>}
      <div style={{ overflowX: "auto" }}>
        <table className="admin-table" style={{ fontSize: 12 }}>
          <thead><tr><th>When</th><th>Item</th><th>Change</th><th style={{ whiteSpace: "nowrap" }}>Stock after</th><th>Why</th><th>Order</th><th>By</th></tr></thead>
          <tbody>
            {shown.map(m => (
              <tr key={m.id}>
                <td style={{ whiteSpace: "nowrap" }}>{when(m.created_at)}</td>
                <td style={{ fontFamily: "monospace", fontSize: 11, whiteSpace: "nowrap" }}>{m.sku_code || "—"}</td>
                <td style={{ fontWeight: 700, color: m.change < 0 ? "var(--danger)" : m.change > 0 ? "var(--success)" : "var(--text-muted)" }}>{m.change > 0 ? "+" : ""}{m.change}</td>
                <td>{m.stock_after}</td>
                <td style={{ minWidth: 120 }}>{REASON_LABEL[m.reason] || m.reason}{m.note && m.note.toLowerCase() !== (REASON_LABEL[m.reason] || "").toLowerCase() ? <div style={{ color: "var(--text-muted)", fontSize: 11 }}>{m.note}</div> : null}</td>
                <td style={{ fontFamily: "monospace", fontSize: 11, whiteSpace: "nowrap" }}>{m.order_code || "—"}</td>
                <td style={{ color: "var(--text-muted)", whiteSpace: "nowrap" }}>{m.actor_type || "system"}</td>
              </tr>
            ))}
            {!loading && shown.length === 0 && <tr><td colSpan={7} style={{ textAlign: "center", color: "var(--text-muted)", padding: 14 }}>No stock changes yet.</td></tr>}
          </tbody>
        </table>
      </div>
      <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 8 }}>
        <button type="button" className="btn-outline" style={{ fontSize: 12 }} disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))}>Newer</button>
        <button type="button" className="btn-outline" style={{ fontSize: 12 }} disabled={!more} onClick={() => setOffset(offset + PAGE)}>Older</button>
      </div>
    </div>
  );
}

const lbl: React.CSSProperties = { display: "block", fontSize: 11, fontWeight: 600, color: "var(--text-muted)", marginBottom: 4 };
