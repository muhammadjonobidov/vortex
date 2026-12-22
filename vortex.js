"use strict";

const path = require("path");
const fs = require("fs");
const http = require("http");
const https = require("https");
const { getNetwork, defaultDataDir, defaultWalletPath, NETWORKS } = require("./src/config");
const { sha256hex, isAddress } = require("./src/crypto");
const chainLib = require("./src/chain");
const txLib = require("./src/tx");
const { Wallet, parseCoins, formatCoins, MIN_PASSWORD_LEN } = require("./src/wallet");

const VERSION = "1.4.0";
const DEFAULT_FEE = 10000;

function parseArgs(argv) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") { pos.push(...argv.slice(i + 1)); break; }
    if (a.startsWith("--")) {
      let name = a.slice(2); let val = null;
      const eq = name.indexOf("=");
      if (eq >= 0) { val = name.slice(eq + 1); name = name.slice(0, eq); }
      if (new Set(["quiet","help","version","low-power","no-discovery"]).has(name)) { flags[name] = true; continue; }
      if (val === null) { if (i + 1 >= argv.length) throw new Error("параметр --" + name + " требует значения"); val = argv[++i]; }
      if (name === "seed") flags.seed = (flags.seed ? flags.seed + "," : "") + val; else flags[name] = val;
    } else pos.push(a);
  }
  return { pos, flags };
}

function makeCtx(flags) {
  const net = getNetwork(flags.network || "main");
  const datadir = flags.datadir ? path.resolve(flags.datadir) : defaultDataDir(net);
  const walletPath = flags.wallet ? path.resolve(flags.wallet) : defaultWalletPath(net);
  const rpcPort = flags["rpc-port"] || process.env.PORT || net.rpcPort;
  const rpcUrl = flags["rpc-url"] || `http://127.0.0.1:${rpcPort}`;
  return { net, datadir, walletPath, rpcUrl, flags };
}

function rpcCall(rpcUrl, method, params = [], timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(rpcUrl); } catch (e) { return reject(new Error("неверный адрес RPC: " + rpcUrl)); }
    if (u.protocol !== "http:" && u.protocol !== "https:") return reject(new Error("RPC поддерживает только http:// и https://"));
    const isHttps = u.protocol === "https:";
    const rpcPath = (u.pathname && u.pathname !== "/" ? u.pathname : "/rpc") + (u.search || "");
    const payload = JSON.stringify({ method, params });
    const req = (isHttps ? https : http).request({ hostname: u.hostname, port: u.port || (isHttps ? 443 : 80), path: rpcPath, method: "POST", headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) }, timeout: timeoutMs }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        let data;
        try { data = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch (e) { return reject(new Error("RPC вернул не JSON (HTTP " + res.statusCode + ")")); }
        if (data && data.ok) resolve(data.result); else reject(new Error((data && data.error) || "ошибка RPC"));
      });
    });
    req.on("timeout", () => req.destroy(new Error(`RPC не ответил за ${Math.round(timeoutMs / 1000)} с`)));
    req.on("error", (e) => reject(new Error(`RPC недоступен (${rpcUrl}): ${e.message}. Узел запущен?`)));
    req.end(payload);
  });
}

function loadWallet(ctx, { required = true } = {}) {
  const w = new Wallet(ctx.net, ctx.walletPath);
  if (w.exists()) w.load();
  if (required && !w.data.keys.length) throw new Error(`Кошелёк не найден (${ctx.walletPath}). Создайте его: node vortex/vortex.js wallet create --network ${ctx.net.key}`);
  return w;
}

function askHidden(promptText) {
  return new Promise((resolve) => {
    if (!process.stdin.isTTY) return resolve(null);
    const rl = require("readline").createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    let shown = false;
    rl._writeToOutput = function (str) { if (!shown) { shown = true; rl.output.write(promptText); } };
    rl.question("", (answer) => { rl.close(); process.stdout.write("\n"); resolve(answer); });
  });
}

async function getPassword(flags, { prompt = "Пароль кошелька: ", confirm = false, newPassword = false } = {}) {
  let pw = newPassword ? flags["new-password"] : undefined;
  if (pw === undefined) pw = flags.password;
  if (pw === undefined) pw = process.env.VORTEX_PASSWORD;
  if (pw !== undefined) return String(pw);
  if (!process.stdin.isTTY) throw new Error("нужен пароль кошелька: задайте переменную окружения VORTEX_PASSWORD или параметр --password");
  pw = await askHidden(prompt);
  if (pw === null) throw new Error("пароль не введён");
  if (confirm) { const again = await askHidden("Повторите пароль: "); if (again !== pw) throw new Error("пароли не совпадают"); }
  return pw;
}

async function unlockWallet(w, flags, opts = {}) {
  if (!w.isLocked()) return w;
  const pw = await getPassword(flags, opts);
  w.unlock(pw);
  return w;
}

async function cmdNode(ctx, flags) {
  const { VortexNode } = require("./src/node");
  const node = new VortexNode(ctx.net, { datadir: ctx.datadir, p2pPort: flags.port !== undefined ? Number(flags.port) : ctx.net.p2pPort, rpcPort: flags["rpc-port"] !== undefined ? Number(flags["rpc-port"]) : (process.env.PORT ? Number(process.env.PORT) : ctx.net.rpcPort), seeds: flags.seed ? String(flags.seed).split(",").map((s) => s.trim()).filter(Boolean) : [], quiet: !!flags.quiet, lowPower: !!flags["low-power"], maxPeers: flags["max-peers"] !== undefined ? Number(flags["max-peers"]) : undefined, discovery: !flags["no-discovery"], discoveryPort: flags["discovery-port"] !== undefined ? Number(flags["discovery-port"]) : undefined, relayUrl: flags["relay-url"], publicUrl: flags["public-url"], httpBind: flags["rpc-bind"] || (process.env.PORT ? "0.0.0.0" : "127.0.0.1") });
  if (!Number.isInteger(node.p2pPort) || node.p2pPort < 1 || node.p2pPort > 65535) throw new Error("неверный --port");
  if (!Number.isInteger(node.httpPort) || node.httpPort < 1 || node.httpPort > 65535) throw new Error("неверный --rpc-port");
  if (flags["max-peers"] !== undefined && (!Number.isInteger(node.maxPeers) || node.maxPeers < 1)) throw new Error("неверный --max-peers");
  const shutdown = () => { node.stop().finally(() => process.exit(0)); };
  process.on("SIGINT", shutdown); process.on("SIGTERM", shutdown);
  process.on("uncaughtException", (e) => { node.log("Неожиданная ошибка (узел продолжает работу): " + (e && e.stack ? e.stack.split("\n").slice(0, 3).join(" | ") : e)); });
  process.on("unhandledRejection", (e) => { node.log("Необработанная ошибка (узел продолжает работу): " + (e && e.message ? e.message : e)); });
  await node.init();
}

async function cmdWallet(ctx, sub, rest, flags) {
  const w = loadWallet(ctx, { required: false });
  if (!sub) { console.log("Команды кошелька:"); console.log("  wallet create            — создать новый адрес"); console.log("  wallet list              — показать адреса"); console.log("  wallet default <адрес>   — выбрать адрес по умолчанию"); console.log("  wallet address           — показать адрес по умолчанию"); console.log("  wallet encrypt           — защитить файл кошелька паролем"); console.log("  wallet decrypt           — снять пароль с файла кошелька"); console.log("  wallet passwd            — сменить пароль"); console.log(`Файл кошелька: ${ctx.walletPath}${w.isEncrypted() ? " (зашифрован паролем)" : " (без пароля)"}`); return; }
  if (sub === "create" || sub === "new") { const had = w.data.keys.length > 0; if (w.isEncrypted()) await unlockWallet(w, flags, { prompt: "Пароль кошелька: " }); const key = w.createKey(); w.save(); console.log(had ? "Создан новый адрес в кошельке." : "Кошелёк создан."); console.log(`Адрес:     ${key.address}`); console.log(`Ключ:      ${key.pubKey.slice(0, 16)}… (secp256k1, сжатый открытый ключ)`); console.log(`Файл:      ${ctx.walletPath}${w.isEncrypted() ? " (зашифрован паролем)" : ""}`); if (w.isEncrypted()) console.log("Закрытый ключ хранится в файле в зашифрованном виде. Без пароля подписать перевод нельзя."); else { console.log("Закрытый ключ хранится только в этом файле. Сделайте резервную копию и никому его не показывайте."); console.log("Совет: защитите файл паролем: node vortex/vortex.js wallet encrypt --network " + ctx.net.key); } return; }
  if (sub === "encrypt") { if (!w.data.keys.length) throw new Error("в кошельке нет адресов. Создайте: node vortex/vortex.js wallet create --network " + ctx.net.key); if (w.isEncrypted()) throw new Error("кошелёк уже зашифрован (сменить пароль: wallet passwd)"); const pw = await getPassword(flags, { prompt: `Новый пароль (не короче ${MIN_PASSWORD_LEN} символов): `, confirm: true, newPassword: true }); w.encrypt(pw); console.log("Кошелёк зашифрован паролем (scrypt + AES-256-GCM)."); console.log(`Файл: ${ctx.walletPath}`); console.log("Теперь для перевода (send) нужен пароль. Не потеряйте его: восстановить пароль нельзя."); return; }
  if (sub === "decrypt") { if (!w.isEncrypted()) throw new Error("кошелёк не зашифрован"); const pw = await getPassword(flags, { prompt: "Пароль кошелька: " }); w.decrypt(pw); console.log("Пароль снят. Закрытые ключи снова хранятся в файле без шифрования."); return; }
  if (sub === "passwd" || sub === "password") { if (!w.isEncrypted()) throw new Error("кошелёк не зашифрован (сначала: wallet encrypt)"); const oldPw = await getPassword(flags, { prompt: "Текущий пароль: " }); w.unlock(oldPw); const newPw = await getPassword(flags, { prompt: `Новый пароль (не короче ${MIN_PASSWORD_LEN} символов): `, confirm: true, newPassword: true }); w.changePassword(oldPw, newPw); console.log("Пароль изменён."); return; }
  if (sub === "list") { if (!w.data.keys.length) { console.log("В кошельке пока нет адресов. Создайте: node vortex/vortex.js wallet create --network " + ctx.net.key); return; } for (const k of w.data.keys) console.log(`${k.address === w.data.default ? "*" : " "} ${k.address}  (создан ${String(k.createdAt).slice(0, 10)})`); return; }
  if (sub === "default") { const key = w.keyByAddress(rest[0]); if (!key) throw new Error("такого адреса нет в кошельке: " + (rest[0] || "")); w.data.default = key.address; w.save(); console.log("Адрес по умолчанию: " + key.address); return; }
  if (sub === "address") { const key = w.defaultKey(); if (!key) throw new Error("в кошельке нет адресов. Создайте: node vortex/vortex.js wallet create --network " + ctx.net.key); console.log(key.address); return; }
  throw new Error("неизвестная подкоманда wallet: " + sub);
}

async function cmdAddress(ctx) { const w = loadWallet(ctx); console.log(w.defaultKey().address); }
async function cmdBalance(ctx) { const w = loadWallet(ctx); const unspent = await rpcCall(ctx.rpcUrl, "listunspent", [w.addresses()]); const byAddr = new Map(); let total = 0; for (const u of unspent) { byAddr.set(u.address, (byAddr.get(u.address) || 0) + u.value); total += u.value; } console.log(`Кошелёк: ${ctx.walletPath}`); for (const key of w.data.keys) { const bal = byAddr.get(key.address) || 0; console.log(`  ${key.address}${key.address === w.data.default ? " *" : "  "}  ${formatCoins(ctx.net, bal)} VRTX`); } console.log(`Итого: ${formatCoins(ctx.net, total)} VRTX (непотраченных выходов: ${unspent.length})`); }
async function cmdSend(ctx, args, flags) {
  const [to, amountText] = args; if (!to || amountText === undefined) throw new Error("использование: send <адрес> <сумма> [--fee 0,0001]");
  if (!isAddress(to, ctx.net.addressPrefix)) throw new Error(`неверный адрес получателя для сети «${ctx.net.key}» (адрес Vortex начинается с «${ctx.net.key === "main" ? "V" : ctx.net.key === "test" ? "T" : "v"}»)`);
  const amount = parseCoins(ctx.net, amountText); if (amount === null || amount <= 0) throw new Error("неверная сумма: нужно число больше нуля, до 8 знаков после запятой");
  const fee = flags.fee !== undefined ? parseCoins(ctx.net, flags.fee) : DEFAULT_FEE; if (fee === null || fee < 0) throw new Error("неверная комиссия"); if (fee < ctx.net.minTxFee) throw new Error(`комиссия меньше минимальной: нужно не меньше ${formatCoins(ctx.net, ctx.net.minTxFee)} VRTX (защита от спама)`);
  const w = loadWallet(ctx); if (w.isLocked()) await unlockWallet(w, flags, { prompt: "Пароль кошелька (для подписи перевода): " }); const sender = w.defaultKey().address; const unspent = await rpcCall(ctx.rpcUrl, "listunspent", [w.addresses()]); const anchor = await rpcCall(ctx.rpcUrl, "getblockcount"); const built = w.buildSignedTx({ to, amount, fee, utxos: unspent, changeAddress: sender, anchor }); if (!built.ok) throw new Error(built.error);
  const txid = await rpcCall(ctx.rpcUrl, "sendrawtransaction", [built.tx]);
  console.log("Транзакция подписана и отправлена в сеть."); console.log(`  txid:      ${txid}`); console.log(`  откуда:    ${sender}`); console.log(`  кому:      ${to}`); console.log(`  сумма:     ${formatCoins(ctx.net, amount)} VRTX`); console.log(`  комиссия:  ${formatCoins(ctx.net, fee)} VRTX`); console.log(`  сдача:     ${formatCoins(ctx.net, built.change)} VRTX`); console.log(`  входов:    ${built.inputs}`); console.log("Транзакция попадёт в следующий блок, который найдёт майнер сети.");
}

async function cmdMine(ctx, flags) {
  let address = flags.address; if (!address) { const w = loadWallet(ctx, { required: false }); const key = w.defaultKey(); if (!key) throw new Error("укажите --address V… или создайте кошелёк: node vortex/vortex.js wallet create --network " + ctx.net.key); address = key.address; }
  if (!isAddress(address, ctx.net.addressPrefix)) throw new Error("неверный адрес майнера для сети «" + ctx.net.key + "»");
  let limit = Infinity; if (flags.blocks !== undefined) { limit = Number(flags.blocks); if (!Number.isInteger(limit) || limit <= 0) throw new Error("--blocks должно быть целым числом больше нуля"); }
  console.log(`Майнер Vortex -> ${address}`); console.log(`Узел: ${ctx.rpcUrl} · сеть: ${ctx.net.key}`);
  let mined = 0;
  while (mined < limit) {
    let tpl; try { tpl = await rpcCall(ctx.rpcUrl, "getblocktemplate"); } catch (e) { console.error("Не удалось получить шаблон блока: " + e.message); process.exitCode = 1; return; }
    const coinbase = txLib.coinbaseTx(tpl.height, address, tpl.coinbaseValue);
    const txs = [coinbase, ...tpl.transactions]; const txids = txs.map((tx) => txLib.txId(tx));
    const header = { version: chainLib.BLOCK_VERSION, height: tpl.height, prevHash: tpl.prevHash, merkleRoot: chainLib.merkleRoot(txids), timestamp: tpl.timestamp, target: tpl.target, nonce: 0 };
    const prefix = chainLib.powPrefix(header); const target = chainLib.targetBig(tpl.target); const started = Date.now(); let lastReport = started; let nonce = 0;
    for (;;) { const hash = sha256hex(prefix + nonce + "}"); if (chainLib.targetBig(hash) < target) break; nonce++; if ((nonce & 0x3ffff) === 0) { const now = Date.now(); if (now - lastReport >= 5000) { const rate = Math.floor(nonce / Math.max(0.001, (now - started) / 1000)); console.log(`  … блок #${tpl.height}: ${nonce.toLocaleString("ru-RU")} хешей, ${rate.toLocaleString("ru-RU")} хеш/с`); lastReport = now; } } }
    header.nonce = nonce; const block = { header, transactions: txs };
    try { await rpcCall(ctx.rpcUrl, "submitblock", [block]); } catch (e) { console.log(`Блок #${tpl.height} не принят: ${e.message}. Беру новый шаблон…`); continue; }
    mined++; const secs = ((Date.now() - started) / 1000).toFixed(2);
    console.log(`Блок #${tpl.height} найден за ${secs} с (nonce ${nonce.toLocaleString("ru-RU")}).`);
    console.log(`  хеш:     ${chainLib.hashHeader(header)}`);
    console.log(`  награда: ${formatCoins(ctx.net, tpl.coinbaseValue)} VRTX (выпуск ${formatCoins(ctx.net, tpl.subsidy)} + комиссии ${formatCoins(ctx.net, tpl.fees)}), транзакций: ${tpl.transactions.length}`);
  }
}

async function cmdStatus(ctx) { const info = await rpcCall(ctx.rpcUrl, "getinfo"); console.log(`Vortex (${info.ticker}) · ${info.title} · узел ${ctx.rpcUrl}`); console.log(`  Высота цепи:       ${info.height}`); console.log(`  Вершина:           ${info.bestHash}`); console.log(`  Время вершины:     ${new Date(info.tipTimestamp * 1000).toISOString()}`); console.log(`  Выпущено:          ${formatCoins(ctx.net, info.minted)} VRTX из ${formatCoins(ctx.net, info.maxSupply)} VRTX (${((info.minted / info.maxSupply) * 100).toFixed(6)}%)`); console.log(`  Награда за блок:   ${formatCoins(ctx.net, info.rewardNext)} VRTX`); console.log(`  Сложность:         ×${info.difficulty.toFixed(6)} (${info.zeroBits} нулевых бит в target)`); console.log(`  Target:            ${info.nextTarget}`); console.log(`  Пиры:              ${info.peers} готовых (соединений: ${info.connections})`); console.log(`  Мемпул:            ${info.mempool} транзакций`); console.log(`  P2P-порт:          ${info.p2pPort}`); }

function cmdInfo(ctx) { const net = ctx.net; const fork = net.rulesForkHeight; console.log(`Сеть «${net.key}» — ${net.title}`); console.log(`  Монета:              Vortex (VRTX), в соцсетях — Torx (Торкс); 1 VRTX = ${net.unitsPerCoin.toLocaleString("ru-RU").replace(/,/g, " ")} вортов`); console.log(`  Лимит выпуска:       ${net.maxSupplyCoins.toLocaleString("ru-RU").replace(/,/g, " ")} VRTX — жёсткий предел сети`); if (Number.isInteger(fork)) { console.log(`  Развилка правил:     блок #${fork} — до него старые правила, с него новые`); console.log(`  Старые правила:      награда 100 VRTX × 0,9999^(h−1), сложность растёт на 0,0001% за блок`); console.log(`  Новые правила:       награда ${net.newInitialRewardCoins} VRTX; каждые ${net.halvingInterval.toLocaleString("ru-RU").replace(/,/g, " ")} блоков награда делится пополам; цель ${net.targetBlockTime} с на блок; пересчёт сложности каждые ${net.retargetInterval} блоков (может расти и падать); стартовый target новых правил — ${chainLib.zeroBits(net.newInitialTarget)} нулевых бит`); } else { console.log(`  Награда за блок:     ${net.initialRewardCoins} VRTX у блока #1; каждый следующий блок на ${String(net.rewardStepPercent).replace(".", ",")}% меньше`); console.log(`  Сложность:           стартовая: ${chainLib.zeroBits(net.initialTarget)} нулевых бит; растёт на 0,0001% за каждый блок`); } console.log(`  Всего по формуле:    ${formatCoins(net, chainLib.plannedSupply(net))} VRTX (округление наград до целых вортов)`); console.log(`  Защита переводов:    подпись привязана к сети и высоте цепи (якорь); якорь живёт ${net.txAnchorBlocks} блоков; минимальная комиссия ${formatCoins(net, net.minTxFee)} VRTX`); console.log(`  Генезис:             ${chainLib.genesisHash(net)} (${new Date(net.genesisTimestamp * 1000).toISOString()})`); console.log(`  Адреса:              начинаются с «${net.key === "main" ? "V" : net.key === "test" ? "T" : "v"}», Base58Check`); console.log(`  Порты:               P2P ${net.p2pPort}, RPC/обозреватель ${net.rpcPort}`); console.log(`  Сиды:                ${net.seeds.length ? net.seeds.join(", ") : "не заданы (подключайтесь через --seed host:port)"}`); }

function printHelp() { console.log(`Vortex ${VERSION} — собственная блокчейн-сеть с монетой Vortex (VRTX). В соцсетях — Torx (Торкс).\n\nИспользование: node vortex/vortex.js <команда> [параметры]\n\nКоманды:\n  node                        запустить полный узел (P2P + RPC + обозреватель)\n  wallet create               создать кошелёк (новый адрес)\n  wallet list                 показать адреса\n  wallet default <адрес>      выбрать адрес по умолчанию\n  wallet encrypt              защитить кошелёк паролем\n  wallet decrypt              снять пароль\n  wallet passwd               сменить пароль\n  address                     показать адрес по умолчанию\n  balance                     баланс кошелька (через локальный узел)\n  send <адрес> <сумма>        подписать и отправить перевод\n  mine [--blocks N]           майнить блоки на свой адрес\n  status                      состояние узла\n  info                        правила сети\n  help                        эта справка\n\nПараметры:\n  --network main|test|regtest  сеть (по умолчанию main)\n  --datadir <папка>            где хранить блоки узла\n  --wallet <файл>              файл кошелька\n  --port <порт>                P2P-порт узла\n  --rpc-port <порт>            HTTP/RPC-порт узла (и порт для команд wallet/mine/send)\n  --rpc-url <url>              адрес RPC для команд (по умолчанию http://127.0.0.1:<rpc-port>)\n  --rpc-bind <адрес>           на каком адресе слушать HTTP (по умолчанию 127.0.0.1)\n  --seed <host:port,...>       к каким узлам подключаться\n  --discovery-port <порт>      UDP-порт поиска узлов в одной Wi-Fi (по умолчанию: main 19559, test 29559, regtest 39559)\n  --no-discovery               отключить автоматический поиск узлов в одной Wi-Fi\n  --address <адрес>            адрес майнера или получателя\n  --fee <сумма>                комиссия (по умолчанию и минимум 0,0001 VRTX — так требуют правила)\n  --password <пароль>          пароль кошелька (лучше — переменная VORTEX_PASSWORD или ввод в терминале)\n  --quiet                      не печатать журнал узла\n  --low-power                  экономный режим для телефона: до 6 пиров, 2 исходящих связи,\n                               реже запись на диск (--max-peers N — своё число пиров)\n  --max-peers <N>              максимум одновременных связей с другими узлами\n\nПароль кошелька необязателен. Если кошелёк зашифрован (wallet encrypt), пароль спрашивается\nпри подписи перевода. Можно заранее задать переменную окружения VORTEX_PASSWORD.\n\nПример двух узлов на одном компьютере:\n  node vortex/vortex.js node --datadir ./data/a --port 39555 --rpc-port 39556 --network regtest\n  node vortex/vortex.js node --datadir ./data/b --port 39655 --rpc-port 39656 --network regtest --seed 127.0.0.1:39555`);
}

async function main() {
  const { pos, flags } = parseArgs(process.argv.slice(2));
  const cmd = pos[0] || "help";
  if (flags.version) { console.log("Vortex " + VERSION); return; }
  if (cmd === "help" || flags.help) { printHelp(); return; }
  const ctx = makeCtx(flags);
  switch (cmd) {
    case "node": case "run": return cmdNode(ctx, flags);
    case "wallet": return cmdWallet(ctx, pos[1], pos.slice(2), flags);
    case "address": return cmdAddress(ctx);
    case "balance": case "bal": return cmdBalance(ctx);
    case "send": return cmdSend(ctx, pos.slice(1), flags);
    case "mine": return cmdMine(ctx, flags);
    case "status": return cmdStatus(ctx);
    case "info": return cmdInfo(ctx);
    default: console.error("Неизвестная команда: " + cmd + "\n"); printHelp(); process.exitCode = 1;
  }
}

main().catch((e) => { console.error("Ошибка: " + e.message); process.exitCode = 1; });