import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const suite = path.resolve(here, "../flows/article-publish/tests/test_unified_article_publish.mjs");
const res = spawnSync(process.execPath, ["--test", suite], { stdio: "inherit" });
process.exit(res.status ?? 1);
