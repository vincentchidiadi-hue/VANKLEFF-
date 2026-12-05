

"use strict";

/* ============================================================================
   OPEN ACCESS MODE  —  Vankleff Solana Hunter
   ----------------------------------------------------------------------------
   The administrator sign-in / sign-up layer is disabled.

   This file replaces the old auth.js and keeps the exact same exports that the
   rest of the backend imports, so NO other backend file has to be edited:

     mount(app)              serves the frontend page at "/" (with the sign-in
                             card, its script and its styles removed) and answers
                             the old /api/auth/* endpoints so nothing errors.
     requireAuth             always allows the request through
     requireCsrf             always allows the request through
     requireOrigin           always allows the request through
     verifySessionRequest    always true (used by the WebSocket handshake)
   ========================================================================== */

const fs = require("fs");
const path = require("path");

const AUTH_MARKER = "/* ===== Administrator authentication (added) ===== */";
const GATE_MARKUP_START = '<div id="authGate">';
const APP_MARKUP_START = '<div class="app">';

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf"
};

let cachedIndexPath = null;
let cachedIndexHtml = null;

function candidateIndexPaths() {
  const dirs = [
    __dirname,
    path.join(__dirname, ".."),
    path.join(__dirname, "public"),
    path.join(__dirname, "..", "public"),
    path.join(__dirname, "..", "frontend"),
    path.join(__dirname, "..", "client"),
    process.cwd(),
    path.join(process.cwd(), "public"),
    path.join(process.cwd(), "frontend"),
    path.join(process.cwd(), "client")
  ];
  return dirs.map(dir => path.join(dir, "index.html"));
}

function findIndexFile() {
  if (cachedIndexPath) {
    try {
      if (fs.statSync(cachedIndexPath).isFile()) return cachedIndexPath;
    } catch (_) {
      cachedIndexPath = null;
      cachedIndexHtml = null;
    }
  }
  for (const candidate of candidateIndexPaths()) {
    try {
      if (fs.statSync(candidate).isFile()) {
        cachedIndexPath = candidate;
        return candidate;
      }
    } catch (_) {
      /* keep looking */
    }
  }
  return null;
}

/* Removes the sign-in card markup, its script and its styles from the page. */
function stripAdminUi(html) {
  let out = String(html);

  /* 1. Remove every <script> block that belongs to the sign-in gate. */
  let cursor = 0;
  while (true) {
    const openAt = out.indexOf("<script", cursor);
    if (openAt === -1) break;
    const closeAt = out.indexOf("</script>", openAt);
    if (closeAt === -1) break;
    const block = out.slice(openAt, closeAt);
    if (block.indexOf(AUTH_MARKER) !== -1 && block.indexOf("viewLogin") !== -1) {
      out = out.slice(0, openAt) + out.slice(closeAt + "</script>".length);
      cursor = openAt;
      continue;
    }
    cursor = closeAt + "</script>".length;
  }

  /* 2. Remove the sign-in styles (they run to the end of the style block). */
  const styleAt = out.indexOf(AUTH_MARKER);
  if (styleAt !== -1) {
    const styleEnd = out.indexOf("</style>", styleAt);
    if (styleEnd !== -1) out = out.slice(0, styleAt) + out.slice(styleEnd);
  }

  /* 3. Remove the sign-in card markup. */
  const gateAt = out.indexOf(GATE_MARKUP_START);
  if (gateAt !== -1) {
    const appAt = out.indexOf(APP_MARKUP_START, gateAt);
    if (appAt !== -1) out = out.slice(0, gateAt) + out.slice(appAt);
  }

  return out;
}

function buildPage() {
  const file = findIndexFile();
  if (!file) return null;
  if (cachedIndexHtml === null) {
    cachedIndexHtml = stripAdminUi(fs.readFileSync(file, "utf8"));
  }
  return cachedIndexHtml;
}

function missingPageHtml() {
  return [
    "<!doctype html><html><head><meta charset=\"utf-8\">",
    "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">",
    "<title>Backend is running</title></head>",
    "<body style=\"font-family:system-ui;background:#0c0e14;color:#e5e7eb;padding:40px;line-height:1.6\">",
    "<h1 style=\"color:#3b82f6\">Backend is running</h1>",
    "<p>The API answered, but <code>index.html</code> was not found next to <code>server.js</code>.</p>",
    "<p>Put your frontend <code>index.html</code> in the same folder as <code>server.js</code> and redeploy.</p>",
    "<p><a style=\"color:#3b82f6\" href=\"/api/health\">Check /api/health</a></p>",
    "</body></html>"
  ].join("");
}

function sendPage(req, res) {
  const html = buildPage() || missingPageHtml();
  res.statusCode = 200;
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(req.method === "HEAD" ? undefined : html);
}

function serveAsset(req, res, next) {
  if (req.method !== "GET" && req.method !== "HEAD") return next();

  const file0 = findIndexFile();
  const dir = file0 ? path.dirname(file0) : null;
  if (!dir) return next();

  let rel = String(req.path || "/");
  try {
    rel = decodeURIComponent(rel.split("?")[0]);
  } catch (_) {
    return next();
  }

  if (rel === "/" || rel === "") return sendPage(req, res);
  if (rel === "/api" || rel.indexOf("/api/") === 0) return next();

  const safeRel = path
    .normalize(rel)
    .replace(/^([.][.][/\\])+/, "")
    .replace(/^[/\\]+/, "");
  const file = path.resolve(dir, safeRel);
  const relative = path.relative(path.resolve(dir), file);
  if (relative.startsWith("..") || path.isAbsolute(relative)) return next();

  /* /index.html must show the same cleaned page, never the raw file. */
  if (path.resolve(file) === path.resolve(file0)) return sendPage(req, res);

  fs.stat(file, (error, stat) => {
    if (error || !stat.isFile()) return next();
    res.statusCode = 200;
    res.setHeader("Content-Type", MIME[path.extname(file).toLowerCase()] || "application/octet-stream");
    res.setHeader("Cache-Control", "no-store");
    if (req.method === "HEAD") return res.end();
    fs.createReadStream(file).pipe(res);
  });
}

/* -------------------------------------------------- protected API gateways */

/*
 * The dashboard is public/read-only. Any route that changes state or can move
 * funds must include requireAuth (and preferably requireOrigin).
 *
 * Configure API_AUTH_TOKEN in the hosting provider's secret environment.
 * Never put this token in index.html or any public frontend asset.
 */
const crypto = require("crypto");

function configuredToken() {
  return String(process.env.API_AUTH_TOKEN || "").trim();
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a || ""), "utf8");
  const right = Buffer.from(String(b || ""), "utf8");
  return left.length > 0 && left.length === right.length &&
    crypto.timingSafeEqual(left, right);
}

function requestToken(req) {
  const header = String((req && req.headers && req.headers.authorization) || "");
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : "";
}

function isAuthenticated(req) {
  const expected = configuredToken();
  return Boolean(expected) && safeEqual(requestToken(req), expected);
}

function allowedOrigins() {
  return String(process.env.CORS_ORIGINS || "")
    .split(",")
    .map(value => value.trim())
    .filter(Boolean)
    .map(value => {
      try { return new URL(value).origin; } catch (_) { return ""; }
    })
    .filter(Boolean);
}

function originIsAllowed(req) {
  const origin = String((req && req.headers && req.headers.origin) || "").trim();
  if (!origin) return false;
  let normalized;
  try { normalized = new URL(origin).origin; } catch (_) { return false; }

  const requestHost = String((req && req.headers && req.headers.host) || "").toLowerCase();
  const requestProto = String(
    (req && req.headers && req.headers["x-forwarded-proto"]) ||
    (req && req.protocol) || ""
  ).split(",")[0].trim().toLowerCase();

  // Permit the exact same public origin as the service itself.
  if (requestHost && requestProto &&
      normalized === `${requestProto}://${requestHost}`) return true;

  return allowedOrigins().includes(normalized);
}

function deny(res, status, error, message) {
  return res.status(status).json({ ok: false, error, message });
}

function requireAuth(req, res, next) {
  if (!configuredToken()) {
    return deny(res, 503, "AUTH_NOT_CONFIGURED",
      "Privileged operations are disabled until API_AUTH_TOKEN is configured.");
  }
  if (!isAuthenticated(req)) {
    res.setHeader("WWW-Authenticate", "Bearer");
    return deny(res, 401, "UNAUTHORIZED",
      "A valid administrator bearer token is required for this operation.");
  }
  return next();
}

/*
 * Bearer-token authentication is not cookie-based, so classic cookie CSRF
 * does not apply. This additional check requires an explicit custom header
 * to make accidental cross-site form submissions fail closed.
 */
function requireCsrf(req, res, next) {
  if (!isAuthenticated(req)) {
    return deny(res, 401, "UNAUTHORIZED",
      "A valid administrator bearer token is required.");
  }
  const supplied = String((req.headers && req.headers["x-vankleff-csrf"]) || "");
  if (!safeEqual(supplied, configuredToken())) {
    return deny(res, 403, "CSRF_CHECK_FAILED",
      "The required X-Vankleff-CSRF header is missing or invalid.");
  }
  return next();
}

function requireOrigin(req, res, next) {
  if (!originIsAllowed(req)) {
    return deny(res, 403, "ORIGIN_NOT_ALLOWED",
      "This request origin is not allowed.");
  }
  return next();
}

/* Used by WebSocket handshake code. Pass the handshake request object. */
function verifySessionRequest(req) {
  // Public dashboard clients need to receive read-only telemetry over WebSocket.
  // Privileged WebSocket messages must be separately authenticated in ws.js.
  return Boolean(req && originIsAllowed(req));
}

function mount(app) {
  app.get("/api/auth/status", (req, res) => {
    res.json({
      ok: true,
      publicDashboard: true,
      authenticated: false,
      controlAuthRequired: true,
      controlAuthConfigured: Boolean(configuredToken())
    });
  });

  // The old login/setup endpoints must not pretend to create an authenticated
  // session. They are retained only to return a clear response to old clients.
  const disabledAuthEndpoint = (req, res) => deny(
    res, 410, "LEGACY_AUTH_DISABLED",
    "Dashboard viewing is public. Privileged actions require the configured administrator bearer token."
  );

  app.post("/api/auth/setup", disabledAuthEndpoint);
  app.post("/api/auth/login", disabledAuthEndpoint);
  app.post("/api/auth/verify-otp", disabledAuthEndpoint);
  app.post("/api/auth/resend-otp", disabledAuthEndpoint);
  app.post("/api/auth/forgot", disabledAuthEndpoint);
  app.post("/api/auth/reset", disabledAuthEndpoint);
  app.post("/api/auth/logout", (req, res) => res.json({ ok: true }));

  /* The frontend page and its files, served by this same service. */
  app.get("/", sendPage);
  app.use(serveAsset);
}

module.exports = {
  mount,
  requireAuth,
  requireCsrf,
  requireOrigin,
  verifySessionRequest
};
