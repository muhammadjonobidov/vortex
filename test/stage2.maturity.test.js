"use strict";
const assert = require("node:assert/strict");
const { test } = require("node:test");
const common = require("./common");
const { net, chain, tx, crypto, mineBlock } = common;

function makeTx(n, kp, inputTxid, inputValue, toAddr, fee) {
  const t = {
    version: tx.TX_VERSION,
    anchor: 1,
    inputs: [{ txid: inputTxid, vout: 0, pubKey: kp.pubKey, signature: "" }],
    outputs: [{ address: toAddr, value: inputValue - fee }],
    locktime: 0,
  };
  const hash = tx.sighash(t, n);
  t.inputs[0].signature = crypto.signMessage(hash, kp.privJwk);
  return t;
}

test("maturity: spending coinbase of same block rejected", () => {
  const n = net("regtest");
  const miner = crypto.createKeyPair(n.addressPrefix);
  const prefix = [chain.genesisBlock(n)];
  const block1 = mineBlock(n, prefix, miner.address);
  const cbTxid = tx.txId(block1.transactions[0]);
  const subsidy = chain.blockSubsidy(n, 1);
  const fee = n.minTxFee;
  const toKp = crypto.createKeyPair(n.addressPrefix);
  const spendTx = makeTx(n, miner, cbTxid, subsidy, toKp.address, fee);
  // artificially mark utxo as coinbase of current height
  const utxos = new Map();
  utxos.set(`${cbTxid}:0`, { address: miner.address, value: subsidy, height: 1, coinbase: true });
  const block = mineBlock(n, prefix, miner.address, { txs: [spendTx], fees: fee });
  const beforeSize = utxos.size;
  const res = chain.checkBlock(n, prefix, block, utxos);
  assert.equal(res.ok, false);
  assert.match(res.error, /ещё не созрела/);
  // utxos unchanged
  assert.equal(utxos.size, beforeSize);
});

test("maturity: spending coinbase before maturity (maturity 2) rejected", () => {
  const n2 = Object.assign({}, net("regtest"));
  n2.coinbaseMaturityBlocks = 2;
  const miner = crypto.createKeyPair(n2.addressPrefix);
  const prefix = [chain.genesisBlock(n2)];
  const block1 = mineBlock(n2, prefix, miner.address);
  const utxos1res = chain.checkBlock(n2, prefix, block1, new Map());
  assert.equal(utxos1res.ok, true);
  const cbTxid = tx.txId(block1.transactions[0]);
  const subsidy = chain.blockSubsidy(n2, 1);
  const fee = n2.minTxFee;
  const toKp = crypto.createKeyPair(n2.addressPrefix);
  const spendTx = makeTx(n2, miner, cbTxid, subsidy, toKp.address, fee);
  spendTx.anchor = 2;
  const prefix2 = [chain.genesisBlock(n2), block1];
  const block2 = mineBlock(n2, prefix2, miner.address, { txs: [spendTx], fees: fee });
  // fix anchor in tx inside block
  block2.transactions[1].anchor = 2;
  const spendTx2 = makeTx(n2, miner, cbTxid, subsidy, toKp.address, fee);
  spendTx2.anchor = 2;
  block2.transactions[1] = spendTx2;
  // re-mine merkle/pow? anchor doesn't affect PoW except hash; merkle root uses txid (unchanged). timestamp target same. PoW still valid? hash changes due to tx body? txid same, anchor not in txBody? anchor is in txBody (txBody includes anchor). So txid changes! Need recompute. Simpler: skip PoW validity by using mineBlock with txs. But anchor in tx affects txid. Let's just rebuild tx with anchor 2 before mineBlock.
  const spendTx3 = {
    version: tx.TX_VERSION,
    anchor: 2,
    inputs: [{ txid: cbTxid, vout: 0, pubKey: miner.pubKey, signature: "" }],
    outputs: [{ address: toKp.address, value: subsidy - fee }],
    locktime: 0,
  };
  const h = tx.sighash(spendTx3, n2);
  spendTx3.inputs[0].signature = crypto.signMessage(h, miner.privJwk);
  const block2b = mineBlock(n2, prefix2, miner.address, { txs: [spendTx3], fees: fee });
  const utxos = utxos1res.utxos;
  const res = chain.checkBlock(n2, prefix2, block2b, new Map(utxos));
  assert.equal(res.ok, false);
  assert.match(res.error, /ещё не созрела/);
});

test("maturity: spending coinbase from previous block with maturity 1 allowed", () => {
  const n = net("regtest");
  const miner = crypto.createKeyPair(n.addressPrefix);
  const prefix = [chain.genesisBlock(n)];
  const block1 = mineBlock(n, prefix, miner.address);
  const utxos1res = chain.checkBlock(n, prefix, block1, new Map());
  assert.equal(utxos1res.ok, true);
  const cbTxid = tx.txId(block1.transactions[0]);
  const subsidy = chain.blockSubsidy(n, 1);
  const fee = n.minTxFee;
  const toKp = crypto.createKeyPair(n.addressPrefix);
  const spendTx = {
    version: tx.TX_VERSION,
    anchor: 2,
    inputs: [{ txid: cbTxid, vout: 0, pubKey: miner.pubKey, signature: "" }],
    outputs: [{ address: toKp.address, value: subsidy - fee }],
    locktime: 0,
  };
  const h = tx.sighash(spendTx, n);
  spendTx.inputs[0].signature = crypto.signMessage(h, miner.privJwk);
  const prefix2 = [chain.genesisBlock(n), block1];
  const block2 = mineBlock(n, prefix2, miner.address, { txs: [spendTx], fees: fee });
  const res = chain.checkBlock(n, prefix2, block2, new Map(utxos1res.utxos));
  assert.equal(res.ok, true);
});

test("maturity: normal UTXO transaction works", () => {
  const n = net("regtest");
  const miner = crypto.createKeyPair(n.addressPrefix);
  const toKp = crypto.createKeyPair(n.addressPrefix);
  const prefix = [chain.genesisBlock(n)];
  // normal utxo (not coinbase)
  const utxos = new Map();
  const normalTxid = "a".repeat(64);
  utxos.set(`${normalTxid}:0`, { address: miner.address, value: 50000, height: 0, coinbase: false });
  const spendTx = {
    version: tx.TX_VERSION,
    anchor: 1,
    inputs: [{ txid: normalTxid, vout: 0, pubKey: miner.pubKey, signature: "" }],
    outputs: [{ address: toKp.address, value: 40000 }],
    locktime: 0,
  };
  const h = tx.sighash(spendTx, n);
  spendTx.inputs[0].signature = crypto.signMessage(h, miner.privJwk);
  const block = mineBlock(n, prefix, miner.address, { txs: [spendTx], fees: 10000 });
  const res = chain.checkBlock(n, prefix, block, utxos);
  assert.equal(res.ok, true);
});
