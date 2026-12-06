'use strict';
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const { b58enc, sha256hex, privFromSeed, pubRawFromPriv } = require('./util');

/** Identidade do nó: seed Ed25519 em data/identity.json (0600). O signaling "trava" o nodeId na 1ª chave que provar posse: NÃO perca este arquivo (o backup cobre). */
class NodeKeys {
  constructor(dataDir, nameOverride) {
    this.file = path.join(dataDir, 'identity.json');
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    let seed;
    try { seed = Buffer.from(JSON.parse(fs.readFileSync(this.file, 'utf8')).seedHex, 'hex'); } catch { seed = null; }
    if (!seed || seed.length !== 32) { seed = crypto.randomBytes(32); this.isNew = true; this._save(seed); }
    this.seed = seed; this.priv = privFromSeed(seed); this.pub = pubRawFromPriv(this.priv); this.pubB58 = b58enc(this.pub);
    // sem NODE_NAME o id é igual ao do app: "lab-" + 12 hex do sha256(pubkey). Com NODE_NAME o nó tem o nome que você escolher (sempre começa com "lab-").
    this.nodeId = nameOverride ? nameOverride : 'lab-' + sha256hex(this.pub).slice(0, 12);
  }
  _save(seed) { const tmp = this.file + '.tmp'; fs.writeFileSync(tmp, JSON.stringify({ seedHex: seed.toString('hex') }), { mode: 0o600 }); fs.renameSync(tmp, this.file); }
  restoreSeed(seed) { this._save(seed); }
  sign(msg) { return crypto.sign(null, Buffer.isBuffer(msg) ? msg : Buffer.from(msg, 'utf8'), this.priv); }
}
const NAME_RE = /^lab-[a-z0-9][a-z0-9-]{1,34}$/;
module.exports = { NodeKeys, NAME_RE };
