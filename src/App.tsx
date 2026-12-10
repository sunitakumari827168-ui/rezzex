import { useCallback, useEffect, useState } from "react";
import type { Session } from "@supabase/supabase-js";
import { Crown, LogOut, RefreshCw, Wallet } from "lucide-react";
import { AdminPanelView } from "./components/AdminPanelView";
import { KeyGeneratorView } from "./components/KeyGeneratorView";
import { OrderLedgerView } from "./components/OrderLedgerView";
import { SecurityValidationScreen } from "./components/SecurityValidationScreen";
import {
  ensureSupabaseClient,
  fetchSupabaseWalletBalance,
  getJwtIssuedAtMs,
  mapSupabaseSessionToUser,
  supabase,
} from "./lib/supabase";
import type {
  AuthUser,
  CatalogProduct,
  CatalogResponse,
  DeliveredOrder,
} from "./types/reseller";

type ActiveTab = "generator" | "orders" | "admin";

const LOGIN_SESSION_TTL_MS = 5 * 60 * 1000;
const SESSION_EXPIRED_NOTICE = "Your 5-minute login session has expired. Please sign in again.";

async function parseJsonSafe<T>(res: Response): Promise<T | null> {
  const raw = await res.text();
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export default function App() {
  const [session, setSession] = useState<Session | null>(null);
  const [user, setUser] = useState<AuthUser | null>(null);
  const [sessionExpiresAt, setSessionExpiresAt] = useState<number | null>(null);
  const [sessionNotice, setSessionNotice] = useState<string | null>(null);
  const [checkingSession, setCheckingSession] = useState<boolean>(true);

  const [activeTab, setActiveTab] = useState<ActiveTab>("generator");
  const [products, setProducts] = useState<CatalogProduct[]>([]);
  const [storefrontEnabled, setStorefrontEnabled] = useState<boolean>(true);
  const [orders, setOrders] = useState<DeliveredOrder[]>([]);
  const [loadingSync, setLoadingSync] = useState<boolean>(false);
  const [catalogError, setCatalogError] = useState<string | null>(null);

  const authToken = session?.access_token ?? null;

  const clearSession = useCallback(() => {
    setSession(null);
    setUser(null);
    setSessionExpiresAt(null);
    setProducts([]);
    setOrders([]);
    setCatalogError(null);
    setActiveTab("generator");
  }, []);

  const expireSession = useCallback(
    async (notice?: string) => {
      const tokenSnapshot = session?.access_token ?? null;
      if (tokenSnapshot) {
        fetch("/api/auth/logout", {
          method: "POST",
          headers: { Authorization: `Bearer ${tokenSnapshot}` },
        }).catch(() => null);
      }
      const client = supabase ?? (await ensureSupabaseClient());
      if (client) {
        try {
          await client.auth.signOut();
        } catch {
          // Ignore network errors on sign out
        }
      }
      setSessionNotice(notice ?? SESSION_EXPIRED_NOTICE);
      clearSession();
    },
    [clearSession, session?.access_token],
  );

  const resolveClientSessionExpiry = useCallback(
    (nextSession: Session, explicitExpiresAt?: number | null): number => {
      if (typeof explicitExpiresAt === "number" && Number.isFinite(explicitExpiresAt)) {
        return explicitExpiresAt;
      }
      const metaExp = nextSession.user.app_metadata?.login_session_expires_at;
      if (typeof metaExp === "number" && Number.isFinite(metaExp)) {
        return metaExp;
      }
      const iatMs = getJwtIssuedAtMs(nextSession.access_token);
      return (iatMs ?? Date.now()) + LOGIN_SESSION_TTL_MS;
    },
    [],
  );

  const applyAuthenticatedSession = useCallback(
    (nextSession: Session, explicitExpiresAt?: number | null) => {
      const expiresAt = resolveClientSessionExpiry(nextSession, explicitExpiresAt);
      if (Date.now() >= expiresAt) {
        expireSession(SESSION_EXPIRED_NOTICE);
        return;
      }
      const mappedUser = mapSupabaseSessionToUser(nextSession);
      setSessionNotice(null);
      setSessionExpiresAt(expiresAt);
      setSession(nextSession);
      setUser(mappedUser);
      setActiveTab((prev) => {
        if (prev === "admin" && mappedUser.role !== "admin") return "generator";
        return mappedUser.role === "admin" && prev === "generator" ? "admin" : prev;
      });
      if (supabase && nextSession.user.email) {
        fetchSupabaseWalletBalance(supabase, nextSession.user.email).then((sbBal) => {
          if (typeof sbBal === "number") {
            setUser((prev) =>
              prev && prev.role === "customer" ? { ...prev, balance: sbBal } : prev,
            );
          }
        });
      }
    },
    [expireSession, resolveClientSessionExpiry],
  );

  // Hydrate and subscribe to active Supabase session (verifying 5-minute window on boot)
  useEffect(() => {
    let mounted = true;
    let unsubscribe: (() => void) | undefined;

    (async () => {
      try {
        const client = await ensureSupabaseClient();
        if (!mounted || !client) return;

        const { data } = await client.auth.getSession();
        if (!mounted) return;
        if (data.session) {
          let bootExpiresAt = resolveClientSessionExpiry(data.session);
          let bootValid = Date.now() < bootExpiresAt;

          if (bootValid) {
            try {
              const meRes = await fetch("/api/store/me", {
                headers: { Authorization: `Bearer ${data.session.access_token}` },
              });
              if (meRes.status === 401) {
                bootValid = false;
              } else if (meRes.ok) {
                const meJson = await parseJsonSafe<{ sessionExpiresAt?: number | null }>(meRes);
                if (typeof meJson?.sessionExpiresAt === "number") {
                  bootExpiresAt = meJson.sessionExpiresAt;
                  bootValid = Date.now() < bootExpiresAt;
                }
              }
            } catch {
              // Keep local expiry check if network is briefly unavailable
            }
          }

          if (!mounted) return;
          if (!bootValid) {
            await client.auth.signOut().catch(() => null);
            setSessionNotice(SESSION_EXPIRED_NOTICE);
            clearSession();
          } else {
            applyAuthenticatedSession(data.session, bootExpiresAt);
          }
        }

        const { data: authListener } = client.auth.onAuthStateChange((event, nextSession) => {
          if (!mounted) return;
          if (event === "SIGNED_OUT" || !nextSession) {
            clearSession();
            return;
          }
          if (event === "TOKEN_REFRESHED") {
            // Preserve existing 5-minute window; do not extend expiry on token refresh
            setSession(nextSession);
            return;
          }
          const mapped = mapSupabaseSessionToUser(nextSession);
          setSession(nextSession);
          setUser(mapped);
          fetchSupabaseWalletBalance(client, nextSession.user.email).then((sbBal) => {
            if (mounted && typeof sbBal === "number") {
              setUser((prev) =>
                prev && prev.role === "customer" ? { ...prev, balance: sbBal } : prev,
              );
            }
          });
          if (event === "SIGNED_IN") {
            setActiveTab(mapped.role === "admin" ? "admin" : "generator");
          }
        });
        unsubscribe = () => authListener.subscription.unsubscribe();
      } catch {
        // Leave user unauthenticated on boot failure
      } finally {
        if (mounted) setCheckingSession(false);
      }
    })();

    return () => {
      mounted = false;
      unsubscribe?.();
    };
  }, [applyAuthenticatedSession, clearSession, resolveClientSessionExpiry]);

  // Enforce 5-minute login session auto-logout while active or returning from sleep/tab switch
  useEffect(() => {
    if (!authToken || !sessionExpiresAt) return;

    const checkExpiry = () => {
      if (Date.now() >= sessionExpiresAt) {
        expireSession(SESSION_EXPIRED_NOTICE);
      }
    };

    const remainingMs = sessionExpiresAt - Date.now();
    if (remainingMs <= 0) {
      checkExpiry();
      return;
    }

    const timeoutId = setTimeout(checkExpiry, remainingMs + 50);
    const intervalId = setInterval(checkExpiry, 1000);
    const handleVisibilityOrFocus = () => {
      if (document.visibilityState === "visible") {
        checkExpiry();
      }
    };

    window.addEventListener("focus", handleVisibilityOrFocus);
    document.addEventListener("visibilitychange", handleVisibilityOrFocus);

    return () => {
      clearTimeout(timeoutId);
      clearInterval(intervalId);
      window.removeEventListener("focus", handleVisibilityOrFocus);
      document.removeEventListener("visibilitychange", handleVisibilityOrFocus);
    };
  }, [authToken, sessionExpiresAt, expireSession]);

  const syncStoreData = useCallback(
    async (forceCatalog = false) => {
      if (!authToken) return;
      setLoadingSync(true);
      setCatalogError(null);

      try {
        const headers = {
          Authorization: `Bearer ${authToken}`,
          "Content-Type": "application/json",
        };

        const [meRes, catRes, ordRes] = await Promise.all([
          fetch("/api/store/me", { headers: { Authorization: `Bearer ${authToken}` } }),
          fetch("/api/store/catalog", {
            method: "POST",
            headers,
            body: JSON.stringify({ force: forceCatalog }),
          }),
          fetch("/api/store/orders", { headers: { Authorization: `Bearer ${authToken}` } }),
        ]);

        if (meRes.status === 401 || catRes.status === 401 || ordRes.status === 401) {
          const failedRes = meRes.status === 401 ? meRes : catRes.status === 401 ? catRes : ordRes;
          const errJson = await parseJsonSafe<{ code?: string; message?: string }>(failedRes);
          if (errJson?.code === "SESSION_EXPIRED") {
            await expireSession(errJson.message ?? SESSION_EXPIRED_NOTICE);
            return;
          }
          const sbClient = supabase ?? (await ensureSupabaseClient());
          if (sbClient) {
            const { error: sbErr } = await sbClient.auth.getUser();
            if (sbErr) {
              await sbClient.auth.signOut();
              clearSession();
              return;
            }
          }
          setCatalogError("Storefront backend could not verify this session.");
          return;
        }

        const meData = await parseJsonSafe<{
          status: string;
          sessionExpiresAt?: number | null;
          user?: AuthUser;
        }>(meRes);
        if (typeof meData?.sessionExpiresAt === "number") {
          setSessionExpiresAt(meData.sessionExpiresAt);
          if (Date.now() >= meData.sessionExpiresAt) {
            await expireSession(SESSION_EXPIRED_NOTICE);
            return;
          }
        }
        let nextUser: AuthUser | null =
          meData?.status === "success" && meData.user ? meData.user : null;

        if (session?.user?.email && (nextUser?.role ?? user?.role) !== "admin") {
          const sbClient = supabase ?? (await ensureSupabaseClient());
          if (sbClient) {
            const sbBal = await fetchSupabaseWalletBalance(sbClient, session.user.email);
            if (typeof sbBal === "number") {
              nextUser = nextUser
                ? { ...nextUser, balance: sbBal }
                : user
                  ? { ...user, balance: sbBal }
                  : null;
            }
          }
        }

        if (nextUser) {
          setUser(nextUser);
        }

        const catData = await parseJsonSafe<CatalogResponse>(catRes);
        if (catData && typeof catData.storefrontEnabled === "boolean") {
          setStorefrontEnabled(catData.storefrontEnabled);
        }

        if (catData?.status === "success" && Array.isArray(catData.products)) {
          setProducts(catData.products);
        } else {
          setProducts([]);
          setCatalogError(
            catData?.message ?? "Storefront catalog service is currently unavailable.",
          );
        }

        const ordData = await parseJsonSafe<{ status: string; orders?: DeliveredOrder[] }>(ordRes);
        if (ordData?.status === "success" && Array.isArray(ordData.orders)) {
          setOrders(ordData.orders);
        }
      } catch {
        setCatalogError("Unable to reach storefront catalog service.");
      } finally {
        setLoadingSync(false);
      }
    },
    [authToken, clearSession, expireSession],
  );

  useEffect(() => {
    if (authToken) {
      syncStoreData(false);
    }
  }, [authToken, syncStoreData]);

  const handleSignOut = async () => {
    if (authToken) {
      fetch("/api/auth/logout", {
        method: "POST",
        headers: { Authorization: `Bearer ${authToken}` },
      }).catch(() => null);
    }
    const client = supabase ?? (await ensureSupabaseClient());
    if (client) {
      try {
        await client.auth.signOut();
      } catch {
        // Ignore network errors on sign out
      }
    }
    setSessionNotice(null);
    clearSession();
  };

  if (checkingSession) {
    return (
      <div className="min-h-screen bg-black text-white flex items-center justify-center px-4">
        <div className="w-10 h-10 rounded-full border-[3px] border-[#00FF38]/20 border-t-[#00FF38] animate-spin" />
      </div>
    );
  }

  if (!authToken || !user) {
    return (
      <SecurityValidationScreen
        sessionNotice={sessionNotice}
        onAuthenticated={(nextSession, nextExpiresAt) => {
          applyAuthenticatedSession(nextSession, nextExpiresAt);
        }}
      />
    );
  }

  const handleOrderCompleted = (order: DeliveredOrder, updatedBalance?: number) => {
    setOrders((prev) => [order, ...prev.filter((item) => item.id !== order.id)]);
    if (typeof updatedBalance === "number") {
      setUser((prev) => (prev ? { ...prev, balance: updatedBalance } : prev));
    }
  };

  const navItems: Array<{ id: ActiveTab; label: string }> =
    user.role === "admin"
      ? [
          { id: "generator", label: "Key Generator" },
          { id: "orders", label: "My Keys" },
          { id: "admin", label: "Admin Panel" },
        ]
      : [
          { id: "generator", label: "Key Generator" },
          { id: "orders", label: "My Keys" },
        ];

  return (
    <div className="min-h-screen w-full flex flex-col bg-[#06030C] text-white overflow-x-hidden">
      {/* Three-Zone Top Bar in Purple Obsidian-Fuchsia */}
      <header className="bg-[#0B0516] border-b border-fuchsia-500/30 sticky top-0 z-30 w-full">
        <div className="max-w-6xl mx-auto px-3 sm:px-6 h-16 flex items-center justify-between gap-2 sm:gap-6">
          <a
            href="#generator"
            onClick={(e) => {
              e.preventDefault();
              setActiveTab("generator");
            }}
            className="inline-flex items-center gap-2 sm:gap-3 cursor-pointer min-w-0 flex-1 md:flex-none"
          >
            <span className="w-8 h-8 sm:w-9 sm:h-9 rounded-xl bg-gradient-to-br from-fuchsia-500 to-pink-600 flex items-center justify-center shadow-sm shrink-0">
              <Crown className="w-4 h-4 text-white" />
            </span>
            <span className="font-display text-xs sm:text-base font-bold tracking-tight text-white truncate">
              REZZEXLICENCEDASHBOARD
            </span>
          </a>

          <nav aria-label="Dashboard sections" className="hidden md:flex items-center gap-6 shrink-0">
            {navItems.map((item) => {
              const isActive = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setActiveTab(item.id)}
                  className={`py-1 text-sm font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer border-b-2 ${
                    isActive
                      ? "text-white border-fuchsia-500"
                      : "text-slate-400 border-transparent hover:text-white"
                  }`}
                >
                  {item.label}
                </button>
              );
            })}
          </nav>

          <div className="flex items-center gap-1.5 sm:gap-3 shrink-0">
            <div
              title={`Signed in as ${user.username}`}
              className="inline-flex items-center gap-1.5 sm:gap-2 px-2 sm:px-3 py-1.5 rounded-full bg-[#09150A] border border-[#00FF38]/55 text-[11px] sm:text-xs font-mono tabular-nums font-semibold text-[#00FF38] whitespace-nowrap shrink-0"
            >
              <Wallet className="w-3.5 h-3.5 shrink-0" />
              <span>${user.balance.toFixed(2)} USDT</span>
            </div>

            <button
              type="button"
              onClick={() => syncStoreData(true)}
              disabled={loadingSync}
              aria-label="Sync Catalog"
              className="inline-flex items-center gap-1.5 px-2.5 sm:px-3 py-1.5 text-xs font-semibold text-white bg-[#170B2B] border border-fuchsia-500/35 hover:bg-[#221140] rounded-xl transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-60"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loadingSync ? "animate-spin" : ""}`} />
              <span className="hidden sm:inline">Sync</span>
            </button>

            <button
              type="button"
              onClick={handleSignOut}
              aria-label="Sign Out"
              className="inline-flex items-center gap-1.5 px-2.5 sm:px-3 py-1.5 text-xs font-semibold text-slate-200 bg-[#170B2B] border border-fuchsia-500/25 hover:bg-[#221140] rounded-xl transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <LogOut className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">Sign Out</span>
            </button>
          </div>
        </div>

        <nav
          aria-label="Mobile sections"
          className="md:hidden border-t border-fuchsia-500/20 px-3 py-2 flex items-center justify-between gap-2 min-w-0"
        >
          <div className="flex items-center gap-4 min-w-0 overflow-x-auto">
            {navItems.map((item) => {
              const isActive = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setActiveTab(item.id)}
                  className={`py-1 text-xs font-medium whitespace-nowrap shrink-0 cursor-pointer ${
                    isActive ? "text-fuchsia-300 font-semibold" : "text-slate-400"
                  }`}
                >
                  {item.label}
                </button>
              );
            })}
          </div>
          <span className="text-[11px] font-mono text-slate-400 truncate max-w-[100px] shrink-0">
            {user.username}
          </span>
        </nav>
      </header>

      <main className="flex-1 max-w-6xl w-full min-w-0 mx-auto px-3 sm:px-6 py-6 sm:py-8">
        {activeTab === "generator" && (
          <KeyGeneratorView
            loadingCatalog={loadingSync}
            catalogError={catalogError}
            storefrontEnabled={storefrontEnabled}
            products={products}
            authToken={authToken}
            user={user}
            onRefreshCatalog={() => syncStoreData(true)}
            onOrderCompleted={handleOrderCompleted}
            onUnauthorized={(reason) => (reason ? expireSession(reason) : handleSignOut())}
          />
        )}

        {activeTab === "orders" && (
          <OrderLedgerView
            orders={orders}
            onBrowseGenerator={() => setActiveTab("generator")}
          />
        )}

        {activeTab === "admin" && user.role === "admin" && (
          <AdminPanelView
            authToken={authToken}
            onUnauthorized={(reason) => (reason ? expireSession(reason) : handleSignOut())}
            onCatalogChanged={() => syncStoreData(true)}
            onBalanceChanged={(nextBalance) => {
              if (typeof nextBalance === "number") {
                setUser((prev) => (prev ? { ...prev, balance: nextBalance } : prev));
              } else {
                syncStoreData(false);
              }
            }}
          />
        )}
      </main>
    </div>
  );
}
