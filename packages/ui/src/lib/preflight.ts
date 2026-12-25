import { errorText } from './client';
import type { StudioClient } from './client';
import type { PreflightResult } from './contracts';

export interface PreflightViewState {
  running: boolean;
  result: PreflightResult | null;
  error: string;
  syncWarning: string;
}

export interface PreflightRunRequest {
  backendId: string;
  workflowId?: string;
  styleId: string | null;
  characters: string[];
}

export interface PreflightCallbacks {
  call: StudioClient;
  retryBootstrap: (options?: { silent?: boolean; forceNew?: boolean }) => Promise<boolean>;
  refreshCharacters: () => Promise<boolean>;
  onChange: (state: PreflightViewState) => void;
}

export function createPreflightCoordinator(callbacks: PreflightCallbacks) {
  let seq = 0;
  let disposed = false;
  let controller: AbortController | null = null;
  let state: PreflightViewState = { running: false, result: null, error: '', syncWarning: '' };

  const emit = (next: PreflightViewState) => {
    state = next;
    if (!disposed) callbacks.onChange(state);
  };

  const cancel = (clearView: boolean) => {
    seq++;
    controller?.abort();
    controller = null;
    if (clearView) emit({ running: false, result: null, error: '', syncWarning: '' });
    else if (state.running) emit({ ...state, running: false });
  };

  return {
    invalidate() {
      cancel(true);
    },
    clearResult() {
      emit({ ...state, result: null, syncWarning: '' });
    },
    clearError() {
      emit({ ...state, error: '' });
    },
    dispose() {
      disposed = true;
      seq++;
      controller?.abort();
      controller = null;
    },
    async run(request: PreflightRunRequest): Promise<void> {
      const ticket = ++seq;
      controller?.abort();
      const current = new AbortController();
      controller = current;
      emit({ running: true, result: null, error: '', syncWarning: '' });
      const isActive = () => !disposed && ticket === seq && !current.signal.aborted;
      try {
        const result = await callbacks.call('studio_preflight_backend', request, { signal: current.signal });
        if (!isActive()) return;
        emit({ running: false, result, error: '', syncWarning: '' });
        const refreshed = await callbacks.retryBootstrap({ silent: true, forceNew: true });
        if (!isActive()) return;
        if (!refreshed) {
          emit({ running: false, result, error: '', syncWarning: '远端清单已同步，但刷新工作台配置失败，请点击「重试刷新」。' });
          return;
        }
        const charsOk = await callbacks.refreshCharacters();
        if (!isActive()) return;
        if (!charsOk) {
          emit({ running: false, result, error: '', syncWarning: '远端清单已同步，但刷新本地角色同步状态失败，请重试刷新角色列表。' });
        }
      } catch (error) {
        if (!isActive()) return;
        emit({ running: false, result: null, error: errorText(error), syncWarning: '' });
      } finally {
        if (controller === current) controller = null;
      }
    },
  };
}
