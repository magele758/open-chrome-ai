/**
 * Isolate subprocess pipe failures.
 * A child that exits in the same millisecond as a stdin write emits EPIPE
 * asynchronously. Without a listener, Node raises an uncaught exception and
 * takes down the host. Callers mark that runner failed and may spawn again.
 */

const BROKEN_PIPE = new Set([
  "EPIPE",
  "ECONNRESET",
  "ERR_STREAM_DESTROYED",
  "ERR_STREAM_PREMATURE_CLOSE",
  "ERR_STREAM_WRITE_AFTER_END",
]);

export function isBrokenPipe(err) {
  return BROKEN_PIPE.has(err?.code);
}

export function guardSubprocessPipes(child, onPipeError) {
  if (!child || child.__pagelensPipesGuarded) return child;
  try {
    child.__pagelensPipesGuarded = true;
  } catch {
    // A frozen test double still gets listeners below when its streams allow it.
  }
  const listen = (stream) => {
    if (!stream || typeof stream.on !== "function") return;
    stream.on("error", (err) => {
      try {
        onPipeError?.(err);
      } catch {
        // The parent process must stay alive even if the failure handler throws.
      }
    });
  };
  listen(child.stdin);
  listen(child.stdout);
  listen(child.stderr);
  return child;
}

export function endChildInput(child, input) {
  if (input === undefined || !child?.stdin || typeof child.stdin.end !== "function") return;
  guardSubprocessPipes(child, () => {});
  try {
    child.stdin.end(String(input));
  } catch (err) {
    if (!isBrokenPipe(err)) throw err;
  }
}
