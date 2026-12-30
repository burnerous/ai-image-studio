import { useApp } from '@modelcontextprotocol/ext-apps/react';
import {
  applyDocumentTheme, applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import type { App, McpUiHostCapabilities, McpUiHostContext } from '@modelcontextprotocol/ext-apps';
import { useEffect, useState } from 'react';
import { z } from 'zod';
import { parseHttpUrl } from '../../../server/src/httpUrl.js';
import { errorText, objectOf, StudioToolError } from './client';
import { syncHostAccentContrast, type StyleTarget } from './themeContrast';

type Surface = 'aux_pane' | 'global' | 'unknown';
export type SubmissionResult = 'sent' | 'unsupported' | 'failed';

function surfaceOf(context: McpUiHostContext | undefined): Surface {
  const extension = objectOf(context?.['com.google.antigravity/ui']);
  const entrypoint = context?.entrypoint ?? extension?.entrypoint;
  const surface = context?.surface ?? extension?.surface ?? objectOf(entrypoint)?.type ?? entrypoint;
  if (surface === 'global' || surface === 'aux_pane') return surface;
  if (context?.displayMode === 'fullscreen') return 'global';
  return 'unknown';
}

export function hostActions(capabilities: McpUiHostCapabilities | undefined, context?: McpUiHostContext) {
  const current = objectOf(context?.capabilities);
  const capability = (feature: 'message' | 'updateModelContext' | 'openLinks') =>
    current && Object.hasOwn(current, feature) ? current[feature] : capabilities?.[feature];
  const allowsText = (value: unknown) => {
    const modalities = objectOf(value);
    return value === true || (modalities !== undefined && (Object.keys(modalities).length === 0 || advertised(modalities.text)));
  };
  const contextUpdates = capability('updateModelContext');
  const attachText = allowsText(contextUpdates);
  const attachStructured = advertised(objectOf(contextUpdates)?.structuredContent);
  return {
    surface: surfaceOf(context), canMessage: allowsText(capability('message')),
    canOpenLinks: advertised(capability('openLinks')),
    canAttach: attachText || attachStructured, attachText, attachStructured,
  };
}

function advertised(value: unknown): boolean {
  return value === true || objectOf(value) !== undefined;
}

export function toFileUri(filePath: string): string {
  if (/^builtin:/i.test(filePath)) throw new Error('内置封面只能在工作台中预览。');
  const path = filePath.replaceAll('\\', '/');
  const drive = /^([a-z]):\/(.*)$/is.exec(path);
  const encode = (value: string) => value.split('/').map(encodeURIComponent).join('/');
  if (drive) return `file:///${drive[1].toLowerCase()}:/${encode(drive[2])}`;
  if (path.startsWith('//')) {
    const [host, ...segments] = path.slice(2).split('/');
    if (host && segments[0]) return `file://${encodeURIComponent(host)}/${encode(segments.join('/'))}`;
  } else if (path.startsWith('/')) {
    return `file://${encode(path)}`;
  }
  throw new Error('原图路径必须是绝对路径。');
}

function checkHostResult(result: unknown, message: string) {
  const record = objectOf(result);
  const code = objectOf(record?.error)?.code ?? record?.code;
  if (code === -32601 || record?.isError === true) {
    throw new StudioToolError(record?.error ? errorText(record.error) : message,
      typeof code === 'number' || typeof code === 'string' ? code : undefined);
  }
}

export function isUnsupportedAction(error: unknown): boolean {
  const code = objectOf(error)?.code;
  return code === -32601 || (typeof code === 'string' && [
    'CAPABILITY_NOT_SUPPORTED', 'METHOD_NOT_FOUND', 'UNSUPPORTED_METHOD', 'MESSAGE_NOT_SUPPORTED',
  ].includes(code.toUpperCase()));
}

type OpenLinkResult = { ok: true } | { ok: false; reason: 'invalid_url' | 'unsupported' | 'failed' };

export async function openExternalLink(url: string, app: Pick<App, 'openLink'> | null, canOpenLinks: boolean): Promise<OpenLinkResult> {
  if (!parseHttpUrl(url)) return { ok: false, reason: 'invalid_url' };
  if (!canOpenLinks || !app?.openLink) return { ok: false, reason: 'unsupported' };
  try {
    checkHostResult(await app.openLink({ url }), '宿主未能打开启动页。');
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: isUnsupportedAction(error) ? 'unsupported' : 'failed' };
  }
}

const auxPaneResult = z.looseObject({ isError: z.boolean().optional() });

export async function openOriginalInSidePane(app: Pick<App, 'request'>, filePath: string) {
  const unsupported = '当前宿主不支持在侧边栏打开原图。';
  try {
    const result = await app.request({
      method: 'com.google.antigravity/toggle-aux-pane',
      params: { tabType: 'fileView', uri: toFileUri(filePath) },
    }, auxPaneResult, { timeout: 10_000 });
    checkHostResult(result, '宿主未能打开原图。');
  } catch (error) {
    if (objectOf(error)?.code === -32601) throw new StudioToolError(unsupported, -32601);
    throw error;
  }
}

async function sendUserMessage(app: Pick<App, 'sendMessage'>, message: string, targetNew: boolean, failure: string) {
  type MessageParams = Parameters<App['sendMessage']>[0];
  const params: MessageParams & { _meta?: Record<string, unknown> } = {
    role: 'user', content: [{ type: 'text', text: message }],
    ...(targetNew ? { _meta: { 'com.google.antigravity/message': { target: 'new' } } } : {}),
  };
  checkHostResult(await app.sendMessage(params), failure);
}

export function sendOrder(app: Pick<App, 'sendMessage'>, message: string, surface: Surface, preferNew = false) {
  return sendUserMessage(app, message, surface === 'global' || preferNew, '宿主未能发送下单消息。');
}

export async function sendBackendAction(
  app: Pick<App, 'sendMessage'> | null, message: string, { surface, canMessage }: Pick<ReturnType<typeof hostActions>, 'surface' | 'canMessage'>,
): Promise<'sent' | 'unsupported'> {
  if (!canMessage || !app?.sendMessage) return 'unsupported';
  try {
    await sendUserMessage(app, message, surface === 'global', '宿主未能发送后端指令。');
    return 'sent';
  } catch (error) {
    if (isUnsupportedAction(error)) return 'unsupported';
    throw error;
  }
}

export async function attachOrder(
  app: Pick<App, 'updateModelContext'>,
  order: { message: string; payload: Record<string, unknown> },
  { attachText, attachStructured }: Pick<ReturnType<typeof hostActions>, 'attachText' | 'attachStructured'>,
) {
  checkHostResult(await app.updateModelContext({
    ...(attachText ? { content: [{ type: 'text' as const, text: order.message }] } : {}),
    ...(attachStructured ? { structuredContent: order.payload } : {}),
  }), '宿主未能附带配置。');
}

const appInfo = { name: 'AI Image Studio', version: '1.0.1' };
const capabilities = {};

type HostStyleVariables = NonNullable<NonNullable<McpUiHostContext['styles']>['variables']>;

export function syncHostThemeStyles(
  root: StyleTarget,
  context: Pick<McpUiHostContext, 'theme' | 'styles'> | undefined,
  appliedVars: Set<string>,
  applyVars: (vars: HostStyleVariables) => void = (vars) => applyHostStyleVariables(vars),
  applyTheme: (theme: NonNullable<McpUiHostContext['theme']>) => void = applyDocumentTheme,
) {
  if (context?.theme) applyTheme(context.theme);
  const variables = context?.styles?.variables;
  const varMap = (variables ?? {}) as Record<string, string | undefined>;
  for (const key of [...appliedVars]) {
    if (varMap[key] === undefined) {
      root.style.removeProperty(key);
      appliedVars.delete(key);
    }
  }
  if (variables) {
    applyVars(variables);
    for (const [key, value] of Object.entries(varMap)) {
      if (value !== undefined) appliedVars.add(key);
    }
  }
  return syncHostAccentContrast(root, {
    theme: context?.theme,
    variables: varMap,
  });
}

export function clearHostThemeStyles(root: StyleTarget, appliedVars: Set<string>) {
  for (const key of appliedVars) {
    root.style.removeProperty(key);
  }
  appliedVars.clear();
  root.style.removeProperty('--accent');
  root.style.removeProperty('--inverse');
}

export function useStudioHost() {
  const connection = useApp({ appInfo, capabilities, autoResize: false });
  const { app, isConnected } = connection;
  const [actions, setActions] = useState(() => hostActions(undefined));
  useEffect(() => {
    if (!app || !isConnected) return;
    const appliedVars = new Set<string>();
    const sync = () => {
      const context = app.getHostContext();
      setActions(hostActions(app.getHostCapabilities(), context));
      syncHostThemeStyles(document.documentElement, context, appliedVars);
    };
    app.addEventListener('hostcontextchanged', sync);
    sync();
    return () => {
      app.removeEventListener('hostcontextchanged', sync);
      clearHostThemeStyles(document.documentElement, appliedVars);
    };
  }, [app, isConnected]);
  return { ...connection, actions };
}
