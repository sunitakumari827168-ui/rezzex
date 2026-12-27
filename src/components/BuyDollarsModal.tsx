import { useCallback, useEffect, useState } from "react";
import {
  Check,
  CheckCircle2,
  Copy,
  ExternalLink,
  IndianRupee,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  Wallet,
  X,
} from "lucide-react";

interface TopupOrderView {
  orderId: string;
  amountInr: number;
  payableAmount: number;
  creditUsd: number;
  status: "pending" | "credited" | "failed";
  utr?: string | null;
  upiId?: string | null;
  qrUrl?: string | null;
  upiIntent?: string | null;
  checkoutUrl?: string | null;
  createdAt?: string;
}

interface BuyDollarsModalProps {
  open: boolean;
  authToken: string;
  currentBalance: number;
  onClose: () => void;
  onBalanceCredited: (nextBalance: number) => void;
  onUnauthorized: (reason?: string) => void;
}

const INR_PER_USD = 25; // ₹100 = $4.00 USDT
const PRESETS_INR = [100, 250, 500, 1000];

function isSafeHttpUrl(url?: string | null): boolean {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

function isSafeUpiUrl(url?: string | null): boolean {
  if (!url) return false;
  return /^upi:\/\/pay\?/i.test(url.trim());
}

export function BuyDollarsModal({
  open,
  authToken,
  currentBalance,
  onClose,
  onBalanceCredited,
  onUnauthorized,
}: BuyDollarsModalProps) {
  const [amountInput, setAmountInput] = useState("100");
  const [configured, setConfigured] = useState<boolean | null>(null);
  const [recentTopups, setRecentTopups] = useState<TopupOrderView[]>([]);
  const [activeOrder, setActiveOrder] = useState<TopupOrderView | null>(null);
  const [creating, setCreating] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const [copiedOrder, setCopiedOrder] = useState(false);

  const loadTopups = useCallback(async () => {
    if (!authToken) return;
    try {
      const res = await fetch("/api/wallet/topups", {
        headers: { Authorization: `Bearer ${authToken}` },
      });
      if (res.status === 401) {
        onUnauthorized();
        return;
      }
      const data = (await res.json().catch(() => null)) as {
        status?: string;
        configured?: boolean;
        topups?: TopupOrderView[];
      } | null;
      if (res.ok && data?.status === "success") {
        setConfigured(Boolean(data.configured));
        setRecentTopups(Array.isArray(data.topups) ? data.topups : []);
      }
    } catch {
      // Non-fatal
    }
  }, [authToken, onUnauthorized]);

  useEffect(() => {
    if (!open) return;
    setError(null);
    setStatusNotice(null);
    void loadTopups();
  }, [open, loadTopups]);

  const checkPaymentStatus = useCallback(
    async (orderId: string, silent = false) => {
      if (!orderId || !authToken) return;
      if (!silent) {
        setVerifying(true);
        setError(null);
      }
      try {
        const res = await fetch("/api/wallet/topup/verify", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${authToken}`,
          },
          body: JSON.stringify({ orderId }),
        });
        if (res.status === 401) {
          onUnauthorized();
          return;
        }
        const data = (await res.json().catch(() => null)) as {
          status?: string;
          paymentStatus?: "pending" | "credited" | "failed";
          balance?: number;
          creditedUsd?: number;
          utr?: string | null;
          message?: string;
        } | null;

        if (!res.ok || data?.status !== "success") {
          if (!silent) setError(data?.message ?? "Could not verify payment status right now.");
          return;
        }

        if (data.paymentStatus === "credited") {
          setActiveOrder((prev) =>
            prev && prev.orderId === orderId
              ? { ...prev, status: "credited", utr: data.utr ?? prev.utr }
              : prev,
          );
          if (typeof data.balance === "number") {
            onBalanceCredited(data.balance);
          }
          setStatusNotice(
            `Payment verified! $${Number(data.creditedUsd ?? 0).toFixed(2)} USDT added to your wallet.`,
          );
          void loadTopups();
        } else if (data.paymentStatus === "failed") {
          setActiveOrder((prev) =>
            prev && prev.orderId === orderId ? { ...prev, status: "failed" } : prev,
          );
          if (!silent) setError(data.message ?? "Payment failed or expired.");
          void loadTopups();
        } else if (!silent) {
          setStatusNotice(
            data.message ?? "Payment not received yet. Complete the UPI payment and try again.",
          );
        }
      } catch {
        if (!silent) setError("Network error while verifying payment.");
      } finally {
        if (!silent) setVerifying(false);
      }
    },
    [authToken, loadTopups, onBalanceCredited, onUnauthorized],
  );

  // Auto-poll payment verification every 5s while waiting for payment
  useEffect(() => {
    if (!open || !activeOrder || activeOrder.status !== "pending") return;
    const timer = window.setInterval(() => {
      void checkPaymentStatus(activeOrder.orderId, true);
    }, 5000);
    return () => window.clearInterval(timer);
  }, [open, activeOrder, checkPaymentStatus]);

  if (!open) return null;

  const parsedInr = Number(amountInput);
  const validInr = Number.isFinite(parsedInr) && parsedInr >= 25 && parsedInr <= 10000;
  const previewUsd = validInr ? Math.round((parsedInr / INR_PER_USD) * 100) / 100 : 0;

  const handleCreateOrder = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setStatusNotice(null);
    if (!validInr) {
      setError("Enter an amount between ₹25 and ₹10,000 (₹100 = $4.00 USDT).");
      return;
    }
    setCreating(true);
    try {
      const res = await fetch("/api/wallet/topup/create", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${authToken}`,
        },
        body: JSON.stringify({ amountInr: Math.round(parsedInr * 100) / 100 }),
      });
      if (res.status === 401) {
        onUnauthorized();
        return;
      }
      const data = (await res.json().catch(() => null)) as {
        status?: string;
        message?: string;
        order?: TopupOrderView;
      } | null;
      if (!res.ok || data?.status !== "success" || !data.order) {
        setError(data?.message ?? "Could not create payment order.");
        return;
      }
      setActiveOrder(data.order);
      void loadTopups();
    } catch {
      setError("Network error while creating payment order.");
    } finally {
      setCreating(false);
    }
  };

  const handleCopy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedOrder(true);
      window.setTimeout(() => setCopiedOrder(false), 1800);
    } catch {
      // Clipboard blocked
    }
  };

  const safeQrUrl = isSafeHttpUrl(activeOrder?.qrUrl) ? activeOrder?.qrUrl ?? null : null;
  const safeCheckoutUrl = isSafeHttpUrl(activeOrder?.checkoutUrl)
    ? activeOrder?.checkoutUrl ?? null
    : null;
  const safeUpiIntent = isSafeUpiUrl(activeOrder?.upiIntent) ? activeOrder?.upiIntent ?? null : null;

  return (
    <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4 overflow-y-auto">
      <div className="w-full max-w-md bg-[#0E071B] border border-fuchsia-500/45 rounded-2xl p-5 sm:p-6 space-y-4 relative my-auto">
        <button
          type="button"
          onClick={onClose}
          aria-label="Close"
          className="absolute right-3.5 top-3.5 p-1 text-slate-400 hover:text-white cursor-pointer"
        >
          <X className="w-4 h-4" />
        </button>

        <div className="space-y-1 pr-6">
          <div className="flex items-center gap-2">
            <Wallet className="w-5 h-5 text-emerald-400" />
            <h3 className="font-display text-lg font-bold text-white">Buy Dollars (USDT)</h3>
          </div>
          <p className="text-xs text-slate-400">
            Rate: <strong className="text-emerald-400">₹100 = $4.00 USDT</strong> (₹25 per $1) ·
            Instant Automated UPI Verification
          </p>
        </div>

        <div className="bg-[#140A26] border border-fuchsia-500/20 rounded-xl px-3.5 py-2.5 flex items-center justify-between text-xs">
          <span className="text-slate-400">Current Wallet Balance</span>
          <span className="font-mono font-bold text-emerald-400">
            ${currentBalance.toFixed(2)} USDT
          </span>
        </div>

        {activeOrder ? (
          activeOrder.status === "credited" ? (
            <div className="space-y-4 text-center py-2">
              <div className="mx-auto w-12 h-12 rounded-2xl bg-emerald-500/15 border border-emerald-500/40 flex items-center justify-center">
                <CheckCircle2 className="w-6 h-6 text-emerald-400" />
              </div>
              <div className="space-y-1">
                <h4 className="font-display text-lg font-bold text-white">
                  +${activeOrder.creditUsd.toFixed(2)} USDT Added
                </h4>
                <p className="text-xs text-slate-300">
                  Payment of ₹{activeOrder.payableAmount.toFixed(2)} verified successfully.
                </p>
                {activeOrder.utr && (
                  <p className="text-[11px] font-mono text-slate-400">UTR: {activeOrder.utr}</p>
                )}
              </div>
              <button
                type="button"
                onClick={() => {
                  setActiveOrder(null);
                  onClose();
                }}
                className="w-full py-2.5 text-xs font-semibold text-white bg-gradient-to-r from-fuchsia-600 to-pink-500 rounded-xl cursor-pointer"
              >
                Done
              </button>
            </div>
          ) : (
            <div className="space-y-3.5">
              <div className="text-center space-y-1">
                <p className="text-xs text-slate-300">
                  Pay exact amount{" "}
                  <strong className="font-mono text-emerald-400">
                    ₹{activeOrder.payableAmount.toFixed(2)}
                  </strong>{" "}
                  to get{" "}
                  <strong className="font-mono text-fuchsia-300">
                    ${activeOrder.creditUsd.toFixed(2)} USDT
                  </strong>
                </p>
                <div className="inline-flex items-center gap-1.5 text-[11px] font-mono text-slate-400">
                  <span>Order: {activeOrder.orderId}</span>
                  <button
                    type="button"
                    onClick={() => void handleCopy(activeOrder.orderId)}
                    className="text-fuchsia-300 cursor-pointer"
                  >
                    {copiedOrder ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                  </button>
                </div>
              </div>

              {safeQrUrl && (
                <div className="flex justify-center">
                  <div className="bg-white p-2 rounded-xl w-48 h-48 flex items-center justify-center">
                    <img
                      src={safeQrUrl}
                      alt="Payment QR"
                      className="w-full h-full object-contain"
                    />
                  </div>
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {safeUpiIntent && (
                  <a
                    href={safeUpiIntent}
                    className="inline-flex items-center justify-center gap-1.5 py-2.5 px-3 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-500 rounded-xl"
                  >
                    <Smartphone className="w-3.5 h-3.5" />
                    <span>Pay via UPI App</span>
                  </a>
                )}
                {safeCheckoutUrl && (
                  <a
                    href={safeCheckoutUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center justify-center gap-1.5 py-2.5 px-3 text-xs font-semibold text-white bg-[#1B1033] hover:bg-[#2A194F] border border-fuchsia-500/35 rounded-xl"
                  >
                    <ExternalLink className="w-3.5 h-3.5" />
                    <span>Open Checkout</span>
                  </a>
                )}
              </div>

              {statusNotice && (
                <div className="bg-amber-950/55 border border-amber-500/40 rounded-xl px-3 py-2 text-xs text-amber-200">
                  {statusNotice}
                </div>
              )}
              {error && (
                <div className="bg-red-950/60 border border-red-500/40 rounded-xl px-3 py-2 text-xs text-red-200">
                  {error}
                </div>
              )}

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={verifying}
                  onClick={() => void checkPaymentStatus(activeOrder.orderId, false)}
                  className="flex-1 inline-flex items-center justify-center gap-1.5 py-2.5 text-xs font-semibold text-white bg-gradient-to-r from-fuchsia-600 to-pink-500 rounded-xl cursor-pointer disabled:opacity-50"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${verifying ? "animate-spin" : ""}`} />
                  <span>{verifying ? "Checking..." : "Verify Payment"}</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setActiveOrder(null);
                    setStatusNotice(null);
                    setError(null);
                  }}
                  className="px-3.5 py-2.5 text-xs font-semibold text-slate-300 bg-[#1B1033] hover:bg-[#2A194F] rounded-xl cursor-pointer"
                >
                  New
                </button>
              </div>
              <p className="text-[11px] text-slate-400 text-center flex items-center justify-center gap-1">
                <ShieldCheck className="w-3.5 h-3.5 text-emerald-400" />
                <span>Auto-checking payment status every 5 seconds</span>
              </p>
            </div>
          )
        ) : (
          <form onSubmit={handleCreateOrder} className="space-y-4">
            {configured === false && (
              <div className="bg-amber-950/60 border border-amber-500/40 rounded-xl p-3 text-xs text-amber-200">
                Automated UPI top-up is temporarily unavailable. Please try again later.
              </div>
            )}

            <div className="space-y-2">
              <label className="text-xs text-slate-300 font-medium block">
                Quick Select Amount
              </label>
              <div className="grid grid-cols-4 gap-2">
                {PRESETS_INR.map((amt) => {
                  const selected = Number(amountInput) === amt;
                  return (
                    <button
                      key={amt}
                      type="button"
                      onClick={() => setAmountInput(String(amt))}
                      className={`py-2 px-1.5 rounded-xl border text-center cursor-pointer transition-colors ${
                        selected
                          ? "bg-fuchsia-600/25 border-fuchsia-400 text-white"
                          : "bg-[#170B2B] border-fuchsia-500/25 text-slate-300 hover:border-fuchsia-400/60"
                      }`}
                    >
                      <div className="text-xs font-mono font-bold">₹{amt}</div>
                      <div className="text-[10px] font-mono text-emerald-400">
                        ${(amt / INR_PER_USD).toFixed(0)}
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="space-y-1.5">
              <label className="text-xs text-slate-300 font-medium block">
                Custom Amount (INR)
              </label>
              <div className="relative">
                <IndianRupee className="w-4 h-4 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="number"
                  min="25"
                  max="10000"
                  step="1"
                  value={amountInput}
                  onChange={(e) => setAmountInput(e.target.value)}
                  placeholder="100"
                  className="w-full pl-9 pr-24 py-2.5 text-sm font-mono bg-[#170B2B] border border-fuchsia-500/35 rounded-xl text-white focus:outline-none focus:border-fuchsia-400"
                />
                <span className="absolute right-3 top-1/2 -translate-y-1/2 text-xs font-mono font-bold text-emerald-400">
                  = ${previewUsd.toFixed(2)}
                </span>
              </div>
              <p className="text-[11px] text-slate-400">
                Min ₹25 ($1.00) · Max ₹10,000 ($400.00)
              </p>
            </div>

            {error && (
              <div className="bg-red-950/60 border border-red-500/40 rounded-xl px-3 py-2 text-xs text-red-200">
                {error}
              </div>
            )}

            <button
              type="submit"
              disabled={creating || !validInr || configured === false}
              className="w-full py-2.5 text-xs font-semibold text-white bg-gradient-to-r from-fuchsia-600 to-pink-500 hover:from-fuchsia-500 hover:to-pink-400 rounded-xl cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
            >
              {creating
                ? "Creating Payment Order..."
                : `Pay ₹${validInr ? parsedInr.toFixed(0) : "—"} → Get $${previewUsd.toFixed(2)} USDT`}
            </button>

            {recentTopups.length > 0 && (
              <div className="pt-3 border-t border-fuchsia-500/20 space-y-2">
                <div className="text-[11px] font-semibold text-slate-400">Recent Top-Ups</div>
                <div className="max-h-32 overflow-y-auto space-y-1.5 pr-1">
                  {recentTopups.slice(0, 5).map((t) => (
                    <div
                      key={t.orderId}
                      className="flex items-center justify-between gap-2 bg-[#140A26] border border-fuchsia-500/15 rounded-lg px-2.5 py-1.5 text-[11px]"
                    >
                      <div className="min-w-0">
                        <span className="font-mono text-white">₹{t.payableAmount.toFixed(0)}</span>
                        <span className="text-slate-500 mx-1">→</span>
                        <span className="font-mono text-emerald-400">
                          ${t.creditUsd.toFixed(2)}
                        </span>
                      </div>
                      {t.status === "pending" ? (
                        <button
                          type="button"
                          onClick={() => setActiveOrder(t)}
                          className="text-amber-300 hover:text-amber-200 font-semibold cursor-pointer"
                        >
                          Resume / Check
                        </button>
                      ) : (
                        <span
                          className={
                            t.status === "credited" ? "text-emerald-400 font-semibold" : "text-red-400"
                          }
                        >
                          {t.status === "credited" ? "Paid" : "Failed"}
                        </span>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </form>
        )}
      </div>
    </div>
  );
}
