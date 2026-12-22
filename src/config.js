"use strict";

/*
 * Параметры сети Vortex (VRTX).
 * Все суммы внутри хранятся в «вортах» — мельчайших единицах: 1 VRTX = 100 000 000 вортов.
 * 1 000 000 VRTX * 100 000 000 = 1e14 вортов — это меньше 2^53, поэтому хватает обычных чисел JS.
 */

const path = require("path");
const os = require("os");

const ZEROS32 = "0".repeat(64);
const F = "f";

const BASE = {
  protocolVersion: 3,
  unitsPerCoin: 100000000, // 1 VRTX = 100 000 000 вортов
  maxSupplyCoins: 1000000, // предел выпуска: формула награды сходится к 1 000 000 VRTX
  initialRewardCoins: 100, // награда первого блока — 100 VRTX
  rewardStepPercent: 0.01, // каждый следующий блок награда меньше на 0,01%: 100 × 0,9999^(высота−1)
  targetBlockTime: 60, // ориентир для таблиц: 1 блок в среду ~60 секунд, если сеть быстрая
  retargetInterval: 120, // только для справки: сложность меняется каждый блок
  difficultyStepPPM: 1, // сложность растёт на 0,0001% (1 миллионная) за каждый блок, только вверх
  txAnchorBlocks: 120, // перевод (якорь) действителен 120 блоков с момента подписи
  minTxFee: 10000, // минимальная комиссия перевода: 0,0001 VRTX (защита от спама)
  genesisTimestamp: 1767225600, // 2026-01-01 00:00:00 UTC
  maxFutureDrift: 7200, // блок не может быть из будущего дальше чем на 2 часа
  medianTimeSpan: 11, // медиана времени по 11 прошлым блокам
  userAgent: "vortex/1.2.0",
  seeds: [],
  // Общий узел (реле) в интернете: HTTP/HTTPS-адрес. Пустая строка — отключить.
  relayUrl: "",
};

const NETWORKS = {
  main: {
    ...BASE,
    key: "main",
    title: "Vortex Mainnet",
    initialTarget: "00000" + F.repeat(59), // 20 нулевых бит в начале хеша
    maxTarget: "0000" + F.repeat(60), // 16 нулевых бит — самая лёгкая сложность в mainnet
    p2pPort: 19555,
    rpcPort: 19556,
    addressPrefix: 0x46, // адреса начинаются с «V»
    seeds: [], // публичные адреса узлов: "host:port". Добавьте сюда свой сервер, когда он появится.
    // Общий узел (реле) в интернете (blitz.cloud). Это наш публичный узел.
    relayUrl: "https://vortexvrtx.prod.page",
  },
  test: {
    ...BASE,
    key: "test",
    title: "Vortex Testnet",
    initialTarget: "00" + F.repeat(62), // 8 нулевых бит в начале хеша
    maxTarget: "0" + F.repeat(63), // 4 нулевых бита
    p2pPort: 29555,
    rpcPort: 29556,
    addressPrefix: 0x41, // адреса начинаются с «T»
    seeds: [],
  },
  regtest: {
    ...BASE,
    key: "regtest",
    title: "Vortex Regtest",
    initialTarget: "7" + F.repeat(63), // 1 нулевой бит — локальная сеть для разработки
    maxTarget: "7" + F.repeat(63),
    retargetInterval: 100000000, // сложность не пересчитывается
    p2pPort: 39555,
    rpcPort: 39556,
    addressPrefix: 0x84, // адреса начинаются с «v»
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
