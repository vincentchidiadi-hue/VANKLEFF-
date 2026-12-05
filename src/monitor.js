

"use strict";

const {
S,
emit,
notify,
markService,
isNum
} = require("./state");

const {
riskAlertCheck,
remFrac,
unrealizedSolOf
} = require("./risk");

const { sellToken } = require("./execute");

const closing = new Set();
const closeCooldowns = new Map();

let monitorRunning = false;
let monitorInterval = null;

const CLOSE_RETRY_DELAY_MS = 10000;
const MAX_TRAIL_PCT = 5;
const MIN_REMAINING_PCT = 0.5;

function positionKey(position) {
return String(position?.id || position?.address || "");
}

function isActivePosition(position) {
return Boolean(
position &&
Array.isArray(S.positions) &&
S.positions.some(p => p && p.id === position.id)
);
}

function canAttemptClose(position) {
const key = positionKey(position);
const lastAttempt = closeCooldowns.get(key) || 0;

return Date.now() - lastAttempt >= CLOSE_RETRY_DELAY_MS;
}

function setCloseAttempt(position) {
closeCooldowns.set(positionKey(position), Date.now());
}

function clearCloseAttempt(position) {
closeCooldowns.delete(positionKey(position));
}

function getRemainingCostSol(position, fraction) {
if (isNum(position.remainingCostSol)) {
return Math.max(0, position.remainingCostSol);
}

if (isNum(position.solSpent)) {
return Math.max(0, position.solSpent * fraction);
}

return 0;
}

function getRemainingCostNgn(position, fraction) {
if (isNum(position.remainingCostNgn)) {
return Math.max(0, position.remainingCostNgn);
}

if (isNum(position.sizeNaira)) {
return Math.max(0, position.sizeNaira * fraction);
}

return 0;
}

function addTradeHistory(trade) {
if (!Array.isArray(S.tradeHistory)) {
S.tradeHistory = [];
}

S.tradeHistory.push(trade);

if (S.tradeHistory.length > 2000) {
S.tradeHistory = S.tradeHistory.slice(-2000);
}
}

function updatePositionAfterSell(position, result) {
const oldFraction = remFrac(position);

if (
!isNum(result.exitPct) ||
result.exitPct <= 0 ||
result.exitPct > 100
) {
throw new Error("Invalid executed sell percentage");
}

const executedFraction = Math.min(
1,
result.exitPct / 100
);

const oldCostSol = getRemainingCostSol(
position,
oldFraction
);

const oldCostNgn = getRemainingCostNgn(
position,
oldFraction
);

const remainingRatio = Math.max(
0,
1 - executedFraction
);

const oldTokenAmount = isNum(position.remainingTokenAmount)
? position.remainingTokenAmount
: isNum(position.tokenAmount)
? position.tokenAmount
: null;

if (
isNum(result.remainingTokenAmount) &&
result.remainingTokenAmount >= 0
) {
position.remainingTokenAmount =
result.remainingTokenAmount;
} else if (
oldTokenAmount !== null &&
isNum(result.soldTokenAmount) &&
result.soldTokenAmount >= 0
) {
position.remainingTokenAmount = Math.max(
0,
oldTokenAmount - result.soldTokenAmount
);
} else if (oldTokenAmount !== null) {
position.remainingTokenAmount =
oldTokenAmount * remainingRatio;
}

position.remainingCostSol = Math.max(
0,
oldCostSol * remainingRatio
);

position.remainingCostNgn = Math.max(
0,
oldCostNgn * remainingRatio
);

let newFraction = oldFraction * remainingRatio;

if (
isNum(position.tokenAmount) &&
position.tokenAmount > 0 &&
isNum(position.remainingTokenAmount)
) {
newFraction = Math.min(
oldFraction,
Math.max(
0,
position.remainingTokenAmount /
position.tokenAmount
)
);
}

position.remainingPct = Math.max(
0,
newFraction * 100
);

return {
oldFraction,
executedFraction,
newFraction
};
}

function createTrade(position, result, reason) {
return {
id:
"trd_" +
Date.now() +
"_" +
Math.random().toString(36).slice(2, 9),

timestamp: new Date().toISOString(),

symbol: position.symbol,
strategy: position.strategy,
address: position.address,

type: "sell",

sizeNaira: position.sizeNaira,

exitPct: result.exitPct,

partial:
  position.remainingPct > MIN_REMAINING_PCT,

netPnl: result.netPnl,

reason,

signature: result.sig,

realizedPnlDelta: result.netPnl

};
}

function isUncertainExecution(result, error) {
const status = String(
result?.status ||
result?.confirmationStatus ||
error?.code ||
""
).toUpperCase();

return (
status.includes("UNKNOWN") ||
status.includes("PENDING") ||
status.includes("SUBMITTED") ||
status.includes("TIMEOUT") ||
Boolean(result?.reconciliationRequired) ||
Boolean(error?.signature)
);
}

function markReconciliationRequired(position, signature, reason) {
position.closeState = "RECONCILIATION_REQUIRED";
position.closeReason = reason || "sell_outcome_unknown";

if (signature) {
position.pendingSellSignature = signature;
}

position.closeReconciliationAt = new Date().toISOString();

emit("position_updated", position);

notify(
"URGENT: Sell outcome for " +
position.symbol +
" needs on-chain reconciliation. Do not retry this sell until its transaction is checked."
);
}

async function closePosition(
position,
fraction,
reason,
requestId
) {
if (!position || !position.id) {
throw new Error("Invalid position");
}

if (!isNum(fraction) || fraction <= 0) {
throw new Error("Invalid position closing fraction");
}

if (!isActivePosition(position)) {
throw new Error("Position is no longer active");
}

if (
position.closeState === "RECONCILIATION_REQUIRED"
) {
throw new Error(
"Sell outcome requires on-chain reconciliation before another sell"
);
}

const key = positionKey(position);

if (closing.has(key)) {
throw new Error("Position is already being closed");
}

if (!canAttemptClose(position)) {
throw new Error(
"Position close is temporarily delayed after a previous attempt"
);
}

closing.add(key);
setCloseAttempt(position);

let result = null;

try {
const sellFraction = Math.min(1, fraction);

result = await sellToken(
  position,
  sellFraction,
  reason,
  requestId
);

if (
  !result ||
  typeof result.sig !== "string" ||
  !result.sig
) {
  throw new Error(
    "Sell execution did not return a valid transaction signature"
  );
}

if (
  result.confirmed === false ||
  result.status === "FAILED" ||
  result.status === "UNKNOWN" ||
  result.status === "PENDING"
) {
  if (isUncertainExecution(result)) {
    markReconciliationRequired(
      position,
      result.sig,
      reason
    );
  }

  throw new Error(
    "Sell transaction is not confirmed; position remains open"
  );
}

if (!isNum(result.netPnl)) {
  markReconciliationRequired(
    position,
    result.sig,
    reason
  );

  throw new Error(
    "Confirmed sell has no verified realized PnL; reconciliation required"
  );
}

const update = updatePositionAfterSell(
  position,
  result
);

const trade = createTrade(
  position,
  result,
  reason
);

S.realizedPnl =
  (isNum(S.realizedPnl) ? S.realizedPnl : 0) +
  result.netPnl;

if (S.accounting) {
  S.accounting.cumulativeRealizedProfit =
    (isNum(S.accounting.cumulativeRealizedProfit)
      ? S.accounting.cumulativeRealizedProfit
      : 0) + result.netPnl;

  S.accounting.realizedTradeCount =
    (Number.isInteger(S.accounting.realizedTradeCount)
      ? S.accounting.realizedTradeCount
      : 0) + 1;
}

addTradeHistory(trade);

emit("trade_recorded", trade);

const fullyClosed =
  position.remainingPct <= MIN_REMAINING_PCT ||
  (
    isNum(position.remainingTokenAmount) &&
    position.remainingTokenAmount <= 0
  );

if (fullyClosed) {
  S.positions = (Array.isArray(S.positions) ? S.positions : []).filter(
    p => p && p.id !== position.id
  );

  emit("position_closed", {
    id: position.id,
    address: position.address,
    symbol: position.symbol,
    trade,
    realizedPnl: S.realizedPnl
  });

  clearCloseAttempt(position);

  notify(
    "Closed " +
    position.symbol +
    " (" +
    reason +
    "): " +
    Math.round(result.netPnl) +
    " NGN"
  );
} else {
  emit("position_updated", position);

  notify(
    "Partial sell completed for " +
    position.symbol +
    ". Remaining position: " +
    position.remainingPct.toFixed(2) +
    "%"
  );
}

riskAlertCheck();

return trade;

} catch (error) {
console.error(
"Position close failed:",
position.symbol,
error.message
);

if (
  position.closeState !== "RECONCILIATION_REQUIRED" &&
  isUncertainExecution(result, error)
) {
  markReconciliationRequired(
    position,
    result?.sig || error?.signature,
    reason
  );
}

if (
  position.closeState !== "RECONCILIATION_REQUIRED"
) {
  clearCloseAttempt(position);
}

throw error;

} finally {
closing.delete(key);
}
}

function updateTrailingHigh(position) {
if (!isNum(position.currentPriceSol)) {
return;
}

if (
!isNum(position.trailHigh) ||
position.currentPriceSol > position.trailHigh
) {
position.trailHigh = position.currentPriceSol;
emit("position_updated", position);
}
}

function isMaxHoldReached(position, settings) {
if (
!isNum(settings.maxHoldHours) ||
settings.maxHoldHours <= 0 ||
!position.openedAt
) {
return false;
}

const openedAt = Date.parse(position.openedAt);

if (!Number.isFinite(openedAt)) {
return false;
}

return (
Date.now() - openedAt >
settings.maxHoldHours * 60 * 60 * 1000
);
}

function isLiquidityDropReached(position, settings) {
if (
!isNum(settings.liquidityDropPct) ||
settings.liquidityDropPct <= 0 ||
!isNum(position.entryLiquidityUsd) ||
position.entryLiquidityUsd <= 0 ||
!isNum(position.liquidityUsd)
) {
return false;
}

const drop =
(1 -
position.liquidityUsd /
position.entryLiquidityUsd) *
100;

return drop >= settings.liquidityDropPct;
}

async function processPosition(position, settings, rate) {
if (!position || typeof position !== "object" || !position.id) {
return;
}

if (
closing.has(positionKey(position)) ||
position.closeState === "RECONCILIATION_REQUIRED"
) {
return;
}

if (!isActivePosition(position)) {
return;
}

const remainingFraction = remFrac(position);

if (
!isNum(remainingFraction) ||
remainingFraction <= 0
) {
console.error(
"Invalid remaining position fraction:",
position.symbol
);

return;

}

const unrealized = unrealizedSolOf(position);

// Do not calculate exits using missing or invalid price data.
if (unrealized === null || !isNum(unrealized)) {
return;
}

const unrealizedNgn = unrealized * rate;

// Stop-loss.
if (
isNum(settings.lossTrigger) &&
settings.lossTrigger > 0 &&
unrealizedNgn <= -Math.abs(settings.lossTrigger)
) {
await closePosition(
position,
1,
"loss_trigger"
);

return;

}

updateTrailingHigh(position);

// Trailing stop.
if (
settings.trailingEnabled === true &&
isNum(position.trailHigh) &&
position.trailHigh > 0 &&
isNum(position.currentPriceSol) &&
isNum(settings.trailPct) &&
settings.trailPct > 0 &&
unrealizedNgn > 0
) {
const trailingPct = Math.min(
settings.trailPct,
MAX_TRAIL_PCT
);

const stopPrice =
  position.trailHigh *
  (1 - trailingPct / 100);

if (position.currentPriceSol <= stopPrice) {
  await closePosition(
    position,
    1,
    "trailing_stop"
  );

  return;
}

}

// Take-profit levels.
if (
Array.isArray(position.tpLevels) &&
position.tpLevels.length > 0
) {
const executed = Array.isArray(position.executedTps)
? position.executedTps
: [];

for (
  let index = 0;
  index < position.tpLevels.length;
  index++
) {
  const level = position.tpLevels[index];

  if (executed.includes(index)) {
    continue;
  }

  if (
    !level ||
    !isNum(level.gain) ||
    !isNum(level.pct) ||
    level.gain <= 0 ||
    level.pct <= 0 ||
    level.pct > 100
  ) {
    continue;
  }

  if (unrealizedNgn < level.gain) {
    continue;
  }

  // TP percentages represent a percentage of the original position.
  const sellFraction = Math.min(
    1,
    (level.pct / 100) / remainingFraction
  );

  if (sellFraction <= 0) {
    continue;
  }

  await closePosition(
    position,
    sellFraction,
    "take_profit_" + (index + 1)
  );

  if (isActivePosition(position)) {
    position.executedTps = executed.concat(index);
    emit("position_updated", position);
  }

  return;
}

}

if (!isActivePosition(position)) {
return;
}

// Maximum holding period.
if (isMaxHoldReached(position, settings)) {
await closePosition(
position,
1,
"max_hold"
);

return;

}

// Liquidity protection.
if (isLiquidityDropReached(position, settings)) {
await closePosition(
position,
1,
"liquidity_dropped"
);
}
}

async function monitorTick() {
if (monitorRunning) {
return;
}

monitorRunning = true;

try {
const positions = Array.isArray(S.positions)
? S.positions
: [];

markService(
  "monitor",
  positions.length ? "running" : "idle"
);

const settings = S.settings || {};
const rate = settings.solNgnRate;

if (!isNum(rate) || rate <= 0) {
  return;
}

// Emergency Stop blocks new buys. It must not stop management
// of positions that are already open.
for (const position of positions.slice()) {
  try {
    await processPosition(
      position,
      settings,
      rate
    );
  } catch (error) {
    console.error(
      "Monitor error:",
      position.symbol,
      error.message
    );
  }
}

const activeIds = new Set(
  (S.positions || []).map(position => positionKey(position))
);

for (const key of closeCooldowns.keys()) {
  if (!activeIds.has(key)) {
    closeCooldowns.delete(key);
  }
}

} finally {
monitorRunning = false;
}
}

function startMonitor() {
if (monitorInterval) {
return;
}

monitorInterval = setInterval(() => {
monitorTick().catch(error => {
console.error(
"Monitor execution error:",
error.message
);
});
}, 3000);

if (monitorInterval.unref) {
monitorInterval.unref();
}

console.log("Position monitor started");

// Start an immediate tick rather than waiting for the first interval.
monitorTick().catch(error => {
console.error(
"Initial monitor execution error:",
error.message
);
});
}

function stopMonitor() {
if (monitorInterval) {
clearInterval(monitorInterval);
monitorInterval = null;
}
}

module.exports = {
startMonitor,
stopMonitor,
monitorTick,
closePosition
};
