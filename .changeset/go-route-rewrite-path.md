---
'@next-community/adapter-vercel': patch
---

Forward the resolved pathname to dynamic Go route handlers after Next.js config and proxy rewrites so the handler receives the destination URL and resolves its path parameters correctly.
