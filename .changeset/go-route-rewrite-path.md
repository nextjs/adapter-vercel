---
'@next-community/adapter-vercel': patch
---

Pass routing metadata separately to dynamic Go handlers. Config and proxy rewrites set the resolved params while the handler retains the original request pathname.
