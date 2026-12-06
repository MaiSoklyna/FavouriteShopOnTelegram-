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
