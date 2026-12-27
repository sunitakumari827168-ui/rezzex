import crypto from "node:crypto";
import express, { type Express, type NextFunction, type Request, type Response } from "express";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import type {
  AdminProductItem,
  BalanceResponse,
  BuyResponse,
  CatalogProduct,
  CatalogResponse,
  DeliveredOrder,
} from "./src/types/reseller.js";

const ADMINSHOPS_BASE_URL = "https://adminshops.com/api/v1";
const CATALOG_CACHE_TTL_MS = 60_000;
const LOGIN_SESSION_TTL_MS = 5 * 60 * 1000;
const ORDER_RETENTION_DAYS = 45;
const ORDER_RETENTION_MS = ORDER_RETENTION_DAYS * 24 * 60 * 60 * 1000;
const ADMIN_OTP_TTL_MS = 5 * 60 * 1000;
const ADMIN_OTP_MAX_ATTEMPTS = 5;
const DEFAULT_AUTH_DOMAIN = "rezzex.top";
let upstreamUsdRateCache = 50;

// Supabase authentication is strictly enforced on all protected routes.
const DISABLE_LOGIN_BYPASS = false;

const ADMIN_EMAILS = new Set([
  "atulay@rezzex.top",
  "sunitakumari827168@gmail.com",
]);

const RESERVED_PUBLIC_USERNAMES = new Set([
  "atulay",
  "admin",
  "administrator",
  "root",
  "owner",
  "system",
  "support",
  "rezzex",
  "staff",
  "moderator",
]);

const revokedTokens = new Set<string>();
const sessionWindowByTokenHash = new Map<string, number>();

let catalogCache: { expiresAt: number; products: CatalogProduct[] } | null = null;
let rateMultiplier = 1;
let markupPercent = 20;
let inrPerUsdt = 100;
let storefrontEnabled = true;
const userMarkupOverrides = new Map<string, number>();
const hiddenProductIds = new Set<number>();
const restoredProductIds = new Set<number>();

function getEffectiveMarkupPercent(email?: string | null): number {
  const key = (email ?? "").trim().toLowerCase();
  if (key && userMarkupOverrides.has(key)) {
    return userMarkupOverrides.get(key)!;
  }
  return markupPercent;
}
const orderLedger: DeliveredOrder[] = [];
let appSettingsLastLoadedAt = 0;
const APP_SETTINGS_CACHE_TTL_MS = 10_000;
const PURCHASE_COOLDOWN_MS = 3_000;
const lastPurchaseAttemptByUser = new Map<string, number>();

let purchasesLocked = false;
let maxKeysPerOrder = 5;
let maxOrderUsdt = 10;

interface AdminAuditEntry {
  id: string;
  at: string;
  actor: string;
  action: string;
  detail: string;
}

const adminAuditLog: AdminAuditEntry[] = [];

function recordAuditEvent(actor: string, action: string, detail: string): void {
  adminAuditLog.unshift({
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    at: new Date().toISOString(),
    actor: actor || "admin",
    action,
    detail: detail.slice(0, 180),
  });
  if (adminAuditLog.length > 30) adminAuditLog.length = 30;
}

interface PersistedAppSettings {
  rateMultiplier: number;
  markupPercent: number;
  inrPerUsdt: number;
  storefrontEnabled: boolean;
  hiddenProductIds: number[];
  restoredProductIds: number[];
  purchasesLocked?: boolean;
  maxKeysPerOrder?: number;
  maxOrderUsdt?: number;
  userMarkupOverrides?: Record<string, number>;
  auditLog?: AdminAuditEntry[];
  registration?: {
    feeInr: number;
    bonusUsdt: number;
    upiId: string;
    upiName: string;
  } | null;
}

async function hydrateAppSettingsFromSupabase(force = false): Promise<void> {
  if (!force && Date.now() - appSettingsLastLoadedAt < APP_SETTINGS_CACHE_TTL_MS) return;
  const adminClient = createSupabaseAdminClient();
  if (!adminClient) return;
  appSettingsLastLoadedAt = Date.now();
  try {
    const { data, error } = await adminClient
      .from("app_settings")
      .select("config")
      .eq("id", "global")
      .maybeSingle();
    if (error || !data?.config || typeof data.config !== "object") return;
    const cfg = data.config as Partial<PersistedAppSettings>;
    if (typeof cfg.rateMultiplier === "number" && Number.isFinite(cfg.rateMultiplier) && cfg.rateMultiplier >= 0.1) {
      rateMultiplier = Math.round(cfg.rateMultiplier * 100) / 100;
    }
    if (typeof cfg.markupPercent === "number" && Number.isFinite(cfg.markupPercent) && cfg.markupPercent >= 0) {
      markupPercent = Math.round(cfg.markupPercent * 100) / 100;
    }
    if (typeof cfg.inrPerUsdt === "number" && Number.isFinite(cfg.inrPerUsdt) && cfg.inrPerUsdt >= 1) {
      inrPerUsdt = Math.round(cfg.inrPerUsdt * 100) / 100;
    }
    if (typeof cfg.storefrontEnabled === "boolean") {
      storefrontEnabled = cfg.storefrontEnabled;
    }
    if (Array.isArray(cfg.hiddenProductIds)) {
      hiddenProductIds.clear();
      for (const id of cfg.hiddenProductIds) {
        const n = Number(id);
        if (Number.isInteger(n) && n > 0) hiddenProductIds.add(n);
      }
    }
    if (Array.isArray(cfg.restoredProductIds)) {
      restoredProductIds.clear();
      for (const id of cfg.restoredProductIds) {
        const n = Number(id);
        if (Number.isInteger(n) && n > 0) restoredProductIds.add(n);
      }
    }
    if (cfg.registration && typeof cfg.registration === "object") {
      regSettingsOverride = {
        feeInr: Math.max(1, Math.round(Number(cfg.registration.feeInr) || 250)),
        bonusUsdt: Math.max(0, roundUsdt(Number(cfg.registration.bonusUsdt) || 10)),
        upiId: typeof cfg.registration.upiId === "string" ? cfg.registration.upiId.trim() : "",
        upiName:
          (typeof cfg.registration.upiName === "string" && cfg.registration.upiName.trim()) ||
          "REZZEX",
      };
    }
    if (typeof cfg.purchasesLocked === "boolean") {
      purchasesLocked = cfg.purchasesLocked;
    }
    if (typeof cfg.maxKeysPerOrder === "number" && Number.isFinite(cfg.maxKeysPerOrder)) {
      maxKeysPerOrder = Math.max(1, Math.min(50, Math.floor(cfg.maxKeysPerOrder)));
    }
    if (typeof cfg.maxOrderUsdt === "number" && Number.isFinite(cfg.maxOrderUsdt)) {
      maxOrderUsdt = Math.max(1, Math.min(500, roundUsdt(cfg.maxOrderUsdt)));
    }
    if (cfg.userMarkupOverrides && typeof cfg.userMarkupOverrides === "object") {
      userMarkupOverrides.clear();
      for (const [rawEmail, rawPct] of Object.entries(cfg.userMarkupOverrides)) {
        const cleanEmail = rawEmail.trim().toLowerCase();
        const pct = Number(rawPct);
        if (cleanEmail && Number.isFinite(pct) && pct >= 0 && pct <= 500) {
          userMarkupOverrides.set(cleanEmail, Math.round(pct * 100) / 100);
        }
      }
    }
    if (Array.isArray(cfg.auditLog) && adminAuditLog.length === 0) {
      adminAuditLog.push(...cfg.auditLog.slice(0, 30));
    }
  } catch {
    // Non-fatal fallback to in-memory settings
  }
}

async function persistAppSettingsToSupabase(): Promise<boolean> {
  const adminClient = createSupabaseAdminClient();
  if (!adminClient) return false;
  appSettingsLastLoadedAt = Date.now();
  const payload: PersistedAppSettings = {
    rateMultiplier,
    markupPercent,
    inrPerUsdt,
    storefrontEnabled,
    hiddenProductIds: Array.from(hiddenProductIds),
    restoredProductIds: Array.from(restoredProductIds),
    purchasesLocked,
    maxKeysPerOrder,
    maxOrderUsdt,
    userMarkupOverrides: Object.fromEntries(userMarkupOverrides),
    auditLog: adminAuditLog.slice(0, 30),
    registration: regSettingsOverride,
  };
  try {
    const { error } = await adminClient.from("app_settings").upsert({
      id: "global",
      config: payload,
      updated_at: new Date().toISOString(),
    });
    return !error;
  } catch {
    return false;
  }
}

function getOrderCutoffIso(): string {
  return new Date(Date.now() - ORDER_RETENTION_MS).toISOString();
}

function pruneOrdersToRetention(orders: DeliveredOrder[]): DeliveredOrder[] {
  const cutoffMs = Date.now() - ORDER_RETENTION_MS;
  const byId = new Map<string, DeliveredOrder>();
  for (const order of orders) {
    const ts = Date.parse(order.created_at);
    if (!Number.isFinite(ts) || ts < cutoffMs) continue;
    const key = order.order_id || order.id;
    if (!byId.has(key)) byId.set(key, order);
  }
  return Array.from(byId.values()).sort(
    (a, b) => Date.parse(b.created_at) - Date.parse(a.created_at),
  );
}

async function persistOrderToSupabase(order: DeliveredOrder, ownerEmail: string): Promise<void> {
  const adminClient = createSupabaseAdminClient();
  if (!adminClient) return;
  try {
    await adminClient.from("license_orders").upsert({
      order_id: order.order_id,
      product_id: order.product_id,
      product_name: order.product_name,
      duration: order.duration,
      quantity: order.quantity,
      android_id: order.android_id ?? null,
      key: order.key,
      keys: order.keys,
      unit_price: order.unit_price,
      total_price: order.total_price,
      owner_username: order.owner_username,
      owner_email: ownerEmail.toLowerCase(),
      source: order.source,
      created_at: order.created_at,
    });
  } catch {
    // Non-fatal if license_orders table has not been created yet
  }
}

async function loadOrdersWithRetention(user?: SessionUser): Promise<DeliveredOrder[]> {
  const cutoffIso = getOrderCutoffIso();
  const prunedMemory = pruneOrdersToRetention(orderLedger);
  orderLedger.length = 0;
  orderLedger.push(...prunedMemory.slice(0, 2000));

  let dbOrders: DeliveredOrder[] = [];
  const adminClient = createSupabaseAdminClient();
  if (adminClient) {
    try {
      await adminClient.from("license_orders").delete().lt("created_at", cutoffIso);
      let query = adminClient
        .from("license_orders")
        .select(
          "order_id, product_id, product_name, duration, quantity, android_id, key, keys, unit_price, total_price, owner_username, source, created_at",
        )
        .gte("created_at", cutoffIso)
        .order("created_at", { ascending: false })
        .limit(2000);
      if (user && user.role !== "admin") {
        query = query.ilike("owner_username", user.username);
      }
      const { data, error } = await query;
      if (!error && Array.isArray(data)) {
        dbOrders = data.map((row) => ({
          id: String(row.order_id),
          order_id: String(row.order_id),
          product_id: Number(row.product_id) || 0,
          product_name: String(row.product_name ?? ""),
          duration: String(row.duration ?? ""),
          quantity: Number(row.quantity) || 1,
          android_id: typeof row.android_id === "string" && row.android_id ? row.android_id : undefined,
          key: String(row.key ?? ""),
          keys: Array.isArray(row.keys) ? row.keys.map(String) : row.key ? [String(row.key)] : [],
          unit_price: Number(row.unit_price) || 0,
          total_price: Number(row.total_price) || 0,
          owner_username: String(row.owner_username ?? ""),
          source: row.source === "admin" ? "admin" : "customer",
          created_at: String(row.created_at ?? new Date().toISOString()),
        }));
      }
    } catch {
      // Fall back to in-memory ledger if table is unavailable
    }
  }

  const memFiltered =
    user && user.role !== "admin"
      ? orderLedger.filter((o) => o.owner_username.toLowerCase() === user.username.toLowerCase())
      : orderLedger;

  return pruneOrdersToRetention([...dbOrders, ...memFiltered]);
}

// Optional in-memory registration settings override (also env fallback)
let regSettingsOverride: {
  feeInr: number;
  bonusUsdt: number;
  upiId: string;
  upiName: string;
} | null = null;

function getResellerApiKey(): string {
  return (process.env.ADMINSHOPS_API_KEY ?? "").trim();
}

function getSupabaseUrl(): string {
  return (
    process.env.VITE_SUPABASE_URL ??
    process.env.SUPABASE_URL ??
    process.env.NEXT_PUBLIC_SUPABASE_URL ??
    ""
  )
    .trim()
    .replace(/\/+$/, "");
}

function getSupabaseAnonKey(): string {
  return (
    process.env.VITE_SUPABASE_ANON_KEY ??
    process.env.SUPABASE_ANON_KEY ??
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ??
    process.env.VITE_SUPABASE_PUBLISHABLE_KEY ??
    process.env.SUPABASE_PUBLISHABLE_KEY ??
    ""
  ).trim();
}

function getSupabaseServiceRoleKey(): string {
  return (process.env.SUPABASE_SERVICE_ROLE_KEY ?? "").trim();
}

function getAuthDomain(): string {
  return (process.env.VITE_SUPABASE_AUTH_DOMAIN ?? DEFAULT_AUTH_DOMAIN).trim().toLowerCase();
}

function getTelegramBotToken(): string {
  return (process.env.TELEGRAM_BOT_TOKEN ?? "").trim();
}

function getAdminEnvTelegramChatId(): string {
  return (process.env.ADMIN_TELEGRAM_CHAT_ID ?? "").trim();
}

function getAdminPhoneNumber(): string {
  return (process.env.ADMIN_PHONE_NUMBER ?? "").trim();
}

function getFast2SmsApiKey(): string {
  return (process.env.FAST2SMS_API_KEY ?? "").trim();
}

function getTwilioConfig() {
  return {
    sid: (process.env.TWILIO_ACCOUNT_SID ?? "").trim(),
    token: (process.env.TWILIO_AUTH_TOKEN ?? "").trim(),
    from: (process.env.TWILIO_FROM_NUMBER ?? "").trim(),
  };
}

function maskPhoneNumber(raw: string): string {
  const digits = raw.replace(/\D/g, "");
  if (digits.length < 4) return "••••";
  return `••••••${digits.slice(-4)}`;
}

function getAdminOtpStatus(fallbackTelegramChatId?: string): {
  configured: boolean;
  channel: "fast2sms" | "twilio" | "telegram" | null;
  maskedTarget: string | null;
} {
  const phone = getAdminPhoneNumber();
  const fast2smsKey = getFast2SmsApiKey();
  if (fast2smsKey && phone.replace(/\D/g, "").length >= 10) {
    return { configured: true, channel: "fast2sms", maskedTarget: maskPhoneNumber(phone) };
  }
  const tw = getTwilioConfig();
  if (tw.sid && tw.token && tw.from && phone.replace(/\D/g, "").length >= 10) {
    return { configured: true, channel: "twilio", maskedTarget: maskPhoneNumber(phone) };
  }
  const botToken = getTelegramBotToken();
  const chatId = getAdminEnvTelegramChatId() || (fallbackTelegramChatId ?? "").trim();
  if (botToken && chatId) {
    return { configured: true, channel: "telegram", maskedTarget: `Chat ••••${chatId.slice(-4)}` };
  }
  return { configured: false, channel: null, maskedTarget: null };
}

interface PendingAdminOtpChallenge {
  otpHash: string;
  expiresAt: number;
  attempts: number;
  email: string;
  username: string;
  channel: "fast2sms" | "twilio" | "telegram";
  session: { access_token: string; refresh_token: string };
}

const pendingAdminOtpChallenges = new Map<string, PendingAdminOtpChallenge>();

function hashOtp(otp: string): string {
  return crypto.createHash("sha256").update(otp).digest("hex");
}

async function sendAdminLoginOtp(
  otp: string,
  fallbackTelegramChatId?: string,
): Promise<
  | { ok: true; channel: "fast2sms" | "twilio" | "telegram"; maskedTarget: string }
  | { ok: false; message: string }
> {
  const phone = getAdminPhoneNumber();
  const fast2smsKey = getFast2SmsApiKey();
  if (fast2smsKey && phone.replace(/\D/g, "").length >= 10) {
    const cleanDigits = phone.replace(/\D/g, "").slice(-10);
    try {
      const res = await fetch("https://www.fast2sms.com/dev/bulkV2", {
        method: "POST",
        headers: {
          authorization: fast2smsKey,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          route: "otp",
          variables_values: otp,
          numbers: cleanDigits,
        }),
      });
      const data = (await res.json().catch(() => null)) as { return?: boolean; message?: string | string[] } | null;
      if (!res.ok || data?.return === false) {
        const msg = Array.isArray(data?.message) ? data.message.join(", ") : data?.message;
        return { ok: false, message: msg || `Fast2SMS returned HTTP ${res.status}.` };
      }
      return { ok: true, channel: "fast2sms", maskedTarget: maskPhoneNumber(phone) };
    } catch {
      return { ok: false, message: "Could not reach Fast2SMS to send OTP." };
    }
  }

  const tw = getTwilioConfig();
  if (tw.sid && tw.token && tw.from && phone.replace(/\D/g, "").length >= 10) {
    const toNumber = phone.startsWith("+") ? phone : `+91${phone.replace(/\D/g, "").slice(-10)}`;
    try {
      const auth = Buffer.from(`${tw.sid}:${tw.token}`).toString("base64");
      const body = new URLSearchParams({
        To: toNumber,
        From: tw.from,
        Body: `Your REZZEXLICENCEDASHBOARD admin login OTP is ${otp}. Valid for 5 minutes.`,
      });
      const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(tw.sid)}/Messages.json`, {
        method: "POST",
        headers: {
          Authorization: `Basic ${auth}`,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: body.toString(),
      });
      if (!res.ok) {
        const err = (await res.json().catch(() => null)) as { message?: string } | null;
        return { ok: false, message: err?.message || `Twilio returned HTTP ${res.status}.` };
      }
      return { ok: true, channel: "twilio", maskedTarget: maskPhoneNumber(toNumber) };
    } catch {
      return { ok: false, message: "Could not reach Twilio to send OTP." };
    }
  }

  const botToken = getTelegramBotToken();
  const chatId = getAdminEnvTelegramChatId() || (fallbackTelegramChatId ?? "").trim();
  if (botToken && chatId) {
    const sent = await callTelegramBotApi(botToken, "sendMessage", {
      chat_id: chatId,
      text: `Admin Login OTP: ${otp}\nValid for 5 minutes. Do not share this code.`,
    });
    if (!sent.ok) {
      return { ok: false, message: sent.message ?? "Could not send Telegram OTP." };
    }
    return { ok: true, channel: "telegram", maskedTarget: `Chat ••••${chatId.slice(-4)}` };
  }

  return { ok: false, message: "No SMS or Telegram OTP provider is configured." };
}

function getRegistrationSettings() {
  if (regSettingsOverride) return regSettingsOverride;
  return {
    feeInr: 250,
    bonusUsdt: 10,
    upiId: (process.env.REGISTRATION_UPI_ID ?? "").trim(),
    upiName: (process.env.REGISTRATION_UPI_NAME ?? "REZZEX").trim() || "REZZEX",
  };
}

function resolveLoginEmail(identifier: string): string {
  const clean = identifier.trim().toLowerCase();
  if (!clean) return "";
  if (clean.includes("@")) return clean;
  return `${clean}@${getAuthDomain()}`;
}

function roundUsdt(amount: number): number {
  return Math.round(amount * 100) / 100;
}

function tokenHash(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

function extractBearerToken(req: Request): string {
  const header = req.headers.authorization ?? "";
  if (typeof header !== "string" || !header.startsWith("Bearer ")) return "";
  return header.slice(7).trim();
}

function createSupabaseAnonClient(): SupabaseClient | null {
  const url = getSupabaseUrl();
  const key = getSupabaseAnonKey();
  if (!url || !key) return null;
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
}

function createSupabaseAdminClient(): SupabaseClient | null {
  const url = getSupabaseUrl();
  const key = getSupabaseServiceRoleKey();
  if (!url || !key) return null;
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
}

function isAdminEmail(email?: string | null): boolean {
  if (!email) return false;
  return ADMIN_EMAILS.has(email.trim().toLowerCase());
}

interface SessionUser {
  id: string;
  email: string;
  username: string;
  role: "admin" | "customer";
  balance: number;
  sessionExpiresAt: number;
}

interface AuthenticatedRequest extends Request {
  sessionUser?: SessionUser;
}

async function resolveSessionUser(token: string): Promise<
  | { status: "ok"; user: SessionUser }
  | { status: "expired" }
  | { status: "invalid"; message?: string }
> {
  if (DISABLE_LOGIN_BYPASS) {
    return {
      status: "ok",
      user: {
        id: "bypass-admin",
        email: "admin@rezzex.top",
        username: "admin",
        role: "admin",
        balance: 0,
        sessionExpiresAt: Date.now() + 24 * 60 * 60 * 1000,
      },
    };
  }

  if (!token) return { status: "invalid" };
  const hash = tokenHash(token);
  if (revokedTokens.has(hash)) return { status: "expired" };

  const client = createSupabaseAnonClient() ?? createSupabaseAdminClient();
  if (!client) {
    return {
      status: "invalid",
      message: "Supabase URL/Anon Key are not configured in server environment variables.",
    };
  }

  const { data, error } = await client.auth.getUser(token);
  if (error || !data.user) {
    return { status: "invalid", message: "Invalid or expired Supabase session." };
  }

  const trackedExp = sessionWindowByTokenHash.get(hash);
  const metaExp =
    typeof data.user.app_metadata?.login_session_expires_at === "number"
      ? data.user.app_metadata.login_session_expires_at
      : null;
  const sessionExpiresAt = trackedExp ?? metaExp ?? Date.now() + LOGIN_SESSION_TTL_MS;

  if (Date.now() >= sessionExpiresAt) {
    return { status: "expired" };
  }

  const email = (data.user.email ?? "").trim().toLowerCase();
  const isAdmin = data.user.app_metadata?.role === "admin" || isAdminEmail(email);
  const username =
    (typeof data.user.user_metadata?.username === "string" &&
      data.user.user_metadata.username.trim()) ||
    (email ? email.split("@")[0] : "user");

  let balance = 0;
  if (!isAdmin && email) {
    const adminClient = createSupabaseAdminClient();
    const dbClient = adminClient ?? client;
    const { data: wData } = await dbClient
      .from("wallets")
      .select("balance")
      .eq("email", email)
      .maybeSingle();
    if (wData && typeof Number(wData.balance) === "number") {
      balance = roundUsdt(Math.max(0, Number(wData.balance) || 0));
    }
  }

  return {
    status: "ok",
    user: {
      id: data.user.id,
      email,
      username,
      role: isAdmin ? "admin" : "customer",
      balance,
      sessionExpiresAt,
    },
  };
}

async function requireAuth(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const token = extractBearerToken(req);
  const resolved = await resolveSessionUser(token);
  if (resolved.status !== "ok") {
    res.status(401).json({
      status: "error",
      code: resolved.status === "expired" ? "SESSION_EXPIRED" : "UNAUTHORIZED",
      message:
        resolved.status === "expired"
          ? "Your 5-minute login session has expired. Please sign in again."
          : resolved.message ?? "Authentication required.",
    });
    return;
  }
  req.sessionUser = resolved.user;
  next();
}

async function requireAdmin(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const token = extractBearerToken(req);
  const resolved = await resolveSessionUser(token);
  if (resolved.status !== "ok") {
    res.status(401).json({
      status: "error",
      code: resolved.status === "expired" ? "SESSION_EXPIRED" : "UNAUTHORIZED",
      message:
        resolved.status === "expired"
          ? "Your 5-minute login session has expired. Please sign in again."
          : resolved.message ?? "Admin authentication required.",
    });
    return;
  }
  if (resolved.user.role !== "admin") {
    res.status(403).json({
      status: "error",
      code: "FORBIDDEN",
      message: "Admin privileges required.",
    });
    return;
  }
  req.sessionUser = resolved.user;
  next();
}

function computeTierUsdt(
  tier: { price: number; usd_price?: number },
  applyCustomerRate = true,
  markupOverridePercent?: number,
): number {
  const baseUsd =
    typeof tier.usd_price === "number" && Number.isFinite(tier.usd_price) && tier.usd_price > 0
      ? tier.usd_price
      : tier.price / inrPerUsdt;
  const effectiveMarkup =
    typeof markupOverridePercent === "number" && Number.isFinite(markupOverridePercent)
      ? markupOverridePercent
      : markupPercent;
  const multiplier = applyCustomerRate ? rateMultiplier * (1 + effectiveMarkup / 100) : 1;
  return Math.max(0.01, roundUsdt(baseUsd * multiplier));
}

function isDefaultTestProduct(product: CatalogProduct): boolean {
  const name = String(product.name ?? "");
  const code = String(product.product_id ?? "");
  return /\btest\b/i.test(name) || /\btest\b/i.test(code);
}

function isProductHidden(product: CatalogProduct): boolean {
  const pid = Number(product.pid);
  if (hiddenProductIds.has(pid)) return true;
  if (restoredProductIds.has(pid)) return false;
  return isDefaultTestProduct(product);
}

function formatPriceRangeUsdt(product: CatalogProduct, applyCustomerRate: boolean): string {
  const prices = (product.durations ?? [])
    .map((d) => computeTierUsdt(d, applyCustomerRate))
    .filter((p) => Number.isFinite(p));
  if (prices.length === 0) return "—";
  const min = Math.min(...prices);
  const max = Math.max(...prices);
  return min === max ? `$${min.toFixed(2)}` : `$${min.toFixed(2)}–$${max.toFixed(2)}`;
}

// =========================================================================
// AdminShops Reseller API v1 (https://adminshops.com/api/v1)
// =========================================================================

interface AdminShopsRawProductRow {
  product_id?: number | string;
  product_name?: string;
  duration?: string;
  price?: number | string;
  price_usd?: number | string;
  disabled?: boolean;
  stock?: number | string | null;
  available?: number | string | boolean | null;
  quantity?: number | string | null;
  stock_count?: number | string | null;
  keys_available?: number | string | null;
  in_stock?: boolean | null;
  out_of_stock?: boolean | null;
  status?: string | null;
}

interface AdminShopsEnvelope<T> {
  ok?: boolean;
  status?: string;
  data?: T;
  detail?: unknown;
  message?: string;
  error?: string;
}

function deriveSystemLabel(productName: string): string {
  const upper = productName.toUpperCase();
  const hasIos = /\bIOS\b/.test(upper);
  const hasNonRoot = /NON\s*-?\s*ROOT/.test(upper);
  const hasRoot = /\bROOT\b/.test(upper) && !hasNonRoot;
  const hasApk = /APK\s*MOD|APKMOD|\bAPK\b/.test(upper);

  if (hasIos && (hasNonRoot || hasRoot || /ANDROID/.test(upper))) return "iOS + Android";
  if (hasIos) return "iOS";
  if (hasApk) return "APK Mod";
  if (hasNonRoot && hasRoot) return "Root / Non-Root";
  if (hasNonRoot) return "Non-Root";
  if (hasRoot) return "Root";
  return "Android";
}

function formatAdminShopsErrorDetail(detail: unknown, fallback: string): string {
  if (typeof detail === "string" && detail.trim()) return detail.trim();
  if (Array.isArray(detail) && detail.length > 0) {
    const first = detail[0] as { msg?: unknown };
    if (first && typeof first.msg === "string") return first.msg;
  }
  return fallback;
}

async function callAdminShopsHttp<T>(
  subPath: string,
  options?: { method?: "GET" | "POST"; body?: Record<string, unknown> },
): Promise<{ ok: true; data: T } | { ok: false; code: string; message: string }> {
  const apiKey = getResellerApiKey();
  if (!apiKey) {
    return {
      ok: false,
      code: "MISSING_API_KEY",
      message:
        "ADMINSHOPS_API_KEY is not configured in hosting environment variables. Add ADMINSHOPS_API_KEY in Vercel / AI Studio Secrets to load products and generate keys.",
    };
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);
  const method = options?.method ?? "GET";

  try {
    const response = await fetch(`${ADMINSHOPS_BASE_URL}${subPath}`, {
      method,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: "application/json",
        ...(options?.body ? { "Content-Type": "application/json" } : {}),
      },
      body: options?.body ? JSON.stringify(options.body) : undefined,
      signal: controller.signal,
    });

    const rawText = await response.text();
    let parsed: AdminShopsEnvelope<T> | null = null;
    try {
      parsed = JSON.parse(rawText) as AdminShopsEnvelope<T>;
    } catch {
      return {
        ok: false,
        code: "INVALID_UPSTREAM_JSON",
        message: `AdminShops API returned an unexpected non-JSON response (HTTP ${response.status}).`,
      };
    }

    if (!response.ok || parsed?.ok === false) {
      const msg =
        (typeof parsed?.message === "string" && parsed.message.trim()) ||
        (typeof parsed?.error === "string" && parsed.error.trim()) ||
        formatAdminShopsErrorDetail(
          parsed?.detail,
          `AdminShops API returned HTTP ${response.status}.`,
        );
      return {
        ok: false,
        code: response.status === 401 ? "UNAUTHORIZED" : `HTTP_${response.status}`,
        message: msg,
      };
    }

    const data = (parsed && "data" in parsed && parsed.data !== undefined
      ? parsed.data
      : (parsed as unknown)) as T;
    return { ok: true, data };
  } catch (err) {
    const isAbort = err instanceof Error && err.name === "AbortError";
    return {
      ok: false,
      code: isAbort ? "UPSTREAM_TIMEOUT" : "UPSTREAM_UNREACHABLE",
      message: isAbort
        ? "Request to adminshops.com timed out after 15 seconds."
        : "Could not reach adminshops.com Reseller API. Check network connectivity and try again.",
    };
  } finally {
    clearTimeout(timeout);
  }
}

function mapAdminShopsCatalogRows(
  rows: AdminShopsRawProductRow[],
  upstreamUsdRate?: number,
): CatalogProduct[] {
  const grouped = new Map<
    string,
    {
      pid: number;
      name: string;
      system: string;
      durations: CatalogProduct["durations"];
      seenLabels: Set<string>;
    }
  >();

  for (const row of rows) {
    const rawId = Number(row.product_id);
    const rawName = String(row.product_name ?? "").trim();
    const rawDuration = String(row.duration ?? "").trim() || "Standard";
    const price = Number(row.price);
    if (!Number.isInteger(rawId) || rawId <= 0 || !rawName || !Number.isFinite(price) || price < 0) {
      continue;
    }

    const rawPriceUsd = Number(row.price_usd);
    const usdPrice =
      Number.isFinite(rawPriceUsd) && rawPriceUsd > 0
        ? rawPriceUsd
        : upstreamUsdRate && Number.isFinite(upstreamUsdRate) && upstreamUsdRate > 0
          ? roundUsdt(price / upstreamUsdRate)
          : undefined;

    const groupKey = rawName.toLowerCase();
    let entry = grouped.get(groupKey);
    if (!entry) {
      entry = {
        pid: rawId,
        name: rawName,
        system: deriveSystemLabel(rawName),
        durations: [],
        seenLabels: new Set<string>(),
      };
      grouped.set(groupKey, entry);
    } else if (rawId < entry.pid) {
      entry.pid = rawId;
    }

    let durationLabel = rawDuration;
    if (entry.seenLabels.has(durationLabel.toLowerCase())) {
      durationLabel = `${rawDuration} (#${rawId})`;
    }
    entry.seenLabels.add(durationLabel.toLowerCase());

    const disabled = Boolean(row.disabled);
    const statusText = String(row.status ?? "").toLowerCase();
    const explicitOutOfStock =
      row.out_of_stock === true ||
      row.in_stock === false ||
      row.available === false ||
      statusText.includes("out_of_stock") ||
      statusText.includes("out of stock") ||
      statusText === "sold_out" ||
      statusText === "unavailable";

    let parsedStock: number | null = null;
    for (const candidate of [row.stock, row.keys_available, row.stock_count, row.available, row.quantity]) {
      if (typeof candidate === "boolean" || candidate === null || candidate === undefined || candidate === "") {
        continue;
      }
      const num = Number(candidate);
      if (Number.isFinite(num) && num >= 0) {
        parsedStock = Math.floor(num);
        break;
      }
    }

    const stock = disabled || explicitOutOfStock ? 0 : parsedStock !== null ? parsedStock : 999;

    entry.durations.push({
      key: String(rawId),
      duration: durationLabel,
      price,
      usd_price: usdPrice,
      stock,
      maintenance: disabled,
    });
  }

  return Array.from(grouped.values()).map((entry) => {
    const allDisabled = entry.durations.length === 0 || entry.durations.every((d) => d.maintenance);
    const allOutOfStock =
      !allDisabled && entry.durations.every((d) => d.maintenance || d.stock <= 0);
    return {
      pid: entry.pid,
      product_id: String(entry.pid),
      name: entry.name,
      system: entry.system,
      status: allDisabled ? "maintenance" : allOutOfStock ? "out_of_stock" : "active",
      is_maintenance: allDisabled,
      durations: entry.durations,
    };
  });
}

function extractGeneratedKeysFromPayload(data: Record<string, unknown>): string[] {
  const collected: string[] = [];
  const pushItem = (item: unknown) => {
    if (typeof item === "string" && item.trim()) {
      collected.push(item.trim());
    } else if (item && typeof item === "object") {
      const obj = item as Record<string, unknown>;
      const candidate = obj.key ?? obj.license_key ?? obj.code ?? obj.value;
      if (typeof candidate === "string" && candidate.trim()) {
        collected.push(candidate.trim());
      }
    }
  };

  if (Array.isArray(data.keys)) {
    for (const item of data.keys) pushItem(item);
  }
  if (collected.length === 0 && typeof data.key === "string" && data.key.trim()) {
    collected.push(data.key.trim());
  }
  if (collected.length === 0 && typeof data.license_key === "string" && data.license_key.trim()) {
    collected.push(data.license_key.trim());
  }
  if (collected.length === 0 && typeof data.code === "string" && data.code.trim()) {
    collected.push(data.code.trim());
  }
  if (collected.length === 0 && Array.isArray(data.items)) {
    for (const item of data.items) pushItem(item);
  }
  return collected;
}

async function fetchAdminShopsBalance(): Promise<BalanceResponse> {
  const ping = await callAdminShopsHttp<{
    balance?: number | string;
    currency?: string;
    username?: string;
    email?: string;
    user_id?: string | number;
  }>("/ping");

  if (ping.ok && ping.data && ping.data.balance !== undefined) {
    const num = Number(ping.data.balance);
    return {
      status: "success",
      balance: Number.isFinite(num) ? num : 0,
      currency: String(ping.data.currency ?? "INR"),
      email:
        typeof ping.data.email === "string"
          ? ping.data.email
          : typeof ping.data.username === "string"
            ? ping.data.username
            : undefined,
      user_id: ping.data.user_id !== undefined ? String(ping.data.user_id) : undefined,
    };
  }

  const bal = await callAdminShopsHttp<{ balance?: number | string; currency?: string }>("/balance");
  if (!bal.ok) {
    return { status: "error", code: bal.code, message: bal.message };
  }
  const num = Number(bal.data?.balance);
  return {
    status: "success",
    balance: Number.isFinite(num) ? num : 0,
    currency: String(bal.data?.currency ?? "INR"),
  };
}

async function fetchAdminShopsCatalog(): Promise<CatalogResponse> {
  const res = await callAdminShopsHttp<{
    products?: AdminShopsRawProductRow[];
    usd_rate?: number | string;
  }>("/catalog");
  if (!res.ok) {
    return { status: "error", code: res.code, message: res.message };
  }
  const rows = Array.isArray(res.data?.products) ? res.data.products : [];
  const rawUsdRate = Number(res.data?.usd_rate);
  const upstreamUsdRate = Number.isFinite(rawUsdRate) && rawUsdRate > 0 ? rawUsdRate : undefined;
  if (upstreamUsdRate) {
    upstreamUsdRateCache = upstreamUsdRate;
  }
  return { status: "success", products: mapAdminShopsCatalogRows(rows, upstreamUsdRate) };
}

async function fetchCatalogCached(force: boolean): Promise<CatalogResponse> {
  if (!force && catalogCache && Date.now() < catalogCache.expiresAt) {
    return { status: "success", products: catalogCache.products };
  }
  const fresh = await fetchAdminShopsCatalog();
  if (fresh.status === "success" && Array.isArray(fresh.products)) {
    catalogCache = { expiresAt: Date.now() + CATALOG_CACHE_TTL_MS, products: fresh.products };
  }
  return fresh;
}

async function generateAdminShopsKeys(
  upstreamProductId: number,
  quantity: number,
): Promise<BuyResponse> {
  const res = await callAdminShopsHttp<Record<string, unknown>>("/generate", {
    method: "POST",
    body: { product_id: upstreamProductId, quantity },
  });
  if (!res.ok) {
    return { status: "error", code: res.code, message: res.message };
  }
  const payload = res.data ?? {};
  const keys = extractGeneratedKeysFromPayload(payload);
  if (keys.length === 0) {
    return {
      status: "error",
      code: "NO_KEYS_RETURNED",
      message: "AdminShops API did not return any license keys for this request.",
    };
  }
  const rawRem =
    payload.remaining_balance ?? payload.balance_after ?? payload.new_balance ?? payload.balance;
  const remainingNum = Number(rawRem);
  return {
    status: "success",
    order_id: String(payload.order_id ?? payload.id ?? `ORD-${Date.now()}`),
    product_name:
      typeof payload.product_name === "string" && payload.product_name.trim()
        ? payload.product_name.trim()
        : undefined,
    duration:
      typeof payload.duration === "string" && payload.duration.trim()
        ? payload.duration.trim()
        : undefined,
    key: keys[0],
    keys,
    remaining_balance: Number.isFinite(remainingNum) ? remainingNum : undefined,
  };
}

async function fetchAllocatedCustomerUsdt(): Promise<number> {
  const adminClient = createSupabaseAdminClient();
  if (!adminClient) return 0;
  try {
    const { data, error } = await adminClient.from("wallets").select("email, balance");
    if (error || !Array.isArray(data)) return 0;
    let total = 0;
    for (const row of data) {
      const email = String(row.email ?? "").trim().toLowerCase();
      if (isAdminEmail(email)) continue;
      const bal = Number(row.balance);
      if (Number.isFinite(bal) && bal > 0) total += bal;
    }
    return roundUsdt(total);
  } catch {
    return 0;
  }
}

async function computeAdminBalanceSnapshot() {
  const [balData, allocatedCustomerUsdt] = await Promise.all([
    fetchAdminShopsBalance(),
    fetchAllocatedCustomerUsdt(),
    fetchCatalogCached(false),
  ]);
  const upstreamOk = balData.status === "success" && typeof balData.balance === "number";
  const balCurrency = String(balData.currency ?? "INR").toUpperCase();
  const effectiveUsdRate = upstreamUsdRateCache > 0 ? upstreamUsdRateCache : 50;
  const upstreamAdminUsdt = upstreamOk
    ? balCurrency === "USD" || balCurrency === "USDT"
      ? roundUsdt(Number(balData.balance))
      : roundUsdt(Number(balData.balance) / effectiveUsdRate)
    : 0;
  const availableAdminUsdt = upstreamOk
    ? roundUsdt(Math.max(0, upstreamAdminUsdt - allocatedCustomerUsdt))
    : 0;
  return {
    upstreamOk,
    upstreamBalanceResponse: balData,
    upstreamAdminUsdt,
    allocatedCustomerUsdt,
    availableAdminUsdt,
  };
}

async function callTelegramBotApi<T = unknown>(
  botToken: string,
  method: string,
  body?: Record<string, unknown>,
): Promise<{ ok: boolean; result?: T; message?: string }> {
  try {
    const res = await fetch(`https://api.telegram.org/bot${botToken}/${method}`, {
      method: body ? "POST" : "GET",
      headers: body ? { "Content-Type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    const parsed = (await res.json().catch(() => null)) as {
      ok?: boolean;
      result?: T;
      description?: string;
    } | null;
    if (!res.ok || !parsed?.ok) {
      return {
        ok: false,
        message: parsed?.description ?? `Telegram API returned HTTP ${res.status}.`,
      };
    }
    return { ok: true, result: parsed.result };
  } catch {
    return { ok: false, message: "Could not reach Telegram Bot API." };
  }
}

// =========================================================================
// FamGateway Automated UPI Top-Up (₹100 = $4.00 USDT → ₹25 per $1)
// =========================================================================
const TOPUP_INR_PER_USD = 25;
const TOPUP_MIN_INR = 25;
const TOPUP_MAX_INR = 10000;

interface WalletTopupRecord {
  order_id: string;
  user_email: string;
  username: string;
  amount_inr: number;
  payable_amount: number;
  credit_usd: number;
  status: "pending" | "credited" | "failed";
  utr: string | null;
  upi_id: string | null;
  qr_url: string | null;
  upi_intent: string | null;
  checkout_url: string | null;
  credited_at: string | null;
  created_at: string;
}

const walletTopupsFallback = new Map<string, WalletTopupRecord>();

function getFamGatewayApiKey(): string {
  return (process.env.FAMGATEWAY_API_KEY ?? "").trim();
}

function getFamGatewayBaseUrl(): string {
  const raw = (process.env.FAMGATEWAY_BASE_URL ?? "https://famgateway.in").trim().replace(/\/+$/, "");
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return `${parsed.protocol}//${parsed.host}${parsed.pathname}`.replace(/\/+$/, "");
    }
  } catch {
    // Fallback to default
  }
  return "https://famgateway.in";
}

function sanitizeSafeUrl(raw: unknown, allowUpi = false): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (allowUpi && /^upi:\/\/pay\?/i.test(trimmed)) return trimmed;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return trimmed;
    }
  } catch {
    return null;
  }
  return null;
}

function toTopupView(row: WalletTopupRecord) {
  return {
    orderId: row.order_id,
    amountInr: row.amount_inr,
    payableAmount: row.payable_amount,
    creditUsd: row.credit_usd,
    status: row.status,
    utr: row.utr,
    upiId: row.upi_id,
    qrUrl: row.qr_url,
    upiIntent: row.upi_intent,
    checkoutUrl: row.checkout_url,
    creditedAt: row.credited_at,
    createdAt: row.created_at,
  };
}

function normalizeTopupRow(raw: Record<string, unknown>): WalletTopupRecord {
  const st = String(raw.status ?? "pending").toLowerCase();
  const status: "pending" | "credited" | "failed" =
    st === "credited" ? "credited" : st === "failed" ? "failed" : "pending";
  return {
    order_id: String(raw.order_id ?? ""),
    user_email: String(raw.user_email ?? "").toLowerCase(),
    username: String(raw.username ?? ""),
    amount_inr: roundUsdt(Number(raw.amount_inr) || 0),
    payable_amount: roundUsdt(Number(raw.payable_amount) || Number(raw.amount_inr) || 0),
    credit_usd: roundUsdt(Number(raw.credit_usd) || 0),
    status,
    utr: typeof raw.utr === "string" ? raw.utr : null,
    upi_id: typeof raw.upi_id === "string" ? raw.upi_id : null,
    qr_url: sanitizeSafeUrl(raw.qr_url, false),
    upi_intent: sanitizeSafeUrl(raw.upi_intent, true),
    checkout_url: sanitizeSafeUrl(raw.checkout_url, false),
    credited_at: typeof raw.credited_at === "string" ? raw.credited_at : null,
    created_at: typeof raw.created_at === "string" ? raw.created_at : new Date().toISOString(),
  };
}

async function saveTopupRecord(record: WalletTopupRecord): Promise<boolean> {
  walletTopupsFallback.set(record.order_id, record);
  const adminClient = createSupabaseAdminClient();
  if (!adminClient) return false;
  try {
    const { error } = await adminClient.from("wallet_topups").upsert(record, { onConflict: "order_id" });
    return !error;
  } catch {
    return false;
  }
}

async function loadTopupRecord(orderId: string): Promise<WalletTopupRecord | null> {
  const adminClient = createSupabaseAdminClient();
  if (adminClient) {
    try {
      const { data, error } = await adminClient
        .from("wallet_topups")
        .select("*")
        .eq("order_id", orderId)
        .maybeSingle();
      if (!error && data && typeof data === "object") {
        const rec = normalizeTopupRow(data as Record<string, unknown>);
        walletTopupsFallback.set(rec.order_id, rec);
        return rec;
      }
    } catch {
      // Fallback to memory
    }
  }
  return walletTopupsFallback.get(orderId) ?? null;
}

async function listUserTopups(email: string): Promise<WalletTopupRecord[]> {
  const emailLower = email.trim().toLowerCase();
  const adminClient = createSupabaseAdminClient();
  if (adminClient) {
    try {
      const { data, error } = await adminClient
        .from("wallet_topups")
        .select("*")
        .ilike("user_email", emailLower)
        .order("created_at", { ascending: false })
        .limit(20);
      if (!error && Array.isArray(data)) {
        return data.map((r) => normalizeTopupRow(r as Record<string, unknown>));
      }
    } catch {
      // Fallback to memory
    }
  }
  return Array.from(walletTopupsFallback.values())
    .filter((r) => r.user_email.toLowerCase() === emailLower)
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))
    .slice(0, 20);
}

async function callFamGatewayVerify(orderId: string): Promise<{
  ok: boolean;
  paid: boolean;
  failed: boolean;
  paidAmount: number | null;
  utr: string | null;
  message?: string;
}> {
  const apiKey = getFamGatewayApiKey();
  const baseUrl = getFamGatewayBaseUrl();
  if (!apiKey) {
    return { ok: false, paid: false, failed: false, paidAmount: null, utr: null, message: "Automated payment service is not configured." };
  }

  const endpoints = [
    `${baseUrl}/api/verify-order.php?order_id=${encodeURIComponent(orderId)}`,
    `${baseUrl}/api/status?order_id=${encodeURIComponent(orderId)}`,
  ];

  for (const url of endpoints) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);
    try {
      const res = await fetch(url, {
        method: "GET",
        headers: {
          "X-Api-Key": apiKey,
          Authorization: `Bearer ${apiKey}`,
          Accept: "application/json",
        },
        signal: controller.signal,
      });
      if (res.status === 404) continue;
      const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      if (!res.ok || !body) {
        return {
          ok: false,
          paid: false,
          failed: false,
          paidAmount: null,
          utr: null,
          message:
            (body && typeof body.message === "string" && body.message) ||
            `Payment verification returned HTTP ${res.status}.`,
        };
      }
      const dataObj =
        body.data && typeof body.data === "object"
          ? (body.data as Record<string, unknown>)
          : body;
      const rawStatus = String(
        dataObj.payment_status ?? dataObj.order_status ?? dataObj.status ?? body.payment_status ?? body.status ?? "",
      ).toLowerCase();
      const paidFlag =
        dataObj.paid === true ||
        dataObj.verified === true ||
        ["success", "paid", "completed", "verified", "captured", "settled"].includes(rawStatus);
      const failedFlag = ["failed", "expired", "cancelled", "canceled", "rejected"].includes(rawStatus);
      const amtNum = Number(
        dataObj.payable_amount ?? dataObj.paid_amount ?? dataObj.amount ?? body.payable_amount ?? body.amount,
      );
      const utrRaw = dataObj.utr ?? dataObj.bank_ref ?? dataObj.txn_id ?? body.utr;
      return {
        ok: true,
        paid: paidFlag && !failedFlag,
        failed: failedFlag,
        paidAmount: Number.isFinite(amtNum) && amtNum > 0 ? amtNum : null,
        utr: typeof utrRaw === "string" && utrRaw.trim() ? utrRaw.trim().slice(0, 64) : null,
        message: typeof body.message === "string" ? body.message : undefined,
      };
    } catch {
      return {
        ok: false,
        paid: false,
        failed: false,
        paidAmount: null,
        utr: null,
        message: "Could not reach payment service to verify payment.",
      };
    } finally {
      clearTimeout(timer);
    }
  }
  return {
    ok: false,
    paid: false,
    failed: false,
    paidAmount: null,
    utr: null,
    message: "Payment verification service did not respond.",
  };
}

async function creditTopupOrderIfPending(
  record: WalletTopupRecord,
  utr: string | null,
  source: "VERIFY" | "WEBHOOK",
): Promise<{ creditedNow: boolean; alreadyCredited: boolean; balance: number; error?: string }> {
  const adminClient = createSupabaseAdminClient();
  const nowIso = new Date().toISOString();

  if (record.status === "credited") {
    let cur = 0;
    if (adminClient) {
      const { data: w } = await adminClient
        .from("wallets")
        .select("balance")
        .ilike("email", record.user_email)
        .limit(1);
      cur = Array.isArray(w) && w[0] ? roundUsdt(Number(w[0].balance) || 0) : 0;
    }
    return { creditedNow: false, alreadyCredited: true, balance: cur };
  }

  if (!adminClient) {
    return { creditedNow: false, alreadyCredited: false, balance: 0, error: "SUPABASE_SERVICE_ROLE_KEY is required to auto-credit wallets." };
  }

  // Atomic conditional status flip prevents double-credit when webhook and verify race
  const { data: flipped, error: flipErr } = await adminClient
    .from("wallet_topups")
    .update({ status: "credited", utr: utr ?? record.utr, credited_at: nowIso })
    .eq("order_id", record.order_id)
    .eq("status", "pending")
    .select("order_id");

  if (flipErr) {
    return { creditedNow: false, alreadyCredited: false, balance: 0, error: flipErr.message };
  }

  if (!Array.isArray(flipped) || flipped.length === 0) {
    const latest = await loadTopupRecord(record.order_id);
    if (latest?.status === "credited") {
      const { data: w } = await adminClient
        .from("wallets")
        .select("balance")
        .ilike("email", record.user_email)
        .limit(1);
      const cur = Array.isArray(w) && w[0] ? roundUsdt(Number(w[0].balance) || 0) : 0;
      return { creditedNow: false, alreadyCredited: true, balance: cur };
    }
    return { creditedNow: false, alreadyCredited: false, balance: 0, error: "Top-up order is no longer pending." };
  }

  const { data: existingRows, error: wSelErr } = await adminClient
    .from("wallets")
    .select("email, username, balance")
    .ilike("email", record.user_email)
    .limit(1);
  if (wSelErr) {
    await adminClient.from("wallet_topups").update({ status: "pending", credited_at: null }).eq("order_id", record.order_id);
    return { creditedNow: false, alreadyCredited: false, balance: 0, error: wSelErr.message };
  }

  const existing = Array.isArray(existingRows) ? existingRows[0] : null;
  const targetEmail = existing?.email ? String(existing.email) : record.user_email.toLowerCase();
  const curBal = existing ? roundUsdt(Number(existing.balance) || 0) : 0;
  const nextBal = roundUsdt(curBal + record.credit_usd);

  const writeRes = existing
    ? await adminClient
        .from("wallets")
        .update({ username: record.username || existing.username, balance: nextBal, updated_at: nowIso })
        .eq("email", targetEmail)
    : await adminClient
        .from("wallets")
        .insert({ email: targetEmail, username: record.username, balance: nextBal, updated_at: nowIso });

  if (writeRes.error) {
    await adminClient.from("wallet_topups").update({ status: "pending", credited_at: null }).eq("order_id", record.order_id);
    return { creditedNow: false, alreadyCredited: false, balance: curBal, error: writeRes.error.message };
  }

  walletTopupsFallback.set(record.order_id, {
    ...record,
    status: "credited",
    utr: utr ?? record.utr,
    credited_at: nowIso,
  });

  recordAuditEvent(
    record.username || "customer",
    `TOPUP_${source}`,
    `₹${record.payable_amount.toFixed(2)} → +$${record.credit_usd.toFixed(2)} USDT (${record.order_id})`,
  );
  await persistAppSettingsToSupabase();

  return { creditedNow: true, alreadyCredited: false, balance: nextBal };
}

export function createApiApp(): Express {
  const app = express();
  app.use(
    express.json({
      limit: "1mb",
      verify: (req, _res, buf) => {
        (req as Request & { rawBody?: Buffer }).rawBody = buf;
      },
    }),
  );

  // Health Check
  app.get("/api/health", (_req: Request, res: Response) => {
    res.json({
      status: "ok",
      backend: "supabase",
      loginDisabled: DISABLE_LOGIN_BYPASS,
    });
  });

  // Public registration info (used by QR payment modal popup)
  app.get("/api/auth/registration-info", async (_req: Request, res: Response) => {
    await hydrateAppSettingsFromSupabase();
    const s = getRegistrationSettings();
    res.json({
      status: "success",
      feeInr: s.feeInr,
      bonusUsdt: s.bonusUsdt,
      upiId: s.upiId,
      upiName: s.upiName,
      serviceKeyConfigured: Boolean(getSupabaseUrl() && getSupabaseServiceRoleKey()),
    });
  });

  // Login Step 1 (Supabase Email/Password)
  app.post("/api/auth/login-step1", async (req: Request, res: Response) => {
    const identifier = typeof req.body?.identifier === "string" ? req.body.identifier.trim() : "";
    const password = typeof req.body?.password === "string" ? req.body.password : "";
    if (!identifier || !password) {
      res.status(400).json({
        status: "error",
        message: "Enter your username or email and password.",
      });
      return;
    }

    const anonClient = createSupabaseAnonClient();
    if (!anonClient) {
      res.status(503).json({
        status: "error",
        message: "Supabase URL/Anon Key are not configured on the server.",
      });
      return;
    }

    const email = resolveLoginEmail(identifier);
    let { data, error } = await anonClient.auth.signInWithPassword({ email, password });

    // Backward-compatibility fallback for accounts created before switching from .local to .top
    if ((error || !data.session || !data.user) && !identifier.includes("@")) {
      const legacyEmail = `${identifier.trim().toLowerCase()}@rezzex.local`;
      if (legacyEmail !== email) {
        const retry = await anonClient.auth.signInWithPassword({ email: legacyEmail, password });
        if (!retry.error && retry.data.session && retry.data.user) {
          data = retry.data;
          error = null;
        }
      }
    }

    if (error || !data.session || !data.user) {
      res.status(401).json({
        status: "error",
        message: error?.message ?? `Invalid username/email or password for "${identifier}".`,
      });
      return;
    }

    if (data.user.app_metadata?.approval_status === "pending") {
      res.status(403).json({
        status: "error",
        message: "Your account is pending manual verification (checked between 3:00 PM and 10:00 PM).",
      });
      return;
    }

    const signedEmail = (data.user.email ?? "").trim().toLowerCase();
    const isAdminUser = data.user.app_metadata?.role === "admin" || isAdminEmail(signedEmail);
    const username =
      (typeof data.user.user_metadata?.username === "string" &&
        data.user.user_metadata.username.trim()) ||
      (signedEmail ? signedEmail.split("@")[0] : "user");

    // Require 2-step OTP for Admin logins whenever SMS (Fast2SMS/Twilio) or Telegram OTP is configured
    const adminTelegramFallback =
      typeof data.user.app_metadata?.telegram_chat_id === "string"
        ? data.user.app_metadata.telegram_chat_id.trim()
        : "";
    const otpStatus = getAdminOtpStatus(adminTelegramFallback);
    if (isAdminUser && otpStatus.configured) {
      const otp = String(crypto.randomInt(100000, 1000000));
      const sent = await sendAdminLoginOtp(otp, adminTelegramFallback);
      if (!sent.ok) {
        res.status(502).json({
          status: "error",
          message: `Could not send admin OTP: ${sent.message}`,
        });
        return;
      }
      const challengeId = crypto.randomBytes(24).toString("hex");
      pendingAdminOtpChallenges.set(challengeId, {
        otpHash: hashOtp(otp),
        expiresAt: Date.now() + ADMIN_OTP_TTL_MS,
        attempts: 0,
        email: signedEmail,
        username,
        channel: sent.channel,
        session: {
          access_token: data.session.access_token,
          refresh_token: data.session.refresh_token,
        },
      });
      res.json({
        status: "success",
        otpRequired: true,
        challengeId,
        channel: sent.channel,
        maskedTarget: sent.maskedTarget,
        message:
          sent.channel === "telegram"
            ? `6-digit OTP sent to your Telegram (${sent.maskedTarget}).`
            : `6-digit OTP sent via SMS to ${sent.maskedTarget}.`,
      });
      return;
    }

    const expiresAt = Date.now() + LOGIN_SESSION_TTL_MS;
    sessionWindowByTokenHash.set(tokenHash(data.session.access_token), expiresAt);

    res.json({
      status: "success",
      otpRequired: false,
      sessionExpiresAt: expiresAt,
      session: {
        access_token: data.session.access_token,
        refresh_token: data.session.refresh_token,
      },
    });
  });

  // Login Step 2 (Admin OTP Verification)
  app.post("/api/auth/login-step2", async (req: Request, res: Response) => {
    const challengeId = typeof req.body?.challengeId === "string" ? req.body.challengeId.trim() : "";
    const otp = typeof req.body?.otp === "string" ? req.body.otp.replace(/\D/g, "") : "";
    if (!challengeId || otp.length !== 6) {
      res.status(400).json({ status: "error", message: "Enter the 6-digit OTP code." });
      return;
    }
    const challenge = pendingAdminOtpChallenges.get(challengeId);
    if (!challenge) {
      res.status(401).json({ status: "error", message: "OTP session expired or invalid. Sign in again." });
      return;
    }
    if (Date.now() > challenge.expiresAt) {
      pendingAdminOtpChallenges.delete(challengeId);
      res.status(401).json({ status: "error", message: "OTP expired. Please sign in again." });
      return;
    }
    if (challenge.attempts >= ADMIN_OTP_MAX_ATTEMPTS) {
      pendingAdminOtpChallenges.delete(challengeId);
      res.status(429).json({ status: "error", message: "Too many wrong OTP attempts. Sign in again." });
      return;
    }

    const expected = Buffer.from(challenge.otpHash, "hex");
    const provided = Buffer.from(hashOtp(otp), "hex");
    const valid =
      expected.length === provided.length && crypto.timingSafeEqual(expected, provided);

    if (!valid) {
      challenge.attempts += 1;
      const left = Math.max(0, ADMIN_OTP_MAX_ATTEMPTS - challenge.attempts);
      if (left === 0) pendingAdminOtpChallenges.delete(challengeId);
      res.status(401).json({
        status: "error",
        message: left > 0 ? `Invalid OTP. ${left} attempts left.` : "Too many wrong OTP attempts. Sign in again.",
      });
      return;
    }

    pendingAdminOtpChallenges.delete(challengeId);
    const expiresAt = Date.now() + LOGIN_SESSION_TTL_MS;
    sessionWindowByTokenHash.set(tokenHash(challenge.session.access_token), expiresAt);
    recordAuditEvent(challenge.username, "ADMIN_OTP_LOGIN", `Verified via ${challenge.channel.toUpperCase()}`);
    await persistAppSettingsToSupabase();

    res.json({
      status: "success",
      sessionExpiresAt: expiresAt,
      session: challenge.session,
    });
  });

  // Paid Registration Request (creates pending Supabase user with UTR reference)
  app.post("/api/auth/register", async (req: Request, res: Response) => {
    const username = typeof req.body?.username === "string" ? req.body.username.trim() : "";
    const rawEmail = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
    const password = typeof req.body?.password === "string" ? req.body.password : "";
    const utr =
      typeof req.body?.utr === "string"
        ? req.body.utr.trim().toUpperCase().replace(/\s+/g, "")
        : "";

    if (!/^[a-zA-Z0-9._-]{3,24}$/.test(username) || /^\.|\.$|\.\./.test(username)) {
      res.status(400).json({
        status: "error",
        message:
          "Username must be 3–24 characters using letters, numbers, dots, hyphens, or underscores (no leading, trailing, or double dots).",
      });
      return;
    }
    if (rawEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(rawEmail)) {
      res.status(400).json({
        status: "error",
        message: "Enter a valid email address (or leave the email field empty).",
      });
      return;
    }
    if (RESERVED_PUBLIC_USERNAMES.has(username.toLowerCase())) {
      res.status(400).json({ status: "error", message: "That username is reserved." });
      return;
    }
    if (password.length < 6) {
      res.status(400).json({ status: "error", message: "Password must be at least 6 characters." });
      return;
    }
    if (!/^[A-Z0-9-]{6,40}$/.test(utr)) {
      res.status(400).json({ status: "error", message: "Enter a valid UTR / Transaction ID." });
      return;
    }

    const adminClient = createSupabaseAdminClient();
    if (!adminClient) {
      res.status(503).json({
        status: "error",
        message: "SUPABASE_SERVICE_ROLE_KEY is required on the server to save signup requests.",
      });
      return;
    }

    const fallbackDomain = getAuthDomain().endsWith(".local") ? "rezzex.top" : getAuthDomain();
    const email = rawEmail || `${username.toLowerCase()}@${fallbackDomain}`;
    const s = getRegistrationSettings();

    const { data, error } = await adminClient.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
      ban_duration: "876000h",
      user_metadata: { username },
      app_metadata: {
        role: "customer",
        approval_status: "pending",
        payment_utr: utr,
        payment_fee_inr: s.feeInr,
        bonus_usdt: s.bonusUsdt,
        submitted_at: new Date().toISOString(),
      },
    });

    if (error || !data.user) {
      res.status(400).json({
        status: "error",
        message: error?.message ?? "Could not create account request.",
      });
      return;
    }

    res.json({
      status: "success",
      email,
      message: `Request submitted! Payments are checked manually between 3:00 PM and 10:00 PM. Once verified, your account will be active with $${s.bonusUsdt.toFixed(2)} USDT balance.`,
    });
  });

  // Logout
  app.post("/api/auth/logout", (req: Request, res: Response) => {
    const token = extractBearerToken(req);
    if (token) {
      const hash = tokenHash(token);
      revokedTokens.add(hash);
      sessionWindowByTokenHash.delete(hash);
    }
    res.json({ status: "success" });
  });

  // Storefront Profile & Live Balance
  app.get("/api/store/me", requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    const user = req.sessionUser!;
    if (user.role === "admin") {
      const snapshot = await computeAdminBalanceSnapshot();
      res.json({
        status: "success",
        sessionExpiresAt: user.sessionExpiresAt,
        user: {
          username: user.username,
          role: "admin",
          balance: snapshot.availableAdminUsdt,
        },
      });
      return;
    }

    res.json({
      status: "success",
      sessionExpiresAt: user.sessionExpiresAt,
      user: {
        username: user.username,
        role: "customer",
        balance: user.balance,
      },
    });
  });

  // Storefront Catalog (AdminShops API v1)
  app.post("/api/store/catalog", requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    await hydrateAppSettingsFromSupabase();
    const force = Boolean(req.body?.force);
    const cat = await fetchCatalogCached(force);
    if (cat.status !== "success" || !Array.isArray(cat.products)) {
      res.status(502).json({
        status: "error",
        storefrontEnabled,
        code: cat.code,
        message: cat.message ?? "Catalog service is currently unavailable.",
      });
      return;
    }

    const effectiveMarkup = getEffectiveMarkupPercent(req.sessionUser?.email);
    const hasCustomRate = Boolean(
      req.sessionUser?.email && userMarkupOverrides.has(req.sessionUser.email.toLowerCase()),
    );
    const visibleProducts = cat.products
      .filter((p) => !isProductHidden(p))
      .map((p) => ({
        ...p,
        durations: (p.durations ?? []).map((d) => ({
          ...d,
          inr_price: d.price,
          usd_price: d.usd_price,
          price: computeTierUsdt(d, true, effectiveMarkup),
        })),
      }));

    res.json({
      status: "success",
      storefrontEnabled,
      rateMultiplier,
      markupPercent: effectiveMarkup,
      hasCustomRate,
      inrPerUsdt,
      products: visibleProducts,
    });
  });

  // Generate License Keys
  app.post("/api/store/generate-keys", requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    await hydrateAppSettingsFromSupabase();
    const user = req.sessionUser!;
    if (purchasesLocked) {
      res.status(403).json({
        status: "error",
        code: "PURCHASES_LOCKED",
        message: "Emergency Purchase Lock is ON. Unlock purchases in the Admin Panel before generating keys.",
      });
      return;
    }
    if (user.role !== "admin" && !storefrontEnabled) {
      res.status(403).json({
        status: "error",
        message: "Key generation is currently paused by the administrator.",
      });
      return;
    }

    if (req.body?.confirmPurchase !== true) {
      res.status(400).json({
        status: "error",
        code: "CONFIRMATION_REQUIRED",
        message: "Please confirm your purchase before generating license keys.",
      });
      return;
    }

    const lastAttemptAt = lastPurchaseAttemptByUser.get(user.id) ?? 0;
    if (Date.now() - lastAttemptAt < PURCHASE_COOLDOWN_MS) {
      res.status(429).json({
        status: "error",
        code: "RATE_LIMITED",
        message: "Please wait a few seconds before placing another order.",
      });
      return;
    }

    const productId = Number(req.body?.pid ?? req.body?.productId ?? req.body?.product_id);
    const durationKey =
      typeof req.body?.durationKey === "string" ? req.body.durationKey.trim() : "";
    const durationLabel =
      typeof req.body?.duration === "string" ? req.body.duration.trim() : "";
    const androidId =
      typeof req.body?.android_id === "string"
        ? req.body.android_id.trim().slice(0, 128)
        : undefined;
    const quantity = Math.max(1, Math.min(50, Math.floor(Number(req.body?.quantity ?? 1))));

    if (quantity > maxKeysPerOrder) {
      res.status(400).json({
        status: "error",
        code: "ORDER_QTY_LIMIT",
        message: `Safety limit: max ${maxKeysPerOrder} ${maxKeysPerOrder === 1 ? "key" : "keys"} per order. Raise limit in Admin Panel if needed.`,
      });
      return;
    }

    if (!Number.isInteger(productId) || productId <= 0 || (!durationKey && !durationLabel)) {
      res.status(400).json({ status: "error", message: "Select a valid product and duration plan." });
      return;
    }

    // Always check fresh live stock right before deducting balance or calling /generate
    const cat = await fetchCatalogCached(true);
    if (cat.status !== "success" || !Array.isArray(cat.products)) {
      res.status(502).json({
        status: "error",
        message: cat.message ?? "Catalog service is currently unavailable.",
      });
      return;
    }

    const product = cat.products.find((p) => Number(p.pid) === productId);
    if (!product || isProductHidden(product)) {
      res.status(404).json({ status: "error", message: "Selected product is not available." });
      return;
    }

    const tier = (product.durations ?? []).find(
      (d) =>
        (durationKey && String(d.key) === durationKey) ||
        (durationLabel && d.duration === durationLabel),
    );
    if (!tier || tier.maintenance) {
      res.status(400).json({
        status: "error",
        code: "OUT_OF_STOCK",
        message: `${product.name} is temporarily unavailable or under maintenance. No balance was deducted.`,
      });
      return;
    }
    if (tier.stock <= 0) {
      res.status(400).json({
        status: "error",
        code: "OUT_OF_STOCK",
        message: `${product.name} (${tier.duration}) is currently out of stock. No balance was deducted.`,
      });
      return;
    }
    if (tier.stock < 999 && quantity > tier.stock) {
      res.status(400).json({
        status: "error",
        code: "INSUFFICIENT_STOCK",
        message: `Only ${tier.stock} ${tier.stock === 1 ? "key is" : "keys are"} left in stock for ${product.name} (${tier.duration}). No balance was deducted.`,
      });
      return;
    }

    const upstreamProductId = Number(tier.key);
    const effectiveMarkup = getEffectiveMarkupPercent(user.email);
    const unitCostUsdt = computeTierUsdt(tier, true, effectiveMarkup);
    const totalCostUsdt = roundUsdt(unitCostUsdt * quantity);

    if (totalCostUsdt > maxOrderUsdt) {
      res.status(400).json({
        status: "error",
        code: "ORDER_VALUE_LIMIT",
        message: `Safety limit: order total ($${totalCostUsdt.toFixed(2)}) exceeds max $${maxOrderUsdt.toFixed(2)} USDT per order.`,
      });
      return;
    }

    lastPurchaseAttemptByUser.set(user.id, Date.now());
    let balanceAfter = user.balance;

    if (user.role === "customer") {
      if (user.balance + 0.001 < totalCostUsdt) {
        res.status(400).json({
          status: "error",
          message: `Insufficient wallet balance ($${user.balance.toFixed(2)} USDT available, $${totalCostUsdt.toFixed(2)} USDT required).`,
        });
        return;
      }
      const adminClient = createSupabaseAdminClient();
      if (adminClient && user.email) {
        const nextBal = roundUsdt(Math.max(0, user.balance - totalCostUsdt));
        await adminClient
          .from("wallets")
          .upsert({ email: user.email, username: user.username, balance: nextBal });
        balanceAfter = nextBal;
      }
    } else {
      const snapshot = await computeAdminBalanceSnapshot();
      balanceAfter = snapshot.upstreamOk
        ? roundUsdt(Math.max(0, snapshot.availableAdminUsdt - totalCostUsdt))
        : 0;
    }

    const buyRes = await generateAdminShopsKeys(upstreamProductId, quantity);
    if (buyRes.status !== "success" || !Array.isArray(buyRes.keys) || buyRes.keys.length === 0) {
      res.status(502).json({
        status: "error",
        code: buyRes.code,
        message: buyRes.message ?? "Key provider failed to generate keys.",
      });
      return;
    }

    const orderIdStr = String(buyRes.order_id ?? `ORD-${Date.now()}`);
    const order: DeliveredOrder = {
      id: orderIdStr,
      order_id: orderIdStr,
      product_id: Number(product.pid),
      product_name: buyRes.product_name ?? product.name,
      duration: buyRes.duration ?? tier.duration,
      quantity,
      android_id: androidId || undefined,
      key: buyRes.keys[0] ?? "",
      keys: buyRes.keys,
      unit_price: unitCostUsdt,
      total_price: totalCostUsdt,
      owner_username: user.username,
      source: user.role === "admin" ? "admin" : "customer",
      created_at: new Date().toISOString(),
    };
    orderLedger.unshift(order);
    const pruned = pruneOrdersToRetention(orderLedger).slice(0, 2000);
    orderLedger.length = 0;
    orderLedger.push(...pruned);
    recordAuditEvent(
      user.username,
      "KEY_PURCHASE",
      `${order.product_name} · ${order.duration} × ${quantity} ($${totalCostUsdt.toFixed(2)})`,
    );
    await Promise.all([persistOrderToSupabase(order, user.email), persistAppSettingsToSupabase()]);

    res.json({
      status: "success",
      order,
      order_id: order.order_id,
      product_name: order.product_name,
      duration: order.duration,
      key: order.key,
      keys: order.keys,
      customer_balance: balanceAfter,
      remaining_balance: balanceAfter,
    });
  });

  app.get("/api/store/orders", requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    const user = req.sessionUser!;
    const orders = await loadOrdersWithRetention(user);
    res.json({ status: "success", retentionDays: ORDER_RETENTION_DAYS, orders });
  });

  // Admin Overview
  app.get("/api/admin/overview", requireAdmin, async (_req: Request, res: Response) => {
    await hydrateAppSettingsFromSupabase(true);
    const [snapshot, catData, recentOrders] = await Promise.all([
      computeAdminBalanceSnapshot(),
      fetchCatalogCached(false),
      loadOrdersWithRetention(),
    ]);

    const catalogProducts: AdminProductItem[] = (catData.products ?? []).map((p) => ({
      pid: Number(p.pid),
      name: p.name,
      system: p.system,
      status: p.status,
      is_maintenance: p.is_maintenance,
      hidden: isProductHidden(p),
      base_usdt_range: formatPriceRangeUsdt(p, false),
      customer_usdt_range: formatPriceRangeUsdt(p, true),
    }));

    res.json({
      status: "success",
      configured: Boolean(getResellerApiKey()),
      supabaseAdminEnabled: Boolean(getSupabaseUrl() && getSupabaseServiceRoleKey()),
      resellerBalance: snapshot.upstreamBalanceResponse,
      resellerBalanceUsdt: snapshot.availableAdminUsdt,
      upstreamBalanceUsdt: snapshot.upstreamAdminUsdt,
      allocatedCustomerUsdt: snapshot.allocatedCustomerUsdt,
      rateMultiplier,
      markupPercent,
      userMarkupOverrides: Object.fromEntries(userMarkupOverrides),
      inrPerUsdt,
      storefrontEnabled,
      productsCount: catalogProducts.filter((p) => !p.hidden).length,
      catalogProducts,
      customers: [],
      orders: recentOrders,
      retentionDays: ORDER_RETENTION_DAYS,
      purchasesLocked,
      maxKeysPerOrder,
      maxOrderUsdt,
      auditLog: adminAuditLog.slice(0, 30),
      adminOtpStatus: getAdminOtpStatus(),
    });
  });

  // Admin: Extra Safety Settings (Emergency Purchase Lock + Order Limits)
  app.post("/api/admin/safety-settings", requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
    const actor = req.sessionUser?.username ?? "admin";
    const changes: string[] = [];
    if (typeof req.body?.purchasesLocked === "boolean") {
      purchasesLocked = req.body.purchasesLocked;
      changes.push(purchasesLocked ? "Purchases LOCKED" : "Purchases UNLOCKED");
    }
    if (req.body?.maxKeysPerOrder !== undefined) {
      const n = Math.floor(Number(req.body.maxKeysPerOrder));
      if (!Number.isFinite(n) || n < 1 || n > 50) {
        res.status(400).json({ status: "error", message: "Max keys per order must be between 1 and 50." });
        return;
      }
      maxKeysPerOrder = n;
      changes.push(`Max qty: ${n}`);
    }
    if (req.body?.maxOrderUsdt !== undefined) {
      const n = roundUsdt(Number(req.body.maxOrderUsdt));
      if (!Number.isFinite(n) || n < 1 || n > 500) {
        res.status(400).json({ status: "error", message: "Max order spend must be between $1 and $500 USDT." });
        return;
      }
      maxOrderUsdt = n;
      changes.push(`Max spend: $${n.toFixed(2)}`);
    }
    if (changes.length > 0) {
      recordAuditEvent(actor, "SAFETY_UPDATE", changes.join(" · "));
    }
    const persisted = await persistAppSettingsToSupabase();
    res.json({
      status: "success",
      persisted,
      purchasesLocked,
      maxKeysPerOrder,
      maxOrderUsdt,
      auditLog: adminAuditLog.slice(0, 30),
    });
  });

  // Admin: Supabase Users
  app.get("/api/admin/supabase-users", requireAdmin, async (_req: Request, res: Response) => {
    const adminClient = createSupabaseAdminClient();
    if (!adminClient) {
      res.json({ status: "success", configured: false, users: [] });
      return;
    }

    const [{ data: listData, error }, { data: walletsData }] = await Promise.all([
      adminClient.auth.admin.listUsers({ perPage: 200 }),
      adminClient.from("wallets").select("email, username, balance"),
    ]);

    if (error) {
      res.status(502).json({ status: "error", message: error.message });
      return;
    }

    const walletMap = new Map<string, number>();
    for (const w of walletsData ?? []) {
      walletMap.set(String(w.email).toLowerCase(), roundUsdt(Number(w.balance) || 0));
    }

    const users = (listData?.users ?? []).map((u) => {
      const email = (u.email ?? "").toLowerCase();
      const role = u.app_metadata?.role === "admin" || isAdminEmail(email) ? "admin" : "customer";
      const banned = Boolean(
        u.banned_until && new Date(u.banned_until).getTime() > Date.now(),
      );
      return {
        id: u.id,
        email,
        username:
          (typeof u.user_metadata?.username === "string" && u.user_metadata.username) ||
          email.split("@")[0] ||
          "user",
        role,
        balance: walletMap.get(email) ?? 0,
        banned,
        telegram_chat_id:
          typeof u.app_metadata?.telegram_chat_id === "string"
            ? u.app_metadata.telegram_chat_id
            : null,
        created_at: u.created_at,
      };
    });

    res.json({ status: "success", configured: true, users });
  });

  // Admin: Create Supabase User
  app.post("/api/admin/supabase-users", requireAdmin, async (req: Request, res: Response) => {
    const adminClient = createSupabaseAdminClient();
    if (!adminClient) {
      res.status(503).json({
        status: "error",
        message: "SUPABASE_SERVICE_ROLE_KEY is not configured.",
      });
      return;
    }
    const identifier = typeof req.body?.identifier === "string" ? req.body.identifier.trim() : "";
    const password = typeof req.body?.password === "string" ? req.body.password : "";
    const balance = Math.max(0, roundUsdt(Number(req.body?.balance) || 0));
    if (!identifier || password.length < 6) {
      res.status(400).json({
        status: "error",
        message: "Enter a username/email and a password (min 6 characters).",
      });
      return;
    }
    const email = resolveLoginEmail(identifier);
    const username = identifier.includes("@") ? identifier.split("@")[0] : identifier;

    const { data, error } = await adminClient.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
      user_metadata: { username },
      app_metadata: { role: "customer", approval_status: "approved" },
    });
    if (error || !data.user) {
      res.status(400).json({ status: "error", message: error?.message ?? "Could not create user." });
      return;
    }

    await adminClient.from("wallets").upsert({ email, username, balance });
    recordAuditEvent("admin", "USER_CREATED", `${username} ($${balance.toFixed(2)} USDT)`);
    await persistAppSettingsToSupabase();
    const snapshot = await computeAdminBalanceSnapshot();
    res.json({
      status: "success",
      user: { id: data.user.id, email, username, role: "customer", balance, banned: false },
      adminBalance: snapshot.availableAdminUsdt,
    });
  });

  // Admin: Adjust Supabase Wallet
  app.post("/api/admin/wallets/adjust", requireAdmin, async (req: Request, res: Response) => {
    const adminClient = createSupabaseAdminClient();
    if (!adminClient) {
      res.status(503).json({
        status: "error",
        code: "MISSING_SERVICE_KEY",
        message: "SUPABASE_SERVICE_ROLE_KEY is not configured on the server.",
      });
      return;
    }
    const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
    const username =
      typeof req.body?.username === "string" && req.body.username.trim()
        ? req.body.username.trim()
        : email.split("@")[0] || "user";
    const delta = roundUsdt(Number(req.body?.delta) || 0);
    if (!email || !Number.isFinite(delta) || delta === 0) {
      res.status(400).json({ status: "error", message: "Enter a valid email and non-zero amount." });
      return;
    }

    const { data: existingRows, error: selectErr } = await adminClient
      .from("wallets")
      .select("email, username, balance")
      .ilike("email", email)
      .limit(1);
    if (selectErr) {
      res.status(502).json({
        status: "error",
        message: `Could not read wallet: ${selectErr.message}`,
      });
      return;
    }

    const existing = Array.isArray(existingRows) ? existingRows[0] : null;
    const targetEmail = existing?.email ? String(existing.email) : email;
    const targetUsername =
      username || (typeof existing?.username === "string" && existing.username) || email.split("@")[0];
    const curBal = existing ? roundUsdt(Number(existing.balance) || 0) : 0;
    const nextBalance = Math.max(0, roundUsdt(curBal + delta));
    const nowIso = new Date().toISOString();

    let writeError: { message: string } | null = null;
    if (existing) {
      const upd = await adminClient
        .from("wallets")
        .update({ username: targetUsername, balance: nextBalance, updated_at: nowIso })
        .eq("email", targetEmail);
      writeError = upd.error;
      if (writeError && /updated_at/i.test(writeError.message)) {
        const retry = await adminClient
          .from("wallets")
          .update({ username: targetUsername, balance: nextBalance })
          .eq("email", targetEmail);
        writeError = retry.error;
      }
    } else {
      const ins = await adminClient
        .from("wallets")
        .insert({ email: targetEmail, username: targetUsername, balance: nextBalance, updated_at: nowIso });
      writeError = ins.error;
      if (writeError && /updated_at/i.test(writeError.message)) {
        const retry = await adminClient
          .from("wallets")
          .insert({ email: targetEmail, username: targetUsername, balance: nextBalance });
        writeError = retry.error;
      } else if (writeError && /duplicate key/i.test(writeError.message)) {
        const retry = await adminClient
          .from("wallets")
          .update({ username: targetUsername, balance: nextBalance })
          .ilike("email", targetEmail);
        writeError = retry.error;
      }
    }

    if (writeError) {
      res.status(502).json({
        status: "error",
        message: `Could not update wallet: ${writeError.message}`,
      });
      return;
    }

    recordAuditEvent(
      "admin",
      "WALLET_ADJUST",
      `${targetUsername}: ${delta >= 0 ? "+" : ""}$${delta.toFixed(2)} → $${nextBalance.toFixed(2)}`,
    );
    await persistAppSettingsToSupabase();
    const snapshot = await computeAdminBalanceSnapshot();
    res.json({
      status: "success",
      email: targetEmail.toLowerCase(),
      balance: nextBalance,
      adminBalance: snapshot.availableAdminUsdt,
    });
  });

  // Admin: Pending Signups Queue
  app.get("/api/admin/pending-signups", requireAdmin, async (_req: Request, res: Response) => {
    await hydrateAppSettingsFromSupabase();
    const adminClient = createSupabaseAdminClient();
    const settings = getRegistrationSettings();
    if (!adminClient) {
      res.json({ status: "success", configured: false, settings, pending: [] });
      return;
    }
    const { data: listData, error } = await adminClient.auth.admin.listUsers({ perPage: 200 });
    if (error) {
      res.status(502).json({ status: "error", message: error.message });
      return;
    }
    const pending = (listData?.users ?? [])
      .filter((u) => u.app_metadata?.approval_status === "pending")
      .map((u) => ({
        id: u.id,
        email: u.email ?? "",
        username: String(u.user_metadata?.username ?? u.email?.split("@")[0] ?? "user"),
        utr: String(u.app_metadata?.payment_utr ?? ""),
        feeInr: Number(u.app_metadata?.payment_fee_inr ?? settings.feeInr),
        bonusUsdt: Number(u.app_metadata?.bonus_usdt ?? settings.bonusUsdt),
        submittedAt: String(u.app_metadata?.submitted_at ?? u.created_at),
      }));

    res.json({ status: "success", configured: true, settings, pending });
  });

  app.post("/api/admin/registration-settings", requireAdmin, async (req: Request, res: Response) => {
    const next = {
      upiId: typeof req.body?.upiId === "string" ? req.body.upiId.trim() : "",
      upiName:
        (typeof req.body?.upiName === "string" && req.body.upiName.trim()) || "REZZEX",
      feeInr: Math.max(1, Math.round(Number(req.body?.feeInr) || 250)),
      bonusUsdt: Math.max(0, roundUsdt(Number(req.body?.bonusUsdt) || 10)),
    };
    regSettingsOverride = next;
    recordAuditEvent("admin", "UPI_SETTINGS", `Fee ₹${next.feeInr} → $${next.bonusUsdt.toFixed(2)}`);
    const persisted = await persistAppSettingsToSupabase();
    res.json({ status: "success", persisted, settings: next });
  });

  app.post("/api/admin/pending-signups/:id/approve", requireAdmin, async (req: Request, res: Response) => {
    const adminClient = createSupabaseAdminClient();
    if (!adminClient) {
      res.status(503).json({ status: "error", message: "SUPABASE_SERVICE_ROLE_KEY is required." });
      return;
    }
    const userId = String(req.params.id ?? "").trim();
    const { data: userRes, error: fetchErr } = await adminClient.auth.admin.getUserById(userId);
    if (fetchErr || !userRes?.user) {
      res.status(404).json({ status: "error", message: fetchErr?.message ?? "Pending user not found." });
      return;
    }
    const u = userRes.user;
    const email = (u.email ?? "").trim().toLowerCase();
    const username = String(u.user_metadata?.username ?? email.split("@")[0] ?? "user");
    const bonusUsdt = roundUsdt(Number(u.app_metadata?.bonus_usdt ?? getRegistrationSettings().bonusUsdt));

    const { error: updateErr } = await adminClient.auth.admin.updateUserById(userId, {
      ban_duration: "none",
      app_metadata: { ...(u.app_metadata ?? {}), approval_status: "approved" },
    });
    if (updateErr) {
      res.status(502).json({ status: "error", message: updateErr.message });
      return;
    }
    const { error: walletErr } = await adminClient
      .from("wallets")
      .upsert({ email, username, balance: bonusUsdt, updated_at: new Date().toISOString() });
    if (walletErr) {
      res.status(502).json({ status: "error", message: walletErr.message });
      return;
    }

    recordAuditEvent("admin", "SIGNUP_APPROVED", `${username} ($${bonusUsdt.toFixed(2)} USDT)`);
    await persistAppSettingsToSupabase();
    const snapshot = await computeAdminBalanceSnapshot();
    res.json({
      status: "success",
      approvedEmail: email,
      bonusUsdt,
      adminBalance: snapshot.availableAdminUsdt,
    });
  });

  app.post("/api/admin/pending-signups/:id/reject", requireAdmin, async (req: Request, res: Response) => {
    const adminClient = createSupabaseAdminClient();
    if (!adminClient) {
      res.status(503).json({ status: "error", message: "SUPABASE_SERVICE_ROLE_KEY is required." });
      return;
    }
    const userId = String(req.params.id ?? "").trim();
    const { error } = await adminClient.auth.admin.deleteUser(userId);
    if (error) {
      res.status(502).json({ status: "error", message: error.message });
      return;
    }
    recordAuditEvent("admin", "SIGNUP_REJECTED", `User ID ${userId}`);
    await persistAppSettingsToSupabase();
    res.json({ status: "success" });
  });

  // Admin: Ban / Unban / Delete Supabase User
  app.post("/api/admin/supabase-users/:id/ban", requireAdmin, async (req: Request, res: Response) => {
    const adminClient = createSupabaseAdminClient();
    if (!adminClient) {
      res.status(503).json({ status: "error", message: "SUPABASE_SERVICE_ROLE_KEY is required." });
      return;
    }
    const userId = String(req.params.id ?? "");
    const banned = Boolean(req.body?.banned);
    const { error } = await adminClient.auth.admin.updateUserById(userId, {
      ban_duration: banned ? "876000h" : "none",
    });
    if (error) {
      res.status(502).json({ status: "error", message: error.message });
      return;
    }
    recordAuditEvent("admin", banned ? "USER_BANNED" : "USER_UNBANNED", `User ID ${userId}`);
    await persistAppSettingsToSupabase();
    res.json({ status: "success", banned });
  });

  app.delete("/api/admin/supabase-users/:id", requireAdmin, async (req: Request, res: Response) => {
    const adminClient = createSupabaseAdminClient();
    if (!adminClient) {
      res.status(503).json({ status: "error", message: "SUPABASE_SERVICE_ROLE_KEY is required." });
      return;
    }
    const userId = String(req.params.id ?? "");
    const { data: uData } = await adminClient.auth.admin.getUserById(userId);
    if (uData?.user?.email) {
      await adminClient.from("wallets").delete().eq("email", uData.user.email.toLowerCase());
    }
    const { error } = await adminClient.auth.admin.deleteUser(userId);
    if (error) {
      res.status(502).json({ status: "error", message: error.message });
      return;
    }
    recordAuditEvent("admin", "USER_DELETED", uData?.user?.email ?? `User ID ${userId}`);
    await persistAppSettingsToSupabase();
    res.json({ status: "success" });
  });

  // Admin: Telegram Status & Test
  app.get("/api/admin/telegram-status", requireAdmin, async (_req: Request, res: Response) => {
    const botToken = getTelegramBotToken();
    const adminEnvChatId = getAdminEnvTelegramChatId();
    if (!botToken) {
      res.json({
        status: "success",
        configured: false,
        botUsername: null,
        botName: null,
        adminEnvChatId: adminEnvChatId || null,
      });
      return;
    }
    const me = await callTelegramBotApi<{ username?: string; first_name?: string }>(botToken, "getMe");
    if (!me.ok) {
      res.json({
        status: "success",
        configured: false,
        botUsername: null,
        botName: null,
        adminEnvChatId: adminEnvChatId || null,
        error: me.message,
      });
      return;
    }
    res.json({
      status: "success",
      configured: true,
      botUsername: me.result?.username ?? null,
      botName: me.result?.first_name ?? null,
      adminEnvChatId: adminEnvChatId || null,
    });
  });

  app.post("/api/admin/telegram-test", requireAdmin, async (req: Request, res: Response) => {
    const botToken = getTelegramBotToken();
    const chatId = typeof req.body?.chatId === "string" ? req.body.chatId.trim() : "";
    if (!botToken) {
      res.status(503).json({ status: "error", message: "TELEGRAM_BOT_TOKEN is not configured." });
      return;
    }
    if (!/^[0-9]{5,20}$/.test(chatId)) {
      res.status(400).json({ status: "error", message: "Enter a valid numeric Telegram Chat ID." });
      return;
    }
    const sent = await callTelegramBotApi(botToken, "sendMessage", {
      chat_id: chatId,
      text: "REZZEXLICENCEDASHBOARD test notification: Telegram bot is connected.",
    });
    if (!sent.ok) {
      res.status(502).json({ status: "error", message: sent.message ?? "Could not send test message." });
      return;
    }
    res.json({ status: "success" });
  });

  // Admin: Pricing & Storefront Controls
  app.post("/api/admin/rate-multiplier", requireAdmin, async (req: Request, res: Response) => {
    const val = Number(req.body?.rateMultiplier ?? req.body?.multiplier);
    if (!Number.isFinite(val) || val < 0.1 || val > 100) {
      res.status(400).json({ status: "error", message: "Rate multiplier must be between 0.1 and 100." });
      return;
    }
    rateMultiplier = Math.round(val * 100) / 100;
    recordAuditEvent("admin", "PRICE_UPDATE", `Multiplier → ${rateMultiplier}x`);
    const persisted = await persistAppSettingsToSupabase();
    res.json({ status: "success", persisted, rateMultiplier });
  });

  app.post("/api/admin/markup", requireAdmin, async (req: Request, res: Response) => {
    const val = Number(req.body?.markupPercent);
    if (!Number.isFinite(val) || val < 0 || val > 500) {
      res.status(400).json({ status: "error", message: "Markup must be between 0% and 500%." });
      return;
    }
    markupPercent = Math.round(val * 100) / 100;
    recordAuditEvent("admin", "PRICE_UPDATE", `Markup → ${markupPercent}%`);
    const persisted = await persistAppSettingsToSupabase();
    res.json({ status: "success", persisted, markupPercent });
  });

  app.post("/api/admin/user-rate", requireAdmin, async (req: Request, res: Response) => {
    await hydrateAppSettingsFromSupabase();
    const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
    const username =
      typeof req.body?.username === "string" && req.body.username.trim()
        ? req.body.username.trim()
        : email.split("@")[0] || "user";
    if (!email) {
      res.status(400).json({ status: "error", message: "Valid user email is required." });
      return;
    }

    const rawVal = req.body?.markupPercent;
    if (rawVal === null || rawVal === "") {
      userMarkupOverrides.delete(email);
      recordAuditEvent("admin", "USER_RATE_UPDATE", `${username} → Default (${markupPercent}%)`);
      const persisted = await persistAppSettingsToSupabase();
      res.json({
        status: "success",
        persisted,
        email,
        markupPercent: null,
        userMarkupOverrides: Object.fromEntries(userMarkupOverrides),
      });
      return;
    }

    const num = Number(rawVal);
    if (!Number.isFinite(num) || num < 0 || num > 500) {
      res.status(400).json({
        status: "error",
        message: "Custom rate markup must be between 0% and 500%.",
      });
      return;
    }

    const rounded = Math.round(num * 100) / 100;
    userMarkupOverrides.set(email, rounded);
    recordAuditEvent("admin", "USER_RATE_UPDATE", `${username} → ${rounded}% markup`);
    const persisted = await persistAppSettingsToSupabase();
    res.json({
      status: "success",
      persisted,
      email,
      markupPercent: rounded,
      userMarkupOverrides: Object.fromEntries(userMarkupOverrides),
    });
  });

  app.post("/api/admin/currency-rate", requireAdmin, async (req: Request, res: Response) => {
    const val = Number(req.body?.inrPerUsdt);
    if (!Number.isFinite(val) || val < 1 || val > 10000) {
      res.status(400).json({ status: "error", message: "INR per USDT must be between 1 and 10000." });
      return;
    }
    inrPerUsdt = Math.round(val * 100) / 100;
    recordAuditEvent("admin", "PRICE_UPDATE", `INR/USDT → ₹${inrPerUsdt}`);
    const persisted = await persistAppSettingsToSupabase();
    res.json({ status: "success", persisted, inrPerUsdt });
  });

  app.post("/api/admin/store-toggle", requireAdmin, async (req: Request, res: Response) => {
    storefrontEnabled = Boolean(req.body?.enabled);
    recordAuditEvent("admin", "STORE_STATUS", storefrontEnabled ? "Storefront LIVE" : "Storefront PAUSED");
    const persisted = await persistAppSettingsToSupabase();
    res.json({ status: "success", persisted, storefrontEnabled });
  });

  app.post("/api/admin/products/visibility", requireAdmin, async (req: Request, res: Response) => {
    const pid = Number(req.body?.productId ?? req.body?.pid);
    const hidden = Boolean(req.body?.hidden);
    if (!Number.isInteger(pid) || pid <= 0) {
      res.status(400).json({ status: "error", message: "Invalid product ID." });
      return;
    }
    if (hidden) {
      hiddenProductIds.add(pid);
      restoredProductIds.delete(pid);
    } else {
      hiddenProductIds.delete(pid);
      restoredProductIds.add(pid);
    }
    recordAuditEvent("admin", "PRODUCT_VISIBILITY", `PID ${pid} → ${hidden ? "HIDDEN" : "VISIBLE"}`);
    const persisted = await persistAppSettingsToSupabase();
    res.json({ status: "success", persisted, pid, hidden });
  });

  // =========================================================================
  // Wallet Top-Up ("Buy Dollars": ₹100 = $4.00 USDT via FamGateway)
  // =========================================================================
  app.get("/api/wallet/topups", requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    const user = req.sessionUser!;
    const rows = await listUserTopups(user.email);
    res.json({
      status: "success",
      configured: Boolean(getFamGatewayApiKey() && createSupabaseAdminClient()),
      rateInrPerUsd: TOPUP_INR_PER_USD,
      topups: rows.map(toTopupView),
    });
  });

  app.post("/api/wallet/topup/create", requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    const user = req.sessionUser!;
    const apiKey = getFamGatewayApiKey();
    if (!apiKey) {
      res.status(503).json({
        status: "error",
        message: "Automated UPI payments are temporarily unavailable. Please try again later.",
      });
      return;
    }
    if (!createSupabaseAdminClient()) {
      res.status(503).json({
        status: "error",
        message: "SUPABASE_SERVICE_ROLE_KEY is required on the server for automated wallet credits.",
      });
      return;
    }

    const amountInr = roundUsdt(Number(req.body?.amountInr));
    if (!Number.isFinite(amountInr) || amountInr < TOPUP_MIN_INR || amountInr > TOPUP_MAX_INR) {
      res.status(400).json({
        status: "error",
        message: `Enter an amount between ₹${TOPUP_MIN_INR} and ₹${TOPUP_MAX_INR}.`,
      });
      return;
    }

    const creditUsd = roundUsdt(amountInr / TOPUP_INR_PER_USD);
    const baseUrl = getFamGatewayBaseUrl();

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    let fgBody: Record<string, unknown> | null = null;
    try {
      const fgRes = await fetch(`${baseUrl}/api/create-order`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Api-Key": apiKey,
          Authorization: `Bearer ${apiKey}`,
          Accept: "application/json",
        },
        body: JSON.stringify({
          amount: amountInr,
          customer_name: user.username,
          customer_email: user.email,
          note: `REZZEX USDT Top-up ($${creditUsd.toFixed(2)})`,
        }),
        signal: controller.signal,
      });
      fgBody = (await fgRes.json().catch(() => null)) as Record<string, unknown> | null;
      if (!fgRes.ok || !fgBody) {
        const msg =
          (fgBody && typeof fgBody.message === "string" && fgBody.message) ||
          (fgBody && typeof fgBody.error === "string" && fgBody.error) ||
          `Payment order creation failed (HTTP ${fgRes.status}).`;
        res.status(502).json({ status: "error", message: msg });
        return;
      }
    } catch {
      res.status(502).json({ status: "error", message: "Could not reach payment service to create order." });
      return;
    } finally {
      clearTimeout(timer);
    }

    const dataObj =
      fgBody.data && typeof fgBody.data === "object"
        ? (fgBody.data as Record<string, unknown>)
        : fgBody;
    const orderId = String(dataObj.order_id ?? dataObj.orderId ?? dataObj.id ?? "").trim();
    if (!orderId) {
      res.status(502).json({
        status: "error",
        message: "Payment service did not return a valid order ID. Please try again.",
      });
      return;
    }

    const payableNum = Number(dataObj.payable_amount ?? dataObj.amount ?? amountInr);
    const payableAmount =
      Number.isFinite(payableNum) && payableNum > 0 ? roundUsdt(payableNum) : amountInr;
    const record: WalletTopupRecord = {
      order_id: orderId,
      user_email: user.email.toLowerCase(),
      username: user.username,
      amount_inr: amountInr,
      payable_amount: payableAmount,
      credit_usd: creditUsd,
      status: "pending",
      utr: null,
      upi_id: typeof dataObj.upi_id === "string" ? dataObj.upi_id.trim() : null,
      qr_url: sanitizeSafeUrl(dataObj.qr_url, false),
      upi_intent: sanitizeSafeUrl(dataObj.upi_intent, true),
      checkout_url: sanitizeSafeUrl(dataObj.checkout_url, false),
      credited_at: null,
      created_at: new Date().toISOString(),
    };

    const saved = await saveTopupRecord(record);
    if (!saved) {
      res.status(502).json({
        status: "error",
        message: "Could not save top-up order in Supabase. Run the updated SQL from Admin Panel (wallet_topups table).",
      });
      return;
    }

    res.json({ status: "success", order: toTopupView(record) });
  });

  app.post("/api/wallet/topup/verify", requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    const user = req.sessionUser!;
    const orderId = typeof req.body?.orderId === "string" ? req.body.orderId.trim() : "";
    if (!orderId || !/^[a-zA-Z0-9._-]{3,100}$/.test(orderId)) {
      res.status(400).json({ status: "error", message: "Invalid order ID." });
      return;
    }

    const record = await loadTopupRecord(orderId);
    if (!record) {
      res.status(404).json({ status: "error", message: "Top-up order not found." });
      return;
    }
    if (user.role !== "admin" && record.user_email.toLowerCase() !== user.email.toLowerCase()) {
      res.status(403).json({ status: "error", message: "Forbidden." });
      return;
    }

    if (record.status === "credited") {
      const creditCheck = await creditTopupOrderIfPending(record, record.utr, "VERIFY");
      res.json({
        status: "success",
        paymentStatus: "credited",
        creditedUsd: record.credit_usd,
        utr: record.utr,
        balance: creditCheck.balance,
      });
      return;
    }

    const verify = await callFamGatewayVerify(orderId);
    if (!verify.ok) {
      res.status(502).json({ status: "error", message: verify.message ?? "Verification failed." });
      return;
    }

    if (verify.failed) {
      const adminClient = createSupabaseAdminClient();
      if (adminClient) {
        await adminClient.from("wallet_topups").update({ status: "failed" }).eq("order_id", orderId).eq("status", "pending");
      }
      walletTopupsFallback.set(orderId, { ...record, status: "failed" });
      res.json({
        status: "success",
        paymentStatus: "failed",
        message: verify.message ?? "Payment failed or expired.",
      });
      return;
    }

    if (!verify.paid) {
      res.json({
        status: "success",
        paymentStatus: "pending",
        message: "Payment not confirmed yet. Complete the UPI payment and try again.",
      });
      return;
    }

    // Ensure paid amount matches expected payable INR (within ₹1 tolerance for unique paise adjustment)
    if (verify.paidAmount !== null && verify.paidAmount + 1 < record.payable_amount) {
      res.status(400).json({
        status: "error",
        message: `Paid amount (₹${verify.paidAmount.toFixed(2)}) is below required ₹${record.payable_amount.toFixed(2)}.`,
      });
      return;
    }

    const creditRes = await creditTopupOrderIfPending(record, verify.utr, "VERIFY");
    if (creditRes.error) {
      res.status(502).json({ status: "error", message: creditRes.error });
      return;
    }

    res.json({
      status: "success",
      paymentStatus: "credited",
      creditedUsd: record.credit_usd,
      utr: verify.utr,
      balance: creditRes.balance,
    });
  });

  // FamGateway Real-Time Webhook (HMAC-SHA256 verified with FAMGATEWAY_API_KEY)
  app.post("/api/webhooks/famgateway", async (req: Request, res: Response) => {
    const apiKey = getFamGatewayApiKey();
    if (!apiKey) {
      res.status(503).json({ status: "error", message: "Webhook secret not configured." });
      return;
    }

    const providedSig = String(req.headers["x-famgateway-signature"] ?? "").trim();
    const rawBody = (req as Request & { rawBody?: Buffer }).rawBody;
    if (!providedSig || !rawBody) {
      res.status(401).json({ status: "error", message: "Missing webhook signature." });
      return;
    }

    const expectedSig = crypto.createHmac("sha256", apiKey).update(rawBody).digest("hex");
    const providedBuf = Buffer.from(providedSig, "utf8");
    const expectedBuf = Buffer.from(expectedSig, "utf8");
    if (providedBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(providedBuf, expectedBuf)) {
      res.status(401).json({ status: "error", message: "Invalid webhook signature." });
      return;
    }

    const payload = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
    const dataObj =
      payload.data && typeof payload.data === "object"
        ? (payload.data as Record<string, unknown>)
        : payload;
    const orderId = String(dataObj.order_id ?? dataObj.orderId ?? "").trim();
    const rawStatus = String(
      dataObj.payment_status ?? dataObj.order_status ?? dataObj.status ?? payload.status ?? "",
    ).toLowerCase();
    const isPaid =
      dataObj.paid === true ||
      ["success", "paid", "completed", "verified", "captured", "settled"].includes(rawStatus);

    if (!orderId || !isPaid) {
      res.json({ status: "ignored" });
      return;
    }

    const record = await loadTopupRecord(orderId);
    if (!record) {
      res.json({ status: "unknown_order" });
      return;
    }

    const whAmt = Number(dataObj.payable_amount ?? dataObj.paid_amount ?? dataObj.amount);
    if (Number.isFinite(whAmt) && whAmt > 0 && whAmt + 1 < record.payable_amount) {
      res.status(400).json({ status: "error", message: "Webhook paid amount mismatch." });
      return;
    }

    const utrRaw = dataObj.utr ?? dataObj.bank_ref ?? dataObj.txn_id;
    const utr = typeof utrRaw === "string" && utrRaw.trim() ? utrRaw.trim().slice(0, 64) : null;
    const creditRes = await creditTopupOrderIfPending(record, utr, "WEBHOOK");
    if (creditRes.error) {
      res.status(502).json({ status: "error", message: creditRes.error });
      return;
    }
    res.json({ status: "success", credited: creditRes.creditedNow, alreadyCredited: creditRes.alreadyCredited });
  });

  return app;
}
