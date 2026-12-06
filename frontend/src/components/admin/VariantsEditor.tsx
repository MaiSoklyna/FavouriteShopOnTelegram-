"use client";

/**
 * VariantsEditor — the options of a product (migration 043).
 *
 *  - Variants are counted in stock: every combination (size x colour ...) is a SKU. Up to 3 groups,
 *    30 options per group, 100 combinations. A live counter shows where you are, and the buttons that
 *    would go over the limit are disabled with the reason.
 *  - Choices are never counted (flavour, sugar, toppings, a cake message): any number of groups, single,
 *    several, or a short text answer.
 *
 * Groups and options keep their `id` when loaded from the server, so saving compares old and new:
 * renaming, a new price or pausing keeps the SKU and its stock; deleting retires it for good.
 *
 * Output matches the backend `VariantGroupCreate` model.
 */

import { useState } from "react";
import { createPortal } from "react-dom";
import { ConfirmDialog } from "@/components/admin/ConfirmDialog";
import type { ProductSku } from "@/types";
import {
  MAX_COMBINATIONS, MAX_OPTIONS_PER_GROUP, MAX_VARIANT_GROUPS, WARN_COMBINATIONS,
  combinations, tooManyCombinations,
} from "@/lib/stock";

export type VariantOption = {
  id?: number;
  label: string;
  hex_color?: string | null;
  price_adjust: number;
  stock_adjust?: number; // before migration 043 only; stock now lives on the SKUs
  is_popular: boolean;
  sort_order: number;
  status?: "active" | "paused";
  lead_time_minutes?: number | null;
};

export type VariantGroup = {
  id?: number;
  group_name: string;
  type: "size" | "color" | "weight" | "storage" | "custom";
  sort_order: number;
  kind?: "variant" | "choice";
  selection?: "single" | "multi" | "text";
  required?: boolean;
  min_select?: number | null;
  max_select?: number | null;
  max_length?: number | null;
  options: VariantOption[];
};

// ── Option presets, by kind of shop ───────────────────────────
export type ShopKind = "fashion" | "beauty" | "food" | "electronics" | "home";
type Preset = { id: string; menu: string; group: string; labels: string[]; type?: VariantGroup["type"] };

const PRESETS: Record<ShopKind, Preset[]> = {
  fashion: [
    { id: "letters", menu: "Letter sizes (XS–XXL)", group: "Size", labels: ["XS", "S", "M", "L", "XL", "XXL"] },
    { id: "letters-big", menu: "Letter sizes (S–3XL)", group: "Size", labels: ["S", "M", "L", "XL", "XXL", "3XL"] },
    { id: "waist", menu: "Waist (28–36)", group: "Waist", labels: ["28", "29", "30", "31", "32", "33", "34", "36"] },
    { id: "kids", menu: "Kids (2y–12y)", group: "Size", labels: ["2y", "3y", "4y", "6y", "8y", "10y", "12y"] },
    { id: "baby", menu: "Baby (0–24m)", group: "Size", labels: ["0–3m", "3–6m", "6–9m", "9–12m", "12–18m", "18–24m"] },
    { id: "shoes-w", menu: "Shoes: Women EU 35–41", group: "Size", labels: ["35", "36", "37", "38", "39", "40", "41"] },
    { id: "shoes-m", menu: "Shoes: Men EU 39–46", group: "Size", labels: ["39", "40", "41", "42", "43", "44", "45", "46"] },
    { id: "shoes-k", menu: "Shoes: Kids EU 24–35", group: "Size", labels: ["24", "25", "26", "27", "28", "29", "30", "31", "32", "33", "34", "35"] },
    { id: "free", menu: "Free size", group: "Size", labels: ["Free size"] },
  ],
  beauty: [
    { id: "ml", menu: "Volume (ml)", group: "Volume", labels: ["15ml", "30ml", "50ml", "100ml", "150ml", "200ml"] },
    { id: "g", menu: "Weight (g)", group: "Weight", labels: ["10g", "30g", "50g", "100g", "200g"] },
  ],
  food: [
    { id: "cake", menu: "Cake size (inch)", group: "Size", labels: ['4"', '6"', '8"', '10"'] },
    { id: "portion", menu: "Portion (S / M / L)", group: "Portion", labels: ["Small", "Medium", "Large"] },
    { id: "cup", menu: "Cup size", group: "Cup", labels: ["Small", "Medium", "Large"] },
  ],
  electronics: [
    { id: "storage", menu: "Storage", group: "Storage", labels: ["64GB", "128GB", "256GB", "512GB", "1TB"], type: "storage" },
    { id: "ram", menu: "Memory (RAM)", group: "Memory", labels: ["8GB", "16GB", "32GB"] },
    { id: "case", menu: "Case size", group: "Case size", labels: ["40mm", "41mm", "44mm", "45mm", "49mm"] },
    { id: "band", menu: "Band size", group: "Band size", labels: ["S/M", "M/L"] },
    { id: "model", menu: "Fits model (type your own)", group: "Fits model", labels: [] },
    { id: "connector", menu: "Connector", group: "Connector", labels: ["USB-C", "Lightning"] },
    { id: "length", menu: "Length", group: "Length", labels: ["1 m", "2 m"] },
  ],
  home: [
    { id: "sml", menu: "Small / Medium / Large", group: "Size", labels: ["Small", "Medium", "Large"] },
    { id: "bed", menu: "Bed size", group: "Bed size", labels: ["Single 90", "Double 140", "Queen 160", "King 180"] },
  ],
};
const KIND_LABEL: Record<ShopKind, string> = {
  fashion: "Clothes & shoes", beauty: "Beauty & skincare", food: "Food & drinks", electronics: "Electronics", home: "Home",
};

// ── Color palette ──────────────────────────────────────────────
const COLOR_PALETTE: { label: string; hex: string }[] = [
  { label: "Black", hex: "#000000" }, { label: "White", hex: "#FFFFFF" }, { label: "Beige", hex: "#E8DCC4" },
  { label: "Pink", hex: "#F472B6" }, { label: "Red", hex: "#EF4444" }, { label: "Coral", hex: "#FB7185" },
  { label: "Yellow", hex: "#FACC15" }, { label: "Mint", hex: "#86EFAC" }, { label: "Sage", hex: "#A7C4A0" },
  { label: "Sky", hex: "#7DD3FC" }, { label: "Navy", hex: "#1E3A8A" }, { label: "Lavender", hex: "#A78BFA" },
  { label: "Brown", hex: "#A16207" }, { label: "Grey", hex: "#9CA3AF" },
];

const isVariant = (g: VariantGroup) => (g.kind ?? "variant") === "variant";
const newOption = (label: string, order: number, extra: Partial<VariantOption> = {}): VariantOption => ({
  label, price_adjust: 0, is_popular: false, sort_order: order, status: "active", ...extra,
});

interface Props {
  value: VariantGroup[];
  onChange: (next: VariantGroup[]) => void;
  /** The shop's kind: only its presets are offered. Unknown (e.g. super admin, no shop yet): all, grouped. */
  kind?: ShopKind | null;
  /** Made to order: nothing is counted, so there are choices only */
  madeToOrder?: boolean;
  /** The product's saved SKUs: shows each option's stock and asks before deleting stock away */
  skus?: ProductSku[];
  /** Before migration 043: stock is typed per option (the old way) instead of read from SKUs */
  legacyStock?: boolean;
  /** The shop confirmed that deleting an option writes its stock off (send write_off_stock when saving) */
  onWriteOff?: () => void;
}

type Pending = { message: string; confirmLabel: string; title: string; run: () => void };

export function VariantsEditor({ value, onChange, kind, madeToOrder, skus, onWriteOff, legacyStock }: Props) {
  const [pending, setPending] = useState<Pending | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const variantIdx = value.map((g, i) => (isVariant(g) ? i : -1)).filter(i => i >= 0);
  const choiceIdx = value.map((g, i) => (!isVariant(g) ? i : -1)).filter(i => i >= 0);
  const total = combinations(value.map(g => ({ kind: g.kind, options: g.options })));
  const stockOf = (optionId?: number) =>
    optionId == null || !skus ? null : skus.filter(s => s.status !== "retired" && s.option_ids.includes(optionId)).reduce((n, s) => n + s.stock, 0);
  const groupStock = (g: VariantGroup) => g.options.reduce((n, o) => n + (stockOf(o.id) ?? 0), 0);

  function commit(next: VariantGroup[]) {
    setNotice(null);
    onChange(next.map((g, gi) => ({ ...g, sort_order: gi, options: g.options.map((o, oi) => ({ ...o, sort_order: oi })) })));
  }
  const setGroup = (gi: number, patch: Partial<VariantGroup>) => commit(value.map((g, i) => (i === gi ? { ...g, ...patch } : g)));
  const setOption = (gi: number, oi: number, patch: Partial<VariantOption>) =>
    setGroup(gi, { options: value[gi].options.map((o, i) => (i === oi ? { ...o, ...patch } : o)) });

  /** Combinations if group `gi` had `n` options (a group not yet in the list: pass gi = -1) */
  function combosWith(gi: number, n: number): number {
    const groups = value.map((g, i) => ({ kind: g.kind, options: i === gi ? new Array(n).fill(0) : g.options }));
    return combinations(groups);
  }
  /** Why one more option cannot be added to group `gi` (null = it can) */
  function addBlock(gi: number): string | null {
    const g = value[gi];
    if (g.options.length >= MAX_OPTIONS_PER_GROUP) return `A group can have at most ${MAX_OPTIONS_PER_GROUP} options.`;
    if (isVariant(g)) {
      const c = combosWith(gi, g.options.length + 1);
      if (c > MAX_COMBINATIONS) return tooManyCombinations(c);
    }
    return null;
  }
  const groupBlock = variantIdx.length >= MAX_VARIANT_GROUPS
    ? `A product can have at most ${MAX_VARIANT_GROUPS} variant groups. Make one a choice if it doesn't need its own stock.` : null;

  function addOption(gi: number, label = "", extra: Partial<VariantOption> = {}) {
    const why = addBlock(gi);
    if (why) { setNotice(why); return; }
    setGroup(gi, { options: [...value[gi].options, newOption(label, value[gi].options.length, extra)] });
  }

  function addVariantGroup(preset?: Preset | "color") {
    if (groupBlock) { setNotice(groupBlock); return; }
    if (preset === "color") {
      commit([...value, { group_name: "Color", type: "color", sort_order: 0, kind: "variant", selection: "single", required: true, options: [] }]);
      return;
    }
    const labels = preset ? preset.labels : [];
    const c = combinations([...value.map(g => ({ kind: g.kind, options: g.options })), { kind: "variant", options: labels }]);
    if (c > MAX_COMBINATIONS) { setNotice(tooManyCombinations(c)); return; }
    commit([...value, {
      group_name: preset?.group || "Option", type: preset?.type || (preset ? "size" : "custom"), sort_order: 0,
      kind: "variant", selection: "single", required: true,
      options: labels.map((l, i) => newOption(l, i)),
    }]);
  }

  function addChoiceGroup(selection: "single" | "multi" | "text") {
    commit([...value, {
      group_name: selection === "text" ? "Message" : selection === "multi" ? "Extras" : "Choice",
      type: "custom", sort_order: 0, kind: "choice", selection, required: selection === "single",
      max_length: selection === "text" ? 40 : null, options: selection === "text" ? [] : [newOption("", 0)],
    }]);
  }

  /** Add the preset's options that the group does not have yet; refused if it would go over the limit */
  function applyPreset(gi: number, preset: Preset) {
    const g = value[gi];
    const have = new Set(g.options.map(o => o.label));
    const add = preset.labels.filter(l => !have.has(l));
    if (isVariant(g)) {
      const c = combosWith(gi, g.options.length + add.length);
      if (c > MAX_COMBINATIONS) { setNotice(tooManyCombinations(c)); return; }
    }
    if (g.options.length + add.length > MAX_OPTIONS_PER_GROUP) { setNotice(`A group can have at most ${MAX_OPTIONS_PER_GROUP} options.`); return; }
    const named = !g.group_name.trim() || g.group_name === "Option" ? preset.group : g.group_name;
    commit(value.map((x, i) => (i === gi ? { ...x, group_name: named, options: [...x.options, ...add.map((l, k) => newOption(l, x.options.length + k))] } : x)));
  }

  function toggleColor(gi: number, label: string, hex: string) {
    const g = value[gi];
    const at = g.options.findIndex(o => o.label === label);
    if (at >= 0) { removeOption(gi, at); return; }
    addOption(gi, label, { hex_color: hex });
  }

  function removeOption(gi: number, oi: number) {
    const g = value[gi];
    const o = g.options[oi];
    const doRemove = (writeOff: boolean) => {
      if (writeOff) onWriteOff?.();
      setGroup(gi, { options: g.options.filter((_, i) => i !== oi) });
    };
    if (o.id == null) { doRemove(false); return; }          // never saved: nothing to retire
    const stock = isVariant(g) ? stockOf(o.id) ?? 0 : 0;
    setPending({
      title: `Delete “${o.label || "this option"}”?`,
      confirmLabel: stock > 0 ? "Delete and write off" : "Delete",
      message: `Its stock and SKUs are retired permanently. Adding it again creates new SKUs.${stock > 0 ? ` ${stock} in stock will be written off.` : ""} It is removed when you save the product.`,
      run: () => doRemove(stock > 0),
    });
  }

  function removeGroup(gi: number) {
    const g = value[gi];
    const stock = isVariant(g) ? groupStock(g) : 0;
    const saved = g.id != null || g.options.some(o => o.id != null);
    const run = () => { if (stock > 0) onWriteOff?.(); commit(value.filter((_, i) => i !== gi)); };
    if (!saved) { run(); return; }
    setPending({
      title: `Delete the group “${g.group_name}”?`,
      confirmLabel: stock > 0 ? "Delete and write off" : "Delete",
      message: `All its options are deleted. Their stock and SKUs are retired permanently.${stock > 0 ? ` ${stock} in stock will be written off.` : ""} It is removed when you save the product.`,
      run,
    });
  }

  function changeKind(gi: number) {
    const g = value[gi];
    const toChoice = isVariant(g);
    if (!toChoice) {
      if (groupBlock) { setNotice(groupBlock); return; }
      const others = combinations(value.filter((_, i) => i !== gi).map(x => ({ kind: x.kind, options: x.options })));
      if (others * Math.max(g.options.length, 1) > MAX_COMBINATIONS) { setNotice(tooManyCombinations(others * g.options.length)); return; }
    }
    const stock = toChoice ? groupStock(g) : 0;
    const apply = () => {
      if (stock > 0) onWriteOff?.();
      setGroup(gi, toChoice
        ? { kind: "choice", selection: "single", required: true }
        : { kind: "variant", selection: "single", required: true, max_length: null, min_select: null, max_select: null });
    };
    if (g.id == null) { apply(); return; }
    setPending({
      title: toChoice ? "Stop counting this group?" : "Count this group in stock?",
      confirmLabel: "Change",
      message: toChoice
        ? `“${g.group_name}” becomes a choice: it no longer has its own stock and its SKUs are retired.${stock > 0 ? ` ${stock} in stock will be written off.` : ""}`
        : `“${g.group_name}” becomes a variant: every combination gets its own SKU, starting at 0 stock.`,
      run: apply,
    });
  }

  const offered = kind ? PRESETS[kind] : null;
  const counterColor = total > MAX_COMBINATIONS ? "var(--danger)" : total >= WARN_COMBINATIONS ? "var(--warning, #f59e0b)" : "var(--text-muted)";

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }} data-testid="variants-editor">
      {/* ── Variants ── */}
      {!madeToOrder && (
        <section style={box}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: 8, flexWrap: "wrap" }}>
            <div style={{ flex: 1, minWidth: 220 }}>
              <p style={{ fontSize: 14, fontWeight: 700, color: "var(--text)" }}>Variants <span style={{ fontWeight: 500, color: "var(--text-muted)" }}>(counted in stock)</span></p>
              <p style={hint}>Size, colour, volume, storage: every combination is its own item with its own stock.</p>
            </div>
            <span data-testid="combo-counter" style={{ fontSize: 13, fontWeight: 700, color: counterColor, whiteSpace: "nowrap" }}>
              {total} / {MAX_COMBINATIONS} combinations
            </span>
          </div>

          {variantIdx.map(gi => {
            const g = value[gi];
            const block = addBlock(gi);
            const isColor = g.type === "color";
            return (
              <div key={gi} style={groupBox} data-testid="variant-group">
                <div style={groupHead}>
                  <input className="admin-input" aria-label="Group name" value={g.group_name} maxLength={30}
                    onChange={e => setGroup(gi, { group_name: e.target.value })} style={{ width: 150, fontSize: 13, fontWeight: 700, padding: "4px 8px" }} />
                  {!isColor && (
                    <select className="admin-input" aria-label="Add from a list" style={{ width: 160, fontSize: 12, padding: "4px 8px" }} value=""
                      onChange={e => { const p = (offered ?? Object.values(PRESETS).flat()).find(x => x.id === e.target.value); if (p) applyPreset(gi, p); }}>
                      <option value="">Add from a list…</option>
                      {offered
                        ? offered.map(p => <option key={p.id} value={p.id}>{p.menu}</option>)
                        : (Object.keys(PRESETS) as ShopKind[]).map(k => (
                          <optgroup key={k} label={KIND_LABEL[k]}>{PRESETS[k].map(p => <option key={p.id} value={p.id}>{p.menu}</option>)}</optgroup>
                        ))}
                    </select>
                  )}
                  <span style={{ flex: 1 }} />
                  <button type="button" style={linkBtn} onClick={() => changeKind(gi)}>Make it a choice</button>
                  <button type="button" style={{ ...linkBtn, color: "var(--danger)" }} onClick={() => removeGroup(gi)}>Delete group</button>
                </div>

                {isColor && (
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 6, margin: "8px 0" }}>
                    {COLOR_PALETTE.map(c => {
                      const selected = g.options.some(o => o.label === c.label);
                      return (
                        <button key={c.label} type="button" onClick={() => toggleColor(gi, c.label, c.hex)} title={c.label} aria-label={c.label}
                          style={{
                            width: 28, height: 28, borderRadius: "50%", background: c.hex, padding: 0, cursor: "pointer",
                            border: selected ? "3px solid var(--accent, #6366f1)" : c.hex === "#FFFFFF" ? "1px solid var(--border)" : "1px solid transparent",
                            boxShadow: selected ? "0 0 0 2px var(--bg)" : "none",
                          }} />
                      );
                    })}
                    <button type="button" className="btn-outline" style={{ fontSize: 12, padding: "4px 10px" }} disabled={!!block}
                      onClick={() => addOption(gi, "Custom", { hex_color: "#888888" })}>+ Custom</button>
                  </div>
                )}

                {g.options.length > 0 && (
                  <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 8 }}>
                    <div style={{ ...row(isColor), fontSize: 10, fontWeight: 600, color: "var(--text-muted)", textTransform: "uppercase" }}>
                      {isColor && <span />}<span>Label</span><span>Price +$</span><span title="In stock, all combinations of this option together">Stock</span><span /><span />
                    </div>
                    {g.options.map((o, oi) => {
                      const stock = stockOf(o.id);
                      const paused = o.status === "paused";
                      return (
                        <div key={o.id ?? `n${oi}`} style={{ ...row(isColor), opacity: paused ? 0.6 : 1 }} data-testid="option-row">
                          {isColor && <input type="color" aria-label="Swatch" value={o.hex_color || "#888888"} onChange={e => setOption(gi, oi, { hex_color: e.target.value })}
                            style={{ width: 28, height: 28, border: "none", borderRadius: 6, cursor: "pointer", padding: 0 }} />}
                          <input className="admin-input" style={inputSm} value={o.label} placeholder="Label" onChange={e => setOption(gi, oi, { label: e.target.value })} />
                          <input type="number" step="0.01" className="admin-input" style={inputSm} value={o.price_adjust || ""} placeholder="0.00" onChange={e => setOption(gi, oi, { price_adjust: +e.target.value })} />
                          {legacyStock
                            ? <input type="number" className="admin-input" style={inputSm} value={o.stock_adjust || ""} placeholder="0" onChange={e => setOption(gi, oi, { stock_adjust: +e.target.value })} />
                            : <span style={{ fontSize: 12, color: stock === 0 ? "var(--danger)" : "var(--text-muted)" }} title="Stock is set per combination in the stock table">{stock == null ? "after saving" : stock}</span>}
                          <button type="button" style={miniBtn} onClick={() => setOption(gi, oi, { status: paused ? "active" : "paused" })}
                            title={paused ? "Sell this option again" : "Not sold for now. Keeps its stock and SKUs"}>{paused ? "Resume" : "Pause"}</button>
                          <button type="button" style={{ ...miniBtn, color: "var(--danger)" }} onClick={() => removeOption(gi, oi)}>Delete</button>
                        </div>
                      );
                    })}
                  </div>
                )}

                {!isColor && (
                  <button type="button" className="btn-outline" style={{ marginTop: 8, fontSize: 12 }} disabled={!!block} data-testid="add-option"
                    onClick={() => addOption(gi)}>+ Add option</button>
                )}
                {block && <p style={warnText} data-testid="add-block-reason">{block}</p>}
              </div>
            );
          })}

          {variantIdx.length === 0 && <p style={{ ...hint, margin: "10px 0" }}>No variants: this product is one item with a single stock count.</p>}

          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", marginTop: 10 }}>
            <select className="admin-input" aria-label="Add a variant group" style={{ maxWidth: 260, fontSize: 12, padding: "6px 8px" }} value="" disabled={!!groupBlock}
              onChange={e => {
                const v = e.target.value;
                if (v === "color") addVariantGroup("color");
                else if (v === "custom") addVariantGroup();
                else { const p = (offered ?? Object.values(PRESETS).flat()).find(x => x.id === v); if (p) addVariantGroup(p); }
              }} data-testid="add-group">
              <option value="">+ Add a variant group…</option>
              <option value="color">Color / Shade / Finish (swatches)</option>
              {(offered ?? Object.values(PRESETS).flat()).map(p => <option key={p.id} value={p.id}>{p.menu}</option>)}
              <option value="custom">Custom group (type your own)</option>
            </select>
            {groupBlock && <span style={warnText}>{groupBlock}</span>}
          </div>
        </section>
      )}

      {madeToOrder && (
        <p style={{ ...hint, border: "1px dashed var(--border)", borderRadius: 10, padding: 10 }}>
          This product is made to order, so nothing is counted: its options are choices. Switch to “Counted in stock” to use variants such as size and colour.
        </p>
      )}

      {/* ── Choices ── */}
      <section style={box}>
        <div>
          <p style={{ fontSize: 14, fontWeight: 700, color: "var(--text)" }}>Choices <span style={{ fontWeight: 500, color: "var(--text-muted)" }}>(not counted)</span></p>
          <p style={hint}>Flavour, sugar level, toppings, a message on the cake. They can add a price but never use stock.</p>
        </div>

        {choiceIdx.map(gi => {
          const g = value[gi];
          const text = g.selection === "text";
          const block = addBlock(gi);
          return (
            <div key={gi} style={groupBox} data-testid="choice-group">
              <div style={groupHead}>
                <input className="admin-input" aria-label="Group name" value={g.group_name} maxLength={30}
                  onChange={e => setGroup(gi, { group_name: e.target.value })} style={{ width: 150, fontSize: 13, fontWeight: 700, padding: "4px 8px" }} />
                <select className="admin-input" aria-label="How customers answer" style={{ width: 150, fontSize: 12, padding: "4px 8px" }} value={g.selection || "single"}
                  onChange={e => {
                    const selection = e.target.value as "single" | "multi" | "text";
                    setGroup(gi, { selection, options: selection === "text" ? [] : g.options.length ? g.options : [newOption("", 0)],
                      max_length: selection === "text" ? g.max_length || 40 : null });
                  }}>
                  <option value="single">Pick one</option><option value="multi">Pick several</option><option value="text">Type an answer</option>
                </select>
                <label style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 12 }}>
                  <input type="checkbox" checked={!!g.required} onChange={e => setGroup(gi, { required: e.target.checked })} /> Required
                </label>
                <span style={{ flex: 1 }} />
                {!madeToOrder && !text && <button type="button" style={linkBtn} onClick={() => changeKind(gi)}>Count it in stock</button>}
                <button type="button" style={{ ...linkBtn, color: "var(--danger)" }} onClick={() => removeGroup(gi)}>Delete group</button>
              </div>

              {text && (
                <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, marginTop: 8 }}>
                  Longest answer
                  <input type="number" min={1} max={500} className="admin-input" style={{ ...inputSm, width: 80 }} value={g.max_length || ""} onChange={e => setGroup(gi, { max_length: +e.target.value || null })} />
                  characters
                </label>
              )}
              {g.selection === "multi" && (
                <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, marginTop: 8 }}>
                  Up to
                  <input type="number" min={1} className="admin-input" style={{ ...inputSm, width: 70 }} value={g.max_select || ""} onChange={e => setGroup(gi, { max_select: +e.target.value || null })} placeholder="any" />
                  choices
                </label>
              )}

              {!text && g.options.length > 0 && (
                <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 8 }}>
                  <div style={{ ...choiceRow, fontSize: 10, fontWeight: 600, color: "var(--text-muted)", textTransform: "uppercase" }}>
                    <span>Label</span><span>Price +$</span><span title="Extra preparation time this choice needs">Extra hours</span><span /><span />
                  </div>
                  {g.options.map((o, oi) => {
                    const paused = o.status === "paused";
                    return (
                      <div key={o.id ?? `n${oi}`} style={{ ...choiceRow, opacity: paused ? 0.6 : 1 }} data-testid="option-row">
                        <input className="admin-input" style={inputSm} value={o.label} placeholder="Label" onChange={e => setOption(gi, oi, { label: e.target.value })} />
                        <input type="number" step="0.01" className="admin-input" style={inputSm} value={o.price_adjust || ""} placeholder="0.00" onChange={e => setOption(gi, oi, { price_adjust: +e.target.value })} />
                        <input type="number" min={0} step="0.5" className="admin-input" style={inputSm} placeholder="0"
                          value={o.lead_time_minutes ? o.lead_time_minutes / 60 : ""} onChange={e => setOption(gi, oi, { lead_time_minutes: e.target.value ? Math.round(+e.target.value * 60) : null })} />
                        <button type="button" style={miniBtn} onClick={() => setOption(gi, oi, { status: paused ? "active" : "paused" })}>{paused ? "Resume" : "Pause"}</button>
                        <button type="button" style={{ ...miniBtn, color: "var(--danger)" }} onClick={() => removeOption(gi, oi)}>Delete</button>
                      </div>
                    );
                  })}
                </div>
              )}
              {!text && (
                <button type="button" className="btn-outline" style={{ marginTop: 8, fontSize: 12 }} disabled={!!block} onClick={() => addOption(gi)}>+ Add choice</button>
              )}
            </div>
          );
        })}

        <div style={{ marginTop: 10 }}>
          <select className="admin-input" aria-label="Add a choice group" style={{ maxWidth: 260, fontSize: 12, padding: "6px 8px" }} value=""
            onChange={e => { if (e.target.value) addChoiceGroup(e.target.value as "single" | "multi" | "text"); }}>
            <option value="">+ Add a choice…</option>
            <option value="single">Pick one (e.g. Hot or Iced)</option>
            <option value="multi">Pick several (e.g. Toppings)</option>
            <option value="text">Type an answer (e.g. Message on the cake)</option>
          </select>
        </div>
      </section>

      {notice && <p style={{ ...warnText, fontSize: 12 }} role="alert" data-testid="editor-notice">{notice}</p>}

      {typeof document !== "undefined" && createPortal(
        <ConfirmDialog open={!!pending} onClose={() => setPending(null)} title={pending?.title} message={pending?.message || ""}
          confirmLabel={pending?.confirmLabel} onConfirm={() => { pending?.run(); setPending(null); }} />, document.body)}
    </div>
  );
}

const box: React.CSSProperties = { border: "1px solid var(--border)", borderRadius: 12, padding: 12 };
const groupBox: React.CSSProperties = { border: "1px solid var(--border)", borderRadius: 10, padding: 10, marginTop: 10, background: "var(--bg-secondary)" };
const groupHead: React.CSSProperties = { display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" };
const hint: React.CSSProperties = { fontSize: 12, color: "var(--text-muted)", marginTop: 2 };
const warnText: React.CSSProperties = { fontSize: 12, color: "var(--warning, #b45309)", marginTop: 6 };
const inputSm: React.CSSProperties = { fontSize: 12, padding: "6px 8px", height: 32 };
const linkBtn: React.CSSProperties = { background: "none", border: "none", cursor: "pointer", fontSize: 12, color: "var(--accent, #103562)", padding: 2, textDecoration: "underline" };
const miniBtn: React.CSSProperties = { background: "none", border: "1px solid var(--border)", borderRadius: 6, cursor: "pointer", fontSize: 11, padding: "4px 7px", color: "var(--text)" };
const row = (color: boolean): React.CSSProperties => ({
  display: "grid", gap: 6, alignItems: "center",
  gridTemplateColumns: color ? "32px 1.4fr 80px 70px 56px 56px" : "1.4fr 80px 70px 56px 56px",
});
const choiceRow: React.CSSProperties = { display: "grid", gap: 6, alignItems: "center", gridTemplateColumns: "1.4fr 80px 80px 56px 56px" };
