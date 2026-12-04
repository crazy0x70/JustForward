import { KumoLocaleProvider, KumoPortalProvider } from "@cloudflare/kumo/utils";
import { Toasty } from "@cloudflare/kumo/components/toast";
import { kumoToastManager } from "@/lib/localizedToast";
import { useOverlayContainer } from "@/components/ui/overlay-root";
import { t } from "@/i18n";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ConfirmDialogProvider } from "@/components/ui/confirm-dialog";
import { useAuth } from "@/_core/hooks/useAuth";
import type { ComponentType } from "react";
import { Suspense, lazy, useEffect } from "react";
import { clearSidebarPresentation } from "@/lib/sidebarPresentation";
import { trpc } from "@/lib/trpc";
import NotFound from "@/pages/NotFound";
import { Redirect, Route, Switch, useLocation } from "wouter";
import ErrorBoundary from "./components/ErrorBoundary";
import MotionPolicy from "./components/MotionPolicy";
import { ThemeProvider } from "./contexts/ThemeContext";
import PersonalizationLayer from "./components/PersonalizationLayer";
import RoutePage, { RoutePagePlaceholder } from "./components/RoutePage";
import { resolveClientRoute, type ClientPage } from "@shared/clientRoutes";
import DatabaseHealthGate from "./components/DatabaseHealthGate";
import PanelStartView from "./components/PanelStartView";
import RuleTaskNotifications from "./components/RuleTaskNotifications";

const DashboardLayout = lazy(() => import("./components/DashboardLayout"));
const ForcePasswordChange = lazy(() => import("./components/ForcePasswordChange"));

function pageComponent(page: ClientPage) {
  return (props: Record<string, any>) => <RoutePage page={page} pageProps={props} />;
}

const HomePage = pageComponent("Home");
const OperationsPage = pageComponent("Operations");
const HostsPage = pageComponent("Hosts");
const LoginPage = pageComponent("Login");
const LookingGlassPage = pageComponent("LookingGlass");
const RulesPage = pageComponent("Rules");
const SettingsPage = pageComponent("Settings");
const TunnelsPage = pageComponent("Tunnels");
const UsersPage = pageComponent("Users");

type RoutableComponent = ComponentType<any>;

function routeComponent(Component: RoutableComponent) {
  return () => <Component />;
}

function AdminRoute({ component: Component }: { component: RoutableComponent }) {
  const { user, loading } = useAuth();
  if (loading) return <PanelStartView />;
  if (!user) return <Redirect to="/login" />;
  if (user.role !== "admin") return <Redirect to="/" />;
  return <Component />;
}

function LookingGlassRoute() {
  const { user, loading } = useAuth();
  const settingsQuery = trpc.system.getSettings.useQuery(undefined, {
    enabled: !!user && !(user as any).mustChangePassword,
    retry: false,
    refetchOnWindowFocus: false,
  });

  if (loading) return <PanelStartView />;
  if (!user) return <Redirect to="/login" />;
  if (user.role === "admin") return <LookingGlassPage />;
  if (settingsQuery.isLoading && !settingsQuery.data) return <RoutePagePlaceholder />;
  const enabled = (settingsQuery.data as any)?.lookingGlassUserEnabled === true
    || (settingsQuery.data as any)?.lookingGlassUserEnabled === "true";
  if (!enabled) return <Redirect to="/" />;
  return <LookingGlassPage />;
}

function Router() {
  const [location] = useLocation();
  const { user, loading } = useAuth();
  useEffect(() => { if (!loading && !user) clearSidebarPresentation(); }, [loading, user]);
  const route = resolveClientRoute(location);
  if (loading && route?.dashboard) return <PanelStartView />;
  if (!loading && user && Boolean((user as any).mustChangePassword)) {
    return (
      <Suspense fallback={<PanelStartView />}>
        <ForcePasswordChange />
      </Suspense>
    );
  }
  if (!loading && !user && route?.dashboard) return <Redirect to="/login" />;
  const content = (
    <Switch>
      <Route path="/setup">{() => <Redirect to={user ? "/" : "/login"} />}</Route>
      <Route path="/login">{routeComponent(LoginPage)}</Route>
      <Route path="/">{routeComponent(HomePage)}</Route>
      <Route path="/hosts">{() => <AdminRoute component={HostsPage} />}</Route>
      <Route path="/rules">{routeComponent(RulesPage)}</Route>
      <Route path="/looking-glass" component={LookingGlassRoute} />
      <Route path="/tunnels">{routeComponent(TunnelsPage)}</Route>
      <Route path="/users">{() => <AdminRoute component={UsersPage} />}</Route>
      <Route path="/settings">{() => <AdminRoute component={SettingsPage} />}</Route>
      <Route path="/operations">{() => <AdminRoute component={OperationsPage} />}</Route>
      <Route path="/404" component={NotFound} />
      <Route component={NotFound} />
    </Switch>
  );
  return user && route?.dashboard
    ? <Suspense fallback={<PanelStartView />}><DashboardLayout key={String(user.id) + ":" + user.role}>{content}</DashboardLayout></Suspense>
    : content;
}

function App() {
  const overlayContainer = useOverlayContainer();
  const kumoTranslations = {
    label: {
      optional: t("可选"),
      tooltip: t("更多信息"),
    },
    layerDialog: {
      close: t("关闭"),
      cancel: t("取消"),
    },
  };

  return (
    <ErrorBoundary>
      <MotionPolicy>
        <ThemeProvider defaultTheme="dark">
          <KumoLocaleProvider translations={kumoTranslations}>
            <KumoPortalProvider container={overlayContainer ?? null}>
              <Toasty toastManager={kumoToastManager}>
                <TooltipProvider>
                  <ConfirmDialogProvider>
                    <DatabaseHealthGate>
                      <PersonalizationLayer />
                      <RuleTaskNotifications />
                      <Router />
                    </DatabaseHealthGate>
                  </ConfirmDialogProvider>
                </TooltipProvider>
              </Toasty>
            </KumoPortalProvider>
          </KumoLocaleProvider>
        </ThemeProvider>
      </MotionPolicy>
    </ErrorBoundary>
  );
}

export default App;
