'use client';
import { memo, useEffect, useRef } from 'react';
import { drawFrostBand, drawShedSnow } from '../utils/frostArt';
import styles from './NoteSnow.module.scss';

const MELT_DURATION = 620;

function prepareBand(canvas: HTMLCanvasElement) {
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  if (!width || !height) return null;

  const scale = Math.min(window.devicePixelRatio || 1, 2);
  const pixelWidth = Math.round(width * scale);
  const pixelHeight = Math.round(height * scale);
  if (canvas.width !== pixelWidth) canvas.width = pixelWidth;
  if (canvas.height !== pixelHeight) canvas.height = pixelHeight;

  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.setTransform(scale, 0, 0, scale, 0, 0);
  return { ctx, width, height };
}

function NoteSnow({ layers, seed }: { layers: number; seed: number }) {
  const topRef = useRef<HTMLCanvasElement>(null);
  const bottomRef = useRef<HTMLCanvasElement>(null);
  const displayedLayers = useRef(layers);

  useEffect(() => {
    const top = topRef.current;
    const bottom = bottomRef.current;
    if (!top || !bottom) return;
    const workspace = top.closest('[data-workspace]');
    const motion = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    const reduceMotion = () => motion?.matches || workspace?.hasAttribute('data-reduce-motion');
    let frame = 0;
    let progress = 1;

    const paint = () => {
      const dark = workspace?.getAttribute('data-theme') === 'dark';
      const topBand = prepareBand(top);
      const bottomBand = prepareBand(bottom);
      if (topBand) {
        drawFrostBand(topBand, displayedLayers.current, dark, true, seed);
        if (progress < 1) drawShedSnow(topBand, seed ^ (layers + 1), dark, progress);
      }
      if (bottomBand) drawFrostBand(bottomBand, displayedLayers.current, dark, false, seed);
    };

    const finish = () => {
      window.cancelAnimationFrame(frame);
      displayedLayers.current = layers;
      progress = 1;
      paint();
    };
    const onAppearanceChange = () => {
      if (reduceMotion()) finish();
      else paint();
    };

    const from = displayedLayers.current;
    if (from > layers && !reduceMotion()) {
      const start = performance.now();
      const animate = (now: number) => {
        progress = Math.max(0, (now - start) / MELT_DURATION);
        if (progress >= 1) {
          finish();
          return;
        }
        displayedLayers.current = layers + (from - layers) * (1 - progress) ** 3;
        paint();
        frame = window.requestAnimationFrame(animate);
      };
      frame = window.requestAnimationFrame(animate);
    } else {
      finish();
    }

    const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(paint);
    resize?.observe(top);
    if (!resize) window.addEventListener('resize', paint);
    const appearance = workspace ? new MutationObserver(onAppearanceChange) : null;
    if (workspace) appearance?.observe(workspace, { attributeFilter: ['data-theme', 'data-reduce-motion'] });
    motion?.addEventListener('change', onAppearanceChange);

    return () => {
      window.cancelAnimationFrame(frame);
      resize?.disconnect();
      if (!resize) window.removeEventListener('resize', paint);
      appearance?.disconnect();
      motion?.removeEventListener('change', onAppearanceChange);
    };
  }, [layers, seed]);

  return (
    <span className={styles.frost} data-frost-layer={layers} aria-hidden="true">
      <canvas className={styles.top} ref={topRef} />
      <canvas className={styles.bottom} ref={bottomRef} />
    </span>
  );
}

export default memo(NoteSnow);
