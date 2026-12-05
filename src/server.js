
"use strict";

const express = require("express");
const cors = require("cors");
const http = require("http");
const crypto = require("crypto");

const { config, DEFAULT_SETTINGS, POLICY } = require("./config");
const {
  S,
  load,
  emit,
  markService,
  notify,
  claimRequest,
  recordRequest,
  isNum,
  flushSave,
  proposeSettingsChange,
  approveSettingsChange,
  rejectSettingsChange
} = require("./state");

const risk = require("./risk");
const execute = require("./execute");
const scan = require("./scan");
const monitor = require("./monitor");
const ws = require("./ws");
const authModule = require("./auth");
const dashboardRoutes = require("./routes");

const { requireAuth, requireCsrf } = authModule;

const app = express();
const server = http.createServer(app);

app.disable("x-powered-by");
app.set("trust proxy", 1);

const entryQueue = new Map();
const closeQueue = new Map();

const allowedOrigins = new Set(
  (Array.isArray(config.corsOrigins)
    ? config.corsOrigins
    : String(config.corsOrigins || "").split(","))
    .map(origin => String(origin).trim())
    .filter(Boolean)
);

let supervisorTimer = null;
let earlyScanTimer = null;
let confirmationScanTimer = null;
let balanceAlertActive = false;
let shuttingDown = false;

const LOW_BALANCE_WARNING_SOL = isNum(S.settings?.lowBalanceWarningSol) ? S.settings.lowBalanceWarningSol : 0.05;

/* ------------------------------------------------------- SECURITY ------------------------------------------------------- */

function originAllowed(origin, req) {
  if (typeof origin !== "string" || !origin) {
    return false;
  }

  // Prefer the exact frontend origins explicitly configured in Render.
  if (allowedOrigins.has(origin)) {
    return true;
  }

  // Also allow the dashboard when it is served by this same backend host.
  // This fallback is limited to WebSocket requests, where the request host
  // is available; it does not turn REST CORS into an allow-all policy.
  try {
    const requestHost = String(req?.headers?.host || "").toLowerCase();
    const originHost = new URL(origin).host.toLowerCase();

    if (requestHost && originHost === requestHost) {
      return true;
    }
  } catch (_) {
    // Malformed or non-HTTP origins are rejected below.
  }

  return false;
}

function requireOrigin(req, res, next) {
  return authModule.requireOrigin(req, res, next);
}

function requireLiveReady(req, res, next) {
  if (S.emergencyStop) {
    return res.status(423).json({ ok: false, error: "Emergency Stop is active" });
  }
  if (!config.live || S.liveArmed !== true) {
    return res.status(423).json({ ok: false, error: "Live trading has not been armed" });
  }
  return next();
}

function setEmergencyStop(reason) {
  S.emergencyStop = true;
  S.liveArmed = false;
  S.autoBuyArmed = false;

  if (S.settings) {
    S.settings.autoEntry = false;
  }

  S.emergencyStopActivatedAt = new Date().toISOString();

  emit("emergency_stop", {
    active: true,
    liveArmed: false,
    autoBuyArmed: false,
    reason,
    timestamp: S.emergencyStopActivatedAt
  });

  emit("risk_status", risk.riskStatusEvent());

  flushSave();

  notify("EMERGENCY STOP ACTIVATED. New purchases are disabled. Existing positions will continue to be monitored.");
}

/* ------------------------------------------------------- MIDDLEWARE ------------------------------------------------------- */

app.use(
  cors({
    origin(origin, callback) {
      if (!origin) {
        return callback(null, false);
      }
      if (!originAllowed(origin)) {
        return callback(new Error("Origin not allowed"));
      }
      return callback(null, true);
    },
    credentials: true,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization", "X-Vankleff-CSRF"]
  })
);

app.use(express.json({ limit: "64kb" }));

app.use((req, res, next) => {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Frame-Options", "DENY");
  next();
});

/* ------------------------------------------------------- AUTHENTICATION ------------------------------------------------------- */

authModule.mount(app);

/* ------------------------------------------------------- API AUTHENTICATION ------------------------------------------------------- */

/*
 * Dashboard telemetry and settings reads remain public. Every API mutation
 * requires the administrator bearer token, the matching custom CSRF header,
 * and an explicitly allowed browser origin. The auth endpoints are handled
 * separately by authModule.mount().
 */
app.use("/api", (req, res, next) => {
  if (req.path === "/health" || req.path.startsWith("/auth/")) {
    return next();
  }

  if (!["POST", "PUT", "PATCH", "DELETE"].includes(req.method)) {
    return next();
  }

  return requireAuth(req, res, next);
});

app.use("/api", (req, res, next) => {
  if (req.path === "/health" || req.path.startsWith("/auth/")) {
    return next();
  }

  if (!["POST", "PUT", "PATCH", "DELETE"].includes(req.method)) {
    return next();
  }

  return requireCsrf(req, res, next);
});

app.use("/api", (req, res, next) => {
  if (req.path === "/health" || req.path.startsWith("/auth/")) {
    return next();
  }

  if (["POST", "PUT", "PATCH", "DELETE"].includes(req.method)) {
    return requireOrigin(req, res, next);
  }

  return next();
});

/* ------------------------------------------------------- DASHBOARD ADAPTER ------------------------------------------------------- */

dashboardRoutes.attach({ app, setEmergencyStop, validateSettings });

/* ------------------------------------------------------- HEALTH ------------------------------------------------------- */

app.get("/api/health", (req, res) => {
  res.json({
    ok: true,
    live: Boolean(config.live && S.liveArmed === true && !S.emergencyStop),
    mode: "LIVE",
    liveArmed: S.liveArmed === true,
    autoBuyArmed: S.autoBuyArmed === true,
    emergencyStop: S.emergencyStop,
    riskManagementEnabled: true,
    serviceHealth: S.serviceHealth,
    walletConnected: Boolean(execute.wallet?.publicKey),
    scannerRunning: S.serviceHealth?.listener === "running",
    positions: S.positions?.length || 0,
    timestamp: new Date().toISOString()
  });
});

/* ------------------------------------------------------- SETTINGS ------------------------------------------------------- */

function validateSettings(settings) {
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
    return "A settings object is required";
  }

  const allowed = new Set(Object.keys(DEFAULT_SETTINGS));

  for (const [key, value] of Object.entries(settings)) {
    if (!allowed.has(key)) {
      return "Unknown setting: " + key;
    }

    if (key === "riskManagementEnabled" && value !== true) {
      return "Risk management cannot be disabled";
    }

    if (key === "emergencyStop") {
      return "Emergency Stop must use its dedicated endpoint";
    }

    const expected = DEFAULT_SETTINGS[key];

    if (typeof expected === "number") {
      if (!isNum(value) || value < 0) {
        return key + " must be a finite non-negative number";
      }
    }

    if (typeof expected === "boolean" && typeof value !== "boolean") {
      return key + " must be boolean";
    }

    if (typeof expected === "string" && (typeof value !== "string" || value.length > 200)) {
      return key + " must be a valid string";
    }
  }

  const ceilings = {
    dailyLossLimit: POLICY.dailyLossLimit,
    drawdownTrigger: POLICY.drawdownTrigger,
    maxPositions: POLICY.maxPositions,
    maxExposure: POLICY.maxExposure,
    trailPct: POLICY.trailPct
  };

  for (const [key, maximum] of Object.entries(ceilings)) {
    if (settings[key] !== undefined && isNum(maximum) && settings[key] > maximum) {
      return key + " exceeds policy limit";
    }
  }

  if (settings.maxPositions !== undefined && !Number.isInteger(settings.maxPositions)) {
    return "maxPositions must be an integer";
  }

  if (isNum(settings.positionSize) && isNum(POLICY.maxExposure) && settings.positionSize > POLICY.maxExposure) {
    return "Position size exceeds maximum exposure";
  }

  const tp1 = settings.tpPct1 !== undefined ? settings.tpPct1 : S.settings.tpPct1;
  const tp2 = settings.tpPct2 !== undefined ? settings.tpPct2 : S.settings.tpPct2;

  if (isNum(tp1) && isNum(tp2) && tp1 + tp2 > 100) {
    return "Take-profit percentages cannot exceed 100%";
  }

  return null;
}

app.get("/api/settings", (req, res) => {
  res.json({
    ok: true,
    settings: S.settings,
    liveArmed: S.liveArmed === true,
    autoBuyArmed: S.autoBuyArmed === true,
    emergencyStop: S.emergencyStop,
    riskManagementEnabled: true,
    pendingChanges: S.pendingSettingChanges || {}
  });
});

app.post("/api/settings", (req, res) => {
  const settings = req.body?.settings;
  const error = validateSettings(settings);

  if (error) {
    return res.status(400).json({ ok: false, error });
  }

  if (typeof proposeSettingsChange !== "function") {
    return res.status(503).json({ ok: false, error: "Settings approval service is unavailable" });
  }

  const proposal = proposeSettingsChange("SET-" + Date.now().toString(36), settings, { source: "dashboard" });

  flushSave();

  return res.status(202).json({ ok: true, status: "PENDING_APPROVAL", proposal });
});

/* ------------------------------------------------------- SETTINGS APPROVAL ------------------------------------------------------- */

app.post("/api/settings/approve", (req, res) => {
  const id = req.body?.proposalId;

  if (typeof id !== "string" || !id) {
    return res.status(400).json({ ok: false, error: "proposalId is required" });
  }

  if (typeof approveSettingsChange !== "function") {
    return res.status(503).json({ ok: false, error: "Settings approval service is unavailable" });
  }

  const proposal = S.pendingSettingChanges?.[id];

  if (!proposal || proposal.status !== "PENDING_APPROVAL") {
    return res.status(404).json({ ok: false, error: "Pending settings proposal not found" });
  }

  const validationError = validateSettings(proposal.changes);

  if (validationError) {
    return res.status(400).json({ ok: false, error: validationError });
  }

  const result = approveSettingsChange(id);

  if (!result) {
    return res.status(409).json({ ok: false, error: "Settings proposal could not be approved" });
  }

  flushSave();

  emit("settings_synced", S.settings);

  return res.json({ ok: true, settings: S.settings });
});

app.post("/api/settings/reject", (req, res) => {
  const id = req.body?.proposalId;

  if (typeof id !== "string" || !id) {
    return res.status(400).json({ ok: false, error: "proposalId is required" });
  }

  if (typeof rejectSettingsChange !== "function") {
    return res.status(503).json({ ok: false, error: "Settings approval service is unavailable" });
  }

  const result = rejectSettingsChange(id);

  if (!result) {
    return res.status(404).json({ ok: false, error: "Settings proposal not found" });
  }

  flushSave();

  return res.json({ ok: true });
});

/* ------------------------------------------------------- LIVE TRADING ARM / DISARM ------------------------------------------------------- */

app.post("/api/live/arm", async (req, res) => {
  if (!config.live) {
    return res.status(423).json({ ok: false, error: "Live trading is disabled in the server environment" });
  }

  if (!execute.wallet?.publicKey || !execute.connection) {
    return res.status(503).json({ ok: false, error: "Trading wallet is not initialized" });
  }

  if (S.stateLoadFailed) {
    return res.status(423).json({ ok: false, error: "Persistent state could not be safely loaded" });
  }

  if (Object.values(S.pendingSettingChanges || {}).some(item => item.status === "PENDING_APPROVAL")) {
    return res.status(423).json({ ok: false, error: "Pending settings changes must be resolved before arming" });
  }

  if (S.settings?.riskManagementEnabled === false) {
    return res.status(423).json({ ok: false, error: "Risk management must remain enabled" });
  }

  try {
    const balance = await execute.connection.getBalance(execute.wallet.publicKey, "confirmed");

    S.walletBalance = balance / 1e9;

    const requiredReserve = isNum(config.reservedSol) ? config.reservedSol : 0;

    if (S.walletBalance <= requiredReserve) {
      return res.status(423).json({
        ok: false,
        error: "Insufficient SOL balance to arm live trading"
      });
    }

    S.emergencyStop = false;
    S.liveArmed = true;
    S.autoBuyArmed = true;

    if (S.settings) S.settings.autoEntry = true;

    S.liveArmedAt = new Date().toISOString();

    emit("risk_status", risk.riskStatusEvent());

    emit("live_trading_status", {
      liveArmed: true,
      autoBuyArmed: true,
      emergencyStop: false,
      timestamp: S.liveArmedAt
    });

    flushSave();

    await notify("LIVE TRADING ARMED. Automatic buying is enabled, subject to all risk and security checks.");

    return res.json({
      ok: true,
      liveArmed: true,
      autoBuyArmed: true,
      emergencyStop: false
    });
  } catch (error) {
    setEmergencyStop("live_arm_failed");

    return res.status(503).json({
      ok: false,
      error: "Unable to verify wallet readiness: " + error.message
    });
  }
});

app.post("/api/live/disarm", (req, res) => {
  S.liveArmed = false;
  S.autoBuyArmed = false;

  if (S.settings) {
    S.settings.autoEntry = false;
  }

  S.liveDisarmedAt = new Date().toISOString();

  emit("live_trading_status", {
    liveArmed: false,
    autoBuyArmed: false,
    emergencyStop: S.emergencyStop,
    timestamp: S.liveDisarmedAt
  });

  flushSave();

  return res.json({
    ok: true,
    liveArmed: false,
    autoBuyArmed: false,
    emergencyStop: S.emergencyStop
  });
});

/* ------------------------------------------------------- EMERGENCY STOP ------------------------------------------------------- */

app.post("/api/emergency-stop", async (req, res) => {
  const activate = req.body?.activate;

  if (typeof activate !== "boolean") {
    return res.status(400).json({ ok: false, error: "activate must be true or false" });
  }

  if (!activate) {
    return res.status(423).json({
      ok: false,
      error: "Emergency Stop cannot be cleared through this endpoint. Use the secured live re-arm process."
    });
  }

  setEmergencyStop("dashboard");

  await notify("Vankleff Solana Hunter: EMERGENCY STOP ACTIVATED.");

  return res.json({
    ok: true,
    emergencyStop: true,
    liveArmed: false,
    autoBuyArmed: false
  });
});

/* ------------------------------------------------------- REQUEST VALIDATION ------------------------------------------------------- */

function validRequestId(id) {
  return typeof id === "string" && id.trim().length > 0 && id.length <= 160;
}

function createAutoRequestId(token) {
  return "auto_" + token.address + "_" + Math.floor(Date.now() / 10000);
}

/* ------------------------------------------------------- BUY EXECUTION ------------------------------------------------------- */

async function enterPosition(token, requestId) {
  if (entryQueue.has(requestId)) {
    return entryQueue.get(requestId);
  }

  const operation = executeEntry(token, requestId);

  entryQueue.set(requestId, operation);

  try {
    return await operation;
  } finally {
    entryQueue.delete(requestId);
  }
}

async function executeEntry(token, requestId) {
  let claim;

  try {
    claim = claimRequest(requestId, { kind: "buy", address: token.address });
  } catch (error) {
    return { ok: false, reason: error.message };
  }

  if (!claim.claimed) {
    if (claim.prev?.status === "CONFIRMED" && claim.prev.signature) {
      return { ok: true, signature: claim.prev.signature, duplicate: true };
    }

    return {
      ok: false,
      reason: "Request already " + claim.prev?.status + ". Reconcile before retrying."
    };
  }

  let submitted = false;

  try {
    if (S.emergencyStop || S.liveArmed !== true || S.autoBuyArmed !== true) {
      throw new Error("Live trading or automatic buying is not armed");
    }

    if (!config.live) {
      throw new Error("Live trading is disabled");
    }

    if (S.stateLoadFailed) {
      throw new Error("Persistent state is not safe to use");
    }

    if (S.settings?.riskManagementEnabled !== true) {
      throw new Error("Risk management must remain enabled");
    }

    const initialGuard = risk.canEnter();

    if (!initialGuard.ok) {
      throw new Error(initialGuard.reason);
    }

    const fresh = await scan.refreshToken(token.address);

    if (S.emergencyStop || S.liveArmed !== true || S.autoBuyArmed !== true) {
      throw new Error("Trading was disarmed during token validation");
    }

    if (fresh.securityStatus !== "passed") {
      throw new Error("Security check has not passed: " + fresh.securityStatus);
    }

    const scannerCheck = scan.preTrade(fresh);

    if (!scannerCheck.ok) {
      throw new Error("Token failed scanner filters: " + scannerCheck.reasons.join(", "));
    }

    const finalGuard = risk.canEnter();

    if (!finalGuard.ok) {
      throw new Error(finalGuard.reason);
    }

    if (S.emergencyStop || S.liveArmed !== true) {
      throw new Error("Live trading is no longer armed");
    }

    const settings = S.settings;

    const result = await execute.buyToken(
      fresh.address,
      settings.positionSize,
      settings.solNgnRate,
      requestId
    );

    submitted = true;

    if (!result || !result.sig) {
      throw new Error("Buy transaction did not return a verified signature");
    }

    if (result.status === "UNKNOWN" || result.status === "PENDING" || result.confirmed === false) {
      throw new Error("Buy transaction requires reconciliation");
    }

    const position = {
      id: "pos_" + Date.now() + "_" + crypto.randomBytes(4).toString("hex"),
      symbol: fresh.symbol,
      address: fresh.address,
      strategy: fresh.strategy || "early_hunter",
      solSpent: result.solSpent,
      remainingCostSol: result.solSpent,
      remainingCostNgn: settings.positionSize,
      tokenAmount: result.tokenAmount,
      remainingTokenAmount: result.tokenAmount,
      entryPriceSol: result.entryPriceSol,
      currentPriceSol: result.entryPriceSol,
      trailHigh: result.entryPriceSol,
      highPriceSol: result.entryPriceSol,
      remainingPct: 100,
      sizeNaira: settings.positionSize,
      securityStatus: fresh.securityStatus,
      buySignature: result.sig,
      tpLevels: [
        { gain: settings.tpGain1, pct: settings.tpPct1 },
        { gain: settings.tpGain2, pct: settings.tpPct2 }
      ].filter(level => level.gain > 0 && level.pct > 0),
      executedTps: [],
      openedAt: new Date().toISOString(),
      entryLiquidityUsd: fresh.liquidityUsd,
      liquidityUsd: fresh.liquidityUsd,
      priceUsd: fresh.priceUsd
    };

    S.positions.push(position);

    fresh.status = "bought";

    emit("token_discovered", fresh);
    emit("position_opened", position);

    recordRequest(requestId, "CONFIRMED", result.sig, {
      positionId: position.id
    });

    flushSave();

    risk.riskAlertCheck();

    await notify(
      "LIVE BUY: " +
        fresh.symbol +
        " | " +
        settings.positionSize +
        " NGN | Signature: " +
        result.sig
    );

    return {
      ok: true,
      signature: result.sig,
      positionId: position.id
    };
  } catch (error) {
    const previous = S.requests?.[requestId];

    if (previous?.signature || submitted) {
      recordRequest(requestId, "UNKNOWN", previous?.signature || null, { reason: error.message });
    } else {
      recordRequest(requestId, "FAILED", null, { reason: error.message });
    }

    flushSave();

    return {
      ok: false,
      reason: error.message,
      transactionStatus: previous?.signature || submitted ? "UNKNOWN" : "FAILED"
    };
  }
}

/* ------------------------------------------------------- BUY ROUTES ------------------------------------------------------- */

async function buyHandler(req, res) {
  const { requestId, address } = req.body || {};

  if (!validRequestId(requestId) || typeof address !== "string" || !address.trim()) {
    return res.status(400).json({ ok: false, reason: "Valid requestId and address are required" });
  }

  if (S.emergencyStop || S.liveArmed !== true || S.autoBuyArmed !== true || !config.live) {
    return res.status(423).json({ ok: false, reason: "Live trading is paused or disarmed" });
  }

  const result = await enterPosition({ address: address.trim() }, requestId);

  return res.status(result.ok ? 200 : 409).json(result);
}

app.post("/api/trades/buy", requireLiveReady, buyHandler);

/* Prevent a legacy paper-trade URL from accidentally submitting a real swap. */
app.post("/api/paper-trade", (req, res) => {
  return res.status(410).json({
    ok: false,
    error: "PAPER_TRADING_UNAVAILABLE",
    message: "This endpoint is disabled and cannot submit live transactions."
  });
});

/* ------------------------------------------------------- CLOSE POSITION ------------------------------------------------------- */

app.post("/api/close-position", async (req, res) => {
  const { positionId, requestId } = req.body || {};

  if (typeof positionId !== "string" || !positionId) {
    return res.status(400).json({ ok: false, reason: "positionId is required" });
  }

  const position = S.positions.find(item => item.id === positionId);

  if (!position) {
    return res.status(404).json({ ok: false, reason: "Position not found" });
  }

  const id = requestId || "manual_close_" + positionId + "_" + Date.now();

  if (!validRequestId(id)) {
    return res.status(400).json({ ok: false, reason: "Invalid requestId" });
  }

  if (closeQueue.has(id)) {
    const result = await closeQueue.get(id);
    return res.status(result.ok ? 200 : 409).json(result);
  }

  const operation = (async () => {
    const claim = claimRequest(id, { kind: "sell", positionId });

    if (!claim.claimed) {
      if (claim.prev?.status === "CONFIRMED" && claim.prev.signature) {
        return {
          ok: true,
          signature: claim.prev.signature,
          duplicate: true
        };
      }

      return {
        ok: false,
        reason: "Request already " + claim.prev?.status + ". Reconcile before retrying."
      };
    }

    try {
      const trade = await monitor.closePosition(position, 1, "manual_close", id);

      if (!trade || !trade.signature) {
        throw new Error("Close operation returned no confirmed signature");
      }

      recordRequest(id, "CONFIRMED", trade.signature);

      flushSave();

      return {
        ok: true,
        signature: trade.signature
      };
    } catch (error) {
      const previous = S.requests?.[id];

      recordRequest(id, previous?.signature ? "UNKNOWN" : "FAILED", previous?.signature || null, {
        reason: error.message
      });

      flushSave();

      return {
        ok: false,
        reason: error.message,
        transactionStatus: previous?.signature ? "UNKNOWN" : "FAILED"
      };
    }
  })();

  closeQueue.set(id, operation);

  try {
    const result = await operation;
    return res.status(result.ok ? 200 : 409).json(result);
  } finally {
    closeQueue.delete(id);
  }
});

/* ------------------------------------------------------- SCANNER ------------------------------------------------------- */

app.post("/api/scan", async (req, res) => {
  try {
    const strategy = req.body?.strategy === "confirmation_hunter" ? "confirmation_hunter" : "early_hunter";
    const result = await scan.runScan(strategy);
    return res.json({ ok: true, result });
  } catch (error) {
    return res.status(500).json({ ok: false, error: error.message });
  }
});

/* ------------------------------------------------------- WALLET MONITORING ------------------------------------------------------- */

async function refreshWallet() {
  try {
    if (!execute.connection || !execute.wallet?.publicKey) {
      throw new Error("Wallet is not initialized");
    }

    const balance = await execute.connection.getBalance(execute.wallet.publicKey, "confirmed");
    const previousBalance = S.walletBalance;

    S.walletBalance = balance / 1e9;
    S.walletAddress = execute.wallet.publicKey.toBase58();
    S.reserved = config.reservedSol;

    const committed = risk.committedSol().value;

    S.available =
      committed === null
        ? null
        : Math.max(0, S.walletBalance - committed - config.reservedSol);

    markService("rpc", "ok");

    if (S.walletBalance <= LOW_BALANCE_WARNING_SOL && !balanceAlertActive) {
      balanceAlertActive = true;
      emit("risk_alert", {
        type: "LOW_WALLET_BALANCE",
        balance: S.walletBalance,
        threshold: LOW_BALANCE_WARNING_SOL
      });
      notify(
        "LOW WALLET BALANCE: " +
          S.walletBalance.toFixed(5) +
          " SOL. New purchases may be skipped."
      );
    }

    if (S.walletBalance > LOW_BALANCE_WARNING_SOL * 1.2) {
      if (balanceAlertActive) {
        balanceAlertActive = false;
        notify("Wallet balance has recovered above the low-balance warning threshold.");
      }
    }

    if (isNum(previousBalance) && S.walletBalance < previousBalance - 0.02) {
      emit("risk_alert", {
        type: "UNEXPECTED_WALLET_OUTFLOW",
        previousBalance,
        currentBalance: S.walletBalance
      });
      notify(
        "WARNING: Wallet SOL balance decreased unexpectedly. Check recent on-chain transactions."
      );
    }

    emit("wallet_updated", {
      walletBalance: S.walletBalance,
      available: S.available,
      reserved: S.reserved
    });

    flushSave();
  } catch (error) {
    markService("rpc", "error");
    console.error("Wallet refresh failed:", error.message);

    // A failed wallet/RPC readiness check blocks new buys. Existing positions
    // remain under the independent position monitor; re-arming is manual.
    if (S.liveArmed === true || S.autoBuyArmed === true) {
      setEmergencyStop("wallet_or_rpc_readiness_failed");
    }
  }
}

function startSupervisor() {
  if (supervisorTimer) return;

  supervisorTimer = setInterval(() => {
    refreshWallet().catch(() => {});
    risk.pushRiskStatus();
    risk.riskAlertCheck();
  }, 15000);

  if (supervisorTimer.unref) supervisorTimer.unref();

  refreshWallet().catch(() => {});
}

function startAutoScans() {
  if (earlyScanTimer || confirmationScanTimer) return;

  earlyScanTimer = setInterval(() => {
    scan.runScan("early_hunter").catch(error => {
      console.error("Early scan failed:", error.message);
    });
  }, 30000);

  confirmationScanTimer = setInterval(() => {
    scan.runScan("confirmation_hunter").catch(error => {
      console.error("Confirmation scan failed:", error.message);
    });
  }, 180000);

  if (earlyScanTimer.unref) earlyScanTimer.unref();
  if (confirmationScanTimer.unref) confirmationScanTimer.unref();
}

/* ------------------------------------------------------- WEBSOCKET AUTHENTICATION ------------------------------------------------------- */

ws.init(server, {
  authenticate(req) {
    const origin = req.headers.origin;
    if (!originAllowed(origin, req)) return false;
    return Boolean(authModule.verifySessionRequest(req));
  }
});

/* ------------------------------------------------------- ERROR HANDLING ------------------------------------------------------- */

app.use((error, req, res, next) => {
  console.error("HTTP error:", error.message);
  if (res.headersSent) return next(error);
  return res.status(500).json({ ok: false, error: "Internal server error" });
});

/* ------------------------------------------------------- START SERVICES ------------------------------------------------------- */

async function startServices() {
  S.emergencyStop = true;
  S.liveArmed = false;
  S.autoBuyArmed = false;

  if (S.settings) {
    S.settings.autoEntry = false;
    S.settings.riskManagementEnabled = true;
  }

  flushSave();

  const listener = scan.startListener();
  scan.startPolling();

  if (typeof scan.setAutoEntryHandler === "function") {
    scan.setAutoEntryHandler(token => {
      if (S.emergencyStop || S.liveArmed !== true || S.autoBuyArmed !== true) {
        return Promise.resolve({ ok: false, reason: "Automatic buying is not armed" });
      }
      return enterPosition(token, createAutoRequestId(token));
    });
  }

  monitor.startMonitor();
  startSupervisor();
  startAutoScans();

  server.listen(config.port, () => {
    console.log("Vankleff Solana Hunter backend listening on", config.port);
    console.log("Wallet:", S.walletAddress || "initializing");
    console.log("Auto-buy: OFF until explicitly armed");
    console.log("Emergency Stop: ON");
    console.log("Risk management: PERMANENTLY ON");
  });

  return listener;
}

/* ------------------------------------------------------- GRACEFUL SHUTDOWN ------------------------------------------------------- */

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;

  console.log("Shutdown requested:", signal);

  setEmergencyStop("server_shutdown");

  if (supervisorTimer) {
    clearInterval(supervisorTimer);
    supervisorTimer = null;
  }
  if (earlyScanTimer) {
    clearInterval(earlyScanTimer);
    earlyScanTimer = null;
  }
  if (confirmationScanTimer) {
    clearInterval(confirmationScanTimer);
    confirmationScanTimer = null;
  }

  try {
    if (typeof scan.stopPolling === "function") scan.stopPolling();
  } catch (_) {}

  try {
    if (typeof monitor.stopMonitor === "function") monitor.stopMonitor();
  } catch (_) {}

  try {
    if (typeof ws.shutdown === "function") ws.shutdown();
  } catch (_) {}

  try {
    await flushSave();
  } catch (_) {}

  server.close(async () => {
    try {
      await flushSave();
    } catch (_) {}
    process.exit(0);
  });

  setTimeout(() => {
    process.exit(1);
  }, 10000).unref();
}

process.on("SIGTERM", () => {
  shutdown("SIGTERM");
});

process.on("SIGINT", () => {
  shutdown("SIGINT");
});

process.on("uncaughtException", error => {
  console.error("Uncaught exception:", error);
  setEmergencyStop("uncaught_exception");
  shutdown("uncaughtException");
});

process.on("unhandledRejection", error => {
  console.error("Unhandled rejection:", error);
  setEmergencyStop("unhandled_rejection");
});

/* ------------------------------------------------------- INITIALIZATION ------------------------------------------------------- */

async function initialize() {
  try {
    load();

    if (S.stateLoadFailed) {
      throw new Error("Persistent state failed to load. Live trading is blocked.");
    }

    if (
      !config.apiAuthToken ||
      typeof config.apiAuthToken !== "string" ||
      config.apiAuthToken.length < 32
    ) {
      console.error("WARNING: API_AUTH_TOKEN is missing or too short. Privileged API actions will remain disabled.");
    }

    if (!allowedOrigins.size) {
      console.error("WARNING: CORS_ORIGINS is empty. Cross-origin browser access will be denied; same-origin dashboard access can still work.");
    }

    try {
      await execute.initWallet();
    } catch (walletError) {
      markService("wallet", "error");
      console.error("Wallet initialization failed; public dashboard will remain available:", walletError.message);
    }

    if (!execute.wallet?.publicKey || !execute.connection) {
      markService("wallet", "error");
      console.error("Trading wallet is unavailable. Live trading will remain blocked.");
    } else {
      markService("wallet", "ok");
    }

    // Keep the public dashboard, scanner telemetry and safe monitoring online
    // even when the trading wallet is unavailable. The live-arm route checks
    // wallet and RPC readiness independently before enabling any transactions.
    await startServices();
  } catch (error) {
    console.error("BACKEND STARTUP FAILED:", error.message);

    S.emergencyStop = true;
    S.liveArmed = false;
    S.autoBuyArmed = false;

    try {
      await flushSave();
    } catch (_) {}

    process.exitCode = 1;
  }
}

initialize();
