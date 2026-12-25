import { useEffect, useRef } from 'react';

const layers: object[] = [];

/**
 * Escape closes one layer at a time, the most recently opened first: a dropdown inside a dialog
 * closes before the dialog does. Pass `null` to keep Escape from reaching the layers below without
 * closing anything (a dialog that must be answered).
 */
export function useEscapeLayer(active: boolean, onClose: (() => void) | null) {
  const ref = useRef(onClose);
  ref.current = onClose;
  useEffect(() => {
    if (!active) return;
    const layer = {};
    layers.push(layer);
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || layers[layers.length - 1] !== layer) return;
      e.preventDefault();
      ref.current?.();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      layers.splice(layers.indexOf(layer), 1);
    };
  }, [active]);
}
