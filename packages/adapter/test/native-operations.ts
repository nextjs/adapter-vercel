import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { getLambdaOptionsFromFunction } from '@vercel/build-utils';
import minimatch from 'minimatch';
import type { AdapterOutput, NextConfig } from 'next';
import { prepareGoFunctions, withGoPackager } from '../src/go/hosted-go';
import { encodeFunctionPattern } from '../src/go/native-function-patterns';
import type { VercelConfig } from '../src/types';

export type FuncOutputs = Array<
  | AdapterOutput['APP_PAGE']
  | AdapterOutput['APP_ROUTE']
  | AdapterOutput['PAGES']
  | AdapterOutput['PAGES_API']
  | AdapterOutput['MIDDLEWARE']
>;
export type GoRouteOutput = AdapterOutput['APP_ROUTE'] & { runtime: 'go' };
export type GoMiddlewareOutput = AdapterOutput['MIDDLEWARE'] & {
  runtime: 'go';
};
export type GoOutput = GoRouteOutput | GoMiddlewareOutput;
const require = createRequire(import.meta.url);
const binary = fileURLToPath(
  new URL(
    `../.native-tests/adapter-tests${process.platform === 'win32' ? '.exe' : ''}`,
    import.meta.url
  )
);

type NativeContextOptions = {
  config?: NextConfig;
  projectDir?: string;
  distDir?: string;
  repoRoot?: string;
  nextVersion?: string;
  vercelOutputDir: string;
  disableAutomaticFetchInstrumentation?: boolean;
  rscContentType?: string;
  varyHeader?: string;
  nodeOutputsParentMap?: Map<string, FuncOutputs[number]>;
  prerenderFallbackFalseMap?: Record<string, string[]>;
  isMiddleware?: boolean;
  vercelConfig?: VercelConfig;
};

function invoke<T>(operation: string, input: unknown): T {
  const child = spawnSync(binary, [], {
    input: JSON.stringify(input),
    encoding: 'utf8',
    env: { ...process.env, NEXT_ADAPTER_TEST_OPERATION: operation },
  });
  if (child.error) throw child.error;
  const response = JSON.parse(child.stdout);
  if (response.error)
    throw Object.assign(new Error(response.error.message), {
      code: response.error.code,
    });
  if (child.status !== 0)
    throw new Error(child.stderr || `Native contract failed (${child.status})`);
  return response.result;
}

async function context(options: NativeContextOptions) {
  const builderConfig = JSON.parse(
    process.env.NEXT_ADAPTER_VERCEL_CONFIG || '{}'
  );
  const functionRules = await Promise.all(
    Object.entries(builderConfig.functions || {}).map(
      async ([pattern, values]) => {
        const expression = minimatch.makeRe(pattern);
        let options: Record<string, unknown> = {};
        let error: string | undefined;
        try {
          options = await getLambdaOptionsFromFunction({
            sourceFile: pattern,
            config: { ...builderConfig, functions: { [pattern]: values } },
          });
        } catch (err) {
          error = err instanceof Error ? err.message : String(err);
        }
        return {
          pattern,
          regexp: expression ? expression.source : '',
          ...encodeFunctionPattern(pattern),
          options,
          ...(error ? { error } : {}),
        };
      }
    )
  );
  return {
    version: 1,
    config: options.config || {},
    configJSON: JSON.stringify(options.config || {}),
    projectDir: options.projectDir || options.vercelOutputDir,
    distDir: options.distDir || options.vercelOutputDir,
    repoRoot: options.repoRoot || options.projectDir || options.vercelOutputDir,
    nextVersion: options.nextVersion || '16.4.5',
    nodeRuntime: 'nodejs22.x',
    disableAutomaticFetchInstrumentation:
      options.disableAutomaticFetchInstrumentation,
    templatesDir: fileURLToPath(
      new URL('../dist/go/native-templates/', import.meta.url)
    ),
    nextEnvLoaderPath: require.resolve('@next/env'),
    outputDir: options.vercelOutputDir,
    functionRules,
    routing: {
      rsc: {
        contentTypeHeader: options.rscContentType,
        varyHeader: options.varyHeader,
      },
    },
    parents: options.nodeOutputsParentMap
      ? Object.fromEntries(options.nodeOutputsParentMap)
      : undefined,
    fallbacks: options.prerenderFallbackFalseMap,
  };
}

export function collectGoRouteOutputs(outputs: unknown): GoOutput[] {
  return invoke('collectGoRouteOutputs', { outputs });
}

export function matchFunctionPatterns(
  patterns: string[],
  sources: string[]
): boolean[] {
  return invoke('matchFunctionPatterns', {
    functionRules: patterns.map((pattern) => ({
      pattern,
      ...encodeFunctionPattern(pattern),
    })),
    values: sources,
  });
}

export async function handleGoOutputs(
  values: GoOutput[],
  options: NativeContextOptions
) {
  if (!values.length) return;
  await withGoPackager(true, async (packager) => {
    const builderConfig = JSON.parse(
      process.env.NEXT_ADAPTER_VERCEL_CONFIG || '{}'
    );
    const goFunctions = await prepareGoFunctions(packager, values, {
      config: options.config || {},
      projectDir: options.projectDir || options.vercelOutputDir,
      builderConfig,
    });
    invoke('handleGoOutputs', {
      ...(await context(options)),
      values,
      goFunctions,
    });
  });
}

export async function handleNodeOutputs(
  values: FuncOutputs,
  options: NativeContextOptions
) {
  return invoke('handleNodeOutputs', {
    ...(await context(options)),
    values,
    middleware: Boolean(options.isMiddleware),
  });
}

export async function handlePrerenderOutputs(
  values: unknown[],
  options: NativeContextOptions
) {
  return invoke('handlePrerenderOutputs', {
    ...(await context(options)),
    values,
  });
}

export async function handleStaticOutputs(
  values: Array<AdapterOutput['STATIC_FILE']>,
  options: NativeContextOptions
) {
  const overrides = invoke<VercelConfig['overrides']>('handleStaticOutputs', {
    ...(await context(options)),
    values,
  });
  if (options.vercelConfig && overrides) {
    Object.assign(options.vercelConfig.overrides, overrides);
  }
}

export async function getSourceFilePathFromPage(
  params: Record<string, unknown>
): Promise<string> {
  return invoke('getSourceFilePathFromPage', { params });
}

export async function usesSrcDirectory(workPath: string): Promise<boolean> {
  return invoke('usesSrcDirectory', { params: { workPath } });
}
