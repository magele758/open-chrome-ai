# Third-Party Notice — `cose-platforms`

`cose-platforms.mjs` is a pinned, side-effect-free ESM library build derived from:

- Fork: https://github.com/magele758/cose (branch `feat/platforms-esm-lib`)
- Upstream: https://github.com/doocs/cose

Licensed under the Apache License, Version 2.0 (see [`LICENSE-APACHE-2.0.txt`](./LICENSE-APACHE-2.0.txt)).

Modifications in this derivative bundle:
- Extracted pure platform synchronization drivers (`zhihu`, `xiaohongshu`, `bilibili`, `douyin`, `juejin`, `csdn`, `toutiao`, `wangyihao`) and account detection without background listeners, offscreen document creation, or declarativeNetRequest rules.
- Added optional `helpers.withDebugger` injection to Xiaohongshu and Douyin drivers so PageLens serializes debugger access cleanly.
