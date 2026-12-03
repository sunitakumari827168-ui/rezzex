import { useCallback, useEffect, useState } from "react";
import { Check, Copy, Plus, RefreshCw, Shield, Trash2, UserPlus } from "lucide-react";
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

interface AdminOverviewResponse {
  status: "success" | "error";
  message?: string;
  configured: boolean;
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

export function AdminPanelView({
  authToken,
  onUnauthorized,
  onCatalogChanged,
}: AdminPanelViewProps) {
  const [overview, setOverview] = useState<AdminOverviewResponse | null>(null);
  const [loadingOverview, setLoadingOverview] = useState(false);
  const [overviewError, setOverviewError] = useState<string | null>(null);

  // Create customer account form
  const [newUsername, setNewUsername] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [newBalanceUsdt, setNewBalanceUsdt] = useState("10");
  const [creatingCustomer, setCreatingCustomer] = useState(false);
  const [creditAmounts, setCreditAmounts] = useState<Record<string, string>>({});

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

  const loadOverview = useCallback(async () => {
    setLoadingOverview(true);
    setOverviewError(null);
    try {
      const res = await fetch("/api/admin/overview", {
        headers: { Authorization: `Bearer ${authToken}` },
      });
      if (res.status === 401 || res.status === 403) {
        onUnauthorized();
        return;
      }
      const data = (await res.json()) as AdminOverviewResponse;
      if (!res.ok || data.status !== "success") {
        setOverviewError(data.message ?? "Unable to load admin overview.");
        return;
      }
      setOverview(data);
      setMultiplierInput(String(data.rateMultiplier ?? 4));
      setMarkupInput(String(data.markupPercent ?? 0));
      setRateInput(String(data.inrPerUsdt ?? 100));
    } catch {
      setOverviewError("Network error while loading admin overview.");
    } finally {
      setLoadingOverview(false);
    }
  }, [authToken, onUnauthorized]);

  useEffect(() => {
    loadOverview();
  }, [loadOverview]);

  const handleCreateCustomer = async (e: React.FormEvent) => {
    e.preventDefault();
    setCreatingCustomer(true);
    setActionNotice(null);
    setOverviewError(null);

    try {
      const res = await fetch("/api/admin/customers", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${authToken}`,
        },
        body: JSON.stringify({
          username: newUsername.trim(),
          password: newPassword,
          balance: Number(newBalanceUsdt) || 0,
        }),
      });
      const data = (await res.json()) as {
        status: string;
        message?: string;
        customer?: CustomerSummary;
      };
      if (!res.ok || data.status !== "success" || !data.customer) {
        setOverviewError(data.message ?? "Could not create customer account.");
        return;
      }
      setNewUsername("");
      setNewPassword("");
      setNewBalanceUsdt("10");
      setActionNotice(
        `Created customer "${data.customer.username}" with $${data.customer.balance.toFixed(2)} USDT.`,
      );
      loadOverview();
    } catch {
      setOverviewError("Network error while creating customer account.");
    } finally {
      setCreatingCustomer(false);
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
      const data = (await res.json()) as {
        status: string;
        username?: string;
        balance?: number;
        message?: string;
      };
      if (!res.ok || data.status !== "success") {
        setOverviewError(data.message ?? "Could not update customer USDT balance.");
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
      const data = (await res.json()) as { status: string; message?: string };
      if (!res.ok || data.status !== "success") {
        setOverviewError(data.message ?? "Could not delete customer account.");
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
      const data = (await res.json()) as {
        status: string;
        rateMultiplier?: number;
        message?: string;
      };
      if (data.status === "success") {
        setActionNotice(`Rate multiplier updated to ${data.rateMultiplier}x.`);
        onCatalogChanged();
        loadOverview();
      } else {
        setOverviewError(data.message ?? "Could not update rate multiplier.");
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
      const data = (await res.json()) as { status: string; message?: string };
      if (data.status === "success") {
        setActionNotice(
          nextHidden
            ? `Removed "${item.name}" (PID ${item.pid}) from storefront catalog.`
            : `Restored "${item.name}" (PID ${item.pid}) to storefront catalog.`,
        );
        onCatalogChanged();
        loadOverview();
      } else {
        setOverviewError(data.message ?? "Could not update product visibility.");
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
      const data = (await res.json()) as { status: string; markupPercent?: number; message?: string };
      if (data.status === "success") {
        setActionNotice(`Customer markup updated to ${data.markupPercent}%.`);
        onCatalogChanged();
        loadOverview();
      } else {
        setOverviewError(data.message ?? "Could not update markup.");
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
      const data = (await res.json()) as { status: string; inrPerUsdt?: number; message?: string };
      if (data.status === "success") {
        setActionNotice(`Exchange rate updated to ₹${data.inrPerUsdt} INR = 1 USDT.`);
        onCatalogChanged();
        loadOverview();
      } else {
        setOverviewError(data.message ?? "Could not update exchange rate.");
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
      const data = (await res.json()) as { status: string; storefrontEnabled?: boolean };
      if (data.status === "success") {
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

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between gap-4">
        <div className="flex items-center gap-2.5">
          <Shield className="w-5 h-5 text-fuchsia-400" />
          <div>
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

      {actionNotice && (
        <div className="bg-emerald-950/60 border border-emerald-500/40 rounded-xl p-3 text-xs text-emerald-200">
          {actionNotice}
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
            {overview?.resellerBalance?.email || overview?.resellerBalance?.user_id || "—"}
          </div>
          <div className="text-[11px] text-slate-400 mt-1 tabular-nums">
            {overview?.productsCount ?? 0} panels active
          </div>
        </div>
        <div className="bg-[#0E071B] border border-fuchsia-500/25 rounded-xl p-4">
          <div className="text-xs text-slate-400">Customer Accounts</div>
          <div className="mt-1 text-lg font-mono tabular-nums font-bold text-white">
            {overview?.customers.length ?? 0}
          </div>
        </div>
        <div className="bg-[#0E071B] border border-fuchsia-500/25 rounded-xl p-4">
          <div className="text-xs text-slate-400">Session Keys Issued</div>
          <div className="mt-1 text-lg font-mono tabular-nums font-bold text-white">
            {overview?.orders.length ?? 0}
          </div>
        </div>
      </div>

      {/* Create Customer Account + Manage Customer USDT Wallets */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        <form
          onSubmit={handleCreateCustomer}
          className="lg:col-span-5 bg-[#0E071B] border border-fuchsia-500/30 rounded-2xl p-5 space-y-3"
        >
          <div className="flex items-center gap-2 text-sm font-semibold text-white">
            <UserPlus className="w-4 h-4 text-fuchsia-400" />
            <span>Create Customer Account</span>
          </div>
          <p className="text-xs text-slate-400">
            Customers cannot self-register. Issue credentials and initial USDT balance here.
          </p>

          <div className="space-y-2.5">
            <div>
              <label htmlFor="admin-new-user" className="block text-[11px] font-medium text-slate-300 mb-1">
                Username
              </label>
              <input
                id="admin-new-user"
                type="text"
                required
                minLength={3}
                maxLength={32}
                value={newUsername}
                onChange={(e) => setNewUsername(e.target.value)}
                placeholder="e.g. client_01"
                className="w-full bg-[#170B2B] border border-fuchsia-500/35 rounded-xl px-3 py-2 text-xs font-mono text-white focus:outline-none focus:border-fuchsia-400"
              />
            </div>

            <div>
              <label htmlFor="admin-new-pass" className="block text-[11px] font-medium text-slate-300 mb-1">
                Password
              </label>
              <input
                id="admin-new-pass"
                type="text"
                required
                minLength={6}
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                placeholder="Minimum 6 characters"
                className="w-full bg-[#170B2B] border border-fuchsia-500/35 rounded-xl px-3 py-2 text-xs font-mono text-white focus:outline-none focus:border-fuchsia-400"
              />
            </div>

            <div>
              <label htmlFor="admin-new-usdt" className="block text-[11px] font-medium text-slate-300 mb-1">
                Initial Balance (USDT)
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
            {creatingCustomer ? "Creating Account..." : "Create Customer Account"}
          </button>
        </form>

        <div className="lg:col-span-7 bg-[#0E071B] border border-fuchsia-500/25 rounded-2xl p-5 space-y-3">
          <div className="flex items-center justify-between">
            <span className="text-sm font-semibold text-white">Customer Wallets (USDT)</span>
            <span className="text-xs font-mono tabular-nums text-slate-400">
              {overview?.customers.length ?? 0} total
            </span>
          </div>

          {!overview || overview.customers.length === 0 ? (
            <div className="py-12 text-center text-xs text-slate-400 border border-dashed border-fuchsia-500/20 rounded-xl">
              No customer accounts created yet. Use the form on the left to issue credentials.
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
      <div className="bg-[#0E071B] border border-fuchsia-500/25 rounded-2xl p-5 space-y-3">
        <div className="flex items-center justify-between gap-3">
          <div>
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
                  <div className="text-[11px] font-mono tabular-nums text-slate-400 mt-0.5">
                    Base: {item.base_usdt_range} USDT → Storefront ({overview.rateMultiplier}x):{" "}
                    <span className="text-emerald-400">{item.customer_usdt_range} USDT</span>
                    {item.hidden ? " · Removed from storefront" : ""}
                  </div>
                </div>

                <button
                  type="button"
                  disabled={togglingProductId === item.pid}
                  onClick={() => handleToggleProductVisibility(item)}
                  className={`px-3 py-1.5 text-xs font-semibold rounded-xl whitespace-nowrap shrink-0 cursor-pointer ${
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
      <div className="bg-[#0E071B] border border-fuchsia-500/25 rounded-2xl p-5 space-y-3">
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
                  className="py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs"
                >
                  <div>
                    <div className="font-semibold text-white">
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
    </div>
  );
}
