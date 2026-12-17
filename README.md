# Next.js Vercel Deployment Adapter

This repo contains the Vercel deployment adapter for Next.js. It does not need to be used directly as it will be auto configured when deploying on Vercel.

For debugging use cases you can install this package locally and configure it in your `next.config`. It is recommended to leave this automatically configured to receive automatic fixes.

```sh
npm i @next-community/adapter-vercel@latest
```

```ts
// next.config.ts
import { NextConfig } from 'next' 

const nextConfig: NextConfig = {
  experimental: {
    adapterPath: require.resolve('@next-community/adapter-vercel')
  }
}

export default nextConfig
```

## Release automation

After publishing the adapter, the Release workflow calls the shared Bump Adapter
Version workflow to push a dependency bump branch in `vercel/vercel-internal`.

To retry a bump or bump to another already-published version, run Bump Adapter
Version from the GitHub Actions tab and enter `adapter_version`, or use the CLI:

```sh
gh workflow run bump_adapter_version.yml --repo nextjs/adapter-vercel -f adapter_version=0.1.0-beta.48
```

Both entry points use the same bump job and the `VERCEL_CLI_PR_TOKEN` repository
secret. Manual runs do not publish a package. The workflow must be merged into
`main` before manual dispatch is available.
