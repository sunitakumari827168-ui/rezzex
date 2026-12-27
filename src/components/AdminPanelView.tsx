import { useCallback, useEffect, useState } from "react";
import {
  Ban,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  Database,
  Eye,
  EyeOff,
  Lock,
  Minus,
  Plus,
  ReceiptText,
  RefreshCw,
  Send,
  Shield,
  ShieldAlert,
  Trash2,
  Unlock,
  UserPlus,
  XCircle,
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
}

interface PendingSignupRequest {
  id: string;
  email: string;
  username: string;
  utr: string;
  feeInr: number;
  bonusUsdt: number;
  submittedAt: string;
}

interface RegistrationSettings {
  feeInr: number;
  bonusUsdt: number;
  upiId: string;
  upiName: string;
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
  userMarkupOverrides?: Record<string, number>;
  inrPerUsdt: number;
  storefrontEnabled: boolean;
  productsCount: number;
  catalogProducts: AdminProductItem[];
  orders: DeliveredOrder[];
  purchasesLocked?: boolean;
  maxKeysPerOrder?: number;
  maxOrderUsdt?: number;
  auditLog?: Array<{ id: string; at: string; actor: string; action: string; detail: string }>;
  adminOtpStatus?: {
    configured: boolean;
    channel: "fast2sms" | "twilio" | "telegram" | null;
    maskedTarget: string | null;
  };
}

interface TelegramBotStatus {
  configured: boolean;
  botUsername: string | null;
  botName: string | null;
  adminEnvChatId?: string | null;
  error?: string;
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
  const [loadingOverview, setLoadingOverview] = useState(false);
  const [overviewError, setOverviewError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);

  const [sbWallets, setSbWallets] = useState<SupabaseWalletRow[]>([]);
  const [sbUsers, setSbUsers] = useState<SupabaseAdminUser[]>([]);
  const [sbAdminEnabled, setSbAdminEnabled] = useState(false);
  const [sbNeedsSetup, setSbNeedsSetup] = useState(false);
  const [sbError, setSbError] = useState<string | null>(null);
  const [copiedSql, setCopiedSql] = useState(false);

  const [newUsername, setNewUsername] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [newBalanceUsdt, setNewBalanceUsdt] = useState("10");
  const [creatingCustomer, setCreatingCustomer] = useState(false);
  const [creditAmounts, setCreditAmounts] = useState<Record<string, string>>({});
  const [confirmDeleteUserId, setConfirmDeleteUserId] = useState<string | null>(null);
  const [confirmBanUserId, setConfirmBanUserId] = useState<string | null>(null);
  const [confirmRejectId, setConfirmRejectId] = useState<string | null>(null);
  const [busyUserId, setBusyUserId] = useState<string | null>(null);
  const [userRateInputs, setUserRateInputs] = useState<Record<string, string>>({});
  const [busyRateEmail, setBusyRateEmail] = useState<string | null>(null);
  const [walletFeedback, setWalletFeedback] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

  const [maxQtyInput, setMaxQtyInput] = useState("5");
  const [maxSpendInput, setMaxSpendInput] = useState("10");
  const [savingSafety, setSavingSafety] = useState(false);

  const [pendingSignups, setPendingSignups] = useState<PendingSignupRequest[]>([]);
  const [regUpiInput, setRegUpiInput] = useState("");
  const [regUpiNameInput, setRegUpiNameInput] = useState("REZZEX");
  const [regFeeInput, setRegFeeInput] = useState("250");
  const [regBonusInput, setRegBonusInput] = useState("10");
  const [savingRegSettings, setSavingRegSettings] = useState(false);
  const [busyPendingId, setBusyPendingId] = useState<string | null>(null);

  const [telegramStatus, setTelegramStatus] = useState<TelegramBotStatus | null>(null);
  const [testChatIdInput, setTestChatIdInput] = useState("");
  const [testingTelegram, setTestingTelegram] = useState(false);

  const [multiplierInput, setMultiplierInput] = useState("1");
  const [markupInput, setMarkupInput] = useState("20");
  const [rateInput, setRateInput] = useState("100");
  const [savingPricing, setSavingPricing] = useState<string | null>(null);
  const [togglingStore, setTogglingStore] = useState(false);
  const [togglingProductId, setTogglingProductId] = useState<number | null>(null);
  const [copiedOrderId, setCopiedOrderId] = useState<string | null>(null);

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
      } else {
        setSbError(error.message);
      }
      return;
    }
    setSbNeedsSetup(false);
    setSbWallets(
      (data ?? []).map((row) => ({
        email: String(row.email),
        username: String(row.username),
        balance: Math.round((Number(row.balance) || 0) * 100) / 100,
        updated_at: String(row.updated_at ?? ""),
      })),
    );
  }, []);

  const loadOverview = useCallback(async () => {
    setLoadingOverview(true);
    setOverviewError(null);
    try {
      const headers = { Authorization: `Bearer ${authToken}` };
      const [ovRes, usersRes, pendingRes, tgRes] = await Promise.all([
        fetch("/api/admin/overview", { headers }),
        fetch("/api/admin/supabase-users", { headers }),
        fetch("/api/admin/pending-signups", { headers }),
        fetch("/api/admin/telegram-status", { headers }),
        loadSupabaseWallets(),
      ]);

      if (ovRes.status === 401) {
        const err = await parseJsonSafe<{ message?: string }>(ovRes);
        onUnauthorized(err?.message);
        return;
      }

      const ovData = await parseJsonSafe<AdminOverviewResponse>(ovRes);
      if (ovRes.ok && ovData?.status === "success") {
        setOverview(ovData);
        setMultiplierInput(String(ovData.rateMultiplier ?? 1));
        setMarkupInput(String(ovData.markupPercent ?? 20));
        setRateInput(String(ovData.inrPerUsdt ?? 100));
        setMaxQtyInput(String(ovData.maxKeysPerOrder ?? 5));
        setMaxSpendInput(String(ovData.maxOrderUsdt ?? 10));
        if (ovData.userMarkupOverrides && typeof ovData.userMarkupOverrides === "object") {
          setUserRateInputs((prev) => {
            const next = { ...prev };
            for (const [em, val] of Object.entries(ovData.userMarkupOverrides ?? {})) {
              if (next[em] === undefined) next[em] = String(val);
            }
            return next;
          });
        }
        if (typeof ovData.supabaseAdminEnabled === "boolean") {
          setSbAdminEnabled(ovData.supabaseAdminEnabled);
        }
        onBalanceChanged?.(ovData.resellerBalanceUsdt);
      } else if (ovData?.message) {
        setOverviewError(ovData.message);
      }

      const uData = await parseJsonSafe<{
        status: string;
        configured?: boolean;
        users?: SupabaseAdminUser[];
      }>(usersRes);
      if (usersRes.ok && uData?.status === "success") {
        setSbAdminEnabled(Boolean(uData.configured));
        setSbUsers(Array.isArray(uData.users) ? uData.users : []);
      }

      const pData = await parseJsonSafe<{
        status: string;
        settings?: RegistrationSettings;
        pending?: PendingSignupRequest[];
      }>(pendingRes);
      if (pendingRes.ok && pData?.status === "success") {
        setPendingSignups(Array.isArray(pData.pending) ? pData.pending : []);
        if (pData.settings) {
          setRegUpiInput(pData.settings.upiId ?? "");
          setRegUpiNameInput(pData.settings.upiName ?? "REZZEX");
          setRegFeeInput(String(pData.settings.feeInr ?? 250));
          setRegBonusInput(String(pData.settings.bonusUsdt ?? 10));
        }
      }

      const tgData = await parseJsonSafe<TelegramBotStatus & { status: string }>(tgRes);
      if (tgRes.ok && tgData?.status === "success") {
        setTelegramStatus(tgData);
        if (tgData.adminEnvChatId) {
          setTestChatIdInput((prev) => prev || tgData.adminEnvChatId || "");
        }
      }
    } catch {
      setOverviewError("Could not reach backend admin service.");
    } finally {
      setLoadingOverview(false);
    }
  }, [authToken, loadSupabaseWallets, onBalanceChanged, onUnauthorized]);

  useEffect(() => {
    void loadOverview();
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

  const handleCreateCustomer = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newUsername.trim() || newPassword.length < 6) {
      setSbError("Enter a username/email and a password (min 6 characters).");
      return;
    }
    setCreatingCustomer(true);
    setSbError(null);
    setActionNotice(null);
    try {
      const res = await fetch("/api/admin/supabase-users", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${authToken}`,
        },
        body: JSON.stringify({
          identifier: newUsername.trim(),
          password: newPassword,
          balance: Number(newBalanceUsdt) || 0,
        }),
      });
      const data = await parseJsonSafe<{
        status: string;
        message?: string;
        adminBalance?: number;
        user?: SupabaseAdminUser;
      }>(res);
      if (!res.ok || data?.status !== "success") {
        setSbError(data?.message ?? "Could not create customer account.");
        return;
      }
      setNewUsername("");
      setNewPassword("");
      setNewBalanceUsdt("10");
      setActionNotice(
        `Created "${data.user?.email ?? resolveLoginEmail(newUsername)}" with $${Number(data.user?.balance ?? 0).toFixed(2)} USDT.`,
      );
      if (typeof data.adminBalance === "number") onBalanceChanged?.(data.adminBalance);
      await loadOverview();
    } finally {
      setCreatingCustomer(false);
    }
  };

  const applyLocalWalletBalance = (email: string, username: string, nextBalance: number) => {
    const key = email.toLowerCase();
    const nowIso = new Date().toISOString();
    setSbWallets((prev) => {
      const idx = prev.findIndex((w) => w.email.toLowerCase() === key);
      if (idx >= 0) {
        const next = [...prev];
        next[idx] = { ...next[idx], balance: nextBalance, updated_at: nowIso };
        return next;
      }
      return [{ email: key, username, balance: nextBalance, updated_at: nowIso }, ...prev];
    });
    setSbUsers((prev) =>
      prev.map((u) => (u.email.toLowerCase() === key ? { ...u, balance: nextBalance } : u)),
    );
  };

  const adjustWalletViaSupabaseRls = async (
    item: { email: string; username: string },
    delta: number,
  ): Promise<{ ok: true; balance: number } | { ok: false; message: string }> => {
    const client = await ensureSupabaseClient();
    if (!client) {
      return { ok: false, message: "Supabase client is not configured." };
    }
    const emailLower = item.email.trim().toLowerCase();
    const { data: rows, error: selErr } = await client
      .from("wallets")
      .select("email, username, balance")
      .ilike("email", emailLower)
      .limit(1);
    if (selErr) {
      if (isMissingWalletsTableError(selErr)) setSbNeedsSetup(true);
      return { ok: false, message: selErr.message };
    }
    const existing = Array.isArray(rows) ? rows[0] : null;
    const targetEmail = existing?.email ? String(existing.email) : emailLower;
    const curBal = existing ? Math.round((Number(existing.balance) || 0) * 100) / 100 : 0;
    const nextBalance = Math.max(0, Math.round((curBal + delta) * 100) / 100);
    const nowIso = new Date().toISOString();

    let writeErr: { message: string } | null = null;
    if (existing) {
      const r = await client
        .from("wallets")
        .update({ username: item.username, balance: nextBalance, updated_at: nowIso })
        .eq("email", targetEmail);
      writeErr = r.error;
      if (writeErr && /updated_at/i.test(writeErr.message)) {
        const retry = await client
          .from("wallets")
          .update({ username: item.username, balance: nextBalance })
          .eq("email", targetEmail);
        writeErr = retry.error;
      }
    } else {
      const r = await client
        .from("wallets")
        .insert({ email: targetEmail, username: item.username, balance: nextBalance, updated_at: nowIso });
      writeErr = r.error;
      if (writeErr && /updated_at/i.test(writeErr.message)) {
        const retry = await client
          .from("wallets")
          .insert({ email: targetEmail, username: item.username, balance: nextBalance });
        writeErr = retry.error;
      }
    }
    if (writeErr) {
      if (isMissingWalletsTableError(writeErr)) setSbNeedsSetup(true);
      return { ok: false, message: writeErr.message };
    }
    return { ok: true, balance: nextBalance };
  };

  const handleAdjustWallet = async (
    item: { email: string; username: string },
    delta: number,
  ) => {
    if (!Number.isFinite(delta) || delta === 0) return;
    setBusyUserId(item.email);
    setSbError(null);
    setActionNotice(null);
    setWalletFeedback(null);
    try {
      const res = await fetch("/api/admin/wallets/adjust", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${authToken}`,
        },
        body: JSON.stringify({ email: item.email, username: item.username, delta }),
      });
      if (res.status === 401) {
        const err = await parseJsonSafe<{ message?: string }>(res);
        onUnauthorized(err?.message);
        return;
      }
      const data = await parseJsonSafe<{
        status: string;
        code?: string;
        balance?: number;
        adminBalance?: number;
        message?: string;
      }>(res);

      let confirmedBalance: number | null = null;
      if (res.ok && data?.status === "success" && typeof data.balance === "number") {
        confirmedBalance = data.balance;
        if (typeof data.adminBalance === "number") onBalanceChanged?.(data.adminBalance);
      } else if (res.status === 503 || data?.code === "MISSING_SERVICE_KEY") {
        const rlsRes = await adjustWalletViaSupabaseRls(item, delta);
        if (!rlsRes.ok) {
          setSbError(rlsRes.message);
          setWalletFeedback({ kind: "error", text: `Could not update wallet: ${rlsRes.message}` });
          return;
        }
        confirmedBalance = rlsRes.balance;
      } else {
        const msg = data?.message ?? `Could not adjust customer wallet (HTTP ${res.status}).`;
        setSbError(msg);
        setWalletFeedback({ kind: "error", text: msg });
        return;
      }

      setCreditAmounts((prev) => ({ ...prev, [item.email]: "" }));
      applyLocalWalletBalance(item.email, item.username, confirmedBalance);
      const okMsg = `Updated "${item.username}" wallet to $${confirmedBalance.toFixed(2)} USDT.`;
      setActionNotice(okMsg);
      setWalletFeedback({ kind: "ok", text: okMsg });
      void loadOverview();
    } catch {
      const msg = "Network error while updating wallet balance.";
      setSbError(msg);
      setWalletFeedback({ kind: "error", text: msg });
    } finally {
      setBusyUserId(null);
    }
  };

  const handleSaveUserRate = async (
    item: { email: string; username: string },
    markupValue: number | null,
  ) => {
    const key = item.email.toLowerCase();
    setBusyRateEmail(key);
    setWalletFeedback(null);
    setActionNotice(null);
    try {
      const res = await fetch("/api/admin/user-rate", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${authToken}`,
        },
        body: JSON.stringify({
          email: key,
          username: item.username,
          markupPercent: markupValue,
        }),
      });
      if (res.status === 401) {
        const err = await parseJsonSafe<{ message?: string }>(res);
        onUnauthorized(err?.message);
        return;
      }
      const data = await parseJsonSafe<{
        status: string;
        persisted?: boolean;
        message?: string;
        userMarkupOverrides?: Record<string, number>;
      }>(res);
      if (!res.ok || data?.status !== "success") {
        setWalletFeedback({
          kind: "error",
          text: data?.message ?? `Could not update custom rate (HTTP ${res.status}).`,
        });
        return;
      }

      const updatedMap = data.userMarkupOverrides ?? {};
      setOverview((prev) => (prev ? { ...prev, userMarkupOverrides: updatedMap } : prev));
      setUserRateInputs((prev) => ({
        ...prev,
        [key]: markupValue === null ? "" : String(markupValue),
      }));

      const defaultPct = overview?.markupPercent ?? 20;
      const baseMsg =
        markupValue === null
          ? `Reset "${item.username}" rate to default (${defaultPct}%).`
          : `Set "${item.username}" custom rate to ${markupValue}% markup (0% = cost price).`;
      const warn =
        data.persisted === false
          ? " (Warning: saved in memory only — check Supabase service role key & app_settings table.)"
          : "";
      setWalletFeedback({ kind: data.persisted === false ? "error" : "ok", text: baseMsg + warn });
      setActionNotice(baseMsg + warn);
    } catch {
      setWalletFeedback({ kind: "error", text: "Network error while saving custom user rate." });
    } finally {
      setBusyRateEmail(null);
    }
  };

  const handleToggleBan = async (u: SupabaseAdminUser) => {
    setBusyUserId(u.id);
    setSbError(null);
    try {
      const res = await fetch(`/api/admin/supabase-users/${encodeURIComponent(u.id)}/ban`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${authToken}`,
        },
        body: JSON.stringify({ banned: !u.banned }),
      });
      if (!res.ok) {
        const d = await parseJsonSafe<{ message?: string }>(res);
        setSbError(d?.message ?? "Could not update ban status.");
        return;
      }
      setConfirmBanUserId(null);
      setActionNotice(!u.banned ? `Suspended "${u.username}".` : `Restored "${u.username}".`);
      await loadOverview();
    } finally {
      setBusyUserId(null);
    }
  };

  const handleDeleteUser = async (u: SupabaseAdminUser) => {
    setBusyUserId(u.id);
    setSbError(null);
    try {
      const res = await fetch(`/api/admin/supabase-users/${encodeURIComponent(u.id)}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${authToken}` },
      });
      if (!res.ok) {
        const d = await parseJsonSafe<{ message?: string }>(res);
        setSbError(d?.message ?? "Could not delete user.");
        return;
      }
      setConfirmDeleteUserId(null);
      setActionNotice(`Deleted "${u.username}".`);
      await loadOverview();
    } finally {
      setBusyUserId(null);
    }
  };

  const handleSaveRegSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingRegSettings(true);
    setActionNotice(null);
    setOverviewError(null);
    try {
      const res = await fetch("/api/admin/registration-settings", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${authToken}`,
        },
        body: JSON.stringify({
          upiId: regUpiInput.trim(),
          upiName: regUpiNameInput.trim(),
          feeInr: Number(regFeeInput),
          bonusUsdt: Number(regBonusInput),
        }),
      });
      const data = await parseJsonSafe<{ status: string; persisted?: boolean; message?: string }>(res);
      if (!res.ok || data?.status !== "success") {
        setOverviewError(data?.message ?? "Could not save activation settings.");
        return;
      }
      setActionNotice(
        data.persisted === false
          ? "Saved for current session (create app_settings table in Supabase SQL Editor to persist across restarts)."
          : "Saved activation UPI & fee settings to Supabase.",
      );
      await loadOverview();
    } finally {
      setSavingRegSettings(false);
    }
  };

  const handleApprovePending = async (reqItem: PendingSignupRequest) => {
    setBusyPendingId(reqItem.id);
    setOverviewError(null);
    try {
      const res = await fetch(
        `/api/admin/pending-signups/${encodeURIComponent(reqItem.id)}/approve`,
        { method: "POST", headers: { Authorization: `Bearer ${authToken}` } },
      );
      const data = await parseJsonSafe<{ status: string; message?: string; adminBalance?: number }>(res);
      if (!res.ok || data?.status !== "success") {
        setOverviewError(data?.message ?? "Could not approve request.");
        return;
      }
      if (typeof data.adminBalance === "number") onBalanceChanged?.(data.adminBalance);
      setActionNotice(`Approved "${reqItem.username}" with $${reqItem.bonusUsdt.toFixed(2)} USDT.`);
      await loadOverview();
    } finally {
      setBusyPendingId(null);
    }
  };

  const handleRejectPending = async (reqItem: PendingSignupRequest) => {
    setBusyPendingId(reqItem.id);
    setOverviewError(null);
    try {
      const res = await fetch(`/api/admin/pending-signups/${encodeURIComponent(reqItem.id)}/reject`, {
        method: "POST",
        headers: { Authorization: `Bearer ${authToken}` },
      });
      const data = await parseJsonSafe<{ status: string; message?: string }>(res);
      if (!res.ok || data?.status !== "success") {
        setOverviewError(data?.message ?? "Could not reject request.");
        return;
      }
      setConfirmRejectId(null);
      setActionNotice(`Rejected request for "${reqItem.username}".`);
      await loadOverview();
    } finally {
      setBusyPendingId(null);
    }
  };

  const handleSaveSafetySettings = async (payload: {
    purchasesLocked?: boolean;
    maxKeysPerOrder?: number;
    maxOrderUsdt?: number;
  }) => {
    setSavingSafety(true);
    setActionNotice(null);
    setOverviewError(null);
    try {
      const res = await fetch("/api/admin/safety-settings", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${authToken}`,
        },
        body: JSON.stringify(payload),
      });
      const data = await parseJsonSafe<{
        status: string;
        persisted?: boolean;
        purchasesLocked?: boolean;
        message?: string;
      }>(res);
      if (!res.ok || data?.status !== "success") {
        setOverviewError(data?.message ?? "Could not update safety settings.");
        return;
      }
      if (typeof payload.purchasesLocked === "boolean") {
        setActionNotice(
          payload.purchasesLocked
            ? "Emergency Purchase Lock ENABLED — all key purchases are blocked."
            : "Purchases unlocked.",
        );
      } else {
        setActionNotice("Safety order limits saved.");
      }
      await loadOverview();
    } finally {
      setSavingSafety(false);
    }
  };

  const handlePricingSave = async (
    path: string,
    body: Record<string, unknown>,
    msg: string,
    tag: string,
  ) => {
    setSavingPricing(tag);
    setActionNotice(null);
    setOverviewError(null);
    try {
      const res = await fetch(path, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${authToken}`,
        },
        body: JSON.stringify(body),
      });
      const data = await parseJsonSafe<{ status: string; persisted?: boolean; message?: string }>(res);
      if (!res.ok || data?.status !== "success") {
        setOverviewError(data?.message ?? "Could not update setting.");
        return;
      }
      setActionNotice(
        data.persisted === false
          ? `${msg} (Active now; run SQL setup for permanent persistence.)`
          : msg,
      );
      onCatalogChanged();
      await loadOverview();
    } finally {
      setSavingPricing(null);
    }
  };

  const handleToggleStorefront = async () => {
    setTogglingStore(true);
    setOverviewError(null);
    try {
      const next = !(overview?.storefrontEnabled ?? true);
      const res = await fetch("/api/admin/store-toggle", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${authToken}`,
        },
        body: JSON.stringify({ enabled: next }),
      });
      const data = await parseJsonSafe<{ status: string; persisted?: boolean; message?: string }>(res);
      if (!res.ok || data?.status !== "success") {
        setOverviewError(data?.message ?? "Could not toggle storefront status.");
        return;
      }
      setActionNotice(
        next
          ? data.persisted === false
            ? "Storefront enabled (session only — run SQL setup to persist)."
            : "Storefront enabled."
          : data.persisted === false
            ? "Storefront paused (session only — run SQL setup to persist)."
            : "Storefront paused.",
      );
      onCatalogChanged();
      await loadOverview();
    } finally {
      setTogglingStore(false);
    }
  };

  const handleToggleProduct = async (item: AdminProductItem) => {
    setTogglingProductId(item.pid);
    setOverviewError(null);
    try {
      const res = await fetch("/api/admin/products/visibility", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${authToken}`,
        },
        body: JSON.stringify({ productId: item.pid, hidden: !item.hidden }),
      });
      const data = await parseJsonSafe<{ status: string; persisted?: boolean; message?: string }>(res);
      if (!res.ok || data?.status !== "success") {
        setOverviewError(data?.message ?? "Could not update product visibility.");
        return;
      }
      setActionNotice(
        !item.hidden ? `Hidden "${item.name}" from storefront.` : `Restored "${item.name}" to storefront.`,
      );
      onCatalogChanged();
      await loadOverview();
    } finally {
      setTogglingProductId(null);
    }
  };

  const handleTestTelegram = async (e: React.FormEvent) => {
    e.preventDefault();
    setTestingTelegram(true);
    setOverviewError(null);
    try {
      const res = await fetch("/api/admin/telegram-test", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${authToken}`,
        },
        body: JSON.stringify({ chatId: testChatIdInput.trim() }),
      });
      const data = await parseJsonSafe<{ status: string; message?: string }>(res);
      if (!res.ok || data?.status !== "success") {
        setOverviewError(data?.message ?? "Could not send test message.");
        return;
      }
      setActionNotice(`Test Telegram message sent to ${testChatIdInput.trim()}.`);
    } finally {
      setTestingTelegram(false);
    }
  };

  const handleCopyKey = async (id: string, keyValue: string) => {
    try {
      await navigator.clipboard.writeText(keyValue);
      setCopiedOrderId(id);
      setTimeout(() => setCopiedOrderId(null), 1500);
    } catch {
      // Clipboard blocked
    }
  };

  const mergedCustomers = (() => {
    const map = new Map<
      string,
      { email: string; username: string; balance: number; id?: string; banned?: boolean; raw?: SupabaseAdminUser }
    >();
    for (const u of sbUsers) {
      if (u.role === "admin") continue;
      map.set(u.email.toLowerCase(), { email: u.email, username: u.username, balance: u.balance, id: u.id, banned: u.banned, raw: u });
    }
    for (const w of sbWallets) {
      const k = w.email.toLowerCase();
      if (k.startsWith("atulay@")) continue;
      const existing = map.get(k);
      if (existing) existing.balance = w.balance;
      else map.set(k, { email: w.email, username: w.username, balance: w.balance });
    }
    return Array.from(map.values());
  })();

  return (
    <div className="space-y-6 min-w-0 w-full">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 min-w-0">
          <Shield className="w-5 h-5 text-fuchsia-400 shrink-0" />
          <div>
            <h2 className="font-display text-xl font-bold text-white">Admin Panel</h2>
            <p className="text-xs text-slate-400">
              Supabase accounts, USDT wallets, account requests, and API catalog controls
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={() => void loadOverview()}
          disabled={loadingOverview}
          className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-[#170B2B] hover:bg-[#221140] border border-fuchsia-500/35 rounded-xl cursor-pointer"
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
          Supabase: {sbError}
        </div>
      )}
      {actionNotice && (
        <div className="bg-emerald-950/60 border border-emerald-500/40 rounded-xl p-3 text-xs text-emerald-200">
          {actionNotice}
        </div>
      )}

      {sbNeedsSetup && (
        <div className="bg-[#120824] border border-fuchsia-500/45 rounded-2xl p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Database className="w-4 h-4 text-fuchsia-400" />
              <span className="text-sm font-semibold text-white">Supabase Wallets SQL Setup</span>
            </div>
            <button
              type="button"
              onClick={() => void handleCopySql()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-fuchsia-600 hover:bg-fuchsia-500 rounded-xl cursor-pointer"
            >
              {copiedSql ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
              <span>{copiedSql ? "Copied SQL" : "Copy SQL"}</span>
            </button>
          </div>
          <pre className="bg-black/70 border border-fuchsia-500/20 rounded-xl p-3 text-[11px] font-mono text-emerald-300 overflow-x-auto">
            {WALLETS_SETUP_SQL}
          </pre>
        </div>
      )}

      {/* Summary Metrics */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        <div className="bg-[#0E071B] border border-fuchsia-500/25 rounded-xl p-4">
          <div className="text-xs text-slate-400">Admin Balance</div>
          <div className="mt-1 text-lg font-mono tabular-nums font-bold text-emerald-400">
            {overview?.resellerBalance?.status === "success"
              ? `$${Number(overview.resellerBalanceUsdt ?? 0).toFixed(2)} USDT`
              : "—"}
          </div>
          {overview?.resellerBalance?.status === "success" && (
            <div className="text-[11px] font-mono text-slate-400 mt-0.5">
              Upstream: ₹{Number(overview.resellerBalance.balance ?? 0).toFixed(2)}
            </div>
          )}
        </div>
        <div className="bg-[#0E071B] border border-fuchsia-500/25 rounded-xl p-4">
          <div className="text-xs text-slate-400">Pending Requests</div>
          <div className="mt-1 text-lg font-mono tabular-nums font-bold text-amber-300">
            {pendingSignups.length}
          </div>
          <div className="text-[11px] text-slate-400 mt-0.5">3 PM – 10 PM check</div>
        </div>
        <div className="bg-[#0E071B] border border-fuchsia-500/25 rounded-xl p-4">
          <div className="text-xs text-slate-400">Customer Wallets</div>
          <div className="mt-1 text-lg font-mono tabular-nums font-bold text-white">
            {mergedCustomers.length}
          </div>
          <div className="text-[11px] text-slate-400 mt-0.5">
            {overview?.productsCount ?? 0} panels active
          </div>
        </div>
        <div className="bg-[#0E071B] border border-fuchsia-500/25 rounded-xl p-4">
          <div className="text-xs text-slate-400">Session Keys</div>
          <div className="mt-1 text-lg font-mono tabular-nums font-bold text-white">
            {overview?.orders.length ?? 0}
          </div>
        </div>
      </div>

      {/* Extra Safety Controls */}
      <div className="bg-[#0E071B] border border-fuchsia-500/35 rounded-2xl p-4 sm:p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="flex items-start gap-3">
          <div
            className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 ${
              overview?.purchasesLocked
                ? "bg-red-500/20 border border-red-500/45 text-red-400"
                : "bg-emerald-500/15 border border-emerald-500/40 text-emerald-400"
            }`}
          >
            {overview?.purchasesLocked ? <Lock className="w-4 h-4" /> : <ShieldAlert className="w-4 h-4" />}
          </div>
          <div>
            <h3 className="text-sm font-semibold text-white">
              Admin Safety Guard {overview?.purchasesLocked ? "· Purchases Locked" : "· Active"}
            </h3>
            <p className="text-xs text-slate-400">
              Emergency kill-switch, max keys per order, and max USDT spend limit
            </p>
            <p className="text-[11px] mt-1">
              {overview?.adminOtpStatus?.configured ? (
                <span className="text-emerald-300">
                  Admin Login OTP: ON ({overview.adminOtpStatus.channel?.toUpperCase()} ·{" "}
                  {overview.adminOtpStatus.maskedTarget})
                </span>
              ) : (
                <span className="text-amber-300">
                  Admin Login OTP: Not configured (add ADMIN_PHONE_NUMBER + FAST2SMS_API_KEY or Twilio / Telegram secrets)
                </span>
              )}
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-end gap-2.5">
          <div className="space-y-1">
            <label className="block text-[10px] text-slate-400">Max Keys / Order</label>
            <input
              type="number"
              min={1}
              max={50}
              value={maxQtyInput}
              onChange={(e) => setMaxQtyInput(e.target.value)}
              className="w-20 px-2.5 py-1.5 text-xs font-mono bg-[#170B2B] border border-fuchsia-500/30 rounded-lg text-white"
            />
          </div>
          <div className="space-y-1">
            <label className="block text-[10px] text-slate-400">Max Spend ($)</label>
            <input
              type="number"
              min={1}
              max={500}
              step="0.5"
              value={maxSpendInput}
              onChange={(e) => setMaxSpendInput(e.target.value)}
              className="w-24 px-2.5 py-1.5 text-xs font-mono bg-[#170B2B] border border-fuchsia-500/30 rounded-lg text-white"
            />
          </div>
          <button
            type="button"
            disabled={savingSafety}
            onClick={() =>
              void handleSaveSafetySettings({
                maxKeysPerOrder: Number(maxQtyInput),
                maxOrderUsdt: Number(maxSpendInput),
              })
            }
            className="px-3 py-1.5 text-xs font-semibold bg-fuchsia-600 hover:bg-fuchsia-500 text-white rounded-lg cursor-pointer disabled:opacity-50"
          >
            Save Limits
          </button>
          <button
            type="button"
            disabled={savingSafety}
            onClick={() =>
              void handleSaveSafetySettings({ purchasesLocked: !overview?.purchasesLocked })
            }
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg cursor-pointer disabled:opacity-50 ${
              overview?.purchasesLocked
                ? "bg-emerald-600 hover:bg-emerald-500 text-white"
                : "bg-red-700 hover:bg-red-600 text-white"
            }`}
          >
            {overview?.purchasesLocked ? (
              <>
                <Unlock className="w-3.5 h-3.5" />
                <span>Unlock Purchases</span>
              </>
            ) : (
              <>
                <Lock className="w-3.5 h-3.5" />
                <span>Lock All Purchases</span>
              </>
            )}
          </button>
        </div>
      </div>

      {/* Pending Paid Signups + UPI Settings */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        <div className="lg:col-span-7 bg-[#0E071B] border border-fuchsia-500/30 rounded-2xl p-4 sm:p-5 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <ReceiptText className="w-4 h-4 text-fuchsia-400" />
              <h3 className="text-sm font-semibold text-white">
                Account Requests (₹{regFeeInput} → ${Number(regBonusInput || 10).toFixed(2)} USDT)
              </h3>
            </div>
            <span className="text-[11px] text-slate-400 flex items-center gap-1">
              <Clock className="w-3 h-3" /> 3–10 PM
            </span>
          </div>
          {pendingSignups.length === 0 ? (
            <div className="py-6 text-center border border-dashed border-fuchsia-500/20 rounded-xl text-xs text-slate-400">
              {sbAdminEnabled
                ? "No pending signup requests."
                : "Set SUPABASE_SERVICE_ROLE_KEY to load pending signup requests."}
            </div>
          ) : (
            <div className="space-y-2.5">
              {pendingSignups.map((reqItem) => (
                <div
                  key={reqItem.id}
                  className="bg-[#140A26] border border-fuchsia-500/25 rounded-xl p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2"
                >
                  <div className="text-xs min-w-0">
                    <div className="font-semibold text-white">{reqItem.username}</div>
                    <div className="text-slate-400 truncate">{reqItem.email}</div>
                    <div className="font-mono text-fuchsia-200">UTR: {reqItem.utr}</div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      disabled={busyPendingId === reqItem.id}
                      onClick={() => void handleApprovePending(reqItem)}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-semibold bg-emerald-600 hover:bg-emerald-500 text-white rounded-lg cursor-pointer"
                    >
                      <CheckCircle2 className="w-3.5 h-3.5" /> Approve
                    </button>
                    {confirmRejectId === reqItem.id ? (
                      <button
                        type="button"
                        disabled={busyPendingId === reqItem.id}
                        onClick={() => void handleRejectPending(reqItem)}
                        className="px-2.5 py-1.5 text-xs font-semibold bg-red-600 hover:bg-red-500 text-white rounded-lg cursor-pointer"
                      >
                        Confirm Reject
                      </button>
                    ) : (
                      <button
                        type="button"
                        disabled={busyPendingId === reqItem.id}
                        onClick={() => setConfirmRejectId(reqItem.id)}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-semibold bg-red-950/70 border border-red-500/40 text-red-200 rounded-lg cursor-pointer"
                      >
                        <XCircle className="w-3.5 h-3.5" /> Reject
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        <form
          onSubmit={handleSaveRegSettings}
          className="lg:col-span-5 bg-[#0E071B] border border-fuchsia-500/30 rounded-2xl p-4 sm:p-5 space-y-2.5"
        >
          <h3 className="text-sm font-semibold text-white">Activation Payment Settings</h3>
          <div className="grid grid-cols-2 gap-2">
            <input
              type="number"
              value={regFeeInput}
              onChange={(e) => setRegFeeInput(e.target.value)}
              placeholder="Fee INR"
              className="px-3 py-2 text-xs font-mono bg-[#170B2B] border border-fuchsia-500/30 rounded-lg text-white"
            />
            <input
              type="number"
              step="0.01"
              value={regBonusInput}
              onChange={(e) => setRegBonusInput(e.target.value)}
              placeholder="Bonus USDT"
              className="px-3 py-2 text-xs font-mono bg-[#170B2B] border border-fuchsia-500/30 rounded-lg text-white"
            />
          </div>
          <input
            type="text"
            value={regUpiInput}
            onChange={(e) => setRegUpiInput(e.target.value)}
            placeholder="UPI ID (optional)"
            className="w-full px-3 py-2 text-xs font-mono bg-[#170B2B] border border-fuchsia-500/30 rounded-lg text-white"
          />
          <input
            type="text"
            value={regUpiNameInput}
            onChange={(e) => setRegUpiNameInput(e.target.value)}
            placeholder="Payee Name"
            className="w-full px-3 py-2 text-xs bg-[#170B2B] border border-fuchsia-500/30 rounded-lg text-white"
          />
          <button
            type="submit"
            disabled={savingRegSettings}
            className="w-full py-2 text-xs font-semibold bg-fuchsia-600 hover:bg-fuchsia-500 text-white rounded-xl cursor-pointer"
          >
            {savingRegSettings ? "Saving..." : "Save Settings"}
          </button>
        </form>
      </div>

      {/* Create Customer + Customer List */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        <form
          onSubmit={handleCreateCustomer}
          className="lg:col-span-4 bg-[#0E071B] border border-fuchsia-500/30 rounded-2xl p-4 sm:p-5 space-y-3"
        >
          <div className="flex items-center gap-2">
            <UserPlus className="w-4 h-4 text-fuchsia-400" />
            <h3 className="text-sm font-semibold text-white">Create Customer</h3>
          </div>
          <input
            type="text"
            value={newUsername}
            onChange={(e) => setNewUsername(e.target.value)}
            placeholder="Username or Email"
            className="w-full px-3 py-2 text-xs bg-[#170B2B] border border-fuchsia-500/30 rounded-lg text-white"
          />
          <input
            type="password"
            value={newPassword}
            onChange={(e) => setNewPassword(e.target.value)}
            placeholder="Password (min 6 chars)"
            className="w-full px-3 py-2 text-xs bg-[#170B2B] border border-fuchsia-500/30 rounded-lg text-white"
          />
          <input
            type="number"
            step="0.01"
            min="0"
            value={newBalanceUsdt}
            onChange={(e) => setNewBalanceUsdt(e.target.value)}
            placeholder="Initial USDT"
            className="w-full px-3 py-2 text-xs font-mono bg-[#170B2B] border border-fuchsia-500/30 rounded-lg text-white"
          />
          <button
            type="submit"
            disabled={creatingCustomer}
            className="w-full py-2.5 text-xs font-semibold text-white bg-gradient-to-r from-fuchsia-600 to-pink-500 rounded-xl cursor-pointer disabled:opacity-50"
          >
            {creatingCustomer ? "Creating..." : "Create Customer"}
          </button>
        </form>

        <div className="lg:col-span-8 bg-[#0E071B] border border-fuchsia-500/30 rounded-2xl p-4 sm:p-5 space-y-3">
          <h3 className="text-sm font-semibold text-white">Customer Accounts & Wallets</h3>
          {walletFeedback && (
            <div
              className={`rounded-xl px-3 py-2 text-xs border ${
                walletFeedback.kind === "ok"
                  ? "bg-emerald-950/60 border-emerald-500/40 text-emerald-200"
                  : "bg-red-950/60 border-red-500/40 text-red-200"
              }`}
            >
              {walletFeedback.text}
            </div>
          )}
          {mergedCustomers.length === 0 ? (
            <div className="py-6 text-center border border-dashed border-fuchsia-500/20 rounded-xl text-xs text-slate-400">
              No customer accounts loaded yet.
            </div>
          ) : (
            <div className="space-y-2.5">
              {mergedCustomers.map((c) => {
                const emailKey = c.email.toLowerCase();
                const customVal = Number(creditAmounts[c.email] ?? "");
                const overridePct = overview?.userMarkupOverrides?.[emailKey];
                const hasOverride = typeof overridePct === "number";
                const defaultPct = overview?.markupPercent ?? 20;
                const rateDraft = userRateInputs[emailKey] ?? (hasOverride ? String(overridePct) : "");
                const parsedRate = rateDraft.trim() === "" ? NaN : Number(rateDraft);
                const rateBusy = busyRateEmail === emailKey;
                return (
                  <div
                    key={c.email}
                    className="bg-[#140A26] border border-fuchsia-500/20 rounded-xl p-3 space-y-2.5"
                  >
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                      <div className="text-xs min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-semibold text-white">{c.username}</span>
                          <span
                            className={`text-[10px] font-mono px-1.5 py-0.5 rounded border ${
                              hasOverride
                                ? "bg-fuchsia-500/15 border-fuchsia-400/40 text-fuchsia-200"
                                : "bg-[#0E071B] border-fuchsia-500/20 text-slate-400"
                            }`}
                          >
                            {hasOverride ? `Rate: +${overridePct}%` : `Default: +${defaultPct}%`}
                          </span>
                        </div>
                        <div className="text-slate-400 truncate">{c.email}</div>
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                        <span className="font-mono font-bold text-emerald-400 text-xs mr-1">
                          ${c.balance.toFixed(2)}
                        </span>
                        <button
                          type="button"
                          disabled={busyUserId === c.email}
                          onClick={() => void handleAdjustWallet(c, 5)}
                          className="px-2 py-1 text-[11px] bg-[#1B1033] hover:bg-[#2A194F] text-white rounded-lg cursor-pointer disabled:opacity-40"
                        >
                          +5
                        </button>
                        <button
                          type="button"
                          disabled={busyUserId === c.email}
                          onClick={() => void handleAdjustWallet(c, 25)}
                          className="px-2 py-1 text-[11px] bg-[#1B1033] hover:bg-[#2A194F] text-white rounded-lg cursor-pointer disabled:opacity-40"
                        >
                          +25
                        </button>
                        <input
                          type="number"
                          min="0"
                          step="0.01"
                          value={creditAmounts[c.email] ?? ""}
                          onChange={(e) =>
                            setCreditAmounts((prev) => ({ ...prev, [c.email]: e.target.value }))
                          }
                          placeholder="USDT"
                          className="w-16 px-2 py-1 text-[11px] font-mono bg-[#0E071B] border border-fuchsia-500/30 rounded-lg text-white"
                        />
                        <button
                          type="button"
                          title="Add USDT"
                          disabled={busyUserId === c.email || !Number.isFinite(customVal) || customVal <= 0}
                          onClick={() => void handleAdjustWallet(c, customVal)}
                          className="p-1 bg-emerald-700 hover:bg-emerald-600 text-white rounded-lg cursor-pointer disabled:opacity-40"
                        >
                          <Plus className="w-3 h-3" />
                        </button>
                        <button
                          type="button"
                          title="Deduct USDT"
                          disabled={busyUserId === c.email || !Number.isFinite(customVal) || customVal <= 0}
                          onClick={() => void handleAdjustWallet(c, -customVal)}
                          className="p-1 bg-amber-700 hover:bg-amber-600 text-white rounded-lg cursor-pointer disabled:opacity-40"
                        >
                          <Minus className="w-3 h-3" />
                        </button>
                        {c.raw && (
                          <>
                            {confirmBanUserId === c.raw.id ? (
                              <button
                                type="button"
                                onClick={() => void handleToggleBan(c.raw!)}
                                className="px-2 py-0.5 text-[10px] bg-amber-600 text-white rounded cursor-pointer"
                              >
                                {c.banned ? "Unban" : "Ban"}
                              </button>
                            ) : (
                              <button
                                type="button"
                                onClick={() => setConfirmBanUserId(c.raw!.id)}
                                className="p-1 text-amber-300 hover:text-amber-200 cursor-pointer"
                                title={c.banned ? "Restore" : "Suspend"}
                              >
                                <Ban className="w-3.5 h-3.5" />
                              </button>
                            )}
                            {confirmDeleteUserId === c.raw.id ? (
                              <button
                                type="button"
                                onClick={() => void handleDeleteUser(c.raw!)}
                                className="px-2 py-0.5 text-[10px] bg-red-600 text-white rounded cursor-pointer"
                              >
                                Confirm
                              </button>
                            ) : (
                              <button
                                type="button"
                                onClick={() => setConfirmDeleteUserId(c.raw!.id)}
                                className="p-1 text-red-400 hover:text-red-300 cursor-pointer"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            )}
                          </>
                        )}
                      </div>
                    </div>

                    <div className="pt-2 border-t border-fuchsia-500/15 flex flex-wrap items-center justify-between gap-2 text-[11px]">
                      <span className="text-slate-400">
                        Custom Rate Markup <span className="text-slate-500">(0% = cost price)</span>
                      </span>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <input
                          type="number"
                          min="0"
                          max="500"
                          step="1"
                          value={rateDraft}
                          onChange={(e) =>
                            setUserRateInputs((prev) => ({ ...prev, [emailKey]: e.target.value }))
                          }
                          placeholder={`${defaultPct}%`}
                          className="w-16 px-2 py-1 text-[11px] font-mono bg-[#0E071B] border border-fuchsia-500/30 rounded-lg text-white"
                        />
                        <span className="text-slate-400 font-mono">%</span>
                        <button
                          type="button"
                          disabled={
                            rateBusy || !Number.isFinite(parsedRate) || parsedRate < 0 || parsedRate > 500
                          }
                          onClick={() => void handleSaveUserRate(c, parsedRate)}
                          className="px-2.5 py-1 text-[11px] font-semibold bg-fuchsia-600 hover:bg-fuchsia-500 text-white rounded-lg cursor-pointer disabled:opacity-40"
                        >
                          {rateBusy ? "Saving..." : "Set Rate"}
                        </button>
                        {hasOverride && (
                          <button
                            type="button"
                            disabled={rateBusy}
                            onClick={() => void handleSaveUserRate(c, null)}
                            className="px-2 py-1 text-[11px] bg-[#1B1033] hover:bg-[#2A194F] text-slate-200 rounded-lg cursor-pointer disabled:opacity-40"
                          >
                            Reset
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* Pricing & Telegram */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        <div className="lg:col-span-7 bg-[#0E071B] border border-fuchsia-500/30 rounded-2xl p-4 sm:p-5 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-sm font-semibold text-white">Pricing & Storefront</h3>
            <button
              type="button"
              disabled={togglingStore}
              onClick={() => void handleToggleStorefront()}
              className={`px-3 py-1 text-xs font-semibold rounded-lg cursor-pointer ${
                (overview?.storefrontEnabled ?? true)
                  ? "bg-emerald-600 text-white"
                  : "bg-amber-600 text-white"
              }`}
            >
              {(overview?.storefrontEnabled ?? true) ? "Storefront Live" : "Storefront Paused"}
            </button>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void handlePricingSave(
                  "/api/admin/rate-multiplier",
                  { rateMultiplier: Number(multiplierInput) },
                  `Multiplier updated to ${multiplierInput}x.`,
                  "mult",
                );
              }}
              className="space-y-1"
            >
              <label className="block text-[11px] text-slate-400">Multiplier (x)</label>
              <div className="flex gap-1">
                <input
                  type="number"
                  step="0.1"
                  value={multiplierInput}
                  onChange={(e) => setMultiplierInput(e.target.value)}
                  className="w-full min-w-0 px-2.5 py-2 text-xs font-mono bg-[#170B2B] border border-fuchsia-500/30 rounded-lg text-white"
                />
                <button
                  type="submit"
                  disabled={savingPricing === "mult"}
                  className="px-2.5 py-2 text-xs bg-fuchsia-600 hover:bg-fuchsia-500 text-white rounded-lg cursor-pointer"
                >
                  Save
                </button>
              </div>
            </form>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void handlePricingSave(
                  "/api/admin/markup",
                  { markupPercent: Number(markupInput) },
                  `Markup updated to ${markupInput}%.`,
                  "mk",
                );
              }}
              className="space-y-1"
            >
              <label className="block text-[11px] text-slate-400">Markup (%)</label>
              <div className="flex gap-1">
                <input
                  type="number"
                  value={markupInput}
                  onChange={(e) => setMarkupInput(e.target.value)}
                  className="w-full min-w-0 px-2.5 py-2 text-xs font-mono bg-[#170B2B] border border-fuchsia-500/30 rounded-lg text-white"
                />
                <button
                  type="submit"
                  disabled={savingPricing === "mk"}
                  className="px-2.5 py-2 text-xs bg-fuchsia-600 hover:bg-fuchsia-500 text-white rounded-lg cursor-pointer"
                >
                  Save
                </button>
              </div>
            </form>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void handlePricingSave(
                  "/api/admin/currency-rate",
                  { inrPerUsdt: Number(rateInput) },
                  `INR/USDT updated to ₹${rateInput}.`,
                  "rate",
                );
              }}
              className="space-y-1"
            >
              <label className="block text-[11px] text-slate-400">INR / USDT (₹)</label>
              <div className="flex gap-1">
                <input
                  type="number"
                  value={rateInput}
                  onChange={(e) => setRateInput(e.target.value)}
                  className="w-full min-w-0 px-2.5 py-2 text-xs font-mono bg-[#170B2B] border border-fuchsia-500/30 rounded-lg text-white"
                />
                <button
                  type="submit"
                  disabled={savingPricing === "rate"}
                  className="px-2.5 py-2 text-xs bg-fuchsia-600 hover:bg-fuchsia-500 text-white rounded-lg cursor-pointer"
                >
                  Save
                </button>
              </div>
            </form>
          </div>
        </div>

        <form
          onSubmit={handleTestTelegram}
          className="lg:col-span-5 bg-[#0E071B] border border-fuchsia-500/30 rounded-2xl p-4 sm:p-5 space-y-2.5"
        >
          <div className="flex items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-semibold text-white">Telegram Bot</h3>
              <p className="text-[11px] text-slate-400">
                {telegramStatus?.configured
                  ? `@${telegramStatus.botUsername || telegramStatus.botName}`
                  : "TELEGRAM_BOT_TOKEN not configured"}
              </p>
            </div>
            <Send className="w-4 h-4 text-fuchsia-400" />
          </div>
          <div className="flex gap-2">
            <input
              type="text"
              value={testChatIdInput}
              onChange={(e) => setTestChatIdInput(e.target.value.replace(/\D/g, ""))}
              placeholder="Chat ID"
              className="flex-1 min-w-0 px-3 py-2 text-xs font-mono bg-[#170B2B] border border-fuchsia-500/30 rounded-lg text-white"
            />
            <button
              type="submit"
              disabled={testingTelegram || !telegramStatus?.configured}
              className="px-3 py-2 text-xs font-semibold bg-fuchsia-600 text-white rounded-lg cursor-pointer disabled:opacity-50"
            >
              Test
            </button>
          </div>
        </form>
      </div>

      {/* Product Visibility */}
      {overview?.catalogProducts && overview.catalogProducts.length > 0 && (
        <div className="bg-[#0E071B] border border-fuchsia-500/30 rounded-2xl overflow-hidden">
          <div className="p-4 border-b border-fuchsia-500/20">
            <h3 className="text-sm font-semibold text-white">API Catalog Visibility</h3>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="bg-[#140A26] text-slate-300 border-b border-fuchsia-500/20">
                  <th className="py-2.5 px-4">Product</th>
                  <th className="py-2.5 px-4">Base</th>
                  <th className="py-2.5 px-4">Customer</th>
                  <th className="py-2.5 px-4 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-fuchsia-500/15">
                {overview.catalogProducts.map((item) => (
                  <tr key={item.pid}>
                    <td className="py-2.5 px-4 text-white font-medium">{item.name}</td>
                    <td className="py-2.5 px-4 font-mono text-slate-400">{item.base_usdt_range}</td>
                    <td className="py-2.5 px-4 font-mono text-emerald-400">{item.customer_usdt_range}</td>
                    <td className="py-2.5 px-4 text-right">
                      <button
                        type="button"
                        disabled={togglingProductId === item.pid}
                        onClick={() => void handleToggleProduct(item)}
                        className="inline-flex items-center gap-1 px-2.5 py-1 bg-[#1B1033] text-white rounded-lg cursor-pointer"
                      >
                        {item.hidden ? <Eye className="w-3 h-3" /> : <EyeOff className="w-3 h-3" />}
                        <span>{item.hidden ? "Restore" : "Hide"}</span>
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Recent Orders */}
      {overview?.orders && overview.orders.length > 0 && (
        <div className="bg-[#0E071B] border border-fuchsia-500/30 rounded-2xl overflow-hidden">
          <div className="p-4 border-b border-fuchsia-500/20">
            <h3 className="text-sm font-semibold text-white">Recent License Orders</h3>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <tbody>
                {overview.orders.slice(0, 20).map((order) => (
                  <tr key={order.id} className="border-b border-fuchsia-500/15">
                    <td className="py-2.5 px-4 font-mono text-slate-300">#{order.order_id}</td>
                    <td className="py-2.5 px-4 text-white">{order.product_name}</td>
                    <td className="py-2.5 px-4 font-mono text-emerald-400">
                      ${order.total_price.toFixed(2)}
                    </td>
                    <td className="py-2.5 px-4 text-right">
                      <button
                        type="button"
                        onClick={() => void handleCopyKey(order.id, order.keys.join("\n") || order.key)}
                        className="inline-flex items-center gap-1 px-2 py-1 bg-[#1B1033] text-white rounded-lg cursor-pointer"
                      >
                        {copiedOrderId === order.id ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
                        <span>{copiedOrderId === order.id ? "Copied" : "Copy"}</span>
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Security & Activity Audit Log */}
      {overview?.auditLog && overview.auditLog.length > 0 && (
        <div className="bg-[#0E071B] border border-fuchsia-500/30 rounded-2xl overflow-hidden">
          <div className="p-4 border-b border-fuchsia-500/20 flex items-center justify-between gap-2">
            <h3 className="text-sm font-semibold text-white">Security & Activity Log</h3>
            <span className="text-[11px] text-slate-400">Last {overview.auditLog.length} events</span>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="bg-[#140A26] text-slate-300 border-b border-fuchsia-500/20">
                  <th className="py-2 px-4">Time</th>
                  <th className="py-2 px-4">Actor</th>
                  <th className="py-2 px-4">Action</th>
                  <th className="py-2 px-4">Detail</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-fuchsia-500/15">
                {overview.auditLog.map((entry) => (
                  <tr key={entry.id}>
                    <td className="py-2 px-4 font-mono text-slate-400 whitespace-nowrap">
                      {new Date(entry.at).toLocaleString()}
                    </td>
                    <td className="py-2 px-4 text-white whitespace-nowrap">{entry.actor}</td>
                    <td className="py-2 px-4 font-mono text-fuchsia-300 whitespace-nowrap">
                      {entry.action}
                    </td>
                    <td className="py-2 px-4 text-slate-300">{entry.detail}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
