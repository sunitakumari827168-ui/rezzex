import { useCallback, useEffect, useState } from "react";
import { Check, Eye, EyeOff, Lock, ShieldCheck, User } from "lucide-react";
import type { AuthSessionResponse, AuthUser } from "../types/reseller";

interface SecurityValidationScreenProps {
  onAuthenticated: (token: string, user: AuthUser) => void;
}

type GateStage = "cloudflare" | "validating" | "login";
type CheckState = "idle" | "verifying" | "verified";

const VALIDATION_DURATION_MS = 5000;

export function SecurityValidationScreen({ onAuthenticated }: SecurityValidationScreenProps) {
  const [stage, setStage] = useState<GateStage>("cloudflare");

  // Stage 1: Cloudflare-style verification
  const [checkState, setCheckState] = useState<CheckState>("idle");
  const [humanToken, setHumanToken] = useState<string>("");
  const [checkError, setCheckError] = useState<string | null>(null);
  const [rayId] = useState<string>(() =>
    Array.from({ length: 16 }, () => Math.floor(Math.random() * 16).toString(16)).join(""),
  );

  // Stage 2: 5-second Security Validation
  const [elapsedMs, setElapsedMs] = useState(0);

  // Stage 3: Unified Customer & Admin Login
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

  const handleRunHumanCheck = useCallback(async () => {
    if (checkState !== "idle") return;
    setCheckState("verifying");
    setCheckError(null);

    const verifyViaPost = async () => {
      const res = await fetch("/api/auth/verify-human", {
        method: "POST",
        credentials: "same-origin",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({}),
      });
      const data = await parseJsonSafe<{ status?: string; humanToken?: string; message?: string }>(res);
      return { res, data };
    };

    const verifyViaGet = async () => {
      const res = await fetch(`/api/auth/verify-human?t=${Date.now()}`, {
        method: "GET",
        credentials: "same-origin",
        headers: { Accept: "application/json" },
        cache: "no-store",
      });
      const data = await parseJsonSafe<{ status?: string; humanToken?: string; message?: string }>(res);
      return { res, data };
    };

    try {
      const minWait = new Promise((resolve) => setTimeout(resolve, 650));

      let attempt: {
        res: Response;
        data: { status?: string; humanToken?: string; message?: string } | null;
      } | null = null;

      try {
        attempt = await verifyViaPost();
      } catch {
        attempt = null;
      }

      if (!attempt || !attempt.res.ok || attempt.data?.status !== "success" || !attempt.data?.humanToken) {
        try {
          attempt = await verifyViaGet();
        } catch {
          // Keep previous attempt if GET threw
        }
      }

      await minWait;

      if (!attempt) {
        setCheckState("idle");
        setCheckError("Unable to reach verification server. Please retry.");
        return;
      }

      const { res, data } = attempt;
      if (!res.ok || data?.status !== "success" || !data?.humanToken) {
        setCheckState("idle");
        setCheckError(
          data?.message ?? `Verification failed (HTTP ${res.status}). Please retry.`,
        );
        return;
      }

      setHumanToken(data.humanToken);
      setCheckState("verified");
      setTimeout(() => {
        setStage("validating");
      }, 500);
    } catch {
      setCheckState("idle");
      setCheckError("Unable to reach verification server. Please retry.");
    }
  }, [checkState]);

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoginError(null);

    if (!humanToken) {
      setCheckState("idle");
      setStage("cloudflare");
      setCheckError("Please complete human verification first.");
      return;
    }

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
          humanToken,
        }),
      });

      const data = await parseJsonSafe<AuthSessionResponse>(res);
      if (res.status === 403) {
        setHumanToken("");
        setCheckState("idle");
        setStage("cloudflare");
        setCheckError(data?.message ?? "Human verification expired. Please verify again.");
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

  // Stage 1: Cloudflare-style human verification
  if (stage === "cloudflare") {
    return (
      <div className="min-h-screen bg-[#06030C] text-white flex flex-col items-center justify-center px-4 py-10">
        <div className="w-full max-w-md space-y-6">
          <div className="text-center space-y-2">
            <h1 className="font-display font-bold tracking-tight text-2xl sm:text-3xl text-white select-none">
              REZZEXLICENCEDASHBOARD
            </h1>
            <p className="text-sm text-slate-400">
              Checking if the site connection is secure
            </p>
          </div>

          <div className="bg-[#0E071B] border border-fuchsia-500/35 rounded-2xl p-5 sm:p-6 space-y-4">
            <div className="flex items-center justify-between gap-4">
              <button
                type="button"
                onClick={handleRunHumanCheck}
                disabled={checkState !== "idle"}
                aria-label="Verify you are human"
                className="flex items-center gap-3.5 text-left cursor-pointer disabled:cursor-default group"
              >
                <span
                  className={`w-7 h-7 rounded-md border flex items-center justify-center transition-colors shrink-0 ${
                    checkState === "verified"
                      ? "bg-[#00FF38]/15 border-[#00FF38] text-[#00FF38]"
                      : checkState === "verifying"
                        ? "border-fuchsia-400 bg-[#170B2B]"
                        : "border-fuchsia-500/45 bg-[#170B2B] group-hover:border-fuchsia-400"
                  }`}
                >
                  {checkState === "verifying" && (
                    <span className="w-4 h-4 rounded-full border-2 border-fuchsia-500/25 border-t-fuchsia-400 animate-spin" />
                  )}
                  {checkState === "verified" && <Check className="w-4 h-4 stroke-[3]" />}
                </span>

                <span className="text-sm font-medium text-slate-100">
                  {checkState === "idle" && "Verify you are human"}
                  {checkState === "verifying" && "Verifying..."}
                  {checkState === "verified" && "Verification successful"}
                </span>
              </button>

              <div className="text-right shrink-0">
                <div className="inline-flex items-center gap-1.5 text-xs font-semibold text-orange-400">
                  <ShieldCheck className="w-4 h-4" />
                  <span>Cloudflare</span>
                </div>
                <div className="text-[11px] font-mono text-slate-500 mt-0.5">Security</div>
              </div>
            </div>

            {checkError && (
              <div className="bg-red-950/60 border border-red-500/40 rounded-xl px-3 py-2 text-xs text-red-200">
                {checkError}
              </div>
            )}

            <div className="pt-3 border-t border-fuchsia-500/20 flex items-center justify-between text-[11px] font-mono text-slate-500">
              <span>REZZEXLICENCEDASHBOARD needs to review your connection</span>
              <span className="tabular-nums shrink-0 ml-2">Ray ID: {rayId}</span>
            </div>
          </div>
        </div>
      </div>
    );
  }

  // Stage 2: 5-Second Security Validation (no login/skip button during validation)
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

  // Stage 3: Unified Customer & Admin Sign In (NO Create Account option)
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
