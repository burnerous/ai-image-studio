import { ImageOff, X } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';
import { useThumbnails } from '../lib/thumbnails';
import type { ThumbnailQueue } from '../lib/thumbnails';

type Tab<Key extends string> = { id: Key; label: string; icon?: ReactNode };

export function Tabs<Key extends string>({ items, value, onChange, label, prefix, className = '' }: {
  items: readonly Tab<Key>[]; value: Key; onChange: (value: Key) => void; label: string; prefix: string; className?: string;
}) {
  function navigate(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    const last = items.length - 1;
    const next = {
      ArrowLeft: index === 0 ? last : index - 1, ArrowRight: index === last ? 0 : index + 1, Home: 0, End: last,
    }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    onChange(items[next].id);
    document.getElementById(`${prefix}-tab-${items[next].id}`)?.focus();
  }
  return <div role="tablist" aria-label={label} className={`tabs ${className}`}>
    {items.map(({ id, label, icon }, index) =>
      <button type="button" role="tab" key={id} id={`${prefix}-tab-${id}`} aria-selected={id === value}
        aria-controls={`${prefix}-panel-${id}`} tabIndex={id === value ? 0 : -1}
        onClick={() => onChange(id)} onKeyDown={(event) => navigate(event, index)}>{icon}{label}</button>)}
  </div>;
}

export function Field({ label, children, className = '' }: { label: ReactNode; children: ReactNode; className?: string }) {
  return <label className={`field ${className}`}><span className="field-label">{label}</span>{children}</label>;
}

export function SectionHeader({ title, children }: { title: string; children?: ReactNode }) {
  return <div className="section-head"><h2>{title}</h2>{children}</div>;
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="empty">{children}</p>;
}

export function ErrorNotice({ children }: { children: ReactNode }) {
  return <p className="notice error" role="alert">{children}</p>;
}

export function Thumb({ queue, path, width, version, fit = 'cover' }: {
  queue: ThumbnailQueue; path?: string | null; width?: number; version?: number; fit?: 'cover' | 'contain';
}) {
  const { ref, thumbnail } = useThumbnails(queue, path, width, version);
  const [failedUrl, setFailedUrl] = useState<string>();
  const url = thumbnail.url;
  return <div ref={ref} className={`thumb thumb-${fit}`} data-state={thumbnail.state}>
    {url && failedUrl !== url
      ? <img src={url} alt="" decoding="async" onError={() => setFailedUrl(url)} />
      : <ImageOff aria-hidden="true" size={19} strokeWidth={1.3} />}
  </div>;
}

export function Dialog({ title, onClose, children, drawer = false }: {
  title: string; onClose: () => void; children: ReactNode; drawer?: boolean;
}) {
  const id = useId();
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);
  return <dialog ref={ref} aria-labelledby={id} className={drawer ? 'drawer' : 'dialog'}
    onCancel={(event) => { event.preventDefault(); onClose(); }}>
    <div className="dialog-head"><h2 id={id}>{title}</h2>
      <button className="button icon-button" type="button" onClick={onClose} aria-label="关闭"><X size={17} /></button>
    </div>
    <div className="dialog-body">{children}</div>
  </dialog>;
}
