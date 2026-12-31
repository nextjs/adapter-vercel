import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { NextAdapter } from 'next';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import adapter from './index';

const handlers = vi.hoisted(() => ({
  handlePublicFiles: vi.fn(async () => {}),
  handleStaticOutputs: vi.fn(async () => {}),
  handleNodeOutputs: vi.fn(async () => {}),
  handleEdgeOutputs: vi.fn(async () => {}),
  handlePrerenderOutputs: vi.fn(async () => {}),
}));
vi.mock('./outputs', () => handlers);
vi.mock('./go-outputs', () => ({
  collectGoRouteOutputs: () => [],
  handleGoOutputs: vi.fn(async () => {}),
}));

type Context = Parameters<NonNullable<NextAdapter['onBuildComplete']>>[0];
let root: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'output-schedule-'));
});

afterEach(async () => {
  vi.clearAllMocks();
  await fs.rm(root, { force: true, recursive: true });
});

async function runHook() {
  if (!adapter.onBuildComplete) throw new Error('Expected build hook');
  await adapter.onBuildComplete({
    projectDir: root,
    distDir: root,
    repoRoot: root,
    buildId: 'test',
    nextVersion: '16.6.0',
    routing: { rsc: {} },
    config: { basePath: '', images: { unoptimized: true } },
    outputs: {
      appPages: [],
      appRoutes: [],
      pages: [],
      pagesApi: [],
      staticFiles: [],
      prerenders: [],
    },
  } as unknown as Context);
}

it('starts Node while static is pending and waits for both before prerendering', async () => {
  let finishStatic!: () => void;
  const pending = new Promise<void>((resolve) => {
    finishStatic = resolve;
  });
  handlers.handleStaticOutputs.mockReturnValueOnce(pending);
  const sentinel = new Error('reached prerenders');
  handlers.handlePrerenderOutputs.mockRejectedValueOnce(sentinel);

  const result = expect(runHook()).rejects.toBe(sentinel);
  try {
    await vi.waitFor(() =>
      expect(handlers.handleNodeOutputs).toHaveBeenCalledOnce()
    );
    expect(handlers.handlePublicFiles).toHaveBeenCalledBefore(
      handlers.handleStaticOutputs
    );
    expect(handlers.handleStaticOutputs).toHaveBeenCalledOnce();
    expect(handlers.handlePrerenderOutputs).not.toHaveBeenCalled();
  } finally {
    finishStatic();
  }
  await result;
});

it('reports the static error first even if Node fails earlier', async () => {
  const error = new Error('static');
  let failStatic!: (error: Error) => void;
  const pending = new Promise<void>((_, reject) => {
    failStatic = reject;
  });
  handlers.handleStaticOutputs.mockReturnValueOnce(pending);
  handlers.handleNodeOutputs.mockRejectedValueOnce(new Error('node'));

  const result = runHook().catch((err: unknown) => err);
  try {
    await vi.waitFor(() =>
      expect(handlers.handleNodeOutputs).toHaveBeenCalledOnce()
    );
  } finally {
    failStatic(error);
  }
  expect(await result).toBe(error);
  expect(handlers.handlePrerenderOutputs).not.toHaveBeenCalled();
});

it('does not publish on Node error', async () => {
  const error = new Error('node');
  handlers.handleNodeOutputs.mockRejectedValueOnce(error);
  await expect(runHook()).rejects.toBe(error);
  expect(handlers.handlePrerenderOutputs).not.toHaveBeenCalled();
  await expect(
    fs.stat(path.join(root, 'output', 'config.json'))
  ).rejects.toMatchObject({ code: 'ENOENT' });
});
