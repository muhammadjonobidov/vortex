"use strict";
const assert = require("node:assert/strict");
const { test } = require("node:test");
const common = require("./common");
const { net, chain, tx, crypto, tmpDir, VortexNode, stopNode, randomPort } = common;

async function makeNode(n, dirPrefix) {
  const port = randomPort(60000);
  const rpc = randomPort(61000);
  const disc = randomPort(62000);
  const node = new VortexNode(n, { datadir: tmpDir(dirPrefix), p2pPort: port, rpcPort: rpc, discoveryPort: disc, discovery: false, quiet: true });
  await node.init();
  return node;
}

function buildBlockFromTemplate(n, node, template, minerAddress) {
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
  return { header, transactions: [cb].concat(template.transactions) };
}

test("template: normal reward when remaining large", async () => {
  const n = net("regtest");
  const node = await makeNode(n, "t1-");
  try {
    const miner = crypto.createKeyPair(n.addressPrefix).address;
    const template = node.getBlockTemplate();
    const subsidy = chain.blockSubsidy(n, template.height);
    assert.equal(template.coinbaseValue, subsidy); // fees 0
    const block = buildBlockFromTemplate(n, node, template, miner);
    const res = chain.checkBlock(n, node.chain, block, node.utxos, { mintedBefore: node.minted });
    assert.equal(res.ok, true);
  } finally {
    await stopNode(node);
  }
});

test("template: remaining less than subsidy", async () => {
  const n = net("regtest");
  const node = await makeNode(n, "t2-");
  try {
    const subsidy = chain.blockSubsidy(n, 1);
    node.minted = chain.maxSupply(n) - 100000000;
    const template = node.getBlockTemplate();
    const remaining = chain.maxSupply(n) - node.minted;
    assert.equal(template.coinbaseValue, Math.min(subsidy + template.fees, remaining));
    assert.equal(template.coinbaseValue, remaining);
  } finally {
    await stopNode(node);
  }
});

test("template: remaining equals subsidy", async () => {
  const n = net("regtest");
  const node = await makeNode(n, "t3-");
  try {
    const subsidy = chain.blockSubsidy(n, 1);
    node.minted = chain.maxSupply(n) - subsidy;
    const template = node.getBlockTemplate();
    assert.equal(template.coinbaseValue, subsidy + template.fees);
  } finally {
    await stopNode(node);
  }
});

test("template: remaining zero and no fees", async () => {
  const n = net("regtest");
  const node = await makeNode(n, "t4-");
  try {
    node.minted = chain.maxSupply(n);
    const miner = crypto.createKeyPair(n.addressPrefix).address;
    const template = node.getBlockTemplate();
    assert.equal(template.coinbaseValue, 0);
    const block = buildBlockFromTemplate(n, node, template, miner);
    const res = chain.checkBlock(n, node.chain, block, node.utxos, { mintedBefore: node.minted });
    assert.equal(res.ok, true);
  } finally {
    await stopNode(node);
  }
});

test("template: remaining small with fees", async () => {
  const n = net("regtest");
  const node = await makeNode(n, "t5-");
  try {
    // inject a UTXO and a mempool tx with fee
    const kp = crypto.createKeyPair(n.addressPrefix);
    const toKp = crypto.createKeyPair(n.addressPrefix);
    const txid = "b".repeat(64);
    node.utxos.set(`${txid}:0`, { address: kp.address, value: 50000, height: 0, coinbase: false });
    const t = {
      version: tx.TX_VERSION,
      anchor: node.chain.length - 1,
      inputs: [{ txid, vout: 0, pubKey: kp.pubKey, signature: "" }],
      outputs: [{ address: toKp.address, value: 40000 }],
      locktime: 0,
    };
    const h = tx.sighash(t, n);
    t.inputs[0].signature = crypto.signMessage(h, kp.privJwk);
    const r = node.addTransaction(t, { broadcast: false });
    assert.equal(r.ok, true);
    const fee = r.fee;
    node.minted = chain.maxSupply(n) - 1000; // remaining 1000
    const template = node.getBlockTemplate();
    const remaining = chain.maxSupply(n) - node.minted;
    const subsidy = chain.blockSubsidy(n, template.height);
    assert.equal(template.coinbaseValue, Math.min(subsidy + template.fees, remaining));
    assert.equal(template.fees, fee);
  } finally {
    await stopNode(node);
  }
});

test("template: produced block passes checkBlock (small remaining)", async () => {
  const n = net("regtest");
  const node = await makeNode(n, "t6-");
  try {
    node.minted = chain.maxSupply(n) - 5000;
    const miner = crypto.createKeyPair(n.addressPrefix).address;
    const template = node.getBlockTemplate();
    const block = buildBlockFromTemplate(n, node, template, miner);
    const res = chain.checkBlock(n, node.chain, block, node.utxos, { mintedBefore: node.minted });
    assert.equal(res.ok, true);
  } finally {
    await stopNode(node);
  }
});
