import { Injectable, Logger } from '@nestjs/common';

import { sanitizeLogValue } from '../../common/utils/log-sanitize.utils';
import { pageForPercentage, percentageForPage } from '../position-converter/cross-format-position.core';
import { CrossFormatPositionService } from '../position-converter/cross-format-position.service';
import { BookRepository } from './book.repository';

const EVENT = 'cross_format_progress.sync';
/**
 * How far ahead of a PDF page the EPUB may already be and still count as at that page: a passage
 * found by its text can straddle onto the next page. The PDF being ahead by any page is a page
 * turned forward, which always carries over.
 */
const SAME_PLACE_PAGE_TOLERANCE = 1;

type SyncedFormat = 'epub' | 'pdf';

export interface CrossFormatSourcePosition {
  userId: number;
  bookId: number;
  bookFileId: number;
  format: string | null;
  percentage: number;
  cfi: string | null;
  /** KOReader's xpointer for an EPUB position, used when the position came without a CFI. */
  xpointer: string | null;
  pageNumber: number | null;
  sourceUpdatedAt: Date;
}

interface TargetPosition {
  percentage: number;
  cfi: string | null;
  pageNumber: number | null;
  koreaderProgress: string | null;
  method: 'text' | 'percentage';
  confidence: number | null;
}

function syncedFormat(format: string | null): SyncedFormat | null {
  const normalized = format?.toLowerCase();
  return normalized === 'epub' || normalized === 'pdf' ? normalized : null;
}

/**
 * Carries a reading position saved on one format of a book to its files in the other, EPUB to PDF
 * and back, so whichever copy is opened next resumes where the reader stopped. Each position is
 * found by its text (see CrossFormatPositionService); a PDF without a text layer falls back to its
 * percentage, which can land a few pages off.
 *
 * Runs off the request path. Page turns arrive faster than a large PDF's first extraction, so for
 * each book only the newest position waits behind the one being converted.
 */
@Injectable()
export class CrossFormatProgressSyncService {
  private readonly logger = new Logger(CrossFormatProgressSyncService.name);
  private readonly pending = new Map<string, CrossFormatSourcePosition>();
  private readonly running = new Set<string>();

  constructor(
    private readonly bookRepo: BookRepository,
    private readonly converter: CrossFormatPositionService,
  ) {}

  schedule(source: CrossFormatSourcePosition): void {
    if (!syncedFormat(source.format)) return;
    const key = `${source.userId}:${source.bookId}`;
    this.pending.set(key, source);
    if (!this.running.has(key)) void this.drain(key);
  }

  private async drain(key: string): Promise<void> {
    this.running.add(key);
    try {
      for (let source = this.pending.get(key); source; source = this.pending.get(key)) {
        this.pending.delete(key);
        await this.sync(source);
      }
    } finally {
      this.running.delete(key);
    }
  }

  /** Converts and stores the position on every file of the other format. Never throws. */
  async sync(source: CrossFormatSourcePosition): Promise<number> {
    const startedAt = Date.now();
    const sourceFormat = syncedFormat(source.format);
    if (!sourceFormat) return 0;
    let written = 0;
    try {
      const files = await this.bookRepo.findCrossFormatSyncFiles(source.bookId);
      const targets = files.filter(
        (file) => file.id !== source.bookFileId && syncedFormat(file.format) && syncedFormat(file.format) !== sourceFormat,
      );
      for (const target of targets) {
        const current = await this.bookRepo.findProgress(source.userId, target.id);
        // Read since: this file holds the newer position, and it is not ours to move.
        if (current && current.lastReadAt >= source.sourceUpdatedAt) continue;

        const position = sourceFormat === 'epub' ? await this.epubToPdf(source, target.id) : await this.pdfToEpub(source, target.id);
        if (!position) continue;
        if (current && (await this.samePlace(sourceFormat, source, target.id, current, position))) continue;

        const accepted = await this.bookRepo.upsertConvertedProgressIfNewer({
          userId: source.userId,
          fileId: target.id,
          percentage: position.percentage,
          cfi: position.cfi,
          pageNumber: position.pageNumber,
          koreaderProgress: position.koreaderProgress,
          sourceUpdatedAt: source.sourceUpdatedAt,
        });
        if (!accepted) continue;
        written += 1;
        this.logger.log(
          `[${EVENT}] [end] userId=${source.userId} bookId=${source.bookId} sourceFileId=${source.bookFileId} targetFileId=${target.id} method=${position.method} confidence=${
            position.confidence ?? 'n/a'
          } percentage=${position.percentage.toFixed(2)}${position.pageNumber != null ? ` page=${position.pageNumber}` : ''} durationMs=${Date.now() - startedAt} - position carried to other format`,
        );
      }
    } catch (error) {
      const errorClass = error instanceof Error ? error.constructor.name : 'UnknownError';
      this.logger.warn(
        `[${EVENT}] [fail] userId=${source.userId} bookId=${source.bookId} sourceFileId=${source.bookFileId} durationMs=${Date.now() - startedAt} errorClass=${errorClass} error="${sanitizeLogValue(
          error instanceof Error ? error.message : String(error),
        )}" - cross-format progress sync failed`,
      );
    }
    return written;
  }

  private async epubToPdf(source: CrossFormatSourcePosition, pdfFileId: number): Promise<TargetPosition | null> {
    const outcome = await this.converter.epubPositionToPdfPage({
      epubFileId: source.bookFileId,
      cfi: source.cfi,
      xpointer: source.xpointer,
      pdfFileId,
    });
    if (outcome.status === 'unavailable') return null;
    const matched = outcome.status === 'matched';
    const pageNumber = matched ? outcome.pageNumber : pageForPercentage(source.percentage, outcome.pageCount);
    return {
      percentage: percentageForPage(pageNumber, outcome.pageCount),
      cfi: null,
      pageNumber,
      // KOReader reads a paged file's position as its page number.
      koreaderProgress: String(pageNumber),
      method: matched ? 'text' : 'percentage',
      confidence: matched ? outcome.confidence : null,
    };
  }

  private async pdfToEpub(source: CrossFormatSourcePosition, epubFileId: number): Promise<TargetPosition | null> {
    const pageNumber = source.pageNumber ?? null;
    const outcome = pageNumber != null ? await this.converter.pdfPageToEpubPosition({ pdfFileId: source.bookFileId, pageNumber, epubFileId }) : null;
    if (outcome?.status === 'matched') {
      return {
        percentage: source.percentage,
        cfi: outcome.cfi,
        pageNumber: null,
        koreaderProgress: outcome.xpointer,
        method: 'text',
        confidence: outcome.confidence,
      };
    }
    // No text to place it by: the web reader and KOReader both open a reflowable file at a bare
    // percentage, which is closer than leaving the reader where the EPUB was last read.
    return { percentage: source.percentage, cfi: null, pageNumber: null, koreaderProgress: null, method: 'percentage', confidence: null };
  }

  /**
   * True when the file already sits where the source is, judged in the source's own terms: the page
   * an EPUB position falls on, for a PDF source. Opening a converted copy saves the position it
   * opened at, which would otherwise be carried back as a "new" position at the start of its page,
   * a little behind where the reader actually is.
   */
  private async samePlace(
    sourceFormat: SyncedFormat,
    source: CrossFormatSourcePosition,
    targetFileId: number,
    current: { percentage: number; cfi: string | null; pageNumber: number | null; koreaderProgress: string | null },
    position: TargetPosition,
  ): Promise<boolean> {
    if (sourceFormat === 'epub') return current.pageNumber === position.pageNumber;
    if (source.pageNumber == null) return Math.abs(current.percentage - position.percentage) < 0.01;
    const projected = await this.converter.epubPositionToPdfPage({
      epubFileId: targetFileId,
      cfi: current.cfi,
      xpointer: current.koreaderProgress,
      pdfFileId: source.bookFileId,
    });
    if (projected.status === 'unavailable') return false;
    // A scanned PDF has only percentages to compare, and an EPUB position must not be traded for
    // a coarser one merely because the PDF was opened at the page it maps to.
    const page = projected.status === 'matched' ? projected.pageNumber : pageForPercentage(current.percentage, projected.pageCount);
    return page >= source.pageNumber && page - source.pageNumber <= SAME_PLACE_PAGE_TOLERANCE;
  }
}
