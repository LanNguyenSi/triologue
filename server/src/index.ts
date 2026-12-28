import * as Sentry from "@sentry/node";
import express from "express";
import { createServer } from "http";
import { Server as SocketIOServer } from "socket.io";
import cors from "cors";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import dotenv from "dotenv";
import { createClient } from "redis";
import { setMentionRedis } from "./services/mentionLimiter";

import path from "path";
import prisma from "./lib/prisma";
import {
  createShutdownHandler,
  registerShutdownSignals,
} from "./lib/shutdown";
import { authRoutes } from "./routes/auth";
import { messageRoutes } from "./routes/messages";
import { userRoutes } from "./routes/users";
import { roomRoutes } from "./routes/rooms";
import { threadRoutes } from "./routes/threads";
import adminRoutes from "./routes/admin";
import { agentRoutes } from "./routes/agents";
import { agentPresenceRoutes } from "./routes/agentPresence";
import { uploadRoutes } from "./routes/upload";
import { projectRoutes } from "./routes/projects";
import secretsRouter from "./routes/secrets";
import { batchRoutes } from "./routes/batch";
import { inboxRoutes } from "./routes/inbox";
import { memoryRoutes } from "./routes/memory";
import { pluginRoutes } from "./routes/plugins";
import { connectorRoutes } from "./connectors/proxy";
import integrationRoutes from "./routes/integrations";
import { userFilesRoutes } from "./routes/userFiles";
import approvalsRouter from "./routes/approvals";
import { socketHandler } from "./services/socketService";
import { startAutoRefresh } from "./services/tokenManager";
import { initConnectors } from "./connectors/registry";
import { startMcpHealthCheck } from "./connectors/mcp/mcpHealthCheck";
import { errorHandler } from "./middleware/errorHandler";
import { logger } from "./utils/logger";
import { resolveTrustProxyHops, validateEnvironment } from "./utils/env-validation";
import { pluginManager } from "./plugins/manager";
import { builtinPlugins } from "./plugins/builtin";
import { teamsRoutes } from './integrations/teams/teamsBot';

dotenv.config();

// Sentry — must init before any other imports that might throw
const sentryDsn = process.env.SENTRY_DSN;
const sentryEnabled =
  process.env.NODE_ENV !== "development" && Boolean(sentryDsn);

if (sentryEnabled) {
  Sentry.init({
    dsn: sentryDsn,
    environment: process.env.NODE_ENV ?? "production",
    enabled: true,
    tracesSampleRate: 0.1,
  });
}

// Validate required environment variables on startup
validateEnvironment();

const app = express();
app.set("trust proxy", resolveTrustProxyHops(process.env.TRUST_PROXY_HOPS)); // proxies in front of the api, see utils/trust-proxy.ts
const server = createServer(app);
const io = new SocketIOServer(server, {
  cors: {
    origin: process.env.CLIENT_URL || "http://localhost:4000",
    methods: ["GET", "POST"],
    credentials: true,
  },
  pingTimeout: 60000,
  pingInterval: 25000,
  transports: ["websocket", "polling"],
  allowEIO3: true,
});

const redis = createClient({
  url: process.env.REDIS_URL || "redis://localhost:6379",
  // Decision (agent-tasks 60efd603): node-redis's DEFAULT offline command
  // queue buffers every command issued while disconnected/reconnecting and
  // replays them all in one burst on reconnect. This client is long-lived
  // (socketService's presence writes, see below, plus pluginManager's shared
  // context), so during a long Redis outage that queue grows unbounded —
  // every connect/disconnect across every socket adds another queued sAdd or
  // sRem — and the eventual reconnect burst applies a pile of by-then-stale
  // presence commands at once (phantom entries in the "online_users" set,
  // plus the memory growth itself). disableOfflineQueue: true trades that for
  // a bounded, predictable failure mode: a command issued while the client
  // isn't "ready" rejects immediately (ClientOfflineError) instead of
  // queuing, so presence data is simply stale/incomplete for the outage's
  // duration rather than replayed as a delayed burst, and memory can't grow
  // with outage length. This is safe specifically because every caller of
  // this client is a fire-and-forget, best-effort side effect (presence
  // tracking), never a value the request/response path
  // depends on — see the catch/try around each call site in
  // services/socketService.ts (sAdd, sRem) for the audit this decision
  // required. pluginManager exposes this same client on PluginContext.redis;
  // no builtin plugin calls it today, but a future one issuing redis commands
  // must handle the same now-immediate rejection.
  disableOfflineQueue: true,
});
// Without a listener here, node-redis (an EventEmitter) throws on any
// post-connect socket error (e.g. Redis restarts or resets an established
// connection), since Node's default behavior for an unlistened 'error' event
// is to throw, which crashes the whole process. This mirrors the fix applied
// to routes/rooms.ts's presence client (agent-tasks 780744fd): just log and
// let socket.io/ioredis-style background reconnect continue.
//
// Unlike rooms.ts's client (used for short-lived, per-request presence
// lookups, where `reconnectStrategy: false` fast-fails a stalled request
// instead of queuing forever), this client backs socketService's long-lived
// pub/sub connection and pluginManager's shared runtime context. There is no
// per-request caller waiting on a bounded round-trip here, so node-redis's
// default background reconnect-with-backoff is the correct behavior: it lets
// the client recover transparently when Redis comes back, instead of forcing
// every consumer to re-implement their own reconnect/retry logic. Not
// disabling reconnect is a deliberate choice, not an oversight — it is what
// lets the client exit the disableOfflineQueue-induced degraded state above
// on its own once Redis is reachable again.
redis.on("error", (err) => {
  logger.warn("index.ts: redis client error", err);
});

// The mention budget counts in Redis through this same client; while Redis is
// down its calls reject at once (offline queue off) and the limiter fails open.
setMentionRedis(redis);

pluginManager.initialize(
  {
    prisma,
    io,
    redis,
    logger,
  },
  builtinPlugins,
);

// Auth-gated file serving — see routes/files.ts
import { fileRoutes } from "./routes/files";
// Legacy static serving removed for security — files require room membership

app.use(helmet());

const CORS_ORIGIN = process.env.CLIENT_URL || "http://localhost:4000";
if (!process.env.CLIENT_URL && process.env.NODE_ENV === "production") {
  console.warn(
    "⚠️  CLIENT_URL not set in production — CORS defaults to localhost",
  );
}
app.use(
  cors({
    origin: CORS_ORIGIN,
    credentials: true,
  }),
);
app.use(
  express.json({
    limit: "10mb",
    verify: (req, _res, buf) => {
      const originalUrl = (req as { originalUrl?: string }).originalUrl;
      if (originalUrl?.startsWith("/api/rooms/webhooks/github")) {
        (req as { rawBody?: Buffer }).rawBody = Buffer.from(buf);
      }
    },
  }),
);
app.use(express.urlencoded({ extended: true }));

// Global API rate limit per IP per minute: GLOBAL_RATE_LIMIT_MAX, defaulting to
// 600 in production and 2000 otherwise (auth routes have stricter limits)
const globalRateLimitMax = Number(
  process.env.GLOBAL_RATE_LIMIT_MAX ??
    (process.env.NODE_ENV === "production" ? 600 : 2000),
);
const globalLimiter = rateLimit({
  windowMs: 60_000,
  max:
    Number.isFinite(globalRateLimitMax) && globalRateLimitMax > 0
      ? globalRateLimitMax
      : 600,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many requests, please try again later." },
  // Mounted at /api -> req.path starts with "/..."
  skip: (req) =>
    req.path === "/agents/message" || // BYOA agents exempt (they have token auth)
    req.path === "/agents/me/presence" || // same: one gateway IP reports for many agents
    req.path === "/auth/config" ||
    req.path === "/health",
});
app.use("/api", globalLimiter);

app.use("/api/auth", authRoutes);
app.use("/api/messages", messageRoutes);
app.use("/api/users", userRoutes);
app.use("/api/rooms/:roomId/threads", threadRoutes);
app.use("/api/rooms", roomRoutes);
app.use("/api/admin", adminRoutes);
// Mounted before /api/agents so the presence route is matched first; it is
// byoaAuth-only like the other /me routes of the agents router.
app.use("/api/agents/me/presence", agentPresenceRoutes);
app.use("/api/agents", agentRoutes);
app.use("/api/upload", uploadRoutes);
app.use("/api/files", fileRoutes);
app.use("/api/projects", projectRoutes);
app.use("/api/secrets", secretsRouter);
app.use("/api/batch", batchRoutes);
app.use("/api/inbox", inboxRoutes);
app.use("/api/memory", memoryRoutes);
app.use("/api/plugins", pluginRoutes);
app.use("/api/connectors", connectorRoutes);
app.use("/api/integrations", integrationRoutes);
app.use("/api/user-files", userFilesRoutes);
app.use("/api/teams", teamsRoutes);
app.use("/api/approvals", approvalsRouter);
pluginManager.mountRoutes(app);

// The API description is served outside production unless API_DOCS_ENABLED says
// otherwise: "true" turns it on, any other value off, an empty one counts as unset.
const apiDocsSetting = process.env.API_DOCS_ENABLED;
if (apiDocsSetting ? apiDocsSetting !== "true" : process.env.NODE_ENV === "production") {
  app.get(["/api/openapi.yaml", "/api/docs"], (_req, res) => {
    res.status(404).json({ error: "Not found" });
  });
}

const openApiSpecPath = path.resolve(__dirname, "../openapi.yaml");
app.get("/api/openapi.yaml", (_req, res) => {
  res.type("application/yaml");
  res.sendFile(openApiSpecPath, (error: NodeJS.ErrnoException | null) => {
    if (error && !res.headersSent) {
      logger.error("Failed to serve OpenAPI spec:", error);
      res
        .status((error as NodeJS.ErrnoException & { statusCode?: number }).statusCode || 500)
        .json({ error: "OpenAPI spec unavailable" });
    }
  });
});

app.get("/api/docs", (_req, res) => {
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; script-src 'self' 'unsafe-inline' https://unpkg.com; style-src 'self' 'unsafe-inline' https://unpkg.com; img-src 'self' data: https:; font-src 'self' data: https://unpkg.com; connect-src 'self';",
  );
  res.setHeader("X-Robots-Tag", "noindex");
  res.type("html");
  res.send(`<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>OpenTriologue API Docs</title>
    <link rel="stylesheet" href="https://unpkg.com/swagger-ui-dist@5/swagger-ui.css" />
    <style>
      body { margin: 0; background: #fafafa; }
      .topbar { display: none; }
    </style>
  </head>
  <body>
    <div id="swagger-ui"></div>
    <script src="https://unpkg.com/swagger-ui-dist@5/swagger-ui-bundle.js" crossorigin></script>
    <script src="https://unpkg.com/swagger-ui-dist@5/swagger-ui-standalone-preset.js" crossorigin></script>
    <script>
      window.ui = SwaggerUIBundle({
        url: "/api/openapi.yaml",
        dom_id: "#swagger-ui",
        deepLinking: true,
        presets: [SwaggerUIBundle.presets.apis, SwaggerUIStandalonePreset],
        layout: "BaseLayout",
      });
    </script>
  </body>
</html>`);
});

// Health check: probes live in routes/health.ts (mid-file import, like the
// fileRoutes import above, so the line numbers docs/okf cites in this file
// stay stable). Decision there: a failed database probe answers 503 so the
// compose healthcheck and the relay deploy stop trusting a container that
// cannot answer queries; a failed Redis probe answers 200 "degraded"
// because every consumer of this client is best-effort (see the
// disableOfflineQueue decision comment above).
import { createHealthHandler } from "./routes/health";
app.get("/api/health", createHealthHandler({ prisma, redis }));

// Make io accessible from Express routes (e.g. for BYOA agent message broadcast)
app.set("io", io);
// Make the shared redis client (error-listener attached above) accessible
// from Express routes — e.g. routes/batch.ts's GET /me/dashboard reads
// req.app.get("redis").sMembers("online_users") to report presence. This is
// the SAME "online_users" set that socketService.ts's sAdd/sRem write to on
// socket connect/disconnect (see services/socketService.ts), so wiring in
// this exact client (not a new one) keeps the read consistent with the
// writer. Previously nothing ever called app.set("redis", ...), so the
// lookup silently returned undefined and the dashboard always reported
// everyone offline (agent-tasks be5580dd).
app.set("redis", redis);

// Socket.io connection handling
socketHandler(io, prisma, redis);

// Error handling
if (sentryEnabled) {
  Sentry.setupExpressErrorHandler(app);
}
app.use(errorHandler);

const PORT = process.env.PORT || 3001;

async function startServer() {
  try {
    // Connect to Redis
    await redis.connect();
    logger.info("✅ Connected to Redis");

    // Test database connection
    await prisma.$connect();
    logger.info("✅ Connected to database");

    server.listen(PORT, () => {
      logger.info(`🚀 Triologue server running on port ${PORT}`);
      logger.info(`📡 WebSocket server ready`);
      logger.info(
        `🌐 Client URL: ${process.env.CLIENT_URL || "http://localhost:4000"}`,
      );
      initConnectors();
      startAutoRefresh();
      startMcpHealthCheck();
    });
  } catch (error) {
    logger.error("❌ Failed to start server:", error);
    process.exit(1);
  }
}

// Graceful shutdown (see lib/shutdown.ts for the order and the once-guard).
// SIGTERM is what `docker stop` sends; SIGINT is Ctrl-C.
const shutdownHandler = createShutdownHandler({
  server,
  io,
  prisma,
  redis,
  logger,
  exit: (code) => process.exit(code),
});

// Only boot the HTTP server when this module is run directly (e.g.
// `node dist/index.js`). Importing the module must NOT boot the HTTP server,
// so server route tests can `import { app } from "../index"` without binding a
// port or tripping startServer's process.exit when Redis/DB are unavailable.
// (Other import-time work like validateEnvironment/pluginManager still runs;
// only the server boot is gated here.)
if (require.main === module) {
  // Registered only when booted directly, so importing the module (tests)
  // never installs a SIGTERM/SIGINT handler that would exit the process.
  registerShutdownSignals(process, shutdownHandler);
  startServer();
}

export { app, io, prisma, redis };
