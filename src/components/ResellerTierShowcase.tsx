import { Award, Check, CheckCircle2, Crown, KeyRound, Lock, Plus, Star } from "lucide-react";
import type { AuthUser, ResellerTier } from "../types/reseller";

interface ResellerTierShowcaseProps {
  user: AuthUser;
  onOpenDeposit: () => void;
  onOpenApi: () => void;
}

function getWidthClass(pct: number): string {
  if (pct >= 100) return "w-full";
  if (pct >= 90) return "w-[90%]";
  if (pct >= 80) return "w-4/5";
  if (pct >= 70) return "w-[70%]";
  if (pct >= 60) return "w-3/5";
  if (pct >= 50) return "w-1/2";
  if (pct >= 40) return "w-2/5";
  if (pct >= 30) return "w-[30%]";
  if (pct >= 20) return "w-1/5";
  if (pct >= 10) return "w-[10%]";
  if (pct > 0) return "w-[5%]";
  return "w-0";
}

export function ResellerTierShowcase({
  user,
  onOpenDeposit,
  onOpenApi,
}: ResellerTierShowcaseProps) {
  const tier: ResellerTier = user.tier ?? "standard";
  const vipAt = user.vipThreshold ?? 12;
  const proAt = user.proThreshold ?? 20;
  const deposits = Math.max(0, Number(user.totalDeposits ?? 0));

  const vipUnlocked = tier === "vip" || tier === "pro" || deposits >= vipAt;
  const proUnlocked = tier === "pro" || deposits >= proAt;

  const vipLeft = Math.max(0, vipAt - deposits);
  const proLeft = Math.max(0, proAt - deposits);

  const vipPct = vipUnlocked ? 100 : Math.min(100, Math.round((deposits / vipAt) * 100));
  const proPct = proUnlocked ? 100 : Math.min(100, Math.round((deposits / proAt) * 100));

  const heroBorder =
    tier === "pro"
      ? "border-amber-400/55 bg-gradient-to-br from-[#1C1206] via-[#0E071B] to-[#1A0826]"
      : tier === "vip"
        ? "border-fuchsia-400/55 bg-gradient-to-br from-[#230933] via-[#0E071B] to-[#160624]"
        : "border-fuchsia-500/35 bg-[#0E071B]";

  const currentRankLabel =
    tier === "pro" ? "PRO RESELLER" : tier === "vip" ? "VIP RESELLER" : "STANDARD MEMBER";

  const currentRankTextColor =
    tier === "pro" ? "text-amber-300" : tier === "vip" ? "text-fuchsia-300" : "text-white";

  return (
    <section
      aria-label="Reseller Tiers and Deposit Progress"
      className="grid grid-cols-1 lg:grid-cols-12 gap-3.5 w-full"
    >
      {/* Current Rank & Big Total Deposit Summary */}
      <div
        className={`lg:col-span-5 rounded-2xl border p-4 sm:p-5 flex flex-col justify-between gap-4 shadow-lg ${heroBorder}`}
      >
        <div className="flex items-start justify-between gap-3">
          <div className="space-y-1 min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className={`font-display text-lg sm:text-xl font-bold tracking-tight ${currentRankTextColor}`}>
                {currentRankLabel}
              </span>
              {user.tierSource === "manual" && (
                <span className="text-[10px] font-mono px-1.5 py-0.5 rounded-full bg-emerald-950/70 border border-emerald-500/40 text-emerald-300 whitespace-nowrap">
                  Admin Assigned
                </span>
              )}
            </div>
            <p className="text-xs text-slate-400">
              {tier === "pro"
                ? "Top reseller rank active on your account"
                : tier === "vip"
                  ? `$${proLeft.toFixed(2)} more deposit to unlock PRO`
                  : `$${vipLeft.toFixed(2)} more deposit to unlock VIP`}
            </p>
          </div>
          <div
            className={`w-11 h-11 rounded-xl flex items-center justify-center shrink-0 border ${
              tier === "pro"
                ? "bg-amber-500/20 border-amber-400/50 text-amber-300"
                : tier === "vip"
                  ? "bg-fuchsia-500/20 border-fuchsia-400/50 text-fuchsia-300"
                  : "bg-[#170B2B] border-fuchsia-500/30 text-slate-300"
            }`}
          >
            {tier === "pro" ? (
              <Crown className="w-5 h-5" />
            ) : tier === "vip" ? (
              <Star className="w-5 h-5" />
            ) : (
              <Award className="w-5 h-5" />
            )}
          </div>
        </div>

        <div className="space-y-1">
          <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
            Your Total Deposits
          </div>
          <div className="flex items-baseline gap-2">
            <span className="font-mono tabular-nums text-3xl sm:text-4xl font-bold text-emerald-400 leading-none">
              ${deposits.toFixed(2)}
            </span>
            <span className="font-mono text-xs font-semibold text-emerald-300/80">USDT</span>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 pt-1">
          <button
            type="button"
            onClick={onOpenDeposit}
            className="flex-1 min-w-[130px] inline-flex items-center justify-center gap-1.5 px-4 py-2.5 text-xs font-bold text-white bg-gradient-to-r from-emerald-600 to-green-500 hover:from-emerald-500 hover:to-green-400 rounded-xl cursor-pointer transition-colors"
          >
            <Plus className="w-4 h-4 shrink-0" />
            <span>Deposit Now</span>
          </button>
          <button
            type="button"
            onClick={onOpenApi}
            className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2.5 text-xs font-semibold text-fuchsia-200 bg-[#170B2B] hover:bg-[#221140] border border-fuchsia-500/35 rounded-xl cursor-pointer transition-colors whitespace-nowrap"
          >
            <KeyRound className="w-3.5 h-3.5 shrink-0" />
            <span>My API & URL</span>
          </button>
        </div>
      </div>

      {/* Distinct VIP & PRO Milestone Cards */}
      <div className="lg:col-span-7 grid grid-cols-1 sm:grid-cols-2 gap-3.5">
        {/* VIP Reseller Card */}
        <div
          className={`rounded-2xl border p-4 sm:p-5 flex flex-col justify-between gap-3.5 transition-colors ${
            vipUnlocked
              ? "border-fuchsia-400/70 bg-gradient-to-b from-[#2A0B3F] to-[#120620]"
              : "border-fuchsia-500/30 bg-[#0E071B]"
          }`}
        >
          <div className="flex items-start justify-between gap-2">
            <div className="flex items-center gap-2.5">
              <div className="w-10 h-10 rounded-xl bg-gradient-to-br from-fuchsia-500 to-pink-600 flex items-center justify-center shrink-0 shadow-sm">
                <Star className="w-5 h-5 text-white" />
              </div>
              <div>
                <h3 className="font-display text-base font-bold text-fuchsia-200 leading-tight">
                  VIP Reseller
                </h3>
                <p className="text-[11px] text-slate-400">Level 1 Partner</p>
              </div>
            </div>
            <span
              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold border whitespace-nowrap ${
                vipUnlocked
                  ? "bg-emerald-950/70 border-emerald-400/50 text-emerald-300"
                  : "bg-[#170B2B] border-fuchsia-500/25 text-slate-400"
              }`}
            >
              {vipUnlocked ? (
                <>
                  <CheckCircle2 className="w-3 h-3" />
                  <span>UNLOCKED</span>
                </>
              ) : (
                <>
                  <Lock className="w-3 h-3" />
                  <span>LOCKED</span>
                </>
              )}
            </span>
          </div>

          <div className="bg-black/35 border border-fuchsia-500/25 rounded-xl px-3.5 py-2.5">
            <div className="text-[10px] font-semibold uppercase tracking-wider text-fuchsia-300/80">
              Deposit Required
            </div>
            <div className="mt-0.5 flex items-baseline gap-1.5">
              <span className="font-mono tabular-nums text-2xl sm:text-3xl font-bold text-white">
                ${vipAt.toFixed(0)}
              </span>
              <span className="font-mono text-xs text-fuchsia-200">Total Deposits</span>
            </div>
          </div>

          <ul className="space-y-1.5 text-xs text-slate-200">
            <li className="flex items-center gap-2">
              <Check className="w-3.5 h-3.5 text-fuchsia-400 shrink-0" />
              <span>Lowest price in the market</span>
            </li>
            <li className="flex items-center gap-2">
              <Check className="w-3.5 h-3.5 text-fuchsia-400 shrink-0" />
              <span>Website &amp; Bot API access</span>
            </li>
            <li className="flex items-center gap-2">
              <Check className="w-3.5 h-3.5 text-fuchsia-400 shrink-0" />
              <span>Priority restock updates &amp; support</span>
            </li>
            <li className="flex items-center gap-2">
              <Check className="w-3.5 h-3.5 text-fuchsia-400 shrink-0" />
              <span>Verified VIP Reseller badge</span>
            </li>
          </ul>

          <div className="space-y-1.5">
            <div className="h-2.5 w-full bg-[#170B2B] border border-fuchsia-500/20 rounded-full overflow-hidden">
              <div
                className={`h-full rounded-full bg-gradient-to-r from-fuchsia-500 to-pink-400 transition-all duration-500 ${getWidthClass(vipPct)}`}
              />
            </div>
            <div className="flex items-center justify-between text-xs font-mono">
              <span className="text-fuchsia-200 font-semibold">{vipPct}%</span>
              <span className={vipUnlocked ? "text-emerald-400 font-semibold" : "text-slate-300"}>
                {vipUnlocked ? "VIP Active" : `$${vipLeft.toFixed(2)} left`}
              </span>
            </div>
          </div>
        </div>

        {/* Pro Reseller Card */}
        <div
          className={`rounded-2xl border p-4 sm:p-5 flex flex-col justify-between gap-3.5 transition-colors ${
            proUnlocked
              ? "border-amber-400/75 bg-gradient-to-b from-[#2B1B06] to-[#140A1E]"
              : "border-amber-500/35 bg-[#0E071B]"
          }`}
        >
          <div className="flex items-start justify-between gap-2">
            <div className="flex items-center gap-2.5">
              <div className="w-10 h-10 rounded-xl bg-gradient-to-br from-amber-400 to-orange-500 flex items-center justify-center shrink-0 shadow-sm">
                <Crown className="w-5 h-5 text-black" />
              </div>
              <div>
                <h3 className="font-display text-base font-bold text-amber-200 leading-tight">
                  Pro Reseller
                </h3>
                <p className="text-[11px] text-slate-400">Elite Partner</p>
              </div>
            </div>
            <span
              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold border whitespace-nowrap ${
                proUnlocked
                  ? "bg-amber-950/75 border-amber-400/60 text-amber-200"
                  : "bg-[#170B2B] border-amber-500/25 text-slate-400"
              }`}
            >
              {proUnlocked ? (
                <>
                  <CheckCircle2 className="w-3 h-3" />
                  <span>UNLOCKED</span>
                </>
              ) : (
                <>
                  <Lock className="w-3 h-3" />
                  <span>LOCKED</span>
                </>
              )}
            </span>
          </div>

          <div className="bg-black/35 border border-amber-500/25 rounded-xl px-3.5 py-2.5">
            <div className="text-[10px] font-semibold uppercase tracking-wider text-amber-300/80">
              Deposit Required
            </div>
            <div className="mt-0.5 flex items-baseline gap-1.5">
              <span className="font-mono tabular-nums text-2xl sm:text-3xl font-bold text-white">
                ${proAt.toFixed(0)}
              </span>
              <span className="font-mono text-xs text-amber-200">Total Deposits</span>
            </div>
          </div>

          <ul className="space-y-1.5 text-xs text-slate-200">
            <li className="flex items-center gap-2">
              <Check className="w-3.5 h-3.5 text-amber-400 shrink-0" />
              <span>Keys at our price</span>
            </li>
            <li className="flex items-center gap-2">
              <Check className="w-3.5 h-3.5 text-amber-400 shrink-0" />
              <span>Special discounts on selected panels</span>
            </li>
            <li className="flex items-center gap-2">
              <Check className="w-3.5 h-3.5 text-amber-400 shrink-0" />
              <span>Priority API &amp; bulk order support</span>
            </li>
            <li className="flex items-center gap-2">
              <Check className="w-3.5 h-3.5 text-amber-400 shrink-0" />
              <span>Dedicated Pro Reseller crown badge</span>
            </li>
          </ul>

          <div className="space-y-1.5">
            <div className="h-2.5 w-full bg-[#170B2B] border border-amber-500/20 rounded-full overflow-hidden">
              <div
                className={`h-full rounded-full bg-gradient-to-r from-amber-400 to-fuchsia-500 transition-all duration-500 ${getWidthClass(proPct)}`}
              />
            </div>
            <div className="flex items-center justify-between text-xs font-mono">
              <span className="text-amber-200 font-semibold">{proPct}%</span>
              <span className={proUnlocked ? "text-amber-300 font-semibold" : "text-slate-300"}>
                {proUnlocked ? "PRO Active" : `$${proLeft.toFixed(2)} left`}
              </span>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
