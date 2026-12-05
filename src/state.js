

"use strict";

const fs = require("fs");
const path = require("path");
const { EventEmitter } = require("events");
const { DEFAULT_SETTINGS, POLICY, config } = require("./config");

const bus = new EventEmitter();
bus.setMaxListeners(50);

const MAX_DISCOVERED_TOKENS = 100;
const MAX_TRADE_HISTORY = 5000;
const MAX_REQUESTS = 10000;
const MAX_FINANCIAL_RECORDS = 10000;
const MAX_STATE_BYTES = 20 * 1024 * 1024;
const REQUEST_RETENTION_MS = 30 * 86400000;

const S = {
  settings: { ...DEFAULT_SETTINGS },

  positions: [],
  tradeHistory: [],
  discoveredTokens: [],

  // Trading controls
  realizedPnl: null,
  emergencyStop: true,
  liveArmed: false,
  autoBuyArmed: false,
  feedFailures: 0,

  // Service health
  serviceHealth: {
    rpc: "starting",
    telegram: config.telegramToken ? "configured" : "disabled",
    listener: "stopped",
    monitor: "idle",
    scanner: "idle",
    rugcheck: "unknown",
    state: "starting"
  },

  lastScan: null,

  // Market prices
  marketPrices: {
    solUsd: null,
    usdNgn: null,
    solNgn: null,
    source: null,
    updatedAt: null
  },

  // Wallet information
  walletBalance: null,
  walletAddress: null,
  available: null,
  reserved: null,
  feeReserve: null,

  // Transaction request ledger
  requests: {},

  // Approved configuration
  approvedSettings: null,
  pendingSettingChanges: {},

  // Financial accounting
  accounting: {
    version: 1,
    originalCapital: {},
    cumulativeRealizedProfit: {},
    reinvestedProfit: {},
    withdrawnProfit: {},
    unrealizedProfit: {},
    deposits: {},
    withdrawals: {},
    lastUpdatedAt: null
  },

  // Withdrawal records
  withdrawalRequests: {},

  // Intelligence status
  intelligence: {
    market: { enabled: true, status: "starting" },
    adaptiveStrategy: { enabled: true, status: "starting" },
    settingsDetector: { enabled: true, status: "starting" },
    performance: { enabled: true, status: "starting" },
    transactionVerification: { enabled: true, status: "starting" },
    transactionRecovery: { enabled: true, status: "starting" },
    lowBalanceAlerts: { enabled: true, status: "starting" },
    capitalAccounting: { enabled: true, status: "starting" }
  },

  // Alert tracking
  alerts: {
    lowBalanceActive: false,
    lastLowBalanceNotification: null,
    unapprovedSettings: [],
    lastAlertAt: null
  }
};

const isNum = value =>
  typeof value === "number" && Number.isFinite(value);

const has = value =>
  value !== null &&
  value !== undefined &&
  value !== "";

function safeArray(value) {
  return Array.isArray(value) ? value : [];
}

function safeObject(value) {
  return value &&
    typeof value === "object" &&
    !Array.isArray(value)
    ? value
    : {};
}

function validId(id) {
  return (
    typeof id === "string" &&
    id.trim().length > 0 &&
    id.length <= 160 &&
    id !== "__proto__" &&
    id !== "constructor" &&
    id !== "prototype"
  );
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

// These limits are fixed by the backend policy, not editable dashboard settings.
const PROTECTED_RISK_SETTINGS = Object.freeze({
  riskManagementEnabled: true,
  maxPositions: POLICY.maxPositions,
  maxExposure: POLICY.maxExposure,
  drawdownTrigger: POLICY.drawdownTrigger,
  dailyLossLimit: POLICY.dailyLossLimit,
  trailPct: POLICY.trailPct
});

function enforceRiskSettings(settings) {
  const safe = { ...DEFAULT_SETTINGS, ...safeObject(settings) };
  for (const [key, value] of Object.entries(PROTECTED_RISK_SETTINGS)) {
    safe[key] = value;
  }
  return safe;
}

function normalizeRequest(request) {
  if (!request || typeof request !== "object") {
    return null;
  }

  const status = String(
    request.status || "UNKNOWN"
  ).toUpperCase();

  return {
    ...request,

    status: [
      "SUBMITTED",
      "UNKNOWN",
      "CONFIRMED",
      "FAILED",
      "REJECTED"
    ].includes(status)
      ? status
      : "UNKNOWN",

    ts: isNum(request.ts)
      ? request.ts
      : Date.now()
  };
}

function normalizeAccounting(value) {
  const input = safeObject(value);

  const result = {
    version: 1,
    originalCapital: {},
    cumulativeRealizedProfit: {},
    reinvestedProfit: {},
    withdrawnProfit: {},
    unrealizedProfit: {},
    deposits: {},
    withdrawals: {},
    lastUpdatedAt: isNum(input.lastUpdatedAt)
      ? input.lastUpdatedAt
      : null
  };

  const fields = [
    "originalCapital",
    "cumulativeRealizedProfit",
    "reinvestedProfit",
    "withdrawnProfit",
    "unrealizedProfit",
    "deposits",
    "withdrawals"
  ];

  for (const field of fields) {
    const source = safeObject(input[field]);

    for (const [asset, amount] of Object.entries(source)) {
      if (
        /^[A-Z0-9_-]{2,20}$/.test(asset) &&
        isNum(amount) &&
        amount >= 0
      ) {
        result[field][asset] = amount;
      }
    }
  }

  return result;
}

function normalizeWithdrawalRequests(value) {
  const result = {};

  for (const [id, request] of Object.entries(
    safeObject(value)
  )) {
    if (!validId(id) || !request || typeof request !== "object") {
      continue;
    }

    const amount = request.amount;
    const asset = String(request.asset || "").toUpperCase();

    if (
      !isNum(amount) ||
      amount <= 0 ||
      !/^[A-Z0-9_-]{2,20}$/.test(asset)
    ) {
      continue;
    }

    const status = String(
      request.status || "PENDING"
    ).toUpperCase();

    result[id] = {
      ...request,
      amount,
      asset,
      status: [
        "PENDING",
        "APPROVED",
        "SUBMITTED",
        "CONFIRMED",
        "FAILED",
        "REJECTED",
        "UNKNOWN"
      ].includes(status)
        ? status
        : "UNKNOWN",
      ts: isNum(request.ts) ? request.ts : Date.now()
    };
  }

  return result;
}

// ============================================================
// PERSISTENCE
// ============================================================

let saveTimer = null;
let saveInProgress = false;
let saveAgain = false;
let loaded = false;
let stateLoadFailed = false;

function validateLoadedState(parsed) {
  if (
    !parsed ||
    typeof parsed !== "object" ||
    Array.isArray(parsed)
  ) {
    throw new Error("State file does not contain a valid object");
  }

  const arrays = [
    "positions",
    "tradeHistory",
    "discoveredTokens"
  ];

  for (const key of arrays) {
    if (
      Object.prototype.hasOwnProperty.call(parsed, key) &&
      !Array.isArray(parsed[key])
    ) {
      throw new Error("Invalid state field: " + key);
    }
  }

  const objects = [
    "settings",
    "requests",
    "serviceHealth",
    "marketPrices",
    "accounting",
    "approvedSettings",
    "pendingSettingChanges",
    "withdrawalRequests",
    "intelligence",
    "alerts"
  ];

  for (const key of objects) {
    if (
      parsed[key] !== undefined &&
      parsed[key] !== null &&
      (
        typeof parsed[key] !== "object" ||
        Array.isArray(parsed[key])
      )
    ) {
      throw new Error("Invalid state field: " + key);
    }
  }

  return parsed;
}

function load() {
  if (loaded) return;

  loaded = true;

  try {
    if (fs.existsSync(config.dataFile)) {
      const stats = fs.statSync(config.dataFile);

      if (stats.size > MAX_STATE_BYTES) {
        throw new Error("State file exceeds maximum allowed size");
      }

      const raw = fs.readFileSync(config.dataFile, "utf8");

      if (!raw.trim()) {
        throw new Error("State file is empty");
      }

      const parsed = validateLoadedState(JSON.parse(raw));

      const keys = [
        "settings",
        "positions",
        "tradeHistory",
        "discoveredTokens",
        "realizedPnl",
        "emergencyStop",
        "feedFailures",
        "serviceHealth",
        "lastScan",
        "requests",
        "marketPrices",
        "walletBalance",
        "walletAddress",
        "available",
        "reserved",
        "feeReserve",
        "approvedSettings",
        "pendingSettingChanges",
        "accounting",
        "withdrawalRequests",
        "intelligence",
        "alerts"
      ];

      for (const key of keys) {
        if (
          Object.prototype.hasOwnProperty.call(parsed, key)
        ) {
          S[key] = parsed[key];
        }
      }
    }
  } catch (error) {
    stateLoadFailed = true;

    console.error(
      "CRITICAL: State load failed. Trading must remain disabled:",
      error.message
    );
  }

  // Always require explicit re-arming after restart.
  S.emergencyStop = true;
  S.liveArmed = false;
  S.autoBuyArmed = false;

  S.realizedPnl = isNum(S.realizedPnl)
    ? S.realizedPnl
    : null;

  S.feedFailures =
    isNum(S.feedFailures) && S.feedFailures >= 0
      ? S.feedFailures
      : 0;

  S.positions = safeArray(S.positions);
  S.tradeHistory = safeArray(S.tradeHistory).slice(
    -MAX_TRADE_HISTORY
  );

  S.discoveredTokens = safeArray(
    S.discoveredTokens
  ).slice(-MAX_DISCOVERED_TOKENS);

  S.settings = enforceRiskSettings(S.settings);
  // The preference is retained; emergencyStop/liveArmed/autoBuyArmed
  // still require deliberate re-arming after every restart.

  S.serviceHealth = {
    ...S.serviceHealth,
    ...safeObject(S.serviceHealth)
  };

  S.marketPrices = {
    solUsd: null,
    usdNgn: null,
    solNgn: null,
    source: null,
    updatedAt: null,
    ...safeObject(S.marketPrices)
  };

  S.requests = safeObject(S.requests);

  const now = Date.now();

  for (const [id, request] of Object.entries(S.requests)) {
    if (!validId(id)) {
      delete S.requests[id];
      continue;
    }

    const normalized = normalizeRequest(request);

    if (!normalized) {
      delete S.requests[id];
      continue;
    }

    if (
      now - normalized.ts > REQUEST_RETENTION_MS &&
      normalized.status !== "SUBMITTED" &&
      normalized.status !== "UNKNOWN"
    ) {
      delete S.requests[id];
      continue;
    }

    if (
      normalized.status === "SUBMITTED" ||
      normalized.status === "UNKNOWN"
    ) {
      normalized.status = "UNKNOWN";
      normalized.note =
        "Transaction outcome requires on-chain reconciliation before retrying.";
    }

    S.requests[id] = normalized;
  }

  if (Object.keys(S.requests).length > MAX_REQUESTS) {
    console.error(
      "Request ledger exceeds configured limit. Manual reconciliation required."
    );

    S.emergencyStop = true;
  }

  S.accounting = normalizeAccounting(S.accounting);

  S.withdrawalRequests = normalizeWithdrawalRequests(
    S.withdrawalRequests
  );

  S.approvedSettings = enforceRiskSettings(
    S.approvedSettings || DEFAULT_SETTINGS
  );

  S.pendingSettingChanges = safeObject(
    S.pendingSettingChanges
  );

  S.intelligence = {
    ...S.intelligence,
    ...safeObject(S.intelligence)
  };

  S.alerts = {
    ...S.alerts,
    ...safeObject(S.alerts)
  };
  S.alerts.unapprovedSettings = safeArray(S.alerts.unapprovedSettings);

  if (stateLoadFailed) {
    S.emergencyStop = true;
    S.serviceHealth.state = "load_error";

    // CRITICAL:
    // Do not overwrite a corrupted state file.
    // Preserve it for manual recovery.
    return;
  }

  S.serviceHealth.state = "loaded";

  // First creation is allowed when no state file exists.
  save();
}

function serializeState() {
  return JSON.stringify(S, null, 2);
}

function writeState() {
  if (stateLoadFailed) {
    throw new Error(
      "Persistence disabled because the previous state failed to load. Recover the state file first."
    );
  }

  if (saveInProgress) {
    saveAgain = true;
    return;
  }

  saveInProgress = true;

  let temporaryFile = null;

  try {
    const directory = path.dirname(config.dataFile);

    fs.mkdirSync(directory, {
      recursive: true,
      mode: 0o700
    });

    const data = serializeState();

    if (Buffer.byteLength(data, "utf8") > MAX_STATE_BYTES) {
      throw new Error("Serialized state exceeds maximum size");
    }

    temporaryFile =
      config.dataFile +
      "." +
      process.pid +
      "." +
      Date.now() +
      ".tmp";

    const fd = fs.openSync(
      temporaryFile,
      "wx",
      0o600
    );

    try {
      fs.writeFileSync(fd, data, "utf8");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }

    fs.renameSync(temporaryFile, config.dataFile);

    temporaryFile = null;

    try {
      const directoryFd = fs.openSync(directory, "r");

      try {
        fs.fsyncSync(directoryFd);
      } finally {
        fs.closeSync(directoryFd);
      }
    } catch (_) {
      // Directory fsync is unsupported on some platforms.
    }

    S.serviceHealth.state = "saved";
  } catch (error) {
    console.error(
      "CRITICAL: State save failed:",
      error.message
    );

    S.emergencyStop = true;
    S.serviceHealth.state = "save_error";

    throw error;
  } finally {
    if (temporaryFile) {
      try {
        fs.unlinkSync(temporaryFile);
      } catch (_) {}
    }

    saveInProgress = false;

    if (saveAgain) {
      saveAgain = false;

      if (!stateLoadFailed) {
        save();
      }
    }
  }
}

function save() {
  if (stateLoadFailed) return;

  if (saveTimer) {
    clearTimeout(saveTimer);
  }

  saveTimer = setTimeout(() => {
    saveTimer = null;

    try {
      writeState();
    } catch (error) {
      console.error("State persistence error:", error.message);
    }
  }, 200);

  if (typeof saveTimer.unref === "function") {
    saveTimer.unref();
  }
}

function flushSave() {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }

  if (stateLoadFailed) {
    throw new Error(
      "Cannot flush state: previous state failed to load"
    );
  }

  writeState();
}

// ============================================================
// EVENTS
// ============================================================

function emit(type, data) {
  try {
    bus.emit("out", {
      type,
      data
    });
  } catch (error) {
    console.error("State event error:", error.message);
  }

  save();
}

function markService(key, value) {
  if (
    typeof key !== "string" ||
    !/^[a-zA-Z0-9_-]{1,40}$/.test(key)
  ) {
    return;
  }

  S.serviceHealth = {
    ...S.serviceHealth,
    [key]: String(value).slice(0, 50)
  };

  emit("service_health", S.serviceHealth);
}

function snapshot() {
  return {
    settings: S.settings,
    marketPrices: S.marketPrices,
    positions: S.positions,
    tradeHistory: S.tradeHistory,
    discoveredTokens: S.discoveredTokens.slice(
      -MAX_DISCOVERED_TOKENS
    ),

    realizedPnl: S.realizedPnl,
    accounting: S.accounting,
    emergencyStop: S.emergencyStop,
    feedFailures: S.feedFailures,
    serviceHealth: S.serviceHealth,
    lastScan: S.lastScan,

    intelligence: S.intelligence,
    alerts: S.alerts,

    liveEnabled: config.live
  };
}

// ============================================================
// TOKEN STORAGE
// ============================================================

function upsertToken(token) {
  if (
    !token ||
    typeof token.address !== "string" ||
    !token.address
  ) {
    return;
  }

  const index = S.discoveredTokens.findIndex(
    item => item.address === token.address
  );

  if (index >= 0) {
    S.discoveredTokens[index] = {
      ...S.discoveredTokens[index],
      ...token
    };
  } else {
    S.discoveredTokens.push(token);
  }

  if (
    S.discoveredTokens.length > MAX_DISCOVERED_TOKENS
  ) {
    S.discoveredTokens = S.discoveredTokens.slice(
      -MAX_DISCOVERED_TOKENS
    );
  }

  save();
}

// ============================================================
// TRANSACTION REQUEST LEDGER
// ============================================================

function claimRequest(id, metadata = {}) {
  if (!validId(id)) {
    throw new Error("Valid requestId required");
  }

  if (
    !metadata ||
    typeof metadata !== "object" ||
    Array.isArray(metadata)
  ) {
    throw new Error("Invalid request metadata");
  }

  if (stateLoadFailed) {
    throw new Error(
      "Trading disabled: state recovery is required"
    );
  }

  const previous = S.requests[id];

  if (previous) {
    return {
      claimed: false,
      prev: previous
    };
  }

  if (Object.keys(S.requests).length >= MAX_REQUESTS) {
    throw new Error(
      "Request ledger is full. Manual reconciliation required."
    );
  }

  S.requests[id] = {
    ...metadata,
    status: "SUBMITTED",
    ts: Date.now()
  };

  // Persist before allowing transaction execution.
  flushSave();

  return {
    claimed: true,
    prev: null
  };
}

function recordRequest(id, status, signature, extra = {}) {
  if (!validId(id)) {
    throw new Error("Valid requestId required");
  }

  if (
    !extra ||
    typeof extra !== "object" ||
    Array.isArray(extra)
  ) {
    throw new Error("Invalid request update");
  }

  const previous = S.requests[id];

  if (
    previous &&
    previous.status === "CONFIRMED" &&
    previous.signature
  ) {
    return {
      existing: true,
      prev: previous
    };
  }

  const nextStatus = String(
    status || "UNKNOWN"
  ).toUpperCase();

  const allowedStatuses = [
    "SUBMITTED",
    "UNKNOWN",
    "CONFIRMED",
    "FAILED",
    "REJECTED"
  ];

  if (!allowedStatuses.includes(nextStatus)) {
    throw new Error("Invalid transaction request status");
  }

  S.requests[id] = {
    ...(previous || {}),
    ...extra,
    status: nextStatus,
    signature:
      signature ||
      previous?.signature ||
      null,
    ts: Date.now()
  };

  save();

  return {
    existing: false,
    prev: previous || null
  };
}

// ============================================================
// TRADE HISTORY
// ============================================================

function addTrade(trade) {
  if (!trade || typeof trade !== "object") {
    throw new Error("Invalid trade record");
  }

  S.tradeHistory.push(trade);

  if (S.tradeHistory.length > MAX_TRADE_HISTORY) {
    S.tradeHistory = S.tradeHistory.slice(
      -MAX_TRADE_HISTORY
    );
  }

  save();

  return trade;
}

// ============================================================
// APPROVED SETTINGS INTELLIGENCE
// ============================================================

function proposeSettingsChange(id, changes, metadata = {}) {
  if (!validId(id)) {
    throw new Error("Valid settings change ID required");
  }

  if (
    !changes ||
    typeof changes !== "object" ||
    Array.isArray(changes)
  ) {
    throw new Error("Invalid settings changes");
  }

  const allowedKeys = Object.keys(DEFAULT_SETTINGS);
  const entries = Object.entries(changes);

  if (!entries.length || entries.length > allowedKeys.length) {
    throw new Error("Invalid number of settings changes");
  }

  for (const [key, value] of entries) {
    if (!allowedKeys.includes(key)) {
      throw new Error("Unknown setting: " + key);
    }

    if (Object.prototype.hasOwnProperty.call(PROTECTED_RISK_SETTINGS, key)) {
      throw new Error("Permanent risk control cannot be changed: " + key);
    }

    if (
      typeof value !== typeof DEFAULT_SETTINGS[key] ||
      (
        typeof value === "number" &&
        !Number.isFinite(value)
      )
    ) {
      throw new Error("Invalid value for setting: " + key);
    }
  }

  if (S.pendingSettingChanges[id]) {
    return S.pendingSettingChanges[id];
  }

  const proposal = {
    id,
    changes: clone(changes),
    metadata: safeObject(metadata),
    status: "PENDING_APPROVAL",
    createdAt: Date.now()
  };

  S.pendingSettingChanges[id] = proposal;

  S.alerts.unapprovedSettings.push({
    id,
    changes: clone(changes),
    createdAt: proposal.createdAt
  });

  emit("unapproved_settings_detected", proposal);

  return proposal;
}

function approveSettingsChange(id) {
  const proposal = S.pendingSettingChanges[id];

  if (
    !proposal ||
    proposal.status !== "PENDING_APPROVAL"
  ) {
    throw new Error("No pending settings proposal found");
  }

  const previous = {
    ...S.settings
  };

  const next = enforceRiskSettings({
    ...S.settings,
    ...proposal.changes
  });

  S.settings = next;
  S.approvedSettings = enforceRiskSettings({
    ...S.approvedSettings,
    ...proposal.changes
  });

  proposal.status = "APPROVED";
  proposal.approvedAt = Date.now();

  S.alerts.unapprovedSettings =
    S.alerts.unapprovedSettings.filter(
      item => item.id !== id
    );

  emit("settings_approved", {
    id,
    previous,
    current: S.settings
  });

  return S.settings;
}

function rejectSettingsChange(id) {
  const proposal = S.pendingSettingChanges[id];

  if (
    !proposal ||
    proposal.status !== "PENDING_APPROVAL"
  ) {
    throw new Error("No pending settings proposal found");
  }

  proposal.status = "REJECTED";
  proposal.rejectedAt = Date.now();

  S.alerts.unapprovedSettings =
    S.alerts.unapprovedSettings.filter(
      item => item.id !== id
    );

  emit("settings_rejected", {
    id
  });

  return proposal;
}

// ============================================================
// FINANCIAL ACCOUNTING
// ============================================================

function updateAccounting(field, asset, amount) {
  const allowedFields = [
    "originalCapital",
    "cumulativeRealizedProfit",
    "reinvestedProfit",
    "withdrawnProfit",
    "unrealizedProfit",
    "deposits",
    "withdrawals"
  ];

  const currency = String(asset || "").toUpperCase();

  if (
    !allowedFields.includes(field) ||
    !/^[A-Z0-9_-]{2,20}$/.test(currency) ||
    !isNum(amount) ||
    amount < 0
  ) {
    throw new Error("Invalid accounting update");
  }

  const current = S.accounting[field][currency] || 0;

  S.accounting[field][currency] = current + amount;
  S.accounting.lastUpdatedAt = Date.now();

  emit("accounting_updated", {
    field,
    asset: currency,
    amount,
    total: S.accounting[field][currency]
  });

  return S.accounting[field][currency];
}

function recordDeposit(asset, amount) {
  updateAccounting("deposits", asset, amount);
  updateAccounting("originalCapital", asset, amount);

  return S.accounting;
}

function recordRealizedProfit(asset, amount) {
  if (!isNum(amount) || amount <= 0) {
    throw new Error("Realized profit must be a positive finite amount");
  }

  updateAccounting(
    "cumulativeRealizedProfit",
    asset,
    amount
  );

  // Track only the configured share of confirmed, realized profit.
  const reinvestPct = Number.isFinite(config.profitReinvestPct)
    ? Math.max(0, Math.min(100, config.profitReinvestPct))
    : 0;
  if (config.profitReinvestmentEnabled) {
    updateAccounting(
      "reinvestedProfit",
      asset,
      amount * (reinvestPct / 100)
    );
  }

  emit("realized_profit_recorded", {
    asset: String(asset).toUpperCase(),
    amount,
    reinvestmentEnabled: Boolean(config.profitReinvestmentEnabled),
    reinvestedAmount: config.profitReinvestmentEnabled
      ? amount * (Number.isFinite(config.profitReinvestPct)
          ? Math.max(0, Math.min(100, config.profitReinvestPct)) / 100
          : 0)
      : 0
  });

  return S.accounting;
}

function recordUnrealizedProfit(asset, amount) {
  const currency = String(asset || "").toUpperCase();

  if (
    !/^[A-Z0-9_-]{2,20}$/.test(currency) ||
    !isNum(amount)
  ) {
    throw new Error("Invalid unrealized profit amount");
  }

  // Unrealized profit may be negative.
  S.accounting.unrealizedProfit[currency] = amount;
  S.accounting.lastUpdatedAt = Date.now();

  emit("unrealized_profit_updated", {
    asset: currency,
    amount
  });

  return S.accounting;
}

function recordProfitWithdrawal(asset, amount) {
  updateAccounting("withdrawals", asset, amount);
  updateAccounting("withdrawnProfit", asset, amount);

  return S.accounting;
}

// ============================================================
// WITHDRAWAL REQUEST RECORDS
// ============================================================

function createWithdrawalRequest(id, asset, amount, destination) {
  if (!validId(id)) {
    throw new Error("Valid withdrawal request ID required");
  }

  const currency = String(asset || "").toUpperCase();

  if (
    !/^[A-Z0-9_-]{2,20}$/.test(currency) ||
    !isNum(amount) ||
    amount <= 0 ||
    typeof destination !== "string" ||
    !destination.trim()
  ) {
    throw new Error("Invalid withdrawal request");
  }

  if (S.withdrawalRequests[id]) {
    return S.withdrawalRequests[id];
  }

  const request = {
    id,
    asset: currency,
    amount,
    destination: destination.trim(),
    status: "PENDING",
    ts: Date.now()
  };

  S.withdrawalRequests[id] = request;

  emit("withdrawal_requested", request);

  return request;
}

function updateWithdrawalRequest(id, status, details = {}) {
  if (!validId(id)) {
    throw new Error("Valid withdrawal request ID required");
  }

  const request = S.withdrawalRequests[id];

  if (!request) {
    throw new Error("Withdrawal request not found");
  }

  const allowed = [
    "PENDING",
    "APPROVED",
    "SUBMITTED",
    "CONFIRMED",
    "FAILED",
    "REJECTED",
    "UNKNOWN"
  ];

  const nextStatus = String(status || "").toUpperCase();

  if (!allowed.includes(nextStatus)) {
    throw new Error("Invalid withdrawal status");
  }

  if (request.status === "CONFIRMED") {
    throw new Error("Confirmed withdrawal cannot be changed");
  }

  Object.assign(request, safeObject(details), {
    status: nextStatus,
    updatedAt: Date.now()
  });

  emit("withdrawal_updated", request);

  return request;
}

// ============================================================
// LOW BALANCE ALERT TRACKING
// ============================================================

function updateLowBalanceAlert(balance, threshold) {
  if (
    !isNum(balance) ||
    balance < 0 ||
    !isNum(threshold) ||
    threshold <= 0
  ) {
    throw new Error("Invalid balance alert values");
  }

  const isLow = balance <= threshold;

  const wasLow = S.alerts.lowBalanceActive;

  S.alerts.lowBalanceActive = isLow;

  if (isLow && !wasLow) {
    S.alerts.lastLowBalanceNotification = Date.now();

    emit("low_balance_alert", {
      balance,
      threshold,
      active: true
    });

    return true;
  }

  if (!isLow && wasLow) {
    emit("balance_recovered", {
      balance,
      threshold,
      active: false
    });
  }

  return false;
}

// ============================================================
// NOTIFICATIONS
// ============================================================

async function notify(message) {
  if (!config.telegramToken || !config.telegramChat) {
    return;
  }

  const controller = new AbortController();

  const timer = setTimeout(() => {
    controller.abort();
  }, 5000);

  try {
    const response = await fetch(
      "https://api.telegram.org/bot" +
        config.telegramToken +
        "/sendMessage",
      {
        method: "POST",

        headers: {
          "Content-Type": "application/json"
        },

        body: JSON.stringify({
          chat_id: config.telegramChat,
          text: String(message).slice(0, 4000)
        }),

        signal: controller.signal
      }
    );

    if (!response.ok) {
      throw new Error(
        "Telegram notification failed: HTTP " +
          response.status
      );
    }
  } catch (error) {
    console.error(
      "Telegram notification error:",
      error.message
    );
  } finally {
    clearTimeout(timer);
  }
}

// ============================================================
// SAFE HTTP REQUEST
// ============================================================

async function fetchJson(url, options = {}) {
  let parsedUrl;

  try {
    parsedUrl = new URL(url);
  } catch (_) {
    throw new Error("Invalid request URL");
  }

  if (
    parsedUrl.protocol !== "https:" &&
    parsedUrl.hostname !== "localhost" &&
    parsedUrl.hostname !== "127.0.0.1"
  ) {
    throw new Error("Only HTTPS requests are permitted");
  }

  const timeoutMs = isNum(options.timeoutMs)
    ? Math.max(1000, Math.min(options.timeoutMs, 30000))
    : 7000;

  const controller = new AbortController();

  const timer = setTimeout(() => {
    controller.abort();
  }, timeoutMs);

  const {
    timeoutMs: ignoredTimeout,
    signal: suppliedSignal,
    ...fetchOptions
  } = options;

  let abortListener;

  try {
    if (suppliedSignal) {
      if (suppliedSignal.aborted) {
        throw new Error("Request aborted");
      }

      abortListener = () => controller.abort();

      suppliedSignal.addEventListener(
        "abort",
        abortListener,
        { once: true }
      );
    }

    const response = await fetch(parsedUrl.toString(), {
      ...fetchOptions,
      signal: controller.signal
    });

    if (!response.ok) {
      throw new Error(
        "HTTP " +
          response.status +
          " from " +
          parsedUrl.hostname
      );
    }

    return await response.json();
  } finally {
    clearTimeout(timer);

    if (suppliedSignal && abortListener) {
      suppliedSignal.removeEventListener(
        "abort",
        abortListener
      );
    }
  }
}

// ============================================================
// EXPORTS
// ============================================================

module.exports = {
  S,
  bus,
  isNum,
  has,

  load,
  save,
  flushSave,

  emit,
  markService,
  snapshot,

  upsertToken,

  claimRequest,
  recordRequest,
  addTrade,

  proposeSettingsChange,
  approveSettingsChange,
  rejectSettingsChange,

  updateAccounting,
  recordDeposit,
  recordRealizedProfit,
  recordUnrealizedProfit,
  recordProfitWithdrawal,

  createWithdrawalRequest,
  updateWithdrawalRequest,

  updateLowBalanceAlert,

  notify,
  fetchJson
};
