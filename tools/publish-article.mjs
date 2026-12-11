#!/usr/bin/env node
/**
 * One-command unified entry point for PageLens article publishing.
 *
 *   node tools/publish-article.mjs                                              # 存 localhost:8080 当前文章到微信公众号草稿（带核验）
 *   node tools/publish-article.mjs --platforms 微信公众号,知乎,小红书,B站,掘金   # 内置多平台，默认只存草稿
 *   node tools/publish-article.mjs --platforms 知乎,B站 --mode publish          # 仅支持自动发布的非微信平台才会提交
 *   node tools/publish-article.mjs accounts                                     # 查看九个内置平台哪些已登录
 *   node tools/publish-article.mjs --title "标题" --html-file ./wechat.html
 *   node tools/publish-article.mjs check --reverify
 *   node tools/publish-article.mjs status --probe dev_status
 */

import {
  cmdPublish,
  parseCliArgs,
} from "../.agents/skills/pagelens-article-publish/scripts/article-publish.mjs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SUBCOMMANDS = new Set(["publish", "accounts", "draft", "check", "status", "help"]);
const rawArgs = process.argv.slice(2);
const first = rawArgs[0];

if (first === "-h" || first === "--help" || (first && SUBCOMMANDS.has(first))) {
  const script = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../.agents/skills/pagelens-article-publish/scripts/article-publish.mjs",
  );
  const res = spawnSync(process.execPath, [script, ...rawArgs], { stdio: "inherit" });
  process.exit(res.status ?? 1);
}

const { opts } = parseCliArgs(["publish", ...rawArgs]);
cmdPublish(opts)
  .then((result) => {
    console.log(JSON.stringify(result.output, null, 2));
    process.exit(result.exitCode);
  })
  .catch((error) => {
    console.log(JSON.stringify({
      ok: false,
      code: error?.code || "INVALID_INPUT",
      error: error?.message || String(error),
    }, null, 2));
    process.exit(1);
  });
