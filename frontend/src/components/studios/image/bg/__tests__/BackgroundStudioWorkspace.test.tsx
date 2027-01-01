// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, ApiError } from '@/api/client';
import { getJobTypeLabel } from '@/lib/jobHelpers';
import { useCapabilitiesStore } from '@/stores/capabilitiesStore';
import { BackgroundStudioWorkspace } from '../BackgroundStudioWorkspace';
import type { DriveNode } from '@/types/api';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Minimal ImageData polyfill for jsdom
if (typeof globalThis.ImageData === 'undefined') {
  (globalThis as unknown as { ImageData: unknown }).ImageData = class {
    data: Uint8ClampedArray;
    width: number;
    height: number;
    constructor(data: Uint8ClampedArray | number, width: number, height?: number) {
      if (typeof data === 'number') {
        this.width = data;
        this.height = width;
        this.data = new Uint8ClampedArray(this.width * this.height * 4);
      } else {
        this.data = data;
        this.width = width;
        this.height = height ?? data.length / (width * 4);
      }
    }
  };
}

const SAMPLE_NODE: DriveNode = {
  id: 'img-node-1',
  space_id: 'space-1',
  parent_id: null,
  name: 'producto.png',
  is_folder: false,
  mime_type: 'image/png',
  size_bytes: 20480,
  thumbnail_status: 'ready',
  created_at: '2027-01-01T12:00:00Z',
  updated_at: '2027-01-01T12:00:00Z',
};

function makeFakeImage(w = 64, h = 64): HTMLImageElement {
  const img = new Image();
  Object.defineProperty(img, 'naturalWidth', { value: w });
  Object.defineProperty(img, 'naturalHeight', { value: h });
  Object.defineProperty(img, 'width', { value: w });
  Object.defineProperty(img, 'height', { value: h });
  return img;
}

function findButton(rootEl: HTMLElement, text: string): HTMLButtonElement | undefined {
  return Array.from(rootEl.querySelectorAll('button')).find((b) =>
    b.textContent?.trim().includes(text)
  ) as HTMLButtonElement | undefined;
}

describe('BackgroundStudioWorkspace & contract integration', () => {
  let container: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    // Stub canvas 2D context in jsdom
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => {
      return {
        drawImage: vi.fn(),
        clearRect: vi.fn(),
        fillRect: vi.fn(),
        putImageData: vi.fn(),
        save: vi.fn(),
        restore: vi.fn(),
        translate: vi.fn(),
        scale: vi.fn(),
        beginPath: vi.fn(),
        arc: vi.fn(),
        fill: vi.fn(),
        getImageData: (_x: number, _y: number, w: number, h: number) => {
          const data = new Uint8ClampedArray(w * h * 4);
          // White background with red centered subject
          for (let y = 0; y < h; y++) {
            for (let x = 0; x < w; x++) {
              const i = (y * w + x) * 4;
              const isSubject = x > w * 0.3 && x < w * 0.7 && y > h * 0.25 && y < h * 0.75;
              data[i] = isSubject ? 210 : 250;
              data[i + 1] = isSubject ? 30 : 250;
              data[i + 2] = isSubject ? 40 : 250;
              data[i + 3] = 255;
            }
          }
          return { data, width: w, height: h };
        },
        createLinearGradient: () => ({ addColorStop: vi.fn() }),
        createRadialGradient: () => ({ addColorStop: vi.fn() }),
      } as unknown as CanvasRenderingContext2D;
    });
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/jpeg;base64,AAA');

    useCapabilitiesStore.getState().setCapabilities({
      office_enabled: false,
      office_ready: false,
      office_starting: false,
      markdown_editor_enabled: true,
      pdf_studio_enabled: true,
      image_studio_enabled: true,
      converter_enabled: true,
      antivirus_enabled: false,
      office_extensions: [],
      bg_remover_enabled: true,
      bg_remover_service_enabled: true,
      bg_remover_status: 'ready',
      bg_remover_default_profile: 'portrait',
      bg_remover_autosleep_minutes: 15,
      bg_remover_browser_fallback: true,
    });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
    useCapabilitiesStore.getState().resetCapabilities();
  });

  const renderWorkspace = async (
    overrides: Partial<React.ComponentProps<typeof BackgroundStudioWorkspace>> = {}
  ) => {
    await act(async () => {
      root.render(
        React.createElement(
          QueryClientProvider,
          { client: queryClient },
          React.createElement(BackgroundStudioWorkspace, {
            node: SAMPLE_NODE,
            sourceImage: makeFakeImage(64, 64),
            ...overrides,
          })
        )
      );
    });
  };

  it('maps bg_remover capabilities and batch job label correctly', () => {
    const caps = useCapabilitiesStore.getState();
    expect(caps.bgRemoverEnabled).toBe(true);
    expect(caps.bgRemoverServiceEnabled).toBe(true);
    expect(caps.bgRemoverStatus).toBe('ready');
    expect(caps.bgRemoverDefaultProfile).toBe('portrait');
    expect(caps.bgRemoverAutosleepMinutes).toBe(15);
    expect(caps.bgRemoverBrowserFallback).toBe(true);
    expect(getJobTypeLabel('image.remove_bg_batch')).toBe('Quitar fondo con IA (lote)');
  });

  it('renders Spanish controls, inspection views, and zero native checkboxes', async () => {
    await renderWorkspace();

    const text = container.textContent ?? '';
    expect(text).toContain('Transparente');
    expect(text).toContain('Roja');
    expect(text).toContain('Blanco');
    expect(text).toContain('Negro');
    expect(text).toContain('Máscara');
    expect(text).toContain('Alpha Matting');
    expect(text).toContain('Descontaminación (Defringe)');
    expect(text).toContain('Invertir máscara');

    // Strict UI requirement: zero native checkboxes
    expect(container.querySelectorAll('input[type="checkbox"]').length).toBe(0);
    // ToggleSwitch uses role="switch"
    expect(container.querySelectorAll('[role="switch"]').length).toBeGreaterThanOrEqual(2);

    // Navigate through Pincel, Fondo, Acabado and confirm zero native checkboxes in every section
    for (const label of ['Pincel', 'Fondo', 'Acabado']) {
      await act(async () => {
        findButton(container, label)?.click();
      });
      expect(container.querySelectorAll('input[type="checkbox"]').length).toBe(0);
    }
    expect(container.textContent).toContain('Contorno tipo Sticker');
    expect(container.textContent).toContain('Auto-recorte (Trim)');
  });

  it('falls back seamlessly to local browser segmentation on 503 when browser_fallback is enabled', async () => {
    const fetchMaskSpy = vi
      .spyOn(api, 'fetchRemoveBgMask')
      .mockRejectedValueOnce(
        new ApiError(
          503,
          'BG_REMOVER_UNAVAILABLE',
          'Microservicio IA no disponible',
          undefined,
          undefined,
          {
            error: { code: 'BG_REMOVER_UNAVAILABLE', message: 'Microservicio IA no disponible' },
            browser_fallback: true,
          }
        )
      );

    await renderWorkspace();

    const extractBtn = findButton(container, 'Extraer fondo con IA')!;
    await act(async () => {
      extractBtn.click();
    });

    // Wait for local fallback async yields to finish
    await act(async () => {
      await new Promise((r) => setTimeout(r, 120));
    });

    expect(fetchMaskSpy).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('Usando segmentación local en tu navegador');
    expect(container.textContent).toContain('Local ·');
  });
});
