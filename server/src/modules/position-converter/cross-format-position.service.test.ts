import { execFileSync } from 'child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { PDFDocument, StandardFonts } from 'pdf-lib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { CrossFormatPositionService } from './cross-format-position.service';
import { EpubDomService } from './epub-dom.service';
import { PdfPageTextService } from './pdf-page-text.service';
import { collapsedPointToXPointer, xpointerPointToCollapsed } from './position-converter.core';
import { TextLocatorService } from './text-locator.service';

const EPUB_ID = 1;
const PDF_ID = 2;
const SCANNED_PDF_ID = 3;
const EPUB_PATH = join(__dirname, '../story-guides/test-fixtures/a-study-in-scarlet.epub');

const FONT_SIZE = 10;
const LINE_WIDTH = 460;
const LINES_PER_PAGE = 48;

function hasPdftotext(): boolean {
  try {
    execFileSync('pdftotext', ['-v'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/** Serves `select ... where eq(bookFiles.id, n) limit 1` from a map of files. */
function fakeDb(files: Record<number, { absolutePath: string; format: string }>) {
  const idOf = (cond: unknown): number => {
    for (const chunk of (cond as { queryChunks?: unknown[] }).queryChunks ?? []) {
      if (chunk?.constructor?.name === 'Param') return (chunk as { value: number }).value;
    }
    return -1;
  };
  return {
    select: () => ({ from: () => ({ where: (cond: unknown) => ({ limit: () => Promise.resolve(files[idOf(cond)] ? [files[idOf(cond)]] : []) }) }) }),
  } as never;
}

const isWinAnsi = (code: number) => (code >= 0x20 && code <= 0x7e) || (code >= 0xa1 && code <= 0xff);

/** Replaces each code point Helvetica's WinAnsi encoding lacks with one it has, keeping offsets aligned. */
function printable(points: string[]): string[] {
  const map: Record<string, string> = { '‘': "'", '’': "'", '“': '"', '”': '"', '—': '-', '–': '-', '…': '.' };
  return points.map((ch) => map[ch] ?? (isWinAnsi(ch.codePointAt(0) ?? 0) ? ch : ' '));
}

interface Layout {
  /** pageOf[chapter][cp]: the 1-based page each code point of a chapter's collapsed text is printed on. */
  pageOf: number[][];
  pageCount: number;
}

/**
 * Prints each chapter's text as a book would, starting every chapter on a new page, and records the
 * page every code point lands on: the ground truth both directions are checked against.
 */
async function printBook(
  chapters: Array<{ chapterIndex: number; text: string }>,
  chapterCount: number,
): Promise<{ bytes: Uint8Array; layout: Layout }> {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const pageOf: number[][] = Array.from({ length: chapterCount }, () => []);
  let page = pdf.addPage();
  let line = 0;
  let current = '';
  let started = false;

  const flushLine = () => {
    if (!current) return;
    if (line >= LINES_PER_PAGE) {
      page = pdf.addPage();
      line = 0;
    }
    page.drawText(current, { x: 60, y: 760 - line * (FONT_SIZE + 4), size: FONT_SIZE, font });
    line += 1;
    current = '';
  };

  for (const chapter of chapters) {
    const points = printable(Array.from(chapter.text));
    if (!points.join('').trim()) continue;
    flushLine();
    if (started) {
      page = pdf.addPage();
      line = 0;
    }
    started = true;
    const marks = pageOf[chapter.chapterIndex];
    let wordStart = 0;
    for (let i = 0; i <= points.length; i += 1) {
      if (i < points.length && !/\s/u.test(points[i])) continue;
      const word = points.slice(wordStart, i).join('');
      if (word) {
        const candidate = current ? `${current} ${word}` : word;
        if (font.widthOfTextAtSize(candidate, FONT_SIZE) > LINE_WIDTH && current) {
          flushLine();
          current = word;
        } else {
          current = candidate;
        }
        // A word printed on a full page's next line goes to the next page.
        const printedOn = pdf.getPageCount() + (line >= LINES_PER_PAGE ? 1 : 0);
        for (let cp = wordStart; cp < i; cp += 1) marks[cp] = printedOn;
      }
      if (i < points.length) marks[i] = marks[i - 1] ?? pdf.getPageCount();
      wordStart = i + 1;
    }
  }
  flushLine();
  return { bytes: await pdf.save(), layout: { pageOf, pageCount: pdf.getPageCount() } };
}

describe.skipIf(!hasPdftotext())('CrossFormatPositionService against a printed book', () => {
  let dir: string;
  let service: CrossFormatPositionService;
  let epubDom: EpubDomService;
  let layout: Layout;
  let chapters: Array<{ chapterIndex: number; text: string }>;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'cross-format-'));
    const scannedPath = join(dir, 'scanned.pdf');
    const files: Record<number, { absolutePath: string; format: string }> = {
      [EPUB_ID]: { absolutePath: EPUB_PATH, format: 'epub' },
      [PDF_ID]: { absolutePath: join(dir, 'book.pdf'), format: 'pdf' },
      [SCANNED_PDF_ID]: { absolutePath: scannedPath, format: 'pdf' },
    };
    const db = fakeDb(files);
    epubDom = new EpubDomService(db);
    service = new CrossFormatPositionService(epubDom, new TextLocatorService(epubDom), new PdfPageTextService(db));

    chapters = (await epubDom.readChapterTexts(EPUB_ID))!.chapters;
    const printed = await printBook(chapters, (await epubDom.getChapterCount(EPUB_ID))!);
    layout = printed.layout;
    writeFileSync(files[PDF_ID].absolutePath, printed.bytes);

    const scan = await PDFDocument.create();
    for (let i = 0; i < 12; i += 1) scan.addPage();
    writeFileSync(scannedPath, await scan.save());
  }, 60_000);

  afterAll(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  /** Positions a third, half and nine tenths of the way into each chapter of real length. */
  function samplePositions() {
    const positions: Array<{ chapterIndex: number; cp: number }> = [];
    for (const chapter of chapters) {
      const length = Array.from(chapter.text).length;
      if (length < 3000) continue;
      for (const fraction of [0.33, 0.5, 0.9]) {
        let cp = Math.floor(length * fraction);
        // Start on a word, as a reader's position does.
        while (cp > 0 && !/\s/u.test(chapter.text[cp - 1] ?? ' ')) cp -= 1;
        positions.push({ chapterIndex: chapter.chapterIndex, cp });
      }
    }
    return positions;
  }

  it('finds the page an EPUB position is printed on', async () => {
    const positions = samplePositions();
    expect(positions.length).toBeGreaterThan(10);

    for (const { chapterIndex, cp } of positions) {
      const doc = (await epubDom.getChapter(EPUB_ID, chapterIndex))!;
      const xpointer = collapsedPointToXPointer(doc, chapterIndex, cp)!;
      const outcome = await service.epubPositionToPdfPage({ epubFileId: EPUB_ID, xpointer, pdfFileId: PDF_ID });

      expect(outcome, `chapter ${chapterIndex} cp ${cp}`).toEqual(
        expect.objectContaining({ status: 'matched', pageNumber: layout.pageOf[chapterIndex][cp], pageCount: layout.pageCount }),
      );
    }
  }, 60_000);

  it('starts the EPUB at the top of a PDF page', async () => {
    const checked = new Set<number>();
    for (const { chapterIndex, cp } of samplePositions()) {
      const pageNumber = layout.pageOf[chapterIndex][cp];
      if (checked.has(pageNumber)) continue;
      checked.add(pageNumber);

      const outcome = await service.pdfPageToEpubPosition({ pdfFileId: PDF_ID, pageNumber, epubFileId: EPUB_ID });
      expect(outcome.status, `page ${pageNumber}`).toBe('matched');
      if (outcome.status !== 'matched') continue;

      const landedChapter = Number(/DocFragment\[(\d+)\]/.exec(outcome.xpointer!)![1]) - 1;
      const landedDoc = (await epubDom.getChapter(EPUB_ID, landedChapter))!;
      const landedCp = xpointerPointToCollapsed(landedDoc, outcome.xpointer!)!;
      expect(layout.pageOf[landedChapter][landedCp], `page ${pageNumber}`).toBe(pageNumber);
      // The top of the page: nothing printed on it comes before the landing point.
      expect(layout.pageOf[landedChapter][Math.max(0, landedCp - 1)], `page ${pageNumber}`).toBeLessThanOrEqual(pageNumber);
      expect(outcome.cfi).toMatch(/^epubcfi\(/);
    }
    expect(checked.size).toBeGreaterThan(10);
  }, 60_000);

  it('reports only the page count of a PDF without text, for a percentage fallback', async () => {
    const doc = (await epubDom.getChapter(EPUB_ID, chapters[2].chapterIndex))!;
    const xpointer = collapsedPointToXPointer(doc, chapters[2].chapterIndex, 0)!;

    await expect(service.epubPositionToPdfPage({ epubFileId: EPUB_ID, xpointer, pdfFileId: SCANNED_PDF_ID })).resolves.toEqual({
      status: 'no_match',
      pageCount: 12,
    });
    await expect(service.pdfPageToEpubPosition({ pdfFileId: SCANNED_PDF_ID, pageNumber: 3, epubFileId: EPUB_ID })).resolves.toEqual({
      status: 'no_match',
    });
  });

  it('cannot convert to a file that is not a PDF', async () => {
    await expect(
      service.epubPositionToPdfPage({ epubFileId: EPUB_ID, xpointer: '/body/DocFragment[3]/body/p[1]/text().0', pdfFileId: EPUB_ID }),
    ).resolves.toEqual({
      status: 'unavailable',
    });
  });

  it('finds no page past the end of the PDF', async () => {
    await expect(service.pdfPageToEpubPosition({ pdfFileId: PDF_ID, pageNumber: layout.pageCount + 1, epubFileId: EPUB_ID })).resolves.toEqual({
      status: 'no_match',
    });
  });
});
