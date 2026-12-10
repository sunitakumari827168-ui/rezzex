import { useEffect, useState } from "react";
import type { Session } from "@supabase/supabase-js";
import {
  ArrowLeft,
  Eye,
  EyeOff,
  Lock,
  RefreshCw,
  Send,
  ShieldCheck,
  User,
} from "lucide-react";
import { ensureSupabaseClient, formatSupabaseAuthError } from "../lib/supabase";

interface SecurityValidationScreenProps {
  onAuthenticated: (session: Session, sessionExpiresAt?: number | null) => void;
  sessionNotice?: string | null;
}

type GateStage = "login" | "otp";

interface LoginStep1Response {
  status: string;
  code?: string;
  message?: string;
  otpRequired?: boolean;
  challengeToken?: string;
  maskedTarget?: string;
  expiresInSeconds?: number;
  sessionExpiresAt?: number;
  session?: {
    access_token: string;
    refresh_token: string;
  };
}

export function SecurityValidationScreen({
  onAuthenticated,
  sessionNotice,
}: SecurityValidationScreenProps) {
  const [stage, setStage] = useState<GateStage>("login");

  // Stage 1: Unified Supabase Sign In (No public Create Account option)
  const [identifier, setIdentifier] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [loginError, setLoginError] = useState<string | null>(null);

  // Stage 2: Telegram Bot OTP Verification
  const [challengeToken, setChallengeToken] = useState<string | null>(null);
  const [maskedTarget, setMaskedTarget] = useState<string>("");
  const [otpCode, setOtpCode] = useState("");
  const [otpNotice, setOtpNotice] = useState<string | null>(null);
  const [resendCooldownSec, setResendCooldownSec] = useState(0);
  const [resendingOtp, setResendingOtp] = useState(false);

  // Resend cooldown timer during OTP stage
  useEffect(() => {
    if (stage !== "otp" || resendCooldownSec <= 0) return;
    const timer = setTimeout(() => {
      setResendCooldownSec((prev) => Math.max(0, prev - 1));
    }, 1000);
    return () => clearTimeout(timer);
  }, [stage, resendCooldownSec]);

  const activateSupabaseSession = async (
    tokens: { access_token: string; refresh_token: string },
    sessionExpiresAt?: number | null,
  ) => {
    const client = await ensureSupabaseClient();
    if (!client) {
      setLoginError(
        "Supabase authentication is not configured. Add VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY to your environment variables.",
      );
      return;
    }

    const { data, error } = await client.auth.setSession({
      access_token: tokens.access_token,
      refresh_token: tokens.refresh_token,
    });

    if (error || !data.session) {
      setLoginError(formatSupabaseAuthError(error?.message, identifier));
      return;
    }

    onAuthenticated(data.session, sessionExpiresAt ?? null);
  };

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoginError(null);
    setOtpNotice(null);

    if (!identifier.trim() || !password) {
      setLoginError("Enter your username or email and password.");
      return;
    }

    setSubmitting(true);

    try {
      const res = await fetch("/api/auth/login-step1", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          identifier: identifier.trim(),
          password,
        }),
      });

      const data = (await res.json().catch(() => null)) as LoginStep1Response | null;
      if (!data) {
        setLoginError("Unable to reach authentication server. Please try again.");
        return;
      }

      if (res.ok && data.otpRequired && data.challengeToken) {
        setChallengeToken(data.challengeToken);
        setMaskedTarget(data.maskedTarget ?? "Telegram");
        setOtpCode("");
        setResendCooldownSec(30);
        setLoginError(null);
        setStage("otp");
        return;
      }

      if (!res.ok || data.status !== "success" || !data.session?.access_token || !data.session?.refresh_token) {
        setLoginError(data.message ?? formatSupabaseAuthError(undefined, identifier));
        return;
      }

      await activateSupabaseSession(data.session, data.sessionExpiresAt ?? null);
    } catch (err) {
      const msg = err instanceof Error ? err.message : undefined;
      setLoginError(formatSupabaseAuthError(msg, identifier));
    } finally {
      setSubmitting(false);
    }
  };

  const handleVerifyOtp = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoginError(null);
    setOtpNotice(null);

    const cleanedOtp = otpCode.replace(/\D/g, "");
    if (!challengeToken || cleanedOtp.length !== 6) {
      setLoginError("Enter the 6-digit OTP sent to your Telegram.");
      return;
    }

    setSubmitting(true);
    try {
      const res = await fetch("/api/auth/verify-telegram-otp", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ challengeToken, otp: cleanedOtp }),
      });

      const data = (await res.json().catch(() => null)) as LoginStep1Response | null;
      if (!res.ok || !data || data.status !== "success" || !data.session?.access_token || !data.session?.refresh_token) {
        setLoginError(data?.message ?? "Invalid or expired OTP code.");
        return;
      }

      await activateSupabaseSession(data.session, data.sessionExpiresAt ?? null);
    } catch {
      setLoginError("Network error while verifying Telegram OTP.");
    } finally {
      setSubmitting(false);
    }
  };

  const handleResendOtp = async () => {
    if (!challengeToken || resendCooldownSec > 0 || resendingOtp) return;
    setResendingOtp(true);
    setLoginError(null);
    setOtpNotice(null);

    try {
      const res = await fetch("/api/auth/resend-telegram-otp", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ challengeToken }),
      });

      const data = (await res.json().catch(() => null)) as LoginStep1Response | null;
      if (!res.ok || !data?.challengeToken) {
        setLoginError(data?.message ?? "Could not resend Telegram OTP.");
        return;
      }

      setChallengeToken(data.challengeToken);
      if (data.maskedTarget) setMaskedTarget(data.maskedTarget);
      setOtpCode("");
      setResendCooldownSec(30);
      setOtpNotice("A new 6-digit OTP has been sent to your Telegram.");
    } catch {
      setLoginError("Network error while resending Telegram OTP.");
    } finally {
      setResendingOtp(false);
    }
  };

  // Stage 2: Telegram Bot OTP Verification
  if (stage === "otp") {
    return (
      <div className="min-h-screen w-full overflow-x-hidden bg-[#06030C] text-white flex flex-col items-center justify-center px-4 py-10">
        <div className="w-full max-w-md space-y-6">
          <div className="text-center space-y-1.5">
            <h1 className="font-display font-bold tracking-tight text-xl sm:text-3xl text-white select-none break-words">
              REZZEXLICENCEDASHBOARD
            </h1>
            <p className="text-xs text-slate-400">Two-Step Verification · Telegram OTP</p>
          </div>

          <form
            onSubmit={handleVerifyOtp}
            className="bg-[#0E071B] border border-fuchsia-500/40 rounded-2xl p-6 sm:p-8 space-y-5"
          >
            <div className="space-y-1.5 text-center">
              <div className="mx-auto w-11 h-11 rounded-2xl bg-fuchsia-500/15 border border-fuchsia-500/40 flex items-center justify-center">
                <Send className="w-5 h-5 text-fuchsia-300" />
              </div>
              <h2 className="font-display text-xl font-bold text-fuchsia-300">Enter Telegram OTP</h2>
              <p className="text-xs text-slate-400">
                We sent a 6-digit verification code to Telegram Chat ID{" "}
                <span className="font-mono text-white">{maskedTarget}</span>.
              </p>
            </div>

            <div className="space-y-1.5">
              <label htmlFor="login-telegram-otp" className="block text-xs font-medium text-slate-300">
                6-Digit OTP Code
              </label>
              <div className="relative">
                <ShieldCheck className="w-4 h-4 text-slate-500 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  id="login-telegram-otp"
                  type="text"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  maxLength={6}
                  value={otpCode}
                  onChange={(e) => setOtpCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
                  placeholder="000000"
                  autoFocus
                  className="w-full pl-10 pr-4 py-3 text-base font-mono tracking-[0.35em] text-center bg-[#170B2B] border border-fuchsia-500/35 rounded-xl text-white placeholder:text-slate-600 focus:outline-none focus:border-fuchsia-400"
                />
              </div>
            </div>

            {otpNotice && (
              <div className="bg-emerald-950/60 border border-emerald-500/40 rounded-xl p-3 text-xs text-emerald-200">
                {otpNotice}
              </div>
            )}

            {loginError && (
              <div className="bg-red-950/60 border border-red-500/40 rounded-xl p-3 text-xs text-red-200">
                {loginError}
              </div>
            )}

            <button
              type="submit"
              disabled={submitting || otpCode.length !== 6}
              className="w-full py-3 text-sm font-semibold text-white bg-gradient-to-r from-fuchsia-600 to-pink-500 hover:from-fuchsia-500 hover:to-pink-400 rounded-xl transition-opacity cursor-pointer disabled:opacity-50"
            >
              {submitting ? "Verifying OTP..." : "Verify & Sign In"}
            </button>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-xs">
              <button
                type="button"
                onClick={() => {
                  setStage("login");
                  setChallengeToken(null);
                  setOtpCode("");
                  setLoginError(null);
                  setOtpNotice(null);
                }}
                className="inline-flex items-center gap-1.5 text-slate-400 hover:text-white cursor-pointer"
              >
                <ArrowLeft className="w-3.5 h-3.5" />
                <span>Back to Sign In</span>
              </button>

              <button
                type="button"
                onClick={handleResendOtp}
                disabled={resendCooldownSec > 0 || resendingOtp}
                className="inline-flex items-center gap-1.5 text-fuchsia-300 hover:text-fuchsia-200 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${resendingOtp ? "animate-spin" : ""}`} />
                <span>
                  {resendingOtp
                    ? "Sending..."
                    : resendCooldownSec > 0
                      ? `Resend in ${resendCooldownSec}s`
                      : "Resend OTP"}
                </span>
              </button>
            </div>
          </form>
        </div>
      </div>
    );
  }

  // Stage 1: Direct Supabase Sign In (NO Create Account option)
  return (
    <div className="min-h-screen w-full overflow-x-hidden bg-[#06030C] text-white flex flex-col items-center justify-center px-4 py-10">
      <div className="w-full max-w-md space-y-6">
        <div className="text-center space-y-1.5">
          <h1 className="font-display font-bold tracking-tight text-xl sm:text-3xl text-white select-none break-words">
            REZZEXLICENCEDASHBOARD
          </h1>
          <p className="text-xs text-slate-400">
            License Key Portal · USDT Billing
          </p>
        </div>

        <form
          onSubmit={handleLogin}
          className="bg-[#0E071B] border border-fuchsia-500/40 rounded-2xl p-6 sm:p-8 space-y-5"
        >
          {sessionNotice && (
            <div className="bg-amber-950/60 border border-amber-500/40 rounded-xl p-3 text-xs text-amber-200">
              {sessionNotice}
            </div>
          )}

          <div className="space-y-1 text-center">
            <h2 className="font-display text-xl font-bold text-fuchsia-300">Sign In</h2>
            <p className="text-xs text-slate-400">
              Sign in with your Supabase account email or assigned username.
            </p>
          </div>

          <div className="space-y-1.5">
            <label htmlFor="login-username" className="block text-xs font-medium text-slate-300">
              Email or Username
            </label>
            <div className="relative">
              <User className="w-4 h-4 text-slate-500 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                id="login-username"
                type="text"
                autoComplete="username"
                value={identifier}
                onChange={(e) => setIdentifier(e.target.value)}
                placeholder="Enter email or username"
                autoFocus
                className="w-full pl-10 pr-4 py-3 text-sm bg-[#170B2B] border border-fuchsia-500/35 rounded-xl text-white placeholder:text-slate-500 focus:outline-none focus:border-fuchsia-400"
              />
            </div>
          </div>

          <div className="space-y-1.5">
            <label htmlFor="login-password" className="block text-xs font-medium text-slate-300">
              Password
            </label>
            <div className="relative">
              <Lock className="w-4 h-4 text-slate-500 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                id="login-password"
                type={showPassword ? "text" : "password"}
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="Enter password"
                className="w-full pl-10 pr-10 py-3 text-sm bg-[#170B2B] border border-fuchsia-500/35 rounded-xl text-white placeholder:text-slate-500 focus:outline-none focus:border-fuchsia-400"
              />
              <button
                type="button"
                onClick={() => setShowPassword((p) => !p)}
                aria-label={showPassword ? "Hide password" : "Show password"}
                className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-white cursor-pointer"
              >
                {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
              </button>
            </div>
          </div>

          {loginError && (
            <div className="bg-red-950/60 border border-red-500/40 rounded-xl p-3 text-xs text-red-200">
              {loginError}
            </div>
          )}

          <button
            type="submit"
            disabled={submitting}
            className="w-full py-3 text-sm font-semibold text-white bg-gradient-to-r from-fuchsia-600 to-pink-500 hover:from-fuchsia-500 hover:to-pink-400 rounded-xl transition-opacity cursor-pointer disabled:opacity-50"
          >
            {submitting ? "Signing In..." : "Sign In"}
          </button>
        </form>
      </div>
    </div>
  );
}
