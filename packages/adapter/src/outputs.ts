import fs from 'node:fs/promises';
import path from 'node:path';
import {
  getLambdaOptionsFromFunction,
  getNodeVersion,
  type NodejsLambda,
} from '@vercel/build-utils';
import type { RouteWithSrc } from '@vercel/routing-utils';
import { Sema } from 'async-sema';
import fse from 'fs-extra';
import type { AdapterOutput, NextConfig } from 'next';
import { AdapterOutputType } from 'next/constants';
import type { RoutesManifest } from 'next/dist/build';
import type { NextjsParams } from './get-edge-function-source';
import { getNextjsEdgeFunctionSource } from './get-edge-function-source';
import { getHandlerSource } from './node-handler';
import type { VercelConfig } from './types';
import { sha256 } from './utils';

/**
 * Type guard to check if a prerender fallback has a filePath.
 * The fallback can be one of two types:
 * 1. With filePath (and optional postponedState)
 * 2. With only postponedState (no filePath)
 */
function fallbackHasFilePath(
  fallback: AdapterOutput['PRERENDER']['fallback']
): fallback is NonNullable<AdapterOutput['PRERENDER']['fallback']> & {
  filePath: string;
} {
  return (
    fallback !== undefined &&
    'filePath' in fallback &&
    typeof fallback.filePath === 'string'
  );
}

/**
 * Builds the content type for a partially prerendered output, whose body is the
 * postponed state followed by the prerendered content.
 *
 * `state-length` is where the CDN cuts the body back into those two halves. The
 * body is written as UTF-8, so the offset counts encoded bytes.
 */
function getPostponedStateContentType(
  postponedState: string,
  originContentType: string
): string {
  return `application/x-nextjs-pre-render; state-length=${Buffer.byteLength(
    postponedState
  )}; origin=${JSON.stringify(originContentType)}`;
}

/** The parts of `node:path` the path helpers use, so tests can pass `path.win32`. */
export type PathApi = Pick<typeof path, 'relative' | 'isAbsolute' | 'sep'>;

/**
 * Converts a native relative path to the `/`-separated form the Build Output
 * API expects in `filePathMap`, `fileHashes` and handler paths. Next.js builds
 * its `assets` keys with native `path.relative`, so on Windows they arrive as
 * `.next\server\app\page.js`.
 */
export function toPosixPath(
  relativePath: string,
  pathApi: PathApi = path
): string {
  return pathApi.sep === '/'
    ? relativePath
    : relativePath.split(pathApi.sep).join('/');
}

/**
 * `path.relative` with `/` separators. `path.posix.relative` can't take native
 * paths: on Windows it reads `C:\repo` as one relative segment and returns
 * `../C:\repo\.next\...`.
 */
export function toPosixRelative(
  from: string,
  to: string,
  pathApi: PathApi = path
): string {
  const relativePath = pathApi.relative(from, to);
  // On Windows, a path on another drive has no relative form and
  // `path.relative` returns it unchanged.
  if (pathApi.isAbsolute(relativePath)) {
    throw new Error(
      `Cannot reference "${to}" from "${from}" in the build output because they are on different drives. Move the project and its dependencies onto the same drive.`
    );
  }
  return toPosixPath(relativePath, pathApi);
}

function toPosixKeys(
  record: Readonly<Record<string, string>>,
  pathApi: PathApi
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(record).map(([key, value]) => [
      toPosixPath(key, pathApi),
      value,
    ])
  );
}

const copy = async (src: string, dest: string) => {
  await fse.remove(dest);
  await fse.copy(src, dest);
};

/**
 * Gives a file that the build wrote a second name in the output directory.
 *
 * A hard link is the same file, so whoever reads the output next finds it in
 * the page cache, where the build left it. A copy is not: `copyFile` clones the
 * file on filesystems that share blocks between files, and a clone is a new
 * file with nothing in the page cache, which its first reader then has to read
 * back from disk. Falls back to a copy where a link is not possible.
 */
const linkOrCopy = async (src: string, dest: string) => {
  await fse.remove(dest);
  try {
    await fs.link(src, dest);
  } catch {
    await fse.copy(src, dest);
  }
};

const linksInFlight = new Map<string, Promise<void>>();

/**
 * Links a file into the output, once per destination at a time.
 *
 * Next.js can list the same destination more than once, and those entries are
 * handled at the same time. Two links racing for one destination fail, because
 * the second one finds the first one's file. So a repeat waits for the link
 * that is already under way instead of starting its own.
 */
const linkOnce = async (src: string, dest: string) => {
  const inFlight = linksInFlight.get(dest);
  if (inFlight) {
    return inFlight;
  }

  const link = linkOrCopy(src, dest);
  linksInFlight.set(dest, link);
  try {
    await link;
  } finally {
    linksInFlight.delete(dest);
  }
};

const writeLock = new Map<string, Promise<void>>();

const writeIfNotExists = async (filePath: string, content: string) => {
  await writeLock.get(filePath);

  const writePromise = fs
    .writeFile(filePath, content, { flag: 'wx' })
    .catch((err) => {
      if (err.code === 'EEXIST') return;
      throw err;
    })
    .finally(() => writeLock.delete(filePath));

  writeLock.set(filePath, writePromise);
  return writePromise;
};

type Regions = string | string[];

const vercelFunctionRegionsVar = process.env.VERCEL_FUNCTION_REGIONS;
let vercelFunctionRegions: string[] | undefined;
if (vercelFunctionRegionsVar) {
  vercelFunctionRegions = vercelFunctionRegionsVar.split(',');
}

function normalizeRegions(
  regions: Regions
): undefined | 'all' | 'auto' | string[] {
  if (typeof regions === 'string') {
    regions = [regions];
  }

  const newRegions: string[] = [];
  for (const region of regions) {
    if (region === 'home') {
      if (vercelFunctionRegions) {
        newRegions.push(...vercelFunctionRegions);
      }
      continue;
    }

    if (region === 'global') {
      return 'all';
    }

    if (region === 'auto') {
      return 'auto';
    }

    newRegions.push(region);
  }

  if (newRegions.length === 0) {
    return undefined;
  }

  return newRegions;
}

export function normalizeIndexPathname(pathname: string, config: NextConfig) {
  if (pathname === config.basePath && config.basePath !== '/') {
    return path.posix.join(config.basePath, '/index');
  }
  if (pathname === '/') {
    return '/index';
  }
  return pathname;
}

export async function handlePublicFiles(
  publicFolder: string,
  vercelOutputDir: string,
  config: NextConfig
) {
  const topLevelItems = await fs.readdir(publicFolder).catch(() => []);
  const fsSema = new Sema(16, { capacity: topLevelItems.length });

  await Promise.all(
    topLevelItems.map(async (item) => {
      await fsSema.acquire();

      const destination = path.join(
        vercelOutputDir,
        'static',
        config.basePath || '',
        item
      );
      const destDirectory = path.dirname(destination);

      await fs.mkdir(destDirectory, { recursive: true });
      await copy(path.join(publicFolder, item), destination);

      fsSema.release();
    })
  );
}

export async function handleStaticOutputs(
  outputs: Array<AdapterOutput['STATIC_FILE']>,
  {
    config,
    vercelConfig,
    vercelOutputDir,
  }: {
    config: NextConfig;
    vercelConfig: VercelConfig;
    vercelOutputDir: string;
  }
) {
  const fsSema = new Sema(16, { capacity: outputs.length });

  await Promise.all(
    outputs.map(async (output) => {
      await fsSema.acquire();

      const srcExtension = path.extname(output.filePath);

      // Automatically statically optimized pages should
      // be output to static folder but apply content-type override
      // and path to remove the extension
      const isHtml = srcExtension === '.html';

      if (isHtml) {
        vercelConfig.overrides[
          path.posix.join('./', `${output.pathname}.html`)
        ] = {
          contentType: 'text/html; charset=utf-8',
          path: path.posix.join('./', output.pathname),
        };
      }
      const destination = path.join(
        vercelOutputDir,
        'static',
        output.pathname + (isHtml ? '.html' : '')
      );
      const destDirectory = path.dirname(destination);

      await fs.mkdir(destDirectory, { recursive: true });
      await linkOnce(output.filePath, destination);

      fsSema.release();
    })
  );

  await fs.writeFile(
    path.posix.join(
      vercelOutputDir,
      'static',
      config.basePath || '',
      '_next/static/not-found.txt'
    ),
    'Not Found'
  );

  const immutableFiles: Record<string, string> = {};
  let hasImmutableFiles = false;
  for (const output of outputs) {
    if (output.immutableHash) {
      immutableFiles[output.pathname] = output.immutableHash;
      hasImmutableFiles = true;
    }
  }
  if (hasImmutableFiles) {
    await fs.writeFile(
      path.posix.join(vercelOutputDir, 'immutable.json'),
      JSON.stringify({ version: 1, hashes: immutableFiles })
    );
  }
}

const vercelConfig = JSON.parse(process.env.NEXT_ADAPTER_VERCEL_CONFIG || '{}');
type LambdaOptionOverrides = Awaited<
  ReturnType<typeof getLambdaOptionsFromFunction>
>;
type NodeFunctionConfig = Pick<
  NodejsLambda,
  | 'memory'
  | 'maxDuration'
  | 'experimentalTriggers'
  | 'supportsCancellation'
  | 'handler'
  | 'runtime'
  | 'regions'
  | 'functionFailoverRegions'
  | 'allowQuery'
  | 'framework'
  | 'operationType'
  | 'supportsMultiPayloads'
  | 'supportsResponseStreaming'
  | 'experimentalAllowBundling'
  | 'shouldDisableAutomaticFetchInstrumentation'
> & {
  // these are build output API specific not on Lambda class
  filePathMap: Record<string, string>;
  useWebApi?: boolean;
  launcherType: 'Nodejs';
  fileHashes?: Record<string, string>;
};

let hasWarnedAboutDotEnv = false;

function isGeneratedStep(routeName: string) {
  return (
    routeName.includes('.well-known/workflow/v1/step') ||
    routeName.includes('api/generated/steps')
  );
}

function isGeneratedWorkflow(routeName: string) {
  return (
    routeName.includes('.well-known/workflow/v1/flow') ||
    routeName.includes('api/generated/workflows')
  );
}

async function getGeneratedWorkflowLambdaOptions({
  projectDir,
  routeName,
  sourceFile,
}: {
  projectDir: string;
  routeName: string;
  sourceFile: string;
}): Promise<LambdaOptionOverrides | undefined> {
  const generatedStep = isGeneratedStep(routeName);
  const generatedWorkflow = isGeneratedWorkflow(routeName);

  if (!generatedStep && !generatedWorkflow) {
    return;
  }

  // For App Router, source file is like `step/route.js` so config is at `../config.json`
  // For Pages Router, source file is like `step.js` so config is at `./config.json`
  const isAppRouterRoute =
    sourceFile.endsWith('/route.js') || sourceFile.endsWith('/route.ts');
  const configRelativePath = isAppRouterRoute
    ? '../config.json'
    : './config.json';
  const generatedConfig = JSON.parse(
    await fs
      .readFile(
        path.join(projectDir, path.dirname(sourceFile), configRelativePath),
        'utf8'
      )
      .catch(() => '{}')
  ) as {
    steps?: LambdaOptionOverrides;
    workflows?: LambdaOptionOverrides;
  };

  if (generatedStep && generatedConfig.steps) {
    return generatedConfig.steps;
  }
  if (generatedWorkflow && generatedConfig.workflows) {
    return generatedConfig.workflows;
  }
}

function resolveNodeFunctionMaxDuration({
  generatedConfigOpts,
  outputConfigMaxDuration,
  vercelConfigMaxDuration,
}: {
  generatedConfigOpts?: LambdaOptionOverrides;
  outputConfigMaxDuration?: number;
  vercelConfigMaxDuration?: number;
}) {
  return (
    generatedConfigOpts?.maxDuration ??
    outputConfigMaxDuration ??
    vercelConfigMaxDuration
  );
}

export type FuncOutputs = Array<
  | AdapterOutput['PAGES']
  | AdapterOutput['APP_PAGE']
  | AdapterOutput['APP_ROUTE']
  | AdapterOutput['PAGES_API']
  | AdapterOutput['MIDDLEWARE']
>;

/**
 * Filter `headers` and `deploymentId` out of the routes-manifest.json for deterministic functions.
 * In minimal mode, they aren't used (the adapter reads them and generates the config.json for
 * Vercel).
 */
async function writeDeterministicRoutesManifest(distDir: string) {
  const manifest: RoutesManifest = require(
    path.join(distDir, 'routes-manifest.json')
  );

  manifest.headers = [];
  manifest.onMatchHeaders = [];
  delete manifest.deploymentId;

  const outputManifestPath = path.join(
    distDir,
    'routes-manifest-deterministic.json'
  );
  const manifestJson = JSON.stringify(manifest);
  await fs.writeFile(outputManifestPath, manifestJson);
  return {
    routesManifestPath: outputManifestPath,
    routesManifestHash: sha256(manifestJson),
  };
}

async function getProjectEnvFiles(projectDir: string): Promise<string[]> {
  const envFiles: string[] = [];
  const projectFiles = (await fs.readdir(projectDir).catch(() => [])).sort();

  const productionEnvFiles = new Set([
    '.env.production.local',
    '.env.local',
    '.env.production',
    '.env',
  ]);

  for (const file of projectFiles) {
    const isEnv = productionEnvFiles.has(file);

    if (!isEnv) {
      continue;
    }

    const statResult = await fs.lstat(path.join(projectDir, file)).catch(() => {
      return undefined;
    });

    if (statResult?.isFile()) {
      envFiles.push(file);
    }
  }

  return envFiles;
}

function resolveNextEnvLoaderPath(projectDir: string): string {
  const { createRequire } = require('module') as typeof import('module');
  const projectRequire = createRequire(path.join(projectDir, 'package.json'));
  const nextPackagePath = projectRequire.resolve('next/package.json');
  const requireFromNext = createRequire(nextPackagePath);
  return requireFromNext.resolve('@next/env');
}

/**
 * The `filePathMap` and `fileHashes` of one Node.js function. Keys are paths
 * inside the function and values are paths from the repo root, both with `/`.
 */
export function getNodeFunctionFiles(
  output: FuncOutputs[number],
  {
    notFoundOutput,
    sharedFiles,
    sharedFileHashes,
    relativeToRepoRoot,
    pathApi = path,
  }: {
    /** Pages Router functions render not-found themselves, so they ship it. */
    notFoundOutput?: FuncOutputs[number];
    /** Files every function gets: env files and the routes manifest. */
    sharedFiles: Readonly<Record<string, string>>;
    sharedFileHashes: Readonly<Record<string, string>>;
    relativeToRepoRoot: (fsPath: string) => string;
    pathApi?: PathApi;
  }
): { files: Record<string, string>; fileHashes?: Record<string, string> } {
  const files: Record<string, string> = {};
  const fileHashes =
    output.assetsHashes && toPosixKeys(output.assetsHashes, pathApi);

  // Adds an output's assets and entry file, returning the keys it added.
  const addOutputFiles = (fnOutput: FuncOutputs[number]) => {
    const keys: string[] = [];
    for (const [relPath, fsPath] of Object.entries(fnOutput.assets)) {
      const key = toPosixPath(relPath, pathApi);
      files[key] = relativeToRepoRoot(fsPath);
      keys.push(key);
    }
    const entryPath = relativeToRepoRoot(fnOutput.filePath);
    files[entryPath] = entryPath;
    keys.push(entryPath);
    return keys;
  };

  addOutputFiles(output);

  if (output.type === AdapterOutputType.PAGES && notFoundOutput) {
    const notFoundHashes = toPosixKeys(
      notFoundOutput.assetsHashes ?? {},
      pathApi
    );
    for (const key of addOutputFiles(notFoundOutput)) {
      if (fileHashes) {
        fileHashes[key] = notFoundHashes[key];
      }
    }
  }

  Object.assign(files, sharedFiles);
  if (fileHashes) {
    Object.assign(fileHashes, sharedFileHashes);
  }
  return { files, fileHashes };
}

export async function handleNodeOutputs(
  nodeOutputs: FuncOutputs,
  {
    config,
    distDir,
    repoRoot,
    projectDir,
    nextVersion,
    isMiddleware,
    prerenderFallbackFalseMap,
    vercelOutputDir,
    disableAutomaticFetchInstrumentation = false,
  }: {
    config: NextConfig;
    distDir: string;
    repoRoot: string;
    projectDir: string;
    nextVersion: string;
    isMiddleware?: boolean;
    prerenderFallbackFalseMap: Record<string, string[]>;
    vercelOutputDir: string;
    /** Set when the default tracing inject was compiled into the build. */
    disableAutomaticFetchInstrumentation?: boolean;
  }
) {
  const nodeVersion = await getNodeVersion(
    projectDir,
    undefined,
    vercelConfig,
    {}
  );

  const fsSema = new Sema(16, { capacity: nodeOutputs.length });
  const functionsDir = path.join(vercelOutputDir, 'functions');
  const handlerRelativeDir = toPosixRelative(repoRoot, projectDir);

  let pages404Output: undefined | FuncOutputs[0];
  let pagesErrorOutput: undefined | FuncOutputs[0];

  for (const item of nodeOutputs) {
    if (item.pathname === path.posix.join('/', config.basePath || '', '/404')) {
      pages404Output = item;
    }
    if (
      item.pathname === path.posix.join('/', config.basePath || '', '/_error')
    ) {
      pagesErrorOutput = item;
    }

    if (pages404Output && pagesErrorOutput) {
      break;
    }
  }

  const { routesManifestPath, routesManifestHash } =
    await writeDeterministicRoutesManifest(distDir);

  const routesManifestRelativePath = path.posix.join(
    toPosixRelative(repoRoot, distDir),
    'routes-manifest.json'
  );
  const envFiles = await getProjectEnvFiles(projectDir);
  const hasProjectEnvFiles = envFiles.length > 0;
  const envFilePathMap: Record<string, string> = {};
  const envFileHashes: Record<string, string> = {};
  let nextEnvLoaderPathRelativeToProjectDir: string | undefined;

  for (const envFile of envFiles) {
    // The hash must be keyed like the file map, or the file has no hash
    // whenever the project is not at the repo root.
    const envFileKey = path.posix.join(handlerRelativeDir, envFile);
    envFilePathMap[envFileKey] = toPosixRelative(
      repoRoot,
      path.join(projectDir, envFile)
    );
    envFileHashes[envFileKey] = sha256(
      await fs.readFile(path.join(projectDir, envFile))
    );
  }

  if (hasProjectEnvFiles) {
    if (!hasWarnedAboutDotEnv) {
      console.warn(
        "Detected .env file, it is strongly recommended to use Vercel's env handling instead"
      );
      hasWarnedAboutDotEnv = true;
    }

    const nextEnvLoaderPath = resolveNextEnvLoaderPath(projectDir);
    const nextEnvLoaderRelativePath = toPosixRelative(
      repoRoot,
      nextEnvLoaderPath
    );
    envFilePathMap[nextEnvLoaderRelativePath] = nextEnvLoaderRelativePath;
    envFileHashes[nextEnvLoaderRelativePath] = sha256(
      await fs.readFile(nextEnvLoaderPath)
    );
    nextEnvLoaderPathRelativeToProjectDir = toPosixRelative(
      projectDir,
      nextEnvLoaderPath
    );
  }

  const usesSrcDir = await usesSrcDirectory(projectDir);

  // the launcher is the same for every function so only generate it once
  const handlerSource = getHandlerSource({
    projectRelativeDistDir: toPosixRelative(projectDir, distDir),
    prerenderFallbackFalseMap,
    isMiddleware,
    nextConfig: config,
    nextEnvLoaderPathRelativeToProjectDir,
  });
  const handlerSourceHash = sha256(handlerSource);
  const handlerRelativePath = path.posix.join(
    handlerRelativeDir,
    '___next_launcher.cjs'
  );

  // most assets are shared between functions so cache the relative paths
  const relativeToRepoRootCache = new Map<string, string>();
  const relativeToRepoRoot = (fsPath: string) => {
    let relPath = relativeToRepoRootCache.get(fsPath);
    if (relPath === undefined) {
      relPath = toPosixRelative(repoRoot, fsPath);
      relativeToRepoRootCache.set(fsPath, relPath);
    }
    return relPath;
  };

  // the same for every function: env files, the routes manifest and the
  // launcher (written into each function dir, so it only has a hash)
  const sharedFiles: Record<string, string> = {
    ...envFilePathMap,
    [routesManifestRelativePath]: relativeToRepoRoot(routesManifestPath),
  };
  const sharedFileHashes: Record<string, string> = {
    ...envFileHashes,
    [routesManifestRelativePath]: routesManifestHash,
    [handlerRelativePath]: handlerSourceHash,
  };

  await Promise.all(
    nodeOutputs.map(async (output) => {
      await fsSema.acquire();

      const functionDir = path.join(
        functionsDir,
        `${normalizeIndexPathname(output.pathname, config)}.func`
      );
      await fs.mkdir(functionDir, { recursive: true });

      const { files, fileHashes } = getNodeFunctionFiles(output, {
        notFoundOutput: pages404Output || pagesErrorOutput,
        sharedFiles,
        sharedFileHashes,
        relativeToRepoRoot,
      });

      const handlerAbsolutePath = path.join(functionDir, handlerRelativePath);
      await fs.mkdir(path.dirname(handlerAbsolutePath), { recursive: true });
      await writeIfNotExists(handlerAbsolutePath, handlerSource);

      const operationType =
        output.type === AdapterOutputType.APP_PAGE ||
        output.type === AdapterOutputType.PAGES
          ? 'PAGE'
          : 'API';

      const sourceFile = await getSourceFilePathFromPage({
        workPath: projectDir,
        page: output.sourcePage,
        pageExtensions: config.pageExtensions || [],
        usesSrcDir,
      });
      const vercelConfigOpts = await getLambdaOptionsFromFunction({
        sourceFile,
        config: vercelConfig,
      });
      const generatedConfigOpts = await getGeneratedWorkflowLambdaOptions({
        projectDir,
        routeName: output.pathname,
        sourceFile,
      });

      if (generatedConfigOpts) {
        Object.assign(vercelConfigOpts, generatedConfigOpts);
      }
      const maxDuration = resolveNodeFunctionMaxDuration({
        generatedConfigOpts,
        outputConfigMaxDuration: output.config.maxDuration,
        vercelConfigMaxDuration: vercelConfigOpts.maxDuration,
      });
      const nodeConfig: NodeFunctionConfig = {
        ...vercelConfigOpts,
        filePathMap: files,
        operationType,
        framework: {
          slug: 'nextjs',
          version: nextVersion,
        },
        handler: handlerRelativePath,
        runtime: nodeVersion.runtime,
        maxDuration,
        supportsMultiPayloads: true,
        supportsResponseStreaming: true,
        experimentalAllowBundling: true,
        shouldDisableAutomaticFetchInstrumentation:
          disableAutomaticFetchInstrumentation ||
          process.env.VERCEL_TRACING_DISABLE_AUTOMATIC_FETCH_INSTRUMENTATION ===
            '1',
        // middleware handler always expects Request/Response interface
        useWebApi: isMiddleware,
        launcherType: 'Nodejs',
        fileHashes,
      };

      await writeIfNotExists(
        path.join(functionDir, `.vc-config.json`),
        JSON.stringify(nodeConfig, null, 2)
      );

      fsSema.release();
    })
  );
}

export async function handlePrerenderOutputs(
  prerenderOutputs: Array<AdapterOutput['PRERENDER']>,
  {
    config,
    hasAppEntries,
    vercelOutputDir,
    nodeOutputsParentMap,
    rscContentType,
    varyHeader,
  }: {
    hasAppEntries?: boolean;
    config: NextConfig;
    vercelOutputDir: string;
    nodeOutputsParentMap: Map<string, FuncOutputs[0]>;
    rscContentType: string;
    varyHeader: string;
  }
) {
  const prerenderParentIds = new Set<string>();
  const fsSema = new Sema(16, { capacity: prerenderOutputs.length });
  const functionsDir = path.join(vercelOutputDir, 'functions');

  await Promise.all(
    prerenderOutputs.map(async (output) => {
      await fsSema.acquire();

      try {
        const prerenderConfigPath = path.join(
          functionsDir,
          `${normalizeIndexPathname(
            output.pathname,
            config
          )}.prerender-config.json`
        );
        const prerenderFallbackPath = fallbackHasFilePath(output.fallback)
          ? path.join(
              functionsDir,
              `${normalizeIndexPathname(
                output.pathname,
                config
              )}.prerender-fallback${path.extname(output.fallback.filePath)}`
            )
          : // Use the fallback value for the RSC route if the route doesn't
            // vary based on the route parameters and there's an actual postponed
            // state to fallback to.
            output.fallback?.postponedState &&
              output.config.allowQuery &&
              output.config.allowQuery.length === 0
            ? path.join(
                functionsDir,
                `${normalizeIndexPathname(
                  output.pathname,
                  config
                )}.prerender-fallback${path.extname(output.pathname)}`
              )
            : undefined;

        const { parentOutputId } = output;
        prerenderParentIds.add(parentOutputId);

        const parentNodeOutput = nodeOutputsParentMap.get(parentOutputId);

        if (!parentNodeOutput) {
          throw new Error(
            `Invariant: failed to find parent node output ${output.parentOutputId} for prerender output ${output.pathname}`
          );
        }

        const clonedNodeOutput = Object.assign({}, parentNodeOutput);
        clonedNodeOutput.pathname = output.pathname;

        const parentFunctionDir = path.join(
          functionsDir,
          `${normalizeIndexPathname(parentNodeOutput.pathname, config)}.func`
        );
        const prerenderFunctionDir = path.join(
          functionsDir,
          `${normalizeIndexPathname(output.pathname, config)}.func`
        );

        if (output.pathname !== parentNodeOutput.pathname) {
          await fs.mkdir(path.dirname(prerenderFunctionDir), {
            recursive: true,
          });
          // Windows only allows symlinks with Developer Mode or admin rights,
          // the same requirement as the CLI's own `.func` symlinks.
          await fs
            .symlink(
              path.relative(
                path.dirname(prerenderFunctionDir),
                parentFunctionDir
              ),
              prerenderFunctionDir
            )
            .catch((err) => {
              // we can tolerate it already existing
              if (!(typeof err === 'object' && err && err.code === 'EEXIST')) {
                throw err;
              }
            });
        }

        const initialHeaders = Object.assign(
          {},
          hasAppEntries ? { vary: varyHeader } : {},
          output.fallback?.initialHeaders
        );
        const isRscOutput = path.extname(output.pathname) === '.rsc';

        if (
          output.fallback?.postponedState &&
          fallbackHasFilePath(output.fallback) &&
          prerenderFallbackPath
        ) {
          const fallbackContent = await fs.readFile(
            output.fallback.filePath,
            'utf8'
          );
          await writeIfNotExists(
            prerenderFallbackPath,
            `${output.fallback.postponedState}${fallbackContent}`
          );
          const originContentType = isRscOutput
            ? rscContentType
            : 'text/html; charset=utf-8';

          initialHeaders['content-type'] = getPostponedStateContentType(
            output.fallback.postponedState,
            originContentType
          );
        } else if (
          output.fallback?.postponedState &&
          !fallbackHasFilePath(output.fallback) &&
          prerenderFallbackPath
        ) {
          // When there's postponedState but no filePath (e.g. RSC routes),
          // write the postponed state directly as the fallback
          await writeIfNotExists(
            prerenderFallbackPath,
            output.fallback.postponedState
          );
          initialHeaders['content-type'] = getPostponedStateContentType(
            output.fallback.postponedState,
            rscContentType
          );
        }

        await fs.mkdir(path.dirname(prerenderConfigPath), { recursive: true });
        await writeIfNotExists(
          prerenderConfigPath,
          JSON.stringify(
            // TODO: strongly type this
            {
              group: output.groupId,
              exposeErrBody: true,
              expiration:
                typeof output.fallback?.initialRevalidate !== 'undefined'
                  ? output.fallback?.initialRevalidate
                  : 1,

              staleExpiration: output.fallback?.initialExpiration,

              sourcePath: parentNodeOutput?.pathname,

              // send matches in query instead of x-now-route-matches
              // legacy header
              passQuery: true,
              allowQuery: output.config.allowQuery,
              allowHeader: output.config.allowHeader,
              partialFallback: output.config.partialFallback || undefined,

              bypassToken: output.config.bypassToken,
              experimentalBypassFor: output.config.bypassFor,

              // Build-time serving metadata, carried verbatim from Next.js.
              // Next.js sets the taxonomy only on a prerender group's primary
              // output, so sibling RSC/data/segment configs omit the field,
              // and older Next.js versions omit it everywhere. The values
              // describe the deployment as it was built — revalidation can
              // change a route's behavior over the deployment's lifetime.
              initialMetadata:
                output.compute !== undefined
                  ? {
                      compute: output.compute,
                      // Zero is a real shell size — a shell that postponed
                      // everything — so this tests for presence, not
                      // truthiness. Absent means there is no HTML shell to
                      // measure (route handlers, Pages Router).
                      ...(output.htmlSize !== undefined
                        ? { htmlSize: output.htmlSize }
                        : {}),
                    }
                  : undefined,

              initialHeaders,
              initialStatus: output.fallback?.initialStatus,

              fallback: prerenderFallbackPath
                ? toPosixRelative(
                    path.dirname(prerenderConfigPath),
                    prerenderFallbackPath
                  )
                : null,

              chain: output.pprChain
                ? {
                    ...output.pprChain,
                    outputPath: path.posix.join(
                      './',
                      `${normalizeIndexPathname(output.pathname, config)}`
                    ),
                  }
                : undefined,
            }
          )
        );

        if (
          fallbackHasFilePath(output.fallback) &&
          prerenderFallbackPath &&
          // if postponed state is not present we write the fallback file above
          !output.fallback.postponedState
        ) {
          await linkOnce(output.fallback.filePath, prerenderFallbackPath);
        }

        if (output.fallback && Object.keys(initialHeaders || {}).length === 0) {
          throw new Error('empty initialHeaders');
        }
      } catch (err) {
        console.error(`Failed to handle output:`, output);
        throw err;
      }

      fsSema.release();
    })
  );
}

type EdgeFunctionConfig = {
  runtime: 'edge';
  name: string;
  entrypoint: string;
  environment: Record<string, string>;
  filePathMap: Record<string, string>;
  assets?: Array<{ name: string; path: string }>;
  deploymentTarget: string;
  regions?: 'all' | 'auto' | string[];
  framework?: { slug: string; version: string };
};

const EDGE_JS_FILE_REGEX = /\.(m|c)?js$/;

/**
 * The `filePathMap` and `assets` of one edge function, and the JS files its
 * source is concatenated from (relative to the project). All use `/`.
 */
export function getEdgeFunctionFiles(
  output: FuncOutputs[number],
  {
    repoRoot,
    projectDir,
    pathApi = path,
  }: { repoRoot: string; projectDir: string; pathApi?: PathApi }
) {
  const files: Record<string, string> = {};
  const nonJsAssetFiles: Array<{ name: string; path: string }> = [];
  const sourceFilePaths: string[] = [];

  for (const [nativeRelPath, fsPath] of Object.entries(output.assets)) {
    const relPath = toPosixPath(nativeRelPath, pathApi);
    const repoPath = toPosixRelative(repoRoot, fsPath, pathApi);
    if (EDGE_JS_FILE_REGEX.test(fsPath)) {
      files[relPath] = repoPath;
      sourceFilePaths.push(toPosixRelative(projectDir, fsPath, pathApi));
    } else {
      files[`assets/${relPath}`] = repoPath;
      nonJsAssetFiles.push({ name: relPath, path: `assets/${relPath}` });
    }
  }
  for (const [name, fsPath] of Object.entries(output.wasmAssets || {})) {
    files[`wasm/${name}.wasm`] = toPosixRelative(repoRoot, fsPath, pathApi);
  }
  const entryPath = toPosixRelative(projectDir, output.filePath, pathApi);
  files[entryPath] = toPosixRelative(repoRoot, output.filePath, pathApi);
  sourceFilePaths.push(entryPath);

  return { files, nonJsAssetFiles, sourceFilePaths };
}

export async function handleEdgeOutputs(
  edgeOutputs: FuncOutputs,
  {
    config,
    repoRoot,
    projectDir,
    nextVersion,
    vercelOutputDir,
  }: {
    config: NextConfig;
    repoRoot: string;
    projectDir: string;
    nextVersion: string;
    vercelOutputDir: string;
  }
) {
  const fsSema = new Sema(16, { capacity: edgeOutputs.length });
  const functionsDir = path.join(vercelOutputDir, 'functions');
  const handlerRelativeDir = toPosixRelative(repoRoot, projectDir);

  await Promise.all(
    edgeOutputs.map(async (output) => {
      await fsSema.acquire();

      const functionDir = path.join(
        functionsDir,
        `${normalizeIndexPathname(output.pathname, config)}.func`
      );
      await fs.mkdir(functionDir, { recursive: true });

      const { files, nonJsAssetFiles, sourceFilePaths } = getEdgeFunctionFiles(
        output,
        { repoRoot, projectDir }
      );

      // Create Next.js parameters for the edge function
      const params = {
        // the edge entries has this hardcoded to "middleware" so match that
        name: output.id
          .replace(/\.rsc$/, '')
          .replace('_middleware', 'middleware')
          .replace(/^\//, ''),
        staticRoutes: [],
        dynamicRoutes: [],
        nextConfig: {
          basePath: config.basePath,
          i18n: config.i18n as NonNullable<NextjsParams['nextConfig']>['i18n'],
        },
      };

      // Generate the edge function source using Next.js logic
      const edgeSourceObj = await getNextjsEdgeFunctionSource(
        sourceFilePaths,
        params,
        projectDir,
        output.wasmAssets
      );

      const edgeSource = edgeSourceObj.source();

      const handlerFilePath = path.join(
        functionDir,
        handlerRelativeDir,
        'index.js'
      );
      await fs.mkdir(path.dirname(handlerFilePath), { recursive: true });
      await writeIfNotExists(handlerFilePath, edgeSource.toString());

      const edgeConfig: EdgeFunctionConfig = {
        runtime: 'edge',
        name: params.name,
        entrypoint: path.posix.join(handlerRelativeDir, 'index.js'),
        filePathMap: files,
        assets: nonJsAssetFiles,
        deploymentTarget: 'v8-worker',
        environment: output.config.env || {},
        regions: output.config.preferredRegion
          ? normalizeRegions(output.config.preferredRegion)
          : undefined,
        framework: {
          slug: 'nextjs',
          version: nextVersion,
        },
      };

      await writeIfNotExists(
        path.join(functionDir, '.vc-config.json'),
        JSON.stringify(edgeConfig)
      );

      fsSema.release();
    })
  );
}

export async function handleMiddleware(
  output: AdapterOutput['MIDDLEWARE'],
  ctx: {
    config: NextConfig;
    nextVersion: string;
    distDir: string;
    repoRoot: string;
    projectDir: string;
    vercelOutputDir: string;
    prerenderFallbackFalseMap: Record<string, string[]>;
    disableAutomaticFetchInstrumentation?: boolean;
  }
): Promise<RouteWithSrc[]> {
  if (output.runtime === 'nodejs') {
    await handleNodeOutputs([output], {
      ...ctx,
      isMiddleware: true,
    });
  } else if (output.runtime === 'edge') {
    await handleEdgeOutputs([output], ctx);
  } else if (output.runtime === 'go') {
    // Go function packaging is handled alongside route outputs in handleGoOutputs.
  } else {
    throw new Error(`Invalid middleware output ${JSON.stringify(output)}`);
  }

  const routes: RouteWithSrc[] = [];

  for (const matcher of output.config.matchers || []) {
    const route: RouteWithSrc = {
      continue: true,
      has: matcher.has,
      src: matcher.sourceRegex,
      missing: matcher.missing,
    };

    route.middlewarePath = output.pathname;
    route.middlewareRawSrc = matcher.source ? [matcher.source] : [];

    route.override = true;
    routes.push(route);
  }

  return routes;
}

export async function usesSrcDirectory(workPath: string): Promise<boolean> {
  for (const dir of [
    path.join(workPath, 'src', 'pages'),
    path.join(workPath, 'src', 'app'),
  ]) {
    try {
      if ((await fs.stat(dir)).isDirectory()) {
        return true;
      }
    } catch (_err) {}
  }

  return false;
}

function isDirectory(path: string) {
  return fse.lstatSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;
}

export async function getSourceFilePathFromPage({
  workPath,
  page,
  pageExtensions,
  usesSrcDir,
  pageTypes,
  allowExtensionless = true,
  allowDirectoryIndex = true,
}: {
  workPath: string;
  page: string;
  pageExtensions?: ReadonlyArray<string>;
  usesSrcDir: boolean;
  pageTypes?: ReadonlyArray<'pages' | 'app'>;
  allowExtensionless?: boolean;
  allowDirectoryIndex?: boolean;
}) {
  const extensionsToTry = pageExtensions || ['js', 'jsx', 'ts', 'tsx'];

  for (const pageType of [
    // middleware is not nested in pages/app
    ...(page === 'middleware' ? [''] : pageTypes || ['pages', 'app']),
  ]) {
    let fsPath = path.join(workPath, pageType, page);
    if (usesSrcDir) {
      fsPath = path.join(workPath, 'src', pageType, page);
    }

    if (allowExtensionless && fse.existsSync(fsPath)) {
      return toPosixRelative(workPath, fsPath);
    }
    const extensionless = fsPath;

    for (const ext of extensionsToTry) {
      fsPath = `${extensionless}.${ext}`;
      // for appDir, we need to treat "index.js" as root-level "page.js"
      if (
        pageType === 'app' &&
        extensionless ===
          path.join(workPath, `${usesSrcDir ? 'src/' : ''}app/index`)
      ) {
        fsPath = `${extensionless.replace(/index$/, 'page')}.${ext}`;
      }
      if (fse.existsSync(fsPath)) {
        return toPosixRelative(workPath, fsPath);
      }
    }

    if (allowDirectoryIndex && isDirectory(extensionless)) {
      if (pageType === 'pages') {
        for (const ext of extensionsToTry) {
          fsPath = path.join(extensionless, `index.${ext}`);
          if (fse.existsSync(fsPath)) {
            return toPosixRelative(workPath, fsPath);
          }
        }
        // appDir
      } else {
        for (const ext of extensionsToTry) {
          // RSC
          fsPath = path.join(extensionless, `page.${ext}`);
          if (fse.existsSync(fsPath)) {
            return toPosixRelative(workPath, fsPath);
          }
          // Route Handlers
          fsPath = path.join(extensionless, `route.${ext}`);
          if (fse.existsSync(fsPath)) {
            return toPosixRelative(workPath, fsPath);
          }
        }
      }
    }
  }

  // if we got here, and didn't find a source not-found file, then it was the one injected
  // by Next.js. There's no need to warn or return a source file in this case, as it won't have
  // any configuration applied to it.
  if (page === '/_not-found/page') {
    return '';
  }
  // if we got here, and didn't find a source global-error file, then it was the one injected
  // by Next.js for App Router 500 page. There's no need to warn or return a source file in this case, as it won't have
  // any configuration applied to it.
  if (page === '/_global-error/page') {
    return '';
  }

  return '';
}
