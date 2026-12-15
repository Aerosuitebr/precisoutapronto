'use client';

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Eraser,
  Highlighter,
  ImagePlus,
  Loader2,
  Maximize2,
  Minus,
  Move,
  MousePointer2,
  Plus,
  Redo2,
  Square,
  Trash2,
  Type,
  Undo2,
  X
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { FormField } from '@/components/ui/form-field';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import {
  EDITOR_FONTS,
  ensureFontCssLoaded,
  getFontOptionById,
  importKey,
  readImportedFont,
  targetFamily,
  resolveFontFromPdfName,
  normalizePdfFontName
} from '@/lib/editor-pdf/fonts';
import {
  PAGE_PRESETS,
  extractPageGraphicOverlays,
  extractPageTextOverlays,
  isFromPdfPristine,
  nextId,
  renderPagePreview,
  resolvePageSize,
  sampleCoverFillsFromPreview,
  sampleRasterTextStyle,
  type PageFitMode,
  type PageItem,
  type PageOverlay,
  type PageSizePreset,
  type SourceFile
} from '@/lib/editor-pdf/pdf-engine';
import { cn } from '@/lib/utils';

const ZOOM_MIN = 50;
const ZOOM_MAX = 800;
const ZOOM_STEP = 25;
const ZOOM_BASE_WIDTH = 720;
/** Espessura visual padrão de linha (% da página): fina o bastante para contas/tabelas. */
const LINE_THICKNESS_DEFAULT = 0.12;
const LINE_THICKNESS_MIN = 0.05;
const LINE_THICKNESS_MAX = 1.2;
/** Área de clique extra (%), sem engrossar o traço desenhado. */
const LINE_HIT_PAD = 0.9;
const HISTORY_LIMIT = 60;

type Tool = 'select' | 'text' | 'raster-text' | 'image' | 'rect' | 'line' | 'highlight' | 'erase';
type Region = Pick<PageOverlay, 'x' | 'y' | 'w' | 'h'>;

const TOOLS: Array<{ id: Tool; label: string; icon: typeof Type }> = [
  { id: 'select', label: 'Editar', icon: MousePointer2 },
  { id: 'text', label: 'Novo texto', icon: Type },
  { id: 'raster-text', label: 'Texto sobre imagem', icon: Type },
  { id: 'image', label: 'Imagem', icon: ImagePlus },
  { id: 'rect', label: 'Retângulo', icon: Square },
  { id: 'line', label: 'Linha', icon: Minus },
  { id: 'highlight', label: 'Marca-texto', icon: Highlighter },
  { id: 'erase', label: 'Apagar área', icon: Eraser }
];

interface PageEditorProps {
  page: PageItem;
  source?: SourceFile;
  onSave: (page: PageItem) => void;
  onClose: () => void;
}

export function PageEditor({ page, source, onSave, onClose }: PageEditorProps) {
  const [mounted, setMounted] = useState(false);
  const [draft, setDraft] = useState<PageItem>(page);
  const [tool, setTool] = useState<Tool>('select');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [previewUrl, setPreviewUrl] = useState(page.thumbnail);
  const [zoomPreview, setZoomPreview] = useState<string>();
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [loadingText, setLoadingText] = useState(false);
  const [boardHeight, setBoardHeight] = useState(800);
  const [zoom, setZoom] = useState(100);
  const measureContext = useRef<CanvasRenderingContext2D | null>(null);
  const [fontStatus, setFontStatus] = useState('');
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState('');
  const [imports, setImports] = useState(() => page.importedFonts || new Map<string, import('@/lib/editor-pdf/fonts').ImportedFont>());
  const [, refreshMetrics] = useState(0);
  useLayoutEffect(() => {
    imports.forEach(({ face }) => document.fonts.add(face));
    // Recalcula a linha de base e a largura só depois de registrar a fonte no navegador.
    refreshMetrics(n => n + 1);
    return () => imports.forEach(({ face }) => document.fonts.delete(face));
  }, [imports]);
  const [fontSizeInput, setFontSizeInput] = useState<{ id: string; value: string } | null>(null);
  const [drag, setDrag] = useState<{
    mode: 'move' | 'resize' | 'create' | 'pending' | 'raster-text';
    id?: string;
    startX: number;
    startY: number;
    orig?: PageOverlay;
  } | null>(null);
  const [region, setRegion] = useState<Region | null>(null);
  const boardRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const zoomAnchor = useRef<{ x: number; y: number } | null>(null);
  const previewRef = useRef<HTMLImageElement>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const editRef = useRef<HTMLTextAreaElement | HTMLInputElement | null>(null);
  const movedDuringDrag = useRef(false);
  const replaceImageIdRef = useRef<string | null>(null);
  const draftRef = useRef(draft);
  const pastRef = useRef<PageOverlay[][]>([]);
  const futureRef = useRef<PageOverlay[][]>([]);
  const [imageSlot, setImageSlot] = useState<{
    x: number;
    y: number;
    w: number;
    h: number;
    coverX?: number;
    coverY?: number;
    coverW?: number;
    coverH?: number;
    coverFill?: string;
  } | null>(null);

  draftRef.current = draft;

  const size = resolvePageSize(draft);
  const aspect = size.width / Math.max(size.height, 1);
  const selected = draft.overlays.find((o) => o.id === selectedId) || null;
  const selectedKey = selected ? importKey(selected) : '';
  const imported = imports.get(selectedKey);
  useEffect(() => setImportError(''), [selectedKey]);

  async function importFont(file: File, target: PageOverlay) {
    setImporting(true);
    setImportError('');
    try {
      const data = await readImportedFont(file, target);
      setImports(prev => new Map(prev).set(importKey(target), data));
    } catch (error) {
      setImportError(error instanceof Error && /^(Família|Estilo|A fonte|Escolha)/.test(error.message)
        ? error.message : 'Não foi possível ler a fonte. Verifique o arquivo TTF ou OTF.');
    } finally {
      setImporting(false);
    }
  }
  const textCount = draft.overlays.filter((o) => o.kind === 'text' && o.fromPdf).length;
  const graphicCount = draft.overlays.filter(
    (o) => o.fromPdf && (o.kind === 'image' || o.kind === 'line' || o.kind === 'rect')
  ).length;

  useEffect(() => {
    setMounted(true);
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prev;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    async function boot() {
      if (draft.isBlank || !source) {
        setPreviewUrl(page.thumbnail);
        return;
      }

      setLoadingPreview(true);
      let preview = page.thumbnail;
      try {
        preview = await renderPagePreview(source, draft.sourcePageIndex, draft.rotation);
        if (!cancelled) setPreviewUrl(preview);
      } catch {
        if (!cancelled) setPreviewUrl(page.thumbnail);
      } finally {
        if (!cancelled) setLoadingPreview(false);
      }

      if (!page.textLayerReady) {
        setLoadingText(true);
        try {
          const [texts, graphics] = await Promise.all([
            extractPageTextOverlays(source, draft.sourcePageIndex, draft.rotation),
            extractPageGraphicOverlays(source, draft.sourcePageIndex, draft.rotation)
          ]);
          if (cancelled) return;
          const textsWithFill = await sampleCoverFillsFromPreview(preview, texts);
          for (const t of textsWithFill) {
            const opt = getFontOptionById(t.fontId || 'inter');
            ensureFontCssLoaded(opt);
          }
          setDraft((prev) => {
            const manual = prev.overlays.filter((o) => !o.fromPdf);
            const lines = graphics.filter((o) => o.kind === 'line');
            const otherGraphics = graphics.filter((o) => o.kind !== 'line');
            return {
              ...prev,
              // A camada de texto recebe prioridade de clique sobre os gráficos.
              overlays: [...otherGraphics, ...textsWithFill, ...lines, ...manual],
              textLayerReady: true
            };
          });
          pastRef.current = [];
          futureRef.current = [];
          const names = Array.from(
            new Set(textsWithFill.map((t) => t.fontLabel || t.pdfFontName).filter(Boolean))
          ).slice(0, 3);
          const bits: string[] = [];
          if (names.length) bits.push(`Fontes: ${names.join(', ')}`);
          if (graphics.length) {
            bits.push(`${graphics.length} objeto(s) gráfico(s) (imagem/linha)`);
          }
          setFontStatus(bits.join(' · '));
        } catch (err) {
          console.error(err);
        } finally {
          if (!cancelled) setLoadingText(false);
        }
      }
    }
    void boot();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- boot once per page open
  }, [page.id, page.textLayerReady, source]);

  // A prévia original continua disponível para análise. Ampliar não recria os blocos.
  const previewEdge = zoom <= 100 ? 1400 : zoom <= 200 ? 2400 : 4096;
  useEffect(() => {
    if (!source || page.isBlank || previewEdge === 1400) {
      setZoomPreview(undefined);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      try {
        const url = await renderPagePreview(source, page.sourcePageIndex, page.rotation, previewEdge);
        if (!cancelled) setZoomPreview(url);
      } catch {
        // Mantém a prévia anterior se o navegador não conseguir ampliar a página.
      }
    }, 180);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [source, page.isBlank, page.sourcePageIndex, page.rotation, previewEdge]);

  useEffect(() => {
    const el = boardRef.current;
    if (!el) return;
    const update = () => setBoardHeight(el.clientHeight || 800);
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [loadingPreview, loadingText, mounted]);

  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    const board = boardRef.current;
    const anchor = zoomAnchor.current;
    if (!viewport || !board || !anchor) return;
    zoomAnchor.current = null;
    const view = viewport.getBoundingClientRect();
    const page = board.getBoundingClientRect();
    viewport.scrollLeft += page.left + page.width * anchor.x - view.left - viewport.clientWidth / 2;
    viewport.scrollTop += page.top + page.height * anchor.y - view.top - viewport.clientHeight / 2;
  }, [zoom]);

  useEffect(() => {
    if (editingId && editRef.current) {
      editRef.current.focus();
      editRef.current.select?.();
    }
  }, [editingId]);

  useEffect(() => {
    function isTypingTarget(target: EventTarget | null) {
      if (!(target instanceof HTMLElement)) return false;
      return (
        target.tagName === 'TEXTAREA' ||
        target.tagName === 'INPUT' ||
        target.tagName === 'SELECT' ||
        target.isContentEditable
      );
    }

    function onKeyDown(e: KeyboardEvent) {
      const typing = isTypingTarget(e.target);
      const mod = e.ctrlKey || e.metaKey;

      if (mod && e.key.toLowerCase() === 'z' && !e.shiftKey) {
        if (typing) return;
        e.preventDefault();
        undo();
        return;
      }
      if (mod && (e.key.toLowerCase() === 'y' || (e.key.toLowerCase() === 'z' && e.shiftKey))) {
        if (typing) return;
        e.preventDefault();
        redo();
        return;
      }

      if (!selectedId) return;

      if ((e.key === 'Delete' || e.key === 'Backspace') && !typing) {
        e.preventDefault();
        removeOverlay(selectedId);
        return;
      }

      if (!['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key)) return;

      // Em edição de texto, use Alt+setas para mover a caixa (setas sozinhas navegam o cursor).
      if (typing && !e.altKey) return;

      e.preventDefault();
      e.stopPropagation();
      const pixels = e.shiftKey ? 10 : 1;
      const board = boardRef.current;
      if (!board?.clientWidth || !board.clientHeight) return;
      const stepX = (pixels / board.clientWidth) * 100;
      const stepY = (pixels / board.clientHeight) * 100;
      let dx = 0;
      let dy = 0;
      if (e.key === 'ArrowLeft') dx = -stepX;
      if (e.key === 'ArrowRight') dx = stepX;
      if (e.key === 'ArrowUp') dy = -stepY;
      if (e.key === 'ArrowDown') dy = stepY;

      pushHistory();
      setDraft((prev) => {
        const ov = prev.overlays.find((o) => o.id === selectedId);
        if (!ov) return prev;
        const x = Math.min(100 - ov.w, Math.max(0, ov.x + dx));
        const y = Math.min(100 - ov.h, Math.max(0, ov.y + dy));
        if (x === ov.x && y === ov.y) return prev;
        return {
          ...prev,
          overlays: prev.overlays.map((o) =>
            o.id === selectedId
              ? { ...o, x, y, ...(o.fromPdf ? { dirty: true } : {}) }
              : o
          )
        };
      });
    }

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- handlers usam refs + selectedId
  }, [selectedId]);

  const presetOptions = useMemo(
    () => [
      { value: 'original', label: 'Tamanho original' },
      ...Object.entries(PAGE_PRESETS).map(([value, meta]) => ({
        value,
        label: meta.label
      })),
      { value: 'custom', label: 'Personalizado' }
    ],
    []
  );

  function cloneOverlays(list: PageOverlay[]) {
    return list.map((o) => ({ ...o }));
  }

  function pushHistory() {
    pastRef.current.push(cloneOverlays(draftRef.current.overlays));
    if (pastRef.current.length > HISTORY_LIMIT) pastRef.current.shift();
    futureRef.current = [];
  }

  function undo() {
    const prev = pastRef.current.pop();
    if (!prev) return;
    futureRef.current.push(cloneOverlays(draftRef.current.overlays));
    setDraft((d) => ({ ...d, overlays: prev }));
    setSelectedId(null);
    setEditingId(null);
  }

  function redo() {
    const next = futureRef.current.pop();
    if (!next) return;
    pastRef.current.push(cloneOverlays(draftRef.current.overlays));
    setDraft((d) => ({ ...d, overlays: next }));
    setSelectedId(null);
    setEditingId(null);
  }

  function updateOverlay(id: string, patch: Partial<PageOverlay>) {
    setDraft((prev) => ({
      ...prev,
      overlays: prev.overlays.map((o) =>
        o.id === id ? { ...o, ...patch, ...(o.fromPdf ? { dirty: true } : {}) } : o
      )
    }));
  }

  function updateOverlayTracked(id: string, patch: Partial<PageOverlay>) {
    pushHistory();
    updateOverlay(id, patch);
  }

  function removeOverlay(id: string) {
    const ov = draft.overlays.find((o) => o.id === id);
    if (ov?.kind === 'image') {
      setImageSlot({
        x: ov.x,
        y: ov.y,
        w: ov.w,
        h: ov.h,
        coverX: ov.coverX,
        coverY: ov.coverY,
        coverW: ov.coverW,
        coverH: ov.coverH,
        coverFill: ov.coverFill
      });
    }

    pushHistory();
    setDraft((prev) => {
      const target = prev.overlays.find((o) => o.id === id);
      let next = prev.overlays.filter((o) => o.id !== id);
      // Mantém a área original marcada para remoção na exportação.
      if (
        (target?.kind === 'image' || target?.kind === 'text') &&
        target.fromPdf &&
        target.coverX != null &&
        target.coverY != null &&
        target.coverW != null &&
        target.coverH != null
      ) {
        next = [
          ...next,
          {
            id: nextId('erase'),
            kind: 'erase',
            x: target.coverX,
            y: target.coverY,
            w: target.coverW,
            h: target.coverH,
            fill: target.coverFill || '#ffffff',
            opacity: 1
          }
        ];
      }
      return { ...prev, overlays: next };
    });
    if (selectedId === id) setSelectedId(null);
    if (editingId === id) setEditingId(null);
  }

  function startReplaceImage() {
    if (!selected || selected.kind !== 'image') return;
    replaceImageIdRef.current = selected.id;
    imageInputRef.current?.click();
  }

  async function onImagePicked(file: File | null) {
    if (!file) return;
    const dataUrl = await readFileAsDataUrl(file);
    const replaceId = replaceImageIdRef.current;
    replaceImageIdRef.current = null;

    if (replaceId) {
      updateOverlay(replaceId, { imageDataUrl: dataUrl });
      setSelectedId(replaceId);
      setTool('select');
      setImageSlot(null);
      if (imageInputRef.current) imageInputRef.current.value = '';
      return;
    }

    const slot = imageSlot;
    setImageSlot(null);
    const id = nextId('ov');

    if (slot) {
      setDraft((prev) => {
        const withoutHole = prev.overlays.filter(
          (o) =>
            !(
              o.kind === 'erase' &&
              slot.coverX != null &&
              Math.abs(o.x - slot.coverX) < 0.35 &&
              Math.abs(o.y - (slot.coverY || 0)) < 0.35
            )
        );
        return {
          ...prev,
          overlays: [
            ...withoutHole,
            {
              id,
              kind: 'image' as const,
              x: slot.x,
              y: slot.y,
              w: slot.w,
              h: slot.h,
              coverX: slot.coverX,
              coverY: slot.coverY,
              coverW: slot.coverW,
              coverH: slot.coverH,
              coverFill: slot.coverFill,
              imageDataUrl: dataUrl,
              fromPdf: slot.coverX != null,
              dirty: true,
              coverBackground: true,
              opacity: 1
            }
          ]
        };
      });
    } else {
      setDraft((prev) => ({
        ...prev,
        overlays: [
          ...prev.overlays,
          {
            id,
            kind: 'image',
            x: 20,
            y: 20,
            w: 40,
            h: 28,
            imageDataUrl: dataUrl
          }
        ]
      }));
    }

    setSelectedId(id);
    setTool('select');
    if (imageInputRef.current) imageInputRef.current.value = '';
  }

  function setPagePreset(preset: PageSizePreset) {
    setDraft((prev) => {
      if (preset === 'original') {
        return {
          ...prev,
          pageSize: {
            ...prev.pageSize,
            preset,
            width: prev.originalWidth,
            height: prev.originalHeight
          }
        };
      }
      if (preset === 'custom') {
        return { ...prev, pageSize: { ...prev.pageSize, preset: 'custom' } };
      }
      const meta = PAGE_PRESETS[preset];
      return {
        ...prev,
        pageSize: {
          ...prev.pageSize,
          preset,
          width: meta.width,
          height: meta.height
        }
      };
    });
  }

  function relativePoint(clientX: number, clientY: number) {
    const el = boardRef.current;
    if (!el) return { x: 0, y: 0 };
    const rect = el.getBoundingClientRect();
    return {
      x: Math.min(100, Math.max(0, ((clientX - rect.left) / rect.width) * 100)),
      y: Math.min(100, Math.max(0, ((clientY - rect.top) / rect.height) * 100))
    };
  }

  function beginEditText(id: string) {
    if (editingId !== id) pushHistory();
    setTool('select');
    setSelectedId(id);
    setEditingId(id);
    const ov = draft.overlays.find((o) => o.id === id);
    if (ov?.fontId) ensureFontCssLoaded(getFontOptionById(ov.fontId));
  }

  function onBoardPointerDown(e: React.PointerEvent) {
    if (tool === 'raster-text') return;
    if ((e.target as HTMLElement).closest('[data-overlay]')) return;
    setEditingId(null);
    const pt = relativePoint(e.clientX, e.clientY);

    if (tool === 'select') {
      setSelectedId(null);
      return;
    }

    if (tool === 'text') {
      const id = nextId('ov');
      const overlay: PageOverlay = {
        id,
        kind: 'text',
        x: pt.x,
        y: pt.y,
        w: 28,
        h: 4.5,
        text: '',
        fontSize: 14,
        color: '#0f172a',
        align: 'left',
        bold: false,
        coverBackground: true
      };
      pushHistory();
      setDraft((prev) => ({ ...prev, overlays: [...prev.overlays, overlay] }));
      beginEditText(id);
      return;
    }

    if (tool === 'image') {
      imageInputRef.current?.click();
      return;
    }

    if (tool === 'line') {
      const id = nextId('ov');
      const overlay: PageOverlay = {
        id,
        kind: 'line',
        x: pt.x,
        y: pt.y,
        w: 1,
        h: LINE_THICKNESS_DEFAULT,
        stroke: '#0f172a',
        fill: '#0f172a',
        strokeWidth: LINE_THICKNESS_DEFAULT,
        opacity: 1
      };
      pushHistory();
      setDraft((prev) => ({ ...prev, overlays: [...prev.overlays, overlay] }));
      setSelectedId(id);
      setDrag({ mode: 'create', id, startX: pt.x, startY: pt.y, orig: overlay });
      (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
      return;
    }

    const id = nextId('ov');
    const kind = tool as 'rect' | 'highlight' | 'erase';
    const overlay: PageOverlay = {
      id,
      kind,
      x: pt.x,
      y: pt.y,
      w: 1,
      h: 1,
      fill: kind === 'erase' ? '#ffffff' : kind === 'highlight' ? '#facc15' : '#0ea5e9',
      opacity: kind === 'highlight' ? 0.35 : 1
    };
    pushHistory();
    setDraft((prev) => ({ ...prev, overlays: [...prev.overlays, overlay] }));
    setSelectedId(id);
    setDrag({ mode: 'create', id, startX: pt.x, startY: pt.y, orig: overlay });
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  }

  function startRasterSelection(e: React.PointerEvent<HTMLDivElement>) {
    if (tool !== 'raster-text' || e.button !== 0 || !e.isPrimary) return;
    const image = previewRef.current;
    if (loadingPreview || loadingText || !image?.naturalWidth) return;
    const point = relativePoint(e.clientX, e.clientY);
    setSelectedId(null);
    setEditingId(null);
    setRegion({ ...point, w: 0, h: 0 });
    setDrag({ mode: 'raster-text', startX: point.x, startY: point.y });
    e.currentTarget.setPointerCapture(e.pointerId);
  }

  function rasterRegion(e: React.PointerEvent, start: { startX: number; startY: number }): Region {
    const point = relativePoint(e.clientX, e.clientY);
    return {
      x: Math.min(start.startX, point.x),
      y: Math.min(start.startY, point.y),
      w: Math.abs(point.x - start.startX),
      h: Math.abs(point.y - start.startY)
    };
  }

  function onBoardPointerMove(e: React.PointerEvent) {
    if (!drag) return;
    if (drag.mode === 'raster-text') {
      setRegion(rasterRegion(e, drag));
      return;
    }
    const pt = relativePoint(e.clientX, e.clientY);

    if (drag.mode === 'pending' && drag.id && drag.orig) {
      const board = boardRef.current;
      if (!board) return;
      const dx = pt.x - drag.startX;
      const dy = pt.y - drag.startY;
      if (Math.hypot(dx * board.clientWidth, dy * board.clientHeight) < 3 * 100) return;
      movedDuringDrag.current = true;
      pushHistory();
      setDrag({ ...drag, mode: 'move' });
      updateOverlay(drag.id, {
        x: Math.min(100 - drag.orig.w, Math.max(0, drag.orig.x + dx)),
        y: Math.min(100 - drag.orig.h, Math.max(0, drag.orig.y + dy))
      });
      return;
    }

    if (drag.mode === 'create' && drag.id && drag.orig) {
      const x = Math.min(drag.startX, pt.x);
      const y = Math.min(drag.startY, pt.y);
      if (drag.orig.kind === 'line') {
        const dx = Math.abs(pt.x - drag.startX);
        const dy = Math.abs(pt.y - drag.startY);
        const horizontal = dx >= dy;
        const thick = Math.max(
          LINE_THICKNESS_MIN,
          drag.orig.strokeWidth || drag.orig.h || LINE_THICKNESS_DEFAULT
        );
        if (horizontal) {
          updateOverlay(drag.id, {
            x,
            y: drag.startY - thick / 2,
            w: Math.max(1, dx),
            h: thick,
            strokeWidth: thick
          });
        } else {
          updateOverlay(drag.id, {
            x: drag.startX - thick / 2,
            y,
            w: thick,
            h: Math.max(1, dy),
            strokeWidth: thick
          });
        }
        return;
      }
      const w = Math.max(1, Math.abs(pt.x - drag.startX));
      const h = Math.max(1, Math.abs(pt.y - drag.startY));
      updateOverlay(drag.id, { x, y, w, h });
      return;
    }

    if (drag.mode === 'move' && drag.id && drag.orig) {
      const dx = pt.x - drag.startX;
      const dy = pt.y - drag.startY;
      if (Math.abs(dx) + Math.abs(dy) > 0.35) movedDuringDrag.current = true;
      updateOverlay(drag.id, {
        x: Math.min(100 - drag.orig.w, Math.max(0, drag.orig.x + dx)),
        y: Math.min(100 - drag.orig.h, Math.max(0, drag.orig.y + dy))
      });
      return;
    }

    if (drag.mode === 'resize' && drag.id && drag.orig) {
      if (drag.orig.kind === 'line') {
        const horizontal = drag.orig.w >= drag.orig.h;
        if (horizontal) {
          const w = Math.max(2, Math.min(100 - drag.orig.x, pt.x - drag.orig.x));
          const rawThick = Math.abs(pt.y - (drag.orig.y + drag.orig.h / 2)) * 2;
          const thick = Math.min(
            LINE_THICKNESS_MAX,
            Math.max(LINE_THICKNESS_MIN, rawThick || drag.orig.strokeWidth || LINE_THICKNESS_DEFAULT)
          );
          updateOverlay(drag.id, {
            w,
            h: thick,
            y: drag.orig.y + drag.orig.h / 2 - thick / 2,
            strokeWidth: thick
          });
        } else {
          const h = Math.max(2, Math.min(100 - drag.orig.y, pt.y - drag.orig.y));
          const rawThick = Math.abs(pt.x - (drag.orig.x + drag.orig.w / 2)) * 2;
          const thick = Math.min(
            LINE_THICKNESS_MAX,
            Math.max(LINE_THICKNESS_MIN, rawThick || drag.orig.strokeWidth || LINE_THICKNESS_DEFAULT)
          );
          updateOverlay(drag.id, {
            h,
            w: thick,
            x: drag.orig.x + drag.orig.w / 2 - thick / 2,
            strokeWidth: thick
          });
        }
        return;
      }
      const w = Math.max(2, Math.min(100 - drag.orig.x, pt.x - drag.orig.x));
      const h = Math.max(2, Math.min(100 - drag.orig.y, pt.y - drag.orig.y));
      updateOverlay(drag.id, { w, h });
    }
  }

  function onBoardPointerUp(e: React.PointerEvent) {
    if (drag?.mode === 'raster-text') {
      const box = rasterRegion(e, drag);
      const image = previewRef.current;
      if (image && box.w * image.naturalWidth >= 200 && box.h * image.naturalHeight >= 200) {
        const id = nextId('ov');
        const style = sampleRasterTextStyle(image, box, size.height);
        const font = getFontOptionById(style.fontId || 'inter');
        const overlay: PageOverlay = {
          ...box,
          ...style,
          h: ((style.fontSize ?? 14) / size.height) * 112,
          id,
          kind: 'text',
          text: '',
          fontId: font.id,
          fontLabel: font.family,
          coverX: box.x,
          coverY: box.y,
          coverW: box.w,
          coverH: box.h
        };
        ensureFontCssLoaded(font);
        beginEditText(id);
        setDraft((prev) => ({ ...prev, overlays: [...prev.overlays, overlay] }));
      }
      setRegion(null);
    }
    if (drag?.mode === 'pending' && drag.id && drag.orig?.kind === 'text' && !movedDuringDrag.current) {
      beginEditText(drag.id);
    }
    setDrag(null);
  }

  function startMove(e: React.PointerEvent, overlay: PageOverlay, fromHandle = false) {
    if (tool === 'raster-text' || e.button !== 0 || !e.isPrimary) return;
    if (editingId === overlay.id && !fromHandle) return;
    e.stopPropagation();
    setSelectedId(overlay.id);
    if (tool !== 'select') return;
    if (fromHandle) {
      e.preventDefault();
      setEditingId(null);
    }
    boardRef.current?.focus({ preventScroll: true });
    movedDuringDrag.current = fromHandle;
    const pt = relativePoint(e.clientX, e.clientY);
    // Só grava histórico quando o arraste começa de verdade (pending → move).
    setDrag({
      mode: 'pending',
      id: overlay.id,
      startX: pt.x,
      startY: pt.y,
      orig: overlay
    });
    boardRef.current?.setPointerCapture(e.pointerId);
  }

  function startResize(e: React.PointerEvent, overlay: PageOverlay) {
    e.stopPropagation();
    setSelectedId(overlay.id);
    const pt = relativePoint(e.clientX, e.clientY);
    pushHistory();
    setDrag({ mode: 'resize', id: overlay.id, startX: pt.x, startY: pt.y, orig: overlay });
    boardRef.current?.setPointerCapture(e.pointerId);
  }

  function fontPx(overlay: PageOverlay) {
    if (overlay.fontSize && boardHeight > 0 && size.height > 0) {
      return (overlay.fontSize / size.height) * boardHeight;
    }
    return Math.max(6, (overlay.h / 100) * boardHeight * 0.92);
  }

  /** Altura mínima da caixa em % para o fontSize caber sem cortar a digitação. */
  function textBoxHeightPct(overlay: PageOverlay, editing: boolean) {
    const px = fontPx(overlay);
    if (boardHeight <= 0) return overlay.h;
    const needed = (px / boardHeight) * 100 * (editing ? 1.28 : 1.12);
    return Math.max(overlay.h, needed);
  }

  function textBoxWidthPct(overlay: PageOverlay, editing: boolean) {
    if (!editing) return overlay.w;
    const fitted = fitOverlayWidthToText(overlay, overlay.text || ' ');
    return Math.max(overlay.w, fitted);
  }

  function cssFontFamily(overlay: PageOverlay) {
    const opt = getFontOptionById(overlay.fontId || 'inter');
    const local = imports.get(importKey(overlay));
    if (local) return local.face.family;
    if (opt.id === 'helvetica-world') return 'Arial, Helvetica, sans-serif';
    return `"${opt.family}", ${
      opt.standard === 'TimesRoman' ? 'Georgia, serif' : opt.standard === 'Courier' ? 'monospace' : 'Arial, Helvetica, sans-serif'
    }`;
  }


  function textPosition(overlay: PageOverlay, px: number) {
    if (overlay.baselineOffset == null || typeof document === 'undefined') return {};
    const ctx = measureContext.current ??= document.createElement('canvas').getContext('2d');
    if (!ctx) return {};
    ctx.font = `${overlay.italic ? 'italic ' : ''}${overlay.bold ? 700 : 400} ${px}px ${cssFontFamily(overlay)}`;
    const metrics = ctx.measureText('Hg');
    const lineHeight = px * 1.05;
    const baseline = (lineHeight + (metrics.fontBoundingBoxAscent ?? px * 0.9) -
      (metrics.fontBoundingBoxDescent ?? px * 0.2)) / 2;
    const scale = boardHeight / size.height;
    return {
      lineHeight: lineHeight + 'px',
      paddingInline: 0,
      transform: `translate(${(overlay.textInset ?? 0) * scale}px, ${overlay.baselineOffset * scale - baseline}px)`,
      filter: overlay.scanBlur ? `blur(${overlay.scanBlur * scale}px)` : undefined
    };
  }

  function fitOverlayWidthToText(overlay: PageOverlay, text: string) {
    const family = cssFontFamily(overlay);
    const sizePx = fontPx(overlay);
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    let measured = Math.max((text || ' ').length, 1) * sizePx * 0.52;
    if (ctx) {
      ctx.font = `${overlay.italic ? "italic " : ""}${overlay.bold ? 700 : 400} ${sizePx}px ${family}`;
      measured = Math.max(...(text || ' ').split('\n').map((line) => ctx.measureText(line || ' ').width));
    }
    const boardWidth = boardHeight * aspect;
    if (boardWidth <= 0) return overlay.w;
    const nextW = (measured / boardWidth) * 100 + 0.8;
    return Math.max(0.8, Math.min(100 - overlay.x, nextW));
  }

  function updateTextContent(id: string, text: string) {
    const ov = draft.overlays.find((o) => o.id === id);
    if (!ov) {
      updateOverlay(id, { text });
      return;
    }
    const next = { ...ov, text };
    updateOverlay(id, {
      text,
      w: fitOverlayWidthToText(next, text),
      h: !ov.fromPdf && ov.coverX != null ? ov.h : textBoxHeightPct(next, true)
    });
  }

  function updateFontSize(overlay: PageOverlay, value: string) {
    setFontSizeInput({ id: overlay.id, value });
    const fontSize = Number(value);
    if (!Number.isFinite(fontSize) || fontSize <= 0 || fontSize === overlay.fontSize) return;
    const next = { ...overlay, fontSize };
    const rasterText = !overlay.fromPdf && overlay.coverX != null;
    updateOverlay(overlay.id, {
      fontSize,
      ...(rasterText
        ? {
            w: fitOverlayWidthToText(next, overlay.text || ' '),
            h: (fontSize / size.height) * 112
          }
        : {})
    });
  }

  function applyFontToSelected(fontId: string) {
    if (!selectedId) return;
    if (fontId === 'detected' && selected?.pdfFontName) {
      const original = resolveFontFromPdfName(selected.pdfFontName);
      updateOverlayTracked(selectedId, {
        useCatalogFont: false,
        fontId: original.option.id,
        fontLabel: original.displayName
      });
      return;
    }
    const opt = getFontOptionById(fontId);
    ensureFontCssLoaded(opt);
    updateOverlayTracked(selectedId, {
      useCatalogFont: true,
      fontId: opt.id,
      fontLabel: opt.family
    });
    setFontStatus(`Fonte do bloco: ${opt.family}`);
  }

  function changeZoom(value: number) {
    const next = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, value));
    if (next === zoom) return;
    const viewport = viewportRef.current;
    const board = boardRef.current;
    if (selected) {
      zoomAnchor.current = {
        x: (selected.x + selected.w / 2) / 100,
        y: (selected.y + selected.h / 2) / 100
      };
    } else if (viewport && board) {
      const view = viewport.getBoundingClientRect();
      const page = board.getBoundingClientRect();
      zoomAnchor.current = {
        x: Math.min(1, Math.max(0, (view.left + viewport.clientWidth / 2 - page.left) / page.width)),
        y: Math.min(1, Math.max(0, (view.top + viewport.clientHeight / 2 - page.top) / page.height))
      };
    }
    setZoom(next);
  }

  const ui = (
    <div
      className="fixed inset-0 z-[400] flex items-stretch justify-center bg-slate-950/75 p-3 backdrop-blur-sm sm:p-5"
      role="dialog"
      aria-modal="true"
      aria-label="Editor de página PDF"
    >
      <div className="flex h-full w-full max-w-[1400px] flex-col overflow-hidden rounded-2xl border border-slate-200 bg-slate-50 shadow-2xl">
        <header className="flex shrink-0 flex-wrap items-center gap-2 border-b border-slate-200 bg-white px-4 py-3">
          <div className="min-w-0 flex-1">
            <p className="text-xs font-bold uppercase tracking-[0.14em] text-sky-700">Editor de página</p>
              <h2 className="precisoutapronto-display truncate text-base font-bold text-slate-900">
                Clique para editar · setas movem a caixa
              </h2>
            {fontStatus ? (
              <p className="mt-0.5 truncate text-[0.7rem] font-medium text-slate-500">{fontStatus}</p>
            ) : null}
          </div>
          <div className="flex items-center gap-1 rounded-xl border border-slate-200 bg-slate-50 p-1">
            <button
              type="button"
              className="grid h-8 w-8 place-items-center rounded-lg text-slate-700 hover:bg-white"
              onClick={() => changeZoom(zoom - ZOOM_STEP)}
              disabled={zoom === ZOOM_MIN}
              aria-label="Diminuir zoom"
            >
              <Minus className="h-4 w-4" />
            </button>
            <span className="min-w-[3.5rem] text-center text-xs font-bold text-slate-800">{zoom}%</span>
            <button
              type="button"
              className="grid h-8 w-8 place-items-center rounded-lg text-slate-700 hover:bg-white"
              onClick={() => changeZoom(zoom + ZOOM_STEP)}
              disabled={zoom === ZOOM_MAX}
              aria-label="Aumentar zoom"
            >
              <Plus className="h-4 w-4" />
            </button>
            {[100, 200, 400, 800].map((value) => (
              <button
                key={value}
                type="button"
                className="rounded-lg px-2 py-1 text-[0.65rem] font-bold text-sky-700 hover:bg-white"
                aria-pressed={zoom === value}
                onClick={() => changeZoom(value)}
              >
                {value}%
              </button>
            ))}
          </div>
          <Button variant="outline" size="sm" onClick={onClose} icon={X}>
            Cancelar
          </Button>
          <Button
            size="sm"
            disabled={importing}
            onClick={() =>
              onSave({
                ...draft,
                importedFonts: imports,
                textLayerReady: true
              })
            }
          >
            Salvar página
          </Button>
        </header>

        <div className="grid min-h-0 min-w-0 flex-1 grid-cols-1 overflow-hidden lg:grid-cols-[7.5rem_minmax(0,1fr)_19rem]">
          <aside className="flex shrink-0 flex-row gap-1.5 overflow-x-auto border-b border-slate-200 bg-white p-3 lg:flex-col lg:overflow-x-visible lg:overflow-y-auto lg:border-b-0 lg:border-r">
            <div className="flex min-w-[5.5rem] shrink-0 gap-1 lg:mb-1 lg:w-full lg:min-w-0">
              <button
                type="button"
                title="Desfazer (Ctrl+Z)"
                onClick={undo}
                className="flex flex-1 flex-col items-center justify-center gap-1 rounded-xl px-1.5 py-2.5 text-[0.68rem] font-bold text-slate-600 transition hover:bg-slate-100"
              >
                <Undo2 className="h-4 w-4 shrink-0" aria-hidden />
                <span>Desfazer</span>
              </button>
              <button
                type="button"
                title="Refazer (Ctrl+Y)"
                onClick={redo}
                className="flex flex-1 flex-col items-center justify-center gap-1 rounded-xl px-1.5 py-2.5 text-[0.68rem] font-bold text-slate-600 transition hover:bg-slate-100"
              >
                <Redo2 className="h-4 w-4 shrink-0" aria-hidden />
                <span>Refazer</span>
              </button>
            </div>
            {TOOLS.map((item) => {
              const Icon = item.icon;
              return (
                <button
                  key={item.id}
                  type="button"
                  title={item.label}
                  onClick={() => {
                    setEditingId(null);
                    setTool(item.id);
                  }}
                  aria-pressed={tool === item.id}
                  className={cn(
                    'flex w-full min-w-[5.5rem] shrink-0 flex-col items-center justify-center gap-1 rounded-xl px-2 py-2.5 text-[0.68rem] font-bold transition lg:min-w-0',
                    tool === item.id ? 'bg-sky-600 text-white shadow-sm' : 'text-slate-600 hover:bg-slate-100'
                  )}
                >
                  <Icon className="h-4 w-4 shrink-0" aria-hidden />
                  <span className="text-center leading-tight">{item.label}</span>
                </button>
              );
            })}
          </aside>

          <div ref={viewportRef} className="min-h-0 min-w-0 overflow-auto bg-[linear-gradient(45deg,#e2e8f0_25%,transparent_25%),linear-gradient(-45deg,#e2e8f0_25%,transparent_25%),linear-gradient(45deg,transparent_75%,#e2e8f0_75%),linear-gradient(-45deg,transparent_75%,#e2e8f0_75%)] bg-[length:20px_20px] bg-[position:0_0,0_10px,10px_-10px,-10px_0] p-4 sm:p-5">
            <div
              className="mx-auto origin-top"
              style={{
                width: `min(${zoom}%, ${ZOOM_BASE_WIDTH * (zoom / 100)}px)`,
                maxWidth: 'none'
              }}
            >
            <div
              ref={boardRef}
              tabIndex={-1}
              onPointerDownCapture={startRasterSelection}
              onPointerDown={onBoardPointerDown}
              onPointerMove={onBoardPointerMove}
              onPointerUp={onBoardPointerUp}
              onPointerCancel={() => {
                setDrag(null);
                setRegion(null);
              }}
              className={cn(
                'relative w-full touch-none overflow-hidden rounded-md bg-white shadow-xl ring-1 ring-slate-300',
                tool === 'select' ? 'cursor-default' : 'cursor-crosshair'
              )}
              style={{
                aspectRatio: `${aspect}`
              }}
              role="application"
              aria-label="Área de edição da página"
            >
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                ref={previewRef}
                src={zoomPreview || previewUrl}
                alt=""
                className="pointer-events-none absolute inset-0 h-full w-full object-fill"
              />

              {(loadingPreview || loadingText) && (
                <div className="absolute inset-0 z-30 grid place-items-center bg-white/70 text-sm font-semibold text-slate-700">
                  <span className="inline-flex items-center gap-2">
                    <Loader2 className="h-5 w-5 animate-spin text-sky-600" />
                    {loadingText ? 'Lendo texto, imagens e linhas…' : 'Carregando página…'}
                  </span>
                </div>
              )}

              {region && (
                <div
                  aria-hidden
                  className="pointer-events-none absolute z-50 border border-sky-500 bg-sky-500/15"
                  style={{
                    left: `${region.x}%`,
                    top: `${region.y}%`,
                    width: `${region.w}%`,
                    height: `${region.h}%`
                  }}
                />
              )}

              {draft.overlays.map((overlay) => {
                if (
                  isFromPdfPristine(overlay) ||
                  (!overlay.fromPdf && !overlay.text?.trim() && editingId !== overlay.id) ||
                  overlay.coverX == null ||
                  overlay.coverY == null ||
                  overlay.coverW == null ||
                  overlay.coverH == null
                ) {
                  return null;
                }
                return (
                  <div
                    key={`cover-${overlay.id}`}
                    aria-hidden
                    className="pointer-events-none absolute z-[5]"
                    style={{
                      left: `${overlay.coverX}%`,
                      top: `${overlay.coverY}%`,
                      width: `${overlay.coverW}%`,
                      height: `${overlay.coverH}%`,
                      backgroundColor: overlay.coverFill || '#ffffff'
                    }}
                  />
                );
              })}

              {draft.overlays.map((overlay) => {
                const isSelected = selectedId === overlay.id;
                const isEditing = editingId === overlay.id;
                const pristine = isFromPdfPristine(overlay);
                const changed =
                  overlay.kind === 'text' &&
                  overlay.fromPdf &&
                  overlay.text !== overlay.originalText;
                const showPaintedContent = !pristine || isEditing;
                const lineHorizontal = overlay.kind === 'line' ? overlay.w >= overlay.h : false;
                const lineThick =
                  overlay.kind === 'line'
                    ? Math.max(
                        LINE_THICKNESS_MIN,
                        overlay.strokeWidth ?? Math.min(overlay.w, overlay.h)
                      )
                    : 0;
                const boxW =
                  overlay.kind === 'text'
                    ? textBoxWidthPct(overlay, isEditing)
                    : overlay.kind === 'line'
                      ? lineHorizontal
                        ? overlay.w
                        : Math.max(overlay.w, LINE_HIT_PAD)
                      : overlay.w;
                const boxH =
                  overlay.kind === 'text'
                    ? textBoxHeightPct(overlay, isEditing)
                    : overlay.kind === 'line'
                      ? lineHorizontal
                        ? Math.max(overlay.h, LINE_HIT_PAD)
                        : overlay.h
                      : overlay.h;
                const boxX =
                  overlay.kind === 'line' && !lineHorizontal
                    ? overlay.x + overlay.w / 2 - boxW / 2
                    : overlay.x;
                const boxY =
                  overlay.kind === 'line' && lineHorizontal
                    ? overlay.y + overlay.h / 2 - boxH / 2
                    : overlay.y;
                const typePx = overlay.kind === 'text' ? fontPx(overlay) : 0;
                const position = typePx && (!pristine || isEditing) ? textPosition(overlay, typePx) : {};

                return (
                  <div
                    key={overlay.id}
                    data-overlay
                    data-overlay-kind={overlay.kind}
                    aria-label={overlay.kind === 'text' ? overlay.text : undefined}
                    onPointerDown={(e) => startMove(e, overlay)}
                    onClick={(e) => {
                      e.stopPropagation();
                      setSelectedId(overlay.id);
                      // Edição de texto principal no pointerUp (pending→edit);
                      // fallback se o click chegar sem drag.
                      if (
                        overlay.kind === 'text' &&
                        tool === 'select' &&
                        !movedDuringDrag.current &&
                        editingId !== overlay.id
                      ) {
                        beginEditText(overlay.id);
                      }
                    }}
                    className={cn(
                      'absolute box-border bg-transparent',
                      tool === 'raster-text' && 'pointer-events-none',
                      overlay.kind === 'text'
                        ? isEditing
                          ? 'z-40'
                          : isSelected
                            ? 'z-30'
                            : 'z-20'
                        : overlay.kind === 'image' || overlay.kind === 'line'
                        ? isSelected
                          ? 'z-[19]'
                          : 'z-[18]'
                        : isSelected || isEditing
                          ? 'z-20'
                          : 'z-10',
                      overlay.kind === 'text' && !isEditing && 'cursor-text hover:ring-1 hover:ring-sky-400/70',
                      overlay.kind === 'line' &&
                        tool === 'select' &&
                        (lineHorizontal
                          ? 'cursor-ns-resize hover:ring-1 hover:ring-sky-500/80'
                          : 'cursor-ew-resize hover:ring-1 hover:ring-sky-500/80'),
                      overlay.kind !== 'text' &&
                        overlay.kind !== 'line' &&
                        tool === 'select' &&
                        'cursor-move hover:ring-1 hover:ring-sky-400/70',
                      (isSelected || isEditing) && 'ring-2 ring-sky-500',
                      isEditing && 'z-40 shadow-md',
                      changed && 'ring-emerald-400',
                      !pristine && overlay.kind === 'erase' && 'bg-white',
                      !pristine && overlay.kind === 'rect' && 'border border-sky-700/40',
                      !pristine && overlay.kind === 'highlight' && 'mix-blend-multiply'
                    )}
                    style={{
                      left: `${boxX}%`,
                      top: `${boxY}%`,
                      width: `${boxW}%`,
                      height: `${boxH}%`,
                      backgroundColor: !showPaintedContent
                        ? 'transparent'
                        : overlay.kind === 'rect' ||
                            overlay.kind === 'highlight' ||
                            overlay.kind === 'erase'
                          ? overlay.fill || overlay.stroke || '#0f172a'
                          : undefined,
                      opacity: !showPaintedContent
                        ? 1
                        : overlay.kind === 'highlight'
                          ? overlay.opacity ?? 0.35
                          : overlay.opacity ?? 1
                    }}
                  >
                    {overlay.kind === 'line' && showPaintedContent ? (
                      <div
                        aria-hidden
                        className="pointer-events-none absolute rounded-[1px]"
                        style={{
                          left: lineHorizontal ? 0 : `calc(50% - ${((lineThick / boxW) * 100) / 2}%)`,
                          top: lineHorizontal ? `calc(50% - ${((lineThick / boxH) * 100) / 2}%)` : 0,
                          width: lineHorizontal ? '100%' : `${(lineThick / boxW) * 100}%`,
                          height: lineHorizontal ? `${(lineThick / boxH) * 100}%` : '100%',
                          backgroundColor: overlay.fill || overlay.stroke || '#0f172a'
                        }}
                      />
                    ) : null}
                    {overlay.kind === 'line' && !showPaintedContent && isSelected ? (
                      <div
                        aria-hidden
                        className="pointer-events-none absolute rounded-[1px] bg-sky-500/35"
                        style={{
                          left: lineHorizontal ? 0 : `calc(50% - ${((lineThick / boxW) * 100) / 2}%)`,
                          top: lineHorizontal ? `calc(50% - ${((lineThick / boxH) * 100) / 2}%)` : 0,
                          width: lineHorizontal ? '100%' : `${(lineThick / boxW) * 100}%`,
                          height: lineHorizontal ? `${(lineThick / boxH) * 100}%` : '100%'
                        }}
                      />
                    ) : null}

                    {overlay.kind === 'text' && showPaintedContent ? (
                      isEditing ? (
                        <textarea
                          ref={(node) => {
                            editRef.current = node;
                          }}
                          value={overlay.text || ''}
                          onChange={(e) => updateTextContent(overlay.id, e.target.value)}
                          onBlur={() => setEditingId(null)}
                          onKeyDown={(e) => {
                            if (e.key === 'Escape') {
                              e.preventDefault();
                              setEditingId(null);
                              boardRef.current?.focus({ preventScroll: true });
                            }
                          }}
                          onPointerDown={(e) => e.stopPropagation()}
                          rows={1}
                          wrap="off"
                          spellCheck={false}
                          className="block h-full w-full resize-none overflow-hidden border-0 bg-transparent px-0.5 py-0 outline-none"
                          style={{
                            color: overlay.color || '#0f172a',
                            fontSize: `${typePx}px`,
                            fontFamily: cssFontFamily(overlay),
                            fontStyle: overlay.italic ? 'italic' : 'normal',
                            fontWeight: overlay.bold ? 700 : 400,
                            fontSynthesis: 'none',
                            letterSpacing: 'normal',
                            textAlign: overlay.align || 'left',
                            lineHeight: `${Math.ceil(typePx * 1.15)}px`,
                            caretColor: overlay.color || '#0f172a',
                            ...position,
                            backgroundColor: overlay.coverBackground || overlay.fromPdf
                              ? overlay.coverFill || '#ffffff'
                              : 'transparent'
                          }}
                          aria-label="Editar texto"
                        />
                      ) : (
                        <div
                          className="block h-full w-full overflow-hidden whitespace-pre px-0.5 py-0"
                          style={{
                            color: overlay.color || '#0f172a',
                            fontSize: `${typePx}px`,
                            fontFamily: cssFontFamily(overlay),
                            fontStyle: overlay.italic ? 'italic' : 'normal',
                            fontWeight: overlay.bold ? 700 : 400,
                            fontSynthesis: 'none',
                            letterSpacing: 'normal',
                            textAlign: overlay.align || 'left',
                            lineHeight: `${Math.ceil(typePx * 1.1)}px`,
                            ...position,
                            backgroundColor: overlay.coverBackground || overlay.fromPdf
                              ? overlay.coverFill || '#ffffff'
                              : 'transparent'
                          }}
                        >
                          {overlay.text}
                        </div>
                      )
                    ) : null}

                    {overlay.kind === 'image' && showPaintedContent && overlay.imageDataUrl ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img
                        src={overlay.imageDataUrl}
                        alt=""
                        className="pointer-events-none h-full w-full object-fill"
                        draggable={false}
                      />
                    ) : null}

                    {isSelected && !isEditing ? (
                      <button
                        type="button"
                        aria-label="Redimensionar"
                        onPointerDown={(e) => startResize(e, overlay)}
                        className={cn(
                          'absolute h-4 w-4 cursor-se-resize rounded-sm border border-white bg-sky-600',
                          overlay.kind === 'text'
                            ? 'left-full top-full ml-1 mt-1'
                            : '-bottom-1.5 -right-1.5'
                        )}
                      />
                    ) : null}
                    {isSelected && overlay.kind === 'text' && tool === 'select' ? (
                      <button
                        type="button"
                        aria-label="Mover texto"
                        title="Arraste ou use as setas para mover"
                        onPointerDown={(e) => startMove(e, overlay, true)}
                        onClick={(e) => e.stopPropagation()}
                        className="absolute right-0 top-0 z-10 grid h-6 w-6 cursor-move place-items-center rounded-bl bg-sky-600 text-white"
                      >
                        <Move className="h-4 w-4" aria-hidden />
                      </button>
                    ) : null}
                  </div>
                );
              })}
            </div>
            </div>
            <p className="mx-auto mt-3 max-w-xl text-center text-xs leading-5 text-slate-600">
              {tool === 'raster-text'
                ? 'Arraste um retângulo justo ao redor de uma linha. Digite o texto e ajuste a fonte, se necessário.'
                : textCount > 0 || graphicCount > 0
                ? `${textCount} texto(s)${graphicCount ? ` · ${graphicCount} imagem/linha` : ''}. Clique para editar; setas (ou Alt+setas) movem a caixa.`
                : 'Clique em um texto para editar. Setas movem a seleção. Use as ferramentas para adicionar objetos.'}
            </p>
          </div>

          <aside className="min-h-0 space-y-3 overflow-y-auto border-t border-slate-200 bg-white p-4 lg:border-l lg:border-t-0">
            <div className="flex items-center gap-2">
              <Maximize2 className="h-4 w-4 text-sky-700" aria-hidden />
              <h3 className="text-sm font-bold text-slate-900">Tamanho da página</h3>
            </div>

            <FormField label="Formato" htmlFor="page-preset">
              <Select
                id="page-preset"
                value={draft.pageSize.preset}
                onChange={(e) => setPagePreset(e.target.value as PageSizePreset)}
              >
                {presetOptions.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </Select>
            </FormField>

            {draft.pageSize.preset === 'custom' ? (
              <div className="grid grid-cols-2 gap-2">
                <FormField label="Largura (pt)" htmlFor="page-w">
                  <Input
                    id="page-w"
                    type="number"
                    min={72}
                    value={Math.round(draft.pageSize.width)}
                    onChange={(e) =>
                      setDraft((prev) => ({
                        ...prev,
                        pageSize: {
                          ...prev.pageSize,
                          width: Math.max(72, Number(e.target.value) || 72)
                        }
                      }))
                    }
                  />
                </FormField>
                <FormField label="Altura (pt)" htmlFor="page-h">
                  <Input
                    id="page-h"
                    type="number"
                    min={72}
                    value={Math.round(draft.pageSize.height)}
                    onChange={(e) =>
                      setDraft((prev) => ({
                        ...prev,
                        pageSize: {
                          ...prev.pageSize,
                          height: Math.max(72, Number(e.target.value) || 72)
                        }
                      }))
                    }
                  />
                </FormField>
              </div>
            ) : null}

            <FormField label="Encaixe do conteúdo" htmlFor="page-fit">
              <Select
                id="page-fit"
                value={draft.pageSize.fit}
                onChange={(e) =>
                  setDraft((prev) => ({
                    ...prev,
                    pageSize: { ...prev.pageSize, fit: e.target.value as PageFitMode }
                  }))
                }
              >
                <option value="contain">Conter (sem cortar)</option>
                <option value="cover">Cobrir (pode cortar)</option>
                <option value="stretch">Esticar</option>
                <option value="none">Tamanho original</option>
              </Select>
            </FormField>

            <p className="rounded-xl bg-slate-50 px-3 py-2 text-xs leading-5 text-slate-600">
              Página final: {Math.round(size.width)} × {Math.round(size.height)} pt
            </p>

            <div className="border-t border-slate-200 pt-3">
              <h3 className="mb-2 text-sm font-bold text-slate-900">
                {selected?.kind === 'image'
                  ? 'Imagem selecionada'
                  : selected?.kind === 'line'
                    ? 'Linha selecionada'
                    : selected && selected.kind !== 'text'
                      ? 'Forma selecionada'
                      : 'Texto selecionado'}
              </h3>
              {!selected ? (
                <p className="text-xs leading-5 text-slate-500">
                  Clique em texto, imagem ou linha. Ctrl+Z desfaz · Ctrl+Y refaz. Setas movem;
              Delete remove.
              {imageSlot
                ? ' Espaço de imagem guardado. Use “Imagem” na barra para inserir outra no mesmo tamanho.'
                : ''}
                </p>
              ) : selected.kind !== 'text' ? (
                <div className="space-y-2">
                  <p className="rounded-xl bg-slate-50 px-3 py-2 text-xs leading-5 text-slate-600">
                    {selected.kind === 'image'
                      ? 'Troque a imagem mantendo o tamanho, ou remova e insira outra (encaixa no espaço anterior). Delete também remove.'
                      : selected.fromPdf
                        ? 'Objeto do PDF. Arraste para mover. A posição original fica coberta no export.'
                        : 'Arraste na página para mover ou use o canto azul para redimensionar.'}
                  </p>
                  {selected.kind === 'image' && selected.imageDataUrl ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img
                      src={selected.imageDataUrl}
                      alt=""
                      className="mx-auto max-h-24 rounded-lg border border-slate-200 object-contain"
                    />
                  ) : null}
                  {(selected.kind === 'line' || selected.kind === 'rect') && (
                    <FormField label="Cor" htmlFor="ov-shape-color">
                      <Input
                        id="ov-shape-color"
                        type="color"
                        value={selected.fill || selected.stroke || '#0f172a'}
                        onChange={(e) =>
                          updateOverlayTracked(selected.id, {
                            fill: e.target.value,
                            stroke: e.target.value
                          })
                        }
                        className="h-11 w-full cursor-pointer p-1"
                      />
                    </FormField>
                  )}
                  {selected.kind === 'line' ? (
                    <FormField label="Espessura" htmlFor="ov-line-thick">
                      <div className="space-y-1.5">
                        <input
                          id="ov-line-thick"
                          type="range"
                          min={LINE_THICKNESS_MIN}
                          max={LINE_THICKNESS_MAX}
                          step={0.02}
                          value={Math.min(
                            LINE_THICKNESS_MAX,
                            Math.max(
                              LINE_THICKNESS_MIN,
                              selected.strokeWidth ?? Math.min(selected.w, selected.h)
                            )
                          )}
                          onPointerDown={() => pushHistory()}
                          onChange={(e) => {
                            const thick = Number(e.target.value);
                            const horizontal = selected.w >= selected.h;
                            if (horizontal) {
                              updateOverlay(selected.id, {
                                strokeWidth: thick,
                                h: thick,
                                y: selected.y + selected.h / 2 - thick / 2
                              });
                            } else {
                              updateOverlay(selected.id, {
                                strokeWidth: thick,
                                w: thick,
                                x: selected.x + selected.w / 2 - thick / 2
                              });
                            }
                          }}
                          className="h-2 w-full cursor-pointer accent-sky-600"
                        />
                        <p className="text-[11px] text-slate-500">
                          {(
                            selected.strokeWidth ?? Math.min(selected.w, selected.h)
                          ).toFixed(2)}
                          % da página · use o canto azul para alongar
                        </p>
                      </div>
                    </FormField>
                  ) : null}
                  {selected.kind === 'image' ? (
                    <Button
                      variant="outline"
                      size="sm"
                      className="w-full"
                      icon={ImagePlus}
                      onClick={startReplaceImage}
                    >
                      Trocar imagem (mesmo tamanho)
                    </Button>
                  ) : null}
                  <Button
                    variant="danger"
                    size="sm"
                    className="w-full"
                    icon={Trash2}
                    onClick={() => removeOverlay(selected.id)}
                  >
                    {selected.kind === 'image' ? 'Remover imagem' : 'Remover objeto'}
                  </Button>
                </div>
              ) : (
                <div className="space-y-2">
                  <div className="rounded-xl border border-sky-100 bg-sky-50/80 px-3 py-2 text-xs leading-5 text-slate-700">
                    <div className="flex items-center justify-between gap-2">
                      <div className="min-w-0">
                        <p className="font-bold text-sky-900">{selected.pdfFontName && !selected.useCatalogFont ? 'Fonte detectada' : 'Fonte de edição'}</p>
                        <p className="break-words font-semibold text-slate-900">{normalizePdfFontName(targetFamily(selected))}</p>
                      </div>
                      <label className="relative shrink-0 cursor-pointer rounded-lg border border-sky-300 bg-white px-2 py-1 font-semibold text-sky-800 focus-within:ring-2">
                        {importing ? 'Lendo…' : imported ? 'Substituir' : 'Importar fonte'}
                        <input type="file" accept=".ttf,.otf" className="sr-only" disabled={importing}
                          aria-label="Importar fonte"
                          onChange={event => {
                            const file = event.target.files?.[0];
                            event.target.value = '';
                            if (file) void importFont(file, selected);
                          }}
                        />
                      </label>
                    </div>
                    {imported ? (
                      <div className="mt-1 flex items-center justify-between gap-2">
                        <span className="break-all text-emerald-800" role="status">Em uso: {imported.label}</span>
                        <button type="button" className="underline" onClick={() => {
                          const next = new Map(imports);
                          next.delete(selectedKey);
                          setImports(next);
                          setImportError('');
                        }}>Remover fonte</button>
                      </div>
                    ) : (
                      <p>Prévia sem importação: {selected.fontId === 'helvetica-world' ? 'Arial' : getFontOptionById(selected.fontId || 'inter').family}</p>
                    )}
                    <p className="mt-1 text-[11px] leading-4">TTF ou OTF com licença de uso. A fonte fica só neste PDF até baixar ou recomeçar. Os caracteres usados são incorporados ao PDF.</p>
                    {importError && <p role="alert" className="mt-1 text-red-700">{importError}</p>}
                  </div>

                  <FormField
                    label="Fonte do bloco"
                    htmlFor="ov-font"
                    hint={imported ? 'A fonte importada vale para os trechos desta família e estilo no PDF.' : selected.fromPdf
                      ? 'Usamos o nome da fonte registrado no PDF para escolher uma equivalente.'
                      : selected.coverX != null
                        ? 'Em imagens, a fonte é estimada pelo formato das letras e dos números.'
                        : undefined}
                  >
                    <Select
                      id="ov-font"
                      value={imported ? 'imported' : selected.fontId || 'inter'}
                      onChange={(e) => applyFontToSelected(e.target.value)}
                    >
                      {imported && <option value="imported">{imported.label}</option>}
                      {selected.useCatalogFont && selected.pdfFontName && (
                        <option value="detected">Voltar à fonte detectada</option>
                      )}
                      {EDITOR_FONTS.map((f) => (
                        <option key={f.id} value={f.id}>
                          {f.family}
                        </option>
                      ))}
                    </Select>
                  </FormField>

                  <FormField label="Conteúdo" htmlFor="ov-text">
                    <Textarea
                      id="ov-text"
                      rows={4}
                      value={selected.text || ''}
                      onChange={(e) => updateTextContent(selected.id, e.target.value)}
                    />
                  </FormField>
                  {selected.originalText != null && selected.text !== selected.originalText ? (
                    <p className="text-[0.7rem] font-medium text-emerald-700">
                      Original: “{selected.originalText}”
                    </p>
                  ) : null}
                  <FormField label="Tamanho da fonte" htmlFor="ov-size">
                    <Input
                      id="ov-size"
                      type="number"
                      min={0}
                      step="any"
                      value={fontSizeInput?.id === selected.id
                        ? fontSizeInput.value
                        : Number((selected.fontSize || 14).toFixed(2))}
                      onChange={(e) => updateFontSize(selected, e.target.value)}
                      onBlur={() => setFontSizeInput(null)}
                    />
                  </FormField>
                  <FormField
                    label="Cor deste texto"
                    htmlFor="ov-color"
                    hint="Altera só o bloco selecionado."
                  >
                    <div className="flex items-center gap-2">
                      <Input
                        id="ov-color"
                        type="color"
                        value={selected.color || '#0f172a'}
                        onChange={(e) => updateOverlay(selected.id, { color: e.target.value })}
                        className="h-11 w-14 cursor-pointer p-1"
                      />
                      <Input
                        value={selected.color || '#0f172a'}
                        onChange={(e) => updateOverlay(selected.id, { color: e.target.value })}
                        placeholder="#0f172a"
                      />
                    </div>
                  </FormField>
                  {(selected.scanBlur != null || imported) && (
                    <FormField label={`Suavização da digitalização (${(selected.scanBlur ?? 0).toFixed(1)} pt)`} htmlFor="ov-softness">
                      <input id="ov-softness" type="range" min="0" max="1.5" step="0.1"
                        className="w-full" value={selected.scanBlur ?? 0}
                        onChange={e => updateOverlay(selected.id, { scanBlur: Number(e.target.value) })} />
                      <p className="text-xs text-slate-600">Use zero para manter o texto vetorial.</p>
                    </FormField>
                  )}
                  {selected.coverX != null ? (
                    <FormField label="Cor do fundo" htmlFor="ov-background">
                      <div className="flex items-center gap-2">
                        <Input
                          id="ov-background"
                          type="color"
                          value={selected.coverFill || '#ffffff'}
                          onChange={(e) => updateOverlay(selected.id, { coverFill: e.target.value })}
                          className="h-11 w-14 cursor-pointer p-1"
                        />
                        <span className="text-sm tabular-nums">{selected.coverFill || '#ffffff'}</span>
                      </div>
                    </FormField>
                  ) : null}
                  <label className="flex items-center gap-2 text-sm font-medium text-slate-700">
                    <input
                      type="checkbox"
                      checked={Boolean(selected.bold)}
                      onChange={(e) => {
                        const bold = e.target.checked;
                        updateOverlay(selected.id, {
                          bold,
                          w: fitOverlayWidthToText({ ...selected, bold }, selected.text || '')
                        });
                      }}
                      className="h-4 w-4 rounded border-slate-300 text-sky-600"
                    />
                    Negrito
                  </label>
                  <label className="flex items-center gap-2 text-sm font-medium text-slate-700">
                    <input
                      type="checkbox"
                      checked={Boolean(selected.italic)}
                      onChange={(e) => {
                        const italic = e.target.checked;
                        updateOverlay(selected.id, {
                          italic,
                          w: fitOverlayWidthToText({ ...selected, italic }, selected.text || '')
                        });
                      }}
                      className="h-4 w-4 rounded border-slate-300 text-sky-600"
                    />
                    Itálico
                  </label>
                  <Button
                    variant="danger"
                    size="sm"
                    className="w-full"
                    icon={Trash2}
                    onClick={() => removeOverlay(selected.id)}
                  >
                    Remover este texto
                  </Button>
                </div>
              )}
            </div>
          </aside>
        </div>
      </div>

      <input
        ref={imageInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp"
        className="hidden"
        onChange={(e) => void onImagePicked(e.target.files?.[0] || null)}
      />
    </div>
  );

  if (!mounted) return null;
  return createPortal(ui, document.body);
}

function readFileAsDataUrl(file: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}
