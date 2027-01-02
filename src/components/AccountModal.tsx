import { useEffect, useState } from "react";
import { CheckCircle2, Eye, EyeOff, KeyRound, Lock, ShieldCheck, X } from "lucide-react";
import { ensureSupabaseClient } from "../lib/supabase";
import type { AuthUser } from "../types/reseller";
import { TierBadge } from "./CustomerApiView";

interface AccountModalProps {
  open: boolean;
  user: AuthUser;
  recoveryNotice?: boolean;
  onClose: () => void;
}

export function AccountModal({ open, user, recoveryNotice = false, onClose }: AccountModalProps) {
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [showNew, setShowNew] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setNewPassword("");
      setConfirmPassword("");
      setShowNew(false);
      setError(null);
      setSuccess(null);
    }
  }, [open]);

  if (!open) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSuccess(null);

    if (newPassword.length < 6) {
      setError("New password must be at least 6 characters.");
      return;
    }
    if (newPassword !== confirmPassword) {
      setError("Passwords do not match.");
      return;
    }

    setSaving(true);
    try {
      const client = await ensureSupabaseClient();
      if (!client) {
        setError("Account service is not configured.");
        return;
      }
      const { error: updateError } = await client.auth.updateUser({
        password: newPassword,
      });
      if (updateError) {
        setError(updateError.message || "Could not update password.");
        return;
      }
      setNewPassword("");
      setConfirmPassword("");
      setSuccess("Password updated successfully.");
    } catch {
      setError("Network error while updating password.");
    } finally {
      setSaving(false);
    }
  };

  const totalDeposits = Number(user.totalDeposits ?? 0);
  const vipThreshold = user.vipThreshold ?? 12;
  const proThreshold = user.proThreshold ?? 20;

  return (
    <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4">
      <div className="w-full max-w-sm bg-[#0E071B] border border-fuchsia-500/45 rounded-2xl p-5 sm:p-6 space-y-5 relative shadow-2xl">
        <button
          type="button"
          onClick={onClose}
          aria-label="Close account settings"
          className="absolute right-3.5 top-3.5 p-1 text-slate-400 hover:text-white cursor-pointer"
        >
          <X className="w-4 h-4" />
        </button>

        <div className="flex items-center gap-3 pr-6">
          <div className="w-10 h-10 rounded-xl bg-fuchsia-500/15 border border-fuchsia-500/40 flex items-center justify-center shrink-0">
            <KeyRound className="w-5 h-5 text-fuchsia-300" />
          </div>
          <div className="min-w-0">
            <h2 className="font-display text-lg font-bold text-white leading-tight">
              Account & Password
            </h2>
            <p className="text-xs text-slate-400 truncate">
              {user.username} · {user.role === "admin" ? "Admin" : "Reseller"}
            </p>
          </div>
        </div>

        <div className="bg-[#140A26] border border-fuchsia-500/25 rounded-xl p-3 flex items-center justify-between gap-2 text-xs">
          <div className="space-y-0.5 min-w-0">
            <div className="text-slate-400">Total Deposits</div>
            <div className="font-mono font-semibold text-emerald-400">
              ${totalDeposits.toFixed(2)} USDT
              <span className="text-[10px] text-slate-500 font-normal ml-1.5">
                (VIP ${vipThreshold} · Pro ${proThreshold})
              </span>
            </div>
          </div>
          <TierBadge tier={user.tier} compact />
        </div>

        {recoveryNotice && (
          <div className="bg-amber-950/60 border border-amber-500/40 rounded-xl p-3 text-xs text-amber-200 flex items-start gap-2">
            <ShieldCheck className="w-4 h-4 shrink-0 mt-0.5 text-amber-300" />
            <span>Reset link verified. Please set a new password for your account below.</span>
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-3.5">
          <div className="space-y-1.5">
            <label className="block text-xs text-slate-300">New Password</label>
            <div className="relative">
              <Lock className="w-4 h-4 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type={showNew ? "text" : "password"}
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                placeholder="Min 6 characters"
                autoComplete="new-password"
                className="w-full pl-9 pr-10 py-2.5 text-sm bg-[#170B2B] border border-fuchsia-500/35 rounded-xl text-white focus:outline-none focus:border-fuchsia-400"
              />
              <button
                type="button"
                onClick={() => setShowNew((v) => !v)}
                aria-label={showNew ? "Hide password" : "Show password"}
                className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-white cursor-pointer"
              >
                {showNew ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
              </button>
            </div>
          </div>

          <div className="space-y-1.5">
            <label className="block text-xs text-slate-300">Confirm New Password</label>
            <div className="relative">
              <Lock className="w-4 h-4 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type={showNew ? "text" : "password"}
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                placeholder="Re-enter new password"
                autoComplete="new-password"
                className="w-full pl-9 pr-4 py-2.5 text-sm bg-[#170B2B] border border-fuchsia-500/35 rounded-xl text-white focus:outline-none focus:border-fuchsia-400"
              />
            </div>
          </div>

          {error && (
            <div className="bg-red-950/60 border border-red-500/40 rounded-xl p-2.5 text-xs text-red-200">
              {error}
            </div>
          )}

          {success && (
            <div className="bg-emerald-950/60 border border-emerald-500/40 rounded-xl p-2.5 text-xs text-emerald-200 flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-400" />
              <span>{success}</span>
            </div>
          )}

          <div className="flex items-center gap-2 pt-1">
            <button
              type="button"
              onClick={onClose}
              className="flex-1 py-2.5 text-xs font-semibold text-slate-200 bg-[#170B2B] hover:bg-[#221140] border border-fuchsia-500/30 rounded-xl cursor-pointer"
            >
              Close
            </button>
            <button
              type="submit"
              disabled={saving}
              className="flex-1 py-2.5 text-xs font-semibold text-white bg-gradient-to-r from-fuchsia-600 to-pink-500 hover:from-fuchsia-500 hover:to-pink-400 rounded-xl cursor-pointer disabled:opacity-50"
            >
              {saving ? "Updating..." : "Update Password"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
