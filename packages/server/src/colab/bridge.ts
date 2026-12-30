import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { JupyterSession } from './protocol.js';

const limit = 64 << 20;
const chunk = 192 << 10;
const allowed = /^(?:GET \/(?:_studio_live|system_stats|prompt|queue|history(?:\/[\w.-]+)?|view|object_info(?:\/[\w.-]+)?)|POST \/(?:prompt|queue|history|interrupt|upload\/image))$/;
const CLIENT_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

// Lightweight background ComfyUI /ws watcher spawned on demand inside the Colab VM
// so ws_tunnel receives node-level progress and previews without blocking Jupyter execution.
const WS_WATCHER_SCRIPT = `import asyncio, base64, json, os, struct, sys, time
from pathlib import Path
CLIENT_ID = sys.argv[1] if len(sys.argv) > 1 and sys.argv[1] else 'studio-colab-watch'
LIVE = Path('/dev/shm/studio_comfy_live.json')
REC = Path('/content/.studio-ws-watch')
LEASE = Path('/dev/shm/studio_comfy_lease')
MY_TMP = Path(f'/dev/shm/.studio_comfy_live.{os.getpid()}.tmp')
def owns_watch():
    try:
        pid, born, cid = json.loads(REC.read_text(encoding='utf-8'))
        return pid == os.getpid() and cid == CLIENT_ID
    except Exception:
        return False
def lease_alive():
    try:
        ts = float(LEASE.read_text(encoding='utf-8').strip())
        return (time.time() - ts) < 90.0
    except Exception:
        return False
def save(state):
    if not owns_watch():
        return
    MY_TMP.write_text(json.dumps(state), encoding='utf-8')
    os.replace(MY_TMP, LIVE)
def blank_state(connected=False):
    return {
        'connected': connected,
        'client_id': CLIENT_ID,
        'running_prompt_id': None,
        'last_finished_prompt_id': None,
        'executing_node_id': None,
        'progress': None,
        'preview': None,
        'cached_nodes': [],
        'executed_nodes': [],
        'error': None,
        'updated_at': time.time(),
    }
def parse_preview(raw):
    if not isinstance(raw, (bytes, bytearray)) or len(raw) < 12:
        return None
    etype, second = struct.unpack('>II', raw[:8])
    meta_node, meta_pid = None, None
    if etype == 1:
        payload = raw[8:]
    elif etype == 4:
        if second > 65536 or 8 + second >= len(raw):
            return None
        try:
            meta = json.loads(raw[8:8+second].decode('utf-8'))
            if isinstance(meta, dict):
                meta_node = meta.get('display_node_id') or meta.get('node_id')
                meta_pid = meta.get('prompt_id')
        except Exception:
            pass
        payload = raw[8+second:]
    else:
        return None
    if not payload or len(payload) > 200000:
        return None
    if payload[:3] == b'\\xff\\xd8\\xff':
        mime = 'image/jpeg'
    elif payload[:8] == b'\\x89PNG\\r\\n\\x1a\\n':
        mime = 'image/png'
    elif payload[:4] == b'RIFF' and payload[8:12] == b'WEBP':
        mime = 'image/webp'
    else:
        return None
    return {'data_url': 'data:' + mime + ';base64,' + base64.b64encode(payload).decode('ascii'), 'node_id': meta_node if isinstance(meta_node, str) and meta_node else None, 'prompt_id': meta_pid if isinstance(meta_pid, str) and meta_pid else None}
async def main():
    import aiohttp
    for _ in range(40):
        if owns_watch():
            break
        time.sleep(0.05)
    state = blank_state(False)
    try:
        while owns_watch() and lease_alive():
            try:
                async with aiohttp.ClientSession() as session:
                    ws_url = 'ws://127.0.0.1:8188/ws?clientId=' + CLIENT_ID
                    async with session.ws_connect(ws_url, heartbeat=20) as ws:
                        state['connected'] = True
                        state['updated_at'] = time.time()
                        save(state)
                        while owns_watch() and lease_alive():
                            try:
                                msg = await asyncio.wait_for(ws.receive(), timeout=5.0)
                            except asyncio.TimeoutError:
                                continue
                            if msg.type in (aiohttp.WSMsgType.CLOSED, aiohttp.WSMsgType.CLOSING, aiohttp.WSMsgType.ERROR):
                                break
                            if msg.type == aiohttp.WSMsgType.BINARY:
                                if not state.get('running_prompt_id') or not state.get('executing_node_id'):
                                    continue
                                prev = parse_preview(msg.data)
                                if prev:
                                    if prev['prompt_id'] and prev['prompt_id'] != state.get('running_prompt_id'):
                                        continue
                                    state['preview'] = {'data_url': prev['data_url'], 'node_id': prev['node_id'] or state.get('executing_node_id'), 'prompt_id': prev['prompt_id'] or state.get('running_prompt_id'), 'updated_at': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())}
                                    state['updated_at'] = time.time()
                                    save(state)
                                continue
                            if msg.type != aiohttp.WSMsgType.TEXT:
                                continue
                            try:
                                payload = json.loads(msg.data)
                            except Exception:
                                continue
                            t = payload.get('type')
                            d = payload.get('data') or {}
                            pid = d.get('prompt_id')
                            if t == 'execution_start' and isinstance(pid, str) and pid:
                                state.update({'running_prompt_id': pid, 'executing_node_id': None, 'progress': None, 'preview': None, 'cached_nodes': [], 'executed_nodes': [], 'error': None})
                            elif t == 'execution_cached':
                                if isinstance(pid, str) and pid and pid != state.get('running_prompt_id'):
                                    state.update({'running_prompt_id': pid, 'cached_nodes': [], 'executed_nodes': [], 'preview': None, 'error': None})
                                nodes = [n for n in (d.get('nodes') or []) if isinstance(n, str)]
                                state['cached_nodes'] = list(dict.fromkeys(state['cached_nodes'] + nodes))[:500]
                                state['executed_nodes'] = list(dict.fromkeys(state['executed_nodes'] + nodes))[:500]
                            elif t == 'executing':
                                if isinstance(pid, str) and pid and pid != state.get('running_prompt_id'):
                                    state.update({'running_prompt_id': pid, 'cached_nodes': [], 'executed_nodes': [], 'preview': None, 'error': None})
                                node = d.get('node')
                                if isinstance(node, str) and node:
                                    prev = state.get('executing_node_id')
                                    if prev and prev != node and prev not in state['executed_nodes']:
                                        state['executed_nodes'] = (state['executed_nodes'] + [prev])[-500:]
                                    state['executing_node_id'] = node
                                    state['progress'] = None
                                elif node is None:
                                    prev = state.get('executing_node_id')
                                    if prev and prev not in state['executed_nodes']:
                                        state['executed_nodes'] = (state['executed_nodes'] + [prev])[-500:]
                                    state['last_finished_prompt_id'] = pid or state.get('running_prompt_id')
                                    state['running_prompt_id'] = None
                                    state['executing_node_id'] = None
                                    state['progress'] = None
                                    state['preview'] = None
                            elif t == 'executed' and isinstance(d.get('node'), str):
                                n = d['node']
                                if n not in state['executed_nodes']:
                                    state['executed_nodes'] = (state['executed_nodes'] + [n])[-500:]
                            elif t == 'progress' and isinstance(d.get('value'), (int, float)) and isinstance(d.get('max'), (int, float)) and d['max'] > 0:
                                state['progress'] = {'value': d['value'], 'max': d['max'], **({'node_id': d['node']} if isinstance(d.get('node'), str) else {})}
                            elif t in ('execution_success', 'execution_interrupted'):
                                prev = state.get('executing_node_id')
                                if prev and prev not in state['executed_nodes']:
                                    state['executed_nodes'] = (state['executed_nodes'] + [prev])[-500:]
                                state['last_finished_prompt_id'] = pid or state.get('running_prompt_id')
                                state['running_prompt_id'] = None
                                state['executing_node_id'] = None
                                state['progress'] = None
                                state['preview'] = None
                            elif t == 'execution_error':
                                state['last_finished_prompt_id'] = pid or state.get('running_prompt_id')
                                state['running_prompt_id'] = None
                                state['executing_node_id'] = None
                                state['progress'] = None
                                state['preview'] = None
                                state['error'] = {'prompt_id': pid, 'node_id': d.get('node_id'), 'node_type': d.get('node_type'), 'message': str(d.get('exception_message') or 'ComfyUI error')[:400]}
                            state['updated_at'] = time.time()
                            save(state)
                state = blank_state(False)
                try: save(state)
                except Exception: pass
                if owns_watch() and lease_alive():
                    await asyncio.sleep(2)
            except Exception:
                state = blank_state(False)
                try: save(state)
                except Exception: pass
                if owns_watch() and lease_alive():
                    await asyncio.sleep(2)
    finally:
        try: save(blank_state(False))
        except Exception: pass
        try:
            if MY_TMP.exists(): MY_TMP.unlink()
        except Exception:
            pass
asyncio.run(main())`;

function buildLivePollCode(clientId: string): string {
  return `import base64, json, os, subprocess, sys, time
from pathlib import Path
CLIENT_ID = ${JSON.stringify(clientId)}
LIVE = Path('/dev/shm/studio_comfy_live.json')
REC = Path('/content/.studio-ws-watch')
LEASE = Path('/dev/shm/studio_comfy_lease')
def _atomic_write(path, text):
    tmp = Path(f'/dev/shm/.studio_tmp_{os.getpid()}_{time.monotonic_ns()}.tmp') if str(path).startswith('/dev/shm/') else path.with_suffix('.tmp')
    tmp.write_text(text, encoding='utf-8')
    os.replace(tmp, path)
def _studio_live_alive(cid):
    if not REC.exists(): return False
    try:
        pid, born, saved_cid = json.loads(REC.read_text(encoding='utf-8'))
        if saved_cid != cid: return False
        fields = Path(f'/proc/{pid}/stat').read_text(encoding='utf-8').split()
        return fields[21] == born and fields[2] != 'Z'
    except Exception:
        return False
_atomic_write(LEASE, str(time.time()))
if not _studio_live_alive(CLIENT_ID):
    init = json.dumps({'connected': False, 'starting': True, 'client_id': CLIENT_ID, 'running_prompt_id': None, 'last_finished_prompt_id': None, 'executing_node_id': None, 'progress': None, 'preview': None, 'cached_nodes': [], 'executed_nodes': [], 'error': None, 'updated_at': time.time()})
    _atomic_write(LIVE, init)
    script = ${JSON.stringify(WS_WATCHER_SCRIPT)}
    proc = subprocess.Popen([sys.executable, '-c', script, CLIENT_ID], start_new_session=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        born = Path(f'/proc/{proc.pid}/stat').read_text(encoding='utf-8').split()[21]
        _atomic_write(REC, json.dumps([proc.pid, born, CLIENT_ID]))
    except Exception:
        try: proc.terminate()
        except Exception: pass
        print('STUDIO_HTTP ' + json.dumps([500, 'application/json']), flush=True)
        err = b'{"connected":false,"error":"watcher_ownership_failed"}'
        print('STUDIO_DATA ' + base64.b64encode(err).decode('ascii'), flush=True)
        print('STUDIO_END', len(err), flush=True)
        raise SystemExit(0)
data = LIVE.read_bytes() if LIVE.exists() else b'{"connected":false,"starting":true}'
print('STUDIO_HTTP ' + json.dumps([200, 'application/json']), flush=True)
print('STUDIO_DATA ' + base64.b64encode(data).decode('ascii'), flush=True)
print('STUDIO_END', len(data), flush=True)`;
}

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
    const [route, query = ''] = path.split('?');
    let liveClientId: string | undefined;
    if (method === 'GET' && route === '/_studio_live') {
      const requested = new URLSearchParams(query).get('clientId');
      if (requested !== null && !CLIENT_ID_RE.test(requested)) {
        response.writeHead(403).end();
        return;
      }
      liveClientId = requested ?? 'studio-colab-watch';
    }
    const code = liveClientId !== undefined
      ? buildLivePollCode(liveClientId)
      : `import base64, http.client, json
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
