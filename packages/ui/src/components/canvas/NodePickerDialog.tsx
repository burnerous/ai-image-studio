import { Plus, Search } from 'lucide-react';
import { useEffect, useState } from 'react';
import { errorText } from '../../lib/client';
import type { StudioClient } from '../../lib/client';
import type { NodeCatalogEntry, NodeSearchResponse } from '../../lib/contracts';
import { Dialog, ErrorNotice } from '../ui';
import { portColor } from './layout';

export function NodePickerDialog({
  call,
  backendId,
  onPick,
  onClose,
}: {
  call: StudioClient;
  backendId: string;
  onPick: (entry: NodeCatalogEntry) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState('');
  const [result, setResult] = useState<NodeSearchResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      setLoading(true);
      setError('');
      void call('studio_canvas_search_nodes', {
        backendId,
        query: query.trim() || undefined,
        category: category || undefined,
        limit: 40,
      }, { signal: controller.signal })
        .then((res) => {
          if (!controller.signal.aborted) setResult(res);
        })
        .catch((err: unknown) => {
          if (!controller.signal.aborted) setError(errorText(err));
        })
        .finally(() => {
          if (!controller.signal.aborted) setLoading(false);
        });
    }, query ? 150 : 0);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [backendId, call, category, query]);

  return <Dialog title="搜索并添加节点" onClose={onClose}>
    <div className="canvas-picker">
      <div className="canvas-picker-search">
        <Search size={15} aria-hidden="true" />
        <input
          type="search"
          autoFocus
          value={query}
          placeholder="输入节点名称或类型（如 KSampler / Lora / Upscale）"
          onChange={(event) => setQuery(event.target.value)}
        />
      </div>

      {result?.offline && result.reason && (
        <p className="notice">{result.reason}</p>
      )}
      {error && <ErrorNotice>{error}</ErrorNotice>}

      {result && result.categories.length > 0 && (
        <div className="canvas-picker-cats" role="group" aria-label="节点分类筛选">
          <button
            type="button"
            className={`pill${category === '' ? ' is-active' : ''}`}
            aria-pressed={category === ''}
            onClick={() => setCategory('')}
          >全部</button>
          {result.categories.slice(0, 12).map((cat) => (
            <button
              key={cat}
              type="button"
              className={`pill${category === cat ? ' is-active' : ''}`}
              aria-pressed={category === cat}
              onClick={() => setCategory(cat === category ? '' : cat)}
            >{cat}</button>
          ))}
        </div>
      )}

      <div className="canvas-picker-list">
        {loading && !result ? (
          <p className="status muted" role="status">正在读取节点目录…</p>
        ) : result && result.items.length > 0 ? (
          result.items.map((entry) => (
            <button
              key={entry.class_type}
              type="button"
              className="canvas-picker-item"
              onClick={() => onPick(entry)}
            >
              <div className="canvas-picker-meta">
                <strong>{entry.display_name}</strong>
                <small>{entry.class_type} · {entry.category}</small>
                {entry.outputs.length > 0 && (
                  <div className="canvas-picker-outputs">
                    {entry.outputs.slice(0, 5).map((out, idx) => (
                      <span key={`${out.name}-${idx}`} style={{ borderColor: portColor(out.type) }}>{out.type}</span>
                    ))}
                  </div>
                )}
              </div>
              <Plus size={16} aria-hidden="true" />
            </button>
          ))
        ) : (
          <p className="muted">没有匹配的节点。</p>
        )}
      </div>
      {result && result.total > result.items.length && (
        <small className="muted">已显示前 {result.items.length} / {result.total} 个匹配节点，请输入关键词缩小范围。</small>
      )}
    </div>
  </Dialog>;
}
