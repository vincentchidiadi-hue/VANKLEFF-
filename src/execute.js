

"use strict";

const {
Connection,
VersionedTransaction,
PublicKey,
LAMPORTS_PER_SOL,
SystemProgram,
ComputeBudgetProgram,
TOKEN_PROGRAM_ID,
TOKEN_2022_PROGRAM_ID,
ASSOCIATED_TOKEN_PROGRAM_ID
} = require("@solana/web3.js");

const bs58 = require("bs58");

const { config, parseWalletKey } = require("./config");
const {
S,
isNum,
recordRequest,
emit,
notify
} = require("./state");

let wallet = null;
let connection = null;

const REQUEST_TIMEOUT_MS = 15000;
const CONFIRM_TIMEOUT_MS = 60000;
const BALANCE_COMMITMENT = "confirmed";

const PUMP_PROGRAM_ID =
"6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";

const LOW_BALANCE_DEFAULT_SOL = 0.05;

function getBase58Decoder() {
return bs58.decode || bs58.default?.decode;
}

function initWallet() {
try {
wallet = null;
connection = null;
S.walletAddress = null;

wallet = parseWalletKey(
process.env.WALLET_SECRET_KEY || config.walletSecretKey
);

if (!wallet) {
  throw new Error("Invalid or missing wallet secret key");
}

if (!config.rpcHttpUrl) {
  throw new Error("Solana HTTP RPC URL is missing");
}

connection = new Connection(config.rpcHttpUrl, {
  wsEndpoint: config.rpcWsUrl || undefined,
  commitment: BALANCE_COMMITMENT,
  confirmTransactionInitialTimeout: CONFIRM_TIMEOUT_MS
});

S.walletAddress = wallet.publicKey.toBase58();
S.walletReady = true;

console.log(
  "Solana trading wallet initialized:",
  S.walletAddress
);
return true;

} catch (error) {
console.error(
"WALLET INITIALIZATION FAILED:",
error.message
);

// Keep the read-only dashboard and monitoring API alive. Trading
// functions remain unavailable until wallet initialization succeeds.
wallet = null;
connection = null;
S.walletAddress = null;
S.walletReady = false;
return false;

}
}

function requireInitialized() {
if (!wallet || !connection) {
throw new Error("Solana wallet has not been initialized");
}
}

async function fetchWithTimeout(url, options = {}) {
const controller = new AbortController();

const timer = setTimeout(
() => controller.abort(),
REQUEST_TIMEOUT_MS
);

try {
return await fetch(url, {
...options,
signal: controller.signal
});
} catch (error) {
if (error.name === "AbortError") {
throw new Error("Transaction API request timed out");
}

throw error;

} finally {
clearTimeout(timer);
}
}

function validateAmount(action, amount) {
if (
action === "sell" &&
typeof amount === "string" &&
/^\d{1,3}%$/.test(amount.trim())
) {
const percentage = Number(amount.trim().slice(0, -1));

if (percentage <= 0 || percentage > 100) {
  throw new Error("Invalid sell percentage");
}

return amount.trim();

}

const numericAmount = Number(amount);

if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
throw new Error("Transaction amount must be positive");
}

return numericAmount;
}

async function buildTx(action, mint, amount, denominatedInSol) {
requireInitialized();

if (!["buy", "sell"].includes(action)) {
throw new Error("Invalid transaction action");
}

let mintKey;

try {
mintKey = new PublicKey(mint);
} catch (_) {
throw new Error("Invalid Solana token mint address");
}

const validatedAmount = validateAmount(action, amount);

const response = await fetchWithTimeout(config.tradeApi, {
method: "POST",
headers: {
"Content-Type": "application/json"
},
body: JSON.stringify({
publicKey: wallet.publicKey.toBase58(),
action,
mint: mintKey.toBase58(),
denominatedInSol: denominatedInSol ? "true" : "false",
amount: validatedAmount,
slippage: config.slippage,
priorityFee: config.priorityFee,
pool: "pump"
})
});

if (!response.ok) {
throw new Error(
"PumpPortal transaction build failed (HTTP " +
response.status +
")"
);
}

const bytes = Buffer.from(await response.arrayBuffer());

if (!bytes.length) {
throw new Error("PumpPortal returned an empty transaction");
}

// Solana transactions must fit within the network packet limit.
if (bytes.length > 1232) {
throw new Error("Transaction exceeds Solana's 1232-byte packet limit");
}

return bytes;
}

function getAllowedPrograms() {
return new Set([
SystemProgram.programId.toBase58(),
ComputeBudgetProgram.programId.toBase58(),
TOKEN_PROGRAM_ID.toBase58(),
TOKEN_2022_PROGRAM_ID.toBase58(),
ASSOCIATED_TOKEN_PROGRAM_ID.toBase58(),
PUMP_PROGRAM_ID
]);
}

function decodeInstructionData(data) {
const decode = getBase58Decoder();

if (typeof decode !== "function") {
throw new Error("Base58 decoder unavailable");
}

return Buffer.from(decode(data));
}

function validateInstructionSafety(programId, data) {
const bytes = decodeInstructionData(data);

if (!bytes.length) {
throw new Error("Empty transaction instruction");
}

if (programId === SystemProgram.programId.toBase58()) {
const opcode = bytes.length >= 4
? bytes.readUInt32LE(0)
: bytes[0];

if ([2, 11].includes(opcode)) {
  throw new Error(
    "Transaction contains a prohibited standalone SOL transfer"
  );
}

}

if (
programId === TOKEN_PROGRAM_ID.toBase58() ||
programId === TOKEN_2022_PROGRAM_ID.toBase58()
) {
const opcode = bytes[0];

if ([3, 4, 5, 6, 7, 8, 9, 12].includes(opcode)) {
  throw new Error(
    "Transaction contains a prohibited direct token operation"
  );
}

}
}

async function resolveTransactionKeys(message) {
const lookups = message.addressTableLookups || [];
const lookupAccounts = [];

for (const lookup of lookups) {
const result = await connection.getAddressLookupTable(
lookup.accountKey,
{
commitment: BALANCE_COMMITMENT
}
);

if (!result.value) {
  throw new Error(
    "Unable to resolve transaction address lookup table"
  );
}

lookupAccounts.push(result.value);

}

return message.getAccountKeys({
addressLookupTableAccounts: lookupAccounts
});
}

async function validateTransaction(tx) {
requireInitialized();

const message = tx.message;
const keys = await resolveTransactionKeys(message);

const accountKeys = [];

for (let i = 0; i < keys.length; i++) {
accountKeys.push(keys.get(i));
}

const feePayer = accountKeys[0];

if (
!feePayer ||
!feePayer.equals(wallet.publicKey)
) {
throw new Error(
"Transaction fee payer does not match the trading wallet"
);
}

const requiredSignatures =
message.header.numRequiredSignatures;

if (requiredSignatures !== 1) {
throw new Error(
"Transaction requires unexpected additional signers"
);
}

if (tx.signatures.length !== requiredSignatures) {
throw new Error(
"Invalid transaction signature structure"
);
}

const allowedPrograms = getAllowedPrograms();
const instructions = message.compiledInstructions || [];

if (!instructions.length) {
throw new Error("Transaction contains no instructions");
}

for (const instruction of instructions) {
const program = accountKeys[instruction.programIdIndex];

if (!program) {
  throw new Error("Invalid transaction program index");
}

const programId = program.toBase58();

if (!allowedPrograms.has(programId)) {
  throw new Error(
    "Transaction contains an unapproved program: " +
    programId
  );
}

for (const accountIndex of instruction.accountKeyIndexes || []) {
  if (!Number.isInteger(accountIndex) ||
      accountIndex < 0 ||
      accountIndex >= accountKeys.length) {
    throw new Error("Transaction contains an invalid account index");
  }
}

validateInstructionSafety(
  programId,
  instruction.data
);

}

const validity = await connection.isBlockhashValid(
message.recentBlockhash,
{
commitment: BALANCE_COMMITMENT
}
);

if (!validity.value) {
throw new Error(
"Transaction blockhash is expired or invalid"
);
}

return true;
}

async function waitForConfirmation(signature, requestId) {
const startedAt = Date.now();

while (Date.now() - startedAt < CONFIRM_TIMEOUT_MS) {
const result = await connection
.getSignatureStatuses(
[signature],
{
searchTransactionHistory: true
}
)
.catch(() => null);

const status = result?.value?.[0];

if (status?.err) {
  if (requestId) {
    recordRequest(
      requestId,
      "FAILED",
      signature,
      {
        note: JSON.stringify(status.err)
      }
    );
  }

  throw new Error(
    "On-chain transaction failed: " +
    JSON.stringify(status.err)
  );
}

if (
  status &&
  (
    status.confirmationStatus === "confirmed" ||
    status.confirmationStatus === "finalized"
  )
) {
  return status;
}

await new Promise(resolve => setTimeout(resolve, 1500));

}

if (requestId) {
recordRequest(
requestId,
"UNKNOWN",
signature,
{
note:
"Transaction submitted but confirmation timed out. Reconcile this signature before retrying."
}
);
}

throw new Error(
"Transaction confirmation is uncertain. Do not retry. Reconcile signature: " +
signature
);
}

async function signAndSend(bytes, requestId) {
requireInitialized();

let tx;

try {
tx = VersionedTransaction.deserialize(bytes);
} catch (_) {
throw new Error("Unable to deserialize transaction");
}

await validateTransaction(tx);

tx.sign([wallet]);

let signature;

try {
signature = await connection.sendRawTransaction(
tx.serialize(),
{
skipPreflight: false,
maxRetries: 2,
preflightCommitment: BALANCE_COMMITMENT
}
);
} catch (error) {
// A transport failure can leave submission status uncertain.
// Never blindly submit a second transaction.
if (requestId) {
recordRequest(
requestId,
"UNKNOWN",
null,
{
note:
"RPC submission response was uncertain. Reconcile the request before retrying: " +
error.message
}
);
}

throw new Error(
  "Transaction submission outcome is uncertain. Reconcile before retrying."
);

}

if (requestId) {
recordRequest(
requestId,
"SUBMITTED",
signature
);
}

await waitForConfirmation(signature, requestId);

return signature;
}

async function solBalance() {
requireInitialized();

const balance = await connection.getBalance(
wallet.publicKey,
BALANCE_COMMITMENT
);

return balance / LAMPORTS_PER_SOL;
}

function getFeeReserveSol() {
return Math.max(
isNum(config.reservedSol) ? config.reservedSol : 0,
isNum(config.minWalletSol) ? config.minWalletSol : 0,
isNum(S.feeReserve) ? S.feeReserve : 0
);
}

async function getWalletSnapshot() {
requireInitialized();

const lamports = await connection.getBalance(
wallet.publicKey,
BALANCE_COMMITMENT
);

const balanceSol = lamports / LAMPORTS_PER_SOL;
const feeReserveSol = getFeeReserveSol();

const availableSol = Math.max(
0,
balanceSol - feeReserveSol
);

S.walletBalance = balanceSol;
S.availableSol = availableSol;
S.reservedSol = feeReserveSol;

const lowBalanceThreshold =
isNum(S.settings?.lowBalanceWarningSol) &&
S.settings.lowBalanceWarningSol > 0
? S.settings.lowBalanceWarningSol
: LOW_BALANCE_DEFAULT_SOL;

const lowBalance = balanceSol <= lowBalanceThreshold;

S.lowBalance = lowBalance;

emit("wallet_balance", {
balanceSol,
availableSol,
feeReserveSol,
lowBalance,
updatedAt: new Date().toISOString()
});

if (lowBalance) {
const message =
"Trading wallet balance is low. New purchases may be blocked.";

emit("risk_alert", {
  active: true,
  message
});

if (typeof notify === "function") {
  notify(message);
}

}

return {
balanceSol,
availableSol,
feeReserveSol,
lowBalance
};
}

async function getTokenBalanceRaw(mint) {
requireInitialized();

const mintKey = new PublicKey(mint);

const accounts = await connection.getParsedTokenAccountsByOwner(
wallet.publicKey,
{
mint: mintKey
},
BALANCE_COMMITMENT
);

let total = 0n;
let decimals = null;

for (const account of accounts.value) {
const tokenAmount =
account.account.data?.parsed?.info?.tokenAmount;

if (!tokenAmount) continue;

const amount = tokenAmount.amount;

if (!/^\d+$/.test(String(amount))) {
  throw new Error(
    "Invalid token balance returned by RPC"
  );
}

const currentDecimals = Number(tokenAmount.decimals);

if (!Number.isInteger(currentDecimals)) {
  throw new Error("Invalid token decimals");
}

if (
  decimals !== null &&
  decimals !== currentDecimals
) {
  throw new Error("Inconsistent token decimals");
}

decimals = currentDecimals;
total += BigInt(amount);

}

return {
raw: total,
decimals: decimals ?? 0
};
}

function rawToNumber(raw, decimals) {
const value = Number(raw) / Math.pow(10, decimals);

if (!Number.isFinite(value)) {
throw new Error(
"Token amount exceeds safe numeric range"
);
}

return value;
}

function rawToDecimalString(raw, decimals) {
const negative = raw < 0n;
const value = negative ? -raw : raw;

if (decimals === 0) {
return (negative ? "-" : "") + value.toString();
}

const divisor = 10n ** BigInt(decimals);
const whole = value / divisor;

const fraction = (value % divisor)
.toString()
.padStart(decimals, "0")
.replace(/0+$/, "");

return (
(negative ? "-" : "") +
whole.toString() +
(fraction ? "." + fraction : "")
);
}

function fractionOfRaw(raw, fraction) {
if (fraction >= 1) return raw;

const precision = 1000000000n;
const numerator = BigInt(
Math.floor(fraction * Number(precision))
);

return (raw * numerator) / precision;
}

async function getTransactionDetails(signature) {
for (let attempt = 0; attempt < 5; attempt++) {
const tx = await connection
.getTransaction(signature, {
commitment: BALANCE_COMMITMENT,
maxSupportedTransactionVersion: 0
})
.catch(() => null);

if (tx?.meta) return tx;

await new Promise(resolve => setTimeout(resolve, 1000));

}

return null;
}

function getWalletBalanceDelta(tx) {
if (!tx?.meta) return null;

// The fee payer is the first static account key.
// This avoids incorrectly indexing versioned lookup-table keys.
const walletIndex = 0;

const message = tx.transaction?.message;
const firstKey = message?.staticAccountKeys?.[0] ||
message?.accountKeys?.[0];

if (
!firstKey ||
!new PublicKey(firstKey).equals(wallet.publicKey)
) {
return null;
}

const before = tx.meta.preBalances[walletIndex];
const after = tx.meta.postBalances[walletIndex];

if (
!Number.isFinite(before) ||
!Number.isFinite(after)
) {
return null;
}

return {
delta: before - after,
fee: Number(tx.meta.fee || 0)
};
}

async function buyToken(mint, sizeNaira, rate, requestId) {
requireInitialized();

// Defense in depth: the execution layer must never submit a new buy
// unless live mode and automatic entry are explicitly armed.
if (
config.live !== true ||
S.emergencyStop !== false ||
S.liveArmed !== true ||
S.autoBuyArmed !== true ||
S.settings?.riskManagementEnabled !== true
) {
throw new Error("Buy blocked: live trading is not safely armed");
}

if (
!isNum(sizeNaira) ||
!isNum(rate) ||
sizeNaira <= 0 ||
rate <= 0
) {
throw new Error(
"Invalid position size or SOL/NGN rate"
);
}

const solAmount = sizeNaira / rate;

if (
!Number.isFinite(solAmount) ||
solAmount < 0.0001
) {
throw new Error("Position size too small");
}

const snapshot = await getWalletSnapshot();

if (snapshot.availableSol < solAmount) {
throw new Error(
"Insufficient available SOL after fee reserve"
);
}

const before = await getTokenBalanceRaw(mint);

const bytes = await buildTx(
"buy",
mint,
solAmount,
true
);

const signature = await signAndSend(
bytes,
requestId
);

const after = await getTokenBalanceRaw(mint);

const receivedRaw = after.raw - before.raw;

if (receivedRaw <= 0n) {
if (requestId) {
recordRequest(
requestId,
"UNKNOWN",
signature,
{
note:
"Buy confirmed but token balance increase could not be verified. Manual reconciliation required."
}
);
}

throw new Error(
  "Buy confirmed but token fill could not be verified. Signature: " +
  signature
);

}

const received = rawToNumber(
receivedRaw,
after.decimals
);

const tx = await getTransactionDetails(signature);
const walletDelta = getWalletBalanceDelta(tx);

if (!walletDelta) {
if (requestId) {
recordRequest(
requestId,
"UNKNOWN",
signature,
{
note:
"Buy confirmed, but wallet transaction details could not be reconciled."
}
);
}

throw new Error(
  "Buy confirmed but SOL cost could not be reconciled. Signature: " +
  signature
);

}

const solSpent =
(walletDelta.delta - walletDelta.fee) /
LAMPORTS_PER_SOL;

if (!Number.isFinite(solSpent) || solSpent <= 0) {
throw new Error(
"Buy confirmed but actual SOL cost is invalid. Signature: " +
signature
);
}

await getWalletSnapshot();

return {
sig: signature,
tokenAmount: received,
tokenAmountRaw: receivedRaw.toString(),
tokenDecimals: after.decimals,
entryPriceSol: solSpent / received,
solSpent,
confirmed: true
};
}

async function sellToken(
position,
fraction,
reason,
requestId
) {
requireInitialized();

if (
!position ||
typeof position.address !== "string"
) {
throw new Error("Invalid position");
}

if (!isNum(fraction)) {
throw new Error("Invalid sell percentage");
}

fraction = Math.max(0, Math.min(1, fraction));

if (fraction <= 0) {
throw new Error("Nothing to sell");
}

const before = await getTokenBalanceRaw(
position.address
);

if (before.raw <= 0n) {
throw new Error(
"No sellable token balance found on-chain"
);
}

const amountRaw = fractionOfRaw(
before.raw,
fraction
);

if (amountRaw <= 0n) {
throw new Error("Sell amount is too small");
}

const full = amountRaw >= before.raw;

const amount = full
? "100%"
: rawToDecimalString(
amountRaw,
before.decimals
);

const bytes = await buildTx(
"sell",
position.address,
amount,
false
);

const signature = await signAndSend(
bytes,
requestId
);

const after = await getTokenBalanceRaw(
position.address
);

const soldRaw = before.raw - after.raw;

if (soldRaw <= 0n) {
if (requestId) {
recordRequest(
requestId,
"UNKNOWN",
signature,
{
note:
"Sell confirmed but token balance reduction could not be verified."
}
);
}

throw new Error(
  "Sell confirmed but token balance reduction could not be verified. Signature: " +
  signature
);

}

const sold = rawToNumber(
soldRaw,
before.decimals
);

const tx = await getTransactionDetails(signature);
const walletDelta = getWalletBalanceDelta(tx);

if (!walletDelta) {
if (requestId) {
recordRequest(
requestId,
"UNKNOWN",
signature,
{
note:
"Sell confirmed, but SOL proceeds could not be reconciled."
}
);
}

throw new Error(
  "Sell confirmed but SOL proceeds could not be reconciled. Signature: " +
  signature
);

}

// delta = before balance minus after balance.
// A successful sale normally makes delta negative.
// Add the transaction fee back to isolate approximate proceeds.
const proceeds =
(-walletDelta.delta + walletDelta.fee) /
LAMPORTS_PER_SOL;

if (!Number.isFinite(proceeds) || proceeds <= 0) {
if (requestId) {
recordRequest(
requestId,
"UNKNOWN",
signature,
{
note:
"Sell confirmed but positive SOL proceeds could not be verified."
}
);
}

throw new Error(
  "Sell confirmed but SOL proceeds are invalid. Signature: " +
  signature
);

}

const rate = isNum(S.settings?.solNgnRate)
? S.settings.solNgnRate
: null;

if (!isNum(rate) || rate <= 0) {
throw new Error(
"Sell confirmed, but NGN conversion rate is unavailable. Reconcile the trade before accounting."
);
}

const originalRemainingTokens =
isNum(position.remainingTokenAmount)
? position.remainingTokenAmount
: position.tokenAmount;

const exitPct =
isNum(originalRemainingTokens) &&
originalRemainingTokens > 0
? Math.min(
100,
100 * sold / originalRemainingTokens
)
: Math.min(100, fraction * 100);

const remainingCostSol =
isNum(position.remainingCostSol)
? position.remainingCostSol
: isNum(position.solSpent)
? position.solSpent
: null;

const costBasis =
remainingCostSol !== null
? remainingCostSol * (sold / rawToNumber(
before.raw,
before.decimals
))
: null;

const netPnl =
costBasis !== null
? (proceeds - costBasis) * rate
: null;

await getWalletSnapshot();

return {
sig: signature,
proceeds,
netPnl,
exitPct,
soldTokenAmount: sold,
soldTokenAmountRaw: soldRaw.toString(),
remainingTokenAmount: rawToNumber(
after.raw,
after.decimals
),
remainingTokenAmountRaw: after.raw.toString(),
reason,
confirmed: true
};
}

module.exports = {
initWallet,
buyToken,
sellToken,
solBalance,
getWalletSnapshot,
getTokenBalanceRaw,

get connection() {
return connection;
},

get wallet() {
return wallet;
}
};
