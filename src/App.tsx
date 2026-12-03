import { useCallback, useEffect, useState } from "react";
import { Crown, LogOut, RefreshCw, Wallet } from "lucide-react";
import { AdminPanelView } from "./components/AdminPanelView";
import { KeyGeneratorView } from "./components/KeyGeneratorView";
import { OrderLedgerView } from "./components/OrderLedgerView";
import { SecurityValidationScreen } from "./components/SecurityValidationScreen";
import type {
  AuthUser,
  CatalogProduct,
  CatalogResponse,
  DeliveredOrder,
} from "./types/reseller";

type ActiveTab = "generator" | "orders" | "admin";

export default function App() {
  const [authToken, setAuthToken] = useState<string | null>(null);
  const [user, setUser] = useState<AuthUser | null>(null);

  const [activeTab, setActiveTab] = useState<ActiveTab>("generator");
  const [products, setProducts] = useState<CatalogProduct[]>([]);
  const [storefrontEnabled, setStorefrontEnabled] = useState<boolean>(true);
  const [orders, setOrders] = useState<DeliveredOrder[]>([]);
  const [loadingSync, setLoadingSync] = useState<boolean>(false);
  const [catalogError, setCatalogError] = useState<string | null>(null);

  const clearSession = useCallback(() => {
    setAuthToken(null);
    setUser(null);
    setProducts([]);
    setOrders([]);
    setActiveTab("generator");
  }, []);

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
          clearSession();
          return;
        }

        const meData = (await meRes.json()) as { status: string; user?: AuthUser };
        if (meData.status === "success" && meData.user) {
          setUser(meData.user);
        }

        const catData = (await catRes.json()) as CatalogResponse;
        if (typeof catData.storefrontEnabled === "boolean") {
          setStorefrontEnabled(catData.storefrontEnabled);
        }

        if (catData.status === "success" && Array.isArray(catData.products)) {
          setProducts(catData.products);
        } else {
          setProducts([]);
          setCatalogError(catData.message ?? "Unable to load product panels.");
        }

        const ordData = (await ordRes.json()) as { status: string; orders?: DeliveredOrder[] };
        if (ordData.status === "success" && Array.isArray(ordData.orders)) {
          setOrders(ordData.orders);
        }
      } catch {
        setCatalogError("Failed to connect to the storefront server.");
      } finally {
        setLoadingSync(false);
      }
    },
    [authToken, clearSession],
  );

  useEffect(() => {
    if (authToken) {
      syncStoreData(false);
    }
  }, [authToken, syncStoreData]);

  const handleSignOut = async () => {
    if (authToken) {
      try {
        await fetch("/api/auth/logout", {
          method: "POST",
          headers: { Authorization: `Bearer ${authToken}` },
        });
      } catch {
        // Ignore network errors on sign out
      }
    }
    clearSession();
  };

  if (!authToken || !user) {
    return (
      <SecurityValidationScreen
        onAuthenticated={(newToken, loggedInUser) => {
          setAuthToken(newToken);
          setUser(loggedInUser);
          setActiveTab(loggedInUser.role === "admin" ? "admin" : "generator");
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
    <div className="min-h-screen flex flex-col bg-[#06030C] text-white">
      {/* Three-Zone Top Bar in Purple Obsidian-Fuchsia */}
      <header className="bg-[#0B0516] border-b border-fuchsia-500/30 sticky top-0 z-30">
        <div className="max-w-6xl mx-auto px-4 sm:px-6 h-16 flex items-center justify-between gap-4 sm:gap-8">
          <a
            href="#generator"
            onClick={(e) => {
              e.preventDefault();
              setActiveTab("generator");
            }}
            className="inline-flex items-center gap-3 whitespace-nowrap shrink-0 cursor-pointer min-w-0"
          >
            <span className="w-9 h-9 rounded-xl bg-gradient-to-br from-fuchsia-500 to-pink-600 flex items-center justify-center shadow-sm shrink-0">
              <Crown className="w-4 h-4 text-white" />
            </span>
            <span className="font-display text-sm sm:text-base font-bold tracking-tight text-white truncate">
              REZZEXLICENCEDASHBOARD
            </span>
          </a>

          <nav aria-label="Dashboard sections" className="hidden md:flex items-center gap-6">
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

          <div className="flex items-center gap-2 sm:gap-3 shrink-0">
            <div
              title={`Signed in as ${user.username}`}
              className="inline-flex items-center gap-2 px-3 py-1.5 rounded-full bg-[#09150A] border border-[#00FF38]/55 text-xs font-mono tabular-nums font-semibold text-[#00FF38] whitespace-nowrap shrink-0"
            >
              <Wallet className="w-3.5 h-3.5 shrink-0" />
              <span>${user.balance.toFixed(2)} USDT</span>
            </div>

            <button
              type="button"
              onClick={() => syncStoreData(true)}
              disabled={loadingSync}
              aria-label="Sync Catalog"
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-[#170B2B] border border-fuchsia-500/35 hover:bg-[#221140] rounded-xl transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-60"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loadingSync ? "animate-spin" : ""}`} />
              <span className="hidden sm:inline">Sync</span>
            </button>

            <button
              type="button"
              onClick={handleSignOut}
              aria-label="Sign Out"
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-slate-200 bg-[#170B2B] border border-fuchsia-500/25 hover:bg-[#221140] rounded-xl transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <LogOut className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">Sign Out</span>
            </button>
          </div>
        </div>

        <nav
          aria-label="Mobile sections"
          className="md:hidden border-t border-fuchsia-500/20 px-4 py-2 flex items-center justify-between gap-4"
        >
          <div className="flex items-center gap-4">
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
          <span className="text-[11px] font-mono text-slate-400 truncate">{user.username}</span>
        </nav>
      </header>

      <main className="flex-1 max-w-6xl w-full mx-auto px-4 sm:px-6 py-8">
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
            onUnauthorized={clearSession}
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
            onUnauthorized={clearSession}
            onCatalogChanged={() => syncStoreData(true)}
          />
        )}
      </main>
    </div>
  );
}
