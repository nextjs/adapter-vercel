---
"@next-community/adapter-vercel": patch
---

Fix `modifyWithRewriteHeaders` dropping the trailing `$` anchor, mutating external `afterFiles` rewrites, inserting `$rscsuff` after `#hash` fragments, and appending `$rscsuff` when `rewrite.src` did not gain an `rscsuff` capture group.
