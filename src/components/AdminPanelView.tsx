import { useCallback, useEffect, useRef, useState } from "react";
import {
  Ban,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  Database,
  Eye,
  EyeOff,
  KeyRound,
  Lock,
  Megaphone,
  Minus,
  Pause,
  Play,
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
  ProductPriceOverrideRule,
  PublicResellerApiKey,
  ResellerTier,
  SiteAnnouncement,
} from "../types/reseller";
import { TierBadge } from "./CustomerApiView";

interface AdminPanelViewProps {
  authToken: string;
  onUnauthorized: (reason?: string) => void;
  onCatalogChanged: () => void;
  onAnnouncementChanged?: (next: SiteAnnouncement) => void;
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

interface AdminTopupRow {
  order_id: string;
  user_email: string;
  username: string;
  amount_inr: number;
  payable_amount?: number | null;
  credit_usd: number;
  status: string;
  utr?: string | null;
  credited_at?: string | null;
  created_at: string;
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
  vipMarkupPercent?: number;
  proMarkupPercent?: number;
  userMarkupOverrides?: Record<string, number>;
  userTierOverrides?: Record<string, ResellerTier>;
  userDepositTotals?: Record<string, number>;
  userProductPriceOverrides?: Record<string, Record<string, ProductPriceOverrideRule>>;
  vipThreshold?: number;
  proThreshold?: number;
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
  onAnnouncementChanged,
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
  const [busyTierEmail, setBusyTierEmail] = useState<string | null>(null);
  const [walletFeedback, setWalletFeedback] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

  // Per-User Per-Panel Price Override state
  const [overrideEmail, setOverrideEmail] = useState("");
  const [overrideProductId, setOverrideProductId] = useState("");
  const [overrideDurationKey, setOverrideDurationKey] = useState("");
  const [overrideMode, setOverrideMode] = useState<"percent" | "fixed">("percent");
  const [overrideValue, setOverrideValue] = useState("");
  const [savingPanelPrice, setSavingPanelPrice] = useState(false);
  const [panelPriceFeedback, setPanelPriceFeedback] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

  const [maxQtyInput, setMaxQtyInput] = useState("5");
  const [maxSpendInput, setMaxSpendInput] = useState("10");
  const [savingSafety, setSavingSafety] = useState(false);

  const [pendingSignups, setPendingSignups] = useState<PendingSignupRequest[]>([]);
  const [regUpiInput, setRegUpiInput] = useState("");
  const [regUpiNameInput, setRegUpiNameInput] = useState("REZZEX");
  const [regFeeInput, setRegFeeInput] = useState("250");
  const [regBonusInput, setRegBonusInput] = useState("10");
  const [savingRegSettings, setSavingRegSettings] = useState(false);
  const [regFeedback, setRegFeedback] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [busyPendingId, setBusyPendingId] = useState<string | null>(null);

  const onUnauthorizedRef = useRef(onUnauthorized);
  const onBalanceChangedRef = useRef(onBalanceChanged);
  const onCatalogChangedRef = useRef(onCatalogChanged);
  const onAnnouncementChangedRef = useRef(onAnnouncementChanged);
  const hasHydratedFormsRef = useRef(false);
  useEffect(() => {
    onUnauthorizedRef.current = onUnauthorized;
    onBalanceChangedRef.current = onBalanceChanged;
    onCatalogChangedRef.current = onCatalogChanged;
    onAnnouncementChangedRef.current = onAnnouncementChanged;
  });

  const [telegramStatus, setTelegramStatus] = useState<TelegramBotStatus | null>(null);
  const [testChatIdInput, setTestChatIdInput] = useState("");
  const [testingTelegram, setTestingTelegram] = useState(false);

  const [multiplierInput, setMultiplierInput] = useState("1");
  const [markupInput, setMarkupInput] = useState("20");
  const [vipMarkupInput, setVipMarkupInput] = useState("10");
  const [proMarkupInput, setProMarkupInput] = useState("0");
  const [rateInput, setRateInput] = useState("100");
  const [savingPricing, setSavingPricing] = useState<string | null>(null);
  const [togglingStore, setTogglingStore] = useState(false);
  const [togglingProductId, setTogglingProductId] = useState<number | null>(null);
  const [copiedOrderId, setCopiedOrderId] = useState<string | null>(null);

  // Feature #5: Customer Top-Up History & One-Click Manual Approve
  const [adminTopups, setAdminTopups] = useState<AdminTopupRow[]>([]);
  const [topupFilter, setTopupFilter] = useState<"all" | "pending" | "credited" | "failed">("all");
  const [busyTopupId, setBusyTopupId] = useState<string | null>(null);
  const [topupFeedback, setTopupFeedback] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

  // Feature #6: Inline Admin Password Reset
  const [resetPwUserId, setResetPwUserId] = useState<string | null>(null);
  const [resetPwValue, setResetPwValue] = useState("");
  const [resetPwShow, setResetPwShow] = useState(false);
  const [busyResetPw, setBusyResetPw] = useState(false);

  // Feature #9: Broadcast Announcement
  const [annEnabled, setAnnEnabled] = useState(false);
  const [annMessage, setAnnMessage] = useState("");
  const [annTone, setAnnTone] = useState<SiteAnnouncement["tone"]>("info");
  const [annMode, setAnnMode] = useState<SiteAnnouncement["mode"]>("banner");
  const [savingAnnouncement, setSavingAnnouncement] = useState(false);
  const [annFeedback, setAnnFeedback] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

  // Feature #8: Reseller Sub-API
  const [subApiKeys, setSubApiKeys] = useState<PublicResellerApiKey[]>([]);
  const [subApiEmail, setSubApiEmail] = useState("");
  const [subApiLabel, setSubApiLabel] = useState("");
  const [creatingSubKey, setCreatingSubKey] = useState(false);
  const [busySubKeyId, setBusySubKeyId] = useState<string | null>(null);
  const [confirmRevokeKeyId, setConfirmRevokeKeyId] = useState<string | null>(null);
  const [revealedApiKey, setRevealedApiKey] = useState<{ label: string; username: string; key: string } | null>(null);
  const [copiedSubKey, setCopiedSubKey] = useState(false);
  const [copiedSubUrl, setCopiedSubUrl] = useState(false);
  const [copiedSubBundle, setCopiedSubBundle] = useState(false);
  const [copiedSubDocs, setCopiedSubDocs] = useState(false);
  const [subApiFeedback, setSubApiFeedback] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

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
      const [ovRes, usersRes, pendingRes, tgRes, annRes, subKeysRes, topupsRes] = await Promise.all([
        fetch("/api/admin/overview", { headers }),
        fetch("/api/admin/supabase-users", { headers }),
        fetch("/api/admin/pending-signups", { headers }),
        fetch("/api/admin/telegram-status", { headers }),
        fetch("/api/store/announcement"),
        fetch("/api/admin/reseller-keys", { headers }),
        fetch("/api/admin/topups", { headers }),
        loadSupabaseWallets(),
      ]);

      if (ovRes.status === 401) {
        const err = await parseJsonSafe<{ message?: string }>(ovRes);
        onUnauthorizedRef.current(err?.message);
        return;
      }

      const isInitialFormSync = !hasHydratedFormsRef.current;

      const ovData = await parseJsonSafe<AdminOverviewResponse>(ovRes);
      if (ovRes.ok && ovData?.status === "success") {
        setOverview(ovData);
        if (isInitialFormSync) {
          setMultiplierInput(String(ovData.rateMultiplier ?? 1));
          setMarkupInput(String(ovData.markupPercent ?? 20));
          setVipMarkupInput(String(ovData.vipMarkupPercent ?? 10));
          setProMarkupInput(String(ovData.proMarkupPercent ?? 0));
          setRateInput(String(ovData.inrPerUsdt ?? 100));
          setMaxQtyInput(String(ovData.maxKeysPerOrder ?? 5));
          setMaxSpendInput(String(ovData.maxOrderUsdt ?? 10));
        }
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
        onBalanceChangedRef.current?.(ovData.resellerBalanceUsdt);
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
        if (pData.settings && isInitialFormSync) {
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

      const annData = await parseJsonSafe<{ status: string; announcement?: SiteAnnouncement }>(annRes);
      if (annRes.ok && annData?.status === "success" && annData.announcement && isInitialFormSync) {
        setAnnEnabled(Boolean(annData.announcement.enabled));
        setAnnMessage(annData.announcement.message ?? "");
        setAnnTone(annData.announcement.tone ?? "info");
        setAnnMode(annData.announcement.mode ?? "banner");
      }

      if (ovRes.ok || pendingRes.ok || annRes.ok) {
        hasHydratedFormsRef.current = true;
      }

      const skData = await parseJsonSafe<{ status: string; keys?: PublicResellerApiKey[] }>(subKeysRes);
      if (subKeysRes.ok && skData?.status === "success" && Array.isArray(skData.keys)) {
        setSubApiKeys(skData.keys);
      }

      const topData = await parseJsonSafe<{ status: string; topups?: AdminTopupRow[] }>(topupsRes);
      if (topupsRes.ok && topData?.status === "success" && Array.isArray(topData.topups)) {
        setAdminTopups(topData.topups);
      }
    } catch {
      setOverviewError("Could not reach backend admin service.");
    } finally {
      setLoadingOverview(false);
    }
  }, [authToken, loadSupabaseWallets]);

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

  const handleSaveUserTier = async (
    item: { email: string; username: string },
    nextTier: "auto" | ResellerTier,
  ) => {
    const key = item.email.toLowerCase();
    setBusyTierEmail(key);
    setWalletFeedback(null);
    setActionNotice(null);
    try {
      const res = await fetch("/api/admin/user-tier", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${authToken}`,
        },
        body: JSON.stringify({
          email: key,
          username: item.username,
          tier: nextTier,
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
        tier?: ResellerTier;
        message?: string;
        userTierOverrides?: Record<string, ResellerTier>;
      }>(res);
      if (!res.ok || data?.status !== "success") {
        setWalletFeedback({
          kind: "error",
          text: data?.message ?? `Could not update tier (HTTP ${res.status}).`,
        });
        return;
      }
      setOverview((prev) =>
        prev ? { ...prev, userTierOverrides: data.userTierOverrides ?? {} } : prev,
      );
      const msg =
        nextTier === "auto"
          ? `Reset "${item.username}" tier to Auto (based on total deposits).`
          : `Assigned "${item.username}" as ${nextTier.toUpperCase()} Reseller.`;
      setWalletFeedback({ kind: data.persisted === false ? "error" : "ok", text: msg });
      setActionNotice(msg);
    } catch {
      setWalletFeedback({ kind: "error", text: "Network error while updating user tier." });
    } finally {
      setBusyTierEmail(null);
    }
  };

  const handleSavePanelPriceOverride = async (e: React.FormEvent) => {
    e.preventDefault();
    setPanelPriceFeedback(null);
    const chosenCustomer = mergedCustomers.find(
      (c) => c.email.toLowerCase() === overrideEmail.toLowerCase(),
    );
    const pid = Number(overrideProductId);
    const val = Number(overrideValue);
    if (!chosenCustomer) {
      setPanelPriceFeedback({ kind: "error", text: "Select a customer account." });
      return;
    }
    if (!Number.isInteger(pid) || pid <= 0) {
      setPanelPriceFeedback({ kind: "error", text: "Select a panel/product." });
      return;
    }
    if (!Number.isFinite(val)) {
      setPanelPriceFeedback({ kind: "error", text: "Enter a valid number." });
      return;
    }
    if (overrideMode === "fixed" && val < 0.01) {
      setPanelPriceFeedback({ kind: "error", text: "Fixed price must be at least $0.01." });
      return;
    }
    if (overrideMode === "percent" && (val < -95 || val > 500)) {
      setPanelPriceFeedback({
        kind: "error",
        text: "Percent adjustment must be between -95% and +500%.",
      });
      return;
    }

    setSavingPanelPrice(true);
    try {
      const res = await fetch("/api/admin/user-product-price", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${authToken}`,
        },
        body: JSON.stringify({
          email: chosenCustomer.email,
          username: chosenCustomer.username,
          productId: pid,
          durationKey: overrideDurationKey || undefined,
          mode: overrideMode,
          value: val,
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
        userProductPriceOverrides?: Record<string, Record<string, ProductPriceOverrideRule>>;
      }>(res);
      if (!res.ok || data?.status !== "success") {
        setPanelPriceFeedback({
          kind: "error",
          text: data?.message ?? "Could not save panel price override.",
        });
        return;
      }
      setOverview((prev) =>
        prev
          ? { ...prev, userProductPriceOverrides: data.userProductPriceOverrides ?? {} }
          : prev,
      );
      setOverrideValue("");
      setPanelPriceFeedback({
        kind: data.persisted === false ? "error" : "ok",
        text: `Saved custom panel price for "${chosenCustomer.username}" (${overrideMode === "fixed" ? `$${val.toFixed(2)}` : `${val >= 0 ? "+" : ""}${val}%`}).`,
      });
      onCatalogChanged();
    } catch {
      setPanelPriceFeedback({ kind: "error", text: "Network error while saving override." });
    } finally {
      setSavingPanelPrice(false);
    }
  };

  const handleResetPanelPriceOverride = async (
    email: string,
    username: string,
    productId: number,
    durationKey?: string,
  ) => {
    setPanelPriceFeedback(null);
    setSavingPanelPrice(true);
    try {
      const res = await fetch("/api/admin/user-product-price", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${authToken}`,
        },
        body: JSON.stringify({
          email,
          username,
          productId,
          durationKey: durationKey || undefined,
          mode: "reset",
        }),
      });
      if (res.status === 401) {
        const err = await parseJsonSafe<{ message?: string }>(res);
        onUnauthorized(err?.message);
        return;
      }
      const data = await parseJsonSafe<{
        status: string;
        message?: string;
        userProductPriceOverrides?: Record<string, Record<string, ProductPriceOverrideRule>>;
      }>(res);
      if (!res.ok || data?.status !== "success") {
        setPanelPriceFeedback({
          kind: "error",
          text: data?.message ?? "Could not remove override.",
        });
        return;
      }
      setOverview((prev) =>
        prev
          ? { ...prev, userProductPriceOverrides: data.userProductPriceOverrides ?? {} }
          : prev,
      );
      setPanelPriceFeedback({ kind: "ok", text: `Removed custom panel override for "${username}".` });
      onCatalogChanged();
    } catch {
      setPanelPriceFeedback({ kind: "error", text: "Network error while removing override." });
    } finally {
      setSavingPanelPrice(false);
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
    setRegFeedback(null);
    setActionNotice(null);
    setOverviewError(null);
    try {
      const feeNum = Number(regFeeInput);
      const bonusNum = Number(regBonusInput);
      if (!Number.isFinite(feeNum) || feeNum < 1) {
        setRegFeedback({ kind: "error", text: "Fee INR must be at least ₹1." });
        return;
      }
      if (!Number.isFinite(bonusNum) || bonusNum < 0) {
        setRegFeedback({ kind: "error", text: "Bonus USDT must be 0 or higher." });
        return;
      }
      const res = await fetch("/api/admin/registration-settings", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${authToken}`,
        },
        body: JSON.stringify({
          upiId: regUpiInput.trim(),
          upiName: regUpiNameInput.trim(),
          feeInr: feeNum,
          bonusUsdt: bonusNum,
        }),
      });
      if (res.status === 401) {
        const err = await parseJsonSafe<{ message?: string }>(res);
        onUnauthorizedRef.current(err?.message);
        return;
      }
      const data = await parseJsonSafe<{
        status: string;
        persisted?: boolean;
        message?: string;
        settings?: RegistrationSettings;
      }>(res);
      if (!res.ok || data?.status !== "success") {
        const msg = data?.message ?? "Could not save activation settings.";
        setRegFeedback({ kind: "error", text: msg });
        setOverviewError(msg);
        return;
      }
      if (data.settings) {
        setRegUpiInput(data.settings.upiId ?? "");
        setRegUpiNameInput(data.settings.upiName ?? "REZZEX");
        setRegFeeInput(String(data.settings.feeInr ?? feeNum));
        setRegBonusInput(String(data.settings.bonusUsdt ?? bonusNum));
      }
      const okMsg =
        data.persisted === false
          ? "Saved for current session (create app_settings table in Supabase SQL Editor to persist across restarts)."
          : "Saved activation UPI & fee settings to Supabase.";
      setRegFeedback({ kind: data.persisted === false ? "error" : "ok", text: okMsg });
      setActionNotice(okMsg);
      await loadOverview();
    } catch {
      setRegFeedback({ kind: "error", text: "Network error while saving activation settings." });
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

  const handleApproveTopup = async (orderId: string) => {
    setBusyTopupId(orderId);
    setTopupFeedback(null);
    setOverviewError(null);
    try {
      const res = await fetch(`/api/admin/topups/${encodeURIComponent(orderId)}/approve`, {
        method: "POST",
        headers: { Authorization: `Bearer ${authToken}` },
      });
      const data = await parseJsonSafe<{
        status: string;
        message?: string;
        username?: string;
        creditUsd?: number;
        balance?: number;
      }>(res);
      if (!res.ok || data?.status !== "success") {
        setTopupFeedback({
          kind: "error",
          text: data?.message ?? "Could not approve top-up.",
        });
        return;
      }
      setTopupFeedback({
        kind: "ok",
        text: `Approved ${orderId}: credited $${Number(data.creditUsd ?? 0).toFixed(2)} USDT to ${data.username ?? "customer"} (Balance: $${Number(data.balance ?? 0).toFixed(2)}).`,
      });
      await loadOverview();
    } catch {
      setTopupFeedback({ kind: "error", text: "Network error while approving top-up." });
    } finally {
      setBusyTopupId(null);
    }
  };

  const handleResetUserPassword = async (u: SupabaseAdminUser) => {
    const pw = resetPwValue.trim();
    if (pw.length < 6 || pw.length > 128) {
      setOverviewError("Password must be between 6 and 128 characters.");
      return;
    }
    setBusyResetPw(true);
    setActionNotice(null);
    setOverviewError(null);
    try {
      const res = await fetch(`/api/admin/supabase-users/${encodeURIComponent(u.id)}/reset-password`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${authToken}`,
        },
        body: JSON.stringify({ newPassword: pw }),
      });
      const data = await parseJsonSafe<{ status: string; message?: string }>(res);
      if (!res.ok || data?.status !== "success") {
        setOverviewError(data?.message ?? "Could not reset password.");
        return;
      }
      setResetPwUserId(null);
      setResetPwValue("");
      setResetPwShow(false);
      setActionNotice(data.message ?? `Password reset for "${u.username}".`);
    } catch {
      setOverviewError("Network error while resetting password.");
    } finally {
      setBusyResetPw(false);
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

  const handleSaveAnnouncement = async (e: React.FormEvent) => {
    e.preventDefault();
    setAnnFeedback(null);
    if (annEnabled && !annMessage.trim()) {
      setAnnFeedback({ kind: "error", text: "Enter a message before enabling the announcement." });
      return;
    }
    setSavingAnnouncement(true);
    try {
      const res = await fetch("/api/admin/announcement", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${authToken}`,
        },
        body: JSON.stringify({
          enabled: annEnabled,
          message: annMessage.trim(),
          tone: annTone,
          mode: annMode,
        }),
      });
      if (res.status === 401) {
        const err = await parseJsonSafe<{ message?: string }>(res);
        onUnauthorizedRef.current(err?.message);
        return;
      }
      const data = await parseJsonSafe<{
        status: string;
        persisted?: boolean;
        message?: string;
        announcement?: SiteAnnouncement;
      }>(res);
      if (!res.ok || data?.status !== "success" || !data.announcement) {
        setAnnFeedback({ kind: "error", text: data?.message ?? "Could not save announcement." });
        return;
      }
      setAnnEnabled(Boolean(data.announcement.enabled));
      setAnnMessage(data.announcement.message ?? "");
      setAnnTone(data.announcement.tone ?? "info");
      setAnnMode(data.announcement.mode ?? "banner");
      onAnnouncementChangedRef.current?.(data.announcement);
      setAnnFeedback({
        kind: data.persisted === false ? "error" : "ok",
        text: data.announcement.enabled
          ? `Broadcast saved as ${data.announcement.mode.toUpperCase()}${data.persisted === false ? " (session only — check Supabase app_settings)" : ""}.`
          : "Broadcast announcement disabled.",
      });
    } catch {
      setAnnFeedback({ kind: "error", text: "Network error while saving announcement." });
    } finally {
      setSavingAnnouncement(false);
    }
  };

  const handleCreateSubApiKey = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubApiFeedback(null);
    setRevealedApiKey(null);
    const chosen = mergedCustomers.find((c) => c.email.toLowerCase() === subApiEmail.toLowerCase());
    if (!chosen) {
      setSubApiFeedback({ kind: "error", text: "Select a customer account first." });
      return;
    }
    setCreatingSubKey(true);
    try {
      const res = await fetch("/api/admin/reseller-keys/create", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${authToken}`,
        },
        body: JSON.stringify({
          email: chosen.email,
          username: chosen.username,
          label: subApiLabel.trim() || "Reseller Bot",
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
        apiKey?: string;
        key?: PublicResellerApiKey;
        keys?: PublicResellerApiKey[];
        message?: string;
      }>(res);
      if (!res.ok || data?.status !== "success" || !data.apiKey) {
        setSubApiFeedback({ kind: "error", text: data?.message ?? "Could not generate API key." });
        return;
      }
      if (Array.isArray(data.keys)) setSubApiKeys(data.keys);
      setRevealedApiKey({
        label: data.key?.label ?? (subApiLabel.trim() || "Reseller Bot"),
        username: chosen.username,
        key: data.apiKey,
      });
      setSubApiLabel("");
      setSubApiFeedback({
        kind: data.persisted === false ? "error" : "ok",
        text: `Generated API key for "${chosen.username}". Copy it now — it won't be shown again.${data.persisted === false ? " (Session only — check Supabase app_settings.)" : ""}`,
      });
    } catch {
      setSubApiFeedback({ kind: "error", text: "Network error while generating API key." });
    } finally {
      setCreatingSubKey(false);
    }
  };

  const handleToggleSubApiKey = async (item: PublicResellerApiKey) => {
    setBusySubKeyId(item.id);
    setSubApiFeedback(null);
    try {
      const res = await fetch(`/api/admin/reseller-keys/${encodeURIComponent(item.id)}/toggle`, {
        method: "POST",
        headers: { Authorization: `Bearer ${authToken}` },
      });
      if (res.status === 401) {
        const err = await parseJsonSafe<{ message?: string }>(res);
        onUnauthorized(err?.message);
        return;
      }
      const data = await parseJsonSafe<{
        status: string;
        key?: PublicResellerApiKey;
        keys?: PublicResellerApiKey[];
        message?: string;
      }>(res);
      if (!res.ok || data?.status !== "success") {
        setSubApiFeedback({ kind: "error", text: data?.message ?? "Could not toggle API key." });
        return;
      }
      if (Array.isArray(data.keys)) setSubApiKeys(data.keys);
      setSubApiFeedback({
        kind: "ok",
        text: `${item.enabled ? "Paused" : "Enabled"} API key for "${item.username}".`,
      });
    } catch {
      setSubApiFeedback({ kind: "error", text: "Network error while updating API key." });
    } finally {
      setBusySubKeyId(null);
    }
  };

  const handleRevokeSubApiKey = async (item: PublicResellerApiKey) => {
    setBusySubKeyId(item.id);
    setSubApiFeedback(null);
    try {
      const res = await fetch(`/api/admin/reseller-keys/${encodeURIComponent(item.id)}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${authToken}` },
      });
      if (res.status === 401) {
        const err = await parseJsonSafe<{ message?: string }>(res);
        onUnauthorized(err?.message);
        return;
      }
      const data = await parseJsonSafe<{
        status: string;
        keys?: PublicResellerApiKey[];
        message?: string;
      }>(res);
      if (!res.ok || data?.status !== "success") {
        setSubApiFeedback({ kind: "error", text: data?.message ?? "Could not revoke API key." });
        return;
      }
      setConfirmRevokeKeyId(null);
      if (Array.isArray(data.keys)) setSubApiKeys(data.keys);
      setSubApiFeedback({ kind: "ok", text: `Revoked API key for "${item.username}".` });
    } catch {
      setSubApiFeedback({ kind: "error", text: "Network error while revoking API key." });
    } finally {
      setBusySubKeyId(null);
    }
  };

  const publicApiBaseUrl = (() => {
    const host = window.location.hostname.toLowerCase();
    if (!host || host === "localhost" || host === "127.0.0.1" || host.endsWith(".run.app")) {
      return "https://www.rezzex.top";
    }
    return window.location.origin;
  })();

  const handleCopyText = async (
    text: string,
    which: "subkey" | "suburl" | "subbundle" | "subdocs",
  ) => {
    try {
      await navigator.clipboard.writeText(text);
      if (which === "subkey") {
        setCopiedSubKey(true);
        setTimeout(() => setCopiedSubKey(false), 1800);
      } else if (which === "suburl") {
        setCopiedSubUrl(true);
        setTimeout(() => setCopiedSubUrl(false), 1800);
      } else if (which === "subbundle") {
        setCopiedSubBundle(true);
        setTimeout(() => setCopiedSubBundle(false), 1800);
      } else {
        setCopiedSubDocs(true);
        setTimeout(() => setCopiedSubDocs(false), 1800);
      }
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
            className="w-full py-2 text-xs font-semibold bg-fuchsia-600 hover:bg-fuchsia-500 text-white rounded-xl cursor-pointer disabled:opacity-50"
          >
            {savingRegSettings ? "Saving..." : "Save Settings"}
          </button>
          {regFeedback && (
            <div
              className={`rounded-xl px-3 py-2 text-xs border ${
                regFeedback.kind === "ok"
                  ? "bg-emerald-950/60 border-emerald-500/40 text-emerald-200"
                  : "bg-red-950/60 border-red-500/40 text-red-200"
              }`}
            >
              {regFeedback.text}
            </div>
          )}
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
                const userDeposits = Number(overview?.userDepositTotals?.[emailKey] ?? 0);
                const manualTier = overview?.userTierOverrides?.[emailKey];
                const effectiveTier: ResellerTier =
                  manualTier ??
                  (userDeposits >= (overview?.proThreshold ?? 20)
                    ? "pro"
                    : userDeposits >= (overview?.vipThreshold ?? 12)
                      ? "vip"
                      : "standard");
                const tierBusy = busyTierEmail === emailKey;
                return (
                  <div
                    key={c.email}
                    className="bg-[#140A26] border border-fuchsia-500/20 rounded-xl p-3 space-y-2.5"
                  >
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                      <div className="text-xs min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-semibold text-white">{c.username}</span>
                          <TierBadge tier={effectiveTier} compact />
                          {manualTier && (
                            <span className="text-[9px] font-mono px-1 py-0.5 rounded bg-emerald-950/70 border border-emerald-500/35 text-emerald-300">
                              Manual
                            </span>
                          )}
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
                        <div className="text-slate-400 truncate">
                          {c.email}{" "}
                          <span className="font-mono text-[10px] text-slate-500">
                            · Deposits: ${userDeposits.toFixed(2)}
                          </span>
                        </div>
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
                            <button
                              type="button"
                              onClick={() => {
                                if (resetPwUserId === c.raw!.id) {
                                  setResetPwUserId(null);
                                  setResetPwValue("");
                                  setResetPwShow(false);
                                } else {
                                  setResetPwUserId(c.raw!.id);
                                  setResetPwValue("");
                                  setResetPwShow(false);
                                }
                              }}
                              className={`p-1 rounded cursor-pointer ${
                                resetPwUserId === c.raw.id
                                  ? "bg-fuchsia-600 text-white"
                                  : "text-fuchsia-300 hover:text-fuchsia-200"
                              }`}
                              title="Reset Password"
                            >
                              <KeyRound className="w-3.5 h-3.5" />
                            </button>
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
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-slate-400">Tier:</span>
                        <select
                          disabled={tierBusy}
                          value={manualTier ?? "auto"}
                          onChange={(e) => {
                            const v = e.target.value as "auto" | ResellerTier;
                            void handleSaveUserTier(c, v);
                          }}
                          className="px-2 py-1 text-[11px] bg-[#0E071B] border border-fuchsia-500/30 rounded-lg text-white cursor-pointer disabled:opacity-40"
                        >
                          <option value="auto">Auto (Deposits)</option>
                          <option value="standard">Standard</option>
                          <option value="vip">VIP Reseller</option>
                          <option value="pro">Pro Reseller</option>
                        </select>
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-slate-400">Rate %:</span>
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

                    {c.raw && resetPwUserId === c.raw.id && (
                      <div className="pt-2 border-t border-fuchsia-500/20 flex flex-wrap items-center gap-2 text-[11px]">
                        <span className="text-fuchsia-300 font-medium inline-flex items-center gap-1">
                          <KeyRound className="w-3 h-3" />
                          New Password:
                        </span>
                        <div className="relative flex-1 min-w-[160px] max-w-xs">
                          <input
                            type={resetPwShow ? "text" : "password"}
                            value={resetPwValue}
                            onChange={(e) => setResetPwValue(e.target.value)}
                            placeholder="Min 6 characters"
                            autoComplete="new-password"
                            className="w-full pr-8 pl-2.5 py-1 text-[11px] font-mono bg-[#0E071B] border border-fuchsia-500/40 rounded-lg text-white"
                          />
                          <button
                            type="button"
                            onClick={() => setResetPwShow((v) => !v)}
                            className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-white cursor-pointer"
                            title={resetPwShow ? "Hide" : "Show"}
                          >
                            {resetPwShow ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                          </button>
                        </div>
                        <button
                          type="button"
                          disabled={busyResetPw || resetPwValue.trim().length < 6}
                          onClick={() => void handleResetUserPassword(c.raw!)}
                          className="px-2.5 py-1 text-[11px] font-semibold bg-fuchsia-600 hover:bg-fuchsia-500 text-white rounded-lg cursor-pointer disabled:opacity-40"
                        >
                          {busyResetPw ? "Setting..." : "Set Password"}
                        </button>
                        <button
                          type="button"
                          disabled={busyResetPw}
                          onClick={() => {
                            setResetPwUserId(null);
                            setResetPwValue("");
                            setResetPwShow(false);
                          }}
                          className="px-2 py-1 text-[11px] bg-[#1B1033] hover:bg-[#2A194F] text-slate-200 rounded-lg cursor-pointer disabled:opacity-40"
                        >
                          Cancel
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* Per-User Specific Panel Price Overrides */}
      <div className="bg-[#0E071B] border border-fuchsia-500/30 rounded-2xl p-4 sm:p-5 space-y-4">
        <div>
          <h3 className="text-sm font-semibold text-white">Per-User Panel Price Overrides</h3>
          <p className="text-[11px] text-slate-400">
            Increase or decrease the price of a specific panel (or duration) for a single customer.
            Use negative % (e.g. -10) to discount or positive % (e.g. +15) to raise, or set a fixed
            USDT price.
          </p>
        </div>

        <form onSubmit={handleSavePanelPriceOverride} className="grid grid-cols-1 sm:grid-cols-12 gap-2">
          <select
            value={overrideEmail}
            onChange={(e) => setOverrideEmail(e.target.value)}
            className="sm:col-span-3 px-2.5 py-2 text-xs bg-[#170B2B] border border-fuchsia-500/30 rounded-xl text-white"
          >
            <option value="">Customer...</option>
            {mergedCustomers.map((c) => (
              <option key={c.email} value={c.email}>
                {c.username} ({c.email})
              </option>
            ))}
          </select>

          <select
            value={overrideProductId}
            onChange={(e) => {
              setOverrideProductId(e.target.value);
              setOverrideDurationKey("");
            }}
            className="sm:col-span-3 px-2.5 py-2 text-xs bg-[#170B2B] border border-fuchsia-500/30 rounded-xl text-white"
          >
            <option value="">Panel / Product...</option>
            {(overview?.catalogProducts ?? []).map((p) => (
              <option key={p.pid} value={String(p.pid)}>
                {p.name}
              </option>
            ))}
          </select>

          <select
            value={overrideDurationKey}
            onChange={(e) => setOverrideDurationKey(e.target.value)}
            className="sm:col-span-2 px-2.5 py-2 text-xs bg-[#170B2B] border border-fuchsia-500/30 rounded-xl text-white"
          >
            <option value="">All Durations</option>
            {(
              (overview?.catalogProducts ?? []).find(
                (p) => String(p.pid) === overrideProductId,
              )?.durations ?? []
            ).map((d) => (
              <option key={d.key || d.duration} value={d.key || d.duration}>
                {d.duration} (${d.customer_usdt.toFixed(2)})
              </option>
            ))}
          </select>

          <select
            value={overrideMode}
            onChange={(e) => setOverrideMode(e.target.value === "fixed" ? "fixed" : "percent")}
            className="sm:col-span-1 px-2 py-2 text-xs bg-[#170B2B] border border-fuchsia-500/30 rounded-xl text-white"
          >
            <option value="percent">%</option>
            <option value="fixed">$</option>
          </select>

          <input
            type="number"
            step="0.01"
            value={overrideValue}
            onChange={(e) => setOverrideValue(e.target.value)}
            placeholder={overrideMode === "fixed" ? "e.g. 2.50" : "e.g. -10"}
            className="sm:col-span-1 px-2.5 py-2 text-xs font-mono bg-[#170B2B] border border-fuchsia-500/30 rounded-xl text-white"
          />

          <button
            type="submit"
            disabled={savingPanelPrice || !overrideEmail || !overrideProductId || !overrideValue}
            className="sm:col-span-2 px-3 py-2 text-xs font-semibold bg-gradient-to-r from-fuchsia-600 to-pink-500 hover:from-fuchsia-500 hover:to-pink-400 text-white rounded-xl cursor-pointer disabled:opacity-50"
          >
            {savingPanelPrice ? "Saving..." : "Save Price"}
          </button>
        </form>

        {panelPriceFeedback && (
          <div
            className={`rounded-xl px-3 py-2 text-xs border ${
              panelPriceFeedback.kind === "ok"
                ? "bg-emerald-950/60 border-emerald-500/40 text-emerald-200"
                : "bg-red-950/60 border-red-500/40 text-red-200"
            }`}
          >
            {panelPriceFeedback.text}
          </div>
        )}

        {(() => {
          const entries: Array<{
            email: string;
            username: string;
            productId: number;
            productName: string;
            durationKey: string;
            durationLabel: string;
            rule: ProductPriceOverrideRule;
          }> = [];
          const overrides = overview?.userProductPriceOverrides ?? {};
          for (const [em, ruleMap] of Object.entries(overrides)) {
            const cust = mergedCustomers.find((c) => c.email.toLowerCase() === em.toLowerCase());
            for (const [rk, rule] of Object.entries(ruleMap ?? {})) {
              const [pidPart, ...durParts] = rk.split(":");
              const pid = Number(pidPart);
              const dKey = durParts.join(":");
              const prod = (overview?.catalogProducts ?? []).find((p) => p.pid === pid);
              const dur = dKey
                ? (prod?.durations ?? []).find((d) => d.key === dKey || d.duration === dKey)
                : undefined;
              entries.push({
                email: em,
                username: cust?.username ?? em.split("@")[0],
                productId: pid,
                productName: prod?.name ?? `Panel #${pid}`,
                durationKey: dKey,
                durationLabel: dKey ? dur?.duration ?? dKey : "All Durations",
                rule,
              });
            }
          }
          if (entries.length === 0) return null;
          return (
            <div className="overflow-x-auto border border-fuchsia-500/20 rounded-xl">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="bg-[#140A26] text-slate-300 border-b border-fuchsia-500/20">
                    <th className="py-2 px-3">Customer</th>
                    <th className="py-2 px-3">Panel</th>
                    <th className="py-2 px-3">Duration</th>
                    <th className="py-2 px-3">Custom Price</th>
                    <th className="py-2 px-3 text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-fuchsia-500/15">
                  {entries.map((entry) => (
                    <tr key={`${entry.email}-${entry.productId}-${entry.durationKey}`}>
                      <td className="py-2 px-3 text-white font-semibold">{entry.username}</td>
                      <td className="py-2 px-3 text-slate-200">{entry.productName}</td>
                      <td className="py-2 px-3 text-slate-400">{entry.durationLabel}</td>
                      <td className="py-2 px-3 font-mono text-emerald-400">
                        {entry.rule.mode === "fixed"
                          ? `$${entry.rule.value.toFixed(2)} Fixed`
                          : `${entry.rule.value >= 0 ? "+" : ""}${entry.rule.value}%`}
                      </td>
                      <td className="py-2 px-3 text-right">
                        <button
                          type="button"
                          disabled={savingPanelPrice}
                          onClick={() =>
                            void handleResetPanelPriceOverride(
                              entry.email,
                              entry.username,
                              entry.productId,
                              entry.durationKey || undefined,
                            )
                          }
                          className="px-2 py-1 text-[11px] bg-[#1B1033] hover:bg-[#2A194F] text-slate-200 rounded-lg cursor-pointer disabled:opacity-40"
                        >
                          Reset
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          );
        })()}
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

          <form
            onSubmit={(e) => {
              e.preventDefault();
              void handlePricingSave(
                "/api/admin/tier-pricing",
                {
                  vipMarkupPercent: Number(vipMarkupInput),
                  proMarkupPercent: Number(proMarkupInput),
                },
                `Tier defaults saved (VIP ${vipMarkupInput}%, Pro ${proMarkupInput}%).`,
                "tier-pricing",
              );
            }}
            className="pt-3 border-t border-fuchsia-500/20 space-y-2"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <div className="text-xs font-semibold text-white">Tier Default Pricing</div>
                <p className="text-[11px] text-slate-400">
                  Auto-applied below per-user Rate % and panel overrides. 0% = at our price.
                </p>
              </div>
              <button
                type="submit"
                disabled={savingPricing === "tier-pricing"}
                className="px-3 py-1.5 text-xs font-semibold bg-fuchsia-600 hover:bg-fuchsia-500 text-white rounded-lg cursor-pointer disabled:opacity-50"
              >
                {savingPricing === "tier-pricing" ? "Saving..." : "Save Tier Pricing"}
              </button>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <div className="space-y-1">
                <label className="block text-[11px] text-fuchsia-300">VIP Default Markup (%)</label>
                <input
                  type="number"
                  min="0"
                  max="500"
                  step="1"
                  value={vipMarkupInput}
                  onChange={(e) => setVipMarkupInput(e.target.value)}
                  className="w-full px-2.5 py-2 text-xs font-mono bg-[#170B2B] border border-fuchsia-500/30 rounded-lg text-white"
                />
              </div>
              <div className="space-y-1">
                <label className="block text-[11px] text-amber-300">Pro Default Markup (%) (0% = at our price)</label>
                <input
                  type="number"
                  min="0"
                  max="500"
                  step="1"
                  value={proMarkupInput}
                  onChange={(e) => setProMarkupInput(e.target.value)}
                  className="w-full px-2.5 py-2 text-xs font-mono bg-[#170B2B] border border-amber-500/30 rounded-lg text-white"
                />
              </div>
            </div>
          </form>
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

      {/* Customer Top-Up History & One-Click Manual Approve (#5) */}
      <div className="bg-[#0E071B] border border-fuchsia-500/30 rounded-2xl p-4 sm:p-5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <ReceiptText className="w-4 h-4 text-fuchsia-400" />
            <div>
              <h3 className="text-sm font-semibold text-white">Customer Top-Up History</h3>
              <p className="text-[11px] text-slate-400">
                Review wallet deposit orders and manually approve pending payments (atomic double-credit protection)
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {(["all", "pending", "credited", "failed"] as const).map((st) => {
              const count =
                st === "all"
                  ? adminTopups.length
                  : adminTopups.filter((t) => (t.status || "").toLowerCase() === st).length;
              const active = topupFilter === st;
              return (
                <button
                  key={st}
                  type="button"
                  onClick={() => setTopupFilter(st)}
                  className={`px-2.5 py-1 text-[11px] font-medium rounded-lg cursor-pointer capitalize ${
                    active
                      ? "bg-fuchsia-600 text-white"
                      : "bg-[#170B2B] text-slate-300 border border-fuchsia-500/20 hover:border-fuchsia-500/40"
                  }`}
                >
                  {st} ({count})
                </button>
              );
            })}
            <button
              type="button"
              onClick={() => void loadOverview()}
              disabled={loadingOverview}
              className="p-1.5 bg-[#170B2B] border border-fuchsia-500/30 rounded-lg text-slate-300 hover:text-white cursor-pointer disabled:opacity-50"
              title="Refresh top-ups"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loadingOverview ? "animate-spin" : ""}`} />
            </button>
          </div>
        </div>

        {topupFeedback && (
          <div
            className={`px-3 py-2 text-xs rounded-xl border flex items-center gap-2 ${
              topupFeedback.kind === "ok"
                ? "bg-emerald-950/50 border-emerald-500/40 text-emerald-200"
                : "bg-red-950/50 border-red-500/40 text-red-200"
            }`}
          >
            {topupFeedback.kind === "ok" ? (
              <CheckCircle2 className="w-4 h-4 shrink-0" />
            ) : (
              <XCircle className="w-4 h-4 shrink-0" />
            )}
            <span>{topupFeedback.text}</span>
          </div>
        )}

        {(() => {
          const filtered =
            topupFilter === "all"
              ? adminTopups
              : adminTopups.filter((t) => (t.status || "").toLowerCase() === topupFilter);
          if (filtered.length === 0) {
            return (
              <div className="text-xs text-slate-400 bg-[#170B2B] border border-fuchsia-500/15 rounded-xl px-4 py-6 text-center">
                No {topupFilter === "all" ? "" : `${topupFilter} `}top-up records found.
              </div>
            );
          }
          return (
            <div className="overflow-x-auto border border-fuchsia-500/20 rounded-xl">
              <table className="w-full text-left text-xs">
                <thead className="bg-[#170B2B] text-slate-400 text-[11px]">
                  <tr>
                    <th className="px-3 py-2 font-medium">Order ID</th>
                    <th className="px-3 py-2 font-medium">Customer</th>
                    <th className="px-3 py-2 font-medium">Paid (INR)</th>
                    <th className="px-3 py-2 font-medium">Credit (USDT)</th>
                    <th className="px-3 py-2 font-medium">UTR</th>
                    <th className="px-3 py-2 font-medium">Status</th>
                    <th className="px-3 py-2 font-medium">Date</th>
                    <th className="px-3 py-2 font-medium text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-fuchsia-500/15">
                  {filtered.map((t) => {
                    const st = (t.status || "pending").toLowerCase();
                    const isPending = st === "pending";
                    const isCredited = st === "credited";
                    const paid = Number(t.payable_amount ?? t.amount_inr ?? 0);
                    return (
                      <tr key={t.order_id} className="bg-[#0B0516] hover:bg-[#130924]">
                        <td className="px-3 py-2 font-mono text-slate-200 whitespace-nowrap">{t.order_id}</td>
                        <td className="px-3 py-2 text-slate-200 whitespace-nowrap">{t.username || t.user_email}</td>
                        <td className="px-3 py-2 font-mono text-slate-200 whitespace-nowrap">₹{paid.toFixed(2)}</td>
                        <td className="px-3 py-2 font-mono text-emerald-300 whitespace-nowrap">
                          +${Number(t.credit_usd || 0).toFixed(2)}
                        </td>
                        <td className="px-3 py-2 font-mono text-slate-300 whitespace-nowrap">{t.utr || "—"}</td>
                        <td className="px-3 py-2 whitespace-nowrap">
                          <span
                            className={`inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide rounded-full ${
                              isCredited
                                ? "bg-emerald-500/20 text-emerald-300 border border-emerald-500/30"
                                : isPending
                                  ? "bg-amber-500/20 text-amber-300 border border-amber-500/30"
                                  : "bg-red-500/20 text-red-300 border border-red-500/30"
                            }`}
                          >
                            {isCredited ? (
                              <CheckCircle2 className="w-3 h-3" />
                            ) : isPending ? (
                              <Clock className="w-3 h-3" />
                            ) : (
                              <XCircle className="w-3 h-3" />
                            )}
                            {st}
                          </span>
                        </td>
                        <td className="px-3 py-2 text-slate-400 whitespace-nowrap">
                          {t.created_at ? new Date(t.created_at).toLocaleString() : "—"}
                        </td>
                        <td className="px-3 py-2 text-right whitespace-nowrap">
                          {isPending ? (
                            <button
                              type="button"
                              disabled={busyTopupId === t.order_id}
                              onClick={() => void handleApproveTopup(t.order_id)}
                              className="px-2.5 py-1 text-[11px] font-semibold bg-emerald-600 hover:bg-emerald-500 text-white rounded-lg cursor-pointer disabled:opacity-50"
                            >
                              {busyTopupId === t.order_id ? "Crediting..." : "Approve & Credit"}
                            </button>
                          ) : (
                            <span className="text-[11px] text-slate-500">—</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          );
        })()}
      </div>

      {/* Broadcast Announcement (#9) */}
      <form
        onSubmit={handleSaveAnnouncement}
        className="bg-[#0E071B] border border-fuchsia-500/30 rounded-2xl p-4 sm:p-5 space-y-3"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Megaphone className="w-4 h-4 text-fuchsia-400" />
            <div>
              <h3 className="text-sm font-semibold text-white">Broadcast Announcement</h3>
              <p className="text-[11px] text-slate-400">
                Show a dismissible banner or popup message to all logged-in customers
              </p>
            </div>
          </div>
          <label className="inline-flex items-center gap-2 text-xs font-medium text-slate-200 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={annEnabled}
              onChange={(e) => setAnnEnabled(e.target.checked)}
              className="w-4 h-4 accent-fuchsia-500 rounded cursor-pointer"
            />
            <span>{annEnabled ? "Active" : "Disabled"}</span>
          </label>
        </div>

        <textarea
          rows={2}
          maxLength={400}
          value={annMessage}
          onChange={(e) => setAnnMessage(e.target.value)}
          placeholder="Example: New BGMI stock added! Instant delivery live now."
          className="w-full px-3 py-2 text-xs bg-[#170B2B] border border-fuchsia-500/30 rounded-xl text-white placeholder:text-slate-500 focus:outline-none focus:border-fuchsia-400 resize-none"
        />

        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <select
              value={annMode}
              onChange={(e) => setAnnMode(e.target.value === "popup" ? "popup" : "banner")}
              className="px-2.5 py-1.5 text-xs bg-[#170B2B] border border-fuchsia-500/30 rounded-lg text-white cursor-pointer"
            >
              <option value="banner">Top Banner</option>
              <option value="popup">Popup Modal</option>
            </select>
            <select
              value={annTone}
              onChange={(e) => {
                const v = e.target.value;
                setAnnTone(v === "success" || v === "warning" || v === "urgent" ? v : "info");
              }}
              className="px-2.5 py-1.5 text-xs bg-[#170B2B] border border-fuchsia-500/30 rounded-lg text-white cursor-pointer"
            >
              <option value="info">Info (Fuchsia)</option>
              <option value="success">Success (Green)</option>
              <option value="warning">Warning (Amber)</option>
              <option value="urgent">Urgent (Red)</option>
            </select>
            <span className="text-[11px] font-mono text-slate-500">{annMessage.length}/400</span>
          </div>

          <button
            type="submit"
            disabled={savingAnnouncement}
            className="px-4 py-2 text-xs font-semibold bg-gradient-to-r from-fuchsia-600 to-pink-500 hover:from-fuchsia-500 hover:to-pink-400 text-white rounded-xl cursor-pointer disabled:opacity-50"
          >
            {savingAnnouncement ? "Saving..." : "Save Broadcast"}
          </button>
        </div>

        {annFeedback && (
          <div
            className={`rounded-xl px-3 py-2 text-xs border ${
              annFeedback.kind === "ok"
                ? "bg-emerald-950/60 border-emerald-500/40 text-emerald-200"
                : "bg-red-950/60 border-red-500/40 text-red-200"
            }`}
          >
            {annFeedback.text}
          </div>
        )}
      </form>

      {/* Reseller Sub-API (#8) */}
      <div className="bg-[#0E071B] border border-fuchsia-500/30 rounded-2xl p-4 sm:p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <KeyRound className="w-4 h-4 text-fuchsia-400" />
            <div>
              <h3 className="text-sm font-semibold text-white">Reseller Sub-API Keys</h3>
              <p className="text-[11px] text-slate-400">
                Issue hashed API keys (rzx_...) so trusted customers can check balance, view custom
                rates, and generate keys from their own bot
              </p>
            </div>
          </div>
          <span className="text-[11px] font-mono text-slate-400">{subApiKeys.length} keys</span>
        </div>

        <form onSubmit={handleCreateSubApiKey} className="grid grid-cols-1 sm:grid-cols-12 gap-2">
          <select
            value={subApiEmail}
            onChange={(e) => setSubApiEmail(e.target.value)}
            className="sm:col-span-5 px-3 py-2 text-xs bg-[#170B2B] border border-fuchsia-500/30 rounded-xl text-white"
          >
            <option value="">Select customer account...</option>
            {mergedCustomers.map((c) => (
              <option key={c.email} value={c.email}>
                {c.username} ({c.email}) — ${c.balance.toFixed(2)}
              </option>
            ))}
          </select>
          <input
            type="text"
            maxLength={48}
            value={subApiLabel}
            onChange={(e) => setSubApiLabel(e.target.value)}
            placeholder="Label (e.g. Main Bot)"
            className="sm:col-span-4 px-3 py-2 text-xs bg-[#170B2B] border border-fuchsia-500/30 rounded-xl text-white placeholder:text-slate-500"
          />
          <button
            type="submit"
            disabled={creatingSubKey || !subApiEmail}
            className="sm:col-span-3 px-3 py-2 text-xs font-semibold bg-gradient-to-r from-fuchsia-600 to-pink-500 hover:from-fuchsia-500 hover:to-pink-400 text-white rounded-xl cursor-pointer disabled:opacity-50"
          >
            {creatingSubKey ? "Generating..." : "Generate API Key"}
          </button>
        </form>

        {subApiFeedback && (
          <div
            className={`rounded-xl px-3 py-2 text-xs border ${
              subApiFeedback.kind === "ok"
                ? "bg-emerald-950/60 border-emerald-500/40 text-emerald-200"
                : "bg-red-950/60 border-red-500/40 text-red-200"
            }`}
          >
            {subApiFeedback.text}
          </div>
        )}

        {revealedApiKey && (
          <div className="bg-amber-950/50 border border-amber-500/45 rounded-xl p-3.5 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="text-amber-200 font-semibold">
                One-time Credentials for {revealedApiKey.username} ({revealedApiKey.label})
              </span>
              <button
                type="button"
                onClick={() =>
                  void handleCopyText(
                    `API URL: ${publicApiBaseUrl}/api/v1/reseller\nAPI Key: ${revealedApiKey.key}\nHeader: X-Api-Key: ${revealedApiKey.key}\n\nEndpoints:\nGET  ${publicApiBaseUrl}/api/v1/reseller/balance\nGET  ${publicApiBaseUrl}/api/v1/reseller/products\nPOST ${publicApiBaseUrl}/api/v1/reseller/generate`,
                    "subbundle",
                  )
                }
                className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-semibold bg-emerald-600 hover:bg-emerald-500 text-white rounded-lg cursor-pointer"
              >
                {copiedSubBundle ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                <span>{copiedSubBundle ? "Copied Key + URL" : "Copy Key + URL"}</span>
              </button>
            </div>

            <div className="space-y-1">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] text-amber-200/90 font-medium">API Base URL</span>
                <button
                  type="button"
                  onClick={() => void handleCopyText(`${publicApiBaseUrl}/api/v1/reseller`, "suburl")}
                  className="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-semibold bg-[#1B1033] hover:bg-[#2A194F] text-white rounded cursor-pointer"
                >
                  {copiedSubUrl ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
                  <span>{copiedSubUrl ? "Copied URL" : "Copy URL"}</span>
                </button>
              </div>
              <div className="font-mono text-xs text-emerald-300 bg-black/50 border border-amber-500/30 rounded-lg px-3 py-2 break-all select-all">
                {publicApiBaseUrl}/api/v1/reseller
              </div>
            </div>

            <div className="space-y-1">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] text-amber-200/90 font-medium">API Key</span>
                <button
                  type="button"
                  onClick={() => void handleCopyText(revealedApiKey.key, "subkey")}
                  className="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-semibold bg-amber-600 hover:bg-amber-500 text-white rounded cursor-pointer"
                >
                  {copiedSubKey ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                  <span>{copiedSubKey ? "Copied Key" : "Copy Key"}</span>
                </button>
              </div>
              <div className="font-mono text-xs text-white bg-black/50 border border-amber-500/30 rounded-lg px-3 py-2 break-all select-all">
                {revealedApiKey.key}
              </div>
            </div>

            <p className="text-[11px] text-amber-200/80">
              Only the SHA-256 hash is stored. Copy and send both the API URL and API Key to your
              customer now.
            </p>
          </div>
        )}

        {subApiKeys.length > 0 && (
          <div className="overflow-x-auto border border-fuchsia-500/20 rounded-xl">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="bg-[#140A26] text-slate-300 border-b border-fuchsia-500/20">
                  <th className="py-2 px-3">Customer / Label</th>
                  <th className="py-2 px-3">Key Prefix</th>
                  <th className="py-2 px-3">Orders / Spend</th>
                  <th className="py-2 px-3">Status</th>
                  <th className="py-2 px-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-fuchsia-500/15">
                {subApiKeys.map((k) => (
                  <tr key={k.id}>
                    <td className="py-2.5 px-3">
                      <div className="text-white font-semibold">{k.username}</div>
                      <div className="text-[11px] text-slate-400">{k.label}</div>
                    </td>
                    <td className="py-2.5 px-3 font-mono text-fuchsia-200 whitespace-nowrap">
                      {k.prefix}
                    </td>
                    <td className="py-2.5 px-3 font-mono text-slate-300 whitespace-nowrap">
                      {k.totalOrders} · ${Number(k.totalSpentUsdt || 0).toFixed(2)}
                    </td>
                    <td className="py-2.5 px-3 whitespace-nowrap">
                      <span
                        className={`text-[11px] font-semibold ${
                          k.enabled ? "text-emerald-400" : "text-amber-300"
                        }`}
                      >
                        {k.enabled ? "Active" : "Paused"}
                      </span>
                    </td>
                    <td className="py-2.5 px-3 text-right whitespace-nowrap">
                      <div className="inline-flex items-center gap-1.5">
                        <button
                          type="button"
                          disabled={busySubKeyId === k.id}
                          onClick={() => void handleToggleSubApiKey(k)}
                          className="inline-flex items-center gap-1 px-2 py-1 text-[11px] bg-[#1B1033] hover:bg-[#2A194F] text-white rounded-lg cursor-pointer disabled:opacity-40"
                        >
                          {k.enabled ? <Pause className="w-3 h-3" /> : <Play className="w-3 h-3" />}
                          <span>{k.enabled ? "Pause" : "Enable"}</span>
                        </button>
                        {confirmRevokeKeyId === k.id ? (
                          <button
                            type="button"
                            disabled={busySubKeyId === k.id}
                            onClick={() => void handleRevokeSubApiKey(k)}
                            className="px-2 py-1 text-[11px] font-semibold bg-red-600 hover:bg-red-500 text-white rounded-lg cursor-pointer disabled:opacity-40"
                          >
                            Confirm
                          </button>
                        ) : (
                          <button
                            type="button"
                            disabled={busySubKeyId === k.id}
                            onClick={() => setConfirmRevokeKeyId(k.id)}
                            title="Revoke API key"
                            className="p-1 text-red-400 hover:text-red-300 cursor-pointer disabled:opacity-40"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        <div className="bg-[#140A26] border border-fuchsia-500/20 rounded-xl p-3 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-[11px] font-semibold text-fuchsia-200">
              Sub-API URL & Endpoints (Header: X-Api-Key: rzx_...)
            </span>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => void handleCopyText(`${publicApiBaseUrl}/api/v1/reseller`, "suburl")}
                className="inline-flex items-center gap-1 px-2 py-1 text-[10px] font-semibold bg-[#1B1033] hover:bg-[#2A194F] text-emerald-300 rounded-lg cursor-pointer"
              >
                {copiedSubUrl ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
                <span>{copiedSubUrl ? "Copied URL" : "Copy URL"}</span>
              </button>
              <button
                type="button"
                onClick={() =>
                  void handleCopyText(
                    `Base URL: ${publicApiBaseUrl}/api/v1/reseller\nHeader: X-Api-Key: YOUR_KEY\n\nGET  ${publicApiBaseUrl}/api/v1/reseller/balance\nGET  ${publicApiBaseUrl}/api/v1/reseller/products\nPOST ${publicApiBaseUrl}/api/v1/reseller/generate\nBody: { "productId": 123, "duration": "1 day", "quantity": 1 }`,
                    "subdocs",
                  )
                }
                className="inline-flex items-center gap-1 px-2 py-1 text-[10px] font-semibold bg-[#1B1033] hover:bg-[#2A194F] text-white rounded-lg cursor-pointer"
              >
                {copiedSubDocs ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
                <span>{copiedSubDocs ? "Copied Docs" : "Copy Docs"}</span>
              </button>
            </div>
          </div>
          <div className="font-mono text-[11px] text-emerald-300 bg-black/40 border border-fuchsia-500/20 rounded-lg px-2.5 py-1.5 break-all select-all">
            Base URL: {publicApiBaseUrl}/api/v1/reseller
          </div>
          <pre className="text-[11px] font-mono text-slate-300 overflow-x-auto leading-relaxed">
{`GET  ${publicApiBaseUrl}/api/v1/reseller/balance
GET  ${publicApiBaseUrl}/api/v1/reseller/products
POST ${publicApiBaseUrl}/api/v1/reseller/generate   {"productId":123,"duration":"1 day","quantity":1}`}
          </pre>
        </div>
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
