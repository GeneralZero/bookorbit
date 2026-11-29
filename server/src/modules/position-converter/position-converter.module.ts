import { Module } from '@nestjs/common';

import { CrossFormatPositionService } from './cross-format-position.service';
import { EpubDomService } from './epub-dom.service';
import { KepubDomService } from './kepub-dom.service';
import { KoboSpanConverterService } from './kobo-span-converter.service';
import { PdfPageTextService } from './pdf-page-text.service';
import { PositionConverterService } from './position-converter.service';
import { TextLocatorService } from './text-locator.service';

@Module({
  providers: [
    CrossFormatPositionService,
    EpubDomService,
    KepubDomService,
    KoboSpanConverterService,
    PdfPageTextService,
    PositionConverterService,
    TextLocatorService,
  ],
  exports: [CrossFormatPositionService, PositionConverterService, KoboSpanConverterService, TextLocatorService],
})
export class PositionConverterModule {}
