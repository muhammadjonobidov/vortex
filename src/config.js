"use strict";

/*
 * Параметры сети Vortex (VRTX).
 */

const path = require("path");
const os = require("os");

const ZEROS32 = "0".repeat(64);
const F = "f";

const BASE = {
  protocolVersion: 3,
  unitsPerCoin: 100000000,
  maxSupplyCoins: 1000000,
  initialRewardCoins: 100,
  rewardStepPercent: 0.01,
  targetBlockTime: 60,
  retargetInterval: 120,
  difficultyStepPPM: 1,
  txAnchorBlocks: 120,
  minTxFee: 10000,
  genesisTimestamp: 1767225600,
  maxFutureDrift: 7200,
  medianTimeSpan: 11,
  userAgent: "vortex/1.2.0",
  seeds: [],
  relayUrl: "",
};

const NETWORKS = {
  main: {
    ...BASE,
    key: "main",
    title: "Vortex Mainnet",
    initialTarget: "00000" + F.repeat(59),
    maxTarget: "0000" + F.repeat(60),
    p2pPort: 19555,
    rpcPort: 19556,
    addressPrefix: 0x46,
    seeds: [],
    relayUrl: "https://vortex-relay.onrender.com",
  },
  test: {
    ...BASE,
    key: "test",
    title: "Vortex Testnet",
    initialTarget: "00" + F.repeat(62),
    maxTarget: "0" + F.repeat(63),
    p2pPort: 29555,
    rpcPort: 29556,
    addressPrefix: 0x41,
    seeds: [],
  },
  regtest: {
    ...BASE,
    key: "regtest",
    title: "Vortex Regtest",
    initialTarget: "7" + F.repeat(63),
    maxTarget: "7" + F.repeat(63),
    retargetInterval: 100000000,
    p2pPort: 39555,
    rpcPort: 39556,
    addressPrefix: 0x84,
    seeds: [],
  },
};

function getNetwork(name) {
  const key = String(name || "main").toLowerCase();
  const net = NETWORKS[key];
  if (!net) throw new Error(`Неизвестная сеть: ${name}. Доступны: main, test, regtest.`);
  return net;
}

function defaultDataDir(net) {
  return process.env.VORTEX_DATADIR || path.join(os.homedir(), ".vortex", net.key);
}

function defaultWalletPath(net) {
  return process.env.VORTEX_WALLET || path.join(os.homedir(), ".vortex", `wallet-${net.key}.json`);
}

module.exports = { NETWORKS, getNetwork, defaultDataDir, defaultWalletPath, ZEROS32 };