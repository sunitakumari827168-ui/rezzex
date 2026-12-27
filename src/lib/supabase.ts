import { createClient, type Session, type SupabaseClient } from "@supabase/supabase-js";
import type { AuthUser } from "../types/reseller";

const DEFAULT_AUTH_DOMAIN = "rezzex.top";

export const ADMIN_EMAILS = new Set([
  "atulay@rezzex.top",
  "sunitakumari827168@gmail.com",
]);

export interface SupabaseWalletRow {
  email: string;
  username: string;
  balance: number;
  updated_at: string;
}

export const WALLETS_SETUP_SQL = `create table if not exists public.wallets (
  email text primary key,
  username text not null default '',
  balance numeric(12, 2) not null default 0 check (balance >= 0),
  updated_at timestamptz not null default now()
);

grant usage on schema public to anon, authenticated, service_role;
grant select, insert, update, delete on table public.wallets to authenticated;
grant all privileges on table public.wallets to service_role;

alter table public.wallets enable row level security;

drop policy if exists "wallets_select_policy" on public.wallets;
create policy "wallets_select_policy" on public.wallets
  for select to authenticated
  using (
    lower(email) = lower(auth.jwt() ->> 'email')
    or lower(coalesce(auth.jwt() ->> 'email', '')) in ('atulay@rezzex.top', 'sunitakumari827168@gmail.com')
    or (auth.jwt() -> 'app_metadata' ->> 'role') = 'admin'
  );

drop policy if exists "wallets_admin_write_policy" on public.wallets;
create policy "wallets_admin_write_policy" on public.wallets
  for all to authenticated
  using (
    lower(coalesce(auth.jwt() ->> 'email', '')) in ('atulay@rezzex.top', 'sunitakumari827168@gmail.com')
    or (auth.jwt() -> 'app_metadata' ->> 'role') = 'admin'
  )
  with check (
    lower(coalesce(auth.jwt() ->> 'email', '')) in ('atulay@rezzex.top', 'sunitakumari827168@gmail.com')
    or (auth.jwt() -> 'app_metadata' ->> 'role') = 'admin'
  );

create or replace function public.deduct_my_wallet(p_amount numeric)
returns numeric
language plpgsql
security definer
set search_path = public
as $$
declare
  v_email text;
  v_balance numeric;
begin
  v_email := lower(coalesce(auth.jwt() ->> 'email', ''));
  if v_email = '' then
    raise exception 'Not authenticated';
  end if;
  if p_amount < 0 then
    raise exception 'Invalid amount';
  end if;

  select balance into v_balance from public.wallets where lower(email) = v_email for update;
  if not found then
    return 0;
  end if;
  if p_amount = 0 then
    return v_balance;
  end if;
  if v_balance < p_amount then
    raise exception 'Insufficient wallet balance';
  end if;

  update public.wallets
    set balance = round((v_balance - p_amount)::numeric, 2),
        updated_at = now()
    where lower(email) = v_email
    returning balance into v_balance;
  return v_balance;
end;
$$;

grant execute on function public.deduct_my_wallet(numeric) to authenticated;

create table if not exists public.license_orders (
  order_id text primary key,
  product_id integer not null default 0,
  product_name text not null,
  duration text not null,
  quantity integer not null default 1,
  android_id text,
  key text not null,
  keys jsonb not null default '[]'::jsonb,
  unit_price numeric(12, 2) not null default 0,
  total_price numeric(12, 2) not null default 0,
  owner_username text not null,
  owner_email text not null default '',
  source text not null default 'customer',
  created_at timestamptz not null default now()
);

create index if not exists idx_license_orders_created_at on public.license_orders (created_at desc);
create index if not exists idx_license_orders_owner_username on public.license_orders (lower(owner_username));

grant select, insert, update, delete on table public.license_orders to authenticated;
grant all privileges on table public.license_orders to service_role;

alter table public.license_orders enable row level security;

drop policy if exists "license_orders_select_policy" on public.license_orders;
create policy "license_orders_select_policy" on public.license_orders
  for select to authenticated
  using (
    lower(owner_email) = lower(auth.jwt() ->> 'email')
    or lower(coalesce(auth.jwt() ->> 'email', '')) in ('atulay@rezzex.top', 'sunitakumari827168@gmail.com')
    or (auth.jwt() -> 'app_metadata' ->> 'role') = 'admin'
  );

create table if not exists public.app_settings (
  id text primary key,
  config jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

grant select, insert, update, delete on table public.app_settings to authenticated;
grant all privileges on table public.app_settings to service_role;

alter table public.app_settings enable row level security;

drop policy if exists "app_settings_admin_policy" on public.app_settings;
create policy "app_settings_admin_policy" on public.app_settings
  for all to authenticated
  using (
    lower(coalesce(auth.jwt() ->> 'email', '')) in ('atulay@rezzex.top', 'sunitakumari827168@gmail.com')
    or (auth.jwt() -> 'app_metadata' ->> 'role') = 'admin'
  )
  with check (
    lower(coalesce(auth.jwt() ->> 'email', '')) in ('atulay@rezzex.top', 'sunitakumari827168@gmail.com')
    or (auth.jwt() -> 'app_metadata' ->> 'role') = 'admin'
  );

create table if not exists public.wallet_topups (
  order_id text primary key,
  user_email text not null,
  username text not null default '',
  amount_inr numeric(12, 2) not null check (amount_inr > 0),
  payable_amount numeric(12, 2) not null default 0,
  credit_usd numeric(12, 2) not null check (credit_usd > 0),
  status text not null default 'pending' check (status in ('pending', 'credited', 'failed')),
  utr text,
  upi_id text,
  qr_url text,
  upi_intent text,
  checkout_url text,
  credited_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists idx_wallet_topups_user_email on public.wallet_topups (lower(user_email), created_at desc);

grant select on table public.wallet_topups to authenticated;
grant all privileges on table public.wallet_topups to service_role;

alter table public.wallet_topups enable row level security;

drop policy if exists "wallet_topups_select_policy" on public.wallet_topups;
create policy "wallet_topups_select_policy" on public.wallet_topups
  for select to authenticated
  using (
    lower(user_email) = lower(auth.jwt() ->> 'email')
    or lower(coalesce(auth.jwt() ->> 'email', '')) in ('atulay@rezzex.top', 'sunitakumari827168@gmail.com')
    or (auth.jwt() -> 'app_metadata' ->> 'role') = 'admin'
  );`;

function readEnvUrl(): string {
  return String(import.meta.env.VITE_SUPABASE_URL ?? "").trim().replace(/\/+$/, "");
}

function readEnvAnonKey(): string {
  return String(import.meta.env.VITE_SUPABASE_ANON_KEY ?? "").trim();
}

export function getAuthDomain(): string {
  return String(import.meta.env.VITE_SUPABASE_AUTH_DOMAIN ?? DEFAULT_AUTH_DOMAIN)
    .trim()
    .toLowerCase();
}

export function resolveLoginEmail(identifier: string): string {
  const clean = identifier.trim().toLowerCase();
  if (!clean) return "";
  if (clean.includes("@")) return clean;
  return `${clean}@${getAuthDomain()}`;
}

export function isAdminEmail(email?: string | null): boolean {
  if (!email) return false;
  return ADMIN_EMAILS.has(email.trim().toLowerCase());
}

const initialUrl = readEnvUrl();
const initialAnonKey = readEnvAnonKey();

export let supabase: SupabaseClient | null =
  initialUrl && initialAnonKey ? createClient(initialUrl, initialAnonKey) : null;

export async function ensureSupabaseClient(): Promise<SupabaseClient | null> {
  if (supabase) return supabase;
  const url = readEnvUrl();
  const anonKey = readEnvAnonKey();
  if (url && anonKey) {
    supabase = createClient(url, anonKey);
    return supabase;
  }
  return null;
}

export function getJwtIssuedAtMs(token?: string | null): number | null {
  if (!token) return null;
  try {
    const parts = token.split(".");
    if (parts.length < 2) return null;
    const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    const payload = JSON.parse(atob(padded)) as { iat?: number };
    return typeof payload.iat === "number" ? payload.iat * 1000 : null;
  } catch {
    return null;
  }
}

export function mapSupabaseSessionToUser(session: Session): AuthUser {
  const email = (session.user.email ?? "").trim().toLowerCase();
  const metaRole = session.user.app_metadata?.role;
  const isAdmin = metaRole === "admin" || isAdminEmail(email);
  const metaUsername =
    (typeof session.user.user_metadata?.username === "string" &&
      session.user.user_metadata.username.trim()) ||
    (email ? email.split("@")[0] : "user");
  const rawBal = Number(session.user.app_metadata?.balance ?? 0);
  return {
    username: metaUsername,
    role: isAdmin ? "admin" : "customer",
    balance: Number.isFinite(rawBal) && rawBal >= 0 ? Math.round(rawBal * 100) / 100 : 0,
  };
}

export async function fetchSupabaseWalletBalance(
  client: SupabaseClient,
  email?: string | null,
): Promise<number | null> {
  if (!email) return null;
  try {
    const { data, error } = await client
      .from("wallets")
      .select("balance")
      .eq("email", email.trim().toLowerCase())
      .maybeSingle();
    if (error || !data) return null;
    const num = Number(data.balance);
    return Number.isFinite(num) ? Math.round(num * 100) / 100 : null;
  } catch {
    return null;
  }
}

export function isMissingWalletsTableError(err: { code?: string; message?: string } | null): boolean {
  if (!err) return false;
  const msg = String(err.message ?? "").toLowerCase();
  return (
    err.code === "42P01" ||
    err.code === "42883" ||
    err.code === "PGRST205" ||
    err.code === "PGRST202" ||
    msg.includes("does not exist") ||
    msg.includes("permission denied") ||
    msg.includes("could not find the table") ||
    msg.includes("could not find the function")
  );
}

export function formatSupabaseAuthError(message?: string, identifier?: string): string {
  const raw = String(message ?? "").trim();
  const lower = raw.toLowerCase();
  if (lower.includes("invalid login credentials")) {
    return identifier
      ? `Invalid username/email or password for "${identifier}".`
      : "Invalid username/email or password.";
  }
  if (lower.includes("email not confirmed")) {
    return "Email is not confirmed yet in Supabase Authentication.";
  }
  if (lower.includes("rate limit")) {
    return "Supabase email/auth rate limit reached. Wait a few minutes and try again.";
  }
  return raw || "Authentication failed. Please check your credentials.";
}
