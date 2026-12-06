"use client";

/**
 * The two stock tabs of a saved product (migration 043).
 *
 *  - InventoryPanel (daily use): how many are left (StockGrid: one number, a list, a matrix or a table),
 *    the low-stock warning, and the stock history. For a made-to-order product: its status, how many were
 *    ordered today and the "Sold out today" switch.
 *  - AdvancedPanel (rarely): counted or made to order, daily limit, order ahead, and the SKU codes (made
 *    automatically, read-only; editing is a disclosure here).
 *
 * Both read GET /products/{id}/stock and GET /products/{id} (for the variant groups).
 */

import { useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { api } from "@/lib/api";
import { Modal } from "@/components/ui/Modal";
import { StockGrid } from "@/components/admin/StockMatrix";
import { errText, leadLabel, type SkuRow, type StockGroup, type StockView } from "@/lib/stock";

interface Movement {
  id: number; created_at: string; sku_id?: string | null; sku_code: string | null; change: number; stock_after: number;
  reason: string; order_code?: string | null; actor_type?: string; actor_id?: number | null; note?: string | null;
}

const REASON_LABEL: Record<string, string> = {
  sale: "Sale", order_cancelled: "Order cancelled", restock: "Restock", correction: "Correction", damaged: "Damaged",
  lost: "Lost", returned: "Returned", import: "Import", opening_balance: "Starting stock", closing_balance: "Written off",
};

interface Props {
  productId: number;
  /** Called after something changed that the product list should show (e.g. the stock total) */
  onChanged?: () => void;
  /** Made-to-order Inventory tab: "More in Advanced" */
  onOpenAdvanced?: () => void;
}

/** The stock view plus the saved variant groups (the ones counted in stock), reloaded after every change */
function useStock(productId: number) {
  const [view, setView] = useState<StockView | null>(null);
  const [groups, setGroups] = useState<StockGroup[]>([]);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [v, p] = await Promise.all([
        api.get<StockView>(`/products/${productId}/stock`),
        api.get<{ variants?: { id: number; group_name: string; kind?: string; sort_order?: number; options?: { id: number; label: string; status?: string }[] }[] }>(`/products/${productId}`),
      ]);
      setView(v); setError(null);
      setGroups((p.variants || []).filter(g => (g.kind ?? "variant") === "variant")
        .sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0))
        .map(g => ({ id: g.id, name: g.group_name, options: (g.options || []).filter(o => o.status !== "retired").map(o => ({ id: o.id, label: o.label, status: o.status === "paused" ? "paused" as const : "active" as const })) })));
    } catch (e) { setError(errText(e, "Could not load the stock")); }
  }, [productId]);
  useEffect(() => { setView(null); load(); }, [load]);
  return { view, groups, error, setError, load };
}

async function patchSettings(productId: number, body: Record<string, unknown>) {
  await api.patch(`/products/${productId}/stock-settings`, body);
}

// ═══════════════════════════════════════════════════════════════
//  Inventory tab
// ═══════════════════════════════════════════════════════════════

export function InventoryPanel({ productId, onChanged, onOpenAdvanced }: Props) {
  const { view, groups, error, setError, load } = useStock(productId);
  const [tab, setTab] = useState<"stock" | "history">("stock");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  if (!view) return <p style={{ fontSize: 12, color: error ? "var(--danger)" : "var(--text-muted)" }}>{error || "Loading stock…"}</p>;
  const mto = view.stock_mode === "made_to_order";
  const live = view.skus.filter(s => s.status !== "retired");
  const activeSkus = live.filter(s => s.status === "active");
  const inStock = view.available_quantity ?? activeSkus.reduce((n, s) => n + s.stock, 0);
  const held = view.reserved_quantity ?? activeSkus.reduce((n, s) => n + (s.reserved_quantity ?? 0), 0);
  const flash = (m: string) => { setMsg(m); setTimeout(() => setMsg(null), 2500); };

  async function toggleSoldOut() {
    setBusy(true); setError(null);
    try { await patchSettings(productId, { sold_out_today: !view!.sold_out_today }); await load(); onChanged?.(); }
    catch (e) { setError(errText(e)); } finally { setBusy(false); }
  }

  return (
    <div data-testid="inventory-panel">
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <div>
          <p style={{ fontSize: 14, fontWeight: 700, color: "var(--text)" }}>{mto ? "Made to order" : "Stock"}</p>
          {!mto && <p style={{ fontSize: 12, color: "var(--text-muted)" }}>{`${inStock} available${held > 0 ? ` · ${held} reserved` : ""}${live.length > 1 ? ` across ${live.length} combinations` : ""}.`}</p>}
        </div>
        {!mto && (
          <div style={{ display: "flex", gap: 4 }}>
            {(["stock", "history"] as const).map(t => (
              <button key={t} type="button" onClick={() => setTab(t)} className={tab === t ? "btn-primary" : "btn-outline"} style={{ fontSize: 12, padding: "4px 12px" }}>
                {t === "stock" ? "Stock" : "History"}
              </button>
            ))}
          </div>
        )}
      </div>

      {error && <p role="alert" style={{ fontSize: 12, color: "var(--danger)", marginTop: 8 }} data-testid="stock-error">{error}</p>}
      {msg && <p style={{ fontSize: 12, color: "var(--success)", marginTop: 8 }}>{msg}</p>}

      {mto ? (
        <div style={{ display: "grid", gap: 12, marginTop: 12 }} data-testid="mto-panel">
          <p style={{ fontSize: 13 }}>
            <b>{view.sold_today ?? 0}</b> sold today{view.daily_limit ? <> of <b>{view.daily_limit}</b></> : <span style={{ color: "var(--text-muted)" }}> · no daily limit</span>}
            {view.daily_limit && (view.sold_today ?? 0) >= view.daily_limit && <span style={{ color: "var(--danger)", fontWeight: 600 }}> · fully booked</span>}
          </p>
          <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13, cursor: "pointer" }}>
            <span role="switch" aria-checked={view.sold_out_today} aria-label="Sold out today" tabIndex={0} onClick={() => !busy && toggleSoldOut()}
              onKeyDown={e => { if (e.key === " " || e.key === "Enter") { e.preventDefault(); if (!busy) toggleSoldOut(); } }}
              style={{ width: 40, height: 22, borderRadius: 11, background: view.sold_out_today ? "var(--danger)" : "#d1d5db", position: "relative", display: "inline-block", transition: "background .2s" }}>
              <span style={{ width: 18, height: 18, borderRadius: "50%", background: "#fff", position: "absolute", top: 2, left: view.sold_out_today ? 20 : 2, transition: "left .2s" }} />
            </span>
            Sold out today <span style={{ fontSize: 11, color: "var(--text-muted)" }}>(back on sale tomorrow)</span>
          </label>
          {onOpenAdvanced && <button type="button" onClick={onOpenAdvanced} style={{ ...linkBtn, justifySelf: "start" }}>More in Advanced (daily limit, order ahead)</button>}
        </div>
      ) : tab === "history" ? <History productId={productId} skus={view.skus} /> : (
        <>
          <StockGrid productId={productId} productName={view.name} groups={groups} skus={view.skus} threshold={view.low_stock_threshold}
            onChanged={async () => { await load(); onChanged?.(); }} />
          <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, marginTop: 12, flexWrap: "wrap" }}>
            Warn me when stock is
            <input type="number" min={0} className="admin-input" style={{ width: 60, height: 28, padding: "4px 6px" }} defaultValue={view.low_stock_threshold} aria-label="Low-stock warning"
              onBlur={async e => {
                const n = Number(e.target.value);
                if (n >= 0 && n !== view.low_stock_threshold) { try { await patchSettings(productId, { low_stock_threshold: n }); await load(); flash("Saved"); } catch (er) { setError(errText(er)); } }
              }} />
            or fewer <span style={{ color: "var(--text-muted)" }}>(0 = off)</span>
          </label>
        </>
      )}
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════
//  Advanced tab
// ═══════════════════════════════════════════════════════════════

export function AdvancedPanel({ productId, onChanged }: Props) {
  const { view, error, setError, load } = useStock(productId);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [leadValue, setLeadValue] = useState("");
  const [leadUnit, setLeadUnit] = useState<"hours" | "days">("hours");
  const [limitDraft, setLimitDraft] = useState("");
  const [confirmStop, setConfirmStop] = useState<{ left: number } | null>(null);
  const [editCodes, setEditCodes] = useState(false);
  const [codeDraft, setCodeDraft] = useState<Record<string, string>>({});

  useEffect(() => {
    if (!view) return;
    setLimitDraft(view.daily_limit ? String(view.daily_limit) : "");
    const m = view.lead_time_minutes;
    if (m) { const days = m % 1440 === 0; setLeadUnit(days ? "days" : "hours"); setLeadValue(String(days ? m / 1440 : m / 60)); } else setLeadValue("");
  }, [view]);

  if (!view) return <p style={{ fontSize: 12, color: error ? "var(--danger)" : "var(--text-muted)" }}>{error || "Loading…"}</p>;
  const mto = view.stock_mode === "made_to_order";
  const flash = (m: string) => { setMsg(m); setTimeout(() => setMsg(null), 2500); };

  async function settings(body: Record<string, unknown>, done?: string) {
    setBusy(true); setError(null);
    try { await patchSettings(productId, body); await load(); if (done) flash(done); onChanged?.(); return true; }
    catch (e) { setError(errText(e)); return false; } finally { setBusy(false); }
  }

  async function saveLead() {
    const n = Number(leadValue);
    if (!leadValue.trim()) { if (view!.lead_time_minutes) await settings({ clear_lead_time: true }, "Order ahead cleared"); return; }
    if (!(n >= 0)) { setError("Enter a number of hours or days"); return; }
    const minutes = Math.round(n * (leadUnit === "days" ? 1440 : 60));
    if (minutes !== view!.lead_time_minutes) await settings({ lead_time_minutes: minutes }, "Order ahead saved");
  }

  async function switchMode() {
    const to = mto ? "stocked" : "made_to_order";
    setBusy(true); setError(null);
    try { await patchSettings(productId, { stock_mode: to }); await load(); onChanged?.(); }
    catch (e) {
      const t = errText(e);
      const m = t.match(/(\d+) in stock would be written off/);
      if (m) setConfirmStop({ left: +m[1] }); else setError(t);
    } finally { setBusy(false); }
  }

  async function saveThreshold(s: SkuRow, raw: string) {
    const own = s.low_stock_threshold ?? null;
    setError(null);
    try {
      if (!raw.trim()) { if (own !== null) { await api.patch(`/products/${productId}/skus/${s.id}`, { clear_low_stock_threshold: true }); await load(); flash("Warning level reset to the product's"); } return; }
      const n = Number(raw);
      if (!(n >= 0) || !Number.isInteger(n)) { setError("Enter a whole number (0 = no warning)"); return; }
      if (n !== own) { await api.patch(`/products/${productId}/skus/${s.id}`, { low_stock_threshold: n }); await load(); flash("Warning level saved"); }
    } catch (e) { setError(`${s.label || view!.name}: ${errText(e)}`); }
  }

  async function saveCode(s: SkuRow) {
    const c = codeDraft[s.id];
    setCodeDraft(d => { const n = { ...d }; delete n[s.id]; return n; });
    if (c == null || !c.trim() || c === s.sku_code) return;
    setError(null);
    try { await api.patch(`/products/${productId}/skus/${s.id}`, { sku_code: c }); await load(); flash("Code saved"); }
    catch (e) { setError(`${s.label || view!.name}: ${errText(e)}`); }
  }

  return (
    <div style={{ display: "grid", gap: 18 }} data-testid="advanced-panel">
      {error && <p role="alert" style={{ fontSize: 12, color: "var(--danger)" }} data-testid="stock-error">{error}</p>}
      {msg && <p role="status" style={{ fontSize: 12, color: "var(--success)" }}>{msg}</p>}
      <p style={{ ...muted, margin: 0 }}>These settings save as you change them. The Save button is only for the product's details, price and options.</p>

      <section>
        <h4 style={h4}>Stock counting</h4>
        <p style={muted}>{mto ? "Made to order: nothing is counted (cakes, drinks, meals, custom work)." : "Counted in stock: every combination has its own number."}</p>
        <button type="button" disabled={busy} onClick={switchMode} style={linkBtn}>{mto ? "Count this product's stock instead" : "Stop counting stock (made to order)"}</button>
        {mto && (
          <div style={{ display: "flex", gap: 12, alignItems: "center", flexWrap: "wrap", marginTop: 10 }}>
            <label style={{ fontSize: 12 }}>Daily limit
              <input type="number" min={1} className="admin-input" placeholder="No limit" style={{ width: 100, marginLeft: 6, height: 30, padding: "4px 8px" }}
                value={limitDraft} onChange={e => setLimitDraft(e.target.value)}
                onBlur={() => { const n = Number(limitDraft); if (!limitDraft.trim()) { if (view.daily_limit) settings({ clear_daily_limit: true }, "Daily limit removed"); } else if (n >= 1 && n !== view.daily_limit) settings({ daily_limit: n }, "Daily limit saved"); }} />
            </label>
            <span style={muted}>Sold today: <b style={{ color: "var(--text)" }}>{view.sold_today ?? 0}</b>{view.daily_limit ? ` of ${view.daily_limit}` : ""}</span>
            <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12, cursor: "pointer" }}>
              <input type="checkbox" checked={view.sold_out_today} disabled={busy} onChange={() => settings({ sold_out_today: !view.sold_out_today })} /> Sold out today
            </label>
          </div>
        )}
      </section>

      <section>
        <h4 style={h4}>Order ahead</h4>
        <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
          <input type="number" min={0} step="0.5" className="admin-input" aria-label="Order ahead" style={{ width: 80, height: 30, padding: "4px 8px" }}
            value={leadValue} placeholder={view.shop_default_lead_time_minutes ? leadLabel(view.shop_default_lead_time_minutes).split(" ")[0] : "none"}
            onChange={e => setLeadValue(e.target.value)} onBlur={saveLead} />
          <select className="admin-input" aria-label="Unit" style={{ width: 90, height: 30, padding: "4px 8px", fontSize: 12 }} value={leadUnit} onChange={e => setLeadUnit(e.target.value as "hours" | "days")} onBlur={saveLead}>
            <option value="hours">hours</option><option value="days">days</option>
          </select>
          <span style={muted}>
            {view.lead_time_minutes ? `Customers see “Order ${leadLabel(view.lead_time_minutes)} ahead”.` : view.shop_default_lead_time_minutes ? `Empty = the shop's default (${leadLabel(view.shop_default_lead_time_minutes)}).` : "Empty = no notice needed."}
          </span>
        </div>
      </section>

      {!mto && (
        <section data-testid="sku-settings">
          <h4 style={h4}>SKU codes</h4>
          <p style={muted}>
            Made automatically (e.g. TSH-RED-S). Locked after the first sale or stock change. Used for exports, barcodes and ERP / POS links later; most shops never need them.
          </p>
          <div style={{ marginTop: 8, border: "1px solid var(--border)", borderRadius: 10, overflow: "hidden" }}>
            <table className="admin-table" style={{ fontSize: 12 }}>
              <tbody>
                {view.skus.filter(s => s.status !== "retired").map(s => (
                  <tr key={s.id}>
                    <td style={{ width: "55%" }}>{s.label || view.name}</td>
                    <td style={{ fontFamily: "monospace" }}>
                      {editCodes
                        ? <input className="admin-input" aria-label={`SKU code ${s.label || ""}`} style={{ fontFamily: "monospace", fontSize: 11, padding: "4px 6px", height: 28, width: 170 }}
                            value={codeDraft[s.id] ?? s.sku_code} onChange={e => setCodeDraft(d => ({ ...d, [s.id]: e.target.value }))}
                            onBlur={() => saveCode(s)} onKeyDown={e => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }} />
                        : <span data-testid="sku-code">{s.sku_code}</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <button type="button" onClick={() => setEditCodes(v => !v)} style={{ ...linkBtn, marginTop: 6 }}>{editCodes ? "Done" : "Edit codes"}</button>
        </section>
      )}

      {!mto && view.skus.some(s => s.status !== "retired") && (
        <section data-testid="item-thresholds">
          <details>
            <summary style={{ cursor: "pointer", fontSize: 13, fontWeight: 700 }}>Low-stock warning per item (optional)</summary>
            <p style={{ ...muted, margin: "6px 0" }}>
              Every item warns at the product's level ({view.low_stock_threshold || "off"}). Type a number to give one item its own level; empty = the product's level; 0 = no warning for that item.
            </p>
            <div style={{ border: "1px solid var(--border)", borderRadius: 10, overflow: "auto", maxHeight: 260 }}>
              <table className="admin-table" style={{ fontSize: 12 }}>
                <tbody>
                  {view.skus.filter(s => s.status !== "retired").map(s => (
                    <tr key={s.id}>
                      <td style={{ width: "55%" }}>{s.label || view.name}</td>
                      <td>
                        <input type="number" min={0} className="admin-input" aria-label={`Low-stock warning for ${s.label || view.name}`} data-testid="item-threshold"
                          style={{ width: 90, height: 28, padding: "4px 8px" }} defaultValue={s.low_stock_threshold ?? ""} placeholder={String(view.low_stock_threshold)}
                          onBlur={e => saveThreshold(s, e.target.value)} onKeyDown={e => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </details>
        </section>
      )}

      {typeof document !== "undefined" && createPortal(
        <Modal open={!!confirmStop} onClose={() => setConfirmStop(null)} maxWidth={400}>
          {confirmStop && (
            <div style={{ textAlign: "center" }}>
              <h3 style={{ fontSize: 16, fontWeight: 700, marginBottom: 8 }}>Stop counting this product?</h3>
              <p style={{ fontSize: 13, color: "var(--text-muted)", marginBottom: 16 }}>
                {confirmStop.left} in stock will be written off, and its variants become choices. You can count stock again later; it starts from 0.
              </p>
              <div style={{ display: "flex", gap: 8 }}>
                <button type="button" className="btn-outline" style={{ flex: 1 }} onClick={() => setConfirmStop(null)}>Cancel</button>
                <button type="button" className="btn-primary" style={{ flex: 1 }} onClick={async () => { setConfirmStop(null); await settings({ stock_mode: "made_to_order", confirm_write_off: true }); }}>Write off and stop counting</button>
              </div>
            </div>
          )}
        </Modal>, document.body)}
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════
//  History
// ═══════════════════════════════════════════════════════════════

function History({ productId, skus }: { productId: number; skus: SkuRow[] }) {
  const PAGE = 15;
  const [rows, setRows] = useState<Movement[]>([]);
  const [offset, setOffset] = useState(0);
  const [skuId, setSkuId] = useState("");
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const label = (m: Movement) => (m.sku_id && skus.find(s => s.id === m.sku_id)?.label) || (skus.length === 1 ? "" : "") || "—";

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
        <select className="admin-input" aria-label="Item" style={{ maxWidth: 240, fontSize: 12, marginBottom: 8 }} value={skuId} onChange={e => { setSkuId(e.target.value); setOffset(0); }}>
          <option value="">All combinations</option>
          {skus.map(s => <option key={s.id} value={s.id}>{s.label || "This product"}</option>)}
        </select>
      )}
      {err && <p style={{ fontSize: 12, color: "var(--danger)" }}>{err}</p>}
      <div style={{ overflowX: "auto" }}>
        <table className="admin-table" style={{ fontSize: 12 }}>
          <thead><tr><th>When</th>{skus.length > 1 && <th>Item</th>}<th>Change</th><th style={{ whiteSpace: "nowrap" }}>Stock after</th><th>Why</th><th>Order</th><th>By</th></tr></thead>
          <tbody>
            {shown.map(m => (
              <tr key={m.id}>
                <td style={{ whiteSpace: "nowrap" }}>{when(m.created_at)}</td>
                {skus.length > 1 && <td style={{ whiteSpace: "nowrap" }}>{label(m)}</td>}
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

const h4: React.CSSProperties = { fontSize: 13, fontWeight: 700, color: "var(--text)", marginBottom: 4 };
const muted: React.CSSProperties = { fontSize: 12, color: "var(--text-muted)" };
const linkBtn: React.CSSProperties = { background: "none", border: "none", cursor: "pointer", fontSize: 12, textDecoration: "underline", color: "var(--accent, #103562)", padding: 0 };
