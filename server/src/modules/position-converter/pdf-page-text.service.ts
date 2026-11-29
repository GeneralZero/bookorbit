import { execFile } from 'child_process';
import { stat } from 'fs/promises';
import { promisify } from 'util';

import { Inject, Injectable, Logger } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { NodePgDatabase } from 'drizzle-orm/node-postgres';

import { sanitizeLogValue } from '../../common/utils/log-sanitize.utils';
import { DB } from '../../db';
import * as schema from '../../db/schema';
import { bookFiles } from '../../db/schema';
import { buildPdfPageIndex, hasTextLayer, splitPdfPages } from './cross-format-position.core';
import { LocateBookIndex } from './text-locator.core';

type Db = NodePgDatabase<typeof schema>;

const execFileAsync = promisify(execFile);

const EVENT = 'pdf_page_text.index';
const INDEX_CACHE_MAX = 4;
/** A long textbook extracts in a few seconds; this bounds a pathological file. */
const PDFTOTEXT_TIMEOUT_MS = 120_000;
const PDFTOTEXT_MAX_BUFFER_BYTES = 64 * 1024 * 1024;

export interface PdfPageText {
  version: string;
  pages: string[];
  pageCount: number;
  /** False for a scan without an OCR layer: only its page count can be used. */
  hasText: boolean;
  index: LocateBookIndex;
}

/** The text of each page of a PDF, read with poppler's `pdftotext` and kept for the few files in use. */
@Injectable()
export class PdfPageTextService {
  private readonly logger = new Logger(PdfPageTextService.name);
  private readonly cache = new Map<number, PdfPageText>();
  private readonly building = new Map<string, Promise<PdfPageText | null>>();

  constructor(@Inject(DB) private readonly db: Db) {}

  /** Null when the file is not a PDF or cannot be read. A PDF without text still reports its pages. */
  async getPages(bookFileId: number): Promise<PdfPageText | null> {
    const [file] = await this.db
      .select({ absolutePath: bookFiles.absolutePath, format: bookFiles.format })
      .from(bookFiles)
      .where(eq(bookFiles.id, bookFileId))
      .limit(1);
    if (!file || file.format !== 'pdf') return null;

    let version: string;
    try {
      const info = await stat(file.absolutePath);
      version = `${info.mtimeMs}:${info.size}:${file.absolutePath}`;
    } catch (error) {
      this.logFail(bookFileId, Date.now(), error);
      return null;
    }

    const cached = this.cache.get(bookFileId);
    if (cached?.version === version) {
      this.cache.delete(bookFileId);
      this.cache.set(bookFileId, cached);
      return cached;
    }

    const key = `${bookFileId}:${version}`;
    let build = this.building.get(key);
    if (!build) {
      build = this.build(bookFileId, file.absolutePath, version).finally(() => this.building.delete(key));
      this.building.set(key, build);
    }
    return build;
  }

  private async build(bookFileId: number, absolutePath: string, version: string): Promise<PdfPageText | null> {
    const startedAt = Date.now();
    this.logger.debug(`[${EVENT}] [start] bookFileId=${bookFileId} - extracting pdf page text`);
    try {
      const { stdout } = await execFileAsync('pdftotext', ['-q', '-enc', 'UTF-8', absolutePath, '-'], {
        timeout: PDFTOTEXT_TIMEOUT_MS,
        maxBuffer: PDFTOTEXT_MAX_BUFFER_BYTES,
      });
      const pages = splitPdfPages(stdout);
      const hasText = hasTextLayer(pages);
      const entry: PdfPageText = { version, pages, pageCount: pages.length, hasText, index: buildPdfPageIndex(hasText ? pages : []) };

      this.cache.delete(bookFileId);
      this.cache.set(bookFileId, entry);
      while (this.cache.size > INDEX_CACHE_MAX) {
        const oldest = this.cache.keys().next().value as number;
        this.cache.delete(oldest);
      }

      this.logger.debug(
        `[${EVENT}] [end] bookFileId=${bookFileId} durationMs=${Date.now() - startedAt} pages=${entry.pageCount} hasText=${hasText} words=${entry.index.words.length} - pdf page text extracted`,
      );
      return entry;
    } catch (error) {
      this.logFail(bookFileId, startedAt, error);
      return null;
    }
  }

  private logFail(bookFileId: number, startedAt: number, error: unknown): void {
    const errorClass = error instanceof Error ? error.constructor.name : 'UnknownError';
    this.logger.warn(
      `[${EVENT}] [fail] bookFileId=${bookFileId} durationMs=${Date.now() - startedAt} errorClass=${errorClass} error="${sanitizeLogValue(
        error instanceof Error ? error.message : 'unknown error',
      )}" - pdf page text unavailable`,
    );
  }
}
