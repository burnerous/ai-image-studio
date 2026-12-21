import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { z } from 'zod';
import type { ColabBridge } from './bridge-cli.js';
import { ColabError } from './protocol.js';
import { ColabSecretStore, protect } from './secrets.js';

type PendingLogin = {
  state: string; verifier: string; redirect_uri: string; includeDrive: boolean; proxyUrl?: string;
  expires: number; close: () => void; busy: boolean;
};

export class ColabLogin {
  private login?: PendingLogin;
  constructor(protected secrets: ColabSecretStore, protected bridge: ColabBridge) {}
  get authorizing() { return Boolean(this.login); }
  cancelLogin() {
    this.login?.close();
    this.login = undefined;
  }
  async beginLogin(includeDrive = true, proxyUrl?: string) {
    if (!(await this.bridge.checkUv()).available) throw new ColabError('UV_REQUIRED');
    this.cancelLogin();
    const state = randomBytes(32).toString('base64url');
    const verifier = randomBytes(48).toString('base64url');
    const server = createServer(async (request, response) => {
      response.setHeader('Cache-Control', 'no-store');
      response.setHeader('Referrer-Policy', 'no-referrer');
      try {
        if (request.method !== 'GET' || request.headers.host !== `127.0.0.1:${request.socket.localPort}` ||
            !request.url?.startsWith('/callback?') || this.login?.state !== state) throw new Error();
        await this.finishLogin(`http://${request.headers.host}${request.url}`, proxyUrl);
        response.end('Signed in. You can close this window.');
      } catch { response.writeHead(400).end('Sign-in failed. Return to Studio.'); }
    });
    let redirect_uri: string | undefined;
    try {
      await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
      const address = server.address();
      if (address && typeof address !== 'string') redirect_uri = `http://127.0.0.1:${address.port}/callback`;
    } catch { server.close(); }
    const duration = 600000;
    const timer = setTimeout(() => this.cancelLogin(), duration).unref();
    this.cancelLogin();
    const pending: PendingLogin = { state, verifier, includeDrive, proxyUrl, redirect_uri: '', expires: Date.now() + duration,
      busy: true, close() {
        clearTimeout(timer);
        if (server.listening) { server.close(); setTimeout(() => server.closeAllConnections(), 500).unref(); }
      } };
    this.login = pending;
    try {
      const result = await this.bridge.run<{ auth_url: string; redirect_uri: string }>('auth-url', {
        redirect_uri, state, code_verifier: verifier, include_drive_scope: includeDrive, mode: redirect_uri ? 'loopback' : 'remote',
      }, { proxyUrl, timeoutMs: 180000 });
      if (this.login !== pending) throw new ColabError('LOGIN_EXPIRED');
      pending.redirect_uri = result.redirect_uri;
      pending.busy = false;
      return { auth_url: result.auth_url, redirect_uri: result.redirect_uri, expires_at: new Date(pending.expires).toISOString() };
    } catch (error) {
      if (this.login === pending) this.cancelLogin();
      throw error;
    }
  }
  async completeLogin(input: string, proxyUrl?: string) { return this.finishLogin(input, proxyUrl); }
  private async finishLogin(input: string, proxyUrl?: string) {
    const login = this.login;
    if (!login || login.expires <= Date.now() || login.busy) throw new ColabError('LOGIN_EXPIRED');
    let code = input.trim();
    if (/^https?:/i.test(code)) {
      const url = new URL(code);
      if (url.origin + url.pathname !== login.redirect_uri || url.searchParams.get('state') !== login.state || url.searchParams.has('error')) {
        throw new ColabError('INVALID_CALLBACK');
      }
      code = url.searchParams.get('code') ?? '';
    }
    if (!code || /\s/.test(code)) throw new ColabError('INVALID_CALLBACK');
    login.busy = true;
    try {
      const tokens = await this.bridge.run<{ email: string; access_token: string; refresh_token?: string; expires_in: number; scopes: string[] }>(
        'exchange-code', { code, redirect_uri: login.redirect_uri, code_verifier: login.verifier, include_drive_scope: login.includeDrive },
        { proxyUrl: proxyUrl ?? login.proxyUrl });
      protect(tokens.access_token, tokens.refresh_token);
      const email = z.email().parse(tokens.email);
      await this.secrets.update(data => {
        if (this.login !== login) throw new Error();
        const refresh_token = tokens.refresh_token || data.accounts[email]?.refresh_token;
        if (!refresh_token) throw new Error();
        data.accounts[email] = { email, scopes: tokens.scopes, access_token: tokens.access_token, refresh_token,
          expires_at: Date.now() + tokens.expires_in * 1000, updated_at: new Date().toISOString() };
        data.active_account ??= email;
      });
      return { ok: true };
    } finally { if (this.login === login) this.cancelLogin(); }
  }
  async selectAccount(email: string) {
    await this.secrets.update(data => {
      if (!data.accounts[email]) throw new ColabError('LOGIN_REQUIRED');
      data.active_account = email;
    });
    return { ok: true };
  }
  async removeAccount(email: string) {
    await this.secrets.update(data => {
      delete data.accounts[email];
      if (data.active_account === email) delete data.active_account;
    });
    return { ok: true };
  }
}
