import { Injectable } from '@nestjs/common';

import { chapterIndexFromSpineStep, parseCfi } from './cfi.utils';
import { findPdfPage, leadingText, POSITION_QUERY_WORDS, positionQueryWords } from './cross-format-position.core';
import { EpubDomService } from './epub-dom.service';
import { PdfPageTextService } from './pdf-page-text.service';
import { cfiPointToCollapsedCp, collapsedPointToCfi, collapsedPointToXPointer, xpointerPointToCollapsed } from './position-converter.core';
import { LOCATE_MIN_QUERY_WORDS, tokenizeWords } from './text-locator.core';
import { TextLocatorService } from './text-locator.service';
import { parseXPointer } from './xpointer.utils';

/** Characters read from a position onward: comfortably more than the query's words. */
const QUERY_READ_CHARS = POSITION_QUERY_WORDS * 16;

export type PdfPageOutcome =
  | { status: 'matched'; pageNumber: number; pageCount: number; confidence: number }
  /** The page count is known, so a caller can still place the position by percentage. */
  | { status: 'no_match'; pageCount: number }
  | { status: 'unavailable' };

export type EpubPositionOutcome = { status: 'matched'; cfi: string; xpointer: string | null; confidence: number } | { status: 'no_match' };

/**
 * Carries a reading position between an EPUB and a PDF of the same book by their text: the words at
 * the EPUB position are looked up among the PDF's pages, and a PDF page's words in the EPUB. The two
 * paginate the book differently, so a percentage alone lands pages away wherever front matter,
 * figures or an index weigh differently in each.
 */
@Injectable()
export class CrossFormatPositionService {
  constructor(
    private readonly epubDom: EpubDomService,
    private readonly textLocator: TextLocatorService,
    private readonly pdfText: PdfPageTextService,
  ) {}

  async pdfPageCount(pdfFileId: number): Promise<number | null> {
    return (await this.pdfText.getPages(pdfFileId))?.pageCount ?? null;
  }

  /** The PDF page holding an EPUB position, given as a CFI or a KOReader xpointer. */
  async epubPositionToPdfPage(params: {
    epubFileId: number;
    cfi?: string | null;
    xpointer?: string | null;
    pdfFileId: number;
  }): Promise<PdfPageOutcome> {
    const pdf = await this.pdfText.getPages(params.pdfFileId);
    if (!pdf || pdf.pageCount === 0) return { status: 'unavailable' };
    if (!pdf.hasText) return { status: 'no_match', pageCount: pdf.pageCount };

    const text = await this.textFromEpubPosition(params.epubFileId, params.cfi ?? null, params.xpointer ?? null);
    const found = text ? findPdfPage(pdf.index, positionQueryWords(text)) : null;
    return found ? { status: 'matched', pageCount: pdf.pageCount, ...found } : { status: 'no_match', pageCount: pdf.pageCount };
  }

  /** Where a PDF page starts in an EPUB. */
  async pdfPageToEpubPosition(params: { pdfFileId: number; pageNumber: number; epubFileId: number }): Promise<EpubPositionOutcome> {
    const pdf = await this.pdfText.getPages(params.pdfFileId);
    if (!pdf?.hasText || params.pageNumber < 1 || params.pageNumber > pdf.pageCount) return { status: 'no_match' };

    // A chapter title page or a full-page figure has too few words to place; the page after it
    // carries the text that follows, and the match still starts at whatever of this page it finds.
    let text = pdf.pages[params.pageNumber - 1];
    for (let next = params.pageNumber; next < pdf.pageCount && tokenizeWords(text).words.length < LOCATE_MIN_QUERY_WORDS * 4; next += 1) {
      text += `\n${pdf.pages[next]}`;
    }

    const found = await this.textLocator.locateStart(params.epubFileId, leadingText(text));
    if (found.status !== 'matched') return { status: 'no_match' };
    const cfi = collapsedPointToCfi(found.doc, found.chapterIndex, found.startCp);
    if (!cfi) return { status: 'no_match' };
    return { status: 'matched', cfi, xpointer: collapsedPointToXPointer(found.doc, found.chapterIndex, found.startCp), confidence: found.confidence };
  }

  /** The text from a position to a little past it, running into the next chapter at a chapter's end. */
  private async textFromEpubPosition(epubFileId: number, cfi: string | null, xpointer: string | null): Promise<string | null> {
    const point = await this.resolveEpubPoint(epubFileId, cfi, xpointer);
    if (!point) return null;

    let text = point.doc.index.extractCollapsed(point.cp, Math.min(point.cp + QUERY_READ_CHARS, point.doc.index.collapsedCpLength));
    if (tokenizeWords(text).words.length < POSITION_QUERY_WORDS) {
      const next = await this.epubDom.getChapter(epubFileId, point.chapterIndex + 1);
      if (next) text += `\n${next.index.extractCollapsed(0, Math.min(QUERY_READ_CHARS, next.index.collapsedCpLength))}`;
    }
    return text;
  }

  private async resolveEpubPoint(epubFileId: number, cfi: string | null, xpointer: string | null) {
    if (cfi) {
      const parsed = parseCfi(cfi);
      if (parsed) {
        const chapterIndex = chapterIndexFromSpineStep(parsed.spineStep);
        const doc = chapterIndex != null ? await this.epubDom.getChapter(epubFileId, chapterIndex) : null;
        const cp = doc ? cfiPointToCollapsedCp(doc, cfi) : null;
        if (doc && chapterIndex != null && cp != null) return { doc, chapterIndex, cp };
      }
    }
    if (xpointer) {
      const parsed = parseXPointer(xpointer);
      if (parsed) {
        const chapterIndex = parsed.docFragmentIndex - 1;
        const doc = chapterIndex >= 0 ? await this.epubDom.getChapter(epubFileId, chapterIndex) : null;
        const cp = doc ? xpointerPointToCollapsed(doc, xpointer) : null;
        if (doc && cp != null) return { doc, chapterIndex, cp };
      }
    }
    return null;
  }
}
