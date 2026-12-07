import { useCallback, useEffect, useRef, useState } from "react";
import type { Session } from "@supabase/supabase-js";
import {
  ArrowLeft,
  Calculator,
  Check,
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

type GateStage = "cloudflare" | "captcha" | "login" | "otp";

const CF_BOOT_DURATION_MS = 2200;

interface MathCaptchaData {
  captchaToken: string;
  a: number;
  b: number;
}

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

declare global {
  interface Window {
    turnstile?: {
      render: (
        container: HTMLElement,
        options: {
          sitekey: string;
          theme?: "dark" | "light" | "auto";
          callback?: (token: string) => void;
          "expired-callback"?: () => void;
          "error-callback"?: () => void;
        },
      ) => string;
      reset: (widgetId?: string) => void;
      remove: (widgetId?: string) => void;
    };
  }
}

export function SecurityValidationScreen({
  onAuthenticated,
  sessionNotice,
}: SecurityValidationScreenProps) {
  const [stage, setStage] = useState<GateStage>("cloudflare");

  // Stage 1: Cloudflare Security Verification
  const [elapsedMs, setElapsedMs] = useState(0);
  const [cfReadyForCheck, setCfReadyForCheck] = useState(false);
  const [turnstileSiteKey, setTurnstileSiteKey] = useState<string>("");
  const [cfVerifying, setCfVerifying] = useState(false);
  const [cfChecked, setCfChecked] = useState(false);
  const [cfError, setCfError] = useState<string | null>(null);
  const [cfGateToken, setCfGateToken] = useState<string | null>(null);
  const turnstileContainerRef = useRef<HTMLDivElement | null>(null);
  const turnstileWidgetIdRef = useRef<string | null>(null);

  // Stage 2: Sum CAPTCHA
  const [mathCaptcha, setMathCaptcha] = useState<MathCaptchaData | null>(null);
  const [captchaAnswer, setCaptchaAnswer] = useState("");
  const [captchaLoading, setCaptchaLoading] = useState(false);
  const [captchaError, setCaptchaError] = useState<string | null>(null);
  const [humanProofToken, setHumanProofToken] = useState<string | null>(null);

  // Stage 3: Unified Supabase Sign In (No public Create Account option)
  const [identifier, setIdentifier] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [loginError, setLoginError] = useState<string | null>(null);

  // Stage 4: Telegram Bot OTP Verification
  const [challengeToken, setChallengeToken] = useState<string | null>(null);
  const [maskedTarget, setMaskedTarget] = useState<string>("");
  const [otpCode, setOtpCode] = useState("");
  const [otpNotice, setOtpNotice] = useState<string | null>(null);
  const [resendCooldownSec, setResendCooldownSec] = useState(0);
  const [resendingOtp, setResendingOtp] = useState(false);

  // Load auth config (checks if real Cloudflare Turnstile site key is configured)
  useEffect(() => {
    let active = true;
    fetch("/api/auth/config", { headers: { Accept: "application/json" } })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { turnstileSiteKey?: string } | null) => {
        if (active && typeof data?.turnstileSiteKey === "string") {
          setTurnstileSiteKey(data.turnstileSiteKey.trim());
        }
      })
      .catch(() => null);
    return () => {
      active = false;
    };
  }, []);

  // Stage 1 initial browser/TLS check progress bar
  useEffect(() => {
    if (stage !== "cloudflare") return;
    setElapsedMs(0);
    setCfReadyForCheck(false);
    setCfChecked(false);
    setCfError(null);
    const start = Date.now();
    const interval = setInterval(() => {
      const next = Math.min(CF_BOOT_DURATION_MS, Date.now() - start);
      setElapsedMs(next);
      if (next >= CF_BOOT_DURATION_MS) {
        clearInterval(interval);
        setCfReadyForCheck(true);
      }
    }, 50);

    return () => clearInterval(interval);
  }, [stage]);

  const submitCloudflareCheck = useCallback(async (turnstileToken?: string) => {
    setCfVerifying(true);
    setCfError(null);
    try {
      const res = await fetch("/api/auth/verify-cloudflare", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(turnstileToken ? { turnstileToken } : {}),
      });
      const data = (await res.json().catch(() => null)) as {
        status?: string;
        message?: string;
        cfGateToken?: string;
        captcha?: MathCaptchaData;
      } | null;

      if (!res.ok || data?.status !== "success" || !data.cfGateToken || !data.captcha) {
        setCfError(data?.message ?? "Cloudflare verification failed. Please try again.");
        setCfChecked(false);
        if (window.turnstile && turnstileWidgetIdRef.current) {
          window.turnstile.reset(turnstileWidgetIdRef.current);
        }
        return;
      }

      setCfChecked(true);
      setCfGateToken(data.cfGateToken);
      setMathCaptcha(data.captcha);
      setCaptchaAnswer("");
      setCaptchaError(null);
      setTimeout(() => {
        setStage("captcha");
      }, 450);
    } catch {
      setCfError("Unable to reach verification server. Please retry.");
      setCfChecked(false);
    } finally {
      setCfVerifying(false);
    }
  }, []);

  // Render real Cloudflare Turnstile widget when site key is configured
  useEffect(() => {
    if (stage !== "cloudflare" || !cfReadyForCheck || !turnstileSiteKey) return;
    let cancelled = false;

    const renderWidget = () => {
      if (cancelled || !window.turnstile || !turnstileContainerRef.current) return;
      if (turnstileWidgetIdRef.current) {
        try {
          window.turnstile.remove(turnstileWidgetIdRef.current);
        } catch {
          // ignore
        }
      }
      turnstileWidgetIdRef.current = window.turnstile.render(turnstileContainerRef.current, {
        sitekey: turnstileSiteKey,
        theme: "dark",
        callback: (token: string) => {
          if (!cancelled) submitCloudflareCheck(token);
        },
        "expired-callback": () => {
          if (!cancelled) setCfError("Cloudflare token expired. Verify again.");
        },
        "error-callback": () => {
          if (!cancelled) setCfError("Cloudflare widget failed to verify. Retry below.");
        },
      });
    };

    if (window.turnstile) {
      renderWidget();
    } else {
      const existingScript = document.querySelector('script[src*="challenges.cloudflare.com/turnstile"]');
      if (existingScript) {
        existingScript.addEventListener("load", renderWidget, { once: true });
      } else {
        const script = document.createElement("script");
        script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
        script.async = true;
        script.defer = true;
        script.onload = renderWidget;
        script.onerror = () => {
          if (!cancelled) {
            setCfError("Could not load Cloudflare Turnstile script. Check network/adblocker.");
          }
        };
        document.head.appendChild(script);
      }
    }

    return () => {
      cancelled = true;
      if (window.turnstile && turnstileWidgetIdRef.current) {
        try {
          window.turnstile.remove(turnstileWidgetIdRef.current);
        } catch {
          // ignore
        }
        turnstileWidgetIdRef.current = null;
      }
    };
  }, [stage, cfReadyForCheck, turnstileSiteKey, submitCloudflareCheck]);

  // Resend cooldown timer during OTP stage
  useEffect(() => {
    if (stage !== "otp" || resendCooldownSec <= 0) return;
    const timer = setTimeout(() => {
      setResendCooldownSec((prev) => Math.max(0, prev - 1));
    }, 1000);
    return () => clearTimeout(timer);
  }, [stage, resendCooldownSec]);

  const handleRefreshCaptcha = async () => {
    if (!cfGateToken || captchaLoading) return;
    setCaptchaLoading(true);
    setCaptchaError(null);
    try {
      const res = await fetch("/api/auth/math-captcha", {
        headers: {
          Accept: "application/json",
          "x-cf-gate": cfGateToken,
        },
      });
      const data = (await res.json().catch(() => null)) as
        | (MathCaptchaData & { status?: string; message?: string })
        | null;
      if (!res.ok || data?.status !== "success" || !data.captchaToken) {
        if (res.status === 403) {
          setStage("cloudflare");
          return;
        }
        setCaptchaError(data?.message ?? "Could not load a new Sum CAPTCHA.");
        return;
      }
      setMathCaptcha({ captchaToken: data.captchaToken, a: data.a, b: data.b });
      setCaptchaAnswer("");
    } catch {
      setCaptchaError("Network error while refreshing Sum CAPTCHA.");
    } finally {
      setCaptchaLoading(false);
    }
  };

  const handleVerifyMathCaptcha = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!cfGateToken || !mathCaptcha) {
      setStage("cloudflare");
      return;
    }
    const cleaned = captchaAnswer.trim();
    if (!/^-?\d{1,4}$/.test(cleaned)) {
      setCaptchaError("Enter the numeric sum answer.");
      return;
    }

    setCaptchaLoading(true);
    setCaptchaError(null);
    try {
      const res = await fetch("/api/auth/verify-math-captcha", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          cfGateToken,
          captchaToken: mathCaptcha.captchaToken,
          answer: cleaned,
        }),
      });
      const data = (await res.json().catch(() => null)) as {
        status?: string;
        code?: string;
        message?: string;
        humanProofToken?: string;
        nextCaptcha?: MathCaptchaData;
      } | null;

      if (data?.code === "CF_GATE_EXPIRED" || res.status === 403) {
        setStage("cloudflare");
        return;
      }

      if (!res.ok || data?.status !== "success" || !data.humanProofToken) {
        if (data?.nextCaptcha) {
          setMathCaptcha(data.nextCaptcha);
        }
        setCaptchaAnswer("");
        setCaptchaError(data?.message ?? "Incorrect sum. Try the new calculation.");
        return;
      }

      setHumanProofToken(data.humanProofToken);
      setLoginError(null);
      setStage("login");
    } catch {
      setCaptchaError("Unable to verify Sum CAPTCHA right now.");
    } finally {
      setCaptchaLoading(false);
    }
  };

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

    if (!humanProofToken) {
      setStage("cloudflare");
      return;
    }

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
          humanProofToken,
        }),
      });

      const data = (await res.json().catch(() => null)) as LoginStep1Response | null;
      if (!data) {
        setLoginError("Unable to reach authentication server. Please try again.");
        return;
      }

      if (data.code === "HUMAN_VERIFICATION_REQUIRED") {
        setHumanProofToken(null);
        setStage("cloudflare");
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

  // Stage 1: Cloudflare Security Verification (Starting Gate)
  if (stage === "cloudflare") {
    const progressPct = Math.min(100, Math.round((elapsedMs / CF_BOOT_DURATION_MS) * 100));
    const statusText =
      elapsedMs < 1100
        ? "Checking connection security..."
        : cfReadyForCheck
          ? "Complete Cloudflare verification below"
          : "Verifying browser integrity...";

    return (
      <div className="min-h-screen w-full overflow-x-hidden bg-black text-white flex flex-col items-center justify-center px-4 py-10">
        <div className="w-full max-w-md space-y-6">
          <div className="flex flex-col items-center gap-1 text-center">
            <span className="text-[11px] font-mono tracking-widest text-neutral-400">
              REZZEXLICENCEDASHBOARD
            </span>
            <h1 className="font-display font-bold tracking-tight text-2xl sm:text-4xl text-white select-none break-words">
              CLOUDFLARE CHECK
            </h1>
          </div>

          <div className="bg-[#050805] border border-[#00FF38]/60 rounded-2xl p-5 sm:p-7 space-y-6">
            {sessionNotice && (
              <div className="bg-amber-950/60 border border-amber-500/40 rounded-xl p-3 text-xs text-amber-200">
                {sessionNotice}
              </div>
            )}

            <div className="flex items-center justify-between gap-2">
              <div className="space-y-0.5">
                <h2 className="text-sm sm:text-base font-semibold tracking-wide text-[#00FF38]">
                  Checking if the site connection is secure
                </h2>
                <p className="text-xs text-neutral-400">{statusText}</p>
              </div>
              <ShieldCheck className="w-6 h-6 text-[#F38020] shrink-0" />
            </div>

            {!cfReadyForCheck ? (
              <div className="space-y-3 py-2">
                <div className="flex justify-center">
                  <div
                    aria-hidden="true"
                    className="w-14 h-14 rounded-full border-[3px] border-[#00FF38]/15 border-t-[#00FF38] animate-spin"
                  />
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
            ) : turnstileSiteKey ? (
              <div className="space-y-3">
                <div
                  ref={turnstileContainerRef}
                  className="flex justify-center min-h-[65px] items-center"
                />
                {cfVerifying && (
                  <p className="text-xs text-center font-mono text-[#00FF38]">
                    Verifying Cloudflare token...
                  </p>
                )}
              </div>
            ) : (
              <div className="bg-[#0C110D] border border-neutral-700 rounded-xl p-4 flex items-center justify-between gap-3">
                <button
                  type="button"
                  disabled={cfVerifying || cfChecked}
                  onClick={() => submitCloudflareCheck()}
                  className="flex items-center gap-3 text-left cursor-pointer disabled:cursor-default min-w-0"
                >
                  <span
                    className={`w-7 h-7 rounded-md border-2 flex items-center justify-center shrink-0 transition-colors ${
                      cfChecked
                        ? "bg-[#00FF38]/20 border-[#00FF38] text-[#00FF38]"
                        : cfVerifying
                          ? "border-[#00FF38]/50"
                          : "border-neutral-500 hover:border-[#00FF38] bg-black"
                    }`}
                  >
                    {cfChecked ? (
                      <Check className="w-4 h-4" />
                    ) : cfVerifying ? (
                      <span className="w-4 h-4 rounded-full border-2 border-[#00FF38]/30 border-t-[#00FF38] animate-spin" />
                    ) : null}
                  </span>
                  <span className="text-sm font-medium text-white">
                    {cfChecked
                      ? "Verified"
                      : cfVerifying
                        ? "Verifying..."
                        : "Verify you are human"}
                  </span>
                </button>

                <div className="text-right shrink-0">
                  <div className="text-[11px] font-bold tracking-wide text-[#F38020]">Cloudflare</div>
                  <div className="text-[10px] text-neutral-500">Security Gate</div>
                </div>
              </div>
            )}

            {cfError && (
              <div className="bg-red-950/60 border border-red-500/40 rounded-xl p-3 text-xs text-red-200">
                {cfError}
              </div>
            )}

            <div className="text-[11px] text-neutral-500 flex items-center justify-between gap-2 pt-1 border-t border-neutral-800/80">
              <span>Step 1 of 3 · Cloudflare Gate</span>
              <span className="font-mono text-neutral-400">Next: Sum CAPTCHA</span>
            </div>
          </div>
        </div>
      </div>
    );
  }

  // Stage 2: Sum CAPTCHA Verification
  if (stage === "captcha" && mathCaptcha) {
    return (
      <div className="min-h-screen w-full overflow-x-hidden bg-[#06030C] text-white flex flex-col items-center justify-center px-4 py-10">
        <div className="w-full max-w-md space-y-6">
          <div className="text-center space-y-1.5">
            <h1 className="font-display font-bold tracking-tight text-xl sm:text-3xl text-white select-none break-words">
              REZZEXLICENCEDASHBOARD
            </h1>
            <p className="text-xs text-slate-400">Step 2 of 3 · Sum CAPTCHA Verification</p>
          </div>

          <form
            onSubmit={handleVerifyMathCaptcha}
            className="bg-[#0E071B] border border-fuchsia-500/40 rounded-2xl p-6 sm:p-8 space-y-5"
          >
            <div className="space-y-1.5 text-center">
              <div className="mx-auto w-11 h-11 rounded-2xl bg-fuchsia-500/15 border border-fuchsia-500/40 flex items-center justify-center">
                <Calculator className="w-5 h-5 text-fuchsia-300" />
              </div>
              <h2 className="font-display text-xl font-bold text-fuchsia-300">Solve Sum CAPTCHA</h2>
              <p className="text-xs text-slate-400">
                Cloudflare check passed. Enter the exact sum below to open the login portal.
              </p>
            </div>

            <div className="bg-[#170B2B] border border-fuchsia-500/35 rounded-xl p-4 flex items-center justify-between gap-3">
              <svg
                viewBox="0 0 220 56"
                role="img"
                aria-label={`What is ${mathCaptcha.a} plus ${mathCaptcha.b}?`}
                className="w-full max-w-[220px] h-14 select-none"
              >
                <rect x="0" y="0" width="220" height="56" rx="8" fill="#0B0516" />
                <line x1="12" y1="14" x2="208" y2="42" stroke="#d946ef" strokeOpacity="0.18" strokeWidth="1.5" />
                <line x1="18" y1="44" x2="202" y2="12" stroke="#00FF38" strokeOpacity="0.14" strokeWidth="1.5" />
                <text
                  x="110"
                  y="36"
                  textAnchor="middle"
                  fill="#ffffff"
                  fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
                  fontSize="24"
                  fontWeight="700"
                  letterSpacing="3"
                >
                  {mathCaptcha.a} + {mathCaptcha.b} = ?
                </text>
              </svg>

              <button
                type="button"
                onClick={handleRefreshCaptcha}
                disabled={captchaLoading}
                aria-label="New Sum CAPTCHA"
                title="Generate new sum"
                className="p-2.5 rounded-xl bg-[#221140] hover:bg-[#301959] border border-fuchsia-500/30 text-fuchsia-200 cursor-pointer shrink-0 disabled:opacity-50"
              >
                <RefreshCw className={`w-4 h-4 ${captchaLoading ? "animate-spin" : ""}`} />
              </button>
            </div>

            <div className="space-y-1.5">
              <label htmlFor="sum-captcha-answer" className="block text-xs font-medium text-slate-300">
                Your Answer
              </label>
              <input
                id="sum-captcha-answer"
                type="text"
                inputMode="numeric"
                autoComplete="off"
                maxLength={4}
                value={captchaAnswer}
                onChange={(e) => setCaptchaAnswer(e.target.value.replace(/[^\d-]/g, "").slice(0, 4))}
                placeholder="Enter sum (e.g. 24)"
                autoFocus
                className="w-full px-4 py-3 text-base font-mono text-center bg-[#170B2B] border border-fuchsia-500/35 rounded-xl text-white placeholder:text-slate-500 focus:outline-none focus:border-fuchsia-400"
              />
            </div>

            {captchaError && (
              <div className="bg-red-950/60 border border-red-500/40 rounded-xl p-3 text-xs text-red-200">
                {captchaError}
              </div>
            )}

            <button
              type="submit"
              disabled={captchaLoading || !captchaAnswer.trim()}
              className="w-full py-3 text-sm font-semibold text-white bg-gradient-to-r from-fuchsia-600 to-pink-500 hover:from-fuchsia-500 hover:to-pink-400 rounded-xl transition-opacity cursor-pointer disabled:opacity-50"
            >
              {captchaLoading ? "Verifying..." : "Verify & Continue"}
            </button>
          </form>
        </div>
      </div>
    );
  }

  // Stage 4: Telegram Bot OTP Verification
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

  // Stage 3: Supabase Sign In (NO Create Account option)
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
          <div className="flex justify-center">
            <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-[#09150A] border border-[#00FF38]/45 text-[11px] font-mono text-[#00FF38]">
              <ShieldCheck className="w-3.5 h-3.5" />
              <span>Cloudflare &amp; Sum CAPTCHA Verified</span>
            </span>
          </div>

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
