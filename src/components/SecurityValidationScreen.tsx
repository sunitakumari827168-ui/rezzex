import { useEffect, useState } from "react";
import type { Session } from "@supabase/supabase-js";
import {
  Check,
  CheckCircle2,
  Clock,
  Copy,
  Eye,
  EyeOff,
  Lock,
  Mail,
  ReceiptText,
  ShieldCheck,
  User,
  UserPlus,
  X,
} from "lucide-react";
import { ensureSupabaseClient, formatSupabaseAuthError } from "../lib/supabase";

interface SecurityValidationScreenProps {
  onAuthenticated: (session: Session, sessionExpiresAt?: number | null) => void;
  sessionNotice?: string | null;
}

interface LoginResponse {
  status: string;
  message?: string;
  otpRequired?: boolean;
  challengeId?: string;
  channel?: string;
  maskedTarget?: string;
  sessionExpiresAt?: number;
  email?: string;
  session?: { access_token: string; refresh_token: string };
}

export function SecurityValidationScreen({
  onAuthenticated,
  sessionNotice,
}: SecurityValidationScreenProps) {
  const [stage, setStage] = useState<"login" | "otp" | "register" | "forgot">("login");
  const [identifier, setIdentifier] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [otpChallengeId, setOtpChallengeId] = useState("");
  const [otpCode, setOtpCode] = useState("");
  const [otpHint, setOtpHint] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [loginError, setLoginError] = useState<string | null>(null);
  const [loginSuccess, setLoginSuccess] = useState<string | null>(null);
  const [forgotEmail, setForgotEmail] = useState("");
  const [forgotError, setForgotError] = useState<string | null>(null);
  const [forgotSuccess, setForgotSuccess] = useState<string | null>(null);

  const [regUsername, setRegUsername] = useState("");
  const [regEmail, setRegEmail] = useState("");
  const [regPassword, setRegPassword] = useState("");
  const [regConfirmPassword, setRegConfirmPassword] = useState("");
  const [regUtr, setRegUtr] = useState("");
  const [regError, setRegError] = useState<string | null>(null);
  const [showPaymentPopup, setShowPaymentPopup] = useState(false);
  const [submittedNotice, setSubmittedNotice] = useState<string | null>(null);
  const [popupError, setPopupError] = useState<string | null>(null);
  const [copiedUpi, setCopiedUpi] = useState(false);
  const [regInfo, setRegInfo] = useState({
    feeInr: 250,
    bonusUsdt: 10,
    upiId: "",
    upiName: "REZZEX",
    serviceKeyConfigured: true,
  });

  useEffect(() => {
    if (stage !== "register") return;
    let active = true;
    fetch("/api/auth/registration-info")
      .then((r) => r.json())
      .then((data) => {
        if (!active || data?.status !== "success") return;
        setRegInfo({
          feeInr: Number(data.feeInr) > 0 ? Number(data.feeInr) : 250,
          bonusUsdt: Number(data.bonusUsdt) >= 0 ? Number(data.bonusUsdt) : 10,
          upiId: typeof data.upiId === "string" ? data.upiId : "",
          upiName: typeof data.upiName === "string" && data.upiName ? data.upiName : "REZZEX",
          serviceKeyConfigured: Boolean(data.serviceKeyConfigured),
        });
      })
      .catch(() => null);
    return () => {
      active = false;
    };
  }, [stage]);

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoginError(null);
    setLoginSuccess(null);
    if (!identifier.trim() || !password) {
      setLoginError("Enter your username or email and password.");
      return;
    }
    setSubmitting(true);
    try {
      const res = await fetch("/api/auth/login-step1", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ identifier: identifier.trim(), password }),
      });
      const data = (await res.json().catch(() => null)) as LoginResponse | null;
      if (!res.ok || !data || data.status !== "success") {
        setLoginError(data?.message ?? formatSupabaseAuthError(undefined, identifier));
        return;
      }
      if (data.otpRequired && data.challengeId) {
        setOtpChallengeId(data.challengeId);
        setOtpCode("");
        setOtpHint(
          data.message ?? `Enter the 6-digit OTP sent to ${data.maskedTarget ?? "your registered device"}.`,
        );
        setStage("otp");
        return;
      }
      if (!data.session) {
        setLoginError(data.message ?? formatSupabaseAuthError(undefined, identifier));
        return;
      }
      const client = await ensureSupabaseClient();
      if (!client) {
        setLoginError("Supabase is not configured. Add VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY.");
        return;
      }
      const { data: sessData, error } = await client.auth.setSession(data.session);
      if (error || !sessData.session) {
        setLoginError(formatSupabaseAuthError(error?.message, identifier));
        return;
      }
      onAuthenticated(sessData.session, data.sessionExpiresAt ?? null);
    } catch {
      setLoginError("Network error while signing in.");
    } finally {
      setSubmitting(false);
    }
  };

  const handleVerifyOtp = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoginError(null);
    const cleaned = otpCode.replace(/\D/g, "");
    if (cleaned.length !== 6) {
      setLoginError("Enter the 6-digit OTP code.");
      return;
    }
    setSubmitting(true);
    try {
      const res = await fetch("/api/auth/login-step2", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ challengeId: otpChallengeId, otp: cleaned }),
      });
      const data = (await res.json().catch(() => null)) as LoginResponse | null;
      if (!res.ok || !data || data.status !== "success" || !data.session) {
        setLoginError(data?.message ?? "Invalid or expired OTP.");
        return;
      }
      const client = await ensureSupabaseClient();
      if (!client) {
        setLoginError("Supabase is not configured.");
        return;
      }
      const { data: sessData, error } = await client.auth.setSession(data.session);
      if (error || !sessData.session) {
        setLoginError(formatSupabaseAuthError(error?.message, identifier));
        return;
      }
      onAuthenticated(sessData.session, data.sessionExpiresAt ?? null);
    } catch {
      setLoginError("Network error while verifying OTP.");
    } finally {
      setSubmitting(false);
    }
  };

  const handleOpenPaymentPopup = (e: React.FormEvent) => {
    e.preventDefault();
    setRegError(null);
    setPopupError(null);
    const trimmedUser = regUsername.trim();
    const trimmedEmail = regEmail.trim().toLowerCase();
    if (!/^[a-zA-Z0-9._-]{3,24}$/.test(trimmedUser) || /^\.|\.$|\.\./.test(trimmedUser)) {
      setRegError(
        "Username must be 3–24 characters using letters, numbers, dots, hyphens, or underscores (no leading, trailing, or double dots).",
      );
      return;
    }
    if (trimmedEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(trimmedEmail)) {
      setRegError("Enter a valid email address (or leave the email field empty).");
      return;
    }
    if (regPassword.length < 6) {
      setRegError("Password must be at least 6 characters.");
      return;
    }
    if (regPassword !== regConfirmPassword) {
      setRegError("Passwords do not match.");
      return;
    }
    setShowPaymentPopup(true);
  };

  const handleSubmitRequest = async (e: React.FormEvent) => {
    e.preventDefault();
    setPopupError(null);
    const cleanedUtr = regUtr.trim().toUpperCase().replace(/\s+/g, "");
    if (!/^[A-Z0-9-]{6,40}$/.test(cleanedUtr)) {
      setPopupError(`Enter a valid UTR / Transaction ID after paying ₹${regInfo.feeInr}.`);
      return;
    }
    setSubmitting(true);
    try {
      const res = await fetch("/api/auth/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          username: regUsername.trim(),
          email: regEmail.trim().toLowerCase() || undefined,
          password: regPassword,
          utr: cleanedUtr,
        }),
      });
      const data = (await res.json().catch(() => null)) as LoginResponse | null;
      if (!res.ok || data?.status !== "success") {
        setPopupError(data?.message ?? "Could not submit request.");
        return;
      }
      setIdentifier(data.email ?? regUsername.trim());
      setRegPassword("");
      setRegConfirmPassword("");
      setRegUtr("");
      setSubmittedNotice(
        data.message ??
          `Request submitted! Payments are checked manually between 3:00 PM and 10:00 PM. Once verified, your account will be active with $${regInfo.bonusUsdt.toFixed(2)} USDT balance.`,
      );
    } catch {
      setPopupError("Network error while submitting request.");
    } finally {
      setSubmitting(false);
    }
  };

  const handleCopyUpi = async () => {
    if (!regInfo.upiId) return;
    try {
      await navigator.clipboard.writeText(regInfo.upiId);
      setCopiedUpi(true);
      setTimeout(() => setCopiedUpi(false), 1800);
    } catch {
      // Clipboard blocked
    }
  };

  const handleForgotPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setForgotError(null);
    setForgotSuccess(null);
    const cleanEmail = forgotEmail.trim().toLowerCase();
    if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(cleanEmail)) {
      setForgotError("Enter the email address associated with your account.");
      return;
    }
    setSubmitting(true);
    try {
      const res = await fetch("/api/auth/forgot-password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: cleanEmail,
          redirectTo: window.location.origin,
        }),
      });
      const data = (await res.json().catch(() => null)) as { status?: string; message?: string } | null;
      if (!res.ok || data?.status !== "success") {
        setForgotError(data?.message ?? "Could not send password reset link.");
        return;
      }
      setForgotSuccess(
        data.message ?? "If an account exists for that email, a password reset link has been sent.",
      );
    } catch {
      setForgotError("Network error while requesting password reset.");
    } finally {
      setSubmitting(false);
    }
  };

  if (stage === "forgot") {
    return (
      <div className="min-h-screen w-full overflow-x-hidden bg-[#06030C] text-white flex flex-col items-center justify-center px-4 py-10">
        <div className="w-full max-w-md space-y-6">
          <div className="text-center space-y-1.5">
            <h1 className="font-display font-bold tracking-tight text-xl sm:text-3xl text-white">
              REZZEXLICENCEDASHBOARD
            </h1>
            <p className="text-xs text-slate-400">Account Recovery</p>
          </div>
          <form
            onSubmit={handleForgotPassword}
            className="bg-[#0E071B] border border-fuchsia-500/40 rounded-2xl p-6 sm:p-8 space-y-5"
          >
            <div className="space-y-1.5 text-center">
              <div className="mx-auto w-11 h-11 rounded-2xl bg-fuchsia-500/15 border border-fuchsia-500/40 flex items-center justify-center mb-2">
                <Mail className="w-5 h-5 text-fuchsia-300" />
              </div>
              <h2 className="font-display text-xl font-bold text-white">Reset Password</h2>
              <p className="text-xs text-slate-400">
                Enter your account email and we&apos;ll send a reset link. For username-only accounts,
                contact the admin.
              </p>
            </div>
            <div className="relative">
              <Mail className="w-4 h-4 text-slate-500 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="email"
                value={forgotEmail}
                onChange={(e) => setForgotEmail(e.target.value)}
                placeholder="Account email address"
                className="w-full pl-10 pr-4 py-3 text-sm bg-[#170B2B] border border-fuchsia-500/35 rounded-xl text-white focus:outline-none focus:border-fuchsia-400"
              />
            </div>
            {forgotError && (
              <div className="bg-red-950/60 border border-red-500/40 rounded-xl p-3 text-xs text-red-200">
                {forgotError}
              </div>
            )}
            {forgotSuccess && (
              <div className="bg-emerald-950/60 border border-emerald-500/40 rounded-xl p-3 text-xs text-emerald-200">
                {forgotSuccess}
              </div>
            )}
            <button
              type="submit"
              disabled={submitting}
              className="w-full py-3 text-sm font-semibold text-white bg-gradient-to-r from-fuchsia-600 to-pink-500 rounded-xl cursor-pointer disabled:opacity-50"
            >
              {submitting ? "Sending Link..." : "Send Reset Link"}
            </button>
            <button
              type="button"
              onClick={() => {
                setForgotError(null);
                setForgotSuccess(null);
                setStage("login");
              }}
              className="w-full text-xs text-slate-400 hover:text-white cursor-pointer"
            >
              Back to Sign In
            </button>
          </form>
        </div>
      </div>
    );
  }

  if (stage === "otp") {
    return (
      <div className="min-h-screen w-full overflow-x-hidden bg-[#06030C] text-white flex flex-col items-center justify-center px-4 py-10">
        <div className="w-full max-w-md space-y-6">
          <div className="text-center space-y-1.5">
            <h1 className="font-display font-bold tracking-tight text-xl sm:text-3xl text-white">
              REZZEXLICENCEDASHBOARD
            </h1>
            <p className="text-xs text-slate-400">Admin 2-Step Verification</p>
          </div>
          <form
            onSubmit={handleVerifyOtp}
            className="bg-[#0E071B] border border-fuchsia-500/40 rounded-2xl p-6 sm:p-8 space-y-5"
          >
            <div className="space-y-1.5 text-center">
              <div className="mx-auto w-11 h-11 rounded-2xl bg-emerald-500/15 border border-emerald-500/40 flex items-center justify-center mb-2">
                <ShieldCheck className="w-5 h-5 text-emerald-400" />
              </div>
              <h2 className="font-display text-xl font-bold text-white">Enter OTP</h2>
              <p className="text-xs text-slate-300">{otpHint}</p>
            </div>
            <input
              type="text"
              inputMode="numeric"
              autoFocus
              maxLength={6}
              value={otpCode}
              onChange={(e) => setOtpCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
              placeholder="000000"
              className="w-full text-center tracking-[0.5em] text-xl font-mono py-3.5 bg-[#170B2B] border border-fuchsia-500/35 rounded-xl text-white focus:outline-none focus:border-fuchsia-400"
            />
            {loginError && (
              <div className="bg-red-950/60 border border-red-500/40 rounded-xl p-3 text-xs text-red-200">
                {loginError}
              </div>
            )}
            <button
              type="submit"
              disabled={submitting || otpCode.length !== 6}
              className="w-full py-3 text-sm font-semibold text-white bg-gradient-to-r from-fuchsia-600 to-pink-500 rounded-xl cursor-pointer disabled:opacity-50"
            >
              {submitting ? "Verifying..." : "Verify & Sign In"}
            </button>
            <button
              type="button"
              onClick={() => {
                setOtpChallengeId("");
                setOtpCode("");
                setLoginError(null);
                setStage("login");
              }}
              className="w-full text-xs text-slate-400 hover:text-white cursor-pointer"
            >
              Back to Sign In
            </button>
          </form>
        </div>
      </div>
    );
  }

  if (stage === "register") {
    return (
      <div className="min-h-screen w-full overflow-x-hidden bg-[#06030C] text-white flex flex-col items-center justify-center px-4 py-10">
        <div className="w-full max-w-md space-y-6">
          <div className="text-center space-y-1.5">
            <h1 className="font-display font-bold tracking-tight text-xl sm:text-3xl text-white">
              REZZEXLICENCEDASHBOARD
            </h1>
            <p className="text-xs text-slate-400">License Key Portal · USDT Billing</p>
          </div>
          <form
            onSubmit={handleOpenPaymentPopup}
            className="bg-[#0E071B] border border-fuchsia-500/40 rounded-2xl p-6 sm:p-8 space-y-4"
          >
            <div className="space-y-1 text-center">
              <div className="mx-auto w-11 h-11 rounded-2xl bg-fuchsia-500/15 border border-fuchsia-500/40 flex items-center justify-center mb-2">
                <UserPlus className="w-5 h-5 text-fuchsia-300" />
              </div>
              <h2 className="font-display text-xl font-bold text-fuchsia-300">Create Account</h2>
              <p className="text-xs text-slate-400">Enter your account details to get started.</p>
            </div>
            <div className="relative">
              <User className="w-4 h-4 text-slate-500 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={regUsername}
                onChange={(e) => setRegUsername(e.target.value)}
                placeholder="Username"
                className="w-full pl-10 pr-4 py-3 text-sm bg-[#170B2B] border border-fuchsia-500/35 rounded-xl text-white"
              />
            </div>
            <div className="relative">
              <Mail className="w-4 h-4 text-slate-500 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="email"
                value={regEmail}
                onChange={(e) => setRegEmail(e.target.value)}
                placeholder="Email (optional)"
                className="w-full pl-10 pr-4 py-3 text-sm bg-[#170B2B] border border-fuchsia-500/35 rounded-xl text-white"
              />
            </div>
            <div className="relative">
              <Lock className="w-4 h-4 text-slate-500 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="password"
                value={regPassword}
                onChange={(e) => setRegPassword(e.target.value)}
                placeholder="Password (min 6 chars)"
                className="w-full pl-10 pr-4 py-3 text-sm bg-[#170B2B] border border-fuchsia-500/35 rounded-xl text-white"
              />
            </div>
            <div className="relative">
              <Lock className="w-4 h-4 text-slate-500 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="password"
                value={regConfirmPassword}
                onChange={(e) => setRegConfirmPassword(e.target.value)}
                placeholder="Confirm Password"
                className="w-full pl-10 pr-4 py-3 text-sm bg-[#170B2B] border border-fuchsia-500/35 rounded-xl text-white"
              />
            </div>
            {regError && (
              <div className="bg-red-950/60 border border-red-500/40 rounded-xl p-3 text-xs text-red-200">
                {regError}
              </div>
            )}
            <button
              type="submit"
              className="w-full py-3 text-sm font-semibold text-white bg-gradient-to-r from-fuchsia-600 to-pink-500 rounded-xl cursor-pointer"
            >
              Create Account
            </button>
            <div className="text-center text-xs text-slate-400">
              Already have an account?{" "}
              <button
                type="button"
                onClick={() => setStage("login")}
                className="text-fuchsia-300 font-semibold cursor-pointer"
              >
                Sign In
              </button>
            </div>
          </form>
        </div>

        {showPaymentPopup && (
          <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4">
            {submittedNotice ? (
              <div className="w-full max-w-sm bg-[#0E071B] border border-emerald-500/45 rounded-2xl p-6 space-y-4 text-center relative">
                <div className="mx-auto w-12 h-12 rounded-2xl bg-emerald-500/15 border border-emerald-500/40 flex items-center justify-center">
                  <CheckCircle2 className="w-6 h-6 text-emerald-400" />
                </div>
                <div className="space-y-1.5">
                  <h3 className="font-display text-lg font-bold text-white">Request Submitted</h3>
                  <p className="text-xs text-slate-300">
                    Your UTR has been received for verification.
                  </p>
                </div>
                <div className="bg-amber-950/60 border border-amber-500/40 rounded-xl px-3.5 py-3 flex items-start gap-2.5 text-left text-xs text-amber-200">
                  <Clock className="w-4 h-4 mt-0.5 shrink-0 text-amber-300" />
                  <span>
                    Payments are checked manually between{" "}
                    <strong>3:00 PM and 10:00 PM</strong>. Once verified, your account will be
                    active with <strong>${regInfo.bonusUsdt.toFixed(2)} USDT</strong> balance.
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setLoginSuccess(submittedNotice);
                    setSubmittedNotice(null);
                    setShowPaymentPopup(false);
                    setStage("login");
                  }}
                  className="w-full py-2.5 text-xs font-semibold text-white bg-gradient-to-r from-fuchsia-600 to-pink-500 rounded-xl cursor-pointer"
                >
                  Back to Sign In
                </button>
              </div>
            ) : (
              <form
                onSubmit={handleSubmitRequest}
                className="w-full max-w-sm bg-[#0E071B] border border-fuchsia-500/50 rounded-2xl p-5 space-y-4 relative"
              >
                <button
                  type="button"
                  onClick={() => setShowPaymentPopup(false)}
                  className="absolute right-3 top-3 p-1 text-slate-400 hover:text-white cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
                <div className="text-center space-y-1 px-5">
                  <h3 className="font-display text-lg font-bold text-white">Complete Activation</h3>
                  <p className="text-xs text-slate-300">
                    Pay <strong>₹{regInfo.feeInr}</strong> to get{" "}
                    <strong className="text-emerald-400">${regInfo.bonusUsdt.toFixed(2)} USDT</strong>.
                  </p>
                </div>
                <div className="flex flex-col items-center gap-2">
                  <div className="bg-white p-2 rounded-xl w-48 h-48 flex items-center justify-center">
                    <img
                      src="/assets/payment_qr_clean.png"
                      alt="Payment QR"
                      className="w-full h-full object-contain"
                    />
                  </div>
                </div>
                <div className="relative">
                  <ReceiptText className="w-4 h-4 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    type="text"
                    value={regUtr}
                    onChange={(e) => setRegUtr(e.target.value.toUpperCase())}
                    placeholder="Enter UTR / Transaction ID"
                    className="w-full pl-9 pr-3 py-2.5 text-sm font-mono bg-[#170B2B] border border-fuchsia-500/35 rounded-xl text-white"
                  />
                </div>
                {popupError && (
                  <div className="bg-red-950/60 border border-red-500/40 rounded-xl p-2.5 text-xs text-red-200">
                    {popupError}
                  </div>
                )}
                <button
                  type="submit"
                  disabled={submitting}
                  className="w-full py-2.5 text-xs font-semibold text-white bg-gradient-to-r from-fuchsia-600 to-pink-500 rounded-xl cursor-pointer disabled:opacity-50"
                >
                  {submitting ? "Submitting..." : "Submit Request"}
                </button>
              </form>
            )}
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="min-h-screen w-full overflow-x-hidden bg-[#06030C] text-white flex flex-col items-center justify-center px-4 py-10">
      <div className="w-full max-w-md space-y-6">
        <div className="text-center space-y-1.5">
          <h1 className="font-display font-bold tracking-tight text-xl sm:text-3xl text-white">
            REZZEXLICENCEDASHBOARD
          </h1>
          <p className="text-xs text-slate-400">License Key Portal · USDT Billing</p>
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
          {loginSuccess && (
            <div className="bg-emerald-950/60 border border-emerald-500/40 rounded-xl p-3 text-xs text-emerald-200">
              {loginSuccess}
            </div>
          )}
          <div className="space-y-1 text-center">
            <h2 className="font-display text-xl font-bold text-fuchsia-300">Sign In</h2>
            <p className="text-xs text-slate-400">
              Sign in with your name/username or email address.
            </p>
          </div>
          <div className="relative">
            <User className="w-4 h-4 text-slate-500 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={identifier}
              onChange={(e) => setIdentifier(e.target.value)}
              placeholder="Name / Username or Email"
              className="w-full pl-10 pr-4 py-3 text-sm bg-[#170B2B] border border-fuchsia-500/35 rounded-xl text-white"
            />
          </div>
          <div className="space-y-1.5">
            <div className="relative">
              <Lock className="w-4 h-4 text-slate-500 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type={showPassword ? "text" : "password"}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="Password"
                className="w-full pl-10 pr-10 py-3 text-sm bg-[#170B2B] border border-fuchsia-500/35 rounded-xl text-white"
              />
              <button
                type="button"
                onClick={() => setShowPassword((p) => !p)}
                className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-white cursor-pointer"
              >
                {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
              </button>
            </div>
            <div className="flex justify-end">
              <button
                type="button"
                onClick={() => {
                  setLoginError(null);
                  setForgotError(null);
                  setForgotSuccess(null);
                  setForgotEmail(identifier.includes("@") ? identifier.trim() : "");
                  setStage("forgot");
                }}
                className="text-[11px] text-fuchsia-300/90 hover:text-fuchsia-200 cursor-pointer"
              >
                Forgot Password?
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
            className="w-full py-3 text-sm font-semibold text-white bg-gradient-to-r from-fuchsia-600 to-pink-500 rounded-xl cursor-pointer disabled:opacity-50"
          >
            {submitting ? "Signing In..." : "Sign In"}
          </button>
          <div className="text-center text-xs text-slate-400">
            Don&apos;t have an account?{" "}
            <button
              type="button"
              onClick={() => setStage("register")}
              className="text-fuchsia-300 font-semibold cursor-pointer"
            >
              Create Account
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
