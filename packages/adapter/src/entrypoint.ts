import type { NextAdapter } from 'next';

type SelectedAdapter = Required<
  Pick<NextAdapter, 'getCapabilities' | 'modifyConfig' | 'onBuildComplete'>
>;

function selectedAdapter(): SelectedAdapter {
  return process.env.NEXT_USE_GO_BUILDER === '1'
    ? require('./go/index.js')
    : require('./typescript.js');
}

const adapter: NextAdapter = {
  name: 'Vercel',
  getCapabilities(ctx) {
    return selectedAdapter().getCapabilities(ctx);
  },
  modifyConfig(config, ctx) {
    return selectedAdapter().modifyConfig(config, ctx);
  },
  onBuildComplete(ctx) {
    return selectedAdapter().onBuildComplete(ctx);
  },
};

// @ts-ignore the package exposes the CommonJS adapter interface.
export = adapter;
