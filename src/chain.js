"use strict";

/* Правила цепи Vortex. */

const { sha256hex, sha256dhex, addressFromPubKey, isAddress, verifySignature } = require("./crypto");
const txLib = require("./tx");

const BLOCK_VERSION = 1;
const COINBASE_MATURITY = 1;

function headerString(h) {
  return JSON.stringify({ version: h.version, height: h.height, prevHash: h.prevHash, merkleRoot: h.merkleRoot, timestamp: h.timestamp, target: h.target, nonce: h.nonce });
}
function hashHeader(h) { return sha256hex(headerString(h)); }
function powPrefix(h) { const full = headerString({ ...h, nonce: 0 }); return full.slice(0, full.length - 2); }
function merkleRoot(txids) {
  if (!txids.length) return "0".repeat(64);
  let level = txids.slice();
  while (level.length > 1) {
    const next = [];
    for (let i = 0; i < level.length; i += 2) {
      const a = Buffer.from(level[i], "hex");
      const b = Buffer.from(level[i + 1] === undefined ? level[i] : level[i + 1], "hex");
      next.push(sha256dhex(Buffer.concat([a, b])));
    }
    level = next;
  }
  return level[0];
}

const TWO_256 = 1n << 256n;
function targetBig(hex) { return BigInt("0x" + hex); }
function workOf(targetHex) { return TWO_256 / (targetBig(targetHex) + 1n); }
function chainWork(chain) { let total = 0n; for (const b of chain) total += workOf(b.header.target); return total; }
function zeroBits(targetHex) {
  let bits = 0;
  for (const ch of targetHex) {
    if (ch === "0") { bits += 4; continue; }
    const v = parseInt(ch, 16);
    bits += Math.clz32(v) - 28;
    break;
  }
  return bits;
}
function clampBig(n, lo, hi) { return n < lo ? lo : n > hi ? hi : n; }
function hasRulesFork(net, height) {
  return Number.isInteger(net.rulesForkHeight) && height >= net.rulesForkHeight;
}
function hasEconomyFork(net, height) {
  return Number.isInteger(net.economyForkHeight) && height >= net.economyForkHeight;
}
function expectedTarget(net, prefix, height) {
  if (hasRulesFork(net, height)) {
    const fork = net.rulesForkHeight;
    const initial = net.newInitialTarget || net.initialTarget;
    if (height === fork) return initial;
    const prevHex = prefix[height - 1].header.target;
    const interval = net.retargetInterval || 2016;
    const since = height - fork;
    if (since > 0 && since % interval === 0) {
      const first = prefix[height - interval].header;
      const last = prefix[height - 1].header;
      const span = BigInt(interval * (net.targetBlockTime || 600));
      let actual = BigInt(last.timestamp - first.timestamp);
      if (actual < span / 4n) actual = span / 4n;
      if (actual > span * 4n) actual = span * 4n;
      let next = (targetBig(prevHex) * actual) / span;
      if (next > targetBig(net.maxTarget)) next = targetBig(net.maxTarget);
      if (next < 1n) next = 1n;
      return next.toString(16).padStart(64, "0");
    }
    return prevHex;
  }
  if (height === 0) return net.maxTarget;
  if (height === 1) return net.initialTarget;
  const ppm = BigInt(net.difficultyStepPPM === undefined ? 1 : net.difficultyStepPPM);
  const prevTarget = targetBig(prefix[height - 1].header.target);
  let next = (prevTarget * 1000000n) / (1000000n + ppm);
  if (next > targetBig(net.maxTarget)) next = targetBig(net.maxTarget);
  if (next < 1n) next = 1n;
  return next.toString(16).padStart(64, "0");
}
function blockSubsidy(net, height) {
  if (height <= 0) return 0;
  if (hasEconomyFork(net, height)) {
    const first = Math.round((net.economyInitialRewardCoins === undefined ? 72 : net.economyInitialRewardCoins) * net.unitsPerCoin);
    const interval = net.economyHalvingInterval || 187500;
    const fork = net.economyForkHeight;
    const epoch = Math.floor((height - fork) / interval);
    if (epoch >= 53) return 0;
    const reward = Math.floor(first / Math.pow(2, epoch));
    return reward > 0 ? reward : 0;
  }
  if (hasRulesFork(net, height)) {
    const first = Math.round((net.newInitialRewardCoins === undefined ? 6.25 : net.newInitialRewardCoins) * net.unitsPerCoin);
    const interval = net.halvingInterval || 2160000;
    const epoch = Math.floor((height - net.rulesForkHeight) / interval);
    if (epoch >= 53) return 0;
    const reward = Math.floor(first / Math.pow(2, epoch));
    return reward > 0 ? reward : 0;
  }
  const base = net.initialRewardCoins * net.unitsPerCoin;
  const step = (net.rewardStepPercent === undefined ? 0.01 : net.rewardStepPercent) / 100;
  const reward = Math.floor(base * Math.pow(1 - step, height - 1));
  return reward > 0 ? reward : 0;
}
function maxSupply(net) { return net.maxSupplyCoins * net.unitsPerCoin; }
const plannedCache = new Map();
function plannedSupply(net) {
  if (plannedCache.has(net.key)) return plannedCache.get(net.key);
  const limit = maxSupply(net);
  if (Number.isInteger(net.rulesForkHeight)) {
    // Новые правила: сумма эмиссии после развилки = 2 × 6,25 × 2 160 000 = 27 000 000 VRTX,
    // но общий жёсткий лимит сети — 27 000 000 VRTX (старые монеты входят в него).
    plannedCache.set(net.key, limit);
    return limit;
  }
  let total = 0;
  for (let h = 1; h <= 2000000; h++) {
    const reward = blockSubsidy(net, h);
    if (reward === 0) break;
    total += reward;
    if (total >= limit) { total = limit; break; }
  }
  plannedCache.set(net.key, total);
  return total;
}
function genesisBlock(net) {
  return { header: { version: BLOCK_VERSION, height: 0, prevHash: "0".repeat(64), merkleRoot: "0".repeat(64), timestamp: net.genesisTimestamp, target: net.maxTarget, nonce: 0 }, transactions: [] };
}
function genesisHash(net) { return hashHeader(genesisBlock(net).header); }
function medianTimePast(prefix, span = 11) {
  const n = Math.min(span, prefix.length);
  const times = [];
  for (let i = prefix.length - n; i < prefix.length; i++) times.push(prefix[i].header.timestamp);
  times.sort((a, b) => a - b);
  return times[Math.floor(times.length / 2)];
}
function applyTx(net, tx, utxos, height) {
  const id = txLib.txId(tx);
  const hash = txLib.sighash(tx, net);
  let inSum = 0;
  for (const inp of tx.inputs) {
    const key = `${inp.txid}:${inp.vout}`;
    const coin = utxos.get(key);
    if (!coin) throw new Error("вход не найден или уже потрачен");
    if (addressFromPubKey(inp.pubKey, net.addressPrefix) !== coin.address) throw new Error("вход принадлежит другому адресу");
    if (!verifySignature(hash, inp.signature, inp.pubKey)) throw new Error("подпись транзакции недействительна");
    utxos.delete(key);
    inSum += coin.value;
  }
  let outSum = 0;
  for (let vout = 0; vout < tx.outputs.length; vout++) {
    const out = tx.outputs[vout];
    const key = `${id}:${vout}`;
    if (utxos.has(key)) throw new Error("выход с таким txid уже существует");
    utxos.set(key, { address: out.address, value: out.value, height, coinbase: false });
    outSum += out.value;
  }
  if (inSum < outSum) throw new Error("сумма входов меньше суммы выходов");
  return inSum - outSum;
}
function fail(error) { return { ok: false, error }; }
function checkBlock(net, prefix, block, utxos, opts = {}) {
  const height = prefix.length;
  if (!block || typeof block !== "object") return fail("блок не является объектом");
  if (block.header === null || typeof block.header !== "object") return fail("нет заголовка блока");
  const h = block.header;
  if (h.version !== BLOCK_VERSION) return fail("неизвестная версия блока");
  if (h.height !== height) return fail("неверная высота блока");
  const tipHash = hashHeader(prefix[prefix.length - 1].header);
  if (h.prevHash !== tipHash) return fail("неверная ссылка на предыдущий блок");
  const wantTarget = expectedTarget(net, prefix, height);
  if (h.target !== wantTarget) return fail("неверная сложность (target) для этой высоты");
  if (!Number.isSafeInteger(h.nonce) || h.nonce < 0) return fail("неверный nonce");
  if (!Number.isSafeInteger(h.timestamp)) return fail("неверное время блока");
  if (!Array.isArray(block.transactions) || block.transactions.length === 0) return fail("в блоке нет транзакций");
  const ids = [];
  for (const tx of block.transactions) {
    try { if (!tx || typeof tx !== "object" || !Array.isArray(tx.inputs) || !Array.isArray(tx.outputs) || !Number.isSafeInteger(tx.version)) throw new Error("транзакция повреждена"); ids.push(txLib.txId(tx)); }
    catch (e) { return fail("транзакция повреждена: " + e.message); }
  }
  if (h.merkleRoot !== merkleRoot(ids)) return fail("корень Меркла не совпадает с транзакциями");
  const hash = hashHeader(h);
  if (!(targetBig(hash) < targetBig(h.target))) return fail("хеш блока не меньше target — работа не выполнена");
  const now = Math.floor(Date.now() / 1000);
  if (h.timestamp <= medianTimePast(prefix, net.medianTimeSpan || 11)) return fail("время блока не больше медианы времени прошлых блоков");
  if (h.timestamp > now + net.maxFutureDrift) return fail("время блока находится в будущем");
  const cb = block.transactions[0];
  if (!txLib.isCoinbase(cb)) return fail("первая транзакция должна быть наградой майнеру (coinbase)");
  if (!cb.inputs[0].coinbase.startsWith(`${height}:`)) return fail("в награде не указана высота блока");
  let cbOut = 0;
  for (const out of cb.outputs) {
    if (!out || !isAddress(out.address, net.addressPrefix)) return fail("неверный адрес получателя награды");
    if (!Number.isSafeInteger(out.value) || out.value <= 0) return fail("неверная сумма награды");
    cbOut += out.value;
  }
  const cbId = txLib.txId(cb);
  const newUtxos = new Map(utxos);
  let fees = 0;
  for (let i = 1; i < block.transactions.length; i++) {
    const tx = block.transactions[i];
    if (txLib.isCoinbase(tx)) return fail("в блоке может быть только одна награда майнеру");
    const maxAge = net.txAnchorBlocks === undefined ? 120 : net.txAnchorBlocks;
    if (!Number.isSafeInteger(tx.anchor) || tx.anchor < 0) return fail(`транзакция ${i} отклонена: не указан якорь перевода (номер блока при подписи)`);
    if (tx.anchor > height || height - tx.anchor > maxAge) return fail(`транзакция ${i} отклонена: якорь перевода устарел или из будущего — подпишите перевод заново`);
        try {
      txLib.verifyTx(tx, net);
    } catch (e) {
      return fail(`транзакция ${i} отклонена: ${e.message}`);
    }
    // Зрелость награды майнера (coinbase): как в мемпуле.
    const maturity = net.coinbaseMaturityBlocks === undefined ? COINBASE_MATURITY : net.coinbaseMaturityBlocks;
    for (const inp of tx.inputs) {
      const key = `${inp.txid}:${inp.vout}`;
      const coin = newUtxos.get(key);
      if (coin && coin.coinbase && height - coin.height < maturity) {
        return fail(`награда за блок #${coin.height} ещё не созрела: нужно подтверждение, подождите блок #${coin.height + maturity}`);
      }
    }
    try {
      const txFee = applyTx(net, tx, newUtxos, height);
      const minFee = net.minTxFee === undefined ? 0 : net.minTxFee;
      if (txFee < minFee) return fail(`транзакция ${i} отклонена: комиссия меньше минимальной (${minFee} вортов)`);
      fees += txFee;
    } catch (e) { return fail(`транзакция ${i} отклонена: ${e.message}`); }
  }
  const subsidy = blockSubsidy(net, height);
  if (cbOut > subsidy + fees) return fail("награда майнеру больше, чем разрешено правилами (награда + комиссии)");
  for (let vout = 0; vout < cb.outputs.length; vout++) {
    const key = `${cbId}:${vout}`;
    if (newUtxos.has(key)) return fail("выход награды уже существует");
    newUtxos.set(key, { address: cb.outputs[vout].address, value: cb.outputs[vout].value, height, coinbase: true });
  }
  let mintedBefore = opts.mintedBefore;
  if (mintedBefore === undefined) {
    mintedBefore = 0;
    for (const b of prefix) { if (b.header.height === 0) continue; for (const out of b.transactions[0].outputs) mintedBefore += out.value; }
  }
  if (mintedBefore + cbOut > maxSupply(net)) return fail(`превышен лимит выпуска монет (${net.maxSupplyCoins.toLocaleString("ru-RU").replace(/,/g, " ")} VRTX)`);
  return { ok: true, utxos: newUtxos, minted: cbOut, fees, hash };
}
function validateChain(net, chain) {
  if (!Array.isArray(chain) || chain.length === 0) return fail("цепь пуста");
  const g = chain[0];
  if (!g || !g.header || g.header.height !== 0) return fail("первый блок должен иметь высоту 0");
  if (!Array.isArray(g.transactions) || g.transactions.length !== 0) return fail("в генезисе не должно быть транзакций");
  const expectedGenesis = genesisBlock(net).header;
  for (const k of ["version", "height", "prevHash", "merkleRoot", "timestamp", "target", "nonce"]) {
    if (g.header[k] !== expectedGenesis[k]) return fail("генезис не совпадает с генезисом сети");
  }
  let utxos = new Map();
  let minted = 0;
  for (let height = 1; height < chain.length; height++) {
    const res = checkBlock(net, chain.slice(0, height), chain[height], utxos, { mintedBefore: minted });
    if (!res.ok) return fail(`блок #${height}: ${res.error}`);
    utxos = res.utxos;
    minted += res.minted;
  }
  return { ok: true, utxos, minted, hash: hashHeader(chain[chain.length - 1].header) };
}
function checkMempoolTx(net, tx, utxos, mempoolTxs, tipHeight) {
  if (txLib.isCoinbase(tx)) return fail("награда майнеру не может быть в мемпуле");
  let shape;
  try { shape = txLib.checkTxShape(tx, net); } catch (e) { return fail(e.message); }
  const id = txLib.txId(tx);
  if (mempoolTxs.has(id)) return fail("транзакция уже в мемпуле");
  if (Number.isSafeInteger(tipHeight)) {
    const maxAge = net.txAnchorBlocks === undefined ? 120 : net.txAnchorBlocks;
    if (tx.anchor > tipHeight || tipHeight - tx.anchor > maxAge) return fail("якорь перевода устарел или из будущего — подпишите перевод заново");
  }
  const hash = txLib.sighash(tx, net);
  let inSum = 0;
  const spent = new Set();
  for (const inp of tx.inputs) {
    const key = `${inp.txid}:${inp.vout}`;
    const coin = utxos.get(key);
    if (!coin) return fail("вход не найден или уже потрачен");
    if (spent.has(key)) return fail("один и тот же вход указан дважды");
    spent.add(key);
    if (addressFromPubKey(inp.pubKey, net.addressPrefix) !== coin.address) return fail("вход принадлежит другому адресу");
    if (coin.coinbase && Number.isSafeInteger(tipHeight)) {
      const maturity = net.coinbaseMaturityBlocks === undefined ? COINBASE_MATURITY : net.coinbaseMaturityBlocks;
      if (tipHeight - coin.height < maturity) return fail(`награда за блок #${coin.height} ещё не созрела: нужно подтверждение, подождите блок #${coin.height + maturity}`);
    }
    if (!verifySignature(hash, inp.signature, inp.pubKey)) return fail("подпись транзакции недействительна");
    inSum += coin.value;
  }
  for (const other of mempoolTxs.values()) {
    for (const inp of other.tx.inputs) {
      if (spent.has(`${inp.txid}:${inp.vout}`)) return fail("конфликт с другой транзакцией в мемпуле (двойная трата)");
    }
  }
  let outSum = 0;
  for (let vout = 0; vout < tx.outputs.length; vout++) {
    const out = tx.outputs[vout];
    if (utxos.has(`${id}:${vout}`)) return fail("выход с таким txid уже существует");
    outSum += out.value;
  }
  if (inSum < outSum) return fail("сумма входов меньше суммы выходов");
  const fee = inSum - outSum;
  const minFee = net.minTxFee === undefined ? 0 : net.minTxFee;
  if (fee < minFee) return fail(`комиссия меньше минимальной: нужно не меньше ${minFee} вортов`);
  return { ok: true, txid: id, fee, inputSum: inSum, outputSum: outSum };
}

module.exports = {
  BLOCK_VERSION, COINBASE_MATURITY, hasRulesFork, headerString, hashHeader, powPrefix, merkleRoot,
  targetBig, workOf, chainWork, zeroBits, expectedTarget, blockSubsidy, maxSupply, hasEconomyFork,
  plannedSupply, genesisBlock, genesisHash, medianTimePast, applyTx, checkBlock,
  validateChain, checkMempoolTx,
};