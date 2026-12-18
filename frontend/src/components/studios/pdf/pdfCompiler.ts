import { StaticCanvas } from 'fabric';
import {
  PDFCheckBox,
  PDFDocument,
  PDFDropdown,
  PDFRadioGroup,
  PDFTextField,
  degrees,
} from 'pdf-lib';

export interface StudioPage {
  uid: string;
  /** Index into sourceDocsBytes (0 = primary PDF, >0 = merged PDFs) */
  sourceDocIndex: number;
  /** 0-based page index inside sourceDocIndex; -1 for newly inserted blank page */
  sourcePageIndex: number;
  /** Unrotated source media width in PDF points */
  mediaWidthPt: number;
  /** Unrotated source media height in PDF points */
  mediaHeightPt: number;
  /** Base rotation of source page (0, 90, 180, 270) */
  baseRotation: number;
  /** User rotation delta added in studio (0, 90, 180, 270) */
  rotation: number;
  /** Fabric.js JSON serialized at visual (displayWidthPt x displayHeightPt) space */
  fabricJson: Record<string, unknown> | null;
  /** Visual page dimensions when fabricJson was saved */
  canvasWidthPt: number;
  canvasHeightPt: number;
}

export interface AcroFormFieldInfo {
  name: string;
  kind: 'text' | 'checkbox' | 'dropdown' | 'radio';
  options?: string[];
  value: string | boolean;
  widgets: Array<{
    pageIndex: number; // 0-based primary doc page index
    x: number;
    y: number;
    width: number;
    height: number;
    pageWidth: number;
    pageHeight: number;
  }>;
}

export function getVisualPageSize(page: StudioPage): { width: number; height: number } {
  const totalRot = (((page.baseRotation + page.rotation) % 360) + 360) % 360;
  if (totalRot === 90 || totalRot === 270) {
    return { width: page.mediaHeightPt, height: page.mediaWidthPt };
  }
  return { width: page.mediaWidthPt, height: page.mediaHeightPt };
}

export function parsePageRange(input: string, totalPages: number): number[] {
  const out: number[] = [];
  const seen = new Set<number>();
  const parts = input
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);

  for (const part of parts) {
    const rangeMatch = part.match(/^(\d+)\s*-\s*(\d+)$/);
    if (rangeMatch) {
      const a = Math.max(1, Number(rangeMatch[1]));
      const b = Math.min(totalPages, Number(rangeMatch[2]));
      if (a <= b) {
        for (let p = a; p <= b; p++) {
          if (!seen.has(p - 1)) {
            seen.add(p - 1);
            out.push(p - 1);
          }
        }
      }
    } else if (/^\d+$/.test(part)) {
      const p = Number(part);
      if (p >= 1 && p <= totalPages && !seen.has(p - 1)) {
        seen.add(p - 1);
        out.push(p - 1);
      }
    }
  }
  return out;
}

export async function inspectPdfDocument(bytes: Uint8Array): Promise<{
  pages: StudioPage[];
  acroFields: AcroFormFieldInfo[];
}> {
  const doc = await PDFDocument.load(bytes, { ignoreEncryption: true });
  const pdfPages = doc.getPages();
  const pageRefToIndex = new Map<unknown, number>();

  const studioPages: StudioPage[] = pdfPages.map((p, idx) => {
    pageRefToIndex.set(p.ref, idx);
    const { width, height } = p.getSize();
    const baseRot = ((p.getRotation().angle % 360) + 360) % 360;
    const isSwapped = baseRot === 90 || baseRot === 270;
    return {
      uid: `p0-${idx}-${Math.random().toString(36).slice(2, 8)}`,
      sourceDocIndex: 0,
      sourcePageIndex: idx,
      mediaWidthPt: width,
      mediaHeightPt: height,
      baseRotation: baseRot,
      rotation: 0,
      fabricJson: null,
      canvasWidthPt: isSwapped ? height : width,
      canvasHeightPt: isSwapped ? width : height,
    };
  });

  const acroFields: AcroFormFieldInfo[] = [];
  try {
    const form = doc.getForm();
    const fields = form.getFields();

    for (const field of fields) {
      const name = field.getName();
      let kind: AcroFormFieldInfo['kind'] | null = null;
      let value: string | boolean = '';
      let options: string[] | undefined;

      if (field instanceof PDFTextField) {
        kind = 'text';
        value = field.getText() ?? '';
      } else if (field instanceof PDFCheckBox) {
        kind = 'checkbox';
        value = field.isChecked();
      } else if (field instanceof PDFDropdown) {
        kind = 'dropdown';
        options = field.getOptions();
        value = field.getSelected()[0] ?? '';
      } else if (field instanceof PDFRadioGroup) {
        kind = 'radio';
        options = field.getOptions();
        value = field.getSelected() ?? '';
      }

      if (!kind) continue;

      const widgets: AcroFormFieldInfo['widgets'] = [];
      for (const w of field.acroField.getWidgets()) {
        const pRef = w.P();
        let pIdx = pRef ? pageRefToIndex.get(pRef) : undefined;
        if (pIdx === undefined) {
          // Fallback: assume page 0 if single page or widget doesn't set /P
          pIdx = pdfPages.length === 1 ? 0 : 0;
        }
        const rect = w.getRectangle();
        const pgSize = pdfPages[pIdx]?.getSize() ?? { width: 595, height: 842 };
        widgets.push({
          pageIndex: pIdx,
          x: rect.x,
          y: rect.y,
          width: rect.width,
          height: rect.height,
          pageWidth: pgSize.width,
          pageHeight: pgSize.height,
        });
      }

      acroFields.push({ name, kind, options, value, widgets });
    }
  } catch {
    // PDF has no AcroForm or encrypted form dictionary
  }

  return { pages: studioPages, acroFields };
}

function applyAcroFormValues(
  doc: PDFDocument,
  acroValues: Record<string, string | boolean>,
  flattenForm: boolean
) {
  try {
    const form = doc.getForm();
    const fields = form.getFields();
    if (fields.length === 0) return;

    for (const field of fields) {
      const name = field.getName();
      if (!(name in acroValues)) continue;
      const val = acroValues[name];
      if (field instanceof PDFTextField && typeof val === 'string') {
        field.setText(val);
      } else if (field instanceof PDFCheckBox && typeof val === 'boolean') {
        if (val) field.check();
        else field.uncheck();
      } else if (field instanceof PDFDropdown && typeof val === 'string') {
        if (val) field.select(val);
      } else if (field instanceof PDFRadioGroup && typeof val === 'string') {
        if (val) field.select(val);
      }
    }

    if (flattenForm) {
      form.flatten();
    }
  } catch {
    // Ignore if document has no editable form
  }
}

async function renderFabricOverlayToPngBytes(
  page: StudioPage,
  targetMediaW: number,
  targetMediaH: number,
  totalRotDeg: number
): Promise<Uint8Array | null> {
  if (!page.fabricJson) return null;
  const objects = (page.fabricJson as { objects?: unknown[] }).objects;
  if (!Array.isArray(objects) || objects.length === 0) return null;

  const visW = Math.max(1, page.canvasWidthPt);
  const visH = Math.max(1, page.canvasHeightPt);
  const multiplier = 3;

  const el = document.createElement('canvas');
  const sc = new StaticCanvas(el, {
    width: visW,
    height: visH,
    enableRetinaScaling: false,
  });

  try {
    await sc.loadFromJSON(page.fabricJson);
    sc.renderAll();
    const renderedCanvas = sc.toCanvasElement(multiplier);

    // Un-rotate visual canvas back to unrotated media box coordinates
    const outCanvas = document.createElement('canvas');
    outCanvas.width = Math.max(1, Math.round(targetMediaW * multiplier));
    outCanvas.height = Math.max(1, Math.round(targetMediaH * multiplier));
    const ctx = outCanvas.getContext('2d');
    if (!ctx) return null;

    const normRot = ((totalRotDeg % 360) + 360) % 360;
    ctx.translate(outCanvas.width / 2, outCanvas.height / 2);
    ctx.rotate((-normRot * Math.PI) / 180);
    ctx.drawImage(
      renderedCanvas,
      -renderedCanvas.width / 2,
      -renderedCanvas.height / 2
    );

    const blob = await new Promise<Blob | null>((resolve) =>
      outCanvas.toBlob(resolve, 'image/png')
    );
    if (!blob) return null;
    return new Uint8Array(await blob.arrayBuffer());
  } finally {
    sc.dispose();
  }
}

export async function compileStudioPdf(params: {
  sourceDocsBytes: Uint8Array[];
  pages: StudioPage[];
  acroValues: Record<string, string | boolean>;
  flattenForm: boolean;
}): Promise<Uint8Array> {
  const { sourceDocsBytes, pages, acroValues, flattenForm } = params;
  const primaryBytes = sourceDocsBytes[0];
  if (!primaryBytes) throw new Error('Documento principal no cargado');

  const primaryDoc = await PDFDocument.load(primaryBytes, { ignoreEncryption: true });
  const isSimpleInPlace =
    sourceDocsBytes.length === 1 &&
    pages.length === primaryDoc.getPageCount() &&
    pages.every((p, idx) => p.sourceDocIndex === 0 && p.sourcePageIndex === idx);

  let outDoc: PDFDocument;
  if (isSimpleInPlace) {
    outDoc = primaryDoc;
    applyAcroFormValues(outDoc, acroValues, flattenForm);
  } else {
    // Apply form edits (and flatten if requested) on primary before copying pages
    applyAcroFormValues(primaryDoc, acroValues, flattenForm);
    const loadedSources = await Promise.all(
      sourceDocsBytes.map((b, i) =>
        i === 0 ? Promise.resolve(primaryDoc) : PDFDocument.load(b, { ignoreEncryption: true })
      )
    );
    outDoc = await PDFDocument.create();
    for (const sp of pages) {
      if (sp.sourcePageIndex < 0) {
        outDoc.addPage([sp.mediaWidthPt, sp.mediaHeightPt]);
      } else {
        const srcDoc = loadedSources[sp.sourceDocIndex];
        if (!srcDoc) continue;
        const [copied] = await outDoc.copyPages(srcDoc, [sp.sourcePageIndex]);
        outDoc.addPage(copied);
      }
    }
  }

  const outPages = outDoc.getPages();
  for (let i = 0; i < pages.length && i < outPages.length; i++) {
    const sp = pages[i];
    const pdfPage = outPages[i];
    const baseRot = ((pdfPage.getRotation().angle % 360) + 360) % 360;
    const totalRot = (((baseRot + sp.rotation) % 360) + 360) % 360;
    if (sp.rotation !== 0) {
      pdfPage.setRotation(degrees(totalRot));
    }

    const { width: mediaW, height: mediaH } = pdfPage.getSize();
    const pngBytes = await renderFabricOverlayToPngBytes(sp, mediaW, mediaH, totalRot);
    if (pngBytes) {
      const embedded = await outDoc.embedPng(pngBytes);
      pdfPage.drawImage(embedded, {
        x: 0,
        y: 0,
        width: mediaW,
        height: mediaH,
      });
    }
  }

  return outDoc.save();
}
