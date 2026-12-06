import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openStore } from '../store.js';
export const migrationsDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'migrations');
export const tmpDbFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hdb-')), 'h.sqlite');
export const open = (file, opts = {}) => openStore({ file, migrationsDir, log: () => {}, ...opts });
export function addUser(store, over = {}) {
  const id = over.userId || `u-${Math.random().toString(36).slice(2, 8)}`;
  const u = { userId: id, email: over.email || `${id}@x.com`, password: 'h', name: 'T', plan: 'free', balance: 0, createdAt: new Date(), ...over };
  store.users.set(u.email, u);
  return store.users.get(u.email);
}
export function addSite(store, userId, over = {}) {
  const id = over.siteId || `s-${Math.random().toString(36).slice(2, 8)}`;
  store.sites.set(id, { siteId: id, userId, name: id, status: 'ready', gatewayDomain: `${id}.t`, storageUsed: 0, lastRoutes: [], ...over });
  return store.sites.get(id);
}
