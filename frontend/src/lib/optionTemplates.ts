/**
 * Ready-made option groups, by kind of shop. A merchant picks one from "Add from a template" instead of typing it.
 *  - Variant presets: counted in stock (size, shade, volume, storage ...).
 *  - Choice templates: never counted (flavour, sugar level, toppings, a message, engraving ...).
 * Later (Stage E) these move onto the attribute templates so the super admin can edit them.
 */

export type ShopKind = "fashion" | "beauty" | "food" | "electronics" | "home";
export type GroupType = "size" | "color" | "weight" | "storage" | "custom";

export interface VariantPreset { id: string; menu: string; group: string; labels: string[]; type?: GroupType }

export interface ChoiceTemplate {
  id: string; menu: string; group: string;
  selection: "single" | "multi" | "text";
  required: boolean;
  options?: { label: string; price?: number }[];
  max_length?: number; min_select?: number; max_select?: number;
}

export const KIND_LABEL: Record<ShopKind | "custom", string> = {
  fashion: "Clothes, shoes & jewellery", beauty: "Beauty & skincare", food: "Cakes, food & drinks", electronics: "Electronics", home: "Home",
  custom: "Custom products",
};

export const VARIANT_PRESETS: Record<ShopKind, VariantPreset[]> = {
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
    { id: "ring", menu: "Jewellery: ring size (5–10)", group: "Ring size", labels: ["5", "6", "7", "8", "9", "10"] },
    { id: "material", menu: "Jewellery: material", group: "Material", labels: ["Gold", "Silver", "Rose gold", "Platinum"] },
    { id: "bracelet", menu: "Jewellery: bracelet length", group: "Length", labels: ["15 cm", "16 cm", "17 cm", "18 cm", "19 cm"] },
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
    { id: "region", menu: "Region", group: "Region", labels: ["Cambodia", "Global", "USA"] },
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

/** The swatch group's usual name by kind of shop */
export const COLOUR_NAME: Record<ShopKind, string> = {
  fashion: "Color", beauty: "Shade", food: "Color", electronics: "Color", home: "Finish",
};

const GIFT: ChoiceTemplate = { id: "gift", menu: "Gift wrap", group: "Gift wrap", selection: "single", required: false, options: [{ label: "Yes, wrap it", price: 1 }] };

export const CHOICE_TEMPLATES: Record<ShopKind | "custom", ChoiceTemplate[]> = {
  fashion: [GIFT, { id: "engrave", menu: "Engraving (text)", group: "Engraving", selection: "text", required: false, max_length: 30 }],
  beauty: [GIFT],
  food: [
    { id: "cake-size", menu: "Cake size (with prices)", group: "Size", selection: "single", required: true, options: [{ label: '6" · serves 6–8' }, { label: '8" · serves 10–12', price: 5 }, { label: '10" · serves 14–16', price: 10 }] },
    { id: "flavour", menu: "Flavour", group: "Flavour", selection: "single", required: true, options: [{ label: "Chocolate" }, { label: "Vanilla" }, { label: "Strawberry" }, { label: "Matcha" }] },
    { id: "message", menu: "Message on the cake (text)", group: "Message on the cake", selection: "text", required: false, max_length: 40 },
    { id: "decor", menu: "Decorations (pick several)", group: "Decorations", selection: "multi", required: false, max_select: 3, options: [{ label: "Fresh fruit", price: 2 }, { label: "Sprinkles", price: 1 }, { label: "Candles", price: 0.5 }, { label: "Flowers", price: 3 }] },
    { id: "spice", menu: "Spice level", group: "Spice level", selection: "single", required: true, options: [{ label: "None" }, { label: "Mild" }, { label: "Medium" }, { label: "Hot" }] },
    { id: "toppings", menu: "Extra toppings (pick several)", group: "Extra toppings", selection: "multi", required: false, options: [{ label: "Extra egg", price: 0.5 }, { label: "Extra rice", price: 0.5 }, { label: "Extra meat", price: 1.5 }] },
    { id: "ice", menu: "Ice level", group: "Ice level", selection: "single", required: true, options: [{ label: "Less" }, { label: "Normal" }, { label: "Extra" }] },
    { id: "sugar", menu: "Sugar level", group: "Sugar level", selection: "single", required: true, options: [{ label: "0%" }, { label: "25%" }, { label: "50%" }, { label: "75%" }, { label: "100%" }] },
    { id: "hotice", menu: "Hot or iced", group: "Hot or iced", selection: "single", required: true, options: [{ label: "Hot" }, { label: "Iced", price: 0.25 }] },
    { id: "portion-c", menu: "Portion size", group: "Portion", selection: "single", required: true, options: [{ label: "Small" }, { label: "Medium", price: 1 }, { label: "Large", price: 2 }] },
    { id: "drink-size", menu: "Drink size", group: "Size", selection: "single", required: true, options: [{ label: "Small" }, { label: "Medium", price: 0.5 }, { label: "Large", price: 1 }] },
  ],
  electronics: [GIFT],
  home: [GIFT, { id: "custom-size", menu: "Custom size (note)", group: "Size needed", selection: "text", required: false, max_length: 60 }],
  custom: [
    { id: "engraving", menu: "Engraving (text)", group: "Engraving", selection: "text", required: false, max_length: 30 },
    { id: "print", menu: "Print colour", group: "Print colour", selection: "single", required: true, options: [{ label: "Black" }, { label: "White" }, { label: "Full colour", price: 2 }] },
    { id: "note", menu: "Note for the maker (text)", group: "Note for the maker", selection: "text", required: false, max_length: 120 },
  ],
};


// ── Recommended first, everything else behind "Browse all templates" ─────────────────────────
// A shop usually needs 3-5 common options. These lists decide what the "+ Add" menus show first, in this order.
// "swatch" is the colour picker (named Shade, Finish ... by COLOUR_NAME).

export const RECOMMENDED_VARIANTS: Record<ShopKind, string[]> = {
  fashion: ["letters", "swatch", "waist", "shoes-w", "free"],      // Size, Color, Waist, Shoes size, Free size
  beauty: ["swatch", "ml", "g"],                                   // Shade, Volume, Weight
  electronics: ["storage", "ram", "swatch", "region", "connector"],// Storage, Memory, Color, Region, Connector
  home: ["swatch", "sml", "bed"],
  food: [],                                                        // food is made to order: choices, not counted variants
};
/** Shown when the shop's kind is not known (e.g. a super admin before choosing a shop) */
export const COMMON_VARIANTS = ["swatch", "letters", "ml", "storage"];

export const RECOMMENDED_CHOICES: Record<ShopKind | "custom", string[]> = {
  food: ["cake-size", "flavour", "message", "decor", "toppings", "portion-c", "hotice", "sugar", "ice", "drink-size"],
  fashion: ["gift"],
  beauty: ["gift"],
  electronics: ["gift"],
  home: ["gift", "custom-size"],
  custom: ["engraving", "print", "note"],
};
export const COMMON_CHOICES = ["gift", "engraving", "message"];

const ALL_VARIANT_PRESETS: VariantPreset[] = Object.values(VARIANT_PRESETS).flat();
const ALL_CHOICE_TEMPLATES: ChoiceTemplate[] = Object.values(CHOICE_TEMPLATES).flat();
export const variantPresetById = (id: string) => ALL_VARIANT_PRESETS.find(p => p.id === id);
export const choiceTemplateById = (id: string) => ALL_CHOICE_TEMPLATES.find(t => t.id === id);
