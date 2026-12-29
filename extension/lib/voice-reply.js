const MAX_REPLY_LENGTH = 420;
const FINAL_EVENTS = new Set(["end", "interrupted", "cancelled", "error"]);

function stripCodeBlocks(text) {
  const prose = [];
  let fence = "";
  let inIndentedCode = false;
  let afterBlank = true;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/^ {0,3}(?:>[ \t]?)+/, "");
    const marker = line.match(/^ {0,3}(\x60{3,}|~{3,})(.*)$/);
    if (fence) {
      if (marker?.[1].startsWith(fence) && !marker[2].trim()) fence = "";
      continue;
    }
    if ((afterBlank || inIndentedCode) && /^(?: {4}|\t)[ \t]*\S/.test(line)) {
      inIndentedCode = true;
      continue;
    }
    afterBlank = !line.trim();
    if (!afterBlank) inIndentedCode = false;
    if (marker && (marker[1][0] === "~" || !marker[2].includes("\x60"))) {
      fence = marker[1];
      afterBlank = true;
    } else {
      prose.push(line);
    }
  }
  return prose.join("\n");
}

function cleanVoiceReply(text) {
  return stripCodeBlocks(String(text ?? ""))
    .replace(/<pre\b[^>]*>[\s\S]*?<\/pre>/gi, " ")
    .replace(/^\s{0,3}\[[^\]\n]+\]:[^\n]+$/gm, "")
    .replace(/!?\[([^\]\n]*)\](?:\([^)\n]*\)|\[[^\]\n]*\])/g, "$1")
    .replace(/<\/?[a-z][^>\n]*>/gi, " ")
    .replace(/^\s{0,3}(?:#{1,6}\s+|[-+*]\s+|\d+[.)]\s+)/gm, "")
    .replace(/^\s{0,3}(?:[-=*_]\s*){3,}$/gm, "")
    .replace(/(\*{1,3}|_{1,3}|~~)(?=\S)([^\n]+?)\1(?!\w)/g, "$2")
    .replace(/\x60+/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_REPLY_LENGTH)
    .replace(/[\uD800-\uDBFF]$/, "")
    .trimEnd();
}

export function createVoiceReplyController({
  ttsApi = globalThis.chrome?.tts,
  enabled = false,
  rate = 1.0,
  onSpeakingChange,
} = {}) {
  let speaking = false;
  let generation = 0;
  let replyEnabled = enabled === true;

  function setSpeaking(next) {
    if (speaking === next) return;
    speaking = next;
    onSpeakingChange?.(speaking);
  }

  function stop() {
    generation++;
    try {
      ttsApi?.stop?.();
    } catch {
      // Keep microphone handling independent of an unavailable speech engine.
    } finally {
      setSpeaking(false);
    }
  }

  function speak(text) {
    if (!replyEnabled || typeof ttsApi?.speak !== "function") return false;
    const cleanText = cleanVoiceReply(text);
    if (!cleanText) return false;

    const requestedGeneration = ++generation;
    const finish = () => {
      if (requestedGeneration !== generation) return;
      generation++;
      setSpeaking(false);
    };
    // Apply the echo gate as soon as speech is requested.
    setSpeaking(true);
    if (requestedGeneration !== generation) return false;
    try {
      const request = ttsApi.speak(cleanText, {
        rate,
        enqueue: false,
        requiredEventTypes: ["end"],
        onEvent: (event) => {
          if (FINAL_EVENTS.has(event.type)) finish();
        },
      }, () => {
        if (globalThis.chrome?.runtime?.lastError) finish();
      });
      request?.catch?.(finish);
      return true;
    } catch {
      finish();
      return false;
    }
  }

  return {
    get speaking() { return speaking; },
    get enabled() { return replyEnabled; },
    setEnabled(next) {
      replyEnabled = next === true;
      if (!replyEnabled && speaking) stop();
    },
    speak,
    stop,
  };
}
