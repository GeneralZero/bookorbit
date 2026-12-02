import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { CrossFormatPositionService } from '../position-converter/cross-format-position.service';
import type { BookRepository } from './book.repository';
import { CrossFormatProgressSyncService, type CrossFormatSourcePosition } from './cross-format-progress-sync.service';

const EPUB_ID = 11;
const PDF_ID = 10;
const READ_AT = new Date('2026-11-28T23:30:00Z');

function progressRow(overrides: Record<string, unknown> = {}) {
  return { percentage: 10, cfi: null, pageNumber: null, koreaderProgress: null, lastReadAt: new Date('2026-11-20T00:00:00Z'), ...overrides };
}

function epubSource(overrides: Partial<CrossFormatSourcePosition> = {}): CrossFormatSourcePosition {
  return {
    userId: 1,
    bookId: 64,
    bookFileId: EPUB_ID,
    format: 'epub',
    percentage: 18,
    cfi: null,
    xpointer: '/body/DocFragment[51]/body/p[262]/text()[1].6',
    pageNumber: null,
    sourceUpdatedAt: READ_AT,
    ...overrides,
  };
}

function pdfSource(overrides: Partial<CrossFormatSourcePosition> = {}): CrossFormatSourcePosition {
  return { ...epubSource(), bookFileId: PDF_ID, format: 'pdf', percentage: 20, xpointer: null, pageNumber: 90, ...overrides };
}

describe('CrossFormatProgressSyncService', () => {
  let repo: {
    findCrossFormatSyncFiles: ReturnType<typeof vi.fn>;
    findProgress: ReturnType<typeof vi.fn>;
    upsertConvertedProgressIfNewer: ReturnType<typeof vi.fn>;
  };
  let converter: { epubPositionToPdfPage: ReturnType<typeof vi.fn>; pdfPageToEpubPosition: ReturnType<typeof vi.fn> };
  let service: CrossFormatProgressSyncService;

  beforeEach(() => {
    repo = {
      findCrossFormatSyncFiles: vi.fn().mockResolvedValue([
        { id: PDF_ID, format: 'pdf' },
        { id: EPUB_ID, format: 'epub' },
        { id: 12, format: 'jpg' },
        { id: 13, format: 'opf' },
      ]),
      findProgress: vi.fn().mockResolvedValue(null),
      upsertConvertedProgressIfNewer: vi.fn().mockResolvedValue(true),
    };
    converter = {
      epubPositionToPdfPage: vi.fn().mockResolvedValue({ status: 'matched', pageNumber: 81, pageCount: 450, confidence: 0.97 }),
      pdfPageToEpubPosition: vi
        .fn()
        .mockResolvedValue({ status: 'matched', cfi: 'epubcfi(/6/102!/4/2)', xpointer: '/body/DocFragment[51]/body/p[1]/text().0', confidence: 0.9 }),
    };
    service = new CrossFormatProgressSyncService(repo as unknown as BookRepository, converter as unknown as CrossFormatPositionService);
  });

  it('puts an EPUB position on the PDF page holding its text, as the PDF reader would save it', async () => {
    await expect(service.sync(epubSource())).resolves.toBe(1);

    expect(converter.epubPositionToPdfPage).toHaveBeenCalledWith({
      epubFileId: EPUB_ID,
      cfi: null,
      xpointer: '/body/DocFragment[51]/body/p[262]/text()[1].6',
      pdfFileId: PDF_ID,
    });
    expect(repo.upsertConvertedProgressIfNewer).toHaveBeenCalledTimes(1);
    expect(repo.upsertConvertedProgressIfNewer).toHaveBeenCalledWith({
      userId: 1,
      fileId: PDF_ID,
      percentage: 18,
      cfi: null,
      pageNumber: 81,
      koreaderProgress: '81',
      sourceUpdatedAt: READ_AT,
    });
  });

  it('places an EPUB position by percentage on a PDF without a text layer', async () => {
    converter.epubPositionToPdfPage.mockResolvedValue({ status: 'no_match', pageCount: 470 });

    await service.sync(epubSource({ percentage: 50 }));

    expect(repo.upsertConvertedProgressIfNewer).toHaveBeenCalledWith(expect.objectContaining({ fileId: PDF_ID, pageNumber: 235, percentage: 50 }));
  });

  it('leaves the PDF alone when it cannot be read', async () => {
    converter.epubPositionToPdfPage.mockResolvedValue({ status: 'unavailable' });

    await expect(service.sync(epubSource())).resolves.toBe(0);
    expect(repo.upsertConvertedProgressIfNewer).not.toHaveBeenCalled();
  });

  it('starts the EPUB where the PDF page starts, with the xpointer KOReader resumes from', async () => {
    await service.sync(pdfSource());

    expect(converter.pdfPageToEpubPosition).toHaveBeenCalledWith({ pdfFileId: PDF_ID, pageNumber: 90, epubFileId: EPUB_ID });
    expect(repo.upsertConvertedProgressIfNewer).toHaveBeenCalledWith({
      userId: 1,
      fileId: EPUB_ID,
      percentage: 20,
      cfi: 'epubcfi(/6/102!/4/2)',
      pageNumber: null,
      koreaderProgress: '/body/DocFragment[51]/body/p[1]/text().0',
      sourceUpdatedAt: READ_AT,
    });
  });

  it('gives the EPUB the bare percentage when the PDF page cannot be found in it', async () => {
    converter.pdfPageToEpubPosition.mockResolvedValue({ status: 'no_match' });

    await service.sync(pdfSource());

    expect(repo.upsertConvertedProgressIfNewer).toHaveBeenCalledWith(
      expect.objectContaining({ fileId: EPUB_ID, percentage: 20, cfi: null, koreaderProgress: null }),
    );
  });

  it('never moves a file read more recently than the source', async () => {
    repo.findProgress.mockResolvedValue(progressRow({ lastReadAt: new Date('2026-11-29T00:00:00Z') }));

    await expect(service.sync(epubSource())).resolves.toBe(0);
    expect(converter.epubPositionToPdfPage).not.toHaveBeenCalled();
    expect(repo.upsertConvertedProgressIfNewer).not.toHaveBeenCalled();
  });

  it('skips a PDF already on the page the EPUB position maps to', async () => {
    repo.findProgress.mockResolvedValue(progressRow({ pageNumber: 81 }));

    await expect(service.sync(epubSource())).resolves.toBe(0);
    expect(repo.upsertConvertedProgressIfNewer).not.toHaveBeenCalled();
  });

  it('keeps the EPUB position when the PDF was only opened at the page it maps to', async () => {
    repo.findProgress.mockResolvedValue(
      progressRow({ cfi: 'epubcfi(/6/102!/4/2/30,/1:6,/1:9)', koreaderProgress: '/body/DocFragment[51]/body/p[30]/text().6' }),
    );
    converter.epubPositionToPdfPage.mockResolvedValue({ status: 'matched', pageNumber: 90, pageCount: 450, confidence: 0.95 });

    await expect(service.sync(pdfSource())).resolves.toBe(0);
    expect(converter.epubPositionToPdfPage).toHaveBeenCalledWith({
      epubFileId: EPUB_ID,
      cfi: 'epubcfi(/6/102!/4/2/30,/1:6,/1:9)',
      xpointer: '/body/DocFragment[51]/body/p[30]/text().6',
      pdfFileId: PDF_ID,
    });
    expect(repo.upsertConvertedProgressIfNewer).not.toHaveBeenCalled();
  });

  it('keeps an EPUB position whose passage runs onto the page after the one the PDF was opened at', async () => {
    repo.findProgress.mockResolvedValue(progressRow({ koreaderProgress: '/body/DocFragment[51]/body/p[30]/text().6' }));
    converter.epubPositionToPdfPage.mockResolvedValue({ status: 'matched', pageNumber: 91, pageCount: 450, confidence: 0.95 });

    await expect(service.sync(pdfSource({ pageNumber: 90 }))).resolves.toBe(0);
    expect(repo.upsertConvertedProgressIfNewer).not.toHaveBeenCalled();
  });

  it('moves the EPUB when the PDF reader turned a single page forward', async () => {
    repo.findProgress.mockResolvedValue(progressRow({ koreaderProgress: '/body/DocFragment[51]/body/p[30]/text().6' }));
    converter.epubPositionToPdfPage.mockResolvedValue({ status: 'matched', pageNumber: 89, pageCount: 450, confidence: 0.95 });

    await expect(service.sync(pdfSource({ pageNumber: 90 }))).resolves.toBe(1);
    expect(repo.upsertConvertedProgressIfNewer).toHaveBeenCalledWith(expect.objectContaining({ fileId: EPUB_ID }));
  });

  it('keeps an exact EPUB position when a scanned PDF is opened at the page its percentage maps to', async () => {
    repo.findProgress.mockResolvedValue(progressRow({ percentage: 19.2, koreaderProgress: '/body/DocFragment[51]/body/p[30]/text().6' }));
    converter.epubPositionToPdfPage.mockResolvedValue({ status: 'no_match', pageCount: 470 });

    await expect(service.sync(pdfSource({ pageNumber: 90 }))).resolves.toBe(0);
    expect(repo.upsertConvertedProgressIfNewer).not.toHaveBeenCalled();
  });

  it('moves the EPUB when the PDF reader went further than a page past it', async () => {
    repo.findProgress.mockResolvedValue(progressRow({ koreaderProgress: '/body/DocFragment[51]/body/p[30]/text().6' }));
    converter.epubPositionToPdfPage.mockResolvedValue({ status: 'matched', pageNumber: 85, pageCount: 450, confidence: 0.95 });

    await expect(service.sync(pdfSource({ pageNumber: 90 }))).resolves.toBe(1);
  });

  it('carries nothing between files of the same format or from other formats', async () => {
    repo.findCrossFormatSyncFiles.mockResolvedValue([
      { id: EPUB_ID, format: 'epub' },
      { id: 14, format: 'epub' },
    ]);
    await expect(service.sync(epubSource())).resolves.toBe(0);
    await expect(service.sync(epubSource({ format: 'cbz' }))).resolves.toBe(0);
    expect(repo.upsertConvertedProgressIfNewer).not.toHaveBeenCalled();
  });

  it('does not count a write the store held back because the file was read in the meantime', async () => {
    repo.upsertConvertedProgressIfNewer.mockResolvedValue(false);
    await expect(service.sync(epubSource())).resolves.toBe(0);
  });

  it('swallows conversion failures so a reading save never fails on them', async () => {
    converter.epubPositionToPdfPage.mockRejectedValue(new Error('pdftotext exploded'));
    await expect(service.sync(epubSource())).resolves.toBe(0);
  });

  it('converts only the newest of the positions that arrived while one was being converted', async () => {
    let release!: () => void;
    converter.epubPositionToPdfPage.mockReturnValueOnce(
      new Promise((resolve) => (release = () => resolve({ status: 'matched', pageNumber: 81, pageCount: 450, confidence: 1 }))),
    );

    service.schedule(epubSource({ percentage: 18 }));
    await vi.waitFor(() => expect(converter.epubPositionToPdfPage).toHaveBeenCalledTimes(1));
    service.schedule(epubSource({ percentage: 19 }));
    service.schedule(epubSource({ percentage: 20, xpointer: '/body/DocFragment[52]/body/p[1]/text().0' }));
    release();

    await vi.waitFor(() => expect(repo.upsertConvertedProgressIfNewer).toHaveBeenCalledTimes(2));
    expect(converter.epubPositionToPdfPage).toHaveBeenCalledTimes(2);
    expect(converter.epubPositionToPdfPage).toHaveBeenLastCalledWith(
      expect.objectContaining({ xpointer: '/body/DocFragment[52]/body/p[1]/text().0' }),
    );
  });
});
