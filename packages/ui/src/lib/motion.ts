import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import { flushSync } from 'react-dom';

export type NavDirection = 'forward' | 'backward';
export type ViewTransitionScope = 'workspace' | 'manage';

export const MOTION_DURATION_MS = 195;
const GLIDE_EASING = 'cubic-bezier(0.22, 1, 0.36, 1)';

const useIsoLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

export function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return true;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

type GlideMode = 'underline' | 'pill';

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

function measureTarget(container: HTMLElement, target: HTMLElement, mode: GlideMode): Rect {
  const cr = container.getBoundingClientRect();
  const tr = target.getBoundingClientRect();
  if (mode === 'underline') {
    const inset = Math.min(6, Math.floor(tr.width * 0.12));
    return {
      x: tr.left - cr.left + inset,
      y: tr.bottom - cr.top - 2.5,
      w: Math.max(0, tr.width - inset * 2),
      h: 2.5,
    };
  }
  return {
    x: tr.left - cr.left,
    y: tr.top - cr.top,
    w: tr.width,
    h: tr.height,
  };
}

function applyIndicatorRect(indicator: HTMLElement, rect: Rect) {
  indicator.style.opacity = rect.w > 0 && rect.h > 0 ? '1' : '0';
  indicator.style.width = `${rect.w}px`;
  indicator.style.height = `${rect.h}px`;
  indicator.style.transform = `translate3d(${rect.x}px, ${rect.y}px, 0)`;
}

/**
 * Zero-dependency interruptible FLIP + WAAPI + ResizeObserver shared indicator.
 * Uses true resting dimensions (preventing shadow/border distortion) and pure transform FLIP
 * scaling during motion (compositor-only, zero width/height layout animation).
 */
export function useGlideIndicator<Container extends HTMLElement>({
  activeKey,
  selector,
  mode,
}: {
  activeKey: string;
  selector: string;
  mode: GlideMode;
}) {
  const containerRef = useRef<Container>(null);
  const indicatorRef = useRef<HTMLSpanElement>(null);
  const animationRef = useRef<Animation | null>(null);
  const initializedRef = useRef(false);

  const sync = useCallback((animate: boolean) => {
    const container = containerRef.current;
    const indicator = indicatorRef.current;
    if (!container || !indicator) return;
    const active = container.querySelector<HTMLElement>(selector);
    if (!active || active.offsetParent === null) {
      animationRef.current?.cancel();
      animationRef.current = null;
      indicator.style.opacity = '0';
      return;
    }

    const to = measureTarget(container, active, mode);
    if (to.w <= 0 || to.h <= 0) return;

    const reduced = prefersReducedMotion();
    const canAnimate = animate && initializedRef.current && !reduced && typeof indicator.animate === 'function';

    if (!canAnimate) {
      animationRef.current?.cancel();
      animationRef.current = null;
      applyIndicatorRect(indicator, to);
      container.dataset.glide = 'ready';
      initializedRef.current = true;
      return;
    }

    // Read live visual rect so rapid consecutive clicks interrupt mid-flight without teleporting
    const cr = container.getBoundingClientRect();
    const ir = indicator.getBoundingClientRect();
    const from: Rect = {
      x: ir.left - cr.left,
      y: ir.top - cr.top,
      w: ir.width,
      h: ir.height,
    };

    animationRef.current?.cancel();
    applyIndicatorRect(indicator, to);
    container.dataset.glide = 'ready';

    const moved = Math.abs(from.x - to.x) > 0.5 || Math.abs(from.y - to.y) > 0.5
      || Math.abs(from.w - to.w) > 0.5 || Math.abs(from.h - to.h) > 0.5;
    if (!moved) return;

    const scaleX = to.w > 0 ? from.w / to.w : 1;
    const scaleY = mode === 'underline' || to.h <= 0 ? 1 : from.h / to.h;
    const fromTransform = Math.abs(scaleX - 1) < 0.005 && Math.abs(scaleY - 1) < 0.005
      ? `translate3d(${from.x}px, ${from.y}px, 0)`
      : `translate3d(${from.x}px, ${from.y}px, 0) scale(${scaleX}, ${scaleY})`;

    const anim = indicator.animate([
      { transform: fromTransform },
      { transform: `translate3d(${to.x}px, ${to.y}px, 0) scale(1, 1)` },
    ], {
      duration: MOTION_DURATION_MS,
      easing: GLIDE_EASING,
    });
    animationRef.current = anim;
    anim.onfinish = () => {
      if (animationRef.current === anim) animationRef.current = null;
    };
  }, [mode, selector]);

  useIsoLayoutEffect(() => {
    sync(true);
  }, [activeKey, sync]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => sync(false));
    ro.observe(container);
    return () => {
      ro.disconnect();
      animationRef.current?.cancel();
    };
  }, [sync]);

  return { containerRef, indicatorRef };
}

/**
 * rAF-throttled pointer border spotlight for hovered interactive card grids.
 * Updates only local CSS custom properties (--cx, --cy) on the hovered card (single-card hover paint, zero resting animation).
 */
export function useCardPointerSpotlight() {
  const rafRef = useRef<number | null>(null);
  const pendingRef = useRef<{ card: HTMLElement; x: number; y: number } | null>(null);

  useEffect(() => () => {
    if (rafRef.current !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafRef.current);
    }
  }, []);

  const onPointerMove = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    if (event.pointerType === 'touch' || prefersReducedMotion()) return;
    const target = event.target;
    if (!(target instanceof Element)) return;
    const card = target.closest<HTMLElement>('.card');
    if (!card) return;
    pendingRef.current = { card, x: event.clientX, y: event.clientY };
    if (rafRef.current !== null) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null;
      const item = pendingRef.current;
      pendingRef.current = null;
      if (!item) return;
      const rect = item.card.getBoundingClientRect();
      item.card.style.setProperty('--cx', `${Math.round(item.x - rect.left)}px`);
      item.card.style.setProperty('--cy', `${Math.round(item.y - rect.top)}px`);
    });
  }, []);

  return { onPointerMove };
}

interface ViewTransitionLike {
  ready?: Promise<void>;
  updateCallbackDone?: Promise<void>;
  finished: Promise<void>;
  skipTransition?: () => void;
}

type DocumentWithVT = Document & {
  startViewTransition?: (updateCallback: () => void) => ViewTransitionLike;
};

let activeViewTransition: ViewTransitionLike | null = null;
const transitionGeneration: Record<ViewTransitionScope, number> = {
  workspace: 0,
  manage: 0,
};

export function cancelDirectionalViewTransition(scope: ViewTransitionScope = 'workspace') {
  transitionGeneration[scope]++;
  activeViewTransition?.skipTransition?.();
}

/**
 * Runs a directional View Transition with rapid-click interruption (`skipTransition`),
 * generation-based stale-callback suppression, and automatic CSS keyframe fallback.
 */
export function runDirectionalViewTransition(
  direction: NavDirection,
  updateState: () => void,
  fallbackTarget?: HTMLElement | null,
  scope: ViewTransitionScope = 'workspace',
) {
  const gen = ++transitionGeneration[scope];

  if (typeof document === 'undefined' || prefersReducedMotion()) {
    updateState();
    return;
  }

  document.documentElement.dataset.navDir = direction;
  document.documentElement.dataset.vtScope = scope;
  const doc = document as DocumentWithVT;

  if (typeof doc.startViewTransition === 'function') {
    activeViewTransition?.skipTransition?.();
    const transition = doc.startViewTransition(() => {
      if (transitionGeneration[scope] !== gen) return;
      flushSync(updateState);
    });
    activeViewTransition = transition;
    // Prevent unhandled AbortError rejections when rapid consecutive switches call skipTransition()
    void transition.ready?.catch(() => {});
    void transition.updateCallbackDone?.catch(() => {});
    void transition.finished.catch(() => {}).finally(() => {
      if (activeViewTransition === transition) activeViewTransition = null;
    });
    return;
  }

  updateState();
  if (fallbackTarget) {
    fallbackTarget.classList.remove('vt-fallback-forward', 'vt-fallback-backward');
    void fallbackTarget.offsetWidth;
    fallbackTarget.classList.add(direction === 'forward' ? 'vt-fallback-forward' : 'vt-fallback-backward');
  }
}

/**
 * Keeps the last committed truthy value mounted during its exit animation so React conditional
 * rendering never drops closing transitions for Dialog, Drawer, Select, or Toast.
 * Returns the retained value synchronously on the first absent render (zero unmount/remount)
 * and stores committed values in a ref so inline object props never trigger render loops.
 */
export function useAnimatedPresence<T>(value: T | null | undefined | false, exitMs = MOTION_DURATION_MS): {
  present: T | null;
  closing: boolean;
} {
  const isPresent = value !== null && value !== undefined && value !== false;
  const committedRef = useRef<T | null>(isPresent ? value : null);
  const [, setTick] = useState(0);

  useIsoLayoutEffect(() => {
    if (isPresent) committedRef.current = value;
  });

  const canHoldExit = typeof window !== 'undefined' && !prefersReducedMotion();
  const shouldHoldExit = !isPresent && committedRef.current !== null && canHoldExit;

  useEffect(() => {
    if (isPresent) return;
    if (committedRef.current === null) return;
    if (prefersReducedMotion()) {
      committedRef.current = null;
      return;
    }
    const timer = window.setTimeout(() => {
      committedRef.current = null;
      setTick((count) => count + 1);
    }, exitMs);
    return () => window.clearTimeout(timer);
  }, [isPresent, exitMs]);

  if (typeof window === 'undefined') {
    return { present: isPresent ? value : null, closing: false };
  }
  if (isPresent) {
    return { present: value, closing: false };
  }
  return {
    present: shouldHoldExit ? committedRef.current : null,
    closing: shouldHoldExit,
  };
}
