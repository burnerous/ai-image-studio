import { createHash, randomBytes, randomUUID } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import tls from 'node:tls';
import type { Duplex } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';

export const agent = { 'X-Colab-Client-Agent': 'colab-cli' };
export const authHeaders = (token: string) => ({ ...agent, Authorization: `Bearer ${token}`, 'X-Colab-Runtime-Proxy-Token': token });
const maxFrame = 8 << 20;
const decoder = new TextDecoder('utf8', { fatal: true });

function frame(opcode: number, body: Buffer) {
  const size = body.length;
  if (size > maxFrame) throw new Error('WebSocket message too large.');
  const offset = size < 126 ? 2 : size <= 65535 ? 4 : 10;
  const packet = Buffer.alloc(offset + 4 + size);
  packet[0] = 128 | opcode;
  packet[1] = 128 | (offset === 2 ? size : offset === 4 ? 126 : 127);
  if (offset === 4) packet.writeUInt16BE(size, 2);
  if (offset === 10) packet.writeBigUInt64BE(BigInt(size), 2);
  randomBytes(4).copy(packet, offset);
  for (let index = 0; index < size; index++) packet[offset + 4 + index] = body[index] ^ packet[offset + index % 4];
  return packet;
}

function decode(payload: Buffer, binary: boolean) {
  if (binary) {
    const count = payload.readUInt32BE();
    const start = (count + 1) * 4;
    if (!count || start >= payload.length || payload.readUInt32BE(4) !== start) throw new Error();
    for (let offset = 8; offset < start; offset += 4) {
      const next = payload.readUInt32BE(offset);
      if (next < payload.readUInt32BE(offset - 4) || next > payload.length) throw new Error();
    }
    payload = payload.subarray(start, count > 1 ? payload.readUInt32BE(8) : undefined);
  }
  return JSON.parse(decoder.decode(payload));
}

export const DEFAULT_KEEPALIVE_MS = 25_000;

export class Channel {
  private pending: Buffer = Buffer.alloc(0);
  private fragments: Buffer[] = [];
  private bytes = 0;
  private kind = 0;
  private heartbeat?: ReturnType<typeof setInterval>;
  closed = false;
  receive?: (message: unknown) => void;
  disconnected?: () => void;
  constructor(private socket: Duplex, readonly session: string, head: Buffer, keepaliveMs = DEFAULT_KEEPALIVE_MS) {
    if ('setKeepAlive' in socket && typeof socket.setKeepAlive === 'function') socket.setKeepAlive(true, 15_000);
    socket.on('error', () => this.close()).on('close', () => this.close()).on('end', () => this.close());
    socket.on('data', data => this.parse(data));
    if (keepaliveMs > 0) {
      this.heartbeat = setInterval(() => {
        if (this.closed || !this.socket.writable) return;
        try { this.socket.write(frame(9, Buffer.alloc(0))); }
        catch { this.close(); }
      }, keepaliveMs);
      this.heartbeat.unref();
    }
    if (head.length) this.parse(head);
  }
  send(message: unknown) {
    if (this.closed) throw new Error('Jupyter disconnected.');
    this.socket.write(frame(1, Buffer.from(JSON.stringify(message))));
  }
  close(reason = Buffer.alloc(0) as Buffer) {
    if (this.closed) return;
    this.closed = true;
    if (this.heartbeat) {
      clearInterval(this.heartbeat);
      this.heartbeat = undefined;
    }
    if (this.socket.writable) this.socket.end(frame(8, reason));
    setTimeout(() => this.socket.destroy(), 500).unref();
    this.disconnected?.();
  }
  private parse(data: Buffer) {
    this.pending = Buffer.concat([this.pending, data]);
    try {
      while (!this.closed && this.pending.length >= 2) {
        const packet = this.pending;
        const final = Boolean(packet[0] & 128);
        const opcode = packet[0] & 15;
        const length = packet[1];
        if (packet[0] & 112 || length & 128 || (opcode >= 8 && (!final || length > 125))) throw new Error();
        const offset = length < 126 ? 2 : length === 126 ? 4 : 10;
        if (packet.length < offset) return;
        const size = offset === 2 ? length : offset === 4 ? packet.readUInt16BE(2) : Number(packet.readBigUInt64BE(2));
        if (size > maxFrame || (offset === 4 && size < 126) || (offset === 10 && size <= 65535)) throw new Error();
        if (packet.length < offset + size) return;
        const body = packet.subarray(offset, offset + size);
        this.pending = packet.subarray(offset + size);
        if (opcode === 8) {
          if (size === 1) throw new Error();
          if (size) {
            const code = body.readUInt16BE();
            if (code < 1000 || [1004, 1005, 1006].includes(code) || (code > 1014 && code < 3000) || code >= 5000) throw new Error();
            decoder.decode(body.subarray(2));
          }
          return this.close(body);
        }
        if (opcode === 9) { this.socket.write(frame(10, body)); continue; }
        if (opcode === 10) continue;
        if (opcode > 2 || Boolean(opcode) === Boolean(this.kind)) throw new Error();
        this.kind ||= opcode;
        this.bytes += size;
        if (this.bytes > maxFrame || this.fragments.length >= 8192) throw new Error();
        this.fragments.push(body);
        if (final) {
          const message = decode(Buffer.concat(this.fragments), this.kind === 2);
          this.kind = this.bytes = 0;
          this.fragments = [];
          this.receive?.(message);
        }
      }
    } catch { this.close(Buffer.from([3, 234])); }
  }
}

class PermanentFailure extends Error {}

async function connectProxy(proxy: URL, target: URL, signal: AbortSignal) {
  const authority = `${target.hostname}:${target.port || (target.protocol === 'https:' ? '443' : '80')}`;
  return new Promise<Duplex>((resolve, reject) => {
    const client = proxy.protocol === 'https:' ? https : http;
    const request = client.request(proxy, { method: 'CONNECT', path: authority, headers: { Host: authority }, signal });
    request.once('error', reject).once('connect', (response, socket, head) => {
      if (response.statusCode !== 200 || head.length) { socket.destroy(); reject(new PermanentFailure()); }
      else resolve(socket);
    }).end();
  });
}

export function resolveProxyUrl(url: URL, proxy?: string): string | undefined {
  if (url.hostname === '127.0.0.1' || url.hostname === 'localhost') return undefined;
  return proxy || process.env.HTTPS_PROXY || process.env.https_proxy || undefined;
}

function tlsIdentity(hostname: string): { host: string; servername?: string } {
  const host = hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
  return isIP(host) ? { host } : { host, servername: host };
}

export async function requestViaProxy(address: string, options: {
  method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal;
}, proxy: string): Promise<{ status: number; ok: boolean; text: string }> {
  const target = new URL(address);
  const secure = target.protocol === 'https:';
  const client = secure ? https : http;
  const identity = secure ? tlsIdentity(target.hostname) : undefined;
  const { method, headers, body, signal = AbortSignal.timeout(30000) } = options;
  const tunnel = await connectProxy(new URL(proxy), target, signal);
  const requestHeaders: Record<string, string> = { Host: target.host };
  for (const [key, value] of Object.entries(headers ?? {})) {
    if (key.toLowerCase() !== 'host') requestHeaders[key] = value;
  }
  try {
    return await new Promise<{ status: number; ok: boolean; text: string }>((resolve, reject) => {
      const request = client.request(target, {
        method, headers: requestHeaders, signal, defaultPort: secure ? 443 : 80,
        ...(identity?.servername && { servername: identity.servername }),
        createConnection: () => secure ? tls.connect({ socket: tunnel, ...identity }) : tunnel,
      }, response => {
        const status = response.statusCode ?? 0;
        response.once('error', reject);
        if (status >= 300 && status < 400) {
          response.destroy();
          reject(new Error('Unexpected redirect'));
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        response.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > 2 * 1024 * 1024) response.destroy(new Error('Response too large'));
          else chunks.push(chunk);
        });
        response.once('end', () => resolve({ status, ok: status >= 200 && status < 300, text: Buffer.concat(chunks).toString('utf8') }));
      });
      request.once('error', reject).end(body);
    });
  } finally { tunnel.destroy(); }
}

async function upgrade(url: URL, token: string, proxy: string | undefined, signal: AbortSignal) {
  const secure = url.protocol === 'https:';
  const client = secure ? https : http;
  const identity = secure ? tlsIdentity(url.hostname) : undefined;
  const tunnel = proxy ? await connectProxy(new URL(proxy), url, signal) : undefined;
  const key = randomBytes(16).toString('base64');
  const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  return new Promise<Channel>((resolve, reject) => {
    const request = client.request(url, {
      signal, defaultPort: secure ? 443 : 80, ...(identity?.servername && { servername: identity.servername }),
      ...(tunnel && { createConnection: () => secure ? tls.connect({ socket: tunnel, ...identity }) : tunnel }),
      headers: { ...authHeaders(token), Origin: url.origin, Host: url.host, Connection: 'Upgrade', Upgrade: 'websocket',
        'Sec-WebSocket-Key': key, 'Sec-WebSocket-Version': '13' },
    });
    request.once('error', reject).once('response', response => {
      response.destroy();
      const status = response.statusCode ?? 0;
      reject(status >= 500 || [408, 429].includes(status) ? new Error() : new PermanentFailure());
    }).once('upgrade', (response, socket, head) => {
      const headers = response.headers;
      if (response.statusCode !== 101 || headers.upgrade?.toLowerCase() !== 'websocket' ||
          !/\bupgrade\b/i.test(headers.connection ?? '') || headers['sec-websocket-accept'] !== accept ||
          headers['sec-websocket-extensions'] || headers['sec-websocket-protocol']) {
        socket.destroy(); reject(new PermanentFailure()); return;
      }
      resolve(new Channel(socket, url.searchParams.get('session_id')!, head));
    }).end();
  }).catch(error => { tunnel?.destroy(); throw error; });
}

export async function connectChannel(address: string, token: string, proxy?: string, signal = new AbortController().signal) {
  const url = new URL(address);
  if (url.username || url.password || url.hash || !(url.protocol === 'https:' ||
    (url.protocol === 'http:' && url.hostname === '127.0.0.1'))) throw new Error('Invalid runtime URL.');
  url.searchParams.set('session_id', randomUUID());
  url.searchParams.set('colab-runtime-proxy-token', token);
  const proxyUrl = resolveProxyUrl(url, proxy);
  for (let attempt = 1; ; attempt++) {
    try { return await upgrade(url, token, proxyUrl, AbortSignal.any([signal, AbortSignal.timeout(20000)])); }
    catch (error) {
      if (error instanceof PermanentFailure || attempt === 3 || signal.aborted) throw new Error('WebSocket handshake failed.');
      await sleep(200 * attempt, undefined, { signal });
    }
  }
}
