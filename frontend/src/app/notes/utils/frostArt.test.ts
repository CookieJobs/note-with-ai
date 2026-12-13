import { describe, expect, it, vi } from 'vitest';
import { drawFrostBand, frostHeaderHeight, hashSeed } from './frostArt';

function renderBand(layers: number, noteId = 'note-a', dark = false, upper = true) {
  const gradient = () => ({ addColorStop: vi.fn() });
  const ctx = {
    arc: vi.fn(), beginPath: vi.fn(), clearRect: vi.fn(), closePath: vi.fn(),
    createLinearGradient: vi.fn(gradient), createRadialGradient: vi.fn(gradient), fill: vi.fn(),
    fillRect: vi.fn(), lineTo: vi.fn(), moveTo: vi.fn(), restore: vi.fn(), save: vi.fn(),
    scale: vi.fn(), stroke: vi.fn(), translate: vi.fn(),
  };
  drawFrostBand({ ctx: ctx as unknown as CanvasRenderingContext2D, width: 300, height: 78 },
    layers, dark, upper, hashSeed(noteId));
  return ctx;
}

describe('note frost art', () => {
  it('keeps the existing reserved heights for all frost levels', () => {
    expect([0, 1, 2, 3, 4, 5].map(frostHeaderHeight)).toEqual([0, 24, 31, 39, 47, 56]);
  });

  it('draws deterministic, individual frost branches and snow dust', () => {
    const first = renderBand(5);
    const same = renderBand(5);
    const other = renderBand(5, 'note-b');
    expect(first.arc).toHaveBeenCalled();
    expect(first.createLinearGradient).toHaveBeenCalled();
    expect(first.arc.mock.calls).toEqual(same.arc.mock.calls);
    expect(first.lineTo.mock.calls).toEqual(same.lineTo.mock.calls);
    expect(first.arc.mock.calls).not.toEqual(other.arc.mock.calls);
  });

  it('pulls the snow ridge inwards on thaw and clears the final canvas', () => {
    const first = renderBand(5);
    const next = renderBand(1);
    expect(next.moveTo.mock.calls[0][0]).toBeGreaterThan(first.moveTo.mock.calls[0][0]);
    const cleared = renderBand(0);
    expect(cleared.clearRect).toHaveBeenCalledWith(0, 0, 300, 78);
    expect(cleared.fill).not.toHaveBeenCalled();
    expect(cleared.stroke).not.toHaveBeenCalled();
  });

  it.each([false, true])('draws branches in both corners at every snowy layer (dark: %s)', dark => {
    for (const upper of [true, false]) {
      for (const layers of [1, 2, 3, 4, 5]) {
        expect(renderBand(layers, 'note-a', dark, upper).createLinearGradient).toHaveBeenCalled();
      }
      expect(renderBand(0, 'note-a', dark, upper).createLinearGradient).not.toHaveBeenCalled();
    }
  });
});
