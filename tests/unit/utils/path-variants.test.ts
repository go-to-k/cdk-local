import { describe, expect, it } from 'vite-plus/test';
import {
  collapseSlashes,
  hasEmptyInteriorSegment,
  pathAuthVariants,
} from '../../../src/utils/path-variants.js';

describe('pathAuthVariants', () => {
  it.each([
    ['/admin', ['/admin']],
    ['/admin/', ['/admin/', '/admin']],
    ['//admin', ['//admin', '/admin']],
    ['/%61dmin', ['/%61dmin', '/admin']],
    ['/x/../admin', ['/x/../admin', '/admin']],
    ['/a%2Fb', ['/a%2Fb', '/a/b']],
  ])('%s includes %j', (raw, expected) => {
    const variants = pathAuthVariants(raw);
    for (const e of expected) expect(variants).toContain(e);
  });

  it('survives a malformed percent escape', () => {
    expect(pathAuthVariants('/%zz/admin')).toContain('/%zz/admin');
  });
});

describe('collapseSlashes / hasEmptyInteriorSegment', () => {
  it('collapses repeated and trailing slashes, keeping the root', () => {
    expect(collapseSlashes('//a//b/')).toBe('/a/b');
    expect(collapseSlashes('/')).toBe('/');
  });
  it('flags an empty interior segment only', () => {
    expect(hasEmptyInteriorSegment('/a//b')).toBe(true);
    expect(hasEmptyInteriorSegment('//a')).toBe(true);
    expect(hasEmptyInteriorSegment('/a/b/')).toBe(false);
    expect(hasEmptyInteriorSegment('/a/b//')).toBe(false);
    expect(hasEmptyInteriorSegment('/')).toBe(false);
  });
});
