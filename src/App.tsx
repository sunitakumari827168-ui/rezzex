import { useCallback, useEffect, useState } from "react";
import type { Session } from "@supabase/supabase-js";
import { Crown, KeyRound, LogOut, Megaphone, Plus, RefreshCw, Wallet, X } from "lucide-react";
import { AccountModal } from "./components/AccountModal";
import { AdminPanelView } from "./components/AdminPanelView";
import { BuyDollarsModal } from "./components/BuyDollarsModal";
import { CustomerApiView, TierBadge } from "./components/CustomerApiView";
import { KeyGeneratorView } from "./components/KeyGeneratorView";
import { OrderLedgerView } from "./components/OrderLedgerView";
import { ResellerTierShowcase } from "./components/ResellerTierShowcase";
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
  SiteAnnouncement,
} from "./types/reseller";

type ActiveTab = "generator" | "orders" | "api" | "admin";

// Supabase login is active and required before accessing the dashboard.
const LOGIN_BYPASS_ENABLED = false;

const LOGIN_SESSION_TTL_MS = 5 * 60 * 1000;
const ORDER_RETENTION_MS = 45 * 24 * 60 * 60 * 1000;
const SESSION_EXPIRED_NOTICE = "Your 5-minute login session has expired. Please sign in again.";
const ANNOUNCEMENT_DISMISS_KEY = "rezzex_dismissed_announcement";

function getAnnouncementToneClasses(tone: SiteAnnouncement["tone"], isPopup: boolean): string {
  switch (tone) {
    case "success":
      return isPopup
        ? "border-emerald-500/50 bg-[#0A1710] text-emerald-100"
        : "border-emerald-500/40 bg-emerald-950/70 text-emerald-100";
    case "warning":
      return isPopup
        ? "border-amber-500/50 bg-[#1A1306] text-amber-100"
        : "border-amber-500/40 bg-amber-950/70 text-amber-100";
    case "urgent":
      return isPopup
        ? "border-red-500/55 bg-[#1C080C] text-red-100"
        : "border-red-500/45 bg-red-950/75 text-red-100";
    default:
      return isPopup
        ? "border-fuchsia-500/50 bg-[#0E071B] text-fuchsia-100"
        : "border-fuchsia-500/35 bg-[#160A2B] text-fuchsia-100";
  }
}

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
  const [showAccountModal, setShowAccountModal] = useState<boolean>(false);
  const [passwordRecoveryMode, setPasswordRecoveryMode] = useState<boolean>(false);
  const [announcement, setAnnouncement] = useState<SiteAnnouncement | null>(null);
  const [dismissedAnnouncementAt, setDismissedAnnouncementAt] = useState<string>(() => {
    try {
      return window.localStorage.getItem(ANNOUNCEMENT_DISMISS_KEY) ?? "";
    } catch {
      return "";
    }
  });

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

  // Hydrate Supabase session & listen for password recovery links
  useEffect(() => {
    if (LOGIN_BYPASS_ENABLED) {
      setCheckingSession(false);
      return;
    }
    let mounted = true;
    let unsubscribe: (() => void) | null = null;
    (async () => {
      try {
        const client = await ensureSupabaseClient();
        if (!mounted || !client) return;
        const { data: subData } = client.auth.onAuthStateChange((event, nextSession) => {
          if (!mounted) return;
          if (event === "PASSWORD_RECOVERY" && nextSession) {
            applyAuthenticatedSession(nextSession);
            setPasswordRecoveryMode(true);
            setShowAccountModal(true);
          }
        });
        unsubscribe = () => subData.subscription.unsubscribe();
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
      unsubscribe?.();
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
        const [meRes, catRes, ordRes, annRes] = await Promise.all([
          fetch("/api/store/me", { headers: { Authorization: `Bearer ${authToken}` } }),
          fetch("/api/store/catalog", {
            method: "POST",
            headers,
            body: JSON.stringify({ force: forceCatalog }),
          }),
          fetch("/api/store/orders", { headers: { Authorization: `Bearer ${authToken}` } }),
          fetch("/api/store/announcement"),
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

        const annData = await parseJsonSafe<{ status: string; announcement?: SiteAnnouncement }>(
          annRes,
        );
        if (annData?.status === "success" && annData.announcement) {
          setAnnouncement(annData.announcement);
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
          setDismissedAnnouncementAt("");
          try {
            window.localStorage.removeItem(ANNOUNCEMENT_DISMISS_KEY);
          } catch {
            // Storage unavailable
          }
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
          { id: "api", label: "API Access" },
          { id: "admin", label: "Admin Panel" },
        ]
      : [
          { id: "generator", label: "Key Generator" },
          { id: "orders", label: "My Keys" },
          { id: "api", label: "API Access" },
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
              <>
                <button
                  type="button"
                  onClick={() => {
                    setPasswordRecoveryMode(false);
                    setShowAccountModal(true);
                  }}
                  title="Change Password"
                  aria-label="Account and Password"
                  className="inline-flex items-center justify-center p-1.5 sm:px-2.5 sm:py-1.5 text-xs font-semibold text-fuchsia-200 bg-[#170B2B] border border-fuchsia-500/30 hover:bg-[#221140] rounded-xl transition-colors shrink-0 cursor-pointer"
                >
                  <KeyRound className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => void handleSignOut()}
                  aria-label="Sign Out"
                  className="inline-flex items-center gap-1.5 px-2.5 sm:px-3 py-1.5 text-xs font-semibold text-slate-200 bg-[#170B2B] border border-fuchsia-500/25 hover:bg-[#221140] rounded-xl transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <LogOut className="w-3.5 h-3.5" />
                  <span className="hidden sm:inline">Sign Out</span>
                </button>
              </>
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
          <div className="flex items-center gap-1.5 shrink-0">
            <TierBadge tier={activeUser.tier} compact />
            <span className="text-[11px] font-mono text-slate-400 truncate max-w-[80px]">
              {activeUser.username}
            </span>
          </div>
        </nav>
      </header>

      {announcement?.enabled &&
        announcement.message.trim() &&
        announcement.mode === "banner" &&
        dismissedAnnouncementAt !== announcement.updatedAt && (
          <div
            className={`w-full border-b px-3 sm:px-6 py-2.5 ${getAnnouncementToneClasses(announcement.tone, false)}`}
          >
            <div className="max-w-6xl mx-auto flex items-center justify-between gap-3">
              <div className="flex items-center gap-2 min-w-0 text-xs sm:text-sm font-medium">
                <Megaphone className="w-4 h-4 shrink-0" />
                <span className="break-words">{announcement.message}</span>
              </div>
              <button
                type="button"
                aria-label="Dismiss announcement"
                onClick={() => {
                  setDismissedAnnouncementAt(announcement.updatedAt);
                  try {
                    window.localStorage.setItem(ANNOUNCEMENT_DISMISS_KEY, announcement.updatedAt);
                  } catch {
                    // Ignore storage errors
                  }
                }}
                className="p-1 opacity-75 hover:opacity-100 shrink-0 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>
        )}

      <main className="flex-1 max-w-6xl w-full min-w-0 mx-auto px-3 sm:px-6 py-6 sm:py-8">
        {activeTab === "generator" && (
          <div className="space-y-6">
            <ResellerTierShowcase
              user={activeUser}
              onOpenDeposit={() => setShowBuyModal(true)}
              onOpenApi={() => setActiveTab("api")}
            />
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
          </div>
        )}

        {activeTab === "orders" && (
          <OrderLedgerView
            orders={orders}
            onBrowseGenerator={() => setActiveTab("generator")}
          />
        )}

        {activeTab === "api" && (
          <CustomerApiView
            authToken={authToken ?? ""}
            user={activeUser}
            onOpenBuyModal={() => setShowBuyModal(true)}
            onUnauthorized={(reason) => (reason ? void expireSession(reason) : void handleSignOut())}
          />
        )}

        {activeTab === "admin" && activeUser.role === "admin" && (
          <AdminPanelView
            authToken={authToken ?? ""}
            onUnauthorized={(reason) => (reason ? void expireSession(reason) : void handleSignOut())}
            onCatalogChanged={() => void syncStoreData(true)}
            onAnnouncementChanged={(next) => setAnnouncement(next)}
            onBalanceChanged={(nextBalance) => {
              if (typeof nextBalance === "number") {
                setUser((prev) => {
                  if (!prev || prev.balance === nextBalance) return prev;
                  return { ...prev, balance: nextBalance };
                });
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
          void syncStoreData(false);
        }}
        onUnauthorized={(reason) => (reason ? void expireSession(reason) : void handleSignOut())}
      />

      <AccountModal
        open={showAccountModal}
        user={activeUser}
        recoveryNotice={passwordRecoveryMode}
        onClose={() => {
          setShowAccountModal(false);
          setPasswordRecoveryMode(false);
        }}
      />

      {announcement?.enabled &&
        announcement.message.trim() &&
        announcement.mode === "popup" &&
        dismissedAnnouncementAt !== announcement.updatedAt && (
          <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4">
            <div
              className={`w-full max-w-md border rounded-2xl p-6 space-y-4 shadow-2xl ${getAnnouncementToneClasses(announcement.tone, true)}`}
            >
              <div className="flex items-start justify-between gap-3">
                <div className="flex items-center gap-2.5">
                  <div className="w-9 h-9 rounded-xl bg-white/10 flex items-center justify-center shrink-0">
                    <Megaphone className="w-4 h-4" />
                  </div>
                  <h3 className="font-display text-lg font-bold">Announcement</h3>
                </div>
                <button
                  type="button"
                  aria-label="Close announcement"
                  onClick={() => {
                    setDismissedAnnouncementAt(announcement.updatedAt);
                    try {
                      window.localStorage.setItem(ANNOUNCEMENT_DISMISS_KEY, announcement.updatedAt);
                    } catch {
                      // Ignore storage errors
                    }
                  }}
                  className="p-1 opacity-75 hover:opacity-100 cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
              <p className="text-sm leading-relaxed whitespace-pre-wrap break-words opacity-95">
                {announcement.message}
              </p>
              <button
                type="button"
                onClick={() => {
                  setDismissedAnnouncementAt(announcement.updatedAt);
                  try {
                    window.localStorage.setItem(ANNOUNCEMENT_DISMISS_KEY, announcement.updatedAt);
                  } catch {
                    // Ignore storage errors
                  }
                }}
                className="w-full py-2.5 text-xs font-semibold text-white bg-white/15 hover:bg-white/25 border border-white/20 rounded-xl cursor-pointer transition-colors"
              >
                Got it
              </button>
            </div>
          </div>
        )}
    </div>
  );
}
