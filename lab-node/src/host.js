'use strict';
// Chamador do executável nativo vl-host (1 processo curto por operação).
const { spawn } = require('child_process');

function callHost(bin, cmd, frame, { timeoutMs = 10000, maxOut = 2 * 1024 * 1024 } = {}) {
  return new Promise((resolve) => {
    const t0 = Date.now(); let out = [], size = 0, done = false, killed = '';
    const p = spawn(bin, [cmd], { stdio: ['pipe', 'pipe', 'ignore'], env: {} });
    const fin = (r) => { if (done) return; done = true; clearTimeout(tm); resolve({ ...r, ms: Date.now() - t0, killed }); };
    const tm = setTimeout(() => { killed = 'timeout'; try { p.kill('SIGKILL'); } catch { } }, timeoutMs);
    p.stdout.on('data', (d) => { size += d.length; if (size > maxOut) { killed = 'output'; try { p.kill('SIGKILL'); } catch { } return; } out.push(d); });
    p.on('error', (err) => fin({ code: -1, signal: null, out: Buffer.alloc(0), error: err.message }));
    p.on('close', (code, signal) => fin({ code, signal, out: Buffer.concat(out) }));
    p.stdin.on('error', () => { });
    p.stdin.end(frame);
  });
}
module.exports = { callHost };
