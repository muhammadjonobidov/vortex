"use strict";

/*
 * Параметры сети Vortex (VRTX).
 * Все суммы внутри хранятся в «вортах» — мельчайших единицах: 1 VRTX = 100 000 000 вортов.
 * 27 000 000 VRTX * 100 000 000 = 2.7e15 вортов — это меньше 2^53, поэтому хватает обычных чисел JS.
 */

const path = require("path");
const os = require("os");

const ZEROS32 = "0".repeat(64);
const F = "f";

const BASE = {
  protocolVersion: 3,
  unitsPerCoin: 100000000, // 1 VRTX = 100 000 000 вортов
  maxSupplyCoins: 27000000, // общий жёсткий лимит выпуска: 27 000 000 VRTX
  // Старые правила (действуют до rulesForkHeight): награда 100 × 0,9999^(h−1).
  initialRewardCoins: 100, // награда первого блока — 100 VRTX (старые правила)
  rewardStepPercent: 0.01, // старые правила: каждый следующий блок награда меньше на 0,01%
  // Новые правила (с высоты rulesForkHeight): 6,25 VRTX и деление пополам каждые 2 160 000 блоков.
  newInitialRewardCoins: 6.25, // 625 000 000 вортов в первой эпохе новых правил
  halvingInterval: 2160000, // каждые 2 160 000 блоков награда делится пополам
  targetBlockTime: 600, // цель: один блок в среднем за 10 минут
  retargetInterval: 2016, // пересчёт сложности каждые 2 016 блоков (как в Биткоине)
  difficultyStepPPM: 1, // старые правила: сложность росла на 0,0001% за блок
  coinbaseMaturityBlocks: 1, // награда за блок созревает через 1 подтверждение (следующий блок)
  txAnchorBlocks: 120, // перевод (якорь) действителен 120 блоков с момента подписи
  minTxFee: 10000, // минимальная комиссия перевода: 0,0001 VRTX (защита от спама)
  genesisTimestamp: 1767225600, // 2026-01-01 00:00:00 UTC
  maxFutureDrift: 7200, // блок не может быть из будущего дальше чем на 2 часа
  medianTimeSpan: 11, // медиана времени по 11 прошлым блокам
  userAgent: "vortex/1.2.0",
  seeds: [],
  // Общий узел (реле) в интернете: HTTP/HTTPS-адрес. Пустая строка — отключить.
  relayUrl: "",
  rulesForkHeight: null, // null — сеть живёт по старым правилам
};

const NETWORKS = {
  main: {
    ...BASE,
    key: "main",
    title: "Vortex Mainnet",
    initialTarget: "00000" + F.repeat(59), // старые правила: 20 нулевых бит в начале хеша
    maxTarget: "0000" + F.repeat(60), // 16 нулевых бит — самая лёгкая сложность в mainnet
    rulesForkHeight: 1000, // первые новые правила: 6,25 VRTX, включаются на блоке #1000
    // Вторая развилка экономики: 72 VRTX и деление пополам каждые 187 500 блоков (около 7 лет).
    economyForkHeight: 1008, // новые числа эмиссии включаются на блоке #1008
    economyInitialRewardCoins: 72, // 7 200 000 000 вортов в первой эпохе новой экономики
    economyHalvingInterval: 187500, // каждые 187 500 блоков награда делится пополам
    // Начальная сложность новых правил: 91 000 хеш/с × 600 с ≈ 54 600 000 хешей на блок.
    // target = floor(2^256 / 54 600 000) ≈ 25,7 нулевых бит (около 26).
    newInitialTarget: "0000004ea9935a8a722d13409d4e3c1bdf3bb303b00692a353fcb9724c2fd224",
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

