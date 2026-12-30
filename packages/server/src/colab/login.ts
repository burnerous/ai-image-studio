import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { z } from 'zod';
import type { ColabBridge } from './bridge-cli.js';
import { ColabError } from './protocol.js';
import { ColabSecretStore, protect } from './secrets.js';

type PendingLogin = {
  gen: number; state: string; verifier: string; redirect_uri: string; includeDrive: boolean; proxyUrl?: string; backendId?: string;
  expires: number; close: () => void; busy: boolean;
};

export class ColabLogin {
  private login?: PendingLogin;
  private loginGen = 0;
  constructor(protected secrets: ColabSecretStore, protected bridge: ColabBridge) {}
  protected nextLoginGen() { return ++this.loginGen; }
  protected isCurrentLoginGen(gen: number) { return gen === this.loginGen; }
  protected get pendingLoginBackendId() { return this.login?.backendId; }
  protected onLoginSuccess(_backendId: string | undefined, _gen: number): void | Promise<void> {}
  protected onLoginFailure(_backendId: string | undefined, _error: unknown, _source: 'begin' | 'loopback' | 'manual', _gen: number): void {}
  get authorizing() { return Boolean(this.login); }
  isAuthorizing(backendId?: string) {
    return Boolean(this.login && (!backendId || !this.login.backendId || this.login.backendId === backendId));
  }
  cancelLogin() {
    this.login?.close();
    this.login = undefined;
  }
  async beginLogin(includeDrive = true, proxyUrl?: string, backendId?: string, gen?: number) {
    const activeGen = gen ?? this.nextLoginGen();
    if (!(await this.bridge.checkUv()).available) throw new ColabError('UV_REQUIRED');
    if (!this.isCurrentLoginGen(activeGen)) throw new ColabError('LOGIN_EXPIRED');
    const state = randomBytes(32).toString('base64url');
    const verifier = randomBytes(48).toString('base64url');
    protect(state, verifier);
    let pending: PendingLogin | undefined;
    const server = createServer(async (request, response) => {
      response.setHeader('Cache-Control', 'no-store');
      response.setHeader('Referrer-Policy', 'no-referrer');
      const isCallback = request.url === '/callback' || Boolean(request.url?.startsWith('/callback?'));
      try {
        if (request.method !== 'GET' || request.headers.host !== `127.0.0.1:${request.socket.localPort}` ||
            !request.url?.startsWith('/callback?')) throw new ColabError('INVALID_CALLBACK');
        if (!pending || this.login !== pending || this.login.state !== state) throw new ColabError('LOGIN_EXPIRED');
        await this.finishLogin(`http://${request.headers.host}${request.url}`, proxyUrl, 'loopback', backendId);
        response.end('Signed in. You can close this window.');
      } catch (error) {
        if (isCallback) this.onLoginFailure(backendId, error, 'loopback', activeGen);
        response.writeHead(400).end('Sign-in failed. Return to Studio.');
      }
    });
    let redirect_uri: string | undefined;
    try {
      await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
      const address = server.address();
      if (address && typeof address !== 'string') redirect_uri = `http://127.0.0.1:${address.port}/callback`;
    } catch { server.close(); }
    if (!this.isCurrentLoginGen(activeGen)) {
      if (server.listening) { server.close(); setTimeout(() => server.closeAllConnections(), 500).unref(); }
      throw new ColabError('LOGIN_EXPIRED');
    }
    const duration = 600000;
    const timer = setTimeout(() => { if (this.login === pending) this.cancelLogin(); }, duration).unref();
    this.cancelLogin();
    pending = { gen: activeGen, state, verifier, includeDrive, proxyUrl, backendId, redirect_uri: '', expires: Date.now() + duration,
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
  async completeLogin(input: string, proxyUrl?: string, backendId?: string) {
    return this.finishLogin(input, proxyUrl, 'manual', backendId);
  }
  private async finishLogin(input: string, proxyUrl?: string, source: 'loopback' | 'manual' = 'manual', backendId?: string) {
    const login = this.login;
    if (login && backendId && login.backendId && backendId !== login.backendId) {
      throw new ColabError('LOGIN_EXPIRED');
    }
    const activeGen = login?.gen ?? this.loginGen;
    const targetBackendId = login?.backendId ?? backendId;
    try {
      if (!login || login.expires <= Date.now() || login.busy) throw new ColabError('LOGIN_EXPIRED');
      let code = input.trim();
      if (/^https?:/i.test(code)) {
        let url: URL;
        try { url = new URL(code); }
        catch { throw new ColabError('INVALID_CALLBACK'); }
        if (url.origin + url.pathname !== login.redirect_uri || url.searchParams.get('state') !== login.state) {
          throw new ColabError('INVALID_CALLBACK');
        }
        const oauthError = url.searchParams.get('error');
        if (oauthError) {
          if (this.login === login) this.cancelLogin();
          const safeErr = /^[a-z0-9_.-]{1,64}$/i.test(oauthError.trim()) ? oauthError.trim() : undefined;
          throw new ColabError('OAUTH_ERROR', 0, undefined, undefined, safeErr);
        }
        code = url.searchParams.get('code') ?? '';
      }
      if (!code || /\s/.test(code)) throw new ColabError('INVALID_CALLBACK');
      protect(code);
      login.busy = true;
      try {
        const tokens = await this.bridge.run<{ email: string; access_token: string; refresh_token?: string; expires_in: number; scopes: string[] }>(
          'exchange-code', { code, redirect_uri: login.redirect_uri, code_verifier: login.verifier, include_drive_scope: login.includeDrive },
          { proxyUrl: login.proxyUrl ?? proxyUrl });
        protect(tokens.access_token, tokens.refresh_token);
        const parsedEmail = z.email().safeParse(tokens.email);
        if (!parsedEmail.success) throw new ColabError('MISSING_REQUIRED_SCOPE', 0, undefined, undefined, 'missing: userinfo.email');
        const email = parsedEmail.data;
        try {
          await this.secrets.update(data => {
            if (this.login !== login) throw new ColabError('LOGIN_EXPIRED');
            const existing = data.accounts[email];
            const refresh_token = tokens.refresh_token || existing?.refresh_token;
            if (!refresh_token) throw new ColabError('MISSING_REFRESH_TOKEN');
            const scopes = tokens.refresh_token ? tokens.scopes : (existing?.scopes ?? tokens.scopes);
            data.accounts[email] = { email, scopes, access_token: tokens.access_token, refresh_token,
              expires_at: Date.now() + tokens.expires_in * 1000, updated_at: new Date().toISOString() };
            data.active_account ??= email;
          });
        } catch (error) {
          if (error instanceof ColabError) throw error;
          throw new ColabError('SECRETS_WRITE_FAILED');
        }
        await this.onLoginSuccess(targetBackendId, activeGen);
        return { ok: true };
      } finally { if (this.login === login) this.cancelLogin(); }
    } catch (error) {
      if (source === 'manual') this.onLoginFailure(targetBackendId, error, 'manual', activeGen);
      throw error;
    }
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
