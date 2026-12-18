import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

const title = "选择商品目录";
const settings = { timeout: 120_000, maxBuffer: 16 * 1024, encoding: "utf8" };
const PICKER_GRACE_MS = 700;
const PICKER_KILL_WAIT_MS = 500;
const detached = process.platform !== "win32";
const activePickerChildren = new Set();
let pickerEpoch = 0;
const macPicker = `
ObjC.import('AppKit');
var app = $.NSApplication.sharedApplication;
app.setActivationPolicy($.NSApplicationActivationPolicyRegular);
var panel = $.NSOpenPanel.openPanel;
panel.title = '${title}';
panel.canChooseFiles = false;
panel.canChooseDirectories = true;
panel.allowsMultipleSelection = false;
panel.canCreateDirectories = false;
panel.level = $.NSModalPanelWindowLevel;
panel.orderFrontRegardless;
app.activateIgnoringOtherApps(true);
JSON.stringify(String(panel.runModal) === String($.NSModalResponseOK) ? ObjC.unwrap(panel.URL.path) : null);
`;

function signalPicker(child, signal) {
  if (!child.pid) return false;
  try {
    process.kill(detached ? -child.pid : child.pid, signal);
    return true;
  } catch {
    return false;
  }
}

async function waitForPickerExit(child, waitMs) {
  const deadline = Date.now() + waitMs;
  while (signalPicker(child, 0)) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return false;
    await delay(Math.min(remaining, 25));
  }
  return true;
}

function run(command, args, { timeout, maxBuffer, encoding }) {
  return new Promise((resolve, reject) => {
    // execFile does not forward detached. Each dialog needs its own process group.
    const child = spawn(command, args, { detached, stdio: ["ignore", "pipe", "pipe"] });
    let failure;
    let termination;
    const picker = {
      stop(graceMs) {
        termination ??= (async () => {
          clearTimeout(timer);
          failure ??= Object.assign(new Error("Directory picker stopped"), { killed: true });
          if (signalPicker(child, "SIGTERM") && !await waitForPickerExit(child, graceMs)) {
            signalPicker(child, "SIGKILL");
            await waitForPickerExit(child, PICKER_KILL_WAIT_MS);
          }
          child.stdout.destroy();
          child.stderr.destroy();
          activePickerChildren.delete(picker);
          reject(failure);
        })();
        return termination;
      },
    };
    activePickerChildren.add(picker);

    const stdout = [];
    const stderr = [];
    for (const [stream, chunks] of [[child.stdout, stdout], [child.stderr, stderr]]) {
      let bytes = 0;
      stream.on("data", (chunk) => {
        if (failure) return;
        bytes += chunk.length;
        if (bytes > maxBuffer) {
          failure = new Error("Directory picker output exceeds maxBuffer");
          void picker.stop(PICKER_GRACE_MS);
          return;
        }
        chunks.push(chunk);
      });
    }

    const timer = setTimeout(() => void picker.stop(PICKER_GRACE_MS), timeout);
    child.once("error", (error) => { failure ??= error; });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (termination) return;
      activePickerChildren.delete(picker);
      if (failure) reject(failure);
      else if (code === 0) resolve({ stdout: Buffer.concat(stdout).toString(encoding) });
      else reject(Object.assign(new Error("Directory picker failed"), {
        code,
        stderr: Buffer.concat(stderr).toString(encoding),
      }));
    });
  });
}

export async function reapPickerProcesses({ graceMs = PICKER_GRACE_MS } = {}) {
  pickerEpoch++;
  await Promise.all([...activePickerChildren].map((picker) => picker.stop(graceMs)));
}

export async function pickProductDirectory({ platform = process.platform, execute = run } = {}) {
  const epoch = pickerEpoch;
  const dialogs = platform === "darwin" ? [
    ["/usr/bin/osascript", ["-l", "JavaScript", "-e", macPicker]],
  ] : platform === "linux" ? [
    ["zenity", ["--file-selection", "--directory", `--title=${title}`]],
    ["kdialog", ["--getexistingdirectory", ".", "--title", title]],
  ] : [];
  for (const [command, args] of dialogs) {
    if (execute === run && epoch !== pickerEpoch) throw new Error("目录选择已关闭，请重新选择。");
    try {
      const { stdout } = await execute(command, args, settings);
      return platform === "darwin" ? JSON.parse(stdout) : stdout.replace(/\r?\n$/u, "") || null;
    } catch (error) {
      if (error.code === "ENOENT") continue;
      if (platform === "linux" && error.code === 1 && !error.stderr?.trim()) return null;
      if (error.killed) throw new Error("目录选择已超时，请重新选择。");
      throw new Error("无法打开系统目录选择器，请检查本机桌面环境后重试。");
    }
  }
  throw new Error(platform === "linux"
    ? "请在本机安装 Zenity 或 KDialog 以打开目录选择器。"
    : "当前系统不支持本机目录选择器。可在商品资料中输入 JSON。");
}
