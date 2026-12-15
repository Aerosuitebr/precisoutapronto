import { expect, test } from '@playwright/test';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { readFile } from 'node:fs/promises';
import fontkit from '@pdf-lib/fontkit';
import { isBoldPdfFont, resolveFontFromPdfName } from '../src/lib/editor-pdf/fonts';

test('Helvetica World preserves the family and weight without matching plain Helvetica', () => {
  for (const [name, bold] of [['ABCDEF+HelveticaWorld-Regular', false], ['Helvetica World Bold', true]] as const) {
    expect(resolveFontFromPdfName(name).option.id).toBe('helvetica-world');
    expect(isBoldPdfFont(name)).toBe(bold);
  }
  expect(resolveFontFromPdfName('Helvetica-Bold').option.id).toBe('arial');
});

const testFont = 'e2e/fixtures/DejaVuSans-test.ttf';
for (const { family, bold, path } of [
  { family: 'DejaVuSans', bold: false, path: testFont },
  { family: 'HelveticaWorld', bold: false, path: process.env.E2E_HELVETICA_WORLD },
  { family: 'HelveticaWorld', bold: true, path: process.env.E2E_HELVETICA_WORLD_BOLD }
]) {
  test(`temporary ${family} ${bold ? 'Bold' : 'Regular'} is embedded and discarded`, async ({ page, baseURL }) => {
    test.skip(!path || !baseURL || !['localhost', '127.0.0.1'].includes(new URL(baseURL!).hostname));
    const doc = await PDFDocument.create();
    doc.registerFontkit(fontkit);
    const font = await doc.embedFont(await readFile(path!), { subset: true });
    doc.addPage().drawText('Texto original', { x: 40, y: 700, size: 16, font });
    await page.goto('/ferramentas/editor-pdf');
    await page.locator('input[type=file]').first().setInputFiles({
      name: 'world.pdf', mimeType: 'application/pdf', buffer: Buffer.from(await doc.save())
    });
    await page.getByRole('button', { name: 'Editar conteúdo da página' }).click();
    await page.getByLabel('Texto original', { exact: true }).click();
    if (family === 'HelveticaWorld') await expect(page.getByRole('combobox', { name: 'Fonte do bloco' })).toHaveValue('helvetica-world');
    const upload = page.getByLabel('Importar fonte', { exact: true });
    if (family === 'HelveticaWorld') {
      await upload.setInputFiles(testFont);
      await expect(page.getByText(/Família diferente/)).toBeVisible();
      const other = bold ? process.env.E2E_HELVETICA_WORLD : process.env.E2E_HELVETICA_WORLD_BOLD;
      if (other) {
        await upload.setInputFiles(other);
        await expect(page.getByText(/Estilo diferente/)).toBeVisible();
      }
    }
    await upload.setInputFiles(path!);
    await expect(page.getByText(new RegExp('Em uso: ' + family))).toBeVisible();
    const weight = bold ? '700' : '400';
    const checkbox = page.getByRole('checkbox', { name: 'Negrito' });
    await expect(checkbox).toBeChecked({ checked: bold });
    const field = page.getByRole('textbox', { name: 'Editar texto', exact: true });
    await field.fill('Edição São João 123');
    const board = page.getByRole('application', { name: 'Área de edição da página' });
    const previewWidth = () => board.locator('img').first().evaluate((img: HTMLImageElement) => img.naturalWidth);
    const initialWidth = await previewWidth();
    await expect(page.getByRole('slider', { name: /Suavização da digitalização/ })).toHaveValue('0');
    await expect(field).toHaveCSS('font-family', /PDFLocal-/);
    await expect(field).toHaveCSS('font-weight', weight);
    expect(await page.evaluate(w => Array.from(document.fonts).some(face =>
      face.family.startsWith('PDFLocal-') && face.weight === w && face.status === 'loaded'
    ), weight)).toBe(true);
    if (bold) {
      await page.getByRole('button', { name: '800%', exact: true }).click();
      await expect.poll(previewWidth).toBeGreaterThan(initialWidth * 2);
      await page.getByRole('button', { name: '100%', exact: true }).click();
      await page.getByRole('slider', { name: /Suavização da digitalização/ }).fill('0.3');
    }
    await page.getByRole('button', { name: 'Salvar página' }).click();
    const pending = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Baixar PDF final' }).click();
    const bytes = await readFile((await (await pending).path())!);
    await page.getByRole('button', { name: 'Editar conteúdo da página' }).click();
    await page.getByLabel('Edição São João 123', { exact: true }).click();
    await expect(page.getByText(new RegExp('Em uso: ' + family))).toHaveCount(0);
    expect(await page.evaluate(() => Array.from(document.fonts).some(face => face.family.startsWith('PDFLocal-')))).toBe(false);
    await page.reload();
    await page.locator('input[type=file]').first().setInputFiles({
      name: 'edited.pdf', mimeType: 'application/pdf', buffer: bytes
    });
    await page.getByRole('button', { name: 'Editar conteúdo da página' }).click();
    await page.getByLabel('Edição São João 123', { exact: true }).click();
    if (family === 'HelveticaWorld') await expect(page.getByRole('combobox', { name: 'Fonte do bloco' })).toHaveValue('helvetica-world');
    await expect(checkbox).toBeChecked({ checked: bold });
    await expect(page.getByLabel('Texto original', { exact: true })).toHaveCount(0);
  });
}

test('selection follows PDF font and style changes', async ({ page }) => {
  const doc = await PDFDocument.create();
  const sheet = doc.addPage();
  const samples = [
    [StandardFonts.TimesRomanBoldItalic, 'times-new-roman', true, true],
    [StandardFonts.Helvetica, 'arial', false, false],
    [StandardFonts.CourierOblique, 'courier-new', false, true],
    [StandardFonts.HelveticaBold, 'arial', true, false]
  ] as const;
  for (const [i, [name]] of samples.entries()) {
    sheet.drawText(name, { x: 40, y: 760 - i * 50, size: 18, font: await doc.embedFont(name) });
  }
  await page.goto('/ferramentas/editor-pdf');
  await page.locator('input[type=file]').first().setInputFiles({
    name: 'styles.pdf', mimeType: 'application/pdf', buffer: Buffer.from(await doc.save())
  });
  await page.getByRole('button', { name: 'Editar conteúdo da página' }).click();
  for (const [name, family, bold, italic] of samples) {
    await page.getByLabel(name, { exact: true }).click();
    await expect(page.getByRole('combobox', { name: 'Fonte do bloco' })).toHaveValue(family);
    await expect(page.getByRole('checkbox', { name: 'Negrito' })).toBeChecked({ checked: bold });
    await expect(page.getByRole('checkbox', { name: 'Itálico' })).toBeChecked({ checked: italic });
  }
});

for (const sample of [
  { family: 'Arial', fontId: 'arial', bold: true, foreground: '#111111', background: '#ffffff', date: true },
  { family: 'Arial', fontId: 'arial', bold: false, foreground: '#ac2830', background: '#e2eee2' },
  { family: 'Times New Roman', fontId: 'times-new-roman', bold: true, foreground: '#727f98', background: '#394760' }
]) {
test(`replaces a scanned date and estimates the style of ${sample.family} ${sample.bold ? 'bold' : 'regular'}`, async ({ page }) => {
  const image = await page.evaluate(({ family, bold, foreground, background }) => {
    const canvas = document.createElement('canvas');
    canvas.width = 800;
    canvas.height = 600;
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = background;
    ctx.fillRect(0, 0, 800, 600);
    ctx.fillStyle = foreground;
    ctx.font = `${bold ? 'bold ' : ''}28px "${family}"`;
    ctx.fillText('17/10/2028', 180, 150);
    ctx.fillText('Data em', 55, 150);
    return canvas.toDataURL('image/png');
  }, sample);
  const doc = await PDFDocument.create();
  const sheet = doc.addPage([400, 300]);
  sheet.drawImage(await doc.embedPng(image), { x: 0, y: 0, width: 400, height: 300 });
  await page.route('https://cdn.jsdelivr.net/npm/@fontsource/**', (route) => route.abort());
  await page.route('https://unpkg.com/@fontsource/**', (route) => route.abort());
  await page.goto('/ferramentas/editor-pdf');
  const upload = page.locator('input[type=file]').first();
  await upload.setInputFiles({
    name: 'amostra.pdf', mimeType: 'application/pdf', buffer: Buffer.from(await doc.save())
  });
  await page.getByRole('button', { name: 'Editar conteúdo da página' }).click();
  const board = page.getByRole('application', { name: 'Área de edição da página' });
  await expect.poll(() => board.locator('img').evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(320);
  await expect(board.getByText('Lendo texto, imagens e linhas…')).toBeHidden();
  await expect(board.getByText('Carregando página…')).toBeHidden();
  await page.getByRole('button', { name: 'Texto sobre imagem' }).click();
  const bounds = (await board.boundingBox())!;
  await page.mouse.move(bounds.x + bounds.width * 0.22, bounds.y + bounds.height * 0.21);
  await page.mouse.down();
  await page.mouse.move(bounds.x + bounds.width * 0.42, bounds.y + bounds.height * 0.26, { steps: 5 });
  await page.mouse.up();
  const editor = page.getByRole('textbox', { name: 'Editar texto', exact: true });
  await expect(editor).toBeVisible();
  const fontSize = page.getByRole('spinbutton', { name: 'Tamanho da fonte' });
  const detectedSize = Number(await fontSize.inputValue());
  expect(detectedSize).toBeGreaterThan(12);
  expect(detectedSize).toBeLessThan(16);
  await expect(page.getByRole('combobox', { name: 'Fonte do bloco' })).toHaveValue(sample.fontId);
  expect(await page.getByRole('checkbox', { name: 'Negrito' }).isChecked()).toBe(sample.bold);
  const foreground = await editor.evaluate((element) =>
    (getComputedStyle(element).color.match(/\d+/g) || []).map(Number)
  );
  const colorChannels = (hex: string) => hex.slice(1).match(/../g)!.map((channel) => parseInt(channel, 16));
  const background = await page.getByLabel('Cor do fundo', { exact: true }).inputValue();
  for (const [actual, expected] of [
    [foreground, colorChannels(sample.foreground)],
    [colorChannels(background), colorChannels(sample.background)]
  ]) {
    expect(Math.max(...actual.map((channel, index) => Math.abs(channel - expected[index])))).toBeLessThanOrEqual(8);
  }
  if ('date' in sample) {
    await editor.fill('14/12/2026');
    await page.getByRole('slider', { name: /Suavização da digitalização/ }).fill('0.5');
    await page.getByRole('button', { name: 'Salvar página' }).click();
    const pending = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Baixar PDF final' }).click();
    const bytes = await readFile((await (await pending).path())!);
    await page.reload();
    await upload.setInputFiles({ name: 'date.pdf', mimeType: 'application/pdf', buffer: bytes });
    await page.getByRole('button', { name: 'Editar conteúdo da página' }).click();
    await expect(board.getByLabel('14/12/2026', { exact: true })).toBeVisible();
    const bottoms = await board.locator('img').first().evaluate((img: HTMLImageElement) => {
      const canvas = document.createElement('canvas');
      canvas.width = 800;
      canvas.height = 600;
      const ctx = canvas.getContext('2d')!;
      ctx.drawImage(img, 0, 0, 800, 600);
      return [50, 180].map(x => {
        const pixels = ctx.getImageData(x, 120, 110, 50).data;
        for (let i = pixels.length - 4; i >= 0; i -= 4) {
          if (pixels[i] < 128) return Math.floor(i / 440) + 120;
        }
        return -1;
      });
    });
    expect(bottoms[0]).toBeGreaterThan(145);
    expect(Math.abs(bottoms[1] - bottoms[0])).toBeLessThanOrEqual(2);
    return;
  }
  await editor.fill('REVISADO');
  await editor.press('Escape');
  await page.getByRole('button', { name: 'Desfazer' }).click();
  await expect(board.getByLabel('REVISADO', { exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Refazer' }).click();
  const replacement = board.getByLabel('REVISADO', { exact: true });
  await replacement.click();
  await fontSize.selectText();
  await fontSize.press('1');
  await expect(fontSize).toHaveValue('1');
  await fontSize.press('2');
  await expect(fontSize).toHaveValue('12');
  await fontSize.fill('14.5');
  await fontSize.press('Tab');
  await expect(fontSize).toHaveValue('14.5');
  const softness = page.getByRole('slider', { name: /Suavização da digitalização/ });
  await softness.fill(sample.bold ? '0.4' : '0');
  if (sample.bold) await expect(replacement.getByText('REVISADO')).toHaveCSS('filter', /blur/);

  const position = () => replacement.evaluate((element) => {
    const { left, top } = element.getBoundingClientRect();
    return { left, top };
  });
  const initial = await position();
  const normalWidth = (await board.boundingBox())!.width;
  await page.getByRole('button', { name: '800%', exact: true }).click();
  await expect.poll(async () => (await board.boundingBox())!.width).toBeCloseTo(normalWidth * 8, 0);
  await expect(replacement).toBeInViewport();
  await expect(page.getByRole('button', { name: 'Aumentar zoom' })).toBeDisabled();
  await page.getByRole('button', { name: '100%', exact: true }).click();
  const move = board.getByRole('button', { name: 'Mover texto' });
  await move.press('ArrowRight');
  await expect.poll(async () => (await position()).left - initial.left).toBeCloseTo(1);
  const handle = (await move.boundingBox())!;
  await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
  await page.mouse.down();
  await page.mouse.move(handle.x + handle.width / 2 + 18, handle.y + handle.height / 2 + 12, { steps: 5 });
  await page.mouse.up();
  await expect.poll(async () => (await position()).left - initial.left).toBeCloseTo(19, 0);
  await expect.poll(async () => (await position()).top - initial.top).toBeCloseTo(12, 0);
  await page.getByRole('button', { name: 'Salvar página' }).click();
  const downloadPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Baixar PDF final' }).click();
  const bytes = await readFile((await (await downloadPromise).path())!);
  await page.reload();
  await upload.setInputFiles({ name: 'revisado.pdf', mimeType: 'application/pdf', buffer: bytes });
  await page.getByRole('button', { name: 'Editar conteúdo da página' }).click();
  await expect(board.getByLabel('REVISADO', { exact: true })).toBeVisible();
});
}

for (const fontsAvailable of [true, false]) {
test(`long footer can be edited and downloaded (fonts available: ${fontsAvailable})`, async ({ page }) => {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const sheet = doc.addPage([595, 842]);
  const footer = 'Documento de teste: linha longa do rodapé que deve permanecer disponível para edição.';
  const size = 13;
  expect(font.widthOfTextAtSize(footer, size)).toBeGreaterThan(595 * 0.8);
  sheet.drawRectangle({ x: 20, y: 38, width: 555, height: 1, color: rgb(0.8, 0.8, 0.8) });
  sheet.drawText(footer, { x: 20, y: 36, size, font });
  sheet.drawText('Última linha de teste.', { x: 20, y: 18, size: 8, font });

  // A fonte é local para que o teste não dependa da disponibilidade do CDN.
  const fontPath = process.env.E2E_PDF_FONT_PATH || 'e2e/fixtures/DejaVuSans-test.ttf';
  const fontBytes = await readFile(fontPath);
  await page.route('https://cdn.jsdelivr.net/npm/@fontsource/**', route =>
    fontsAvailable
      ? route.fulfill({ body: fontBytes, contentType: 'font/ttf', headers: { 'access-control-allow-origin': '*' } })
      : route.abort()
  );
  await page.route('https://unpkg.com/@fontsource/**', route => route.abort());
  await page.goto('/ferramentas/editor-pdf');
  await page.locator('input[type=file]').first().setInputFiles({
    name: 'footer.pdf', mimeType: 'application/pdf', buffer: Buffer.from(await doc.save())
  });
  await page.getByRole('button', { name: 'Editar conteúdo da página' }).click();
  await page.getByLabel(footer, { exact: true }).click();
  const edited = fontsAvailable ? 'Rodapé editado com acentuação e símbolo Ω' : 'Rodapé editado: salário R$ 2.921,20';
  await page.getByRole('textbox', { name: 'Editar texto', exact: true }).fill(edited);
  await page.getByRole('button', { name: 'Salvar página' }).click();
  const downloadPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Baixar PDF final' }).click();
  const download = await downloadPromise;
  const bytes = await readFile((await download.path())!);
  const output = await PDFDocument.load(bytes);
  expect(output.getPageCount()).toBe(1);
  expect(output.getPage(0).getSize()).toEqual({ width: 595, height: 842 });

  await page.reload();
  await page.locator('input[type=file]').first().setInputFiles({
    name: 'edited.pdf', mimeType: 'application/pdf', buffer: bytes
  });
  await page.getByRole('button', { name: 'Editar conteúdo da página' }).click();
  await expect.poll(async () => {
    const labels = await page.locator('[data-overlay-kind="text"]').evaluateAll(nodes =>
      nodes.map(node => node.getAttribute('aria-label') || '').join(' ')
    );
    return labels;
  }).toContain(edited);
});
}

test('changing a digit preserves the blue rule inside its text box', async ({ page }) => {
  const doc = await PDFDocument.create();
  const sheet = doc.addPage([400, 300]);
  const blue = rgb(0, 0.4, 1);
  sheet.drawText('3', { x: 180, y: 150, size: 32, color: blue });
  sheet.drawLine({ start: { x: 70, y: 143 }, end: { x: 320, y: 143 }, thickness: 2, color: blue });
  await page.route('**/@fontsource/**', route => route.abort());
  await page.goto('/ferramentas/editor-pdf');
  const upload = page.locator('input[type=file]').first();
  const open = page.getByRole('button', { name: 'Editar conteúdo da página' });
  await upload.setInputFiles({ name: 'line.pdf', mimeType: 'application/pdf', buffer: Buffer.from(await doc.save()) });
  await open.click();
  const board = page.getByRole('application', { name: 'Área de edição da página' });
  await board.getByLabel('3', { exact: true }).click();
  const field = page.getByRole('textbox', { name: 'Editar texto', exact: true });
  await field.fill('7');
  await expect(field).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await field.press('Escape');
  await page.getByRole('button', { name: 'Salvar página' }).click();
  const pending = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Baixar PDF final' }).click();
  const buffer = await readFile((await (await pending).path())!);
  await page.reload();
  await upload.setInputFiles({ name: 'changed.pdf', mimeType: 'application/pdf', buffer });
  await open.click();
  await expect(board.getByLabel('7', { exact: true })).toBeVisible();
  const gaps = await board.locator('img').first().evaluate((img: HTMLImageElement) => {
    const canvas = document.createElement('canvas');
    canvas.width = 800;
    canvas.height = 600;
    const ctx = canvas.getContext('2d')!;
    ctx.drawImage(img, 0, 0, 800, 600);
    const row = ctx.getImageData(160, 314, 460, 1).data;
    let missing = 0;
    for (let i = 0; i < row.length; i += 4) if (row[i + 2] - row[i] < 120) missing++;
    return missing;
  });
  expect(gaps).toBe(0);
});

test('export removes the previous date on a page with a shifted crop box', async ({ page }) => {
  const doc = await PDFDocument.create();
  const sheet = doc.addPage([400, 320]);
  sheet.setCropBox(0, 20, 400, 300);
  sheet.drawText('06/05/2026.', { x: 30, y: 210, size: 14 });
  await page.route('**/@fontsource/**', route => route.abort());
  await page.goto('/ferramentas/editor-pdf');
  const input = page.locator('input[type=file]').first();
  await input.setInputFiles({ name: 'original.pdf', mimeType: 'application/pdf', buffer: Buffer.from(await doc.save()) });
  const open = page.getByRole('button', { name: 'Editar conteúdo da página' });
  await open.click();
  await page.getByLabel('06/05/2026.', { exact: true }).click();
  await page.getByRole('textbox', { name: 'Editar texto', exact: true }).fill('14/12/2026.');
  await page.getByRole('button', { name: 'Salvar página' }).click();
  const pending = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Baixar PDF final' }).click();
  const buffer = await readFile((await (await pending).path())!);
  await page.reload();
  await input.setInputFiles({ name: 'edited.pdf', mimeType: 'application/pdf', buffer });
  await open.click();
  await expect(page.getByLabel('14/12/2026.', { exact: true })).toHaveCount(1);
  await expect(page.getByLabel('06/05/2026.', { exact: true })).toHaveCount(0);
  const rows = await page.getByRole('application').locator('img').first().evaluate((img: HTMLImageElement) => {
    const canvas = document.createElement('canvas');
    canvas.width = 400;
    canvas.height = 300;
    const ctx = canvas.getContext('2d')!;
    ctx.drawImage(img, 0, 0, 400, 300);
    const ink = ctx.getImageData(20, 70, 140, 80).data;
    return Array.from({ length: 80 }, (_, i) => i).filter(i =>
      ink.subarray(i * 560, (i + 1) * 560).some(channel => channel < 120)
    ).map(i => i + 70);
  });
  expect(rows.length).toBeGreaterThan(5);
  expect(Math.min(...rows)).toBeGreaterThan(95);
  expect(Math.max(...rows)).toBeLessThan(114);
});

test('export keeps an edited line on its baseline even in a narrow box', async ({ page }) => {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const sheet = doc.addPage([595, 842]);
  const original = '01/01/2025 - Aberto';
  const edited = '01/01/2025 - 30/09/2026';
  sheet.drawText(original, { x: 24, y: 520, size: 14, font });
  sheet.drawText('Empregador de teste', { x: 24, y: 494, size: 10, font });
  await page.route('https://cdn.jsdelivr.net/npm/@fontsource/**', route => route.abort());
  await page.route('https://unpkg.com/@fontsource/**', route => route.abort());
  await page.goto('/ferramentas/editor-pdf');
  await page.locator('input[type=file]').first().setInputFiles({
    name: 'line-layout.pdf', mimeType: 'application/pdf', buffer: Buffer.from(await doc.save())
  });
  await page.getByRole('button', { name: 'Editar conteúdo da página' }).click();
  await page.getByLabel(original, { exact: true }).click();
  const editor = page.getByRole('textbox', { name: 'Editar texto', exact: true });
  await editor.fill(edited);
  await expect(editor).toHaveAttribute('wrap', 'off');
  await editor.press('Escape');
  const handle = page.getByRole('button', { name: 'Redimensionar', exact: true });
  const bounds = (await handle.boundingBox())!;
  await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
  await page.mouse.down();
  await page.mouse.move(bounds.x - 80, bounds.y + bounds.height / 2, { steps: 5 });
  await page.mouse.up();
  await page.getByRole('button', { name: 'Salvar página' }).click();
  const downloadPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Baixar PDF final' }).click();
  const bytes = await readFile((await (await downloadPromise).path())!);
  await page.reload();
  await page.locator('input[type=file]').first().setInputFiles({
    name: 'edited-line.pdf', mimeType: 'application/pdf', buffer: bytes
  });
  await page.getByRole('button', { name: 'Editar conteúdo da página' }).click();
  await expect(page.getByLabel(edited, { exact: true })).toBeVisible();
  await expect(page.getByLabel('Empregador de teste', { exact: true })).toBeVisible();
  await expect(page.getByLabel(original, { exact: true })).toHaveCount(0);
});
