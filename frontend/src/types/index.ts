// ── Auth ───────────────────────────────────────────────────────

export type UserRole = "user" | "merchant_admin" | "super_admin";
export type AdminDisplayRole = "super_admin" | "merchant";

export interface AdminUser {
  id: number;
  email: string;
  name: string;
  role: AdminDisplayRole;
  merchant_id?: number | null;
  merchant_name?: string;
  /** Shop accounts only: the owner runs the shop, managers run the day, staff do the daily work. */
  merchant_role?: ShopRole;
}

export type ShopRole = "owner" | "manager" | "staff";

/** Someone who can sign in to a shop (Staff page). */
export interface ShopAccount {
  id: number;
  full_name: string;
  email: string;
  role: ShopRole;
  is_active: boolean;
  telegram_id: number | null;
  last_login: string | null;
  created_at: string;
  is_you: boolean;
}

/** A shop's curated, ordered product list. Only "manual" exists today; "smart" is reserved. */
export interface ShopCollection {
  id: number;
  merchant_id: number;
  type: "manual" | "smart";
  title: string;
  description: string | null;
  cover_url: string | null;
  sort_order: number;
  is_active: boolean;
  starts_at: string | null;
  ends_at: string | null;
}

/** A collection as customers get it: only visible ones, with their active products. */
export interface PublicCollection extends ShopCollection {
  product_count: number;
  products: Product[];
  merchant?: { id: number; name: string; logo_url?: string | null; icon_emoji?: string | null };
}

/** A collection in the dashboard: every one, with its state. */
export interface AdminCollection extends ShopCollection {
  product_ids: number[];
  visible_product_count: number;
  /** draft = not shown (switched off, or no active product yet); live = customers see it */
  status: "draft" | "live" | "scheduled" | "ended";
  draft_reason: "off" | "no_products" | null;
}

/** One entry in a shop's activity log. */
export interface ActivityEntry {
  id: number;
  actor_type: "owner" | "manager" | "staff" | "super_admin" | "system" | "user";
  actor_id: string | null;
  actor_name: string | null;
  action: string;
  target_type: string;
  target_id: number | null;
  target_label: string | null;
  old_value: Record<string, unknown> | null;
  new_value: Record<string, unknown> | null;
  created_at: string;
}

export interface TelegramUser {
  id: string;
  telegram_id: number;
  name: string;
  avatar_url?: string | null;
}

export interface AuthResponse {
  access_token: string;
  expires_in: number;
  user: AdminUser | TelegramUser;
}

// ── Merchant ───────────────────────────────────────────────────

export interface Merchant {
  id: number;
  name: string;
  slug: string;
  owner_name: string;
  email: string;
  phone?: string;
  tagline?: string;
  description?: string;
  icon_emoji?: string;
  accent_color?: string;
  plan: string;
  status: string;
  fb_page?: string;
  instagram?: string;
  logo_url?: string | null;
  is_featured?: boolean;
  telegram_group_id?: number | null;
  address?: string | null;
  latitude?: number | null;
  longitude?: number | null;
  delivery_radius_km?: number | null;
  /** Migration 017. Null/absent = platform defaults (always open, standard fee bands, no minimum). */
  opening_hours?: Record<string, [string, string][]> | null;
  delivery_base_fee?: number | string | null;
  delivery_per_km_fee?: number | string | null;
  min_order_amount?: number | string | null;
  /** Migration 029: the average of the shop's visible reviews and how many there are. */
  rating?: number | null;
  rating_count?: number;
  /** Migration 024. Null = not categorised yet; the names come from the API next to the ids. */
  shop_category_id?: number | null;
  shop_subcategory_id?: number | null;
  shop_category?: string | null;
  shop_subcategory?: string | null;
  product_count?: number;
  order_count?: number;
  /** Average of the shop's product reviews, from the shops list (until it has shop reviews of its own). */
  product_rating?: number | null;
  product_review_count?: number;
  created_at?: string;
}

/** What kind of shop a merchant runs (GET /shop-categories). `shop_count` = active shops under it. */
export interface ShopCategory {
  id: number;
  name: string;
  shop_count?: number;
  subcategories: { id: number; name: string; shop_count?: number }[];
}

// ── Product ────────────────────────────────────────────────────

export interface Product {
  id: number;
  name: string;
  slug: string;
  description?: string;
  merchant_id: number;
  merchant_name?: string;
  merchant_icon?: string | null;
  merchant_logo_url?: string | null;
  merchant_status?: string | null;
  category_id?: number | null;
  category_name?: string;
  base_price: number;
  compare_price?: number | null;
  stock: number;
  sku?: string;
  weight?: string;
  icon_emoji?: string;
  primary_image?: string | null;
  rating_avg?: number;
  review_count?: number;
  is_active: boolean;
  is_featured?: boolean;
  delivery_days?: number;
  created_at?: string;
  images?: ProductImage[];
  variants?: VariantGroup[];
  has_variants?: boolean;
  /** Stock (migration 043). "made_to_order" products are not counted; stocked ones have `skus`. */
  stock_mode?: StockMode;
  /** Dashboard list (migration 043): In stock / Low / Out of stock / Made to order, and the available / reserved split */
  stock_state?: "in" | "low" | "out" | "made_to_order";
  available_quantity?: number;
  reserved_quantity?: number;
  low_stock_items?: number;
  out_of_stock_items?: number;
  /** The product's only item when it has no options (quick + / - in the list), else null */
  sole_sku_id?: string | null;
  daily_limit?: number | null;
  sold_out_until?: string | null;
  lead_time_minutes?: number | null;
  low_stock_threshold?: number;
  unit?: string;
  /** Made to order: how many were ordered today (Cambodia time) */
  sold_today?: number;
  /** Stocked: one per combination of the variant options (shop staff also get `sku_code`) */
  skus?: ProductSku[];
  /** Product details (migration 036) */
  attribute_template_id?: number | null;
  attributes?: Record<string, AttributeValue>;
  attribute_template?: { id: number; name: string } | null;
  attribute_details?: { key: string; label: string; value: string }[];
}

export type AttributeValue = string | number | boolean | string[];
export type AttributeType = "text" | "number" | "select" | "multi_select" | "boolean";

export interface AttributeField {
  id: number;
  template_id: number;
  key: string;
  label: string;
  type: AttributeType;
  unit: string | null;
  options: { value: string; label: string }[];
  filterable: boolean;
  importance: "recommended" | "optional";
  help_text: string | null;
  min_value: number | null;
  max_value: number | null;
  sort_order: number;
  is_active: boolean;
}

export interface AttributeTemplate {
  id: number;
  key: string;
  shop_category_id: number;
  shop_subcategory_ids: number[];
  name: string;
  sort_order: number;
  is_active: boolean;
  fields: AttributeField[];
  shop_type?: string;      // super admin list
  product_count?: number;  // super admin list
}

/** One detail filter with its values and counts (GET /search/products). */
export interface SearchFacet {
  key: string;
  label: string;
  type: AttributeType;
  unit: string | null;
  help_text: string | null;
  options?: { value: string; label: string; count: number; selected: boolean }[];
  min?: number | null;
  max?: number | null;
  count?: number;
  selected?: boolean;
  selected_min?: number | null;
  selected_max?: number | null;
}

export interface ProductImage {
  id: number;
  url: string;
  alt_text?: string;
  sort_order: number;
}

export type StockMode = "stocked" | "made_to_order";

export interface VariantGroup {
  id: number;
  group_name: string;
  type: string;
  sort_order: number;
  /** variant = stock per combination (size, colour); choice = never counted (flavour, sugar, a cake message) */
  kind?: "variant" | "choice";
  selection?: "single" | "multi" | "text";
  required?: boolean;
  min_select?: number | null;
  max_select?: number | null;
  max_length?: number | null;
  options: VariantOption[];
}

/** One combination of variant options: its own stock (migration 043) */
export interface ProductSku {
  id: string;
  /** ids of the variant options that make this combination ([] for a product without options) */
  option_ids: number[];
  status: "active" | "paused" | "retired";
  stock: number;
  /** only for the shop's own staff */
  sku_code?: string;
}

export interface VariantOption {
  id: number;
  label: string;
  hex_color?: string;
  price_adjust: number;
  stock_adjust: number;
  is_popular: boolean;
  is_active: boolean;
  sort_order: number;
  /** active / paused (not sold for now). Deleted options are not returned. */
  status?: "active" | "paused" | "retired";
  lead_time_minutes?: number | null;
}

// ── Category ───────────────────────────────────────────────────

export interface Category {
  id: number;
  name: string;
  name_kh?: string;
  merchant_id?: number | null;
  merchant_name?: string | null;
  icon_emoji?: string;
  image_url?: string | null;
  sort_order?: number;
  is_active?: boolean;
  product_count?: number;
}

export interface CategoryBanner {
  id: number;
  category_id: number;
  category_name?: string;
  title: string;
  subtitle?: string | null;
  image_url?: string | null;
  placement: "home" | "category";
  sort_order: number;
  is_active: boolean;
  created_at?: string;
}

// ── Order ──────────────────────────────────────────────────────

export interface OrderItem {
  id: number;
  product_id?: number;
  product_name: string;
  product_sku?: string;
  quantity: number;
  unit_price: number;
  subtotal: number;
  selected_variants?: unknown;
}

export interface Order {
  id: number;
  order_code: string;
  user_id: number;
  customer_name?: string;
  customer_phone?: string;
  merchant_id: number;
  merchant_name?: string;
  subtotal: number;
  discount_amount?: number;
  delivery_fee?: number;
  total: number;
  status: string;
  delivery_address?: string;
  payment_method?: string;
  payment_status?: string;
  customer_note?: string;
  admin_note?: string;
  created_at?: string;
  updated_at?: string;
  /** Live columns from the delivery/payment migrations */
  delivery_type?: "delivery" | "pickup" | null;
  delivery_name?: string | null;
  delivery_phone?: string | null;
  delivery_latitude?: number | null;
  delivery_longitude?: number | null;
  distance_km?: number | null;
  paid_at?: string | null;
  items?: OrderItem[];
  /** Who is bringing it and how far it got (null for pickup orders and until a driver is assigned). */
  delivery?: DeliveryInfo | null;
  /** The customer's review of the shop for this order (null until they leave one). */
  shop_review?: { id: number; rating: number; comment?: string | null; created_at?: string } | null;
  /** Money going back to the customer when a paid KHQR/card order did not go ahead (null if none). */
  refund?: OrderRefund | null;
}

export interface OrderRefund {
  id: number;
  amount: string | number;
  currency?: string;
  reason: "order_cancelled" | "paid_after_cancellation" | "paid_after_expiry";
  status: "pending" | "refunded";
  refund_reference?: string | null;
  created_at?: string;
  completed_at?: string | null;
}

/** A refund in the platform admin's list. */
export interface Refund extends OrderRefund {
  order_id: number;
  order_code?: string | null;
  merchant_id?: number | null;
  merchant_name?: string | null;
  user_id?: number | null;
  payment_method: string;
  payment_ref?: string | null;
  reason_text?: string;
  note?: string | null;
  completed_by_name?: string | null;
}

// ── Coupons ────────────────────────────────────────────────────

export interface Coupon {
  id: number;
  code: string;
  title: string;
  subtitle?: string | null;
  type: "percent" | "fixed" | string;
  value: number | string;
  /** "10% off" / "$2 off" */
  discount_text: string;
  min_order: number;
  expires_at?: string | null;
  /** Null = valid at every shop. */
  merchant_id: number | null;
  shop_name?: string | null;
  per_user_limit?: number | null;
  /** Uses left for everyone, when the coupon has a cap. */
  remaining?: number | null;
  audience: "public" | "private";
  /** Applied at checkout without picking it. */
  auto_apply: boolean;
}

/** A public coupon in the browse list. */
export interface PublicCoupon extends Coupon {
  claimed: boolean;
  used_by_me: number;
  usable: boolean;
  reason?: string | null;
}

/** A coupon in the customer's wallet. */
export interface WalletCoupon extends Coupon {
  status: "available" | "used" | "expired" | "used_up" | "inactive";
  source: "claimed" | "granted";
  used_by_me: number;
}

/** A coupon offered for the cart at checkout. */
export interface EligibleCoupon extends Coupon {
  eligible: boolean;
  /** Why it cannot be used yet, e.g. "Spend $4.20 more (minimum $20.00)". */
  reason?: string | null;
  /** What it would take off this cart. */
  discount: number;
  in_wallet: boolean;
}

// ── Shop reviews ───────────────────────────────────────────────

export interface ShopReviewSummary {
  rating: number | null;
  count: number;
  /** How many reviews gave each star, "5" .. "1". */
  distribution: Record<string, number>;
}

export interface ShopReview {
  id: number;
  rating: number;
  comment?: string | null;
  created_at?: string;
  /** First name and last initial, e.g. "Mai S." */
  reviewer: string;
  /** Admin lists only. */
  is_visible?: boolean;
  shop_name?: string | null;
}

// ── Deliveries ─────────────────────────────────────────────────

/** assigned -> accepted -> picked_up -> delivered, or failed / cancelled / declined */
export interface DeliveryInfo {
  status: string;
  driver: { name?: string | null; phone?: string | null; vehicle?: string | null };
  accepted_at?: string | null;
  picked_up_at?: string | null;
  delivered_at?: string | null;
  /** Only in the shop's view. */
  failure_reason?: string | null;
  /** Only in the customer's view, while the driver is on the way: given to the driver at the door. */
  confirmation_code?: string | null;
}

export interface DriverProfile {
  id: number;
  merchant_id: number | null;
  full_name: string;
  phone: string;
  vehicle?: string | null;
  is_active: boolean;
  is_available: boolean;
}

/** One delivery as the driver sees it: everything needed to do the job. */
export interface DriverJob {
  delivery: { id: number; status: string; assigned_at?: string; accepted_at?: string | null; picked_up_at?: string | null; delivered_at?: string | null; failure_reason?: string | null };
  order: { id: number; code: string; status: string; total: number | string; payment_method: string; note?: string | null; created_at?: string; item_count: number; items: string[] };
  /** Cash the driver must collect (cash on delivery, not yet paid); 0 otherwise. */
  collect_cash: number;
  shop: { name?: string | null; phone?: string | null; address?: string | null; lat?: number | null; lng?: number | null };
  customer: { name?: string | null; phone?: string | null; address?: string | null; lat?: number | null; lng?: number | null; distance_km?: number | string | null };
}

/** A driver a shop can give an order to. */
export interface AssignableDriver {
  id: number;
  full_name: string;
  phone: string;
  vehicle?: string | null;
  merchant_id: number | null;
  is_available: boolean;
  active_jobs: number;
}

/** A driver in the admin lists. */
export interface AdminDriver extends DriverProfile {
  shop_name?: string | null;
  active_jobs: number;
}

// ── Cart ───────────────────────────────────────────────────────

export interface CartItem {
  id: number;
  cart_id: number;
  product_id: number;
  merchant_id?: number;
  quantity: number;
  unit_price: number;
  line_total: number;
  product_name?: string;
  icon_emoji?: string;
  merchant_name?: string;
  primary_image?: string;
  selected_variants?: unknown;
}

export interface Cart {
  items: CartItem[];
  item_count: number;
  subtotal: number;
}

// ── User ───────────────────────────────────────────────────────

export interface User {
  id: number;
  telegram_id?: number;
  username?: string;
  first_name?: string;
  last_name?: string;
  email?: string;
  phone?: string;
  language?: string;
  address?: string;
  is_active?: boolean;
  created_at?: string;
}

// ── Support ────────────────────────────────────────────────────

export interface SupportTicket {
  id: number;
  subject: string;
  status: "open" | "replied" | "closed";
  order_id?: number | null;
  customer_name?: string;
  customer_username?: string;
  last_message?: string;
  message_count?: number;
  created_at?: string;
  updated_at?: string;
  messages?: TicketMessage[];
}

export interface TicketMessage {
  id: number;
  ticket_id: number;
  sender_type: "customer" | "merchant";
  sender_id?: number;
  body: string;
  created_at: string;
}

// ── Promo ──────────────────────────────────────────────────────

export interface PromoCode {
  id: number;
  merchant_id: number;
  code: string;
  type: "percent" | "fixed";
  value: number;
  min_order?: number | null;
  max_uses?: number | null;
  used_count: number;
  expires_at?: string | null;
  is_active: boolean;
  created_at?: string;
}

// ── Review ─────────────────────────────────────────────────────

export interface Review {
  id: number;
  product_id: number;
  user_id: number;
  rating: number;
  comment?: string | null;
  user_name?: string;
  product_name?: string;
  is_approved?: boolean;
  created_at?: string;
}

// ── Notification ───────────────────────────────────────────────

export interface Notification {
  id: number;
  /** Null on a shop-inbox notification (those carry merchant_id instead). */
  user_id?: number | null;
  merchant_id?: number | null;
  /** The stored enum: order_update | promo | system. */
  type: string;
  /** What happened (migration 027): order_placed, order_paid, order_status, review_request, new_order, payout, ... */
  kind?: string | null;
  title: string;
  body: string;
  ref_id?: number | null;
  /** Where a tap goes inside the app, e.g. /shop/order/35 (migration 027). */
  link?: string | null;
  is_read?: boolean;
  sent_at?: string;
  user_name?: string;
}

// ── Seller applications ────────────────────────────────────────

export type SellerApplicationStatus = "pending" | "under_review" | "approved" | "rejected";

export interface SellerApplication {
  id: number;
  seller_type: "individual" | "company";
  full_name: string;
  email: string;
  phone?: string | null;
  gender?: string | null;
  date_of_birth?: string | null;
  company_name?: string | null;
  store_name: string;
  store_description?: string | null;
  logo_url?: string | null;
  province?: string | null;
  district?: string | null;
  commune?: string | null;
  address_line1?: string | null;
  address_line2?: string | null;
  shop_category_id?: number | null;
  shop_subcategory_id?: number | null;
  status: SellerApplicationStatus;
  review_note?: string | null;
  merchant_id?: number | null;
  created_at?: string;
  reviewed_at?: string | null;
}

// ── Loyalty ────────────────────────────────────────────────────

export interface LoyaltyAccount {
  id: number;
  user_id: number;
  balance: number;
  lifetime_points: number;
  tier: "bronze" | "silver" | "gold";
  enabled?: boolean;
  next_tier?: string | null;
  points_to_next?: number;
  multiplier?: number;
}

export interface LoyaltySettings {
  id: number;
  is_enabled: boolean;
  points_per_dollar: number;
  points_value_cents: number;
  min_redeem_points: number;
  bronze_threshold: number;
  silver_threshold: number;
  gold_threshold: number;
  silver_multiplier: number;
  gold_multiplier: number;
  redeem_coupon_days?: number;
}

// ── AI ─────────────────────────────────────────────────────────

export interface AIConversation {
  id: number;
  user_id: number;
  title: string;
  status: string;
  message_count: number;
  created_at: string;
  updated_at: string;
  messages?: AIMessage[];
}

export interface AIMessage {
  id: number;
  conversation_id: number;
  role: "user" | "assistant";
  content: string;
  token_count?: number;
  created_at: string;
}

// ── Dashboard Stats ────────────────────────────────────────────

export interface DashboardStats {
  totalProducts: number;
  totalOrders: number;
  totalRevenue: number;
  pendingOrders: number;
  totalUsers: number;
  todayOrders: number;
  todayRevenue: number;
  /** Discounts paid by the shop (came out of its revenue) */
  merchantFundedDiscounts?: number;
  /** Discounts paid by the platform (a shop's revenue already includes them) */
  platformFundedDiscounts?: number;
}
