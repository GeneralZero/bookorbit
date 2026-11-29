import { describe, expect, it } from 'vitest';

import {
  buildPdfPageIndex,
  findPdfPage,
  hasTextLayer,
  leadingText,
  pageForPercentage,
  percentageForPage,
  positionQueryWords,
  POSITION_QUERY_WORDS,
  splitPdfPages,
} from './cross-format-position.core';

const PAGE_ONE =
  'It is a truth universally acknowledged, that a single man in possession of a good fortune, must be in want of a wife. ' +
  'However little known the feelings or views of such a man may be on his first entering a neighbourhood, this truth is so well ' +
  'fixed in the minds of the surrounding families, that he is considered as the rightful property of some one or other of their daughters.';

const PAGE_TWO =
  'Mr. Bennet was so odd a mixture of quick parts, sarcastic humour, reserve, and caprice, that the experience of three and twenty ' +
  'years had been insufficient to make his wife understand his character. Her mind was less difficult to develop. She was a woman ' +
  'of mean understanding, little information, and uncertain temper. When she was discontented, she fancied herself nervous.';

const PAGE_THREE =
  'Not all that Mrs. Bennet, however, with the assistance of her five daughters, could ask on the subject, was sufficient to draw ' +
  'from her husband any satisfactory description of Mr. Bingley. They attacked him in various ways; with barefaced questions, ' +
  'ingenious suppositions, and distant surmises; but he eluded the skill of them all.';

describe('splitPdfPages', () => {
  it('drops what follows the form feed poppler writes after the last page', () => {
    expect(splitPdfPages('one\fTwo\f')).toEqual(['one', 'Two']);
  });

  it('keeps an empty page in the middle, so page numbers stay aligned', () => {
    expect(splitPdfPages('one\f\fthree\f')).toEqual(['one', '', 'three']);
  });

  it('keeps a last page written without a closing form feed', () => {
    expect(splitPdfPages('one\ftwo')).toEqual(['one', 'two']);
  });
});

describe('hasTextLayer', () => {
  it('is false for a scan whose pages extract empty', () => {
    expect(hasTextLayer(['', '  \n', ''])).toBe(false);
  });

  it('is true once the pages hold enough words to match', () => {
    expect(hasTextLayer(['', PAGE_ONE])).toBe(true);
  });
});

describe('findPdfPage', () => {
  const index = buildPdfPageIndex(['Front cover', PAGE_ONE, '', PAGE_TWO, PAGE_THREE]);

  it('names the 1-based page a passage is printed on', () => {
    expect(findPdfPage(index, positionQueryWords(PAGE_TWO))).toEqual({ pageNumber: 4, confidence: 1 });
  });

  it('names the page a passage starts on when it runs onto the next', () => {
    const straddling = `${PAGE_TWO.split(' ').slice(-12).join(' ')} ${PAGE_THREE}`;
    expect(findPdfPage(index, positionQueryWords(straddling))?.pageNumber).toBe(4);
  });

  it('joins words the typesetter hyphenated across lines', () => {
    const hyphenated = buildPdfPageIndex([PAGE_ONE.replace('universally', 'univer-\nsally')]);
    expect(findPdfPage(hyphenated, positionQueryWords(PAGE_ONE))?.pageNumber).toBe(1);
  });

  it('finds nothing for text the PDF does not hold', () => {
    expect(findPdfPage(index, positionQueryWords('The quick brown fox jumps over the lazy dog while the cat sleeps on the warm mat'))).toBeNull();
  });

  it('finds nothing from too few words to tell passages apart', () => {
    expect(findPdfPage(index, positionQueryWords('Mr. Bennet was'))).toBeNull();
  });
});

describe('leadingText', () => {
  it('cuts a page after its opening words, keeping the text as printed', () => {
    expect(leadingText('The quick  brown fox, jumps over', 3)).toBe('The quick  brown');
  });

  it('keeps a page shorter than the cut whole, with line-break hyphens joined', () => {
    expect(leadingText('a remem-\nbered line', 10)).toBe('a remembered line');
  });
});

describe('positionQueryWords', () => {
  it('takes at most the query length from the position onward', () => {
    expect(positionQueryWords(`${PAGE_ONE} ${PAGE_TWO} ${PAGE_THREE}`)).toHaveLength(POSITION_QUERY_WORDS);
  });
});

describe('page and percentage', () => {
  it('maps a percentage to the page the web PDF reader would report it for', () => {
    expect(pageForPercentage(0, 200)).toBe(1);
    expect(pageForPercentage(50, 200)).toBe(100);
    expect(pageForPercentage(100, 200)).toBe(200);
    expect(pageForPercentage(140, 200)).toBe(200);
    expect(pageForPercentage(Number.NaN, 200)).toBe(1);
  });

  it('round-trips through the percentage the web PDF reader saves', () => {
    for (const page of [1, 37, 199, 200]) expect(pageForPercentage(percentageForPage(page, 200), 200)).toBe(page);
  });

  it('has no page to name in an empty document', () => {
    expect(pageForPercentage(50, 0)).toBe(1);
    expect(percentageForPage(3, 0)).toBe(0);
  });
});
