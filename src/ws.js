

"use strict";

const { WebSocketServer, WebSocket } = require("ws");
const crypto = require("crypto");

const { S, bus, snapshot, emit, notify, isNum } = require("./state");

const { POLICY, DEFAULT_SETTINGS, config } = require("./config");

const { riskStatusEvent } = require("./risk"); const scan = require("./scan");

let wss = null; let heartbeatTimer = null;

const MAX_CLIENTS = 20; const MAX_MESSAGES_PER_MINUTE = 60; const MAX_PAYLOAD_BYTES = 16 * 1024; const AUTH_TIMEOUT_MS = 5000;

const clientLimits = new WeakMap();

function send(client, type, data) { if ( !client || client.readyState !== WebSocket.OPEN ) { return; }

try { client.send(JSON.stringify({ type, data })); } catch (_) { /* A disconnected client must not interrupt server operations. */ } }

function broadcast(type, data) { if (!wss) { return; }

const payload = JSON.stringify({ type, data });

wss.clients.forEach(client => { if ( client.readyState === WebSocket.OPEN && client.isAuthenticated === true ) { try { client.send(payload); } catch (_) { /* Ignore individual client send failures. */ } } }); }

function getAllowedOrigins() { if (Array.isArray(config.corsOrigins)) { return config.corsOrigins .map(origin => String(origin).trim()) .filter(Boolean); }

return String(config.corsOrigins || "") .split(",") .map(origin => origin.trim()) .filter(Boolean); }

function validOrigin(origin) { if (typeof origin !== "string" || !origin) { return false; }

return getAllowedOrigins().includes(origin); }

function safeTokenMatch(candidate) {
  const expected = config.apiAuthToken;
  if (typeof expected !== "string" || expected.length < 32 ||
      typeof candidate !== "string" || candidate.length !== expected.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(candidate, "utf8"), Buffer.from(expected, "utf8"));
  } catch (_) { return false; }
}

function requireAdmin(client) {
  if (client && client.isAdminAuthenticated === true) return true;
  send(client, "error", "Administrator authentication is required for this action");
  return false;
}

function rateAllowed(client) { const now = Date.now(); let limits = clientLimits.get(client);

if ( !limits || now - limits.startedAt >= 60000 ) { limits = { startedAt: now, count: 0 };

clientLimits.set(client, limits);
}

limits.count++;

return limits.count <= MAX_MESSAGES_PER_MINUTE; }

function validatePatch(settings) { if ( !settings || typeof settings !== "object" || Array.isArray(settings) ) { return "Invalid settings payload"; }

const keys = Object.keys(settings);

if (!keys.length) { return "No settings were supplied"; }

const allowed = new Set( Object.keys(DEFAULT_SETTINGS) );

for (const [key, value] of Object.entries(settings)) { if (!allowed.has(key)) { return "Unknown setting: " + key; }

// Risk management is permanently enabled.
if (
  key === "riskManagementEnabled" &&
  value !== true
) {
  return "Risk management cannot be disabled";
}

// Emergency Stop is controlled separately.
if (key === "emergencyStop") {
  return "Use the emergency_stop command";
}

const expected = DEFAULT_SETTINGS[key];

if (typeof expected === "number") {
  if (!isNum(value) || value < 0) {
    return key + " must be a finite non-negative number";
  }
}

if (
  typeof expected === "boolean" &&
  typeof value !== "boolean"
) {
  return key + " must be boolean";
}

if (
  typeof expected === "string" &&
  (
    typeof value !== "string" ||
    value.length > 200
  )
) {
  return key + " must be a valid string";
}
}

const ceilings = { dailyLossLimit: POLICY.dailyLossLimit, drawdownTrigger: POLICY.drawdownTrigger, maxPositions: POLICY.maxPositions, maxExposure: POLICY.maxExposure, trailPct: POLICY.trailPct };

for (const [key, max] of Object.entries(ceilings)) { if ( settings[key] !== undefined && isNum(max) && settings[key] > max ) { return key + " cannot exceed policy " + max; } }

if ( settings.maxPositions !== undefined && !Number.isInteger(settings.maxPositions) ) { return "maxPositions must be an integer"; }

if ( settings.positionSize !== undefined && isNum(POLICY.maxExposure) && settings.positionSize > POLICY.maxExposure ) { return "positionSize exceeds maximum exposure policy"; }

const tp1 = settings.tpPct1 !== undefined ? settings.tpPct1 : S.settings.tpPct1;

const tp2 = settings.tpPct2 !== undefined ? settings.tpPct2 : S.settings.tpPct2;

if ( isNum(tp1) && isNum(tp2) && tp1 + tp2 > 100 ) { return "Take-profit percentages exceed 100%"; }

return null; }

function createChangeId() { return ( "setting_" + Date.now() + "_" + Math.random().toString(36).slice(2, 10) ); }

function proposeSettingsPatch(settings, client) { if (!S.pendingSettingChanges || typeof S.pendingSettingChanges !== "object" || Array.isArray(S.pendingSettingChanges)) { S.pendingSettingChanges = {}; }

const id = createChangeId();

const proposal = { id, source: "dashboard_websocket", status: "PENDING_APPROVAL", requestedAt: new Date().toISOString(), changes: { ...settings } };

S.pendingSettingChanges[id] = proposal;

emit("settings_change_pending", proposal);

send(client, "settings_change_pending", proposal);

notify( "Settings change requires approval before it can affect trading." );

return proposal; }

function activateEmergencyStop() {
  S.emergencyStop = true;
  S.liveArmed = false;
  S.autoBuyArmed = false;
  if (S.settings) S.settings.autoEntry = false;
  S.emergencyStopActivatedAt = new Date().toISOString();
  emit("risk_status", riskStatusEvent());
  emit("emergency_stop", {
    active: true, liveArmed: false, autoBuyArmed: false,
    timestamp: S.emergencyStopActivatedAt
  });
  notify("EMERGENCY STOP ACTIVATED. New purchases are disabled. Existing positions will continue to be monitored.");
}

async function handleMessage(client, message) { if (!client.isAuthenticated) { return; }

if ( !message || typeof message !== "object" || Array.isArray(message) ) { send(client, "error", "Invalid message"); return; }

if (typeof message.type !== "string") { send(client, "error", "Message type is required"); return; }

switch (message.type) {
case "admin_auth": {
  const token = message.data && message.data.token;
  client.isAdminAuthenticated = safeTokenMatch(token);
  if (client.adminAuthTimer) clearTimeout(client.adminAuthTimer);
  if (client.isAdminAuthenticated) {
    client.adminAuthTimer = setTimeout(() => {
      client.isAdminAuthenticated = false;
      client.adminAuthTimer = null;
      send(client, "admin_auth_expired", { authenticated: false });
    }, 15 * 60 * 1000);
    if (client.adminAuthTimer.unref) client.adminAuthTimer.unref();
  }
  send(client, "admin_auth_result", { authenticated: client.isAdminAuthenticated });
  break;
}
case "ping": { send(client, "pong", { timestamp: Date.now() }); break; }

case "subscribe":
case "get_state": {
  send(client, "state_snapshot", snapshot());
  break;
}

case "update_settings": {
  const settings = message.data;
  const error = validatePatch(settings);

  if (error) {
    send(client, "error", error);
    return;
  }

  // Dashboard changes are proposals. They do not silently
  // alter live trading or risk settings.
  const proposal = proposeSettingsPatch(
    settings,
    client
  );

  send(client, "settings_synced", {
    status: "PENDING_APPROVAL",
    proposalId: proposal.id
  });

  break;
}

case "emergency_stop": {
  const activate =
    message.data &&
    message.data.activate === true;

  // This interface can activate, never clear, Emergency Stop.
  if (!activate) {
    send(
      client,
      "error",
      "Emergency Stop can only be cleared through the secured live re-arm process"
    );
    return;
  }

  activateEmergencyStop();
  break;
}

case "run_scan": {
  const strategy =
    message.data &&
    message.data.strategy === "confirmation_hunter"
      ? "confirmation_hunter"
      : "early_hunter";

  try {
    const result = await scan.runScan(strategy);

    send(client, "scan_result", result || {
      strategy,
      completed: true
    });
  } catch (error) {
    send(
      client,
      "error",
      "Scan failed: " +
      String(error.message || error)
    );
  }

  break;
}

default: {
  send(client, "error", "Unknown command");
}
} }

function authenticateWithTimeout(authenticate, req) { return new Promise((resolve, reject) => { let settled = false;

const timer = setTimeout(() => {
  if (settled) {
    return;
  }

  settled = true;
  reject(new Error("WebSocket authentication timed out"));
}, AUTH_TIMEOUT_MS);

Promise.resolve()
  .then(() => authenticate(req))
  .then(result => {
    if (settled) {
      return;
    }

    settled = true;
    clearTimeout(timer);
    resolve(result === true);
  })
  .catch(error => {
    if (settled) {
      return;
    }

    settled = true;
    clearTimeout(timer);
    reject(error);
  });
}); }

function init(server, options = {}) { if (wss) { throw new Error( "WebSocket server is already initialized" ); }

const authenticate = options.authenticate;

if (typeof authenticate !== "function") { throw new Error( "WebSocket authentication is required. Pass an authenticate(req) function to ws.init()." ); }

wss = new WebSocketServer({ server, maxPayload: MAX_PAYLOAD_BYTES, perMessageDeflate: false,

verifyClient: (info, done) => {
  if (!validOrigin(info.origin)) {
    done(false, 403, "Origin not allowed");
    return;
  }

  authenticateWithTimeout(
    authenticate,
    info.req
  )
    .then(authenticated => {
      if (!authenticated) {
        done(false, 401, "Authentication required");
        return;
      }

      done(true);
    })
    .catch(() => {
      done(false, 401, "Authentication failed");
    });
}
});

function broadcastBusMessage(message) {
  if (!message || typeof message.type !== "string") return;
  broadcast(message.type, message.data);
}
bus.on("out", broadcastBusMessage);

wss.on("connection", client => { if (wss.clients.size > MAX_CLIENTS) { client.close( 1013, "Server connection limit reached" ); return; }

client.isAuthenticated = true;
client.isAlive = true;

client.on("pong", () => {
  client.isAlive = true;
});

client.on("message", raw => {
  if (!rateAllowed(client)) {
    client.close(
      1008,
      "Message rate limit exceeded"
    );
    return;
  }

  let message;

  try {
    message = JSON.parse(raw.toString());
  } catch (_) {
    send(client, "error", "Invalid JSON message");
    return;
  }

  Promise.resolve(
    handleMessage(client, message)
  ).catch(error => {
    send(
      client,
      "error",
      String(
        error.message ||
        "WebSocket command failed"
      )
    );
  });
});

client.on("error", () => {
  // Prevent an individual socket error from crashing the server.
});

client.on("close", () => {
  client.isAuthenticated = false;
  clientLimits.delete(client);
});

send(client, "state_snapshot", snapshot());
});

heartbeatTimer = setInterval(() => { if (!wss) { return; }

wss.clients.forEach(client => {
  if (!client.isAlive) {
    client.terminate();
    return;
  }

  client.isAlive = false;

  if (client.readyState === WebSocket.OPEN) {
    client.ping();
  }
});
}, 15000);

if (heartbeatTimer.unref) { heartbeatTimer.unref(); }

wss.on("close", () => { if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; } });

return wss; }

function shutdown() { if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }

if (wss) { bus.removeListener("out", broadcastBusMessage); wss.close(); wss = null; } }


module.exports = { init, broadcast, shutdown };

