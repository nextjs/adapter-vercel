---
"@next-community/adapter-vercel": patch
---

Omit `images` from the Vercel output config when `images.unoptimized` is `true` or `images.loader` is not `'default'`, matching the legacy `@vercel/next` builder.
