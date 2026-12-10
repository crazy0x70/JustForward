/** Shared by the router, intent prefetch and production HTML preloads. */
export const clientRoutes = [
  { path: "/login", page: "Login", dashboard: false },
  { path: "/", page: "Home", dashboard: true },
  { path: "/hosts", page: "Hosts", dashboard: true, admin: true },
  { path: "/tunnels", page: "Tunnels", dashboard: true },
  { path: "/rules", page: "Rules", dashboard: true },
  { path: "/operations", page: "Operations", dashboard: true, admin: true },
  { path: "/users", page: "Users", dashboard: true, admin: true },
  { path: "/looking-glass", page: "LookingGlass", dashboard: true, admin: true },
  { path: "/settings", page: "Settings", dashboard: true, admin: true },
] as const;

export type ClientPage = (typeof clientRoutes)[number]["page"];

export function resolveClientRoute(location: string) {
  const path = location.split(/[?#]/, 1)[0];
  return clientRoutes.find(route => path === route.path);
}

export function canPrefetchClientRoute(location: string, role?: string) {
  const route = resolveClientRoute(location);
  return !!route && (!route.dashboard || !!role) && (!("admin" in route) || role === "admin");
}
