import { randomUUID, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { hostname } from 'node:os';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { createMcpExpressApp } from '@modelcontextprotocol/sdk/server/express.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, isInitializeRequest, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { connectCommander, listDirectoryTool, readFileTool } from './commander.mjs';
import { cleanComputerName, computerNameHeader, decodeComputerName } from './device-config.mjs';
import { openKeyStore } from './keys.mjs';
import { getLanCertificate } from './lan-certificate.mjs';

const maxSessions = 64;
const idleTimeoutMs = 30 * 60_000;

function replyError(res, status, message, code = -32000) {
  res.status(status).json({ jsonrpc: '2.0', id: null, error: { code, message } });
}

export async function startDeviceServer(config) {
  const keys = openKeyStore(config.dataDirectory);
  const sessions = new Map();
  const computerName = cleanComputerName(hostname()) || 'DesktopReach';
  const app = createMcpExpressApp({ host: config.host, allowedHosts: [config.host] });
  app.disable('x-powered-by');
  let tls;
  if (config.tlsCert) {
    tls = { cert: await readFile(config.tlsCert), key: await readFile(config.tlsKey) };
  } else if (config.host !== '127.0.0.1') {
    tls = await getLanCertificate(config.dataDirectory, config.host);
  }
  const server = tls
    ? createHttpsServer({ cert: tls.cert, key: tls.key, minVersion: 'TLSv1.2' }, app)
    : createHttpServer(app);
  const publicCertificate = tls ? new X509Certificate(tls.cert).raw.toString('base64') : undefined;
  server.maxConnections = 128;
  server.requestTimeout = 20_000;
  const commander = await connectCommander(config);
  const fileTools = [readFileTool, listDirectoryTool];
  const fileHandlers = new Map([[readFileTool.name, commander.read], [listDirectoryTool.name, commander.list]]);
  let url;
  let stopping;

  async function openSession(key, req, res) {
    if (sessions.size >= maxSessions) return replyError(res, 503, '当前会话数已达上限');
    const id = randomUUID();
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => id,
      enableJsonResponse: true,
    });
    transport.onclose = () => sessions.delete(id);
    const session = {
      keyId: key.id,
      keyName: key.name,
      computerName: decodeComputerName(req.get(computerNameHeader)),
      address: req.socket.remoteAddress ?? '',
      transport,
      lastActive: Date.now(),
      streams: 0,
      reads: 0,
    };
    sessions.set(id, session);
    const mcp = new Server({ name: 'desktop-reach', title: computerName, version: '0.1.0' }, { capabilities: { tools: {} } });
    mcp.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: fileTools }));
    mcp.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      const handler = fileHandlers.get(request.params.name);
      if (!handler) {
        return { isError: true, content: [{ type: 'text', text: '设备未开放此工具' }] };
      }
      session.reads++;
      try {
        return await handler(request.params.arguments, extra.signal);
      } finally {
        session.reads--;
        session.lastActive = Date.now();
      }
    });
    try {
      await mcp.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } finally {
      if (!transport.sessionId) await transport.close();
    }
  }

  app.all('/mcp', async (req, res) => {
    res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    if (stopping) return replyError(res, 503, '设备服务正在关闭');
    const origin = req.get('origin');
    if (origin && origin !== url.origin) return replyError(res, 403, '请求来源未授权');
    const key = await keys.authenticate(req.get('authorization'));
    if (!key) {
      res.set('WWW-Authenticate', 'Bearer');
      return replyError(res, 401, '密钥无效或已撤销');
    }
    const id = req.get('mcp-session-id');
    if (id) {
      const session = sessions.get(id);
      if (!session || session.keyId !== key.id) return replyError(res, 404, '会话不存在');
      session.lastActive = Date.now();
      if (req.method === 'GET') {
        session.streams++;
        res.once('close', () => { session.streams--; });
      }
      return session.transport.handleRequest(req, res, req.body);
    }
    if (req.method === 'HEAD') return res.set(computerNameHeader, encodeURIComponent(computerName)).status(204).end();
    if (req.method === 'POST' && isInitializeRequest(req.body)) return openSession(key, req, res);
    return replyError(res, 400, '请先初始化会话', -32600);
  });
  app.use((error, _req, res, next) => {
    if (res.headersSent) return next(error);
    if (error.status === 400 || error.status === 413) return replyError(res, error.status, '请求体无效', -32600);
    return replyError(res, 500, '设备服务处理请求失败', -32603);
  });

  try {
    const listening = once(server, 'listening');
    server.listen(config.port, config.host);
    await listening;
    const scheme = tls ? 'https://' : 'http://';
    url = new URL(scheme + config.host + ':' + server.address().port + '/mcp');
  } catch (error) {
    await commander.close();
    throw error;
  }

  let sweep;
  const timer = setInterval(() => {
    if (sweep) return;
    sweep = Promise.allSettled([...sessions.values()].map(async ({ keyId, lastActive, transport }) => {
      if (Date.now() - lastActive >= idleTimeoutMs || !await keys.isActive(keyId)) await transport.close();
    })).finally(() => { sweep = undefined; });
  }, 1000).unref();

  function listControllers() {
    const controllers = new Map();
    for (const session of sessions.values()) {
      if (!session.transport.sessionId) continue;
      const { keyId, keyName, computerName, address, lastActive, streams, reads } = session;
      const identity = JSON.stringify([keyId, address, computerName]);
      const existing = controllers.get(identity);
      if (existing) {
        existing.lastActive = Math.max(existing.lastActive, lastActive);
        existing.connected ||= streams > 0;
        existing.reading ||= reads > 0;
      } else {
        controllers.set(identity, { keyName, computerName, address, lastActive, connected: streams > 0, reading: reads > 0 });
      }
    }
    return Array.from(controllers.values(), ({ lastActive, ...entry }) => ({
      ...entry, lastActiveAt: new Date(lastActive).toISOString(),
    }));
  }

  function close() {
    stopping ??= (async () => {
      clearInterval(timer);
      const closed = new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      await sweep;
      await Promise.allSettled([...sessions.values()].map(({ transport }) => transport.close()));
      server.closeAllConnections();
      try {
        await closed;
      } finally {
        await commander.close();
      }
    })();
    return stopping;
  }
  return { url, publicCertificate, listControllers, close };
}
