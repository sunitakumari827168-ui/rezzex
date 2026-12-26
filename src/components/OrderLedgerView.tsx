import { useState } from "react";
import { Check, Copy, Eye, EyeOff, KeyRound } from "lucide-react";
import type { DeliveredOrder } from "../types/reseller";

interface OrderLedgerViewProps {
  orders: DeliveredOrder[];
  onBrowseGenerator: () => void;
}

export function OrderLedgerView({ orders, onBrowseGenerator }: OrderLedgerViewProps) {
  const [revealedIds, setRevealedIds] = useState<Record<string, boolean>>({});
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const toggleReveal = (id: string) => {
    setRevealedIds((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const handleCopy = async (id: string, keyText: string) => {
    try {
      await navigator.clipboard.writeText(keyText);
      setCopiedId(id);
      setTimeout(() => setCopiedId(null), 1600);
    } catch {
      // Clipboard blocked
    }
  };

  const maskKey = (raw: string) => {
    if (raw.length <= 8) return "••••••••";
    return `${raw.slice(0, 4)}••••••${raw.slice(-4)}`;
  };

  return (
    <div className="space-y-4 min-w-0 w-full">
      <div className="flex items-center justify-between gap-4">
        <div className="min-w-0">
          <h2 className="text-lg font-semibold text-white">My Generated Keys</h2>
          <p className="text-sm text-slate-400 mt-0.5">
            License keys issued to your account · Saved for 45 days
          </p>
        </div>
        <span className="text-xs font-mono tabular-nums text-slate-400 whitespace-nowrap shrink-0">
          {orders.length} {orders.length === 1 ? "order" : "orders"}
        </span>
      </div>

      {orders.length === 0 ? (
        <div className="bg-[#0E071B] border border-fuchsia-500/25 rounded-2xl p-8 sm:p-12 text-center space-y-3">
          <div className="inline-flex items-center justify-center w-10 h-10 rounded-xl bg-fuchsia-500/15 text-fuchsia-400">
            <KeyRound className="w-5 h-5" />
          </div>
          <h3 className="text-base font-semibold text-white">No Keys Generated Yet</h3>
          <p className="text-sm text-slate-400 max-w-md mx-auto">
            Select a product type, validity, and quantity in the Key Generator to issue instant license keys.
          </p>
          <button
            type="button"
            onClick={onBrowseGenerator}
            className="px-4 py-2 text-xs font-semibold text-white bg-fuchsia-600 rounded-xl hover:bg-fuchsia-500 transition-colors cursor-pointer"
          >
            Open Key Generator
          </button>
        </div>
      ) : (
        <div className="bg-[#0E071B] border border-fuchsia-500/25 rounded-2xl overflow-hidden w-full min-w-0">
          <div className="overflow-x-auto w-full">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-fuchsia-500/20 bg-[#140A26] text-xs font-semibold text-slate-300">
                  <th className="py-3 px-4">Order ID</th>
                  <th className="py-3 px-4">Date</th>
                  <th className="py-3 px-4">Product</th>
                  <th className="py-3 px-4">Validity</th>
                  <th className="py-3 px-4 text-right">Qty</th>
                  <th className="py-3 px-4">License Key</th>
                  <th className="py-3 px-4 text-right">Total</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-fuchsia-500/15 text-sm">
                {orders.map((order) => {
                  const isRevealed = Boolean(revealedIds[order.id]);
                  const displayValue =
                    order.keys.length > 1 ? order.keys.join(", ") : order.key;

                  return (
                    <tr key={order.id} className="hover:bg-[#160B2A] transition-colors">
                      <td className="py-3 px-4 font-mono text-xs tabular-nums text-slate-300 whitespace-nowrap">
                        #{order.order_id}
                      </td>
                      <td className="py-3 px-4 text-xs text-slate-400 whitespace-nowrap">
                        {new Date(order.created_at).toLocaleDateString(undefined, {
                          day: "2-digit",
                          month: "short",
                          year: "numeric",
                        })}
                      </td>
                      <td className="py-3 px-4">
                        <div className="font-medium text-white">{order.product_name}</div>
                        <div className="text-xs text-slate-400 font-mono tabular-nums">
                          PID {order.product_id}
                          {order.android_id ? ` · ${order.android_id}` : ""}
                        </div>
                      </td>
                      <td className="py-3 px-4 text-slate-300 whitespace-nowrap">{order.duration}</td>
                      <td className="py-3 px-4 text-right font-mono text-xs tabular-nums text-slate-300 whitespace-nowrap">
                        {order.quantity}
                      </td>
                      <td className="py-3 px-4">
                        <div className="flex items-center gap-2">
                          <code className="font-mono text-xs text-emerald-300 bg-black/60 border border-emerald-500/25 px-2.5 py-1 rounded-lg">
                            {isRevealed ? displayValue : maskKey(order.key)}
                          </code>
                          <button
                            type="button"
                            onClick={() => toggleReveal(order.id)}
                            aria-label={isRevealed ? "Hide license key" : "Reveal license key"}
                            className="p-1.5 text-slate-400 hover:text-white rounded cursor-pointer"
                          >
                            {isRevealed ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                          </button>
                          <button
                            type="button"
                            onClick={() => handleCopy(order.id, displayValue)}
                            aria-label="Copy license key"
                            className="p-1.5 text-slate-400 hover:text-fuchsia-300 rounded cursor-pointer"
                          >
                            {copiedId === order.id ? (
                              <Check className="w-3.5 h-3.5 text-emerald-400" />
                            ) : (
                              <Copy className="w-3.5 h-3.5" />
                            )}
                          </button>
                        </div>
                      </td>
                      <td className="py-3 px-4 text-right font-mono text-xs tabular-nums text-white whitespace-nowrap">
                        ${order.total_price.toFixed(2)} USDT
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
