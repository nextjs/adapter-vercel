import { describe, expect, it } from 'vitest';
import type { RouteWithSrc } from '@vercel/routing-utils';
import { modifyWithRewriteHeaders } from './routing';

describe('modifyWithRewriteHeaders (afterFiles)', () => {
  it('preserves the trailing end anchor when appending rscsuff', () => {
    const rewrites: RouteWithSrc[] = [
      { src: '^/about(?:\\/)?$', dest: '/company/about' },
    ];

    modifyWithRewriteHeaders(rewrites, {
      isAfterFilesRewrite: true,
      shouldHandleSegmentPrefetches: true,
    });

    const src = rewrites[0].src;
    expect(src).toBeDefined();
    const regex = new RegExp(src ?? '');
    expect(regex.test('/about')).toBe(true);
    expect(regex.test('/about/')).toBe(true);
    expect(regex.exec('/about.rsc')?.groups?.rscsuff).toBe('.rsc');
    expect(regex.exec('/about/.rsc')?.groups?.rscsuff).toBe('.rsc');
    expect(
      regex.exec('/about.segments/hero.segment.rsc')?.groups?.rscsuff
    ).toBe('.segments/hero.segment.rsc');
    expect(regex.test('/about/extra')).toBe(false);
    expect(regex.test('/about-us')).toBe(false);
    expect(rewrites[0].dest).toBe('/company/about$rscsuff');
    expect(rewrites[0].headers).toEqual({
      'x-nextjs-rewritten-path': '/company/about',
    });
  });

  it('does not mutate external http/https afterFiles rewrites', () => {
    const rewrites: RouteWithSrc[] = [
      {
        src: '^/api-proxy(?:/((?:[^/]+?)(?:/(?:[^/]+?))*))?(?:\\/)?$',
        dest: 'https://api.example.com/$1',
      },
      {
        src: '^/legacy(?:/(.*))?(?:\\/)?$',
        dest: 'http://legacy.example.com/$1',
      },
    ];

    const original = rewrites.map((r) => ({ ...r }));

    modifyWithRewriteHeaders(rewrites, {
      isAfterFilesRewrite: true,
      shouldHandleSegmentPrefetches: true,
    });

    expect(rewrites).toEqual(original);
  });

  it('inserts rscsuff before #hash when dest has a fragment without query', () => {
    const rewrites: RouteWithSrc[] = [
      { src: '^/docs(?:\\/)?$', dest: '/guide#intro' },
      { src: '^/docs-query(?:\\/)?$', dest: '/guide?tab=1#intro' },
    ];

    modifyWithRewriteHeaders(rewrites, {
      isAfterFilesRewrite: true,
      shouldHandleSegmentPrefetches: false,
    });

    expect(rewrites[0].dest).toBe('/guide$rscsuff#intro');
    expect(rewrites[1].dest).toBe('/guide$rscsuff?tab=1#intro');
  });

  it('does not append $rscsuff when rewrite.src does not match the trailing slash pattern', () => {
    const rewrites: RouteWithSrc[] = [
      { src: '^/custom/(.+)$', dest: '/target/$1' },
    ];

    modifyWithRewriteHeaders(rewrites, {
      isAfterFilesRewrite: true,
      shouldHandleSegmentPrefetches: true,
    });

    expect(rewrites[0].src).toBe('^/custom/(.+)$');
    expect(rewrites[0].dest).toBe('/target/$1');
    expect(rewrites[0].headers).toEqual({
      'x-nextjs-rewritten-path': '/target/$1',
    });
  });

  it('preserves trailing slash regex variants and end anchor', () => {
    const rewrites: RouteWithSrc[] = [
      { src: '^/pricing\\/(?:\\/)?$', dest: '/plans' },
    ];

    modifyWithRewriteHeaders(rewrites, {
      isAfterFilesRewrite: true,
      shouldHandleSegmentPrefetches: false,
    });

    const src = rewrites[0].src;
    expect(src).toBeDefined();
    const regex = new RegExp(src ?? '');
    expect(regex.test('/pricing')).toBe(true);
    expect(regex.test('/pricing/')).toBe(true);
    expect(regex.exec('/pricing.rsc')?.groups?.rscsuff).toBe('.rsc');
    expect(regex.test('/pricing/enterprise')).toBe(false);
    expect(rewrites[0].dest).toBe('/plans$rscsuff');
  });

  it('leaves beforeFiles and fallback rewrites untouched when isAfterFilesRewrite is false', () => {
    const rewrites: RouteWithSrc[] = [
      { src: '^/about(?:\\/)?$', dest: '/company/about' },
    ];

    modifyWithRewriteHeaders(rewrites, {
      isAfterFilesRewrite: false,
      shouldHandleSegmentPrefetches: true,
    });

    expect(rewrites[0].src).toBe('^/about(?:\\/)?$');
    expect(rewrites[0].dest).toBe('/company/about');
    expect(rewrites[0].headers).toEqual({
      'x-nextjs-rewritten-path': '/company/about',
    });
  });
});
