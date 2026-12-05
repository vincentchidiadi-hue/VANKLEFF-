

"use strict";

const { PublicKey } = require("@solana/web3.js"); const { WebSocket } = require("ws"); const { config, POLICY } = require("./config");

const { S, emit, markService, upsertToken, fetchJson, isNum } = require("./state");

const execute = require("./execute");

const PUMP_PROGRAM = new PublicKey( "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P" );

const WINDOW_MS = 300000; const RUGCHECK = "https://api.rugcheck.xyz/v1/tokens/"; const SOL_SPOT = "https://api.coinbase.com/v2/prices/SOL-USD/spot";

const curves = new Map(); const metas = new Map(); const trades = new Map(); const samples = new Map(); const rug = new Map();

const tracked = []; const rugQueue = []; const pendingRug = new Set(); const subscribedTrades = new Set(); const autoEntryInFlight = new Set();

let solUsdCache = { value: null, at: 0 };

let autoEntryHandler = null; let listenerSocket = null; let listenerStopped = false; let reconnectTimer = null; let reconnectAttempts = 0; let pollingStarted = false; let rugWorkerRunning = false;

function validMint(mint) { try { new PublicKey(mint); return true; } catch (_) { return false; } }

function curveAddress(mint) { return PublicKey.findProgramAddressSync( [ Buffer.from("bonding-curve"), new PublicKey(mint).toBuffer() ], PUMP_PROGRAM )[0]; }

async function solUsdPrice() { const now = Date.now();

if ( solUsdCache.value !== null && now - solUsdCache.at < 30000 ) { return solUsdCache.value; }

try { const response = await fetchJson(SOL_SPOT, { timeoutMs: 4000 });

const price = Number(response?.data?.amount);

if (Number.isFinite(price) && price > 0) {
  solUsdCache = {
    value: price,
    at: now
  };
}
  } catch (_) { /* Keep the last known reference price. */ }

return solUsdCache.value; }

function parseCurve(data) { if (!data || data.length < 49) return null;

try { const readU64 = offset => data.readBigUInt64LE(offset);

const curve = {
  vTokens: readU64(8),
  vSol: readU64(16),
  rTokens: readU64(24),
  rSol: readU64(32),
  complete: data[48] === 1
};

if (curve.vTokens <= 0n || curve.vSol <= 0n) {
  return null;
}

return curve;
} catch (_) { return null; } }

function curvePriceSol(curve) { if (!curve || curve.vTokens <= 0n) return null;

const tokenReserve = Number(curve.vTokens); const solReserve = Number(curve.vSol);

if ( !Number.isFinite(tokenReserve) || !Number.isFinite(solReserve) || tokenReserve <= 0 || solReserve <= 0 ) { return null; }

const price = (solReserve / 1e9) / (tokenReserve / 1e6);

return Number.isFinite(price) && price > 0 ? price : null; }

function trimHistory(mint, now = Date.now()) { const list = trades.get(mint) || [];

const kept = list.filter( item => now - item.t <= WINDOW_MS );

if (kept.length) { trades.set(mint, kept); } else { trades.delete(mint); }

const history = samples.get(mint) || [];

const keptSamples = history.filter( item => now - item.t <= WINDOW_MS + 30000 );

if (keptSamples.length) { samples.set(mint, keptSamples); } else { samples.delete(mint); } }

function tokenView(mint) { const curve = curves.get(mint); const meta = metas.get(mint) || {}; const security = rug.get(mint) || {};

if (!curve) return null;

const priceSol = curvePriceSol(curve); const solUsd = solUsdCache.value;

if ( !isNum(priceSol) || priceSol <= 0 || !isNum(solUsd) || solUsd <= 0 ) { return null; }

const now = Date.now();

trimHistory(mint, now);

const history = trades.get(mint) || [];

const buyVolume = history.reduce( (total, trade) => total + ( trade.side === "buy" ? trade.solAmount : 0 ), 0 );

const sellVolume = history.reduce( (total, trade) => total + ( trade.side === "sell" ? trade.solAmount : 0 ), 0 );

const priceHistory = samples.get(mint) || [];

const previous = priceHistory.find( sample => sample.t <= now - WINDOW_MS && isNum(sample.priceSol) && sample.priceSol > 0 );

const ageMinutes = meta.createdAt ? Math.max(0, (now - meta.createdAt) / 60000) : null;

const liquidityUsd = Number(curve.rSol) > 0 ? (Number(curve.rSol) / 1e9) * solUsd : null;

/*

Market cap must come from a verified supply-aware source.
Executable liquidity and price impact require a real quote.
Missing measurements must never be fabricated. */
const marketCapUsd = null; // PumpPortal event market-cap fields are not independently supply-verified.

const buyPressure = buyVolume + sellVolume > 0 ? sellVolume > 0 ? buyVolume / sellVolume : 99 : null;

const priceChange5mPct = previous && previous.priceSol > 0 ? ( (priceSol - previous.priceSol) / previous.priceSol ) * 100 : null;

const solNgnRate = isNum(S.settings?.solNgnRate) && S.settings.solNgnRate > 0 ? S.settings.solNgnRate : null;

return { id: "tok_" + mint, address: mint, symbol: meta.symbol || "?", name: meta.name || "", source: "pump_launch",

strategy: "early_hunter",

createdAt: meta.createdAt
  ? new Date(meta.createdAt).toISOString()
  : null,

launchedAt: meta.createdAt
  ? new Date(meta.createdAt).toISOString()
  : null,

discoveredAt: meta.discoveredAt
  ? new Date(meta.discoveredAt).toISOString()
  : new Date(now).toISOString(),

ageMinutes,

priceUsd: priceSol * solUsd,
priceSol,
solUsd,

liquidityUsd,
marketCap: marketCapUsd,
fdv: marketCapUsd,

trades5m: history.length,
buyPressure,
buyVolumeSol: buyVolume,
sellVolumeSol: sellVolume,
priceChange5mPct,

executableLiquidityUsd: null,
priceImpactPct: null,

curveComplete: curve.complete,

score: Math.round(
  history.length +
  (
    buyPressure !== null
      ? Math.min(99, buyPressure * 10)
      : 0
  )
),

securityStatus: security.status || "pending",

securityNotes:
  security.notes ||
  (
    pendingRug.has(mint)
      ? "Security check running"
      : "Security check queued"
  ),

status: "candidate",
bondingCurve: curveAddress(mint).toBase58(),
solNgnRate
}; }

function broadcastToken(mint) { const token = tokenView(mint);

if (!token) return;

upsertToken(token); emit("token_discovered", token); }

function subscribeToTokenTrades(mint) { if ( !listenerSocket || listenerSocket.readyState !== WebSocket.OPEN || subscribedTrades.has(mint) || !config.pumpPortalApiKey ) { return; }

try { listenerSocket.send( JSON.stringify({ method: "subscribeTokenTrade", keys: [mint] }) );

subscribedTrades.add(mint);
} catch (error) { console.error( "Trade subscription failed:", error.message ); } }

function handleTradeEvent(event) { const mint = event.mint;

if (!mint || !validMint(mint) || !metas.has(mint)) return;

const side = String(event.txType || "").toLowerCase();

if (side !== "buy" && side !== "sell") return;

const solAmount = Number(event.solAmount);

if (!Number.isFinite(solAmount) || solAmount <= 0) { return; }

const now = Date.now(); const list = trades.get(mint) || [];

list.push({ t: now, side, solAmount });

trades.set(mint, list); trimHistory(mint, now);

if ( isNum(event.marketCapSol) && event.marketCapSol > 0 ) { metas.get(mint).marketCapSol = event.marketCapSol; }

broadcastToken(mint); maybeAutoEnter(mint); }

async function pollTick() { const mints = tracked.filter( mint => metas.has(mint) );

if (!mints.length) return;

try { const addresses = mints.map(curveAddress);

const infos = await execute.connection.getMultipleAccountsInfo(
  addresses,
  "confirmed"
);

const now = Date.now();
let changed = false;

infos.forEach((info, index) => {
  const mint = mints[index];

  if (!info || !info.data) return;

  const curve = parseCurve(info.data);

  if (!curve) return;

  const previous = curves.get(mint);

  if (
    !previous ||
    previous.vSol !== curve.vSol ||
    previous.vTokens !== curve.vTokens ||
    previous.complete !== curve.complete
  ) {
    changed = true;
  }

  curves.set(mint, curve);

  const priceSol = curvePriceSol(curve);

  if (isNum(priceSol)) {
    const history = samples.get(mint) || [];

    history.push({
      t: now,
      priceSol
    });

    samples.set(mint, history);
    trimHistory(mint, now);
  }
});

S.feedFailures = 0;

const solUsd = solUsdCache.value;

if (Array.isArray(S.positions)) {
  S.positions.forEach(position => {
    const curve = curves.get(position.address);

    if (!curve) return;

    const priceSol = curvePriceSol(curve);

    if (!isNum(priceSol)) return;

    position.currentPriceSol = priceSol;

    if (isNum(solUsd)) {
      position.priceUsd = priceSol * solUsd;

      position.liquidityUsd =
        (Number(curve.rSol) / 1e9) * solUsd;
    }

    position.trailHigh = Math.max(
      position.trailHigh || 0,
      priceSol
    );

    position.highPriceSol = position.trailHigh;

    emit("position_updated", position);
  });
}

if (changed) {
  mints.forEach(mint => {
    broadcastToken(mint);
    maybeAutoEnter(mint);
  });
}

markService("scanner", "running");
} catch (error) { S.feedFailures = (S.feedFailures || 0) + 1;

markService("scanner", "error");

emit("risk_status", {
  emergencyStop: S.emergencyStop,
  realizedPnl: S.realizedPnl,
  feedFailures: S.feedFailures,
  message: "Scanner RPC polling failed"
});
} }

function startPolling() { if (pollingStarted) return;

pollingStarted = true;

setInterval(() => { pollTick().catch(error => { console.error( "Scanner polling error:", error.message ); }); }, config.pollIntervalMs);

setInterval(() => { solUsdPrice().catch(() => {}); }, 15000);

solUsdPrice().catch(() => {}); }

async function rugWorker() { if (rugWorkerRunning) return;

rugWorkerRunning = true;

try { while (rugQueue.length > 0) { const mint = rugQueue.shift();

  if (!mint || !metas.has(mint)) continue;

  pendingRug.add(mint);

  try {
    const response = await fetchJson(
      RUGCHECK + mint + "/report/summary",
      {
        timeoutMs: 7000
      }
    );

    const score = Number(response?.score_normalised);

    if (!Number.isFinite(score)) {
      rug.set(mint, {
        status: "unavailable",
        notes: "Security score unavailable"
      });
    } else if (score < 50) {
      rug.set(mint, {
        status: "passed",
        notes: "RugCheck score " + score
      });
    } else {
      rug.set(mint, {
        status: "failed",
        notes: "RugCheck score " + score + " — high risk"
      });
    }

    markService("rugcheck", "ok");
  } catch (_) {
    rug.set(mint, {
      status: "unavailable",
      notes: "RugCheck unavailable"
    });

    markService("rugcheck", "error");
  } finally {
    pendingRug.delete(mint);
  }

  broadcastToken(mint);
  maybeAutoEnter(mint);
}
} finally { rugWorkerRunning = false;

if (rugQueue.length > 0) {
  rugWorker().catch(error => {
    console.error(
      "RugCheck worker error:",
      error.message
    );
  });
}
} }

function onLaunch(event) { const mint = event?.mint;

if ( !mint || metas.has(mint) || !validMint(mint) ) { return; }

const now = Date.now(); const timestamp = Number(event.timestamp);

const normalizedTimestamp =
  Number.isFinite(timestamp) && timestamp > 0
    ? (timestamp < 1e12 ? timestamp * 1000 : timestamp)
    : now;
const createdAt = normalizedTimestamp <= now + 5 * 60 * 1000
  ? normalizedTimestamp
  : now;

const marketCapSol = Number(event.marketCapSol);

metas.set(mint, { symbol: event.symbol || event.name || "?", name: event.name || "", createdAt, discoveredAt: now,

marketCapSol:
  Number.isFinite(marketCapSol) && marketCapSol > 0
    ? marketCapSol
    : null
});

const virtualTokens = Number(event.vTokensInBondingCurve); const virtualSol = Number(event.vSolInBondingCurve);

if ( Number.isFinite(virtualTokens) && Number.isFinite(virtualSol) && virtualTokens > 0 && virtualSol > 0 ) { curves.set(mint, { vTokens: BigInt(Math.floor(virtualTokens)), vSol: BigInt(Math.floor(virtualSol)), rTokens: 0n, rSol: 0n, complete: false }); }

tracked.unshift(mint);

if (tracked.length > config.maxTracked) { const removed = tracked.pop();

if (removed) {
  subscribedTrades.delete(removed);
}
}

subscribeToTokenTrades(mint);

rugQueue.push(mint);

rugWorker().catch(error => { console.error( "RugCheck worker error:", error.message ); });

broadcastToken(mint); }

function startListener() { markService("listener", "connecting");

listenerStopped = false;

function connect() { if (listenerStopped) return;

let url = config.pumpPortalWs;

if (config.pumpPortalApiKey) {
  const separator = url.includes("?") ? "&" : "?";

  url +=
    separator +
    "api-key=" +
    encodeURIComponent(config.pumpPortalApiKey);
}

const socket = new WebSocket(url);

listenerSocket = socket;

socket.on("open", () => {
  reconnectAttempts = 0;
  subscribedTrades.clear();

  try {
    socket.send(
      JSON.stringify({
        method: "subscribeNewToken"
      })
    );

    if (config.pumpPortalApiKey) {
      for (const mint of tracked) {
        subscribeToTokenTradesAfterOpen(socket, mint);
      }
    }

    markService("listener", "running");
  } catch (error) {
    console.error(
      "PumpPortal subscription error:",
      error.message
    );

    try {
      socket.terminate();
    } catch (_) {}
  }
});

socket.on("message", raw => {
  try {
    const event = JSON.parse(raw.toString());

    if (!event || typeof event !== "object") return;

    if (
      event.mint &&
      event.txType === "create"
    ) {
      onLaunch(event);
      return;
    }

    if (
      event.mint &&
      (
        event.txType === "buy" ||
        event.txType === "sell"
      )
    ) {
      handleTradeEvent(event);
    }
  } catch (error) {
    console.error(
      "PumpPortal message rejected:",
      error.message
    );
  }
});

socket.on("close", () => {
  if (listenerSocket === socket) {
    listenerSocket = null;
  }

  scheduleReconnect();
});

socket.on("error", error => {
  console.error(
    "PumpPortal WebSocket error:",
    error.message
  );

  try {
    socket.terminate();
  } catch (_) {}

  scheduleReconnect();
});
}

function scheduleReconnect() { if (listenerStopped || reconnectTimer) return;

reconnectAttempts += 1;

markService(
  "listener",
  reconnectAttempts > 3
    ? "error"
    : "reconnecting"
);

const delay = Math.min(
  30000,
  1000 * 2 ** Math.min(reconnectAttempts, 5)
);

reconnectTimer = setTimeout(() => {
  reconnectTimer = null;
  connect();
}, delay);
}

connect();

return { stop() { listenerStopped = true;

  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  const socket = listenerSocket;
  listenerSocket = null;

  if (socket) {
    try {
      socket.removeAllListeners();
      socket.close();
    } catch (_) {}
  }

  markService("listener", "stopped");
}
}; }

function subscribeToTokenTradesAfterOpen(socket, mint) { if ( !socket || socket.readyState !== WebSocket.OPEN || !validMint(mint) ) { return; }

try { socket.send( JSON.stringify({ method: "subscribeTokenTrade", keys: [mint] }) );

subscribedTrades.add(mint);
} catch (error) { console.error( "Trade resubscription failed:", error.message ); } }

function applyFilters(tokens, strategy) { const cfg = strategy === "confirmation_hunter" ? POLICY.confirm : POLICY.early;

const rejectCounts = { age: 0, liquidity: 0, marketCap: 0, activity: 0, chase: 0, priceImpact: 0, invalid: 0, security: 0 };

const candidates = []; const rejected = [];

for (const token of tokens) { const reasons = [];

if (token.curveComplete) {
  rejectCounts.invalid++;
  reasons.push("bonding curve completed");
}

if (!isNum(token.ageMinutes)) {
  rejectCounts.invalid++;
  reasons.push("token age unavailable");
} else if (token.ageMinutes > cfg.maxAgeMin) {
  rejectCounts.age++;
  reasons.push("token too old");
}

if (
  !isNum(token.liquidityUsd) ||
  token.liquidityUsd < cfg.liqMin ||
  token.liquidityUsd > cfg.liqMax
) {
  rejectCounts.liquidity++;
  reasons.push("liquidity outside range");
}

if (
  !isNum(token.marketCap) ||
  token.marketCap < cfg.mcapMin ||
  token.marketCap > cfg.mcapMax
) {
  rejectCounts.marketCap++;
  reasons.push(
    "verified market cap unavailable or outside range"
  );
}

if (
  !isNum(token.trades5m) ||
  token.trades5m < cfg.trades5m
) {
  rejectCounts.activity++;
  reasons.push("insufficient verified trade activity");
}

if (
  !isNum(token.buyPressure) ||
  token.buyPressure < cfg.buyPressure
) {
  rejectCounts.activity++;
  reasons.push("buy pressure too low or unavailable");
}

if (!isNum(token.priceChange5mPct)) {
  rejectCounts.invalid++;
  reasons.push("5-minute price history unavailable");
} else if (
  token.priceChange5mPct > cfg.maxChasePct
) {
  rejectCounts.chase++;
  reasons.push("anti-chase limit exceeded");
}

if (
  !isNum(token.executableLiquidityUsd) ||
  token.executableLiquidityUsd < POLICY.execMinUsd
) {
  rejectCounts.priceImpact++;
  reasons.push("verified executable liquidity unavailable");
}

if (
  !isNum(token.priceImpactPct) ||
  token.priceImpactPct > POLICY.maxImpactPct
) {
  rejectCounts.priceImpact++;
  reasons.push(
    "verified price impact unavailable or too high"
  );
}

if (token.securityStatus !== "passed") {
  rejectCounts.security++;
  reasons.push("security check not passed");
}

if (reasons.length > 0) {
  rejected.push({
    symbol: token.symbol,
    address: token.address,
    reasons: reasons.join(", ")
  });
} else {
  candidates.push(token);
}
}

return { candidates, rc: rejectCounts, rejected }; }

async function runScan(strategy = "early_hunter") { const selectedStrategy = strategy === "confirmation_hunter" ? "confirmation_hunter" : "early_hunter";

const tokens = tracked .map(tokenView) .filter(Boolean) .map(token => ({ ...token, strategy: selectedStrategy }));

const result = applyFilters( tokens, selectedStrategy );

result.candidates.slice(0, 20).forEach(token => { upsertToken(token); emit("token_discovered", token); maybeAutoEnter(token.address, selectedStrategy); });

S.lastScan = { strategy: selectedStrategy, scanned: tokens.length, candidates: result.candidates.length, rejectCounts: result.rc, rejectedSample: result.rejected.slice(0, 8), sourceErrors: null, timestamp: new Date().toISOString() };

emit("scan_result", S.lastScan);

return S.lastScan; }

async function refreshToken(address) { if (!validMint(address)) { throw new Error("Invalid Solana token address"); }

if (!metas.has(address)) { const known = S.discoveredTokens.find( token => token.address === address );

if (!known) {
  throw new Error(
    "Token has not been discovered by the active launch feed"
  );
}

metas.set(address, {
  symbol: known.symbol || "?",
  name: known.name || "",

  createdAt: known.createdAt
    ? Date.parse(known.createdAt)
    : Date.now(),

  discoveredAt: Date.now(),
  marketCapSol: null
});

if (!tracked.includes(address)) {
  tracked.unshift(address);
}

subscribeToTokenTrades(address);
}

const account = await execute.connection.getAccountInfo( curveAddress(address), "confirmed" );

const curve = parseCurve(account && account.data);

if (!curve || curve.complete) { throw new Error( "Token does not have an active incomplete Pump.fun bonding curve" ); }

curves.set(address, curve);

const priceSol = curvePriceSol(curve);

if (isNum(priceSol)) { const history = samples.get(address) || [];

history.push({
  t: Date.now(),
  priceSol
});

samples.set(address, history);
}

const token = tokenView(address);

if (!token) { throw new Error( "Live price or SOL/USD reference is unavailable" ); }

upsertToken(token); emit("token_discovered", token);

return token; }

function preTrade(token) { if (!token || !validMint(token.address)) { return { ok: false, reasons: ["invalid token"] }; }

const strategy = token.strategy === "confirmation_hunter" ? "confirmation_hunter" : "early_hunter";

const current = tokenView(token.address);

if (!current) { return { ok: false, reasons: ["live token data unavailable"] }; }

const result = applyFilters( [ { ...current, strategy } ], strategy );

return result.candidates.length ? { ok: true, reasons: [] } : { ok: false, reasons: result.rejected[0]?.reasons.split(", ") || ["scanner rejected token"] }; }

function setAutoEntryHandler(handler) { autoEntryHandler = typeof handler === "function" ? handler : null; }

function maybeAutoEnter(mint, requestedStrategy = "early_hunter") {
  const settings = S.settings || {};

  // Fail closed: the scanner may discover tokens while live trading is disarmed.
  if (!config.live || S.liveArmed !== true || S.autoBuyArmed !== true) return;
  if (S.emergencyStop !== false) return;
  if (S.stateLoadFailed || settings.riskManagementEnabled !== true) return;
  if (settings.autoEntry !== true || settings.autoBuy !== true) return;
  if (config.autoEntry === false || !autoEntryHandler) return;
  if (!validMint(mint) || autoEntryInFlight.has(mint)) return;
  if (!Array.isArray(S.positions)) return;
  if (S.positions.some(position => position && position.address === mint)) return;

  const selectedStrategy =
    requestedStrategy === "confirmation_hunter"
      ? "confirmation_hunter"
      : "early_hunter";

  const token = tokenView(mint);
  if (!token || token.securityStatus !== "passed") return;

  token.strategy = selectedStrategy;
  const result = preTrade(token);
  if (!result.ok) return;

  autoEntryInFlight.add(mint);
  Promise.resolve()
    .then(() => {
      // Recheck every arming condition immediately before handing off.
      if (
        !config.live ||
        S.liveArmed !== true ||
        S.autoBuyArmed !== true ||
        S.emergencyStop !== false ||
        S.stateLoadFailed ||
        S.settings?.riskManagementEnabled !== true ||
        S.settings?.autoEntry !== true ||
        S.settings?.autoBuy !== true
      ) {
        return null;
      }
      return autoEntryHandler(token);
    })
    .catch(error => {
      console.error("Auto-entry rejected:", error.message);
    })
    .finally(() => {
      autoEntryInFlight.delete(mint);
    });
}

async function syncLiveSolRates() { const fallbackUsdNgn = Number(process.env.USD_NGN_RATE) || config.usdNgnRate || 1356.5;

const fallbackSolUsd = Number(process.env.SOL_USD_FALLBACK) || 68.75;

let solUsd = null; let usdNgn = fallbackUsdNgn; let source = "fallback";

try { const response = await fetchJson(SOL_SPOT, { timeoutMs: 5000 });

const price = Number(response?.data?.amount);

if (Number.isFinite(price) && price > 0) {
  solUsd = price;
  source = "coinbase";
}
} catch (_) {}

if (!solUsd) { try { const response = await fetchJson( "https://api.coingecko.com/api/v3/simple/price?ids=solana&vs_currencies=usd", { timeoutMs: 5000 } );

  const price = Number(response?.solana?.usd);

  if (Number.isFinite(price) && price > 0) {
    solUsd = price;
    source = "coingecko";
  }
} catch (_) {}
}

if (!solUsd) { try { const response = await fetchJson( "https://api.binance.com/api/v3/ticker/price?symbol=SOLUSDT", { timeoutMs: 5000 } );

  const price = Number(response?.price);

  if (Number.isFinite(price) && price > 0) {
    solUsd = price;
    source = "binance";
  }
} catch (_) {}
}

try { const response = await fetchJson( "https://open.er-api.com/v6/latest/USD", { timeoutMs: 5000 } );

const rate = Number(response?.rates?.NGN);

if (Number.isFinite(rate) && rate > 100) {
  usdNgn = rate;
}
} catch (_) {}

const effectiveSolUsd = solUsd || fallbackSolUsd;

const solNgn = Math.round(effectiveSolUsd * usdNgn * 100) / 100;

if (!S.settings) { S.settings = {}; }

S.settings.solNgnRate = solNgn;

S.marketPrices = {
  solUsd: effectiveSolUsd,
  usdNgn,
  solNgn,
  source: solUsd ? source : "fallback",
  verified: Boolean(solUsd),
  updatedAt: new Date().toISOString()
};

solUsdCache = {
  value: effectiveSolUsd,
  at: Date.now(),
  source: solUsd ? source : "fallback"
};

emit("market_prices", S.marketPrices);

return S.marketPrices; }

module.exports = { runScan, refreshToken, preTrade, startListener, startPolling, setAutoEntryHandler, syncLiveSolRates };

