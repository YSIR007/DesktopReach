import { randomBytes, X509Certificate } from 'node:crypto';
import { mkdir, readFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { isWithin, writeJsonFile } from './device-config.mjs';

async function createIdentity(host) {
  const { default: forge } = await import('node-forge');
  const { pki } = forge;
  const { publicKey, privateKey } = await promisify(pki.rsa.generateKeyPair)({ bits: 2048 });
  const certificate = pki.createCertificate();
  const now = Date.now();
  certificate.publicKey = publicKey;
  certificate.serialNumber = '01' + randomBytes(15).toString('hex');
  certificate.validity.notBefore = new Date(now - 5 * 60_000);
  certificate.validity.notAfter = new Date(now + 365 * 24 * 60 * 60_000);
  const subject = [{ name: 'commonName', value: 'DesktopReach ' + host }];
  certificate.setSubject(subject);
  certificate.setIssuer(subject);
  certificate.setExtensions([
    { name: 'basicConstraints', critical: true, cA: false },
    { name: 'keyUsage', critical: true, digitalSignature: true, keyEncipherment: true },
    { name: 'extKeyUsage', serverAuth: true },
    { name: 'subjectAltName', altNames: [{ type: 7, ip: host }] },
    { name: 'subjectKeyIdentifier' },
  ]);
  certificate.sign(privateKey, forge.md.sha256.create());
  return { cert: pki.certificateToPem(certificate), key: pki.privateKeyToPem(privateKey) };
}

async function readIdentity(path, host) {
  let contents;
  try {
    contents = await readFile(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  try {
    const { cert, key } = JSON.parse(contents);
    const certificate = new X509Certificate(cert);
    if (!certificate.checkIP(host) || typeof key !== 'string') throw new Error();
    return { cert, key, expiresAt: Date.parse(certificate.validTo) };
  } catch {
    throw new Error('本机局域网 HTTPS 证书无法读取。');
  }
}

export async function getLanCertificate(dataDirectory, host) {
  const directory = join(dataDirectory, 'tls');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const resolved = await realpath(directory);
  if (!isWithin(dataDirectory, resolved) || resolved === dataDirectory) {
    throw new Error('HTTPS 私钥必须保存在设备数据目录内。');
  }

  const path = join(resolved, host + '.tls.json');
  const existing = await readIdentity(path, host);
  if (existing?.expiresAt > Date.now()) return existing;

  const identity = await createIdentity(host);
  // 将证书和私钥一起原子写入，启动中断后也不会留下半套文件。
  try {
    await writeJsonFile(path, identity, { replace: existing !== null });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const saved = await readIdentity(path, host);
    if (saved) return saved;
    throw error;
  }
  return identity;
}
