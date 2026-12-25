import { useCallback, useEffect, useRef, useState } from 'react';
import { errorText } from './client';

interface Page<Item> {
  items: Item[];
  page: number;
  pageSize: number;
  total: number;
  hasMore?: boolean;
}

export function usePages<Item, Result extends Page<Item>>(
  fetch: (page: number, signal: AbortSignal) => Promise<Result>,
) {
  const [state, setState] = useState<{
    items: Item[]; page?: Result; loading: boolean; error?: string;
  }>({ items: [], loading: true });
  const active = useRef<AbortController | null>(null);

  const load = useCallback(async (page: number): Promise<boolean> => {
    active.current?.abort();
    const request = new AbortController();
    active.current = request;
    setState((prev) => ({ ...(page === 1 ? { items: [] } : prev), loading: true, error: undefined }));
    try {
      const result = await fetch(page, request.signal);
      if (request.signal.aborted) return false;
      setState((prev) => ({
        items: page === 1 ? result.items : [...prev.items, ...result.items], page: result, loading: false,
      }));
      return true;
    } catch (error) {
      if (!request.signal.aborted) setState((prev) => ({ ...prev, loading: false, error: errorText(error) }));
      return false;
    }
  }, [fetch]);

  useEffect(() => {
    void load(1);
    return () => active.current?.abort();
  }, [load]);
  const page = state.page;
  return {
    ...state,
    hasMore: page ? page.hasMore ?? (page.page * page.pageSize < page.total) : false,
    more: () => { if (!state.loading) void load((page?.page ?? 0) + 1); },
    refresh: () => load(1),
  };
}

export function useDebounced<T>(value: T, delay = 300) {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), delay);
    return () => clearTimeout(timer);
  }, [delay, value]);
  return settled;
}
