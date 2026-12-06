// Cliente S3 mínimo (AWS Signature V4), SEM dependência nova: PUT de arquivo, HEAD, GET para arquivo e LIST.
// Serve para qualquer armazenamento "S3-compatível": AWS S3, Cloudflare R2, Backblaze B2, Wasabi, DigitalOcean Spaces, MinIO.
// Só o que o backup precisa; não é um SDK. O PUT é de um objeto só (até 5 GB no S3): para o SQLite do hosting, de sobra.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { pipeline } from 'node:stream/promises';

const sha256Hex = (data) => crypto.createHash('sha256').update(data).digest('hex');
const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();
export const EMPTY_SHA256 = sha256Hex('');

// RFC 3986 como o SigV4 exige (encodeURIComponent deixa passar ! ' ( ) *).
const uriEncode = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
const encodeKey = (key) => String(key).split('/').map(uriEncode).join('/');

export class S3Error extends Error {
  constructor(message, { status, code } = {}) { super(message); this.name = 'S3Error'; this.status = status; this.code = code; }
}

/**
 * Assina uma requisição. Pura (recebe a data), por isso dá pra conferir contra o exemplo oficial da AWS nos testes.
 * `headers` = cabeçalhos EXTRAS a assinar (minúsculos); host, x-amz-content-sha256 e x-amz-date entram sozinhos.
 */
export function signV4({ method, host, canonicalPath, query = {}, headers = {}, payloadHash, region, service = 's3', accessKeyId, secretAccessKey, date = new Date() }) {
  const amzDate = date.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const toSign = { ...headers, host, 'x-amz-content-sha256': payloadHash, 'x-amz-date': amzDate };
  const names = Object.keys(toSign).map((k) => k.toLowerCase()).sort();
  const lower = Object.fromEntries(Object.entries(toSign).map(([k, v]) => [k.toLowerCase(), String(v).trim().replace(/\s+/g, ' ')]));
  const canonicalHeaders = names.map((k) => `${k}:${lower[k]}\n`).join('');
  const signedHeaders = names.join(';');
  const canonicalQuery = Object.entries(query)
    .map(([k, v]) => [uriEncode(k), uriEncode(String(v))])
    .sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : 1) : a[0] < b[0] ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`).join('&');
  const canonicalRequest = [method, canonicalPath, canonicalQuery, canonicalHeaders, signedHeaders, payloadHash].join('\n');
  const scope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n');
  const kSigning = hmac(hmac(hmac(hmac(`AWS4${secretAccessKey}`, dateStamp), region), service), 'aws4_request');
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign).digest('hex');
  return {
    amzDate, signedHeaders, signature, canonicalRequest, canonicalQuery,
    authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

export function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(file).on('data', (c) => h.update(c)).on('error', reject).on('end', () => resolve(h.digest('hex')));
  });
}

const xmlUnescape = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
const xmlTag = (xml, tag) => { const m = xml.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`)); return m ? xmlUnescape(m[1]) : null; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * endpoint: URL base (ex.: https://<conta>.r2.cloudflarestorage.com). Vazio = AWS (https://s3.<region>.amazonaws.com).
 * pathStyle: https://endpoint/bucket/chave (padrão quando há endpoint próprio) | virtual-hosted https://bucket.endpoint/chave (padrão na AWS).
 */
export function createS3Client({ endpoint, region = 'us-east-1', bucket, accessKeyId, secretAccessKey, pathStyle, timeoutMs = 10 * 60 * 1000, retries = 3, retryDelayMs = 1000 }) {
  if (!bucket || !accessKeyId || !secretAccessKey) throw new Error('S3: bucket, accessKeyId e secretAccessKey são obrigatórios');
  const base = new URL(endpoint || `https://s3.${region}.amazonaws.com`);
  const usePathStyle = pathStyle ?? !!endpoint;
  const lib = base.protocol === 'https:' ? https : http;

  function target(key = '') {
    const host = usePathStyle ? base.host : `${bucket}.${base.host}`;
    const prefix = base.pathname.replace(/\/$/, '');
    const canonicalPath = usePathStyle
      ? `${prefix}/${uriEncode(bucket)}${key ? '/' + encodeKey(key) : ''}`
      : `${prefix}${key ? '/' + encodeKey(key) : '/'}`;
    return { host, canonicalPath: canonicalPath || '/' };
  }

  // Uma tentativa. bodyFile (opcional) é enviado em streaming com Content-Length (nada de carregar o arquivo na memória).
  function attempt({ method, key, query = {}, bodyFile, size, sha256, contentType, toFile }) {
    return new Promise((resolve, reject) => {
      const { host, canonicalPath } = target(key);
      const signed = signV4({ method, host, canonicalPath, query, payloadHash: sha256 || EMPTY_SHA256, region, accessKeyId, secretAccessKey });
      const qs = signed.canonicalQuery ? `?${signed.canonicalQuery}` : '';
      const headers = { host, 'x-amz-date': signed.amzDate, 'x-amz-content-sha256': sha256 || EMPTY_SHA256, authorization: signed.authorization };
      if (bodyFile) { headers['content-length'] = size; if (contentType) headers['content-type'] = contentType; }
      const req = lib.request({ protocol: base.protocol, hostname: base.hostname, port: base.port || undefined, method, path: canonicalPath + qs, headers, timeout: timeoutMs }, async (res) => {
        try {
          if (toFile && res.statusCode >= 200 && res.statusCode < 300) {
            await pipeline(res, fs.createWriteStream(toFile, { mode: 0o600 }));
            return resolve({ status: res.statusCode, headers: res.headers, body: Buffer.alloc(0) });
          }
          const chunks = []; let n = 0;
          res.on('data', (c) => { n += c.length; if (n <= 4 * 1024 * 1024) chunks.push(c); });
          res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
          res.on('error', reject);
        } catch (e) { reject(e); }
      });
      req.on('timeout', () => req.destroy(new Error('S3: timeout')));
      req.on('error', reject);
      if (bodyFile) fs.createReadStream(bodyFile).on('error', reject).pipe(req); else req.end();
    });
  }

  async function call(opts) {
    let last;
    for (let i = 0; i <= retries; i++) {
      try {
        const r = await attempt(opts);
        if ((r.status >= 500 || r.status === 429) && i < retries) { last = new S3Error(`S3 ${r.status}`, { status: r.status }); }
        else return r;
      } catch (e) { last = e; if (i >= retries) break; }
      await sleep(retryDelayMs * (i + 1));
    }
    throw last;
  }

  const fail = (what, r) => {
    const text = r.body.toString('utf8');
    const code = xmlTag(text, 'Code');
    return new S3Error(`S3 ${what} falhou: HTTP ${r.status}${code ? ` ${code}` : ''}${xmlTag(text, 'Message') ? ` — ${xmlTag(text, 'Message')}` : ''}`, { status: r.status, code });
  };

  return {
    bucket,
    async putFile(key, file, { contentType = 'application/octet-stream' } = {}) {
      const size = fs.statSync(file).size;
      const sha256 = await sha256File(file);
      const r = await call({ method: 'PUT', key, bodyFile: file, size, sha256, contentType });
      if (r.status < 200 || r.status >= 300) throw fail('PUT', r);
      return { key, size, sha256, etag: r.headers.etag };
    },
    async head(key) {
      const r = await call({ method: 'HEAD', key });
      if (r.status === 404) return null;
      if (r.status < 200 || r.status >= 300) throw fail('HEAD', r);
      return { key, size: Number(r.headers['content-length']), etag: r.headers.etag };
    },
    async getToFile(key, file) {
      const r = await call({ method: 'GET', key, toFile: file });
      if (r.status < 200 || r.status >= 300) throw fail('GET', r);
      return { key, size: fs.statSync(file).size };
    },
    async list(prefix = '') {
      const out = [];
      let token;
      for (let page = 0; page < 200; page++) {
        const query = { 'list-type': '2', prefix };
        if (token) query['continuation-token'] = token;
        const r = await call({ method: 'GET', key: '', query });
        if (r.status < 200 || r.status >= 300) throw fail('LIST', r);
        const xml = r.body.toString('utf8');
        for (const m of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
          out.push({ key: xmlTag(m[1], 'Key'), size: Number(xmlTag(m[1], 'Size')), lastModified: xmlTag(m[1], 'LastModified') });
        }
        if (xmlTag(xml, 'IsTruncated') !== 'true') break;
        token = xmlTag(xml, 'NextContinuationToken');
        if (!token) break;
      }
      return out;
    },
  };
}
