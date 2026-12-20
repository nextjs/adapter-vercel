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
            ctx: {
              waitUntil?: (promise: Promise<unknown>) => void;
              requestMeta: { relativeProjectDir: string };
            }
          ) => Promise<Response>;

          type LoadedMiddlewareModule =
            | MiddlewareHandler
            | { handler?: MiddlewareHandler };

          const middlewareModulePath = `./${path.posix.join(relativeDistDir, 'server', 'middleware.js')}`;
          let cachedMiddlewareModule: LoadedMiddlewareModule | undefined;

          // Every request to this function runs the proxy, so load it while
          // the function initializes instead of during the first request.
          // Errors are left to the request, which loads it again and reports
          // them.
          try {
            Promise.resolve(require(middlewareModulePath)).catch(() => {});
          } catch (_) {}

          return async function handler(request: Request): Promise<Response> {
            let middlewareHandler: MiddlewareHandler;
            if (cachedMiddlewareModule) {
              middlewareHandler = ((
                cachedMiddlewareModule as { handler?: MiddlewareHandler }
              ).handler || cachedMiddlewareModule) as MiddlewareHandler;
            } else {
              const loaded = require(middlewareModulePath);
              const then =
                loaded !== null &&
                (typeof loaded === 'object' || typeof loaded === 'function')
                  ? loaded.then
                  : undefined;
              const resolved = (
                typeof then === 'function'
                  ? await new Promise((resolve, reject) => {
                      then.call(loaded, resolve, reject);
                    })
                  : loaded
              ) as LoadedMiddlewareModule;
              const resolvedHandler = ((
                resolved as { handler?: MiddlewareHandler }
              ).handler || resolved) as MiddlewareHandler;
              if (typeof resolvedHandler === 'function') {
                cachedMiddlewareModule = resolved;
              }
              middlewareHandler = resolvedHandler;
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
            staticRoutes: staticRoutesRaw,
            i18n,
          } = require(
            `./${path.posix.join(relativeDistDir, 'routes-manifest.json')}`
          ) as RoutesManifest;

          const dynamicRoutes = dynamicRoutesRaw.map((item) => {
            return {
              ...item,
              namedRegex: new RegExp(item.namedRegex || item.regex),
            };
          });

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

          const exactRouteMap = new Map<string, string>();
          let rootStaticRoute: (typeof staticRoutesRaw)[number] | undefined;
          for (const route of staticRoutesRaw) {
            if (!rootStaticRoute && route.page === '/') {
              rootStaticRoute = route;
            }
            if (!exactRouteMap.has(route.page)) {
              exactRouteMap.set(
                route.page,
                inversedAppRoutesManifest[route.page] || route.page
              );
            }
          }
          for (const route of dynamicRoutes) {
            if (!exactRouteMap.has(route.page)) {
              exactRouteMap.set(
                route.page,
                inversedAppRoutesManifest[route.page] || route.page
              );
            }
          }

          // Build fallback-false Sets lazily per route page so cold starts on
          // unrelated functions don't pay for the app-wide map.
          const prerenderFallbackFalseSets = new Map<
            string,
            Set<string> | null
          >();

          function getPrerenderFallbackFalseSet(
            routePage: string
          ): Set<string> | null {
            let fallbackFalseSet = prerenderFallbackFalseSets.get(routePage);
            if (fallbackFalseSet === undefined) {
              const paths =
                prerenderFallbackFalseMap &&
                Object.hasOwn(prerenderFallbackFalseMap, routePage)
                  ? prerenderFallbackFalseMap[routePage]
                  : undefined;
              fallbackFalseSet = Array.isArray(paths) ? new Set(paths) : null;
              prerenderFallbackFalseSets.set(routePage, fallbackFalseSet);
            }
            return fallbackFalseSet;
          }

          const i18nLocales = i18n?.locales ? [...i18n.locales] : undefined;
          const lowercasedLocales = i18nLocales?.map((locale) =>
            locale.toLowerCase()
          );

          function normalizeLocalePath(pathname: string): {
            pathname: string;
            locale?: string;
          } {
            // If locales is undefined, return the pathname as is.
            if (!i18nLocales || !lowercasedLocales) return { pathname };

            // The first segment will be empty, because it has a leading `/`. If
            // there is no further segment, there is no locale (or it's the default).
            const segments = pathname.split('/', 2);
            if (!segments[1]) return { pathname };

            // The second segment will contain the locale part if any.
            const segment = segments[1].toLowerCase();

            // See if the segment matches one of the locales. If it doesn't,
            // there is no locale (or it's the default).
            const index = lowercasedLocales.indexOf(segment);
            if (index < 0) return { pathname };

            // Return the case-sensitive locale.
            const detectedLocale = i18nLocales[index];
            // Remove the `/${locale}` part of the pathname.
            pathname = pathname.slice(detectedLocale.length + 1) || '/';

            return { pathname, locale: detectedLocale };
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

          const segmentRscSuffixRegex = /\.segments(\/.*)\.segment\.rsc$/;
          const rscSuffixRegex = /\.rsc$/;

          type MatchedRoute = {
            page: string;
            routeKeys?: Record<string, string>;
          };

          function matchUrlToPage(urlPathname: string): {
            matchedPathname: string;
            locale?: string;
            matches?: RegExpMatchArray | null;
            matchedRoute?: MatchedRoute;
            isMatched: boolean;
          } {
            // normalize first
            urlPathname = normalizeDataPath(urlPathname);

            if (urlPathname.endsWith('.rsc')) {
              urlPathname = urlPathname
                .replace(segmentRscSuffixRegex, '')
                .replace(rscSuffixRegex, '');
            }
            const urlPathnameWithLocale = urlPathname;
            const normalizeResult = normalizeLocalePath(urlPathname);
            urlPathname = normalizeResult.pathname;
            if (
              urlPathname.length > 1 &&
              urlPathname.charCodeAt(urlPathname.length - 1) === 47
            ) {
              urlPathname = urlPathname.slice(0, -1);
            } else if (!urlPathname) {
              urlPathname = '/';
            }

            // attempt matching literal page first in O(1)
            const exactMatch = exactRouteMap.get(urlPathname);
            if (exactMatch !== undefined) {
              return {
                matchedPathname: exactMatch,
                locale: normalizeResult.locale,
                isMatched: true,
              };
            }

            // Static routes only match literally (already checked in
            // exactRouteMap), except `/index` matching `/`.
            if (urlPathname === '/index' && rootStaticRoute) {
              const fallbackFalseSet = getPrerenderFallbackFalseSet(
                rootStaticRoute.page
              );
              if (
                !fallbackFalseSet ||
                fallbackFalseSet.has(urlPathname) ||
                fallbackFalseSet.has(urlPathnameWithLocale)
              ) {
                return {
                  matchedPathname:
                    inversedAppRoutesManifest[rootStaticRoute.page] ||
                    rootStaticRoute.page,
                  locale: normalizeResult.locale,
                  matches: null,
                  matchedRoute: rootStaticRoute,
                  isMatched: true,
                };
              }
            }

            // check dynamic routes considering fallback false entries
            for (const route of dynamicRoutes) {
              const matches = urlPathname.match(route.namedRegex);
              if (
                matches ||
                (urlPathname === '/index' && route.namedRegex.test('/'))
              ) {
                const fallbackFalseSet = getPrerenderFallbackFalseSet(
                  route.page
                );

                // if this matches a dynamic route that uses fallback: false
                // but the route isn't included we don't consider it match
                // and continue matching
                if (
                  fallbackFalseSet &&
                  !(
                    fallbackFalseSet.has(urlPathname) ||
                    fallbackFalseSet.has(urlPathnameWithLocale)
                  )
                ) {
                  continue;
                }

                return {
                  matchedPathname:
                    inversedAppRoutesManifest[route.page] || route.page,
                  locale: normalizeResult.locale,
                  matches,
                  matchedRoute: route,
                  isMatched: true,
                };
              }
            }

            // we should have matched above but if not return back
            return {
              matchedPathname:
                inversedAppRoutesManifest[urlPathname] || urlPathname,
              locale: normalizeResult.locale,
              isMatched: false,
            };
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
              let mod:
                | undefined
                | {
                    handler: (
                      req: IncomingMessage,
                      res: ServerResponse,
                      ctx: {
                        // oxlint-disable-next-line typescript/no-explicit-any -- The runtime accepts any promise value.
                        waitUntil?: (prom: Promise<any>) => void;
                      }
                    ) => Promise<void>;
                  };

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

          const utf8Decoder = new TextDecoder('utf-8');

          function fixMojibake(input: string): string {
            let hasNonAscii = false;
            for (let i = 0; i < input.length; i++) {
              if (input.charCodeAt(i) >= 0x80) {
                hasNonAscii = true;
                break;
              }
            }
            if (!hasNonAscii) return input;

            // Convert each character's char code to a byte
            const bytes = new Uint8Array(input.length);
            for (let i = 0; i < input.length; i++) {
              bytes[i] = input.charCodeAt(i);
            }

            // Decode the bytes as proper UTF-8
            return utf8Decoder.decode(bytes);
          }

          type LoadedRouteModule = {
            handler: (
              req: import('http').IncomingMessage,
              res: import('http').ServerResponse,
              ctx: {
                waitUntil?: (promise: Promise<unknown>) => void;
                requestMeta: Record<string, unknown>;
              }
            ) => Promise<void>;
          };

          const loadedModules = new Map<string, LoadedRouteModule>();

          function isOptionalCatchallTemplateCapture(
            matchedRoute: MatchedRoute | undefined,
            matchKey: string,
            matchValue: string
          ): boolean {
            if (!matchedRoute) {
              return false;
            }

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
              const {
                matchedPathname: page,
                locale,
                matches,
                matchedRoute,
                isMatched,
              } = matchUrlToPage(urlPathname);
              let addedMatchesToUrl = false;

              // Apply matches recovered from a rewritten pathname to the query.
              // An unresolved optional catch-all in a partial fallback pathname
              // is the route template, not request data.
              for (const matchKey in matches?.groups || {}) {
                const matchValue = matches?.groups?.[matchKey];
                if (!parsedUrl.searchParams.has(matchKey) && matchValue) {
                  if (
                    isOptionalCatchallTemplateCapture(
                      matchedRoute,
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

              let mod = isMatched ? loadedModules.get(page) : undefined;
              if (!mod) {
                const isAppDir =
                  page.endsWith('/page') || page.endsWith('/route');
                const loaded = require(
                  './' +
                    path.posix.join(
                      relativeDistDir,
                      'server',
                      isAppDir ? 'app' : 'pages',
                      `${page === '/' ? 'index' : page}.js`
                    )
                );
                const then =
                  loaded !== null &&
                  (typeof loaded === 'object' || typeof loaded === 'function')
                    ? loaded.then
                    : undefined;
                const resolved = (
                  typeof then === 'function'
                    ? await new Promise((resolve, reject) => {
                        then.call(loaded, resolve, reject);
                      })
                    : loaded
                ) as LoadedRouteModule;
                if (
                  isMatched &&
                  resolved &&
                  typeof resolved.handler === 'function'
                ) {
                  loadedModules.set(page, resolved);
                }
                mod = resolved;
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
