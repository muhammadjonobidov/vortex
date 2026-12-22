"use strict";

const crypto = require("crypto");
const { sha256dhex, isAddress, isValidPubKey, addressFromPubKey, verifySignature } = require("./crypto");

const ZERO_TXID = "0".repeat(64);
const COINBASE_VOUT = 0xffffffff;
const TX_VERSION = 1;

function pickInput(i) {
  const o = { txid: i.txid, vout: i.vout };
  if (typeof i.coinbase === "string") o.coinbase = i.coinbase;
  if (typeof i.pubKey === "string") o.pubKey = i.pubKey;
  if (typeof i.signature === "string") o.signature = i.signature;
  return o;
}

function pickOutput(o) { return { address: o.address, value: o.value }; }

function txBody(tx) {
  const o = { version: tx.version };
  if (typeof tx.anchor === "number") o.anchor = tx.anchor;
  o.inputs = tx.inputs.map(pickInput);
  o.outputs = tx.outputs.map(pickOutput);
  o.locktime = tx.locktime;
  return o;
}

function txId(tx) { return sha256dhex(JSON.stringify(txBody(tx))); }

function sighash(tx, net) {
  const network = typeof net === "string" ? net : (net && net.key) || "";
  return sha256dhex(JSON.stringify({
    version: tx.version,
    network,
    anchor: tx.anchor,
    locktime: tx.locktime,
    inputs: tx.inputs.map((i) => ({ txid: i.txid, vout: i.vout })),
    outputs: tx.outputs.map(pickOutput),
  }));
}

function isCoinbase(tx) {
  return !!tx && Array.isArray(tx.inputs) && tx.inputs.length === 1 &&
    tx.inputs[0].txid === ZERO_TXID && tx.inputs[0].vout === COINBASE_VOUT &&
    typeof tx.inputs[0].coinbase === "string";
}

function coinbaseTx(height, address, value, extra) {
  const salt = extra || crypto.randomBytes(8).toString("hex");
  return {
    version: TX_VERSION,
    inputs: [{ txid: ZERO_TXID, vout: COINBASE_VOUT, coinbase: `${height}:${salt}` }],
    outputs: value > 0 ? [{ address, value }] : [],
    locktime: 0,
  };
}

function checkTxShape(tx, net) {
  if (!tx || typeof tx !== "object") throw new Error("транзакция не является объектом");
  if (tx.version !== TX_VERSION) throw new Error("неизвестная версия транзакции");
  if (!Number.isSafeInteger(tx.locktime) || tx.locktime < 0) throw new Error("неверный locktime");
  if (!Number.isSafeInteger(tx.anchor) || tx.anchor < 0) throw new Error("не указан якорь перевода (номер блока при подписи)");
  if (!Array.isArray(tx.inputs) || tx.inputs.length === 0) throw new Error("в транзакции нет входов");
  if (!Array.isArray(tx.outputs) || tx.outputs.length === 0) throw new Error("в транзакции нет выходов");
  const seen = new Set();
  for (const inp of tx.inputs) {
    if (!inp || typeof inp !== "object") throw new Error("вход транзакции повреждён");
    if (typeof inp.txid !== "string" || !/^[0-9a-f]{64}$/.test(inp.txid)) throw new Error("неверный txid входа");
    if (!Number.isSafeInteger(inp.vout) || inp.vout < 0 || inp.vout > COINBASE_VOUT) throw new Error("неверный номер выхода во входе");
    if (inp.txid === ZERO_TXID) throw new Error("в обычной транзакции нельзя ссылаться на пустой txid");
    if (typeof inp.coinbase === "string") throw new Error("поле coinbase допустимо только в награде майнеру");
    if (!isValidPubKey(inp.pubKey)) throw new Error("неверный открытый ключ входа");
    if (typeof inp.signature !== "string" || !/^[0-9a-f]+$/.test(inp.signature) || inp.signature.length % 2 !== 0) throw new Error("неверная подпись входа");
    const key = `${inp.txid}:${inp.vout}`;
    if (seen.has(key)) throw new Error("один и тот же выход указан во входах дважды");
    seen.add(key);
  }
  const seenOut = new Set();
  for (const out of tx.outputs) {
    if (!out || typeof out !== "object") throw new Error("выход транзакции повреждён");
    if (!isAddress(out.address, net.addressPrefix)) throw new Error("неверный адрес получателя");
    if (!Number.isSafeInteger(out.value) || out.value <= 0) throw new Error("сумма выхода должна быть целым числом вортов больше нуля");
    seenOut.add(out.address);
  }
}

function verifyTx(tx, net) {
  checkTxShape(tx, net);
  const hash = sighash(tx, net);
  for (const inp of tx.inputs) {
    if (!verifySignature(hash, inp.signature, inp.pubKey)) throw new Error("подпись транзакции недействительна");
  }
  return true;
}

function inputAddress(inp, net) { return addressFromPubKey(inp.pubKey, net.addressPrefix); }

module.exports = { ZERO_TXID, COINBASE_VOUT, TX_VERSION, txId, sighash, isCoinbase, coinbaseTx, checkTxShape, verifyTx, inputAddress };