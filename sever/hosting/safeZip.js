// Leitura/extração segura de ZIP enviado por usuário.
//
// Substitui unzipper.Extract (que gravava direto no disco, aceitava "../" e só olhava o tamanho do .zip
// compactado). Defesas, todas conferidas ANTES de gravar qualquer byte quando possível:
//   * path traversal: rejeita "..", caminho absoluto, letra de drive, "\\" e byte nulo
//   * symlink dentro do zip e entrada criptografada: rejeitados
//   * limites: nº de entradas, profundidade, tamanho por arquivo, tamanho total DESCOMPACTADO
//   * zip bomb: razão de compressão absurda é rejeitada de cara
//   * tamanho mentiroso: o cabeçalho do ZIP diz "1 KB", mas o fluxo descompacta 10 GB? Os bytes
//     REAIS são contados durante a descompressão e o fluxo é abortado ao passar do declarado/limite
//   * arquivos são criados com flag "wx" (nunca sobrescreve) e modo 0644 (ignora bit de executável do zip)
import unzipper from 'unzipper';
import fs from 'node:fs';
import path from 'node:path';
import { Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const MiB = 1024 * 1024;

export const DEFAULT_LIMITS = Object.freeze({
  maxEntries: 5000,
  maxTotalBytes: 500 * MiB,   // soma DESCOMPACTADA (o chamador normalmente passa o que sobra do plano)
  maxEntryBytes: 100 * MiB,
  maxDepth: 20,
  maxSegmentLength: 255,
  maxPathLength: 1024,
  maxRatio: 200,              // descompactado / compactado
  ratioMinBytes: 10 * MiB,    // só olha a razão acima disso (texto pequeno comprime muito e é legítimo)
});

export class ZipSafetyError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = 'ZipSafetyError';
    this.code = code;
    this.status = status;
  }
}

// Lixo que Windows/macOS põem nos zips: ignora em silêncio (não é ataque).
const JUNK_SEGMENTS = new Set(['__macosx', '.ds_store', 'thumbs.db', 'desktop.ini']);

/** Normaliza o caminho de uma entrada. Lança em tentativa de escapar da pasta. Retorna null para lixo ignorável. */
export function sanitizeEntryPath(raw, limits = DEFAULT_LIMITS) {
  if (typeof raw !== 'string' || raw.length === 0) throw new ZipSafetyError('BAD_PATH', 'ZIP com entrada sem nome.');
  if (raw.length > limits.maxPathLength) throw new ZipSafetyError('BAD_PATH', 'ZIP com caminho longo demais.');
  if (raw.includes('\0')) throw new ZipSafetyError('BAD_PATH', 'ZIP com caminho inválido.');

  const p = raw.replace(/\\/g, '/');
  if (p.startsWith('/') || /^[a-zA-Z]:/.test(p)) {
    throw new ZipSafetyError('PATH_TRAVERSAL', `ZIP rejeitado: caminho absoluto não é permitido (${JSON.stringify(raw.slice(0, 80))}).`);
  }
  const parts = p.split('/').filter((seg) => seg !== '' && seg !== '.');
  if (parts.includes('..')) {
    throw new ZipSafetyError('PATH_TRAVERSAL', `ZIP rejeitado: caminho com ".." não é permitido (${JSON.stringify(raw.slice(0, 80))}).`);
  }
  if (parts.length === 0) return null;
  if (parts.length > limits.maxDepth) throw new ZipSafetyError('TOO_DEEP', 'ZIP com pastas aninhadas demais.');
  if (parts.some((seg) => seg.length > limits.maxSegmentLength)) throw new ZipSafetyError('BAD_PATH', 'ZIP com nome de arquivo longo demais.');
  if (parts.some((seg) => JUNK_SEGMENTS.has(seg.toLowerCase()))) return null;
  return parts.join('/');
}

function isSymlink(entry) {
  const host = (entry.versionMadeBy || 0) >> 8; // 3 = Unix
  return host === 3 && (((entry.externalFileAttributes || 0) >>> 16) & 0xf000) === 0xa000;
}

/**
 * Abre o ZIP e valida TODA a lista de entradas antes de ler qualquer conteúdo.
 * source: { file: '/caminho.zip' } ou { buffer: Buffer }
 * Retorna { entries, declaredTotal, extractTo(dir) } — entries[i] = { path, size, readBuffer() }.
 */
export async function openSafeZip(source, userLimits = {}) {
  const limits = { ...DEFAULT_LIMITS, ...userLimits };

  let dir;
  try {
    dir = source.file ? await unzipper.Open.file(source.file) : await unzipper.Open.buffer(source.buffer);
  } catch (e) {
    throw new ZipSafetyError('INVALID_ZIP', 'Arquivo ZIP inválido ou corrompido.');
  }

  if (dir.files.length > limits.maxEntries) {
    throw new ZipSafetyError('TOO_MANY_FILES', `ZIP com arquivos demais (máximo ${limits.maxEntries}).`, 413);
  }

  const seen = new Set();
  const entries = [];
  let declaredTotal = 0;
  let compressedTotal = 0;
  const budget = { used: 0 }; // bytes REAIS descompactados, somados entre as entradas

  for (const raw of dir.files) {
    const safe = sanitizeEntryPath(raw.path, limits);
    if (safe === null) continue;
    if (raw.type === 'Directory') continue;
    if (raw.type !== 'File') throw new ZipSafetyError('BAD_ENTRY', 'ZIP com tipo de entrada não suportado.');
    if (isSymlink(raw)) throw new ZipSafetyError('SYMLINK', 'ZIP rejeitado: links simbólicos não são permitidos.');
    if (((raw.flags || 0) & 1) === 1) throw new ZipSafetyError('ENCRYPTED', 'ZIP com arquivos protegidos por senha não é suportado.');
    if (seen.has(safe)) throw new ZipSafetyError('DUPLICATE', `ZIP com entrada duplicada: ${safe}`);
    seen.add(safe);

    const size = raw.uncompressedSize || 0;
    if (size > limits.maxEntryBytes) {
      throw new ZipSafetyError('ENTRY_TOO_BIG', `Arquivo ${safe} passa do limite de ${(limits.maxEntryBytes / MiB).toFixed(0)} MB.`, 413);
    }
    declaredTotal += size;
    compressedTotal += raw.compressedSize || 0;
    entries.push({ raw, path: safe, size });
  }

  if (declaredTotal > limits.maxTotalBytes) {
    throw new ZipSafetyError('TOTAL_TOO_BIG', `Conteúdo descompactado (${(declaredTotal / MiB).toFixed(1)} MB) passa do limite permitido.`, 413);
  }
  if (declaredTotal > limits.ratioMinBytes && compressedTotal > 0 && declaredTotal / compressedTotal > limits.maxRatio) {
    throw new ZipSafetyError('ZIP_BOMB', 'ZIP rejeitado: taxa de compressão suspeita.');
  }

  // Conta os bytes que de fato saem da descompressão e aborta se passar do declarado ou do limite.
  const counter = (entry) => {
    let n = 0;
    return new Transform({
      transform(chunk, _enc, cb) {
        n += chunk.length;
        budget.used += chunk.length;
        if (n > entry.size) return cb(new ZipSafetyError('SIZE_MISMATCH', `ZIP rejeitado: ${entry.path} descompacta maior que o declarado.`));
        if (budget.used > limits.maxTotalBytes) return cb(new ZipSafetyError('TOTAL_TOO_BIG', 'Conteúdo descompactado passa do limite permitido.', 413));
        cb(null, chunk);
      },
    });
  };

  const wrap = (e) => (e instanceof ZipSafetyError ? e : new ZipSafetyError('INVALID_ZIP', 'Arquivo ZIP corrompido ao descompactar.'));

  const api = entries.map((entry) => ({
    path: entry.path,
    size: entry.size,
    async readBuffer() {
      const chunks = [];
      try {
        await pipeline(entry.raw.stream(), counter(entry), new Writable({ write(c, _e, cb) { chunks.push(c); cb(); } }));
      } catch (e) { throw wrap(e); }
      return Buffer.concat(chunks);
    },
    async writeTo(destDir) {
      const root = path.resolve(destDir);
      const target = path.resolve(root, ...entry.path.split('/'));
      if (target !== root && !target.startsWith(root + path.sep)) {
        throw new ZipSafetyError('PATH_TRAVERSAL', 'ZIP rejeitado: caminho fora da pasta de destino.'); // cinto e suspensório
      }
      try {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        await pipeline(entry.raw.stream(), counter(entry), fs.createWriteStream(target, { flags: 'wx', mode: 0o644 }));
      } catch (e) {
        if (e && (e.code === 'EEXIST' || e.code === 'ENOTDIR' || e.code === 'EISDIR')) {
          throw new ZipSafetyError('CONFLICT', `ZIP com caminhos conflitantes em ${entry.path}.`);
        }
        throw wrap(e);
      }
    },
  }));

  return {
    entries: api,
    declaredTotal,
    /** Extrai tudo em destDir (que deve ser uma pasta NOVA). Em qualquer erro, apaga destDir inteiro. */
    async extractTo(destDir) {
      fs.mkdirSync(destDir, { recursive: true });
      try {
        for (const e of api) await e.writeTo(destDir);
      } catch (err) {
        fs.rmSync(destDir, { recursive: true, force: true });
        throw err;
      }
      return { files: api.length, bytes: budget.used };
    },
  };
}

/** Atalho: valida e extrai um .zip em disco. */
export async function extractZipToDir(zipFile, destDir, limits) {
  const zip = await openSafeZip({ file: zipFile }, limits);
  return zip.extractTo(destDir);
}

/** Confere só o "PK" inicial (barato, antes de abrir). */
export function looksLikeZip(filePath) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const b = Buffer.alloc(4);
    fs.readSync(fd, b, 0, 4, 0);
    return b[0] === 0x50 && b[1] === 0x4b && (b[2] === 3 || b[2] === 5) && (b[3] === 4 || b[3] === 6);
  } finally { fs.closeSync(fd); }
}
