import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { open, tmpDbFile, addUser, addSite, migrationsDir } from './helpers.mjs';
import { openDatabase, runMigrations, acquireLease, releaseLease } from '../db.js';

test('migrações: aplica uma vez, é idempotente e detecta migração editada', () => {
  const file = tmpDbFile();
  const db = openDatabase(file);
  assert.deepEqual(runMigrations(db, migrationsDir, () => {}), ['001_init.sql', '002_auth_sessions_and_job_state.sql']);
  assert.deepEqual(runMigrations(db, migrationsDir, () => {}), []);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mig-'));
  fs.writeFileSync(path.join(dir, '001_init.sql'), 'CREATE TABLE t(x);');
  assert.throws(() => runMigrations(db, dir, () => {}), /foi alterada/);
});

test('usuários/sites persistem entre reinícios (outra conexão ao mesmo arquivo)', () => {
  const file = tmpDbFile();
  let s = open(file);
  const u = addUser(s, { email: 'a@x.com', name: 'Ana' });
  addSite(s, u.userId, { siteId: 's1', name: 'meu' });
  const site = s.sites.get('s1'); site.storageUsed = 123; s.save();
  s.close();
  s = open(file);
  assert.equal(s.users.get('a@x.com').name, 'Ana');
  assert.equal(s.sites.get('s1').storageUsed, 123);
  assert.equal(s.users.get('a@x.com').plan, 'free');
});

test('saldo é espelho do banco e somente leitura; crédito é idempotente por ref', () => {
  const s = open(tmpDbFile());
  const u = addUser(s);
  assert.equal(u.balance, 0);
  assert.throws(() => { u.balance = 999; }, /somente leitura/);
  assert.deepEqual({ ...s.credit(u.userId, 2.5, 'stripe:cs_1') }.applied, true);
  const dup = s.credit(u.userId, 2.5, 'stripe:cs_1'); // retry do Stripe
  assert.equal(dup.applied, false);
  assert.equal(u.balance, 2.5);
  assert.throws(() => s.credit(u.userId, -1, 'x'), /inválido/);
  assert.throws(() => s.credit('nao-existe', 1, 'y'), /não existe/);
  assert.equal(s.db.prepare('SELECT COUNT(*) n FROM ledger').get().n, 1);
});

test('saveDB do web NÃO sobrescreve saldo/plano/status alterados por outro processo', () => {
  const file = tmpDbFile();
  const web = open(file);
  const u = addUser(web); const site = addSite(web, u.userId);
  const worker = open(file, { loadMaps: false }); // "outro processo"
  worker.credit(u.userId, 5, 'solana:p1', { plan: 'pro' });
  worker.db.prepare("UPDATE sites SET status='frozen', frozen_at='2026-01-01T00:00:00Z' WHERE site_id=?").run(site.siteId);
  u.name = 'Mudou'; site.storageUsed = 10; web.save();   // web grava o JSON
  assert.equal(u.balance, 5);
  assert.equal(u.plan, 'pro');
  assert.equal(site.status, 'frozen');
  assert.equal(site.frozenAt, '2026-01-01T00:00:00Z');
  assert.equal(worker.db.prepare('SELECT balance_nano FROM users').get().balance_nano, 5e9);
});

test('site apagado por outro processo não é ressuscitado pelo saveDB', () => {
  const file = tmpDbFile();
  const web = open(file); const u = addUser(web); const site = addSite(web, u.userId, { siteId: 'gone' });
  open(file, { loadMaps: false }).db.prepare('DELETE FROM sites WHERE site_id=?').run('gone');
  site.storageUsed = 1; web.save();
  assert.equal(web.sites.has('gone'), false);
  assert.equal(web.db.prepare('SELECT COUNT(*) n FROM sites').get().n, 0);
});

test('delete() no Map apaga a linha; e-mail duplicado é recusado pelo banco', () => {
  const s = open(tmpDbFile());
  const u = addUser(s, { email: 'dup@x.com' });
  assert.throws(() => addUser(s, { email: 'dup@x.com', userId: 'outro' }), /UNIQUE/);
  s.users.delete('dup@x.com');
  assert.equal(s.db.prepare('SELECT COUNT(*) n FROM users').get().n, 0);
});

test('queda no meio de uma transação não deixa estado pela metade', () => {
  const s = open(tmpDbFile()); const u = addUser(s);
  assert.throws(() => s.tx(() => { s.creditInTx(u.userId, 1, 'a'); throw new Error('crash'); })());
  assert.equal(u.balance, 0);
  assert.equal(s.db.prepare('SELECT COUNT(*) n FROM ledger').get().n, 0);
});

test('lease: só um dono por vez; vencida pode ser retomada', () => {
  const db = openDatabase(':memory:'); runMigrations(db, migrationsDir, () => {});
  assert.equal(acquireLease(db, 'j', 'A', 60000), true);
  assert.equal(acquireLease(db, 'j', 'B', 60000), false);
  assert.equal(acquireLease(db, 'j', 'A', 60000), true);
  releaseLease(db, 'j', 'A');
  assert.equal(acquireLease(db, 'j', 'B', 1), true);
  return new Promise((r) => setTimeout(() => { assert.equal(acquireLease(db, 'j', 'C', 60000), true); r(); }, 10));
});
