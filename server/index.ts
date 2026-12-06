import "dotenv/config";
import express from "express";
import cookieParser from "cookie-parser";
import { createServer as createHttpServer } from "http";
import net from "net";
import path from "path";
import { fileURLToPath } from "url";
import { createExpressMiddleware } from "@trpc/server/adapters/express";
import { appRouter } from "./routers";
import { createContext } from "./_core/context";
import { agentRouter } from "./agentRoutes";
import {
  closeBackendListener,
  configureBackendListenerRuntime,
  getActiveDedicatedBackendPort,
  getConfiguredBackendPort,
  isAgentRoutePath,
  isDockerRuntime,
  syncBackendListener,
} from "./backendListener";
import * as db from "./db";
import { initDatabase } from "./db";
import { closeDatabase } from "./dbRuntime";
import { installPanelLogger } from "./_core/panelLogger";
import { startBackgroundServices } from "./backgroundServices";
import { initializePanelClock } from "./panelClock";
import { ENV } from "./env";
import { DEFAULT_TRUST_PROXY } from "./trustProxy";
import { registerDatabaseHealthRoutes, databaseUnavailableApiGuard, databaseRequestErrorHandler } from "./databaseHealthRoutes";
import { startDatabaseHealthMonitor } from "./databaseHealthMonitor";
import { registerLocaleHintRoute } from "./localeHint";
import { serveClient } from "./clientStatic";
import { createBoundedBodyParser } from "./requestBodyParser";

process.on("unhandledRejection", (reason) => {
  console.error("[Process] Unhandled promise rejection:", reason instanceof Error ? reason.stack || reason.message : reason);
});

const serverDir = typeof __dirname !== "undefined" ? __dirname : path.dirname(fileURLToPath(import.meta.url));

function isPortAvailable(port: number, host?: string): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();
    const onListening = () => {
      server.close(() => resolve(true));
    };
    if (host) server.listen(port, host, onListening);
    else server.listen(port, onListening);
    server.on("error", () => resolve(false));
  });
}

async function findAvailablePort(startPort = 54321, host?: string, excludePort = 0): Promise<number> {
  for (let port = startPort; port < startPort + 40; port++) {
    if (port === excludePort) continue;
    if (await isPortAvailable(port, host)) return port;
  }
  throw new Error(`No available port found starting from ${startPort}`);
}

function serveStatic(app: express.Express) {
  const clientDist = path.resolve(serverDir, "../client/dist");
  serveClient(app, clientDist);
}

function installSecurityHeaders(app: express.Express) {
  app.disable("x-powered-by");
  app.use((req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; base-uri 'self'; frame-ancestors 'none'; object-src 'none'; img-src 'self' data: blob: https: http:; font-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline' https://challenges.cloudflare.com; connect-src 'self' https: http: wss: ws:; worker-src 'self' blob:; child-src 'self' blob:; frame-src 'self' https://challenges.cloudflare.com data: https: http:; media-src 'self' data: blob: https: http:",
    );
    if (req.secure) res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    next();
  });
}

async function startServer() {
  const startupStartedAt = Date.now();
  const runStartupStep = async <T>(name: string, work: () => Promise<T> | T) => {
    const startedAt = Date.now();
    try {
      return await work();
    } finally {
      const durationMs = Date.now() - startedAt;
      if (durationMs >= 2_000) {
        console.warn(`[Server] startup step slow step=${name} durationMs=${durationMs}`);
      }
    }
  };

  // Calibrate Agent protocol clock asynchronously so startup never stalls 2-3s on external HTTPS probes.
  void runStartupStep("panel-clock", () => initializePanelClock()).catch((error) => {
    console.warn("[PanelClock] background initialization failed:", error instanceof Error ? error.message : String(error));
  });
  const databaseStatus = await runStartupStep("database", () => initDatabase());

  const app = express();
  app.set("trust proxy", DEFAULT_TRUST_PROXY);
  const server = createHttpServer(app);
  installSecurityHeaders(app);
  registerDatabaseHealthRoutes(app);
  registerLocaleHintRoute(app);
  // When dedicated Agent listener is active (default 54322), strictly isolate
  // the Web port (54321) so Agent endpoints return 404 here at all times.
  app.use((req, res, next) => {
    if (getActiveDedicatedBackendPort() > 0 && isAgentRoutePath(req.path)) {
      res.status(404).json({ error: "Not Found" });
      return;
    }
    next();
  });
  app.use(databaseUnavailableApiGuard);
  app.use(cookieParser());
  app.use(createBoundedBodyParser());
  app.use((req, res, next) => {
    if (!isAgentRoutePath(req.path)) {
      next();
      return;
    }
    if (getActiveDedicatedBackendPort() > 0) {
      res.status(404).json({ error: "Not Found" });
      return;
    }
    agentRouter(req, res, next);
  });
  app.use(
    "/api/trpc",
    createExpressMiddleware({
      router: appRouter,
      createContext,
    }),
  );
  app.use(databaseRequestErrorHandler);
  serveStatic(app);

  const preferredPort = Number.parseInt(process.env.PORT || "54321", 10);
  const isProduction = process.env.NODE_ENV === "production";
  const isDevPanel = process.env.JUSTFORWARD_DEV_PANEL === "1";
  const listenHost = isDevPanel ? (process.env.JUSTFORWARD_DEV_SERVER_HOST || "127.0.0.1") : undefined;
  const strictPorts = isProduction && !isDevPanel;
  const port = strictPorts
    ? preferredPort
    : await runStartupStep("find-port", () => findAvailablePort(preferredPort, listenHost));

  if (strictPorts && !(await isPortAvailable(preferredPort, listenHost))) {
    throw new Error(`Port ${preferredPort} is already in use`);
  }

  if (port !== preferredPort) {
    console.warn(`[Server] Port ${preferredPort} is busy, using port ${port} instead`);
  }

  configureBackendListenerRuntime({ webPort: port, listenHost });
  const syncStoredBackendPortFromDb = async () => {
    if (ENV.backendPort > 0 || isDockerRuntime() || getConfiguredBackendPort() > 0) return;
    const rawStoredPort = await db.getSetting("backendPort").catch(() => null);
    const storedPort = Number.parseInt(String(rawStoredPort || "0"), 10);
    if (!Number.isInteger(storedPort) || storedPort < 1 || storedPort > 65535) return;
    try {
      await syncBackendListener(storedPort);
    } catch (error) {
      console.error(`[Server] Failed to bind stored backendPort=${storedPort}:`, error);
    }
  };
  const preferredBackendPort = ENV.backendPort;
  if (preferredBackendPort > 0) {
    if (strictPorts) {
      if (preferredBackendPort === port) {
        throw new Error(`BACKEND_PORT (${preferredBackendPort}) must differ from Web PORT (${port}) in dual-port mode`);
      }
      await syncBackendListener(preferredBackendPort);
    } else {
      const startBackendPort = preferredBackendPort === port ? (port === 65535 ? 54322 : port + 1) : preferredBackendPort;
      const devBackendPort = await runStartupStep("find-backend-port", () => findAvailablePort(startBackendPort, listenHost, port));
      if (devBackendPort !== preferredBackendPort) {
        console.warn(`[Server] Agent backend port ${preferredBackendPort} is busy, using port ${devBackendPort} instead`);
      }
      await syncBackendListener(devBackendPort);
    }
  } else if (databaseStatus.ready) {
    await syncStoredBackendPortFromDb();
  }

  try {
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => {
        server.off("listening", onListening);
        reject(error);
      };
      const onListening = () => {
        server.off("error", onError);
        const agentPort = getActiveDedicatedBackendPort();
        console.info(`Server running on http://localhost:${port}/`);
        console.info(
          `[Server] JustForward panel started on HTTP port ${port}`
            + (agentPort > 0 ? ` agentPort=${agentPort}` : " agentPort=shared")
            + ` startupMs=${Date.now() - startupStartedAt} database=${databaseStatus.ready ? "ready" : "not-ready"}`,
        );
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      if (listenHost) server.listen(port, listenHost);
      else server.listen(port);
    });
  } catch (error) {
    await closeBackendListener().catch(() => {});
    throw error;
  }

  if (databaseStatus.ready) {
    startBackgroundServices();
  } else {
    console.warn("[Server] Database is not ready; Web diagnostics remain available and background tasks will start after database recovery");
  }
  startDatabaseHealthMonitor({
    initialized: databaseStatus.ready,
    initialize: initDatabase,
    onReady: () => {
      startBackgroundServices();
      void syncStoredBackendPortFromDb();
    },
  });

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.info(`[Server] Received ${signal}, shutting down gracefully...`);
    const forceExitTimer = setTimeout(() => {
      console.warn("[Server] Forced exit after graceful shutdown timeout");
      process.exit(0);
    }, 8_000);
    forceExitTimer.unref?.();
    void Promise.all([
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeIdleConnections?.();
      }),
      closeBackendListener().catch((error) => {
        console.error("[Server] Error closing agent backend listener:", error);
      }),
    ])
      .then(() => closeDatabase())
      .catch((error) => console.error("[Server] Error closing database:", error))
      .finally(() => process.exit(0));
  };
  process.once("SIGTERM", () => shutdown("SIGTERM"));
  process.once("SIGINT", () => shutdown("SIGINT"));
}

export async function runPanelServer() {
  installPanelLogger();
  await startServer();
}

runPanelServer().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
