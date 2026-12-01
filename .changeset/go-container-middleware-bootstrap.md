---
"@next-community/adapter-vercel": patch
---

Allow a Go packager to return a container for `proxy.go` when the only assets are files Next.js generates for Node.js outputs: its bootstrap files, and the instrumentation hook with the files it traces. Continue rejecting separate application assets and leave executable middleware unchanged.
