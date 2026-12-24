import { Check, ChevronDown } from 'lucide-react';
import { useCallback, useContext, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { MOTION_DURATION_MS, useAnimatedPresence } from '../lib/motion';
import { FieldLabelContext } from './ui';

export interface SelectOption {
  value: string;
  label: string;
  disabled?: boolean;
}

interface MenuCoords {
  left: number;
  top?: number;
  bottom?: number;
  minWidth: number;
  maxWidth: number;
  maxHeight: number;
  placement: 'bottom' | 'top';
}

export function StudioSelect({
  value,
  options,
  onChange,
  disabled = false,
  required = false,
  placeholder,
  ariaLabel,
  className = '',
  compact = false,
}: {
  value: string;
  options: readonly SelectOption[];
  onChange: (value: string) => void;
  disabled?: boolean;
  required?: boolean;
  placeholder?: string;
  ariaLabel?: string;
  className?: string;
  compact?: boolean;
}) {
  const listboxId = useId();
  const errorId = useId();
  const fieldLabelId = useContext(FieldLabelContext);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const highlightRef = useRef<HTMLSpanElement>(null);
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [invalidMessage, setInvalidMessage] = useState('');
  const [useNativePopover, setUseNativePopover] = useState(true);
  const [coords, setCoords] = useState<MenuCoords | null>(null);
  const presence = useAnimatedPresence(open ? true : null, MOTION_DURATION_MS);
  const mounted = Boolean(presence.present);

  const selectedOption = options.find((opt) => opt.value === value);
  const displayLabel = selectedOption?.label ?? placeholder ?? value;
  const labelledBy = ariaLabel ? undefined : fieldLabelId;

  const isTriggerBlocked = useCallback(() => {
    const trigger = triggerRef.current;
    if (disabled || !trigger) return true;
    return trigger.matches(':disabled') || Boolean(trigger.closest('[inert], [data-closing="true"]'));
  }, [disabled]);

  const findNextEnabled = useCallback((start: number, step: 1 | -1) => {
    if (!options.length) return -1;
    for (let i = 0; i < options.length; i++) {
      const idx = (start + i * step + options.length) % options.length;
      if (!options[idx].disabled) return idx;
    }
    return -1;
  }, [options]);

  const measureCoords = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger || typeof window === 'undefined') return;
    const rect = trigger.getBoundingClientRect();
    const gap = 5;
    const edgeMargin = 8;
    const menuChrome = 10;
    const spaceBelow = Math.max(0, window.innerHeight - rect.bottom - edgeMargin - gap);
    const spaceAbove = Math.max(0, rect.top - edgeMargin - gap);
    const placement: 'bottom' | 'top' = spaceBelow < 180 && spaceAbove > spaceBelow ? 'top' : 'bottom';
    const available = placement === 'bottom' ? spaceBelow : spaceAbove;
    const availableListHeight = Math.max(0, available - menuChrome);
    const viewportListCap = Math.max(0, window.innerHeight - edgeMargin * 2 - menuChrome);
    const constrained = availableListHeight < 44 && viewportListCap > availableListHeight;
    const maxHeight = Math.min(300, constrained ? viewportListCap : availableListHeight);
    const viewportCap = Math.max(0, window.innerWidth - edgeMargin * 2);
    const maxWidth = Math.min(Math.max(rect.width + 80, 320), viewportCap);
    const minWidth = Math.min(Math.max(rect.width, compact ? 132 : 160), maxWidth);
    const maxLeft = Math.max(edgeMargin, window.innerWidth - minWidth - edgeMargin);
    const left = Math.max(edgeMargin, Math.min(rect.left, maxLeft));

    setCoords({
      left,
      top: constrained ? edgeMargin : (placement === 'bottom' ? rect.bottom + gap : undefined),
      bottom: constrained ? undefined : (placement === 'top' ? window.innerHeight - rect.top + gap : undefined),
      minWidth,
      maxWidth,
      maxHeight,
      placement,
    });
  }, [compact]);

  const openMenu = useCallback((initialIndex?: number) => {
    if (isTriggerBlocked()) return;
    measureCoords();
    const selectedIdx = options.findIndex((opt) => opt.value === value && !opt.disabled);
    const nextIdx = initialIndex ?? (selectedIdx >= 0 ? selectedIdx : findNextEnabled(0, 1));
    setActiveIndex(nextIdx);
    setOpen(true);
  }, [findNextEnabled, isTriggerBlocked, measureCoords, options, value]);

  const closeMenu = useCallback((restoreFocus = false) => {
    setOpen(false);
    if (restoreFocus && !isTriggerBlocked()) triggerRef.current?.focus();
  }, [isTriggerBlocked]);

  const commitOption = useCallback((opt: SelectOption) => {
    if (opt.disabled || isTriggerBlocked()) return;
    setInvalidMessage('');
    if (opt.value !== value) onChange(opt.value);
    closeMenu(true);
  }, [closeMenu, isTriggerBlocked, onChange, value]);

  // Clear validation state once a valid non-empty value is selected
  useEffect(() => {
    if (value && invalidMessage) setInvalidMessage('');
  }, [value, invalidMessage]);

  // Close open menu immediately if disabled or containing dialog starts closing
  useEffect(() => {
    if (open && isTriggerBlocked()) setOpen(false);
  }, [open, disabled, isTriggerBlocked]);

  // Manage native Top-Layer Popover; gracefully remove popover attribute on unsupported/failed activation
  useLayoutEffect(() => {
    const menu = menuRef.current as (HTMLDivElement & { showPopover?: () => void; hidePopover?: () => void }) | null;
    if (!mounted || !menu || !useNativePopover) return;
    if (typeof menu.showPopover !== 'function') {
      setUseNativePopover(false);
      return;
    }
    try {
      if (!menu.matches(':popover-open')) menu.showPopover();
    } catch {
      setUseNativePopover(false);
      return;
    }
    return () => {
      try {
        if (typeof menu.hidePopover === 'function' && menu.matches(':popover-open')) {
          menu.hidePopover();
        }
      } catch {
        // Already hidden
      }
    };
  }, [mounted, useNativePopover]);

  // Secondary horizontal clamp using actual rendered menu width (prevents 360px right-edge overflow)
  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!mounted || !menu || !coords || typeof window === 'undefined') return;
    const edgeMargin = 8;
    const actualWidth = menu.getBoundingClientRect().width;
    if (actualWidth <= 0) return;
    const maxLeft = Math.max(edgeMargin, window.innerWidth - actualWidth - edgeMargin);
    if (coords.left > maxLeft + 0.5) {
      setCoords((prev) => (prev ? { ...prev, left: maxLeft } : prev));
    }
  }, [mounted, coords, options.length, useNativePopover]);

  // Sync inert on exiting menu so options cannot be focused or clicked during exit animation
  useEffect(() => {
    const menu = menuRef.current;
    if (menu) menu.inert = presence.closing;
  }, [presence.closing]);

  // Reposition & dismiss on outside pointerdown, Escape, focus-out, resize, or external scroll
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      closeMenu(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeMenu(true);
      }
    };
    const onFocusIn = (event: FocusEvent) => {
      const target = event.target as Node | null;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      closeMenu(false);
    };
    const onScroll = (event: Event) => {
      if (event.target instanceof Node && menuRef.current?.contains(event.target)) return;
      if (isTriggerBlocked()) {
        closeMenu(false);
        return;
      }
      measureCoords();
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('focusin', onFocusIn, true);
    window.addEventListener('resize', measureCoords);
    window.addEventListener('scroll', onScroll, true);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('focusin', onFocusIn, true);
      window.removeEventListener('resize', measureCoords);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [open, closeMenu, isTriggerBlocked, measureCoords]);

  // Glide highlight pill smoothly over hovered / keyboard-focused option (transform-only transition)
  // Always scroll list.scrollTop to keep keyboard-active option visible, including reduced-motion mode
  useLayoutEffect(() => {
    const list = listRef.current;
    const pill = highlightRef.current;
    if (!mounted || !list || !pill) return;
    if (activeIndex < 0) {
      pill.style.opacity = '0';
      return;
    }
    const optionEl = list.querySelector<HTMLElement>(`[data-opt-index="${activeIndex}"]`);
    if (!optionEl) {
      pill.style.opacity = '0';
      return;
    }
    pill.style.opacity = '1';
    pill.style.height = `${optionEl.offsetHeight}px`;
    pill.style.transform = `translate3d(0, ${optionEl.offsetTop}px, 0)`;

    if (open) {
      const optTop = optionEl.offsetTop;
      const optBottom = optTop + optionEl.offsetHeight;
      if (optTop < list.scrollTop) {
        list.scrollTop = optTop;
      } else if (optBottom > list.scrollTop + list.clientHeight) {
        list.scrollTop = optBottom - list.clientHeight;
      }
    }
  }, [mounted, activeIndex, open, options.length, useNativePopover]);

  function onTriggerKeyDown(event: ReactKeyboardEvent<HTMLButtonElement>) {
    if (isTriggerBlocked()) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (!open) openMenu();
      else setActiveIndex((idx) => findNextEnabled(idx < 0 ? 0 : idx + 1, 1));
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (!open) openMenu(findNextEnabled(options.length - 1, -1));
      else setActiveIndex((idx) => findNextEnabled(idx <= 0 ? options.length - 1 : idx - 1, -1));
    } else if (event.key === 'Home' && open) {
      event.preventDefault();
      setActiveIndex(findNextEnabled(0, 1));
    } else if (event.key === 'End' && open) {
      event.preventDefault();
      setActiveIndex(findNextEnabled(options.length - 1, -1));
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      if (!open) openMenu();
      else if (activeIndex >= 0 && options[activeIndex]) commitOption(options[activeIndex]);
    } else if (event.key === 'Tab' && open) {
      closeMenu(false);
    }
  }

  const portalHost = typeof document !== 'undefined'
    ? (triggerRef.current?.closest('dialog') ?? document.body)
    : null;

  return <span className={`studio-select${compact ? ' studio-select-compact' : ''}${className ? ` ${className}` : ''}`}
    data-open={open ? 'true' : 'false'}
    data-invalid={invalidMessage ? 'true' : undefined}>
    <button
      ref={triggerRef}
      type="button"
      role="combobox"
      aria-label={ariaLabel}
      aria-labelledby={labelledBy}
      aria-required={required || undefined}
      aria-invalid={invalidMessage ? 'true' : undefined}
      aria-describedby={invalidMessage ? errorId : undefined}
      aria-haspopup="listbox"
      aria-expanded={open}
      aria-controls={mounted ? listboxId : undefined}
      aria-activedescendant={open && activeIndex >= 0 ? `${listboxId}-opt-${activeIndex}` : undefined}
      disabled={disabled}
      className="studio-select-trigger"
      onClick={() => (open ? closeMenu(false) : openMenu())}
      onKeyDown={onTriggerKeyDown}
    >
      <span className={`studio-select-value${!selectedOption && placeholder ? ' is-placeholder' : ''}`}>
        {displayLabel}
      </span>
      <ChevronDown className="studio-select-chevron" size={14} aria-hidden="true" />
    </button>
    {invalidMessage && <span id={errorId} className="studio-select-error" role="alert">{invalidMessage}</span>}
    {/* Native hidden select preserves SSR <option selected> output and HTML form required validation */}
    <select
      className="sr-select"
      aria-hidden="true"
      tabIndex={-1}
      value={value}
      disabled={disabled}
      required={required}
      onInvalid={(event) => {
        event.preventDefault();
        setInvalidMessage(event.currentTarget.validationMessage || '请选择一项。');
        triggerRef.current?.focus();
      }}
      onChange={(event) => {
        setInvalidMessage('');
        onChange(event.target.value);
      }}
    >
      {options.map((opt) => (
        <option key={opt.value} value={opt.value} disabled={opt.disabled}>{opt.label}</option>
      ))}
    </select>
    {mounted && coords && portalHost && createPortal(
      <div
        ref={menuRef}
        id={listboxId}
        role="listbox"
        aria-label={ariaLabel}
        aria-labelledby={labelledBy}
        popover={useNativePopover ? 'manual' : undefined}
        className="studio-select-menu"
        data-placement={coords.placement}
        data-closing={presence.closing ? 'true' : undefined}
        inert={presence.closing || undefined}
        style={{
          left: `${coords.left}px`,
          top: coords.top !== undefined ? `${coords.top}px` : undefined,
          bottom: coords.bottom !== undefined ? `${coords.bottom}px` : undefined,
          minWidth: `${coords.minWidth}px`,
          maxWidth: `${coords.maxWidth}px`,
        }}
      >
        <div ref={listRef} className="studio-select-list" style={{ maxBlockSize: `${coords.maxHeight}px` }}>
          <span ref={highlightRef} className="studio-select-highlight" aria-hidden="true" />
          {options.map((opt, index) => {
            const isSelected = opt.value === value;
            const isActive = index === activeIndex;
            const staggerIndex = Math.min(index, 7);
            return <button
              key={opt.value}
              id={`${listboxId}-opt-${index}`}
              type="button"
              role="option"
              tabIndex={-1}
              data-opt-index={index}
              aria-selected={isSelected}
              data-active={isActive ? 'true' : undefined}
              disabled={opt.disabled}
              className="studio-select-option"
              style={{ '--opt-i': staggerIndex } as CSSProperties}
              onPointerEnter={() => { if (!opt.disabled && !presence.closing) setActiveIndex(index); }}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => commitOption(opt)}
            >
              <span className="studio-select-option-label">{opt.label}</span>
              {isSelected && <Check className="studio-select-check" size={14} aria-hidden="true" />}
            </button>;
          })}
        </div>
      </div>,
      portalHost,
    )}
  </span>;
}
