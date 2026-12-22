"use strict";

const crypto = require("crypto");

function sha256(data) { return crypto.createHash("sha256").update(data).digest(); }
function sha256hex(data) { return sha256(data).toString("hex"); }
function sha256dhex(data) { return sha256(sha256(data)).toString("hex"); }

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

function base58encode(buf) {
  let n = 0n;
  for (const b of buf) n = n * 256n + BigInt(b);
  let out = "";
  while (n > 0n) { out = ALPHABET[Number(n % 58n)] + out; n /= 58n; }
  for (const b of buf) { if (b === 0) out = "1" + out; else break; }
  return out;
}

function base58decode(str) {
  if (typeof str !== "string" || str.length === 0) throw new Error("пустая строка Base58");
  let n = 0n;
  for (const ch of str) {
    const idx = ALPHABET.indexOf(ch);
    if (idx < 0) throw new Error("недопустимый символ Base58");
    n = n * 58n + BigInt(idx);
  }
  let hex = n === 0n ? "" : n.toString(16);
  if (hex.length % 2 === 1) hex = "0" + hex;
  const bytes = hex ? Buffer.from(hex, "hex") : Buffer.alloc(0);
  let zeros = 0;
  for (const ch of str) { if (ch === "1") zeros++; else break; }
  return Buffer.concat([Buffer.alloc(zeros), bytes]);
}

function base58checkEncode(payload) {
  const checksum = sha256(sha256(payload)).subarray(0, 4);
  return base58encode(Buffer.concat([payload, checksum]));
}

function base58checkDecode(str) {
  const raw = base58decode(str);
  if (raw.length < 5) throw new Error("слишком короткий адрес");
  const payload = raw.subarray(0, raw.length - 4);
  const checksum = raw.subarray(raw.length - 4);
  if (!sha256(sha256(payload)).subarray(0, 4).equals(checksum)) throw new Error("неверная контрольная сумма адреса");
  return payload;
}

const PUBKEY_SPKI_PREFIX = Buffer.from("3036301006072a8648ce3d020106052b8104000a032200", "hex");

function createKeyPair(addressPrefix) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "secp256k1" });
  const pubJwk = publicKey.export({ format: "jwk" });
  const privJwk = privateKey.export({ format: "jwk" });
  const x = Buffer.from(pubJwk.x, "base64url");
  const y = Buffer.from(pubJwk.y, "base64url");
  const compressed = Buffer.concat([Buffer.from([y[y.length - 1] & 1 ? 3 : 2]), x]);
  const pubKey = compressed.toString("hex");
  return { pubKey, privJwk, address: addressFromPubKey(pubKey, addressPrefix) };
}

function isValidPubKey(pubHex) { return typeof pubHex === "string" && /^(02|03)[0-9a-f]{64}$/.test(pubHex); }

function addressFromPubKey(pubHex, addressPrefix) {
  const hash = sha256(Buffer.from(pubHex, "hex")).subarray(0, 20);
  return base58checkEncode(Buffer.concat([Buffer.from([addressPrefix]), hash]));
}

function isAddress(addr, addressPrefix) {
  if (typeof addr !== "string" || addr.length < 20 || addr.length > 40) return false;
  if (!/^[1-9A-HJ-NP-Za-km-z]+$/.test(addr)) return false;
  try {
    const payload = base58checkDecode(addr);
    return payload.length === 21 && payload[0] === addressPrefix;
  } catch (e) { return false; }
}

function signMessage(message, privJwk) {
  const key = crypto.createPrivateKey({ key: privJwk, format: "jwk" });
  return crypto.sign("sha256", Buffer.from(message), key).toString("hex");
}

function verifySignature(message, sigHex, pubHex) {
  try {
    if (!isValidPubKey(pubHex)) return false;
    if (typeof sigHex !== "string" || sigHex.length === 0 || sigHex.length > 200 || sigHex.length % 2 !== 0) return false;
    if (!/^[0-9a-f]+$/.test(sigHex)) return false;
    const raw = Buffer.from(pubHex, "hex");
    const key = crypto.createPublicKey({ key: Buffer.concat([PUBKEY_SPKI_PREFIX, raw]), format: "der", type: "spki" });
    return crypto.verify("sha256", Buffer.from(message), key, Buffer.from(sigHex, "hex"));
  } catch (e) { return false; }
}

module.exports = {
  sha256, sha256hex, sha256dhex, base58encode, base58decode, base58checkEncode, base58checkDecode,
  createKeyPair, isValidPubKey, addressFromPubKey, isAddress, signMessage, verifySignature,
};