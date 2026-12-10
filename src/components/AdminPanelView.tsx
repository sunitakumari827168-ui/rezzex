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
  Send,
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
  onUnauthorized: (reason?: string) => void;
  onCatalogChanged: () => void;
  onBalanceChanged?: (nextAdminBalance?: number) => void;
}

interface SupabaseAdminUser {
  id: string;
  email: string;
  username: string;
  role: "admin" | "customer";
  balance: number;
  banned: boolean;
  telegram_chat_id?: string | null;
  created_at: string;
  last_sign_in_at?: string | null;
}

interface TelegramBotStatus {
  configured: boolean;
  botUsername: string | null;
  botName: string | null;
  adminEnvChatId?: string | null;
  currentAdminUserId?: string | null;
  currentAdminEmail?: string | null;
  currentAdminTelegramChatId?: string | null;
  fallbackChatIds?: Record<string, string>;
  error?: string;
}

interface AdminOverviewResponse {
  status: "success" | "error";
  message?: string;
  configured: boolean;
  supabaseAdminEnabled?: boolean;
  resellerBalance: BalanceResponse;
  resellerBalanceUsdt: number;
  upstreamBalanceUsdt?: number;
  allocatedCustomerUsdt?: number;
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
  onBalanceChanged,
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
  const [newTelegramChatId, setNewTelegramChatId] = useState("");
  const [creatingCustomer, setCreatingCustomer] = useState(false);
  const [creditAmounts, setCreditAmounts] = useState<Record<string, string>>({});

  // Inline user management controls (password reset, Telegram OTP & delete confirmation)
  const [resettingUserId, setResettingUserId] = useState<string | null>(null);
  const [resetPasswordValue, setResetPasswordValue] = useState("");
  const [editingTelegramEmail, setEditingTelegramEmail] = useState<string | null>(null);
  const [editingTelegramValue, setEditingTelegramValue] = useState("");
  const [confirmDeleteUserId, setConfirmDeleteUserId] = useState<string | null>(null);
  const [busyUserId, setBusyUserId] = useState<string | null>(null);

  // Telegram Bot OTP (2FA) Admin controls
  const [telegramStatus, setTelegramStatus] = useState<TelegramBotStatus | null>(null);
  const [fallbackChatIds, setFallbackChatIds] = useState<Record<string, string>>({});
  const [adminTelegramInput, setAdminTelegramInput] = useState("");
  const [testingTelegram, setTestingTelegram] = useState(false);
  const [savingAdminTelegram, setSavingAdminTelegram] = useState(false);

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

  const loadTelegramStatus = useCallback(async () => {
    try {
      const res = await fetch("/api/admin/telegram-status", {
        headers: { Authorization: `Bearer ${authToken}` },
      });
      if (!res.ok) return;
      const data = await parseJsonSafe<TelegramBotStatus & { status: string }>(res);
      if (data && data.status === "success") {
        setTelegramStatus({
          configured: Boolean(data.configured),
          botUsername: data.botUsername ?? null,
          botName: data.botName ?? null,
          adminEnvChatId: data.adminEnvChatId ?? null,
          currentAdminUserId: data.currentAdminUserId ?? null,
          currentAdminEmail: data.currentAdminEmail ?? null,
          currentAdminTelegramChatId: data.currentAdminTelegramChatId ?? null,
          fallbackChatIds: data.fallbackChatIds,
          error: data.error,
        });
        setFallbackChatIds(data.fallbackChatIds ?? {});
        const initialChatId = data.currentAdminTelegramChatId || data.adminEnvChatId || "";
        if (initialChatId) {
          setAdminTelegramInput((prev) => prev || initialChatId);
        }
      }
    } catch {
      // Non-fatal
    }
  }, [authToken]);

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
        const list = Array.isArray(data.users) ? data.users : [];
        setSbUsers(list);
        const adminRow = list.find((u) => u.role === "admin");
        if (adminRow) {
          setAdminTelegramInput(adminRow.telegram_chat_id ?? "");
        }
      }
    } catch {
      // Non-fatal fallback to wallets table only
    }
  }, [authToken]);

  const loadOverview = useCallback(async () => {
    setLoadingOverview(true);
    setOverviewError(null);
    try {
      await Promise.all([loadSupabaseWallets(), loadSupabaseUsers(), loadTelegramStatus()]);

      const res = await fetch("/api/admin/overview", {
        headers: { Authorization: `Bearer ${authToken}` },
      });
      const data = await parseJsonSafe<AdminOverviewResponse>(res);
      if (res.status === 401 || res.status === 403) {
        if (res.status === 401 && (data as { code?: string } | null)?.code === "SESSION_EXPIRED") {
          onUnauthorized(data?.message ?? "Your 5-minute login session has expired. Please sign in again.");
          return;
        }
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
      if (typeof data.resellerBalanceUsdt === "number") {
        onBalanceChanged?.(data.resellerBalanceUsdt);
      }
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
  }, [authToken, loadSupabaseUsers, loadSupabaseWallets, loadTelegramStatus, onBalanceChanged, onUnauthorized]);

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
            telegramChatId: newTelegramChatId.trim(),
          }),
        });
        const data = await parseJsonSafe<{
          status: string;
          message?: string;
          walletSynced?: boolean;
          adminBalance?: number;
          user?: SupabaseAdminUser;
        }>(res);

        if (!res.ok || !data || data.status !== "success") {
          setSbError(data?.message ?? "Could not create Supabase customer account.");
          return;
        }

        setNewUsername("");
        setNewPassword("");
        setNewBalanceUsdt("10");
        setNewTelegramChatId("");
        setActionNotice(
          `Created login "${data.user?.email ?? resolvedEmail}" with $${initialBal.toFixed(2)} USDT (deducted from admin balance)${
            data.walletSynced === false ? " (run wallet SQL setup to enable balance sync)." : "."
          }`,
        );
        if (typeof data.adminBalance === "number") {
          onBalanceChanged?.(data.adminBalance);
        }
        await Promise.all([loadSupabaseUsers(), loadSupabaseWallets(), loadOverview()]);
        return;
      }

      // 2. Top up / create persistent wallet row for existing customer (server deducts from admin balance)
      if (sbWalletsReady && identifier) {
        const displayName =
          existingAuthUser?.username ||
          existingWallet?.username ||
          (identifier.includes("@") ? identifier.split("@")[0] : identifier);

        let nextBalance = existingWallet?.balance ?? existingAuthUser?.balance ?? 0;
        let nextAdminBal: number | undefined;

        if (initialBal > 0 || !existingWallet) {
          const adjRes = await fetch("/api/admin/wallets/adjust", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${authToken}`,
            },
            body: JSON.stringify({
              email: resolvedEmail,
              username: displayName,
              delta: initialBal,
              allowZeroInit: !existingWallet,
            }),
          });
          const adjData = await parseJsonSafe<{
            status: string;
            balance?: number;
            adminBalance?: number;
            message?: string;
          }>(adjRes);
          if (!adjRes.ok || !adjData || adjData.status !== "success") {
            setSbError(adjData?.message ?? "Could not allocate USDT from admin balance.");
            return;
          }
          nextBalance = adjData.balance ?? Math.round((nextBalance + initialBal) * 100) / 100;
          nextAdminBal = adjData.adminBalance;
        }

        let tgNoticeSuffix = "";
        if (newTelegramChatId.trim()) {
          const tgRes = await fetch("/api/admin/telegram-assign", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${authToken}`,
            },
            body: JSON.stringify({
              email: resolvedEmail,
              userId: existingAuthUser?.id,
              chatId: newTelegramChatId.trim(),
            }),
          });
          const tgData = await parseJsonSafe<{ status: string; message?: string }>(tgRes);
          if (!tgRes.ok || tgData?.status !== "success") {
            setSbError(tgData?.message ?? "Wallet updated, but could not save Telegram Chat ID.");
          } else {
            tgNoticeSuffix = ` + TG OTP (${newTelegramChatId.trim()})`;
          }
        }

        setNewUsername("");
        setNewPassword("");
        setNewBalanceUsdt("10");
        setNewTelegramChatId("");
        setActionNotice(
          existingWallet || existingAuthUser
            ? `Added $${initialBal.toFixed(2)} USDT to "${resolvedEmail}" (balance: $${nextBalance.toFixed(2)} USDT; deducted from admin)${tgNoticeSuffix}.`
            : `Created wallet for "${resolvedEmail}" with $${nextBalance.toFixed(2)} USDT${tgNoticeSuffix}.`,
        );
        if (typeof nextAdminBal === "number") {
          onBalanceChanged?.(nextAdminBal);
        }
        await Promise.all([loadSupabaseWallets(), loadSupabaseUsers(), loadTelegramStatus(), loadOverview()]);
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
          adminBalance?: number;
          customer?: CustomerSummary;
        }>(res);
        if (data && data.status === "success" && data.customer) {
          setNewUsername("");
          setNewPassword("");
          setNewBalanceUsdt("10");
          setActionNotice(
            `Created customer "${data.customer.username}" with $${data.customer.balance.toFixed(2)} USDT (deducted from admin balance).`,
          );
          if (typeof data.adminBalance === "number") {
            onBalanceChanged?.(data.adminBalance);
          }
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

    try {
      const res = await fetch("/api/admin/wallets/adjust", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${authToken}`,
        },
        body: JSON.stringify({
          email: wallet.email,
          username: wallet.username,
          delta,
        }),
      });
      const data = await parseJsonSafe<{
        status: string;
        balance?: number;
        adminBalance?: number;
        message?: string;
      }>(res);

      if (!res.ok || !data || data.status !== "success") {
        setSbError(data?.message ?? "Could not update customer USDT wallet.");
        return;
      }

      const nextBalance = Number(data.balance ?? 0);
      setCreditAmounts((prev) => ({ ...prev, [wallet.email]: "" }));
      setActionNotice(
        delta > 0
          ? `Gave $${delta.toFixed(2)} USDT to "${wallet.email}" (wallet: $${nextBalance.toFixed(2)} USDT · deducted from admin).`
          : `Updated "${wallet.email}" wallet to $${nextBalance.toFixed(2)} USDT (refunded to admin).`,
      );
      if (typeof data.adminBalance === "number") {
        onBalanceChanged?.(data.adminBalance);
      }
      await Promise.all([loadSupabaseWallets(), loadSupabaseUsers(), loadOverview()]);
    } catch {
      setSbError("Network error while updating customer wallet.");
    }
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
    setActionNotice(`Removed wallet "${email}" and returned unused USDT to admin balance.`);
    await Promise.all([loadSupabaseWallets(), loadSupabaseUsers(), loadOverview()]);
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
      await Promise.all([loadSupabaseUsers(), loadSupabaseWallets(), loadOverview()]);
    } catch {
      setSbError("Network error while deleting customer account.");
    } finally {
      setBusyUserId(null);
    }
  };

  const handleSaveUserTelegram = async (
    userId: string | undefined,
    email: string,
    chatId: string,
    isAdminSelf = false,
  ) => {
    if (isAdminSelf) {
      setSavingAdminTelegram(true);
    } else {
      setBusyUserId(userId || email);
    }
    setSbError(null);
    setActionNotice(null);

    try {
      const cleaned = chatId.trim();
      const res = await fetch("/api/admin/telegram-assign", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${authToken}`,
        },
        body: JSON.stringify({ email, userId, chatId: cleaned }),
      });
      const data = await parseJsonSafe<{
        status: string;
        message?: string;
        telegram_chat_id?: string | null;
        persistence?: "supabase" | "session";
      }>(res);
      if (!res.ok || !data || data.status !== "success") {
        setSbError(data?.message ?? "Could not update Telegram Chat ID.");
        return;
      }

      if (!isAdminSelf) {
        setEditingTelegramEmail(null);
        setEditingTelegramValue("");
      }
      setActionNotice(
        data.telegram_chat_id
          ? `Telegram OTP enabled for "${email}" (Chat ID: ${data.telegram_chat_id}${
              data.persistence === "session" ? " · active server session" : ""
            }).`
          : `Telegram OTP disabled for "${email}".`,
      );
      await Promise.all([loadSupabaseUsers(), loadTelegramStatus()]);
    } catch {
      setSbError("Network error while updating Telegram OTP settings.");
    } finally {
      setSavingAdminTelegram(false);
      setBusyUserId(null);
    }
  };

  const handleTestTelegramChatId = async (chatId: string) => {
    const cleaned = chatId.trim();
    if (!cleaned) {
      setSbError("Enter a numeric Telegram Chat ID before sending a test message.");
      return;
    }
    setTestingTelegram(true);
    setSbError(null);
    setActionNotice(null);
    try {
      const res = await fetch("/api/admin/telegram-test", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${authToken}`,
        },
        body: JSON.stringify({ chatId: cleaned }),
      });
      const data = await parseJsonSafe<{ status: string; message?: string }>(res);
      if (!res.ok || !data || data.status !== "success") {
        setSbError(data?.message ?? "Could not send test message.");
        return;
      }
      setActionNotice(`Test Telegram message delivered to Chat ID ${cleaned}.`);
    } catch {
      setSbError("Network error while testing Telegram Bot delivery.");
    } finally {
      setTestingTelegram(false);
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
        adminBalance?: number;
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
      if (typeof data.adminBalance === "number") {
        onBalanceChanged?.(data.adminBalance);
      }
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
            <div className="text-[11px] font-mono tabular-nums text-slate-400 mt-0.5 space-y-0.5">
              <div>Upstream: ₹{Number(overview.resellerBalance.balance ?? 0).toFixed(2)} INR</div>
              {(overview.allocatedCustomerUsdt ?? 0) > 0 && (
                <div className="text-fuchsia-300/90">
                  Allocated: -${Number(overview.allocatedCustomerUsdt).toFixed(2)} USDT
                </div>
              )}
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

            <div>
              <label htmlFor="admin-new-tg" className="block text-[11px] font-medium text-slate-300 mb-1">
                Customer Telegram Chat ID (Optional OTP)
              </label>
              <input
                id="admin-new-tg"
                type="text"
                inputMode="numeric"
                value={newTelegramChatId}
                onChange={(e) => setNewTelegramChatId(e.target.value)}
                placeholder="e.g. 123456789 (leave blank for no OTP)"
                className="w-full bg-[#170B2B] border border-fuchsia-500/35 rounded-xl px-3 py-2 text-xs font-mono text-white focus:outline-none focus:border-fuchsia-400"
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
                  const authRecord = sbUsers.find((u) => u.email.toLowerCase() === w.email.toLowerCase());
                  const tgChatId =
                    authRecord?.telegram_chat_id ?? fallbackChatIds[w.email.toLowerCase()] ?? null;
                  const isResetting = Boolean(w.userId && resettingUserId === w.userId);
                  const isEditingTelegram = editingTelegramEmail === w.email.toLowerCase();
                  const isConfirmingDelete = Boolean(w.userId && confirmDeleteUserId === w.userId);
                  const isRowBusy = Boolean(
                    busyUserId && (busyUserId === w.userId || busyUserId === w.email),
                  );

                  return (
                    <div key={w.email} className="py-3 space-y-2 text-xs">
                      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-1.5 min-w-0">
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
                            {tgChatId && (
                              <span className="text-[10px] font-mono px-1.5 py-0.5 rounded-md border bg-fuchsia-950/60 border-fuchsia-500/40 text-fuchsia-200">
                                TG OTP: {tgChatId}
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

                          <button
                            type="button"
                            title="Set Customer Telegram OTP Chat ID"
                            aria-label={`Configure Telegram OTP for ${w.email}`}
                            disabled={isRowBusy}
                            onClick={() => {
                              setConfirmDeleteUserId(null);
                              setResettingUserId(null);
                              setEditingTelegramValue(tgChatId ?? "");
                              setEditingTelegramEmail(
                                isEditingTelegram ? null : w.email.toLowerCase(),
                              );
                            }}
                            className={`inline-flex items-center gap-1 px-2 py-1 rounded-lg font-medium cursor-pointer disabled:opacity-50 ${
                              tgChatId
                                ? "bg-fuchsia-950/70 hover:bg-fuchsia-900 text-fuchsia-200 border border-fuchsia-500/40"
                                : "bg-[#221140] hover:bg-[#301959] text-slate-200"
                            }`}
                          >
                            <Send className="w-3 h-3 shrink-0" />
                            <span>{tgChatId ? "Edit TG" : "TG OTP"}</span>
                          </button>

                          {sbAdminEnabled && w.userId ? (
                            <>
                              <button
                                type="button"
                                title="Reset customer password"
                                aria-label={`Reset password for ${w.email}`}
                                disabled={isRowBusy}
                                onClick={() => {
                                  setConfirmDeleteUserId(null);
                                  setEditingTelegramEmail(null);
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
                                  setEditingTelegramEmail(null);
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

                      {isEditingTelegram && (
                        <div className="flex flex-wrap items-center gap-2 pt-1 pl-2 border-l-2 border-fuchsia-500/40">
                          <input
                            type="text"
                            inputMode="numeric"
                            value={editingTelegramValue}
                            onChange={(e) => setEditingTelegramValue(e.target.value)}
                            placeholder="Customer Telegram Chat ID (leave blank to disable)"
                            className="flex-1 min-w-[170px] bg-[#170B2B] border border-fuchsia-500/35 rounded-lg px-2.5 py-1 text-xs font-mono text-white focus:outline-none focus:border-fuchsia-400"
                          />
                          <button
                            type="button"
                            disabled={testingTelegram || !telegramStatus?.configured || !editingTelegramValue.trim()}
                            onClick={() => handleTestTelegramChatId(editingTelegramValue)}
                            className="px-2.5 py-1 rounded-lg bg-[#170B2B] hover:bg-[#221140] border border-fuchsia-500/35 text-slate-200 cursor-pointer disabled:opacity-50"
                          >
                            Test
                          </button>
                          <button
                            type="button"
                            disabled={isRowBusy}
                            onClick={() => handleSaveUserTelegram(w.userId, w.email, editingTelegramValue)}
                            className="px-2.5 py-1 rounded-lg bg-fuchsia-600 hover:bg-fuchsia-500 text-white font-semibold cursor-pointer disabled:opacity-50"
                          >
                            {isRowBusy ? "Saving..." : editingTelegramValue.trim() ? "Save TG OTP" : "Disable OTP"}
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setEditingTelegramEmail(null);
                              setEditingTelegramValue("");
                            }}
                            className="px-2 py-1 rounded-lg bg-[#170B2B] hover:bg-[#221140] text-slate-300 cursor-pointer"
                          >
                            Cancel
                          </button>
                        </div>
                      )}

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

      {/* Telegram Bot OTP (2FA) Setup & Admin Protection */}
      <div className="bg-[#0E071B] border border-fuchsia-500/30 rounded-2xl p-4 sm:p-5 space-y-4 min-w-0">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <Send className="w-4 h-4 text-fuchsia-400 shrink-0" />
            <div className="min-w-0">
              <div className="text-sm font-semibold text-white">Telegram Bot OTP Verification (2FA)</div>
              <p className="text-xs text-slate-400">
                Link a Telegram Chat ID to require a 6-digit Telegram OTP after password sign-in.
              </p>
            </div>
          </div>

          <span
            className={`text-[11px] font-mono px-2.5 py-1 rounded-lg border shrink-0 ${
              telegramStatus?.configured
                ? "bg-emerald-950/60 border-emerald-500/35 text-emerald-300"
                : "bg-amber-950/60 border-amber-500/35 text-amber-200"
            }`}
          >
            {telegramStatus?.configured
              ? `Bot Active${telegramStatus.botUsername ? ` (${telegramStatus.botUsername})` : ""}`
              : "TELEGRAM_BOT_TOKEN Missing"}
          </span>
        </div>

        {!telegramStatus?.configured && (
          <div className="bg-[#170B2B] border border-fuchsia-500/20 rounded-xl p-3 text-xs text-slate-300 space-y-1">
            {telegramStatus?.error ? (
              <div className="text-amber-300 font-medium">{telegramStatus.error}</div>
            ) : (
              <>
                <div className="font-semibold text-fuchsia-200">Quick Setup (Free):</div>
                <div>1. Add <span className="font-mono text-white">TELEGRAM_BOT_TOKEN</span> to your Vercel Environment Variables &amp; Redeploy.</div>
                <div>2. Open your bot in Telegram and press <span className="font-mono text-white">/start</span>.</div>
                <div>3. Paste your Chat ID (e.g. <span className="font-mono text-white">123456789</span>) below, click Send Test, and Save Admin OTP.</div>
              </>
            )}
          </div>
        )}

        {(() => {
          const adminUser = sbUsers.find((u) => u.role === "admin");
          const targetAdminId = adminUser?.id || telegramStatus?.currentAdminUserId || undefined;
          const targetAdminEmail =
            adminUser?.email || telegramStatus?.currentAdminEmail || "atulay@rezzex.top";

          return (
            <div className="space-y-2.5 pt-2 border-t border-fuchsia-500/15">
              <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-3">
                <div className="flex-1 min-w-0 space-y-1">
                  <label htmlFor="admin-self-tg" className="block text-[11px] font-medium text-slate-300">
                    Admin Account ({targetAdminEmail}) Telegram Chat ID
                  </label>
                  <input
                    id="admin-self-tg"
                    type="text"
                    inputMode="numeric"
                    value={adminTelegramInput}
                    onChange={(e) => setAdminTelegramInput(e.target.value)}
                    placeholder="Enter your Telegram Chat ID (e.g. 123456789)"
                    className="w-full bg-[#170B2B] border border-fuchsia-500/35 rounded-xl px-3 py-2 text-xs font-mono text-white focus:outline-none focus:border-fuchsia-400"
                  />
                </div>

                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  <button
                    type="button"
                    disabled={testingTelegram || !telegramStatus?.configured || !adminTelegramInput.trim()}
                    onClick={() => handleTestTelegramChatId(adminTelegramInput)}
                    className="px-3 py-2 text-xs font-semibold text-slate-200 bg-[#170B2B] hover:bg-[#221140] border border-fuchsia-500/35 rounded-xl cursor-pointer disabled:opacity-50"
                  >
                    {testingTelegram ? "Sending..." : "Send Test"}
                  </button>
                  <button
                    type="button"
                    disabled={savingAdminTelegram}
                    onClick={() =>
                      handleSaveUserTelegram(targetAdminId, targetAdminEmail, adminTelegramInput, true)
                    }
                    className="px-3.5 py-2 text-xs font-semibold text-white bg-fuchsia-600 hover:bg-fuchsia-500 rounded-xl cursor-pointer disabled:opacity-50"
                  >
                    {savingAdminTelegram
                      ? "Saving..."
                      : adminTelegramInput.trim()
                        ? "Save Admin OTP"
                        : "Disable Admin OTP"}
                  </button>
                </div>
              </div>

              {!sbAdminEnabled && (
                <p className="text-[11px] text-slate-400">
                  Preview session mode: saves for the active server session here. On Vercel (where{" "}
                  <span className="font-mono text-slate-300">SUPABASE_SERVICE_ROLE_KEY</span> is set), it persists permanently.
                </p>
              )}
            </div>
          );
        })()}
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
