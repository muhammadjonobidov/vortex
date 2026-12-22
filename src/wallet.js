"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { createKeyPair, signMessage } = require("./crypto");
const txLib = require("./tx");

const SCRYPT_N = 32768;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const MIN_PASSWORD_LEN = 8;
const KDF_MAXMEM = 128 * 1024 * 1024;

function parseCoins(net, text) {
  const s = String(text).trim().replace(",", ".");
  const m = /^(\d+)(?:\.(\d{1,8}))?$/.exec(s);
  if (!m) return null;
  const whole = Number(m[1]);
  const frac = (m[2] || "").padEnd(8, "0");
  const v = whole * net.unitsPerCoin + Number(frac);
  return Number.isSafeInteger(v) ? v : null;
}
function formatCoins(net, value) {
  const neg = value < 0;
  const v = Math.abs(value);
  const whole = Math.floor(v / net.unitsPerCoin);
  const frac = String(v % net.unitsPerCoin).padStart(8, "0").replace(/0+$/, "");
  const wholeStr = String(whole).replace(/\B(?=(\d{3})+(?!\d))/g, " ");
  return (neg ? "-" : "") + wholeStr + (frac ? "," + frac : "");
}
function checkPasswordStrength(password) {
  if (typeof password !== "string" || password.length < MIN_PASSWORD_LEN) throw new Error(`пароль слишком короткий: нужно не меньше ${MIN_PASSWORD_LEN} символов`);
}

class Wallet {
  constructor(net, file) {
    this.net = net; this.file = file;
    this.data = { version: 2, network: net.key, keys: [], default: null };
    this._secrets = null; this._key = null;
  }
  exists() { return fs.existsSync(this.file); }
  load() {
    const raw = fs.readFileSync(this.file, "utf8");
    const d = JSON.parse(raw);
    if (!d || !Array.isArray(d.keys)) throw new Error("файл кошелька повреждён: " + this.file);
    if (d.network && d.network !== this.net.key) throw new Error(`кошелёк относится к сети «${d.network}», а выбрана сеть «${this.net.key}»`);
    d.network = this.net.key; d.version = d.crypto ? 2 : d.version || 1;
    this.data = d; this._secrets = null; this._key = null; this.ensureDefault(); return this;
  }
  writeFile() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = this.file + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
    try { fs.chmodSync(this.file, 0o600); } catch (e) { }
    return this;
  }
  ensureDefault() {
    if (!this.data.keys.some((k) => k.address === this.data.default)) {
      this.data.default = this.data.keys.length ? this.data.keys[this.data.keys.length - 1].address : null;
    }
  }
  isEncrypted() { return !!(this.data && this.data.crypto); }
  isLocked() { return this.isEncrypted() && !this._secrets; }
  deriveKey(password, salt) {
    return crypto.scryptSync(Buffer.from(String(password), "utf8"), salt, 32, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, maxmem: KDF_MAXMEM });
  }
  unlock(password) {
    if (!this.isEncrypted()) return this;
    const c = this.data.crypto;
    if (!c || c.cipher !== "aes-256-gcm" || c.kdf !== "scrypt" || !c.salt || !c.iv || !c.tag || !c.data) throw new Error("файл кошелька повреждён: нет данных шифрования");
    let key, raw;
    try {
      key = this.deriveKey(password, Buffer.from(c.salt, "base64"));
      const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(c.iv, "base64"));
      decipher.setAAD(Buffer.from("vortex-wallet-v2:" + this.net.key, "utf8"));
      decipher.setAuthTag(Buffer.from(c.tag, "base64"));
      raw = Buffer.concat([decipher.update(Buffer.from(c.data, "base64")), decipher.final()]);
    } catch (e) { throw new Error("неверный пароль кошелька"); }
    let obj;
    try { obj = JSON.parse(raw.toString("utf8")); } catch (e) { throw new Error("не удалось прочитать закрытые ключи кошелька"); }
    const secrets = new Map();
    for (const k of this.data.keys) { if (obj && obj[k.address] && typeof obj[k.address] === "object") secrets.set(k.address, obj[k.address]); }
    if (secrets.size !== this.data.keys.length) throw new Error("в кошельке не хватает закрытых ключей");
    this._secrets = secrets; this._key = key; return this;
  }
  lock() { this._secrets = null; this._key = null; return this; }
  encrypt(password) {
    checkPasswordStrength(password);
    if (this.isEncrypted()) throw new Error("кошелёк уже зашифрован (сменить пароль: wallet passwd)");
    const secrets = new Map();
    for (const k of this.data.keys) { if (!k.privJwk || typeof k.privJwk !== "object") throw new Error("в кошельке нет закрытого ключа для " + k.address); secrets.set(k.address, k.privJwk); }
    const salt = crypto.randomBytes(16);
    this._secrets = secrets; this._key = this.deriveKey(password, salt);
    this.data.crypto = this.sealWith(this._key, salt); this.save(); return this;
  }
  decrypt(password) {
    if (!this.isEncrypted()) throw new Error("кошелёк не зашифрован");
    this.unlock(password);
    const secrets = this._secrets;
    for (const k of this.data.keys) k.privJwk = secrets.get(k.address);
    delete this.data.crypto; this.data.version = 1; this._secrets = null; this._key = null; this.writeFile(); return this;
  }
  changePassword(oldPassword, newPassword) {
    checkPasswordStrength(newPassword);
    if (!this.isEncrypted()) throw new Error("кошелёк не зашифрован (сначала: wallet encrypt)");
    this.unlock(oldPassword);
    const salt = crypto.randomBytes(16);
    this._key = this.deriveKey(newPassword, salt);
    this.data.crypto = this.sealWith(this._key, salt); this.save(); return this;
  }
  sealWith(key, salt) {
    const iv = crypto.randomBytes(12);
    const aad = Buffer.from("vortex-wallet-v2:" + this.net.key, "utf8");
    const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(aad);
    const plain = Buffer.from(JSON.stringify(Object.fromEntries(this._secrets)), "utf8");
    const enc = Buffer.concat([cipher.update(plain), cipher.final()]);
    return { cipher: "aes-256-gcm", kdf: "scrypt", kdfParams: { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P }, salt: salt.toString("base64"), iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), data: enc.toString("base64") };
  }
  save() {
    if (this.isEncrypted()) {
      if (!this._secrets) throw new Error("кошелёк зашифрован: сначала разблокируйте его паролем");
      if (!this._key) throw new Error("кошелёк зашифрован: нужен пароль");
      for (const k of this.data.keys) delete k.privJwk;
      const salt = Buffer.from(this.data.crypto.salt, "base64");
      this.data.crypto = this.sealWith(this._key, salt);
      this.data.version = 2;
    } else {
      for (const k of this.data.keys) { if (!k.privJwk && this._secrets && this._secrets.has(k.address)) k.privJwk = this._secrets.get(k.address); }
    }
    return this.writeFile();
  }
  privJwkFor(address) {
    if (this._secrets && this._secrets.has(address)) return this._secrets.get(address);
    const k = this.keyByAddress(address);
    if (k && k.privJwk) return k.privJwk;
    if (this.isLocked()) throw new Error("кошелёк зашифрован: нужен пароль");
    throw new Error("в кошельке нет закрытого ключа для " + address);
  }
  createKey() {
    const kp = createKeyPair(this.net.addressPrefix);
    const entry = { address: kp.address, pubKey: kp.pubKey, createdAt: new Date().toISOString() };
    if (this.isEncrypted()) {
      if (!this._secrets) throw new Error("кошелёк зашифрован: сначала разблокируйте его паролем");
      this._secrets.set(entry.address, kp.privJwk);
    } else { entry.privJwk = kp.privJwk; }
    this.data.keys.push(entry); this.data.default = entry.address;
    return { ...entry, privJwk: undefined };
  }
  defaultKey() { this.ensureDefault(); return this.data.keys.find((k) => k.address === this.data.default) || null; }
  keyByAddress(address) { return this.data.keys.find((k) => k.address === address) || null; }
  addresses() { return this.data.keys.map((k) => k.address); }
  buildSignedTx({ to, amount, fee, utxos, changeAddress, anchor }) {
    if (!Number.isSafeInteger(anchor) || anchor < 0) return { ok: false, error: "не указана высота цепи (якорь) для подписи перевода" };
    const sorted = [...utxos].sort((a, b) => b.value - a.value);
    const need = amount + fee;
    const picked = []; let total = 0;
    for (const u of sorted) {
      if (total >= need) break;
      const key = this.keyByAddress(u.address); if (!key) continue;
      picked.push({ ...u, key }); total += u.value;
    }
    if (total < need) return { ok: false, error: `недостаточно средств: доступно ${formatCoins(this.net, total)} VRTX, а нужно ${formatCoins(this.net, need)} VRTX (сумма + комиссия)` };
    const outputs = [{ address: to, value: amount }];
    const change = total - need;
    if (change > 0) outputs.push({ address: changeAddress, value: change });
    const tx = { version: txLib.TX_VERSION, anchor, inputs: picked.map((u) => ({ txid: u.txid, vout: u.vout })), outputs, locktime: 0 };
    const hash = txLib.sighash(tx, this.net);
    for (let i = 0; i < picked.length; i++) { tx.inputs[i].pubKey = picked[i].key.pubKey; tx.inputs[i].signature = signMessage(hash, this.privJwkFor(picked[i].key.address)); }
    txLib.verifyTx(tx, this.net);
    return { ok: true, tx, txid: txLib.txId(tx), fee, change, inputs: picked.length };
  }
}

module.exports = { Wallet, parseCoins, formatCoins, checkPasswordStrength, MIN_PASSWORD_LEN };