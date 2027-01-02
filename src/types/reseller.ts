export interface ProductDuration {
  key?: string;
  duration: string;
  price: number;
  usd_price?: number;
  inr_price?: number;
  stock: number;
  maintenance: boolean;
  has_custom_price?: boolean;
}

export interface CatalogProduct {
  pid: number;
  product_id?: string;
  name: string;
  system: string;
  status: string;
  is_maintenance: boolean;
  durations: ProductDuration[];
}

export interface BalanceResponse {
  status: "success" | "error";
  code?: string;
  message?: string;
  balance?: number;
  currency?: string;
  user_id?: string;
  email?: string;
}

export interface CatalogResponse {
  status: "success" | "error";
  code?: string;
  message?: string;
  storefrontEnabled?: boolean;
  rateMultiplier?: number;
  markupPercent?: number;
  inrPerUsdt?: number;
  products?: CatalogProduct[];
}

export interface BuyResponse {
  status: "success" | "error";
  code?: string;
  message?: string;
  order_id?: string;
  product_name?: string;
  duration?: string;
  key?: string;
  keys?: string[];
  customer_balance?: number;
  remaining_balance?: number;
}

export interface DeliveredOrder {
  id: string;
  order_id: string;
  product_id: number;
  product_name: string;
  duration: string;
  quantity: number;
  android_id?: string;
  key: string;
  keys: string[];
  unit_price: number;
  total_price: number;
  owner_username: string;
  source: "customer" | "admin";
  created_at: string;
}

export interface AuthStatus {
  envConfigured: boolean;
  adminSetupRequired: boolean;
}

export type ResellerTier = "standard" | "vip" | "pro";

export interface ProductPriceOverrideRule {
  mode: "percent" | "fixed";
  value: number;
}

export interface AuthUser {
  username: string;
  role: "customer" | "admin";
  balance: number;
  tier?: ResellerTier;
  tierSource?: "auto" | "manual";
  totalDeposits?: number;
  vipThreshold?: number;
  proThreshold?: number;
}

export interface AuthSessionResponse {
  status: "success" | "error";
  message?: string;
  token?: string;
  user?: AuthUser;
}

export interface CustomerSummary {
  username: string;
  balance: number;
  created_at: string;
  orders_count: number;
}

export interface AdminProductItem {
  pid: number;
  name: string;
  system: string;
  status: string;
  is_maintenance: boolean;
  hidden: boolean;
  base_usdt_range: string;
  customer_usdt_range: string;
  durations?: Array<{
    key: string;
    duration: string;
    customer_usdt: number;
  }>;
}

export interface SiteAnnouncement {
  enabled: boolean;
  message: string;
  tone: "info" | "success" | "warning" | "urgent";
  mode: "banner" | "popup";
  updatedAt: string;
}

export interface PublicResellerApiKey {
  id: string;
  email: string;
  username: string;
  label: string;
  prefix: string;
  enabled: boolean;
  createdAt: string;
  lastUsedAt: string | null;
  totalOrders: number;
  totalSpentUsdt: number;
}
