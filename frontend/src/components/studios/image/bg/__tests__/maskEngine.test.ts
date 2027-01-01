import { describe, expect, it } from 'vitest';
import {
  applyAspectToRect,
  applyBrushStroke,
  applyContrastThreshold,
  applyDefringe,
  applyGaussianFeather,
  applyMagicWand,
  applyManualPatch,
  applyMorphology,
  buildInspectionRgba,
  combineMaskWithManual,
  computeRefinedMask,
  computeTrimBounds,
  createManualLayer,
  invertMask,
  parseHexColor,
} from '../maskEngine';
import { runLocalBrowserBgRemoval } from '../browserFallback';
import { DEFAULT_REFINEMENT } from '../types';

function makeCenteredSquareMask(size: number, margin: number): Uint8ClampedArray {
  const mask = new Uint8ClampedArray(size * size);
  for (let y = margin; y < size - margin; y++) {
    for (let x = margin; x < size - margin; x++) {
      mask[y * size + x] = 255;
    }
  }
  return mask;
}

describe('maskEngine pure algorithms', () => {
  it('parses 3-char and 6-char hex colors safely', () => {
    expect(parseHexColor('#fff')).toEqual([255, 255, 255]);
    expect(parseHexColor('#3B82F6')).toEqual([59, 130, 246]);
    expect(parseHexColor('invalid')).toEqual([0, 0, 0]);
  });

  it('erodes and dilates masks with separable morphology', () => {
    const size = 16;
    const base = makeCenteredSquareMask(size, 4); // 8x8 square (4..11)

    const same = applyMorphology(base, size, size, 0);
    expect(Array.from(same)).toEqual(Array.from(base));

    const eroded = applyMorphology(base, size, size, -1);
    expect(eroded[4 * size + 4]).toBe(0); // outer corner removed
    expect(eroded[7 * size + 7]).toBe(255); // interior preserved

    const dilated = applyMorphology(base, size, size, 1);
    expect(dilated[3 * size + 4]).toBe(255); // expanded outward by 1px
    expect(dilated[12 * size + 11]).toBe(255);
    expect(dilated[1 * size + 1]).toBe(0);
  });

  it('softens hard mask edges with separable Gaussian feather', () => {
    const size = 20;
    const base = makeCenteredSquareMask(size, 6);
    const feathered = applyGaussianFeather(base, size, size, 2);

    // Edge pixel just outside square should now be partially transparent
    expect(feathered[5 * size + 10]).toBeGreaterThan(0);
    expect(feathered[5 * size + 10]).toBeLessThan(255);
    // Deep center stays opaque
    expect(feathered[10 * size + 10]).toBe(255);
    // Far corner stays transparent
    expect(feathered[0]).toBe(0);
  });

  it('applies contrast/threshold shaping and mask inversion', () => {
    const sample = new Uint8ClampedArray([0, 64, 120, 128, 190, 255]);
    expect(Array.from(applyContrastThreshold(sample, 0))).toEqual(Array.from(sample));

    const binary = applyContrastThreshold(sample, 100);
    expect(Array.from(binary)).toEqual([0, 0, 0, 255, 255, 255]);

    const inv = invertMask(sample);
    expect(Array.from(inv)).toEqual([255, 191, 135, 127, 65, 0]);
  });

  it('combines raw AI mask with manual override layer', () => {
    const raw = new Uint8ClampedArray([100, 100, 200, 50]);
    const manual = createManualLayer(2, 2);
    // Pixel 0: untouched (w=0) -> 100
    // Pixel 1: hard restore (w=255, target=255) -> 255
    manual[1 * 2] = 255;
    manual[1 * 2 + 1] = 255;
    // Pixel 2: hard erase (w=255, target=0) -> 0
    manual[2 * 2] = 255;
    manual[2 * 2 + 1] = 0;
    // Pixel 3: partial blend (w=128, target=250) -> ~150
    manual[3 * 2] = 128;
    manual[3 * 2 + 1] = 250;

    const combined = combineMaskWithManual(raw, manual, 4);
    expect(combined[0]).toBe(100);
    expect(combined[1]).toBe(255);
    expect(combined[2]).toBe(0);
    expect(combined[3]).toBeGreaterThan(130);
    expect(combined[3]).toBeLessThan(170);
  });

  it('supports restore and erase brush strokes with dirty-rect bounds', () => {
    const w = 24;
    const h = 24;
    const raw = new Uint8ClampedArray(w * h);
    const manual = createManualLayer(w, h);

    const restoreBox = applyBrushStroke(manual, w, h, 10, 10, 14, 10, {
      tool: 'restore',
      size: 6,
      hardness: 80,
      opacity: 100,
    });
    expect(restoreBox).not.toBeNull();
    const afterRestore = combineMaskWithManual(raw, manual, w * h);
    expect(afterRestore[10 * w + 12]).toBe(255);
    expect(afterRestore[0]).toBe(0);

    const eraseBox = applyBrushStroke(manual, w, h, 12, 10, 12, 10, {
      tool: 'erase',
      size: 6,
      hardness: 100,
      opacity: 100,
    });
    expect(eraseBox).not.toBeNull();
    const afterErase = combineMaskWithManual(raw, manual, w * h);
    expect(afterErase[10 * w + 12]).toBe(0);
  });

  it('erases closed internal hole with magic wand BFS and supports Undo/Redo patches', () => {
    const w = 12;
    const h = 12;
    const rgba = new Uint8ClampedArray(w * h * 4);
    // Fill whole image with blue subject
    for (let i = 0; i < w * h; i++) {
      rgba[i * 4] = 20;
      rgba[i * 4 + 1] = 80;
      rgba[i * 4 + 2] = 220;
      rgba[i * 4 + 3] = 255;
    }
    // Paint a white closed hole at (4..7, 4..7)
    for (let y = 4; y <= 7; y++) {
      for (let x = 4; x <= 7; x++) {
        const idx = (y * w + x) * 4;
        rgba[idx] = 250;
        rgba[idx + 1] = 250;
        rgba[idx + 2] = 250;
      }
    }

    const manual = createManualLayer(w, h);
    const { patch, erasedCount } = applyMagicWand(rgba, manual, w, h, 5, 5, 20);
    expect(erasedCount).toBe(16);
    expect(patch).not.toBeNull();

    const raw = new Uint8ClampedArray(w * h).fill(255);
    const afterWand = combineMaskWithManual(raw, manual, w * h);
    expect(afterWand[5 * w + 5]).toBe(0);
    expect(afterWand[2 * w + 2]).toBe(255); // blue subject untouched

    applyManualPatch(manual, w, patch!, 'undo');
    const afterUndo = combineMaskWithManual(raw, manual, w * h);
    expect(afterUndo[5 * w + 5]).toBe(255);

    applyManualPatch(manual, w, patch!, 'redo');
    const afterRedo = combineMaskWithManual(raw, manual, w * h);
    expect(afterRedo[5 * w + 5]).toBe(0);
  });

  it('decontaminates translucent halo pixels toward nearby opaque foreground color', () => {
    const w = 10;
    const h = 10;
    const rgba = new Uint8ClampedArray(w * h * 4);
    const alpha = new Uint8ClampedArray(w * h);

    // Solid red foreground at x >= 5, green-contaminated fringe at x === 4
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        const idx = i * 4;
        if (x >= 5) {
          rgba[idx] = 220;
          rgba[idx + 1] = 20;
          rgba[idx + 2] = 20;
          rgba[idx + 3] = 255;
          alpha[i] = 255;
        } else if (x === 4) {
          rgba[idx] = 0;
          rgba[idx + 1] = 255;
          rgba[idx + 2] = 0;
          rgba[idx + 3] = 255;
          alpha[i] = 100;
        } else {
          rgba[idx] = 0;
          rgba[idx + 1] = 255;
          rgba[idx + 2] = 0;
          rgba[idx + 3] = 255;
          alpha[i] = 0;
        }
      }
    }

    const out = applyDefringe(rgba, alpha, w, h, 100);
    const fringeIdx = (5 * w + 4) * 4;
    expect(out[fringeIdx]).toBeGreaterThan(100); // pulled strongly toward red
    expect(out[fringeIdx + 1]).toBeLessThan(rgba[fringeIdx + 1]); // green halo reduced
  });

  it('computes trim bounds with padding and aspect presets', () => {
    const w = 100;
    const h = 100;
    const mask = new Uint8ClampedArray(w * h);
    for (let y = 20; y < 60; y++) {
      for (let x = 30; x < 70; x++) {
        mask[y * w + x] = 255;
      }
    }

    const tight = computeTrimBounds(mask, w, h, 0, 'original');
    expect(tight).toEqual({ x: 30, y: 20, width: 40, height: 40 });

    const padded = computeTrimBounds(mask, w, h, 10, 'original');
    expect(padded.width).toBe(48);
    expect(padded.height).toBe(48);

    const wide = applyAspectToRect({ x: 30, y: 20, width: 40, height: 40 }, '16:9');
    expect(wide.width / wide.height).toBeCloseTo(16 / 9, 1);

    const portrait = applyAspectToRect({ x: 30, y: 20, width: 40, height: 40 }, '4:5');
    expect(portrait.width / portrait.height).toBeCloseTo(4 / 5, 1);
  });

  it('builds mask-only grayscale and Rubylith red inspection RGBA views', () => {
    const w = 2;
    const h = 1;
    const src = new Uint8ClampedArray([100, 100, 100, 255, 200, 200, 200, 255]);
    const alpha = new Uint8ClampedArray([0, 255]);

    const maskView = buildInspectionRgba(src, alpha, w, h, 'mask');
    expect(Array.from(maskView.slice(0, 4))).toEqual([0, 0, 0, 255]);
    expect(Array.from(maskView.slice(4, 8))).toEqual([255, 255, 255, 255]);

    const ruby = buildInspectionRgba(src, alpha, w, h, 'rubylith');
    expect(ruby[0]).toBeGreaterThan(ruby[1]); // red tint applied to background pixel
    expect(ruby[4]).toBe(200); // subject pixel untouched
    expect(ruby[5]).toBe(200);
  });

  it('runs full refinement pipeline cleanly', () => {
    const size = 12;
    const raw = makeCenteredSquareMask(size, 4);
    const refined = computeRefinedMask(raw, null, size, size, {
      ...DEFAULT_REFINEMENT,
      invert: true,
      contrast: 100,
    });
    expect(refined[0]).toBe(255);
    expect(refined[6 * size + 6]).toBe(0);
  });

  it('segments a centered colored subject locally via browserFallback with progress callbacks', async () => {
    const w = 40;
    const h = 40;
    const rgba = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = (y * w + x) * 4;
        const inSubject = x >= 12 && x <= 27 && y >= 10 && y <= 29;
        if (inSubject) {
          rgba[idx] = 200;
          rgba[idx + 1] = 30;
          rgba[idx + 2] = 40;
          rgba[idx + 3] = 255;
        } else {
          rgba[idx] = 248;
          rgba[idx + 1] = 248;
          rgba[idx + 2] = 248;
          rgba[idx + 3] = 255;
        }
      }
    }

    const progressValues: number[] = [];
    const res = await runLocalBrowserBgRemoval(rgba, w, h, 'product', (pct) => {
      progressValues.push(pct);
    });

    expect(res.width).toBe(w);
    expect(res.height).toBe(h);
    expect(res.modelUsed).toBe('local-browser-fallback');
    expect(progressValues.length).toBeGreaterThanOrEqual(3);
    expect(progressValues[progressValues.length - 1]).toBe(100);
    // Corner is background (0), center is subject (high alpha)
    expect(res.mask[0]).toBeLessThan(30);
    expect(res.mask[20 * w + 20]).toBeGreaterThan(200);
  });

  it('preserves existing transparency in browserFallback without over-erasing light subjects', async () => {
    const w = 32;
    const h = 32;
    const rgba = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = (y * w + x) * 4;
        const inMug = x >= 8 && x <= 23 && y >= 6 && y <= 25;
        if (inMug) {
          // Cream/light subject on already-transparent background
          rgba[idx] = 235;
          rgba[idx + 1] = 228;
          rgba[idx + 2] = 212;
          rgba[idx + 3] = 255;
        } else {
          rgba[idx] = 0;
          rgba[idx + 1] = 0;
          rgba[idx + 2] = 0;
          rgba[idx + 3] = 0;
        }
      }
    }

    const res = await runLocalBrowserBgRemoval(rgba, w, h, 'balanced');
    expect(res.modelUsed).toBe('local-browser-fallback');
    expect(res.mask[0]).toBe(0);
    expect(res.mask[16 * w + 16]).toBe(255);
  });
});
