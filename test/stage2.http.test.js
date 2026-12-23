"use strict";

const assert = require("node:assert/strict");
const http = require("node:http");
const { test } = require("node:test");
const common = require("./common");
const { net, tmpDir, VortexNode, randomPort } = common;

function httpGet(port, path) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: "127.0.0.1", port, path }, (res) => {
      let data = "";
      res.on("data", (c) => { data += c; });
      res.on("end", () => resolve({ status: res.statusCode, body: data }));
    });
    req.on("error", reject);
    req.setTimeout(5000, () => { req.destroy(new Error("timeout")); });
  });
}

function httpPost(port, path, payload) {
  const body = JSON.stringify(payload);
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: "127.0.0.1", port, path, method: "POST",
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
    }, (res) => {
      let data = "";
      res.on("data", (c) => { data += c; });
      res.on("end", () => resolve({ status: res.statusCode, body: data }));
    });
    req.on("error", reject);
    req.setTimeout(5000, () => { req.destroy(new Error("timeout")); });
    req.write(body);
    req.end();
  });
}

async function makeNode() {
  const n = net("regtest");
  const port = randomPort(40000);
  const rpc = randomPort(41000);
  const node = new VortexNode(n, { datadir: tmpDir("http-"), p2pPort: port, rpcPort: rpc, discovery: false });
  await node.init();
  return { node, rpc };
}

test("http: GET /api/health returns ok", async () => {
  const { node, rpc } = await makeNode();
  try {
    const r = await httpGet(rpc, "/api/health");
    assert.equal(r.status, 200);
    assert.deepEqual(JSON.parse(r.body), { ok: true });
  } finally { await node.stop(); }
});

test("http: GET /api/status returns fields", async () => {
  const { node, rpc } = await makeNode();
  try {
    const r = await httpGet(rpc, "/api/status");
    assert.equal(r.status, 200);
    const j = JSON.parse(r.body);
    assert.equal(typeof j.height, "number");
    assert.equal(typeof j.bestHash, "string");
    assert.equal(j.network, "regtest");
    assert.equal(typeof j.maxSupply, "number");
  } finally { await node.stop(); }
});

test("http: GET /relay/status returns ok and height", async () => {
  const { node, rpc } = await makeNode();
  try {
    const r = await httpGet(rpc, "/relay/status");
    assert.equal(r.status, 200);
    const j = JSON.parse(r.body);
    assert.equal(j.ok, true);
    assert.equal(typeof j.height, "number");
  } finally { await node.stop(); }
});

test("http: POST /rpc getinfo returns height", async () => {
  const { node, rpc } = await makeNode();
  try {
    const r = await httpPost(rpc, "/rpc", { method: "getinfo", params: [] });
    assert.equal(r.status, 200);
    const j = JSON.parse(r.body);
    assert.equal(j.ok, true);
    assert.equal(j.result.height, node.chain.length - 1);
    assert.equal(typeof j.result.bestHash, "string");
  } finally { await node.stop(); }
});

test("http: GET /api/blocks returns blocks array", async () => {
  const { node, rpc } = await makeNode();
  try {
    const r = await httpGet(rpc, "/api/blocks?limit=2");
    assert.equal(r.status, 200);
    const j = JSON.parse(r.body);
    assert.equal(typeof j.height, "number");
    assert.ok(Array.isArray(j.blocks));
  } finally { await node.stop(); }
});

test("http: GET / returns the HTML explorer page", async () => {
  const { node, rpc } = await makeNode();
  try {
    const r = await httpGet(rpc, "/");
    assert.equal(r.status, 200);
    assert.ok(/<html[\s>]/i.test(r.body) || /<script[\s>]/i.test(r.body) || /<body[\s>]/i.test(r.body));
  } finally { await node.stop(); }
});

test("http: POST /rpc getblockcount returns number equal to height", async () => {
  const { node, rpc } = await makeNode();
  try {
    const r = await httpPost(rpc, "/rpc", { method: "getblockcount", params: [] });
    assert.equal(r.status, 200);
    const j = JSON.parse(r.body);
    assert.equal(j.ok, true);
    assert.equal(Number(j.result), node.chain.length - 1);
  } finally { await node.stop(); }
});

test("http: POST /rpc unknown method returns ok false", async () => {
  const { node, rpc } = await makeNode();
  try {
    const r = await httpPost(rpc, "/rpc", { method: "xxyyz", params: [] });
    assert.equal(r.status, 200);
    const j = JSON.parse(r.body);
    assert.equal(j.ok, false);
    assert.match(j.error, /неизвестный метод RPC/);
  } finally { await node.stop(); }
});

test("http: rate limit returns 429 after many requests", async () => {
  const { node, rpc } = await makeNode();
  try {
    let saw429 = false;
    for (let i = 0; i < 420; i++) {
      const r = await httpGet(rpc, "/api/health");
      if (r.status === 429) { saw429 = true; break; }
    }
    assert.ok(saw429, "no 429 after more than the request limit");
  } finally { await node.stop(); }
});

test("http: POST /rpc walletinfo works from loopback", async () => {
  const { node, rpc } = await makeNode();
  try {
    const r = await httpPost(rpc, "/rpc", { method: "walletinfo", params: [] });
    assert.equal(r.status, 200);
    const j = JSON.parse(r.body);
    assert.equal(j.ok, true);
    assert.equal(typeof j.result.file, "string");
  } finally { await node.stop(); }
});
