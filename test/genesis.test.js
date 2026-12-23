"use strict";
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { net, chain } = require("./common");

test("genesis: all fields for main", () => {
  const n = net("main");
  const g = chain.genesisBlock(n);
  assert.equal(g.header.version, 1);
  assert.equal(g.header.height, 0);
  assert.equal(g.header.prevHash, "0".repeat(64));
  assert.equal(g.header.merkleRoot, "0".repeat(64));
  assert.equal(g.header.timestamp, 1767225600);
  assert.equal(g.header.target, n.maxTarget);
  assert.equal(g.header.nonce, 0);
  assert.deepEqual(g.transactions, []);
});

test("genesis: hash is constant", () => {
  const n = net("main");
  const h = chain.genesisHash(n);
  assert.equal(h, "115148cdf050db657ce678f649261ec23cc949fb373da55f9ad63559478cb379");
});

test("genesis: headerString deterministic and field order fixed", () => {
  const n = net("main");
  const h = chain.genesisBlock(n).header;
  const s = chain.headerString(h);
  assert.equal(s, JSON.stringify({
    version: h.version,
    height: h.height,
    prevHash: h.prevHash,
    merkleRoot: h.merkleRoot,
    timestamp: h.timestamp,
    target: h.target,
    nonce: h.nonce,
  }));
});

test("genesis: validateChain rejects chain with modified genesis", () => {
  const n = net("main");
  const chainArr = [chain.genesisBlock(n)];
  // изменяем генезис
  const bad = JSON.parse(JSON.stringify(chain.genesisBlock(n)));
  bad.header.timestamp = 1767225601;
  const res = chain.validateChain(n, [bad]);
  assert.equal(res.ok, false);
});
