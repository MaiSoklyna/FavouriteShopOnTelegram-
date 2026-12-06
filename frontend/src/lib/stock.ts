/** Stock rules shared by the options editor and the stock panel (design v2.1, migration 043). */

export const MAX_COMBINATIONS = 100;
export const WARN_COMBINATIONS = 80;
export const MAX_VARIANT_GROUPS = 3;
export const MAX_OPTIONS_PER_GROUP = 30;

export interface CountableGroup {
  kind?: "variant" | "choice";
  options: unknown[];
}

/** Options of variant group 1 x group 2 x group 3 (paused count, deleted ones are not in the list). Choices never count. */
export function combinations(groups: CountableGroup[]): number {
  let n = 1;
  for (const g of groups) if ((g.kind ?? "variant") === "variant" && g.options.length > 0) n *= g.options.length;
  return n;
}

export function tooManyCombinations(count: number): string {
  return `This would make ${count} combinations (limit ${MAX_COMBINATIONS}). Split this product, e.g. one product per storage size, or make it a choice if it doesn't need its own stock.`;
}

/** What the server says, in words ("detail" may be a string or a list of validation errors). */
export function errText(e: unknown, fallback = "Something went wrong"): string {
  const d = (e as { detail?: unknown } | null)?.detail;
  if (typeof d === "string") return d;
  if (Array.isArray(d) && d[0] && typeof d[0] === "object" && "msg" in d[0]) return String((d[0] as { msg: unknown }).msg);
  return fallback;
}

/** 90 -> "1.5 hours", 1440 -> "1 day", 0 -> "none" */
export function leadLabel(minutes: number | null | undefined): string {
  if (!minutes) return "none";
  if (minutes % 1440 === 0) return `${minutes / 1440} day${minutes === 1440 ? "" : "s"}`;
  const h = minutes / 60;
  return `${Number.isInteger(h) ? h : h.toFixed(1)} hour${h === 1 ? "" : "s"}`;
}

// ── Shapes returned by GET /products/{id}/stock and the product (migration 043) ──

export type StockState = "in" | "low" | "out";

export interface SkuRow {
  id: string; sku_code: string; status: "active" | "paused" | "retired"; stock: number;
  option_ids: number[]; label: string | null;
  /** = stock: what can still be sold */
  available_quantity?: number;
  /** held by orders that have not shipped yet */
  reserved_quantity?: number;
  /** this item's own warning level (null = the product's) */
  low_stock_threshold?: number | null;
  effective_low_stock_threshold?: number;
  state?: StockState;
}

/** In stock / low / out for a number. Uses the server's own `state` for the saved number, else the old maths. */
export function stockState(n: number, threshold: number): StockState {
  if (n <= 0) return "out";
  return threshold > 0 && n <= threshold ? "low" : "in";
}
export function skuState(s: SkuRow, fallbackThreshold: number, shown: number = s.stock): StockState {
  if (shown === s.stock && s.state) return s.state;
  return stockState(shown, s.effective_low_stock_threshold ?? fallbackThreshold);
}

export const RESERVED_HINT = "Held by orders that have not shipped yet";

export interface StockView {
  id: number; name: string; stock_mode: "stocked" | "made_to_order";
  daily_limit: number | null; sold_out_today: boolean; low_stock_threshold: number;
  lead_time_minutes: number | null; shop_default_lead_time_minutes: number | null;
  sold_today?: number; skus: SkuRow[]; combinations?: number;
  available_quantity?: number; reserved_quantity?: number; low_stock_items?: number; out_of_stock_items?: number;
}

/** A saved variant group with its options on sale (not deleted), for the stock views */
export interface StockGroup {
  id: number; name: string;
  options: { id: number; label: string; status: "active" | "paused" }[];
}

export const REASONS: { v: string; l: string }[] = [
  { v: "correction", l: "Correction (recount)" }, { v: "restock", l: "Restock (new delivery)" },
  { v: "damaged", l: "Damaged" }, { v: "lost", l: "Lost" }, { v: "returned", l: "Returned by a customer" },
];
