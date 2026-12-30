import { spawnSync } from 'node:child_process';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { acquireLock, hasFileError, writeAtomic } from '../registry.js';

const field = z.string().trim().min(1);
const schema = z.object({
  oauth_client: z.unknown().optional(), active_account: z.email().optional(), rclone_config: z.string().optional(),
  accounts: z.record(z.email(), z.object({ email: z.email(), scopes: z.array(z.string()), access_token: field,
    refresh_token: field, expires_at: z.number(), updated_at: z.string() })),
});
export type Secrets = z.infer<typeof schema>;
const protectedValues = new Set<string>();
export function protect(...values: (string | undefined)[]) {
  for (const value of values) {
    if (!value) continue;
    protectedValues.delete(value);
    protectedValues.add(value);
    if (protectedValues.size > 256) protectedValues.delete(protectedValues.values().next().value!);
  }
}

export function redactSecrets(text: string) {
  const registered = [...protectedValues].sort((left, right) => right.length - left.length);
  for (const secret of registered) text = text.replaceAll(secret, '[redacted]');
  for (let depth = 0; depth < 3; depth++) {
    text = text.replace(/(?:%[\da-f]{2})+/gi, encoded => Buffer.from(encoded.replaceAll('%', ''), 'hex').toString());
  }
  for (const secret of registered) text = text.replaceAll(secret, '[redacted]');
  return text.replace(/(https?:\/\/)[^/\s@]+@/gi, '$1[redacted]@')
    .replace(/unauthorized[_-]?redirect[_-]?uri.*/gi, '[redacted]')
    .replace(/(?<![A-Za-z0-9_-])(?:ya29\.[A-Za-z0-9._-]+|1\/\/[A-Za-z0-9._-]+|GOCSPX-[A-Za-z0-9._-]+|\d{6,}-[\w-]+\.apps\.googleusercontent\.com)/g, '[redacted]')
    .replace(/bearer[\s+]+[^\s"',;]+/gi, '[redacted]')
    .replace(/\b(?:access[_-]?token|refresh[_-]?token|client[_-]?secret|client[_-]?id|(?:x-)?colab-runtime-proxy-token|x-goog-colab-token|xsrf(?:[_-]?token)?|nbh|token|code_verifier|code|state)\b["'\s+]*[:=][\s+]*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s"',;}]+)/gi, '[redacted]')
    .replace(/[^\s"'<>@]+@[^\s"'<>@]+/g, '[redacted]');
}

export function dpapi(input: Buffer, decrypt: boolean) {
  const script = `$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security;
    $data=[Convert]::FromBase64String([Console]::In.ReadToEnd());
    $result=[System.Security.Cryptography.ProtectedData]::${decrypt ? 'Unprotect' : 'Protect'}($data,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser);
    [Console]::Out.Write([Convert]::ToBase64String($result))`;
  const executable = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const result = spawnSync(executable, ['-NoProfile', '-NonInteractive', '-Command', script], {
    input: input.toString('base64'), encoding: 'utf8', windowsHide: true, timeout: 15000, maxBuffer: 8 << 20,
  });
  if (result.status !== 0 || !result.stdout || !/^[A-Za-z0-9+/]+=*$/.test(result.stdout)) throw new Error('DPAPI failed.');
  return Buffer.from(result.stdout, 'base64');
}

export class ColabSecretStore {
  private readonly path: string;
  constructor(private directory: string, private platform = process.platform, private crypt = dpapi) {
    this.path = join(directory, 'colab_secrets.json');
  }

  private validate(input: unknown) {
    const data = schema.parse(input);
    const legacy = z.object({ client_id: z.string(), client_secret: z.string() }).safeParse(data.oauth_client);
    protect(legacy.data?.client_secret, legacy.data?.client_id, data.rclone_config);
    for (const account of Object.values(data.accounts)) protect(account.access_token, account.refresh_token, account.email);
    return data;
  }

  async read(): Promise<Secrets> {
    let raw: string;
    try { raw = await readFile(this.path, 'utf8'); }
    catch (error) {
      if (hasFileError(error, 'ENOENT')) return { accounts: {} };
      throw new Error('Colab secrets unavailable.');
    }
    try {
      const value = JSON.parse(raw);
      return this.validate(this.platform === 'win32' ? JSON.parse(this.crypt(Buffer.from(value.dpapi, 'base64'), true).toString()) : value);
    } catch { throw new Error('Cannot decrypt or validate Colab secrets.'); }
  }

  async update(change: (data: Secrets) => void) {
    await mkdir(this.directory, { recursive: true });
    const path = this.path + '.lock';
    const lock = await acquireLock(path);
    try {
      await lock.writeFile(`${process.pid}\n`);
      const data = await this.read();
      change(data);
      let json = JSON.stringify(this.validate(data));
      if (this.platform === 'win32') {
        const encrypted = this.crypt(Buffer.from(json), false);
        if (!encrypted.length || encrypted.equals(Buffer.from(json))) throw new Error();
        json = JSON.stringify({ dpapi: encrypted.toString('base64') });
      }
      await writeAtomic(this.path, json, 0o600);
    } catch (error) {
      if (error instanceof Error && error.name === 'ColabError') throw error;
      throw new Error('Cannot update protected Colab secrets.');
    }
    finally { await lock.close(); await rm(path, { force: true }); }
  }
}
