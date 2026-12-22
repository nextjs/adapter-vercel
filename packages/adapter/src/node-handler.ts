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

          const middlewareModulePath = `./${path.posix.join(relativeDistDir, 'server', 'middleware.js')}`;

          // Every request to this function runs the proxy, so load it while
          // the function initializes instead of during the first request.
          // Errors are left to the request, which loads it again and reports
          // them.
          try {
            Promise.resolve(require(middlewareModulePath)).catch(() => {});
          } catch (_) {}

          return async function handler(request: Request): Promise<Response> {
            let middlewareHandler = await require(middlewareModulePath);
            middlewareHandler = middlewareHandler.handler || middlewareHandler;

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

          const dynamicRoutes = dynamicRoutesRaw.map((item) => {
            const resolvedPage =
              inversedAppRoutesManifest[item.page] || item.page;
            const isAppDir =
              resolvedPage.endsWith('/page') || resolvedPage.endsWith('/route');
            const modulePath =
              './' +
              path.posix.join(
                relativeDistDir,
                'server',
                isAppDir ? 'app' : 'pages',
                `${resolvedPage === '/' ? 'index' : resolvedPage}.js`
              );
            const fallbackEntries = prerenderFallbackFalseMap[item.page];
            return {
              ...item,
              namedRegex: new RegExp(item.namedRegex || item.regex),
              resolvedPage,
              modulePath,
              fallbackFalseSet: fallbackEntries
                ? new Set(fallbackEntries)
                : undefined,
            };
          });

          // Bucket dynamic routes by static two-segment prefix (e.g. "api/items")
          // and one-segment prefix (e.g. "api") so dynamic lookups avoid scanning
          // unrelated routes.
          const dynamicRoutesByTwoSegments = new Map<
            string,
            typeof dynamicRoutes
          >();
          const dynamicRoutesByFirstSegment = new Map<
            string,
            typeof dynamicRoutes
          >();
          const wildcardDynamicRoutes: typeof dynamicRoutes = [];
          const isStaticSeg = (seg: string | undefined): seg is string =>
            Boolean(
              seg &&
              !seg.includes('[') &&
              !seg.includes('(') &&
              !seg.includes('*')
            );
          for (const route of dynamicRoutes) {
            const secondSlash = route.page.indexOf('/', 1);
            const firstSeg =
              secondSlash === -1
                ? route.page.slice(1)
                : route.page.slice(1, secondSlash);
            if (isStaticSeg(firstSeg)) {
              const thirdSlash =
                secondSlash === -1
                  ? -1
                  : route.page.indexOf('/', secondSlash + 1);
              const secondSeg =
                secondSlash === -1
                  ? undefined
                  : thirdSlash === -1
                    ? route.page.slice(secondSlash + 1)
                    : route.page.slice(secondSlash + 1, thirdSlash);
              if (isStaticSeg(secondSeg)) {
                const key = `${firstSeg}/${secondSeg}`;
                let bucket = dynamicRoutesByTwoSegments.get(key);
                if (!bucket) {
                  bucket = [];
                  dynamicRoutesByTwoSegments.set(key, bucket);
                }
                bucket.push(route);
              } else {
                let bucket = dynamicRoutesByFirstSegment.get(firstSeg);
                if (!bucket) {
                  bucket = [];
                  dynamicRoutesByFirstSegment.set(firstSeg, bucket);
                }
                bucket.push(route);
              }
            } else {
              wildcardDynamicRoutes.push(route);
            }
          }

          type ExactRouteEntry = {
            resolvedPage: string;
            modulePath: string;
          };
          const exactRouteMap = new Map<string, ExactRouteEntry>();
          for (const route of [...staticRoutesRaw, ...dynamicRoutesRaw]) {
            const resolvedPage =
              inversedAppRoutesManifest[route.page] || route.page;
            const isAppDir =
              resolvedPage.endsWith('/page') || resolvedPage.endsWith('/route');
            exactRouteMap.set(route.page, {
              resolvedPage,
              modulePath:
                './' +
                path.posix.join(
                  relativeDistDir,
                  'server',
                  isAppDir ? 'app' : 'pages',
                  `${resolvedPage === '/' ? 'index' : resolvedPage}.js`
                ),
            });
          }

          type LoadedRouteModule = {
            handler: (
              req: IncomingMessage,
              res: ServerResponse,
              ctx: Record<string, unknown>
            ) => Promise<unknown> | unknown;
          };

          const loadedModules = new Map<string, LoadedRouteModule>();
          const i18nLocales = i18n?.locales;
          const lowercasedLocales = i18nLocales
            ? i18nLocales.map((locale) => locale.toLowerCase())
            : undefined;
          const utf8Decoder = new TextDecoder('utf-8');
          const rscSegmentSuffixRegex = /\.segments(\/.*)\.segment\.rsc$/;

          function loadRouteModule(
            modulePath: string
          ): LoadedRouteModule | Promise<LoadedRouteModule> {
            const cached = loadedModules.get(modulePath);
            if (cached !== undefined) {
              return cached;
            }
            const mod = require(modulePath) as
              | LoadedRouteModule
              | Promise<LoadedRouteModule>;
            if (
              mod &&
              typeof (mod as Promise<LoadedRouteModule>).then === 'function'
            ) {
              return (mod as Promise<LoadedRouteModule>).then(
                (resolved: LoadedRouteModule) => {
                  loadedModules.set(modulePath, resolved);
                  return resolved;
                }
              );
            }
            const syncMod = mod as LoadedRouteModule;
            loadedModules.set(modulePath, syncMod);
            return syncMod;
          }

          function resolveModulePathForPage(page: string): string {
            const isAppDir = page.endsWith('/page') || page.endsWith('/route');
            return (
              './' +
              path.posix.join(
                relativeDistDir,
                'server',
                isAppDir ? 'app' : 'pages',
                `${page === '/' ? 'index' : page}.js`
              )
            );
          }

          function normalizeLocalePath(pathname: string): {
            pathname: string;
            locale?: string;
          } {
            if (!i18nLocales || !lowercasedLocales) return { pathname };

            const secondSlash = pathname.indexOf('/', 1);
            const rawSegment =
              secondSlash === -1
                ? pathname.slice(1)
                : pathname.slice(1, secondSlash);
            if (!rawSegment) return { pathname };

            const index = lowercasedLocales.indexOf(rawSegment.toLowerCase());
            if (index < 0) return { pathname };

            const detectedLocale = i18nLocales[index];
            pathname = pathname.slice(detectedLocale.length + 1) || '/';

            return { pathname, locale: detectedLocale };
          }

          function normalizeDataPath(pathname: string) {
            if (
              pathname.charCodeAt(1) !== 95 /* '_' */ ||
              !pathname.startsWith('/_next/data')
            ) {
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

          type MatchedRoute = {
            page: string;
            routeKeys?: Record<string, string>;
          };

          function matchUrlToPage(urlPathname: string): {
            matchedPathname: string;
            modulePath?: string;
            locale?: string;
            matches?: RegExpMatchArray | null;
            matchedRoute?: MatchedRoute;
          } {
            urlPathname = normalizeDataPath(urlPathname);

            if (urlPathname.endsWith('.rsc')) {
              if (urlPathname.endsWith('.segment.rsc')) {
                urlPathname = urlPathname.replace(rscSegmentSuffixRegex, '');
              } else {
                urlPathname = urlPathname.slice(0, -4);
              }
            }

            let locale: string | undefined;
            const urlPathnameWithLocale = urlPathname;
            if (i18nLocales) {
              const normalizeResult = normalizeLocalePath(urlPathname);
              urlPathname = normalizeResult.pathname;
              locale = normalizeResult.locale;
            }

            if (
              urlPathname.length > 1 &&
              urlPathname.charCodeAt(urlPathname.length - 1) === 47 /* '/' */
            ) {
              urlPathname = urlPathname.slice(0, -1) || '/';
            }

            const exact = exactRouteMap.get(urlPathname);
            if (exact !== undefined) {
              return {
                matchedPathname: exact.resolvedPage,
                modulePath: exact.modulePath,
                locale,
              };
            }

            if (urlPathname === '/index') {
              const rootExact = exactRouteMap.get('/');
              if (rootExact !== undefined) {
                return {
                  matchedPathname: rootExact.resolvedPage,
                  modulePath: rootExact.modulePath,
                  locale,
                };
              }
            }

            const secondSlash = urlPathname.indexOf('/', 1);
            const firstSeg =
              secondSlash === -1
                ? urlPathname.slice(1)
                : urlPathname.slice(1, secondSlash);
            const thirdSlash =
              secondSlash === -1
                ? -1
                : urlPathname.indexOf('/', secondSlash + 1);
            const twoSegCandidates =
              secondSlash === -1
                ? undefined
                : dynamicRoutesByTwoSegments.get(
                    thirdSlash === -1
                      ? urlPathname.slice(1)
                      : urlPathname.slice(1, thirdSlash)
                  );
            const candidates = dynamicRoutesByFirstSegment.get(firstSeg);

            const matchInList = (list: typeof dynamicRoutes | undefined) => {
              if (!list) return undefined;
              for (let i = 0; i < list.length; i++) {
                const route = list[i];
                const matches = urlPathname.match(route.namedRegex);
                if (
                  matches ||
                  (urlPathname === '/index' && route.namedRegex.test('/'))
                ) {
                  if (
                    route.fallbackFalseSet &&
                    !(
                      route.fallbackFalseSet.has(urlPathname) ||
                      route.fallbackFalseSet.has(urlPathnameWithLocale)
                    )
                  ) {
                    continue;
                  }
                  return {
                    matchedPathname: route.resolvedPage,
                    modulePath: route.modulePath,
                    locale,
                    matches,
                    matchedRoute: route,
                  };
                }
              }
              return undefined;
            };

            const matched =
              matchInList(twoSegCandidates) ??
              matchInList(candidates) ??
              matchInList(wildcardDynamicRoutes);
            if (matched) return matched;

            const fallbackPage =
              inversedAppRoutesManifest[urlPathname] || urlPathname;
            return {
              matchedPathname: fallbackPage,
              modulePath: resolveModulePathForPage(fallbackPage),
              locale,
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

          function fixMojibake(input: string): string {
            // Fast path: pure ASCII strings need no UTF-8 byte re-decoding.
            let isAscii = true;
            for (let i = 0; i < input.length; i++) {
              if (input.charCodeAt(i) > 127) {
                isAscii = false;
                break;
              }
            }
            if (isAscii) return input;

            const bytes = new Uint8Array(input.length);
            for (let i = 0; i < input.length; i++) {
              bytes[i] = input.charCodeAt(i);
            }
            return utf8Decoder.decode(bytes);
          }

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

          const SAFE_QUERY_VALUE_RE = /^[A-Za-z0-9._~-]+$/;

          return function handler(
            req: import('http').IncomingMessage,
            res: import('http').ServerResponse,
            internalMetadata: Record<string, unknown>
          ) {
            const onError = (error: unknown) => {
              console.error(`Failed to handle ${req.url}`, error);
              throw error;
            };
            try {
              const rawUrl = req.url || '/';
              let pathname: string;
              let search: string;
              let parsedUrl: URL | undefined;
              if (
                rawUrl.charCodeAt(0) === 47 /* '/' */ &&
                rawUrl.charCodeAt(1) !== 47 &&
                !rawUrl.includes('#') &&
                !rawUrl.includes('\\')
              ) {
                const qIdx = rawUrl.indexOf('?');
                if (qIdx === -1) {
                  pathname = rawUrl;
                  search = '';
                } else {
                  pathname = rawUrl.slice(0, qIdx);
                  search = rawUrl.slice(qIdx);
                }
              } else {
                parsedUrl = new URL(rawUrl, 'http://n');
                pathname = parsedUrl.pathname;
                search = parsedUrl.search;
              }

              const initURL = `https://${req.headers.host || 'localhost'}${pathname}${search}`;

              const matchedPathHeader = req.headers['x-matched-path'];
              let urlPathname =
                typeof matchedPathHeader === 'string'
                  ? fixMojibake(matchedPathHeader)
                  : undefined;

              if (typeof urlPathname !== 'string') {
                urlPathname = pathname || '/';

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
                modulePath,
                locale,
                matches,
                matchedRoute,
              } = matchUrlToPage(urlPathname);

              const groups = matches?.groups;
              let extractedParams: Record<string, string> | undefined;
              if (groups) {
                if (!search && !parsedUrl) {
                  let qs = '';
                  let fallback = false;
                  const canPreExtract =
                    !matchedPathHeader &&
                    !internalMetadata?.params &&
                    !pathname.includes('[') &&
                    matchedRoute !== undefined &&
                    !matchedRoute.page.includes('[...');
                  const preExtracted: Record<string, string> | undefined =
                    canPreExtract ? {} : undefined;
                  let allPreExtracted = canPreExtract;
                  for (const matchKey in groups) {
                    const matchValue = groups[matchKey];
                    if (!matchValue) continue;
                    if (
                      isOptionalCatchallTemplateCapture(
                        matchedRoute,
                        matchKey,
                        matchValue
                      )
                    ) {
                      allPreExtracted = false;
                      continue;
                    }
                    if (!SAFE_QUERY_VALUE_RE.test(matchValue)) {
                      fallback = true;
                      allPreExtracted = false;
                      break;
                    }
                    qs += (qs ? '&' : '?') + matchKey + '=' + matchValue;
                    if (allPreExtracted && preExtracted) {
                      const rawName =
                        matchedRoute?.routeKeys?.[matchKey] ?? matchKey;
                      const paramName = rawName.startsWith('nxtP')
                        ? rawName.slice(4)
                        : rawName;
                      if (
                        matchValue.includes('/') ||
                        matchValue.includes('.rsc') ||
                        matchValue === `[${paramName}]`
                      ) {
                        allPreExtracted = false;
                      } else {
                        preExtracted[paramName] = matchValue;
                      }
                    }
                  }
                  if (!fallback) {
                    if (qs) {
                      req.url = pathname + qs;
                    }
                    if (allPreExtracted && preExtracted && qs) {
                      extractedParams = preExtracted;
                    }
                  } else {
                    const sp = new URLSearchParams();
                    let addedMatchesToUrl = false;
                    for (const matchKey in groups) {
                      const matchValue = groups[matchKey];
                      if (!sp.has(matchKey) && matchValue) {
                        if (
                          isOptionalCatchallTemplateCapture(
                            matchedRoute,
                            matchKey,
                            matchValue
                          )
                        ) {
                          continue;
                        }
                        sp.set(matchKey, matchValue);
                        addedMatchesToUrl = true;
                      }
                    }
                    if (addedMatchesToUrl) {
                      req.url = `${pathname}${sp.size > 0 ? '?' : ''}${sp.toString()}`;
                    }
                  }
                } else {
                  const sp =
                    parsedUrl?.searchParams ??
                    new URLSearchParams(search ? search.slice(1) : '');
                  let addedMatchesToUrl = false;
                  for (const matchKey in groups) {
                    const matchValue = groups[matchKey];
                    if (!sp.has(matchKey) && matchValue) {
                      if (
                        isOptionalCatchallTemplateCapture(
                          matchedRoute,
                          matchKey,
                          matchValue
                        )
                      ) {
                        continue;
                      }
                      sp.set(matchKey, matchValue);
                      addedMatchesToUrl = true;
                    }
                  }
                  if (addedMatchesToUrl) {
                    req.url = `${pathname}${sp.size > 0 ? '?' : ''}${sp.toString()}`;
                  }
                }
              }

              const resolvedModPath =
                modulePath ?? resolveModulePathForPage(page);
              const invoke = (mod: LoadedRouteModule) =>
                mod.handler(req, res, {
                  waitUntil: getRequestContext().waitUntil,
                  requestMeta: internalMetadata
                    ? {
                        ...internalMetadata,
                        minimalMode: true,
                        relativeProjectDir: '.',
                        locale,
                        initURL,
                        ...(extractedParams ? { params: extractedParams } : {}),
                      }
                    : extractedParams
                      ? {
                          minimalMode: true,
                          relativeProjectDir: '.',
                          locale,
                          initURL,
                          params: extractedParams,
                        }
                      : {
                          minimalMode: true,
                          relativeProjectDir: '.',
                          locale,
                          initURL,
                        },
                });
              const mod = loadRouteModule(resolvedModPath);
              if (
                mod &&
                typeof (mod as Promise<LoadedRouteModule>).then === 'function'
              ) {
                return (mod as Promise<LoadedRouteModule>)
                  .then(invoke)
                  .catch(onError);
              }
              const result = invoke(mod as LoadedRouteModule);
              return result &&
                typeof (result as Promise<unknown>).then === 'function'
                ? (result as Promise<unknown>).catch(onError)
                : result;
            } catch (error) {
              return onError(error);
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
