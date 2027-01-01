import type {
  AspectPreset,
  BackgroundSettings,
  BrushSettings,
  CropRect,
  FramingSettings,
  InspectionViewMode,
  ManualLayerPatch,
  MaskRefinementSettings,
  ShadowSettings,
  StickerSettings,
} from './types';

function clampByte(v: number): number {
  if (v <= 0) return 0;
  if (v >= 255) return 255;
  return Math.round(v);
}

/** Parse a hex color string (#RGB or #RRGGBB) into [r, g, b]. Falls back to black. */
export function parseHexColor(hex: string): [number, number, number] {
  const clean = (hex || '').trim().replace(/^#/, '');
  if (/^[0-9a-fA-F]{3}$/.test(clean)) {
    return [
      Number.parseInt(clean[0] + clean[0], 16),
      Number.parseInt(clean[1] + clean[1], 16),
      Number.parseInt(clean[2] + clean[2], 16),
    ];
  }
  if (/^[0-9a-fA-F]{6}$/.test(clean)) {
    return [
      Number.parseInt(clean.slice(0, 2), 16),
      Number.parseInt(clean.slice(2, 4), 16),
      Number.parseInt(clean.slice(4, 6), 16),
    ];
  }
  return [0, 0, 0];
}

/**
 * Create a manual retouch layer storing [overrideWeight, targetAlpha] per pixel.
 * overrideWeight === 0 means untouched (uses raw AI mask 100%).
 */
export function createManualLayer(width: number, height: number): Uint8ClampedArray {
  return new Uint8ClampedArray(Math.max(0, width * height * 2));
}

/** Combine raw AI grayscale mask with manual [weight, target] layer. */
export function combineMaskWithManual(
  rawMask: Uint8ClampedArray,
  manualLayer: Uint8ClampedArray | null,
  pixelCount: number
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(pixelCount);
  if (!manualLayer || manualLayer.length < pixelCount * 2) {
    out.set(rawMask.subarray(0, pixelCount));
    return out;
  }
  for (let i = 0; i < pixelCount; i++) {
    const w = manualLayer[i * 2];
    if (w === 0) {
      out[i] = rawMask[i];
    } else if (w === 255) {
      out[i] = manualLayer[i * 2 + 1];
    } else {
      const t = w / 255;
      out[i] = clampByte(rawMask[i] * (1 - t) + manualLayer[i * 2 + 1] * t);
    }
  }
  return out;
}

/**
 * Separable O(W*H) morphological erosion (radius < 0) or dilation (radius > 0)
 * using a monotonic deque sliding window. Radius is clamped to [-10, +10].
 */
export function applyMorphology(
  alpha: Uint8ClampedArray,
  width: number,
  height: number,
  radius: number
): Uint8ClampedArray {
  const r = Math.max(-30, Math.min(30, Math.round(radius)));
  if (r === 0 || width <= 0 || height <= 0) {
    return new Uint8ClampedArray(alpha);
  }
  const dilate = r > 0;
  const k = Math.abs(r);
  const temp = new Uint8ClampedArray(width * height);
  const out = new Uint8ClampedArray(width * height);

  const maxDim = Math.max(width, height);
  const deque = new Int32Array(maxDim + 1);

  // Horizontal pass
  for (let y = 0; y < height; y++) {
    const row = y * width;
    let head = 0;
    let tail = 0;
    for (let x = 0; x < width + k; x++) {
      if (x < width) {
        const val = alpha[row + x];
        while (
          tail > head &&
          (dilate ? alpha[row + deque[tail - 1]] <= val : alpha[row + deque[tail - 1]] >= val)
        ) {
          tail--;
        }
        deque[tail++] = x;
      }
      const winStart = x - 2 * k;
      if (deque[head] < winStart) {
        head++;
      }
      const outX = x - k;
      if (outX >= 0 && outX < width) {
        temp[row + outX] = alpha[row + deque[head]];
      }
    }
  }

  // Vertical pass
  for (let x = 0; x < width; x++) {
    let head = 0;
    let tail = 0;
    for (let y = 0; y < height + k; y++) {
      if (y < height) {
        const val = temp[y * width + x];
        while (
          tail > head &&
          (dilate
            ? temp[deque[tail - 1] * width + x] <= val
            : temp[deque[tail - 1] * width + x] >= val)
        ) {
          tail--;
        }
        deque[tail++] = y;
      }
      const winStart = y - 2 * k;
      if (deque[head] < winStart) {
        head++;
      }
      const outY = y - k;
      if (outY >= 0 && outY < height) {
        out[outY * width + x] = temp[deque[head] * width + x];
      }
    }
  }

  return out;
}

/** Build a normalized 1D Gaussian kernel. */
function buildGaussianKernel(radius: number): Float32Array {
  const r = Math.max(1, Math.round(radius));
  const sigma = Math.max(0.5, r / 2.2);
  const size = r * 2 + 1;
  const kernel = new Float32Array(size);
  let sum = 0;
  const twoSigmaSq = 2 * sigma * sigma;
  for (let i = -r; i <= r; i++) {
    const w = Math.exp(-(i * i) / twoSigmaSq);
    kernel[i + r] = w;
    sum += w;
  }
  for (let i = 0; i < size; i++) {
    kernel[i] /= sum;
  }
  return kernel;
}

/** Separable Gaussian blur on a single-channel alpha mask (radius 0..60 px). */
export function applyGaussianFeather(
  alpha: Uint8ClampedArray,
  width: number,
  height: number,
  radius: number
): Uint8ClampedArray {
  const r = Math.max(0, Math.min(60, Math.round(radius)));
  if (r === 0 || width <= 0 || height <= 0) {
    return new Uint8ClampedArray(alpha);
  }
  const kernel = buildGaussianKernel(r);
  const temp = new Float32Array(width * height);
  const out = new Uint8ClampedArray(width * height);

  // Horizontal pass
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      let acc = 0;
      for (let k = -r; k <= r; k++) {
        const sx = Math.max(0, Math.min(width - 1, x + k));
        acc += alpha[row + sx] * kernel[k + r];
      }
      temp[row + x] = acc;
    }
  }

  // Vertical pass
  for (let x = 0; x < width; x++) {
    for (let y = 0; y < height; y++) {
      let acc = 0;
      for (let k = -r; k <= r; k++) {
        const sy = Math.max(0, Math.min(height - 1, y + k));
        acc += temp[sy * width + x] * kernel[k + r];
      }
      out[y * width + x] = clampByte(acc);
    }
  }

  return out;
}

/**
 * Contrast / threshold shaping on alpha mask (0..100%).
 * 0 = unchanged, 100 = hard binary cut around 128.
 */
export function applyContrastThreshold(
  alpha: Uint8ClampedArray,
  contrastPct: number
): Uint8ClampedArray {
  const c = Math.max(0, Math.min(100, contrastPct));
  const out = new Uint8ClampedArray(alpha.length);
  if (c <= 0.01) {
    out.set(alpha);
    return out;
  }
  if (c >= 99.5) {
    for (let i = 0; i < alpha.length; i++) {
      out[i] = alpha[i] >= 128 ? 255 : 0;
    }
    return out;
  }
  // Smooth steepening factor from 1x at 0% to ~20x near 100%
  const t = c / 100;
  const gain = 1 + t * t * 19;
  for (let i = 0; i < alpha.length; i++) {
    const norm = alpha[i] / 255;
    const centered = (norm - 0.5) * gain + 0.5;
    out[i] = clampByte(centered * 255);
  }
  return out;
}

/** Invert a grayscale alpha mask (255 - a). */
export function invertMask(alpha: Uint8ClampedArray): Uint8ClampedArray {
  const out = new Uint8ClampedArray(alpha.length);
  for (let i = 0; i < alpha.length; i++) {
    out[i] = 255 - alpha[i];
  }
  return out;
}

/** Run the full non-destructive mask refinement pipeline. */
export function computeRefinedMask(
  rawMask: Uint8ClampedArray,
  manualLayer: Uint8ClampedArray | null,
  width: number,
  height: number,
  settings: MaskRefinementSettings
): Uint8ClampedArray {
  const pixelCount = width * height;
  let mask = combineMaskWithManual(rawMask, manualLayer, pixelCount);
  if (settings.invert) {
    mask = invertMask(mask);
  }
  if (settings.edgeShift !== 0) {
    const clampedShift = Math.max(-10, Math.min(10, Math.round(settings.edgeShift)));
    mask = applyMorphology(mask, width, height, clampedShift);
  }
  if (settings.feather > 0) {
    const clampedFeather = Math.max(0, Math.min(15, Math.round(settings.feather)));
    mask = applyGaussianFeather(mask, width, height, clampedFeather);
  }
  if (settings.contrast > 0) {
    mask = applyContrastThreshold(mask, settings.contrast);
  }
  return mask;
}

/**
 * Color decontamination (defringe) on semi-transparent edge pixels.
 * Replaces halo background colors in translucent borders with nearby opaque foreground color.
 */
export function applyDefringe(
  sourceRgba: Uint8ClampedArray,
  alpha: Uint8ClampedArray,
  width: number,
  height: number,
  strengthPct: number
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(sourceRgba);
  const strength = Math.max(0, Math.min(100, strengthPct)) / 100;
  if (strength <= 0.001 || width <= 2 || height <= 2) {
    return out;
  }

  // Two fast passes of weighted neighbor bleeding from strong foreground pixels
  const radius = 3;
  const srcR = new Float32Array(width * height);
  const srcG = new Float32Array(width * height);
  const srcB = new Float32Array(width * height);
  const srcW = new Float32Array(width * height);

  for (let i = 0; i < width * height; i++) {
    const a = alpha[i];
    if (a >= 210) {
      const idx = i * 4;
      srcR[i] = sourceRgba[idx];
      srcG[i] = sourceRgba[idx + 1];
      srcB[i] = sourceRgba[idx + 2];
      srcW[i] = 1;
    }
  }

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      const a = alpha[i];
      if (a <= 4 || a >= 245) continue;

      let sumR = 0;
      let sumG = 0;
      let sumB = 0;
      let sumW = 0;

      const y0 = Math.max(0, y - radius);
      const y1 = Math.min(height - 1, y + radius);
      const x0 = Math.max(0, x - radius);
      const x1 = Math.min(width - 1, x + radius);

      for (let ny = y0; ny <= y1; ny++) {
        const row = ny * width;
        for (let nx = x0; nx <= x1; nx++) {
          const ni = row + nx;
          const nw = srcW[ni];
          if (nw <= 0) continue;
          const dx = nx - x;
          const dy = ny - y;
          const distW = nw / (1 + dx * dx + dy * dy);
          sumR += srcR[ni] * distW;
          sumG += srcG[ni] * distW;
          sumB += srcB[ni] * distW;
          sumW += distW;
        }
      }

      if (sumW > 0) {
        // Stronger decontamination when pixel is more translucent
        const edgeFactor = Math.min(1, ((250 - a) / 220) * strength);
        const avgR = sumR / sumW;
        const avgG = sumG / sumW;
        const avgB = sumB / sumW;
        const idx = i * 4;
        out[idx] = clampByte(sourceRgba[idx] * (1 - edgeFactor) + avgR * edgeFactor);
        out[idx + 1] = clampByte(sourceRgba[idx + 1] * (1 - edgeFactor) + avgG * edgeFactor);
        out[idx + 2] = clampByte(sourceRgba[idx + 2] * (1 - edgeFactor) + avgB * edgeFactor);
      }
    }
  }

  return out;
}

/** Snapshot a rectangular region of manualLayer (2 bytes per pixel). */
export function snapshotManualPatch(
  manualLayer: Uint8ClampedArray,
  width: number,
  x: number,
  y: number,
  w: number,
  h: number
): Uint8ClampedArray {
  const buf = new Uint8ClampedArray(w * h * 2);
  for (let row = 0; row < h; row++) {
    const srcStart = ((y + row) * width + x) * 2;
    const dstStart = row * w * 2;
    buf.set(manualLayer.subarray(srcStart, srcStart + w * 2), dstStart);
  }
  return buf;
}

/** Restore a rectangular region snapshot into manualLayer. */
export function applyManualPatch(
  manualLayer: Uint8ClampedArray,
  width: number,
  patch: ManualLayerPatch,
  direction: 'undo' | 'redo'
): void {
  const data = direction === 'undo' ? patch.before : patch.after;
  for (let row = 0; row < patch.h; row++) {
    const dstStart = ((patch.y + row) * width + patch.x) * 2;
    const srcStart = row * patch.w * 2;
    manualLayer.set(data.subarray(srcStart, srcStart + patch.w * 2), dstStart);
  }
}

/**
 * Paint a smooth brush segment (restore or erase) onto manualLayer in place.
 * Returns the affected bounding box or null if outside image bounds.
 */
export function applyBrushStroke(
  manualLayer: Uint8ClampedArray,
  width: number,
  height: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  brush: Pick<BrushSettings, 'tool' | 'size' | 'hardness' | 'opacity'>
): { x: number; y: number; w: number; h: number } | null {
  if (brush.tool !== 'restore' && brush.tool !== 'erase') return null;
  const radius = Math.max(1, brush.size / 2);
  const hardness = Math.max(0, Math.min(100, brush.hardness)) / 100;
  const opacity = Math.max(0.01, Math.min(1, brush.opacity / 100));
  const targetVal = brush.tool === 'restore' ? 255 : 0;

  const minX = Math.max(0, Math.floor(Math.min(x0, x1) - radius - 1));
  const maxX = Math.min(width - 1, Math.ceil(Math.max(x0, x1) + radius + 1));
  const minY = Math.max(0, Math.floor(Math.min(y0, y1) - radius - 1));
  const maxY = Math.min(height - 1, Math.ceil(Math.max(y0, y1) + radius + 1));
  if (minX > maxX || minY > maxY) return null;

  const segDx = x1 - x0;
  const segDy = y1 - y0;
  const segLenSq = segDx * segDx + segDy * segDy;
  const innerRadius = radius * hardness;
  const falloffSpan = Math.max(0.001, radius - innerRadius);

  for (let py = minY; py <= maxY; py++) {
    const rowOffset = py * width;
    for (let px = minX; px <= maxX; px++) {
      let t = 0;
      if (segLenSq > 0.0001) {
        t = ((px - x0) * segDx + (py - y0) * segDy) / segLenSq;
        if (t < 0) t = 0;
        else if (t > 1) t = 1;
      }
      const cx = x0 + t * segDx;
      const cy = y0 + t * segDy;
      const dist = Math.hypot(px - cx, py - cy);
      if (dist > radius) continue;

      let falloff = 1;
      if (dist > innerRadius) {
        const norm = 1 - (dist - innerRadius) / falloffSpan;
        falloff = norm * norm * (3 - 2 * norm); // smoothstep
      }
      const alphaAdd = falloff * opacity;
      if (alphaAdd <= 0.001) continue;

      const idx = (rowOffset + px) * 2;
      const prevW = manualLayer[idx] / 255;
      const prevT = manualLayer[idx + 1];

      const nextW = prevW + (1 - prevW) * alphaAdd;
      const blendRatio = nextW > 0.0001 ? alphaAdd / Math.max(nextW, alphaAdd) : 1;
      const nextT = prevW < 0.001 ? targetVal : prevT * (1 - blendRatio) + targetVal * blendRatio;

      manualLayer[idx] = clampByte(nextW * 255);
      manualLayer[idx + 1] = clampByte(nextT);
    }
  }

  return { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 };
}

/**
 * Magic wand BFS flood-fill from (seedX, seedY) by RGB similarity with tolerance 0..100.
 * Erases connected similar-color pixels inside closed holes (writes weight=255, target=0).
 */
export function applyMagicWand(
  sourceRgba: Uint8ClampedArray,
  manualLayer: Uint8ClampedArray,
  width: number,
  height: number,
  seedX: number,
  seedY: number,
  tolerancePct: number
): { patch: ManualLayerPatch | null; erasedCount: number } {
  const sx = Math.floor(seedX);
  const sy = Math.floor(seedY);
  if (sx < 0 || sx >= width || sy < 0 || sy >= height) {
    return { patch: null, erasedCount: 0 };
  }
  const seedIdx = (sy * width + sx) * 4;
  const sr = sourceRgba[seedIdx];
  const sg = sourceRgba[seedIdx + 1];
  const sb = sourceRgba[seedIdx + 2];

  // Max Euclidean RGB distance is sqrt(3 * 255^2) ~= 441.67
  const tol = Math.max(0, Math.min(100, tolerancePct));
  const maxDist = (tol / 100) * 260;
  const maxDistSq = maxDist * maxDist;

  const pixelCount = width * height;
  const visited = new Uint8Array(pixelCount);
  const selected = new Int32Array(pixelCount);
  let head = 0;
  let tail = 0;

  const start = sy * width + sx;
  visited[start] = 1;
  selected[tail++] = start;

  let minX = sx;
  let maxX = sx;
  let minY = sy;
  let maxY = sy;

  while (head < tail) {
    const p = selected[head++];
    const x = p % width;
    const y = (p - x) / width;

    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;

    const neighbors = [
      x > 0 ? p - 1 : -1,
      x < width - 1 ? p + 1 : -1,
      y > 0 ? p - width : -1,
      y < height - 1 ? p + width : -1,
    ];
    for (let i = 0; i < 4; i++) {
      const n = neighbors[i];
      if (n < 0 || visited[n]) continue;
      visited[n] = 1;
      const ni = n * 4;
      const dr = sourceRgba[ni] - sr;
      const dg = sourceRgba[ni + 1] - sg;
      const db = sourceRgba[ni + 2] - sb;
      if (dr * dr + dg * dg + db * db <= maxDistSq) {
        selected[tail++] = n;
      }
    }
  }

  if (tail === 0) return { patch: null, erasedCount: 0 };

  const w = maxX - minX + 1;
  const h = maxY - minY + 1;
  const before = snapshotManualPatch(manualLayer, width, minX, minY, w, h);

  for (let i = 0; i < tail; i++) {
    const p = selected[i];
    manualLayer[p * 2] = 255;
    manualLayer[p * 2 + 1] = 0;
  }

  const after = snapshotManualPatch(manualLayer, width, minX, minY, w, h);
  return {
    patch: { x: minX, y: minY, w, h, before, after },
    erasedCount: tail,
  };
}

/**
 * Compute trim bounding box around visible subject with padding (0..25%)
 * and optional aspect-ratio framing preset (centered automatically).
 */
export function computeTrimBounds(
  alpha: Uint8ClampedArray,
  width: number,
  height: number,
  paddingPct: number,
  aspectPreset: AspectPreset,
  alphaThreshold = 12
): CropRect {
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;

  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      if (alpha[row + x] > alphaThreshold) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }

  // Fallback to full canvas if mask is completely empty
  if (maxX < minX || maxY < minY) {
    return applyAspectToRect({ x: 0, y: 0, width, height }, aspectPreset);
  }

  let boxW = maxX - minX + 1;
  let boxH = maxY - minY + 1;
  const padFrac = Math.max(0, Math.min(25, paddingPct)) / 100;
  const pad = Math.round(Math.max(boxW, boxH) * padFrac);

  let x = minX - pad;
  let y = minY - pad;
  boxW += pad * 2;
  boxH += pad * 2;

  return applyAspectToRect({ x, y, width: Math.max(1, boxW), height: Math.max(1, boxH) }, aspectPreset);
}

/** Expand & center a CropRect to match a target aspect preset without clipping subject. */
export function applyAspectToRect(rect: CropRect, preset: AspectPreset): CropRect {
  if (preset === 'original') return rect;
  const ratios: Record<Exclude<AspectPreset, 'original'>, number> = {
    '1:1': 1,
    '4:5': 4 / 5,
    '16:9': 16 / 9,
  };
  const targetRatio = ratios[preset];
  const currentRatio = rect.width / Math.max(1, rect.height);
  const cx = rect.x + rect.width / 2;
  const cy = rect.y + rect.height / 2;

  let newW = rect.width;
  let newH = rect.height;
  if (currentRatio > targetRatio) {
    newH = Math.ceil(rect.width / targetRatio);
  } else if (currentRatio < targetRatio) {
    newW = Math.ceil(rect.height * targetRatio);
  }

  return {
    x: Math.round(cx - newW / 2),
    y: Math.round(cy - newH / 2),
    width: Math.max(1, newW),
    height: Math.max(1, newH),
  };
}

/** Build an ImageData-ready Uint8ClampedArray for the cutout subject with optional defringe. */
export function buildCutoutRgba(
  sourceRgba: Uint8ClampedArray,
  refinedAlpha: Uint8ClampedArray,
  width: number,
  height: number,
  defringePct: number
): Uint8ClampedArray {
  const rgb =
    defringePct > 0
      ? applyDefringe(sourceRgba, refinedAlpha, width, height, defringePct)
      : sourceRgba;
  const out = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const idx = i * 4;
    out[idx] = rgb[idx];
    out[idx + 1] = rgb[idx + 1];
    out[idx + 2] = rgb[idx + 2];
    out[idx + 3] = refinedAlpha[i];
  }
  return out;
}

/** Build an ImageData-ready Uint8ClampedArray for mask-only or Rubylith red inspection view. */
export function buildInspectionRgba(
  sourceRgba: Uint8ClampedArray,
  refinedAlpha: Uint8ClampedArray,
  width: number,
  height: number,
  viewMode: Exclude<InspectionViewMode, 'transparent' | 'white' | 'black'>
): Uint8ClampedArray {
  const count = width * height;
  const out = new Uint8ClampedArray(count * 4);
  if (viewMode === 'mask') {
    for (let i = 0; i < count; i++) {
      const a = refinedAlpha[i];
      const idx = i * 4;
      out[idx] = a;
      out[idx + 1] = a;
      out[idx + 2] = a;
      out[idx + 3] = 255;
    }
    return out;
  }
  // Rubylith 50% red overlay on masked-out (background) pixels
  for (let i = 0; i < count; i++) {
    const idx = i * 4;
    const bgWeight = (1 - refinedAlpha[i] / 255) * 0.55;
    out[idx] = clampByte(sourceRgba[idx] * (1 - bgWeight) + 239 * bgWeight);
    out[idx + 1] = clampByte(sourceRgba[idx + 1] * (1 - bgWeight) + 38 * bgWeight);
    out[idx + 2] = clampByte(sourceRgba[idx + 2] * (1 - bgWeight) + 38 * bgWeight);
    out[idx + 3] = 255;
  }
  return out;
}

/** Compute tinted single-color RGBA layer from an alpha mask (used for sticker outline / shadows). */
export function buildTintedMaskRgba(
  alpha: Uint8ClampedArray,
  colorHex: string,
  opacity = 1
): Uint8ClampedArray {
  const [r, g, b] = parseHexColor(colorHex);
  const out = new Uint8ClampedArray(alpha.length * 4);
  const op = Math.max(0, Math.min(1, opacity));
  for (let i = 0; i < alpha.length; i++) {
    const idx = i * 4;
    out[idx] = r;
    out[idx + 1] = g;
    out[idx + 2] = b;
    out[idx + 3] = clampByte(alpha[i] * op);
  }
  return out;
}

/** Find bottom-most visible subject Y pixel for realistic contact shadow placement. */
export function findSubjectBottomY(
  alpha: Uint8ClampedArray,
  width: number,
  height: number,
  threshold = 32
): { minX: number; maxX: number; maxY: number } {
  let minX = width;
  let maxX = -1;
  let maxY = -1;
  for (let y = height - 1; y >= 0; y--) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      if (alpha[row + x] > threshold) {
        if (y > maxY) maxY = y;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
      }
    }
    if (maxY >= 0 && y < maxY - Math.round(height * 0.25)) break;
  }
  if (maxY < 0) {
    return { minX: 0, maxX: width - 1, maxY: height - 1 };
  }
  return { minX, maxX, maxY };
}

function makeTempCanvas(width: number, height: number): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = width;
  c.height = height;
  return c;
}

function toImageData(data: Uint8ClampedArray, width: number, height: number): ImageData {
  // TypeScript 5.7+ narrows ImageDataArray to ArrayBuffer-backed Uint8ClampedArray.
  return new ImageData(data as Uint8ClampedArray<ArrayBuffer>, width, height);
}

export interface ComposeOptions {
  width: number;
  height: number;
  sourceCanvas: HTMLCanvasElement;
  sourceRgba: Uint8ClampedArray;
  refinedAlpha: Uint8ClampedArray;
  refinement: MaskRefinementSettings;
  background: BackgroundSettings;
  backgroundImage?: HTMLImageElement | HTMLCanvasElement | null;
  shadow: ShadowSettings;
  sticker: StickerSettings;
  framing: FramingSettings;
  inspectionView?: InspectionViewMode;
  forExport?: boolean;
  /** Optional fallback solid color when exporting JPEG over transparent background */
  exportBgFallback?: string;
}

/** Draw a background layer (solid, gradient, image, or portrait blur) into ctx. */
function drawBackgroundLayer(
  ctx: CanvasRenderingContext2D,
  outW: number,
  outH: number,
  crop: CropRect,
  sourceCanvas: HTMLCanvasElement,
  background: BackgroundSettings,
  backgroundImage?: HTMLImageElement | HTMLCanvasElement | null,
  inspectionView?: InspectionViewMode,
  forExport?: boolean,
  exportBgFallback?: string
): void {
  if (!forExport) {
    if (inspectionView === 'white') {
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, outW, outH);
      return;
    }
    if (inspectionView === 'black') {
      ctx.fillStyle = '#000000';
      ctx.fillRect(0, 0, outW, outH);
      return;
    }
  }

  if (background.mode === 'transparent') {
    if (exportBgFallback) {
      ctx.fillStyle = exportBgFallback;
      ctx.fillRect(0, 0, outW, outH);
    }
    return;
  }

  if (background.mode === 'solid') {
    ctx.fillStyle = background.solidColor || '#FFFFFF';
    ctx.fillRect(0, 0, outW, outH);
    return;
  }

  if (background.mode === 'gradient') {
    let grad: CanvasGradient;
    if (background.gradientType === 'radial') {
      const cx = outW / 2;
      const cy = outH / 2;
      const rad = Math.hypot(outW, outH) / 2;
      grad = ctx.createRadialGradient(cx, cy, 0, cx, cy, rad);
    } else {
      const angleRad = ((background.gradientAngle - 90) * Math.PI) / 180;
      const halfDiag = Math.hypot(outW, outH) / 2;
      const cx = outW / 2;
      const cy = outH / 2;
      const dx = Math.cos(angleRad) * halfDiag;
      const dy = Math.sin(angleRad) * halfDiag;
      grad = ctx.createLinearGradient(cx - dx, cy - dy, cx + dx, cy + dy);
    }
    grad.addColorStop(0, background.gradientColorA || '#3B82F6');
    grad.addColorStop(1, background.gradientColorB || '#1E1B4B');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, outW, outH);
    return;
  }

  if (background.mode === 'portrait_blur') {
    const blurPx = Math.max(0, Math.min(30, background.portraitBlur));
    ctx.save();
    if (blurPx > 0) {
      ctx.filter = `blur(${blurPx}px)`;
    }
    // Slight bleed to prevent dark blurred edges
    const bleed = blurPx > 0 ? blurPx * 1.5 : 0;
    ctx.drawImage(
      sourceCanvas,
      crop.x,
      crop.y,
      crop.width,
      crop.height,
      -bleed,
      -bleed,
      outW + bleed * 2,
      outH + bleed * 2
    );
    ctx.restore();
    return;
  }

  if (background.mode === 'image' && backgroundImage) {
    const imgW =
      backgroundImage instanceof HTMLImageElement
        ? backgroundImage.naturalWidth || backgroundImage.width
        : backgroundImage.width;
    const imgH =
      backgroundImage instanceof HTMLImageElement
        ? backgroundImage.naturalHeight || backgroundImage.height
        : backgroundImage.height;
    if (imgW > 0 && imgH > 0) {
      const scale =
        background.imageFit === 'contain'
          ? Math.min(outW / imgW, outH / imgH)
          : Math.max(outW / imgW, outH / imgH);
      const drawW = imgW * scale;
      const drawH = imgH * scale;
      const dx = (outW - drawW) / 2;
      const dy = (outH - drawH) / 2;
      ctx.save();
      if (background.imageBlur > 0) {
        ctx.filter = `blur(${Math.min(30, background.imageBlur)}px)`;
      }
      ctx.drawImage(backgroundImage, dx, dy, drawW, drawH);
      ctx.restore();
    }
  }
}

/**
 * Full real-time canvas composition:
 * Background -> Contact/Drop Shadow -> Sticker Outline -> Defringed Cutout Subject
 * Supports auto-crop trim, aspect presets, and Rubylith / Mask-only inspection views.
 */
export function composeToCanvas(opts: ComposeOptions): HTMLCanvasElement {
  const {
    width,
    height,
    sourceCanvas,
    sourceRgba,
    refinedAlpha,
    refinement,
    background,
    backgroundImage,
    shadow,
    sticker,
    framing,
    inspectionView = 'transparent',
    forExport = false,
    exportBgFallback,
  } = opts;

  const crop: CropRect =
    framing.autoCrop || framing.aspectPreset !== 'original'
      ? framing.autoCrop
        ? computeTrimBounds(refinedAlpha, width, height, framing.paddingPct, framing.aspectPreset)
        : applyAspectToRect({ x: 0, y: 0, width, height }, framing.aspectPreset)
      : { x: 0, y: 0, width, height };

  const outCanvas = makeTempCanvas(crop.width, crop.height);
  const ctx = outCanvas.getContext('2d');
  if (!ctx) return outCanvas;

  // Inspection modes that replace the composition directly (never used on export)
  if (!forExport && (inspectionView === 'rubylith' || inspectionView === 'mask')) {
    const viewData = buildInspectionRgba(sourceRgba, refinedAlpha, width, height, inspectionView);
    const full = makeTempCanvas(width, height);
    const fCtx = full.getContext('2d');
    if (fCtx) {
      fCtx.putImageData(toImageData(viewData, width, height), 0, 0);
      ctx.fillStyle = '#000000';
      ctx.fillRect(0, 0, crop.width, crop.height);
      ctx.drawImage(full, -crop.x, -crop.y);
    }
    return outCanvas;
  }

  // 1) Background
  drawBackgroundLayer(
    ctx,
    crop.width,
    crop.height,
    crop,
    sourceCanvas,
    background,
    backgroundImage,
    inspectionView,
    forExport,
    exportBgFallback
  );

  // 2) Shadow behind subject / sticker
  const shadowOpacity = Math.max(0, Math.min(100, shadow.opacity)) / 100;
  if (shadow.type !== 'none' && shadowOpacity > 0.005) {
    if (shadow.type === 'drop') {
      const shadowBaseAlpha = sticker.enabled
        ? applyMorphology(refinedAlpha, width, height, Math.max(1, Math.min(30, sticker.thickness)))
        : refinedAlpha;
      const blurred =
        shadow.blur > 0
          ? applyGaussianFeather(shadowBaseAlpha, width, height, Math.min(30, Math.round(shadow.blur / 2)))
          : shadowBaseAlpha;
      const shadowRgba = buildTintedMaskRgba(blurred, shadow.color, shadowOpacity);
      const sCanvas = makeTempCanvas(width, height);
      const sCtx = sCanvas.getContext('2d');
      if (sCtx) {
        sCtx.putImageData(toImageData(shadowRgba, width, height), 0, 0);
        ctx.drawImage(
          sCanvas,
          -crop.x + shadow.offsetX,
          -crop.y + shadow.offsetY
        );
      }
    } else if (shadow.type === 'contact') {
      const bounds = findSubjectBottomY(refinedAlpha, width, height);
      const footW = Math.max(20, (bounds.maxX - bounds.minX + 1) * 0.82);
      const footH = Math.max(8, Math.min(height * 0.14, (shadow.blur + 12) * 0.75));
      const cx = (bounds.minX + bounds.maxX) / 2 - crop.x + shadow.offsetX;
      const cy = bounds.maxY - crop.y + shadow.offsetY * 0.35;
      const [sr, sg, sb] = parseHexColor(shadow.color);

      ctx.save();
      ctx.translate(cx, cy);
      ctx.scale(1, Math.max(0.15, footH / Math.max(1, footW)));
      const rad = footW / 2;
      const grad = ctx.createRadialGradient(0, 0, rad * 0.05, 0, 0, rad);
      grad.addColorStop(0, `rgba(${sr}, ${sg}, ${sb}, ${shadowOpacity})`);
      grad.addColorStop(0.6, `rgba(${sr}, ${sg}, ${sb}, ${shadowOpacity * 0.45})`);
      grad.addColorStop(1, `rgba(${sr}, ${sg}, ${sb}, 0)`);
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(0, 0, rad, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }
  }

  // 3) Sticker outline
  if (sticker.enabled && sticker.thickness > 0) {
    const dilated = applyMorphology(
      refinedAlpha,
      width,
      height,
      Math.max(1, Math.min(30, Math.round(sticker.thickness)))
    );
    const smoothed = applyGaussianFeather(dilated, width, height, 1);
    const stickerRgba = buildTintedMaskRgba(smoothed, sticker.color || '#FFFFFF', 1);
    const stCanvas = makeTempCanvas(width, height);
    const stCtx = stCanvas.getContext('2d');
    if (stCtx) {
      stCtx.putImageData(toImageData(stickerRgba, width, height), 0, 0);
      ctx.drawImage(stCanvas, -crop.x, -crop.y);
    }
  }

  // 4) Cutout subject with optional defringe
  const cutoutRgba = buildCutoutRgba(
    sourceRgba,
    refinedAlpha,
    width,
    height,
    refinement.defringe
  );
  const subCanvas = makeTempCanvas(width, height);
  const subCtx = subCanvas.getContext('2d');
  if (subCtx) {
    subCtx.putImageData(toImageData(cutoutRgba, width, height), 0, 0);
    ctx.drawImage(subCanvas, -crop.x, -crop.y);
  }

  return outCanvas;
}
