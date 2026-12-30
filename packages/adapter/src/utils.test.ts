import type { NextConfig } from 'next';
import { describe, expect, it } from 'vitest';
import { getImagesConfig } from './utils';

describe('getImagesConfig', () => {
  it('returns undefined when images.unoptimized is true', () => {
    const config: NextConfig = {
      images: {
        unoptimized: true,
        domains: ['example.com'],
        deviceSizes: [640, 1080],
      },
    };

    expect(getImagesConfig(config)).toBeUndefined();
  });

  it('returns undefined when images.unoptimized is true with default loader', () => {
    const config: NextConfig = {
      images: {
        loader: 'default',
        unoptimized: true,
      },
    };

    expect(getImagesConfig(config)).toBeUndefined();
  });

  it.each(['custom', 'imgix', 'cloudinary', 'akamai'] as const)(
    'returns undefined when images.loader is %s',
    (loader) => {
      const config: NextConfig = {
        images: {
          loader,
          unoptimized: false,
          domains: ['cdn.example.com'],
        },
      };

      expect(getImagesConfig(config)).toBeUndefined();
    }
  );

  it('returns images config when images.loader is default and unoptimized is false', () => {
    const config: NextConfig = {
      images: {
        loader: 'default',
        unoptimized: false,
        imageSizes: [16, 32],
        deviceSizes: [640, 1080],
        domains: ['example.com'],
        qualities: [75],
        minimumCacheTTL: 60,
        formats: ['image/webp'],
        remotePatterns: [
          {
            protocol: 'https',
            hostname: 'cdn.example.com',
            pathname: '/images/**',
          },
        ],
        localPatterns: [
          {
            pathname: '/assets/**',
            search: '',
          },
        ],
        dangerouslyAllowSVG: true,
        contentSecurityPolicy: "default-src 'self'",
        contentDispositionType: 'inline',
      },
    };

    const result = getImagesConfig(config);
    expect(result).toBeDefined();
    expect(result?.sizes).toEqual([16, 32, 640, 1080]);
    expect(result?.domains).toEqual(['example.com']);
    expect(result?.qualities).toEqual([75]);
    expect(result?.minimumCacheTTL).toBe(60);
    expect(result?.formats).toEqual(['image/webp']);
    expect(result?.remotePatterns).toHaveLength(1);
    expect(result?.remotePatterns?.[0].protocol).toBe('https');
    expect(result?.localPatterns).toHaveLength(1);
    expect(result?.dangerouslyAllowSVG).toBe(true);
    expect(result?.contentSecurityPolicy).toBe("default-src 'self'");
    expect(result?.contentDispositionType).toBe('inline');
  });

  it('returns images config when images.loader is omitted', () => {
    const config: NextConfig = {
      images: {
        deviceSizes: [640],
        domains: ['example.com'],
      },
    };

    const result = getImagesConfig(config);
    expect(result).toBeDefined();
    expect(result?.sizes).toEqual([640]);
    expect(result?.domains).toEqual(['example.com']);
  });

  it('returns default empty images config when config.images is omitted', () => {
    expect(getImagesConfig({})).toEqual({
      localPatterns: undefined,
      remotePatterns: [],
      sizes: [],
      domains: [],
      qualities: undefined,
      minimumCacheTTL: undefined,
      formats: undefined,
      dangerouslyAllowSVG: undefined,
      contentSecurityPolicy: undefined,
      contentDispositionType: undefined,
    });
  });
});
