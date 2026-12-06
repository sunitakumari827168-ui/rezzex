import { useCallback, useEffect, useState } from "react";
import {
  Ban,
  Check,
  CheckCircle2,
  Copy,
  Database,
  KeyRound,
  Minus,
  Plus,
  RefreshCw,
  Shield,
  Trash2,
  UserPlus,
} from "lucide-react";
import {
  ensureSupabaseClient,
  isMissingWalletsTableError,
  resolveLoginEmail,
  WALLETS_SETUP_SQL,
  type SupabaseWalletRow,
} from "../lib/supabase";
import type {
  AdminProductItem,
  BalanceResponse,
  CustomerSummary,
  DeliveredOrder,
} from "../types/reseller";

interface AdminPanelViewProps {
  authToken: string;
  onUnauthorized: () => void;
  onCatalogChanged: () => void;
}

interface SupabaseAdminUser {
  id: string;
  email: string;
  username: string;
  role: "admin" | "customer";
  balance: number;
  banned: boolean;
  created_at: string;
  last_sign_in_at?: string | null;
}

interface AdminOverviewResponse {
  status: "success" | "error";
  message?: string;
  configured: boolean;
  supabaseAdminEnabled?: boolean;
  resellerBalance: BalanceResponse;
  resellerBalanceUsdt: number;
  rateMultiplier: number;
  markupPercent: number;
  inrPerUsdt: number;
  storefrontEnabled: boolean;
  productsCount: number;
  catalogProducts: AdminProductItem[];
  customers: CustomerSummary[];
  orders: DeliveredOrder[];
}

async function parseJsonSafe<T>(res: Response): Promise<T | null> {
  const raw = await res.text();
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export function AdminPanelView({
  authToken,
  onUnauthorized,
  onCatalogChanged,
}: AdminPanelViewProps) {
  const [overview, setOverview] = useState<AdminOverviewResponse | null>(null);
  const [backendAvailable, setBackendAvailable] = useState<boolean>(true);
  const [loadingOverview, setLoadingOverview] = useState(false);
  const [overviewError, setOverviewError] = useState<string | null>(null);

  // Supabase persistent wallets & direct auth users state
  const [sbWallets, setSbWallets] = useState<SupabaseWalletRow[]>([]);
  const [sbUsers, setSbUsers] = useState<SupabaseAdminUser[]>([]);
  const [sbAdminEnabled, setSbAdminEnabled] = useState<boolean>(false);
  const [sbWalletsReady, setSbWalletsReady] = useState<boolean>(false);
  const [sbNeedsSetup, setSbNeedsSetup] = useState<boolean>(false);
  const [sbError, setSbError] = useState<string | null>(null);
  const [copiedSql, setCopiedSql] = useState<boolean>(false);

  // Add / create customer & top-up wallet form
  const [newUsername, setNewUsername] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [newBalanceUsdt, setNewBalanceUsdt] = useState("10");
  const [creatingCustomer, setCreatingCustomer] = useState(false);
  const [creditAmounts, setCreditAmounts] = useState<Record<string, string>>({});

  // Inline user management controls (password reset & delete confirmation)
  const [resettingUserId, setResettingUserId] = useState<string | null>(null);
  const [resetPasswordValue, setResetPasswordValue] = useState("");
  const [confirmDeleteUserId, setConfirmDeleteUserId] = useState<string | null>(null);
  const [busyUserId, setBusyUserId] = useState<string | null>(null);

  // Pricing & storefront controls
  const [multiplierInput, setMultiplierInput] = useState("4");
  const [markupInput, setMarkupInput] = useState("0");
  const [rateInput, setRateInput] = useState("100");
  const [savingMultiplier, setSavingMultiplier] = useState(false);
  const [savingMarkup, setSavingMarkup] = useState(false);
  const [savingRate, setSavingRate] = useState(false);
  const [togglingStore, setTogglingStore] = useState(false);
  const [togglingProductId, setTogglingProductId] = useState<number | null>(null);
  const [copiedOrderId, setCopiedOrderId] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);

  const loadSupabaseWallets = useCallback(async () => {
    const client = await ensureSupabaseClient();
    if (!client) return;

    setSbError(null);
    const { data, error } = await client
      .from("wallets")
      .select("email, username, balance, updated_at")
      .order("updated_at", { ascending: false });

    if (error) {
      if (isMissingWalletsTableError(error)) {
        setSbNeedsSetup(true);
        setSbWalletsReady(false);
        if ((error.message ?? "").toLowerCase().includes("permission denied")) {
          setSbError(
            "Permission denied on table wallets. Click 'Copy SQL' below, run the updated SQL (which includes GRANT permissions) in Supabase SQL Editor, then click Recheck.",
          );
        }
      } else {
        setSbError(error.message);
        setSbWalletsReady(false);
      }
      return;
    }

    setSbWalletsReady(true);
    setSbWallets(
      (data ?? []).map((row) => ({
        email: String(row.email),
        username: String(row.username),
        balance: Math.round((Number(row.balance) || 0) * 100) / 100,
        updated_at: String(row.updated_at ?? ""),
      })),
    );

    const { error: rpcErr } = await client.rpc("deduct_my_wallet", { p_amount: 0 });
    if (rpcErr && isMissingWalletsTableError(rpcErr)) {
      setSbNeedsSetup(true);
      setSbError(
        "Wallet deduction SQL update required: Click 'Copy SQL' below, run it once in Supabase SQL Editor, then click Recheck so balances deduct automatically after key generation.",
      );
    } else {
      setSbNeedsSetup(false);
    }
  }, []);

  const loadSupabaseUsers = useCallback(async () => {
    try {
      const res = await fetch("/api/admin/supabase-users", {
        headers: { Authorization: `Bearer ${authToken}` },
      });
      if (!res.ok) return;
      const data = await parseJsonSafe<{
        status: string;
        configured?: boolean;
        users?: SupabaseAdminUser[];
      }>(res);
      if (data && data.status === "success") {
        setSbAdminEnabled(Boolean(data.configured));
        setSbUsers(Array.isArray(data.users) ? data.users : []);
      }
    } catch {
      // Non-fatal fallback to wallets table only
    }
  }, [authToken]);

  const loadOverview = useCallback(async () => {
    setLoadingOverview(true);
    setOverviewError(null);
    try {
      await Promise.all([loadSupabaseWallets(), loadSupabaseUsers()]);

      const res = await fetch("/api/admin/overview", {
        headers: { Authorization: `Bearer ${authToken}` },
      });
      const data = await parseJsonSafe<AdminOverviewResponse>(res);
      if (res.status === 401 || res.status === 403) {
        const client = await ensureSupabaseClient();
        if (client) {
          const { error: sbErr } = await client.auth.getUser();
          if (sbErr) {
            onUnauthorized();
            return;
          }
        }
        setOverviewError(
          data?.message ??
            "Backend could not verify this admin session. Check VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY in Vercel Environment Variables.",
        );
        return;
      }
      if (!data) {
        setBackendAvailable(false);
        return;
      }
      setBackendAvailable(true);
      if (!res.ok || data.status !== "success") {
        setOverviewError(data.message ?? "Unable to load admin overview.");
        return;
      }
      setOverview(data);
      if (typeof data.supabaseAdminEnabled === "boolean") {
        setSbAdminEnabled(data.supabaseAdminEnabled);
      }
      setMultiplierInput(String(data.rateMultiplier ?? 4));
      setMarkupInput(String(data.markupPercent ?? 0));
      setRateInput(String(data.inrPerUsdt ?? 100));
    } catch {
      setBackendAvailable(false);
    } finally {
      setLoadingOverview(false);
    }
  }, [authToken, loadSupabaseUsers, loadSupabaseWallets, onUnauthorized]);

  useEffect(() => {
    loadOverview();
  }, [loadOverview]);

  const handleCopySql = async () => {
    try {
      await navigator.clipboard.writeText(WALLETS_SETUP_SQL);
      setCopiedSql(true);
      setTimeout(() => setCopiedSql(false), 1800);
    } catch {
      // Clipboard blocked
    }
  };

  const handleSaveWalletOrCustomer = async (e: React.FormEvent) => {
    e.preventDefault();
    setCreatingCustomer(true);
    setActionNotice(null);
    setOverviewError(null);
    setSbError(null);

    const identifier = newUsername.trim();
    const initialBal = Math.max(0, Math.round((Number(newBalanceUsdt) || 0) * 100) / 100);
    const resolvedEmail = resolveLoginEmail(identifier);
    const existingAuthUser = sbUsers.find((u) => u.email.toLowerCase() === resolvedEmail.toLowerCase());
    const existingWallet = sbWallets.find((w) => w.email.toLowerCase() === resolvedEmail.toLowerCase());

    try {
      // 1. Direct Supabase Auth user + wallet creation when SUPABASE_SERVICE_ROLE_KEY is active and user doesn't exist yet
      if (sbAdminEnabled && !existingAuthUser && newPassword.trim().length > 0) {
        const res = await fetch("/api/admin/supabase-users", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${authToken}`,
          },
          body: JSON.stringify({
            identifier,
            password: newPassword,
            balance: initialBal,
          }),
        });
        const data = await parseJsonSafe<{
          status: string;
          message?: string;
          walletSynced?: boolean;
          user?: SupabaseAdminUser;
        }>(res);

        if (!res.ok || !data || data.status !== "success") {
          setSbError(data?.message ?? "Could not create Supabase customer account.");
          return;
        }

        setNewUsername("");
        setNewPassword("");
        setNewBalanceUsdt("10");
        setActionNotice(
          `Created login "${data.user?.email ?? resolvedEmail}" with $${initialBal.toFixed(2)} USDT${
            data.walletSynced === false ? " (run wallet SQL setup to enable balance sync)." : "."
          }`,
        );
        await Promise.all([loadSupabaseUsers(), loadSupabaseWallets()]);
        return;
      }

      // 2. Top up / create persistent wallet row for existing customer
      const client = await ensureSupabaseClient();
      if (client && sbWalletsReady && identifier) {
        const displayName =
          existingAuthUser?.username ||
          existingWallet?.username ||
          (identifier.includes("@") ? identifier.split("@")[0] : identifier);
        const currentBal = existingWallet?.balance ?? existingAuthUser?.balance ?? 0;
        const nextBalance = Math.round((currentBal + initialBal) * 100) / 100;

        const { error } = await client.from("wallets").upsert(
          {
            email: resolvedEmail,
            username: displayName,
            balance: nextBalance,
            updated_at: new Date().toISOString(),
          },
          { onConflict: "email" },
        );

        if (error) {
          setSbError(error.message);
          return;
        }

        setNewUsername("");
        setNewPassword("");
        setNewBalanceUsdt("10");
        setActionNotice(
          existingWallet || existingAuthUser
            ? `Added $${initialBal.toFixed(2)} USDT to "${resolvedEmail}" (new balance: $${nextBalance.toFixed(2)} USDT).`
            : `Created wallet for "${resolvedEmail}" with $${nextBalance.toFixed(2)} USDT.`,
        );
        await Promise.all([loadSupabaseWallets(), loadSupabaseUsers()]);
        return;
      }

      // 3. Fallback: in-memory Express customer when Supabase wallets aren't initialized
      if (backendAvailable && newPassword.length >= 6) {
        const res = await fetch("/api/admin/customers", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${authToken}`,
          },
          body: JSON.stringify({
            username: identifier.includes("@") ? identifier.split("@")[0] : identifier,
            password: newPassword,
            balance: initialBal,
          }),
        });
        const data = await parseJsonSafe<{
          status: string;
          message?: string;
          customer?: CustomerSummary;
        }>(res);
        if (data && data.status === "success" && data.customer) {
          setNewUsername("");
          setNewPassword("");
          setNewBalanceUsdt("10");
          setActionNotice(
            `Created customer "${data.customer.username}" with $${data.customer.balance.toFixed(2)} USDT.`,
          );
          loadOverview();
        } else if (data?.message) {
          setOverviewError(data.message);
        }
        return;
      }

      if (sbNeedsSetup) {
        setSbError("Run the one-time Supabase SQL setup above before topping up customer wallets.");
      } else {
        setSbError("Enter a password (minimum 6 characters) to create a new customer account.");
      }
    } catch {
      setOverviewError("Could not update customer account or wallet.");
    } finally {
      setCreatingCustomer(false);
    }
  };

  const handleAdjustSupabaseWallet = async (
    wallet: { email: string; username: string; balance: number },
    delta: number,
  ) => {
    if (!Number.isFinite(delta) || delta === 0) return;
    setActionNotice(null);
    setSbError(null);
    const client = await ensureSupabaseClient();
    if (!client) return;

    const nextBalance = Math.max(0, Math.round((wallet.balance + delta) * 100) / 100);
    const { error } = await client.from("wallets").upsert(
      {
        email: wallet.email,
        username: wallet.username,
        balance: nextBalance,
        updated_at: new Date().toISOString(),
      },
      { onConflict: "email" },
    );

    if (error) {
      setSbError(error.message);
      return;
    }

    setCreditAmounts((prev) => ({ ...prev, [wallet.email]: "" }));
    setActionNotice(
      `Updated "${wallet.email}" wallet to $${nextBalance.toFixed(2)} USDT.`,
    );
    await Promise.all([loadSupabaseWallets(), loadSupabaseUsers()]);
  };

  const handleDeleteSupabaseWallet = async (email: string) => {
    setActionNotice(null);
    setSbError(null);
    const client = await ensureSupabaseClient();
    if (!client) return;

    const { error } = await client.from("wallets").delete().eq("email", email);
    if (error) {
      setSbError(error.message);
      return;
    }
    setActionNotice(`Removed wallet "${email}".`);
    await Promise.all([loadSupabaseWallets(), loadSupabaseUsers()]);
  };

  const handleResetUserPassword = async (userId: string, email: string) => {
    if (resetPasswordValue.length < 6) {
      setSbError("New password must be at least 6 characters.");
      return;
    }
    setBusyUserId(userId);
    setSbError(null);
    setActionNotice(null);
    try {
      const res = await fetch(`/api/admin/supabase-users/${encodeURIComponent(userId)}/password`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${authToken}`,
        },
        body: JSON.stringify({ password: resetPasswordValue }),
      });
      const data = await parseJsonSafe<{ status: string; message?: string }>(res);
      if (!res.ok || !data || data.status !== "success") {
        setSbError(data?.message ?? "Could not reset customer password.");
        return;
      }
      setResettingUserId(null);
      setResetPasswordValue("");
      setActionNotice(`Password updated for "${email}".`);
    } catch {
      setSbError("Network error while resetting password.");
    } finally {
      setBusyUserId(null);
    }
  };

  const handleToggleUserBan = async (userId: string, email: string, currentlyBanned: boolean) => {
    setBusyUserId(userId);
    setSbError(null);
    setActionNotice(null);
    try {
      const res = await fetch(`/api/admin/supabase-users/${encodeURIComponent(userId)}/ban`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${authToken}`,
        },
        body: JSON.stringify({ banned: !currentlyBanned }),
      });
      const data = await parseJsonSafe<{ status: string; message?: string; banned?: boolean }>(res);
      if (!res.ok || !data || data.status !== "success") {
        setSbError(data?.message ?? "Could not update account status.");
        return;
      }
      setActionNotice(
        data.banned
          ? `Suspended login access for "${email}".`
          : `Restored login access for "${email}".`,
      );
      await loadSupabaseUsers();
    } catch {
      setSbError("Network error while updating account status.");
    } finally {
      setBusyUserId(null);
    }
  };

  const handleDeleteSupabaseUser = async (userId: string, email: string) => {
    setBusyUserId(userId);
    setSbError(null);
    setActionNotice(null);
    try {
      const res = await fetch(`/api/admin/supabase-users/${encodeURIComponent(userId)}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${authToken}` },
      });
      const data = await parseJsonSafe<{ status: string; message?: string }>(res);
      if (!res.ok || !data || data.status !== "success") {
        setSbError(data?.message ?? "Could not delete customer account.");
        return;
      }
      setConfirmDeleteUserId(null);
      setActionNotice(`Deleted login and wallet for "${email}".`);
      await Promise.all([loadSupabaseUsers(), loadSupabaseWallets()]);
    } catch {
      setSbError("Network error while deleting customer account.");
    } finally {
      setBusyUserId(null);
    }
  };

  const handleCreditCustomer = async (targetUsername: string, amount: number) => {
    if (!Number.isFinite(amount) || amount === 0) return;
    setActionNotice(null);
    setOverviewError(null);
    try {
      const res = await fetch("/api/admin/customers/credit", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${authToken}`,
        },
        body: JSON.stringify({ username: targetUsername, amount }),
      });
      const data = await parseJsonSafe<{
        status: string;
        username?: string;
        balance?: number;
        message?: string;
      }>(res);
      if (!res.ok || !data || data.status !== "success") {
        setOverviewError(data?.message ?? "Could not update customer USDT balance.");
        return;
      }
      setCreditAmounts((prev) => ({ ...prev, [targetUsername]: "" }));
      setActionNotice(
        `Updated "${data.username}" balance to $${Number(data.balance ?? 0).toFixed(2)} USDT.`,
      );
      loadOverview();
    } catch {
      setOverviewError("Network error while updating customer balance.");
    }
  };

  const handleDeleteCustomer = async (targetUsername: string) => {
    setActionNotice(null);
    setOverviewError(null);
    try {
      const res = await fetch(`/api/admin/customers/${encodeURIComponent(targetUsername)}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${authToken}` },
      });
      const data = await parseJsonSafe<{ status: string; message?: string }>(res);
      if (!res.ok || !data || data.status !== "success") {
        setOverviewError(data?.message ?? "Could not delete customer account.");
        return;
      }
      setActionNotice(`Removed customer account "${targetUsername}".`);
      loadOverview();
    } catch {
      setOverviewError("Network error while removing customer.");
    }
  };

  const handleSaveMultiplier = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingMultiplier(true);
    setActionNotice(null);
    setOverviewError(null);
    try {
      const res = await fetch("/api/admin/rate-multiplier", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${authToken}`,
        },
        body: JSON.stringify({ rateMultiplier: Number(multiplierInput) }),
      });
      const data = await parseJsonSafe<{
        status: string;
        rateMultiplier?: number;
        message?: string;
      }>(res);
      if (data?.status === "success") {
        setActionNotice(`Rate multiplier updated to ${data.rateMultiplier}x.`);
        onCatalogChanged();
        loadOverview();
      } else {
        setOverviewError(data?.message ?? "Could not update rate multiplier.");
      }
    } finally {
      setSavingMultiplier(false);
    }
  };

  const handleToggleProductVisibility = async (item: AdminProductItem) => {
    setTogglingProductId(item.pid);
    setActionNotice(null);
    setOverviewError(null);
    try {
      const nextHidden = !item.hidden;
      const res = await fetch("/api/admin/products/visibility", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${authToken}`,
        },
        body: JSON.stringify({ productId: item.pid, hidden: nextHidden }),
      });
      const data = await parseJsonSafe<{ status: string; message?: string }>(res);
      if (data?.status === "success") {
        setActionNotice(
          nextHidden
            ? `Removed "${item.name}" (PID ${item.pid}) from storefront catalog.`
            : `Restored "${item.name}" (PID ${item.pid}) to storefront catalog.`,
        );
        onCatalogChanged();
        loadOverview();
      } else {
        setOverviewError(data?.message ?? "Could not update product visibility.");
      }
    } finally {
      setTogglingProductId(null);
    }
  };

  const handleSaveMarkup = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingMarkup(true);
    setActionNotice(null);
    try {
      const res = await fetch("/api/admin/markup", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${authToken}`,
        },
        body: JSON.stringify({ markupPercent: Number(markupInput) }),
      });
      const data = await parseJsonSafe<{ status: string; markupPercent?: number; message?: string }>(res);
      if (data?.status === "success") {
        setActionNotice(`Customer markup updated to ${data.markupPercent}%.`);
        onCatalogChanged();
        loadOverview();
      } else {
        setOverviewError(data?.message ?? "Could not update markup.");
      }
    } finally {
      setSavingMarkup(false);
    }
  };

  const handleSaveRate = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingRate(true);
    setActionNotice(null);
    try {
      const res = await fetch("/api/admin/currency-rate", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${authToken}`,
        },
        body: JSON.stringify({ inrPerUsdt: Number(rateInput) }),
      });
      const data = await parseJsonSafe<{ status: string; inrPerUsdt?: number; message?: string }>(res);
      if (data?.status === "success") {
        setActionNotice(`Exchange rate updated to ₹${data.inrPerUsdt} INR = 1 USDT.`);
        onCatalogChanged();
        loadOverview();
      } else {
        setOverviewError(data?.message ?? "Could not update exchange rate.");
      }
    } finally {
      setSavingRate(false);
    }
  };

  const handleToggleStorefront = async () => {
    if (!overview) return;
    setTogglingStore(true);
    setActionNotice(null);
    try {
      const nextEnabled = !overview.storefrontEnabled;
      const res = await fetch("/api/admin/store-toggle", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${authToken}`,
        },
        body: JSON.stringify({ enabled: nextEnabled }),
      });
      const data = await parseJsonSafe<{ status: string; storefrontEnabled?: boolean }>(res);
      if (data?.status === "success") {
        setActionNotice(
          data.storefrontEnabled ? "Storefront key generation enabled." : "Storefront key generation paused.",
        );
        onCatalogChanged();
        loadOverview();
      }
    } finally {
      setTogglingStore(false);
    }
  };

  const handleCopyKey = async (id: string, keyValue: string) => {
    try {
      await navigator.clipboard.writeText(keyValue);
      setCopiedOrderId(id);
      setTimeout(() => setCopiedOrderId(null), 1500);
    } catch {
      // Ignore
    }
  };

  const mergedCustomers = (() => {
    const map = new Map<
      string,
      {
        email: string;
        username: string;
        balance: number;
        userId?: string;
        banned?: boolean;
      }
    >();

    for (const u of sbUsers) {
      if (u.role === "admin") continue;
      map.set(u.email.toLowerCase(), {
        email: u.email,
        username: u.username,
        balance: u.balance,
        userId: u.id,
        banned: u.banned,
      });
    }

    for (const w of sbWallets) {
      const lower = w.email.toLowerCase();
      if (lower.startsWith("atulay@")) continue;
      const existing = map.get(lower);
      if (existing) {
        existing.balance = w.balance;
      } else {
        map.set(lower, {
          email: w.email,
          username: w.username,
          balance: w.balance,
        });
      }
    }

    return Array.from(map.values());
  })();

  const typedEmail = newUsername.trim() ? resolveLoginEmail(newUsername) : "";
  const typedMatchesExisting = Boolean(
    typedEmail && mergedCustomers.some((c) => c.email.toLowerCase() === typedEmail.toLowerCase()),
  );
  const showPasswordInput =
    (sbAdminEnabled && !typedMatchesExisting) || (backendAvailable && !sbWalletsReady && !sbAdminEnabled);
  const requirePasswordInput =
    (sbAdminEnabled && !typedMatchesExisting) || (backendAvailable && !sbWalletsReady && !sbAdminEnabled);

  const walletCount =
    sbWalletsReady || sbAdminEnabled ? mergedCustomers.length : (overview?.customers.length ?? 0);

  return (
    <div className="space-y-6 min-w-0 w-full">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 min-w-0">
          <Shield className="w-5 h-5 text-fuchsia-400 shrink-0" />
          <div className="min-w-0">
            <h2 className="font-display text-xl font-bold text-white">Admin Panel</h2>
            <p className="text-xs text-slate-400">
              Manage customer accounts, USDT wallets, 4x rates, and API catalog visibility
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={loadOverview}
          disabled={loadingOverview}
          className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-[#170B2B] hover:bg-[#221140] border border-fuchsia-500/35 rounded-xl cursor-pointer whitespace-nowrap shrink-0"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loadingOverview ? "animate-spin" : ""}`} />
          <span>Refresh Admin</span>
        </button>
      </div>

      {overviewError && (
        <div className="bg-red-950/60 border border-red-500/40 rounded-xl p-3 text-xs text-red-200">
          {overviewError}
        </div>
      )}

      {sbError && (
        <div className="bg-red-950/60 border border-red-500/40 rounded-xl p-3 text-xs text-red-200">
          Supabase Wallets: {sbError}
        </div>
      )}

      {actionNotice && (
        <div className="bg-emerald-950/60 border border-emerald-500/40 rounded-xl p-3 text-xs text-emerald-200">
          {actionNotice}
        </div>
      )}

      {/* One-time Supabase SQL setup card if public.wallets table doesn't exist yet */}
      {sbNeedsSetup && (
        <div className="bg-[#120824] border border-fuchsia-500/45 rounded-2xl p-4 sm:p-5 space-y-3 min-w-0">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-center gap-2.5 min-w-0">
              <Database className="w-4 h-4 text-fuchsia-400 shrink-0" />
              <div className="min-w-0">
                <h3 className="text-sm font-semibold text-white">
                  Enable Persistent Supabase Customer Wallets (One-Time Setup)
                </h3>
                <p className="text-xs text-slate-400">
                  Run this SQL once in Supabase Dashboard → SQL Editor so you can add USDT balance to any user from here.
                </p>
              </div>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={handleCopySql}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-fuchsia-600 hover:bg-fuchsia-500 rounded-xl cursor-pointer"
              >
                {copiedSql ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                <span>{copiedSql ? "Copied SQL" : "Copy SQL"}</span>
              </button>
              <button
                type="button"
                onClick={loadSupabaseWallets}
                className="px-3 py-1.5 text-xs font-semibold text-slate-200 bg-[#170B2B] hover:bg-[#221140] border border-fuchsia-500/35 rounded-xl cursor-pointer"
              >
                Recheck
              </button>
            </div>
          </div>
          <pre className="max-w-full bg-black/70 border border-fuchsia-500/20 rounded-xl p-3 text-[11px] font-mono text-emerald-300 overflow-x-auto">
            {WALLETS_SETUP_SQL}
          </pre>
        </div>
      )}

      {/* Reseller Summary Metrics */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        <div className="bg-[#0E071B] border border-fuchsia-500/25 rounded-xl p-4">
          <div className="text-xs text-slate-400">Admin Balance (4x)</div>
          <div className="mt-1 text-lg font-mono tabular-nums font-bold text-emerald-400">
            {overview?.resellerBalance?.status === "success"
              ? `$${Number(overview.resellerBalanceUsdt ?? 0).toFixed(2)} USDT`
              : "—"}
          </div>
          {overview?.resellerBalance?.status === "success" && (
            <div className="text-[11px] font-mono tabular-nums text-slate-400 mt-0.5">
              Upstream: ₹{Number(overview.resellerBalance.balance ?? 0).toFixed(2)} INR
            </div>
          )}
        </div>
        <div className="bg-[#0E071B] border border-fuchsia-500/25 rounded-xl p-4">
          <div className="text-xs text-slate-400">Reseller Account</div>
          <div className="mt-1 text-xs font-medium text-white truncate">
            {overview?.resellerBalance?.email || overview?.resellerBalance?.user_id || "Supabase"}
          </div>
          <div className="text-[11px] text-slate-400 mt-1 tabular-nums">
            {overview?.productsCount ?? 0} panels active
          </div>
        </div>
        <div className="bg-[#0E071B] border border-fuchsia-500/25 rounded-xl p-4">
          <div className="text-xs text-slate-400">Customer Wallets</div>
          <div className="mt-1 text-lg font-mono tabular-nums font-bold text-white">
            {walletCount}
          </div>
        </div>
        <div className="bg-[#0E071B] border border-fuchsia-500/25 rounded-xl p-4">
          <div className="text-xs text-slate-400">Session Keys Issued</div>
          <div className="mt-1 text-lg font-mono tabular-nums font-bold text-white">
            {overview?.orders.length ?? 0}
          </div>
        </div>
      </div>

      {/* Create Customer Account / Add USDT Balance + Manage Customer Accounts & Wallets */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 min-w-0">
        <form
          onSubmit={handleSaveWalletOrCustomer}
          className="lg:col-span-5 min-w-0 bg-[#0E071B] border border-fuchsia-500/30 rounded-2xl p-4 sm:p-5 space-y-3"
        >
          <div className="flex items-center gap-2 text-sm font-semibold text-white">
            <UserPlus className="w-4 h-4 text-fuchsia-400" />
            <span>
              {sbAdminEnabled
                ? typedMatchesExisting
                  ? "Top-Up Customer Wallet"
                  : "Create Customer Account"
                : sbWalletsReady
                  ? "Add / Top-Up Customer Wallet"
                  : "Create Customer Account"}
            </span>
          </div>
          <p className="text-xs text-slate-400">
            {sbAdminEnabled
              ? "Issue new customer logins and initial USDT balances directly, or enter an existing email to top up their wallet."
              : sbWalletsReady
                ? "Assign or top up USDT balances for existing Supabase users, or add SUPABASE_SERVICE_ROLE_KEY in Vercel to create logins directly here."
                : "Customers cannot self-register. Issue credentials and initial USDT balance here."}
          </p>

          <div className="space-y-2.5">
            <div>
              <label htmlFor="admin-new-user" className="block text-[11px] font-medium text-slate-300 mb-1">
                {sbWalletsReady || sbAdminEnabled ? "Customer Email or Username" : "Username"}
              </label>
              <input
                id="admin-new-user"
                type="text"
                required
                minLength={3}
                maxLength={80}
                value={newUsername}
                onChange={(e) => setNewUsername(e.target.value)}
                placeholder={sbWalletsReady || sbAdminEnabled ? "e.g. salik or salik@rezzex.top" : "e.g. client_01"}
                className="w-full bg-[#170B2B] border border-fuchsia-500/35 rounded-xl px-3 py-2 text-xs font-mono text-white focus:outline-none focus:border-fuchsia-400"
              />
              {(sbWalletsReady || sbAdminEnabled) && newUsername.trim().length > 0 && (
                <p className="mt-1 text-[11px] font-mono text-fuchsia-300/90 break-all">
                  {typedMatchesExisting
                    ? `Existing account (${typedEmail}) — will add USDT to wallet.`
                    : `Login email: ${typedEmail}`}
                </p>
              )}
            </div>

            {showPasswordInput && (
              <div>
                <label htmlFor="admin-new-pass" className="block text-[11px] font-medium text-slate-300 mb-1">
                  Password
                </label>
                <input
                  id="admin-new-pass"
                  type="text"
                  required={requirePasswordInput}
                  minLength={6}
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  placeholder="Minimum 6 characters"
                  className="w-full bg-[#170B2B] border border-fuchsia-500/35 rounded-xl px-3 py-2 text-xs font-mono text-white focus:outline-none focus:border-fuchsia-400"
                />
              </div>
            )}

            <div>
              <label htmlFor="admin-new-usdt" className="block text-[11px] font-medium text-slate-300 mb-1">
                USDT Amount to Add
              </label>
              <input
                id="admin-new-usdt"
                type="number"
                min={0}
                max={100000}
                step="0.01"
                value={newBalanceUsdt}
                onChange={(e) => setNewBalanceUsdt(e.target.value)}
                className="w-full bg-[#170B2B] border border-fuchsia-500/35 rounded-xl px-3 py-2 text-xs font-mono tabular-nums text-white focus:outline-none focus:border-fuchsia-400"
              />
            </div>
          </div>

          <button
            type="submit"
            disabled={creatingCustomer}
            className="w-full py-2.5 text-xs font-semibold text-white bg-gradient-to-r from-fuchsia-600 to-pink-500 hover:from-fuchsia-500 hover:to-pink-400 rounded-xl transition-opacity cursor-pointer disabled:opacity-50"
          >
            {creatingCustomer
              ? "Saving..."
              : sbAdminEnabled
                ? typedMatchesExisting
                  ? "Add USDT Balance"
                  : "Create Account & Wallet"
                : sbWalletsReady
                  ? "Save / Add USDT Balance"
                  : "Create Customer Account"}
          </button>
        </form>

        <div className="lg:col-span-7 min-w-0 bg-[#0E071B] border border-fuchsia-500/25 rounded-2xl p-4 sm:p-5 space-y-3">
          <div className="flex items-center justify-between">
            <span className="text-sm font-semibold text-white">Customer Accounts & Wallets (USDT)</span>
            <span className="text-xs font-mono tabular-nums text-slate-400">
              {walletCount} total
            </span>
          </div>

          {sbWalletsReady || sbAdminEnabled ? (
            mergedCustomers.length === 0 ? (
              <div className="py-12 text-center text-xs text-slate-400 border border-dashed border-fuchsia-500/20 rounded-xl">
                No customer accounts yet. Create one on the left to issue login credentials and USDT balance.
              </div>
            ) : (
              <div className="divide-y divide-fuchsia-500/15 max-h-80 overflow-y-auto pr-1">
                {mergedCustomers.map((w) => {
                  const customVal = creditAmounts[w.email] ?? "";
                  const parsedCustom = Number(customVal);
                  const isResetting = Boolean(w.userId && resettingUserId === w.userId);
                  const isConfirmingDelete = Boolean(w.userId && confirmDeleteUserId === w.userId);
                  const isRowBusy = Boolean(w.userId && busyUserId === w.userId);

                  return (
                    <div key={w.email} className="py-3 space-y-2 text-xs">
                      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                        <div className="min-w-0">
                          <div className="flex items-center gap-2 min-w-0">
                            <span className="font-semibold text-white font-mono truncate">{w.email}</span>
                            {w.userId && (
                              <span
                                className={`text-[10px] font-mono uppercase px-1.5 py-0.5 rounded-md border ${
                                  w.banned
                                    ? "bg-red-950/60 border-red-500/40 text-red-300"
                                    : "bg-emerald-950/60 border-emerald-500/35 text-emerald-300"
                                }`}
                              >
                                {w.banned ? "Suspended" : "Active"}
                              </span>
                            )}
                          </div>
                          <div className="text-slate-400 font-mono tabular-nums mt-0.5">
                            Balance:{" "}
                            <span className="text-emerald-400 font-semibold">
                              ${w.balance.toFixed(2)} USDT
                            </span>
                          </div>
                        </div>

                        <div className="flex items-center gap-1.5 flex-wrap">
                          {sbWalletsReady && (
                            <>
                              <button
                                type="button"
                                onClick={() => handleAdjustSupabaseWallet(w, 5)}
                                className="px-2 py-1 rounded-lg bg-[#221140] hover:bg-[#301959] text-emerald-300 font-mono tabular-nums cursor-pointer"
                              >
                                +$5
                              </button>
                              <button
                                type="button"
                                onClick={() => handleAdjustSupabaseWallet(w, 25)}
                                className="px-2 py-1 rounded-lg bg-[#221140] hover:bg-[#301959] text-emerald-300 font-mono tabular-nums cursor-pointer"
                              >
                                +$25
                              </button>
                              <input
                                type="number"
                                step="0.01"
                                placeholder="USDT"
                                value={customVal}
                                onChange={(e) =>
                                  setCreditAmounts((prev) => ({
                                    ...prev,
                                    [w.email]: e.target.value,
                                  }))
                                }
                                className="w-16 bg-[#170B2B] border border-fuchsia-500/35 rounded-lg px-2 py-1 font-mono tabular-nums text-white focus:outline-none focus:border-fuchsia-400"
                              />
                              <button
                                type="button"
                                aria-label={`Add custom USDT to ${w.email}`}
                                onClick={() => handleAdjustSupabaseWallet(w, Math.abs(parsedCustom))}
                                className="p-1.5 rounded-lg bg-fuchsia-600 hover:bg-fuchsia-500 text-white cursor-pointer"
                              >
                                <Plus className="w-3 h-3" />
                              </button>
                              <button
                                type="button"
                                aria-label={`Deduct custom USDT from ${w.email}`}
                                onClick={() => handleAdjustSupabaseWallet(w, -Math.abs(parsedCustom))}
                                className="p-1.5 rounded-lg bg-[#221140] hover:bg-[#301959] text-amber-300 cursor-pointer"
                              >
                                <Minus className="w-3 h-3" />
                              </button>
                            </>
                          )}

                          {sbAdminEnabled && w.userId ? (
                            <>
                              <button
                                type="button"
                                title="Reset customer password"
                                aria-label={`Reset password for ${w.email}`}
                                disabled={isRowBusy}
                                onClick={() => {
                                  setConfirmDeleteUserId(null);
                                  setResetPasswordValue("");
                                  setResettingUserId(isResetting ? null : w.userId!);
                                }}
                                className="p-1.5 rounded-lg bg-[#221140] hover:bg-[#301959] text-fuchsia-300 cursor-pointer disabled:opacity-50"
                              >
                                <KeyRound className="w-3 h-3" />
                              </button>
                              <button
                                type="button"
                                title={w.banned ? "Restore login access" : "Suspend login access"}
                                aria-label={`${w.banned ? "Unsuspend" : "Suspend"} ${w.email}`}
                                disabled={isRowBusy}
                                onClick={() => handleToggleUserBan(w.userId!, w.email, Boolean(w.banned))}
                                className={`p-1.5 rounded-lg cursor-pointer disabled:opacity-50 ${
                                  w.banned
                                    ? "bg-emerald-950/60 hover:bg-emerald-900 text-emerald-300"
                                    : "bg-amber-950/60 hover:bg-amber-900 text-amber-300"
                                }`}
                              >
                                {w.banned ? (
                                  <CheckCircle2 className="w-3 h-3" />
                                ) : (
                                  <Ban className="w-3 h-3" />
                                )}
                              </button>
                              <button
                                type="button"
                                title="Delete customer account & wallet"
                                aria-label={`Delete customer ${w.email}`}
                                disabled={isRowBusy}
                                onClick={() => {
                                  setResettingUserId(null);
                                  setConfirmDeleteUserId(isConfirmingDelete ? null : w.userId!);
                                }}
                                className="p-1.5 rounded-lg bg-red-950/60 hover:bg-red-900 text-red-300 cursor-pointer disabled:opacity-50"
                              >
                                <Trash2 className="w-3 h-3" />
                              </button>
                            </>
                          ) : (
                            <button
                              type="button"
                              aria-label={`Delete wallet ${w.email}`}
                              onClick={() => handleDeleteSupabaseWallet(w.email)}
                              className="p-1.5 rounded-lg bg-red-950/60 hover:bg-red-900 text-red-300 cursor-pointer"
                            >
                              <Trash2 className="w-3 h-3" />
                            </button>
                          )}
                        </div>
                      </div>

                      {isResetting && w.userId && (
                        <div className="flex flex-wrap items-center gap-2 pt-1 pl-2 border-l-2 border-fuchsia-500/40">
                          <input
                            type="text"
                            minLength={6}
                            value={resetPasswordValue}
                            onChange={(e) => setResetPasswordValue(e.target.value)}
                            placeholder="New password (min 6 chars)"
                            className="flex-1 min-w-[160px] bg-[#170B2B] border border-fuchsia-500/35 rounded-lg px-2.5 py-1 text-xs font-mono text-white focus:outline-none focus:border-fuchsia-400"
                          />
                          <button
                            type="button"
                            disabled={isRowBusy}
                            onClick={() => handleResetUserPassword(w.userId!, w.email)}
                            className="px-2.5 py-1 rounded-lg bg-fuchsia-600 hover:bg-fuchsia-500 text-white font-semibold cursor-pointer disabled:opacity-50"
                          >
                            {isRowBusy ? "Saving..." : "Save Password"}
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setResettingUserId(null);
                              setResetPasswordValue("");
                            }}
                            className="px-2 py-1 rounded-lg bg-[#170B2B] hover:bg-[#221140] text-slate-300 cursor-pointer"
                          >
                            Cancel
                          </button>
                        </div>
                      )}

                      {isConfirmingDelete && w.userId && (
                        <div className="flex flex-wrap items-center justify-between gap-2 pt-1 pl-2 border-l-2 border-red-500/50 text-[11px]">
                          <span className="text-red-200 break-all">
                            Permanently delete login &amp; wallet for {w.email}?
                          </span>
                          <div className="flex items-center gap-1.5 shrink-0">
                            <button
                              type="button"
                              disabled={isRowBusy}
                              onClick={() => handleDeleteSupabaseUser(w.userId!, w.email)}
                              className="px-2.5 py-1 rounded-lg bg-red-600 hover:bg-red-500 text-white font-semibold cursor-pointer disabled:opacity-50"
                            >
                              {isRowBusy ? "Deleting..." : "Confirm Delete"}
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteUserId(null)}
                              className="px-2 py-1 rounded-lg bg-[#170B2B] hover:bg-[#221140] text-slate-300 cursor-pointer"
                            >
                              Cancel
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )
          ) : !overview || overview.customers.length === 0 ? (
            <div className="py-12 text-center text-xs text-slate-400 border border-dashed border-fuchsia-500/20 rounded-xl">
              {sbNeedsSetup
                ? "Run the SQL setup above in Supabase to manage persistent USDT wallets here."
                : "No customer accounts created yet."}
            </div>
          ) : (
            <div className="divide-y divide-fuchsia-500/15 max-h-64 overflow-y-auto pr-1">
              {overview.customers.map((c) => {
                const customVal = creditAmounts[c.username] ?? "";
                return (
                  <div
                    key={c.username}
                    className="py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 text-xs"
                  >
                    <div>
                      <div className="font-semibold text-white font-mono">{c.username}</div>
                      <div className="text-slate-400 font-mono tabular-nums mt-0.5">
                        Balance:{" "}
                        <span className="text-emerald-400 font-semibold">
                          ${c.balance.toFixed(2)} USDT
                        </span>{" "}
                        · {c.orders_count} orders
                      </div>
                    </div>

                    <div className="flex items-center gap-1.5 flex-wrap">
                      <button
                        type="button"
                        onClick={() => handleCreditCustomer(c.username, 5)}
                        className="px-2 py-1 rounded-lg bg-[#221140] hover:bg-[#301959] text-emerald-300 font-mono tabular-nums cursor-pointer"
                      >
                        +$5
                      </button>
                      <button
                        type="button"
                        onClick={() => handleCreditCustomer(c.username, 25)}
                        className="px-2 py-1 rounded-lg bg-[#221140] hover:bg-[#301959] text-emerald-300 font-mono tabular-nums cursor-pointer"
                      >
                        +$25
                      </button>
                      <input
                        type="number"
                        step="0.01"
                        placeholder="USDT"
                        value={customVal}
                        onChange={(e) =>
                          setCreditAmounts((prev) => ({
                            ...prev,
                            [c.username]: e.target.value,
                          }))
                        }
                        className="w-16 bg-[#170B2B] border border-fuchsia-500/35 rounded-lg px-2 py-1 font-mono tabular-nums text-white focus:outline-none focus:border-fuchsia-400"
                      />
                      <button
                        type="button"
                        aria-label={`Add custom USDT to ${c.username}`}
                        onClick={() => handleCreditCustomer(c.username, Number(customVal))}
                        className="p-1.5 rounded-lg bg-fuchsia-600 hover:bg-fuchsia-500 text-white cursor-pointer"
                      >
                        <Plus className="w-3 h-3" />
                      </button>
                      <button
                        type="button"
                        aria-label={`Delete customer ${c.username}`}
                        onClick={() => handleDeleteCustomer(c.username)}
                        className="p-1.5 rounded-lg bg-red-950/60 hover:bg-red-900 text-red-300 cursor-pointer"
                      >
                        <Trash2 className="w-3 h-3" />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {backendAvailable && (
        <>
          {/* Rate Multiplier, Retail Markup, INR/USDT Rate & Storefront Toggle */}
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
            <form
              onSubmit={handleSaveMultiplier}
              className="bg-[#0E071B] border border-fuchsia-500/25 rounded-2xl p-4 space-y-3"
            >
              <div className="text-sm font-semibold text-white">Rate Multiplier (x)</div>
              <p className="text-xs text-slate-400">
                Scales all upstream product rates (currently {overview?.rateMultiplier ?? 4}x).
              </p>
              <div className="flex items-center gap-2">
                <input
                  type="number"
                  min={0.1}
                  max={100}
                  step="0.5"
                  value={multiplierInput}
                  onChange={(e) => setMultiplierInput(e.target.value)}
                  className="flex-1 min-w-0 bg-[#170B2B] border border-fuchsia-500/35 rounded-xl px-3 py-2 text-sm font-mono tabular-nums text-white focus:outline-none focus:border-fuchsia-400"
                />
                <button
                  type="submit"
                  disabled={savingMultiplier}
                  className="px-3.5 py-2 text-xs font-semibold text-white bg-fuchsia-600 hover:bg-fuchsia-500 rounded-xl cursor-pointer whitespace-nowrap shrink-0"
                >
                  {savingMultiplier ? "Saving..." : "Apply"}
                </button>
              </div>
            </form>

            <form
              onSubmit={handleSaveMarkup}
              className="bg-[#0E071B] border border-fuchsia-500/25 rounded-2xl p-4 space-y-3"
            >
              <div className="text-sm font-semibold text-white">Extra Markup (%)</div>
              <p className="text-xs text-slate-400">
                Additional percentage margin layered on top of rate multiplier.
              </p>
              <div className="flex items-center gap-2">
                <input
                  type="number"
                  min={0}
                  max={500}
                  step="1"
                  value={markupInput}
                  onChange={(e) => setMarkupInput(e.target.value)}
                  className="flex-1 min-w-0 bg-[#170B2B] border border-fuchsia-500/35 rounded-xl px-3 py-2 text-sm font-mono tabular-nums text-white focus:outline-none focus:border-fuchsia-400"
                />
                <button
                  type="submit"
                  disabled={savingMarkup}
                  className="px-3.5 py-2 text-xs font-semibold text-white bg-fuchsia-600 hover:bg-fuchsia-500 rounded-xl cursor-pointer whitespace-nowrap shrink-0"
                >
                  {savingMarkup ? "Saving..." : "Apply"}
                </button>
              </div>
            </form>

            <form
              onSubmit={handleSaveRate}
              className="bg-[#0E071B] border border-fuchsia-500/25 rounded-2xl p-4 space-y-3"
            >
              <div className="text-sm font-semibold text-white">INR per 1 USDT</div>
              <p className="text-xs text-slate-400">
                Conversion rate used to price upstream INR plans (default 100).
              </p>
              <div className="flex items-center gap-2">
                <input
                  type="number"
                  min={1}
                  max={1000}
                  step="0.5"
                  value={rateInput}
                  onChange={(e) => setRateInput(e.target.value)}
                  className="flex-1 min-w-0 bg-[#170B2B] border border-fuchsia-500/35 rounded-xl px-3 py-2 text-sm font-mono tabular-nums text-white focus:outline-none focus:border-fuchsia-400"
                />
                <button
                  type="submit"
                  disabled={savingRate}
                  className="px-3.5 py-2 text-xs font-semibold text-white bg-fuchsia-600 hover:bg-fuchsia-500 rounded-xl cursor-pointer whitespace-nowrap shrink-0"
                >
                  {savingRate ? "Saving..." : "Save Rate"}
                </button>
              </div>
            </form>

            <div className="bg-[#0E071B] border border-fuchsia-500/25 rounded-2xl p-4 flex flex-col justify-between gap-3">
              <div className="space-y-1">
                <div className="text-sm font-semibold text-white">Customer Key Generation</div>
                <p className="text-xs text-slate-400">
                  Pause or resume customer key generation globally.
                </p>
              </div>
              <div className="flex items-center justify-between gap-3">
                <span
                  className={`text-xs font-semibold ${
                    overview?.storefrontEnabled ? "text-emerald-400" : "text-amber-300"
                  }`}
                >
                  {overview?.storefrontEnabled ? "Active" : "Paused"}
                </span>
                <button
                  type="button"
                  onClick={handleToggleStorefront}
                  disabled={togglingStore || !overview}
                  className="px-3.5 py-2 text-xs font-semibold text-white bg-[#170B2B] hover:bg-[#221140] border border-fuchsia-500/35 rounded-xl cursor-pointer whitespace-nowrap shrink-0"
                >
                  {overview?.storefrontEnabled ? "Pause Store" : "Enable Store"}
                </button>
              </div>
            </div>
          </div>

          {/* API Product Visibility */}
          <div className="bg-[#0E071B] border border-fuchsia-500/25 rounded-2xl p-4 sm:p-5 space-y-3 min-w-0">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="text-sm font-semibold text-white">API Product Visibility</div>
                <p className="text-xs text-slate-400">
                  TEST products from the API are removed automatically. Hide or restore any panel below.
                </p>
              </div>
              <span className="text-xs font-mono tabular-nums text-slate-400 shrink-0">
                {overview?.productsCount ?? 0} visible / {overview?.catalogProducts?.length ?? 0} total
              </span>
            </div>

            {!overview || !overview.catalogProducts || overview.catalogProducts.length === 0 ? (
              <p className="text-xs text-slate-400">No upstream catalog products loaded.</p>
            ) : (
              <div className="divide-y divide-fuchsia-500/15 max-h-60 overflow-y-auto pr-1">
                {overview.catalogProducts.map((item) => (
                  <div
                    key={item.pid}
                    className="py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs"
                  >
                    <div className="min-w-0">
                      <div className="font-semibold text-white truncate">
                        {item.name}{" "}
                        <span className="text-slate-400 font-mono tabular-nums font-normal">
                          (PID {item.pid} · {item.system})
                        </span>
                      </div>
                      <div className="text-[11px] font-mono tabular-nums text-slate-400 mt-0.5 break-words">
                        Base: {item.base_usdt_range} USDT → Storefront ({overview.rateMultiplier}x):{" "}
                        <span className="text-emerald-400">{item.customer_usdt_range} USDT</span>
                        {item.hidden ? " · Removed from storefront" : ""}
                      </div>
                    </div>

                    <button
                      type="button"
                      disabled={togglingProductId === item.pid}
                      onClick={() => handleToggleProductVisibility(item)}
                      className={`px-3 py-1.5 text-xs font-semibold rounded-xl whitespace-nowrap shrink-0 self-start sm:self-center cursor-pointer ${
                        item.hidden
                          ? "bg-emerald-950/70 hover:bg-emerald-900 text-emerald-300 border border-emerald-500/35"
                          : "bg-red-950/60 hover:bg-red-900 text-red-200 border border-red-500/35"
                      }`}
                    >
                      {togglingProductId === item.pid
                        ? "Updating..."
                        : item.hidden
                          ? "Restore Product"
                          : "Remove Product"}
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Master Order Ledger */}
          <div className="bg-[#0E071B] border border-fuchsia-500/25 rounded-2xl p-4 sm:p-5 space-y-3 min-w-0">
            <div className="text-sm font-semibold text-white">All Issued Keys (Session)</div>
            {!overview || overview.orders.length === 0 ? (
              <p className="text-xs text-slate-400">No keys generated in this session yet.</p>
            ) : (
              <div className="divide-y divide-fuchsia-500/15">
                {overview.orders.slice(0, 20).map((ord) => {
                  const val = ord.keys.length > 1 ? ord.keys.join(", ") : ord.key;
                  return (
                    <div
                      key={ord.id}
                      className="py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs min-w-0"
                    >
                      <div className="min-w-0">
                        <div className="font-semibold text-white break-words">
                          #{ord.order_id} · {ord.owner_username} · {ord.product_name} ({ord.duration} ×{" "}
                          {ord.quantity}) ·{" "}
                          <span className="text-emerald-400 font-mono tabular-nums">
                            ${ord.total_price.toFixed(2)} USDT
                          </span>
                        </div>
                        <div className="font-mono text-emerald-300 mt-0.5 break-all">{val}</div>
                      </div>
                      <button
                        type="button"
                        onClick={() => handleCopyKey(ord.id, val)}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 bg-[#170B2B] hover:bg-[#221140] text-slate-200 rounded-lg self-start sm:self-center shrink-0 cursor-pointer"
                      >
                        {copiedOrderId === ord.id ? (
                          <Check className="w-3.5 h-3.5 text-emerald-400" />
                        ) : (
                          <Copy className="w-3.5 h-3.5" />
                        )}
                        <span>{copiedOrderId === ord.id ? "Copied" : "Copy"}</span>
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}
