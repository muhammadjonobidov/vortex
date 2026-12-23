"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { getNetwork } = require("../src/config");
const chain = require("../src/chain");
const tx = require("../src/tx");
const crypto = require("../src/crypto");
const { VortexNode } = require("../src/node");

function net(name) {
  return getNetwork(name);
}

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix || "vortex-test-"));
}

function keyPair(net) {
  return crypto.createKeyPair(net.addressPrefix);
}

function mineBlock(net, prefix, minerAddress, opts) {
  opts = opts || {};
  const height = prefix.length;
  const target = chain.expectedTarget(net, prefix, height);
  const subsidy = chain.blockSubsidy(net, height);
  const fees = opts.fees || 0;
  const value = subsidy + fees;
  const now = Math.floor(Date.now() / 1000);
  const mtp = chain.medianTimePast(prefix, net.medianTimeSpan || 11);
  const timestamp = opts.timestamp !== undefined ? opts.timestamp : Math.max(now, mtp + 1);
  const cb = tx.coinbaseTx(height, minerAddress, value, opts.salt);
  const extra = opts.txs || [];
  const ids = [tx.txId(cb)].concat(extra.map(tx.txId));
  const mr = chain.merkleRoot(ids);
  const tipHash = chain.hashHeader(prefix[prefix.length - 1].header);
  const header = {
    version: 1,
    height,
    prevHash: tipHash,
    merkleRoot: mr,
    timestamp,
    target,
    nonce: 0,
  };
  let nonce = 0;
  while (true) {
    header.nonce = nonce;
    const h = chain.hashHeader(header);
    if (BigInt("0x" + h) < BigInt("0x" + target)) break;
    nonce++;
    if (nonce > 100000000) throw new Error("mining timeout");
  }
  return { header, transactions: [cb].concat(extra) };
}

function genChain(net, n, minerAddress) {
  const chainArr = [chain.genesisBlock(net)];
  const utxos = new Map();
  let minted = 0;
  for (let i = 0; i < n; i++) {
    const block = mineBlock(net, chainArr, minerAddress);
    const res = chain.checkBlock(net, chainArr, block, utxos, { mintedBefore: minted });
    if (!res.ok) throw new Error("genChain checkBlock failed: " + res.error);
    chainArr.push(block);
    // update utxos/minted not strictly needed for structure tests
  }
  return chainArr;
}

async function stopNode(node) {
  if (!node) return;
  try { await node.stop(); } catch (e) {}
}

function randomPort(base) {
  return base + Math.floor(Math.random() * 1000);
}

module.exports = { net, tmpDir, keyPair, mineBlock, genChain, stopNode, randomPort, chain, tx, crypto, VortexNode };
module.exports.chain = chain;
module.exports.tx = tx;
module.exports.crypto = crypto;
module.exports.VortexNode = VortexNode;
