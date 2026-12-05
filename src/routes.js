

"use strict";

const state = require("./state");
const { config } = require("./config");
const risk = require("./risk");
const execute = require("./execute");
const { requireAuth, requireCsrf, requireOrigin } = require("./auth");

const { S, emit, flushSave, isNum } = state;

const PENDING = "PENDING_APPROVAL";
const nowIso = () => new Date().toISOString();
const solOf = bucket => (bucket && isNum(bucket.SOL) ? bucket.SOL : 0);
const pnlOf = t => Number(t?.pnlSol ?? t?.realizedSol ?? t?.netSol ?? t?.pnl ?? 0) || 0;
const feeOf = t => Number(t?.feeSol ?? t?.feesSol ?? t?.fee ?? 0) || 0;

function fallbackCreateWithdrawalRequest(requestId, asset, amountSol, destination) {
  if (!S.withdrawalRequests || typeof S.withdrawalRequests !== "object") {
    S.withdrawalRequests = {};
  }
  const record = {
    id: requestId,
    asset: asset || "SOL",
    amountSol,
    destination,
    status: PENDING,
    signature: null,
    error: null,
    createdAt: nowIso()
  };
  S.withdrawalRequests[requestId] = record;
  return record;
}

function fallbackApproveSettingsChange(id) {
  const proposal = S.pendingSettingChanges?.[id];
  if (!proposal || proposal.status !== PENDING) return null;
  if (S.settings && proposal.changes && typeof proposal.changes === "object") {
    Object.assign(S.settings, proposal.changes);
  }
  proposal.status = "APPROVED";
  proposal.resolvedAt = nowIso();
  return proposal;
}

function fallbackRejectSettingsChange(id) {
  const proposal = S.pendingSettingChanges?.[id];
  if (!proposal || proposal.status !== PENDING) return null;
  proposal.status = "REJECTED";
  proposal.resolvedAt = nowIso();
  return proposal;
}

module.exports.attach = function attach(server) {
  const app = server.app;
  const setEmergencyStop = server.setEmergencyStop;
  const validateSettings = server.validateSettings;

  const createWithdrawalRequest =
    typeof state.createWithdrawalRequest === "function"
      ? state.createWithdrawalRequest
      : fallbackCreateWithdrawalRequest;

  const approveSettingsChange =
    typeof state.approveSettingsChange === "function"
      ? state.approveSettingsChange
      : fallbackApproveSettingsChange;

  const rejectSettingsChange =
    typeof state.rejectSettingsChange === "function"
      ? state.rejectSettingsChange
      : fallbackRejectSettingsChange;

  async function arm() {
    if (!config.live) {
      return { status: 423, body: { ok: false, error: "Live trading is disabled in the server environment" } };
    }
    if (!execute.wallet?.publicKey || !execute.connection) {
      return { status: 503, body: { ok: false, error: "Trading wallet is not initialized" } };
    }
    if (S.stateLoadFailed) {
      return { status: 423, body: { ok: false, error: "Persistent state could not be safely loaded" } };
    }
    if (Object.values(S.pendingSettingChanges || {}).some(p => p && p.status === PENDING)) {
      return { status: 423, body: { ok: false, error: "Pending settings changes must be resolved before arming" } };
    }
    if (S.settings?.riskManagementEnabled === false) {
      return { status: 423, body: { ok: false, error: "Risk management must remain enabled" } };
    }

    try {
      const lamports = await execute.connection.getBalance(execute.wallet.publicKey, "confirmed");
      S.walletBalance = lamports / 1e9;
      const reserve = isNum(config.reservedSol) ? config.reservedSol : 0;
      if (S.walletBalance <= reserve) {
        return { status: 423, body: { ok: false, error: "Insufficient SOL balance to arm live trading" } };
      }
    } catch (error) {
      if (typeof setEmergencyStop === "function") setEmergencyStop("live_arm_failed");
      return { status: 503, body: { ok: false, error: "Unable to verify wallet readiness: " + error.message } };
    }

    S.emergencyStop = false;
    S.liveArmed = true;
    S.autoBuyArmed = true;
    if (S.settings) S.settings.autoEntry = true;
    S.liveArmedAt = nowIso();

    if (typeof risk?.riskStatusEvent === "function") {
      emit("risk_status", risk.riskStatusEvent());
    }
    emit("live_trading_status", {
      liveArmed: true,
      autoBuyArmed: true,
      emergencyStop: false,
      timestamp: S.liveArmedAt
    });
    flushSave();

    return {
      status: 200,
      body: {
        ok: true,
        armed: true,
        autoBuy: true,
        emergencyStop: false,
        liveArmed: true,
        autoBuyArmed: true
      }
    };
  }

  function disarm() {
    S.liveArmed = false;
    S.autoBuyArmed = false;
    if (S.settings) S.settings.autoEntry = false;
    S.liveDisarmedAt = nowIso();

    emit("live_trading_status", {
      liveArmed: false,
      autoBuyArmed: false,
      emergencyStop: S.emergencyStop,
      timestamp: S.liveDisarmedAt
    });
    flushSave();

    return {
      status: 200,
      body: {
        ok: true,
        armed: false,
        autoBuy: false,
        emergencyStop: S.emergencyStop,
        liveArmed: false,
        autoBuyArmed: false
      }
    };
  }

  app.post("/api/live-trading", requireOrigin, requireAuth, requireCsrf, async (req, res) => {
    const activate = req.body?.activate;
    if (typeof activate !== "boolean") {
      return res.status(400).json({ ok: false, error: "activate must be true or false" });
    }
    const result = activate ? await arm() : disarm();
    return res.status(result.status).json(result.body);
  });

  app.post("/api/withdraw", requireOrigin, requireAuth, requireCsrf, (req, res) => {
    const requestId = String(req.body?.requestId || "");
    const destination = String(req.body?.destination || "").trim();
    const amountSol = Number(req.body?.amountSol);

    if (!requestId || requestId.length > 64) {
      return res.status(400).json({ ok: false, error: "A valid requestId is required" });
    }
    if (!isNum(amountSol) || amountSol <= 0) {
      return res.status(400).json({ ok: false, error: "amountSol must be a positive number" });
    }
    if (destination.length < 32 || destination.length > 44) {
      return res.status(400).json({ ok: false, error: "A valid Solana destination address is required" });
    }
    if (isNum(S.walletBalance) && amountSol > S.walletBalance) {
      return res.status(400).json({ ok: false, error: "Withdrawal exceeds the wallet balance" });
    }

    let request = S.withdrawalRequests?.[requestId];
    if (request) {
      const sameAmount = Number(request.amountSol) === amountSol;
      const sameDestination = String(request.destination || "") === destination;
      if (!sameAmount || !sameDestination) {
        return res.status(409).json({
          ok: false,
          error: "requestId has already been used for a different withdrawal"
        });
      }
    } else {
      request = createWithdrawalRequest(requestId, "SOL", amountSol, destination);
      flushSave();
    }

    return res.status(202).json({
      ok: true,
      id: request.id,
      status: request.status,
      signature: request.signature || null,
      approvalRequired: Boolean(config.requireWithdrawalApproval)
    });
  });

  app.get("/api/withdraw/status", requireAuth, (req, res) => {
    const request = S.withdrawalRequests?.[String(req.query.id || "")];
    if (!request) {
      return res.status(404).json({ ok: false, error: "Withdrawal request not found" });
    }
    return res.json({
      ok: true,
      id: request.id,
      status: request.status,
      signature: request.signature || null,
      error: request.error || null
    });
  });

  app.get("/api/capital", (req, res) => {
    const a = S.accounting || {};
    const realized = solOf(a.cumulativeRealizedProfit);
    const withdrawn = solOf(a.withdrawnProfit);

    return res.json({
      ok: true,
      currency: "SOL",
      originalCapital: solOf(a.originalCapital),
      realizedProfit: realized,
      reinvestedProfit: solOf(a.reinvestedProfit),
      withdrawnProfit: withdrawn,
      withdrawableProfit: Math.max(0, realized - withdrawn),
      unrealizedPnl: solOf(a.unrealizedProfit),
      walletBalance: isNum(S.walletBalance) ? S.walletBalance : null,
      solNgnRate: isNum(S.marketPrices?.solNgn) ? S.marketPrices.solNgn : null,
      updatedAt: nowIso()
    });
  });

  app.get("/api/performance", (req, res) => {
    const trades = Array.isArray(S.tradeHistory) ? S.tradeHistory : [];
    let wins = 0;
    let losses = 0;
    let netPnl = 0;
    let fees = 0;

    for (const trade of trades) {
      const pnl = pnlOf(trade);
      netPnl += pnl;
      fees += feeOf(trade);
      if (pnl > 0) wins += 1;
      else if (pnl < 0) losses += 1;
    }

    let drawdown = 0;
    try {
      if (typeof risk?.riskValues === "function") {
        const values = risk.riskValues();
        if (isNum(values?.drawdown)) drawdown = values.drawdown;
      }
    } catch (_) {
      drawdown = 0;
    }

    return res.json({
      ok: true,
      exits: trades.length,
      wins,
      losses,
      winRate: trades.length ? Number(((wins / trades.length) * 100).toFixed(2)) : 0,
      netPnl: Number(netPnl.toFixed(6)),
      fees: Number(fees.toFixed(6)),
      drawdown,
      updatedAt: nowIso()
    });
  });

  app.get("/api/transactions", (req, res) => {
    const items = Object.entries(S.requests || {})
      .map(([id, entry]) => {
        const amount = entry?.amountSol ?? entry?.solSpent ?? entry?.sizeSol ?? null;
        return {
          requestId: id,
          signature: entry?.signature || null,
          kind: entry?.kind || entry?.type || "trade",
          symbol: entry?.symbol || "",
          amountSol: isNum(amount) ? amount : null,
          status: String(entry?.status || "unknown").toLowerCase(),
          slot: isNum(entry?.slot) ? entry.slot : null,
          feeSol: isNum(entry?.feeSol) ? entry.feeSol : null,
          at: isNum(entry?.ts) ? new Date(entry.ts).toISOString() : null,
          error: entry?.error || null
        };
      })
      .filter(item => item.signature || item.at)
      .sort((a, b) => String(b.at || "").localeCompare(String(a.at || "")))
      .slice(0, 100);

    return res.json({ ok: true, items });
  });

  app.post("/api/verify-tx", async (req, res) => {
    const signature = String(req.body?.signature || "").trim();
    if (!signature) {
      return res.status(400).json({ ok: false, error: "signature is required" });
    }

    const connection = execute.connection;
    if (!connection) {
      return res.status(503).json({ ok: false, error: "Solana RPC is not initialized" });
    }

    try {
      const status = await connection.getSignatureStatus(signature, { searchTransactionHistory: true });
      const value = status?.value || null;

      let stateName = "unknown";
      let error = null;
      let slot = null;
      let feeSol = null;

      if (value) {
        slot = isNum(value.slot) ? value.slot : null;
        error = value.err ? JSON.stringify(value.err) : null;
        stateName = error
          ? "failed"
          : value.confirmationStatus === "finalized" || value.confirmationStatus === "confirmed"
            ? "confirmed"
            : "pending";
      }

      if (slot !== null) {
        try {
          const tx = await connection.getTransaction(signature, { maxSupportedTransactionVersion: 0 });
          if (tx?.meta?.fee != null) feeSol = tx.meta.fee / 1e9;
        } catch (_) {}
      }

      return res.json({ ok: true, signature, status: stateName, slot, feeSol, error });
    } catch (error) {
      return res.status(502).json({ ok: false, error: "Unable to reach the Solana RPC: " + error.message });
    }
  });

  app.get("/api/pending-changes", (req, res) => {
    const items = Object.entries(S.pendingSettingChanges || {})
      .filter(([, proposal]) => proposal && proposal.status === PENDING)
      .map(([id, proposal]) => {
        const changes = proposal.changes && typeof proposal.changes === "object" ? proposal.changes : {};
        const fields = Object.keys(changes);
        return {
          id,
          kind: "settings",
          title: "Settings change (" + fields.length + " field" + (fields.length === 1 ? "" : "s") + ")",
          summary: fields.join(", "),
          createdAt: isNum(proposal.createdAt) ? new Date(proposal.createdAt).toISOString() : null,
          recommendation: "Review every value before approving",
          changes: fields.map(field => ({
            field,
            from: S.settings?.[field] ?? null,
            to: changes[field]
          }))
        };
      });

    return res.json({ ok: true, items });
  });

  app.post("/api/pending-changes/action", requireOrigin, requireAuth, requireCsrf, (req, res) => {
    const id = String(req.body?.id || "");
    const action = String(req.body?.action || "").toLowerCase();

    if (!id) {
      return res.status(400).json({ ok: false, error: "id is required" });
    }
    if (action !== "approve" && action !== "reject") {
      return res.status(400).json({ ok: false, error: 'action must be "approve" or "reject"' });
    }

    const proposal = S.pendingSettingChanges?.[id];
    if (!proposal || proposal.status !== PENDING) {
      return res.status(404).json({ ok: false, error: "Pending settings proposal not found" });
    }

    try {
      if (action === "approve") {
        if (typeof validateSettings === "function") {
          const problem = validateSettings(proposal.changes);
          if (problem) return res.status(400).json({ ok: false, error: problem });
        }
        approveSettingsChange(id);
        emit("settings_synced", S.settings);
      } else {
        rejectSettingsChange(id);
      }
    } catch (error) {
      return res.status(409).json({ ok: false, error: error.message });
    }

    flushSave();
    return res.json({ ok: true });
  });
};
