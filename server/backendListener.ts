import express, { type Request } from "express";
import { createServer as createHttpServer, type Server as HttpServer } from "http";
import { ENV } from "./env";
import { isDockerRuntime, portManagementMode } from "./runtimeEnv";
import { DEFAULT_TRUST_PROXY } from "./trustProxy";
import {
  databaseRequestErrorHandler,
  databaseUnavailableApiGuard,
  registerDatabaseHealthRoutes,
} from "./databaseHealthRoutes";
import { createBoundedBodyParser } from "./requestBodyParser";
import { agentRouter } from "./agentRoutes";

export const DEFAULT_WEB_PORT = 54321;
export const DEFAULT_BACKEND_PORT = 54322;
export const DOCKER_CONTAINER_WEB_PORT = DEFAULT_WEB_PORT;
export const DOCKER_CONTAINER_BACKEND_PORT = DEFAULT_BACKEND_PORT;

export function isAgentRoutePath(pathname: string): boolean {
  return pathname === "/api/agent"
    || pathname.startsWith("/api/agent/")
    || pathname === "/api/sync"
    || pathname.startsWith("/api/sync/")
    || pathname === "/api/stream"
    || pathname.startsWith("/api/stream/");
}

function normalizeValidPort(value: unknown): number {
  const num = Math.floor(Number(value));
  return Number.isFinite(num) && num >= 1 && num <= 65535 ? num : 0;
}

export { isDockerRuntime } from "./runtimeEnv";

export function canManageListenPorts() {
  if (portManagementMode() === "docker" || isDockerRuntime()) return false;
  return process.platform !== "win32";
}

let activeWebPort = normalizeValidPort(ENV.port) || 54321;
let activeListenHost: string | undefined;
let configuredBackendPort = normalizeValidPort(ENV.backendPort);
let activeBackendServer: HttpServer | null = null;
let activeBackendPort = 0;
let listenerOperationChain: Promise<unknown> = Promise.resolve();

function hasHeaderValue(value: unknown): boolean {
  const raw = Array.isArray(value) ? value[0] : value;
  return String(raw || "").trim().length > 0;
}

export function extractDirectRequestPort(req?: Pick<Request, "headers">): number {
  const headers = req?.headers;
  if (!headers) return 0;
  if (
    hasHeaderValue(headers["x-forwarded-host"])
    || hasHeaderValue(headers["x-forwarded-proto"])
    || hasHeaderValue(headers["x-forwarded-port"])
  ) {
    return 0;
  }
  const rawHost = Array.isArray(headers.host) ? headers.host[0] : headers.host;
  const host = String(rawHost || "").split(",")[0].trim();
  if (!host) return 0;
  const match = host.match(/^\[[^\]]+\]:(\d{1,5})$/) || host.match(/^[^:]+:(\d{1,5})$/);
  if (!match) return 0;
  return normalizeValidPort(match[1]);
}

export function getPublicWebPort(req?: Pick<Request, "headers">) {
  if (isDockerRuntime() && ENV.publicPort > 0) return ENV.publicPort;
  if (isDockerRuntime()) {
    const directPort = extractDirectRequestPort(req);
    if (directPort > 0) return directPort;
    if (ENV.port === 54321 || ENV.port === 3000) return 54321;
  }
  return activeWebPort || ENV.port || 54321;
}

export function getConfiguredBackendPort() {
  return configuredBackendPort;
}

export function getActiveDedicatedBackendPort() {
  return activeBackendPort;
}

export function getPublicBackendPort() {
  if (isDockerRuntime()) {
    if (ENV.publicBackendPort > 0) return ENV.publicBackendPort;
    if (ENV.backendPort > 0) return ENV.backendPort;
    return 0;
  }
  return configuredBackendPort;
}

export function getWebPortManagement(options?: { publicView?: boolean; req?: Pick<Request, "headers"> }) {
  const docker = isDockerRuntime();
  const publicPort = getPublicWebPort(options?.req);
  return {
    enabled: options?.publicView ? false : canManageListenPorts(),
    docker,
    publicPort,
    containerPort: docker ? ENV.port : publicPort,
  };
}

export function getBackendPortManagement(options?: { publicView?: boolean; req?: Pick<Request, "headers"> }) {
  const docker = isDockerRuntime();
  const publicPort = getPublicBackendPort();
  const webPublicPort = getPublicWebPort(options?.req);
  return {
    enabled: options?.publicView ? false : canManageListenPorts(),
    docker,
    publicPort,
    containerPort: docker ? normalizeValidPort(ENV.backendPort) : publicPort,
    sharedWithWebPort: publicPort === 0 || publicPort === webPublicPort,
  };
}

function installBackendSecurityHeaders(app: express.Express) {
  app.disable("x-powered-by");
  app.use((req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
    if (req.secure) res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    next();
  });
}

export function createBackendExpressApp(): express.Express {
  const app = express();
  app.set("trust proxy", DEFAULT_TRUST_PROXY);
  installBackendSecurityHeaders(app);
  registerDatabaseHealthRoutes(app);
  app.use((req, res, next) => {
    if (!isAgentRoutePath(req.path)) {
      res.status(404).json({ error: "Not Found" });
      return;
    }
    next();
  });
  app.use(databaseUnavailableApiGuard);
  app.use(createBoundedBodyParser());
  app.use(agentRouter);
  app.use(databaseRequestErrorHandler);
  app.use((_req, res) => {
    res.status(404).json({ error: "Not Found" });
  });
  return app;
}

function closeHttpServer(server: HttpServer | null): Promise<void> {
  if (!server) return Promise.resolve();
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeIdleConnections?.();
  });
}

function listenOnPort(server: HttpServer, port: number, host?: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: NodeJS.ErrnoException) => {
      server.off("listening", onListening);
      if (error?.code === "EADDRINUSE") {
        reject(new Error(`端口 ${port} 已被占用，请更换端口`));
        return;
      }
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    if (host) server.listen(port, host);
    else server.listen(port);
  });
}

function runSerialized<T>(work: () => Promise<T>): Promise<T> {
  const next = listenerOperationChain.then(work, work);
  listenerOperationChain = next.then(() => undefined, () => undefined);
  return next;
}

export function configureBackendListenerRuntime(options: { webPort: number; listenHost?: string }) {
  const validWebPort = normalizeValidPort(options.webPort);
  if (validWebPort > 0) activeWebPort = validWebPort;
  activeListenHost = options.listenHost;
}

export function syncBackendListener(nextPort: number | null): Promise<{
  configuredPort: number;
  activePort: number;
  sharedWithWebPort: boolean;
}> {
  return runSerialized(async () => {
    const normalized = nextPort === null ? 0 : normalizeValidPort(nextPort);
    if (nextPort !== null && normalized === 0) {
      throw new Error("端口范围应为 1-65535");
    }

    if (normalized === 0 || normalized === activeWebPort) {
      const previous = activeBackendServer;
      const previousPort = activeBackendPort;
      activeBackendServer = null;
      activeBackendPort = 0;
      configuredBackendPort = normalized;
      if (previous) {
        await closeHttpServer(previous);
        console.info(`[Server] Closed dedicated agent backend listener on port ${previousPort}; sharing Web port ${activeWebPort}`);
      }
      return {
        configuredPort: configuredBackendPort,
        activePort: activeBackendPort,
        sharedWithWebPort: true,
      };
    }

    if (activeBackendServer && activeBackendPort === normalized) {
      configuredBackendPort = normalized;
      return {
        configuredPort: configuredBackendPort,
        activePort: activeBackendPort,
        sharedWithWebPort: false,
      };
    }

    const nextServer = createHttpServer(createBackendExpressApp());
    await listenOnPort(nextServer, normalized, activeListenHost);

    const previous = activeBackendServer;
    activeBackendServer = nextServer;
    activeBackendPort = normalized;
    configuredBackendPort = normalized;
    console.info(`[Server] JustForward agent backend listening on HTTP port ${normalized}`);

    if (previous) {
      await closeHttpServer(previous);
    }

    return {
      configuredPort: configuredBackendPort,
      activePort: activeBackendPort,
      sharedWithWebPort: false,
    };
  });
}

export function closeBackendListener(): Promise<void> {
  return runSerialized(async () => {
    const previous = activeBackendServer;
    activeBackendServer = null;
    activeBackendPort = 0;
    await closeHttpServer(previous);
  });
}
