import { ImageOff, X } from 'lucide-react';
import { createContext, useCallback, useEffect, useId, useRef, useState } from 'react';
import type { KeyboardEvent, MouseEvent, ReactNode } from 'react';
import { MOTION_DURATION_MS, prefersReducedMotion, useGlideIndicator } from '../lib/motion';
import { useThumbnails } from '../lib/thumbnails';
import type { ThumbnailQueue } from '../lib/thumbnails';

export const FieldLabelContext = createContext<string | undefined>(undefined);

type Tab<Key extends string> = { id: Key; label: string; icon?: ReactNode };

export function Tabs<Key extends string>({ items, value, onChange, label, prefix, className = '' }: {
  items: readonly Tab<Key>[]; value: Key; onChange: (value: Key) => void; label: string; prefix: string; className?: string;
}) {
  const { containerRef, indicatorRef } = useGlideIndicator<HTMLDivElement>({
    activeKey: value,
    selector: '[aria-selected="true"]',
    mode: 'underline',
  });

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
  return <div ref={containerRef} role="tablist" aria-label={label} className={`tabs ${className}`}>
    <span ref={indicatorRef} className="tab-indicator" aria-hidden="true" />
    {items.map(({ id, label, icon }, index) =>
      <button type="button" role="tab" key={id} id={`${prefix}-tab-${id}`} aria-selected={id === value}
        aria-controls={`${prefix}-panel-${id}`} tabIndex={id === value ? 0 : -1}
        onClick={() => onChange(id)} onKeyDown={(event) => navigate(event, index)}>{icon}{label}</button>)}
  </div>;
}

export function HeroGlow({ active = true, children }: { active?: boolean; children: ReactNode }) {
  return <span className="hero-glow-shell" data-active={active ? 'true' : 'false'}>
    <span className="hero-glow-ring" aria-hidden="true"><span className="hero-glow-spinner" /></span>
    {children}
  </span>;
}

export function Field({ label, children, className = '', as = 'label' }: {
  label: ReactNode; children: ReactNode; className?: string; as?: 'label' | 'div';
}) {
  const labelId = useId();
  if (as === 'div') {
    return <div className={`field ${className}`}>
      <span id={labelId} className="field-label">{label}</span>
      <FieldLabelContext.Provider value={labelId}>{children}</FieldLabelContext.Provider>
    </div>;
  }
  return <label className={`field ${className}`}>
    <span id={labelId} className="field-label">{label}</span>
    <FieldLabelContext.Provider value={labelId}>{children}</FieldLabelContext.Provider>
  </label>;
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

export function Dialog({ title, onClose, children, drawer = false, closing }: {
  title: string; onClose: () => void; children: ReactNode; drawer?: boolean; closing?: boolean;
}) {
  const id = useId();
  const ref = useRef<HTMLDialogElement>(null);
  const [selfClosing, setSelfClosing] = useState(false);
  const closeTimerRef = useRef<number | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const managed = closing !== undefined;
  const isClosing = Boolean(closing) || selfClosing;

  useEffect(() => {
    const dialog = ref.current;
    if (dialog && !dialog.open) dialog.showModal();
    return () => {
      if (closeTimerRef.current !== null) window.clearTimeout(closeTimerRef.current);
      if (dialog?.open) dialog.close();
    };
  }, []);

  useEffect(() => {
    if (!closing && selfClosing && closeTimerRef.current === null) {
      setSelfClosing(false);
    }
  }, [closing, selfClosing]);

  // Make closing dialogs strictly inert so pointer/keyboard cannot activate buttons or forms mid-exit
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    dialog.inert = isClosing;
    if (isClosing && document.activeElement instanceof HTMLElement && dialog.contains(document.activeElement)) {
      document.activeElement.blur();
    }
  }, [isClosing]);

  const requestClose = useCallback(() => {
    if (isClosing) return;
    if (managed || prefersReducedMotion()) {
      onCloseRef.current();
      return;
    }
    setSelfClosing(true);
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      onCloseRef.current();
    }, MOTION_DURATION_MS);
  }, [isClosing, managed]);

  function onBackdropClick(event: MouseEvent<HTMLDialogElement>) {
    if (!isClosing && event.target === ref.current) requestClose();
  }

  return <dialog ref={ref} aria-labelledby={id} className={drawer ? 'drawer' : 'dialog'}
    data-closing={isClosing ? 'true' : undefined}
    inert={isClosing || undefined}
    onClick={onBackdropClick}
    onCancel={(event) => { event.preventDefault(); requestClose(); }}>
    <div className="dialog-head"><h2 id={id}>{title}</h2>
      <button className="button icon-button" type="button" disabled={isClosing} onClick={requestClose} aria-label="关闭"><X size={17} /></button>
    </div>
    <div className="dialog-body">{children}</div>
  </dialog>;
}
