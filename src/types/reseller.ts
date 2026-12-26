export interface ProductDuration {
  key?: string;
  duration: string;
  price: number;
  usd_price?: number;
  inr_price?: number;
  stock: number;
  maintenance: boolean;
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

export interface AuthUser {
  username: string;
  role: "customer" | "admin";
  balance: number;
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
}

