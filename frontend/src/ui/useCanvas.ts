import { useEffect, useRef } from "react";

/** A canvas that redraws when `draw` changes or its box resizes, crisp at any pixel ratio. */
export function useCanvas(draw: (g: CanvasRenderingContext2D, w: number, h: number) => void) {
  const ref = useRef<HTMLCanvasElement>(null);
  const latest = useRef(draw);
  latest.current = draw;
  const paint = useRef(() => {
    const c = ref.current;
    if (!c) return;
    const { clientWidth: w, clientHeight: h } = c;
    if (!w || !h) return;
    const r = Math.min(window.devicePixelRatio || 1, 3);
    if (c.width !== Math.round(w * r) || c.height !== Math.round(h * r)) {
      c.width = Math.round(w * r);
      c.height = Math.round(h * r);
    }
    const g = c.getContext("2d")!;
    g.setTransform(r, 0, 0, r, 0, 0);
    g.clearRect(0, 0, w, h);
    latest.current(g, w, h);
  }).current;
  useEffect(paint, [draw, paint]);
  useEffect(() => {
    const ro = new ResizeObserver(paint);
    if (ref.current) ro.observe(ref.current);
    return () => ro.disconnect();
  }, [paint]);
  return { ref, paint };
}
