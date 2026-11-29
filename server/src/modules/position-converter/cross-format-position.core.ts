import {
  buildLocateIndex,
  findDensestMatch,
  LOCATE_MIN_QUERY_WORDS,
  LocateBookIndex,
  prepareRecognisedText,
  resolveLocatedRange,
  tokenizeWords,
} from './text-locator.core';

/**
 * Words read from a reflowable position onward to find it on a PDF page. Enough to tell apart
 * passages that open alike (a repeated heading, a recurring code listing), short enough that the
 * stretch found still starts on the page the position is on.
 */
export const POSITION_QUERY_WORDS = 60;
/** A PDF index beyond this many words covers the start of the book only, as for an EPUB. */
const PDF_MAX_INDEXED_WORDS = 3_000_000;

/**
 * Splits `pdftotext` output into pages. Poppler ends every page, the last included, with a form
 * feed, so what follows the final one is not a page.
 */
export function splitPdfPages(text: string): string[] {
  const pages = text.split('\f');
  if (pages.length > 1 && pages[pages.length - 1].trim() === '') pages.pop();
  return pages;
}

/** True when the PDF carries no text to match against: a scan without an OCR layer. */
export function hasTextLayer(pages: readonly string[]): boolean {
  let words = 0;
  for (const page of pages) {
    words += tokenizeWords(page).words.length;
    if (words >= LOCATE_MIN_QUERY_WORDS) return true;
  }
  return false;
}

/** Indexes a PDF's words with each page standing in for a chapter, so a match names its page. */
export function buildPdfPageIndex(pages: readonly string[]): LocateBookIndex {
  return buildLocateIndex(
    pages.map((text, pageIndex) => ({ chapterIndex: pageIndex, text: prepareRecognisedText(text) })),
    PDF_MAX_INDEXED_WORDS,
  );
}

/** The 1-based page of `index` where `query` reads, with the share of it found there, or null. */
export function findPdfPage(index: LocateBookIndex, query: readonly string[]): { pageNumber: number; confidence: number } | null {
  if (query.length < LOCATE_MIN_QUERY_WORDS) return null;
  const candidate = findDensestMatch(index.words, query);
  if (!candidate) return null;
  const range = resolveLocatedRange(index, candidate);
  if (!range) return null;
  return { pageNumber: range.chapterIndex + 1, confidence: Math.round(candidate.share * 100) / 100 };
}

/**
 * The start of a page's text, up to the query length in words. A whole page is a long query, and
 * the locator lets a match drift by a share of the query's length, so a phrase the previous page
 * ends on could pull the start back onto it. The page's opening words alone pin it down.
 */
export function leadingText(text: string, words = POSITION_QUERY_WORDS): string {
  const prepared = prepareRecognisedText(text);
  const sequence = tokenizeWords(prepared);
  if (sequence.words.length <= words) return prepared;
  return Array.from(prepared)
    .slice(0, sequence.ends[words - 1])
    .join('');
}

/** The query words for a position: those of `text`, which starts at it, up to the query length. */
export function positionQueryWords(text: string): string[] {
  return tokenizeWords(text).words.slice(0, POSITION_QUERY_WORDS);
}

/**
 * The page a percentage stands for, as the web PDF reader computes its percentage: page N of M is
 * N / M, so 0% is still page 1 and 100% the last page.
 */
export function pageForPercentage(percentage: number, pageCount: number): number {
  if (pageCount <= 0) return 1;
  const clamped = Math.min(100, Math.max(0, Number.isFinite(percentage) ? percentage : 0));
  return Math.min(pageCount, Math.max(1, Math.round((clamped / 100) * pageCount)));
}

/** The percentage the web PDF reader saves for a page. */
export function percentageForPage(pageNumber: number, pageCount: number): number {
  if (pageCount <= 0) return 0;
  return Math.min(100, Math.max(0, (pageNumber / pageCount) * 100));
}
