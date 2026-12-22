import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { JupyterSession } from './protocol.js';

const limit = 64 << 20;
const chunk = 192 << 10;
const allowed = /^(?:GET \/(?:system_stats|prompt|queue|history(?:\/[\w.-]+)?|view|object_info(?:\/[\w.-]+)?)|POST \/(?:prompt|queue|history|upload\/image))$/;

function unsafePath(path: string) {
  if (path.length > 8192 || /[\\#\r\n]/.test(path)) return true;
  const [route, query] = path.split(/\?(.*)/s);
  const unsafe = (value: string) => /[\\\x00-\x1f]|(?:^|\/)\.{1,2}(?:\/|$)|^(?:\/|[a-z]:)|%(?:25|2e|2f|5c)/i.test(value);
  return unsafe(route.slice(1)) || [...new URLSearchParams(query).values()].some(unsafe);
}

type SessionLike = Pick<JupyterSession, 'execute'>;
export type SessionSource = SessionLike | (() => SessionLike | undefined | Promise<SessionLike | undefined>);

async function relay(getSession: () => SessionLike | undefined | Promise<SessionLike | undefined>, request: IncomingMessage, response: ServerResponse) {
  const path = request.url ?? '';
  const method = request.method;
  const mime = request.headers['content-type'] ?? 'application/json';
  if (request.headers.host !== `127.0.0.1:${request.socket.localPort}` || request.headers.origin ||
      unsafePath(path) || !allowed.test(`${method} ${path.split('?')[0]}`) || mime.length > 512) {
    response.writeHead(403).end(); return;
  }
  if (Number(request.headers['content-length']) > limit) { response.writeHead(413).end(); return; }
  const session = await getSession();
  if (!session) { response.writeHead(503).end(); return; }
  const variable = '_studio_' + randomBytes(12).toString('hex');
  let size = 0, initialized = false;
  try {
    for await (const data of request) {
      size += data.length;
      if (method !== 'POST' || size > limit) { response.writeHead(413).end(); return; }
      for (let offset = 0; offset < data.length; offset += chunk) {
        const encoded = data.subarray(offset, offset + chunk).toString('base64');
        await session.execute(`import base64\n${initialized ? '' : `${variable}=bytearray()\n`}${variable}.extend(base64.b64decode('${encoded}'))`);
        initialized = true;
      }
    }
    let remainder = '', received = 0, ended = false;
    const code = `import base64, http.client, json
def studio_relay(body):
    conn = http.client.HTTPConnection('127.0.0.1', 8188, timeout=90)
    try:
        conn.request('${method}', ${JSON.stringify(path)}, body, {'Content-Type': ${JSON.stringify(mime)}})
        result = conn.getresponse()
        print('STUDIO_HTTP ' + json.dumps([result.status, result.getheader('Content-Type', 'application/octet-stream')]), flush=True)
        total = 0
        while True:
            block = result.read(${chunk})
            if not block: break
            total += len(block)
            if total > ${limit}: raise ValueError('Response too large')
            print('STUDIO_DATA ' + base64.b64encode(block).decode('ascii'), flush=True)
        print('STUDIO_END', total, flush=True)
    finally:
        conn.close()
studio_relay(${initialized ? `globals().pop('${variable}')` : 'None'})`;
    await session.execute(code, { timeout: 120000, stream(text, name) {
      if (name !== 'stdout') return;
      const lines = (remainder + text).split('\n');
      remainder = lines.pop()!;
      if (remainder.length > chunk * 2) throw new Error();
      for (const line of lines) {
        if (line.startsWith('STUDIO_HTTP ')) {
          const [status, type] = JSON.parse(line.slice(12));
          if (!Number.isInteger(status) || status < 200 || status > 599 || typeof type !== 'string') throw new Error();
          response.writeHead(status, { 'Content-Type': type, 'X-Content-Type-Options': 'nosniff' });
        } else if (line.startsWith('STUDIO_DATA ')) {
          const bytes = Buffer.from(line.slice(12), 'base64');
          received += bytes.length;
          if (!response.headersSent || ended || received > limit || response.destroyed) throw new Error();
          response.write(bytes);
        } else if (line === `STUDIO_END ${received}`) ended = true;
      }
    } });
    if (!ended || !response.headersSent) throw new Error();
    initialized = false;
    response.end();
  } finally {
    if (initialized) await session.execute(`del_studio = globals().pop('${variable}', None)\ndel del_studio`).catch(() => undefined);
  }
}

export async function createBridge(session: SessionSource) {
  const getSession = typeof session === 'function' ? session : () => session;
  const server = createServer((request, response) => {
    void relay(getSession, request, response).catch(() => {
      if (response.headersSent) response.destroy(); else response.writeHead(502).end();
    });
  });
  server.maxConnections = 16;
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Loopback unavailable.');
  return { url: `http://127.0.0.1:${address.port}`, close() { server.close(); server.closeAllConnections(); } };
}
