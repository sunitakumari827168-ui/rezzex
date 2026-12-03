import { useEffect, useState } from "react";
import { Eye, EyeOff, Lock, User } from "lucide-react";
import type { AuthSessionResponse, AuthUser } from "../types/reseller";

interface SecurityValidationScreenProps {
  onAuthenticated: (token: string, user: AuthUser) => void;
}

type GateStage = "validating" | "login";

const VALIDATION_DURATION_MS = 5000;

export function SecurityValidationScreen({ onAuthenticated }: SecurityValidationScreenProps) {
  const [stage, setStage] = useState<GateStage>("validating");

  // Stage 1: 5-second Security Validation
  const [elapsedMs, setElapsedMs] = useState(0);

  // Stage 2: Unified Customer & Admin Login
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [loginError, setLoginError] = useState<string | null>(null);

  // 5-second Security Validation timer (no skip/login option during validation)
  useEffect(() => {
    if (stage !== "validating") return;
    setElapsedMs(0);
    const start = Date.now();
    const interval = setInterval(() => {
      const next = Math.min(VALIDATION_DURATION_MS, Date.now() - start);
      setElapsedMs(next);
      if (next >= VALIDATION_DURATION_MS) {
        clearInterval(interval);
        setStage("login");
      }
    }, 50);

    return () => clearInterval(interval);
  }, [stage]);

  const parseJsonSafe = async <T,>(res: Response): Promise<T | null> => {
    const raw = await res.text();
    if (!raw) return null;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return null;
    }
  };

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoginError(null);

    if (!username.trim() || !password) {
      setLoginError("Enter your username and password.");
      return;
    }

    setSubmitting(true);
    try {
      const res = await fetch("/api/auth/login", {
        method: "POST",
        credentials: "same-origin",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          username: username.trim(),
          password,
        }),
      });

      const data = await parseJsonSafe<AuthSessionResponse>(res);
      if (res.status === 404 && !data?.message) {
        setLoginError(
          "Sign-in API returned HTTP 404. Ensure this domain runs the Node.js server (npm start) or serverless /api functions rather than static dist/ hosting alone.",
        );
        return;
      }
      if (!res.ok || data?.status !== "success" || !data?.token || !data?.user) {
        setLoginError(data?.message ?? `Sign-in failed (HTTP ${res.status}).`);
        return;
      }

      onAuthenticated(data.token, data.user);
    } catch {
      setLoginError("Network error while signing in. Please retry.");
    } finally {
      setSubmitting(false);
    }
  };

  // Stage 1: 5-Second Security Validation (no login/skip button during validation)
  if (stage === "validating") {
    const progressPct = Math.min(100, Math.round((elapsedMs / VALIDATION_DURATION_MS) * 100));
    const remainingSec = Math.max(0, (VALIDATION_DURATION_MS - elapsedMs) / 1000).toFixed(1);

    const statusText =
      elapsedMs < 2000
        ? "Verifying domain..."
        : elapsedMs < 3800
          ? "Checking security status..."
          : "Loading login portal...";

    return (
      <div className="min-h-screen bg-black text-white flex flex-col items-center justify-center px-4 py-10">
        <div className="w-full max-w-md space-y-6">
          <div className="flex flex-col items-center gap-1">
            <span className="text-[11px] font-mono tracking-widest text-neutral-400">
              REZZEXLICENCEDASHBOARD
            </span>
            <h1 className="font-display font-bold tracking-tight text-4xl sm:text-5xl text-white -rotate-2 select-none">
              DASHBOARD
            </h1>
          </div>

          <div className="bg-[#050805] border border-[#00FF38]/65 rounded-2xl p-6 sm:p-8 space-y-7">
            <h2 className="text-lg sm:text-xl font-semibold tracking-widest text-[#00FF38] text-center">
              SECURITY VALIDATION
            </h2>

            <div className="flex justify-center py-2">
              <div
                aria-hidden="true"
                className="w-20 h-20 rounded-full border-[3px] border-[#00FF38]/15 border-t-[#00FF38] animate-spin"
              />
            </div>

            <div className="space-y-3">
              <div className="flex items-center justify-between text-xs font-mono text-neutral-300">
                <span>{statusText}</span>
                <span className="tabular-nums text-[#00FF38]">{remainingSec}s</span>
              </div>

              <div
                role="progressbar"
                aria-valuenow={progressPct}
                aria-valuemin={0}
                aria-valuemax={100}
                className="h-1.5 w-full bg-[#00FF38]/15 rounded-full overflow-hidden"
              >
                <div
                  className="h-full bg-[#00FF38] transition-[width] duration-75 ease-linear"
                  style={{ width: `${progressPct}%` }}
                />
              </div>
            </div>
          </div>
        </div>
      </div>
    );
  }

  // Stage 2: Unified Customer & Admin Sign In (NO Create Account option)
  return (
    <div className="min-h-screen bg-[#06030C] text-white flex flex-col items-center justify-center px-4 py-10">
      <div className="w-full max-w-md space-y-6">
        <div className="text-center space-y-1.5">
          <h1 className="font-display font-bold tracking-tight text-2xl sm:text-3xl text-white select-none">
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
          <div className="space-y-1 text-center">
            <h2 className="font-display text-xl font-bold text-fuchsia-300">Sign In</h2>
            <p className="text-xs text-slate-400">
              Accounts are issued by the store administrator. Enter your username and password.
            </p>
          </div>

          <div className="space-y-1.5">
            <label htmlFor="login-username" className="block text-xs font-medium text-slate-300">
              Username
            </label>
            <div className="relative">
              <User className="w-4 h-4 text-slate-500 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                id="login-username"
                type="text"
                autoComplete="username"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                placeholder="Enter username"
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
