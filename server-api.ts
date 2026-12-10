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
const fallbackSecretSeed = [
  process.env.MSW_API_KEY?.trim() ?? "",
  process.env.SUPABASE_SERVICE_ROLE_KEY?.trim() ?? "",
  process.env.SUPABASE_SECRET_KEY?.trim() ?? "",
]
  .filter(Boolean)
  .join(":");
const SESSION_SECRET =
  process.env.SESSION_SECRET?.trim() ||
  (fallbackSecretSeed
    ? crypto.createHmac("sha256", fallbackSecretSeed).update("rezzex-session-v1").digest("hex")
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
    sessionExpiresAt?: number | null;
  };
}

const LOGIN_SESSION_TTL_MS = 5 * 60 * 1000; // 5 minutes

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
    exp: Date.now() + LOGIN_SESSION_TTL_MS,
  });
}

function verifySessionToken(
  token: string,
): { username: string; role: "customer" | "admin"; jti: string; sessionExpiresAt: number } | null {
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
  return { username: parsed.sub, role: parsed.role, jti: parsed.jti, sessionExpiresAt: parsed.exp };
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
  telegram_chat_id?: string | null;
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

interface PendingOtpMetadata {
  jti: string;
  hash: string;
  exp: number;
  attempts: number;
  sentAt: number;
}

interface EncryptedOtpChallengePayload {
  jti: string;
  userId: string;
  email: string;
  chatId: string;
  otpHash: string;
  exp: number;
  sentAt: number;
  session: Record<string, unknown>;
}

const inMemoryOtpState = new Map<string, { attempts: number; consumed: boolean }>();
const fallbackTelegramChatIds = new Map<string, string>();
const inMemoryLoginSessionExpiries = new Map<string, number>();

function decodeJwtIssuedAtMs(jwt: string): number | null {
  const parts = jwt.split(".");
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as {
      iat?: unknown;
    };
    return typeof payload.iat === "number" && Number.isFinite(payload.iat)
      ? payload.iat * 1000
      : null;
  } catch {
    return null;
  }
}

async function stampLoginSessionExpiry(
  userId: string,
  supabaseUrl: string,
  serviceKey: string,
  existingAppMeta: Record<string, unknown>,
  extraAppMeta: Record<string, unknown> = {},
): Promise<number> {
  const expiresAt = Date.now() + LOGIN_SESSION_TTL_MS;
  inMemoryLoginSessionExpiries.set(userId, expiresAt);
  if (supabaseUrl && serviceKey) {
    await fetch(`${supabaseUrl}/auth/v1/admin/users/${userId}`, {
      method: "PUT",
      headers: buildSupabaseServiceHeaders(serviceKey, { "Content-Type": "application/json" }),
      body: JSON.stringify({
        app_metadata: {
          ...existingAppMeta,
          ...extraAppMeta,
          login_session_expires_at: expiresAt,
        },
      }),
    }).catch(() => null);
  }
  return expiresAt;
}

function getTelegramBotToken(): string {
  return (process.env.TELEGRAM_BOT_TOKEN ?? "").trim();
}

function isValidTelegramChatId(value: string): boolean {
  return /^-?\d{5,20}$/.test(value.trim());
}

function getAdminEnvTelegramChatId(): string {
  const val = (process.env.ADMIN_TELEGRAM_CHAT_ID ?? "").trim();
  return val && isValidTelegramChatId(val) ? val : "";
}

function maskTelegramChatId(chatId: string): string {
  const cleaned = chatId.trim();
  if (cleaned.length <= 4) return "••••";
  return `${"•".repeat(Math.min(6, cleaned.length - 4))}${cleaned.slice(-4)}`;
}

function getOtpAesKey(): Buffer {
  return crypto.createHash("sha256").update(`rezzex-otp-aes-v1:${SESSION_SECRET}`).digest();
}

function hashOtpCode(challengeId: string, userId: string, otp: string): string {
  return crypto
    .createHmac("sha256", SESSION_SECRET)
    .update(`otp:${challengeId}:${userId}:${otp}`)
    .digest("hex");
}

function verifyOtpHash(challengeId: string, userId: string, candidateOtp: string, expectedHex: string): boolean {
  const candidateHex = hashOtpCode(challengeId, userId, candidateOtp);
  const a = Buffer.from(candidateHex, "hex");
  const b = Buffer.from(expectedHex, "hex");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function encryptOtpChallenge(payload: EncryptedOtpChallengePayload): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", getOtpAesKey(), iv);
  const json = JSON.stringify(payload);
  const encrypted = Buffer.concat([cipher.update(json, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString("base64url")}.${tag.toString("base64url")}.${encrypted.toString("base64url")}`;
}

function decryptOtpChallenge(token: string): EncryptedOtpChallengePayload | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const iv = Buffer.from(parts[0], "base64url");
    const tag = Buffer.from(parts[1], "base64url");
    const encrypted = Buffer.from(parts[2], "base64url");
    if (iv.length !== 12 || tag.length !== 16 || encrypted.length === 0) return null;

    const decipher = crypto.createDecipheriv("aes-256-gcm", getOtpAesKey(), iv);
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]).toString("utf8");
    const parsed = JSON.parse(decrypted) as EncryptedOtpChallengePayload;
    if (
      !parsed ||
      typeof parsed.jti !== "string" ||
      typeof parsed.userId !== "string" ||
      typeof parsed.email !== "string" ||
      typeof parsed.chatId !== "string" ||
      typeof parsed.otpHash !== "string" ||
      typeof parsed.exp !== "number" ||
      !parsed.session
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

async function callTelegramBotApi<T>(
  botToken: string,
  method: string,
  body?: Record<string, unknown>,
): Promise<{ ok: boolean; result?: T; message?: string }> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  try {
    const res = await fetch(`https://api.telegram.org/bot${botToken}/${method}`, {
      method: body ? "POST" : "GET",
      headers: body
        ? { "Content-Type": "application/json", Accept: "application/json" }
        : { Accept: "application/json" },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    const parsed = (await res.json().catch(() => null)) as {
      ok?: boolean;
      result?: T;
      description?: string;
    } | null;

    if (!res.ok || !parsed?.ok) {
      const desc = (parsed?.description ?? "").toLowerCase();
      let friendly = "Telegram Bot API rejected the request.";
      if (desc.includes("chat not found") || desc.includes("bot was blocked") || desc.includes("user is deactivated")) {
        friendly =
          "Telegram could not reach that Chat ID. Make sure the user opened the bot in Telegram and pressed /start first.";
      } else if (desc.includes("unauthorized") || res.status === 401 || res.status === 404) {
        friendly = "TELEGRAM_BOT_TOKEN is invalid. Check the bot token in your server environment variables.";
      } else if (parsed?.description) {
        friendly = `Telegram error: ${parsed.description}`;
      }
      return { ok: false, message: friendly };
    }
    return { ok: true, result: parsed.result };
  } catch (err) {
    const isAbort = err instanceof Error && err.name === "AbortError";
    return {
      ok: false,
      message: isAbort
        ? "Telegram Bot API request timed out."
        : "Unable to reach Telegram Bot API from server.",
    };
  } finally {
    clearTimeout(timeout);
  }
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

type ResolvedSessionResult =
  | {
      status: "ok";
      user: {
        username: string;
        role: "customer" | "admin";
        jti: string;
        balance?: number;
        email?: string;
        token?: string;
        sessionExpiresAt?: number | null;
      };
    }
  | { status: "expired" }
  | { status: "invalid" };

async function verifySupabaseJwt(token: string): Promise<ResolvedSessionResult> {
  const { supabaseUrl, supabaseAnonKey } = getSupabaseServerConfig();
  if (!supabaseUrl || !supabaseAnonKey || !token) return { status: "invalid" };

  try {
    const res = await fetch(`${supabaseUrl.replace(/\/+$/, "")}/auth/v1/user`, {
      headers: {
        Authorization: `Bearer ${token}`,
        apikey: supabaseAnonKey,
      },
    });
    if (!res.ok) return { status: "invalid" };

    const sbUser = (await res.json()) as {
      id?: string;
      email?: string;
      user_metadata?: { username?: unknown; role?: unknown; balance?: unknown };
      app_metadata?: { role?: unknown; login_session_expires_at?: unknown };
    };
    if (!sbUser?.id) return { status: "invalid" };

    const hasServiceKey = Boolean(getSupabaseServiceRoleKey());
    const metaExp =
      typeof sbUser.app_metadata?.login_session_expires_at === "number" &&
      Number.isFinite(sbUser.app_metadata.login_session_expires_at)
        ? sbUser.app_metadata.login_session_expires_at
        : null;
    const memExp = inMemoryLoginSessionExpiries.get(sbUser.id) ?? null;
    const iatMs = decodeJwtIssuedAtMs(token);
    const sessionExpiresAt = hasServiceKey
      ? metaExp !== null
        ? metaExp
        : memExp !== null
          ? memExp
          : iatMs !== null
            ? iatMs + LOGIN_SESSION_TTL_MS
            : null
      : memExp !== null
        ? memExp
        : iatMs !== null
          ? iatMs + LOGIN_SESSION_TTL_MS
          : null;

    if (sessionExpiresAt !== null && Date.now() >= sessionExpiresAt) {
      return { status: "expired" };
    }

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
      status: "ok",
      user: {
        username,
        role: isAdmin ? "admin" : "customer",
        jti: `sb:${sbUser.id}`,
        balance: walletBalance ?? metaBalance,
        email: sbUser.email,
        token,
        sessionExpiresAt,
      },
    };
  } catch {
    return { status: "invalid" };
  }
}

async function resolveSession(token: string): Promise<ResolvedSessionResult> {
  if (!token) return { status: "invalid" };
  const local = verifySessionToken(token);
  if (local) return { status: "ok", user: local };
  return verifySupabaseJwt(token);
}

async function requireAuth(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
  const token = extractBearerToken(req);
  const resolved = await resolveSession(token);
  if (resolved.status !== "ok") {
    if (resolved.status === "expired") {
      res.status(401).json({
        status: "error",
        code: "SESSION_EXPIRED",
        message: "Your 5-minute login session has expired. Please sign in again.",
      });
      return;
    }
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
  req.sessionUser = resolved.user;
  next();
}

async function requireAdmin(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
  const token = extractBearerToken(req);
  const resolved = await resolveSession(token);
  if (resolved.status !== "ok") {
    if (resolved.status === "expired") {
      res.status(401).json({
        status: "error",
        code: "SESSION_EXPIRED",
        message: "Your 5-minute login session has expired. Please sign in again.",
      });
      return;
    }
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

async function fetchTotalCustomerWalletsUsdt(adminToken?: string): Promise<number> {
  let total = 0;
  for (const c of customers.values()) {
    if (Number.isFinite(c.balance) && c.balance > 0) {
      total += c.balance;
    }
  }

  const { supabaseUrl, supabaseAnonKey } = getSupabaseServerConfig();
  const serviceKey = getSupabaseServiceRoleKey();
  if (!supabaseUrl) return roundUsdt(total);

  const headers: Record<string, string> | null = serviceKey
    ? buildSupabaseServiceHeaders(serviceKey, { Accept: "application/json" })
    : adminToken && supabaseAnonKey
      ? {
          Authorization: `Bearer ${adminToken}`,
          apikey: supabaseAnonKey,
          Accept: "application/json",
        }
      : null;

  if (!headers) return roundUsdt(total);

  try {
    const res = await fetch(`${supabaseUrl}/rest/v1/wallets?select=email,balance`, { headers });
    if (!res.ok) return roundUsdt(total);
    const rows = (await res.json().catch(() => [])) as Array<{ email?: unknown; balance?: unknown }>;
    if (!Array.isArray(rows)) return roundUsdt(total);
    for (const row of rows) {
      const email = typeof row.email === "string" ? row.email.trim().toLowerCase() : "";
      if (email && isProtectedAdminAccount(email)) continue;
      const bal = Number(row.balance);
      if (Number.isFinite(bal) && bal > 0) {
        total += bal;
      }
    }
  } catch {
    // Keep in-memory sum on transient network error
  }

  return roundUsdt(total);
}

async function computeAdminBalanceSnapshot(adminToken?: string): Promise<{
  upstreamOk: boolean;
  upstreamBalanceResponse: BalanceResponse;
  upstreamAdminUsdt: number;
  allocatedCustomerUsdt: number;
  availableAdminUsdt: number;
}> {
  const [balData, allocatedCustomerUsdt] = await Promise.all([
    callMswApi<BalanceResponse>({ action: "balance" }),
    fetchTotalCustomerWalletsUsdt(adminToken),
  ]);
  const upstreamOk = balData.status === "success" && typeof balData.balance === "number";
  const upstreamAdminUsdt = upstreamOk
    ? roundUsdt((Number(balData.balance) / inrPerUsdt) * ADMIN_BALANCE_MULTIPLIER)
    : 0;
  const availableAdminUsdt = upstreamOk
    ? Math.max(0, roundUsdt(upstreamAdminUsdt - allocatedCustomerUsdt))
    : 0;

  return {
    upstreamOk,
    upstreamBalanceResponse: balData,
    upstreamAdminUsdt,
    allocatedCustomerUsdt,
    availableAdminUsdt,
  };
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

  // Sign-In Step 1 (Password check + optional Telegram OTP)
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

    const { supabaseUrl, supabaseAnonKey } = getSupabaseServerConfig();
    if (!supabaseUrl || !supabaseAnonKey) {
      res.status(503).json({
        status: "error",
        message:
          "Supabase authentication is not configured. Add VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY to your environment variables.",
      });
      return;
    }

    const email = resolveServerLoginEmail(identifier);
    try {
      const tokenRes = await fetch(`${supabaseUrl}/auth/v1/token?grant_type=password`, {
        method: "POST",
        headers: {
          apikey: supabaseAnonKey,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({ email, password }),
      });

      const tokenData = (await tokenRes.json().catch(() => null)) as {
        access_token?: string;
        refresh_token?: string;
        expires_in?: number;
        expires_at?: number;
        token_type?: string;
        user?: RawSupabaseAdminUser;
        error_description?: string;
        msg?: string;
        message?: string;
      } | null;

      if (!tokenRes.ok || !tokenData?.access_token || !tokenData?.refresh_token || !tokenData?.user?.id) {
        const rawErr = (
          tokenData?.error_description ??
          tokenData?.msg ??
          tokenData?.message ??
          "Invalid login credentials"
        ).trim();
        const lower = rawErr.toLowerCase();
        let friendly = rawErr;
        if (lower.includes("invalid login credentials")) {
          friendly = `Invalid username/email or password for "${email}".`;
        } else if (lower.includes("email not confirmed")) {
          friendly = "Email address is not confirmed in Supabase.";
        } else if (lower.includes("banned") || lower.includes("suspended")) {
          friendly = "This account has been suspended by the administrator.";
        }
        res.status(401).json({ status: "error", message: friendly });
        return;
      }

      const userId = tokenData.user.id;
      const serviceKey = getSupabaseServiceRoleKey();
      let freshAppMeta: Record<string, unknown> = tokenData.user.app_metadata ?? {};

      if (serviceKey) {
        const adminUserRes = await fetch(`${supabaseUrl}/auth/v1/admin/users/${userId}`, {
          headers: buildSupabaseServiceHeaders(serviceKey, { Accept: "application/json" }),
        }).catch(() => null);
        if (adminUserRes?.ok) {
          const adminUser = (await adminUserRes.json().catch(() => null)) as RawSupabaseAdminUser | null;
          if (adminUser?.app_metadata) {
            freshAppMeta = adminUser.app_metadata;
          }
        }
      }

      const isAdminAccount = isProtectedAdminAccount(
        tokenData.user.email ?? email,
        freshAppMeta,
        tokenData.user.user_metadata,
      );
      const savedChatId =
        typeof freshAppMeta.telegram_chat_id === "string" ? freshAppMeta.telegram_chat_id.trim() : "";
      const fallbackChatId = fallbackTelegramChatIds.get(email.toLowerCase()) ?? "";
      const telegramChatId =
        savedChatId ||
        fallbackChatId ||
        (isAdminAccount && getTelegramBotToken() ? getAdminEnvTelegramChatId() : "");

      if (!telegramChatId) {
        const sessionExpiresAt = await stampLoginSessionExpiry(
          userId,
          supabaseUrl,
          serviceKey,
          freshAppMeta,
        );
        res.json({
          status: "success",
          otpRequired: false,
          sessionExpiresAt,
          session: {
            access_token: tokenData.access_token,
            refresh_token: tokenData.refresh_token,
            expires_in: tokenData.expires_in,
            expires_at: tokenData.expires_at,
            token_type: tokenData.token_type,
            user: tokenData.user,
          },
        });
        return;
      }

      const botToken = getTelegramBotToken();
      if (!botToken) {
        res.status(503).json({
          status: "error",
          message:
            "Telegram Bot OTP is required for this account, but TELEGRAM_BOT_TOKEN is not configured in server environment variables.",
        });
        return;
      }

      const otpCode = String(crypto.randomInt(100000, 1000000));
      const challengeId = crypto.randomUUID();
      const now = Date.now();
      const exp = now + 5 * 60 * 1000;
      const otpHash = hashOtpCode(challengeId, userId, otpCode);

      const tgSend = await callTelegramBotApi(botToken, "sendMessage", {
        chat_id: telegramChatId,
        text: `REZZEXLICENCEDASHBOARD Login OTP\n\nAccount: ${email}\nCode: ${otpCode}\n\nValid for 5 minutes. Do not share this code.`,
      });

      if (!tgSend.ok) {
        res.status(502).json({
          status: "error",
          message: tgSend.message ?? "Could not send Telegram OTP.",
        });
        return;
      }

      if (serviceKey) {
        const pendingMeta: PendingOtpMetadata = {
          jti: challengeId,
          hash: otpHash,
          exp,
          attempts: 0,
          sentAt: now,
        };
        await fetch(`${supabaseUrl}/auth/v1/admin/users/${userId}`, {
          method: "PUT",
          headers: buildSupabaseServiceHeaders(serviceKey, { "Content-Type": "application/json" }),
          body: JSON.stringify({
            app_metadata: {
              ...freshAppMeta,
              telegram_otp_pending: pendingMeta,
            },
          }),
        }).catch(() => null);
      }

      inMemoryOtpState.set(challengeId, { attempts: 0, consumed: false });

      const challengeToken = encryptOtpChallenge({
        jti: challengeId,
        userId,
        email,
        chatId: telegramChatId,
        otpHash,
        exp,
        sentAt: now,
        session: {
          access_token: tokenData.access_token,
          refresh_token: tokenData.refresh_token,
          expires_in: tokenData.expires_in,
          expires_at: tokenData.expires_at,
          token_type: tokenData.token_type,
          user: tokenData.user,
        },
      });

      res.json({
        status: "otp_required",
        otpRequired: true,
        challengeToken,
        maskedTarget: maskTelegramChatId(telegramChatId),
        expiresInSeconds: 300,
      });
    } catch {
      res.status(502).json({
        status: "error",
        message: "Unable to verify login credentials with authentication server.",
      });
    }
  });

  // Sign-In Step 2 (Verify 6-digit Telegram Bot OTP)
  app.post("/api/auth/verify-telegram-otp", async (req: Request, res: Response) => {
    const challengeToken =
      typeof req.body?.challengeToken === "string" ? req.body.challengeToken.trim() : "";
    const rawOtp = typeof req.body?.otp === "string" ? req.body.otp.replace(/\s+/g, "") : "";

    if (!challengeToken || !/^\d{6}$/.test(rawOtp)) {
      res.status(400).json({
        status: "error",
        message: "Enter the valid 6-digit OTP code sent to Telegram.",
      });
      return;
    }

    const payload = decryptOtpChallenge(challengeToken);
    if (!payload) {
      res.status(401).json({
        status: "error",
        message: "OTP session is invalid. Please sign in again.",
      });
      return;
    }

    if (Date.now() > payload.exp) {
      res.status(401).json({
        status: "error",
        message: "This OTP code has expired. Request a new code or sign in again.",
      });
      return;
    }

    const memState = inMemoryOtpState.get(payload.jti);
    if (memState?.consumed) {
      res.status(401).json({
        status: "error",
        message: "This OTP code has already been used. Please sign in again.",
      });
      return;
    }
    if (memState && memState.attempts >= 5) {
      res.status(429).json({
        status: "error",
        message: "Too many incorrect OTP attempts. Please sign in again.",
      });
      return;
    }

    const { supabaseUrl } = getSupabaseServerConfig();
    const serviceKey = getSupabaseServiceRoleKey();
    let appMeta: Record<string, unknown> | null = null;
    let pendingMeta: PendingOtpMetadata | null = null;

    if (supabaseUrl && serviceKey) {
      const userRes = await fetch(`${supabaseUrl}/auth/v1/admin/users/${payload.userId}`, {
        headers: buildSupabaseServiceHeaders(serviceKey, { Accept: "application/json" }),
      }).catch(() => null);
      if (userRes?.ok) {
        const userObj = (await userRes.json().catch(() => null)) as RawSupabaseAdminUser | null;
        if (userObj) {
          if (isUserCurrentlyBanned(userObj.banned_until)) {
            res.status(403).json({
              status: "error",
              message: "This account has been suspended by the administrator.",
            });
            return;
          }
          appMeta = userObj.app_metadata ?? {};
          const rawPending = appMeta.telegram_otp_pending as Partial<PendingOtpMetadata> | undefined;
          if (!rawPending || rawPending.jti !== payload.jti) {
            res.status(401).json({
              status: "error",
              message: "This OTP challenge is no longer active. Request a new code or sign in again.",
            });
            return;
          }
          if (typeof rawPending.exp === "number" && Date.now() > rawPending.exp) {
            res.status(401).json({
              status: "error",
              message: "This OTP code has expired. Request a new code or sign in again.",
            });
            return;
          }
          if (typeof rawPending.attempts === "number" && rawPending.attempts >= 5) {
            res.status(429).json({
              status: "error",
              message: "Too many incorrect OTP attempts. Please sign in again.",
            });
            return;
          }
          pendingMeta = {
            jti: rawPending.jti,
            hash: typeof rawPending.hash === "string" ? rawPending.hash : payload.otpHash,
            exp: typeof rawPending.exp === "number" ? rawPending.exp : payload.exp,
            attempts: typeof rawPending.attempts === "number" ? rawPending.attempts : 0,
            sentAt: typeof rawPending.sentAt === "number" ? rawPending.sentAt : payload.sentAt,
          };
        }
      }
    }

    const expectedHash = pendingMeta?.hash ?? payload.otpHash;
    const isMatch = verifyOtpHash(payload.jti, payload.userId, rawOtp, expectedHash);

    if (!isMatch) {
      const nextAttempts = (pendingMeta?.attempts ?? memState?.attempts ?? 0) + 1;
      inMemoryOtpState.set(payload.jti, {
        attempts: nextAttempts,
        consumed: nextAttempts >= 5,
      });

      if (supabaseUrl && serviceKey && appMeta && pendingMeta) {
        const updatedPending =
          nextAttempts >= 5 ? null : { ...pendingMeta, attempts: nextAttempts };
        await fetch(`${supabaseUrl}/auth/v1/admin/users/${payload.userId}`, {
          method: "PUT",
          headers: buildSupabaseServiceHeaders(serviceKey, { "Content-Type": "application/json" }),
          body: JSON.stringify({
            app_metadata: {
              ...appMeta,
              telegram_otp_pending: updatedPending,
            },
          }),
        }).catch(() => null);
      }

      const remaining = Math.max(0, 5 - nextAttempts);
      res.status(remaining === 0 ? 429 : 401).json({
        status: "error",
        message:
          remaining === 0
            ? "Too many incorrect OTP attempts. Please sign in again."
            : `Incorrect OTP code. ${remaining} ${remaining === 1 ? "attempt" : "attempts"} remaining.`,
      });
      return;
    }

    // Valid OTP — burn single-use state, stamp 5-minute login window, and return authenticated session
    inMemoryOtpState.set(payload.jti, { attempts: 0, consumed: true });
    const sessionExpiresAt = await stampLoginSessionExpiry(
      payload.userId,
      supabaseUrl,
      serviceKey,
      appMeta ?? {},
      { telegram_otp_pending: null },
    );

    res.json({
      status: "success",
      sessionExpiresAt,
      session: payload.session,
    });
  });

  // Resend 6-digit Telegram OTP during an active challenge
  app.post("/api/auth/resend-telegram-otp", async (req: Request, res: Response) => {
    const challengeToken =
      typeof req.body?.challengeToken === "string" ? req.body.challengeToken.trim() : "";
    const payload = challengeToken ? decryptOtpChallenge(challengeToken) : null;
    if (!payload) {
      res.status(401).json({
        status: "error",
        message: "OTP session is invalid or expired. Please sign in again.",
      });
      return;
    }

    const botToken = getTelegramBotToken();
    if (!botToken) {
      res.status(503).json({
        status: "error",
        message: "TELEGRAM_BOT_TOKEN is not configured on the server.",
      });
      return;
    }

    const now = Date.now();
    if (now - payload.sentAt < 25_000) {
      const waitSec = Math.ceil((25_000 - (now - payload.sentAt)) / 1000);
      res.status(429).json({
        status: "error",
        message: `Please wait ${waitSec}s before requesting another OTP.`,
      });
      return;
    }

    const { supabaseUrl } = getSupabaseServerConfig();
    const serviceKey = getSupabaseServiceRoleKey();
    let appMeta: Record<string, unknown> = {};

    if (supabaseUrl && serviceKey) {
      const userRes = await fetch(`${supabaseUrl}/auth/v1/admin/users/${payload.userId}`, {
        headers: buildSupabaseServiceHeaders(serviceKey, { Accept: "application/json" }),
      }).catch(() => null);
      if (userRes?.ok) {
        const userObj = (await userRes.json().catch(() => null)) as RawSupabaseAdminUser | null;
        if (userObj?.app_metadata) {
          appMeta = userObj.app_metadata;
        }
      }
    }

    const otpCode = String(crypto.randomInt(100000, 1000000));
    const nextJti = crypto.randomUUID();
    const nextExp = now + 5 * 60 * 1000;
    const nextHash = hashOtpCode(nextJti, payload.userId, otpCode);

    const tgSend = await callTelegramBotApi(botToken, "sendMessage", {
      chat_id: payload.chatId,
      text: `REZZEXLICENCEDASHBOARD Login OTP\n\nAccount: ${payload.email}\nCode: ${otpCode}\n\nValid for 5 minutes. Do not share this code.`,
    });

    if (!tgSend.ok) {
      res.status(502).json({
        status: "error",
        message: tgSend.message ?? "Could not resend Telegram OTP.",
      });
      return;
    }

    inMemoryOtpState.set(payload.jti, { attempts: 0, consumed: true });
    inMemoryOtpState.set(nextJti, { attempts: 0, consumed: false });

    if (supabaseUrl && serviceKey) {
      await fetch(`${supabaseUrl}/auth/v1/admin/users/${payload.userId}`, {
        method: "PUT",
        headers: buildSupabaseServiceHeaders(serviceKey, { "Content-Type": "application/json" }),
        body: JSON.stringify({
          app_metadata: {
            ...appMeta,
            telegram_otp_pending: {
              jti: nextJti,
              hash: nextHash,
              exp: nextExp,
              attempts: 0,
              sentAt: now,
            },
          },
        }),
      }).catch(() => null);
    }

    const nextChallengeToken = encryptOtpChallenge({
      jti: nextJti,
      userId: payload.userId,
      email: payload.email,
      chatId: payload.chatId,
      otpHash: nextHash,
      exp: nextExp,
      sentAt: now,
      session: payload.session,
    });

    res.json({
      status: "otp_required",
      challengeToken: nextChallengeToken,
      maskedTarget: maskTelegramChatId(payload.chatId),
      expiresInSeconds: 300,
    });
  });

  // Sign Out
  app.post("/api/auth/logout", async (req: Request, res: Response) => {
    const token = extractBearerToken(req);
    const localSession = token ? verifySessionToken(token) : null;
    if (localSession) {
      revokedTokenIds.add(localSession.jti);
    }
    if (token && !localSession) {
      const resolved = await verifySupabaseJwt(token);
      if (resolved.status === "ok" && resolved.user.jti.startsWith("sb:")) {
        const userId = resolved.user.jti.slice(3);
        inMemoryLoginSessionExpiries.set(userId, 0);
        const { supabaseUrl } = getSupabaseServerConfig();
        const serviceKey = getSupabaseServiceRoleKey();
        if (supabaseUrl && serviceKey) {
          const userRes = await fetch(`${supabaseUrl}/auth/v1/admin/users/${userId}`, {
            headers: buildSupabaseServiceHeaders(serviceKey, { Accept: "application/json" }),
          }).catch(() => null);
          const userObj = userRes?.ok
            ? ((await userRes.json().catch(() => null)) as RawSupabaseAdminUser | null)
            : null;
          await fetch(`${supabaseUrl}/auth/v1/admin/users/${userId}`, {
            method: "PUT",
            headers: buildSupabaseServiceHeaders(serviceKey, { "Content-Type": "application/json" }),
            body: JSON.stringify({
              app_metadata: {
                ...(userObj?.app_metadata ?? {}),
                login_session_expires_at: 0,
              },
            }),
          }).catch(() => null);
        }
      }
    }
    res.json({ status: "success" });
  });

  // Authenticated User Profile & USDT Balance
  app.get("/api/store/me", requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    const session = req.sessionUser!;
    if (session.role === "admin") {
      const snapshot = await computeAdminBalanceSnapshot(session.token);
      res.json({
        status: "success",
        sessionExpiresAt: session.sessionExpiresAt ?? null,
        user: {
          username: session.username,
          role: "admin",
          balance: snapshot.availableAdminUsdt,
        },
      });
      return;
    }

    const customer = customers.get(session.username.toLowerCase());
    if (!customer) {
      if (session.jti.startsWith("sb:")) {
        res.json({
          status: "success",
          sessionExpiresAt: session.sessionExpiresAt ?? null,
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
      sessionExpiresAt: session.sessionExpiresAt ?? null,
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
  app.get("/api/admin/overview", requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
    const [snapshot, catData] = await Promise.all([
      computeAdminBalanceSnapshot(req.sessionUser?.token),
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
      resellerBalance: snapshot.upstreamBalanceResponse,
      resellerBalanceUsdt: snapshot.availableAdminUsdt,
      upstreamBalanceUsdt: snapshot.upstreamAdminUsdt,
      allocatedCustomerUsdt: snapshot.allocatedCustomerUsdt,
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
          const tgChatId =
            typeof u.app_metadata?.telegram_chat_id === "string" && u.app_metadata.telegram_chat_id.trim()
              ? u.app_metadata.telegram_chat_id.trim()
              : null;
          return {
            id: u.id,
            email: emailLower,
            username: metaUser || emailLocal,
            role: (isAdm ? "admin" : "customer") as "admin" | "customer",
            balance: walletMap.get(emailLower) ?? fallbackBal,
            banned: isUserCurrentlyBanned(u.banned_until),
            banned_until: u.banned_until ?? null,
            telegram_chat_id: tgChatId,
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
    const rawTelegramChatId =
      typeof req.body?.telegramChatId === "string" ? req.body.telegramChatId.trim() : "";

    if (rawTelegramChatId && !isValidTelegramChatId(rawTelegramChatId)) {
      res.status(400).json({
        status: "error",
        message: "Telegram Chat ID must be a numeric ID (5 to 20 digits, e.g. 123456789).",
      });
      return;
    }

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

    let adminBalanceAfter = 0;
    if (roundedBalance > 0) {
      const snapshot = await computeAdminBalanceSnapshot(req.sessionUser?.token);
      if (!snapshot.upstreamOk) {
        res.status(400).json({
          status: "error",
          message:
            snapshot.upstreamBalanceResponse.message ??
            "Upstream admin balance is unavailable ($0.00 USDT). Cannot allocate USDT right now.",
        });
        return;
      }
      if (roundedBalance > snapshot.availableAdminUsdt) {
        res.status(400).json({
          status: "error",
          code: "INSUFFICIENT_ADMIN_BALANCE",
          message: `Insufficient admin USDT balance. Available: $${snapshot.availableAdminUsdt.toFixed(2)} USDT, requested: $${roundedBalance.toFixed(2)} USDT.`,
        });
        return;
      }
      adminBalanceAfter = roundUsdt(snapshot.availableAdminUsdt - roundedBalance);
    } else {
      const snapshot = await computeAdminBalanceSnapshot(req.sessionUser?.token);
      adminBalanceAfter = snapshot.availableAdminUsdt;
    }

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
          ...(rawTelegramChatId
            ? { app_metadata: { telegram_chat_id: rawTelegramChatId } }
            : {}),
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
        adminBalance: adminBalanceAfter,
        user: {
          id: createdData.id,
          email,
          username: displayName,
          role: "customer",
          balance: roundedBalance,
          banned: false,
          telegram_chat_id: rawTelegramChatId || null,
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

  // Telegram Bot OTP Status, Test Message & Per-User Chat ID Assignment
  app.get("/api/admin/telegram-status", requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
    const botToken = getTelegramBotToken();
    const adminEnvChatId = getAdminEnvTelegramChatId() || null;
    const jti = req.sessionUser?.jti ?? "";
    const currentAdminUserId = jti.startsWith("sb:") ? jti.slice(3) : null;
    const currentAdminEmail = req.sessionUser?.email ?? null;
    let currentAdminTelegramChatId: string | null = null;

    const { supabaseUrl } = getSupabaseServerConfig();
    const serviceKey = getSupabaseServiceRoleKey();
    if (supabaseUrl && serviceKey && currentAdminUserId) {
      const adminRes = await fetch(`${supabaseUrl}/auth/v1/admin/users/${currentAdminUserId}`, {
        headers: buildSupabaseServiceHeaders(serviceKey, { Accept: "application/json" }),
      }).catch(() => null);
      if (adminRes?.ok) {
        const adminObj = (await adminRes.json().catch(() => null)) as RawSupabaseAdminUser | null;
        const saved =
          typeof adminObj?.app_metadata?.telegram_chat_id === "string"
            ? adminObj.app_metadata.telegram_chat_id.trim()
            : "";
        currentAdminTelegramChatId = saved || null;
      }
    }
    if (!currentAdminTelegramChatId && currentAdminEmail) {
      currentAdminTelegramChatId =
        fallbackTelegramChatIds.get(currentAdminEmail.trim().toLowerCase()) ?? null;
    }
    const fallbackChatIds = Object.fromEntries(fallbackTelegramChatIds.entries());

    if (!botToken) {
      res.json({
        status: "success",
        configured: false,
        botUsername: null,
        botName: null,
        adminEnvChatId,
        currentAdminUserId,
        currentAdminEmail,
        currentAdminTelegramChatId,
        fallbackChatIds,
      });
      return;
    }

    const tg = await callTelegramBotApi<{ username?: string; first_name?: string }>(botToken, "getMe");
    if (!tg.ok) {
      res.json({
        status: "success",
        configured: false,
        error: tg.message,
        botUsername: null,
        botName: null,
        adminEnvChatId,
        currentAdminUserId,
        currentAdminEmail,
        currentAdminTelegramChatId,
        fallbackChatIds,
      });
      return;
    }

    res.json({
      status: "success",
      configured: true,
      botUsername: tg.result?.username ? `@${tg.result.username}` : null,
      botName: tg.result?.first_name ?? null,
      adminEnvChatId,
      currentAdminUserId,
      currentAdminEmail,
      currentAdminTelegramChatId,
      fallbackChatIds,
    });
  });

  app.post("/api/admin/telegram-assign", requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
    const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
    const chatId = typeof req.body?.chatId === "string" ? req.body.chatId.trim() : "";
    const providedUserId = typeof req.body?.userId === "string" ? req.body.userId.trim() : "";

    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      res.status(400).json({ status: "error", message: "Enter a valid account email." });
      return;
    }
    if (chatId && !isValidTelegramChatId(chatId)) {
      res.status(400).json({
        status: "error",
        message: "Telegram Chat ID must be a numeric ID (5 to 20 digits, e.g. 6530110763).",
      });
      return;
    }

    const callerEmail = (req.sessionUser?.email ?? "").trim().toLowerCase();
    const isSelf = Boolean(callerEmail && email === callerEmail);
    if (isProtectedAdminAccount(email) && !isSelf) {
      res.status(403).json({ status: "error", message: "Cannot modify another administrator account." });
      return;
    }

    const { supabaseUrl } = getSupabaseServerConfig();
    const serviceKey = getSupabaseServiceRoleKey();
    if (supabaseUrl && serviceKey) {
      try {
        let targetUser: RawSupabaseAdminUser | null = null;
        if (/^[0-9a-fA-F-]{36}$/.test(providedUserId)) {
          const directRes = await fetch(`${supabaseUrl}/auth/v1/admin/users/${providedUserId}`, {
            headers: buildSupabaseServiceHeaders(serviceKey),
          });
          if (directRes.ok) {
            targetUser = (await directRes.json().catch(() => null)) as RawSupabaseAdminUser | null;
          }
        }
        if (!targetUser) {
          const listRes = await fetch(`${supabaseUrl}/auth/v1/admin/users?page=1&per_page=200`, {
            headers: buildSupabaseServiceHeaders(serviceKey, { Accept: "application/json" }),
          });
          if (listRes.ok) {
            const listJson = (await listRes.json().catch(() => null)) as {
              users?: RawSupabaseAdminUser[];
            } | null;
            targetUser =
              (listJson?.users ?? []).find((u) => (u.email ?? "").trim().toLowerCase() === email) ?? null;
          }
        }

        if (targetUser?.id) {
          const updateRes = await fetch(`${supabaseUrl}/auth/v1/admin/users/${targetUser.id}`, {
            method: "PUT",
            headers: buildSupabaseServiceHeaders(serviceKey, { "Content-Type": "application/json" }),
            body: JSON.stringify({
              app_metadata: {
                ...(targetUser.app_metadata ?? {}),
                telegram_chat_id: chatId || null,
                telegram_otp_pending: null,
              },
            }),
          });
          if (!updateRes.ok) {
            const errBody = (await updateRes.json().catch(() => null)) as {
              message?: string;
              msg?: string;
            } | null;
            res.status(400).json({
              status: "error",
              message: errBody?.message ?? errBody?.msg ?? "Could not save Telegram Chat ID in Supabase.",
            });
            return;
          }
          fallbackTelegramChatIds.delete(email);
          res.json({
            status: "success",
            telegram_chat_id: chatId || null,
            persistence: "supabase",
          });
          return;
        }
      } catch {
        res.status(502).json({
          status: "error",
          message: "Failed to communicate with Supabase Auth Admin API.",
        });
        return;
      }
    }

    if (chatId) {
      fallbackTelegramChatIds.set(email, chatId);
    } else {
      fallbackTelegramChatIds.delete(email);
    }
    res.json({
      status: "success",
      telegram_chat_id: chatId || null,
      persistence: "session",
    });
  });

  app.post("/api/admin/telegram-test", requireAdmin, async (req: Request, res: Response) => {
    const botToken = getTelegramBotToken();
    if (!botToken) {
      res.status(503).json({
        status: "error",
        message: "TELEGRAM_BOT_TOKEN is not configured in server environment variables.",
      });
      return;
    }

    const chatId = typeof req.body?.chatId === "string" ? req.body.chatId.trim() : "";
    if (!isValidTelegramChatId(chatId)) {
      res.status(400).json({
        status: "error",
        message: "Enter a valid numeric Telegram Chat ID (e.g. 123456789).",
      });
      return;
    }

    const tg = await callTelegramBotApi(botToken, "sendMessage", {
      chat_id: chatId,
      text: "REZZEXLICENCEDASHBOARD Test Message\n\nTelegram Bot OTP delivery is connected and working for this Chat ID.",
    });

    if (!tg.ok) {
      res.status(502).json({
        status: "error",
        message: tg.message ?? "Could not send test message to Telegram.",
      });
      return;
    }

    res.json({ status: "success" });
  });

  app.post(
    "/api/admin/supabase-users/:userId/telegram",
    requireAdmin,
    async (req: AuthenticatedRequest, res: Response) => {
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
      const chatId = typeof req.body?.chatId === "string" ? req.body.chatId.trim() : "";
      if (!/^[0-9a-fA-F-]{36}$/.test(userId)) {
        res.status(400).json({ status: "error", message: "Invalid user ID." });
        return;
      }
      if (chatId && !isValidTelegramChatId(chatId)) {
        res.status(400).json({
          status: "error",
          message: "Telegram Chat ID must be a numeric ID (5 to 20 digits, e.g. 123456789).",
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
        const isTargetAdmin = isProtectedAdminAccount(
          target.email,
          target.app_metadata,
          target.user_metadata,
        );
        const isSelf =
          Boolean(target.email) &&
          target.email!.toLowerCase() === (req.sessionUser?.email ?? "").toLowerCase();

        if (isTargetAdmin && !isSelf) {
          res.status(403).json({
            status: "error",
            message: "Cannot modify another administrator account.",
          });
          return;
        }

        const nextAppMeta: Record<string, unknown> = {
          ...(target.app_metadata ?? {}),
          telegram_chat_id: chatId || null,
          telegram_otp_pending: null,
        };

        const updateRes = await fetch(`${supabaseUrl}/auth/v1/admin/users/${userId}`, {
          method: "PUT",
          headers: buildSupabaseServiceHeaders(serviceKey, { "Content-Type": "application/json" }),
          body: JSON.stringify({ app_metadata: nextAppMeta }),
        });

        if (!updateRes.ok) {
          const errBody = (await updateRes.json().catch(() => null)) as {
            message?: string;
            msg?: string;
          } | null;
          res.status(400).json({
            status: "error",
            message: errBody?.message ?? errBody?.msg ?? "Could not update Telegram Chat ID.",
          });
          return;
        }

        res.json({
          status: "success",
          telegram_chat_id: chatId || null,
        });
      } catch {
        res.status(502).json({
          status: "error",
          message: "Failed to reach Supabase Auth Admin API.",
        });
      }
    },
  );

  // Server-enforced Supabase wallet credit/deduct with admin balance deduction
  app.post("/api/admin/wallets/adjust", requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
    const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
    const providedName = typeof req.body?.username === "string" ? req.body.username.trim() : "";
    const rawDelta = Number(req.body?.delta);

    if (!email || email.length > 120 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      res.status(400).json({ status: "error", message: "Enter a valid customer email." });
      return;
    }
    if (isProtectedAdminAccount(email) || email === req.sessionUser?.email?.toLowerCase()) {
      res.status(403).json({ status: "error", message: "Cannot adjust an administrator wallet here." });
      return;
    }
    const allowZeroInit = Boolean(req.body?.allowZeroInit);
    if (!Number.isFinite(rawDelta) || Math.abs(rawDelta) > 100000 || (!allowZeroInit && rawDelta === 0)) {
      res.status(400).json({ status: "error", message: "Provide a valid non-zero USDT amount." });
      return;
    }

    const delta = roundUsdt(rawDelta);
    if (!allowZeroInit && delta === 0) {
      res.status(400).json({ status: "error", message: "USDT amount is too small." });
      return;
    }

    const { supabaseUrl, supabaseAnonKey } = getSupabaseServerConfig();
    const serviceKey = getSupabaseServiceRoleKey();
    const adminToken = req.sessionUser?.token;
    if (!supabaseUrl || (!serviceKey && (!adminToken || !supabaseAnonKey))) {
      res.status(503).json({
        status: "error",
        message: "Supabase wallet configuration is missing on the server.",
      });
      return;
    }

    const readHeaders: Record<string, string> = serviceKey
      ? buildSupabaseServiceHeaders(serviceKey, { Accept: "application/json" })
      : {
          Authorization: `Bearer ${adminToken!}`,
          apikey: supabaseAnonKey,
          Accept: "application/json",
        };
    const writeHeaders: Record<string, string> = serviceKey
      ? buildSupabaseServiceHeaders(serviceKey, {
          "Content-Type": "application/json",
          Prefer: "resolution=merge-duplicates",
        })
      : {
          Authorization: `Bearer ${adminToken!}`,
          apikey: supabaseAnonKey,
          "Content-Type": "application/json",
          Prefer: "resolution=merge-duplicates",
        };

    try {
      const snapshot = await computeAdminBalanceSnapshot(adminToken);
      if (delta > 0) {
        if (!snapshot.upstreamOk) {
          res.status(400).json({
            status: "error",
            message:
              snapshot.upstreamBalanceResponse.message ??
              "Upstream admin balance is unavailable ($0.00 USDT). Cannot add customer balance right now.",
          });
          return;
        }
        if (delta > snapshot.availableAdminUsdt) {
          res.status(400).json({
            status: "error",
            code: "INSUFFICIENT_ADMIN_BALANCE",
            message: `Insufficient admin USDT balance. Available: $${snapshot.availableAdminUsdt.toFixed(2)} USDT, requested: $${delta.toFixed(2)} USDT.`,
          });
          return;
        }
      }

      const existingRes = await fetch(
        `${supabaseUrl}/rest/v1/wallets?email=ilike.${encodeURIComponent(email)}&select=email,username,balance&limit=1`,
        { headers: readHeaders },
      );
      if (!existingRes.ok) {
        const errBody = (await existingRes.json().catch(() => null)) as {
          code?: string;
          message?: string;
        } | null;
        res.status(400).json({
          status: "error",
          code: errBody?.code,
          message: errBody?.message ?? "Could not read customer wallet from Supabase.",
        });
        return;
      }

      const rows = (await existingRes.json().catch(() => [])) as Array<{
        email?: string;
        username?: string;
        balance?: unknown;
      }>;
      const existing = Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
      const currentBal =
        existing && Number.isFinite(Number(existing.balance))
          ? roundUsdt(Math.max(0, Number(existing.balance)))
          : 0;
      const nextBalance = Math.max(0, roundUsdt(currentBal + delta));
      const actualChange = roundUsdt(nextBalance - currentBal);
      const displayName =
        providedName ||
        (typeof existing?.username === "string" && existing.username.trim()
          ? existing.username.trim()
          : email.split("@")[0] || "customer");

      const upsertRes = await fetch(`${supabaseUrl}/rest/v1/wallets?on_conflict=email`, {
        method: "POST",
        headers: writeHeaders,
        body: JSON.stringify({
          email,
          username: displayName,
          balance: nextBalance,
          updated_at: new Date().toISOString(),
        }),
      });

      if (!upsertRes.ok) {
        const errBody = (await upsertRes.json().catch(() => null)) as {
          code?: string;
          message?: string;
        } | null;
        res.status(400).json({
          status: "error",
          code: errBody?.code,
          message: errBody?.message ?? "Could not update customer wallet in Supabase.",
        });
        return;
      }

      const adminBalance = snapshot.upstreamOk
        ? Math.max(0, roundUsdt(snapshot.availableAdminUsdt - actualChange))
        : 0;

      res.json({
        status: "success",
        email,
        balance: nextBalance,
        adminBalance,
      });
    } catch {
      res.status(502).json({
        status: "error",
        message: "Failed to communicate with Supabase wallets table.",
      });
    }
  });

  app.post("/api/admin/customers", requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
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

    const roundedInit = roundUsdt(initialBalance);
    const snapshot = await computeAdminBalanceSnapshot(req.sessionUser?.token);
    if (roundedInit > 0) {
      if (!snapshot.upstreamOk) {
        res.status(400).json({
          status: "error",
          message:
            snapshot.upstreamBalanceResponse.message ??
            "Upstream admin balance is unavailable ($0.00 USDT). Cannot allocate USDT right now.",
        });
        return;
      }
      if (roundedInit > snapshot.availableAdminUsdt) {
        res.status(400).json({
          status: "error",
          code: "INSUFFICIENT_ADMIN_BALANCE",
          message: `Insufficient admin USDT balance. Available: $${snapshot.availableAdminUsdt.toFixed(2)} USDT, requested: $${roundedInit.toFixed(2)} USDT.`,
        });
        return;
      }
    }

    const { salt, hash } = hashSecret(password);
    const record: CustomerRecord = {
      username: rawUser,
      salt,
      passwordHash: hash,
      balance: roundedInit,
      createdAt: new Date().toISOString(),
    };
    customers.set(key, record);

    res.json({
      status: "success",
      adminBalance: Math.max(0, roundUsdt(snapshot.availableAdminUsdt - roundedInit)),
      customer: {
        username: record.username,
        balance: record.balance,
        created_at: record.createdAt,
        orders_count: 0,
      },
    });
  });

  app.post("/api/admin/customers/credit", requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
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

    const roundedAmount = roundUsdt(amount);
    const snapshot = await computeAdminBalanceSnapshot(req.sessionUser?.token);
    if (roundedAmount > 0) {
      if (!snapshot.upstreamOk) {
        res.status(400).json({
          status: "error",
          message:
            snapshot.upstreamBalanceResponse.message ??
            "Upstream admin balance is unavailable ($0.00 USDT). Cannot add balance right now.",
        });
        return;
      }
      if (roundedAmount > snapshot.availableAdminUsdt) {
        res.status(400).json({
          status: "error",
          code: "INSUFFICIENT_ADMIN_BALANCE",
          message: `Insufficient admin USDT balance. Available: $${snapshot.availableAdminUsdt.toFixed(2)} USDT, requested: $${roundedAmount.toFixed(2)} USDT.`,
        });
        return;
      }
    }

    const previousBal = record.balance;
    record.balance = roundUsdt(Math.max(0, record.balance + roundedAmount));
    const actualChange = roundUsdt(record.balance - previousBal);
    const adminBalance = snapshot.upstreamOk
      ? Math.max(0, roundUsdt(snapshot.availableAdminUsdt - actualChange))
      : 0;

    res.json({
      status: "success",
      username: record.username,
      balance: record.balance,
      adminBalance,
    });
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
