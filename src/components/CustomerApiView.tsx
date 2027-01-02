import { useCallback, useEffect, useState } from "react";
import {
  Award,
  Check,
  Copy,
  Crown,
  KeyRound,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Star,
  Trash2,
} from "lucide-react";
import type { AuthUser, PublicResellerApiKey, ResellerTier } from "../types/reseller";

interface CustomerApiViewProps {
  authToken: string;
  user: AuthUser;
  onOpenBuyModal: () => void;
  onUnauthorized: (reason?: string) => void;
}

export function getPublicApiBaseUrl(): string {
  const host = window.location.hostname.toLowerCase();
  if (!host || host === "localhost" || host === "127.0.0.1" || host.endsWith(".run.app")) {
    return "https://www.rezzex.top";
  }
  return window.location.origin;
}

export function getTierMeta(tier: ResellerTier = "standard"): {
  label: string;
  shortLabel: string;
  badgeClass: string;
  barClass: string;
} {
  if (tier === "pro") {
    return {
      label: "Pro Reseller",
      shortLabel: "PRO",
      badgeClass:
        "bg-gradient-to-r from-amber-500/25 to-fuchsia-500/25 border-amber-400/60 text-amber-200",
      barClass: "bg-gradient-to-r from-amber-400 to-fuchsia-500",
    };
  }
  if (tier === "vip") {
    return {
      label: "VIP Reseller",
      shortLabel: "VIP",
      badgeClass: "bg-fuchsia-500/20 border-fuchsia-400/55 text-fuchsia-200",
      barClass: "bg-gradient-to-r from-fuchsia-500 to-pink-400",
    };
  }
  return {
    label: "Standard Reseller",
    shortLabel: "STD",
    badgeClass: "bg-[#170B2B] border-fuchsia-500/25 text-slate-300",
    barClass: "bg-gradient-to-r from-fuchsia-600 to-pink-500",
  };
}

export function TierBadge({ tier = "standard", compact = false }: { tier?: ResellerTier; compact?: boolean }) {
  const meta = getTierMeta(tier);
  return (
    <span
      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full border font-semibold whitespace-nowrap shrink-0 ${
        compact ? "text-[10px]" : "text-[11px]"
      } ${meta.badgeClass}`}
    >
      {tier === "pro" ? (
        <Crown className="w-3 h-3 shrink-0" />
      ) : tier === "vip" ? (
        <Star className="w-3 h-3 shrink-0" />
      ) : (
        <Award className="w-3 h-3 shrink-0" />
      )}
      <span>{compact ? meta.shortLabel : meta.label}</span>
    </span>
  );
}

export function CustomerApiView({
  authToken,
  user,
  onOpenBuyModal,
  onUnauthorized,
}: CustomerApiViewProps) {
  const [keys, setKeys] = useState<PublicResellerApiKey[]>([]);
  const [maxKeys, setMaxKeys] = useState(5);
  const [loading, setLoading] = useState(false);
  const [labelInput, setLabelInput] = useState("");
  const [creating, setCreating] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null);
  const [revealedKey, setRevealedKey] = useState<{ label: string; key: string } | null>(null);
  const [feedback, setFeedback] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [copiedWhich, setCopiedWhich] = useState<"" | "url" | "key" | "bundle" | "docs">("");

  const apiBaseUrl = getPublicApiBaseUrl();
  const fullBaseUrl = `${apiBaseUrl}/api/v1/reseller`;

  const tier: ResellerTier = user.tier ?? "standard";
  const vipThreshold = user.vipThreshold ?? 12;
  const proThreshold = user.proThreshold ?? 20;
  const totalDeposits = Number(user.totalDeposits ?? 0);
  const progressPercent = Math.min(100, Math.round((totalDeposits / proThreshold) * 100));
  const meta = getTierMeta(tier);

  const loadKeys = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch("/api/store/my-api-keys", {
        headers: { Authorization: `Bearer ${authToken}` },
      });
      if (res.status === 401) {
        const err = await res.json().catch(() => null);
        onUnauthorized(err?.message);
        return;
      }
      const data = await res.json().catch(() => null);
      if (res.ok && data?.status === "success" && Array.isArray(data.keys)) {
        setKeys(data.keys);
        if (typeof data.maxKeys === "number") setMaxKeys(data.maxKeys);
      }
    } catch {
      setFeedback({ kind: "error", text: "Could not load your API keys." });
    } finally {
      setLoading(false);
    }
  }, [authToken, onUnauthorized]);

  useEffect(() => {
    void loadKeys();
  }, [loadKeys]);

  const handleCopy = async (text: string, which: "url" | "key" | "bundle" | "docs") => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedWhich(which);
      setTimeout(() => setCopiedWhich(""), 1800);
    } catch {
      // Clipboard blocked
    }
  };

  const handleCreateKey = async (e: React.FormEvent) => {
    e.preventDefault();
    setFeedback(null);
    setRevealedKey(null);
    setCreating(true);
    try {
      const res = await fetch("/api/store/my-api-keys/create", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${authToken}`,
        },
        body: JSON.stringify({ label: labelInput.trim() || "My Website API" }),
      });
      if (res.status === 401) {
        const err = await res.json().catch(() => null);
        onUnauthorized(err?.message);
        return;
      }
      const data = await res.json().catch(() => null);
      if (!res.ok || data?.status !== "success" || !data.apiKey) {
        setFeedback({ kind: "error", text: data?.message ?? "Could not generate API key." });
        return;
      }
      if (Array.isArray(data.keys)) setKeys(data.keys);
      setRevealedKey({
        label: data.key?.label ?? (labelInput.trim() || "My Website API"),
        key: data.apiKey,
      });
      setLabelInput("");
      setFeedback({
        kind: data.persisted === false ? "error" : "ok",
        text: "API key created! Copy both your API URL and API Key now — the key won't be shown again.",
      });
    } catch {
      setFeedback({ kind: "error", text: "Network error while creating API key." });
    } finally {
      setCreating(false);
    }
  };

  const handleToggleKey = async (item: PublicResellerApiKey) => {
    setBusyId(item.id);
    setFeedback(null);
    try {
      const res = await fetch(`/api/store/my-api-keys/${encodeURIComponent(item.id)}/toggle`, {
        method: "POST",
        headers: { Authorization: `Bearer ${authToken}` },
      });
      if (res.status === 401) {
        const err = await res.json().catch(() => null);
        onUnauthorized(err?.message);
        return;
      }
      const data = await res.json().catch(() => null);
      if (!res.ok || data?.status !== "success") {
        setFeedback({ kind: "error", text: data?.message ?? "Could not update API key." });
        return;
      }
      if (Array.isArray(data.keys)) setKeys(data.keys);
      setFeedback({
        kind: "ok",
        text: `${item.enabled ? "Paused" : "Enabled"} API key "${item.label}".`,
      });
    } catch {
      setFeedback({ kind: "error", text: "Network error while updating API key." });
    } finally {
      setBusyId(null);
    }
  };

  const handleRevokeKey = async (item: PublicResellerApiKey) => {
    setBusyId(item.id);
    setFeedback(null);
    try {
      const res = await fetch(`/api/store/my-api-keys/${encodeURIComponent(item.id)}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${authToken}` },
      });
      if (res.status === 401) {
        const err = await res.json().catch(() => null);
        onUnauthorized(err?.message);
        return;
      }
      const data = await res.json().catch(() => null);
      if (!res.ok || data?.status !== "success") {
        setFeedback({ kind: "error", text: data?.message ?? "Could not revoke API key." });
        return;
      }
      setConfirmRevokeId(null);
      if (Array.isArray(data.keys)) setKeys(data.keys);
      setFeedback({ kind: "ok", text: `Revoked API key "${item.label}".` });
    } catch {
      setFeedback({ kind: "error", text: "Network error while revoking API key." });
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="space-y-6 min-w-0 w-full">
      {/* Reseller Tier & Deposit Progress Card */}
      <div className="bg-[#0E071B] border border-fuchsia-500/35 rounded-2xl p-5 sm:p-6 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="font-display text-lg sm:text-xl font-bold text-white">
                Your Reseller Status
              </h2>
              <TierBadge tier={tier} />
              {user.tierSource === "manual" && (
                <span className="text-[10px] font-mono px-1.5 py-0.5 rounded border border-emerald-500/40 bg-emerald-950/50 text-emerald-300">
                  Admin Assigned
                </span>
              )}
            </div>
            <p className="text-xs text-slate-400">
              Total Deposits:{" "}
              <span className="font-mono font-semibold text-emerald-400">
                ${totalDeposits.toFixed(2)} USDT
              </span>{" "}
              · VIP unlocks at <strong className="text-fuchsia-200">${vipThreshold}</strong> · Pro
              unlocks at <strong className="text-amber-200">${proThreshold}</strong>
            </p>
          </div>
          <button
            type="button"
            onClick={onOpenBuyModal}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-gradient-to-r from-emerald-600 to-green-500 hover:from-emerald-500 hover:to-green-400 rounded-xl cursor-pointer shrink-0"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>Add Deposits</span>
          </button>
        </div>

        <div className="space-y-2">
          <div className="relative h-3 w-full bg-[#170B2B] border border-fuchsia-500/25 rounded-full overflow-hidden">
            <div
              className={`h-full transition-all duration-500 rounded-full ${meta.barClass} ${
                progressPercent >= 100
                  ? "w-full"
                  : progressPercent >= 90
                    ? "w-[90%]"
                    : progressPercent >= 80
                      ? "w-4/5"
                      : progressPercent >= 70
                        ? "w-[70%]"
                        : progressPercent >= 60
                          ? "w-3/5"
                          : progressPercent >= 50
                            ? "w-1/2"
                            : progressPercent >= 40
                              ? "w-2/5"
                              : progressPercent >= 30
                                ? "w-[30%]"
                                : progressPercent >= 20
                                  ? "w-1/5"
                                  : progressPercent >= 10
                                    ? "w-[10%]"
                                    : progressPercent > 0
                                      ? "w-[5%]"
                                      : "w-0"
              }`}
            />
            <div
              className="absolute top-0 bottom-0 left-[60%] w-0.5 bg-fuchsia-200/70"
              title={`VIP Reseller ($${vipThreshold})`}
            />
          </div>
          <div className="flex items-center justify-between text-[11px] font-mono text-slate-400">
            <span>$0</span>
            <span className={totalDeposits >= vipThreshold || tier === "vip" || tier === "pro" ? "text-fuchsia-300 font-semibold" : ""}>
              VIP (${vipThreshold})
            </span>
            <span className={totalDeposits >= proThreshold || tier === "pro" ? "text-amber-300 font-semibold" : ""}>
              Pro (${proThreshold})
            </span>
          </div>
          <p className="text-xs text-slate-300">
            {tier === "pro"
              ? "You are a Pro Reseller — highest reseller status unlocked."
              : tier === "vip"
                ? totalDeposits < proThreshold
                  ? `You are a VIP Reseller! Deposit $${(proThreshold - totalDeposits).toFixed(2)} more to reach Pro Reseller.`
                  : "You are a VIP Reseller!"
                : `Deposit $${Math.max(0, vipThreshold - totalDeposits).toFixed(2)} more to unlock VIP Reseller, or $${Math.max(0, proThreshold - totalDeposits).toFixed(2)} for Pro Reseller.`}
          </p>
        </div>
      </div>

      {/* Self-Service API Key Generator */}
      <div className="bg-[#0E071B] border border-fuchsia-500/35 rounded-2xl p-5 sm:p-6 space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <KeyRound className="w-5 h-5 text-fuchsia-400 shrink-0" />
            <div>
              <h2 className="font-display text-lg font-bold text-white">My Website / Bot API</h2>
              <p className="text-xs text-slate-400">
                Connect your own website or bot using your wallet balance and custom panel prices
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => void loadKeys()}
            disabled={loading}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-[#170B2B] hover:bg-[#221140] border border-fuchsia-500/30 rounded-xl cursor-pointer disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} />
            <span>Refresh</span>
          </button>
        </div>

        {/* Always-Visible API Base URL */}
        <div className="bg-[#140A26] border border-fuchsia-500/25 rounded-xl p-3.5 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-semibold text-fuchsia-200">Your API Base URL</span>
            <button
              type="button"
              onClick={() => void handleCopy(fullBaseUrl, "url")}
              className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-semibold bg-[#1B1033] hover:bg-[#2A194F] text-emerald-300 rounded-lg cursor-pointer"
            >
              {copiedWhich === "url" ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
              <span>{copiedWhich === "url" ? "Copied URL" : "Copy URL"}</span>
            </button>
          </div>
          <div className="font-mono text-xs text-emerald-300 bg-black/45 border border-fuchsia-500/20 rounded-lg px-3 py-2 break-all select-all">
            {fullBaseUrl}
          </div>
        </div>

        {/* Create New API Key */}
        <form onSubmit={handleCreateKey} className="flex flex-col sm:flex-row gap-2.5">
          <input
            type="text"
            maxLength={48}
            value={labelInput}
            onChange={(e) => setLabelInput(e.target.value)}
            placeholder="Key label (e.g. My Store Website)"
            className="flex-1 min-w-0 px-3.5 py-2.5 text-xs bg-[#170B2B] border border-fuchsia-500/35 rounded-xl text-white placeholder:text-slate-500 focus:outline-none focus:border-fuchsia-400"
          />
          <button
            type="submit"
            disabled={creating || keys.length >= maxKeys}
            className="inline-flex items-center justify-center gap-1.5 px-4 py-2.5 text-xs font-semibold text-white bg-gradient-to-r from-fuchsia-600 to-pink-500 hover:from-fuchsia-500 hover:to-pink-400 rounded-xl cursor-pointer disabled:opacity-50 whitespace-nowrap"
          >
            <KeyRound className="w-3.5 h-3.5" />
            <span>
              {creating
                ? "Generating..."
                : keys.length >= maxKeys
                  ? `Limit Reached (${maxKeys})`
                  : "Generate API Key"}
            </span>
          </button>
        </form>

        {feedback && (
          <div
            className={`rounded-xl px-3.5 py-2.5 text-xs border ${
              feedback.kind === "ok"
                ? "bg-emerald-950/60 border-emerald-500/40 text-emerald-200"
                : "bg-red-950/60 border-red-500/40 text-red-200"
            }`}
          >
            {feedback.text}
          </div>
        )}

        {revealedKey && (
          <div className="bg-amber-950/50 border border-amber-500/45 rounded-xl p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="text-amber-200 font-semibold">
                One-time Credentials ({revealedKey.label})
              </span>
              <button
                type="button"
                onClick={() =>
                  void handleCopy(
                    `API URL: ${fullBaseUrl}\nAPI Key: ${revealedKey.key}\nHeader: X-Api-Key: ${revealedKey.key}\n\nEndpoints:\nGET  ${fullBaseUrl}/balance\nGET  ${fullBaseUrl}/products\nPOST ${fullBaseUrl}/generate`,
                    "bundle",
                  )
                }
                className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-semibold bg-emerald-600 hover:bg-emerald-500 text-white rounded-lg cursor-pointer"
              >
                {copiedWhich === "bundle" ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                <span>{copiedWhich === "bundle" ? "Copied Key + URL" : "Copy Key + URL"}</span>
              </button>
            </div>
            <div className="space-y-1">
              <div className="flex items-center justify-between">
                <span className="text-[11px] text-amber-200/90">API Key</span>
                <button
                  type="button"
                  onClick={() => void handleCopy(revealedKey.key, "key")}
                  className="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-semibold bg-amber-600 hover:bg-amber-500 text-white rounded cursor-pointer"
                >
                  {copiedWhich === "key" ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                  <span>{copiedWhich === "key" ? "Copied Key" : "Copy Key"}</span>
                </button>
              </div>
              <div className="font-mono text-xs text-white bg-black/50 border border-amber-500/30 rounded-lg px-3 py-2 break-all select-all">
                {revealedKey.key}
              </div>
            </div>
            <p className="text-[11px] text-amber-200/80">
              Keep this key private. Only a hashed copy is saved — if you lose it, revoke it and
              generate a new one.
            </p>
          </div>
        )}

        {/* Active Keys Table */}
        <div className="space-y-2">
          <div className="flex items-center justify-between text-xs">
            <span className="font-semibold text-white">Your API Keys</span>
            <span className="font-mono text-slate-400">
              {keys.length} / {maxKeys}
            </span>
          </div>
          {keys.length === 0 ? (
            <div className="py-6 text-center border border-dashed border-fuchsia-500/20 rounded-xl text-xs text-slate-400">
              No API keys yet. Create one above to connect your website or bot.
            </div>
          ) : (
            <div className="overflow-x-auto border border-fuchsia-500/20 rounded-xl">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="bg-[#140A26] text-slate-300 border-b border-fuchsia-500/20">
                    <th className="py-2 px-3">Label</th>
                    <th className="py-2 px-3">Key Prefix</th>
                    <th className="py-2 px-3">Orders / Spend</th>
                    <th className="py-2 px-3">Status</th>
                    <th className="py-2 px-3 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-fuchsia-500/15">
                  {keys.map((k) => (
                    <tr key={k.id}>
                      <td className="py-2.5 px-3 text-white font-semibold">{k.label}</td>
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
                            disabled={busyId === k.id}
                            onClick={() => void handleToggleKey(k)}
                            className="inline-flex items-center gap-1 px-2 py-1 text-[11px] bg-[#1B1033] hover:bg-[#2A194F] text-white rounded-lg cursor-pointer disabled:opacity-40"
                          >
                            {k.enabled ? <Pause className="w-3 h-3" /> : <Play className="w-3 h-3" />}
                            <span>{k.enabled ? "Pause" : "Enable"}</span>
                          </button>
                          {confirmRevokeId === k.id ? (
                            <button
                              type="button"
                              disabled={busyId === k.id}
                              onClick={() => void handleRevokeKey(k)}
                              className="px-2 py-1 text-[11px] font-semibold bg-red-600 hover:bg-red-500 text-white rounded-lg cursor-pointer disabled:opacity-40"
                            >
                              Confirm
                            </button>
                          ) : (
                            <button
                              type="button"
                              disabled={busyId === k.id}
                              onClick={() => setConfirmRevokeId(k.id)}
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
        </div>

        {/* Endpoints Quick Reference */}
        <div className="bg-[#140A26] border border-fuchsia-500/20 rounded-xl p-3.5 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-[11px] font-semibold text-fuchsia-200">
              API Endpoints (Header: X-Api-Key: YOUR_KEY)
            </span>
            <button
              type="button"
              onClick={() =>
                void handleCopy(
                  `Base URL: ${fullBaseUrl}\nHeader: X-Api-Key: YOUR_KEY\n\nGET  ${fullBaseUrl}/balance\nGET  ${fullBaseUrl}/products\nPOST ${fullBaseUrl}/generate\nBody: { "product_id": 123, "duration": "1 day", "quantity": 1 }`,
                  "docs",
                )
              }
              className="inline-flex items-center gap-1 px-2 py-1 text-[10px] font-semibold bg-[#1B1033] hover:bg-[#2A194F] text-white rounded-lg cursor-pointer"
            >
              {copiedWhich === "docs" ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
              <span>{copiedWhich === "docs" ? "Copied Docs" : "Copy Docs"}</span>
            </button>
          </div>
          <pre className="text-[11px] font-mono text-slate-300 overflow-x-auto leading-relaxed">
{`GET  ${fullBaseUrl}/balance
GET  ${fullBaseUrl}/products
POST ${fullBaseUrl}/generate   {"product_id":123,"duration":"1 day","quantity":1}`}
          </pre>
        </div>
      </div>
    </div>
  );
}
