"use strict";

const fs = require("fs");
const path = require("path");

class ChainStore {
  constructor(dir) { this.dir = dir; this.blocksFile = path.join(dir, "blocks.jsonl"); this.peersFile = path.join(dir, "peers.json"); }
  ensureDir() { fs.mkdirSync(this.dir, { recursive: true }); }
  load() {
    if (!fs.existsSync(this.blocksFile)) return [];
    const text = fs.readFileSync(this.blocksFile, "utf8");
    const blocks = [];
    for (const line of text.split("\n")) { const s = line.trim(); if (!s) continue; blocks.push(JSON.parse(s)); }
    return blocks;
  }
  append(block) { this.ensureDir(); fs.appendFileSync(this.blocksFile, JSON.stringify(block) + "\n"); }
  saveAll(chain) {
    this.ensureDir();
    const tmp = this.blocksFile + ".tmp";
    fs.writeFileSync(tmp, chain.map((b) => JSON.stringify(b)).join("\n") + "\n");
    fs.renameSync(tmp, this.blocksFile);
  }
  loadPeers() {
    try {
      if (!fs.existsSync(this.peersFile)) return [];
      const data = JSON.parse(fs.readFileSync(this.peersFile, "utf8"));
      if (!Array.isArray(data)) return [];
      return data.filter((a) => a && typeof a.host === "string" && Number.isInteger(a.port));
    } catch (e) { return []; }
  }
  savePeers(list) {
    this.ensureDir();
    const tmp = this.peersFile + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(list.slice(0, 200), null, 2));
    fs.renameSync(tmp, this.peersFile);
  }
}

module.exports = { ChainStore };