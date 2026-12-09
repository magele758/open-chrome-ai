import { DEBUG_BUILD, debugLog, hydrateDebugLog, installNativeDebugLogSink, setDebugLogContext } from "../lib/debug-log.js";

setDebugLogContext({ surfaceMode: "panel", source: "pagelens-panel" });
installNativeDebugLogSink({ source: "pagelens-panel" });
hydrateDebugLog();
debugLog("panel.loaded", { build: DEBUG_BUILD, source: "sidepanel" });

console.info("[pagelens] module start");
