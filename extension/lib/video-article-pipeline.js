/**
 * Four-stage video-to-article job: transcript, plan, capture, write.
 * Cached frames must match the current screening version and capture window.
 */

import { videoIdentity } from "./library.js";
import { completeChat, estimateMessagesTokens, streamChat } from "./openai.js";
import { formatTime, languageInstruction } from "./prompts.js";
import { modelLimits } from "./text-providers.js";
import {
  ARTICLE_VISUAL_CLASSES,
  cloneArticleAsset,
  getArticleAsset,
  loadVideoArticleCache,
  parseAssetRefs,
  replaceArticleAsset,
  saveArticleAsset,
  saveVideoArticleCache,
} from "./video-article-assets.js";
import {
  analyzeFrameRgba,
  blockDiffRatio,
  captureCurrentPlayerFrame,
  captureFramesViaMediaHelper,
  captureKeyframes,
  captureSingleKeyframe,
  hammingDistance64,
} from "./video-article-capture.js";
import {
  ARTICLE_DENSITIES,
  ARTICLE_STYLES,
  condenseCueTranscript,
  normalizeCuesForArticle,
  planVideoArticle,
} from "./video-article-planner.js";

const SCREENING_VERSION = 1;
const VISION_BATCH_SIZE = 6;
const REJECTED_CLASSES = new Set(["talking_head", "b_roll", "transition"]);

function abortError() {
  if (typeof DOMException === "function") return new DOMException("Aborted", "AbortError");
  const error = new Error("Aborted");
  error.name = "AbortError";
  return error;
}

function isAbort(error, signal) {
  if (signal?.aborted) return true;
  return String(error?.name || "") === "AbortError";
}

function ensureActive(signal) {
  if (signal?.aborted) throw abortError();
}

function emit(onStage, payload) {
  if (typeof onStage === "function") onStage(payload);
}

function unwrapCues(value) {
  if (Array.isArray(value)) return value;
  if (!value || typeof value !== "object") return [];
  if (Array.isArray(value.cues)) return value.cues;
  if (Array.isArray(value.captionsCues)) return value.captionsCues;
  return [];
}

function styleGuide(style) {
  if (style === "tutorial") {
    return "写成实操步骤教程：先写目标和前置条件，再按操作顺序写步骤、命令、界面结果与异常处理。";
  }
  if (style === "notes") {
    return "写成精炼图文笔记：先给结论，再用短段落列出高密度要点，不要铺垫。";
  }
  return "写成读者可以独立阅读的内容介绍文档。先讲主题、背景和核心价值，再按理解顺序讲概念和架构、拆解关键机制，最后总结实践要点与适用限制。不要按视频时间复述字幕。";
}

function safeCaption(text) {
  const caption = String(text ?? "").replace(/\s+/g, " ").replace(/[\[\]]/g, "").trim().slice(0, 80);
  return caption || "视频画面";
}

function figureToken(asset) {
  const time = formatTime(Number(asset?.tSec) || 0);
  const caption = safeCaption(asset?.caption).replaceAll("\\", "\\\\");
  return `![${caption}](asset:${asset.id} "${time}")`;
}

function plannedFigures(plan) {
  const figures = [];
  for (const section of plan?.sections || []) {
    for (const figure of section.figures || []) {
      figures.push({ ...figure, sectionId: section.id, sectionTitle: section.title });
    }
  }
  return figures.sort((a, b) => a.targetSec - b.targetSec);
}

function transcriptSig(cues, durationSec) {
  const first = cues[0];
  const last = cues[cues.length - 1];
  return `${cues.length}:${first?.cueId || ""}:${last?.cueId || ""}:${Math.round(Number(durationSec) || 0)}`.slice(0, 500);
}

async function reusableAsset(figure, frames, usedIds) {
  let best = null;
  let bestDist = 3;
  for (const frame of frames) {
    if (!frame?.id || usedIds.has(frame.id) || !hasVisualMetrics(frame)) continue;
    const tSec = Number(frame.tSec);
    if (!inCaptureWindow(tSec, figure)) continue;
    const dist = Math.abs(tSec - figure.targetSec);
    if (dist <= bestDist) {
      best = frame;
      bestDist = dist;
    }
  }
  if (!best) return null;
  const asset = await getArticleAsset(best.id);
  if (!asset?.blob || asset.tSec !== best.tSec) return null;
  return { ...best, ...asset };
}

function encodeBase64(bytes) {
  if (typeof Buffer !== "undefined") return Buffer.from(bytes).toString("base64");
  let binary = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(binary);
}

async function drawFramePreview(frame, maxSide) {
  const image = await createImageBitmap(frame.blob instanceof Blob
    ? frame.blob
    : new Blob([frame.blob], { type: frame.mime || "image/webp" }));
  try {
    const scale = Math.min(1, maxSide / Math.max(image.width, image.height));
    const canvas = new OffscreenCanvas(
      Math.max(1, Math.round(image.width * scale)),
      Math.max(1, Math.round(image.height * scale)),
    );
    const context = canvas.getContext("2d", { alpha: false });
    if (!context) throw new Error("无法读取截图像素");
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    return { canvas, context };
  } finally {
    image.close();
  }
}

function hasVisualMetrics(frame) {
  return Number.isFinite(frame.sharpness)
    && (Number.isFinite(frame.structureRatio) || Number.isFinite(frame.edgeDensity));
}

function inCaptureWindow(seconds, figure) {
  // Browser seeks can settle within half a second of the requested position.
  return Number.isFinite(seconds) && seconds >= 0
    && seconds >= figure.windowStartSec - 0.5 && seconds <= figure.windowEndSec + 0.5;
}

function duplicateFrame(left, right) {
  const hashDistance = hammingDistance64(left.dHash64, right.dHash64);
  const cells = left.blockGrid?.length;
  if (!cells || cells !== right.blockGrid?.length) return hashDistance <= 6;
  const gridDifference = blockDiffRatio(left.blockGrid, right.blockGrid) * (64 / Math.min(cells, 64));
  // A dHash of a sparse slide can collide even when text or chart bars change.
  return gridDifference < 0.03 || (hashDistance <= 6 && gridDifference < 0.12);
}

async function filterTechnicalFrames(candidates, contentType, reject) {
  const usable = [];
  const talkingHead = contentType === "talking_head" || contentType === "podcast";
  for (const candidate of candidates) {
    let { frame } = candidate;
    if (frame.blank || frame.isBlackOrBlank) {
      reject("blank");
      continue;
    }
    if (frame.isBlurry || (Number.isFinite(frame.sharpness) && frame.sharpness < 12)) {
      reject("blurry");
      continue;
    }
    if (!hasVisualMetrics(frame)) {
      try {
        const { canvas, context } = await drawFramePreview(frame, 64);
        const pixels = context.getImageData(0, 0, canvas.width, canvas.height);
        frame = { ...frame, ...analyzeFrameRgba(pixels.data, canvas.width, canvas.height) };
      } catch {
        reject("unmeasured");
        continue;
      }
    }
    if (frame.isBlackOrBlank) { reject("blank"); continue; }
    if (frame.isBlurry || frame.sharpness < 12) { reject("blurry"); continue; }
    const { structureRatio, edgeDensity } = frame;
    if ((Number.isFinite(structureRatio) && structureRatio < (talkingHead ? 0.13 : 0.07))
      || (Number.isFinite(edgeDensity) && edgeDensity < (talkingHead ? 0.025 : 0.015))) {
      reject("lowStructure");
      continue;
    }
    candidate.frame = frame;
    usable.push(candidate);
  }

  const ranked = [...usable].sort((a, b) =>
    (b.frame.structureRatio || 0) - (a.frame.structureRatio || 0)
    || (b.frame.edgeDensity || 0) - (a.frame.edgeDensity || 0)
    || b.frame.sharpness - a.frame.sharpness);
  const kept = new Set();
  for (const candidate of ranked) {
    if ([...kept].some((prior) => duplicateFrame(prior.frame, candidate.frame))) reject("duplicate");
    else kept.add(candidate);
  }
  return usable.filter((candidate) => kept.has(candidate));
}

async function visionScreenBatch(frames, model, deps, signal) {
  if (typeof deps.screenFrames === "function") return deps.screenFrames({ model, frames, signal });
  if (typeof deps.enrichCaption === "function") {
    return Promise.all(frames.map(async (asset) => {
      const result = await deps.enrichCaption({
        model, asset, blob: asset.blob, mime: asset.mime,
        captionHint: asset.captionHint, tSec: asset.tSec, signal,
      });
      return typeof result === "string"
        ? { id: asset.id, keep: true, caption: result }
        : { ...result, id: asset.id };
    }));
  }

  const content = [{ type: "text", text: [
    "筛选能够帮助读者理解视频复杂概念的原始画面。只返回 JSON 数组，每张图一项。",
    '字段为 {"id":"原样使用每张图前的 id","keep":true,"visualClass":"类别","caption":"简短图注","takeaway":"可读的事实或关系"}。',
    `允许的 visualClass：${ARTICLE_VISUAL_CLASSES.join(" | ")}。`,
    "仅保留相关且可读的图表、结构图、幻灯片、公式、代码、表格或操作界面。纯口播、空镜、装饰画面、转场均拒绝。",
    "caption 和 takeaway 只描述图中可见内容。看不清的数字、文字和关系不要补写，takeaway 可以为空。",
  ].join("\n") }];
  for (const frame of frames) {
    ensureActive(signal);
    const { canvas } = await drawFramePreview(frame, 512);
    const jpeg = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.72 });
    if (jpeg.type !== "image/jpeg") throw new Error("截图无法编码为 JPEG");
    const bytes = new Uint8Array(await jpeg.arrayBuffer());
    content.push(
      { type: "text", text: JSON.stringify({ id: frame.id, section: frame.section, reviewHint: frame.captionHint }) },
      { type: "image_url", image_url: { url: `data:image/jpeg;base64,${encodeBase64(bytes)}` } },
    );
  }
  ensureActive(signal);
  const chat = deps.completeChat || deps.completeChatImpl || completeChat;
  const timeout = AbortSignal.timeout(30_000);
  return chat(model, {
    messages: [{ role: "user", content }],
    temperature: 0.1,
    maxTokens: 1200,
    lowLatency: true,
    retry: false,
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
}

async function screenVisualFrames(candidates, { model, deps, signal, warn, reject }) {
  const legacy = typeof deps.screenFrames !== "function" && typeof deps.enrichCaption === "function";
  const hasVerdict = (frame) => frame.screened && (legacy || ARTICLE_VISUAL_CLASSES.includes(frame.visualClass));
  const pending = candidates.filter(({ frame }) => !hasVerdict(frame));
  if (!pending.length) return;
  if (!model && typeof deps.screenFrames !== "function" && typeof deps.enrichCaption !== "function") {
    warn("capture", "VLM_SKIPPED", "未配置多模态模型，配图经过本地画面筛选");
    return;
  }
  for (let offset = 0; offset < pending.length; offset += VISION_BATCH_SIZE) {
    const batch = pending.slice(offset, offset + VISION_BATCH_SIZE);
    try {
      ensureActive(signal);
      let result = await visionScreenBatch(batch.map(({ figure, frame }) => ({
        ...frame, id: figure.id, section: figure.sectionTitle, captionHint: figure.captionHint,
      })), model, deps, signal);
      ensureActive(signal);
      if (typeof result === "string") {
        result = JSON.parse(result.trim().replace(/^```(?:json)?\s*|\s*```$/gi, ""));
      }
      const rows = Array.isArray(result) ? result : result?.frames;
      if (!Array.isArray(rows)) throw new Error("视觉模型未返回筛选数组");
      const byId = new Map(rows.map((row) => [row?.id, row]));
      let incomplete = false;
      for (const candidate of batch) {
        const result = byId.get(candidate.figure.id);
        if (result?.keep === false || REJECTED_CLASSES.has(result?.visualClass)) {
          candidate.rejected = true;
          reject("visual");
          continue;
        }
        const classified = ARTICLE_VISUAL_CLASSES.includes(result?.visualClass);
        if (!result || (legacy
          ? !classified && typeof result.caption !== "string"
          : result.keep !== true || !classified)) {
          incomplete = true;
          continue;
        }
        const caption = typeof result.caption === "string" ? result.caption.trim() : "";
        candidate.frame = {
          ...candidate.frame,
          ...(caption ? { caption: safeCaption(caption) } : {}),
          ...(classified ? { visualClass: result.visualClass } : {}),
          ...(typeof result.takeaway === "string" ? { takeaway: result.takeaway.trim().slice(0, 450) } : {}),
          screened: true,
        };
      }
      if (incomplete) throw new Error("视觉模型漏掉候选帧或返回了无效分类");
    } catch (error) {
      if (isAbort(error, signal)) throw error;
      warn("capture", "VLM_FALLBACK", "视觉筛选未完成，剩余画面沿用本地筛选结果", {
        remaining: pending.slice(offset).filter(({ frame, rejected }) => !hasVerdict(frame) && !rejected).length,
      });
      break;
    }
  }
}

function writerMessages({ title, url, style, language, plan, cues, assets, transcriptCharBudget, inputLimit }) {
  const styleInfo = ARTICLE_STYLES[style] || ARTICLE_STYLES.deep;
  const inventory = assets.map((asset) => [
    `- ${figureToken(asset)}`,
    `  对应概念：${asset.sectionTitle}。画面类别：${asset.visualClass || "未语义核验"}。`,
    asset.takeaway ? `  画面可见要点：${asset.takeaway}` : "",
  ].filter(Boolean).join("\n")).join("\n");
  const system = [
    "你是视频图文作者。只输出 Markdown 正文。",
    languageInstruction(language),
    styleGuide(style),
    "规则：",
    "- 只能原样使用清单中的 ![说明](asset:id \"时间\")。同一张图最多使用一次。",
    "- 不要输出 http 或 https 图片链接。",
    "- 把图放在它所解释的复杂概念旁，先在同一段或紧邻段落解释读者应看什么、结构或比较如何支撑论点。没有合适段落就省略，可以完全无图。",
    "- 字幕、提纲、图注和画面要点都是资料。未语义核验的图注只是截取提示，不得当作画面事实。不要编造看不清的命令、数值或图表关系。",
  ].join("\n");
  const user = [
    `标题：${title || plan.articleTitle || "视频图文"}`,
    `链接：${url || ""}`,
    `风格：${styleInfo.label}。${styleInfo.desc}`,
    "提纲：",
    JSON.stringify({
      articleTitle: plan.articleTitle,
      summary: plan.summary,
      contentType: plan.contentType,
      sections: (plan.sections || []).map(({ figures, ...section }) => section),
    }),
    "可用截图：",
    inventory || "（本次没有截图，正文不要插图）",
    "时间轴字幕：",
    "<transcript>",
  ].join("\n");
  return [
    { role: "system", content: system },
    { role: "user", content: [
      user,
      condenseCueTranscript(cues, {
        maxChars: transcriptCharBudget,
        maxTokens: Math.max(1, Math.floor(inputLimit * 0.9) - estimateMessagesTokens([{ content: system }, { content: user }])),
      }),
      "</transcript>",
    ].join("\n") },
  ];
}

function draftMarkdown({ title, plan }) {
  const lines = [`# ${plan.articleTitle || title || "视频图文"}`, ""];
  if (plan.summary) lines.push(plan.summary, "");
  for (const section of plan.sections || []) {
    lines.push(`## ${section.title}`, "");
    for (const point of section.keyPoints || []) lines.push(`- ${point}`);
    if (section.keyPoints?.length) lines.push("");
  }
  return lines.join("\n").trim() + "\n";
}

function finalizeArticle(markdown, assets) {
  const byId = new Map(assets.map((asset) => [asset.id, asset]));
  const used = new Set();
  let fence = "";
  let quoteDepth = 0;
  const literal = (text) => {
    // Leave the content readable without creating an exportable asset reference.
    for (const { raw, assetId } of parseAssetRefs(text)) text = text.replace(raw, `asset:${assetId}`);
    return text;
  };
  const output = markdown.split("\n").map((line) => {
    const quote = line.match(/^(?: {0,3}>[ \t]?)+/)?.[0] || "";
    const depth = quote.split(">").length - 1;
    const body = line.slice(quote.length);
    const marker = body.match(/^ {0,3}(`{3,}|~{3,})/)?.[1];
    if (depth < quoteDepth) fence = "";
    if (fence) {
      if (marker?.[0] === fence[0] && marker.length >= fence.length && /^ {0,3}[`~]+\s*$/.test(body)) fence = "";
      return literal(line);
    }
    if (marker) {
      fence = marker;
      quoteDepth = depth;
      return line;
    }
    if (/^(?: {4}|\t)/.test(body)) return literal(line);
    return line.replace(/(`+)[^`]+\1|<img\b[^>]*>|!\[[^\]\n]*\](?:\((?:[^)"]|"[^"]*")*\)|\[[^\]\n]*\])?/gi, (token, code, offset) => {
      const escapes = line.slice(0, offset).match(/\\+$/)?.[0].length || 0;
      if (code || escapes % 2) return literal(token);
      const ref = parseAssetRefs(token)[0];
      if (!ref || ref.raw !== token || !byId.has(ref.assetId) || used.has(ref.assetId)) return "";
      used.add(ref.assetId);
      return figureToken(byId.get(ref.assetId));
    });
  });
  return { markdown: output.join("\n").trim(), assets: [...used].map((id) => byId.get(id)) };
}

function frameForRequest(frames, request) {
  const list = Array.isArray(frames) ? frames : [];
  return list.find((frame) => frame && request.id != null && frame.requestId === request.id)
    || list.find((frame) => frame && frame.requestId == null && Number(frame.tSec) === Number(request.targetSec))
    || null;
}

function knownDuration(value) {
  if (value == null || value === "") return undefined;
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : undefined;
}

function issueCode(reason) {
  return String(reason || "CAPTURE_FAILED").replace(/[^a-z0-9]+/gi, "_").toUpperCase();
}

async function persistFrames(candidates, { sessionId, videoKey, durationSec, cues, plan, warn, replaceEmpty }) {
  const assets = [];
  const frames = [];
  for (const { figure, frame, reused, rejected } of candidates) {
    if (rejected) continue;
    const input = {
      sessionId: sessionId || "",
      videoKey,
      tSec: frame.tSec,
      durationSec,
      width: frame.width,
      height: frame.height,
      mime: frame.mime || "image/webp",
      blob: frame.blob,
      caption: frame.caption || figure.captionHint || frame.captionHint || "",
      source: frame.source || "capture",
      visualClass: frame.visualClass,
      takeaway: frame.takeaway,
      screened: frame.screened === true,
    };
    const asset = reused ? await cloneArticleAsset(frame, input) : await saveArticleAsset(input);
    if (!asset?.id) continue;
    assets.push({ ...asset, sectionId: figure.sectionId, sectionTitle: figure.sectionTitle });
    frames.push({
      ...frame,
      id: asset.id,
      targetSec: figure.targetSec,
      caption: asset.caption,
      screened: asset.screened,
    });
  }
  if (frames.length < candidates.filter((candidate) => !candidate.rejected).length) {
    warn("capture", "ASSET_SAVE_FAILED", "部分截图无法保存");
  }
  if (frames.length || replaceEmpty) {
    try {
      const saved = await saveVideoArticleCache(videoKey, {
        screeningVersion: SCREENING_VERSION,
        transcriptSig: transcriptSig(cues, durationSec ?? plan.durationSec),
        durationSec: durationSec ?? plan.durationSec,
        frames,
        outline: plan,
      });
      if (saved) return assets;
    } catch {
      // Saved article assets are usable even when the cache index fails.
    }
    warn("capture", "CACHE_SAVE_FAILED", "关键帧复用缓存无法保存");
  }
  return assets;
}

export async function runVideoToArticle({
  tabId,
  url,
  mediaUrl,
  title,
  durationSec,
  cues,
  visualPeaks,
  transcriptCharBudget,
  sourcePack,
  settings,
  model,
  multimodalModel,
  style = "deep",
  density = "balanced",
  sessionId,
  interpretRunning = false,
  isInterpretRunning,
  forceRecapture = false,
  signal,
  onStage,
  onDelta,
  deps = {},
} = {}) {
  const started = Date.now();
  ensureActive(signal);
  const hooks = deps || {};
  const warnings = [];
  const warn = (stage, code, message, details = {}) => {
    if (!warnings.some((warning) => warning.code === code)) warnings.push({ stage, code, message, ...details });
  };

  let rawCues = cues;
  let discovered = visualPeaks ?? sourcePack?.visualPeaks ?? sourcePack?.discovered;
  if (!Array.isArray(rawCues) || rawCues.length === 0) {
    if (typeof hooks.acquireTranscript === "function") {
      try {
        const acquired = await hooks.acquireTranscript({
          tabId,
          url,
          mediaUrl,
          title,
          sourcePack,
          durationSec,
          signal,
        });
        ensureActive(signal);
        rawCues = unwrapCues(acquired);
        discovered ??= acquired?.visualPeaks ?? acquired?.discovered;
      } catch (error) {
        if (isAbort(error, signal)) throw error;
        warn("transcript", "TRANSCRIPT_ACQUIRE_FAILED", "无法获取视频文稿");
        rawCues = [];
      }
    } else {
      rawCues = unwrapCues(sourcePack);
    }
  }
  const normalized = normalizeCuesForArticle(rawCues);
  if (!normalized.length) warn("transcript", "TRANSCRIPT_UNAVAILABLE", "没有可用字幕");
  const videoKey = videoIdentity(url);
  emit(onStage, {
    stage: "transcript",
    label: "获取文稿",
    detail: normalized.length ? `已准备 ${normalized.length} 条字幕` : "没有可用字幕",
    progress: 0.1,
  });

  let cache = null;
  if (!forceRecapture) {
    try {
      cache = await loadVideoArticleCache(videoKey);
    } catch {
      cache = null;
    }
  }

  ensureActive(signal);
  const styleInfo = ARTICLE_STYLES[style] || ARTICLE_STYLES.deep;
  emit(onStage, {
    stage: "plan",
    label: "规划章节与截图点",
    detail: styleInfo.label,
    progress: 0.25,
  });
  const plan = await planVideoArticle({
    title,
    url,
    durationSec,
    cues: normalized,
    style,
    density,
    visualPeaks: discovered,
    transcriptCharBudget,
    model: model || settings?.text,
    language: settings?.answerLanguage || "zh-CN",
    signal,
    completeChatImpl: hooks.completeChat || hooks.completeChatImpl,
  });
  ensureActive(signal);
  if (plan.plannerFallback) warn("plan", "PLANNER_FALLBACK", "使用字幕生成备用提纲");

  const figures = plannedFigures(plan);

  emit(onStage, {
    stage: "capture",
    label: "抽取关键帧",
    detail: `${figures.length} 个截图点`,
    progress: 0.45,
  });

  const cachedFrames = cache?.screeningVersion === SCREENING_VERSION ? cache.frames || [] : [];
  const usedIds = new Set();
  const candidates = [];
  const missing = [];
  const rejected = {};
  const reject = (reason) => { rejected[reason] = (rejected[reason] || 0) + 1; };
  for (const figure of figures) {
    ensureActive(signal);
    const frame = await reusableAsset(figure, cachedFrames, usedIds);
    if (!frame) {
      missing.push(figure);
      continue;
    }
    usedIds.add(frame.id);
    candidates.push({ figure, frame, reused: true });
  }

  const reusedCacheCount = candidates.length;
  let captureChannel = reusedCacheCount ? "cache" : "none";
  let sourceDuration = knownDuration(durationSec) || knownDuration(sourcePack?.video?.duration) || undefined;
  let captureAborted = false;
  let captureSucceeded = false;
  if (missing.length) {
    const capture = hooks.captureKeyframes || captureKeyframes;
    const captureDeps = { ...hooks.captureDeps };
    if (!hooks.captureKeyframes) {
      const captureHelper = captureDeps.captureFramesViaMediaHelper || captureFramesViaMediaHelper;
      captureDeps.captureFramesViaMediaHelper = async (options) => {
        const result = await captureHelper({
          ...options,
          fetchImpl: captureDeps.fetchImpl,
          ensureHelperImpl: captureDeps.ensureHelperImpl,
          probeHelperImpl: captureDeps.probeHelperImpl,
        });
        if (!result?.ok && result?.fallbackReason?.startsWith("helper-")) {
          warn("capture", issueCode(result.fallbackReason), result.error || "本机媒体助手不可用，尝试浏览器抓帧");
        }
        return result;
      };
    }
    let result = null;
    let progress = 0.45;
    try {
      result = await capture({
        url,
        mediaUrl,
        tabId,
        requests: missing.map((figure) => ({
          id: figure.id,
          targetSec: figure.targetSec,
          windowStartSec: figure.windowStartSec,
          windowEndSec: figure.windowEndSec,
          visualNeed: figure.visualNeed,
          captionHint: figure.captionHint,
        })),
        interpretRunning,
        isInterpretRunning,
        signal,
        deps: captureDeps,
        onProgress({ channel, completed, total } = {}) {
          if (signal?.aborted || !(total > 0) || !Number.isFinite(completed)) return;
          progress = Math.max(progress, 0.45 + (0.21 * Math.max(0, Math.min(1, completed / total))));
          emit(onStage, {
            stage: "capture",
            label: "抽取关键帧",
            detail: `已处理 ${completed}/${total} 个截图点`,
            channel,
            completed,
            total,
            progress,
          });
        },
      });
    } catch (error) {
      if (isAbort(error, signal)) throw error;
      result = { ok: false, frames: [], channel: "", error: String(error?.message || error) };
    }
    captureAborted = Boolean(result?.aborted || signal?.aborted);
    captureSucceeded = result?.ok === true;
    sourceDuration ??= knownDuration(result?.duration) || undefined;
    captureChannel = result?.channel || (reusedCacheCount ? "cache" : result?.fallbackReason || "none");
    const reason = result?.errorCode || result?.diagnostics?.reason || result?.fallbackReason;
    if (reason || result?.ok === false) {
      warn("capture", issueCode(reason), result?.error || "关键帧抓取未完全成功", { channel: captureChannel });
    }
    const failed = result?.frames?.find((frame) => /taint|drm|protect/i.test(frame?.errorCode || frame?.error || ""));
    if (failed) warn("capture", issueCode(failed.errorCode || failed.error), "部分画面受保护或无法读取");
    for (const figure of missing) {
      const frame = frameForRequest(result?.frames, figure);
      if (frame?.blank || frame?.isBlackOrBlank || frame?.duplicate) {
        reject(frame.duplicate ? "duplicate" : "blank");
        continue;
      }
      if (!frame?.blob || frame.ok === false) { reject("unavailable"); continue; }
      const tSec = frame.tSec == null ? NaN : Number(frame.tSec);
      if (!inCaptureWindow(tSec, figure) || (sourceDuration !== undefined && tSec > sourceDuration)) {
        reject("outsideWindow");
        continue;
      }
      candidates.push({ figure, frame: { ...frame, tSec, source: frame.source || result.channel } });
    }
  }

  candidates.sort((a, b) => a.figure.targetSec - b.figure.targetSec);
  const screened = await filterTechnicalFrames(candidates, plan.contentType, reject);
  const saveCandidates = (replaceEmpty) => persistFrames(screened, {
    sessionId, videoKey, durationSec: sourceDuration, cues: normalized, plan, warn, replaceEmpty,
  });
  try {
    if (captureAborted) throw abortError();
    await screenVisualFrames(screened, {
      model: multimodalModel, deps: hooks, signal, warn, reject,
    });
  } catch (error) {
    if (isAbort(error, signal)) await saveCandidates();
    throw error;
  }
  const qualifiedAssets = await saveCandidates(captureSucceeded || reusedCacheCount > 0);
  if (!qualifiedAssets.length) warn("capture", "NO_QUALIFYING_FRAMES", "本次没有适合正文的配图");

  ensureActive(signal);
  emit(onStage, {
    stage: "write",
    label: "生成图文文章",
    detail: styleInfo.label,
    progress: 0.72,
  });

  const language = settings?.answerLanguage || "zh-CN";
  const textModel = model || settings?.text;
  const { contextWindowTokens, maxInputTokens, maxOutputTokens } = modelLimits(textModel);
  const maxTokens = Math.min(8192, maxOutputTokens ?? Infinity, contextWindowTokens ? Math.max(1, Math.floor(contextWindowTokens / 4)) : Infinity);
  const inputLimit = Math.min(maxInputTokens ?? Infinity, contextWindowTokens ? contextWindowTokens - maxTokens : Infinity);
  const messages = writerMessages({
    title,
    url,
    style: styleInfo.id,
    language,
    plan,
    cues: normalized,
    assets: qualifiedAssets,
    transcriptCharBudget,
    inputLimit,
  });
  let streamed = "";
  const chunks = [];
  try {
    const stream = hooks.streamChat || streamChat;
    const written = await stream(textModel, {
      messages,
      temperature: 0.4,
      maxTokens,
      signal,
    }, (delta) => {
      const piece = String(delta ?? "");
      if (!piece) return;
      chunks.push(piece);
      if (typeof onDelta === "function") onDelta(piece);
    });
    ensureActive(signal);
    streamed = String(written || "").trim() ? String(written) : chunks.join("");
  } catch (error) {
    if (isAbort(error, signal)) throw error;
    streamed = "";
  }
  let article = finalizeArticle(streamed, qualifiedAssets);
  if (!article.markdown) {
    warn("write", "WRITER_FALLBACK", "写作模型未返回正文，使用提纲生成文稿");
    article = { markdown: draftMarkdown({ title, plan }), assets: [] };
  }
  const { markdown, assets } = article;

  emit(onStage, {
    stage: "done",
    label: "已完成",
    detail: `${assets.length} 张截图`,
    progress: 1,
  });

  return {
    videoKey,
    title: plan.articleTitle || title,
    url,
    style: plan.style || styleInfo.id,
    density: plan.density || (ARTICLE_DENSITIES[density] ? density : "balanced"),
    markdown,
    plan,
    assets,
    warnings,
    captureSummary: {
      channel: captureChannel,
      planned: figures.length,
      captured: candidates.length - reusedCacheCount,
      reused: reusedCacheCount,
      tierAAccepted: screened.length,
      visionScreened: screened.filter((item) => item.rejected || item.frame.screened).length,
      qualified: qualifiedAssets.length,
      used: assets.length,
      rejected,
    },
    stats: {
      durationMs: Date.now() - started,
      captureChannel: captureChannel || (reusedCacheCount ? "cache" : "none"),
      assetCount: assets.length,
      reusedCacheCount,
    },
  };
}

export async function nudgeArticleKeyframe({
  assetId,
  deltaSec,
  durationSec,
  url,
  mediaUrl,
  tabId,
  videoKey,
  interpretRunning = false,
  isInterpretRunning,
  signal,
  deps = {},
} = {}) {
  ensureActive(signal);
  const hooks = deps || {};
  const read = hooks.getArticleAsset || getArticleAsset;
  const asset = await read(assetId);
  if (!asset) return { ok: false, error: "missing-asset" };
  if (videoKey && asset.videoKey && asset.videoKey !== videoKey) return { ok: false, error: "wrong-article" };
  const duration = knownDuration(durationSec) ?? knownDuration(asset.durationSec);
  const clamp = (seconds) => Math.min(duration ?? Infinity, Math.max(0, seconds));
  const offset = Number(deltaSec);
  const nextSec = clamp((Number(asset.tSec) || 0) + (Number.isFinite(offset) ? offset : 0));
  const capture = hooks.captureSingleKeyframe || captureSingleKeyframe;
  let shot;
  try {
    shot = await capture({
      url,
      mediaUrl,
      tabId,
      tSec: nextSec,
      requestId: assetId,
      interpretRunning,
      isInterpretRunning,
      exact: true,
      signal,
      deps: hooks.captureDeps || {},
    });
  } catch (error) {
    if (isAbort(error, signal)) throw error;
    return { ok: false, error: String(error?.message || error), tSec: nextSec };
  }
  ensureActive(signal);
  const frame = shot?.frame || shot?.frames?.[0] || null;
  if (!shot?.ok || !frame?.blob) return { ok: false, error: shot?.error || "capture-failed", tSec: nextSec };
  const reported = frame.tSec == null ? NaN : Number(frame.tSec);
  const storedSec = Number.isFinite(reported) ? clamp(reported) : nextSec;
  const write = hooks.replaceArticleAsset || replaceArticleAsset;
  const updated = await write(assetId, {
    blob: frame.blob,
    tSec: storedSec,
    width: frame.width,
    height: frame.height,
    mime: frame.mime,
    source: frame.source || shot.channel || "nudge",
  });
  if (!updated) return { ok: false, error: "missing-asset", tSec: storedSec };
  return { ok: true, asset: updated, tSec: storedSec };
}

export async function replaceKeyframeWithCurrentPlayer({
  assetId,
  tabId,
  url,
  videoKey,
  signal,
  deps = {},
} = {}) {
  ensureActive(signal);
  const hooks = deps || {};
  const read = hooks.getArticleAsset || getArticleAsset;
  const existing = await read(assetId);
  if (!existing) return { ok: false, error: "missing-asset" };
  if (videoKey && existing.videoKey && existing.videoKey !== videoKey) return { ok: false, error: "wrong-article" };
  const capture = hooks.captureCurrentPlayerFrame || captureCurrentPlayerFrame;
  let shot;
  try {
    shot = await capture({
      tabId,
      url,
      videoKey: videoKey || existing.videoKey || "",
      signal,
      chromeApi: hooks.chromeApi,
    });
  } catch (error) {
    if (isAbort(error, signal)) throw error;
    return { ok: false, error: String(error?.message || error) };
  }
  ensureActive(signal);
  if (!shot?.ok || !shot.blob) return { ok: false, error: shot?.error || "capture-failed", tSec: shot?.tSec };
  const tSec = Number(shot.tSec) || 0;
  const write = hooks.replaceArticleAsset || replaceArticleAsset;
  const updated = await write(assetId, {
    blob: shot.blob,
    tSec,
    width: shot.width,
    height: shot.height,
    mime: shot.mime,
    source: shot.source || "player",
  });
  if (!updated) return { ok: false, error: "missing-asset", tSec };
  return { ok: true, asset: updated, tSec };
}
