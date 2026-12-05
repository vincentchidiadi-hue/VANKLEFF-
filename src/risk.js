

"use strict";

const { S, emit, notify, isNum } = require("./state");
const { POLICY, config } = require("./config");

const MAX_SAFE_EXPOSURE = POLICY.maxExposure;
const MAX_SAFE_POSITIONS = POLICY.maxPositions;

function validLimit(value, fallback, maximum) {
if (!isNum(value) || value <= 0) return fallback;
return Math.min(value, maximum);
}

function remFrac(position) {
if (!position) return 0;

const pct = isNum(position.remainingPct)
? position.remainingPct
: 100;

return Math.max(0, Math.min(100, pct)) / 100;
}

function unrealizedSolOf(position) {
if (
!position ||
!isNum(position.solSpent) ||
!isNum(position.entryPriceSol) ||
!isNum(position.currentPriceSol) ||
position.entryPriceSol <= 0 ||
position.currentPriceSol <= 0
) {
return null;
}

const remainingFraction = remFrac(position);

const remainingCost = isNum(position.remainingCostSol)
? position.remainingCostSol
: position.solSpent * remainingFraction;

const remainingTokens = isNum(position.remainingTokenAmount)
? position.remainingTokenAmount
: isNum(position.tokenAmount)
? position.tokenAmount * remainingFraction
: null;

if (
remainingTokens === null ||
!isNum(remainingCost) ||
remainingTokens < 0 ||
remainingCost < 0
) {
return null;
}

const marketValue = remainingTokens * position.currentPriceSol;

if (!Number.isFinite(marketValue)) return null;

return marketValue - remainingCost;
}

function sumOver(selector, allowNegative = false) {
let total = 0;
let complete = true;

for (const position of S.positions) {
const value = selector(position);

if (
  !isNum(value) ||
  (!allowNegative && value < 0)
) {
  complete = false;
  continue;
}

total += value;

}

return {
value: complete ? total : null,
complete
};
}

function committedSol() {
return sumOver(position => {
if (isNum(position.remainingCostSol)) {
return position.remainingCostSol;
}

if (isNum(position.solSpent)) {
  return position.solSpent * remFrac(position);
}

return null;

});
}

function exposureNgn() {
return sumOver(position => {
if (isNum(position.remainingCostNgn)) {
return position.remainingCostNgn;
}

if (isNum(position.sizeNaira)) {
  return position.sizeNaira * remFrac(position);
}

return null;

});
}

function getLocalDateParts(date, timezone) {
const parts = new Intl.DateTimeFormat("en-CA", {
timeZone: timezone,
year: "numeric",
month: "2-digit",
day: "2-digit"
}).formatToParts(date);

const result = {};

for (const part of parts) {
result[part.type] = part.value;
}

return result;
}

function tradingDayStart(timezone) {
const tz = timezone || "Africa/Lagos";
const now = new Date();
const parts = getLocalDateParts(now, tz);

const target = {
year: Number(parts.year),
month: Number(parts.month),
day: Number(parts.day)
};

let guess = Date.UTC(
target.year,
target.month - 1,
target.day
);

for (let i = 0; i < 4; i++) {
const formatted = new Intl.DateTimeFormat("en-GB", {
timeZone: tz,
hour12: false,
year: "numeric",
month: "2-digit",
day: "2-digit",
hour: "2-digit",
minute: "2-digit",
second: "2-digit"
}).formatToParts(new Date(guess));

const values = {};

for (const part of formatted) {
  values[part.type] = part.value;
}

const represented = Date.UTC(
  Number(values.year),
  Number(values.month) - 1,
  Number(values.day),
  Number(values.hour) === 24 ? 0 : Number(values.hour),
  Number(values.minute),
  Number(values.second)
);

const expected = Date.UTC(
  target.year,
  target.month - 1,
  target.day
);

const difference = represented - expected;

if (difference === 0) break;

guess -= difference;

}

return new Date(guess);
}

function sumDailyLosses(history, timezone) {
if (!Array.isArray(history)) return null;

let start;

try {
start = tradingDayStart(timezone).getTime();
} catch (_) {
return null;
}

return history.reduce((total, trade) => {
if (
!trade ||
trade.type !== "sell" ||
!isNum(trade.netPnl) ||
trade.netPnl >= 0
) {
return total;
}

const timestamp = Date.parse(trade.timestamp || "");

if (!Number.isFinite(timestamp) || timestamp < start) {
  return total;
}

return total - trade.netPnl;

}, 0);
}

function getRealizedPnl() {
if (isNum(S.realizedPnl)) {
return S.realizedPnl;
}

if (
S.accounting &&
isNum(S.accounting.netRealizedPnl)
) {
return S.accounting.netRealizedPnl;
}

return null;
}

function riskValues() {
const settings = S.settings || {};

const dailyLossUsed = sumDailyLosses(
S.tradeHistory,
settings.timezone || "Africa/Lagos"
);

const unrealized = sumOver(unrealizedSolOf, true);

const solNgnRate = settings.solNgnRate;

const unrealizedNgn =
unrealized.value !== null &&
isNum(solNgnRate) &&
solNgnRate > 0
? unrealized.value * solNgnRate
: null;

const realized = getRealizedPnl();

const totalPnl =
realized !== null && unrealizedNgn !== null
? realized + unrealizedNgn
: null;

const exposure = exposureNgn();

const dailyLimit = validLimit(
settings.dailyLossLimit,
POLICY.dailyLossLimit,
POLICY.dailyLossLimit
);

const drawdownLimit = validLimit(
settings.drawdownTrigger,
POLICY.drawdownTrigger,
POLICY.drawdownTrigger
);

const maxPositions = Math.floor(validLimit(
settings.maxPositions,
MAX_SAFE_POSITIONS,
MAX_SAFE_POSITIONS
));

const maxExposure = validLimit(
settings.maxExposure,
MAX_SAFE_EXPOSURE,
MAX_SAFE_EXPOSURE
);

const dailyLimitHit =
dailyLossUsed === null ||
dailyLossUsed >= dailyLimit;

const drawdownValue =
totalPnl === null
? null
: Math.max(0, -totalPnl);

const drawdownHit =
drawdownValue === null ||
drawdownValue >= drawdownLimit;

const exposureUnknown = exposure.value === null;

const maxPositionHit =
!Array.isArray(S.positions) ||
S.positions.length >= maxPositions;

const exposureHit =
exposure.value !== null &&
exposure.value >= maxExposure;

const feedUnreliable =
!isNum(S.feedFailures) ||
S.feedFailures >= 3;

const riskManagementDisabled =
settings.riskManagementEnabled === false;

return {
dailyLossUsed,
dailyLimitHit,

drawdownValue,
drawdownHit,

maxPosHit: maxPositionHit,
expHit: exposureHit,

exposureUnknown,
feedUnreliable,
riskManagementDisabled,

exposure: exposure.value,
committedSol: committedSol().value,
unrealizedPnlNgn: unrealizedNgn,
totalPnl,

maxPositions,
maxExposure,
dailyLimit,
drawdownLimit

};
}

function canEnter(proposedSizeNgn) {
  const blocked = reason => ({ ok: false, reason });

  if (!config.live) {
    return blocked("Live trading is disabled in the server environment");
  }

  if (S.emergencyStop) {
    return blocked("Emergency stop is active");
  }

  if (S.liveArmed !== true || S.autoBuyArmed !== true) {
    return blocked("Live trading and automatic buying are not armed");
  }

  if (S.stateLoadFailed) {
    return blocked("Persistent state could not be verified");
  }

  if (!Array.isArray(S.positions)) {
    return blocked("Open positions cannot be verified");
  }

  if (S.settings?.riskManagementEnabled !== true) {
    return blocked("Risk management must remain enabled");
  }

  const risk = riskValues();

  if (risk.riskManagementDisabled) {
    return blocked("Risk management cannot be disabled");
  }

  if (risk.dailyLossUsed === null || risk.dailyLimitHit) {
    return blocked("Daily loss limit reached or daily loss data unavailable");
  }

  if (risk.drawdownValue === null || risk.drawdownHit) {
    return blocked("Portfolio drawdown limit reached or PnL cannot be verified");
  }

  if (risk.feedUnreliable) {
    return blocked("Market data feed unreliable");
  }

  if (risk.maxPosHit) {
    return blocked("Maximum positions reached");
  }

  if (risk.exposureUnknown || risk.exposure === null) {
    return blocked("Portfolio exposure cannot be verified");
  }

  if (risk.expHit) {
    return blocked("Maximum exposure reached");
  }

  if (S.serviceHealth?.state === "error") {
    return blocked("Persistent state storage is unhealthy");
  }

  if (S.serviceHealth?.rpc !== "ok") {
    return blocked("Solana RPC not healthy");
  }

  if (S.serviceHealth?.listener !== "running") {
    return blocked("Market data listener not running");
  }

  if (!isNum(S.walletBalance) || S.walletBalance <= 0) {
    return blocked("Wallet balance unavailable");
  }

  // When the caller does not supply a size, check the configured position size.
  // This prevents a no-argument readiness check from bypassing the wallet reserve.
  const requestedSize = proposedSizeNgn === undefined
    ? settingsPositionSize()
    : proposedSizeNgn;

  if (!isNum(requestedSize) || requestedSize <= 0) {
    return blocked("Approved position size is invalid or unavailable");
  }

  if (requestedSize > risk.maxExposure) {
    return blocked("Proposed trade exceeds maximum portfolio exposure");
  }

  if (risk.exposure + requestedSize > risk.maxExposure) {
    return blocked("Proposed trade would exceed maximum exposure");
  }

  const approvedSize = settingsPositionSize();
  if (!isNum(approvedSize) || requestedSize > approvedSize) {
    return blocked("Proposed trade exceeds the approved position size");
  }

  const solNgnRate = S.settings?.solNgnRate;
  if (!isNum(solNgnRate) || solNgnRate <= 0) {
    return blocked("SOL/NGN conversion rate unavailable");
  }

  const requiredSol = requestedSize / solNgnRate;
  const reserve = Math.max(
    isNum(config.reservedSol) ? config.reservedSol : 0,
    isNum(config.minWalletSol) ? config.minWalletSol : 0,
    isNum(S.feeReserve) ? S.feeReserve : 0
  );

  const availableSol = S.walletBalance - reserve;
  if (!isNum(requiredSol) || availableSol < requiredSol) {
    return blocked("Insufficient available SOL after fee reserve");
  }

  return { ok: true, reason: null };
}

function settingsPositionSize() {
const value = S.settings?.positionSize;

return isNum(value) && value > 0
? value
: null;
}

function riskAlertCheck() {
const risk = riskValues();

let message = null;

if (risk.riskManagementDisabled) {
message = "CRITICAL: Risk management is disabled. Trading blocked.";
} else if (risk.dailyLimitHit) {
message =
"Daily loss limit reached or daily loss data unavailable — new entries blocked";
} else if (risk.drawdownHit) {
message =
"Portfolio drawdown limit reached or PnL cannot be verified — new entries blocked";
} else if (risk.feedUnreliable) {
message =
"Market data feed is unreliable — new entries blocked";
} else if (risk.exposureUnknown) {
message =
"Portfolio exposure cannot be verified — new entries blocked";
} else if (risk.expHit) {
message =
"Maximum portfolio exposure reached — new entries blocked";
} else if (risk.maxPosHit) {
message =
"Maximum open positions reached";
}

if (message) {
emit("risk_alert", {
active: true,
message
});

notify(message);

} else {
emit("risk_alert", {
active: false
});
}
}

function riskStatusEvent() {
const risk = riskValues();

return {
emergencyStop: S.emergencyStop,
riskManagementEnabled: !risk.riskManagementDisabled,
realizedPnl: S.realizedPnl,
feedFailures: S.feedFailures,
exposure: risk.exposure,
committedSol: risk.committedSol,
dailyLossUsed: risk.dailyLossUsed,
dailyLimitHit: risk.dailyLimitHit,
drawdownValue: risk.drawdownValue,
drawdownHit: risk.drawdownHit,
maxPositions: risk.maxPositions,
maxExposure: risk.maxExposure
};
}

function pushRiskStatus() {
emit("risk_status", riskStatusEvent());
}

module.exports = {
remFrac,
unrealizedSolOf,
committedSol,
exposureNgn,
tradingDayStart,
sumDailyLosses,
riskValues,
canEnter,
riskAlertCheck,
riskStatusEvent,
pushRiskStatus
};
