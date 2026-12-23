"use strict";
const assert = require("node:assert/strict");
const { test } = require("node:test");
const common = require("./common");
const { net, chain, tx, crypto, tmpDir, VortexNode, stopNode, randomPort } = common;

function mineOnNode(node, minerAddress, count) {
  for (let i = 0; i < count; i++) {
    const template = node.getBlockTemplate();
    const cb = tx.coinbaseTx(template.height, minerAddress, template.coinbaseValue, undefined);
    const ids = [tx.txId(cb)].concat(template.transactions.map(tx.txId));
    const mr = chain.merkleRoot(ids);
    const header = {
      version: 1,
      height: template.height,
      prevHash: template.prevHash,
      merkleRoot: mr,
      timestamp: template.timestamp,
      target: template.target,
      nonce: 0,
    };
    let nonce = 0;
    while (true) {
      header.nonce = nonce;
      const h = chain.hashHeader(header);
      if (BigInt("0x" + h) < BigInt("0x" + template.target)) break;
      nonce++;
      if (nonce > 100000000) throw new Error("mining timeout");
    }
    const block = { header, transactions: [cb].concat(template.transactions) };
    const r = node.submitBlock(block);
    if (!r.ok) throw new Error("submitBlock failed: " + r.error);
  }
}

function waitUntil(cond, timeoutMs) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const iv = setInterval(() => {
      if (cond()) { clearInterval(iv); resolve(); }
      else if (Date.now() - start > timeoutMs) { clearInterval(iv); reject(new Error("timeout")); }
    }, 200);
  });
}

test("network: two nodes sync", async () => {
  const n = net("regtest");
  const miner = crypto.createKeyPair(n.addressPrefix).address;
  const portA = randomPort(40000);
  const portB = randomPort(41000);
  const rpcA = randomPort(42000);
  const rpcB = randomPort(43000);
  const discA = randomPort(44000);
  const discB = randomPort(45000);
  const nodeA = new VortexNode(n, { datadir: tmpDir("a-"), p2pPort: portA, rpcPort: rpcA, discoveryPort: discA, discovery: false, quiet: true });
  const nodeB = new VortexNode(n, { datadir: tmpDir("b-"), p2pPort: portB, rpcPort: rpcB, discoveryPort: discB, discovery: false, quiet: true, seeds: [`127.0.0.1:${portA}`] });
  try {
    await nodeA.init();
    await nodeB.init();
    mineOnNode(nodeA, miner, 3);
    await waitUntil(() => nodeB.chain.length - 1 === nodeA.chain.length - 1, 15000);
    assert.equal(nodeB.chain.length - 1, nodeA.chain.length - 1);
    assert.equal(nodeB.tipHash(), nodeA.tipHash());
  } finally {
    await stopNode(nodeA);
    await stopNode(nodeB);
  }
}, { timeout: 60000 });

test("network: restart restores chain from disk", async () => {
  const n = net("regtest");
  const miner = crypto.createKeyPair(n.addressPrefix).address;
  const port = randomPort(46000);
  const rpc = randomPort(47000);
  const disc = randomPort(48000);
  const dir = tmpDir("r-");
  const nodeA = new VortexNode(n, { datadir: dir, p2pPort: port, rpcPort: rpc, discoveryPort: disc, discovery: false, quiet: true });
  try {
    await nodeA.init();
    mineOnNode(nodeA, miner, 2);
    const h = nodeA.chain.length - 1;
    const hash = nodeA.tipHash();
    await stopNode(nodeA);
    const nodeB = new VortexNode(n, { datadir: dir, p2pPort: randomPort(49000), rpcPort: randomPort(50000), discoveryPort: randomPort(51000), discovery: false, quiet: true });
    await nodeB.init();
    assert.equal(nodeB.chain.length - 1, h);
    assert.equal(nodeB.tipHash(), hash);
    await stopNode(nodeB);
  } catch (e) {
    await stopNode(nodeA);
    throw e;
  }
}, { timeout: 60000 });

test("network: catch up after disconnect", async () => {
  const n = net("regtest");
  const miner = crypto.createKeyPair(n.addressPrefix).address;
  const portA = randomPort(52000);
  const portB = randomPort(53000);
  const rpcA = randomPort(54000);
  const rpcB = randomPort(55000);
  const discA = randomPort(56000);
  const discB = randomPort(57000);
  const dirB = tmpDir("cb-");
  const nodeA = new VortexNode(n, { datadir: tmpDir("ca-"), p2pPort: portA, rpcPort: rpcA, discoveryPort: discA, discovery: false, quiet: true });
  const nodeB = new VortexNode(n, { datadir: dirB, p2pPort: portB, rpcPort: rpcB, discoveryPort: discB, discovery: false, quiet: true, seeds: [`127.0.0.1:${portA}`] });
  try {
    await nodeA.init();
    await nodeB.init();
    // sync initial
    mineOnNode(nodeA, miner, 1);
    await waitUntil(() => nodeB.chain.length - 1 === nodeA.chain.length - 1, 15000);
    // disconnect B
    await stopNode(nodeB);
    // mine several on A
    mineOnNode(nodeA, miner, 3);
    // restart B
    const nodeB2 = new VortexNode(n, { datadir: dirB, p2pPort: portB, rpcPort: rpcB, discoveryPort: discB, discovery: false, quiet: true, seeds: [`127.0.0.1:${portA}`] });
    await nodeB2.init();
    await waitUntil(() => nodeB2.chain.length - 1 === nodeA.chain.length - 1, 20000);
    assert.equal(nodeB2.chain.length - 1, nodeA.chain.length - 1);
    assert.equal(nodeB2.tipHash(), nodeA.tipHash());
    await stopNode(nodeB2);
  } finally {
    await stopNode(nodeA);
  }
}, { timeout: 120000 });
