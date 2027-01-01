import type { BgRemoverProfile } from '@/types/api';

export interface BgProfileOption {
  id: BgRemoverProfile;
  label: string;
  shortLabel: string;
  description: string;
}

export const BG_PROFILE_OPTIONS: BgProfileOption[] = [
  {
    id: 'balanced',
    label: 'Automático (Equilibrado)',
    shortLabel: 'Automático',
    description: 'Buen equilibrio entre precisión y velocidad para casi cualquier foto.',
  },
  {
    id: 'portrait',
    label: 'Retratos y cabello',
    shortLabel: 'Retratos',
    description: 'Preserva mechones de cabello, siluetas humanas y bordes suaves.',
  },
  {
    id: 'product',
    label: 'Productos y objetos',
    shortLabel: 'Productos',
    description: 'Recortes limpios y nítidos ideales para catálogos y comercio.',
  },
  {
    id: 'anime',
    label: 'Ilustración / Anime',
    shortLabel: 'Ilustración',
    description: 'Optimizado para dibujos, personajes 2D, logos e ilustraciones.',
  },
];

export type InspectionViewMode = 'transparent' | 'rubylith' | 'white' | 'black' | 'mask';

export const INSPECTION_VIEW_OPTIONS: Array<{
  id: InspectionViewMode;
  label: string;
  shortLabel: string;
}> = [
  { id: 'transparent', label: 'Transparente (ajedrez)', shortLabel: 'Transparente' },
  { id: 'rubylith', label: 'Superposición roja (50%)', shortLabel: 'Roja' },
  { id: 'white', label: 'Sobre blanco', shortLabel: 'Blanco' },
  { id: 'black', label: 'Sobre negro', shortLabel: 'Negro' },
  { id: 'mask', label: 'Solo máscara (grises)', shortLabel: 'Máscara' },
];

export type RetouchTool = 'restore' | 'erase' | 'wand' | 'pan';

export type BackgroundMode = 'transparent' | 'solid' | 'gradient' | 'image' | 'portrait_blur';

export type GradientType = 'linear' | 'radial';

export type BgImageFit = 'cover' | 'contain';

export type ShadowType = 'none' | 'drop' | 'contact';

export type AspectPreset = 'original' | '1:1' | '4:5' | '16:9';

export const SOLID_COLOR_PRESETS = [
  { hex: '#FFFFFF', label: 'Blanco' },
  { hex: '#000000', label: 'Negro' },
  { hex: '#E5E7EB', label: 'Gris claro' },
  { hex: '#3B82F6', label: 'Azul' },
  { hex: '#F5F0E6', label: 'Crema' },
] as const;

export interface AiExtractionOptions {
  profile: BgRemoverProfile;
  alphaMatting: boolean;
  fgThreshold: number; // 0..255
  bgThreshold: number; // 0..255
  erodeSize: number; // 0..40
}

export interface MaskRefinementSettings {
  edgeShift: number; // -10..+10 px (erosion/dilation)
  feather: number; // 0..15 px (gaussian blur)
  contrast: number; // 0..100 %
  invert: boolean;
  defringe: number; // 0..100 % (color decontamination)
}

export interface BrushSettings {
  tool: RetouchTool;
  size: number; // 4..180 px
  hardness: number; // 0..100 %
  opacity: number; // 5..100 %
  wandTolerance: number; // 0..100
}

export interface BackgroundSettings {
  mode: BackgroundMode;
  solidColor: string;
  gradientColorA: string;
  gradientColorB: string;
  gradientType: GradientType;
  gradientAngle: number; // 0..360 deg
  imageFit: BgImageFit;
  imageBlur: number; // 0..30 px
  portraitBlur: number; // 0..30 px
}

export interface ShadowSettings {
  type: ShadowType;
  blur: number; // 0..60 px
  offsetX: number; // -80..80 px
  offsetY: number; // -80..80 px
  opacity: number; // 0..100 %
  color: string;
}

export interface StickerSettings {
  enabled: boolean;
  thickness: number; // 1..30 px
  color: string;
}

export interface FramingSettings {
  autoCrop: boolean;
  paddingPct: number; // 0..25 %
  aspectPreset: AspectPreset;
}

export const DEFAULT_AI_OPTIONS: AiExtractionOptions = {
  profile: 'balanced',
  alphaMatting: false,
  fgThreshold: 240,
  bgThreshold: 10,
  erodeSize: 10,
};

export const DEFAULT_REFINEMENT: MaskRefinementSettings = {
  edgeShift: 0,
  feather: 0,
  contrast: 0,
  invert: false,
  defringe: 25,
};

export const DEFAULT_BRUSH: BrushSettings = {
  tool: 'erase',
  size: 40,
  hardness: 65,
  opacity: 100,
  wandTolerance: 28,
};

export const DEFAULT_BACKGROUND: BackgroundSettings = {
  mode: 'transparent',
  solidColor: '#FFFFFF',
  gradientColorA: '#3B82F6',
  gradientColorB: '#1E1B4B',
  gradientType: 'linear',
  gradientAngle: 135,
  imageFit: 'cover',
  imageBlur: 0,
  portraitBlur: 12,
};

export const DEFAULT_SHADOW: ShadowSettings = {
  type: 'none',
  blur: 18,
  offsetX: 0,
  offsetY: 14,
  opacity: 45,
  color: '#000000',
};

export const DEFAULT_STICKER: StickerSettings = {
  enabled: false,
  thickness: 8,
  color: '#FFFFFF',
};

export const DEFAULT_FRAMING: FramingSettings = {
  autoCrop: false,
  paddingPct: 5,
  aspectPreset: 'original',
};

export interface MaskMetadata {
  width: number;
  height: number;
  modelUsed: string;
  inferenceMs: number;
  cached: boolean;
  source: 'server' | 'browser';
}

export interface BgExportResult {
  hasTransparency: boolean;
  fallbackFillColor: string;
  isActive: boolean;
  renderFullCanvas: () => HTMLCanvasElement | null;
}

export interface ManualLayerPatch {
  x: number;
  y: number;
  w: number;
  h: number;
  before: Uint8ClampedArray;
  after: Uint8ClampedArray;
}

export interface CropRect {
  x: number;
  y: number;
  width: number;
  height: number;
}
