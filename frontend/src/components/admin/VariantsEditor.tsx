"use client";

/**
 * VariantsEditor: what customers can choose on a product (migration 043).
 *
 *  - Variants: separate stock for each (size, shade, storage, volume). Up to 3 groups, 30 options per group,
 *    100 combinations. A small counter shows where you are; buttons that would go over the limit are disabled
 *    and the reason appears next to them.
 *  - Choices: no stock (cake message, sugar level, gift wrap). Any number of groups: pick one, pick several,
 *    or type an answer.
 *
 * Groups and options keep their `id` when loaded from the server, so saving compares old and new:
 * renaming, a new price or pausing keeps the item and its stock; deleting retires it for good.
 * Per option only the name, colour and price extra are shown; Pause and Delete live in the ⋮ menu.
 *
 * Output matches the backend `VariantGroupCreate` model.
 */

import { useState } from "react";
import { createPortal } from "react-dom";
import { ConfirmDialog } from "@/components/admin/ConfirmDialog";
import { Menu, type MenuItem } from "@/components/admin/OptionMenu";
import type { ProductSku } from "@/types";
import {
  MAX_COMBINATIONS, MAX_OPTIONS_PER_GROUP, MAX_VARIANT_GROUPS, WARN_COMBINATIONS,
  combinations, tooManyCombinations,
} from "@/lib/stock";
import {
  CHOICE_TEMPLATES, COLOUR_NAME, COMMON_CHOICES, COMMON_VARIANTS, KIND_LABEL, RECOMMENDED_CHOICES, RECOMMENDED_VARIANTS,
  VARIANT_PRESETS, choiceTemplateById, variantPresetById,
  type ChoiceTemplate, type ShopKind, type VariantPreset,
} from "@/lib/optionTemplates";

export type { ShopKind } from "@/lib/optionTemplates";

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

// ── Color palette ──────────────────────────────────────────────
const COLOR_PALETTE: { label: string; hex: string }[] = [
  { label: "Black", hex: "#000000" }, { label: "White", hex: "#FFFFFF" }, { label: "Beige", hex: "#E8DCC4" },
  { label: "Pink", hex: "#F472B6" }, { label: "Red", hex: "#EF4444" }, { label: "Coral", hex: "#FB7185" },
  { label: "Yellow", hex: "#FACC15" }, { label: "Mint", hex: "#86EFAC" }, { label: "Sage", hex: "#A7C4A0" },
  { label: "Sky", hex: "#7DD3FC" }, { label: "Navy", hex: "#1E3A8A" }, { label: "Lavender", hex: "#A78BFA" },
  { label: "Brown", hex: "#A16207" }, { label: "Grey", hex: "#9CA3AF" },
];

const KINDS = Object.keys(KIND_LABEL).filter(k => k !== "custom") as ShopKind[];
const isVariant = (g: VariantGroup) => (g.kind ?? "variant") === "variant";
const newOption = (label: string, order: number, extra: Partial<VariantOption> = {}): VariantOption => ({
  label, price_adjust: 0, is_popular: false, sort_order: order, status: "active", ...extra,
});

interface Props {
  value: VariantGroup[];
  onChange: (next: VariantGroup[]) => void;
  /** The shop's kind: only its templates are offered. Unknown (e.g. super admin, no shop yet): all, grouped. */
  kind?: ShopKind | null;
  /** Made to order: nothing is counted, so there are choices only */
  madeToOrder?: boolean;
  /** The product's saved SKUs: asks before deleting stock away */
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
  const [timeShown, setTimeShown] = useState<Record<number, boolean>>({});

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

  /** Combinations if group `gi` had `n` options */
  function combosWith(gi: number, n: number): number {
    return combinations(value.map((g, i) => ({ kind: g.kind, options: i === gi ? new Array(n).fill(0) : g.options })));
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
    ? `A product can have at most ${MAX_VARIANT_GROUPS} variants. Make one a choice if it doesn't need its own stock.` : null;

  function addOption(gi: number, label = "", extra: Partial<VariantOption> = {}) {
    const why = addBlock(gi);
    if (why) { setNotice(why); return; }
    setGroup(gi, { options: [...value[gi].options, newOption(label, value[gi].options.length, extra)] });
  }

  function addVariantGroup(preset: VariantPreset | "color" | "custom") {
    if (groupBlock) { setNotice(groupBlock); return; }
    if (preset === "color") {
      commit([...value, { group_name: kind ? COLOUR_NAME[kind] : "Color", type: "color", sort_order: 0, kind: "variant", selection: "single", required: true, options: [] }]);
      return;
    }
    const labels = preset === "custom" ? [] : preset.labels;
    const c = combinations([...value.map(g => ({ kind: g.kind, options: g.options })), { kind: "variant", options: labels }]);
    if (c > MAX_COMBINATIONS) { setNotice(tooManyCombinations(c)); return; }
    commit([...value, {
      group_name: preset === "custom" ? "Option" : preset.group, type: preset === "custom" ? "custom" : preset.type || "size", sort_order: 0,
      kind: "variant", selection: "single", required: true, options: labels.map((l, i) => newOption(l, i)),
    }]);
  }

  function addChoiceGroup(selection: "single" | "multi" | "text") {
    commit([...value, {
      group_name: selection === "text" ? "Message" : selection === "multi" ? "Extras" : "Choice",
      type: "custom", sort_order: 0, kind: "choice", selection, required: selection === "single",
      max_length: selection === "text" ? 40 : null, options: selection === "text" ? [] : [newOption("", 0)],
    }]);
  }

  function addChoiceTemplate(t: ChoiceTemplate) {
    if (value.some(g => g.group_name.trim().toLowerCase() === t.group.toLowerCase())) { setNotice(`You already have “${t.group}”. Rename it first to add another.`); return; }
    commit([...value, {
      group_name: t.group, type: "custom", sort_order: 0, kind: "choice", selection: t.selection, required: t.required,
      max_length: t.max_length ?? null, min_select: t.min_select ?? null, max_select: t.max_select ?? null,
      options: (t.options ?? []).map((o, i) => newOption(o.label, i, { price_adjust: o.price ?? 0 })),
    }]);
  }

  /** Add the preset's options that the group does not have yet; refused if it would go over the limit */
  function applyPreset(gi: number, preset: VariantPreset) {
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
      title: `Delete “${g.group_name}”?`,
      confirmLabel: stock > 0 ? "Delete and write off" : "Delete",
      message: `All its options are deleted for good.${stock > 0 ? ` ${stock} in stock will be written off.` : ""} It is removed when you save the product.`,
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
      title: toChoice ? "Stop counting this?" : "Count this in stock?",
      confirmLabel: "Change",
      message: toChoice
        ? `“${g.group_name}” will have no stock of its own.${stock > 0 ? ` ${stock} in stock will be written off.` : ""}`
        : `Every combination with “${g.group_name}” gets its own stock, starting at 0.`,
      run: apply,
    });
  }

  const kinds = kind ? [kind] : KINDS;
  // What this shop sees first (3-5 usual options); the rest of the library sits behind "Browse all templates".
  const recVariantIds = kind ? RECOMMENDED_VARIANTS[kind] : COMMON_VARIANTS;
  const recVariants = recVariantIds.filter(id => id !== "swatch").map(variantPresetById).filter((p): p is VariantPreset => !!p);
  const otherVariants = (run: (p: VariantPreset) => void): MenuItem[] =>
    kinds.flatMap(k => {
      const rest = VARIANT_PRESETS[k].filter(p => !recVariantIds.includes(p.id));
      return rest.length ? [...(kinds.length > 1 ? [{ section: KIND_LABEL[k] } as MenuItem] : []),
        ...rest.map<MenuItem>(p => ({ label: p.menu, onSelect: () => run(p) }))] : [];
    });
  /** "+ From a list" on a group: the usual presets first, the rest behind Browse all templates */
  const presetItems = (run: (p: VariantPreset) => void): { items: MenuItem[]; more: MenuItem[] } => ({
    items: recVariants.map<MenuItem>(p => ({ label: p.menu, onSelect: () => run(p) })),
    more: otherVariants(run),
  });

  const addVariantMenu = {
    items: [
      ...(recVariantIds.length ? [{ section: "Recommended for your shop" } as MenuItem] : []),
      // in the order the shop type expects (e.g. Size, Color, Waist ...)
      ...recVariantIds.flatMap<MenuItem>(id => {
        if (id === "swatch") return [{ label: `${kind ? COLOUR_NAME[kind] : "Color"} (pick colours)`, onSelect: () => addVariantGroup("color") }];
        const p = variantPresetById(id);
        return p ? [{ label: p.menu, onSelect: () => addVariantGroup(p) }] : [];
      }),
      { section: "Other" } as MenuItem,
      { label: "Something else (type your own)", onSelect: () => addVariantGroup("custom") } as MenuItem,
    ],
    more: otherVariants(p => addVariantGroup(p)),
  };

  const choiceKinds: (ShopKind | "custom")[] = kind ? [kind, "custom"] : [...KINDS, "custom"];
  const recChoiceIds = kind ? RECOMMENDED_CHOICES[kind] : COMMON_CHOICES;
  const recChoices = recChoiceIds.map(choiceTemplateById).filter((c): c is ChoiceTemplate => !!c);
  const addChoiceMenu = {
    items: [
      ...(recChoices.length ? [{ section: "Recommended for your shop" } as MenuItem,
        ...recChoices.map<MenuItem>(c => ({ label: c.menu, onSelect: () => addChoiceTemplate(c) }))] : []),
      { section: "Start from scratch" } as MenuItem,
      { label: "Pick one", hint: "Hot or iced", onSelect: () => addChoiceGroup("single") } as MenuItem,
      { label: "Pick several", hint: "Toppings", onSelect: () => addChoiceGroup("multi") } as MenuItem,
      { label: "Type an answer", hint: "Message on the cake", onSelect: () => addChoiceGroup("text") } as MenuItem,
    ],
    more: choiceKinds.flatMap(k => {
      const rest = CHOICE_TEMPLATES[k].filter(c => !recChoiceIds.includes(c.id));
      return rest.length ? [{ section: KIND_LABEL[k] } as MenuItem, ...rest.map<MenuItem>(c => ({ label: c.menu, onSelect: () => addChoiceTemplate(c) }))] : [];
    }),
  };

  const counterColor = total > MAX_COMBINATIONS ? "var(--danger)" : total >= WARN_COMBINATIONS ? "var(--warning, #f59e0b)" : "var(--text-muted)";

  /** The ⋮ of an option row: Pause / Resume, Delete */
  const optionMenu = (gi: number, oi: number): MenuItem[] => {
    const paused = value[gi].options[oi].status === "paused";
    return [
      { label: paused ? "Resume selling" : "Pause", hint: paused ? undefined : "Hidden for now, stock kept", onSelect: () => setOption(gi, oi, { status: paused ? "active" : "paused" }) },
      { label: "Delete", hint: "Removed for good", danger: true, onSelect: () => removeOption(gi, oi) },
    ];
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }} data-testid="variants-editor">
      {/* ── Variants ── */}
      {!madeToOrder && (
        <section style={box} data-testid="variants-section">
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 8, flexWrap: "wrap" }}>
            <div style={{ flex: 1, minWidth: 200 }}>
              <p style={title}>Variants</p>
              <p style={hint}>Separate stock for each. Size, colour, storage, volume.</p>
            </div>
            <span data-testid="combo-counter" style={{ fontSize: 12, fontWeight: 700, color: counterColor, whiteSpace: "nowrap" }}>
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
                    onChange={e => setGroup(gi, { group_name: e.target.value })} style={{ width: 190, fontSize: 13, fontWeight: 700, padding: "4px 8px" }} />
                  {!isColor && <Menu label="Add from a list" className="btn-outline" style={{ fontSize: 12, padding: "4px 10px" }} items={presetItems(p => applyPreset(gi, p)).items} more={presetItems(p => applyPreset(gi, p)).more}>+ From a list</Menu>}
                  <span style={{ flex: 1 }} />
                  <Menu label="Group actions" testId="group-menu" items={[
                    { label: "Make it a choice", hint: "No stock of its own", onSelect: () => changeKind(gi) },
                    { label: "Delete", danger: true, onSelect: () => removeGroup(gi) },
                  ]} />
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
                    {g.options.map((o, oi) => {
                      const paused = o.status === "paused";
                      return (
                        <div key={o.id ?? `n${oi}`} style={{ ...row(isColor, !!legacyStock), opacity: paused ? 0.6 : 1 }} data-testid="option-row">
                          {isColor && <input type="color" aria-label="Swatch" value={o.hex_color || "#888888"} onChange={e => setOption(gi, oi, { hex_color: e.target.value })}
                            style={{ width: 28, height: 28, border: "none", borderRadius: 6, cursor: "pointer", padding: 0 }} />}
                          <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                            <input className="admin-input" style={{ ...inputSm, flex: 1, minWidth: 0 }} value={o.label} placeholder="Name" aria-label="Option name" onChange={e => setOption(gi, oi, { label: e.target.value })} />
                            {paused && <span className="badge badge-pending" style={{ fontSize: 10 }}>Paused</span>}
                          </div>
                          <input type="number" step="0.01" className="admin-input" style={inputSm} value={o.price_adjust || ""} placeholder="+ $0.00" aria-label="Price extra" onChange={e => setOption(gi, oi, { price_adjust: +e.target.value })} />
                          {legacyStock && <input type="number" className="admin-input" style={inputSm} value={o.stock_adjust || ""} placeholder="Stock" aria-label="Stock" onChange={e => setOption(gi, oi, { stock_adjust: +e.target.value })} />}
                          <Menu label={`Actions for ${o.label || "option"}`} testId="option-menu" items={optionMenu(gi, oi)} />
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

          {variantIdx.length === 0 && <p style={{ ...hint, margin: "10px 0" }}>No variants: one item, one stock count.</p>}

          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", marginTop: 10 }}>
            <Menu label="Add a variant" align="left" disabled={!!groupBlock} testId="add-group" className="btn-outline" style={{ fontSize: 12, padding: "6px 12px" }} items={addVariantMenu.items} more={addVariantMenu.more}>+ Add a variant</Menu>
            {groupBlock && <span style={warnText}>{groupBlock}</span>}
          </div>
        </section>
      )}

      {madeToOrder && (
        <p style={{ ...hint, border: "1px dashed var(--border)", borderRadius: 10, padding: 10 }}>
          Made to order: nothing is counted, so everything here is a choice.
        </p>
      )}

      {/* ── Choices ── */}
      <section style={box} data-testid="choices-section">
        <div>
          <p style={title}>Choices</p>
          <p style={hint}>No stock. Cake message, sugar level, gift wrap.</p>
        </div>

        {choiceIdx.map(gi => {
          const g = value[gi];
          const text = g.selection === "text";
          const block = addBlock(gi);
          const showTime = timeShown[gi] || g.options.some(o => o.lead_time_minutes);
          return (
            <div key={gi} style={groupBox} data-testid="choice-group">
              <div style={groupHead}>
                <input className="admin-input" aria-label="Group name" value={g.group_name} maxLength={30}
                  onChange={e => setGroup(gi, { group_name: e.target.value })} style={{ width: 190, fontSize: 13, fontWeight: 700, padding: "4px 8px" }} />
                <select className="admin-input" aria-label="How customers answer" style={{ width: 140, fontSize: 12, padding: "4px 8px" }} value={g.selection || "single"}
                  onChange={e => {
                    const selection = e.target.value as "single" | "multi" | "text";
                    setGroup(gi, { selection, options: selection === "text" ? [] : g.options.length ? g.options : [newOption("", 0)],
                      max_length: selection === "text" ? g.max_length || 40 : null, max_select: selection === "multi" ? g.max_select ?? null : null, min_select: selection === "multi" ? g.min_select ?? null : null });
                  }}>
                  <option value="single">Pick one</option><option value="multi">Pick several</option><option value="text">Type an answer</option>
                </select>
                <label style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 12 }}>
                  <input type="checkbox" checked={!!g.required} onChange={e => setGroup(gi, { required: e.target.checked })} /> Required
                </label>
                <span style={{ flex: 1 }} />
                <Menu label="Group actions" testId="group-menu" items={[
                  ...(!madeToOrder && !text ? [{ label: "Count it in stock", hint: "Make it a variant", onSelect: () => changeKind(gi) } as MenuItem] : []),
                  ...(!text && !showTime ? [{ label: "Add extra preparation time", onSelect: () => setTimeShown(s => ({ ...s, [gi]: true })) } as MenuItem] : []),
                  { label: "Delete", danger: true, onSelect: () => removeGroup(gi) },
                ]} />
              </div>

              {text && (
                <label style={smallLabel}>
                  Longest answer
                  <input type="number" min={1} max={500} className="admin-input" style={{ ...inputSm, width: 80 }} value={g.max_length || ""} onChange={e => setGroup(gi, { max_length: +e.target.value || null })} />
                  characters
                </label>
              )}
              {g.selection === "multi" && (
                <label style={smallLabel}>
                  Pick at least
                  <input type="number" min={0} className="admin-input" style={{ ...inputSm, width: 64 }} value={g.min_select ?? ""} placeholder="0" onChange={e => setGroup(gi, { min_select: e.target.value === "" ? null : +e.target.value })} />
                  and up to
                  <input type="number" min={1} className="admin-input" style={{ ...inputSm, width: 64 }} value={g.max_select ?? ""} placeholder="any" onChange={e => setGroup(gi, { max_select: +e.target.value || null })} />
                </label>
              )}

              {!text && g.options.length > 0 && (
                <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 8 }}>
                  {g.options.map((o, oi) => {
                    const paused = o.status === "paused";
                    return (
                      <div key={o.id ?? `n${oi}`} style={{ ...choiceRow(!!showTime), opacity: paused ? 0.6 : 1 }} data-testid="option-row">
                        <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                          <input className="admin-input" style={{ ...inputSm, flex: 1, minWidth: 0 }} value={o.label} placeholder="Name" aria-label="Option name" onChange={e => setOption(gi, oi, { label: e.target.value })} />
                          {paused && <span className="badge badge-pending" style={{ fontSize: 10 }}>Paused</span>}
                        </div>
                        <input type="number" step="0.01" className="admin-input" style={inputSm} value={o.price_adjust || ""} placeholder="+ $0.00" aria-label="Price extra" onChange={e => setOption(gi, oi, { price_adjust: +e.target.value })} />
                        {showTime && <input type="number" min={0} step="0.5" className="admin-input" style={inputSm} placeholder="+ hours" aria-label="Extra preparation hours"
                          value={o.lead_time_minutes ? o.lead_time_minutes / 60 : ""} onChange={e => setOption(gi, oi, { lead_time_minutes: e.target.value ? Math.round(+e.target.value * 60) : null })} />}
                        <Menu label={`Actions for ${o.label || "option"}`} testId="option-menu" items={optionMenu(gi, oi)} />
                      </div>
                    );
                  })}
                </div>
              )}
              {!text && (
                <button type="button" className="btn-outline" style={{ marginTop: 8, fontSize: 12 }} disabled={!!block} onClick={() => addOption(gi)}>+ Add option</button>
              )}
            </div>
          );
        })}

        <div style={{ marginTop: 10 }}>
          <Menu label="Add a choice" align="left" testId="add-choice" className="btn-outline" style={{ fontSize: 12, padding: "6px 12px" }} items={addChoiceMenu.items} more={addChoiceMenu.more}>+ Add a choice</Menu>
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
const title: React.CSSProperties = { fontSize: 14, fontWeight: 700, color: "var(--text)" };
const hint: React.CSSProperties = { fontSize: 12, color: "var(--text-muted)", marginTop: 2 };
const warnText: React.CSSProperties = { fontSize: 12, color: "var(--warning, #b45309)", marginTop: 6 };
const inputSm: React.CSSProperties = { fontSize: 12, padding: "6px 8px", height: 32 };
const smallLabel: React.CSSProperties = { display: "flex", alignItems: "center", gap: 6, fontSize: 12, marginTop: 8, flexWrap: "wrap" };
const row = (color: boolean, legacy: boolean): React.CSSProperties => ({
  display: "grid", gap: 6, alignItems: "center",
  gridTemplateColumns: `${color ? "32px " : ""}minmax(0,1fr) 90px${legacy ? " 70px" : ""} 32px`,
});
const choiceRow = (time: boolean): React.CSSProperties => ({
  display: "grid", gap: 6, alignItems: "center", gridTemplateColumns: `minmax(0,1fr) 90px${time ? " 80px" : ""} 32px`,
});
