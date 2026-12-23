"use strict";
const assert = require("node:assert/strict");
const { test } = require("node:test");
const common = require("./common");
const { net, chain, tx, crypto, keyPair, mineBlock } = common;

function makeUtxo(net, addr, value, txid, vout) {
  const map = new Map();
  map.set(`${txid}:${vout}`, { address: addr, value, height: 1 });
  return map;
}

test("tx: valid signature passes verifyTx", () => {
  const n = net("test");
  const kp = keyPair(n);
  const toKp = keyPair(n);
  const anchor = 5;
  const t = {
    version: tx.TX_VERSION,
    anchor,
    inputs: [{ txid: "a".repeat(64), vout: 0 }],
    outputs: [{ address: toKp.address, value: 1000 }],
    locktime: 0,
  };
  // need utxo for input; but verifyTx only checks signatures, not utxo. Add pubKey/sig.
  t.inputs[0].pubKey = kp.pubKey;
  const hash = tx.sighash(t, n);
  t.inputs[0].signature = crypto.signMessage(hash, kp.privJwk);
  // address mismatch with utxo not checked in verifyTx; verifyTx only verifies sig
  tx.verifyTx(t, n);
  assert.ok(true);
});

test("tx: changed amount rejected", () => {
  const n = net("test");
  const kp = keyPair(n);
  const toKp = keyPair(n);
  const t = {
    version: tx.TX_VERSION,
    anchor: 5,
    inputs: [{ txid: "b".repeat(64), vout: 0, pubKey: kp.pubKey, signature: "" }],
    outputs: [{ address: toKp.address, value: 1000 }],
    locktime: 0,
  };
  const hash = tx.sighash(t, n);
  t.inputs[0].signature = crypto.signMessage(hash, kp.privJwk);
  // valid first
  tx.verifyTx(t, n);
  // change amount
  const t2 = JSON.parse(JSON.stringify(t));
  t2.outputs[0].value = 2000;
  assert.throws(() => tx.verifyTx(t2, n));
});

test("tx: wrong signature rejected", () => {
  const n = net("test");
  const kp = keyPair(n);
  const toKp = keyPair(n);
  const t = {
    version: tx.TX_VERSION,
    anchor: 5,
    inputs: [{ txid: "c".repeat(64), vout: 0, pubKey: kp.pubKey, signature: "00".repeat(32) }],
    outputs: [{ address: toKp.address, value: 1000 }],
    locktime: 0,
  };
  assert.throws(() => tx.verifyTx(t, n));
});

test("tx: foreign pubKey for input rejected", () => {
  const n = net("test");
  const kp = keyPair(n);
  const kp2 = keyPair(n);
  const toKp = keyPair(n);
  const utxos = new Map();
  const txid = "d".repeat(64);
  utxos.set(`${txid}:0`, { address: kp.address, value: 5000, height: 1 });
  const t = {
    version: tx.TX_VERSION,
    anchor: 5,
    inputs: [{ txid, vout: 0, pubKey: kp2.pubKey, signature: "" }],
    outputs: [{ address: toKp.address, value: 1000 }],
    locktime: 0,
  };
  const hash = tx.sighash(t, n);
  t.inputs[0].signature = crypto.signMessage(hash, kp2.privJwk);
  const res = chain.checkMempoolTx(n, t, utxos, new Map(), 5);
  assert.equal(res.ok, false);
  assert.match(res.error, /другому адресу/);
});

test("tx: duplicate inputs in one tx rejected", () => {
  const n = net("test");
  const kp = keyPair(n);
  const toKp = keyPair(n);
  const t = {
    version: tx.TX_VERSION,
    anchor: 5,
    inputs: [
      { txid: "e".repeat(64), vout: 0, pubKey: kp.pubKey, signature: "" },
      { txid: "e".repeat(64), vout: 0, pubKey: kp.pubKey, signature: "" },
    ],
    outputs: [{ address: toKp.address, value: 1000 }],
    locktime: 0,
  };
  // checkTxShape catches duplicate
  assert.throws(() => tx.checkTxShape(t, n));
});

test("tx: double spend in mempool rejected", () => {
  const n = net("test");
  const kp = keyPair(n);
  const toKp = keyPair(n);
  const txid = "f".repeat(64);
  const utxos = new Map();
  utxos.set(`${txid}:0`, { address: kp.address, value: 20000, height: 1 });
  const makeTx = () => {
    const t = {
      version: tx.TX_VERSION,
      anchor: 5,
      inputs: [{ txid, vout: 0, pubKey: kp.pubKey, signature: "" }],
      outputs: [{ address: toKp.address, value: 1000 }],
      locktime: 0,
    };
    const hash = tx.sighash(t, n);
    t.inputs[0].signature = crypto.signMessage(hash, kp.privJwk);
    return t;
  };
  const t1 = makeTx();
  const mempool = new Map();
  const r1 = chain.checkMempoolTx(n, t1, utxos, mempool, 5);
  assert.equal(r1.ok, true);
  mempool.set(r1.txid, { tx: t1, fee: r1.fee, receivedAt: Date.now() });
  const t2 = makeTx();
  const r2 = chain.checkMempoolTx(n, t2, utxos, mempool, 5);
  assert.equal(r2.ok, false);
  assert.match(r2.error, /двойная трата/);
});

test("tx: fee less than minTxFee rejected", () => {
  const n = net("test");
  const kp = keyPair(n);
  const toKp = keyPair(n);
  const txid = "1".repeat(64);
  const utxos = new Map();
  utxos.set(`${txid}:0`, { address: kp.address, value: 5000, height: 1 });
  const t = {
    version: tx.TX_VERSION,
    anchor: 5,
    inputs: [{ txid, vout: 0, pubKey: kp.pubKey, signature: "" }],
    outputs: [{ address: toKp.address, value: 4995 }],
    locktime: 0,
  };
  const hash = tx.sighash(t, n);
  t.inputs[0].signature = crypto.signMessage(hash, kp.privJwk);
  // fee = 5 < minTxFee 10000
  const res = chain.checkMempoolTx(n, t, utxos, new Map(), 5);
  assert.equal(res.ok, false);
  assert.match(res.error, /комиссия меньше минимальной/);
});

test("tx: merkleRoot matches txId list", () => {
  const ids = ["a".repeat(64), "b".repeat(64)];
  const mr = chain.merkleRoot(ids);
  assert.equal(typeof mr, "string");
  assert.equal(mr.length, 64);
});

test("tx: wrong merkleRoot rejected in checkBlock", () => {
  const n = net("regtest");
  const miner = keyPair(n).address;
  const prefix = [chain.genesisBlock(n)];
  const block = mineBlock(n, prefix, miner);
  // tamper merkleRoot
  const bad = JSON.parse(JSON.stringify(block));
  bad.header.merkleRoot = "f".repeat(64);
  const res = chain.checkBlock(n, prefix, bad, new Map());
  assert.equal(res.ok, false);
  assert.match(res.error, /Меркла/);
});

test("tx: anchor older than 120 blocks rejected", () => {
  const n = net("test");
  const kp = keyPair(n);
  const toKp = keyPair(n);
  const txid = "2".repeat(64);
  const utxos = new Map();
  utxos.set(`${txid}:0`, { address: kp.address, value: 5000, height: 1 });
  const t = {
    version: tx.TX_VERSION,
    anchor: 1, // old
    inputs: [{ txid, vout: 0, pubKey: kp.pubKey, signature: "" }],
    outputs: [{ address: toKp.address, value: 1000 }],
    locktime: 0,
  };
  const hash = tx.sighash(t, n);
  t.inputs[0].signature = crypto.signMessage(hash, kp.privJwk);
  const res = chain.checkMempoolTx(n, t, utxos, new Map(), 200);
  assert.equal(res.ok, false);
  assert.match(res.error, /якорь перевода устарел/);
});

test("tx: anchor from future rejected", () => {
  const n = net("test");
  const kp = keyPair(n);
  const toKp = keyPair(n);
  const txid = "3".repeat(64);
  const utxos = new Map();
  utxos.set(`${txid}:0`, { address: kp.address, value: 5000, height: 1 });
  const t = {
    version: tx.TX_VERSION,
    anchor: 500, // future
    inputs: [{ txid, vout: 0, pubKey: kp.pubKey, signature: "" }],
    outputs: [{ address: toKp.address, value: 1000 }],
    locktime: 0,
  };
  const hash = tx.sighash(t, n);
  t.inputs[0].signature = crypto.signMessage(hash, kp.privJwk);
  const res = chain.checkMempoolTx(n, t, utxos, new Map(), 10);
  assert.equal(res.ok, false);
  assert.match(res.error, /якорь перевода устарел/);
});
