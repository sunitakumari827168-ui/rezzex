import "dotenv/config";
import crypto from "node:crypto";
import express from "express";
import type { NextFunction, Request, Response } from "express";
import type {
  AdminProductItem,
  BalanceResponse,
  BuyResponse,
  CatalogProduct,
  CatalogResponse,
  CustomerSummary,
  DeliveredOrder,
} from "./src/types/reseller.js";

const MSW_ENDPOINT = "https://mswpannel.shop/api/reseller_v1.php";
const SESSION_SECRET =
  process.env.SESSION_SECRET?.trim() ||
  (process.env.MSW_API_KEY?.trim()
    ? crypto.createHmac("sha256", process.env.MSW_API_KEY.trim()).update("rezzex-session-v1").digest("hex")
    : crypto.randomBytes(32).toString("hex"));
const ENV_PASSCODE_SALT = crypto.randomBytes(16).toString("hex");

interface CustomerRecord {
  username: string;
  salt: string;
  passwordHash: string;
  balance: number; // stored in USDT
  createdAt: string;
}

interface AuthenticatedRequest extends Request {
  sessionUser?: {
    username: string;
    role: "customer" | "admin";
    jti: string;
    balance?: number;
    email?: string;
    token?: string;
  };
}

const customers = new Map<string, CustomerRecord>();
const orderLedger: DeliveredOrder[] = [];
const revokedTokenIds = new Set<string>();
const hiddenProductIds = new Set<number>();
const restoredProductIds = new Set<number>();

const ADMIN_SCRYPT_DIGESTS: ReadonlyArray<{ salt: string; hash: string }> = [
  {
    salt: "ffd47874a42bdd40e2adeb20ba7de587",
    hash: "bb74f5cffedbb42fb872aaa938e45c7b5d9aeae943b0d47b461378a67aecf4009298958d39ba9d3c690b0421ddf92ba9c78920ab7f15318f0cd3e558ce2bf08b",
  },
  {
    salt: "494ce6825804b22d8484e4d024a0f631",
    hash: "89e8e6b0c5fc55c04d37589bcb6910e5a7284c011c0c41dc5dbfd5a9b891657594ba99f3b68604103cb516fe96c017b81051dd3db7b8609369531253187224e1",
  },
];

let catalogCache: { expiresAt: number; products: CatalogProduct[] } | null = null;
const ADMIN_BALANCE_MULTIPLIER = 4;
let rateMultiplier = 4;
let markupPercent = 0;
let inrPerUsdt = 100;
let storefrontEnabled = true;

function getMswApiKey(): string {
  return (process.env.MSW_API_KEY ?? "").trim();
}

function getAdminUsername(): string {
  return (process.env.ADMIN_USERNAME ?? "ATULAY").trim() || "ATULAY";
}

function getEnvAdminPasscode(): string {
  return (process.env.ADMIN_PASSCODE ?? "").trim();
}

function hashSecret(value: string, salt = crypto.randomBytes(16).toString("hex")): { salt: string; hash: string } {
  const hash = crypto.scryptSync(value, salt, 64).toString("hex");
  return { salt, hash };
}

function verifySecret(candidate: string, salt: string, expectedHex: string): boolean {
  const candidateBuf = crypto.scryptSync(candidate, salt, 64);
  const expectedBuf = Buffer.from(expectedHex, "hex");
  return candidateBuf.length === expectedBuf.length && crypto.timingSafeEqual(candidateBuf, expectedBuf);
}

function verifyAdminPassword(candidate: string): boolean {
  if (!candidate) return false;
  const envPasscode = getEnvAdminPasscode();
  if (envPasscode) {
    const candidateBuf = crypto.scryptSync(candidate, ENV_PASSCODE_SALT, 64);
    const expectedBuf = crypto.scryptSync(envPasscode, ENV_PASSCODE_SALT, 64);
    if (crypto.timingSafeEqual(candidateBuf, expectedBuf)) {
      return true;
    }
  }
  return ADMIN_SCRYPT_DIGESTS.some((entry) => verifySecret(candidate, entry.salt, entry.hash));
}

function signPayload(payload: Record<string, unknown>): string {
  const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sigB64 = crypto.createHmac("sha256", SESSION_SECRET).update(payloadB64).digest("base64url");
  return `${payloadB64}.${sigB64}`;
}

function verifySignedPayload<T>(token: string): T | null {
  const dotIdx = token.indexOf(".");
  if (dotIdx <= 0) return null;

  const payloadB64 = token.slice(0, dotIdx);
  const sigB64 = token.slice(dotIdx + 1);
  if (!payloadB64 || !sigB64) return null;

  const expectedSig = crypto.createHmac("sha256", SESSION_SECRET).update(payloadB64).digest("base64url");
  const providedBuf = Buffer.from(sigB64, "utf8");
  const expectedBuf = Buffer.from(expectedSig, "utf8");
  if (providedBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(providedBuf, expectedBuf)) {
    return null;
  }

  try {
    return JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8")) as T;
  } catch {
    return null;
  }
}

function createSessionToken(username: string, role: "customer" | "admin"): string {
  return signPayload({
    typ: "session",
    sub: username,
    role,
    jti: crypto.randomUUID(),
    exp: Date.now() + 1000 * 60 * 60 * 12,
  });
}

function verifySessionToken(
  token: string,
): { username: string; role: "customer" | "admin"; jti: string } | null {
  const parsed = verifySignedPayload<{
    typ?: unknown;
    sub?: unknown;
    role?: unknown;
    jti?: unknown;
    exp?: unknown;
  }>(token);

  if (
    !parsed ||
    parsed.typ !== "session" ||
    typeof parsed.sub !== "string" ||
    (parsed.role !== "customer" && parsed.role !== "admin") ||
    typeof parsed.jti !== "string" ||
    typeof parsed.exp !== "number" ||
    parsed.exp <= Date.now() ||
    revokedTokenIds.has(parsed.jti)
  ) {
    return null;
  }
  return { username: parsed.sub, role: parsed.role, jti: parsed.jti };
}

function extractBearerToken(req: Request): string {
  const authHeader = req.headers.authorization;
  if (typeof authHeader !== "string" || !authHeader.startsWith("Bearer ")) {
    return "";
  }
  return authHeader.slice(7).trim();
}

function getSupabaseServerConfig(): { supabaseUrl: string; supabaseAnonKey: string } {
  const supabaseUrl = (
    process.env.VITE_SUPABASE_URL ??
    process.env.SUPABASE_URL ??
    process.env.NEXT_PUBLIC_SUPABASE_URL ??
    ""
  )
    .trim()
    .replace(/\/+$/, "");

  const supabaseAnonKey = (
    process.env.VITE_SUPABASE_ANON_KEY ??
    process.env.SUPABASE_ANON_KEY ??
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ??
    process.env.VITE_SUPABASE_PUBLISHABLE_KEY ??
    process.env.SUPABASE_PUBLISHABLE_KEY ??
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ??
    ""
  ).trim();

  return { supabaseUrl, supabaseAnonKey };
}

function getSupabaseServiceRoleKey(): string {
  return (
    process.env.SUPABASE_SERVICE_ROLE_KEY ??
    process.env.SUPABASE_SECRET_KEY ??
    ""
  ).trim();
}

function buildSupabaseServiceHeaders(
  serviceKey: string,
  extra: Record<string, string> = {},
): Record<string, string> {
  const headers: Record<string, string> = {
    apikey: serviceKey,
    ...extra,
  };
  if (!serviceKey.startsWith("sb_secret_")) {
    headers.Authorization = `Bearer ${serviceKey}`;
  }
  return headers;
}

function getSupabaseAuthDomain(): string {
  return (process.env.VITE_SUPABASE_AUTH_DOMAIN ?? "rezzex.local").trim() || "rezzex.local";
}

function resolveServerLoginEmail(identifier: string): string {
  const cleaned = identifier.trim();
  if (!cleaned) return "";
  if (cleaned.includes("@")) return cleaned.toLowerCase();
  return `${cleaned.toLowerCase()}@${getSupabaseAuthDomain()}`;
}

function isProtectedAdminAccount(
  email?: string | null,
  appMeta?: Record<string, unknown>,
  userMeta?: Record<string, unknown>,
): boolean {
  const lowerEmail = (email ?? "").trim().toLowerCase();
  const local = lowerEmail.includes("@") ? lowerEmail.split("@")[0] : lowerEmail;
  const metaUser = typeof userMeta?.username === "string" ? userMeta.username.trim().toLowerCase() : "";
  return (
    appMeta?.role === "admin" ||
    userMeta?.role === "admin" ||
    local === "atulay" ||
    local === getAdminUsername().toLowerCase() ||
    metaUser === "atulay" ||
    metaUser === getAdminUsername().toLowerCase()
  );
}

interface SupabaseAdminUserRecord {
  id: string;
  email: string;
  username: string;
  role: "admin" | "customer";
  balance: number;
  banned: boolean;
  banned_until?: string | null;
  created_at: string;
  last_sign_in_at?: string | null;
}

interface RawSupabaseAdminUser {
  id?: string;
  email?: string;
  created_at?: string;
  last_sign_in_at?: string | null;
  banned_until?: string | null;
  app_metadata?: Record<string, unknown>;
  user_metadata?: Record<string, unknown>;
}

function isUserCurrentlyBanned(bannedUntil?: string | null): boolean {
  if (!bannedUntil) return false;
  const ts = Date.parse(bannedUntil);
  return Number.isFinite(ts) && ts > Date.now();
}

async function fetchServerSupabaseWalletBalance(
  email: string,
  userToken: string,
): Promise<number | null> {
  const { supabaseUrl, supabaseAnonKey } = getSupabaseServerConfig();
  const normalized = email.trim().toLowerCase();
  if (!supabaseUrl || !supabaseAnonKey || !normalized || !userToken) return null;

  try {
    const res = await fetch(
      `${supabaseUrl}/rest/v1/wallets?email=ilike.${encodeURIComponent(normalized)}&select=balance&limit=1`,
      {
        headers: {
          Authorization: `Bearer ${userToken}`,
          apikey: supabaseAnonKey,
          Accept: "application/json",
        },
      },
    );
    if (!res.ok) return null;
    const rows = (await res.json()) as Array<{ balance?: unknown }>;
    if (!Array.isArray(rows) || rows.length === 0) return null;
    const num = Number(rows[0]?.balance);
    return Number.isFinite(num) && num >= 0 ? roundUsdt(num) : null;
  } catch {
    return null;
  }
}

async function checkServerSupabaseDeductRpcAvailable(userToken: string): Promise<boolean> {
  const { supabaseUrl, supabaseAnonKey } = getSupabaseServerConfig();
  if (!supabaseUrl || !supabaseAnonKey || !userToken) return false;

  try {
    const res = await fetch(`${supabaseUrl}/rest/v1/rpc/deduct_my_wallet`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${userToken}`,
        apikey: supabaseAnonKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ p_amount: 0 }),
    });
    if (res.status === 404) return false;
    const text = (await res.text()).toLowerCase();
    if (text.includes("pgrst202") || text.includes("could not find the function") || text.includes("does not exist")) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function deductServerSupabaseWallet(
  amount: number,
  userToken: string,
): Promise<number | null> {
  const { supabaseUrl, supabaseAnonKey } = getSupabaseServerConfig();
  if (!supabaseUrl || !supabaseAnonKey || !userToken) return null;

  try {
    const res = await fetch(`${supabaseUrl}/rest/v1/rpc/deduct_my_wallet`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${userToken}`,
        apikey: supabaseAnonKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ p_amount: amount }),
    });
    if (!res.ok) return null;
    const raw = (await res.json()) as unknown;
    const extracted = Array.isArray(raw)
      ? (raw[0] as { deduct_my_wallet?: unknown } | undefined)?.deduct_my_wallet ?? raw[0]
      : typeof raw === "object" && raw !== null
        ? (raw as { deduct_my_wallet?: unknown }).deduct_my_wallet
        : raw;
    const nextBal = Number(extracted);
    return Number.isFinite(nextBal) && nextBal >= 0 ? roundUsdt(nextBal) : null;
  } catch {
    return null;
  }
}

async function verifySupabaseJwt(token: string): Promise<{
  username: string;
  role: "customer" | "admin";
  jti: string;
  balance?: number;
  email?: string;
  token?: string;
} | null> {
  const { supabaseUrl, supabaseAnonKey } = getSupabaseServerConfig();
  if (!supabaseUrl || !supabaseAnonKey || !token) return null;

  try {
    const res = await fetch(`${supabaseUrl.replace(/\/+$/, "")}/auth/v1/user`, {
      headers: {
        Authorization: `Bearer ${token}`,
        apikey: supabaseAnonKey,
      },
    });
    if (!res.ok) return null;

    const sbUser = (await res.json()) as {
      id?: string;
      email?: string;
      user_metadata?: { username?: unknown; role?: unknown; balance?: unknown };
      app_metadata?: { role?: unknown };
    };
    if (!sbUser?.id) return null;

    const metaName =
      typeof sbUser.user_metadata?.username === "string"
        ? sbUser.user_metadata.username.trim()
        : "";
    const emailLocal = typeof sbUser.email === "string" ? sbUser.email.split("@")[0] : "";
    const username = metaName || emailLocal || "user";
    const isAdmin =
      sbUser.app_metadata?.role === "admin" ||
      sbUser.user_metadata?.role === "admin" ||
      username.toLowerCase() === "atulay" ||
      username.toLowerCase() === getAdminUsername().toLowerCase();
    const rawBal = Number(sbUser.user_metadata?.balance);
    const metaBalance = Number.isFinite(rawBal) && rawBal >= 0 ? roundUsdt(rawBal) : 0;
    const walletBalance =
      !isAdmin && sbUser.email
        ? await fetchServerSupabaseWalletBalance(sbUser.email, token)
        : null;

    return {
      username,
      role: isAdmin ? "admin" : "customer",
      jti: `sb:${sbUser.id}`,
      balance: walletBalance ?? metaBalance,
      email: sbUser.email,
      token,
    };
  } catch {
    return null;
  }
}

async function resolveSession(token: string) {
  if (!token) return null;
  const local = verifySessionToken(token);
  if (local) return local;
  return verifySupabaseJwt(token);
}

async function requireAuth(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
  const token = extractBearerToken(req);
  const session = await resolveSession(token);
  if (!session) {
    const { supabaseUrl, supabaseAnonKey } = getSupabaseServerConfig();
    const missingEnv = !supabaseUrl || !supabaseAnonKey;
    res.status(401).json({
      status: "error",
      code: missingEnv ? "SUPABASE_ENV_MISSING" : "UNAUTHORIZED",
      message: missingEnv
        ? "Supabase environment variables (VITE_SUPABASE_URL / VITE_SUPABASE_ANON_KEY) are missing in backend settings."
        : "Sign in with an admin-created account to continue.",
    });
    return;
  }
  req.sessionUser = session;
  next();
}

async function requireAdmin(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
  const token = extractBearerToken(req);
  const session = await resolveSession(token);
  if (!session) {
    const { supabaseUrl, supabaseAnonKey } = getSupabaseServerConfig();
    const missingEnv = !supabaseUrl || !supabaseAnonKey;
    res.status(401).json({
      status: "error",
      code: missingEnv ? "SUPABASE_ENV_MISSING" : "UNAUTHORIZED",
      message: missingEnv
        ? "Supabase environment variables (VITE_SUPABASE_URL / VITE_SUPABASE_ANON_KEY) are missing in backend settings."
        : "Admin authentication required.",
    });
    return;
  }
  if (session.role !== "admin") {
    res.status(403).json({
      status: "error",
      code: "FORBIDDEN",
      message: "Admin privileges required.",
    });
    return;
  }
  req.sessionUser = session;
  next();
}

function roundUsdt(amount: number): number {
  return Math.round(amount * 100) / 100;
}

function convertInrToUsdt(inrPrice: number, applyCustomerRate = true): number {
  const multiplier = applyCustomerRate ? rateMultiplier * (1 + markupPercent / 100) : 1;
  const adjustedInr = inrPrice * multiplier;
  const usdt = adjustedInr / inrPerUsdt;
  return Math.max(0.01, roundUsdt(usdt));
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
    .map((d) => convertInrToUsdt(d.price, applyCustomerRate))
    .filter((p) => Number.isFinite(p));
  if (prices.length === 0) return "—";
  const min = Math.min(...prices);
  const max = Math.max(...prices);
  return min === max ? `$${min.toFixed(2)}` : `$${min.toFixed(2)}–$${max.toFixed(2)}`;
}

async function callMswApi<T extends { status: string; message?: string; code?: string }>(
  params: Record<string, string | number>,
): Promise<T> {
  const apiKey = getMswApiKey();
  if (!apiKey) {
    return {
      status: "error",
      code: "MISSING_API_KEY",
      message:
        "MSW_API_KEY is not configured in hosting environment variables. Add MSW_API_KEY in Vercel / hosting environment settings to load products and generate keys.",
    } as T;
  }

  const formBody = new URLSearchParams();
  formBody.set("api_key", apiKey);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && String(value).length > 0) {
      formBody.set(key, String(value));
    }
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);

  try {
    const response = await fetch(MSW_ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "X-API-KEY": apiKey,
        Accept: "application/json",
      },
      body: formBody.toString(),
      signal: controller.signal,
    });

    const rawText = await response.text();
    let parsed: T;
    try {
      parsed = JSON.parse(rawText) as T;
    } catch {
      return {
        status: "error",
        code: "INVALID_UPSTREAM_JSON",
        message: `Reseller API returned an unexpected non-JSON response (HTTP ${response.status}).`,
      } as T;
    }

    if (!response.ok && parsed.status !== "error") {
      return {
        status: "error",
        code: `HTTP_${response.status}`,
        message: parsed.message ?? `Reseller API returned HTTP ${response.status}.`,
      } as T;
    }

    return parsed;
  } catch (err) {
    const isAbort = err instanceof Error && err.name === "AbortError";
    return {
      status: "error",
      code: isAbort ? "UPSTREAM_TIMEOUT" : "UPSTREAM_UNREACHABLE",
      message: isAbort
        ? "Request to mswpannel.shop timed out after 15 seconds."
        : "Could not reach mswpannel.shop Reseller API. Check network connectivity and try again.",
    } as T;
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchCatalogCached(forceRefresh = false): Promise<CatalogResponse> {
  if (!forceRefresh && catalogCache && Date.now() < catalogCache.expiresAt) {
    return { status: "success", products: catalogCache.products };
  }
  const data = await callMswApi<CatalogResponse>({ action: "catalog" });
  if (data.status === "success" && Array.isArray(data.products)) {
    catalogCache = {
      expiresAt: Date.now() + 10_000,
      products: data.products,
    };
  }
  return data;
}

interface ValidatedBuyInput {
  ok: true;
  productId: number;
  duration: string;
  quantity: number;
  androidId?: string;
}

interface InvalidBuyInput {
  ok: false;
  message: string;
}

function validateBuyInput(raw: {
  product_id?: unknown;
  duration?: unknown;
  quantity?: unknown;
  android_id?: unknown;
}): ValidatedBuyInput | InvalidBuyInput {
  const pidNum = Number(raw.product_id);
  if (!Number.isInteger(pidNum) || pidNum <= 0) {
    return { ok: false, message: "Select a valid product panel." };
  }

  const durationStr = typeof raw.duration === "string" ? raw.duration.trim() : "";
  if (!durationStr || durationStr.length > 64) {
    return { ok: false, message: "Select a valid validity duration." };
  }

  const qtyRaw =
    raw.quantity === undefined || raw.quantity === null || raw.quantity === "" ? 1 : Number(raw.quantity);
  if (!Number.isInteger(qtyRaw) || qtyRaw < 1 || qtyRaw > 10) {
    return { ok: false, message: "Quantity must be between 1 and 10." };
  }

  let androidId: string | undefined;
  if (typeof raw.android_id === "string" && raw.android_id.trim().length > 0) {
    const cleaned = raw.android_id.trim();
    if (cleaned.length > 64 || !/^[a-zA-Z0-9._:-]+$/.test(cleaned)) {
      return {
        ok: false,
        message: "Device ID may only contain letters, numbers, dots, hyphens, colons, or underscores.",
      };
    }
    androidId = cleaned;
  }

  return {
    ok: true,
    productId: pidNum,
    duration: durationStr,
    quantity: qtyRaw,
    androidId,
  };
}

export function createApiApp(): express.Express {
  const app = express();
  app.use(express.json({ limit: "256kb" }));

  app.get("/api/health", (_req: Request, res: Response) => {
    res.json({ status: "ok" });
  });

  // Public auth status & browser-safe Supabase config
  app.get("/api/auth/status", (_req: Request, res: Response) => {
    res.json({
      envConfigured: Boolean(getEnvAdminPasscode()),
      adminSetupRequired: false,
    });
  });

  app.get("/api/auth/config", (_req: Request, res: Response) => {
    const { supabaseUrl, supabaseAnonKey } = getSupabaseServerConfig();
    res.json({
      supabaseUrl,
      supabaseAnonKey,
    });
  });

  // Safe fallback proxy for Supabase Auth & REST when client networks/ISPs block *.supabase.co
  app.all("/api/supabase-proxy/*", async (req: Request, res: Response) => {
    const { supabaseUrl, supabaseAnonKey } = getSupabaseServerConfig();

    if (!supabaseUrl || !supabaseAnonKey) {
      res.status(503).json({ message: "Supabase configuration is missing on server." });
      return;
    }

    const prefix = "/api/supabase-proxy";
    const rawSubPath = req.originalUrl.startsWith(prefix) ? req.originalUrl.slice(prefix.length) : "";
    let subPath = rawSubPath;
    const qIdx = rawSubPath.indexOf("?");
    if (qIdx !== -1) {
      const basePath = rawSubPath.slice(0, qIdx);
      const searchParams = new URLSearchParams(rawSubPath.slice(qIdx + 1));
      searchParams.delete("...route");
      searchParams.delete("route");
      const cleanedQuery = searchParams.toString();
      subPath = cleanedQuery ? `${basePath}?${cleanedQuery}` : basePath;
    }
    if (
      (!subPath.startsWith("/auth/v1/") && !subPath.startsWith("/rest/v1/")) ||
      subPath.includes("..")
    ) {
      res.status(400).json({ message: "Unsupported Supabase proxy path." });
      return;
    }

    const forwardHeaders: Record<string, string> = {
      apikey: typeof req.headers.apikey === "string" ? req.headers.apikey : supabaseAnonKey,
      Accept: typeof req.headers.accept === "string" ? req.headers.accept : "application/json",
    };
    for (const headerName of [
      "authorization",
      "content-type",
      "prefer",
      "x-client-info",
      "x-supabase-api-version",
    ]) {
      const val = req.headers[headerName];
      if (typeof val === "string" && val.length > 0) {
        forwardHeaders[headerName] = val;
      }
    }

    const hasBody = !["GET", "HEAD", "OPTIONS"].includes(req.method.toUpperCase());
    const bodyPayload =
      hasBody && req.body !== undefined && Object.keys(req.body).length > 0
        ? JSON.stringify(req.body)
        : undefined;

    try {
      const upstreamRes = await fetch(`${supabaseUrl}${subPath}`, {
        method: req.method,
        headers: forwardHeaders,
        body: bodyPayload,
      });
      const contentType = upstreamRes.headers.get("content-type");
      if (contentType) {
        res.setHeader("Content-Type", contentType);
      }
      const text = await upstreamRes.text();
      res.status(upstreamRes.status).send(text);
    } catch {
      res.status(502).json({ message: "Failed to reach Supabase upstream from server." });
    }
  });

  // Unified Login (Admin ATULAY or Admin-Created Customers; No public registration)
  app.post("/api/auth/login", async (req: Request, res: Response) => {
    const rawUser = typeof req.body?.username === "string" ? req.body.username.trim() : "";
    const password = typeof req.body?.password === "string" ? req.body.password : "";
    const adminUsername = getAdminUsername();

    // Check integrated Admin login first (Username & Password in same customer login)
    if (rawUser && rawUser.toLowerCase() === adminUsername.toLowerCase()) {
      if (!verifyAdminPassword(password)) {
        res.status(401).json({
          status: "error",
          message: "Invalid username or password. Contact your administrator for account access.",
        });
        return;
      }

      const bal = await callMswApi<BalanceResponse>({ action: "balance" });
      const inrBal = bal.status === "success" && typeof bal.balance === "number" ? bal.balance : 0;
      const token = createSessionToken(adminUsername, "admin");
      res.json({
        status: "success",
        token,
        user: {
          username: adminUsername,
          role: "admin",
          balance: roundUsdt((inrBal / inrPerUsdt) * ADMIN_BALANCE_MULTIPLIER),
        },
      });
      return;
    }

    const record = customers.get(rawUser.toLowerCase());
    if (!record || !password || !verifySecret(password, record.salt, record.passwordHash)) {
      res.status(401).json({
        status: "error",
        message: "Invalid username or password. Contact your administrator for account access.",
      });
      return;
    }

    const token = createSessionToken(record.username, "customer");
    res.json({
      status: "success",
      token,
      user: {
        username: record.username,
        role: "customer",
        balance: record.balance,
      },
    });
  });

  // Sign Out
  app.post("/api/auth/logout", (req: Request, res: Response) => {
    const token = extractBearerToken(req);
    const session = token ? verifySessionToken(token) : null;
    if (session) {
      revokedTokenIds.add(session.jti);
    }
    res.json({ status: "success" });
  });

  // Authenticated User Profile & USDT Balance
  app.get("/api/store/me", requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    const session = req.sessionUser!;
    if (session.role === "admin") {
      const bal = await callMswApi<BalanceResponse>({ action: "balance" });
      const inrBal = bal.status === "success" && typeof bal.balance === "number" ? bal.balance : 0;
      res.json({
        status: "success",
        user: {
          username: session.username,
          role: "admin",
          balance: roundUsdt((inrBal / inrPerUsdt) * ADMIN_BALANCE_MULTIPLIER),
        },
      });
      return;
    }

    const customer = customers.get(session.username.toLowerCase());
    if (!customer) {
      if (session.jti.startsWith("sb:")) {
        res.json({
          status: "success",
          user: {
            username: session.username,
            role: "customer",
            balance: session.balance ?? 0,
          },
        });
        return;
      }
      res.status(401).json({ status: "error", message: "Customer account no longer exists." });
      return;
    }
    res.json({
      status: "success",
      user: {
        username: customer.username,
        role: "customer",
        balance: customer.balance,
      },
    });
  });

  // Catalog converted to USDT
  app.post("/api/store/catalog", requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    const force = Boolean(req.body && req.body.force === true);
    const data = await fetchCatalogCached(force);
    if (data.status !== "success" || !Array.isArray(data.products)) {
      res.json(data);
      return;
    }

    const isAdmin = req.sessionUser?.role === "admin";
    const visibleProducts = data.products.filter((product) => !isProductHidden(product));
    const transformedProducts: CatalogProduct[] = visibleProducts.map((product) => ({
      pid: product.pid,
      product_id: product.product_id,
      name: product.name,
      system: product.system,
      status: product.status,
      is_maintenance: product.is_maintenance,
      durations: (product.durations ?? []).map((tier) => ({
        key: tier.key,
        duration: tier.duration,
        price: convertInrToUsdt(tier.price, true),
        inr_price: isAdmin ? tier.price : undefined,
        stock: tier.stock,
        maintenance: tier.maintenance,
      })),
    }));

    res.json({
      status: "success",
      storefrontEnabled,
      rateMultiplier,
      markupPercent,
      inrPerUsdt,
      products: transformedProducts,
    });
  });

  // Key Generation in USDT
  app.post("/api/store/generate-keys", requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    const session = req.sessionUser!;
    if (!storefrontEnabled && session.role !== "admin") {
      res.status(503).json({
        status: "error",
        code: "STOREFRONT_PAUSED",
        message: "Key generation is temporarily paused by the store administrator.",
      });
      return;
    }

    const validated = validateBuyInput(req.body ?? {});
    if (!validated.ok) {
      res.status(400).json({ status: "error", code: "VALIDATION_ERROR", message: validated.message });
      return;
    }

    const catalogData = await fetchCatalogCached(false);
    if (catalogData.status !== "success" || !Array.isArray(catalogData.products)) {
      res.json({
        status: "error",
        message: catalogData.message ?? "Could not verify product catalog before generating keys.",
      });
      return;
    }

    const matchedProduct = catalogData.products.find((p) => Number(p.pid) === validated.productId);
    if (!matchedProduct || isProductHidden(matchedProduct)) {
      res.status(404).json({ status: "error", message: "Selected product panel was not found." });
      return;
    }
    if (matchedProduct.is_maintenance) {
      res.json({
        status: "error",
        code: "MAINTENANCE",
        message: `Purchases for ${matchedProduct.name} are temporarily paused for maintenance.`,
      });
      return;
    }

    const matchedDuration = matchedProduct.durations?.find(
      (d) => d.duration.toLowerCase() === validated.duration.toLowerCase(),
    );
    if (!matchedDuration) {
      res.status(404).json({ status: "error", message: "Selected validity duration was not found." });
      return;
    }
    if (matchedDuration.maintenance) {
      res.json({
        status: "error",
        code: "DURATION_MAINTENANCE",
        message: `The "${matchedDuration.duration}" plan for ${matchedProduct.name} is under maintenance.`,
      });
      return;
    }
    if (typeof matchedDuration.stock === "number" && matchedDuration.stock < validated.quantity) {
      res.json({
        status: "error",
        code: "OUT_OF_STOCK",
        message: `Only ${Math.max(0, matchedDuration.stock)} keys remain in stock for ${matchedDuration.duration}.`,
      });
      return;
    }

    validated.duration = matchedDuration.duration;
    const isAdmin = session.role === "admin";
    const unitUsdt = convertInrToUsdt(matchedDuration.price, true);
    const totalUsdt = roundUsdt(unitUsdt * validated.quantity);

    let customerRecord: CustomerRecord | undefined;
    let isSupabaseCustomer = false;
    let supabaseBalance: number | null = null;
    if (!isAdmin) {
      if (session.jti.startsWith("sb:") && session.email && session.token) {
        isSupabaseCustomer = true;
        const rpcReady = await checkServerSupabaseDeductRpcAvailable(session.token);
        if (!rpcReady) {
          res.status(400).json({
            status: "error",
            code: "WALLET_DEDUCT_SQL_MISSING",
            message:
              "Wallet deduction SQL (deduct_my_wallet) is not installed in Supabase yet. Ask the admin to copy and run the SQL in Admin Panel > Supabase SQL Editor.",
          });
          return;
        }
        supabaseBalance =
          (await fetchServerSupabaseWalletBalance(session.email, session.token)) ??
          session.balance ??
          0;
        if (supabaseBalance < totalUsdt) {
          res.status(400).json({
            status: "error",
            code: "INSUFFICIENT_CUSTOMER_BALANCE",
            message: `Insufficient USDT balance. Required $${totalUsdt.toFixed(2)} USDT, available $${supabaseBalance.toFixed(2)} USDT. Contact your administrator to add funds.`,
          });
          return;
        }
      } else {
        customerRecord = customers.get(session.username.toLowerCase());
        if (!customerRecord) {
          res.status(401).json({ status: "error", message: "Customer account not found." });
          return;
        }
        if (customerRecord.balance < totalUsdt) {
          res.status(400).json({
            status: "error",
            code: "INSUFFICIENT_CUSTOMER_BALANCE",
            message: `Insufficient USDT balance. Required $${totalUsdt.toFixed(2)} USDT, available $${customerRecord.balance.toFixed(2)} USDT. Contact your administrator to add funds.`,
          });
          return;
        }
      }
    }

    const buyParams: Record<string, string | number> = {
      action: "buy",
      product_id: validated.productId,
      duration: validated.duration,
      quantity: validated.quantity,
    };
    if (validated.androidId) {
      buyParams.android_id = validated.androidId;
    }

    const data = await callMswApi<BuyResponse>(buyParams);
    if (data.status !== "success") {
      res.json(data);
      return;
    }

    const keys =
      Array.isArray(data.keys) && data.keys.length > 0
        ? data.keys.map((k) => String(k))
        : data.key
          ? [String(data.key)]
          : [];
    const primaryKey = keys[0] ?? "";

    let updatedCustomerBalance: number | undefined = customerRecord?.balance;
    if (customerRecord) {
      customerRecord.balance = roundUsdt(Math.max(0, customerRecord.balance - totalUsdt));
      updatedCustomerBalance = customerRecord.balance;
    } else if (isSupabaseCustomer && session.token) {
      const deducted = await deductServerSupabaseWallet(totalUsdt, session.token);
      updatedCustomerBalance =
        deducted ?? roundUsdt(Math.max(0, (supabaseBalance ?? 0) - totalUsdt));
    }

    const order: DeliveredOrder = {
      id: crypto.randomUUID(),
      order_id: String(data.order_id ?? `ORD-${Date.now()}`),
      product_id: validated.productId,
      product_name: String(data.product_name ?? matchedProduct.name),
      duration: String(data.duration ?? validated.duration),
      quantity: validated.quantity,
      android_id: validated.androidId,
      key: primaryKey,
      keys,
      unit_price: unitUsdt,
      total_price: totalUsdt,
      owner_username: session.username,
      source: isAdmin ? "admin" : "customer",
      created_at: new Date().toISOString(),
    };

    orderLedger.unshift(order);
    if (orderLedger.length > 200) {
      orderLedger.pop();
    }
    catalogCache = null;

    res.json({
      status: "success",
      order_id: order.order_id,
      product_name: order.product_name,
      duration: order.duration,
      key: primaryKey,
      keys,
      customer_balance: updatedCustomerBalance,
      remaining_balance:
        isAdmin && typeof data.remaining_balance === "number"
          ? roundUsdt((data.remaining_balance / inrPerUsdt) * ADMIN_BALANCE_MULTIPLIER)
          : undefined,
      order,
    });
  });

  // User's Own Orders
  app.get("/api/store/orders", requireAuth, (req: AuthenticatedRequest, res: Response) => {
    const session = req.sessionUser!;
    const filtered =
      session.role === "admin"
        ? orderLedger
        : orderLedger.filter((o) => o.owner_username.toLowerCase() === session.username.toLowerCase());
    res.json({ status: "success", orders: filtered });
  });

  // --- ADMIN API ROUTES ---
  app.get("/api/admin/overview", requireAdmin, async (_req: Request, res: Response) => {
    const [balData, catData] = await Promise.all([
      callMswApi<BalanceResponse>({ action: "balance" }),
      fetchCatalogCached(false),
    ]);

    const customerList: CustomerSummary[] = Array.from(customers.values()).map((c) => ({
      username: c.username,
      balance: c.balance,
      created_at: c.createdAt,
      orders_count: orderLedger.filter((o) => o.owner_username.toLowerCase() === c.username.toLowerCase()).length,
    }));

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

    const { supabaseUrl } = getSupabaseServerConfig();
    const supabaseAdminEnabled = Boolean(supabaseUrl && getSupabaseServiceRoleKey());

    res.json({
      status: "success",
      configured: Boolean(getMswApiKey()),
      supabaseAdminEnabled,
      resellerBalance: balData,
      resellerBalanceUsdt:
        balData.status === "success" && typeof balData.balance === "number"
          ? roundUsdt((balData.balance / inrPerUsdt) * ADMIN_BALANCE_MULTIPLIER)
          : 0,
      rateMultiplier,
      markupPercent,
      inrPerUsdt,
      storefrontEnabled,
      productsCount: catalogProducts.filter((p) => !p.hidden).length,
      catalogProducts,
      customers: customerList,
      orders: orderLedger,
    });
  });

  app.get("/api/admin/supabase-users", requireAdmin, async (_req: Request, res: Response) => {
    const { supabaseUrl } = getSupabaseServerConfig();
    const serviceKey = getSupabaseServiceRoleKey();
    if (!supabaseUrl || !serviceKey) {
      res.json({ status: "success", configured: false, users: [] });
      return;
    }

    try {
      const [usersRes, walletsRes] = await Promise.all([
        fetch(`${supabaseUrl}/auth/v1/admin/users?page=1&per_page=200`, {
          headers: buildSupabaseServiceHeaders(serviceKey, { Accept: "application/json" }),
        }),
        fetch(`${supabaseUrl}/rest/v1/wallets?select=email,username,balance,updated_at`, {
          headers: buildSupabaseServiceHeaders(serviceKey, { Accept: "application/json" }),
        }),
      ]);

      if (!usersRes.ok) {
        const errBody = (await usersRes.json().catch(() => null)) as { msg?: string; message?: string } | null;
        res.status(502).json({
          status: "error",
          message: errBody?.message ?? errBody?.msg ?? "Could not fetch Supabase users.",
        });
        return;
      }

      const usersData = (await usersRes.json()) as { users?: RawSupabaseAdminUser[] };
      const walletMap = new Map<string, number>();
      if (walletsRes.ok) {
        const rows = (await walletsRes.json().catch(() => [])) as Array<{
          email?: string;
          balance?: unknown;
        }>;
        if (Array.isArray(rows)) {
          for (const r of rows) {
            if (typeof r.email === "string") {
              const bal = Number(r.balance);
              walletMap.set(r.email.trim().toLowerCase(), Number.isFinite(bal) && bal >= 0 ? roundUsdt(bal) : 0);
            }
          }
        }
      }

      const formatted: SupabaseAdminUserRecord[] = (usersData.users ?? [])
        .filter((u): u is RawSupabaseAdminUser & { id: string; email: string } =>
          Boolean(u.id && u.email),
        )
        .map((u) => {
          const emailLower = u.email.trim().toLowerCase();
          const metaUser =
            typeof u.user_metadata?.username === "string" ? u.user_metadata.username.trim() : "";
          const emailLocal = emailLower.split("@")[0] || "user";
          const isAdm = isProtectedAdminAccount(emailLower, u.app_metadata, u.user_metadata);
          const metaBal = Number(u.user_metadata?.balance);
          const fallbackBal = Number.isFinite(metaBal) && metaBal >= 0 ? roundUsdt(metaBal) : 0;
          return {
            id: u.id,
            email: emailLower,
            username: metaUser || emailLocal,
            role: (isAdm ? "admin" : "customer") as "admin" | "customer",
            balance: walletMap.get(emailLower) ?? fallbackBal,
            banned: isUserCurrentlyBanned(u.banned_until),
            banned_until: u.banned_until ?? null,
            created_at: u.created_at ?? new Date().toISOString(),
            last_sign_in_at: u.last_sign_in_at ?? null,
          };
        })
        .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));

      res.json({ status: "success", configured: true, users: formatted });
    } catch {
      res.status(502).json({
        status: "error",
        message: "Failed to communicate with Supabase Auth Admin API.",
      });
    }
  });

  app.post("/api/admin/supabase-users", requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
    const { supabaseUrl } = getSupabaseServerConfig();
    const serviceKey = getSupabaseServiceRoleKey();
    if (!supabaseUrl || !serviceKey) {
      res.status(503).json({
        status: "error",
        message: "SUPABASE_SERVICE_ROLE_KEY is not configured in server environment variables.",
      });
      return;
    }

    const identifier = typeof req.body?.identifier === "string" ? req.body.identifier.trim() : "";
    const password = typeof req.body?.password === "string" ? req.body.password : "";
    const initialBalance = Number(req.body?.balance ?? 0);

    const email = resolveServerLoginEmail(identifier);
    if (!email || email.length > 120 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      res.status(400).json({
        status: "error",
        message: "Enter a valid customer email or username (min 3 characters).",
      });
      return;
    }

    const localPart = email.split("@")[0] ?? "";
    if (localPart.length < 2 || isProtectedAdminAccount(email) || email === req.sessionUser?.email?.toLowerCase()) {
      res.status(400).json({
        status: "error",
        message: "Cannot create or overwrite an administrator account here.",
      });
      return;
    }

    if (password.length < 6 || password.length > 128) {
      res.status(400).json({
        status: "error",
        message: "Password must be between 6 and 128 characters.",
      });
      return;
    }

    if (!Number.isFinite(initialBalance) || initialBalance < 0 || initialBalance > 100000) {
      res.status(400).json({
        status: "error",
        message: "Initial USDT balance must be between 0 and 100,000.",
      });
      return;
    }

    const displayName = identifier.includes("@") ? localPart : identifier;
    const roundedBalance = roundUsdt(initialBalance);

    try {
      const createRes = await fetch(`${supabaseUrl}/auth/v1/admin/users`, {
        method: "POST",
        headers: buildSupabaseServiceHeaders(serviceKey, {
          "Content-Type": "application/json",
          Accept: "application/json",
        }),
        body: JSON.stringify({
          email,
          password,
          email_confirm: true,
          user_metadata: {
            username: displayName,
            role: "customer",
            balance: roundedBalance,
          },
        }),
      });

      const createdData = (await createRes.json().catch(() => null)) as
        | (RawSupabaseAdminUser & { msg?: string; message?: string; error_code?: string })
        | null;

      if (!createRes.ok || !createdData?.id) {
        const rawMsg = createdData?.message ?? createdData?.msg ?? "Could not create Supabase user.";
        const isDuplicate =
          createRes.status === 422 ||
          rawMsg.toLowerCase().includes("already") ||
          createdData?.error_code === "email_exists";
        res.status(isDuplicate ? 409 : 400).json({
          status: "error",
          message: isDuplicate
            ? `A Supabase account for "${email}" already exists.`
            : rawMsg,
        });
        return;
      }

      // Provision or top up matching row in public.wallets
      let walletSynced = false;
      try {
        const existingWalletRes = await fetch(
          `${supabaseUrl}/rest/v1/wallets?email=ilike.${encodeURIComponent(email)}&select=balance&limit=1`,
          {
            headers: buildSupabaseServiceHeaders(serviceKey, { Accept: "application/json" }),
          },
        );
        let nextWalletBalance = roundedBalance;
        if (existingWalletRes.ok) {
          const rows = (await existingWalletRes.json().catch(() => [])) as Array<{ balance?: unknown }>;
          if (Array.isArray(rows) && rows.length > 0) {
            const existingBal = Number(rows[0]?.balance);
            if (Number.isFinite(existingBal) && existingBal >= 0) {
              nextWalletBalance = roundUsdt(existingBal + roundedBalance);
            }
          }
        }

        const upsertRes = await fetch(`${supabaseUrl}/rest/v1/wallets?on_conflict=email`, {
          method: "POST",
          headers: buildSupabaseServiceHeaders(serviceKey, {
            "Content-Type": "application/json",
            Prefer: "resolution=merge-duplicates",
          }),
          body: JSON.stringify({
            email,
            username: displayName,
            balance: nextWalletBalance,
            updated_at: new Date().toISOString(),
          }),
        });
        walletSynced = upsertRes.ok;
      } catch {
        walletSynced = false;
      }

      res.json({
        status: "success",
        walletSynced,
        user: {
          id: createdData.id,
          email,
          username: displayName,
          role: "customer",
          balance: roundedBalance,
          banned: false,
          created_at: createdData.created_at ?? new Date().toISOString(),
        },
      });
    } catch {
      res.status(502).json({
        status: "error",
        message: "Failed to communicate with Supabase Auth Admin API.",
      });
    }
  });

  app.post("/api/admin/supabase-users/:userId/password", requireAdmin, async (req: Request, res: Response) => {
    const { supabaseUrl } = getSupabaseServerConfig();
    const serviceKey = getSupabaseServiceRoleKey();
    if (!supabaseUrl || !serviceKey) {
      res.status(503).json({
        status: "error",
        message: "SUPABASE_SERVICE_ROLE_KEY is not configured in server environment variables.",
      });
      return;
    }

    const userId = typeof req.params.userId === "string" ? req.params.userId.trim() : "";
    const password = typeof req.body?.password === "string" ? req.body.password : "";
    if (!/^[0-9a-fA-F-]{36}$/.test(userId)) {
      res.status(400).json({ status: "error", message: "Invalid user ID." });
      return;
    }
    if (password.length < 6 || password.length > 128) {
      res.status(400).json({
        status: "error",
        message: "New password must be between 6 and 128 characters.",
      });
      return;
    }

    try {
      const targetRes = await fetch(`${supabaseUrl}/auth/v1/admin/users/${userId}`, {
        headers: buildSupabaseServiceHeaders(serviceKey),
      });
      if (!targetRes.ok) {
        res.status(404).json({ status: "error", message: "Supabase user not found." });
        return;
      }
      const target = (await targetRes.json()) as RawSupabaseAdminUser;
      if (isProtectedAdminAccount(target.email, target.app_metadata, target.user_metadata)) {
        res.status(403).json({ status: "error", message: "Cannot reset an administrator password here." });
        return;
      }

      const updateRes = await fetch(`${supabaseUrl}/auth/v1/admin/users/${userId}`, {
        method: "PUT",
        headers: buildSupabaseServiceHeaders(serviceKey, { "Content-Type": "application/json" }),
        body: JSON.stringify({ password }),
      });
      if (!updateRes.ok) {
        const errBody = (await updateRes.json().catch(() => null)) as { message?: string; msg?: string } | null;
        res.status(400).json({
          status: "error",
          message: errBody?.message ?? errBody?.msg ?? "Could not update user password.",
        });
        return;
      }

      res.json({ status: "success" });
    } catch {
      res.status(502).json({ status: "error", message: "Failed to reach Supabase Auth Admin API." });
    }
  });

  app.post("/api/admin/supabase-users/:userId/ban", requireAdmin, async (req: Request, res: Response) => {
    const { supabaseUrl } = getSupabaseServerConfig();
    const serviceKey = getSupabaseServiceRoleKey();
    if (!supabaseUrl || !serviceKey) {
      res.status(503).json({
        status: "error",
        message: "SUPABASE_SERVICE_ROLE_KEY is not configured in server environment variables.",
      });
      return;
    }

    const userId = typeof req.params.userId === "string" ? req.params.userId.trim() : "";
    const banned = Boolean(req.body?.banned);
    if (!/^[0-9a-fA-F-]{36}$/.test(userId)) {
      res.status(400).json({ status: "error", message: "Invalid user ID." });
      return;
    }

    try {
      const targetRes = await fetch(`${supabaseUrl}/auth/v1/admin/users/${userId}`, {
        headers: buildSupabaseServiceHeaders(serviceKey),
      });
      if (!targetRes.ok) {
        res.status(404).json({ status: "error", message: "Supabase user not found." });
        return;
      }
      const target = (await targetRes.json()) as RawSupabaseAdminUser;
      if (isProtectedAdminAccount(target.email, target.app_metadata, target.user_metadata)) {
        res.status(403).json({ status: "error", message: "Cannot suspend an administrator account." });
        return;
      }

      const updateRes = await fetch(`${supabaseUrl}/auth/v1/admin/users/${userId}`, {
        method: "PUT",
        headers: buildSupabaseServiceHeaders(serviceKey, { "Content-Type": "application/json" }),
        body: JSON.stringify({ ban_duration: banned ? "876000h" : "none" }),
      });
      if (!updateRes.ok) {
        const errBody = (await updateRes.json().catch(() => null)) as { message?: string; msg?: string } | null;
        res.status(400).json({
          status: "error",
          message: errBody?.message ?? errBody?.msg ?? "Could not update user suspension status.",
        });
        return;
      }

      res.json({ status: "success", banned });
    } catch {
      res.status(502).json({ status: "error", message: "Failed to reach Supabase Auth Admin API." });
    }
  });

  app.delete("/api/admin/supabase-users/:userId", requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
    const { supabaseUrl } = getSupabaseServerConfig();
    const serviceKey = getSupabaseServiceRoleKey();
    if (!supabaseUrl || !serviceKey) {
      res.status(503).json({
        status: "error",
        message: "SUPABASE_SERVICE_ROLE_KEY is not configured in server environment variables.",
      });
      return;
    }

    const userId = typeof req.params.userId === "string" ? req.params.userId.trim() : "";
    if (!/^[0-9a-fA-F-]{36}$/.test(userId)) {
      res.status(400).json({ status: "error", message: "Invalid user ID." });
      return;
    }

    try {
      const targetRes = await fetch(`${supabaseUrl}/auth/v1/admin/users/${userId}`, {
        headers: buildSupabaseServiceHeaders(serviceKey),
      });
      if (!targetRes.ok) {
        res.status(404).json({ status: "error", message: "Supabase user not found." });
        return;
      }
      const target = (await targetRes.json()) as RawSupabaseAdminUser;
      if (
        isProtectedAdminAccount(target.email, target.app_metadata, target.user_metadata) ||
        (target.email && target.email.toLowerCase() === req.sessionUser?.email?.toLowerCase())
      ) {
        res.status(403).json({ status: "error", message: "Cannot delete an administrator account." });
        return;
      }

      const delRes = await fetch(`${supabaseUrl}/auth/v1/admin/users/${userId}`, {
        method: "DELETE",
        headers: buildSupabaseServiceHeaders(serviceKey),
      });
      if (!delRes.ok) {
        const errBody = (await delRes.json().catch(() => null)) as { message?: string; msg?: string } | null;
        res.status(400).json({
          status: "error",
          message: errBody?.message ?? errBody?.msg ?? "Could not delete Supabase user.",
        });
        return;
      }

      if (target.email) {
        await fetch(
          `${supabaseUrl}/rest/v1/wallets?email=ilike.${encodeURIComponent(target.email.toLowerCase())}`,
          {
            method: "DELETE",
            headers: buildSupabaseServiceHeaders(serviceKey),
          },
        ).catch(() => null);
      }

      res.json({ status: "success" });
    } catch {
      res.status(502).json({ status: "error", message: "Failed to reach Supabase Auth Admin API." });
    }
  });

  app.post("/api/admin/customers", requireAdmin, (req: Request, res: Response) => {
    const rawUser = typeof req.body?.username === "string" ? req.body.username.trim() : "";
    const password = typeof req.body?.password === "string" ? req.body.password : "";
    const initialBalance = Number(req.body?.balance ?? 0);

    if (!rawUser || rawUser.length < 3 || rawUser.length > 32 || !/^[a-zA-Z0-9._-]+$/.test(rawUser)) {
      res.status(400).json({
        status: "error",
        message: "Username must be 3–32 characters (letters, numbers, dots, underscores, or hyphens).",
      });
      return;
    }

    if (password.length < 6 || password.length > 128) {
      res.status(400).json({
        status: "error",
        message: "Password must be between 6 and 128 characters.",
      });
      return;
    }

    if (!Number.isFinite(initialBalance) || initialBalance < 0 || initialBalance > 100000) {
      res.status(400).json({
        status: "error",
        message: "Initial USDT balance must be between 0 and 100,000.",
      });
      return;
    }

    const key = rawUser.toLowerCase();
    if (customers.has(key) || key === "admin" || key === getAdminUsername().toLowerCase()) {
      res.status(409).json({
        status: "error",
        message: `Customer "${rawUser}" already exists.`,
      });
      return;
    }

    const { salt, hash } = hashSecret(password);
    const record: CustomerRecord = {
      username: rawUser,
      salt,
      passwordHash: hash,
      balance: roundUsdt(initialBalance),
      createdAt: new Date().toISOString(),
    };
    customers.set(key, record);

    res.json({
      status: "success",
      customer: {
        username: record.username,
        balance: record.balance,
        created_at: record.createdAt,
        orders_count: 0,
      },
    });
  });

  app.post("/api/admin/customers/credit", requireAdmin, (req: Request, res: Response) => {
    const rawUser = typeof req.body?.username === "string" ? req.body.username.trim() : "";
    const amount = Number(req.body?.amount);
    const record = customers.get(rawUser.toLowerCase());
    if (!record) {
      res.status(404).json({ status: "error", message: "Customer account not found." });
      return;
    }
    if (!Number.isFinite(amount) || amount === 0 || Math.abs(amount) > 100000) {
      res.status(400).json({ status: "error", message: "Provide a valid USDT amount." });
      return;
    }

    record.balance = roundUsdt(Math.max(0, record.balance + amount));
    res.json({ status: "success", username: record.username, balance: record.balance });
  });

  app.delete("/api/admin/customers/:username", requireAdmin, (req: Request, res: Response) => {
    const rawUser = typeof req.params.username === "string" ? req.params.username.trim().toLowerCase() : "";
    if (!customers.has(rawUser)) {
      res.status(404).json({ status: "error", message: "Customer account not found." });
      return;
    }
    customers.delete(rawUser);
    res.json({ status: "success" });
  });

  app.post("/api/admin/rate-multiplier", requireAdmin, (req: Request, res: Response) => {
    const nextMultiplier = Number(req.body?.rateMultiplier);
    if (!Number.isFinite(nextMultiplier) || nextMultiplier < 0.1 || nextMultiplier > 100) {
      res.status(400).json({ status: "error", message: "Rate multiplier must be between 0.1 and 100." });
      return;
    }
    rateMultiplier = Math.round(nextMultiplier * 100) / 100;
    res.json({ status: "success", rateMultiplier });
  });

  app.post("/api/admin/products/visibility", requireAdmin, (req: Request, res: Response) => {
    const productId = Number(req.body?.productId);
    const hidden = Boolean(req.body?.hidden);
    if (!Number.isInteger(productId) || productId <= 0) {
      res.status(400).json({ status: "error", message: "Provide a valid product ID." });
      return;
    }
    if (hidden) {
      hiddenProductIds.add(productId);
      restoredProductIds.delete(productId);
    } else {
      hiddenProductIds.delete(productId);
      restoredProductIds.add(productId);
    }
    res.json({ status: "success", productId, hidden });
  });

  app.post("/api/admin/markup", requireAdmin, (req: Request, res: Response) => {
    const nextMarkup = Number(req.body?.markupPercent);
    if (!Number.isFinite(nextMarkup) || nextMarkup < 0 || nextMarkup > 500) {
      res.status(400).json({ status: "error", message: "Markup percentage must be between 0 and 500." });
      return;
    }
    markupPercent = Math.round(nextMarkup * 100) / 100;
    res.json({ status: "success", markupPercent });
  });

  app.post("/api/admin/currency-rate", requireAdmin, (req: Request, res: Response) => {
    const nextRate = Number(req.body?.inrPerUsdt);
    if (!Number.isFinite(nextRate) || nextRate < 1 || nextRate > 1000) {
      res.status(400).json({ status: "error", message: "INR per 1 USDT rate must be between 1 and 1000." });
      return;
    }
    inrPerUsdt = Math.round(nextRate * 100) / 100;
    res.json({ status: "success", inrPerUsdt });
  });

  app.post("/api/admin/store-toggle", requireAdmin, (req: Request, res: Response) => {
    storefrontEnabled = Boolean(req.body?.enabled);
    res.json({ status: "success", storefrontEnabled });
  });

  app.get("/favicon.ico", (_req: Request, res: Response) => {
    res.status(204).end();
  });

  app.all("/api/*", (_req: Request, res: Response) => {
    res.status(404).json({ status: "error", message: "API endpoint not found." });
  });

  return app;
}
