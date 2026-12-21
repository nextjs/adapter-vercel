/**
 * NOTE: THIS FILE CANNOT USE IMPORTS OUTSIDE OF THE FUNCTION
 * AS IT NEEDS TO BE STRINGIFIED entirely together
 */
import type { IncomingMessage, ServerResponse } from 'http';
import type { NextConfig } from 'next';
import type { RoutesManifest } from 'next/dist/build';

export const getHandlerSource = (ctx: {
  // relative to launcher file
  projectRelativeDistDir: string;
  prerenderFallbackFalseMap: Record<string, string[]>;
  isMiddleware?: boolean;
  nextConfig?: NextConfig;
  nextEnvLoaderPathRelativeToProjectDir?: string;
}) =>
  `
  process.env.NODE_ENV = 'production';
  process.chdir(__dirname);

  require('next/setup-node-env');

  if (process.env.__PRIVATE_NEXT_ENV_LOADER_PATH) {
    const { loadEnvConfig } = require(
      './' + process.env.__PRIVATE_NEXT_ENV_LOADER_PATH
    );
    loadEnvConfig('.', process.env.NODE_ENV === 'development');
  }

  // Default NEXT_DEPLOYMENT_ID for Skew Protection when the platform did not
  // inject it (e.g. services deployments).
  if (
    process.env.VERCEL_SKEW_PROTECTION_ENABLED === '1' &&
    process.env.VERCEL_DEPLOYMENT_ID &&
    !process.env.NEXT_DEPLOYMENT_ID
  ) {
    process.env.NEXT_DEPLOYMENT_ID = process.env.VERCEL_DEPLOYMENT_ID;
  }

  const _n_handler = (${
    ctx.isMiddleware
      ? () => {
          const path = require('path') as typeof import('path');
          const relativeDistDir = process.env
            .__PRIVATE_RELATIVE_DIST_DIR as string;

          type Context = {
            waitUntil?: (promise: Promise<unknown>) => void;
            headers?: Record<string, string>;
          };

          const SYMBOL_FOR_REQ_CONTEXT = Symbol.for('@vercel/request-context');

          function getRequestContext(): Context {
            const fromSymbol: typeof globalThis & {
              [SYMBOL_FOR_REQ_CONTEXT]?: { get?: () => Context };
            } = globalThis;
            return fromSymbol[SYMBOL_FOR_REQ_CONTEXT]?.get?.() ?? {};
          }

          type MiddlewareHandler = (
            request: Request,
            ctx: Context & { requestMeta: { relativeProjectDir: string } }
          ) => Promise<Response>;

          const middlewareModulePath = `./${path.posix.join(relativeDistDir, 'server', 'middleware.js')}`;
          let cachedMiddlewareModule:
            | MiddlewareHandler
            | { handler: MiddlewareHandler }
            | undefined;

          // Every request to this function runs the proxy, so load it while
          // the function initializes instead of during the first request.
          // Errors are left to the request, which loads it again and reports
          // them.
          try {
            Promise.resolve(require(middlewareModulePath)).catch(() => {});
          } catch (_) {}

          return async function handler(request: Request): Promise<Response> {
            const mod =
              cachedMiddlewareModule ?? (await require(middlewareModulePath));
            const middlewareHandler: MiddlewareHandler = mod.handler || mod;
            // Cache the module, not the handler: its exports can change.
            if (
              !cachedMiddlewareModule &&
              typeof middlewareHandler === 'function'
            ) {
              cachedMiddlewareModule = mod;
            }

            const context = getRequestContext();
            const response = await middlewareHandler(request, {
              waitUntil: context.waitUntil,
              requestMeta: {
                // we use '.' for relative project dir since we process.chdir
                // to the same directory as the handler file so everything is
                // relative to that/project dir
                relativeProjectDir: '.',
              },
            });
            return response;
          };
        }
      : (() => {
          const path = require('path') as typeof import('path');
          const relativeDistDir = process.env
            .__PRIVATE_RELATIVE_DIST_DIR as string;
          const prerenderFallbackFalseMap = process.env
            .__PRIVATE_PRERENDER_FALLBACK_MAP as unknown as Record<
            string,
            string[]
          >;
          const basePath = process.env.__PRIVATE_BASE_PATH as string;

          // - we need to process dynamic routes for matching
          // - we need to normalize _next/data, .rsc, segment prefetch to match
          // - we need this handler to be deterministic for all lambdas so it
          // can allow function de-duping
          // - we do not need to handle rewrites as matched-path comes after

          // we use the routes from the manifest as it is filtered to
          // only include the dynamic routes in that specific
          // function after de-duping at infra level
          const {
            dynamicRoutes: dynamicRoutesRaw,
            staticRoutes,
            i18n,
          } = require(
            `./${path.posix.join(relativeDistDir, 'routes-manifest.json')}`
          ) as RoutesManifest;

          type RouteModule = {
            handler: (
              req: IncomingMessage,
              res: ServerResponse,
              ctx: {
                waitUntil?: (promise: Promise<unknown>) => void;
                requestMeta?: Record<string, unknown>;
              }
            ) => Promise<void>;
          };

          type Route = {
            page: string;
            routeKeys?: Record<string, string>;
            prerenderedPaths?: Set<string>;
            module?: RouteModule;
          };

          // Literal paths (including dynamic templates) take precedence over
          // regex matches. Only dynamic routes need a regex.
          const exactRoutes = new Map<string, Route>();
          for (const { page } of staticRoutes) {
            exactRoutes.set(page, { page });
          }
          const staticRoot = exactRoutes.get('/');
          const dynamicRoutes = dynamicRoutesRaw.map(
            ({ page, routeKeys, namedRegex, regex }) => ({
              page,
              routeKeys,
              namedRegex: new RegExp(namedRegex || regex),
            })
          );
          for (const route of dynamicRoutes) {
            if (!exactRoutes.has(route.page)) {
              exactRoutes.set(route.page, route);
            }
          }

          // maps un-normalized to normalized app path
          // e.g. /hello/(foo)/page -> /hello
          let appPathRoutesManifest = {} as Record<string, string>;

          try {
            appPathRoutesManifest = require(
              './' +
                path.posix.join(
                  relativeDistDir,
                  'app-path-routes-manifest.json'
                )
            ) as Record<string, string>;
          } catch (_) {}

          const inversedAppRoutesManifest = Object.entries(
            appPathRoutesManifest
          ).reduce(
            (manifest, [originalKey, normalizedKey]) => {
              manifest[normalizedKey] = originalKey;
              return manifest;
            },
            {} as Record<string, string>
          );

          const locales =
            i18n?.locales &&
            new Map(
              i18n.locales.map((locale) => [locale.toLowerCase(), locale])
            );

          function isAllowedPath(
            route: Route,
            pathname: string,
            withLocale: string
          ) {
            if (!Object.hasOwn(prerenderFallbackFalseMap, route.page)) {
              return true;
            }
            const paths = prerenderFallbackFalseMap[route.page];
            if (!Array.isArray(paths)) return true;

            // Only index fallback: false paths for routes this function serves.
            route.prerenderedPaths ??= new Set(paths);
            return (
              route.prerenderedPaths.has(pathname) ||
              route.prerenderedPaths.has(withLocale)
            );
          }

          function normalizeDataPath(pathname: string) {
            if (!(pathname || '/').startsWith('/_next/data')) {
              return pathname;
            }
            pathname = pathname
              .replace(/\/_next\/data\/[^/]{1,}/, '')
              .replace(/\.json$/, '');

            if (pathname === '/index') {
              return '/';
            }
            return pathname;
          }

          function matchUrlToPage(pathname: string): {
            route: Route;
            locale?: string;
            matches?: RegExpMatchArray | null;
          } {
            pathname = normalizeDataPath(pathname);
            if (pathname.endsWith('.rsc')) {
              pathname = pathname
                .replace(/\.segments\/.*\.segment\.rsc$/, '')
                .replace(/\.rsc$/, '');
            }

            const withLocale = pathname;
            const locale = locales?.get(
              pathname.split('/', 2)[1]?.toLowerCase()
            );
            if (locale) pathname = pathname.slice(locale.length + 1);
            pathname = pathname.replace(/\/$/, '') || '/';

            const exact = exactRoutes.get(pathname);
            if (exact) return { route: exact, locale };

            // A literal /index wins over the root alias, which in turn wins
            // over dynamic routes.
            if (
              pathname === '/index' &&
              staticRoot &&
              isAllowedPath(staticRoot, pathname, withLocale)
            ) {
              return { route: staticRoot, locale };
            }

            for (const route of dynamicRoutes) {
              const matches = pathname.match(route.namedRegex);
              const matchesRoot =
                pathname === '/index' && route.namedRegex.test('/');
              if (
                (matches || matchesRoot) &&
                isAllowedPath(route, pathname, withLocale)
              ) {
                return { route, matches, locale };
              }
            }

            // Never retain a cache entry for a request-supplied fallback path.
            return { route: { page: pathname }, locale };
          }

          type Context = {
            waitUntil?: (promise: Promise<unknown>) => void;
            headers?: Record<string, string>;
          };

          const SYMBOL_FOR_REQ_CONTEXT = Symbol.for('@vercel/request-context');

          function getRequestContext(): Context {
            const fromSymbol: typeof globalThis & {
              [SYMBOL_FOR_REQ_CONTEXT]?: { get?: () => Context };
            } = globalThis;
            return fromSymbol[SYMBOL_FOR_REQ_CONTEXT]?.get?.() ?? {};
          }

          const RouterServerContextSymbol = Symbol.for(
            '@next/router-server-methods'
          );

          type RouterServerContext = Record<
            string,
            {
              // revalidate function to bypass going through network
              // to invoke revalidate request (uses mocked req/res)
              // function to render the 404 page
              render404?: (
                req: IncomingMessage,
                res: ServerResponse
              ) => Promise<void>;
            }
          >;

          const routerServerGlobal = globalThis as typeof globalThis & {
            [RouterServerContextSymbol]?: RouterServerContext;
          };
          if (!routerServerGlobal[RouterServerContextSymbol]) {
            routerServerGlobal[RouterServerContextSymbol] = {};
          }

          routerServerGlobal[RouterServerContextSymbol]['.'] = {
            async render404(req, res) {
              let mod: RouteModule | undefined;

              try {
                try {
                  mod = await require(
                    './' +
                      path.posix.join(
                        relativeDistDir,
                        'server',
                        'app',
                        `_not-found`,
                        'page.js'
                      )
                  );
                } catch {}

                if (!mod) {
                  mod = await require(
                    './' +
                      path.posix.join(
                        relativeDistDir,
                        'server',
                        'pages',
                        `404.js`
                      )
                  );
                }
              } catch (_) {
                mod = await require(
                  './' +
                    path.posix.join(
                      relativeDistDir,
                      'server',
                      'pages',
                      `_error.js`
                    )
                );
              }
              res.statusCode = 404;

              if (mod) {
                await mod.handler(req, res, {
                  waitUntil: getRequestContext().waitUntil,
                });
              } else {
                res.end('This page could not be found');
              }
            },
          };

          const utf8Decoder = new TextDecoder();
          const nonAscii = /\P{ASCII}/u;

          function fixMojibake(input: string): string {
            // Node reads header bytes as Latin-1, but matched paths are UTF-8.
            return nonAscii.test(input)
              ? utf8Decoder.decode(Buffer.from(input, 'latin1'))
              : input;
          }

          function isOptionalCatchallTemplateCapture(
            matchedRoute: Route,
            matchKey: string,
            matchValue: string
          ): boolean {
            const prefixedParamName =
              matchedRoute.routeKeys?.[matchKey] ?? matchKey;
            const paramName = prefixedParamName.startsWith('nxtP')
              ? prefixedParamName.slice(4)
              : prefixedParamName;
            const placeholder = `[[...${paramName}]]`;

            return (
              matchValue === placeholder &&
              matchedRoute.page.split('/').includes(placeholder)
            );
          }

          return async function handler(
            req: import('http').IncomingMessage,
            res: import('http').ServerResponse,
            internalMetadata: Record<string, unknown>
          ) {
            try {
              const parsedUrl = new URL(req.url || '/', 'http://n');
              const initURL = `https://${req.headers.host || 'localhost'}${parsedUrl.pathname}${parsedUrl.search}`;

              let urlPathname =
                typeof req.headers['x-matched-path'] === 'string'
                  ? fixMojibake(req.headers['x-matched-path'])
                  : undefined;

              if (typeof urlPathname !== 'string') {
                urlPathname = parsedUrl.pathname || '/';

                // Routing sets x-matched-path without the basePath. Requests
                // that skip routing and target the function directly (such as
                // queue trigger callbacks) arrive without the header, and
                // their URL still carries the basePath, which the page lookup
                // below must not see.
                if (
                  basePath &&
                  (urlPathname === basePath ||
                    urlPathname.startsWith(`${basePath}/`))
                ) {
                  urlPathname = urlPathname.slice(basePath.length) || '/';
                }
              }
              const { route, locale, matches } = matchUrlToPage(urlPathname);
              let addedMatchesToUrl = false;

              // Apply matches recovered from a rewritten pathname to the query.
              // An unresolved optional catch-all in a partial fallback pathname
              // is the route template, not request data.
              for (const matchKey in matches?.groups || {}) {
                const matchValue = matches?.groups?.[matchKey];
                if (!parsedUrl.searchParams.has(matchKey) && matchValue) {
                  if (
                    isOptionalCatchallTemplateCapture(
                      route,
                      matchKey,
                      matchValue
                    )
                  ) {
                    continue;
                  }
                  parsedUrl.searchParams.set(matchKey, matchValue);
                  addedMatchesToUrl = true;
                }
              }
              if (addedMatchesToUrl) {
                req.url = `${parsedUrl.pathname}${parsedUrl.searchParams.size > 0 ? '?' : ''}${parsedUrl.searchParams.toString()}`;
              }

              let mod = route.module;
              if (!mod) {
                const page =
                  inversedAppRoutesManifest[route.page] || route.page;
                const isAppDir =
                  page.endsWith('/page') || page.endsWith('/route');
                const modulePath = path.posix.join(
                  relativeDistDir,
                  'server',
                  isAppDir ? 'app' : 'pages',
                  `${page === '/' ? 'index' : page}.js`
                );
                mod = (await require(`./${modulePath}`)) as RouteModule;
                if (typeof mod?.handler === 'function') route.module = mod;
              }

              await mod.handler(req, res, {
                waitUntil: getRequestContext().waitUntil,
                requestMeta: {
                  ...internalMetadata,
                  minimalMode: true,
                  // we use '.' for relative project dir since we process.chdir
                  // to the same directory as the handler file so everything is
                  // relative to that/project dir
                  relativeProjectDir: '.',
                  locale,
                  initURL,
                },
              });
            } catch (error) {
              console.error(`Failed to handle ${req.url}`, error);

              // re-throw the error to allow global handler to decide
              // how to handle
              throw error;
            }
          };
        }).toString()
  })()

  module.exports = _n_handler

  ${
    ctx.isMiddleware
      ? ''
      : `
    module.exports.getRequestHandlerWithMetadata = (metadata) => {
      return (req, res) => _n_handler(req, res, metadata)
    }
  `
  }

  `
    .replaceAll(
      'process.env.__PRIVATE_RELATIVE_DIST_DIR',
      `"${ctx.projectRelativeDistDir}"`
    )
    .replaceAll(
      'process.env.__PRIVATE_PRERENDER_FALLBACK_MAP',
      JSON.stringify(ctx.prerenderFallbackFalseMap)
    )
    .replaceAll(
      'process.env.__PRIVATE_BASE_PATH',
      JSON.stringify(ctx.nextConfig?.basePath || '')
    )
    .replaceAll(
      'process.env.__PRIVATE_NEXT_CONFIG',
      JSON.stringify(ctx.nextConfig)
    )
    .replaceAll(
      'process.env.__PRIVATE_NEXT_ENV_LOADER_PATH',
      JSON.stringify(ctx.nextEnvLoaderPathRelativeToProjectDir || '')
    );
