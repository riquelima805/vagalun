import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildZip } from './zipBuilder.mjs';
import { openSafeZip, extractZipToDir, sanitizeEntryPath, ZipSafetyError } from '../safeZip.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'zip-'));
function zipFile(dir, files) { const f = path.join(dir, 'in.zip'); fs.writeFileSync(f, buildZip(files)); return f; }
async function rejects(promise, code) {
  await assert.rejects(promise, (e) => { assert.ok(e instanceof ZipSafetyError, `esperava ZipSafetyError, veio ${e}`); assert.equal(e.code, code); return true; });
}

test('zip normal é extraído; lixo de macOS/Windows é ignorado', async () => {
  const d = tmp();
  const out = path.join(d, 'out');
  const f = zipFile(d, [
    { name: 'index.html', data: '<h1>oi</h1>' }, { name: 'css/app.css', data: 'body{}' },
    { name: '__MACOSX/._index.html', data: 'x' }, { name: '.DS_Store', data: 'x' },
  ]);
  const r = await extractZipToDir(f, out);
  assert.equal(r.files, 2);
  assert.deepEqual(fs.readdirSync(out).sort(), ['css', 'index.html']);
  assert.equal(fs.readFileSync(path.join(out, 'css/app.css'), 'utf8'), 'body{}');
  assert.equal(fs.statSync(path.join(out, 'index.html')).mode & 0o111, 0, 'nunca executável');
});

for (const [label, name] of [['../ no começo', '../../evil.txt'], ['.. no meio', 'a/../../evil.txt'], ['caminho absoluto', '/etc/cron.d/x'], ['barra invertida do Windows', '..\\..\\evil.txt'], ['letra de drive', 'C:\\Windows\\x.dll']]) {
  test(`path traversal bloqueado: ${label}`, async () => {
    const d = tmp(); const out = path.join(d, 'sub', 'out');
    const f = zipFile(d, [{ name: 'index.html', data: 'ok' }, { name, data: 'pwn' }]);
    await rejects(extractZipToDir(f, out), 'PATH_TRAVERSAL');
    assert.equal(fs.existsSync(out), false, 'não deixa extração parcial');
    assert.equal(fs.existsSync(path.join(d, 'evil.txt')), false);
    assert.equal(fs.existsSync(path.join(d, 'sub', 'evil.txt')), false);
  });
}

test('symlink dentro do zip é rejeitado', async () => {
  const d = tmp();
  const f = zipFile(d, [{ name: 'link', data: '/etc/passwd', unixMode: 0o120777 }]);
  await rejects(extractZipToDir(f, path.join(d, 'o')), 'SYMLINK');
});

test('entrada criptografada é rejeitada', async () => {
  const d = tmp();
  const f = zipFile(d, [{ name: 'a.txt', data: 'x', flags: 0x0801 }]);
  await rejects(extractZipToDir(f, path.join(d, 'o')), 'ENCRYPTED');
});

test('entrada duplicada é rejeitada', async () => {
  const d = tmp();
  const f = zipFile(d, [{ name: 'a.txt', data: '1' }, { name: 'a.txt', data: '2' }]);
  await rejects(extractZipToDir(f, path.join(d, 'o')), 'DUPLICATE');
});

test('lixo que não é zip → INVALID_ZIP', async () => {
  const d = tmp(); const f = path.join(d, 'x.zip'); fs.writeFileSync(f, 'isto nao e um zip');
  await rejects(extractZipToDir(f, path.join(d, 'o')), 'INVALID_ZIP');
});

test('limite de nº de arquivos e de profundidade', async () => {
  const d = tmp();
  const many = Array.from({ length: 6 }, (_, i) => ({ name: `f${i}.txt`, data: 'x' }));
  await rejects(extractZipToDir(zipFile(d, many), path.join(d, 'o1'), { maxEntries: 5 }), 'TOO_MANY_FILES');
  await rejects(extractZipToDir(zipFile(d, [{ name: 'a/b/c/d/e.txt', data: 'x' }]), path.join(d, 'o2'), { maxDepth: 3 }), 'TOO_DEEP');
});

test('limite de tamanho descompactado declarado é checado ANTES de gravar qualquer byte', async () => {
  const d = tmp(); const out = path.join(d, 'o');
  const f = zipFile(d, [{ name: 'a.bin', data: Buffer.alloc(2 * 1024 * 1024) }]);
  await rejects(extractZipToDir(f, out, { maxTotalBytes: 1024 * 1024 }), 'TOTAL_TOO_BIG');
  assert.equal(fs.existsSync(out), false);
});

test('zip bomb (razão de compressão absurda) é rejeitado de cara', async () => {
  const d = tmp();
  const f = zipFile(d, [{ name: 'zeros.bin', data: Buffer.alloc(60 * 1024 * 1024) }]); // ~60 KB compactado
  await rejects(extractZipToDir(f, path.join(d, 'o'), { maxTotalBytes: 1024 * 1024 * 1024 }), 'ZIP_BOMB');
});

test('tamanho MENTIROSO no cabeçalho: bytes reais são contados e o fluxo é abortado', async () => {
  const d = tmp(); const out = path.join(d, 'o');
  // declara 1000 bytes, mas o conteúdo real tem 5 MB
  const f = zipFile(d, [{ name: 'liar.bin', data: Buffer.alloc(5 * 1024 * 1024, 65), declaredSize: 1000 }]);
  await rejects(extractZipToDir(f, out), 'SIZE_MISMATCH');
  assert.equal(fs.existsSync(out), false, 'limpa o que já tinha gravado');
});

test('soma real entre arquivos respeita o teto total (cada um dentro do declarado)', async () => {
  const d = tmp();
  const f = zipFile(d, [{ name: 'a.bin', data: Buffer.alloc(600 * 1024, 1) }, { name: 'b.bin', data: Buffer.alloc(600 * 1024, 2) }]);
  await rejects(extractZipToDir(f, path.join(d, 'o'), { maxTotalBytes: 1000 * 1024 }), 'TOTAL_TOO_BIG');
});

test('readBuffer (extração em memória) usa as mesmas defesas', async () => {
  const d = tmp();
  const ok = await openSafeZip({ buffer: buildZip([{ name: 'a.txt', data: 'olá' }]) });
  assert.equal((await ok.entries[0].readBuffer()).toString(), 'olá');
  const liar = await openSafeZip({ buffer: buildZip([{ name: 'l.bin', data: Buffer.alloc(3 * 1024 * 1024, 7), declaredSize: 10 }]) });
  await rejects(liar.entries[0].readBuffer(), 'SIZE_MISMATCH');
  await rejects(openSafeZip({ buffer: buildZip([{ name: '../x', data: '1' }]) }), 'PATH_TRAVERSAL');
});

test('sanitizeEntryPath: normaliza e rejeita', () => {
  assert.equal(sanitizeEntryPath('./a//b/./c.txt'), 'a/b/c.txt');
  assert.equal(sanitizeEntryPath('dir/'), 'dir');
  assert.equal(sanitizeEntryPath('__MACOSX/x'), null);
  assert.throws(() => sanitizeEntryPath('a\0b'), ZipSafetyError);
  assert.throws(() => sanitizeEntryPath('..'), ZipSafetyError);
});
