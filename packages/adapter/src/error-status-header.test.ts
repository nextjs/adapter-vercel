import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { RouteWithSrc } from '@vercel/routing-utils';
import type { NextAdapter } from 'next';
import { expect, it } from 'vitest';
import adapter from './index';

type BuildContext = Parameters<NonNullable<NextAdapter['onBuildComplete']>>[0];

it.each([
  { localized: false, custom500: false, destinations: ['/base/_error'] },
  { localized: false, custom500: true, destinations: ['/base/500'] },
  { localized: true, custom500: false, destinations: ['/base/_error'] },
  {
    localized: true,
    custom500: true,
    destinations: ['/base/$nextLocale/500', '/base/en/500'],
  },
])(
  'emits the legacy status header only on 500 fallback rules ($destinations)',
  async ({ localized, custom500, destinations }) => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), 'adapter-error-status-')
    );
    try {
      const distDir = path.join(root, '.next');
      await fs.mkdir(path.join(distDir, 'output/static/base/_next/static'), {
        recursive: true,
      });
      await fs.writeFile(path.join(distDir, 'routes-manifest.json'), '{}');
      const filePath = path.join(distDir, '500.html');
      await fs.writeFile(filePath, 'Custom 500');
      const context = {
        projectDir: root,
        repoRoot: root,
        distDir,
        buildId: 'test',
        nextVersion: '16.4.6',
        config: {
          basePath: '/base',
          ...(localized
            ? { i18n: { defaultLocale: 'en', locales: ['en', 'de'] } }
            : {}),
        },
        outputs: {
          pages: [],
          pagesApi: [],
          appPages: [],
          appRoutes: [],
          prerenders: [],
          staticFiles: custom500
            ? [
                {
                  type: 'STATIC_FILE',
                  id: '/500',
                  pathname: '/base/500',
                  filePath,
                },
              ]
            : [],
        },
        routing: {
          beforeMiddleware: [],
          beforeFiles: [],
          afterFiles: [],
          fallback: [],
          dynamicRoutes: [],
          onMatch: [],
          rsc: {},
        },
      } as unknown as BuildContext;
      if (!adapter.onBuildComplete) throw new Error('Expected build hook');
      await adapter.onBuildComplete(context);
      const { routes } = JSON.parse(
        await fs.readFile(path.join(distDir, 'output', 'config.json'), 'utf8')
      );
      const errorRules = routes.slice(
        routes.findIndex(
          (route: { handle?: string }) => route.handle === 'error'
        ) + 1
      ) as RouteWithSrc[];
      expect(
        errorRules
          .filter((route) => route.status === 500)
          .map((route) => route.dest)
      ).toEqual(destinations);
      expect(
        routes.filter(
          (route: RouteWithSrc) =>
            route.headers?.['x-next-error-status'] !== undefined
        )
      ).toEqual(
        errorRules
          .filter((route) => route.status === 500)
          .map((route) => ({
            ...route,
            headers: { ...route.headers, 'x-next-error-status': '500' },
          }))
      );
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  }
);
