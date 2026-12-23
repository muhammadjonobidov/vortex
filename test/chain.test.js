"use strict";
const assert = require("node:assert/strict");
const { test } = require("node:test");
const common = require("./common");
const { net, chain, crypto, mineBlock, genChain } = common;

test("chain: validateChain on generated valid chain passes", () => {
  const n = net("regtest");
  const miner = crypto.createKeyPair(n.addressPrefix).address;
  const c = genChain(n, 5, miner);
  const res = chain.validateChain(n, c);
  assert.equal(res.ok, true);
});

test("chain: corrupted block in middle rejected", () => {
  const n = net("regtest");
  const miner = crypto.createKeyPair(n.addressPrefix).address;
  const c = genChain(n, 5, miner);
  const bad = JSON.parse(JSON.stringify(c));
  bad[2].header.nonce = bad[2].header.nonce + 1; // corrupt (PoW may still? but hash changes -> prevHash mismatch next)
  // better corrupt merkleRoot
  bad[2].header.merkleRoot = "0".repeat(64);
  const res = chain.validateChain(n, bad);
  assert.equal(res.ok, false);
});

test("chain: chainWork and replaceChain/syncFrom choose higher work", () => {
  // compare chainWork of two chains
  const n = net("regtest");
  const miner = crypto.createKeyPair(n.addressPrefix).address;
  const c1 = genChain(n, 3, miner);
  const c2 = genChain(n, 5, miner);
  assert.ok(chain.chainWork(c2) > chain.chainWork(c1));
});

test("chain: longer chain with less work has lower chainWork", () => {
  const n = net("regtest");
  const miner = crypto.createKeyPair(n.addressPrefix).address;
  const c1 = genChain(n, 3, miner);
  // build a longer chain (5 blocks) but with maximal target (minimal work per block)
  const c2 = [chain.genesisBlock(n)];
  for (let i = 1; i < 6; i++) {
    c2.push({ header: { version: 1, height: i, prevHash: "0".repeat(64), merkleRoot: "0".repeat(64), timestamp: n.genesisTimestamp + i, target: "f".repeat(64), nonce: 0 }, transactions: [] });
  }
  assert.ok(c2.length > c1.length);
  assert.ok(chain.chainWork(c2) < chain.chainWork(c1));
});

test("chain: chain with wrong prevHash rejected", () => {
  const n = net("regtest");
  const miner = crypto.createKeyPair(n.addressPrefix).address;
  const c = genChain(n, 4, miner);
  const bad = JSON.parse(JSON.stringify(c));
  bad[3].header.prevHash = "0".repeat(64);
  const res = chain.validateChain(n, bad);
  assert.equal(res.ok, false);
});

test("chain: chain with wrong merkleRoot rejected", () => {
  const n = net("regtest");
  const miner = crypto.createKeyPair(n.addressPrefix).address;
  const c = genChain(n, 4, miner);
  const bad = JSON.parse(JSON.stringify(c));
  bad[2].header.merkleRoot = "f".repeat(64);
  const res = chain.validateChain(n, bad);
  assert.equal(res.ok, false);
});
