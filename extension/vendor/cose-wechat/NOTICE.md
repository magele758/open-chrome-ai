# Third-Party Notice: `cose-wechat`

This directory contains a pinned, side-effect-free ESM build extracted from the
WeChat platform adapter of COSE for use by PageLens's `article-publish` workflow.

- Fork repository: https://github.com/magele758/cose (branch `feat/wechat-lib-export`)
- Upstream repository: https://github.com/doocs/cose
- License: Apache License, Version 2.0 (see `LICENSE-APACHE-2.0.txt` in this directory)
- Entry module: `packages/core/src/lib-wechat.js`
- Integrity & provenance manifest: `manifest.json`

Verify integrity with:

```bash
node scripts/sync-cose-wechat-lib.mjs --check
```
