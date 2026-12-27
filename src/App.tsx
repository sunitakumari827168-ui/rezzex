import { useCallback, useEffect, useState } from "react";
import type { Session } from "@supabase/supabase-js";
import { Crown, LogOut, Plus, RefreshCw, Wallet } from "lucide-react";
import { AdminPanelView } from "./components/AdminPanelView";
import { BuyDollarsModal } from "./components/BuyDollarsModal";
import { KeyGeneratorView } from "./components/KeyGeneratorView";
import { OrderLedgerView } from "./components/OrderLedgerView";
import { SecurityValidationScreen } from "./components/SecurityValidationScreen";
import {
  ensureSupabaseClient,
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

// Supabase login is active and required before accessing the dashboard.
const LOGIN_BYPASS_ENABLED = false;

const LOGIN_SESSION_TTL_MS = 5 * 60 * 1000;
const ORDER_RETENTION_MS = 45 * 24 * 60 * 60 * 1000;
const SESSION_EXPIRED_NOTICE = "Your 5-minute login session has expired. Please sign in again.";

function getOrdersStorageKey(username: string): string {
  return `rezzex_orders_v1_${username.trim().toLowerCase()}`;
}

function pruneAndMergeOrders(list: DeliveredOrder[]): DeliveredOrder[] {
  const cutoff = Date.now() - ORDER_RETENTION_MS;
  const map = new Map<string, DeliveredOrder>();
  for (const order of list) {
    const ts = Date.parse(order.created_at);
    if (!Number.isFinite(ts) || ts < cutoff) continue;
    const id = order.order_id || order.id;
    if (!map.has(id)) map.set(id, order);
  }
  return Array.from(map.values()).sort(
    (a, b) => Date.parse(b.created_at) - Date.parse(a.created_at),
  );
}

function readCachedOrders(username: string): DeliveredOrder[] {
  if (!username) return [];
  try {
    const raw = window.localStorage.getItem(getOrdersStorageKey(username));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const pruned = pruneAndMergeOrders(parsed as DeliveredOrder[]);
    window.localStorage.setItem(getOrdersStorageKey(username), JSON.stringify(pruned));
    return pruned;
  } catch {
    return [];
  }
}

function writeCachedOrders(username: string, orders: DeliveredOrder[]): void {
  if (!username) return;
  try {
    const pruned = pruneAndMergeOrders(orders);
    window.localStorage.setItem(getOrdersStorageKey(username), JSON.stringify(pruned));
  } catch {
    // Ignore storage quota errors
  }
}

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
  const [user, setUser] = useState<AuthUser | null>(
    LOGIN_BYPASS_ENABLED ? { username: "admin", role: "admin", balance: 0 } : null,
  );
  const [sessionExpiresAt, setSessionExpiresAt] = useState<number | null>(null);
  const [sessionNotice, setSessionNotice] = useState<string | null>(null);
  const [checkingSession, setCheckingSession] = useState<boolean>(!LOGIN_BYPASS_ENABLED);

  const [activeTab, setActiveTab] = useState<ActiveTab>("generator");
  const [products, setProducts] = useState<CatalogProduct[]>([]);
  const [storefrontEnabled, setStorefrontEnabled] = useState<boolean>(true);
  const [orders, setOrders] = useState<DeliveredOrder[]>([]);
  const [loadingSync, setLoadingSync] = useState<boolean>(false);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [showBuyModal, setShowBuyModal] = useState<boolean>(false);

  const authToken = LOGIN_BYPASS_ENABLED ? "bypass" : (session?.access_token ?? null);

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
      if (LOGIN_BYPASS_ENABLED) return;
      if (authToken) {
        fetch("/api/auth/logout", {
          method: "POST",
          headers: { Authorization: `Bearer ${authToken}` },
        }).catch(() => null);
      }
      const client = supabase ?? (await ensureSupabaseClient());
      if (client) {
        await client.auth.signOut().catch(() => null);
      }
      setSessionNotice(notice ?? SESSION_EXPIRED_NOTICE);
      clearSession();
    },
    [authToken, clearSession],
  );

  const applyAuthenticatedSession = useCallback(
    (nextSession: Session, explicitExpiresAt?: number | null) => {
      const iatMs = getJwtIssuedAtMs(nextSession.access_token);
      const expiresAt = explicitExpiresAt ?? (iatMs ?? Date.now()) + LOGIN_SESSION_TTL_MS;
      if (Date.now() >= expiresAt) {
        void expireSession(SESSION_EXPIRED_NOTICE);
        return;
      }
      const mapped = mapSupabaseSessionToUser(nextSession);
      setSessionNotice(null);
      setSessionExpiresAt(expiresAt);
      setSession(nextSession);
      setUser(mapped);
      setOrders(readCachedOrders(mapped.username));
      setActiveTab(mapped.role === "admin" ? "admin" : "generator");
    },
    [expireSession],
  );

  // Hydrate Supabase session only when login is enabled
  useEffect(() => {
    if (LOGIN_BYPASS_ENABLED) {
      setCheckingSession(false);
      return;
    }
    let mounted = true;
    (async () => {
      try {
        const client = await ensureSupabaseClient();
        if (!mounted || !client) return;
        const { data } = await client.auth.getSession();
        if (mounted && data.session) {
          applyAuthenticatedSession(data.session);
        }
      } finally {
        if (mounted) setCheckingSession(false);
      }
    })();
    return () => {
      mounted = false;
    };
  }, [applyAuthenticatedSession]);

  // 5-minute auto-logout only when login is enabled
  useEffect(() => {
    if (LOGIN_BYPASS_ENABLED || !authToken || !sessionExpiresAt) return;
    const checkExpiry = () => {
      if (Date.now() >= sessionExpiresAt) {
        void expireSession(SESSION_EXPIRED_NOTICE);
      }
    };
    const intervalId = setInterval(checkExpiry, 1000);
    return () => clearInterval(intervalId);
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

        if (!LOGIN_BYPASS_ENABLED && (meRes.status === 401 || catRes.status === 401)) {
          await expireSession(SESSION_EXPIRED_NOTICE);
          return;
        }

        const meData = await parseJsonSafe<{ status: string; user?: AuthUser }>(meRes);
        const resolvedUsername =
          meData?.status === "success" && meData.user ? meData.user.username : user?.username ?? "";
        if (meData?.status === "success" && meData.user) {
          setUser(meData.user);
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
        const serverOrders =
          ordData?.status === "success" && Array.isArray(ordData.orders) ? ordData.orders : [];
        const cachedOrders = resolvedUsername ? readCachedOrders(resolvedUsername) : [];
        const mergedOrders = pruneAndMergeOrders([...serverOrders, ...cachedOrders]);
        setOrders(mergedOrders);
        if (resolvedUsername) {
          writeCachedOrders(resolvedUsername, mergedOrders);
        }
      } catch {
        setCatalogError("Unable to reach storefront catalog service.");
      } finally {
        setLoadingSync(false);
      }
    },
    [authToken, expireSession, user?.username],
  );

  useEffect(() => {
    if (authToken) {
      void syncStoreData(false);
    }
  }, [authToken, syncStoreData]);

  const handleSignOut = async () => {
    if (LOGIN_BYPASS_ENABLED) return;
    if (authToken) {
      fetch("/api/auth/logout", {
        method: "POST",
        headers: { Authorization: `Bearer ${authToken}` },
      }).catch(() => null);
    }
    const client = supabase ?? (await ensureSupabaseClient());
    if (client) {
      await client.auth.signOut().catch(() => null);
    }
    setSessionNotice(null);
    clearSession();
  };

  if (checkingSession) {
    return (
      <div className="min-h-screen bg-[#06030C] text-white flex items-center justify-center px-4">
        <div className="w-10 h-10 rounded-full border-[3px] border-fuchsia-500/20 border-t-fuchsia-400 animate-spin" />
      </div>
    );
  }

  if (!LOGIN_BYPASS_ENABLED && (!authToken || !user)) {
    return (
      <SecurityValidationScreen
        sessionNotice={sessionNotice}
        onAuthenticated={(nextSession, nextExpiresAt) => {
          applyAuthenticatedSession(nextSession, nextExpiresAt);
        }}
      />
    );
  }

  const activeUser: AuthUser = user ?? { username: "admin", role: "admin", balance: 0 };

  const handleOrderCompleted = (order: DeliveredOrder, updatedBalance?: number) => {
    setOrders((prev) => {
      const next = pruneAndMergeOrders([order, ...prev]);
      writeCachedOrders(activeUser.username, next);
      return next;
    });
    if (typeof updatedBalance === "number") {
      setUser((prev) => (prev ? { ...prev, balance: updatedBalance } : prev));
    }
  };

  const navItems: Array<{ id: ActiveTab; label: string }> =
    activeUser.role === "admin"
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
            <button
              type="button"
              onClick={() => setShowBuyModal(true)}
              title="Buy USDT (₹100 = $4.00)"
              className="inline-flex items-center gap-1.5 sm:gap-2 px-2 sm:px-3 py-1.5 rounded-full bg-[#09150A] border border-[#00FF38]/55 hover:border-[#00FF38] text-[11px] sm:text-xs font-mono tabular-nums font-semibold text-[#00FF38] whitespace-nowrap shrink-0 cursor-pointer transition-colors"
            >
              <Wallet className="w-3.5 h-3.5 shrink-0" />
              <span>${activeUser.balance.toFixed(2)} USDT</span>
            </button>

            <button
              type="button"
              onClick={() => setShowBuyModal(true)}
              title="Add USDT (₹100 = $4.00)"
              aria-label="Buy Dollars"
              className="inline-flex items-center gap-1 px-2.5 sm:px-3 py-1.5 text-[11px] sm:text-xs font-semibold text-white bg-gradient-to-r from-emerald-600 to-green-500 hover:from-emerald-500 hover:to-green-400 rounded-xl transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5 shrink-0" />
              <span>Buy $</span>
            </button>

            <button
              type="button"
              onClick={() => void syncStoreData(true)}
              disabled={loadingSync}
              aria-label="Sync Catalog"
              className="inline-flex items-center gap-1.5 px-2.5 sm:px-3 py-1.5 text-xs font-semibold text-white bg-[#170B2B] border border-fuchsia-500/35 hover:bg-[#221140] rounded-xl transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-60"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loadingSync ? "animate-spin" : ""}`} />
              <span className="hidden sm:inline">Sync</span>
            </button>

            {!LOGIN_BYPASS_ENABLED && (
              <button
                type="button"
                onClick={() => void handleSignOut()}
                aria-label="Sign Out"
                className="inline-flex items-center gap-1.5 px-2.5 sm:px-3 py-1.5 text-xs font-semibold text-slate-200 bg-[#170B2B] border border-fuchsia-500/25 hover:bg-[#221140] rounded-xl transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                <LogOut className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">Sign Out</span>
              </button>
            )}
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
            {activeUser.username}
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
            authToken={authToken ?? ""}
            user={activeUser}
            onRefreshCatalog={() => void syncStoreData(true)}
            onOrderCompleted={handleOrderCompleted}
            onUnauthorized={(reason) => (reason ? void expireSession(reason) : void handleSignOut())}
          />
        )}

        {activeTab === "orders" && (
          <OrderLedgerView
            orders={orders}
            onBrowseGenerator={() => setActiveTab("generator")}
          />
        )}

        {activeTab === "admin" && activeUser.role === "admin" && (
          <AdminPanelView
            authToken={authToken ?? ""}
            onUnauthorized={(reason) => (reason ? void expireSession(reason) : void handleSignOut())}
            onCatalogChanged={() => void syncStoreData(true)}
            onBalanceChanged={(nextBalance) => {
              if (typeof nextBalance === "number") {
                setUser((prev) => (prev ? { ...prev, balance: nextBalance } : prev));
              } else {
                void syncStoreData(false);
              }
            }}
          />
        )}
      </main>

      <BuyDollarsModal
        open={showBuyModal}
        authToken={authToken ?? ""}
        currentBalance={activeUser.balance}
        onClose={() => setShowBuyModal(false)}
        onBalanceCredited={(nextBalance) => {
          setUser((prev) => (prev ? { ...prev, balance: nextBalance } : prev));
        }}
        onUnauthorized={(reason) => (reason ? void expireSession(reason) : void handleSignOut())}
      />
    </div>
  );
}
