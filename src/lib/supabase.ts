import { createClient, type Session, type SupabaseClient } from "@supabase/supabase-js";
import type { AuthUser } from "../types/reseller";

const buildTimeUrl = (import.meta.env.VITE_SUPABASE_URL ?? "").trim().replace(/\/+$/, "");
const buildTimeAnonKey = (import.meta.env.VITE_SUPABASE_ANON_KEY ?? "").trim();
const authDomain =
  (import.meta.env.VITE_SUPABASE_AUTH_DOMAIN ?? "rezzex.local").trim() || "rezzex.local";

export interface SupabaseWalletRow {
  email: string;
  username: string;
  balance: number;
  updated_at: string;
}

export const WALLETS_SETUP_SQL = `create table if not exists public.wallets (
  email text primary key,
  username text not null,
  balance numeric(12, 2) not null default 0 check (balance >= 0),
  updated_at timestamptz not null default now()
);

grant usage on schema public to authenticated;
grant select, insert, update, delete on table public.wallets to authenticated;

alter table public.wallets enable row level security;

drop policy if exists "Users read own wallet" on public.wallets;
create policy "Users read own wallet"
on public.wallets for select
to authenticated
using (lower(email) = lower(coalesce(auth.jwt() ->> 'email', '')));

drop policy if exists "Admin manages all wallets" on public.wallets;
create policy "Admin manages all wallets"
on public.wallets for all
to authenticated
using (
  lower(coalesce(auth.jwt() ->> 'email', '')) = 'atulay@rezzex.local'
  or lower(coalesce(auth.jwt() ->> 'email', '')) like 'atulay@%'
  or coalesce(auth.jwt() -> 'app_metadata' ->> 'role', '') = 'admin'
)
with check (
  lower(coalesce(auth.jwt() ->> 'email', '')) = 'atulay@rezzex.local'
  or lower(coalesce(auth.jwt() ->> 'email', '')) like 'atulay@%'
  or coalesce(auth.jwt() -> 'app_metadata' ->> 'role', '') = 'admin'
);

create or replace function public.deduct_my_wallet(p_amount numeric)
returns numeric
language plpgsql
security definer
set search_path = public
as $$
declare
  v_email text := lower(coalesce(auth.jwt() ->> 'email', ''));
  v_new_balance numeric(12, 2);
begin
  if p_amount is null or p_amount <= 0 then
    raise exception 'Invalid deduction amount';
  end if;

  update public.wallets
  set balance = round((balance - p_amount)::numeric, 2),
      updated_at = now()
  where lower(email) = v_email
    and balance >= p_amount
  returning balance into v_new_balance;

  if v_new_balance is null then
    raise exception 'Insufficient wallet balance';
  end if;

  return v_new_balance;
end;
$$;

grant execute on function public.deduct_my_wallet(numeric) to authenticated;`;

function createResilientSupabaseFetch(baseUrl: string): typeof fetch {
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    try {
      return await fetch(input, init);
    } catch (directErr) {
      const rawUrl =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;

      if (baseUrl && rawUrl.startsWith(baseUrl)) {
        const subPath = rawUrl.slice(baseUrl.length);
        if (subPath.startsWith("/auth/v1/") || subPath.startsWith("/rest/v1/")) {
          const proxyRes = await fetch(`/api/supabase-proxy${subPath}`, init);
          const contentType = (proxyRes.headers.get("content-type") ?? "").toLowerCase();
          if (!contentType.includes("text/html")) {
            return proxyRes;
          }
        }
      }
      throw directErr;
    }
  };
}

function buildClient(url: string, anonKey: string): SupabaseClient {
  return createClient(url, anonKey, {
    global: {
      fetch: createResilientSupabaseFetch(url),
    },
    auth: {
      persistSession: true,
      autoRefreshToken: false,
      detectSessionInUrl: true,
    },
  });
}

export let supabase: SupabaseClient | null =
  buildTimeUrl && buildTimeAnonKey ? buildClient(buildTimeUrl, buildTimeAnonKey) : null;

export function isSupabaseConfigured(): boolean {
  return Boolean(supabase);
}

export async function ensureSupabaseClient(): Promise<SupabaseClient | null> {
  if (supabase) return supabase;
  try {
    const res = await fetch("/api/auth/config", { headers: { Accept: "application/json" } });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      supabaseUrl?: string;
      supabaseAnonKey?: string;
    };
    const url = (data.supabaseUrl ?? "").trim().replace(/\/+$/, "");
    const key = (data.supabaseAnonKey ?? "").trim();
    if (!url || !key) return null;
    supabase = buildClient(url, key);
    return supabase;
  } catch {
    return null;
  }
}

export function resolveLoginEmail(identifier: string): string {
  const cleaned = identifier.trim();
  if (!cleaned) return "";
  if (cleaned.includes("@")) return cleaned.toLowerCase();
  return `${cleaned.toLowerCase()}@${authDomain}`;
}

export function getJwtIssuedAtMs(token?: string | null): number | null {
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const pad = b64.length % 4 === 0 ? "" : "=".repeat(4 - (b64.length % 4));
    const json = JSON.parse(atob(b64 + pad)) as { iat?: unknown };
    return typeof json.iat === "number" && Number.isFinite(json.iat) ? json.iat * 1000 : null;
  } catch {
    return null;
  }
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
  const balance =
    Number.isFinite(rawBalance) && rawBalance >= 0 ? Math.round(rawBalance * 100) / 100 : 0;

  return {
    username,
    role: isAdmin ? "admin" : "customer",
    balance,
  };
}

export async function fetchSupabaseWalletBalance(
  client: SupabaseClient,
  email?: string | null,
): Promise<number | null> {
  const normalized = (email ?? "").trim().toLowerCase();
  if (!normalized) return null;
  try {
    const { data, error } = await client
      .from("wallets")
      .select("balance")
      .ilike("email", normalized)
      .maybeSingle();
    if (error || !data) return null;
    const num = Number(data.balance);
    return Number.isFinite(num) && num >= 0 ? Math.round(num * 100) / 100 : null;
  } catch {
    return null;
  }
}

export function isMissingWalletsTableError(err: { code?: string; message?: string } | null): boolean {
  if (!err) return false;
  const code = (err.code ?? "").toUpperCase();
  const msg = (err.message ?? "").toLowerCase();
  return (
    code === "42P01" ||
    code === "PGRST205" ||
    code === "PGRST202" ||
    code === "42501" ||
    msg.includes("does not exist") ||
    msg.includes("could not find the table") ||
    msg.includes("could not find the function") ||
    msg.includes("permission denied")
  );
}

export function formatSupabaseAuthError(message?: string, identifier?: string): string {
  const raw = (message ?? "").trim();
  if (!raw) {
    return "Unable to sign in. Check your credentials and try again.";
  }
  const lower = raw.toLowerCase();
  if (lower.includes("invalid login credentials")) {
    const trimmedId = (identifier ?? "").trim();
    const targetEmail = trimmedId ? resolveLoginEmail(trimmedId) : "";
    if (trimmedId && !trimmedId.includes("@")) {
      return `No matching user found for "${targetEmail}". Sign in with an existing Supabase email, or add "${targetEmail}" in Supabase Dashboard > Authentication > Users (with Auto Confirm enabled).`;
    }
    return `Invalid email or password for "${targetEmail || "this account"}". Verify the password or add this user (with Auto Confirm enabled) in Supabase Dashboard > Authentication > Users.`;
  }
  if (lower.includes("email not confirmed")) {
    return "Email address is not confirmed in Supabase. Confirm the user in Supabase Authentication > Users and try again.";
  }
  if (lower.includes("invalid api key") || lower.includes("apikey")) {
    return "Supabase rejected the project URL or anon key. Verify VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY.";
  }
  if (lower.includes("too many requests") || lower.includes("rate limit")) {
    return "Too many sign-in attempts. Please wait a moment and try again.";
  }
  if (lower.includes("failed to fetch") || lower.includes("network")) {
    return "Unable to reach Supabase authentication. Some ISPs block supabase.co—try switching network/DNS (e.g. 1.1.1.1) or redeploying with proxy support, and verify VITE_SUPABASE_URL.";
  }
  return raw;
}
