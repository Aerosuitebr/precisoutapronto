import { EncryptedPDFError, PDFDocument, StandardFonts, degrees, rgb, type PDFFont, type PDFPage } from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';
import { matchRasterFont } from '@/lib/editor-pdf/raster-font';
import {
  fetchFontTtf,
  importKey,
  getFontOptionById,
  isBoldPdfFont,
  resolveFontFromPdfName
} from '@/lib/editor-pdf/fonts';
import {
  defaultPageSize,
  isFromPdfPristine,
  resolvePageSize,
  type BuildOptions,
  type PageItem,
  type PageOverlay,
  type SourceFile
} from '@/lib/editor-pdf/types';

export type {
  BuildOptions,
  PageFitMode,
  PageItem,
  PageOverlay,
  PageSizeConfig,
  PageSizePreset,
  SourceFile
} from '@/lib/editor-pdf/types';

export { PAGE_PRESETS, defaultPageSize, isFromPdfPristine, resolvePageSize } from '@/lib/editor-pdf/types';

let pdfjsLibPromise: Promise<typeof import('pdfjs-dist')> | null = null;

async function getPdfjs() {
  if (!pdfjsLibPromise) {
    pdfjsLibPromise = import('pdfjs-dist').then((mod) => {
      mod.GlobalWorkerOptions.workerSrc = new URL(
        'pdfjs-dist/build/pdf.worker.min.mjs',
        import.meta.url
      ).toString();
      return mod;
    });
  }
  return pdfjsLibPromise;
}

let idCounter = 0;
export function nextId(prefix: string) {
  idCounter += 1;
  return `${prefix}-${Date.now().toString(36)}-${idCounter}`;
}

function hexToRgb(hex: string) {
  const raw = hex.replace('#', '').trim();
  const full =
    raw.length === 3
      ? raw
          .split('')
          .map((c) => c + c)
          .join('')
      : raw.padEnd(6, '0').slice(0, 6);
  const n = Number.parseInt(full, 16);
  if (!Number.isFinite(n)) return { r: 0.1, g: 0.1, b: 0.1 };
  return {
    r: ((n >> 16) & 255) / 255,
    g: ((n >> 8) & 255) / 255,
    b: (n & 255) / 255
  };
}

function loadImageElement(url: string) {
  return new Promise<HTMLImageElement>((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Falha ao carregar preview'));
    img.src = url;
  });
}

type CoverBox = Pick<PageOverlay, 'x' | 'y' | 'w' | 'h'>;

// Mantém linhas que atravessam a seleção e continuam fora dela, inclusive em scans.
// A borda externa evita confundir o traço de um algarismo com uma linha de tabela.
function textCoverParts(ctx: CanvasRenderingContext2D, box: CoverBox, fill: string): CoverBox[] {
  const { width, height } = ctx.canvas;
  const x = Math.floor(box.x * width / 100);
  const y = Math.floor(box.y * height / 100);
  const w = Math.min(width - x, Math.ceil((box.x + box.w) * width / 100) - x);
  const h = Math.min(height - y, Math.ceil((box.y + box.h) * height / 100) - y);
  if (w < 1 || h < 1) return [];
  const pad = Math.max(2, Math.round(h * 0.18));
  const stride = w + pad * 2;
  const pixels = ctx.getImageData(x - pad, y - pad, stride, h + pad * 2).data;
  const bg = hexToRgb(fill);
  function ink(col: number, row: number) {
    const i = ((row + pad) * stride + col + pad) * 4;
    return pixels[i + 3] && Math.max(Math.abs(pixels[i] - bg.r * 255),
      Math.abs(pixels[i + 1] - bg.g * 255), Math.abs(pixels[i + 2] - bg.b * 255)) > 16;
  }
  function spans(length: number, cross: number, horizontal: boolean) {
    const result: [number, number][] = [];
    let start = 0;
    for (let i = 0; i < length; i++) {
      const at = (j: number) => horizontal ? ink(j, i) : ink(i, j);
      if (!at(-pad) && !at(cross + pad - 1)) continue;
      let count = 0;
      for (let j = 0; j < cross; j++) if (at(j)) count++;
      if (count < cross * 0.9) continue;
      if (i > start) result.push([start, i]);
      start = i + 1;
    }
    if (start < length) result.push([start, length]);
    return result;
  }
  const rows = spans(h, w, true);
  const columns = spans(w, h, false);
  return rows.flatMap(([top, bottom]) => columns.map(([left, right]) => ({
    x: (x + left) * 100 / width, y: (y + top) * 100 / height,
    w: (right - left) * 100 / width, h: (bottom - top) * 100 / height
  })));
}

export function sampleRasterTextStyle(
  image: HTMLImageElement,
  region: Pick<PageOverlay, 'x' | 'y' | 'w' | 'h'>,
  pageHeight: number
): Pick<PageOverlay, 'coverFill' | 'color' | 'fontSize' | 'bold' | 'italic' | 'fontId' | 'y' | 'x' | 'baselineOffset' | 'scanBlur' | 'textCovers'> {
  const canvas = document.createElement('canvas');
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const fallback = { x: region.x, y: region.y, fontSize: Math.max(5, (region.h / 100) * pageHeight * 0.9) };
  if (!ctx || !canvas.width || !canvas.height) return fallback;
  ctx.drawImage(image, 0, 0);
  const { width, height } = canvas;
  const coverFill = sampleOverlayBackground(ctx, width, height, region);
  const textCovers = textCoverParts(ctx, region, coverFill);
  const background = hexToRgb(coverFill);
  const left = Math.min(width - 1, Math.floor(region.x * width / 100));
  const top = Math.min(height - 1, Math.floor(region.y * height / 100));
  const right = Math.ceil((region.x + region.w) * width / 100);
  const bottom = Math.ceil((region.y + region.h) * height / 100);
  const cropWidth = Math.min(width, right) - left;
  const cropHeight = Math.min(height, bottom) - top;
  const pixels = ctx.getImageData(left, top, cropWidth, cropHeight).data;
  const foreground = dominantInk(pixels, background);
  if (!foreground) return { ...fallback, coverFill, textCovers };
  const { color, contrast } = foreground;
  const dr = foreground.r - background.r * 255;
  const dg = foreground.g - background.g * 255;
  const db = foreground.b - background.b * 255;
  const ink = new Uint8Array(cropWidth * cropHeight);
  const rowInk = new Uint32Array(cropHeight);
  const columnInk = new Uint32Array(cropWidth);
  let softPixels = 0;
  for (let offset = 0; offset < pixels.length; offset += 4) {
    const r = pixels[offset] - background.r * 255;
    const g = pixels[offset + 1] - background.g * 255;
    const b = pixels[offset + 2] - background.b * 255;
    const opacity = (r * dr + g * dg + b * db) / (contrast * contrast);
    if (opacity < 0.15 || Math.hypot(r - opacity * dr, g - opacity * dg, b - opacity * db) > 18) continue;
    if (opacity < 0.85) softPixels++;
    if (opacity < 0.5) continue;
    columnInk[(offset / 4) % cropWidth]++;
    ink[offset / 4] = 1;
    rowInk[Math.floor(offset / 4 / cropWidth)] += 1;
  }

  // Pontas finas de barras e ruído nas bordas não devem definir a altura da linha.
  const peak = rowInk.reduce((max, count) => Math.max(max, count), 0);
  if (!peak) return { ...fallback, coverFill, color, textCovers };
  const firstRow = rowInk.findIndex((count) => count >= peak * 0.18);
  let lastRow = cropHeight - 1;
  while (rowInk[lastRow] < peak * 0.18) lastRow -= 1;
  const glyphHeight = lastRow - firstRow + 1;

  // Mede a espessura dos traços nos dois eixos, ignorando trechos longos
  // como a barra inteira de um caractere.
  function strokeWidth(lineCount: number, lineLength: number, lineStep: number, pixelStep: number) {
    const maxRun = Math.floor(glyphHeight * 0.45);
    const runs = new Uint32Array(maxRun + 1);
    let count = 0;
    for (let line = 0; line < lineCount; line += 1) {
      let run = 0;
      for (let pixel = 0; pixel <= lineLength; pixel += 1) {
        if (pixel < lineLength && ink[line * lineStep + pixel * pixelStep]) {
          run += 1;
        } else if (run > 0) {
          if (run <= maxRun) {
            runs[run] += 1;
            count += 1;
          }
          run = 0;
        }
      }
    }
    if (!count) return 0;
    let cumulative = 0;
    return runs.findIndex((frequency) => (cumulative += frequency) >= count * 0.65);
  }

  const horizontal = strokeWidth(cropHeight, cropWidth, cropWidth, 1);
  const vertical = strokeWidth(cropWidth, cropHeight, 1, cropWidth);
  const matchedFont = matchRasterFont(ink, cropWidth, cropHeight, glyphHeight);
  const bold = matchedFont?.bold ?? (glyphHeight >= 8 && Math.min(horizontal, vertical) / glyphHeight >= 0.20);
  const fontId = matchedFont?.fontId || 'arial';
  ctx.font = `${matchedFont?.italic ? 'italic ' : ''}${bold ? 700 : 400} 100px "${getFontOptionById(fontId).family}"`;
  const metrics = ctx.measureText('0123456789');
  const points = pageHeight / height;
  const fontSize = Math.max(5, glyphHeight * points * 100 /
    (metrics.actualBoundingBoxAscent + metrics.actualBoundingBoxDescent || 73));
  const baseline = (top + lastRow + 1) * points - fontSize * metrics.actualBoundingBoxDescent / 100;
  const y = Math.max(0, baseline - fontSize * 0.9);
  const start = columnInk.findIndex(count => count >= Math.max(1, glyphHeight * 0.08));
  // Estima a largura da transição de cor nas bordas descontando a antisserrilha normal.
  let edges = 0;
  for (let i = 0; i < ink.length; i++) {
    if (i % cropWidth && ink[i] !== ink[i - 1]) edges++;
    if (i >= cropWidth && ink[i] !== ink[i - cropWidth]) edges++;
  }
  const softness = edges ? Math.max(0, softPixels / edges - 0.85) * points / 2 : 0;
  return {
    color,
    coverFill,
    fontSize,
    fontId,
    italic: matchedFont?.italic,
    bold,
    x: (left + Math.max(0, start)) * 100 / width,
    y: y * 100 / pageHeight,
    baselineOffset: baseline - y,
    scanBlur: Math.min(1, Math.round(softness * 10) / 10),
    textCovers
  };
}

/**
 * Amostra fundo e cor do texto sob cada overlay do PDF
 * (fundo limpo para cobrir o glyph; tinta escura para fidelidade na edição).
 */
export async function sampleCoverFillsFromPreview(
  previewUrl: string,
  overlays: PageOverlay[]
): Promise<PageOverlay[]> {
  if (!previewUrl || overlays.length === 0) return overlays;
  try {
    const img = await loadImageElement(previewUrl);
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth || img.width;
    canvas.height = img.naturalHeight || img.height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx || !canvas.width || !canvas.height) return overlays;
    ctx.drawImage(img, 0, 0);

    return overlays.map((overlay) => {
      if (overlay.kind !== 'text' || !overlay.fromPdf) return overlay;
      const fill = sampleOverlayBackground(ctx, canvas.width, canvas.height, overlay);
      const ink = sampleOverlayTextInk(ctx, canvas.width, canvas.height, overlay, fill);
      return {
        ...overlay,
        textCovers: textCoverParts(ctx, overlay, fill || '#ffffff'),
        ...(fill ? { coverFill: fill } : {}),
        ...(ink ? { color: ink } : {})
      };
    });
  } catch {
    return overlays;
  }
}

function rgbHex(r: number, g: number, b: number) {
  return '#' + [r, g, b].map((value) => Math.round(value).toString(16).padStart(2, '0')).join('');
}

function dominantInk(pixels: Uint8ClampedArray, background: ReturnType<typeof hexToRgb>) {
  const bins = new Map<number, { r: number; g: number; b: number; count: number }>();
  const bgR = background.r * 255;
  const bgG = background.g * 255;
  const bgB = background.b * 255;
  for (let offset = 0; offset < pixels.length; offset += 4) {
    const r = pixels[offset];
    const g = pixels[offset + 1];
    const b = pixels[offset + 2];
    if ((r - bgR) ** 2 + (g - bgG) ** 2 + (b - bgB) ** 2 < 12 ** 2) continue;
    const key = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
    const bin = bins.get(key) || { r: 0, g: 0, b: 0, count: 0 };
    bin.r += r;
    bin.g += g;
    bin.b += b;
    bin.count += 1;
    bins.set(key, bin);
  }
  let best: { r: number; g: number; b: number; contrast: number; color: string } | undefined;
  let bestScore = 0;
  for (const bin of bins.values()) {
    if (bin.count < 3) continue;
    const r = bin.r / bin.count;
    const g = bin.g / bin.count;
    const b = bin.b / bin.count;
    const contrast = Math.hypot(r - bgR, g - bgG, b - bgB);
    const score = bin.count * Math.sqrt(contrast);
    if (score <= bestScore) continue;
    bestScore = score;
    best = { r, g, b, contrast, color: rgbHex(r, g, b) };
  }
  return best;
}

function sampleOverlayBackground(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  overlay: Pick<PageOverlay, 'x' | 'y' | 'w' | 'h' | 'coverX' | 'coverY' | 'coverW' | 'coverH'>
) {
  const cx = overlay.coverX ?? overlay.x;
  const cy = overlay.coverY ?? overlay.y;
  const cw = Math.max(0.5, overlay.coverW ?? overlay.w);
  const ch = Math.max(0.3, overlay.coverH ?? overlay.h);

  // Amostra dos quatro lados, próximo à seleção, incluindo fundos escuros.
  const pts: Array<[number, number]> = [];
  const dy = 100 / height;
  const dx = 100 / width;
  for (let i = 0; i <= 14; i += 1) {
    const px = cx + (cw * i) / 14;
    pts.push([px, cy - dy], [px, cy - 3 * dy], [px, cy + ch + dy], [px, cy + ch + 3 * dy]);
  }
  // Laterais externas (evita miolo do texto).
  for (let i = 0; i <= 4; i += 1) {
    const py = cy + (ch * i) / 4;
    pts.push([cx - dx, py], [cx + cw + dx, py]);
  }

  const buckets = new Map<string, { count: number; r: number; g: number; b: number }>();
  for (const [px, py] of pts) {
    const x = Math.min(width - 1, Math.max(0, Math.round((px / 100) * width)));
    const y = Math.min(height - 1, Math.max(0, Math.round((py / 100) * height)));
    const data = ctx.getImageData(x, y, 1, 1).data;
    const r = data[0];
    const g = data[1];
    const b = data[2];
    const key = `${r >> 3},${g >> 3},${b >> 3}`;
    const prev = buckets.get(key);
    if (prev) {
      prev.count += 1;
    prev.r += r;
    prev.g += g;
    prev.b += b;
    } else {
      buckets.set(key, { count: 1, r, g, b });
    }
  }

  let best: { count: number; r: number; g: number; b: number } | null = null;
  for (const bucket of buckets.values()) {
    if (!best || bucket.count > best.count) best = bucket;
  }
  if (!best) return '#ffffff';

  return rgbHex(best.r / best.count, best.g / best.count, best.b / best.count);
}

/** Amostra a tinta do texto no miolo da caixa (pixels contrastantes com o fundo). */
function sampleOverlayTextInk(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  overlay: PageOverlay,
  coverFill?: string
) {
  const cx = overlay.coverX ?? overlay.x;
  const cy = overlay.coverY ?? overlay.y;
  const cw = Math.max(0.5, overlay.coverW ?? overlay.w);
  const ch = Math.max(0.3, overlay.coverH ?? overlay.h);

  const left = Math.min(width - 1, Math.floor(cx * width / 100));
  const top = Math.min(height - 1, Math.floor(cy * height / 100));
  const right = Math.min(width, Math.ceil((cx + cw) * width / 100));
  const bottom = Math.min(height, Math.ceil((cy + ch) * height / 100));
  if (right <= left || bottom <= top) return undefined;
  const pixels = ctx.getImageData(left, top, right - left, bottom - top).data;
  return dominantInk(pixels, hexToRgb(coverFill || '#ffffff'))?.color;
}

function measureTextWidthPx(text: string, fontSizePx: number, bold: boolean, fontFamily?: string, italic = false) {
  if (typeof document === 'undefined') {
    return Math.max(text.length, 1) * fontSizePx * 0.52;
  }
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  if (!ctx) return Math.max(text.length, 1) * fontSizePx * 0.52;
  const family = fontFamily || 'Arial, Helvetica, sans-serif';
  ctx.font = `${italic ? "italic " : ""}${bold ? 700 : 400} ${Math.max(1, fontSizePx)}px ${family}`;
  return ctx.measureText(text || ' ').width;
}

/** Lê um arquivo PDF, gera 1 SourceFile + miniaturas de todas as páginas. */
export async function loadPdfIntoPages(file: File): Promise<{ source: SourceFile; pages: PageItem[] }> {
  const bytes = await file.arrayBuffer();
  const pdfjs = await getPdfjs();
  const loadingTask = pdfjs.getDocument({ data: bytes.slice(0) });
  const doc = await loadingTask.promise;

  const sourceId = nextId('src');
  const pages: PageItem[] = [];

  for (let i = 1; i <= doc.numPages; i += 1) {
    const page = await doc.getPage(i);
    const viewport = page.getViewport({ scale: 1 });
    const thumbScale = Math.min(1, 320 / Math.max(viewport.width, viewport.height));
    const thumbViewport = page.getViewport({
      scale: Math.max(thumbScale, 0.25)
    });

    const canvas = document.createElement('canvas');
    canvas.width = Math.ceil(thumbViewport.width);
    canvas.height = Math.ceil(thumbViewport.height);
    const ctx = canvas.getContext('2d');
    if (ctx) {
      await page.render({ canvasContext: ctx, viewport: thumbViewport }).promise;
    }

    pages.push({
      id: nextId('page'),
      sourceId,
      sourcePageIndex: i - 1,
      rotation: 0,
      thumbnail: canvas.toDataURL('image/jpeg', 0.72),
      selected: false,
      originalWidth: viewport.width,
      originalHeight: viewport.height,
      pageSize: defaultPageSize(viewport.width, viewport.height),
      overlays: []
    });
  }

  await doc.destroy();

  return {
    source: { id: sourceId, name: file.name, bytes, pageCount: pages.length },
    pages
  };
}

/** Renderiza uma página fonte em data URL (para o editor de canvas). */
export async function renderPagePreview(
  source: SourceFile,
  pageIndex: number,
  rotation = 0,
  maxEdge = 1400
): Promise<string> {
  const pdfjs = await getPdfjs();
  const doc = await pdfjs.getDocument({ data: source.bytes.slice(0) }).promise;
  const page = await doc.getPage(pageIndex + 1);
  const base = page.getViewport({ scale: 1, rotation: rotation });
  const scale = Math.min(
    maxEdge <= 1400 ? 2.2 : 10,
    maxEdge / Math.max(base.width, base.height),
    Math.sqrt(10_000_000 / (base.width * base.height))
  );
  const viewport = page.getViewport({ scale, rotation });
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(viewport.width);
  canvas.height = Math.ceil(viewport.height);
  const ctx = canvas.getContext('2d');
  if (ctx) {
    await page.render({ canvasContext: ctx, viewport }).promise;
  }
  const url = canvas.toDataURL('image/png');
  await doc.destroy();
  return url;
}

/**
 * Extrai os trechos de texto da página com posição, para edição in-place.
 * Cada item vira um overlay editável que cobre o glyph original.
 */
export async function extractPageTextOverlays(
  source: SourceFile,
  pageIndex: number,
  rotation = 0
): Promise<PageOverlay[]> {
  const pdfjs = await getPdfjs();
  const doc = await pdfjs.getDocument({ data: source.bytes.slice(0) }).promise;
  const page = await doc.getPage(pageIndex + 1);
  const viewport = page.getViewport({ scale: 1, rotation });
  // Carrega objetos de fonte (nome original / Bold) antes do textContent.
  try {
    await page.getOperatorList();
  } catch {
    // segue sem commonObjs
  }
  const textContent = await page.getTextContent();
  const styles = (textContent.styles || {}) as Record<
    string,
    { fontFamily?: string; ascent?: number; descent?: number }
  >;

  type PdfFont = { name?: string; bold?: boolean; black?: boolean; italic?: boolean };
  const pdfFonts = new Map<string, PdfFont>();
  for (const fontKey of Object.keys(styles)) {
    try {
      const objs = page.commonObjs as {
        has?: (id: string) => boolean;
        get: (id: string) => unknown;
      };
      if (typeof objs.has === 'function' && !objs.has(fontKey)) continue;
      const obj = objs.get(fontKey) as PdfFont | undefined;
      if (obj) pdfFonts.set(fontKey, obj);
    } catch {
      // ignore
    }
  }

  const overlays: PageOverlay[] = [];

  for (const raw of textContent.items) {
    if (!raw || typeof raw !== 'object' || !('str' in raw)) continue;
    const item = raw as {
      str: string;
      transform: number[];
      width: number;
      height?: number;
      fontName?: string;
    };
    const str = item.str;
    if (!str || !str.trim()) continue;
    const visible = str.replace(/\s+$/g, '');

    const tx = pdfjs.Util.transform(viewport.transform, item.transform);
    // Tamanho em pts: vetor vertical do transform (mais fiel que item.height).
    const fontFromTransform = Math.hypot(tx[2], tx[3]) || Math.hypot(tx[0], tx[1]) || 0;
    const fontFromItem = item.height && item.height > 0 ? item.height : 0;
    let fontHeight = fontFromTransform || fontFromItem || 12;
    // Se ambos existem e divergem pouco, prefere a média (mais estável em receipts).
    if (fontFromTransform > 0 && fontFromItem > 0) {
      const ratio = fontFromTransform / fontFromItem;
      if (ratio > 0.72 && ratio < 1.35) {
        fontHeight = fontFromTransform * 0.72 + fontFromItem * 0.28;
      }
    }

    const style = item.fontName ? styles[item.fontName] : undefined;
    const ascent = typeof style?.ascent === 'number' && style.ascent > 0 ? style.ascent : 0.8;
    const descentAbs =
      typeof style?.descent === 'number' ? Math.abs(style.descent) : 0.2;
    const emBox = Math.min(1.35, Math.max(0.9, ascent + descentAbs));

    const font = pdfFonts.get(item.fontName || '');
    const pdfFontName = font?.name || style?.fontFamily || '';
    const bold = Boolean(font?.bold || font?.black || isBoldPdfFont(pdfFontName));
    const italic = Boolean(font?.italic || /italic|oblique|kursiv|(?:^|[-_, ])(?:it|bi|bdit|obl)(?:mt)?$/i.test(pdfFontName));
    const reportedFont = resolveFontFromPdfName(pdfFontName);
    const resolved = reportedFont.matched ? reportedFont : resolveFontFromPdfName(style?.fontFamily);
    const generic = resolved.option.standard === 'TimesRoman' ? 'serif'
      : resolved.option.standard === 'Courier' ? 'monospace' : 'sans-serif';
    const measureFamily = `"${resolved.option.family}", ${generic}`;

    const viewportScaleX = Math.hypot(viewport.transform[0], viewport.transform[1]) || 1;
    const reportedWidth = Math.max(0, (item.width || 0) * viewportScaleX);
    // A largura do PDF preserva os limites entre trechos com estilos diferentes.
    const width = reportedWidth || measureTextWidthPx(visible, fontHeight, bold, measureFamily, italic);

    const fontSize = fontHeight;
    // Caixa precisa caber o fontSize CSS (antes era 0.86 e cortava a digitação).
    const height = fontSize * Math.max(1.05, emBox * 0.98);
    const xPdf = tx[4];
    const yPdf = tx[5] - fontSize * Math.min(0.92, Math.max(0.72, ascent));

    const padX = Math.max(0.15, fontSize * 0.03);
    const padY = Math.max(0.08, fontSize * 0.04);
    const x = ((xPdf - padX) / viewport.width) * 100;
    const y = ((yPdf - padY) / viewport.height) * 100;
    let w = ((width + padX * 2) / viewport.width) * 100;
    let h = ((height + padY * 2) / viewport.height) * 100;
    // Garante h% >= fontSize em % da página.
    const minH = (fontSize / viewport.height) * 100 * 1.08;
    h = Math.max(h, minH, 0.7);
    w = Math.max(w, 0.7);

    if (w <= 0.05 || h <= 0.05) continue;
    // Linhas longas (inclusive rodapés) continuam editáveis; recorta apenas
    // a caixa aos limites da página, sem descartar o texto extraído.

    const box = normalizeOverlayBox(x, y, w, h);

    overlays.push({
      id: nextId('txt'),
      kind: 'text',
      ...box,
      ...coverFromBox(box),
      text: str,
      originalText: str,
      baselineOffset: tx[5] - box.y * viewport.height / 100,
      textInset: xPdf - box.x * viewport.width / 100,
      fontSize,
      color: '#0f172a',
      bold,
      italic,
      pdfFontName,
      fontLabel: reportedFont.displayName,
      fontId: resolved.option.id,
      fromPdf: true,
      coverBackground: true,
      align: 'left'
    });
  }

  // Alguns PDFs representam cada glifo como um item separado. Sem agrupá-los,
  // os alvos de clique se sobrepõem e só o caractere de cima pode ser editado.
  // Ordena por linha e posição, pois o PDF pode intercalar caracteres na ordem
  // interna dos operadores. Depois junta os itens visualmente contíguos.
  const ordered = [...overlays].sort((a, b) => {
    const baselineA = a.baselineOffset == null ? a.y * viewport.height / 100 : a.y * viewport.height / 100 + a.baselineOffset;
    const baselineB = b.baselineOffset == null ? b.y * viewport.height / 100 : b.y * viewport.height / 100 + b.baselineOffset;
    const tolerance = Math.min(a.fontSize || 12, b.fontSize || 12) * 0.25;
    return Math.abs(baselineA - baselineB) > tolerance ? baselineA - baselineB : a.x - b.x;
  });
  const grouped: PageOverlay[] = [];
  for (const next of ordered) {
    const prev = grouped[grouped.length - 1];
    const size = Math.max(prev?.fontSize || 12, next.fontSize || 12);
    const gap = prev ? ((next.x - (prev.x + prev.w)) / 100) * viewport.width : Infinity;
    const sameStyle = prev && prev.fromPdf && next.fromPdf &&
      prev.bold === next.bold && prev.italic === next.italic &&
      Math.abs((prev.fontSize || 12) - (next.fontSize || 12)) <= size * 0.08;
    const prevBaseline = prev ? (prev.y * viewport.height / 100) + (prev.baselineOffset || 0) : 0;
    const nextBaseline = (next.y * viewport.height / 100) + (next.baselineOffset || 0);
    const sameLine = prev && Math.abs(prevBaseline - nextBaseline) <= size * 0.3;
    if (!prev || !sameStyle || !sameLine || gap < -size * 0.3 || gap > size * 1.05) {
      grouped.push(next);
      continue;
    }
    const left = Math.min(prev.x, next.x);
    const top = Math.min(prev.y, next.y);
    const right = Math.max(prev.x + prev.w, next.x + next.w);
    const bottom = Math.max(prev.y + prev.h, next.y + next.h);
    const separator = gap > size * 0.18 && !/\s$/.test(prev.text || '') ? ' ' : '';
    const text = `${prev.text || ''}${separator}${next.text || ''}`;
    const originalText = `${prev.originalText || ''}${separator}${next.originalText || ''}`;
    const baseline = prevBaseline;
    const inset = prev.x * viewport.width / 100 + (prev.textInset || 0);
    grouped[grouped.length - 1] = {
      ...prev,
      x: left, y: top, w: right - left, h: bottom - top,
      baselineOffset: baseline - top * viewport.height / 100,
      textInset: inset - left * viewport.width / 100,
      coverX: left, coverY: top, coverW: right - left, coverH: bottom - top,
      text, originalText,
      textCovers: [
        ...(prev.textCovers || [{ x: prev.coverX ?? prev.x, y: prev.coverY ?? prev.y, w: prev.coverW ?? prev.w, h: prev.coverH ?? prev.h }]),
        ...(next.textCovers || [{ x: next.coverX ?? next.x, y: next.coverY ?? next.y, w: next.coverW ?? next.w, h: next.coverH ?? next.h }])
      ]
    };
  }

  await doc.destroy();
  return grouped;
}

type Matrix = [number, number, number, number, number, number];

function multiplyMatrix(a: Matrix, b: Matrix): Matrix {
  return [
    a[0] * b[0] + a[2] * b[1],
    a[1] * b[0] + a[3] * b[1],
    a[0] * b[2] + a[2] * b[3],
    a[1] * b[2] + a[3] * b[3],
    a[0] * b[4] + a[2] * b[5] + a[4],
    a[1] * b[4] + a[3] * b[5] + a[5]
  ];
}

function applyMatrix(m: Matrix, x: number, y: number) {
  return {
    x: m[0] * x + m[2] * y + m[4],
    y: m[1] * x + m[3] * y + m[5]
  };
}

function normalizeOverlayBox(x: number, y: number, w: number, h: number) {
  const nx = clamp(x, 0, 99.5);
  const ny = clamp(y, 0, 99.5);
  return {
    x: nx,
    y: ny,
    w: clamp(w, 0.15, 100 - nx),
    h: clamp(h, 0.15, 100 - ny)
  };
}

function coverFromBox(box: { x: number; y: number; w: number; h: number }) {
  return {
    coverX: box.x,
    coverY: box.y,
    coverW: box.w,
    coverH: box.h
  };
}

function boxFromUserQuad(
  viewport: { width: number; height: number; transform: number[] },
  pdfjs: typeof import('pdfjs-dist'),
  ctm: Matrix,
  x0: number,
  y0: number,
  x1: number,
  y1: number
) {
  const corners = [
    applyMatrix(ctm, x0, y0),
    applyMatrix(ctm, x1, y0),
    applyMatrix(ctm, x0, y1),
    applyMatrix(ctm, x1, y1)
  ].map((p) => {
    const v = pdfjs.Util.applyTransform([p.x, p.y], viewport.transform);
    return { x: v[0], y: v[1] };
  });
  const xs = corners.map((p) => p.x);
  const ys = corners.map((p) => p.y);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  return normalizeOverlayBox(
    (minX / viewport.width) * 100,
    (minY / viewport.height) * 100,
    ((maxX - minX) / viewport.width) * 100,
    ((maxY - minY) / viewport.height) * 100
  );
}

function rgbToHex(r: number, g: number, b: number) {
  const to = (n: number) =>
    Math.round(clamp(n, 0, 1) * 255)
      .toString(16)
      .padStart(2, '0');
  return `#${to(r)}${to(g)}${to(b)}`;
}

function cmykToRgb(c: number, m: number, y: number, k: number) {
  return {
    r: (1 - c) * (1 - k),
    g: (1 - m) * (1 - k),
    b: (1 - y) * (1 - k)
  };
}

/**
 * Extrai imagens e linhas/retângulos finos da página (operator list do pdf.js)
 * para seleção e movimentação no editor.
 */
export async function extractPageGraphicOverlays(
  source: SourceFile,
  pageIndex: number,
  rotation = 0
): Promise<PageOverlay[]> {
  const pdfjs = await getPdfjs();
  const doc = await pdfjs.getDocument({ data: source.bytes.slice(0) }).promise;
  const page = await doc.getPage(pageIndex + 1);
  const viewport = page.getViewport({ scale: 1, rotation });
  const opList = await page.getOperatorList();
  const { OPS } = pdfjs;

  const overlays: PageOverlay[] = [];
  const ctmStack: Matrix[] = [];
  let ctm: Matrix = [1, 0, 0, 1, 0, 0];
  let strokeRgb = { r: 0, g: 0, b: 0 };
  let fillRgb = { r: 0, g: 0, b: 0 };
  let lineWidth = 1;
  let pendingRect: { x: number; y: number; w: number; h: number } | null = null;
  let pathPoints: Array<{ x: number; y: number }> = [];
  let pathStart: { x: number; y: number } | null = null;

  const pushImageSlot = () => {
    // Imagem PDF: quadrado unitário transformado pelo CTM.
    const box = boxFromUserQuad(viewport, pdfjs, ctm, 0, 0, 1, 1);
    const areaPct = (box.w * box.h) / 100; // % da área da página (0-100)
    // Fundos rasterizados (ex.: DANFE/comprovante em página inteira) não podem
    // virar overlay: cobrem 100% e roubam o clique do texto.
    if (areaPct > 35 || (box.w > 85 && box.h > 85)) return;
    if (areaPct < 0.2 || box.w < 0.5 || box.h < 0.5) return;
    if (overlays.some((o) => o.kind === 'image' && Math.abs(o.x - box.x) < 0.35 && Math.abs(o.y - box.y) < 0.35)) {
      return;
    }
    overlays.push({
      id: nextId('img'),
      kind: 'image',
      ...box,
      ...coverFromBox(box),
      fromPdf: true,
      coverBackground: true,
      opacity: 1
    });
  };

  const pushThinShape = (ux: number, uy: number, uw: number, uh: number, color: string) => {
    // Linhas de tabela no PDF costumam ser rect finos com fill (não só stroke).
    const absW = Math.abs(uw) < 0.05 ? Math.max(lineWidth, 0.35) : uw;
    const absH = Math.abs(uh) < 0.05 ? Math.max(lineWidth, 0.35) : uh;
    const box = boxFromUserQuad(viewport, pdfjs, ctm, ux, uy, ux + absW, uy + absH);
    const minSide = Math.min(box.w, box.h);
    const maxSide = Math.max(box.w, box.h);
    // Contas/boletos têm traços curtos e regras um pouco mais grossas: limiares mais permissivos.
    if (maxSide < 3.5) return;
    const isLine = minSide <= 3.8 && maxSide >= 3.5 && minSide / maxSide < 0.16;
    if (!isLine) return;
    // Evita duplicar o mesmo separador.
    if (
      overlays.some(
        (o) =>
          o.kind === 'line' &&
          Math.abs((o.coverY ?? o.y) - box.y) < 0.4 &&
          Math.abs((o.coverX ?? o.x) - box.x) < 1.0 &&
          Math.abs((o.coverW ?? o.w) - box.w) < 2.5 &&
          Math.abs((o.coverH ?? o.h) - box.h) < 2.5
      )
    ) {
      return;
    }
    // Guarda a geometria real (fina). A área de clique é expandida só no preview.
    const normalized = normalizeOverlayBox(box.x, box.y, box.w, box.h);
    const strokeWidth = Math.max(0.05, Math.min(minSide, 2.5));
    overlays.push({
      id: nextId('ln'),
      kind: 'line',
      ...normalized,
      ...coverFromBox(box),
      stroke: color,
      fill: color,
      strokeWidth,
      fromPdf: true,
      coverBackground: true,
      opacity: 1
    });
  };

  for (let i = 0; i < opList.fnArray.length; i += 1) {
    const fn = opList.fnArray[i];
    const args = opList.argsArray[i] as unknown[];

    if (fn === OPS.save) {
      ctmStack.push(ctm.slice() as Matrix);
      continue;
    }
    if (fn === OPS.restore) {
      ctm = ctmStack.pop() || ([1, 0, 0, 1, 0, 0] as Matrix);
      pendingRect = null;
      pathPoints = [];
      pathStart = null;
      continue;
    }
    if (fn === OPS.transform && args?.length >= 6) {
      ctm = multiplyMatrix(ctm, args as Matrix);
      continue;
    }
    if (fn === OPS.setLineWidth && typeof args?.[0] === 'number') {
      lineWidth = Math.max(0.2, args[0] as number);
      continue;
    }
    if (fn === OPS.setStrokeRGBColor && args?.length >= 3) {
      strokeRgb = { r: args[0] as number, g: args[1] as number, b: args[2] as number };
      continue;
    }
    if (fn === OPS.setFillRGBColor && args?.length >= 3) {
      fillRgb = { r: args[0] as number, g: args[1] as number, b: args[2] as number };
      continue;
    }
    if (fn === OPS.setStrokeGray && typeof args?.[0] === 'number') {
      const g = args[0] as number;
      strokeRgb = { r: g, g, b: g };
      continue;
    }
    if (fn === OPS.setFillGray && typeof args?.[0] === 'number') {
      const g = args[0] as number;
      fillRgb = { r: g, g, b: g };
      continue;
    }
    if (fn === OPS.setStrokeCMYKColor && args?.length >= 4) {
      strokeRgb = cmykToRgb(
        args[0] as number,
        args[1] as number,
        args[2] as number,
        args[3] as number
      );
      continue;
    }
    if (fn === OPS.setFillCMYKColor && args?.length >= 4) {
      fillRgb = cmykToRgb(
        args[0] as number,
        args[1] as number,
        args[2] as number,
        args[3] as number
      );
      continue;
    }
    if (fn === OPS.rectangle && args?.length >= 4) {
      pendingRect = {
        x: args[0] as number,
        y: args[1] as number,
        w: args[2] as number,
        h: args[3] as number
      };
      pathPoints = [];
      pathStart = null;
      continue;
    }
    if (fn === OPS.moveTo && args?.length >= 2) {
      pathStart = { x: args[0] as number, y: args[1] as number };
      pathPoints = [pathStart];
      pendingRect = null;
      continue;
    }
    if (fn === OPS.lineTo && args?.length >= 2) {
      pathPoints.push({ x: args[0] as number, y: args[1] as number });
      continue;
    }
    if (fn === OPS.closePath && pathStart) {
      pathPoints.push(pathStart);
      continue;
    }
    if (
      fn === OPS.stroke ||
      fn === OPS.closeStroke ||
      fn === OPS.fillStroke ||
      fn === OPS.closeFillStroke
    ) {
      const color = rgbToHex(strokeRgb.r, strokeRgb.g, strokeRgb.b);
      if (pendingRect) {
        const { x, y, w, h } = pendingRect;
        // Se a altura/largura do rect for ~0, usar lineWidth.
        const rw = Math.abs(w) < 0.01 ? lineWidth : w;
        const rh = Math.abs(h) < 0.01 ? lineWidth : h;
        pushThinShape(x, y, rw, rh, color);
        pendingRect = null;
      } else if (pathPoints.length >= 2) {
        for (let p = 1; p < pathPoints.length; p += 1) {
          const a = pathPoints[p - 1];
          const b = pathPoints[p];
          const minX = Math.min(a.x, b.x);
          const minY = Math.min(a.y, b.y);
          const dx = Math.abs(a.x - b.x);
          const dy = Math.abs(a.y - b.y);
          if (dx < 0.01 && dy < 0.01) continue;
          if (dy <= dx * 0.15) {
            pushThinShape(minX, minY - lineWidth / 2, Math.max(dx, 0.5), lineWidth, color);
          } else if (dx <= dy * 0.15) {
            pushThinShape(minX - lineWidth / 2, minY, lineWidth, Math.max(dy, 0.5), color);
          }
        }
      }
      pathPoints = [];
      pathStart = null;
      continue;
    }
    if (fn === OPS.fill || fn === OPS.eoFill) {
      const color = rgbToHex(fillRgb.r, fillRgb.g, fillRgb.b);
      if (pendingRect) {
        pushThinShape(pendingRect.x, pendingRect.y, pendingRect.w, pendingRect.h, color);
        pendingRect = null;
      } else if (pathPoints.length >= 2) {
        // Path fechado fino (às vezes usado como linha).
        for (let p = 1; p < pathPoints.length; p += 1) {
          const a = pathPoints[p - 1];
          const b = pathPoints[p];
          const minX = Math.min(a.x, b.x);
          const minY = Math.min(a.y, b.y);
          const dx = Math.abs(a.x - b.x);
          const dy = Math.abs(a.y - b.y);
          if (dx < 0.01 && dy < 0.01) continue;
          if (dy <= dx * 0.15) {
            pushThinShape(minX, minY - lineWidth / 2, Math.max(dx, 0.5), lineWidth, color);
          } else if (dx <= dy * 0.15) {
            pushThinShape(minX - lineWidth / 2, minY, lineWidth, Math.max(dy, 0.5), color);
          }
        }
      }
      pathPoints = [];
      pathStart = null;
      continue;
    }
    if (fn === OPS.paintImageXObject || fn === OPS.paintImageMaskXObject) {
      pushImageSlot();
      continue;
    }
    if (fn === OPS.paintInlineImageXObject) {
      pushImageSlot();
      continue;
    }
    if (fn === OPS.constructPath && Array.isArray(args) && args.length >= 2) {
      // pdf.js moderno: [ops, coords]
      const subOps = args[0] as number[];
      const coords = args[1] as number[];
      let ci = 0;
      let localPoints: Array<{ x: number; y: number }> = [];
      let localStart: { x: number; y: number } | null = null;
      let localRect: { x: number; y: number; w: number; h: number } | null = null;
      for (const op of subOps) {
        if (op === OPS.rectangle) {
          localRect = {
            x: coords[ci++],
            y: coords[ci++],
            w: coords[ci++],
            h: coords[ci++]
          };
        } else if (op === OPS.moveTo) {
          localStart = { x: coords[ci++], y: coords[ci++] };
          localPoints = [localStart];
        } else if (op === OPS.lineTo) {
          localPoints.push({ x: coords[ci++], y: coords[ci++] });
        } else if (op === OPS.closePath && localStart) {
          localPoints.push(localStart);
        } else if (op === OPS.curveTo) {
          ci += 6;
        } else if (op === OPS.curveTo2 || op === OPS.curveTo3) {
          ci += 4;
        }
      }
      if (localRect) pendingRect = localRect;
      if (localPoints.length) {
        pathPoints = localPoints;
        pathStart = localStart;
      }
    }
  }

  // Recorta bitmaps do raster da página (fiel ao preview; evita máscaras quebradas).
  const imageOverlays = overlays.filter((o) => o.kind === 'image');
  if (imageOverlays.length > 0) {
    const scale = Math.min(2.5, 1600 / Math.max(viewport.width, viewport.height));
    const renderViewport = page.getViewport({ scale, rotation });
    const canvas = document.createElement('canvas');
    canvas.width = Math.ceil(renderViewport.width);
    canvas.height = Math.ceil(renderViewport.height);
    const ctx = canvas.getContext('2d');
    if (ctx) {
      await page.render({ canvasContext: ctx, viewport: renderViewport }).promise;
      for (const ov of imageOverlays) {
        const sx = Math.floor((ov.x / 100) * canvas.width);
        const sy = Math.floor((ov.y / 100) * canvas.height);
        const sw = Math.max(1, Math.ceil((ov.w / 100) * canvas.width));
        const sh = Math.max(1, Math.ceil((ov.h / 100) * canvas.height));
        const crop = document.createElement('canvas');
        crop.width = sw;
        crop.height = sh;
        const cctx = crop.getContext('2d');
        if (!cctx) continue;
        cctx.drawImage(canvas, sx, sy, sw, sh, 0, 0, sw, sh);
        ov.imageDataUrl = crop.toDataURL('image/png');
      }
    }
  }

  await doc.destroy();
  return overlays;
}

function clamp(n: number, min: number, max: number) {
  return Math.min(max, Math.max(min, n));
}

/** Gera a miniatura de uma página em branco A4. */
export function blankPageThumbnail(width = 595.28, height = 841.89): string {
  const canvas = document.createElement('canvas');
  const ratio = height / Math.max(width, 1);
  canvas.width = 240;
  canvas.height = Math.round(240 * ratio);
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.strokeStyle = '#cbd5e1';
    ctx.lineWidth = 2;
    ctx.strokeRect(1, 1, canvas.width - 2, canvas.height - 2);
  }
  return canvas.toDataURL('image/png');
}

function wrapAngle(angle: number) {
  return ((angle % 360) + 360) % 360;
}

function fitRect(
  contentW: number,
  contentH: number,
  boxW: number,
  boxH: number,
  fit: PageItem['pageSize']['fit']
) {
  if (fit === 'stretch') {
    return { x: 0, y: 0, width: boxW, height: boxH };
  }
  if (fit === 'none') {
    return { x: 0, y: boxH - contentH, width: contentW, height: contentH };
  }
  const scale =
    fit === 'cover'
      ? Math.max(boxW / contentW, boxH / contentH)
      : Math.min(boxW / contentW, boxH / contentH);
  const width = contentW * scale;
  const height = contentH * scale;
  return {
    x: (boxW - width) / 2,
    y: (boxH - height) / 2,
    width,
    height
  };
}

// Apenas em digitalizações suavizadas. A camada de texto continua pesquisável.
async function drawScannedLine(page: PDFPage, overlay: PageOverlay, line: string,
  x: number, baseline: number, width: number, size: number, face?: FontFace) {
  if (!overlay.scanBlur || !line.trim() || !width || typeof document === 'undefined') return false;
  const pad = size * 0.35 + overlay.scanBlur * 3;
  const scale = Math.min(5, 8192 / (width + 2 * pad), 2048 / (size * 1.6 + 2 * pad));
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil((width + pad * 2) * scale);
  canvas.height = Math.ceil((size * 1.6 + pad * 2) * scale);
  const ctx = canvas.getContext('2d');
  if (!ctx || !('filter' in ctx)) return false;
  const family = face?.family || getFontOptionById(overlay.fontId || 'arial').family;
  const addFace = face && !document.fonts.has(face);
  if (addFace) document.fonts.add(face);
  const origin = pad + size * 1.2;
  try {
    ctx.font = `${overlay.italic ? 'italic ' : ''}${overlay.bold ? 700 : 400} ${size * scale}px "${family}", Arial`;
    ctx.fillStyle = overlay.color || '#0f172a';
    ctx.filter = `blur(${overlay.scanBlur * scale}px)`;
    ctx.translate(pad * scale, origin * scale);
    ctx.scale(width * scale / (ctx.measureText(line).width || 1), 1);
    ctx.fillText(line, 0, 0);
  } finally {
    if (addFace) document.fonts.delete(face);
  }
  const image = await page.doc.embedPng(canvas.toDataURL());
  page.drawImage(image, {
    x: x - pad, y: baseline + origin - canvas.height / scale,
    width: canvas.width / scale, height: canvas.height / scale
  });
  return true;
}

async function drawOverlays(
  page: PDFPage,
  overlays: PageOverlay[],
  fonts: {
    regular: PDFFont;
    bold: PDFFont;
    times: PDFFont;
    timesBold: PDFFont;
    courier: PDFFont;
    courierBold: PDFFont;
    imported: Map<PageOverlay, PDFFont>;
    faces: Map<PageOverlay, FontFace>;
    custom: Map<string, PDFFont>;
  }
) {
  const { width, height } = page.getSize();

  const ordered = [...overlays.filter(o => o.kind === 'text'), ...overlays.filter(o => o.kind !== 'text')];
  for (const overlay of ordered) {
    // Mantém o PDF original intacto até o usuário alterar o overlay.
    if (isFromPdfPristine(overlay)) continue;
    if (overlay.kind === 'text' && !overlay.fromPdf && !overlay.text?.trim() && overlay.coverX != null) continue;

    const x = (overlay.x / 100) * width;
    const w = Math.max(1, (overlay.w / 100) * width);
    const h = Math.max(1, (overlay.h / 100) * height);
    const yTop = (overlay.y / 100) * height;
    const y = height - yTop - h;
    const opacity = overlay.opacity ?? 1;

    if (
      overlay.kind !== 'text' &&
      overlay.coverX != null &&
      overlay.coverY != null &&
      overlay.coverW != null &&
      overlay.coverH != null
    ) {
      const cx = (overlay.coverX / 100) * width;
      const cw = Math.max(1, (overlay.coverW / 100) * width);
      const ch = Math.max(1, (overlay.coverH / 100) * height);
      const cyTop = (overlay.coverY / 100) * height;
      const cy = height - cyTop - ch;
      const pad = overlay.fromPdf ? 0.4 : 0;
      const cover = hexToRgb(overlay.coverFill || '#ffffff');
      page.drawRectangle({
        x: cx - pad,
        y: cy - pad,
        width: cw + pad * 2,
        height: ch + pad * 2,
        color: rgb(cover.r, cover.g, cover.b),
        opacity: 1
      });
    }

    if (overlay.kind === 'erase' || overlay.kind === 'rect' || overlay.kind === 'highlight') {
      const fill = hexToRgb(overlay.fill || (overlay.kind === 'erase' ? '#ffffff' : '#0ea5e9'));
      page.drawRectangle({
        x,
        y,
        width: w,
        height: h,
        color: rgb(fill.r, fill.g, fill.b),
        opacity: overlay.kind === 'highlight' ? Math.min(opacity, 0.45) : opacity
      });
      continue;
    }

    if (overlay.kind === 'line') {
      const stroke = hexToRgb(overlay.stroke || overlay.fill || '#0f172a');
      const horizontal = overlay.w >= overlay.h;
      const thinPct = Math.max(
        0.05,
        overlay.strokeWidth ?? Math.min(overlay.w, overlay.h)
      );
      const thin = Math.max(0.4, (thinPct / 100) * (horizontal ? height : width));
      const drawW = horizontal ? w : thin;
      const drawH = horizontal ? thin : h;
      const drawX = horizontal ? x : x + (w - thin) / 2;
      const drawY = horizontal ? y + (h - thin) / 2 : y;
      page.drawRectangle({
        x: drawX,
        y: drawY,
        width: Math.max(0.4, drawW),
        height: Math.max(0.4, drawH),
        color: rgb(stroke.r, stroke.g, stroke.b),
        opacity
      });
      continue;
    }

    if (overlay.kind === 'image' && overlay.imageDataUrl) {
      try {
        const raw = overlay.imageDataUrl;
        const base64 = raw.split(',')[1] || raw;
        const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
        const image = raw.includes('image/png')
          ? await page.doc.embedPng(bytes)
          : await page.doc.embedJpg(bytes);
        page.drawImage(image, { x, y, width: w, height: h, opacity });
      } catch {
        // ignora imagem inválida
      }
      continue;
    }

    if (overlay.kind === 'text' && overlay.text != null) {
      if (
        (overlay.coverBackground || overlay.fromPdf) &&
        (overlay.coverX == null || overlay.coverY == null)
      ) {
        const pad = 0.4;
        const cover = hexToRgb(overlay.coverFill || '#ffffff');
        page.drawRectangle({
          x: x - pad,
          y: y - pad,
          width: w + pad * 2,
          height: h + pad * 2,
          color: rgb(cover.r, cover.g, cover.b),
          opacity: 1
        });
      }

      if (!overlay.text.trim()) continue;

      const option = getFontOptionById(overlay.fontId || 'inter');
      const weightKey = overlay.bold ? '700' : '400';
      const customKey = `${option.id}-${weightKey}-${Boolean(overlay.italic)}`;
      let font = fonts.imported.get(overlay) || fonts.custom.get(customKey);
      if (!font) {
        if (option.standard === 'TimesRoman') {
          font = overlay.bold ? fonts.timesBold : fonts.times;
        } else if (option.standard === 'Courier') {
          font = overlay.bold ? fonts.courierBold : fonts.courier;
        } else {
          font = overlay.bold ? fonts.bold : fonts.regular;
        }
      }

      const fontSize = overlay.fontSize || Math.max(5, h * 0.9);
      const color = hexToRgb(overlay.color || '#0f172a');
      const lines = overlay.text.replace(/\r/g, '').split('\n');
      const lineHeight = fontSize * 1.05;
      for (const [idx, line] of lines.entries()) {
        const textWidth = font!.widthOfTextAtSize(line || ' ', fontSize);
        let drawX = x + (overlay.textInset ?? 0);
        if (overlay.align === 'center') drawX = x + (w - textWidth) / 2;
        if (overlay.align === 'right') drawX = x + w - textWidth;
        const baseline = Math.max(0, y + h - (overlay.baselineOffset ?? fontSize * 0.92) - idx * lineHeight);
        const softened = await drawScannedLine(page, overlay, line, drawX, baseline, textWidth, fontSize, fonts.faces.get(overlay));
        page.drawText(line || ' ', {
          x: Math.max(0, drawX),
          y: baseline,
          size: fontSize,
          font: font!,
          color: rgb(color.r, color.g, color.b),
          // O editor mantém as linhas explícitas. A fonte embutida pode ser
          // mais larga que a fonte do navegador; maxWidth criava linhas extras
          // no export e sobrepunha o próximo campo do documento.
          opacity: softened ? 0 : opacity
        });
      }
    }
  }
}

async function buildFontKit(outDoc: PDFDocument, pages: PageItem[]) {
  outDoc.registerFontkit(fontkit);
  const fonts = {
    regular: await outDoc.embedFont(StandardFonts.Helvetica),
    bold: await outDoc.embedFont(StandardFonts.HelveticaBold),
    times: await outDoc.embedFont(StandardFonts.TimesRoman),
    timesBold: await outDoc.embedFont(StandardFonts.TimesRomanBold),
    courier: await outDoc.embedFont(StandardFonts.Courier),
    courierBold: await outDoc.embedFont(StandardFonts.CourierBold),
    imported: new Map<PageOverlay, PDFFont>(),
    faces: new Map<PageOverlay, FontFace>(),
    custom: new Map<string, PDFFont>()
  };

  const needed = new Map<string, { optionId: string; bold: boolean; italic: boolean }>();
  const embedded = new Map<ArrayBuffer, PDFFont>();
  for (const page of pages) for (const o of page.overlays) {
    if (o.kind !== 'text' || isFromPdfPristine(o) || !o.text?.trim()) continue;
    const local = page.importedFonts?.get(importKey(o));
    if (local) {
      let font = embedded.get(local.bytes);
      if (!font) {
        font = await outDoc.embedFont(local.bytes, { subset: true });
        embedded.set(local.bytes, font);
      }
      fonts.imported.set(o, font);
      fonts.faces.set(o, local.face);
      continue;
    }
    const option = getFontOptionById(o.fontId || 'inter');
    const bold = Boolean(o.bold);
    const italic = Boolean(o.italic);
    needed.set(`${option.id}-${bold ? '700' : '400'}-${italic}`, { optionId: option.id, bold, italic });
  }

  for (const [key, meta] of needed) {
    const option = getFontOptionById(meta.optionId);
    const buf = await fetchFontTtf(option, meta.bold ? 700 : 400, meta.italic);
    if (buf) {
      try {
        fonts.custom.set(key, await outDoc.embedFont(buf, { subset: true }));
        continue;
      } catch {
        // Usa uma variante nativa se a fonte externa for incompatível.
      }
    }
    if (meta.italic) {
      const variants = {
        Helvetica: meta.bold ? StandardFonts.HelveticaBoldOblique : StandardFonts.HelveticaOblique,
        Courier: meta.bold ? StandardFonts.CourierBoldOblique : StandardFonts.CourierOblique,
        TimesRoman: meta.bold ? StandardFonts.TimesRomanBoldItalic : StandardFonts.TimesRomanItalic
      };
      fonts.custom.set(key, await outDoc.embedFont(variants[option.standard]));
    }
  }

  return fonts;
}

function replacementAreas(overlays: PageOverlay[]) {
  return overlays.flatMap(o => {
    if (o.kind === 'erase') return [{ x: o.x, y: o.y, w: o.w, h: o.h, fill: o.fill, text: false }];
    if (o.kind !== 'text' || isFromPdfPristine(o) || (!o.fromPdf && !o.text?.trim()) ||
        o.coverX == null || o.coverY == null || o.coverW == null || o.coverH == null) return [];
    return [{ x: o.coverX, y: o.coverY, w: o.coverW, h: o.coverH, fill: o.coverFill, text: true }];
  });
}

// A página já contém a aparência original. Recria apenas a busca dos trechos
// intactos, sem carregar o fluxo de texto antigo ou campos do documento de origem.
function restoreSearchableText(page: PDFPage, overlays: PageOverlay[], areas: ReturnType<typeof replacementAreas>,
  box: ReturnType<typeof fitRect>, fonts: Awaited<ReturnType<typeof buildFontKit>>) {
  for (const o of overlays) {
    if (o.kind !== 'text' || !isFromPdfPristine(o) || !o.text?.trim()) continue;
    if (areas.some(a => o.x + o.w / 2 >= a.x && o.x + o.w / 2 <= a.x + a.w &&
      o.y + o.h / 2 >= a.y && o.y + o.h / 2 <= a.y + a.h)) continue;
    const font = o.bold ? fonts.bold : fonts.regular;
    const size = o.fontSize || 12;
    try {
      font.encodeText(o.text);
    } catch {
      // Caracteres fora de WinAnsi permanecem na imagem.
      continue;
    }
    page.drawText(o.text, {
      x: box.x + o.x * box.width / 100 + (o.textInset ?? 0),
      y: box.y + (1 - o.y / 100) * box.height - (o.baselineOffset ?? size * 0.92),
      font, size, opacity: 0
    });
  }
}

/** Monta o PDF final com ordem, rotação, tamanho, overlays, numeração e marca d'água. */
export async function buildFinalPdf(
  pages: PageItem[],
  sources: Map<string, SourceFile>,
  options: BuildOptions
): Promise<Uint8Array> {
  const outDoc = await PDFDocument.create();
  const srcDocCache = new Map<string, PDFDocument>();
  const protectedSources = new Set<string>();
  const fonts = await buildFontKit(outDoc, pages);

  for (const p of pages) {
    const target = resolvePageSize(p);

    if (p.isBlank) {
      const blank = outDoc.addPage([target.width, target.height]);
      await drawOverlays(blank, p.overlays, fonts);
      continue;
    }

    let srcDoc = srcDocCache.get(p.sourceId);
    if (!srcDoc && !protectedSources.has(p.sourceId)) {
      const source = sources.get(p.sourceId);
      if (!source) throw new Error('PDF source unavailable');
      try {
        srcDoc = await PDFDocument.load(source.bytes.slice(0));
        srcDocCache.set(p.sourceId, srcDoc);
      } catch (error) {
        // A distribuição ES5 do pdf-lib perde o prototype dos erros nativos.
        const encrypted = error instanceof EncryptedPDFError ||
          (error instanceof Error && error.message === new EncryptedPDFError().message);
        if (!encrypted) throw error;
        protectedSources.add(p.sourceId);
      }
    }

    const areas = replacementAreas(p.overlays);
    if (protectedSources.has(p.sourceId) || areas.length) {
      // PDF.js abre PDFs com senha de abertura vazia e restrições de edição.
      // pdf-lib não os descriptografa: exporta a aparência já renderizável.
      const source = sources.get(p.sourceId)!;
      const pdfjs = await getPdfjs();
      const renderedDoc = await pdfjs.getDocument({ data: source.bytes.slice(0) }).promise;
      try {
        const original = await renderedDoc.getPage(p.sourcePageIndex + 1);
        const rotation = wrapAngle(original.rotate + p.rotation);
        const base = original.getViewport({ scale: 1, rotation });
        const scale = Math.min(3, 3000 / Math.max(base.width, base.height));
        const viewport = original.getViewport({ scale, rotation });
        const canvas = document.createElement('canvas');
        canvas.width = Math.ceil(viewport.width);
        canvas.height = Math.ceil(viewport.height);
        const ctx = canvas.getContext('2d');
        if (!ctx) throw new Error('PDF canvas unavailable');
        await original.render({ canvasContext: ctx, viewport }).promise;
        // Apaga na mesma origem e escala da prévia, antes de embutir o fundo.
        const masks = areas.flatMap(area => {
          const fill = area.fill || '#ffffff';
          const parts = area.text ? textCoverParts(ctx, area, fill) : [area];
          return parts.map(part => ({ ...part, fill }));
        });
        for (const mask of masks) {
          ctx.fillStyle = mask.fill;
          ctx.fillRect(Math.round(mask.x * canvas.width / 100), Math.round(mask.y * canvas.height / 100),
            Math.round(mask.w * canvas.width / 100), Math.round(mask.h * canvas.height / 100));
        }
        const image = await outDoc.embedPng(canvas.toDataURL('image/png'));
        const page = outDoc.addPage([target.width, target.height]);
        const box = fitRect(base.width, base.height, target.width, target.height, p.pageSize.fit);
        page.drawImage(image, box);
        if (areas.length) restoreSearchableText(page, p.overlays, areas, box, fonts);
        await drawOverlays(page, p.overlays, fonts);
        options.onRasterizedPage?.();
        canvas.width = 0;
        canvas.height = 0;
      } finally {
        await renderedDoc.destroy();
      }
      continue;
    }

    const sourcePage = srcDoc!.getPage(p.sourcePageIndex);
    const srcSize = sourcePage.getSize();
    const baseRotation = wrapAngle(sourcePage.getRotation().angle);
    const totalRotation = wrapAngle(baseRotation + p.rotation);
    const contentW = totalRotation % 180 === 0 ? srcSize.width : srcSize.height;
    const contentH = totalRotation % 180 === 0 ? srcSize.height : srcSize.width;

    const needsRebuild =
      (baseRotation !== 0 && p.overlays.some((overlay) => !isFromPdfPristine(overlay))) ||
      p.pageSize.preset !== 'original' ||
      Math.abs(target.width - contentW) > 0.5 ||
      Math.abs(target.height - contentH) > 0.5 ||
      p.rotation !== 0;

    if (!needsRebuild) {
      const [copied] = await outDoc.copyPages(srcDoc!, [p.sourcePageIndex]);
      outDoc.addPage(copied);
      await drawOverlays(copied, p.overlays, fonts);
      continue;
    }

    const [embedded] = await outDoc.embedPages([sourcePage]);
    const page = outDoc.addPage([target.width, target.height]);
    const box = fitRect(contentW, contentH, target.width, target.height, p.pageSize.fit);
    page.drawPage(embedded, {
      x: box.x,
      y: box.y,
      width: box.width,
      height: box.height,
      rotate: degrees(p.rotation || 0)
    });
    await drawOverlays(page, p.overlays, fonts);
  }

  const total = outDoc.getPageCount();

  if (options.watermarkText.trim()) {
    const font = fonts.bold;
    const text = options.watermarkText.trim();
    outDoc.getPages().forEach((page) => {
      const { width, height } = page.getSize();
      const size = Math.max(24, Math.min(width, height) / 8);
      const textWidth = font.widthOfTextAtSize(text, size);
      page.drawText(text, {
        x: width / 2 - textWidth / 2,
        y: height / 2,
        size,
        font,
        color: rgb(0.55, 0.55, 0.58),
        opacity: options.watermarkOpacity,
        rotate: degrees(45)
      });
    });
  }

  if (options.pageNumbers) {
    const font = fonts.regular;
    outDoc.getPages().forEach((page, idx) => {
      const { width } = page.getSize();
      const label = `${idx + 1} / ${total}`;
      const size = 10;
      const textWidth = font.widthOfTextAtSize(label, size);
      page.drawText(label, {
        x: width / 2 - textWidth / 2,
        y: 18,
        size,
        font,
        color: rgb(0.35, 0.35, 0.4)
      });
    });
  }

  return outDoc.save();
}

export function downloadBytes(bytes: Uint8Array, filename: string) {
  const blob = new Blob([bytes as BlobPart], { type: 'application/pdf' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}
