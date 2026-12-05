

"use strict";

require("dotenv").config();

const path = require("path");
const { Keypair } = require("@solana/web3.js");
const bs58 = require("bs58");

// ============================================================
// CORE TRADING POLICY
// ============================================================

const POLICY = Object.freeze({
  dailyLossLimit: 1000,
  drawdownTrigger: 2500,
  maxPositions: 3,
  maxExposure: 3000,
  trailPct: 5,
  execMinUsd: 5000,
  maxImpactPct: 3,

  early: Object.freeze({
    maxAgeMin: 10,
    priorityAgeMin: 3,
    liqMin: 10000,
    liqMax: 100000,
    mcapMin: 20000,
    mcapMax: 300000,
    trades5m: 25,
    buyPressure: 1.15,
    maxChasePct: 20
  }),

  confirm: Object.freeze({
    maxAgeMin: 1440,
    liqMin: 25000,
    liqMax: 500000,
    mcapMin: 100000,
    mcapMax: 2000000,
    trades5m: 60,
    buyPressure: 1.2,
    maxChasePct: 25
  })
});

// ============================================================
// DEFAULT TRADING SETTINGS
// ============================================================

const DEFAULT_SETTINGS = Object.freeze({
  // Trading
  lossTrigger: 500,
  positionSize: Number(process.env.POSITION_SIZE_NGN) || 1500,
  positionSizeSol: 0.02,
  maxPositions: 3,
  maxExposure: 3000,

  // Risk management
  riskManagementEnabled: true,
  drawdownTrigger: 2500,
  dailyLossLimit: 1000,
  trailPct: 5,
  trailingEnabled: true,
  liquidityDropPct: 40,

  // Position management
  maxHoldHours: 6,

  // Take profit
  tpGain1: 500,
  tpPct1: 50,
  tpGain2: 1500,
  tpPct2: 25,

  // Currency
  solNgnRate: Number(process.env.SOL_NGN_RATE) || 93500,
  timezone: "Africa/Lagos",

  // Automatic trading
  autoEntry: true,

  // Profit management
  reinvest: true,
  profitReinvestPct: 100,

  // Low balance alerts
  lowBalanceWarningSol:
    Number(process.env.LOW_BALANCE_WARNING_SOL) || 0.1,

  // Financial accounting
  separateCapitalAndProfit: true,
  trackRealisedProfit: true,
  trackUnrealisedProfit: true,
  trackTradingFees: true,

  // Withdrawal protection
  profitWithdrawalsEnabled: true,
  requireWithdrawalApproval: true,
  reserveTransactionFees: true,

  // Intelligence
  marketIntelligenceEnabled: true,
  adaptiveStrategyEnabled: true,
  unapprovedSettingsDetectorEnabled: true,
  performanceIntelligenceEnabled: true,
  tradeVerificationEnabled: true,
  tradeRecoveryEnabled: true,

  // Configuration protection
  requireSettingsApproval: true,
  recordSettingsChanges: true
});

// ============================================================
// ENVIRONMENT CONFIGURATION
// ============================================================

const REQUIRED_ACK = "I_UNDERSTAND_LIVE_TRADING";
const env = process.env;

const config = {
  // Server
  port: Number.parseInt(env.PORT || "8080", 10),

  // Live trading
  live: env.LIVE_TRADING_ENABLED === "true",

  // Automatic entry defaults to ON.
  // Explicit AUTO_ENTRY=false can disable automatic buying.
  autoEntry:
    env.AUTO_ENTRY === undefined
      ? true
      : env.AUTO_ENTRY === "true",

  // Solana RPC
  rpcHttpUrl: env.RPC_HTTP_URL || "",
  rpcWsUrl: env.RPC_WS_URL || "",

  // PumpPortal
  pumpPortalWs: "wss://pumpportal.fun/api/data",
  pumpPortalApiKey: env.PUMPPORTAL_API_KEY || "",
  tradeApi: "https://pumpportal.fun/api/trade-local",

  // Transaction settings
  slippage: Number.parseInt(env.SLIPPAGE || "5", 10),
  priorityFee: Number(env.PRIORITY_FEE || "0.0005"),

  // Scanner
  pollIntervalMs: 3000,
  maxTracked: 40,

  // Persistent storage
  dataFile:
    env.DATA_FILE ||
    path.join(__dirname, "..", "data", "state.json"),

  // Notifications
  telegramToken: env.TELEGRAM_BOT_TOKEN || "",
  telegramChat: env.TELEGRAM_CHAT_ID || "",

  // API authentication
  apiAuthToken: env.API_AUTH_TOKEN || "",

  // Currency conversion
  usdNgnRate: Number(env.USD_NGN_RATE) || 1356.5,

  // CORS
  corsOrigins: (env.CORS_ORIGINS || "")
    .split(",")
    .map(x => x.trim())
    .filter(Boolean),

  // Wallet protection
  reservedSol: Number(env.RESERVED_SOL) || 0.03,
  minWalletSol: Number(env.MIN_WALLET_SOL) || 0.05,

  // Low balance warning
  lowBalanceWarningSol:
    Number(env.LOW_BALANCE_WARNING_SOL) || 0.1,

  // Wallet secret — server-side only
  walletSecretKey: env.WALLET_SECRET_KEY || "",

  // Permanent risk management
  riskManagementEnabled: true,

  // Automatic profit reinvestment
  profitReinvestmentEnabled: true,
  profitReinvestPct: 100,

  // Profit withdrawal
  profitWithdrawalsEnabled: true,
  requireWithdrawalApproval: true,

  // Intelligence configuration
  intelligence: Object.freeze({
    market: true,
    adaptiveStrategy: true,
    settingsDetector: true,
    performance: true,
    transactionVerification: true,
    transactionRecovery: true,
    lowBalanceAlerts: true,
    capitalAccounting: true
  }),

  // Settings protection
  requireSettingsApproval: true,
  recordSettingsChanges: true,

  // Safe startup policy:
  // The state manager must reconcile persisted state and wallet
  // balances before releasing the emergency stop.
  emergencyStopDefault: true
};

// ============================================================
// WALLET KEY PARSING
// ============================================================

function parseWalletKey(rawKey) {
  const targetKey = rawKey || config.walletSecretKey;

  if (!targetKey || typeof targetKey !== "string") {
    return null;
  }

  const cleanKey = targetKey
    .trim()
    .replace(/^["']|["']$/g, "");

  try {
    let secretBytes;

    if (cleanKey.startsWith("[")) {
      const arr = JSON.parse(cleanKey);

      if (
        !Array.isArray(arr) ||
        arr.length !== 64 ||
        !arr.every(
          value =>
            Number.isInteger(value) &&
            value >= 0 &&
            value <= 255
        )
      ) {
        return null;
      }

      secretBytes = Uint8Array.from(arr);
    } else {
      const decoder = bs58.decode
        ? bs58
        : bs58.default;

      if (!decoder || typeof decoder.decode !== "function") {
        return null;
      }

      secretBytes = decoder.decode(cleanKey);

      if (secretBytes.length !== 64) {
        return null;
      }
    }

    return Keypair.fromSecretKey(secretBytes);
  } catch {
    return null;
  }
}

// ============================================================
// LIVE TRADING VALIDATION
// ============================================================

function assertLiveArmed() {
  const problems = [];

  // Report readiness without terminating the web server. The supervisor
  // must keep entries disarmed while any problem remains.
  if (env.LIVE_TRADING_ENABLED !== "true") {
    problems.push("LIVE_TRADING_ENABLED must be exactly true");
  }

  if (env.LIVE_TRADING_ACK !== REQUIRED_ACK) {
    problems.push("LIVE_TRADING_ACK must be exactly " + REQUIRED_ACK);
  }

  if (!parseWalletKey(config.walletSecretKey)) {
    problems.push("WALLET_SECRET_KEY is missing or invalid");
  }

  function isSecureUrl(value, protocol) {
    try {
      const parsed = new URL(value);
      return parsed.protocol === protocol && Boolean(parsed.hostname);
    } catch (_) {
      return false;
    }
  }

  if (!isSecureUrl(config.rpcHttpUrl, "https:")) {
    problems.push("RPC_HTTP_URL must be a valid HTTPS RPC endpoint");
  }

  if (!isSecureUrl(config.rpcWsUrl, "wss:")) {
    problems.push("RPC_WS_URL must be a valid secure WSS endpoint");
  }

  if (!Number.isInteger(config.port) || config.port < 1 || config.port > 65535) {
    problems.push("PORT must be an integer between 1 and 65535");
  }

  if (!Number.isInteger(config.slippage) || config.slippage < 1 || config.slippage > 25) {
    problems.push("SLIPPAGE must be an integer between 1 and 25");
  }

  if (!Number.isFinite(config.priorityFee) || config.priorityFee < 0 || config.priorityFee > 0.1) {
    problems.push("PRIORITY_FEE must be between 0 and 0.1 SOL");
  }

  if (!Number.isFinite(config.usdNgnRate) || config.usdNgnRate <= 0) {
    problems.push("USD_NGN_RATE must be positive");
  }

  if (!Number.isFinite(config.lowBalanceWarningSol) || config.lowBalanceWarningSol <= 0) {
    problems.push("LOW_BALANCE_WARNING_SOL must be positive");
  }

  if (!Number.isFinite(config.reservedSol) || config.reservedSol <= 0) {
    problems.push("RESERVED_SOL must be positive");
  }

  if (!Number.isFinite(config.minWalletSol) || config.minWalletSol < config.reservedSol) {
    problems.push("MIN_WALLET_SOL must be greater than or equal to RESERVED_SOL");
  }

  if (!Number.isFinite(DEFAULT_SETTINGS.positionSize) || DEFAULT_SETTINGS.positionSize <= 0) {
    problems.push("POSITION_SIZE_NGN must be positive");
  }

  if (!Number.isFinite(DEFAULT_SETTINGS.positionSizeSol) || DEFAULT_SETTINGS.positionSizeSol <= 0) {
    problems.push("POSITION_SIZE_SOL must be positive");
  }

  if (!Number.isFinite(DEFAULT_SETTINGS.maxExposure) || DEFAULT_SETTINGS.maxExposure <= 0) {
    problems.push("MAX_EXPOSURE must be positive");
  }

  if (!Number.isInteger(DEFAULT_SETTINGS.maxPositions) || DEFAULT_SETTINGS.maxPositions < 1) {
    problems.push("MAX_POSITIONS must be a positive integer");
  }

  if (!config.apiAuthToken || config.apiAuthToken.length < 32) {
    problems.push("API_AUTH_TOKEN must contain at least 32 characters");
  }

  if (
    config.corsOrigins.length === 0 ||
    config.corsOrigins.some(origin => {
      try {
        const parsed = new URL(origin);
        return !["https:", "http:"].includes(parsed.protocol) ||
          parsed.origin !== origin.replace(/\/$/, "");
      } catch (_) {
        return true;
      }
    })
  ) {
    problems.push("CORS_ORIGINS must contain valid authorised frontend origins");
  }

  return {
    ok: problems.length === 0,
    problems
  };
}

// ============================================================
// EXPORTS
// ============================================================

module.exports = {
  POLICY,
  DEFAULT_SETTINGS,
  config,
  REQUIRED_ACK,
  assertLiveArmed,
  parseWalletKey
};
