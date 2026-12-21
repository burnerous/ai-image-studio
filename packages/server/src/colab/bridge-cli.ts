import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isProxyUrl } from '../httpUrl.js';
import { ColabError } from './protocol.js';
import { protect } from './secrets.js';

export const UV_INSTALL_COMMAND = process.platform === 'win32'
  ? 'powershell -ExecutionPolicy ByPass -c "irm https://astral.sh/uv/install.ps1 | iex"'
  : 'curl -LsSf https://astral.sh/uv/install.sh | sh';
export const COLAB_CLI_SPEC = 'google-colab-cli>=0.8.1,<1.0.0';

type RunOptions = { proxyUrl?: string; signal?: AbortSignal; timeoutMs?: number };
export interface ColabBridge {
  checkUv(): Promise<{ available: boolean; installCommand: string }>;
  readonly warmed: boolean;
  run<T>(command: string, payload: Record<string, unknown>, options?: RunOptions): Promise<T>;
}

export function resolveBridgeScriptPath() {
  const override = process.env.STUDIO_COLAB_BRIDGE_SCRIPT;
  if (override && existsSync(override)) return override;
  for (const root of ['../../workers/', '../../../workers/', '../../../plugin-bundle/workers/', '../../../../plugin-bundle/workers/']) {
    const path = fileURLToPath(new URL(root + 'colab_bridge.py', import.meta.url));
    if (existsSync(path)) return path;
  }
  throw new ColabError('BRIDGE_MISSING');
}

function registerTokens(value: unknown) {
  if (!value || typeof value !== 'object') return;
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === 'string' && ['access_token', 'refresh_token', 'token', 'xsrf_token'].includes(key)) protect(item);
    else registerTokens(item);
  }
}

export function createUvColabBridge({ executable = 'uv', scriptPath }: { executable?: string; scriptPath?: string } = {}): ColabBridge {
  let available = false, warmed = false;
  function invoke(args: string[], input: string, { proxyUrl, signal, timeoutMs = 120000 }: RunOptions) {
    if (signal?.aborted) throw new ColabError('ABORTED');
    const env: NodeJS.ProcessEnv = { ...process.env, PYTHONUTF8: '1', UV_NO_PROGRESS: '1' };
    if (proxyUrl) {
      if (!isProxyUrl(proxyUrl)) throw new ColabError('INVALID_PROXY');
      for (const name of ['HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy']) env[name] = proxyUrl;
    }
    return new Promise<string>((resolve, reject) => {
      const child = spawn(executable, args, { env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      let output = '';
      const fail = (code: string) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        reject(new ColabError(code));
      };
      const terminate = (code: string) => {
        fail(code);
        if (process.platform !== 'win32' || !child.pid) return child.kill();
        try {
          const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
          killer.once('error', () => child.kill());
          killer.once('exit', status => { if (status !== 0) child.kill(); });
        } catch { child.kill(); }
      };
      const abort = () => terminate('ABORTED');
      const timer = setTimeout(() => terminate('BRIDGE_TIMEOUT'), timeoutMs);
      signal?.addEventListener('abort', abort, { once: true });
      child.once('error', (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') {
          available = false;
          fail('UV_REQUIRED');
        } else fail('BRIDGE_FAILED');
      });
      child.stderr.resume();
      child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
      child.once('close', status => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        if (status === 0) resolve(output);
        else fail('BRIDGE_FAILED');
      });
      child.stdin.on('error', () => fail('BRIDGE_FAILED'));
      child.stdin.end(input);
    });
  }
  return {
    get warmed() { return warmed; },
    async checkUv() {
      if (!available) {
        try { await invoke(['--version'], '', { timeoutMs: 10000 }); available = true; }
        catch { return { available: false, installCommand: UV_INSTALL_COMMAND }; }
      }
      return { available, installCommand: UV_INSTALL_COMMAND };
    },
    async run<T>(command: string, payload: Record<string, unknown>, options: RunOptions = {}) {
      const output = await invoke(['run', '--with', COLAB_CLI_SPEC, 'python', '-X', 'utf8', scriptPath ?? resolveBridgeScriptPath(), command],
        JSON.stringify(payload), options);
      let response;
      try { response = JSON.parse(output); } catch { throw new ColabError('BRIDGE_FAILED'); }
      if (response?.ok !== true) {
        const xsrfToken = typeof response?.xsrf_token === 'string' ? response.xsrf_token : undefined;
        const detail = typeof response?.detail === 'string' ? response.detail : undefined;
        if (xsrfToken) protect(xsrfToken);
        throw new ColabError(response?.code || 'BRIDGE_FAILED', response?.status || 0, response?.consent_url, xsrfToken, detail);
      }
      registerTokens(response.data);
      available = warmed = true;
      return response.data as T;
    },
  };
}
