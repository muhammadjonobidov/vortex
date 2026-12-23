"use strict";
const assert = require("node:assert/strict");
const { test } = require("node:test");
const common = require("./common");
const { net, chain, crypto, mineBlock } = common;

test("emission: blockSubsidy boundaries", () => {
  const n = net("main");
  // old rules height 1
  assert.equal(chain.blockSubsidy(n, 1), Math.floor(100 * 1e8 * Math.pow(0.9999, 0)));
  // height 2 etc sanity
  assert.ok(chain.blockSubsidy(n, 2) > 0);
  // fork at 1000
  const firstNew = Math.round(6.25 * 1e8);
  assert.equal(chain.blockSubsidy(n, 1000), firstNew);
  assert.equal(chain.blockSubsidy(n, 1001), firstNew); // same epoch
  // economy fork at 1008
  const firstEco = Math.round(72 * 1e8);
  assert.equal(chain.blockSubsidy(n, 1008), firstEco);
  // 999 old rules
  assert.ok(chain.blockSubsidy(n, 999) > 0);
  // 1007 old rules (before economy fork)
  assert.ok(chain.blockSubsidy(n, 1007) > 0);
});

test("emission: halving boundaries new rules (1008 + k*187500)", () => {
  const n = net("main");
  const first = Math.round(72 * 1e8);
  for (let k = 0; k <= 5; k++) {
    const h = 1008 + k * 187500;
    const expected = Math.floor(first / Math.pow(2, k));
    assert.equal(chain.blockSubsidy(n, h), expected, "k=" + k);
  }
});

test("emission: epoch 30 fractional truncation", () => {
  const n = net("main");
  // epoch 30 of economy fork: 1008 + 30*187500
  const h = 1008 + 30 * 187500;
  const first = Math.round(72 * 1e8);
  const epoch = 30;
  const expected = Math.floor(first / Math.pow(2, epoch));
  assert.equal(chain.blockSubsidy(n, h), expected);
});

test("emission: blockSubsidy at 188507, 188508", () => {
  const n = net("main");
  // 1008 + 187500 = 188508 -> epoch 1
  assert.equal(chain.blockSubsidy(n, 188507), Math.round(72 * 1e8)); // epoch 0 (floor((188507-1008)/187500)=0)
  assert.equal(chain.blockSubsidy(n, 188508), Math.floor(Math.round(72 * 1e8) / 2));
});

test("emission: maxSupply", () => {
  const n = net("main");
  assert.equal(chain.maxSupply(n), 27000000 * 1e8);
});

test("emission: plannedSupply", () => {
  const n = net("main");
  // per code, plannedSupply returns maxSupply for networks with rulesForkHeight
  assert.equal(chain.plannedSupply(n), chain.maxSupply(n));
});

test("emission: sum of subsidies exceeds ceiling (audit fact)", () => {
  const n = net("main");
  let oldSum = 0;
  for (let h = 1; h <= 1007; h++) oldSum += chain.blockSubsidy(n, h);
  let newSum = 0;
  for (let h = 1008; ; h++) {
    const r = chain.blockSubsidy(n, h);
    if (r === 0) break;
    newSum += r;
    if (newSum > chain.maxSupply(n) * 10) break;
  }
  const total = oldSum + newSum;
  assert.equal(oldSum, 9512661409790);
  assert.equal(newSum, 2699999997750000);
  assert.equal(total, 2709512659159790);
  assert.ok(total > chain.maxSupply(n));
});

test("emission: checkBlock rejects when cbOut > maxSupply - mintedBefore", () => {
  const n = net("regtest");
  // Use regtest (no fork) low difficulty. Build prefix with one block? We need mintedBefore near max.
  // Simpler: call checkBlock with opts.mintedBefore = maxSupply - 1 and cbOut = 5
  const prefix = [chain.genesisBlock(n)];
  const miner = crypto.createKeyPair(n.addressPrefix).address;
  // mine a block normally then tamper mintedBefore via opts
  const block = mineBlock(n, prefix, miner);
  const utxos = new Map();
  const maxSupply = chain.maxSupply(n);
  const res = chain.checkBlock(n, prefix, block, utxos, { mintedBefore: maxSupply - 1 });
  // cbOut = subsidy+0 likely > 1
  assert.equal(res.ok, false);
  assert.match(res.error, /лимит выпуска/);
});
