/**
 * Catálogo de fontes + resolução inteligente a partir do nome embutido no PDF.
 * Preview via Google Fonts / CSS; export tenta embutir TTF (fontsource) com fallback StandardFonts.
 */

export interface EditorFontOption {
  id: string;
  /** Nome CSS / exibição */
  family: string;
  /** IDs no Fontsource CDN (sem @) */
  fontsourceId: string;
  /** Aliases para matching do nome do PDF */
  aliases: string[];
  /** Fallback pdf-lib StandardFonts */
  standard: 'Helvetica' | 'TimesRoman' | 'Courier';
  googleQuery?: string;
}

/** Fontes disponíveis no seletor (ordem de preferência na UI). */
export const EDITOR_FONTS: EditorFontOption[] = [
  {
    id: 'inter',
    family: 'Inter',
    fontsourceId: 'inter',
    aliases: ['inter', 'segoeui'],
    standard: 'Helvetica',
    googleQuery: 'Inter:wght@400;600;700'
  },
  {
    id: 'arial',
    family: 'Arial',
    fontsourceId: 'arimo',
    aliases: ['arial', 'arialmt', 'helvetica', 'helveticaneue', 'sans', 'sansserif'],
    standard: 'Helvetica'
  },
  {
    id: 'helvetica-world',
    family: 'Helvetica World',
    fontsourceId: 'arimo',
    aliases: ['helveticaworld', 'helveticaworldlt'],
    standard: 'Helvetica'
  },
  {
    id: 'times-new-roman',
    family: 'Times New Roman',
    fontsourceId: 'tinos',
    aliases: ['times', 'timesnewroman', 'timesroman', 'serif'],
    standard: 'TimesRoman'
  },
  {
    id: 'courier-new',
    family: 'Courier New',
    fontsourceId: 'cousine',
    aliases: ['courier', 'couriernew', 'mono', 'monospace'],
    standard: 'Courier'
  },
  {
    id: 'roboto',
    family: 'Roboto',
    fontsourceId: 'roboto',
    aliases: ['roboto', 'droid', 'noto'],
    standard: 'Helvetica',
    googleQuery: 'Roboto:wght@400;700'
  },
  {
    id: 'open-sans',
    family: 'Open Sans',
    fontsourceId: 'open-sans',
    aliases: ['opensans'],
    standard: 'Helvetica',
    googleQuery: 'Open+Sans:wght@400;700'
  },
  {
    id: 'lato',
    family: 'Lato',
    fontsourceId: 'lato',
    aliases: ['lato'],
    standard: 'Helvetica',
    googleQuery: 'Lato:wght@400;700'
  },
  {
    id: 'montserrat',
    family: 'Montserrat',
    fontsourceId: 'montserrat',
    aliases: ['montserrat'],
    standard: 'Helvetica',
    googleQuery: 'Montserrat:wght@400;700'
  },
  {
    id: 'nunito',
    family: 'Nunito',
    fontsourceId: 'nunito',
    aliases: ['nunito', 'nunito sans'],
    standard: 'Helvetica',
    googleQuery: 'Nunito:wght@400;700'
  },
  {
    id: 'source-sans-3',
    family: 'Source Sans 3',
    fontsourceId: 'source-sans-3',
    aliases: ['sourcesans3', 'source sans 3', 'sourcesanspro', 'source sans pro', 'adobe clean'],
    standard: 'Helvetica',
    googleQuery: 'Source+Sans+3:wght@400;700'
  },
  {
    id: 'pt-sans',
    family: 'PT Sans',
    fontsourceId: 'pt-sans',
    aliases: ['ptsans', 'pt sans'],
    standard: 'Helvetica',
    googleQuery: 'PT+Sans:wght@400;700'
  },
  {
    id: 'libre-baskerville',
    family: 'Libre Baskerville',
    fontsourceId: 'libre-baskerville',
    aliases: ['baskerville', 'librebaskerville', 'georgia', 'garamond'],
    standard: 'TimesRoman',
    googleQuery: 'Libre+Baskerville:wght@400;700'
  },
  {
    id: 'merriweather',
    family: 'Merriweather',
    fontsourceId: 'merriweather',
    aliases: ['merriweather'],
    standard: 'TimesRoman',
    googleQuery: 'Merriweather:wght@400;700'
  },
  {
    id: 'playfair-display',
    family: 'Playfair Display',
    fontsourceId: 'playfair-display',
    aliases: ['playfair', 'playfairdisplay'],
    standard: 'TimesRoman',
    googleQuery: 'Playfair+Display:wght@400;700'
  },
  {
    id: 'roboto-mono',
    family: 'Roboto Mono',
    fontsourceId: 'roboto-mono',
    aliases: ['robotomono', 'consolas', 'monaco', 'menlo', 'sourcecodepro'],
    standard: 'Courier',
    googleQuery: 'Roboto+Mono:wght@400;700'
  },
  {
    id: 'jetbrains-mono',
    family: 'JetBrains Mono',
    fontsourceId: 'jetbrains-mono',
    aliases: ['jetbrainsmono', 'jetbrains'],
    standard: 'Courier',
    googleQuery: 'JetBrains+Mono:wght@400;700'
  },
  {
    id: 'dm-sans',
    family: 'DM Sans',
    fontsourceId: 'dm-sans',
    aliases: ['dmsans', 'dm sans'],
    standard: 'Helvetica',
    googleQuery: 'DM+Sans:wght@400;700'
  },
  {
    id: 'sora',
    family: 'Sora',
    fontsourceId: 'sora',
    aliases: ['sora'],
    standard: 'Helvetica',
    googleQuery: 'Sora:wght@400;700'
  }
];

const loadedCss = new Set<string>();
const ttfCache = new Map<string, ArrayBuffer>();

export interface ImportedFont {
  bytes: ArrayBuffer;
  face: FontFace;
  label: string;
}

type FontTarget = Pick<import('./types').PageOverlay, 'pdfFontName' | 'fontId' | 'bold' | 'italic' | 'useCatalogFont'>;

export function targetFamily(target: FontTarget) {
  return target.pdfFontName && !target.useCatalogFont
    ? target.pdfFontName
    : getFontOptionById(target.fontId || 'inter').family;
}

function familyKey(name: string) {
  return slug(pdfFontFamilyBase(name.replace(/-\d+$/, ''))).replace(/(?:psmt|mt|ps)$/, '');
}

export function importKey(target: FontTarget) {
  return [familyKey(targetFamily(target)), Number(!!target.bold), Number(!!target.italic)].join(':');
}

export async function readImportedFont(file: File, target: FontTarget): Promise<ImportedFont> {
  if (!/\.(ttf|otf)$/i.test(file.name) || file.size > 32 * 1024 * 1024) {
    throw new Error('Escolha um arquivo TTF ou OTF de até 32 MB.');
  }
  const { default: fontkit } = await import('@pdf-lib/fontkit');
  const bytes = await file.arrayBuffer();
  const font = fontkit.create(new Uint8Array(bytes));
  const names = [font.familyName, font.postscriptName].filter((n): n is string => !!n);
  const expected = familyKey(targetFamily(target));
  if (!expected || !names.some(name => familyKey(name) === expected)) {
    throw new Error('Família diferente da selecionada. Confira o nome da fonte.');
  }
  const os = font['OS/2'] as { usWeightClass?: number; fsType?: { noEmbedding?: boolean; noSubsetting?: boolean; bitmapOnly?: boolean } };
  if (os?.fsType?.noEmbedding || os?.fsType?.noSubsetting || os?.fsType?.bitmapOnly) {
    throw new Error('A fonte restringe a incorporação de caracteres no PDF.');
  }
  const style = [font.subfamilyName, font.postscriptName].join(' ');
  const bold = (os?.usWeightClass ?? 0) >= 600 || isBoldPdfFont(style);
  const italic = !!font.head?.macStyle?.italic || /italic|oblique/i.test(style);
  if (bold !== !!target.bold || italic !== !!target.italic) {
    throw new Error('Estilo diferente. Selecione a variante correspondente ao negrito e itálico do texto.');
  }
  const face = await new FontFace('PDFLocal-' + crypto.randomUUID(), bytes, {
    weight: bold ? '700' : '400',
    style: italic ? 'italic' : 'normal'
  }).load();
  return { bytes, face, label: font.postscriptName || names[0] };
}

/** Remove subset prefix (ABCDEF+) e normaliza o nome da fonte do PDF. */
export function normalizePdfFontName(raw?: string | null): string {
  if (!raw) return '';
  let name = raw.trim();
  const plus = name.indexOf('+');
  if (plus > 0 && plus < 8) name = name.slice(plus + 1);
  name = name
    .replace(/[,_]/g, ' ')
    .replace(/(Bold|Italic|Oblique|Regular|Medium|Light|Black|SemiBold|ExtraBold)/gi, ' $1 ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/\s+/g, ' ')
    .trim();
  return name;
}

function slug(s: string) {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '');
}

function scoreMatch(query: string, option: EditorFontOption): number {
  const q = slug(query);
  if (!q) return 0;
  if (option.id === 'helvetica-world') return q.includes('helveticaworld') ? 100 : 0;
  const familySlug = slug(option.family);
  if (q === familySlug) return 100;
  if (familySlug.includes(q) || q.includes(familySlug)) return 80;
  const aliases = option.aliases.map(slug);
  if (aliases.includes(q)) return 95;
  if (aliases.some((alias) => alias.length >= 5 && q.includes(alias))) return 70;
  // tokens
  const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
  let hit = 0;
  for (const t of tokens) {
    if (option.aliases.some((a) => slug(a).includes(slug(t))) || familySlug.includes(slug(t))) {
      hit += 15;
    }
  }
  return hit;
}

/** Extrai o nome “de família” sem sufixos de peso/estilo (melhor matching). */
export function pdfFontFamilyBase(pdfFontName?: string | null): string {
  const cleaned = normalizePdfFontName(pdfFontName);
  if (!cleaned) return '';
  return cleaned
    .replace(
      /\b(Bold|Italic|Oblique|Regular|Medium|Light|Thin|Black|Heavy|SemiBold|ExtraBold|DemiBold|BoldMT|Roman|MT|PS)\b/gi,
      ' '
    )
    .replace(/\s+/g, ' ')
    .trim();
}

export function resolveFontFromPdfName(pdfFontName?: string | null): {
  option: EditorFontOption;
  displayName: string;
  matched: boolean;
  confidence: number;
} {
  const cleaned = normalizePdfFontName(pdfFontName);
  const familyBase = pdfFontFamilyBase(pdfFontName) || cleaned;
  const displayName = cleaned || 'Helvetica / Arial';
  let best = EDITOR_FONTS[0];
  let bestScore = 0;
  for (const opt of EDITOR_FONTS) {
    const s = Math.max(scoreMatch(cleaned || 'helvetica', opt), scoreMatch(familyBase || 'helvetica', opt));
    if (s > bestScore) {
      bestScore = s;
      best = opt;
    }
  }
  return {
    option: best,
    displayName,
    matched: bestScore >= 70,
    confidence: bestScore
  };
}

export function getFontOptionById(id: string): EditorFontOption {
  return EDITOR_FONTS.find((f) => f.id === id) || EDITOR_FONTS[0];
}

/** Carrega a folha CSS da fonte no documento (para preview). */
export function ensureFontCssLoaded(option: EditorFontOption) {
  if (typeof document === 'undefined' || !option.googleQuery) return;
  if (loadedCss.has(option.id)) return;
  loadedCss.add(option.id);
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = `https://fonts.googleapis.com/css2?family=${option.googleQuery}&display=swap`;
  document.head.appendChild(link);
}

/** Busca a fonte via Fontsource CDN para embutir no PDF com fontkit. */
export async function fetchFontTtf(
  option: EditorFontOption,
  weight: 400 | 700 = 400,
  italic = false
): Promise<ArrayBuffer | null> {
  const variant = italic ? 'italic' : 'normal';
  const cacheKey = `${variant}-${option.fontsourceId}-${weight}`;
  const cached = ttfCache.get(cacheKey);
  if (cached) return cached;

  const urls = [
    `https://cdn.jsdelivr.net/npm/@fontsource/${option.fontsourceId}@5/files/${option.fontsourceId}-latin-${weight}-${variant}.woff`,
    `https://unpkg.com/@fontsource/${option.fontsourceId}@5/files/${option.fontsourceId}-latin-${weight}-${variant}.woff`
  ];

  for (const url of urls) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
      if (!res.ok) continue;
      const buf = await res.arrayBuffer();
      if (buf.byteLength > 1000) {
        ttfCache.set(cacheKey, buf);
        return buf;
      }
    } catch {
      // tenta próxima URL
    }
  }
  return null;
}

export function isBoldPdfFont(pdfFontName?: string | null) {
  const n = (pdfFontName || '').toLowerCase().replace(/[_-]+/g, ' ');
  if (!n) return false;
  // Light/Thin sem marcador de peso alto → regular.
  if (/(?:^| )(light|thin|ultralight|extralight|book)(?: |$)/.test(n) && !/(bold|black|heavy|demi)/.test(n)) {
    return false;
  }
  return (
    /bold|black|heavy|semibold|semi bold|demibold|demi bold|extrabold|extra bold|ultrabold|fett|boldmt|psbold|strong/.test(
      n
    ) ||
    /(?:^|[^a-z])(bd|blk|hv|bi|bdit)(?:[^a-z]|$)/.test(n) ||
    /(?:^|[^0-9])(6\d{2}|7\d{2}|8\d{2}|9\d{2})(?:[^0-9]|$)/.test(n) ||
    /(?:^|[^a-z])w[789](?:[^a-z]|$)/.test(n)
  );
}
