import { createClient, type Session, type SupabaseClient } from "@supabase/supabase-js";
import type { AuthUser } from "../types/reseller";

const supabaseUrl = (import.meta.env.VITE_SUPABASE_URL ?? "").trim();
const supabaseAnonKey = (import.meta.env.VITE_SUPABASE_ANON_KEY ?? "").trim();
const authDomain = (import.meta.env.VITE_SUPABASE_AUTH_DOMAIN ?? "rezzex.local").trim() || "rezzex.local";

export const isSupabaseConfigured = Boolean(supabaseUrl && supabaseAnonKey);

export const supabase: SupabaseClient | null = isSupabaseConfigured
  ? createClient(supabaseUrl, supabaseAnonKey, {
      auth: {
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: true,
      },
    })
  : null;

export function resolveLoginEmail(identifier: string): string {
  const cleaned = identifier.trim();
  if (!cleaned) return "";
  if (cleaned.includes("@")) return cleaned;
  return `${cleaned.toLowerCase()}@${authDomain}`;
}

export function mapSupabaseSessionToUser(session: Session): AuthUser {
  const sbUser = session.user;
  const metaUsername =
    typeof sbUser.user_metadata?.username === "string"
      ? sbUser.user_metadata.username.trim()
      : "";
  const emailLocal = sbUser.email ? sbUser.email.split("@")[0] : "";
  const username = metaUsername || emailLocal || "user";

  const appRole = sbUser.app_metadata?.role;
  const userRole = sbUser.user_metadata?.role;
  const isAdmin =
    appRole === "admin" ||
    userRole === "admin" ||
    username.toLowerCase() === "atulay";

  const rawBalance = Number(sbUser.user_metadata?.balance);
  const balance = Number.isFinite(rawBalance) && rawBalance >= 0 ? Math.round(rawBalance * 100) / 100 : 0;

  return {
    username,
    role: isAdmin ? "admin" : "customer",
    balance,
  };
}

export function formatSupabaseAuthError(message?: string): string {
  const raw = (message ?? "").trim();
  if (!raw) {
    return "Unable to sign in. Check your credentials and try again.";
  }
  const lower = raw.toLowerCase();
  if (lower.includes("invalid login credentials")) {
    return "Invalid email/username or password.";
  }
  if (lower.includes("email not confirmed")) {
    return "Email address is not confirmed yet. Check your inbox or ask your administrator.";
  }
  if (lower.includes("too many requests") || lower.includes("rate limit")) {
    return "Too many sign-in attempts. Please wait a moment and try again.";
  }
  if (lower.includes("failed to fetch") || lower.includes("network")) {
    return "Unable to reach Supabase authentication. Check your connection and try again.";
  }
  return raw;
}
