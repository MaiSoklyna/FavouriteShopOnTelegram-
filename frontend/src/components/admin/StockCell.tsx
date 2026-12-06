"use client";

/**
 * The Stock cell of the dashboard product list (migration 043).
 *  - a badge: In stock / Low stock / Out of stock / Made to order
 *  - "N available · M reserved" (reserved = held by orders that have not shipped yet; hidden at 0)
 *  - a product with no options has exactly one item: quick [−] [+] right in the row (one request per click)
 *  - a product with options: "Open stock" opens its Inventory tab
 * Before migration 043 (`stock_state` missing) the page keeps today's plain number.
 */

import { useEffect, useState } from "react";
import { api } from "@/lib/api";
import { RESERVED_HINT, errText, stockState } from "@/lib/stock";
import type { Product } from "@/types";

const BADGE: Record<string, { cls: string; label: string }> = {
  in: { cls: "badge badge-delivered", label: "In stock" },
  low: { cls: "badge badge-pending", label: "Low stock" },
  out: { cls: "badge badge-cancelled", label: "Out of stock" },
  made_to_order: { cls: "badge badge-expired", label: "Made to order" },
};

export function StockCell({ product: p, onOpenStock }: { product: Product; onOpenStock: (p: Product) => void }) {
  const [avail, setAvail] = useState(p.available_quantity ?? p.stock);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { setAvail(p.available_quantity ?? p.stock); }, [p.available_quantity, p.stock]);

  const made = p.stock_state === "made_to_order";
  const sole = p.sole_sku_id || null;
  const reserved = p.reserved_quantity ?? 0;
  // With the quick buttons the state follows the number as it changes; otherwise the server's word
  const level = p.low_stock_threshold ?? 5;
  const state = made ? "made_to_order" : sole ? stockState(avail, level) : (p.stock_state ?? "in");
  const badge = BADGE[state];
  const items = p.low_stock_items ?? 0;

  async function adjust(d: 1 | -1) {
    if (busy || (d < 0 && avail <= 0)) return;
    const before = avail;
    setAvail(before + d); setErr(null); setBusy(true);                      // optimistic
    try {
      await api.post(`/products/${p.id}/skus/${sole}/adjust`, { change: d, reason: d > 0 ? "restock" : "correction", note: "Quick change in the product list" });
    } catch (e) {
      setAvail(before);                                                      // roll back
      setErr(errText(e, "Could not change the stock"));
    } finally { setBusy(false); }
  }

  return (
    <div data-testid="stock-cell" style={{ display: "grid", gap: 3, minWidth: 130 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
        <span className={badge.cls} data-testid="stock-badge" style={{ whiteSpace: "nowrap" }}>
          {badge.label}{state === "low" && !sole && items > 0 ? ` · ${items} item${items === 1 ? "" : "s"}` : ""}
        </span>
        {sole && (
          <span style={{ display: "inline-flex", alignItems: "center" }} role="group" aria-label={`Change stock of ${p.name}`}>
            <button type="button" onClick={() => adjust(-1)} disabled={busy || avail <= 0} aria-label={`Remove one ${p.name}`} data-testid="stock-minus"
              style={{ width: 24, height: 24, border: "1px solid var(--border)", background: "var(--bg-secondary)", borderRadius: "7px 0 0 7px", cursor: avail <= 0 ? "default" : "pointer", opacity: avail <= 0 ? 0.4 : 1, fontWeight: 700, lineHeight: 1, padding: 0 }}>−</button>
            <span data-testid="stock-number" style={{ minWidth: 30, height: 24, display: "inline-flex", alignItems: "center", justifyContent: "center", borderTop: "1px solid var(--border)", borderBottom: "1px solid var(--border)", fontWeight: 700, fontSize: 13, padding: "0 4px" }}>{avail}</span>
            <button type="button" onClick={() => adjust(1)} disabled={busy} aria-label={`Add one ${p.name}`} data-testid="stock-plus"
              style={{ width: 24, height: 24, border: "1px solid var(--border)", background: "var(--bg-secondary)", borderRadius: "0 7px 7px 0", cursor: "pointer", fontWeight: 700, lineHeight: 1, padding: 0 }}>+</button>
          </span>
        )}
      </div>
      {!made && (
        <span style={{ fontSize: 11, color: "var(--text-muted)" }} data-testid="stock-numbers">
          {avail} available{reserved > 0 && <span title={RESERVED_HINT}> · {reserved} reserved</span>}
        </span>
      )}
      {!made && !sole && (
        <button type="button" onClick={() => onOpenStock(p)} data-testid="open-stock" aria-label={`Open stock of ${p.name}`}
          style={{ justifySelf: "start", background: "none", border: "none", padding: 0, cursor: "pointer", fontSize: 11, textDecoration: "underline", color: "var(--accent, #103562)" }}>Open stock</button>
      )}
      {err && <span role="alert" style={{ fontSize: 11, color: "var(--danger)" }}>{err}</span>}
    </div>
  );
}
