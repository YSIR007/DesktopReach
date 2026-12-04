import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile, readdir, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { writeJsonFile } from './device-config.mjs';

const keyIdPattern = /^[0-9a-f]{32}$/;
const bearerPattern = /^Bearer[ \t]+(dr_([0-9a-f]{32})\.[A-Za-z0-9_-]{43})$/i;
const hash = (token) => createHash('sha256').update(token).digest();

export function isAccessToken(token) {
  return typeof token === 'string' && bearerPattern.test('Bearer ' + token);
}

export function openKeyStore(dataDirectory) {
  const directory = join(dataDirectory, 'keys');
  const pathFor = (id) => join(directory, id + '.json');

  async function findActive(id) {
    try {
      return JSON.parse(await readFile(pathFor(id), 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }

  return {
    async create(name) {
      if (typeof name !== 'string' || !name.trim() || name.length > 64) {
        throw new Error('密钥名称须包含 1 到 64 个字符');
      }
      const id = randomBytes(16).toString('hex');
      const token = 'dr_' + id + '.' + randomBytes(32).toString('base64url');
      const info = { id, name: name.trim(), createdAt: new Date().toISOString() };
      await writeJsonFile(pathFor(id), { ...info, digest: hash(token).toString('hex') });
      return { ...info, token };
    },
    async list() {
      const ids = (await readdir(directory))
        .filter((name) => name.endsWith('.json') && keyIdPattern.test(name.slice(0, -5)))
        .map((name) => name.slice(0, -5));
      const keys = await Promise.all(ids.map(findActive));
      return keys.filter(Boolean).map(({ id, name, createdAt }) => ({ id, name, createdAt }));
    },
    async revoke(id) {
      if (typeof id !== 'string' || !keyIdPattern.test(id)) throw new Error('密钥 ID 格式无效');
      try {
        await rename(pathFor(id), join(directory, id + '.revoked'));
      } catch (error) {
        if (error.code === 'ENOENT') throw new Error('密钥不存在或已撤销');
        throw error;
      }
    },
    async authenticate(header) {
      const match = typeof header === 'string' ? bearerPattern.exec(header) : null;
      if (!match) return null;
      const [, token, rawId] = match;
      const id = rawId.toLowerCase();
      const record = await findActive(id);
      if (!record || !/^[0-9a-f]{64}$/.test(record.digest)) return null;
      return timingSafeEqual(hash(token), Buffer.from(record.digest, 'hex')) ? { id, name: record.name } : null;
    },
    async isActive(id) {
      return Boolean(await findActive(id));
    },
  };
}
