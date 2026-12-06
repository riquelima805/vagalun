'use strict';
// Porta de net/SignalingLink.kt. Protocolo do signaling (sever/server.js):
//   -> {type:"register", nodeId, pubkey(base58), sig(base64 de Ed25519 sobre o nodeId)}
//   <- {type:"relay", from, requestId, header, payloadBase64}     -> {type:"relay_response", to, requestId, header, payloadBase64}
// O servidor NÃO responde ao register (só manda {type:"error", reason:"register_unauthorized"} se recusar).
const WebSocket = require('ws');
const fs = require('fs'), path = require('path');
const { log } = require('./util');

class SignalingLink {
  constructor(cfg, keys, onRelay) {
    this.cfg = cfg; this.keys = keys; this.onRelay = onRelay;
    this.urls = [...new Set(cfg.signalingUrls)]; this.learnedFile = path.join(cfg.dataDir, 'signalers.json');
    try { for (const u of JSON.parse(fs.readFileSync(this.learnedFile, 'utf8'))) if (/^wss?:\/\//.test(u) && !this.urls.includes(u)) this.urls.push(u); } catch { }
    this.ws = null; this.running = false; this.attempt = 0; this.idx = 0; this.state = 'parado'; this.reconnects = 0; this.since = 0;
    this.lastPong = 0; this.timer = null; this.hb = null; this.registerErrors = 0;
  }
  start() { if (this.running) return; this.running = true; this.connect(); }
  stop() { this.running = false; clearTimeout(this.timer); clearInterval(this.hb); try { this.ws?.close(1000, 'bye'); } catch { } this.state = 'parado'; }
  set(s) { if (s !== this.state) log('[signaling]', s); this.state = s; }

  connect() {
    if (!this.running) return;
    if (!this.urls.length) { this.set('sem SIGNALING_URLS na configuração'); return; }
    const url = this.urls[this.idx % this.urls.length]; this.set('conectando em ' + url);
    let ws; try { ws = new WebSocket(url, { maxPayload: 4 * 1024 * 1024, handshakeTimeout: 15000 }); } catch (e) { return this.retry('url inválida: ' + e.message); }
    this.ws = ws;
    ws.on('open', () => {
      const sig = this.keys.sign(Buffer.from(this.keys.nodeId, 'utf8')).toString('base64');
      ws.send(JSON.stringify({ type: 'register', nodeId: this.keys.nodeId, pubkey: this.keys.pubB58, sig }));
      this.attempt = 0; this.since = Date.now(); this.lastPong = Date.now(); this.set(`registrado como ${this.keys.nodeId} em ${url}`);
      clearInterval(this.hb);   // ping a cada 20 s; sem pong em 50 s = conexão meio-morta (NAT/VPS), derruba e reconecta
      this.hb = setInterval(() => { if (Date.now() - this.lastPong > 50_000) { try { ws.terminate(); } catch { } return; } try { ws.ping(); } catch { } }, 20_000);
    });
    ws.on('pong', () => { this.lastPong = Date.now(); });
    ws.on('message', (raw) => {
      let m; try { m = JSON.parse(raw.toString()); } catch { return; }
      switch (m.type) {
        case 'relay': {
          let payload; try { payload = Buffer.from(String(m.payloadBase64 ?? ''), 'base64'); } catch { return; }
          const requestId = m.requestId, from = String(m.from ?? '');
          Promise.resolve().then(() => this.onRelay(from, requestId, m.header && typeof m.header === 'object' ? m.header : {}, payload))
            .then((r) => { if (r) this.sendResponse(from, requestId, r.header, r.body); })
            .catch((e) => log('[signaling] erro no relay:', e.message));
          break;
        }
        case 'error': log('[signaling] erro do servidor:', m.reason, m.detail || ''); if (m.reason === 'register_unauthorized') this.registerErrors++; break;
        case 'signalers': this.learn(m.urls); break;
        default: break;   // peers/peer_joined/signal: um nó de computação não participa da malha de armazenamento
      }
    });
    ws.on('close', (code) => { clearInterval(this.hb); if (this.ws === ws) this.retry(`fechado (${code})`); });
    ws.on('error', (e) => { if (this.ws === ws && ws.readyState !== WebSocket.OPEN) { clearInterval(this.hb); this.retry('falha: ' + e.message); try { ws.terminate(); } catch { } } });
  }
  learn(urls) {   // federação: o signaling anuncia outros signalers; guardamos para failover
    if (!Array.isArray(urls)) return; let ch = false;
    for (const u of urls.slice(0, 8)) if (typeof u === 'string' && /^wss?:\/\//.test(u) && !this.urls.includes(u)) { this.urls.push(u); ch = true; }
    if (ch) { try { fs.writeFileSync(this.learnedFile, JSON.stringify(this.urls)); } catch { } log('[signaling] signalers conhecidos:', this.urls.join(', ')); }
  }
  retry(why) {
    if (!this.running) return; if (this.ws) { const w = this.ws; this.ws = null; try { w.removeAllListeners(); w.on('error', () => { }); w.terminate(); } catch { } }
    const n = ++this.attempt, delay = Math.min(30_000, 1000 * (2 ** Math.min(n, 5)));
    this.reconnects++; this.idx++;   // tenta o próximo signaling da lista
    this.set(`${why}; reconectando em ${delay / 1000}s`); clearTimeout(this.timer); this.timer = setTimeout(() => this.connect(), delay);
  }
  sendResponse(to, requestId, header, payload) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify({ type: 'relay_response', to, requestId, header, payloadBase64: payload.toString('base64') })); return true;
  }
  connected() { return !!this.ws && this.ws.readyState === WebSocket.OPEN; }
}
module.exports = { SignalingLink };
