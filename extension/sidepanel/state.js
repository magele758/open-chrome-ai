import "./panel-log.js";
import { getActiveSession } from "./session-store.js";
import { defaultSettings } from "../lib/storage.js";

const state = {
  settings: defaultSettings(),
  tab: null,
  pack: null,
  share: true,
  surfaceMode: "sidepanel",
  surfaceTabId: null,
  pinnedTabId: null,
  focusRailOpen: true,
  surfaceCoordinator: null,
  view: "chat",
  skills: [],
  skillsMetaReady: false,
  skillsMetaLoading: false,
  skillsMetaError: "",
  windowId: null,
  histQuery: "",
  histSort: "recent",
  transcribe: null,
  recordAbort: null,
  workAbort: null,
  interpret: null,
  interpretErrors: {},
  interpretPending: {},
  siCapture: null,
  originalAudioOn: true,
  library: { configured: false, granted: false, name: "" },
  textProviderUi: { adding: false, editingId: "", query: "", addModel: {}, msg: "", err: "" },
  skillFolder: { configured: false, granted: false, name: "", count: 0 },
  nativeHost: { ok: false, checked: false },
  dubPlaying: false,
  currentClipMsg: null,
  activeRecallClippings: [],
  dismissedRecallUrls: new Set(),
  review: {
    type: "daily",
    date: Date.now(),
    selectedClippingIds: new Set(),
    activeClippings: [],
    activeReview: null,
    generating: false,
    abort: null,
    lastPeriodKey: null,
  },
  mediaExpanded: true,
  toolsExpanded: false,
  tasksExpanded: true,
  videoSummary: null,
  videoArticlePreset: { style: "deep", density: "balanced" },
  mediaTab: null,
  mediaPack: null,
  pageRevision: 0,
  dismissedPage: null,
  sideChatUi: {
    open: false,
    view: "thread", // "list" | "thread"
    activeId: "",
    filter: "all", // "all" | "active" | "resolved" | "pinned"
    sort: "position", // "position" | "recent"
    query: "",
    wide: false,
    splitWidth: 340,
    drawerWidth: 0,
    armedDeleteId: "",
    pendingSelection: null,
  },
};

const SESSION_FIELDS = [
  ["sessionId", "id"],
  ["sessionCreatedAt", "createdAt"],
  ["sessionPages", "pages"],
  ["messages", "messages"],
  ["sideChats", "sideChats"],
  ["image", "image"],
  ["chatRef", "chatRef"],
  ["busy", "busy"],
  ["abort", "abort"],
  ["stopIntent", "stopIntent"],
  ["videoArticle", "videoArticle"],
  ["run", "run"],
  ["taskGroupId", "taskGroupId"],
  ["activeToolDomains", "activeToolDomains"],
  ["sessionHitlOverride", "sessionHitlOverride"],
  ["hitlApprovedOrigins", "hitlApprovedOrigins"],
  ["injectionSuspected", "injectionSuspected"],
  ["capsule", "capsule"],
  ["taint", "taint"],
  ["refLabel", "refLabel"],
];

function bindRecordField(obj, prop, recordKey) {
  Object.defineProperty(obj, prop, {
    enumerable: true,
    configurable: true,
    get() {
      return getActiveSession()?.[recordKey];
    },
    set(value) {
      const session = getActiveSession();
      if (session) session[recordKey] = value;
    },
  });
}

for (const [prop, recordKey] of SESSION_FIELDS) bindRecordField(state, prop, recordKey);
bindRecordField(state.sideChatUi, "runningIds", "sideChatRunningIds");
bindRecordField(state.sideChatUi, "aborts", "sideChatAborts");

export {
  state,
};
