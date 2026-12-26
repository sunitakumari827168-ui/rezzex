import { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  Copy,
  Hourglass,
  KeyRound,
  Layers,
  Minus,
  Package,
  Plus,
  Smartphone,
  X,
  Zap,
} from "lucide-react";
import type {
  AuthUser,
  BuyResponse,
  CatalogProduct,
  DeliveredOrder,
  ProductDuration,
} from "../types/reseller";

const WATERMARK_ITEMS = Array.from({ length: 500 }, (_, i) => i);

interface KeyGeneratorViewProps {
  loadingCatalog: boolean;
  catalogError: string | null;
  storefrontEnabled: boolean;
  products: CatalogProduct[];
  authToken: string;
  user: AuthUser;
  onRefreshCatalog: () => void;
  onOrderCompleted: (order: DeliveredOrder, updatedBalance?: number) => void;
  onUnauthorized: (reason?: string) => void;
}

export function KeyGeneratorView({
  loadingCatalog,
  catalogError,
  storefrontEnabled,
  products,
  authToken,
  user,
  onRefreshCatalog,
  onOrderCompleted,
  onUnauthorized,
}: KeyGeneratorViewProps) {
  const [selectedPid, setSelectedPid] = useState<number>(0);
  const [selectedDurationName, setSelectedDurationName] = useState<string>("");
  const [quantity, setQuantity] = useState<number>(1);
  const [androidId, setAndroidId] = useState<string>("");

  const [generating, setGenerating] = useState(false);
  const [showConfirmModal, setShowConfirmModal] = useState(false);
  const [highValueConfirmed, setHighValueConfirmed] = useState(false);
  const [generateError, setGenerateError] = useState<string | null>(null);
  const [latestOrder, setLatestOrder] = useState<DeliveredOrder | null>(null);
  const [copiedIndex, setCopiedIndex] = useState<number | "all" | null>(null);

  useEffect(() => {
    if (products.length === 0) return;
    const stillExists = products.some((p) => p.pid === selectedPid);
    if (!stillExists) {
      const firstActive = products.find((p) => !p.is_maintenance) ?? products[0];
      setSelectedPid(firstActive.pid);
      const firstTier =
        firstActive.durations?.find((d) => !d.maintenance && d.stock > 0) ??
        firstActive.durations?.[0];
      setSelectedDurationName(firstTier?.duration ?? "");
    }
  }, [products, selectedPid]);

  const activeProduct = useMemo(() => {
    return products.find((p) => p.pid === selectedPid) ?? products[0] ?? null;
  }, [products, selectedPid]);

  const activeDuration: ProductDuration | null = useMemo(() => {
    if (!activeProduct || !activeProduct.durations?.length) return null;
    const matched = activeProduct.durations.find((d) => d.duration === selectedDurationName);
    return (
      matched ??
      activeProduct.durations.find((d) => !d.maintenance && d.stock > 0) ??
      activeProduct.durations[0] ??
      null
    );
  }, [activeProduct, selectedDurationName]);

  const handleProductChange = (pidNum: number) => {
    setSelectedPid(pidNum);
    const nextProd = products.find((p) => p.pid === pidNum);
    const nextTier =
      nextProd?.durations?.find((d) => !d.maintenance && d.stock > 0) ??
      nextProd?.durations?.[0];
    setSelectedDurationName(nextTier?.duration ?? "");
    setQuantity(1);
    setGenerateError(null);
  };

  const maxAllowedQty = activeDuration
    ? Math.max(1, Math.min(10, activeDuration.stock || 1))
    : 10;

  const totalCost = activeDuration ? Math.round(activeDuration.price * quantity * 100) / 100 : 0;
  const insufficientBalance = user.role === "customer" && user.balance < totalCost;

  const handleCopy = async (text: string, idx: number | "all") => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedIndex(idx);
      setTimeout(() => setCopiedIndex(null), 1600);
    } catch {
      // Clipboard blocked
    }
  };

  const isSelectedOutOfStock = Boolean(
    activeDuration && !activeDuration.maintenance && activeDuration.stock <= 0,
  );
  const isQuantityAboveStock = Boolean(
    activeDuration && activeDuration.stock > 0 && activeDuration.stock < 999 && quantity > activeDuration.stock,
  );

  const handleRequestConfirm = (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeProduct || !activeDuration) return;

    if (activeProduct.is_maintenance || activeDuration.maintenance) {
      setGenerateError(
        `${activeProduct.name} (${activeDuration.duration}) is temporarily paused for maintenance.`,
      );
      return;
    }

    if (activeDuration.stock <= 0) {
      setGenerateError(
        `${activeProduct.name} (${activeDuration.duration}) is currently out of stock and cannot be purchased right now.`,
      );
      return;
    }

    if (isQuantityAboveStock) {
      setGenerateError(
        `Only ${activeDuration.stock} ${activeDuration.stock === 1 ? "key is" : "keys are"} available for ${activeProduct.name} (${activeDuration.duration}).`,
      );
      return;
    }

    if (insufficientBalance) {
      setGenerateError(
        `Insufficient USDT balance ($${user.balance.toFixed(2)} USDT available, $${totalCost.toFixed(2)} USDT required). Ask your administrator to add USDT credits.`,
      );
      return;
    }

    setGenerateError(null);
    setHighValueConfirmed(false);
    setShowConfirmModal(true);
  };

  const executeGenerateKeys = async () => {
    if (!activeProduct || !activeDuration) return;
    setShowConfirmModal(false);
    setHighValueConfirmed(false);
    setGenerating(true);
    setGenerateError(null);

    try {
      const res = await fetch("/api/store/generate-keys", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${authToken}`,
        },
        body: JSON.stringify({
          pid: activeProduct.pid,
          product_id: activeProduct.pid,
          durationKey: activeDuration.key,
          duration: activeDuration.duration,
          quantity,
          android_id: androidId.trim() || undefined,
          confirmPurchase: true,
        }),
      });

      if (res.status === 401) {
        const errBody = (await res.json().catch(() => null)) as { code?: string; message?: string } | null;
        if (errBody?.code === "SESSION_EXPIRED") {
          onUnauthorized(errBody.message ?? "Your 5-minute login session has expired. Please sign in again.");
          return;
        }
        onUnauthorized(errBody?.message ?? "Your session expired. Please sign in again.");
        return;
      }

      const data = (await res.json()) as BuyResponse & {
        order?: DeliveredOrder;
        balance?: number;
      };
      if (data.status !== "success") {
        setGenerateError(data.message ?? "Could not generate license keys.");
        return;
      }

      const keys =
        data.keys && data.keys.length > 0 ? data.keys : data.key ? [data.key] : [];
      const order: DeliveredOrder = data.order ?? {
        id: `${Date.now()}`,
        order_id: String(data.order_id ?? `ORD-${Date.now()}`),
        product_id: activeProduct.pid,
        product_name: data.product_name ?? activeProduct.name,
        duration: data.duration ?? activeDuration.duration,
        quantity,
        android_id: androidId.trim() || undefined,
        key: keys[0] ?? "",
        keys,
        unit_price: activeDuration.price,
        total_price: totalCost,
        owner_username: user.username,
        source: user.role === "admin" ? "admin" : "customer",
        created_at: new Date().toISOString(),
      };

      const nextBalance =
        typeof data.customer_balance === "number"
          ? data.customer_balance
          : typeof data.balance === "number"
            ? data.balance
            : typeof data.remaining_balance === "number"
              ? data.remaining_balance
              : undefined;

      setLatestOrder(order);
      onOrderCompleted(order, nextBalance);
      onRefreshCatalog();
    } catch {
      setGenerateError("Network error while communicating with the key server.");
    } finally {
      setGenerating(false);
    }
  };

  const watermarkText = (user.username || "user").trim();

  return (
    <div className="relative grid grid-cols-1 lg:grid-cols-12 gap-6 items-start min-w-0 w-full">
      {/* Diagonal username watermark (~500 instances, non-blocking) */}
      <div
        aria-hidden="true"
        className="fixed inset-0 z-30 pointer-events-none select-none overflow-hidden flex items-center justify-center"
      >
        <div className="w-[180vw] h-[180vh] shrink-0 -rotate-24 grid grid-cols-10 sm:grid-cols-[repeat(20,minmax(0,1fr))] content-center justify-items-center gap-x-4 gap-y-6">
          {WATERMARK_ITEMS.map((i) => (
            <span
              key={i}
              className="font-mono text-[10px] sm:text-[11px] font-semibold tracking-wider text-fuchsia-100/[0.06] whitespace-nowrap"
            >
              {watermarkText}
            </span>
          ))}
        </div>
      </div>

      {/* Left: Key Generator Card */}
      <section className="lg:col-span-6 min-w-0 w-full bg-[#0E071B] border border-fuchsia-500/35 rounded-2xl p-4 sm:p-8 space-y-6">
        <div className="text-center space-y-1">
          <h2 className="font-display text-2xl font-bold text-fuchsia-300 tracking-tight">
            Key Generator
          </h2>
          <p className="text-xs text-slate-400">
            Select a product type, validity, and quantity to generate keys in USDT
          </p>
        </div>

        {!storefrontEnabled && user.role !== "admin" && (
          <div className="bg-amber-950/60 border border-amber-500/40 rounded-xl p-4 text-xs text-amber-200 text-center">
            Key generation is temporarily paused by the store administrator.
          </div>
        )}

        {loadingCatalog && products.length === 0 ? (
          <div className="space-y-4 animate-pulse py-4">
            <div className="h-12 bg-[#1A0E31] rounded-xl" />
            <div className="h-12 bg-[#1A0E31] rounded-xl" />
            <div className="h-12 bg-[#1A0E31] rounded-xl" />
            <div className="h-12 bg-fuchsia-600/30 rounded-xl" />
          </div>
        ) : catalogError && products.length === 0 ? (
          <div className="bg-red-950/50 border border-red-500/40 rounded-xl p-5 text-center space-y-3">
            <AlertTriangle className="w-5 h-5 text-red-400 mx-auto" />
            <p className="text-sm text-red-200">{catalogError}</p>
            <button
              type="button"
              onClick={onRefreshCatalog}
              className="px-4 py-2 text-xs font-semibold text-white bg-fuchsia-600 rounded-lg hover:bg-fuchsia-500 transition-colors cursor-pointer"
            >
              Retry Catalog Sync
            </button>
          </div>
        ) : (
          <form onSubmit={handleRequestConfirm} className="space-y-5">
            {/* PRODUCT TYPE */}
            <div className="space-y-2">
              <label
                htmlFor="product-type-select"
                className="inline-flex items-center gap-2 text-xs font-semibold tracking-wider text-fuchsia-200/90"
              >
                <Package className="w-3.5 h-3.5 text-fuchsia-400" />
                <span>PRODUCT TYPE:</span>
              </label>
              <div className="relative">
                <select
                  id="product-type-select"
                  value={activeProduct?.pid ?? ""}
                  onChange={(e) => handleProductChange(Number(e.target.value))}
                  className="w-full appearance-none bg-[#170B2B] border border-fuchsia-500/35 rounded-xl px-4 py-3.5 pr-10 text-sm font-semibold text-white focus:outline-none focus:border-fuchsia-400 cursor-pointer"
                >
                  {products.map((product) => (
                    <option key={product.pid} value={product.pid} className="bg-[#120822] text-white">
                      {product.name} ({product.system})
                      {product.is_maintenance
                        ? " — Maintenance"
                        : product.status === "out_of_stock"
                          ? " — Out of stock"
                          : ""}
                    </option>
                  ))}
                </select>
                <ChevronDown className="w-4 h-4 text-fuchsia-400 absolute right-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              </div>
            </div>

            {/* VALIDITY */}
            <div className="space-y-2">
              <label
                htmlFor="validity-select"
                className="inline-flex items-center gap-2 text-xs font-semibold tracking-wider text-fuchsia-200/90"
              >
                <Hourglass className="w-3.5 h-3.5 text-fuchsia-400" />
                <span>VALIDITY:</span>
              </label>
              <div className="relative">
                <select
                  id="validity-select"
                  value={activeDuration?.duration ?? ""}
                  onChange={(e) => {
                    setSelectedDurationName(e.target.value);
                    setGenerateError(null);
                  }}
                  disabled={!activeProduct || activeProduct.is_maintenance}
                  className="w-full appearance-none bg-[#170B2B] border border-fuchsia-500/35 rounded-xl px-4 py-3.5 pr-10 text-sm font-semibold text-white focus:outline-none focus:border-fuchsia-400 cursor-pointer disabled:opacity-50"
                >
                  {(activeProduct?.durations ?? []).map((tier) => (
                    <option
                      key={tier.duration}
                      value={tier.duration}
                      disabled={tier.maintenance || tier.stock <= 0}
                      className="bg-[#120822] text-white"
                    >
                      {tier.duration} — ${tier.price.toFixed(2)} USDT
                      {tier.maintenance
                        ? " · Maintenance"
                        : tier.stock <= 0
                          ? " · Out of stock"
                          : tier.stock < 999
                            ? ` (${tier.stock} keys)`
                            : ""}
                    </option>
                  ))}
                </select>
                <ChevronDown className="w-4 h-4 text-fuchsia-400 absolute right-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              </div>
            </div>

            {/* QUANTITY */}
            <div className="space-y-2">
              <label
                htmlFor="quantity-input"
                className="inline-flex items-center gap-2 text-xs font-semibold tracking-wider text-fuchsia-200/90"
              >
                <Layers className="w-3.5 h-3.5 text-fuchsia-400" />
                <span>QUANTITY:</span>
              </label>
              <div className="flex items-center gap-3">
                <button
                  type="button"
                  aria-label="Decrease quantity"
                  onClick={() => setQuantity((q) => Math.max(1, q - 1))}
                  className="w-12 h-12 rounded-xl bg-fuchsia-500 hover:bg-fuchsia-400 text-white flex items-center justify-center transition-colors shrink-0 cursor-pointer"
                >
                  <Minus className="w-4 h-4" />
                </button>
                <input
                  id="quantity-input"
                  type="number"
                  min={1}
                  max={maxAllowedQty}
                  value={quantity}
                  onChange={(e) =>
                    setQuantity(Math.max(1, Math.min(maxAllowedQty, Number(e.target.value) || 1)))
                  }
                  className="flex-1 min-w-0 h-12 text-center font-mono tabular-nums text-base font-semibold bg-[#170B2B] border border-fuchsia-500/35 rounded-xl text-white focus:outline-none focus:border-fuchsia-400"
                />
                <button
                  type="button"
                  aria-label="Increase quantity"
                  onClick={() => setQuantity((q) => Math.min(maxAllowedQty, q + 1))}
                  className="w-12 h-12 rounded-xl bg-fuchsia-500 hover:bg-fuchsia-400 text-white flex items-center justify-center transition-colors shrink-0 cursor-pointer"
                >
                  <Plus className="w-4 h-4" />
                </button>
              </div>
            </div>

            {/* Optional Device ID */}
            <div className="space-y-2">
              <label
                htmlFor="device-id-input"
                className="inline-flex items-center gap-2 text-xs font-semibold tracking-wider text-slate-300"
              >
                <Smartphone className="w-3.5 h-3.5 text-fuchsia-400" />
                <span>DEVICE ID (OPTIONAL):</span>
              </label>
              <input
                id="device-id-input"
                type="text"
                value={androidId}
                onChange={(e) => setAndroidId(e.target.value)}
                placeholder="Leave blank unless panel requires device binding"
                className="w-full bg-[#170B2B] border border-fuchsia-500/25 rounded-xl px-4 py-2.5 text-sm font-mono text-white placeholder:text-slate-500 focus:outline-none focus:border-fuchsia-400"
              />
            </div>

            {/* Summary Row */}
            {activeProduct && activeDuration && (
              <div className="flex items-center justify-between text-xs text-slate-300 pt-1 border-t border-fuchsia-500/20">
                <span
                  className={`tabular-nums ${
                    isSelectedOutOfStock || activeProduct.is_maintenance || activeDuration.maintenance
                      ? "text-red-300 font-semibold"
                      : ""
                  }`}
                >
                  {activeProduct.is_maintenance || activeDuration.maintenance
                    ? "Paused for maintenance"
                    : activeDuration.stock <= 0
                      ? "Out of stock"
                      : activeDuration.stock >= 999
                        ? "In stock"
                        : `${activeDuration.stock} keys left`}
                </span>
                <span className="font-mono tabular-nums font-semibold text-white">
                  Total: ${totalCost.toFixed(2)} USDT
                </span>
              </div>
            )}

            {(activeProduct?.is_maintenance || activeDuration?.maintenance) && (
              <div className="bg-amber-950/60 border border-amber-500/40 rounded-xl p-3 text-xs text-amber-200 flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-300" />
                <span>
                  {activeProduct?.name} is temporarily paused for maintenance. Purchases are disabled.
                </span>
              </div>
            )}

            {isSelectedOutOfStock && (
              <div className="bg-red-950/65 border border-red-500/50 rounded-xl p-3 text-xs text-red-200 flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-red-400" />
                <span>
                  <strong>Out of Stock:</strong> {activeProduct?.name} ({activeDuration?.duration})
                  is currently out of stock. Please pick another duration or product before purchasing.
                </span>
              </div>
            )}

            {isQuantityAboveStock && activeDuration && (
              <div className="bg-amber-950/60 border border-amber-500/40 rounded-xl p-3 text-xs text-amber-200">
                Only {activeDuration.stock} {activeDuration.stock === 1 ? "key is" : "keys are"} left
                in stock for this plan. Reduce quantity to proceed.
              </div>
            )}

            {insufficientBalance && (
              <div className="bg-amber-950/60 border border-amber-500/40 rounded-xl p-3 text-xs text-amber-200">
                Wallet balance (${user.balance.toFixed(2)} USDT) is below order total ($
                {totalCost.toFixed(2)} USDT). Contact your administrator for USDT top-up.
              </div>
            )}

            {generateError && (
              <div className="bg-red-950/60 border border-red-500/40 rounded-xl p-3 text-xs text-red-200">
                {generateError}
              </div>
            )}

            <button
              type="submit"
              disabled={
                generating ||
                (!storefrontEnabled && user.role !== "admin") ||
                !activeProduct ||
                !activeDuration ||
                activeProduct.is_maintenance ||
                activeDuration.maintenance ||
                isSelectedOutOfStock ||
                isQuantityAboveStock ||
                insufficientBalance
              }
              className="w-full py-3.5 px-5 rounded-xl bg-gradient-to-r from-fuchsia-600 to-pink-500 hover:from-fuchsia-500 hover:to-pink-400 text-white font-semibold tracking-wide text-sm inline-flex items-center justify-center gap-2 transition-opacity whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
            >
              <Zap className="w-4 h-4 fill-current" />
              <span>
                {generating
                  ? "GENERATING KEYS..."
                  : isSelectedOutOfStock
                    ? "OUT OF STOCK"
                    : "GENERATE KEYS"}
              </span>
            </button>
          </form>
        )}
      </section>

      {/* Right Column: Instant Key Delivery Output */}
      <aside className="lg:col-span-6 min-w-0 w-full bg-[#0E071B] border border-fuchsia-500/25 rounded-2xl p-4 sm:p-6 space-y-4">
        <div className="flex items-center justify-between gap-3">
          <div>
            <h3 className="text-base font-semibold text-white">Delivered License Keys</h3>
            <p className="text-xs text-slate-400 mt-0.5">
              Generated keys appear here immediately after purchase
            </p>
          </div>
          <KeyRound className="w-4 h-4 text-fuchsia-400 shrink-0" />
        </div>

        {!latestOrder ? (
          <div className="py-16 text-center border border-dashed border-fuchsia-500/20 rounded-xl px-4">
            <p className="text-sm text-slate-400">
              Choose a product type, validity, and quantity on the left, then click{" "}
              <span className="text-fuchsia-300 font-semibold">GENERATE KEYS</span>.
            </p>
          </div>
        ) : (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-300 border-b border-fuchsia-500/20 pb-3">
              <div>
                <span className="font-semibold text-white">{latestOrder.product_name}</span>
                <span className="mx-1.5 text-slate-500">·</span>
                <span>{latestOrder.duration}</span>
              </div>
              <span className="font-mono tabular-nums text-emerald-400">
                #{latestOrder.order_id} · ${latestOrder.total_price.toFixed(2)} USDT
              </span>
            </div>

            <div className="space-y-2">
              {(latestOrder.keys.length > 0 ? latestOrder.keys : [latestOrder.key]).map((k, idx) => (
                <div
                  key={`${k}-${idx}`}
                  className="bg-black/70 border border-emerald-500/35 rounded-xl px-4 py-3 flex items-center justify-between gap-3"
                >
                  <code className="font-mono text-xs sm:text-sm text-emerald-300 break-all select-all">
                    {k}
                  </code>
                  <button
                    type="button"
                    onClick={() => handleCopy(k, idx)}
                    className="px-3 py-1.5 text-xs font-medium bg-[#1B1033] hover:bg-[#27174A] text-white rounded-lg inline-flex items-center gap-1.5 shrink-0 cursor-pointer transition-colors"
                  >
                    {copiedIndex === idx ? (
                      <Check className="w-3.5 h-3.5 text-emerald-400" />
                    ) : (
                      <Copy className="w-3.5 h-3.5" />
                    )}
                    <span>{copiedIndex === idx ? "Copied" : "Copy"}</span>
                  </button>
                </div>
              ))}
            </div>

            {latestOrder.keys.length > 1 && (
              <button
                type="button"
                onClick={() => handleCopy(latestOrder.keys.join("\n"), "all")}
                className="w-full py-2.5 text-xs font-semibold text-white bg-[#1B1033] hover:bg-[#27174A] rounded-xl transition-colors cursor-pointer"
              >
                {copiedIndex === "all"
                  ? "All Keys Copied"
                  : `Copy All ${latestOrder.keys.length} Keys`}
              </button>
            )}
          </div>
        )}
      </aside>

      {showConfirmModal && activeProduct && activeDuration && (() => {
        const isHighValue = totalCost >= 5 || quantity >= 3;
        return (
          <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4">
            <div className="w-full max-w-sm bg-[#0E071B] border border-fuchsia-500/50 rounded-2xl p-6 space-y-5 relative">
              <button
                type="button"
                onClick={() => {
                  setHighValueConfirmed(false);
                  setShowConfirmModal(false);
                }}
                aria-label="Cancel purchase"
                className="absolute right-3 top-3 p-1 text-slate-400 hover:text-white cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
              <div className="text-center space-y-1">
                <h3 className="font-display text-lg font-bold text-white">Confirm Purchase</h3>
                <p className="text-xs text-slate-400">
                  Real balance will be deducted from your API account after confirming.
                </p>
              </div>
              <div className="bg-[#170B2B] border border-fuchsia-500/25 rounded-xl p-4 space-y-2 text-xs">
                <div className="flex justify-between gap-2">
                  <span className="text-slate-400">Product</span>
                  <span className="font-semibold text-white text-right">{activeProduct.name}</span>
                </div>
                <div className="flex justify-between gap-2">
                  <span className="text-slate-400">Validity</span>
                  <span className="text-white">{activeDuration.duration}</span>
                </div>
                <div className="flex justify-between gap-2">
                  <span className="text-slate-400">Quantity</span>
                  <span className="font-mono text-white">
                    {quantity} {quantity === 1 ? "key" : "keys"}
                  </span>
                </div>
                <div className="flex justify-between gap-2 border-t border-fuchsia-500/20 pt-2">
                  <span className="text-slate-300 font-semibold">Total</span>
                  <span className="font-mono font-bold text-emerald-400">
                    ${totalCost.toFixed(2)} USDT
                  </span>
                </div>
              </div>
              {isHighValue && (
                <label className="flex items-start gap-2.5 bg-red-950/55 border border-red-500/45 rounded-xl p-3 text-xs text-red-200 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={highValueConfirmed}
                    onChange={(e) => setHighValueConfirmed(e.target.checked)}
                    className="mt-0.5 accent-red-500 shrink-0"
                  />
                  <span>
                    High-value order: I confirm spending{" "}
                    <strong>${totalCost.toFixed(2)} USDT</strong> for{" "}
                    <strong>{quantity}</strong> {quantity === 1 ? "key" : "keys"}.
                  </span>
                </label>
              )}
              <div className="grid grid-cols-2 gap-2.5">
                <button
                  type="button"
                  onClick={() => {
                    setHighValueConfirmed(false);
                    setShowConfirmModal(false);
                  }}
                  className="py-2.5 text-xs font-semibold text-slate-200 bg-[#1B1033] hover:bg-[#27174A] rounded-xl cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={isHighValue && !highValueConfirmed}
                  onClick={() => void executeGenerateKeys()}
                  className="py-2.5 text-xs font-semibold text-white bg-gradient-to-r from-fuchsia-600 to-pink-500 hover:from-fuchsia-500 hover:to-pink-400 rounded-xl cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
                >
                  Confirm Purchase
                </button>
              </div>
            </div>
          </div>
        );
      })()}
    </div>
  );
}
