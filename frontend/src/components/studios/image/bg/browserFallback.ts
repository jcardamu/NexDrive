import type { BgRemoverProfile } from '@/types/api';
import { applyGaussianFeather } from './maskEngine';

export interface BrowserFallbackResult {
  mask: Uint8ClampedArray;
  width: number;
  height: number;
  modelUsed: string;
  inferenceMs: number;
}

interface ProfileThresholds {
  colorThreshold: number;
  edgeBarrier: number;
  featherRadius: number;
  globalCleanupThreshold: number;
}

const PROFILE_CONFIG: Record<BgRemoverProfile, ProfileThresholds> = {
  balanced: {
    colorThreshold: 40,
    edgeBarrier: 38,
    featherRadius: 1,
    globalCleanupThreshold: 22,
  },
  portrait: {
    colorThreshold: 36,
    edgeBarrier: 32,
    featherRadius: 2,
    globalCleanupThreshold: 18,
  },
  product: {
    colorThreshold: 46,
    edgeBarrier: 42,
    featherRadius: 1,
    globalCleanupThreshold: 28,
  },
  anime: {
    colorThreshold: 42,
    edgeBarrier: 28,
    featherRadius: 0,
    globalCleanupThreshold: 25,
  },
};

function yieldToUi(): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, 0));
}

function colorDistSq(
  r1: number,
  g1: number,
  b1: number,
  r2: number,
  g2: number,
  b2: number
): number {
  // Perceptually weighted RGB distance (redmean-inspired lightweight formula)
  const dr = r1 - r2;
  const dg = g1 - g2;
  const db = b1 - b2;
  return 0.3 * dr * dr + 0.59 * dg * dg + 0.11 * db * db;
}

/** Downscale RGBA image data with bilinear sampling into a working buffer. */
function downscaleRgba(
  src: Uint8ClampedArray,
  sw: number,
  sh: number,
  dw: number,
  dh: number
): Uint8ClampedArray {
  if (sw === dw && sh === dh) return src;
  const dst = new Uint8ClampedArray(dw * dh * 4);
  const xRatio = sw / dw;
  const yRatio = sh / dh;
  for (let y = 0; y < dh; y++) {
    const sy = Math.min(sh - 1, Math.floor((y + 0.5) * yRatio));
    const sRow = sy * sw;
    const dRow = y * dw;
    for (let x = 0; x < dw; x++) {
      const sx = Math.min(sw - 1, Math.floor((x + 0.5) * xRatio));
      const si = (sRow + sx) * 4;
      const di = (dRow + x) * 4;
      dst[di] = src[si];
      dst[di + 1] = src[si + 1];
      dst[di + 2] = src[si + 2];
      dst[di + 3] = src[si + 3];
    }
  }
  return dst;
}

/** Bilinearly upsample a single-channel mask back to full dimensions. */
function upsampleMask(
  src: Uint8ClampedArray,
  sw: number,
  sh: number,
  dw: number,
  dh: number
): Uint8ClampedArray {
  if (sw === dw && sh === dh) return src;
  const dst = new Uint8ClampedArray(dw * dh);
  const xScale = (sw - 1) / Math.max(1, dw - 1);
  const yScale = (sh - 1) / Math.max(1, dh - 1);

  for (let y = 0; y < dh; y++) {
    const fy = y * yScale;
    const y0 = Math.floor(fy);
    const y1 = Math.min(sh - 1, y0 + 1);
    const wy = fy - y0;
    const wy0 = 1 - wy;
    const r0 = y0 * sw;
    const r1 = y1 * sw;
    const dRow = y * dw;

    for (let x = 0; x < dw; x++) {
      const fx = x * xScale;
      const x0 = Math.floor(fx);
      const x1 = Math.min(sw - 1, x0 + 1);
      const wx = fx - x0;
      const wx0 = 1 - wx;

      const top = src[r0 + x0] * wx0 + src[r0 + x1] * wx;
      const bot = src[r1 + x0] * wx0 + src[r1 + x1] * wx;
      dst[dRow + x] = Math.max(0, Math.min(255, Math.round(top * wy0 + bot * wy)));
    }
  }
  return dst;
}

/** Compute lightweight Sobel edge gradient magnitude per pixel. */
function computeGradientMap(
  rgba: Uint8ClampedArray,
  w: number,
  h: number
): Float32Array {
  const lum = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) {
    const idx = i * 4;
    lum[i] = rgba[idx] * 0.299 + rgba[idx + 1] * 0.587 + rgba[idx + 2] * 0.114;
  }
  const grad = new Float32Array(w * h);
  for (let y = 1; y < h - 1; y++) {
    const row = y * w;
    for (let x = 1; x < w - 1; x++) {
      const gx =
        -lum[row - w + x - 1] +
        lum[row - w + x + 1] -
        2 * lum[row + x - 1] +
        2 * lum[row + x + 1] -
        lum[row + w + x - 1] +
        lum[row + w + x + 1];
      const gy =
        -lum[row - w + x - 1] -
        2 * lum[row - w + x] -
        lum[row - w + x + 1] +
        lum[row + w + x - 1] +
        2 * lum[row + w + x] +
        lum[row + w + x + 1];
      grad[row + x] = Math.min(255, Math.hypot(gx, gy) * 0.35);
    }
  }
  return grad;
}

/**
 * 100% local in-browser background segmentation fallback (zero external network/CDN).
 * Uses multi-seed border sampling, Sobel edge barrier flood-fill, color-likelihood refinement,
 * and smooth Gaussian anti-aliasing. Fully compatible with strict CSP.
 */
export async function runLocalBrowserBgRemoval(
  sourceRgba: Uint8ClampedArray,
  width: number,
  height: number,
  profile: BgRemoverProfile,
  onProgress?: (pct: number, label: string) => void,
  signal?: AbortSignal
): Promise<BrowserFallbackResult> {
  const start = performance.now();
  const cfg = PROFILE_CONFIG[profile] ?? PROFILE_CONFIG.balanced;

  const checkAbort = () => {
    if (signal?.aborted) {
      throw new DOMException('Operación cancelada', 'AbortError');
    }
  };

  onProgress?.(10, 'Analizando bordes en tu navegador...');
  await yieldToUi();
  checkAbort();

  // Preserve existing alpha cleanly when the image is already a transparent cutout
  // (avoids flood-filling through transparent edges and over-erasing light subjects).
  let borderTotal = 0;
  let borderTransparent = 0;
  for (let x = 0; x < width; x++) {
    borderTotal += 2;
    if (sourceRgba[x * 4 + 3] < 128) borderTransparent++;
    if (sourceRgba[((height - 1) * width + x) * 4 + 3] < 128) borderTransparent++;
  }
  for (let y = 1; y < height - 1; y++) {
    borderTotal += 2;
    if (sourceRgba[y * width * 4 + 3] < 128) borderTransparent++;
    if (sourceRgba[(y * width + (width - 1)) * 4 + 3] < 128) borderTransparent++;
  }
  if (borderTotal > 0 && borderTransparent / borderTotal >= 0.4) {
    let opaqueCount = 0;
    const totalPixels = width * height;
    const existingMask = new Uint8ClampedArray(totalPixels);
    for (let i = 0; i < totalPixels; i++) {
      const a = sourceRgba[i * 4 + 3];
      existingMask[i] = a;
      if (a >= 128) opaqueCount++;
    }
    if (opaqueCount >= totalPixels * 0.01) {
      onProgress?.(100, 'Transparencia existente detectada');
      return {
        mask: existingMask,
        width,
        height,
        modelUsed: 'local-browser-fallback',
        inferenceMs: Math.round(performance.now() - start),
      };
    }
  }

  // Work at max 480px on the longest side for responsive local execution
  const maxWorkDim = 480;
  const scale =
    Math.max(width, height) > maxWorkDim ? maxWorkDim / Math.max(width, height) : 1;
  const ww = Math.max(8, Math.round(width * scale));
  const wh = Math.max(8, Math.round(height * scale));
  const work = downscaleRgba(sourceRgba, width, height, ww, wh);
  const pixelCount = ww * wh;

  // Sample border palette (up to 6 dominant clusters via greedy quantization)
  const clusters: Array<{ r: number; g: number; b: number; count: number }> = [];
  const sampleStep = Math.max(1, Math.floor(Math.min(ww, wh) / 48));
  const pushBorderSample = (x: number, y: number) => {
    const idx = (y * ww + x) * 4;
    if (work[idx + 3] < 40) return;
    const r = work[idx];
    const g = work[idx + 1];
    const b = work[idx + 2];
    for (const c of clusters) {
      if (colorDistSq(r, g, b, c.r, c.g, c.b) < 28 * 28) {
        c.r = (c.r * c.count + r) / (c.count + 1);
        c.g = (c.g * c.count + g) / (c.count + 1);
        c.b = (c.b * c.count + b) / (c.count + 1);
        c.count++;
        return;
      }
    }
    if (clusters.length < 10) {
      clusters.push({ r, g, b, count: 1 });
    }
  };

  for (let x = 0; x < ww; x += sampleStep) {
    pushBorderSample(x, 0);
    pushBorderSample(x, wh - 1);
  }
  for (let y = 0; y < wh; y += sampleStep) {
    pushBorderSample(0, y);
    pushBorderSample(ww - 1, y);
  }
  clusters.sort((a, b) => b.count - a.count);
  const bgSeeds = clusters.slice(0, 6);

  const grad = computeGradientMap(work, ww, wh);
  onProgress?.(35, 'Segmentando sujeto localmente...');
  await yieldToUi();
  checkAbort();

  // Multi-seed BFS flood-fill from image edges stopping at strong gradients or color shifts
  const isBg = new Uint8Array(pixelCount);
  const queue = new Int32Array(pixelCount);
  let head = 0;
  let tail = 0;

  const baseThreshSq = cfg.colorThreshold * cfg.colorThreshold;
  const localDiffSq = (cfg.colorThreshold * 0.42) ** 2;

  const matchesBgSeed = (r: number, g: number, b: number): boolean => {
    for (let i = 0; i < bgSeeds.length; i++) {
      const s = bgSeeds[i];
      if (colorDistSq(r, g, b, s.r, s.g, s.b) <= baseThreshSq) return true;
    }
    return false;
  };

  const enqueueBorder = (p: number) => {
    if (isBg[p]) return;
    const idx = p * 4;
    if (work[idx + 3] < 32 || matchesBgSeed(work[idx], work[idx + 1], work[idx + 2])) {
      isBg[p] = 1;
      queue[tail++] = p;
    }
  };

  for (let x = 0; x < ww; x++) {
    enqueueBorder(x);
    enqueueBorder((wh - 1) * ww + x);
  }
  for (let y = 1; y < wh - 1; y++) {
    enqueueBorder(y * ww);
    enqueueBorder(y * ww + (ww - 1));
  }

  while (head < tail) {
    const p = queue[head++];
    const x = p % ww;
    const y = (p - x) / ww;
    const pi = p * 4;
    const pr = work[pi];
    const pg = work[pi + 1];
    const pb = work[pi + 2];

    const neighbors = [
      x > 0 ? p - 1 : -1,
      x < ww - 1 ? p + 1 : -1,
      y > 0 ? p - ww : -1,
      y < wh - 1 ? p + ww : -1,
    ];
    for (let i = 0; i < 4; i++) {
      const n = neighbors[i];
      if (n < 0 || isBg[n]) continue;
      const ni = n * 4;
      if (work[ni + 3] < 32) {
        isBg[n] = 1;
        queue[tail++] = n;
        continue;
      }
      if (grad[n] > cfg.edgeBarrier) continue;
      const nr = work[ni];
      const ng = work[ni + 1];
      const nb = work[ni + 2];
      const nearSeed = matchesBgSeed(nr, ng, nb);
      const nearPrev = colorDistSq(pr, pg, pb, nr, ng, nb) <= localDiffSq;
      if (nearSeed && nearPrev) {
        isBg[n] = 1;
        queue[tail++] = n;
      }
    }
  }

  onProgress?.(65, 'Refinando bordes y contraste...');
  await yieldToUi();
  checkAbort();

  // Build soft work mask with gradient-aware cleanup of border halo
  const workMask = new Uint8ClampedArray(pixelCount);
  const cleanupSq = cfg.globalCleanupThreshold * cfg.globalCleanupThreshold;
  for (let i = 0; i < pixelCount; i++) {
    const idx = i * 4;
    if (work[idx + 3] < 16) {
      workMask[i] = 0;
    } else if (isBg[i]) {
      workMask[i] = 0;
    } else {
      // Soft edge confidence near background-color match
      let minDist = Number.POSITIVE_INFINITY;
      for (let s = 0; s < bgSeeds.length; s++) {
        const seed = bgSeeds[s];
        const d = colorDistSq(work[idx], work[idx + 1], work[idx + 2], seed.r, seed.g, seed.b);
        if (d < minDist) minDist = d;
      }
      const touchesBg =
        (i % ww > 0 && isBg[i - 1]) ||
        (i % ww < ww - 1 && isBg[i + 1]) ||
        (i >= ww && isBg[i - ww]) ||
        (i < pixelCount - ww && isBg[i + ww]);
      if (touchesBg && minDist < cleanupSq) {
        workMask[i] = 85;
      } else {
        workMask[i] = 255;
      }
    }
  }

  // If almost everything was marked background (e.g. very uniform subject), protect center oval
  let fgCount = 0;
  for (let i = 0; i < pixelCount; i++) {
    if (workMask[i] > 128) fgCount++;
  }
  if (fgCount < pixelCount * 0.02) {
    for (let y = 0; y < wh; y++) {
      for (let x = 0; x < ww; x++) {
        const dx = (x - ww / 2) / (ww * 0.36);
        const dy = (y - wh / 2) / (wh * 0.42);
        const d = dx * dx + dy * dy;
        if (d < 1) {
          workMask[y * ww + x] = Math.round(Math.min(1, (1 - d) * 3) * 255);
        }
      }
    }
  }

  onProgress?.(90, 'Suavizando máscara final...');
  await yieldToUi();
  checkAbort();

  const smoothedWork =
    cfg.featherRadius > 0
      ? applyGaussianFeather(workMask, ww, wh, cfg.featherRadius)
      : workMask;

  const fullMask = upsampleMask(smoothedWork, ww, wh, width, height);
  onProgress?.(100, 'Máscara local lista');

  return {
    mask: fullMask,
    width,
    height,
    modelUsed: 'local-browser-fallback',
    inferenceMs: Math.round(performance.now() - start),
  };
}
