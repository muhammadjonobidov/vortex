"use strict";

/* Узел сети Vortex. */

const netMod = require("net");
const http = require("http");
const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");
const dgram = require("dgram");
const chainLib = require("./chain");
const txLib = require("./tx");
const { ChainStore } = require("./store");
const { defaultWalletPath } = require("./config");
const { Wallet, MIN_PASSWORD_LEN, parseCoins, formatCoins } = require("./wallet");
const { isAddress } = require("./crypto");

const MAX_MESSAGE_BYTES = 16 * 1024 * 1024;
const MAX_OUTBOUND = 4;
const MAX_PEERS = 16;
const REQUEST_TIMEOUT = 20000;
const SYNC_BATCH = 400;

function parseHostPort(str, defaultPort) {
  if (typeof str !== "string") return null;
  const s = str.trim();
  let m = /^\[([^\]]+)\]:(\d+)$/.exec(s);
  if (!m) m = /^([^:\s]+):(\d+)$/.exec(s);
  if (m) {
    const port = Number(m[2]);
    return port > 0 && port < 65536 ? { host: m[1], port } : null;
  }
  return defaultPort ? { host: s, port: defaultPort } : null;
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  if (res.writableEnded || res.headersSent) return;
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(body), "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*" });
  res.end(body);
}

class VortexNode {
  constructor(network, opts = {}) {
    this.net = network;
    this.datadir = opts.datadir;
    this.store = new ChainStore(this.datadir);
    this.p2pPort = Number(opts.p2pPort ?? network.p2pPort);
    this.httpPort = Number(opts.rpcPort ?? network.rpcPort);
    this.httpBind = opts.httpBind ?? "127.0.0.1";
    this.quiet = !!opts.quiet;
    this.lowPower = !!opts.lowPower;
    this.maxPeers = Number.isInteger(opts.maxPeers) && opts.maxPeers > 0 ? opts.maxPeers : this.lowPower ? 6 : MAX_PEERS;
    this.maxOutbound = this.lowPower ? 2 : MAX_OUTBOUND;
    this.syncBatch = this.lowPower ? 100 : SYNC_BATCH;
    this.discovery = opts.discovery !== false;
    this.discoveryPort = Number.isInteger(opts.discoveryPort) && opts.discoveryPort > 0 ? opts.discoveryPort : ({ main: 19559, test: 29559, regtest: 39559 }[network.key] || network.p2pPort + 4);
    this.discoverySocket = null;
    this.discoveryTimer = null;
    this.lastSavePeers = 0;
    this.extraSeeds = [];
    this.relayUrls = [];
    this.relayThrottle = new Map();
    this.publicUrl = opts.publicUrl || process.env.VORTEX_PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || "";
    const relayCandidates = [];
    if (opts.relayUrl) relayCandidates.push(opts.relayUrl);
    if (Array.isArray(opts.relayUrls)) relayCandidates.push(...opts.relayUrls);
    if (network && network.relayUrl) relayCandidates.push(network.relayUrl);
    if (process.env.VORTEX_RELAY_URL) relayCandidates.push(process.env.VORTEX_RELAY_URL);
    for (const u of relayCandidates) { const s = String(u || "").trim(); if (s) this.addRelayUrl(s); }
    for (const s of opts.seeds || []) {
      const hp = typeof s === "string" ? parseHostPort(s, network.p2pPort) : s && s.host ? s : null;
      if (hp) this.extraSeeds.push(`${hp.host}:${hp.port}`);
    }
    this.chain = [];
    this.utxos = new Map();
    this.minted = 0;
    this.blockIndex = new Map();
    this.mempool = new Map();
    this.peers = new Map();
    this.knownAddrs = new Map();
    this.connecting = new Set();
    this.syncing = false;
    this.stopped = false;
    this.startedAt = Date.now();
    this.nodeNonce = crypto.randomBytes(8).toString("hex");
    this.logs = [];
  }
  log(...args) { const line = `${new Date().toISOString().slice(11, 19)} ${args.join(" ")}`; this.logs.push(line); if (this.logs.length > 500) this.logs.shift(); if (!this.quiet) console.log("[" + this.net.key + "] " + line); }
  async init() {
    let loaded = [];
    try { loaded = this.store.load(); } catch (e) { this.log("Не удалось прочитать blocks.jsonl: " + e.message); loaded = []; }
    let res = { ok: false };
    if (loaded.length) res = chainLib.validateChain(this.net, loaded);
    if (res.ok) { this.chain = loaded; this.utxos = res.utxos; this.minted = res.minted; }
    else { if (loaded.length) this.log("Сохранённая цепь недействительна (" + res.error + "). Начинаю с генезиса."); this.chain = [chainLib.genesisBlock(this.net)]; this.utxos = new Map(); this.minted = 0; this.store.saveAll(this.chain); }
    this.rebuildIndex();
    for (const a of this.store.loadPeers()) this.addKnownAddr(a.host, a.port);
    for (const s of [...this.net.seeds, ...this.extraSeeds]) { const hp = parseHostPort(s, this.net.p2pPort); if (hp) this.addKnownAddr(hp.host, hp.port); }
    await this.startP2P();
    await this.startHttp();
    await this.startDiscovery();
    this.tickTimer = setInterval(() => this.tick(), this.lowPower ? 5000 : 2000);
    if (this.publicUrl) {
      const selfUrl = this.publicUrl.replace(/\/+$/, "") + "/api/health";
      this.selfKeepAliveTimer = setInterval(() => { this.relayFetch(selfUrl, "GET", null, 10000).catch(() => {}); }, 5 * 60 * 1000);
      this.relayFetch(selfUrl, "GET", null, 10000).catch(() => {});
    }
    const seedFiles = [path.join(this.datadir, "seeds.txt"), path.join(os.homedir(), ".vortex", "seeds.txt"), path.join(os.homedir(), "vortex", "seeds.txt")];
    for (const f of seedFiles) {
      try { for (const line of fs.readFileSync(f, "utf8").split(/\r?\n/)) { const s = line.trim(); if (!s || s.startsWith("#")) continue; const hp = parseHostPort(s, this.net.p2pPort); if (hp) this.addKnownAddr(hp.host, hp.port); } } catch (e) {}
    }
    if (process.env.VORTEX_SEEDS) { for (const s of String(process.env.VORTEX_SEEDS).split(",")) { const hp = parseHostPort(s.trim(), this.net.p2pPort); if (hp) this.addKnownAddr(hp.host, hp.port); } }
    this.log(`Узел Vortex (${this.net.key}) запущен. Высота: ${this.chain.length - 1}, вершина: ${this.tipHash().slice(0, 16)}…`);
    for (const a of this.knownAddrs.values()) this.connectToAddr(a.host, a.port);
  }
  async stop() {
    if (this.stopped) return;
    this.stopped = true;
    clearInterval(this.tickTimer);
    if (this.selfKeepAliveTimer) { clearInterval(this.selfKeepAliveTimer); this.selfKeepAliveTimer = null; }
    if (this.discoveryTimer) { clearInterval(this.discoveryTimer); this.discoveryTimer = null; }
    if (this.discoverySocket) { try { this.discoverySocket.close(); } catch (e) {} this.discoverySocket = null; }
    for (const p of [...this.peers.values()]) this.dropPeer(p, "остановка узла");
    await new Promise((resolve) => (this.p2pServer ? this.p2pServer.close(() => resolve()) : resolve()));
    await new Promise((resolve) => (this.httpServer ? this.httpServer.close(() => resolve()) : resolve()));
  }
  tipHash() { return chainLib.hashHeader(this.chain[this.chain.length - 1].header); }
  hashAtOrNull(h) { return h >= 0 && h < this.chain.length ? chainLib.hashHeader(this.chain[h].header) : null; }
  rebuildIndex() { this.blockIndex.clear(); for (let i = 0; i < this.chain.length; i++) this.blockIndex.set(chainLib.hashHeader(this.chain[i].header), i); }
  tryConnectBlock(block, opts = {}) {
    const res = chainLib.checkBlock(this.net, this.chain, block, this.utxos, { mintedBefore: this.minted });
    if (!res.ok) return res;
    this.chain.push(block); this.utxos = res.utxos; this.minted += res.minted; this.blockIndex.set(res.hash, block.header.height);
    try { this.store.append(block); } catch (e) { this.log("Не удалось записать блок на диск: " + e.message); }
    const included = new Set(); const spent = new Set();
    for (let i = 1; i < block.transactions.length; i++) { const tx = block.transactions[i]; included.add(txLib.txId(tx)); for (const inp of tx.inputs) spent.add(`${inp.txid}:${inp.vout}`); }
    for (const [id, e] of [...this.mempool]) { if (included.has(id) || e.tx.inputs.some((i) => spent.has(`${i.txid}:${inp.vout}`))) this.mempool.delete(id); }
    this.broadcast("block", block, opts.sourcePeer || null); this.pushBlockToRelays(block); return { ok: true, hash: res.hash, height: block.header.height, fees: res.fees, minted: res.minted };
  }
  replaceChain(candidate, res, fromPeer) {
    this.chain = candidate; this.utxos = res.utxos; this.minted = res.minted;
    try { this.store.saveAll(this.chain); } catch (e) { this.log("Не удалось сохранить цепь: " + e.message); }
    this.rebuildIndex();
    const pending = [...this.mempool.values()].map((e) => e.tx); this.mempool.clear();
    for (const tx of pending) this.addTransaction(tx, { broadcast: false });
    this.log(`Цепь обновлена: высота ${this.chain.length - 1}, вершина ${this.tipHash().slice(0, 16)}…`);
    this.broadcast("block", this.chain[this.chain.length - 1], fromPeer);
  }
  addTransaction(tx, opts = {}) { const r = chainLib.checkMempoolTx(this.net, tx, this.utxos, this.mempool, this.chain.length - 1); if (!r.ok) return r; this.mempool.set(r.txid, { tx, fee: r.fee, receivedAt: Date.now() }); if (opts.broadcast !== false) this.broadcast("tx", tx, opts.sourcePeer || null); this.pushTxToRelays(tx); return r; }
  getBlockTemplate() {
    const height = this.chain.length; const tip = this.chain[this.chain.length - 1]; const now = Math.floor(Date.now() / 1000); const mtp = chainLib.medianTimePast(this.chain, this.net.medianTimeSpan || 11); const timestamp = Math.max(now, mtp + 1); const target = chainLib.expectedTarget(this.net, this.chain, height); const subsidy = chainLib.blockSubsidy(this.net, height);
    const sorted = [...this.mempool.values()].sort((a, b) => b.fee - a.fee); const sim = new Map(this.utxos); const selected = []; let fees = 0;
    for (const e of sorted) { try { txLib.verifyTx(e.tx, this.net); const fee = chainLib.applyTx(this.net, e.tx, sim, height); selected.push(e.tx); fees += fee; } catch (err) {} }
    return { network: this.net.key, height, prevHash: chainLib.hashHeader(tip.header), timestamp, target, subsidy, fees, coinbaseValue: Math.min(subsidy + fees, Math.max(0, chainLib.maxSupply(this.net) - this.minted)), transactions: selected };
  }
  submitBlock(block) { if (!block || !block.header) return { ok: false, error: "нет заголовка блока" }; const hash = chainLib.hashHeader(block.header); if (this.blockIndex.has(hash)) return { ok: false, error: "такой блок уже есть в цепи" }; if (block.header.prevHash !== this.tipHash()) return { ok: false, error: "блок построен на устаревшей вершине" }; const r = this.tryConnectBlock(block, {}); if (!r.ok) return r; this.log(`Блок #${r.height} ${hash.slice(0, 16)}… принят (транзакций: ${block.transactions.length - 1}, комиссии: ${r.fees})`); return r; }
  listUnspent(addresses) { const set = new Set(addresses || []); const out = []; const tip = this.chain.length - 1; const maturity = this.net.coinbaseMaturityBlocks === undefined ? chainLib.COINBASE_MATURITY : this.net.coinbaseMaturityBlocks; for (const [key, u] of this.utxos) { if (!set.has(u.address)) continue; const idx = key.lastIndexOf(":"); out.push({ txid: key.slice(0, idx), vout: Number(key.slice(idx + 1)), address: u.address, value: u.value, height: u.height, coinbase: !!u.coinbase, mature: !u.coinbase || tip - u.height >= maturity }); } return out; }
  findTransaction(txid) { const e = this.mempool.get(txid); if (e) return { tx: e.tx, inMempool: true, blockHeight: null, fee: e.fee }; for (let h = 1; h < this.chain.length; h++) { for (const tx of this.chain[h].transactions) { if (txLib.txId(tx) === txid) return { tx, inMempool: false, blockHeight: h, fee: null }; } } return null; }
  getInfo() {
    const height = this.chain.length - 1; const tip = this.chain[this.chain.length - 1]; const nextTarget = chainLib.expectedTarget(this.net, this.chain, height + 1); const baseTarget = chainLib.hasRulesFork(this.net, height + 1) ? (this.net.newInitialTarget || this.net.initialTarget) : this.net.initialTarget; const rel = Number((chainLib.targetBig(baseTarget) * 1000000n) / chainLib.targetBig(nextTarget)) / 1000000; const remaining = Math.max(0, chainLib.maxSupply(this.net) - this.minted); const subsidyNext = chainLib.blockSubsidy(this.net, height + 1);
    return { coin: "Vortex", ticker: "VRTX", network: this.net.key, title: this.net.title, protocol: this.net.protocolVersion, height, bestHash: chainLib.hashHeader(tip.header), tipTimestamp: tip.header.timestamp, minted: this.minted, maxSupply: chainLib.maxSupply(this.net), plannedSupply: chainLib.plannedSupply(this.net), remaining, subsidyNext, rewardNext: Math.min(subsidyNext, remaining), nextTarget, zeroBits: chainLib.zeroBits(nextTarget), difficulty: rel, peers: [...this.peers.values()].filter((p) => p.ready).length, connections: this.peers.size, mempool: this.mempool.size, chainWork: chainLib.chainWork(this.chain).toString(), unitsPerCoin: this.net.unitsPerCoin, rewardStepPercent: this.net.rewardStepPercent, txAnchorBlocks: this.net.txAnchorBlocks, minTxFee: this.net.minTxFee, retargetInterval: this.net.retargetInterval, difficultyStepPPM: this.net.difficultyStepPPM, targetBlockTime: this.net.targetBlockTime, p2pPort: this.p2pPort, rpcPort: this.httpPort, maxSupplyCoins: this.net.maxSupplyCoins, initialRewardCoins: this.net.initialRewardCoins, rulesForkHeight: Number.isInteger(this.net.economyForkHeight) ? this.net.economyForkHeight : (Number.isInteger(this.net.rulesForkHeight) ? this.net.rulesForkHeight : null), economyForkHeight: Number.isInteger(this.net.economyForkHeight) ? this.net.economyForkHeight : null, newRulesActive: chainLib.hasEconomyFork(this.net, height + 1), newInitialRewardCoins: (this.net.economyInitialRewardCoins === undefined ? this.net.newInitialRewardCoins : this.net.economyInitialRewardCoins), newInitialReward: Math.round(((this.net.economyInitialRewardCoins === undefined ? (this.net.newInitialRewardCoins === undefined ? 6.25 : this.net.newInitialRewardCoins) : this.net.economyInitialRewardCoins)) * this.net.unitsPerCoin), halvingInterval: (this.net.economyHalvingInterval === undefined ? this.net.halvingInterval : this.net.economyHalvingInterval), newInitialTarget: this.net.newInitialTarget || null, newZeroBits: chainLib.zeroBits(this.net.newInitialTarget || this.net.initialTarget), coinbaseMaturityBlocks: this.net.coinbaseMaturityBlocks === undefined ? chainLib.COINBASE_MATURITY : this.net.coinbaseMaturityBlocks, startedAt: this.startedAt, uptimeSec: Math.floor((Date.now() - this.startedAt) / 1000), logs: this.logs.slice(-10) };
  }
  getMiners() { const map = new Map(); for (let h = 1; h < this.chain.length; h++) { const block = this.chain[h]; const cb = block.transactions && block.transactions[0]; if (!cb || !Array.isArray(cb.outputs) || !cb.outputs.length) continue; const owner = cb.outputs[0].address; if (typeof owner !== "string") continue; const e = map.get(owner) || { address: owner, blocks: 0, total: 0, lastHeight: 0, lastTimestamp: 0 }; e.blocks += 1; for (const out of cb.outputs) { if (out && typeof out.value === "number") e.total += out.value; } e.lastHeight = h; e.lastTimestamp = block.header.timestamp; map.set(owner, e); } const miners = [...map.values()].sort((a, b) => b.total - a.total || b.blocks - a.blocks || a.address.localeCompare(b.address)); return { height: this.chain.length - 1, miners }; }
  walletInfo() { const file = defaultWalletPath(this.net); const w = new Wallet(this.net, file); if (w.exists()) w.load(); const key = w.defaultKey(); const balance = key ? this.listUnspent(w.addresses()).reduce((s, u) => s + u.value, 0) : 0; return { exists: !!key, address: key ? key.address : null, addresses: w.data.keys.map((k) => k.address), balance, minTxFee: this.net.minTxFee, file, encrypted: w.isEncrypted(), minPasswordLen: MIN_PASSWORD_LEN }; }
  sendFromWallet(to, amountText, password) {
    if (!isAddress(to, this.net.addressPrefix)) throw new Error("неверный адрес получателя для сети «" + this.net.key + "» (адрес Vortex начинается с «" + (this.net.key === "main" ? "V" : this.net.key === "test" ? "T" : "v") + "»)");
    const amount = parseCoins(this.net, amountText); if (amount === null || amount <= 0) throw new Error("неверная сумма: нужно число больше нуля, до 8 знаков после запятой");
    const file = defaultWalletPath(this.net); const w = new Wallet(this.net, file); if (!w.exists()) throw new Error("кошелёк не создан"); w.load(); const key = w.defaultKey(); if (!key) throw new Error("в кошельке нет адреса"); const pw = String(password === undefined || password === null ? "" : password); if (!pw) throw new Error("введите пароль кошелька"); if (w.isLocked()) w.unlock(pw);
    const fee = this.net.minTxFee; const sender = key.address; const unspent = this.listUnspent(w.addresses()).filter((u) => u.mature !== false); const balance = unspent.reduce((s, u) => s + u.value, 0);
    if (amount + fee > balance) throw new Error("недостаточно средств: доступно " + formatCoins(this.net, balance) + " VRTX, а нужно " + formatCoins(this.net, amount + fee) + " VRTX (сумма + комиссия " + formatCoins(this.net, fee) + " VRTX)");
    const anchor = this.chain.length - 1; const built = w.buildSignedTx({ to, amount, fee, utxos: unspent, changeAddress: sender, anchor }); if (!built.ok) throw new Error(built.error);
    const r = this.addTransaction(built.tx, {}); if (!r.ok) throw new Error(r.error);
    return { txid: r.txid, from: sender, to, amount, fee, change: built.change, anchor, balance: balance - amount - fee };
  }
  createWallet(password) {
    const file = defaultWalletPath(this.net); const w = new Wallet(this.net, file); if (w.exists()) w.load();
    if (w.data.keys.length) { const key = w.defaultKey(); return { created: false, address: key.address, file, encrypted: w.isEncrypted(), minPasswordLen: MIN_PASSWORD_LEN }; }
    const pw = String(password === undefined || password === null ? "" : password); if (pw.length < MIN_PASSWORD_LEN) throw new Error(`Пароль должен быть не короче ${MIN_PASSWORD_LEN} символов`);
    const key = w.createKey(); w.encrypt(pw); return { created: true, address: key.address, file, encrypted: true, minPasswordLen: MIN_PASSWORD_LEN };
  }
  summarizeBlock(block) { const hash = chainLib.hashHeader(block.header); const txs = block.transactions.map((tx, i) => { const id = txLib.txId(tx); const outputSum = tx.outputs.reduce((s, o) => s + o.value, 0); if (i === 0) return { txid: id, coinbase: true, value: outputSum, outputs: tx.outputs }; return { txid: id, coinbase: false, value: outputSum, inputCount: tx.inputs.length, outputs: tx.outputs }; }); return { height: block.header.height, hash, prevHash: block.header.prevHash, timestamp: block.header.timestamp, nonce: block.header.nonce, target: block.header.target, txCount: txs.length, coinbaseValue: txs[0] ? txs[0].value : 0, txs }; }
  startP2P() { return new Promise((resolve) => { this.p2pServer = netMod.createServer((socket) => this.setupSocket(socket, { inbound: true })); this.p2pServer.on("error", (e) => { this.log("P2P-сервер: " + e.message); resolve(); }); this.p2pServer.listen(this.p2pPort, "0.0.0.0", () => { this.log(`P2P слушает 0.0.0.0:${this.p2pPort}`); resolve(); }); }); }
  peerName(peer) { return `${peer.host || "?"}:${peer.listenPort || peer.port || "?"}`; }
  setupSocket(socket, meta) {
    if (this.stopped || this.peers.size >= this.maxPeers) { socket.destroy(); return; }
    socket.setEncoding("utf8"); socket.setNoDelay(true);
    const id = crypto.randomBytes(6).toString("hex"); const host = meta.host || String(socket.remoteAddress || "").replace(/^::ffff:/, "");
    const peer = { id, socket, host, port: meta.port || null, listenPort: null, inbound: !!meta.inbound, outbound: !meta.inbound, ready: false, closed: false, buffer: "", requests: new Map(), lastSeen: Date.now(), agent: null, peerHeight: null };
    this.peers.set(id, peer);
    socket.on("data", (chunk) => this.onData(peer, chunk)); socket.on("close", () => this.dropPeer(peer, "соединение закрыто")); socket.on("error", (e) => this.dropPeer(peer, "ошибка соединения: " + e.message)); socket.on("timeout", () => this.dropPeer(peer, "таймаут соединения")); socket.setTimeout(180000);
    this.send(peer, "version", { network: this.net.key, protocol: this.net.protocolVersion, agent: this.net.userAgent, height: this.chain.length - 1, bestHash: this.tipHash(), nonce: this.nodeNonce, listenPort: this.p2pPort });
  }
  send(peer, type, data, reqId) { if (!peer || peer.closed || !peer.socket.writable) return false; try { peer.socket.write(JSON.stringify(reqId ? { type, data, reqId } : { type, data }) + "\n"); if (process.env.VORTEX_DEBUG) this.log(`-> ${peer.id} ${type}`); return true; } catch (e) { return false; } }
  broadcast(type, data, exceptPeer) { for (const p of this.peers.values()) { if (p === exceptPeer || !p.ready || p.closed) continue; this.send(p, type, data); } }
  dropPeer(peer, reason) { if (peer.closed) return; peer.closed = true; this.peers.delete(peer.id); for (const r of peer.requests.values()) r.reject(new Error(reason)); peer.requests.clear(); try { peer.socket.destroy(); } catch (e) {} if (peer.ready) this.log(`Пир ${this.peerName(peer)} отключён: ${reason}`); this.savePeers(); }
  isSelfAddr(host, port) { if (port !== this.p2pPort) return false; if (host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "::ffff:127.0.0.1" || host === "0.0.0.0") return true; if (host === os.hostname()) return true; try { const ifs = os.networkInterfaces(); for (const name in ifs) for (const i of (ifs[name] || [])) if (i.address === host) return true; } catch (e) {} return false; }
  addKnownAddr(host, port) { if (typeof host !== "string" || !host || !Number.isInteger(port) || port <= 0 || port >= 65536) return; if (this.isSelfAddr(host, port)) return; const key = `${host}:${port}`; const prev = this.knownAddrs.get(key); if (!prev && this.knownAddrs.size >= 200) return; this.knownAddrs.set(key, { host, port, lastSeen: prev ? prev.lastSeen : Date.now() }); }
  savePeers() { if (this.stopped) return; try { this.store.savePeers([...this.knownAddrs.values()]); } catch (e) {} }
  connectToAddr(host, port) { if (this.stopped) return; if (this.connecting.size >= 8 || this.peers.size >= this.maxPeers) return; const key = `${host}:${port}`; if (this.connecting.has(key)) return; for (const p of this.peers.values()) { if (p.closed) continue; if (p.host === host && (p.port === port || p.listenPort === port)) return; } this.connecting.add(key); const socket = netMod.createConnection({ host, port }); const timer = setTimeout(() => socket.destroy(), 5000); const cleanup = () => { clearTimeout(timer); this.connecting.delete(key); }; socket.once("connect", () => { cleanup(); this.setupSocket(socket, { inbound: false, host, port }); }); socket.once("error", cleanup); socket.once("close", cleanup); }
  tick() { if (this.stopped) return; let outbound = 0; for (const p of this.peers.values()) if (p.outbound && !p.closed) outbound++; if (outbound < this.maxOutbound) { for (const a of this.knownAddrs.values()) { if (outbound >= this.maxOutbound) break; this.connectToAddr(a.host, a.port); } } const now = Date.now(); for (const p of this.peers.values()) { if (p.ready) { if (now - p.lastSeen > 20000) this.send(p, "ping", { nonce: now }); } else if (now - p.lastSeen > 15000) { this.dropPeer(p, "рукопожатие не завершено"); } } if (!this.lowPower || now - this.lastSavePeers > 60000) { this.savePeers(); this.lastSavePeers = now; } if (this.relayUrls.length && !this._relayPollInFlight) { this._relayPollInFlight = true; this.pollRelays().finally(() => { this._relayPollInFlight = false; }); } }
  onData(peer, chunk) { peer.buffer += chunk; if (peer.buffer.length > MAX_MESSAGE_BYTES) return this.dropPeer(peer, "слишком длинное сообщение"); let idx; while ((idx = peer.buffer.indexOf("\n")) >= 0) { const line = peer.buffer.slice(0, idx); peer.buffer = peer.buffer.slice(idx + 1); if (!line.trim()) continue; let msg; try { msg = JSON.parse(line); } catch (e) { return this.dropPeer(peer, "некорректное сообщение"); } if (!msg || typeof msg.type !== "string") continue; if (process.env.VORTEX_DEBUG) this.log(`<- ${peer.id} ${msg.type}`); try { this.onMessage(peer, msg); } catch (e) { this.log("Ошибка обработки сообщения " + msg.type + ": " + e.message); } } }
  onMessage(peer, msg) {
    peer.lastSeen = Date.now(); const d = msg.data || {};
    switch (msg.type) {
      case "version": { if (d.network !== this.net.key) return this.dropPeer(peer, `другая сеть (${d.network})`); if (d.protocol !== this.net.protocolVersion) return this.dropPeer(peer, "несовместимая версия протокола"); if (d.nonce === this.nodeNonce) return this.dropPeer(peer, "подключение к самому себе"); peer.agent = String(d.agent || "?").slice(0, 40); peer.peerHeight = Number.isSafeInteger(d.height) ? d.height : 0; if (Number.isInteger(d.listenPort) && d.listenPort > 0 && d.listenPort < 65536) { peer.listenPort = d.listenPort; this.addKnownAddr(peer.host, d.listenPort); } peer.port = peer.port || peer.listenPort; peer.ready = true; this.send(peer, "verack", {}); this.log(`Пир ${this.peerName(peer)}: ${peer.agent}, высота ${peer.peerHeight}`); const ahead = d.height > this.chain.length - 1 || (d.height === this.chain.length - 1 && typeof d.bestHash === "string" && d.bestHash !== this.tipHash()); if (ahead) setImmediate(() => this.syncFrom(peer).catch((e) => this.log("Синхронизация: " + e.message))); this.send(peer, "getaddr", {}); break; }
      case "verack": peer.ready = true; break;
      case "ping": this.send(peer, "pong", { nonce: d.nonce ?? 0 }); break;
      case "pong": break;
      case "getaddr": { const list = [...this.knownAddrs.values()].slice(0, 32).map((a) => ({ host: a.host, port: a.port })); this.send(peer, "addr", { peers: list }); break; }
      case "addr": { if (Array.isArray(d.peers)) { for (const a of d.peers.slice(0, 64)) { if (a && typeof a.host === "string" && Number.isInteger(a.port)) this.addKnownAddr(a.host, a.port); } } break; }
      case "getheaders": { const from = Number.isSafeInteger(d.fromHeight) ? d.fromHeight : -1; let headers = []; if (from >= 0 && from < this.chain.length - 1) { headers = this.chain.slice(from + 1, from + 1 + this.syncBatch).map((b) => b.header); } if (msg.reqId) this.send(peer, "headers", { headers }, msg.reqId); break; }
      case "headers": this.resolveRequest(peer, msg.reqId, d); break;
      case "getblocks": { const blocks = []; if (Array.isArray(d.hashes)) { for (const h of d.hashes.slice(0, this.syncBatch)) { const height = this.blockIndex.get(h); if (height !== undefined) blocks.push(this.chain[height]); } } if (msg.reqId) this.send(peer, "blocks", { blocks }, msg.reqId); break; }
      case "blocks": this.resolveRequest(peer, msg.reqId, d); break;
      case "block": this.onAnnouncedBlock(peer, d); break;
      case "tx": this.onAnnouncedTx(peer, d); break;
      default: break;
    }
  }
  request(peer, type, data, timeoutMs = REQUEST_TIMEOUT) { return new Promise((resolve, reject) => { if (peer.closed) return reject(new Error("соединение закрыто")); const reqId = crypto.randomBytes(6).toString("hex"); const timer = setTimeout(() => { peer.requests.delete(reqId); reject(new Error(`пир не ответил на ${type}`)); }, timeoutMs); peer.requests.set(reqId, { resolve: (d) => { clearTimeout(timer); resolve(d || {}); }, reject: (e) => { clearTimeout(timer); reject(e); } }); if (!this.send(peer, type, data, reqId)) { clearTimeout(timer); peer.requests.delete(reqId); reject(new Error("не удалось отправить запрос")); } }); }
  resolveRequest(peer, reqId, data) { const r = peer.requests.get(reqId); if (!r) return; peer.requests.delete(reqId); r.resolve(data); }
  onAnnouncedBlock(peer, block) { if (!block || !block.header || !Array.isArray(block.transactions)) return; let hash; try { hash = chainLib.hashHeader(block.header); } catch (e) { return; } if (this.blockIndex.has(hash)) return; if (block.header.prevHash === this.tipHash()) { const r = this.tryConnectBlock(block, { sourcePeer: peer }); if (!r.ok) { this.log(`Отклонён блок #${block.header.height} от ${this.peerName(peer)}: ${r.error}`); return; } this.log(`Блок #${block.header.height} ${hash.slice(0, 16)}… получен от пира (транзакций: ${block.transactions.length - 1})`); } else { setImmediate(() => this.syncFrom(peer).catch((e) => this.log("Синхронизация: " + e.message))); } }
  onAnnouncedTx(peer, tx) { if (!tx || typeof tx !== "object") return; const r = this.addTransaction(tx, { sourcePeer: peer }); if (r.ok) this.log(`Транзакция ${r.txid.slice(0, 16)}… получена от пира ${this.peerName(peer)} (комиссия ${r.fee})`); }
  async findCommonHeight(peer) { let h = Math.max(0, this.chain.length - 1 - 10); for (let i = 0; i < 10000; i++) { const res = await this.request(peer, "getheaders", { fromHeight: h }); const headers = res.headers || []; if (headers.length === 0) { if (h === 0) return 0; h = Math.max(0, h - 100); continue; } if (headers[0].prevHash === this.hashAtOrNull(h)) return h; if (h === 0) return null; h = Math.max(0, h - 100); } return null; }
  async syncFrom(peer) { if (this.syncing) return; this.syncing = true; try { for (let round = 0; round < 10000 && !this.stopped && !peer.closed; round++) { const base = await this.findCommonHeight(peer); if (base === null || peer.closed) return; const res = await this.request(peer, "getheaders", { fromHeight: base }); const headers = res.headers || []; if (!headers.length) return; if (headers[0].height !== base + 1 || headers[0].prevHash !== this.hashAtOrNull(base)) return; const hashes = headers.map((h) => chainLib.hashHeader(h)); const got = await this.request(peer, "getblocks", { hashes }, 60000); const blocks = got.blocks || []; if (blocks.length !== headers.length) return; for (let i = 0; i < blocks.length; i++) { if (!blocks[i] || !blocks[i].header || chainLib.hashHeader(blocks[i].header) !== hashes[i]) return; } const before = this.chain.length; const candidate = this.chain.slice(0, base + 1).concat(blocks); const checked = chainLib.validateChain(this.net, candidate); if (!checked.ok) { this.log(`Пир ${this.peerName(peer)} прислал неверную цепь: ${checked.error}`); return; } if (!(chainLib.chainWork(candidate) > chainLib.chainWork(this.chain))) return; this.replaceChain(candidate, checked, peer); const gained = this.chain.length - before; if (gained > 0 && headers.length < this.syncBatch) { this.log(`Синхронизация с ${this.peerName(peer)} завершена: +${gained} блоков`); } if (headers.length < this.syncBatch) return; } } finally { this.syncing = false; } }
  async pollRelays() { if (!this.relayUrls.length || this.stopped) return; const now = Date.now(); for (const url of [...this.relayUrls]) { const last = this.relayThrottle.get(url) || 0; if (now - last < 8000) continue; this.relayThrottle.set(url, now); try { const r = await this.relayFetch(url + "/relay/status", "GET", null, 12000); if (!r.ok || !r.data) continue; const relayHeight = Number(r.data.height); if (!Number.isSafeInteger(relayHeight)) continue; if (relayHeight <= this.chain.length - 1) { await this.pullRelayMempool(url); continue; } const from = this.chain.length - 1; const br = await this.relayFetch(url + "/relay/blocks?from=" + from, "GET", null, 30000); if (!br.ok || !br.data || !Array.isArray(br.data.blocks)) continue; const blocks = br.data.blocks; if (!blocks.length) continue; let applied = 0; for (const block of blocks) { if (!block || !block.header) break; const hash = chainLib.hashHeader(block.header); if (this.blockIndex.has(hash)) continue; if (block.header.prevHash !== this.tipHash()) break; const rr = this.tryConnectBlock(block, {}); if (!rr.ok) { this.log(`Реле ${url}: блок отклонён (${rr.error})`); break; } applied++; } if (applied > 0) this.log(`Реле ${url}: принято блоков +${applied}, высота ${this.chain.length - 1}`); await this.pullRelayMempool(url); } catch (e) {} } }
  async pullRelayMempool(url) { try { const r = await this.relayFetch(url + "/relay/mempool", "GET", null, 12000); if (!r.ok || !r.data || !Array.isArray(r.data.txs)) return; for (const tx of r.data.txs) { try { this.addTransaction(tx, { broadcast: false }); } catch (e) {} } } catch (e) {} }
  pushBlockToRelays(block) { if (!this.relayUrls.length || !block) return; for (const url of [...this.relayUrls]) { this.relayFetch(url + "/relay/blocks", "POST", { block }, 15000).catch(() => {}); } }
  pushTxToRelays(tx) { if (!this.relayUrls.length || !tx) return; for (const url of [...this.relayUrls]) { this.relayFetch(url + "/relay/tx", "POST", { tx }, 15000).catch(() => {}); } }
  startDiscovery() { if (!this.discovery) return Promise.resolve(); return new Promise((resolve) => { let sock; try { sock = dgram.createSocket({ type: "udp4", reuseAddr: true }); } catch (e) { this.log("Поиск узлов в Wi-Fi недоступен: " + e.message); resolve(); return; } this.discoverySocket = sock; sock.on("error", (e) => { this.log("Поиск узлов в Wi-Fi: " + e.message); try { sock.close(); } catch (e2) {} this.discoverySocket = null; }); sock.on("message", (msg, rinfo) => { let d; try { d = JSON.parse(msg.toString("utf8")); } catch (e) { return; } if (!d || d.coin !== "Vortex" || d.network !== this.net.key) return; if (!Number.isInteger(d.p2pPort) || d.p2pPort <= 0 || d.p2pPort >= 65536) return; if (rinfo.address === "127.0.0.1" && d.p2pPort === this.p2pPort) return; this.addKnownAddr(rinfo.address, d.p2pPort); }); sock.bind(this.discoveryPort, "0.0.0.0", () => { try { sock.setBroadcast(true); } catch (e) {} this.log(`Поиск узлов в Wi-Fi включён: UDP ${this.discoveryPort} (порт P2P ${this.p2pPort})`); this.discoveryTimer = setInterval(() => this.announceDiscovery(), this.lowPower ? 10000 : 5000); this.announceDiscovery(); resolve(); }); }); }
  announceDiscovery() { if (!this.discoverySocket) return; const payload = Buffer.from(JSON.stringify({ coin: "Vortex", network: this.net.key, p2pPort: this.p2pPort, agent: this.net.userAgent })); for (const target of ["255.255.255.255", "127.0.0.1"]) { try { this.discoverySocket.send(payload, 0, payload.length, this.discoveryPort, target); } catch (e) {} } }
  addRelayUrl(url) { const s = String(url || "").trim().replace(/\/+$/, ""); if (!/^https?:\/\//i.test(s)) return; if (this.relayUrls.indexOf(s) < 0) this.relayUrls.push(s); }
  removeRelayUrl(url) { const s = String(url || "").trim().replace(/\/+$/, ""); this.relayUrls = this.relayUrls.filter((u) => u !== s); }
  relayFetch(urlStr, method = "GET", body = null, timeoutMs = 15000) { return new Promise((resolve, reject) => { let u; try { u = new URL(urlStr); } catch (e) { return reject(e); } const mod = u.protocol === "https:" ? require("https") : require("http"); const payload = body ? JSON.stringify(body) : null; const req = mod.request({ protocol: u.protocol, hostname: u.hostname, port: u.port || (u.protocol === "https:" ? 443 : 80), path: u.pathname + (u.search || ""), method, headers: payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}, timeout: timeoutMs }, (res) => { const chunks = []; res.on("data", (c) => chunks.push(c)); res.on("end", () => { const text = Buffer.concat(chunks).toString("utf8"); let data = null; try { data = JSON.parse(text || "{}"); } catch (e) { data = { _raw: text }; } resolve({ status: res.statusCode, ok: res.statusCode >= 200 && res.statusCode < 300, data }); }); }); req.on("timeout", () => req.destroy(new Error("таймаут"))); req.on("error", (e) => reject(e)); if (payload) req.write(payload); req.end(); }); }
  persistSeed(host, port) { try { fs.mkdirSync(this.datadir, { recursive: true }); const file = path.join(this.datadir, "seeds.txt"); let existing = ""; try { existing = fs.readFileSync(file, "utf8"); } catch (e) {} const line = `${host}:${port}`; if (!existing.split(/\r?\n/).includes(line)) { fs.appendFileSync(file, (existing && !existing.endsWith("\n") ? "\n" : "") + line + "\n"); } } catch (e) {} }
  startHttp() { return new Promise((resolve) => { this.httpServer = http.createServer((req, res) => { try { this.handleHttp(req, res); } catch (e) { sendJson(res, 500, { ok: false, error: e.message }); } }); this.httpServer.on("error", (e) => { this.log("HTTP-сервер: " + e.message); resolve(); }); this.httpServer.listen(this.httpPort, this.httpBind, () => { this.log(`HTTP/RPC: http://${this.httpBind}:${this.httpPort} (обозреватель: /, RPC: POST /rpc)`); resolve(); }); }); }
  allowRequest(ip) { const now = Date.now(); const WINDOW_MS = 10000; const LIMIT = 400; if (!this.rate) this.rate = new Map(); const e = this.rate.get(ip); if (!e || now - e.start > WINDOW_MS) { this.rate.set(ip, { start: now, count: 1 }); if (this.rate.size > 5000) { for (const [k, v] of this.rate) if (now - v.start > WINDOW_MS) this.rate.delete(k); } return true; } e.count++; return e.count <= LIMIT; }
  handleHttp(req, res) {
    const url = new URL(req.url, "http://localhost"); const pathname = url.pathname; const ip = String(req.socket.remoteAddress || "").replace(/^::ffff:/, "");
    res.setHeader("Access-Control-Allow-Origin", "*"); res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS"); res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    if (req.method === "OPTIONS") { res.writeHead(204); return res.end(); }
    if (!this.allowRequest(ip)) return sendJson(res, 429, { ok: false, error: "слишком много запросов, попробуйте позже" });
    if (req.method === "POST" && pathname === "/rpc") {
      const chunks = []; let size = 0; req.on("data", (c) => { size += c.length; if (size > MAX_MESSAGE_BYTES) { req.destroy(); return; } chunks.push(c); }); req.on("error", () => {}); req.on("end", () => { try { let body; try { body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); } catch (e) { return sendJson(res, 400, { ok: false, error: "некорректный JSON" }); } const method = body && body.method; const params = body && Array.isArray(body.params) ? body.params : []; const localOnly = method === "walletinfo" || method === "createwallet" || method === "sendfromwallet"; const loopback = ip === "127.0.0.1" || ip === "::1" || ip === ""; try { if (localOnly && !loopback) throw new Error("этот метод доступен только с самого узла (127.0.0.1)"); const result = this.handleRpc(String(method), params); sendJson(res, 200, { ok: true, result }); } catch (e) { sendJson(res, 200, { ok: false, error: e.message || String(e) }); } } catch (e) { try { sendJson(res, 500, { ok: false, error: e.message || String(e) }); } catch (e2) {} } }); return;
    }
    if (req.method !== "GET") { res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" }); return res.end("Method not allowed"); }
    if (pathname === "/" || pathname === "/index.html") { try { const html = fs.readFileSync(path.join(__dirname, "..", "public", "index.html")); res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" }); return res.end(html); } catch (e) { res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" }); return res.end("Не найден файл обозревателя: " + e.message); } }
    if (pathname === "/api/status") return sendJson(res, 200, this.getInfo());
    if (pathname === "/api/blocks") { let limit = Number(url.searchParams.get("limit") || 12); if (!Number.isFinite(limit)) limit = 12; limit = Math.max(1, Math.min(50, Math.floor(limit))); const from = Math.max(0, this.chain.length - limit); const blocks = []; for (let h = this.chain.length - 1; h >= from; h--) blocks.push(this.summarizeBlock(this.chain[h])); return sendJson(res, 200, { height: this.chain.length - 1, blocks }); }
    if (pathname === "/api/miners") return sendJson(res, 200, this.getMiners());
    if (pathname === "/api/mempool") { const txs = [...this.mempool.entries()].sort((a, b) => b[1].fee - a[1].fee).map(([id, e]) => { const inSum = e.tx.outputs.reduce((s, o) => s + o.value, 0) + e.fee; return { txid: id, fee: e.fee, value: inSum - e.fee, inputCount: e.tx.inputs.length, outputs: e.tx.outputs, receivedAt: e.receivedAt }; }); return sendJson(res, 200, { size: txs.length, txs }); }
    if (pathname === "/mine" || pathname === "/mine.html") { try { const html = fs.readFileSync(path.join(__dirname, "..", "public", "mine.html")); res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" }); return res.end(html); } catch (e) { res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" }); return res.end("Не найден файл майнера: " + e.message); } }
    if (pathname === "/relay/status") { const info = this.getInfo(); return sendJson(res, 200, { ok: true, network: info.network, height: info.height, bestHash: info.bestHash, chainWork: info.chainWork, peers: info.peers, rulesForkHeight: info.rulesForkHeight, maxSupply: info.maxSupply, rewardNext: info.rewardNext }); }
    if (pathname === "/relay/blocks" && req.method === "GET") { let from = Number(url.searchParams.get("from")); if (!Number.isFinite(from)) from = -1; from = Math.max(-1, Math.floor(from)); const batch = Math.min(this.syncBatch || 400, 500); const out = []; if (from + 1 < this.chain.length) { for (let h = from + 1; h < this.chain.length && out.length < batch; h++) out.push(this.chain[h]); } return sendJson(res, 200, { ok: true, height: this.chain.length - 1, blocks: out }); }
    if (pathname === "/relay/blocks" && req.method === "POST") { const chunks = []; let size = 0; req.on("data", (c) => { size += c.length; if (size > MAX_MESSAGE_BYTES) { req.destroy(); return; } chunks.push(c); }); req.on("end", () => { try { const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); const block = body && body.block; if (!block || !block.header) return sendJson(res, 400, { ok: false, error: "нет блока" }); const hash = chainLib.hashHeader(block.header); if (this.blockIndex.has(hash)) return sendJson(res, 200, { ok: true, hash, height: block.header.height, duplicate: true }); if (block.header.prevHash === this.tipHash()) { const r = this.tryConnectBlock(block, {}); if (!r.ok) return sendJson(res, 400, { ok: false, error: r.error }); this.log(`Блок #${r.height} ${hash.slice(0, 16)}… получен через реле`); return sendJson(res, 200, { ok: true, hash: r.hash, height: r.height }); } return sendJson(res, 409, { ok: false, error: "блок на устаревшей вершине" }); } catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); } }); return; }
    if (pathname === "/relay/tx" && req.method === "POST") { const chunks = []; let size = 0; req.on("data", (c) => { size += c.length; if (size > MAX_MESSAGE_BYTES) { req.destroy(); return; } chunks.push(c); }); req.on("end", () => { try { const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); const tx = body && body.tx; if (!tx) return sendJson(res, 400, { ok: false, error: "нет транзакции" }); const r = this.addTransaction(tx, { broadcast: false }); if (!r.ok) return sendJson(res, 400, { ok: false, error: r.error }); return sendJson(res, 200, { ok: true, txid: r.txid }); } catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); } }); return; }
    if (pathname === "/relay/mempool") { const txs = [...this.mempool.values()].map((e) => e.tx); return sendJson(res, 200, { ok: true, txs }); }
    if (pathname === "/relay/peers") { if (req.method === "POST") { const chunks = []; req.on("data", (c) => chunks.push(c)); req.on("end", () => { try { const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); const input = Array.isArray(body && body.peers) ? body.peers : (body && body.url ? [body.url] : []); let added = 0; for (const u of input) { if (typeof u === "string") { this.addRelayUrl(u); added++; } } return sendJson(res, 200, { ok: true, added, total: this.relayUrls.length }); } catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); } }); return; } return sendJson(res, 200, { ok: true, peers: this.relayUrls }); }
    if (pathname === "/api/health") return sendJson(res, 200, { ok: true });
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }); res.end("Not found");
  }
  handleRpc(method, params) {
    switch (method) {
      case "getinfo": return this.getInfo();
      case "getblockcount": return this.chain.length - 1;
      case "getbestblockhash": return this.tipHash();
      case "getblockhash": { const h = params[0]; if (!Number.isInteger(h) || h < 0 || h >= this.chain.length) throw new Error("нет блока на такой высоте"); return chainLib.hashHeader(this.chain[h].header); }
      case "getblock": { let height = this.blockIndex.get(params[0]); if (height === undefined && Number.isInteger(params[0])) height = params[0]; if (height === undefined || height < 0 || height >= this.chain.length) throw new Error("блок не найден"); return this.chain[height]; }
      case "getblocktemplate": return this.getBlockTemplate();
      case "submitblock": { const r = this.submitBlock(params[0]); if (!r.ok) throw new Error(r.error); return { hash: r.hash, height: r.height }; }
      case "sendrawtransaction": { const r = this.addTransaction(params[0], {}); if (!r.ok) throw new Error(r.error); return r.txid; }
      case "listunspent": return this.listUnspent(params[0]);
      case "walletinfo": return this.walletInfo();
      case "createwallet": return this.createWallet(params[0]);
      case "sendfromwallet": return this.sendFromWallet(params[0], params[1], params[2]);
      case "getrawtransaction": { const r = this.findTransaction(String(params[0])); if (!r) throw new Error("транзакция не найдена"); return { txid: params[0], ...r }; }
      case "getrelays": return { relays: this.relayUrls };
      case "addrelay": { const raw = String(params[0] || "").trim(); if (!raw) throw new Error("укажите адрес реле (http://...)"); this.addRelayUrl(raw); return { ok: true, relays: this.relayUrls }; }
      case "getpeers": { const connected = [...this.peers.values()].filter((p) => p.ready && !p.closed).map((p) => `${p.host}:${p.listenPort || p.port || "?"}`); const known = [...this.knownAddrs.values()].map((a) => `${a.host}:${a.port}`); return { connected, known, discovery: this.discovery, discoveryPort: this.discoveryPort }; }
      case "addpeer": { const raw = String(params[0] || "").trim(); if (!raw) throw new Error("укажите адрес узла host:port"); const hp = raw.includes(":") ? parseHostPort(raw, this.net.p2pPort) : { host: raw, port: params[1] !== undefined ? Number(params[1]) : this.net.p2pPort }; if (!hp) throw new Error("неверный адрес узла"); const host = hp.host, port = hp.port; if (!Number.isInteger(port) || port <= 0 || port >= 65536) throw new Error("неверный порт"); this.addKnownAddr(host, port); this.persistSeed(host, port); this.connectToAddr(host, port); return { ok: true, host, port }; }
      case "addseeds": { const input = Array.isArray(params[0]) ? params[0] : [params[0]]; let added = 0; for (const raw of input) { if (typeof raw !== "string") continue; for (const part of raw.split(/[\s,;]+/)) { const s = part.trim(); if (!s) continue; const hp = parseHostPort(s, this.net.p2pPort); if (!hp) continue; this.addKnownAddr(hp.host, hp.port); this.persistSeed(hp.host, hp.port); added++; } } return { ok: true, added, total: this.knownAddrs.size }; }
      default: throw new Error("неизвестный метод RPC: " + method);
    }
  }
}

module.exports = { VortexNode, parseHostPort };
