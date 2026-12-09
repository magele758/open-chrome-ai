/**
* @license Apache-2.0
* cose-wechat — fixed-version ESM build of the COSE WeChat platform library.
* Derivative work of the magele758/cose fork (https://github.com/magele758/cose)
* and upstream doocs/cose (https://github.com/doocs/cose).
* SPDX-License-Identifier: Apache-2.0
*/
//#region ../../packages/core/src/utils.js
/**
* 注入通用工具函数到页面主世界
* 此函数会在页面中定义 window.waitFor 和 window.setInputValue
*/
function injectCommonUtils() {
	window.waitFor = (selector, timeout = 1e4) => {
		return new Promise((resolve) => {
			const el = document.querySelector(selector);
			if (el) return resolve(el);
			const observer = new MutationObserver(() => {
				const el = document.querySelector(selector);
				if (el) {
					observer.disconnect();
					resolve(el);
				}
			});
			observer.observe(document.body, {
				childList: true,
				subtree: true
			});
			setTimeout(() => {
				observer.disconnect();
				resolve(document.querySelector(selector));
			}, timeout);
		});
	};
	window.setInputValue = (el, value) => {
		if (!el || !value) return;
		el.focus();
		if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") {
			const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set || Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
			if (nativeSetter) nativeSetter.call(el, value);
			else el.value = value;
			el.dispatchEvent(new Event("input", { bubbles: true }));
			el.dispatchEvent(new Event("change", { bubbles: true }));
		} else if (el.contentEditable === "true") {
			el.innerHTML = value.replace(/\n/g, "<br>");
			el.dispatchEvent(new Event("input", { bubbles: true }));
		}
	};
	return true;
}
/**
* 在页面中注入通用工具函数
* @param {object} chrome - Chrome API 对象
* @param {number} tabId - 目标 tab ID
* @returns {Promise<void>}
*/
async function injectUtils(chrome, tabId) {
	await chrome.scripting.executeScript({
		target: { tabId },
		func: injectCommonUtils,
		world: "MAIN"
	});
}
//#endregion
//#region ../../packages/core/src/platforms/wechat.js
var WechatPlatform = {
	id: "wechat",
	name: "WeChat",
	icon: "https://res.wx.qq.com/a/wx_fed/assets/res/NTI4MWU5.ico",
	url: "https://mp.weixin.qq.com",
	publishUrl: "https://mp.weixin.qq.com/cgi-bin/appmsg?t=media/appmsg_edit_v2&action=edit&isNew=1&type=10",
	title: "微信公众号",
	type: "wechat"
};
function getEditorArea(editor) {
	return (editor?.clientHeight || 0) * (editor?.clientWidth || 0);
}
function isWechatTitleEditor(editor, titleEditor) {
	return Boolean(editor) && (editor === titleEditor || Boolean(editor.closest?.(".title-editor__input")));
}
function pickWechatBodyProseMirrorCandidate(nodes, { titleInput, titleEditor } = {}) {
	const bodyCandidates = nodes.filter((editor) => !isWechatTitleEditor(editor, titleEditor));
	if (bodyCandidates.length === 0) return null;
	if (bodyCandidates.length === 1) return bodyCandidates[0];
	const byPlaceholder = bodyCandidates.find((editor) => (editor.textContent || "").includes("从这里开始写正文"));
	if (byPlaceholder) return byPlaceholder;
	if (titleInput) {
		const band = titleInput.getBoundingClientRect();
		const belowTitle = bodyCandidates.filter((editor) => {
			return editor.getBoundingClientRect().top >= band.bottom - 8;
		});
		if (belowTitle.length > 0) return belowTitle.sort((a, b) => getEditorArea(b) - getEditorArea(a))[0];
	}
	return bodyCandidates.sort((a, b) => getEditorArea(b) - getEditorArea(a))[0];
}
async function fillWechatContent(title, rawHtmlBody, requireNewDraft = false) {
	const isNewDraftLoc = (loc) => {
		if (!loc || loc.origin !== "https://mp.weixin.qq.com") return false;
		if (String(loc.pathname || "") !== "/cgi-bin/appmsg") return false;
		let params;
		try {
			params = new URLSearchParams(loc.search || "");
		} catch {
			return false;
		}
		let hasEditAction = false;
		for (const [k, v] of params.entries()) {
			const key = k.toLowerCase();
			const val = String(v || "").trim();
			if (key === "appmsgid" && val) return false;
			if (key === "type" && val === "77") return false;
			if (key === "action") {
				if (val !== "edit") return false;
				hasEditAction = true;
			}
		}
		return hasEditAction;
	};
	const loc = typeof location !== "undefined" ? location : globalThis.window?.location;
	if (loc) {
		if (loc.origin !== "https://mp.weixin.qq.com") return {
			success: false,
			error: "当前页面不在 mp.weixin.qq.com，拒绝填充内容"
		};
		if (requireNewDraft === true && !isNewDraftLoc(loc)) return {
			success: false,
			abortedByGuard: true,
			error: "当前页面不是新建草稿页或已绑定已有 appmsgid，拒绝覆盖草稿"
		};
	} else if (requireNewDraft === true) return {
		success: false,
		abortedByGuard: true,
		error: "缺少页面地址信息，拒绝覆盖草稿"
	};
	function normalizeHtml(html) {
		if (!html) return html;
		return html.replace(/<!--\s*(?:Start|End)Fragment\s*-->/gi, "").replace(/<meta\b[^>]*>/gi, "").replace(/<\/?(?:html|head|body)\b[^>]*>/gi, "").trim();
	}
	const htmlBody = normalizeHtml(rawHtmlBody);
	/**
	* 后台改版后可能存在多个 `.ProseMirror`（标题区也可能是 ProseMirror），
	* `querySelector('.ProseMirror')` 常会命中标题编辑器，导致正文 HTML 被贴进标题。
	* 另外，正文编辑器有时会比标题编辑器晚挂载，这时也要继续等待，不能把唯一节点误判成正文。
	*/
	function pickWechatBodyProseMirror() {
		function getEditorArea(editor) {
			return (editor?.clientHeight || 0) * (editor?.clientWidth || 0);
		}
		function isWechatTitleEditor(editor, titleEditor) {
			return Boolean(editor) && (editor === titleEditor || Boolean(editor.closest?.(".title-editor__input")));
		}
		function pickCandidate(nodes, { titleInput, titleEditor } = {}) {
			const bodyCandidates = nodes.filter((editor) => !isWechatTitleEditor(editor, titleEditor));
			if (bodyCandidates.length === 0) return null;
			if (bodyCandidates.length === 1) return bodyCandidates[0];
			const byPlaceholder = bodyCandidates.find((editor) => (editor.textContent || "").includes("从这里开始写正文"));
			if (byPlaceholder) return byPlaceholder;
			if (titleInput) {
				const band = titleInput.getBoundingClientRect();
				const belowTitle = bodyCandidates.filter((editor) => {
					return editor.getBoundingClientRect().top >= band.bottom - 8;
				});
				if (belowTitle.length > 0) return belowTitle.sort((a, b) => getEditorArea(b) - getEditorArea(a))[0];
			}
			return bodyCandidates.sort((a, b) => getEditorArea(b) - getEditorArea(a))[0];
		}
		const nodes = [...document.querySelectorAll(".ProseMirror")];
		if (nodes.length === 0) return null;
		return pickCandidate(nodes, {
			titleInput: document.querySelector("#title"),
			titleEditor: document.querySelector(".title-editor__input .ProseMirror")
		});
	}
	async function waitForBodyEditor(timeout = 15e3) {
		const start = Date.now();
		while (Date.now() - start < timeout) {
			const el = pickWechatBodyProseMirror();
			if (el) return el;
			await new Promise((r) => setTimeout(r, 100));
		}
		return pickWechatBodyProseMirror();
	}
	try {
		const titleInput = await window.waitFor("#title", 15e3);
		const titleEditor = await window.waitFor(".title-editor__input .ProseMirror", 15e3);
		if ((titleInput || titleEditor) && title) {
			if (titleEditor) {
				titleEditor.focus();
				titleEditor.innerHTML = "";
				titleEditor.textContent = title;
				titleEditor.dispatchEvent(new Event("input", { bubbles: true }));
				titleEditor.dispatchEvent(new Event("change", { bubbles: true }));
			}
			if (titleInput) titleInput.focus();
			const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set || Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
			if (titleInput && nativeSetter) nativeSetter.call(titleInput, title);
			else if (titleInput) titleInput.value = title;
			if (titleInput) {
				titleInput.dispatchEvent(new Event("input", { bubbles: true }));
				titleInput.dispatchEvent(new Event("change", { bubbles: true }));
			}
			console.log("[COSE] 微信标题已填充:", title);
		}
		await new Promise((r) => setTimeout(r, 300));
		const editor = await waitForBodyEditor(15e3);
		if (!editor) return {
			success: false,
			error: "未找到正文编辑器"
		};
		if (editor && htmlBody) {
			editor.focus();
			if (editor.textContent.includes("从这里开始写正文")) editor.innerHTML = "";
			const plainText = htmlBody.replace(/<[^>]*>/g, "");
			const hasImageInSource = /<img\b/i.test(htmlBody);
			let injected = false;
			let injectError = "";
			if (window.__MP_Editor_JSAPI__ && typeof window.__MP_Editor_JSAPI__.invoke === "function") {
				injected = await new Promise((resolve) => {
					let done = false;
					const finish = (ok, err) => {
						if (done) return;
						done = true;
						if (err) injectError = err.message || String(err);
						resolve(ok);
					};
					try {
						window.__MP_Editor_JSAPI__.invoke({
							apiName: "mp_editor_set_content",
							apiParam: { content: htmlBody },
							sucCb: () => finish(true),
							errCb: (err) => finish(false, err)
						});
					} catch (err) {
						finish(false, err);
					}
					setTimeout(() => finish(false, /* @__PURE__ */ new Error("mp_editor_set_content 调用超时")), 5e3);
				});
				if (injected) {
					console.log("[COSE] 微信内容已通过 mp_editor_set_content 注入");
					await new Promise((r) => setTimeout(r, 800));
				} else console.warn("[COSE] mp_editor_set_content 注入失败:", injectError);
			}
			if (!injected) {
				if (hasImageInSource) console.warn("[COSE] 正文包含图片，但微信 JSAPI 不可用；paste 兜底可能无法保留图片");
				const dt = new DataTransfer();
				dt.setData("text/html", htmlBody);
				dt.setData("text/plain", plainText);
				const pasteEvent = new ClipboardEvent("paste", {
					bubbles: true,
					cancelable: true,
					clipboardData: dt
				});
				editor.dispatchEvent(pasteEvent);
				console.log("[COSE] 微信内容已通过 paste 事件注入（兜底方案）");
				await new Promise((r) => setTimeout(r, 800));
			}
			let wordCount = 0;
			let imageCount = 0;
			for (let i = 0; i < 20; i++) {
				const live = pickWechatBodyProseMirror() || editor;
				wordCount = live.textContent?.trim().length || 0;
				imageCount = live.querySelectorAll?.("img").length || 0;
				if (wordCount > 0 || imageCount > 0) break;
				await new Promise((r) => setTimeout(r, 150));
			}
			const hasEditorContent = wordCount > 0 || imageCount > 0;
			const firstBlock = (pickWechatBodyProseMirror() || editor)?.firstElementChild;
			const firstBlockInfo = firstBlock ? `${firstBlock.tagName.toLowerCase()}: ${(firstBlock.textContent || "").trim().slice(0, 40)}` : "";
			console.log("[COSE][微信] 注入后正文首个块:", firstBlockInfo);
			return {
				success: hasEditorContent,
				error: hasEditorContent ? void 0 : injectError || "正文注入后未检测到有效内容",
				wordCount,
				imageCount,
				firstBlock: firstBlockInfo,
				titleFilled: titleInput?.value === title || titleEditor?.textContent?.trim() === title
			};
		}
		return {
			success: false,
			error: "内容为空"
		};
	} catch (err) {
		return {
			success: false,
			error: err.message
		};
	}
}
var WECHAT_QUOTE_MAX_LENGTH = 300;
var WECHAT_STEP_TIMEOUTS = {
	cover: 55e3,
	saveDraft: 9e4,
	aiSource: 44e3,
	default: 45e3
};
function withTimeout(promise, ms, onTimeout) {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			try {
				resolve(onTimeout ? onTimeout() : void 0);
			} catch (err) {
				reject(err);
			}
		}, ms);
		Promise.resolve(promise).then((value) => {
			clearTimeout(timer);
			resolve(value);
		}, (err) => {
			clearTimeout(timer);
			reject(err);
		});
	});
}
function decodeHtmlText(html) {
	return html.replace(/<!--[\s\S]*?-->/g, "").replace(/<[^>]*>/g, "").replace(/&nbsp;/gi, " ").replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code))).replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16))).replace(/&lt;/gi, "<").replace(/&gt;/gi, ">").replace(/&quot;/gi, "\"").replace(/&amp;/gi, "&");
}
function countVisibleTextLength(html) {
	return Array.from(decodeHtmlText(html).replace(/\s+/g, "")).length;
}
var WECHAT_SUMMARY_MAX_LENGTH = 120;
var WECHAT_SUMMARY_SAFE_MARGIN = 2;
var SUMMARY_SKIP_BLOCK_TAGS = [
	"pre",
	"blockquote",
	"figure",
	"table",
	"svg",
	"script",
	"style",
	"noscript",
	"h1",
	"h2",
	"h3",
	"h4",
	"h5",
	"h6"
];
var SUMMARY_BOILERPLATE_RE = /^(?:目录$|本文目录|点击(?:上方|蓝字|下方)|关注(?:我们|公众号|本号)|长按|扫(?:码|描)|识别二维码|阅读原文|点个?[赞在]|推荐阅读|往期(?:推荐|回顾)|欢迎(?:关注|转发))/;
var SUMMARY_LIST_PREFIX_RE = /^\s*(?:[-*+•·●▪◦■□▶►]|\(?\d{1,2}[.、)）]|[一二三四五六七八九十]+[、.])\s*/;
function removeHtmlElements(html, tags) {
	const openRe = new RegExp(`<(?:${tags.join("|")})\\b(?:"[^"]*"|'[^']*'|[^>"'])*>`, "gi");
	let result = "";
	let cursor = 0;
	let match;
	while (match = openRe.exec(html)) {
		if (match.index < cursor) continue;
		const el = readHtmlElement(html, match.index);
		result += html.slice(cursor, match.index);
		cursor = el ? el.end : match.index + match[0].length;
		openRe.lastIndex = cursor;
	}
	return result + html.slice(cursor);
}
function collapseText(value) {
	return String(value || "").replace(/[\s\u00a0\u200b-\u200d\u2060\ufeff]+/g, " ").trim();
}
/** 按码点与 UTF-16 长度双重限制截断，并去掉截断处残缺的尾部标点/连接符。 */
function truncateWechatSummary(text, max) {
	const chars = Array.from(text);
	let out = "";
	let count = 0;
	for (const ch of chars) {
		if (count + 1 > max || out.length + ch.length > max + WECHAT_SUMMARY_SAFE_MARGIN) break;
		out += ch;
		count++;
	}
	if (count < chars.length) out = out.replace(/[\s,，、;；:：\-—–(（\[【《"“'‘]+$/u, "");
	return out.trim();
}
/** 从正文 HTML 提取「有意义的段落」文本列表：跳过标题、阅读时间块、图片、代码块、引用、表格、空段落。 */
function extractWechatSummaryParagraphs(html, title = "") {
	if (!html) return [];
	const nt = normalizeTitleText(String(title || ""));
	let source = String(html).replace(/<!--[\s\S]*?-->/g, "").replace(/<head\b[\s\S]*?<\/head\s*>/gi, "");
	source = removeHtmlElements(source, SUMMARY_SKIP_BLOCK_TAGS);
	source = source.replace(/<img\b[^>]*>/gi, " ").replace(/<br\s*\/?>/gi, "\n").replace(/<\/?(?:p|div|section|li|ul|ol|tr|td|th|article|header|footer|center|dl|dt|dd|hr)\b[^>]*>/gi, "\n");
	const paragraphs = [];
	for (const line of decodeHtmlText(source).split(/\n+/)) {
		let text = collapseText(line).replace(SUMMARY_LIST_PREFIX_RE, "").trim();
		if (!text) continue;
		if (!/[\p{L}\p{N}]/u.test(text)) continue;
		if (text.length <= 60 && READING_TIME_RE.test(text)) continue;
		if (text.length <= 40 && SUMMARY_BOILERPLATE_RE.test(text)) continue;
		if (nt && normalizeTitleText(text) === nt) continue;
		paragraphs.push(text);
	}
	return paragraphs;
}
function joinSummaryParts(parts) {
	let out = "";
	for (const part of parts) {
		if (out && (/[A-Za-z0-9]$/.test(out) || /^[A-Za-z0-9]/.test(part))) out += " ";
		out += part;
	}
	return out;
}
/**
* 生成公众号摘要，返回 { text, source: 'desc'|'body'|'', reason? }。运行在 service worker（无 DOM）。
* 1. desc 非空且不等于标题、不是阅读时间块 → 用 desc；
* 2. 否则取正文前若干「有意义段落」合并成一段；
* 3. 折叠空白，按 max - 余量 截断（目标 ≤118）。
*/
function buildWechatSummaryInfo(desc, html, options = {}) {
	const { title = "", max = WECHAT_SUMMARY_MAX_LENGTH } = options;
	const limit = Math.max(1, max - WECHAT_SUMMARY_SAFE_MARGIN);
	const nt = normalizeTitleText(String(title || ""));
	const descText = collapseText(decodeHtmlText(String(desc || "").replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, " ").replace(/<\/?(?:p|div|br|li|h[1-6]|section|blockquote|tr)\b[^>]*>/gi, " ")));
	let descSkip = "";
	if (!descText) descSkip = "desc 为空";
	else if (nt && normalizeTitleText(descText) === nt) descSkip = "desc 与标题相同";
	else if (descText.length <= 60 && READING_TIME_RE.test(descText)) descSkip = "desc 是阅读时间块";
	if (!descSkip) {
		const text = truncateWechatSummary(descText, limit);
		if (text) return {
			text,
			source: "desc"
		};
	}
	const paragraphs = extractWechatSummaryParagraphs(html, title);
	const picked = [];
	let total = 0;
	for (const paragraph of paragraphs) {
		picked.push(paragraph);
		total += Array.from(paragraph).length;
		if (total >= limit) break;
	}
	const text = truncateWechatSummary(joinSummaryParts(picked), limit);
	if (text) return {
		text,
		source: "body",
		reason: descSkip
	};
	return {
		text: "",
		source: "",
		reason: `${descSkip}；正文无可用段落`
	};
}
function buildWechatSummary(desc, html, max = WECHAT_SUMMARY_MAX_LENGTH, title = "") {
	return buildWechatSummaryInfo(desc, html, {
		max,
		title
	}).text;
}
/**
* 微信对引用（blockquote）有长度规范：超过 maxLength 个字符的引用需清除引用格式。
* 运行在 service worker（无 DOM），所以用标签配对扫描：保留内部文字与行内样式，
* 仅去掉 blockquote 外壳；内部若没有块级元素则包一层 <p>。
*/
function stripLongBlockquotes(html, maxLength = WECHAT_QUOTE_MAX_LENGTH) {
	if (!html || !/<blockquote\b/i.test(html)) return html;
	const tagRe = /<(\/?)blockquote\b[^>]*>/gi;
	const stack = [];
	const pairs = [];
	let match;
	while (match = tagRe.exec(html)) if (match[1]) {
		const open = stack.pop();
		if (open) pairs.push({
			openStart: open.start,
			openEnd: open.end,
			closeStart: match.index,
			closeEnd: match.index + match[0].length
		});
	} else stack.push({
		start: match.index,
		end: match.index + match[0].length
	});
	const blockRe = /<(?:p|div|section|h[1-6]|ul|ol|li|pre|table|figure|blockquote)\b/i;
	const edits = [];
	for (const pair of pairs) {
		const inner = html.slice(pair.openEnd, pair.closeStart);
		if (countVisibleTextLength(inner) <= maxLength) continue;
		const wrap = !blockRe.test(inner);
		edits.push({
			start: pair.openStart,
			end: pair.openEnd,
			text: wrap ? "<p>" : ""
		});
		edits.push({
			start: pair.closeStart,
			end: pair.closeEnd,
			text: wrap ? "</p>" : ""
		});
	}
	if (edits.length === 0) return html;
	edits.sort((a, b) => a.start - b.start);
	let result = "";
	let cursor = 0;
	for (const edit of edits) {
		result += html.slice(cursor, edit.start) + edit.text;
		cursor = edit.end;
	}
	return result + html.slice(cursor);
}
var HTML_VOID_TAGS = /* @__PURE__ */ new Set([
	"area",
	"base",
	"br",
	"col",
	"embed",
	"hr",
	"img",
	"input",
	"link",
	"meta",
	"source",
	"track",
	"wbr"
]);
var BLANKS_RE = /[\s\u00a0\u200b-\u200d\u2060\ufeff]+/g;
var EMPTYABLE_TAGS = /* @__PURE__ */ new Set([
	"p",
	"div",
	"section",
	"span",
	"strong",
	"em",
	"b",
	"i",
	"center"
]);
var LEADING_SKIP_RE = /\s+|<!--[\s\S]*?-->|<!doctype\b[^>]*>|<head\b[\s\S]*?<\/head\s*>|<style\b[\s\S]*?<\/style\s*>|<script\b[\s\S]*?<\/script\s*>|<\/?(?:html|body|meta|link|br)\b(?:"[^"]*"|'[^']*'|[^>"'])*>/iy;
var READING_TIME_RE = /(?=.*\d)(?=.*(?:字|words?)).*(?:分钟|mins?\b)/i;
function stripScriptAndStyle(html) {
	return html.replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, "");
}
function isBlankHtml(html) {
	if (/<(?:img|svg|video|audio|iframe|canvas|table|hr|figure|picture|input|ul|ol|pre|blockquote)\b/i.test(html)) return false;
	return decodeHtmlText(stripScriptAndStyle(html)).replace(BLANKS_RE, "") === "";
}
function normalizeTitleText(html) {
	return decodeHtmlText(stripScriptAndStyle(html)).replace(BLANKS_RE, "").replace(/[\p{P}\p{S}]/gu, "").toLowerCase();
}
/** 从 pos 处读取一个完整元素（按同名标签配对），非元素/未闭合/空元素返回 null。 */
function readHtmlElement(html, pos) {
	const openRe = /<([a-z][a-z0-9-]*)\b(?:"[^"]*"|'[^']*'|[^>"'])*>/iy;
	openRe.lastIndex = pos;
	const open = openRe.exec(html);
	if (!open) return null;
	const tag = open[1].toLowerCase();
	if (HTML_VOID_TAGS.has(tag) || /\/\s*>$/.test(open[0])) return null;
	const openEnd = pos + open[0].length;
	const tokenRe = new RegExp(`<(/?)${tag}\\b(?:"[^"]*"|'[^']*'|[^>"'])*>`, "gi");
	tokenRe.lastIndex = openEnd;
	let depth = 1;
	let token;
	while (token = tokenRe.exec(html)) {
		depth += token[1] ? -1 : 1;
		if (depth === 0) return {
			tag,
			start: pos,
			openEnd,
			closeStart: token.index,
			end: token.index + token[0].length,
			inner: html.slice(openEnd, token.index)
		};
	}
	return null;
}
/**
* 去掉正文最前面的标题（微信已有独立标题栏，正文再带标题会重复）。纯字符串实现，运行在 service worker。
* doocs/md 复制到剪贴板的真实形态：`<p style="font-size:0…">&nbsp;</p>`（createEmptyNode）+
* `<section class="container">` 内依次为（可选阅读时间块）`<h1 class="h1" data-heading="true" id="0" style=…>`。
* 因此要依次跳过：空白/注释/meta/style/html/body、空块（p/div/section/span/br）、阅读时间块，
* 并进入 section/div 容器；到达的第一个有效块若是 <h1>，或其文字（忽略空白与标点）等于 title，则整块移除；
* 若容器因此变空则连同容器一起移除。title 为空时只按 <h1> 判断。
* @returns {{html: string, removed: boolean, kind?: 'h1'|'title-text', text?: string, reason?: string}}
*/
function stripLeadingHeading(html, title = "") {
	if (typeof html !== "string" || !html) return {
		html,
		removed: false,
		reason: "内容为空"
	};
	const wrappers = [];
	let pos = 0;
	let target = null;
	const nt = normalizeTitleText(String(title || ""));
	for (;;) {
		LEADING_SKIP_RE.lastIndex = pos;
		const skipped = LEADING_SKIP_RE.exec(html);
		if (skipped) {
			pos += skipped[0].length;
			continue;
		}
		const el = readHtmlElement(html, pos);
		if (!el) break;
		if (EMPTYABLE_TAGS.has(el.tag) && isBlankHtml(el.inner)) {
			pos = el.end;
			continue;
		}
		if ((el.tag === "blockquote" || el.tag === "p") && !/<h[1-6]\b/i.test(el.inner)) {
			const text = decodeHtmlText(stripScriptAndStyle(el.inner)).replace(BLANKS_RE, " ").trim();
			if (text.length <= 60 && READING_TIME_RE.test(text)) {
				pos = el.end;
				continue;
			}
		}
		if (el.tag === "section" || el.tag === "div") {
			if (!(nt && !/<img\b/i.test(el.inner) && normalizeTitleText(el.inner) === nt)) {
				wrappers.push({
					tag: el.tag,
					start: pos,
					openEnd: el.openEnd
				});
				pos = el.openEnd;
				continue;
			}
		}
		if (el.tag === "h1") target = {
			el,
			kind: "h1"
		};
		else if (nt && !/<img\b/i.test(el.inner) && normalizeTitleText(el.inner) === nt) target = {
			el,
			kind: "title-text"
		};
		break;
	}
	if (!target) return {
		html,
		removed: false,
		reason: "开头未发现 H1 或与标题相同的块"
	};
	let start = target.el.start;
	let end = target.el.end;
	while (wrappers.length) {
		const wrapper = wrappers[wrappers.length - 1];
		if (!isBlankHtml(html.slice(wrapper.openEnd, start))) break;
		const closeRe = new RegExp(`\\s*</${wrapper.tag}\\s*>`, "iy");
		closeRe.lastIndex = end;
		const matched = closeRe.exec(html);
		if (!matched) break;
		start = wrapper.start;
		end += matched[0].length;
		wrappers.pop();
	}
	const text = decodeHtmlText(stripScriptAndStyle(target.el.inner)).replace(BLANKS_RE, " ").trim();
	return {
		html: html.slice(0, start) + html.slice(end).replace(/^\s+/, ""),
		removed: true,
		kind: target.kind,
		text
	};
}
/** stripLeadingHeading 的字符串版，保持原签名。 */
function stripLeadingH1(html, title = "") {
	return stripLeadingHeading(html, title).html;
}
function injectWechatHelpers() {
	if (window.__coseWx) return true;
	const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
	const norm = (text) => (text || "").replace(/\s+/g, "").toLowerCase();
	const isVisible = (el) => {
		if (!el || !el.isConnected) return false;
		const rect = el.getBoundingClientRect();
		if (rect.width === 0 && rect.height === 0) return false;
		const style = getComputedStyle(el);
		return style.visibility !== "hidden" && style.display !== "none";
	};
	const waitUntil = async (fn, timeout = 5e3, interval = 150) => {
		const start = Date.now();
		while (Date.now() - start < timeout) {
			const value = await fn();
			if (value) return value;
			await sleep(interval);
		}
		return await fn() || null;
	};
	const DIALOG_SELECTOR = ".weui-desktop-dialog, [role=\"dialog\"], .dialog_wrp";
	const getDialogs = () => {
		const found = [...document.querySelectorAll(DIALOG_SELECTOR)].filter((el) => isVisible(el) && el.getBoundingClientRect().width > 100);
		return found.filter((el) => !found.some((other) => other !== el && el.contains(other)));
	};
	const topDialog = () => {
		const dialogs = getDialogs();
		return dialogs.length ? dialogs[dialogs.length - 1] : null;
	};
	const CLICKABLE = "button, a, label, span, div, li, p, em, i, strong, [role=\"button\"], [role=\"switch\"], [role=\"option\"]";
	const findByText = (texts, opts = {}) => {
		const wanted = (Array.isArray(texts) ? texts : [texts]).map(norm);
		const all = [...(opts.root || document).querySelectorAll(opts.selector || CLICKABLE)].filter((el) => !el.closest(".ProseMirror") && (opts.includeHidden || isVisible(el)) && !(opts.excludeDialog && el.closest(DIALOG_SELECTOR)));
		const pick = (predicate) => {
			for (const w of wanted) {
				const matches = all.filter((el) => predicate(norm(el.textContent), w));
				const deepest = matches.filter((el) => !matches.some((o) => o !== el && el.contains(o)));
				if (deepest.length) return deepest[0];
			}
			return null;
		};
		const exact = pick((t, w) => t === w);
		if (exact || opts.exact) return exact;
		const slack = opts.slack ?? 12;
		return pick((t, w) => t.includes(w) && t.length <= w.length + slack);
	};
	const clickEl = (el) => {
		const target = el.closest("button, a, [role=\"button\"], label") || el;
		if (target.tagName === "A" && target.target === "_blank") target.removeAttribute("target");
		target.scrollIntoView?.({ block: "center" });
		const rect = target.getBoundingClientRect();
		const init = {
			bubbles: true,
			cancelable: true,
			view: window,
			button: 0,
			clientX: rect.left + rect.width / 2,
			clientY: rect.top + rect.height / 2
		};
		for (const type of [
			"pointerover",
			"mouseover",
			"pointerdown",
			"mousedown",
			"pointerup",
			"mouseup"
		]) {
			const Ctor = type.startsWith("pointer") && window.PointerEvent ? PointerEvent : MouseEvent;
			target.dispatchEvent(new Ctor(type, init));
		}
		target.click();
		return target;
	};
	const hover = (el) => {
		for (const type of [
			"mouseenter",
			"mouseover",
			"mousemove"
		]) el.dispatchEvent(new MouseEvent(type, {
			bubbles: true,
			view: window
		}));
	};
	const setValue = (input, value) => {
		input.focus();
		const proto = input.tagName === "TEXTAREA" ? HTMLTextAreaElement : HTMLInputElement;
		const setter = Object.getOwnPropertyDescriptor(proto.prototype, "value")?.set;
		if (setter) setter.call(input, value);
		else input.value = value;
		input.dispatchEvent(new Event("input", { bubbles: true }));
		input.dispatchEvent(new Event("change", { bubbles: true }));
		input.dispatchEvent(new Event("blur", { bubbles: true }));
	};
	const ancestors = (el, count = 5) => {
		const list = [];
		let cur = el;
		for (let i = 0; i < count && cur?.parentElement; i++) {
			cur = cur.parentElement;
			list.push(cur);
		}
		return list;
	};
	const isDisabled = (el) => {
		const btn = el.closest("button") || el;
		return Boolean(btn.disabled) || /disabled/i.test(btn.className || "");
	};
	const confirmDialog = async (labels = [
		"确定",
		"确认",
		"下一步",
		"完成"
	], rounds = 4) => {
		for (let i = 0; i < rounds; i++) {
			if (!topDialog()) return true;
			const btn = await waitUntil(() => {
				const current = topDialog();
				if (!current) return null;
				const el = findByText(labels, {
					root: current,
					exact: true
				});
				return el && !isDisabled(el) ? el : null;
			}, 3e3);
			if (!btn) return !topDialog();
			clickEl(btn);
			await sleep(900);
		}
		return !topDialog();
	};
	const withTimeout = (promise, ms, onTimeout) => new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			try {
				resolve(onTimeout ? onTimeout() : void 0);
			} catch (err) {
				reject(err);
			}
		}, ms);
		Promise.resolve(promise).then((value) => {
			clearTimeout(timer);
			resolve(value);
		}, (err) => {
			clearTimeout(timer);
			reject(err);
		});
	});
	const extractBgUrl = (style) => {
		const match = String(style || "").match(/url\(\s*(?:&quot;|["'])?(.*?)(?:&quot;|["'])?\s*\)/i);
		return match ? match[1] : "";
	};
	const compactHtml = (html, max = 3e3) => {
		const text = String(html || "").replace(/<(script|style|noscript)\b[\s\S]*?<\/\1>/gi, "<$1/>").replace(/<svg\b[\s\S]*?<\/svg>/gi, "<svg/>").replace(/<!--[\s\S]*?-->/g, "").replace(/data:[a-z/+.-]+;base64,[A-Za-z0-9+/=]+/gi, "data:…").replace(/\s(src|href|data-src|srcset)="([^"]{60,})"/gi, (_, name, value) => {
			return ` ${name}="${value.slice(0, 50)}…"`;
		}).replace(/\sstyle="([^"]*)"/gi, (_, value) => {
			const bg = extractBgUrl(value);
			if (bg) return ` style="bg:${bg.slice(0, 50)}"`;
			return value.length <= 40 ? ` style="${value}"` : "";
		}).replace(/>\s+</g, "><").replace(/\s+/g, " ").trim();
		return text.length > max ? `${text.slice(0, max)}…[+${text.length - max}]` : text;
	};
	const SELECTED_CLASS_RE = /(^|[\s_-])(selected|checked|is-select|is-selected|current)(?=$|[\s_-])/i;
	const isSelectedClass = (className) => SELECTED_CLASS_RE.test(String(className || ""));
	const normalizeImgUrl = (url) => {
		const value = String(url || "").trim();
		if (value.startsWith("//")) return `https:${value}`;
		return /^https?:\/\//i.test(value) ? value : "";
	};
	const isWechatCdnUrl = (url) => /mmbiz\.qpic\.cn|mmbiz\.qlogo\.cn|mmbiz\.q\w+\.cn/i.test(String(url || ""));
	window.__coseWx = {
		withTimeout,
		extractBgUrl,
		compactHtml,
		isSelectedClass,
		normalizeImgUrl,
		isWechatCdnUrl,
		COVER_ERROR_RE: /无法作为封面|不能作为封面|封面.{0,6}(失败|错误|不支持)|图片.{0,8}(无法|不支持|过小|失败)|尺寸/,
		sleep,
		norm,
		isVisible,
		waitUntil,
		getDialogs,
		topDialog,
		findByText,
		clickEl,
		hover,
		setValue,
		ancestors,
		isDisabled,
		confirmDialog
	};
	return true;
}
async function setWechatAuthor(author) {
	const wx = window.__coseWx;
	try {
		const selectors = [
			"#author",
			"input[name=\"author\"]",
			"input.js_author",
			"input[placeholder*=\"作者\"]"
		];
		const input = await wx.waitUntil(() => {
			for (const sel of selectors) {
				const el = [...document.querySelectorAll(sel)].find((node) => wx.isVisible(node) && !node.closest(".weui-desktop-dialog"));
				if (el) return el;
			}
			return null;
		}, 8e3);
		if (!input) return {
			status: "failed",
			detail: "未找到作者输入框"
		};
		if (author) {
			const value = input.maxLength > 0 ? author.slice(0, input.maxLength) : author;
			wx.setValue(input, value);
			console.log("[COSE] 微信作者已填充:", value);
			return {
				status: "ok",
				detail: `填入作者: ${value}`
			};
		}
		if (input.value.trim()) {
			console.log("[COSE] 微信作者已有值:", input.value);
			return {
				status: "skipped",
				detail: `已有作者: ${input.value.trim()}`
			};
		}
		input.focus();
		wx.clickEl(input);
		input.dispatchEvent(new Event("input", { bubbles: true }));
		const item = await wx.waitUntil(() => {
			return [...document.querySelectorAll(".weui-desktop-dropdown__list-ele, .weui-desktop-dropdown li, .js_author_list li, [class*=\"author\"] li, [class*=\"dropdown\"] li")].find((node) => wx.isVisible(node) && node.textContent.trim()) || null;
		}, 2e3);
		if (item) {
			const name = item.textContent.trim();
			wx.clickEl(item);
			await wx.sleep(300);
			console.log("[COSE] 微信作者选用建议项:", name);
			return {
				status: "ok",
				detail: `选用建议作者: ${name}`
			};
		}
		input.blur();
		console.log("[COSE] 微信无默认作者，留空");
		return {
			status: "skipped",
			detail: "无默认/历史作者，留空"
		};
	} catch (err) {
		console.warn("[COSE] 微信作者步骤异常:", err);
		return {
			status: "failed",
			detail: err.message
		};
	}
}
async function selectWechatCover() {
	const wx = window.__coseWx;
	const TOTAL_TIMEOUT = 45e3;
	const TOTAL_PHASES = 8;
	const DIALOG_SEL = ".weui-desktop-dialog, [role=\"dialog\"], .dialog_wrp";
	const COVER_ROOT_SEL = "#js_cover_area, .js_cover_area, #js_cover_btn_area, .js_cover_btn_area, #js_cover_description_area, .select-cover, .select-cover__btn, [class*=\"select-cover\"], .js_cover_preview";
	const PICKER_ITEM_SEL = ".appmsg_content_img_item, .weui-desktop-img-picker__item, [class*=\"cover_image_item\"], [class*=\"img_item\"], [class*=\"img-item\"]";
	const CONFIRM_LABELS = [
		"下一步",
		"确认",
		"确定",
		"完成"
	];
	const logs = [];
	const state = {
		aborted: false,
		deadline: Infinity
	};
	const log = (phase, message, level = "log") => {
		const line = `[COSE][微信封面] ${phase}/${TOTAL_PHASES} ${message}`;
		logs.push(line);
		console[level](line);
	};
	const expired = () => state.aborted || Date.now() > state.deadline;
	const guard = () => {
		if (expired()) throw new Error("封面步骤超时中止");
	};
	const until = (fn, timeout, interval) => wx.waitUntil(() => expired() ? true : fn(), timeout, interval);
	const pause = async (ms) => {
		await wx.sleep(ms);
		guard();
	};
	const bodyImgs = () => [...document.querySelectorAll(".ProseMirror")].filter((el) => !el.closest(".title-editor__input")).flatMap((el) => [...el.querySelectorAll("img")]);
	const imgUrlOf = (img) => wx.normalizeImgUrl(img.getAttribute("data-src")) || wx.normalizeImgUrl(img.getAttribute("src"));
	const coverRoots = () => [...document.querySelectorAll(COVER_ROOT_SEL)].filter((el) => !el.closest(".ProseMirror") && !el.closest(DIALOG_SEL));
	const coverSignature = () => {
		const urls = [];
		for (const root of coverRoots()) {
			for (const img of root.querySelectorAll("img[src]")) {
				const src = img.getAttribute("src") || "";
				if (src && !/^data:image\/svg/i.test(src)) urls.push(src);
			}
			for (const el of [root, ...root.querySelectorAll("[style*=\"background-image\"]")]) {
				const bg = wx.extractBgUrl(el.getAttribute("style"));
				if (bg) urls.push(bg);
			}
		}
		return urls.join("|");
	};
	let baselineSignature = "";
	const coverChanged = () => {
		const sig = coverSignature();
		return Boolean(sig) && sig !== baselineSignature;
	};
	const coverTrigger = () => document.querySelector("#js_cover_btn_area, .js_cover_btn_area, .select-cover__btn") || coverRoots()[0] || wx.findByText(["拖拽或选择封面", "选择封面"], {
		includeHidden: true,
		slack: 8,
		excludeDialog: true
	});
	const findFromBodyEntry = () => document.querySelector(".js_selectCoverFromContent") || wx.findByText("从正文选择", {
		exact: false,
		slack: 4,
		excludeDialog: true
	}) || wx.findByText("从正文选择", {
		includeHidden: true,
		exact: false,
		slack: 4,
		excludeDialog: true
	});
	const hoverChain = (el) => {
		for (const node of [el, ...wx.ancestors(el, 3)]) for (const type of [
			"pointerover",
			"pointerenter",
			"mouseenter",
			"mouseover",
			"mousemove"
		]) {
			const Ctor = type.startsWith("pointer") && window.PointerEvent ? PointerEvent : MouseEvent;
			node.dispatchEvent(new Ctor(type, {
				bubbles: true,
				cancelable: true,
				view: window
			}));
		}
	};
	const clickAtCenter = (el) => {
		el.scrollIntoView?.({ block: "center" });
		const rect = el.getBoundingClientRect();
		const x = rect.left + rect.width / 2;
		const y = rect.top + rect.height / 2;
		const hit = document.elementFromPoint(x, y);
		const target = hit && el.contains(hit) ? hit : el;
		const init = {
			bubbles: true,
			cancelable: true,
			view: window,
			button: 0,
			clientX: x,
			clientY: y
		};
		for (const type of [
			"pointerover",
			"mouseover",
			"pointerdown",
			"mousedown",
			"pointerup",
			"mouseup"
		]) {
			const Ctor = type.startsWith("pointer") && window.PointerEvent ? PointerEvent : MouseEvent;
			target.dispatchEvent(new Ctor(type, init));
		}
		target.click();
		return target;
	};
	const readCoverError = () => {
		const hit = [...document.querySelectorAll(".weui-desktop-toast, .weui-desktop-toptips, .weui-desktop-tips, .js_tips, [class*=\"toast\"], [class*=\"tips\"], [class*=\"error\"], [class*=\"warn\"]")].find((el) => !el.closest(".ProseMirror") && wx.isVisible(el) && wx.COVER_ERROR_RE.test(el.textContent || "") && (el.textContent || "").length < 120);
		return hit ? hit.textContent.trim() : "";
	};
	const closeDialogs = async () => {
		for (let i = 0; i < 3; i++) {
			const dialog = wx.topDialog();
			if (!dialog) return;
			const btn = wx.findByText(["取消", "关闭"], {
				root: dialog,
				exact: true
			}) || dialog.querySelector(".weui-desktop-dialog__close-btn, [class*=\"close-btn\"], [class*=\"close\"]");
			if (!btn) return;
			wx.clickEl(btn);
			await pause(500);
		}
	};
	const findPrimaryBtn = (dialog) => {
		const norm = wx.norm;
		const wanted = CONFIRM_LABELS.map(norm);
		const byClass = [...dialog.querySelectorAll(".weui-desktop-btn_primary, button.weui-desktop-btn, .weui-desktop-btn")].filter((el) => wx.isVisible(el) && wanted.includes(norm(el.textContent)));
		return byClass[byClass.length - 1] || wx.findByText(CONFIRM_LABELS, {
			root: dialog,
			exact: true
		});
	};
	const confirmCoverDialogs = async (phase) => {
		for (let round = 0; round < 4; round++) {
			if (!wx.topDialog()) return true;
			const btn = await until(() => {
				const current = wx.topDialog();
				if (!current) return true;
				const el = findPrimaryBtn(current);
				return el && !wx.isDisabled(el) ? el : null;
			}, 8e3);
			guard();
			if (btn === true || !wx.topDialog()) return true;
			if (!btn) {
				log(phase, `第 ${round + 1} 轮未找到可点击的确认按钮（可能仍为禁用）`, "warn");
				return false;
			}
			const before = wx.compactHtml(wx.topDialog()?.innerHTML, 400);
			log(phase, `点击「${btn.textContent.trim()}」`);
			wx.clickEl(btn);
			await until(() => !wx.topDialog() || wx.compactHtml(wx.topDialog()?.innerHTML, 400) !== before, 4e3, 120);
			guard();
			await pause(400);
		}
		return !wx.topDialog();
	};
	const findPickerItems = (dialog) => {
		const raw = [...dialog.querySelectorAll(PICKER_ITEM_SEL)].filter((el) => wx.isVisible(el) && el.getBoundingClientRect().width >= 30);
		let items = raw.filter((el) => !raw.some((other) => other !== el && other.contains(el)));
		if (items.length) return items;
		items = [...dialog.querySelectorAll("img")].filter((img) => wx.isVisible(img) && img.getBoundingClientRect().width >= 30).map((img) => {
			let item = img;
			while (item.parentElement && item.parentElement !== dialog) {
				if (item.parentElement.querySelectorAll("img").length !== 1) break;
				item = item.parentElement;
				if (item.matches("li, [class*=\"item\"], [class*=\"img_wrp\"], [class*=\"card\"]")) break;
			}
			return item;
		});
		if (items.length) return items;
		return [...dialog.querySelectorAll("[style*=\"background-image\"]")].filter((el) => wx.isVisible(el) && el.getBoundingClientRect().width >= 30);
	};
	const itemsReady = (items) => items.length > 0 && items.every((item) => [...item.querySelectorAll("img")].every((img) => img.complete && img.naturalWidth > 0));
	const isItemSelected = (item) => {
		return [
			item,
			item.parentElement,
			...item.querySelectorAll("*")
		].some((node) => node && (wx.isSelectedClass(String(node.className?.baseVal ?? node.className ?? "")) || node.getAttribute?.("aria-checked") === "true" || node.checked === true));
	};
	const confirmEnabled = () => {
		const dialog = wx.topDialog();
		if (!dialog) return false;
		const btn = findPrimaryBtn(dialog);
		return Boolean(btn) && !wx.isDisabled(btn);
	};
	const viaBodyPicker = async () => {
		const trigger = coverTrigger();
		log(1, trigger ? `找到封面入口 <${trigger.tagName.toLowerCase()} class="${String(trigger.className).slice(0, 60)}">` : "未找到封面入口，尝试直接查找菜单项", trigger ? "log" : "warn");
		let entry = findFromBodyEntry();
		if (!entry && trigger) {
			hoverChain(trigger);
			log(2, "已对封面区域及祖先派发 hover 事件");
			entry = await until(findFromBodyEntry, 2500);
			guard();
		}
		if (!entry && trigger) {
			wx.clickEl(trigger);
			log(2, "已点击封面入口");
			entry = await until(findFromBodyEntry, 3e3);
			guard();
		}
		if (!entry && trigger) {
			hoverChain(trigger);
			entry = await until(findFromBodyEntry, 2500);
			guard();
		}
		if (!entry) return {
			status: "failed",
			detail: "未出现「从正文选择」菜单项"
		};
		log(3, `菜单项已出现「${entry.textContent.trim().slice(0, 20)}」，点击`);
		wx.clickEl(entry);
		const dialog = await until(() => wx.topDialog(), 8e3);
		guard();
		if (!dialog || dialog === true) return {
			status: "failed",
			detail: "点击「从正文选择」后未出现弹窗"
		};
		let items = [];
		await until(() => {
			const current = wx.topDialog();
			if (!current) return false;
			items = findPickerItems(current);
			return itemsReady(items);
		}, 1e4);
		guard();
		log(4, `弹窗已出现 imgs=${items.length}`, items.length ? "log" : "warn");
		if (!items.length) return {
			status: "failed",
			detail: "弹窗内没有可选图片（正文图片可能尚未被微信转存）"
		};
		await pause(400);
		const attempts = Math.min(items.length, 3);
		for (let index = 0; index < attempts; index++) {
			const current = wx.topDialog();
			if (!current) break;
			if (index > 0) items = findPickerItems(current);
			const item = items[index] || items[0];
			if (!item) break;
			const targets = [
				item,
				item.querySelector("img, [style*=\"background-image\"]"),
				item.querySelector("label, input[type=\"checkbox\"], input[type=\"radio\"]")
			].filter((el, i, list) => el && list.indexOf(el) === i);
			const wasSelected = isItemSelected(item);
			const wasEnabled = confirmEnabled();
			const proceedable = () => isItemSelected(item) || confirmEnabled();
			let picked = wasSelected;
			if (!wasSelected) for (const [targetIndex, target] of targets.entries()) {
				clickAtCenter(target);
				log(5, `已点击第 ${index + 1} 张（目标 ${targetIndex + 1}/${targets.length}: ${target.tagName.toLowerCase()}）`);
				picked = Boolean(await until(proceedable, 1800, 100));
				guard();
				if (picked) break;
			}
			const selectedNow = isItemSelected(item);
			log(6, `选中态=${selectedNow} 确认按钮可用=${confirmEnabled()}（点击前 selected=${wasSelected} enabled=${wasEnabled}）`, picked ? "log" : "warn");
			const closed = await confirmCoverDialogs(7);
			guard();
			if (closed) break;
			const error = readCoverError();
			if (error) {
				log(7, `微信提示：${error}，尝试下一张`, "warn");
				continue;
			}
			return {
				status: "failed",
				detail: "封面弹窗未能确认关闭"
			};
		}
		if (wx.topDialog()) return {
			status: "failed",
			detail: "封面弹窗仍未关闭"
		};
		const shown = await until(coverChanged, 6e3, 150);
		guard();
		if (shown) {
			log(8, "封面预览已出现");
			return {
				status: "ok",
				detail: "已从正文选择第一张图作为封面"
			};
		}
		log(8, "弹窗已关闭但未检测到封面预览", "warn");
		return {
			status: "uncertain",
			detail: "弹窗已关闭，但未检测到封面预览"
		};
	};
	const viaImageToolbar = async () => {
		const img = bodyImgs().find((el) => wx.isVisible(el));
		if (!img) return {
			status: "failed",
			detail: "正文中没有可见图片"
		};
		clickAtCenter(img);
		log(5, "[兜底B] 已点击正文第一张图，等待「设为封面」");
		const findSetCover = () => document.querySelector(".js_set_cover, [class*=\"set-cover\"], [class*=\"setCover\"]") || wx.findByText([
			"设为封面",
			"设置封面",
			"作为封面",
			"设成封面"
		], {
			exact: false,
			slack: 4,
			excludeDialog: true
		});
		const btn = await until(findSetCover, 4e3, 150);
		guard();
		if (!btn || btn === true) return {
			status: "failed",
			detail: "图片工具栏未出现「设为封面」"
		};
		wx.clickEl(btn);
		log(7, "[兜底B] 已点击「设为封面」");
		await until(() => Boolean(wx.topDialog()) || coverChanged(), 2500, 120);
		guard();
		if (wx.topDialog()) await confirmCoverDialogs(7);
		guard();
		const shown = await until(coverChanged, 5e3, 150);
		guard();
		return shown ? {
			status: "ok",
			detail: "已通过图片工具栏设为封面"
		} : {
			status: "failed",
			detail: "点击「设为封面」后未检测到封面预览"
		};
	};
	const viaJsapi = async () => {
		const invoke = window.__MP_Editor_JSAPI__?.invoke;
		if (typeof invoke !== "function") return {
			status: "failed",
			detail: "__MP_Editor_JSAPI__ 不可用"
		};
		const urls = bodyImgs().map(imgUrlOf).filter(Boolean);
		const url = urls.find(wx.isWechatCdnUrl) || urls[0];
		if (!url) return {
			status: "failed",
			detail: "正文图片没有可用的 http 地址"
		};
		const res = await new Promise((resolve) => {
			let done = false;
			const finish = (value) => {
				if (done) return;
				done = true;
				resolve(value);
			};
			try {
				invoke.call(window.__MP_Editor_JSAPI__, {
					apiName: "mp_editor_change_cover",
					apiParam: { oriImgUrl: url },
					sucCb: () => finish({ ok: true }),
					errCb: (err) => finish({
						ok: false,
						error: err?.message || String(err)
					})
				});
			} catch (err) {
				finish({
					ok: false,
					error: err.message
				});
			}
			setTimeout(() => finish({
				ok: false,
				error: "调用超时"
			}), 5e3);
		});
		guard();
		log(7, `[兜底C] mp_editor_change_cover ${res.ok ? "成功" : `失败: ${res.error}`} url=${url.slice(0, 60)}`, res.ok ? "log" : "warn");
		if (!res.ok) return {
			status: "failed",
			detail: `JSAPI 设置封面失败: ${res.error}`
		};
		const shown = await until(coverChanged, 4e3, 150);
		guard();
		return shown ? {
			status: "ok",
			detail: "已通过 JSAPI 设置封面"
		} : {
			status: "uncertain",
			detail: "JSAPI 返回成功，但未检测到封面预览"
		};
	};
	const collectDiag = () => {
		const roots = coverRoots();
		const coverHtml = wx.compactHtml(roots.map((el) => el.outerHTML).join("\n"), 3e3);
		const dialog = wx.topDialog() || document.querySelector(".weui-desktop-dialog__wrp, .weui-desktop-dialog, [role=\"dialog\"]");
		const dialogHtml = dialog ? wx.compactHtml(dialog.outerHTML, 3e3) : "";
		const entry = findFromBodyEntry();
		const menuRoot = entry?.closest("ul, [class*=\"pop\"], [class*=\"menu\"], [class*=\"dropdown\"]") || entry?.parentElement;
		return {
			coverHtml,
			dialogHtml,
			menuHtml: menuRoot ? wx.compactHtml(menuRoot.outerHTML, 1500) : ""
		};
	};
	const failure = (reason) => {
		const diag = collectDiag();
		console.warn("[COSE][微信封面] 失败诊断:", reason, diag, logs);
		return {
			status: "failed",
			detail: [
				reason,
				`阶段日志: ${logs.slice(-14).join(" ; ")}`,
				`封面区域: ${diag.coverHtml || "(未找到)"}`,
				`菜单: ${diag.menuHtml || "(无)"}`,
				`弹窗: ${diag.dialogHtml || "(无)"}`
			].join(" || ")
		};
	};
	const originalDialogs = {
		alert: window.alert,
		confirm: window.confirm,
		prompt: window.prompt
	};
	const run = async () => {
		if (!bodyImgs().length) {
			console.log("[COSE] 微信正文无图片，跳过封面");
			return {
				status: "skipped",
				detail: "正文无图片"
			};
		}
		window.alert = (message) => console.warn("[COSE][微信封面] 拦截 alert:", message);
		window.confirm = (message) => {
			console.warn("[COSE][微信封面] 拦截 confirm(自动确认):", message);
			return true;
		};
		state.deadline = Date.now() + 6e3;
		await until(() => bodyImgs().some((img) => wx.isWechatCdnUrl(imgUrlOf(img))), 6e3, 300);
		const imgs = bodyImgs();
		const cdnCount = imgs.filter((img) => wx.isWechatCdnUrl(imgUrlOf(img))).length;
		log(0, `正文图片 total=${imgs.length} 已转存(mmbiz)=${cdnCount}`, cdnCount ? "log" : "warn");
		baselineSignature = coverSignature();
		const strategies = [
			[
				"从正文选择",
				viaBodyPicker,
				22e3
			],
			[
				"图片工具栏设为封面",
				viaImageToolbar,
				8e3
			],
			[
				"JSAPI",
				viaJsapi,
				5e3
			]
		];
		const errors = [];
		for (const [name, strategy, budget] of strategies) {
			state.deadline = Date.now() + budget;
			let outcome;
			try {
				outcome = await strategy();
			} catch (err) {
				outcome = {
					status: "failed",
					detail: err.message
				};
			}
			if (state.aborted) break;
			if (outcome.status === "ok" || outcome.status === "uncertain") {
				console.log(`[COSE] 微信封面完成(${name}):`, outcome.detail);
				return {
					...outcome,
					detail: `${outcome.detail}（方案: ${name}）`
				};
			}
			errors.push(`${name}: ${outcome.detail}`);
			log(8, `方案「${name}」失败: ${outcome.detail}`, "warn");
			state.deadline = Date.now() + 2e3;
			await closeDialogs().catch(() => {});
		}
		return failure(`封面设置失败 — ${errors.join("；")}`);
	};
	try {
		return await wx.withTimeout(run(), TOTAL_TIMEOUT, () => {
			state.aborted = true;
			return failure(`封面步骤超过 ${TOTAL_TIMEOUT / 1e3}s 硬超时，已跳过`);
		});
	} catch (err) {
		console.warn("[COSE] 微信封面步骤异常:", err);
		return failure(`封面步骤异常: ${err.message}`);
	} finally {
		window.alert = originalDialogs.alert;
		window.confirm = originalDialogs.confirm;
		window.prompt = originalDialogs.prompt;
	}
}
async function declareWechatOriginal() {
	const wx = window.__coseWx;
	try {
		const label = wx.findByText("原创", {
			exact: true,
			excludeDialog: true
		});
		if (!label) return {
			status: "failed",
			detail: "未找到「原创」设置项"
		};
		const rows = [label, ...wx.ancestors(label, 4)];
		const rowText = (el) => wx.norm(el.textContent);
		if (rows.find((el) => rowText(el).length < 80 && /已声明/.test(rowText(el)))) return {
			status: "skipped",
			detail: "已处于原创声明状态"
		};
		const attempts = [];
		attempts.push(() => wx.findByText([
			"未声明",
			"去声明",
			"声明原创",
			"开启"
		], {
			root: rows[Math.min(3, rows.length - 1)],
			exact: true,
			excludeDialog: true
		}));
		attempts.push(() => {
			for (const row of rows) {
				const sw = row.querySelector(".weui-desktop-switch, .weui-desktop-switch__box, [role=\"switch\"], .weui-desktop-form__switch");
				if (sw) return wx.isVisible(sw) ? sw : row.querySelector("input[type=\"checkbox\"]") || sw;
				const cb = row.querySelector("input[type=\"checkbox\"]");
				if (cb && rowText(row).length < 80) return cb;
			}
			return null;
		});
		attempts.push(() => label);
		let dialog = null;
		for (const [index, attempt] of attempts.entries()) {
			const trigger = attempt();
			if (!trigger) continue;
			wx.clickEl(trigger);
			console.log(`[COSE] 微信原创入口点击 (策略 ${index + 1})`);
			dialog = await wx.waitUntil(() => wx.topDialog(), index === 1 ? 4e3 : 2500);
			if (dialog || index === 1) break;
		}
		if (!dialog) return {
			status: "failed",
			detail: "点击原创入口后未出现声明弹窗"
		};
		const pageAuthor = document.querySelector("#author")?.value?.trim() || "";
		for (let round = 0; round < 4; round++) {
			const current = wx.topDialog();
			if (!current) break;
			const agree = wx.findByText("我已阅读并同意", {
				root: current,
				exact: false,
				slack: 60
			});
			if (agree) {
				const box = () => agree.closest("label, li, div")?.querySelector("input[type=\"checkbox\"]") || current.querySelector("input[type=\"checkbox\"]");
				if (!box()?.checked) {
					wx.clickEl(agree);
					await wx.sleep(300);
					const input = box();
					if (input && !input.checked) {
						input.click();
						await wx.sleep(300);
					}
				}
				console.log("[COSE] 微信原创协议勾选状态:", box()?.checked);
			}
			const authorInput = [...current.querySelectorAll("input[type=\"text\"], input:not([type])")].find((el) => wx.isVisible(el) && /作者/.test(el.placeholder || "") && !el.value.trim());
			if (authorInput && pageAuthor) wx.setValue(authorInput, pageAuthor);
			const btn = await wx.waitUntil(() => {
				const d = wx.topDialog();
				if (!d) return null;
				const el = wx.findByText([
					"确定",
					"确认",
					"下一步",
					"完成"
				], {
					root: d,
					exact: true
				});
				return el && !wx.isDisabled(el) ? el : null;
			}, 3e3);
			if (!btn) break;
			wx.clickEl(btn);
			await wx.sleep(1e3);
		}
		const closed = !wx.topDialog();
		const nowDeclared = wx.ancestors(label, 4).some((el) => rowText(el).length < 80 && /已声明/.test(rowText(el)));
		if (closed) {
			console.log("[COSE] 微信原创声明完成, 状态文案确认:", nowDeclared);
			return {
				status: nowDeclared ? "ok" : "uncertain",
				detail: "协议已确认，弹窗已关闭"
			};
		}
		return {
			status: "failed",
			detail: "原创弹窗未能确认关闭（可能需手动选择文章类别等）"
		};
	} catch (err) {
		console.warn("[COSE] 微信原创步骤异常:", err);
		return {
			status: "failed",
			detail: err.message
		};
	}
}
async function setWechatSummary(summary, max, requireNewDraft = false) {
	const checkNewDraftAllowed = () => {
		if (requireNewDraft !== true) return null;
		const loc = typeof location !== "undefined" ? location : globalThis.window?.location;
		if (!loc || loc.origin !== "https://mp.weixin.qq.com") return {
			status: "failed",
			abortedByGuard: true,
			detail: "当前页面不在 mp.weixin.qq.com，拒绝写入摘要"
		};
		if (String(loc.pathname || "") !== "/cgi-bin/appmsg") return {
			status: "failed",
			abortedByGuard: true,
			detail: "当前页面不是新建草稿页，拒绝写入摘要"
		};
		let params;
		try {
			params = new URLSearchParams(loc.search || "");
		} catch {
			return {
				status: "failed",
				abortedByGuard: true,
				detail: "页面参数解析失败，拒绝写入摘要"
			};
		}
		let hasEditAction = false;
		for (const [k, v] of params.entries()) {
			const key = k.toLowerCase();
			const val = String(v || "").trim();
			if (key === "appmsgid" && val) return {
				status: "failed",
				abortedByGuard: true,
				detail: "当前页面已绑定已有 appmsgid，拒绝写入摘要"
			};
			if (key === "type" && val === "77") return {
				status: "failed",
				abortedByGuard: true,
				detail: "当前页面不是新建草稿页，拒绝写入摘要"
			};
			if (key === "action") {
				if (val !== "edit") return {
					status: "failed",
					abortedByGuard: true,
					detail: "当前页面不是新建草稿页，拒绝写入摘要"
				};
				hasEditAction = true;
			}
		}
		if (!hasEditAction) return {
			status: "failed",
			abortedByGuard: true,
			detail: "当前页面不是新建草稿页，拒绝写入摘要"
		};
		return null;
	};
	const initialGuard = checkNewDraftAllowed();
	if (initialGuard) return initialGuard;
	const wx = window.__coseWx;
	const tag = "[COSE][微信摘要]";
	try {
		if (!summary) return {
			status: "skipped",
			detail: "无可用摘要内容"
		};
		const PLACEHOLDER_RE = /摘要|正文前\s*\d+\s*个字|不填写则默认/;
		const SELECTORS = [
			"#js_description",
			"textarea[name=\"digest\"]",
			"textarea.js_desc",
			"textarea[placeholder*=\"摘要\"]",
			"textarea[placeholder*=\"正文前\"]",
			"textarea[placeholder*=\"不填写\"]"
		];
		const findBox = () => {
			for (const sel of SELECTORS) {
				const el = [...document.querySelectorAll(sel)].find((node) => !node.closest(".ProseMirror"));
				if (el) return el;
			}
			const byPlaceholder = [...document.querySelectorAll("textarea")].find((el) => PLACEHOLDER_RE.test(el.placeholder || ""));
			if (byPlaceholder) return byPlaceholder;
			const label = wx.findByText(["摘要", "文章摘要"], {
				exact: true,
				includeHidden: true,
				excludeDialog: true
			});
			if (label) for (const root of wx.ancestors(label, 5)) {
				const box = root.querySelector("textarea");
				if (box) return box;
			}
			return null;
		};
		let box = await wx.waitUntil(findBox, 6e3);
		const afterWaitGuard = checkNewDraftAllowed();
		if (afterWaitGuard) return afterWaitGuard;
		if (box && !wx.isVisible(box)) {
			const toggle = wx.findByText([
				"更多设置",
				"展开更多",
				"展开"
			], {
				exact: true,
				excludeDialog: true
			});
			if (toggle) {
				const beforeToggleGuard = checkNewDraftAllowed();
				if (beforeToggleGuard) return beforeToggleGuard;
				wx.clickEl(toggle);
				await wx.sleep(500);
				box = findBox() || box;
			}
		}
		if (!box) return {
			status: "failed",
			detail: "未找到摘要输入框"
		};
		box.scrollIntoView?.({ block: "center" });
		await wx.sleep(200);
		const beforeEditGuard = checkNewDraftAllowed();
		if (beforeEditGuard) return beforeEditGuard;
		const limit = box.maxLength > 0 ? Math.min(max, box.maxLength) : max;
		const value = Array.from(summary).slice(0, limit).join("");
		const valueLen = Array.from(value).length;
		const sameText = (a, b) => String(a || "").replace(/\r\n/g, "\n") === String(b || "");
		const readCounter = () => {
			const COUNTER_RE = /^(\d+)\s*\/\s*(\d+)$/;
			for (const root of wx.ancestors(box, 4)) {
				const nodes = [...root.querySelectorAll("*")].filter((el) => {
					const text = (el.textContent || "").replace(/\s+/g, "");
					return text.length > 0 && text.length <= 12 && COUNTER_RE.test(text);
				});
				const leaf = nodes.find((el) => !nodes.some((o) => o !== el && el.contains(o)));
				if (leaf) {
					const m = (leaf.textContent || "").replace(/\s+/g, "").match(COUNTER_RE);
					return {
						used: Number(m[1]),
						total: Number(m[2])
					};
				}
			}
			return null;
		};
		const verify = () => {
			const echoed = box.value || "";
			const counter = readCounter();
			const valueOk = sameText(echoed, value);
			const counterOk = !counter || counter.used === valueLen || counter.used === value.length;
			return {
				ok: valueOk && counterOk,
				valueOk,
				counterOk,
				echoed,
				counter
			};
		};
		const fmt = (state) => `回显=${Array.from(state.echoed).length}字 计数=${state.counter ? `${state.counter.used}/${state.counter.total}` : "无"}`;
		const existing = box.value.trim();
		const initial = verify();
		if (initial.ok) return {
			status: "skipped",
			detail: `摘要框已是目标内容(${valueLen}字，${fmt(initial)})`
		};
		if (existing) console.log(`${tag} 摘要框已有内容(${existing.length}字)，将覆盖为 desc/正文摘要`);
		const nativeSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
		const focusAndClear = () => {
			box.focus();
			box.select();
			box.setSelectionRange?.(0, box.value.length);
			if (box.value) {
				let cleared = false;
				try {
					cleared = document.execCommand("delete", false);
				} catch {
					cleared = false;
				}
				if (!cleared || box.value) {
					if (nativeSetter) nativeSetter.call(box, "");
					else box.value = "";
					box.dispatchEvent(new InputEvent("input", {
						bubbles: true,
						inputType: "deleteContentBackward"
					}));
				}
			}
			box.focus();
		};
		const methods = [
			["paste事件", () => {
				const dt = new DataTransfer();
				dt.setData("text/plain", value);
				const evt = new ClipboardEvent("paste", {
					bubbles: true,
					cancelable: true,
					clipboardData: dt
				});
				box.dispatchEvent(evt);
				return evt.defaultPrevented;
			}],
			["execCommand(insertText)", () => {
				box.focus();
				return document.execCommand("insertText", false, value);
			}],
			["value setter+InputEvent(insertFromPaste)", () => {
				box.focus();
				if (nativeSetter) nativeSetter.call(box, value);
				else box.value = value;
				box.dispatchEvent(new InputEvent("input", {
					bubbles: true,
					cancelable: false,
					inputType: "insertFromPaste",
					data: value
				}));
				return true;
			}]
		];
		const attemptLogs = [];
		for (const [name, run] of methods) {
			const preClearGuard = checkNewDraftAllowed();
			if (preClearGuard) return preClearGuard;
			focusAndClear();
			await wx.sleep(100);
			const preWriteGuard = checkNewDraftAllowed();
			if (preWriteGuard) return preWriteGuard;
			let returned = "";
			try {
				returned = String(run());
			} catch (err) {
				returned = `异常:${err.message}`;
			}
			await wx.sleep(350);
			const postWriteGuard = checkNewDraftAllowed();
			if (postWriteGuard) return postWriteGuard;
			let state = verify();
			if (!state.ok && state.valueOk) {
				box.dispatchEvent(new Event("change", { bubbles: true }));
				const midRetryGuard = checkNewDraftAllowed();
				if (midRetryGuard) return midRetryGuard;
				box.dispatchEvent(new Event("blur", { bubbles: true }));
				await wx.sleep(350);
				const retryGuard = checkNewDraftAllowed();
				if (retryGuard) return retryGuard;
				state = verify();
			}
			const line = `${tag} 方式=${name} 返回=${returned} ${fmt(state)} 期望=${valueLen}字 ${state.ok ? "成功" : "未生效"}`;
			attemptLogs.push(line);
			console.log(line);
			if (state.ok) {
				const preFinalGuard = checkNewDraftAllowed();
				if (preFinalGuard) return preFinalGuard;
				box.dispatchEvent(new Event("change", { bubbles: true }));
				const midFinalGuard = checkNewDraftAllowed();
				if (midFinalGuard) return midFinalGuard;
				box.dispatchEvent(new Event("blur", { bubbles: true }));
				await wx.sleep(400);
				const postFinalGuard = checkNewDraftAllowed();
				if (postFinalGuard) return postFinalGuard;
				const finalState = verify();
				if (finalState.ok) return {
					status: "ok",
					detail: `摘要 ${valueLen} 字（方式: ${name}，${fmt(finalState)}）`
				};
				const lost = `${tag} 方式=${name} blur 后回显被重置 ${fmt(finalState)}`;
				attemptLogs.push(lost);
				console.warn(lost);
			}
		}
		const last = verify();
		console.warn(`${tag} 所有方式均未生效:`, attemptLogs);
		return {
			status: "failed",
			detail: `摘要写入后回显不一致（${fmt(last)}）；尝试记录: ${attemptLogs.join(" ; ")}`
		};
	} catch (err) {
		console.warn("[COSE][微信摘要] 步骤异常:", err);
		return {
			status: "failed",
			detail: err.message
		};
	}
}
async function selectWechatAiSource() {
	const wx = window.__coseWx;
	const TOTAL_TIMEOUT = 4e4;
	const TOTAL_PHASES = 7;
	const AI_RE = /内容由\s*AI\s*(?:创作)?\s*生成/i;
	const DIALOG_SEL = ".weui-desktop-dialog, [role=\"dialog\"], .dialog_wrp, .weui-desktop-dialog__wrp";
	const AREA_SEL = "#js_claim_source_area, .js_claim_source_area";
	const ENTRY_SEL = ".js_claim_source_desc, .allow_click_opr.js_claim_source_desc";
	const SELECTED_SEL = ".js_claim_source_selected, #js_claim_source_content";
	const logs = [];
	const state = {
		aborted: false,
		deadline: Infinity
	};
	const log = (phase, message, level = "log") => {
		const line = `[COSE][微信创作来源] ${phase}/${TOTAL_PHASES} ${message}`;
		logs.push(line);
		console[level](line);
	};
	const expired = () => state.aborted || Date.now() > state.deadline;
	const guard = () => {
		if (expired()) throw new Error("创作来源步骤超时中止");
	};
	const until = (fn, timeout, interval) => wx.waitUntil(() => expired() ? true : fn(), timeout, interval);
	const pause = async (ms) => {
		await wx.sleep(ms);
		guard();
	};
	const fullClick = (el) => {
		el.scrollIntoView?.({ block: "center" });
		const rect = el.getBoundingClientRect();
		const init = {
			bubbles: true,
			cancelable: true,
			view: window,
			button: 0,
			clientX: rect.left + Math.max(1, rect.width / 2),
			clientY: rect.top + Math.max(1, rect.height / 2)
		};
		for (const type of [
			"pointerover",
			"mouseover",
			"pointerdown",
			"mousedown",
			"pointerup",
			"mouseup"
		]) {
			const Ctor = type.startsWith("pointer") && window.PointerEvent ? PointerEvent : MouseEvent;
			el.dispatchEvent(new Ctor(type, init));
		}
		el.click();
		return el;
	};
	const textOf = (el) => (el?.textContent || "").replace(/\s+/g, "");
	const areaEl = () => [...document.querySelectorAll(AREA_SEL)].find((el) => !el.closest(".ProseMirror")) || null;
	const labelEl = () => wx.findByText(["创作来源", "内容来源"], {
		exact: true,
		includeHidden: true,
		excludeDialog: true
	}) || wx.findByText(["创作来源"], {
		includeHidden: true,
		excludeDialog: true,
		slack: 12
	});
	const rowEl = () => {
		const area = areaEl();
		if (area) return area;
		const label = labelEl();
		if (!label) return null;
		const rows = [label, ...wx.ancestors(label, 4)].filter((el) => textOf(el).length < 200);
		return rows[rows.length - 1] || null;
	};
	const scrollContainers = () => [...document.querySelectorAll("div, section, main")].filter((el) => {
		if (el.scrollHeight <= el.clientHeight + 80 || el.clientHeight < 100) return false;
		const overflowY = getComputedStyle(el).overflowY;
		return overflowY === "auto" || overflowY === "scroll";
	});
	const revealSettings = async () => {
		const scroller = document.scrollingElement || document.documentElement;
		scroller?.scrollTo?.(0, scroller.scrollHeight);
		for (const el of scrollContainers()) el.scrollTop = el.scrollHeight;
		await pause(250);
		const toggle = wx.findByText([
			"更多设置",
			"展开更多",
			"展开设置",
			"展开"
		], {
			exact: true,
			excludeDialog: true
		});
		if (toggle && !areaEl()) {
			fullClick(toggle);
			log(1, `已点击折叠入口「${toggle.textContent.trim().slice(0, 12)}」`);
			await pause(400);
		}
	};
	const selectedText = () => {
		const hit = [...document.querySelectorAll(SELECTED_SEL)].filter((el) => !el.closest(DIALOG_SEL) && !el.closest(".ProseMirror")).find((el) => AI_RE.test(el.textContent || ""));
		return hit ? hit.textContent.trim() : "";
	};
	const rowShowsAi = () => {
		if (selectedText()) return true;
		const row = rowEl();
		return Boolean(row) && !claimDialog() && AI_RE.test(row.textContent || "");
	};
	function claimDialog() {
		const panel = [...document.querySelectorAll(".claim-source_dialog_panel")].find((el) => wx.isVisible(el));
		if (panel) return panel.closest(".weui-desktop-dialog") || panel;
		const dialogs = wx.getDialogs().filter((el) => AI_RE.test(el.textContent || ""));
		return dialogs.length ? dialogs[dialogs.length - 1] : null;
	}
	const findOptions = (dialog) => [...dialog.querySelectorAll(".weui-desktop-form__check-label, label")].filter((el, i, list) => list.indexOf(el) === i && wx.isVisible(el) && el.querySelector("input[type=\"radio\"], input[type=\"checkbox\"]"));
	const findAiOption = (dialog) => {
		const byText = findOptions(dialog).find((el) => AI_RE.test(el.textContent || ""));
		if (byText) return {
			label: byText,
			input: byText.querySelector("input")
		};
		const input = [...dialog.querySelectorAll("input[type=\"radio\"][value=\"1\"]")][0];
		if (input) return {
			label: input.closest("label") || input.parentElement,
			input
		};
		const leaf = [...dialog.querySelectorAll("label, li, span, div, p, a, em")].filter((el) => wx.isVisible(el) && (el.textContent || "").length < 40 && AI_RE.test(el.textContent || ""));
		const deepest = leaf.find((el) => !leaf.some((o) => o !== el && el.contains(o)));
		return deepest ? {
			label: deepest,
			input: deepest.querySelector?.("input") || null
		} : null;
	};
	const findConfirm = (dialog) => {
		const wanted = [
			"确认",
			"确定",
			"完成"
		].map(wx.norm);
		const buttons = [...dialog.querySelectorAll("button, .weui-desktop-btn, .weui-desktop-btn_primary, [role=\"button\"]")].filter((el) => wx.isVisible(el) && wanted.includes(wx.norm(el.textContent)));
		const primary = buttons.filter((el) => /primary/.test(String(el.className)));
		const list = primary.length ? primary : buttons;
		return list[list.length - 1] || null;
	};
	const confirmEnabled = (dialog) => {
		const btn = dialog && findConfirm(dialog);
		return Boolean(btn) && !wx.isDisabled(btn);
	};
	const isOptionSelected = ({ label, input }) => {
		if (input && input.type) return Boolean(input.checked);
		if (!label?.isConnected) return false;
		return [label, ...label.querySelectorAll("*")].some((node) => wx.isSelectedClass(String(node.className?.baseVal ?? node.className ?? "")) || node.getAttribute?.("aria-checked") === "true");
	};
	const collectDiag = () => {
		const row = rowEl();
		const rowHtml = row ? wx.compactHtml(row.outerHTML, 3e3) : "";
		const dialog = claimDialog() || wx.topDialog() || document.querySelector(".claim-source_dialog_panel") || document.querySelector(".weui-desktop-dialog__wrp, .weui-desktop-dialog, [role=\"dialog\"]");
		return {
			rowHtml,
			dialogHtml: dialog ? wx.compactHtml(dialog.outerHTML, 3e3) : ""
		};
	};
	const failure = (reason) => {
		const diag = collectDiag();
		console.warn("[COSE][微信创作来源] 失败诊断:", reason, diag, logs);
		return {
			status: "failed",
			detail: [
				`创作来源未选择：${reason}`,
				`阶段日志: ${logs.slice(-12).join(" ; ")}`,
				`设置行: ${diag.rowHtml || "(未找到)"}`,
				`弹窗: ${diag.dialogHtml || "(无)"}`
			].join(" || ")
		};
	};
	const closeAnyDialog = async () => {
		for (let i = 0; i < 3; i++) {
			const dialog = claimDialog() || wx.topDialog();
			if (!dialog) return;
			const btn = dialog.querySelector("button.pop_closed, .weui-desktop-dialog__close-btn") || wx.findByText(["取消", "关闭"], {
				root: dialog,
				exact: true
			});
			if (!btn) return;
			fullClick(btn);
			await wx.sleep(400);
		}
	};
	const entryStrategies = () => {
		const row = rowEl();
		return [
			[".js_claim_source_desc", () => row?.querySelector(ENTRY_SEL) || document.querySelector(ENTRY_SEL)],
			[".js_claim_source_desc 第2个span", () => row?.querySelector(".js_claim_source_desc > span:nth-child(2)") || document.querySelector(".js_claim_source_desc > span:nth-child(2)")],
			["文案入口", () => row && wx.findByText([
				"未声明",
				"未设置",
				"去设置",
				"去声明",
				"添加来源",
				"去选择",
				"请选择",
				"未选择",
				"添加",
				"设置",
				"选择"
			], {
				root: row,
				exact: true,
				excludeDialog: true,
				includeHidden: true
			})],
			["行内可点元素", () => row?.querySelector(".allow_click_opr, a, button, [role=\"button\"], .weui-desktop-form__dropdown, [class*=\"dropdown\"], [class*=\"select\"]")],
			["整行", () => row]
		];
	};
	const run = async () => {
		state.deadline = Date.now() + TOTAL_TIMEOUT - 1500;
		let row = await until(() => rowEl(), 3e3, 200);
		if (!row || row === true) {
			await revealSettings();
			await until(() => rowEl(), 6e3, 300);
			guard();
		}
		row = rowEl();
		if (!row) return failure("未找到「创作来源」设置行（#js_claim_source_area / 文案均未命中）");
		(areaEl() || labelEl() || row).scrollIntoView?.({ block: "center" });
		await pause(300);
		log(1, `已定位设置行 <${row.tagName.toLowerCase()} id="${row.id}" class="${String(row.className).slice(0, 60)}"> 文案="${textOf(row).slice(0, 40)}"`);
		if (rowShowsAi()) {
			log(2, "创作来源已是「内容由AI生成」，跳过");
			return {
				status: "skipped",
				detail: "创作来源已是「内容由AI生成」"
			};
		}
		let dialog = claimDialog();
		const triedEntries = [];
		if (!dialog) for (const [name, getEntry] of entryStrategies()) {
			const entry = getEntry();
			if (!entry || entry.closest(DIALOG_SEL)) continue;
			triedEntries.push(name);
			fullClick(entry);
			log(2, `已点击入口（${name}）<${entry.tagName.toLowerCase()} class="${String(entry.className).slice(0, 50)}"> 文案="${textOf(entry).slice(0, 20)}"`);
			dialog = await until(claimDialog, 3500, 150);
			guard();
			if (dialog && dialog !== true) break;
			dialog = null;
		}
		if (!dialog || dialog === true) return failure(`点击入口后未出现创作来源弹窗（尝试: ${triedEntries.join("、") || "无可点入口"}）`);
		let optionCount = 0;
		await until(() => {
			const current = claimDialog();
			if (!current) return false;
			optionCount = findOptions(current).length;
			return optionCount > 0 && findAiOption(current);
		}, 5e3, 150);
		guard();
		dialog = claimDialog() || dialog;
		const found = findAiOption(dialog);
		log(3, `弹窗已出现 options=${optionCount} AI选项=${Boolean(found)}`, found ? "log" : "warn");
		if (!found) return failure("弹窗内没有「内容由AI生成」选项");
		const clickPlans = [
			["label", () => found.label],
			["input", () => found.input],
			["icon/文案", () => found.label?.querySelector("i.weui-desktop-icon-checkbox, i.weui-desktop-icon-radio, .weui-desktop-form__check-content, i")]
		];
		let picked = isOptionSelected(found);
		for (const [name, getTarget] of clickPlans) {
			if (picked) break;
			const el = getTarget();
			if (!el) continue;
			fullClick(el);
			if (found.input) found.input.dispatchEvent(new Event("change", { bubbles: true }));
			picked = Boolean(await until(() => isOptionSelected(found) || confirmEnabled(claimDialog()), 1500, 100));
			guard();
			log(4, `已点击选项（${name}）选中=${isOptionSelected(found)} 确认可用=${confirmEnabled(claimDialog())}`);
		}
		if (!picked && found.input && !found.input.checked) {
			found.input.checked = true;
			found.input.dispatchEvent(new Event("click", { bubbles: true }));
			found.input.dispatchEvent(new Event("input", { bubbles: true }));
			found.input.dispatchEvent(new Event("change", { bubbles: true }));
			picked = Boolean(await until(() => isOptionSelected(found) || confirmEnabled(claimDialog()), 1500, 100));
			guard();
			log(4, `已强制置 checked 并派发 change，确认可用=${confirmEnabled(claimDialog())}`, "warn");
		}
		const confirmBtn = await until(() => {
			const current = claimDialog();
			if (!current) return true;
			const btn = findConfirm(current);
			return btn && !wx.isDisabled(btn) ? btn : null;
		}, 5e3, 120);
		guard();
		log(5, `选中态=${isOptionSelected(found)} 确认按钮=${confirmBtn && confirmBtn !== true ? "可用" : confirmBtn === true ? "弹窗已关闭" : "仍禁用"}`, confirmBtn ? "log" : "warn");
		if (!confirmBtn) {
			await closeAnyDialog().catch(() => {});
			return failure("选中「内容由AI生成」后「确认」按钮仍为禁用，点击未被页面识别");
		}
		if (confirmBtn !== true) {
			fullClick(confirmBtn);
			log(6, `已点击「${confirmBtn.textContent.trim()}」`);
		}
		await until(() => !claimDialog(), 4e3, 150);
		guard();
		const leftover = wx.topDialog();
		if (leftover && !claimDialog()) {
			const text = textOf(leftover);
			if (/验证|扫码|安全|身份/.test(text)) {
				const closer = leftover.querySelector("button.pop_closed") || document.querySelector("button.pop_closed") || leftover.querySelector(".weui-desktop-dialog__close-btn");
				if (closer) {
					fullClick(closer);
					log(6, `出现安全验证弹窗，已点右上角 X（设置已保存）文案="${text.slice(0, 30)}"`, "warn");
					await pause(600);
				} else log(6, `出现安全验证弹窗但未找到关闭按钮 文案="${text.slice(0, 30)}"`, "warn");
			}
		}
		if (claimDialog()) {
			await closeAnyDialog().catch(() => {});
			return failure("点击确认后创作来源弹窗未关闭");
		}
		const shown = await until(rowShowsAi, 4e3, 150);
		guard();
		if (shown) {
			log(7, `结果已确认：${selectedText() || "设置行含「内容由AI生成」"}`);
			return {
				status: "ok",
				detail: "已选择「内容由AI生成」"
			};
		}
		log(7, "弹窗已关闭，但设置行未显示「内容由AI生成」", "warn");
		const diag = collectDiag();
		console.warn("[COSE][微信创作来源] 未确认诊断:", diag, logs);
		return {
			status: "uncertain",
			detail: `弹窗已关闭，但设置行未显示「内容由AI生成」 || 设置行: ${diag.rowHtml || "(无)"}`
		};
	};
	try {
		return await wx.withTimeout(run(), TOTAL_TIMEOUT, () => {
			state.aborted = true;
			return failure(`创作来源步骤超过 ${TOTAL_TIMEOUT / 1e3}s 硬超时，已跳过`);
		});
	} catch (err) {
		console.warn("[COSE] 微信创作来源步骤异常:", err);
		return failure(`步骤异常: ${err.message}`);
	}
}
async function saveWechatDraftWithVerify(maxAttempts = 3, requireNewDraft = false) {
	const limit = Math.max(1, Number(maxAttempts) || 3);
	const checkPageAllowed = () => {
		const loc = typeof location !== "undefined" ? location : globalThis.window?.location;
		if (loc) {
			if (loc.origin !== "https://mp.weixin.qq.com") return {
				status: "failed",
				abortedByGuard: true,
				detail: "当前页面不在 mp.weixin.qq.com，拒绝保存草稿"
			};
			if (requireNewDraft === true) {
				if (String(loc.pathname || "") !== "/cgi-bin/appmsg") return {
					status: "failed",
					abortedByGuard: true,
					detail: "当前页面不是新建草稿页，拒绝覆盖保存"
				};
				let params;
				try {
					params = new URLSearchParams(loc.search || "");
				} catch {
					return {
						status: "failed",
						abortedByGuard: true,
						detail: "页面参数解析失败，拒绝覆盖保存"
					};
				}
				let hasEditAction = false;
				for (const [k, v] of params.entries()) {
					const key = k.toLowerCase();
					const val = String(v || "").trim();
					if (key === "appmsgid" && val) return {
						status: "failed",
						abortedByGuard: true,
						detail: "当前页面已绑定已有 appmsgid，拒绝覆盖保存"
					};
					if (key === "type" && val === "77") return {
						status: "failed",
						abortedByGuard: true,
						detail: "当前页面不是新建草稿页，拒绝覆盖保存"
					};
					if (key === "action") {
						if (val !== "edit") return {
							status: "failed",
							abortedByGuard: true,
							detail: "当前页面不是新建草稿页，拒绝覆盖保存"
						};
						hasEditAction = true;
					}
				}
				if (!hasEditAction) return {
					status: "failed",
					abortedByGuard: true,
					detail: "当前页面不是新建草稿页，拒绝覆盖保存"
				};
			}
		} else if (requireNewDraft === true) return {
			status: "failed",
			abortedByGuard: true,
			detail: "缺少页面地址信息，拒绝覆盖保存"
		};
		return null;
	};
	const initialGuard = checkPageAllowed();
	if (initialGuard) return initialGuard;
	const wx = window.__coseWx;
	const idOf = (url) => url.match(/[?&]appmsgid=(\d+)/)?.[1] || "";
	const TOAST_SELECTOR = ".weui-desktop-toast, .weui-desktop-tips, [class*=\"toast\"], [class*=\"tips\"], [class*=\"message\"], [class*=\"msg\"]";
	const readToast = (pattern) => {
		const hit = [...document.querySelectorAll(TOAST_SELECTOR)].find((el) => !el.closest(".ProseMirror") && wx.isVisible(el) && pattern.test(el.textContent || ""));
		return hit ? hit.textContent.trim().slice(0, 60) : "";
	};
	const SUCCESS_RE = /已保存|保存成功/;
	const FAIL_RE = /保存失败|保存出错|网络繁忙|请先|请选择|请填写/;
	try {
		let lastDetail = "";
		for (let attempt = 1; attempt <= limit; attempt++) {
			const btn = await wx.waitUntil(() => {
				const el = wx.findByText("保存为草稿", { exact: true }) || wx.findByText("保存为草稿", {
					exact: false,
					slack: 4
				});
				return el && !wx.isDisabled(el) ? el : null;
			}, 8e3);
			if (!btn) {
				lastDetail = "未找到「保存为草稿」按钮";
				continue;
			}
			const preClickGuard = checkPageAllowed();
			if (preClickGuard) return preClickGuard;
			const beforeId = idOf(location.href);
			const beforeToast = readToast(SUCCESS_RE);
			wx.clickEl(btn);
			console.log(`[COSE] 已点击保存为草稿 (第 ${attempt} 次)`);
			let failText = "";
			const signal = await wx.waitUntil(() => {
				const id = idOf(location.href);
				if (id && id !== beforeId) return {
					by: "appmsgid",
					appmsgid: id
				};
				const toast = readToast(SUCCESS_RE);
				if (toast && (!beforeToast || toast !== beforeToast)) return {
					by: "toast",
					text: toast
				};
				failText = readToast(FAIL_RE);
				return failText ? {
					by: "error",
					text: failText
				} : null;
			}, 12e3, 120);
			if (signal && signal.by !== "error") {
				console.log("[COSE] 微信草稿保存成功:", JSON.stringify(signal));
				return {
					status: "ok",
					attempts: attempt,
					...signal,
					appmsgid: idOf(location.href)
				};
			}
			lastDetail = signal ? `保存提示异常: ${signal.text}` : "未检测到保存成功信号";
			console.warn(`[COSE] 微信草稿保存未确认 (第 ${attempt} 次):`, lastDetail);
			if (attempt < limit) await wx.sleep(1e3);
		}
		return {
			status: "failed",
			attempts: limit,
			detail: lastDetail
		};
	} catch (err) {
		console.warn("[COSE] 微信保存草稿异常:", err);
		return {
			status: "failed",
			detail: err.message
		};
	}
}
var WECHAT_SUMMARY_SELECTORS = [
	"#js_description",
	"textarea[name=\"digest\"]",
	"input[name=\"digest\"]",
	"textarea.js_desc",
	"textarea[placeholder*=\"摘要\"]",
	"input[placeholder*=\"摘要\"]",
	"textarea[placeholder*=\"正文前\"]",
	"textarea[placeholder*=\"不填写\"]",
	".js_desc[contenteditable]",
	"[contenteditable][data-placeholder*=\"摘要\"]",
	"[contenteditable][aria-label*=\"摘要\"]",
	"[contenteditable][placeholder*=\"摘要\"]"
];
/**
* 在微信编辑页内定位「摘要」输入框并返回状态；同时支持 textarea / input / contenteditable（含 ProseMirror 摘要编辑器）。
* 必须自包含（不引用外部变量）：既经 Runtime.evaluate 以 `(fn)(opts)` 形式在页面执行，也可被单测直接调用。
* opts: { selectors, expand（框不可见时点「更多设置/展开」）, focus（聚焦并全选）, diag（附带精简 outerHTML/候选清单） }
*/
async function inspectWechatSummaryBox(opts) {
	const { selectors = [], expand = false, focus = false, diag = false, requireNewDraft = false } = opts || {};
	if (requireNewDraft === true) {
		const loc = typeof location !== "undefined" ? location : globalThis.window?.location;
		if (!loc || loc.origin !== "https://mp.weixin.qq.com" || String(loc.pathname || "") !== "/cgi-bin/appmsg") return {
			found: false,
			abortedByGuard: true
		};
		let params;
		try {
			params = new URLSearchParams(loc.search || "");
		} catch {
			return {
				found: false,
				abortedByGuard: true
			};
		}
		let hasEditAction = false;
		for (const [k, v] of params.entries()) {
			const key = k.toLowerCase();
			const val = String(v || "").trim();
			if (key === "appmsgid" && val) return {
				found: false,
				abortedByGuard: true
			};
			if (key === "type" && val === "77") return {
				found: false,
				abortedByGuard: true
			};
			if (key === "action") {
				if (val !== "edit") return {
					found: false,
					abortedByGuard: true
				};
				hasEditAction = true;
			}
		}
		if (!hasEditAction) return {
			found: false,
			abortedByGuard: true
		};
	}
	const MARK = "data-cose-summary";
	const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
	const norm = (text) => String(text || "").replace(/\s+/g, "");
	const isVisible = (el) => !!(el && (el.offsetWidth || el.offsetHeight || el.getClientRects().length));
	const PLACEHOLDER_RE = /摘要|正文前\s*\d+\s*个?字|不填写则默认/;
	const COUNTER_RE = /^(\d+)\s*\/\s*(\d+)$/;
	const EXCLUDE_RE = /作者|标题|原文|来源|链接|赞赏|合集/;
	const titleLike = (el) => !!el.closest?.(".title-editor__input") || el.id === "title";
	const areaOf = (el) => (el.clientWidth || 0) * (el.clientHeight || 0);
	const bodyEditor = [...document.querySelectorAll(".ProseMirror")].filter((el) => !titleLike(el)).sort((a, b) => areaOf(b) - areaOf(a))[0] || null;
	const kindOf = (el) => {
		if (el.tagName === "TEXTAREA") return "value";
		if (el.tagName === "INPUT") return /^(text|search)?$/i.test(el.type || "") ? "value" : "";
		const ce = el.getAttribute?.("contenteditable");
		return el.isContentEditable || ce === "true" || ce === "" || ce === "plaintext-only" ? "editable" : "";
	};
	const hintOf = (el) => el.getAttribute("placeholder") || el.getAttribute("data-placeholder") || el.getAttribute("aria-label") || el.querySelector?.("[data-placeholder]")?.getAttribute("data-placeholder") || "";
	const allowed = (el) => {
		if (!el || titleLike(el) || el.id === "author") return false;
		if (el.closest(".weui-desktop-dialog, [role=\"dialog\"], .dialog_wrp")) return false;
		if (bodyEditor && (el === bodyEditor || bodyEditor.contains(el) || el.contains(bodyEditor))) return false;
		if (!kindOf(el)) return false;
		return !EXCLUDE_RE.test(el.getAttribute("placeholder") || "");
	};
	const readText = (el) => {
		if (kindOf(el) === "value") return el.value || "";
		return String(el.innerText ?? el.textContent ?? "").replace(/\u200b/g, "").trim();
	};
	const all = [.../* @__PURE__ */ new Set([...selectors, ...[
		"#js_description",
		"textarea[name=\"digest\"]",
		"input[name=\"digest\"]",
		"textarea.js_desc",
		"textarea[placeholder*=\"摘要\"]",
		"input[placeholder*=\"摘要\"]",
		"textarea[placeholder*=\"正文前\"]",
		"textarea[placeholder*=\"不填写\"]",
		".js_desc[contenteditable]",
		"[contenteditable][data-placeholder*=\"摘要\"]",
		"[contenteditable][aria-label*=\"摘要\"]",
		"[contenteditable][placeholder*=\"摘要\"]"
	]])];
	const locate = () => {
		const marked = document.querySelector(`[${MARK}]`);
		if (marked && marked.isConnected && allowed(marked)) return {
			el: marked,
			hit: "marked"
		};
		for (const sel of all) {
			let list = [];
			try {
				list = [...document.querySelectorAll(sel)];
			} catch {
				continue;
			}
			const el = list.find(allowed);
			if (el) return {
				el,
				hit: `selector:${sel}`
			};
		}
		const byHint = [...document.querySelectorAll("textarea, input, [contenteditable]")].filter(allowed).find((el) => PLACEHOLDER_RE.test(hintOf(el)));
		if (byHint) return {
			el: byHint,
			hit: "placeholder"
		};
		const labels = [...document.querySelectorAll("label, span, div, p, h3, h4, em, strong, dt, dd")].filter((node) => !node.closest(".ProseMirror") && (node.textContent || "").length <= 12 && ["摘要", "文章摘要"].includes(norm(node.textContent)));
		const deepest = labels.filter((l) => !labels.some((o) => o !== l && l.contains(o)));
		for (const label of deepest) {
			let root = label;
			for (let i = 0; i < 6 && root; i++) {
				root = root.parentElement;
				if (!root) break;
				const cands = [...root.querySelectorAll("textarea, input, [contenteditable]:not([contenteditable=\"false\"])")].filter(allowed);
				const el = cands.find((n) => n.tagName === "TEXTAREA") || cands.find((n) => kindOf(n) === "editable") || cands.find((n) => n.tagName === "INPUT");
				if (el) return {
					el,
					hit: "label:摘要"
				};
			}
		}
		return null;
	};
	let found = locate();
	if (expand && (!found || !isVisible(found.el))) {
		const TOGGLES = [
			"更多设置",
			"展开更多",
			"展开",
			"高级设置",
			"更多"
		];
		const clickables = [...document.querySelectorAll("button, a, span, div, li, p, em, i, label, [role=\"button\"]")].filter((node) => !node.closest(".ProseMirror") && isVisible(node) && TOGGLES.includes(norm(node.textContent)));
		const toggles = clickables.filter((n) => !clickables.some((o) => o !== n && n.contains(o)));
		for (const toggle of toggles.slice(0, 3)) {
			toggle.click();
			await sleep(500);
			found = locate();
			if (found && isVisible(found.el)) break;
		}
		for (let i = 0; i < 8 && (!found || !isVisible(found.el)); i++) {
			await sleep(300);
			found = locate();
		}
	}
	const describeAround = () => {
		if (!diag) return void 0;
		if (found) return (found.el.parentElement?.parentElement || found.el.parentElement || found.el).outerHTML.replace(/\s+/g, " ").slice(0, 2e3);
		const list = [...document.querySelectorAll("textarea, input, [contenteditable]")].slice(0, 20).map((el) => [
			el.tagName.toLowerCase(),
			el.id && `#${el.id}`,
			el.getAttribute("name") && `[name=${el.getAttribute("name")}]`,
			el.className && typeof el.className === "string" && `.${el.className.trim().split(/\s+/).join(".")}`,
			hintOf(el) && `{${hintOf(el).slice(0, 20)}}`,
			isVisible(el) ? "" : "(hidden)"
		].filter(Boolean).join(""));
		return `未找到摘要框(顶层框架=${window.top === window} iframe数=${document.querySelectorAll("iframe").length})；页面输入控件: ${list.join(" | ")}`.slice(0, 2e3);
	};
	if (!found) return {
		found: false,
		area: describeAround()
	};
	const el = found.el;
	document.querySelectorAll(`[${MARK}]`).forEach((n) => n !== el && n.removeAttribute(MARK));
	el.setAttribute(MARK, "1");
	const kind = kindOf(el);
	const visible = isVisible(el);
	const info = {
		found: true,
		visible,
		hit: found.hit,
		tag: el.tagName.toLowerCase(),
		kind,
		id: el.id || "",
		name: el.getAttribute("name") || "",
		maxLength: typeof el.maxLength === "number" ? el.maxLength : -1
	};
	if (visible) {
		if (focus) {
			el.scrollIntoView({ block: "center" });
			el.focus();
			if (kind === "value") el.select?.();
			else {
				const range = document.createRange();
				range.selectNodeContents(el);
				const selection = window.getSelection();
				selection.removeAllRanges();
				selection.addRange(range);
			}
		}
		info.focused = document.activeElement === el || el.contains(document.activeElement);
	}
	let counter = null;
	let counterText = "";
	let root = el;
	for (let i = 0; i < 5 && root && !counter; i++) {
		root = root.parentElement;
		if (!root) break;
		const nodes = [...root.querySelectorAll("*")].filter((n) => {
			const t = norm(n.textContent);
			return t.length > 0 && t.length <= 12 && COUNTER_RE.test(t);
		});
		const leaf = nodes.find((n) => !nodes.some((o) => o !== n && n.contains(o)));
		if (leaf) {
			counterText = norm(leaf.textContent);
			const m = counterText.match(COUNTER_RE);
			counter = {
				used: Number(m[1]),
				total: Number(m[2])
			};
		}
	}
	return {
		...info,
		value: readText(el),
		counter,
		counterText,
		area: describeAround()
	};
}
function buildSummaryExpression(marker, opts) {
	return `(() => { /*${marker}*/
    return (${inspectWechatSummaryBox.toString()})(${JSON.stringify(opts)});
  })()`;
}
/**
* 通过 chrome.debugger（CDP）向摘要框输入「可信」文本（textarea / input / contenteditable 均可）。
* Input.insertText 产生 isTrusted=true 的 beforeinput/input 事件，微信的 x/120 字数统计才会更新。
* 流程：激活 tab（options.skipActivate === true 时跳过）→ attach（已被占用则复用且不负责 detach）
* → 页面内定位（必要时先展开「更多设置」）、聚焦并全选
* → 退格清空 → insertText → 读取回显与计数校验 → finally detach。
* 传入 options.cdp 且 cdp.send 为函数时，不触碰 chrome.debugger：可选 cdp.acquire(tabId, { pageEvents: false })，
* 全部命令走 cdp.send(tabId, method, params)，finally 只 release 租约。
* 运行在 service worker，chrome 由调用方传入便于单测。
* @returns {Promise<{ok: boolean, skipped?: boolean, uncertain?: boolean, reason?: string, value?: string, counter?: object|null, diag?: string, meta?: object, logs: string[]}>}
*/
async function typeIntoTextareaViaDebugger(chrome, tabId, selector, text, options = {}) {
	const selectors = Array.isArray(selector) ? selector : [selector];
	const { maxLength = WECHAT_SUMMARY_MAX_LENGTH, findTimeoutMs = 6e3, commandTimeoutMs = 8e3, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), cdp, skipActivate = false, requireNewDraft = false } = options;
	const useCdp = cdp != null && typeof cdp.send === "function";
	const logs = [];
	const log = (message) => {
		logs.push(message);
		console.log(`[COSE][微信摘要][debugger] ${message}`);
	};
	let diag;
	let meta;
	const fail = (reason) => {
		console.warn(`[COSE][微信摘要][debugger] 失败: ${reason}`);
		return {
			ok: false,
			reason,
			diag,
			meta,
			logs
		};
	};
	if (!text) return fail("文本为空");
	if (!useCdp && (!chrome?.debugger?.attach || !chrome.debugger.sendCommand)) return fail("chrome.debugger 不可用");
	const debuggee = { tabId };
	let attachedByUs = false;
	let reused = false;
	let lease = null;
	let focusEmulated = false;
	const send = (method, params, timeoutMs = commandTimeoutMs) => withTimeout(useCdp ? cdp.send(tabId, method, params) : chrome.debugger.sendCommand(debuggee, method, params), timeoutMs, () => {
		throw new Error(`${method} 超过 ${timeoutMs / 1e3}s 未返回`);
	});
	const evaluate = async (expression, timeoutMs) => {
		const res = await send("Runtime.evaluate", {
			expression,
			returnByValue: true,
			awaitPromise: true
		}, timeoutMs);
		if (res?.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
		return res?.result?.value;
	};
	try {
		if (skipActivate !== true) try {
			await chrome.tabs.update(tabId, { active: true });
		} catch (err) {
			log(`激活标签页失败(忽略): ${err.message}`);
		}
		if (useCdp) {
			if (typeof cdp.acquire === "function") try {
				lease = await cdp.acquire(tabId, { pageEvents: false });
				log("已通过 cdp.acquire 获取租约");
			} catch (err) {
				return fail(`cdp.acquire 失败: ${err?.message || err}`);
			}
		} else try {
			await chrome.debugger.attach(debuggee, "1.3");
			attachedByUs = true;
			log("已 attach");
		} catch (err) {
			if (!/already attached/i.test(err?.message || "")) return fail(`attach 失败: ${err?.message || err}`);
			reused = true;
			log("tab 已被 debugger 占用，尝试复用现有连接且不负责 detach");
		}
		try {
			await send("Emulation.setFocusEmulationEnabled", { enabled: true });
			focusEmulated = true;
		} catch (err) {
			log(`开启焦点模拟失败(忽略): ${err.message}`);
		}
		const focusExpr = buildSummaryExpression("__COSE_FOCUS__", {
			selectors,
			expand: true,
			focus: true,
			diag: true,
			requireNewDraft
		});
		const refocusExpr = buildSummaryExpression("__COSE_FOCUS__", {
			selectors,
			focus: true,
			requireNewDraft
		});
		const readExpr = buildSummaryExpression("__COSE_READ__", {
			selectors,
			requireNewDraft
		});
		const deadline = Date.now() + findTimeoutMs;
		let focus = await evaluate(focusExpr, 2e4);
		if (focus?.abortedByGuard === true) return {
			...fail("当前页面不是新建草稿页或已绑定已有 appmsgid，拒绝写入摘要"),
			abortedByGuard: true
		};
		while ((!focus?.found || !focus.visible) && Date.now() < deadline) {
			await sleep(400);
			focus = await evaluate(focusExpr, 2e4);
			if (focus?.abortedByGuard === true) return {
				...fail("当前页面不是新建草稿页或已绑定已有 appmsgid，拒绝写入摘要"),
				abortedByGuard: true
			};
		}
		diag = focus?.area;
		meta = focus?.found ? {
			hit: focus.hit,
			tag: focus.tag,
			kind: focus.kind,
			id: focus.id,
			name: focus.name
		} : void 0;
		if (!focus?.found) return fail("未找到摘要输入框（textarea/input/contenteditable 均未命中）");
		log(`命中=${focus.hit} 元素=<${focus.tag}>(${focus.kind}) id=${focus.id || "-"} name=${focus.name || "-"} 可见=${focus.visible} 聚焦=${focus.focused} 原内容=${Array.from(focus.value || "").length}字 计数=${focus.counterText || "无"}`);
		if (!focus.visible) return fail("摘要输入框不可见（展开「更多设置」后仍不可见）");
		if (!focus.focused) return fail("摘要输入框未能获得焦点");
		const limit = focus.maxLength > 0 ? Math.min(maxLength, focus.maxLength) : maxLength;
		const value = Array.from(text).slice(0, limit).join("");
		const valueLen = Array.from(value).length;
		const normalize = (v) => String(v || "").replace(/\r\n/g, "\n");
		const readState = async () => {
			const state = await evaluate(readExpr);
			if (state?.abortedByGuard === true) return {
				abortedByGuard: true,
				ok: false,
				valueOk: false,
				counterOk: false,
				echoed: "",
				counter: null,
				counterText: ""
			};
			const echoed = normalize(state?.value);
			const counter = state?.counter || null;
			const valueOk = echoed === value;
			const counterOk = !counter || counter.used === valueLen || counter.used === value.length;
			return {
				abortedByGuard: false,
				ok: valueOk && counterOk,
				valueOk,
				counterOk,
				echoed,
				counter,
				counterText: state?.counterText
			};
		};
		const describe = (state) => `回显=${Array.from(state.echoed).length}字 计数=${state.counter ? `${state.counter.used}/${state.counter.total}` : "无(未找到计数元素)"}`;
		const before = await readState();
		if (before.abortedByGuard) return {
			...fail("当前页面不是新建草稿页或已绑定已有 appmsgid，拒绝写入摘要"),
			abortedByGuard: true
		};
		if (before.ok && before.counter) {
			log(`摘要框已是目标内容且计数一致(${describe(before)})`);
			return {
				ok: true,
				skipped: true,
				value: before.echoed,
				counter: before.counter,
				method: "already-present",
				diag,
				meta,
				logs
			};
		}
		if (focus.value) {
			for (const type of ["rawKeyDown", "keyUp"]) await send("Input.dispatchKeyEvent", {
				type,
				key: "Backspace",
				code: "Backspace",
				windowsVirtualKeyCode: 8,
				nativeVirtualKeyCode: 8
			});
			await sleep(100);
			if ((await evaluate(refocusExpr))?.abortedByGuard === true) return {
				...fail("当前页面不是新建草稿页或已绑定已有 appmsgid，拒绝写入摘要"),
				abortedByGuard: true
			};
		}
		const settle = async () => {
			await sleep(350);
			let next = await readState();
			if (next.abortedByGuard) return next;
			if (next.valueOk && !next.counterOk) {
				await sleep(500);
				next = await readState();
			}
			return next;
		};
		const clearByKeys = async () => {
			if ((await evaluate(refocusExpr))?.abortedByGuard === true) return false;
			for (const type of ["rawKeyDown", "keyUp"]) await send("Input.dispatchKeyEvent", {
				type,
				key: "Backspace",
				code: "Backspace",
				windowsVirtualKeyCode: 8,
				nativeVirtualKeyCode: 8
			});
			await sleep(100);
			if ((await evaluate(refocusExpr))?.abortedByGuard === true) return false;
			return true;
		};
		let method = "Input.insertText";
		await send("Input.insertText", { text: value });
		let state = await settle();
		if (state.abortedByGuard) return {
			...fail("当前页面在写入摘要后已离开新建草稿页，已中止重试"),
			abortedByGuard: true
		};
		log(`insertText 后 ${describe(state)} 页面计数文本=${state.counterText || "无"} 期望=${valueLen}字 ${state.ok ? "成功" : "未生效"}`);
		if (!state.ok) {
			log("insertText 未完全生效，改用逐字符 Input.dispatchKeyEvent 输入");
			method = "Input.dispatchKeyEvent";
			if (!await clearByKeys()) return {
				...fail("当前页面不是新建草稿页或已绑定已有 appmsgid，拒绝逐字符输入摘要"),
				abortedByGuard: true
			};
			for (const ch of Array.from(value)) await send("Input.dispatchKeyEvent", {
				type: "char",
				text: ch,
				unmodifiedText: ch
			});
			const afterInsert = state;
			state = await settle();
			if (state.abortedByGuard) return {
				...fail("当前页面在逐字符输入后已离开新建草稿页，已中止重试"),
				abortedByGuard: true
			};
			log(`逐字符输入后 ${describe(state)} 页面计数文本=${state.counterText || "无"} 期望=${valueLen}字 ${state.ok ? "成功" : "未生效"}`);
			if (!state.valueOk && afterInsert.valueOk) {
				log("逐字符输入未写入，恢复 insertText 结果（计数未同步）");
				method = "Input.insertText";
				if (!await clearByKeys()) return {
					...fail("当前页面不是新建草稿页或已绑定已有 appmsgid，拒绝恢复摘要"),
					abortedByGuard: true
				};
				await send("Input.insertText", { text: value });
				state = await settle();
				if (state.abortedByGuard) return {
					...fail("当前页面已离开新建草稿页，已中止摘要校验"),
					abortedByGuard: true
				};
			}
		}
		if (state.ok) return {
			ok: true,
			value: state.echoed,
			counter: state.counter,
			method,
			diag,
			meta,
			logs
		};
		if (state.valueOk) return {
			ok: true,
			uncertain: true,
			reason: `可信输入已写入但页面计数未同步（${describe(state)}，期望${valueLen}字）`,
			value: state.echoed,
			counter: state.counter,
			method,
			diag,
			meta,
			logs
		};
		return fail(`可信输入后校验不一致（${describe(state)}，期望${valueLen}字）`);
	} catch (err) {
		const message = err?.message || String(err);
		log(`异常: ${message}`);
		return fail(reused && /not attached/i.test(message) ? `该标签页已被其他调试器（如 DevTools）占用，无法复用: ${message}` : message);
	} finally {
		if (focusEmulated) try {
			await send("Emulation.setFocusEmulationEnabled", { enabled: false }, 3e3);
		} catch {}
		if (useCdp) try {
			await lease?.release?.();
		} catch (err) {
			log(`cdp lease release 失败(忽略): ${err?.message || err}`);
		}
		else if (attachedByUs) try {
			await chrome.debugger.detach(debuggee);
			log("已 detach");
		} catch (err) {
			log(`detach 失败(忽略): ${err?.message || err}`);
		}
	}
}
/**
* 保存草稿前再校验一次摘要框：读取框值与预期比较，不一致（被微信自动摘要覆盖/被重置）则重填一次。
* 重填优先 debugger 可信输入，失败再走页面 DOM 赋值。运行在 service worker。
* @returns {Promise<{status: 'ok'|'refilled'|'failed', detail: string, value?: string, counterText?: string, method?: string}>}
*/
async function ensureWechatSummaryBeforeSave(chrome, tabId, expected, options = {}) {
	const tag = "[COSE][微信摘要]";
	const { sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), settleMs = 1200, cdp, skipActivate, requireNewDraft = false } = options;
	const norm = (v) => String(v || "").replace(/\r\n/g, "\n").trim();
	const readBox = async () => {
		const [res] = await chrome.scripting.executeScript({
			target: { tabId },
			func: inspectWechatSummaryBox,
			args: [{
				selectors: WECHAT_SUMMARY_SELECTORS,
				requireNewDraft
			}],
			world: "MAIN"
		});
		return res?.result || { found: false };
	};
	const matches = (box) => box.found && norm(box.value) === norm(expected) && (!box.counter || box.counter.used === Array.from(expected).length || box.counter.used === expected.length);
	try {
		if (!expected) return {
			status: "ok",
			detail: "无预期摘要，跳过保存前校验"
		};
		await sleep(settleMs);
		let box = await readBox();
		if (box?.abortedByGuard === true) return {
			status: "failed",
			abortedByGuard: true,
			detail: "当前页面已离开新建草稿页或绑定已有 appmsgid，拒绝重填摘要"
		};
		console.log(`${tag} 保存前校验: 找到=${box.found} 回显=${Array.from(box.value || "").length}字 计数=${box.counterText || "无"} 一致=${matches(box)}`);
		if (matches(box)) return {
			status: "ok",
			detail: `保存前校验一致(${Array.from(box.value).length}字，计数=${box.counterText || "无"})`,
			value: box.value,
			counterText: box.counterText
		};
		console.warn(`${tag} 保存前校验不一致，重填一次。当前回显前40字: ${Array.from(box.value || "").slice(0, 40).join("")}`);
		let method = "debugger";
		let refill;
		try {
			refill = await typeIntoTextareaViaDebugger(chrome, tabId, WECHAT_SUMMARY_SELECTORS, expected, {
				maxLength: WECHAT_SUMMARY_MAX_LENGTH,
				cdp,
				skipActivate,
				requireNewDraft
			});
		} catch (err) {
			refill = {
				ok: false,
				reason: err?.message || String(err)
			};
		}
		if (refill?.abortedByGuard === true) return {
			status: "failed",
			abortedByGuard: true,
			detail: refill.reason || "当前页面已离开新建草稿页，拒绝重填摘要"
		};
		if (!refill.ok) {
			if (requireNewDraft === true) {
				if ((await readBox())?.abortedByGuard === true) return {
					status: "failed",
					abortedByGuard: true,
					detail: "重填前页面已离开新建草稿页或绑定已有 appmsgid，拒绝 DOM 写入"
				};
			}
			method = "dom";
			const [res] = await chrome.scripting.executeScript({
				target: { tabId },
				func: setWechatSummary,
				args: [
					expected,
					WECHAT_SUMMARY_MAX_LENGTH,
					requireNewDraft
				],
				world: "MAIN"
			});
			if (res?.result?.abortedByGuard === true) return {
				status: "failed",
				abortedByGuard: true,
				detail: res.result.detail || "当前页面已离开新建草稿页，拒绝 DOM 重填摘要"
			};
			if (res?.result?.status === "failed") {
				console.warn(`${tag} 保存前重填失败: debugger=${refill.reason}; dom=${res.result.detail}`);
				return {
					status: "failed",
					detail: `保存前重填失败（debugger: ${refill.reason}；DOM: ${res.result.detail}）`
				};
			}
		}
		box = await readBox();
		if (box?.abortedByGuard === true) return {
			status: "failed",
			abortedByGuard: true,
			detail: "重填后页面已离开新建草稿页，拒绝继续保存"
		};
		const ok = matches(box);
		console.log(`${tag} 保存前重填(${method})后: 回显=${Array.from(box.value || "").length}字 计数=${box.counterText || "无"} 一致=${ok}`);
		return {
			status: ok ? "refilled" : "failed",
			detail: `保存前发现不一致，已重填(${method})，重填后${ok ? "一致" : "仍不一致"}`,
			value: box.value,
			counterText: box.counterText,
			method
		};
	} catch (err) {
		console.warn(`${tag} 保存前校验异常:`, err);
		return {
			status: "failed",
			detail: `保存前校验异常: ${err?.message || err}`
		};
	}
}
function buildWechatSyncResult(payload, { token = null, url = "", fillOk = false } = {}) {
	const steps = payload?.steps;
	const guarded = payload?.abortedByGuard === true || steps?.saveDraft?.abortedByGuard === true;
	const saved = !guarded && steps?.saveDraft?.status === "ok";
	const rawId = steps?.saveDraft?.appmsgid;
	const stepId = !guarded && rawId != null && /^\d+$/.test(String(rawId)) ? String(rawId) : "";
	const urlId = !guarded ? String(url || "").match(/[?&]appmsgid=(\d+)/)?.[1] || "" : "";
	const fillStep = steps?.fill;
	const fillSucceeded = !guarded && (fillOk === true || fillStep != null && fillStep.status !== "failed" && fillStep.success !== false && fillStep.ok !== false);
	return {
		...payload,
		published: false,
		appmsgid: stepId || urlId || null,
		editorState: saved ? "draft_saved" : fillSucceeded ? "editor_ready" : "failed",
		token: token == null || token === "" ? null : String(token)
	};
}
/**
* 微信公众号同步处理器
* @param {object} tab - Chrome tab 对象（初始为首页）
* @param {object} content - 内容对象 { title, body, markdown, wechatHtml }
* @param {object} helpers - { chrome, waitForTab, cdp, skipActivate, addTabToSyncGroup, PLATFORMS }
* @returns {Promise<{success: boolean, message?: string, tabId?: number, steps?: object, published: false, appmsgid: string|null, editorState: string, token: string|null}>}
*/
async function syncWechatContent(tab, content, helpers = {}) {
	const { chrome, waitForTab, cdp, skipActivate, maxSaveAttempts = 3, requireNewDraft = false, signal } = helpers || {};
	const saveAttempts = Math.max(1, Number(maxSaveAttempts) || 3);
	const isWechatTabUrl = (url) => {
		try {
			return new URL(String(url || "")).origin === "https://mp.weixin.qq.com";
		} catch {
			return false;
		}
	};
	const isWechatNewDraftTabUrl = (url) => {
		try {
			const parsed = new URL(String(url || ""));
			if (parsed.origin !== "https://mp.weixin.qq.com") return false;
			if (parsed.pathname !== "/cgi-bin/appmsg") return false;
			let hasEditAction = false;
			for (const [k, v] of parsed.searchParams.entries()) {
				const key = k.toLowerCase();
				const val = String(v || "").trim();
				if (key === "appmsgid" && val) return false;
				if (key === "type" && val === "77") return false;
				if (key === "action") {
					if (val !== "edit") return false;
					hasEditAction = true;
				}
			}
			return hasEditAction;
		} catch {
			return false;
		}
	};
	const isWechatLandingOrNewDraftUrl = (url) => {
		try {
			const parsed = new URL(String(url || ""));
			if (parsed.origin !== "https://mp.weixin.qq.com") return false;
			const pathname = parsed.pathname.replace(/\/+$/, "") || "/";
			if (pathname === "/" || pathname === "/cgi-bin/home") return true;
			return isWechatNewDraftTabUrl(url);
		} catch {
			return false;
		}
	};
	const verifyTabStillWechat = async () => {
		if (typeof chrome?.tabs?.get !== "function") return !requireNewDraft;
		try {
			const current = await chrome.tabs.get(tab.id);
			const activeUrl = current?.url || "";
			if (activeUrl && !isWechatTabUrl(activeUrl)) return false;
			if (current?.pendingUrl && !isWechatTabUrl(current.pendingUrl)) return false;
			if (requireNewDraft) {
				if (!activeUrl || !isWechatLandingOrNewDraftUrl(activeUrl)) return false;
				if (current?.pendingUrl && !isWechatLandingOrNewDraftUrl(current.pendingUrl)) return false;
			}
			return true;
		} catch {
			return !requireNewDraft;
		}
	};
	const verifyTabStillNewDraft = async () => {
		if (!requireNewDraft) return verifyTabStillWechat();
		if (typeof chrome?.tabs?.get !== "function") return false;
		try {
			const current = await chrome.tabs.get(tab.id);
			const activeUrl = current?.url || "";
			if (!activeUrl || !isWechatNewDraftTabUrl(activeUrl)) return false;
			if (current?.pendingUrl && !isWechatNewDraftTabUrl(current.pendingUrl)) return false;
			return true;
		} catch {
			return false;
		}
	};
	console.log("[COSE] 微信公众号等待页面加载");
	await waitForTab(tab.id);
	if (signal?.aborted) {
		const err = /* @__PURE__ */ new Error("任务已取消。");
		err.code = "ABORTED";
		throw err;
	}
	if (!await verifyTabStillWechat()) return buildWechatSyncResult({
		success: false,
		abortedByGuard: true,
		message: "微信编辑标签已离开 mp.weixin.qq.com 或指向已有草稿，已中止注入",
		tabId: tab.id
	}, { url: "" });
	await injectUtils(chrome, tab.id);
	console.log("[COSE] 开始检测 token...");
	const [tokenResult] = await chrome.scripting.executeScript({
		target: { tabId: tab.id },
		func: () => {
			return new Promise((resolve) => {
				const checkToken = () => {
					const urlMatch = window.location.href.match(/token=(\d+)/);
					if (urlMatch) return urlMatch[1];
					const links = document.querySelectorAll("a[href*=\"token\"]");
					for (const link of links) {
						const match = link.href?.match(/token=(\d+)/);
						if (match) return match[1];
					}
					const scripts = document.querySelectorAll("script:not([src])");
					for (const script of scripts) {
						const match = script.textContent.match(/token["']?\s*[:=]\s*["']?(\d+)["']?/i);
						if (match && match[1]) return match[1];
					}
					return null;
				};
				const existing = checkToken();
				if (existing) return resolve(existing);
				const observer = new MutationObserver(() => {
					const token = checkToken();
					if (token) {
						observer.disconnect();
						resolve(token);
					}
				});
				observer.observe(document.documentElement, {
					childList: true,
					subtree: true
				});
				setTimeout(() => {
					observer.disconnect();
					resolve(checkToken());
				}, 1e4);
			});
		},
		world: "MAIN"
	});
	const token = tokenResult?.result;
	if (!token) {
		console.error("[COSE] 无法从页面获取 token");
		return buildWechatSyncResult({
			success: false,
			message: "无法获取微信公众号 token，请确保已登录",
			tabId: tab.id
		}, { url: tab?.url || "" });
	}
	const editorUrl = `https://mp.weixin.qq.com/cgi-bin/appmsg?t=media/appmsg_edit_v2&action=edit&isNew=1&type=10&token=${token}&lang=zh_CN`;
	console.log("[COSE] 已获取微信会话 token，跳转到编辑器");
	if (requireNewDraft && !await verifyTabStillWechat()) return buildWechatSyncResult({
		success: false,
		abortedByGuard: true,
		message: "微信编辑标签在跳转前已离开新建草稿范围，已中止跳转",
		tabId: tab.id
	}, {
		token,
		url: ""
	});
	await chrome.tabs.update(tab.id, { url: editorUrl });
	await waitForTab(tab.id);
	if (signal?.aborted) {
		const err = /* @__PURE__ */ new Error("任务已取消。");
		err.code = "ABORTED";
		throw err;
	}
	if (!await verifyTabStillNewDraft()) return buildWechatSyncResult({
		success: false,
		abortedByGuard: true,
		message: "微信编辑器标签已离开新建草稿页或指向已有草稿，已中止注入",
		tabId: tab.id
	}, {
		token,
		url: ""
	});
	const rawHtml = content.wechatHtml || content.body;
	const heading = stripLeadingHeading(rawHtml, content.title);
	if (heading.removed) console.log(`[COSE][微信] 已去除开头标题(${heading.kind}): ${(heading.text || "").slice(0, 80)}`);
	else console.warn(`[COSE][微信] 未找到可去除的开头标题(${heading.reason}) 来源=${content.wechatHtml ? "wechatHtml(剪贴板)" : "body(无样式降级)"} 标题=${content.title} 开头300字符:`, String(rawHtml || "").slice(0, 300));
	const htmlContent = stripLongBlockquotes(heading.html);
	console.log("[COSE] 微信 HTML 内容长度:", htmlContent?.length || 0);
	console.log("[COSE] 正在等待编辑器...");
	const [editorResult] = await chrome.scripting.executeScript({
		target: { tabId: tab.id },
		args: [requireNewDraft],
		func: (mustBeNewDraft) => {
			const pageAllowed = () => {
				if (location.origin !== "https://mp.weixin.qq.com") return false;
				if (!mustBeNewDraft) return true;
				if (String(location.pathname || "") !== "/cgi-bin/appmsg") return false;
				let params;
				try {
					params = new URLSearchParams(location.search || "");
				} catch {
					return false;
				}
				let hasEditAction = false;
				for (const [k, v] of params.entries()) {
					const key = k.toLowerCase();
					const val = String(v || "").trim();
					if (key === "appmsgid" && val) return false;
					if (key === "type" && val === "77") return false;
					if (key === "action") {
						if (val !== "edit") return false;
						hasEditAction = true;
					}
				}
				return hasEditAction;
			};
			if (!pageAllowed()) return false;
			return new Promise((resolve) => {
				if (document.querySelector(".ProseMirror")) return resolve(pageAllowed());
				const observer = new MutationObserver(() => {
					if (!pageAllowed()) {
						observer.disconnect();
						return resolve(false);
					}
					if (document.querySelector(".ProseMirror")) {
						observer.disconnect();
						resolve(pageAllowed());
					}
				});
				observer.observe(document.documentElement, {
					childList: true,
					subtree: true
				});
				setTimeout(() => {
					observer.disconnect();
					resolve(pageAllowed() && !!document.querySelector(".ProseMirror"));
				}, 15e3);
			});
		},
		world: "MAIN"
	});
	if (!editorResult?.result) {
		console.error("[COSE] 编辑器等待超时");
		return buildWechatSyncResult({
			success: false,
			message: "编辑器加载超时",
			tabId: tab.id
		}, {
			token,
			url: tab?.url || editorUrl
		});
	}
	console.log("[COSE] 编辑器已就绪，开始注入内容...");
	await injectUtils(chrome, tab.id);
	if (!await verifyTabStillNewDraft()) return buildWechatSyncResult({
		success: false,
		abortedByGuard: true,
		message: "微信编辑器标签已离开新建草稿页或指向已有草稿，拒绝填充",
		tabId: tab.id
	}, {
		token,
		url: ""
	});
	let result;
	try {
		result = await chrome.scripting.executeScript({
			target: { tabId: tab.id },
			func: fillWechatContent,
			args: [
				content.title,
				htmlContent,
				requireNewDraft
			],
			world: "MAIN"
		});
	} catch (e) {
		console.error("[COSE] executeScript 执行失败:", e);
		return buildWechatSyncResult({
			success: false,
			message: "脚本执行失败: " + e.message,
			tabId: tab.id
		}, {
			token,
			url: tab?.url || editorUrl
		});
	}
	const fillResult = result?.[0]?.result;
	console.log("[COSE] 微信填充结果:", JSON.stringify(fillResult, null, 2));
	if (!fillResult?.success) {
		console.error("[COSE] 微信内容填充失败:", fillResult?.error);
		return buildWechatSyncResult({
			success: false,
			abortedByGuard: fillResult?.abortedByGuard === true,
			message: fillResult?.error || "内容填充失败",
			tabId: tab.id
		}, {
			token,
			url: fillResult?.abortedByGuard === true ? "" : tab?.url || editorUrl
		});
	}
	console.log("[COSE] 微信内容填充成功，字数:", fillResult.wordCount);
	await new Promise((resolve) => setTimeout(resolve, 800));
	const steps = {};
	const runStep = async (name, func, args = []) => {
		if (requireNewDraft && !await verifyTabStillNewDraft()) {
			steps[name] = {
				status: "failed",
				abortedByGuard: true,
				detail: "标签已离开新建草稿页或指向已有草稿，已跳过步骤"
			};
			return steps[name];
		}
		const timeoutMs = WECHAT_STEP_TIMEOUTS[name] || WECHAT_STEP_TIMEOUTS.default;
		try {
			const [res] = await withTimeout(chrome.scripting.executeScript({
				target: { tabId: tab.id },
				func,
				args,
				world: "MAIN"
			}), timeoutMs, () => [{ result: {
				status: "failed",
				detail: `步骤超过 ${timeoutMs / 1e3}s 未返回，已跳过`
			} }]);
			steps[name] = res?.result || {
				status: "failed",
				detail: "无返回结果"
			};
		} catch (e) {
			console.warn(`[COSE] 微信步骤 ${name} 执行失败:`, e);
			steps[name] = {
				status: "failed",
				detail: e.message
			};
		}
		console.log(`[COSE] 微信步骤 ${name}:`, JSON.stringify(steps[name]));
	};
	await runStep("helpers", injectWechatHelpers);
	await runStep("author", setWechatAuthor, [typeof content.author === "string" ? content.author.trim() : ""]);
	await runStep("cover", selectWechatCover);
	await runStep("original", declareWechatOriginal);
	await runStep("aiSource", selectWechatAiSource);
	const summaryInfo = buildWechatSummaryInfo(content.desc, htmlContent, { title: content.title });
	const summary = summaryInfo.text;
	console.log(`[COSE][微信摘要] 来源=${summaryInfo.source || "无"}${summaryInfo.reason ? `(${summaryInfo.reason})` : ""} 长度=${Array.from(summary).length} 前40字=${Array.from(summary).slice(0, 40).join("")}`);
	let trustedSummary = null;
	if (!summary) {
		console.warn("[COSE][微信摘要] 无可用摘要（desc 与正文均无有效文本），跳过摘要步骤");
		steps.summary = {
			status: "skipped",
			detail: `无可用摘要内容（${summaryInfo.reason || "desc 与正文均为空"}）`
		};
	} else if (requireNewDraft && !await verifyTabStillNewDraft()) steps.summary = {
		status: "failed",
		abortedByGuard: true,
		detail: "标签已离开新建草稿页或指向已有草稿，已跳过摘要写入"
	};
	else {
		try {
			trustedSummary = await typeIntoTextareaViaDebugger(chrome, tab.id, WECHAT_SUMMARY_SELECTORS, summary, {
				maxLength: WECHAT_SUMMARY_MAX_LENGTH,
				cdp,
				skipActivate,
				requireNewDraft
			});
		} catch (err) {
			console.error("[COSE][微信摘要] debugger 路径抛出异常:", err);
			trustedSummary = {
				ok: false,
				reason: `异常: ${err?.message || err}`,
				logs: []
			};
		}
		const diagText = trustedSummary.diag ? ` 摘要区域: ${trustedSummary.diag}` : "";
		if (trustedSummary.ok) {
			const counter = trustedSummary.counter;
			const metaText = trustedSummary.meta ? `${trustedSummary.meta.hit} <${trustedSummary.meta.tag}>(${trustedSummary.meta.kind})` : "";
			steps.summary = {
				status: trustedSummary.uncertain ? "uncertain" : trustedSummary.skipped ? "skipped" : "ok",
				detail: `摘要 ${Array.from(trustedSummary.value || "").length} 字（方式: debugger ${trustedSummary.method || ""} ${metaText}，计数=${counter ? `${counter.used}/${counter.total}` : "无"}）${trustedSummary.uncertain ? `；${trustedSummary.reason}${diagText}` : ""}`,
				text: summary,
				source: summaryInfo.source,
				method: `debugger:${trustedSummary.method || "unknown"}`,
				length: Array.from(summary).length
			};
			console.log("[COSE] 微信步骤 summary:", JSON.stringify(steps.summary));
		} else if (trustedSummary.abortedByGuard === true) steps.summary = {
			status: "failed",
			abortedByGuard: true,
			detail: trustedSummary.reason || "当前页面已离开新建草稿页或绑定已有 appmsgid，已中止摘要写入"
		};
		else {
			console.warn("[COSE][微信摘要] debugger 可信输入失败，降级到页面 DOM 方案:", trustedSummary.reason);
			await runStep("summary", setWechatSummary, [
				summary,
				WECHAT_SUMMARY_MAX_LENGTH,
				requireNewDraft
			]);
			if (steps.summary) {
				steps.summary.detail = `${steps.summary.detail || ""}（debugger 失败: ${trustedSummary.reason}；DOM 赋值不会更新页面字数统计）${diagText}`.slice(0, 2600);
				Object.assign(steps.summary, {
					text: summary,
					source: summaryInfo.source,
					method: "dom",
					length: Array.from(summary).length
				});
			}
		}
		if (steps.summary && steps.summary.status !== "failed") {
			if (requireNewDraft && !await verifyTabStillNewDraft()) {
				steps.summary.status = "failed";
				steps.summary.abortedByGuard = true;
			} else {
				steps.summary.preSave = await ensureWechatSummaryBeforeSave(chrome, tab.id, summary, {
					cdp,
					skipActivate,
					requireNewDraft
				});
				if (steps.summary.preSave.status === "failed") steps.summary.status = "failed";
				else if (steps.summary.preSave.status === "refilled") steps.summary.method = `${steps.summary.method}+refill:${steps.summary.preSave.method}`;
			}
		}
		console.log("[COSE][微信摘要] 汇总:", JSON.stringify(steps.summary).slice(0, 1500));
	}
	if (signal?.aborted) {
		const err = /* @__PURE__ */ new Error("任务已取消。");
		err.code = "ABORTED";
		throw err;
	}
	if (Object.values(steps).some((step) => step?.abortedByGuard === true || step?.preSave?.abortedByGuard === true)) return buildWechatSyncResult({
		success: false,
		abortedByGuard: true,
		message: "写入过程中检测到页面离开新建草稿页或绑定已有 appmsgid，已中止保存草稿",
		tabId: tab.id,
		steps
	}, {
		token,
		url: ""
	});
	await runStep("saveDraft", saveWechatDraftWithVerify, [saveAttempts, requireNewDraft]);
	let resolvedUrl = tab?.url || "";
	const stepHasAppMsgId = /^\d+$/.test(String(steps.saveDraft?.appmsgid || ""));
	if (steps.saveDraft?.abortedByGuard !== true && (steps.saveDraft.status !== "ok" || !stepHasAppMsgId)) try {
		const current = await chrome.tabs.get(tab.id);
		if (current?.url) resolvedUrl = current.url;
		if (steps.saveDraft.status !== "ok") {
			const appmsgid = current?.url?.match(/[?&]appmsgid=(\d+)/)?.[1];
			if (appmsgid) steps.saveDraft = {
				status: "ok",
				by: "tabUrl",
				appmsgid
			};
		}
	} catch (e) {
		console.warn("[COSE] 读取微信 tab 地址失败:", e);
	}
	const STEP_LABELS = {
		author: "作者",
		cover: "封面",
		original: "原创声明",
		aiSource: "创作来源未选择",
		summary: "摘要"
	};
	const saved = steps.saveDraft.status === "ok";
	const failedSteps = Object.entries(steps).filter(([name, step]) => name !== "helpers" && name !== "saveDraft" && step.status === "failed").map(([name]) => STEP_LABELS[name] || name);
	if (steps.summary?.status === "uncertain") failedSteps.push("摘要字数统计未确认");
	return buildWechatSyncResult({
		success: saved,
		message: saved ? failedSteps.length ? `已保存为草稿，但这些设置未完成：${failedSteps.join("、")}` : "已同步并保存为草稿" : "内容已填充，但未能确认草稿保存成功，请到微信后台检查",
		tabId: tab.id,
		steps
	}, {
		token,
		url: resolvedUrl,
		fillOk: true
	});
}
//#endregion
//#region ../../packages/detection/src/platforms/wechat.js
/**
* WeChat Official Account platform detection logic
* Strategy:
* 1. Check chrome.storage.local cache (1 hour TTL)
* 2. Inject script into open mp.weixin.qq.com tab to read wx.data
* 3. Fallback: fetch mp.weixin.qq.com HTML and parse nick_name/head_img
*/
async function detectWechatUser() {
	try {
		const cachedUser = (await chrome.storage.local.get("wechat_user")).wechat_user;
		if (cachedUser && cachedUser.loggedIn) {
			if (Date.now() - (cachedUser.cachedAt || 0) < 36e5) {
				console.log(`[COSE] wechat 从缓存读取:`, cachedUser.username);
				return {
					loggedIn: true,
					username: cachedUser.username || "",
					avatar: cachedUser.avatar || ""
				};
			} else await chrome.storage.local.remove("wechat_user");
		}
		const tabs = await chrome.tabs.query({ url: "https://mp.weixin.qq.com/*" });
		if (tabs.length > 0) try {
			const result = (await chrome.scripting.executeScript({
				target: { tabId: tabs[0].id },
				func: () => {
					const wxData = window.wx?.data;
					if (wxData && wxData.nick_name) return {
						loggedIn: true,
						username: wxData.nick_name || wxData.user_name || "",
						avatar: wxData.head_img || "",
						token: wxData.t || ""
					};
					return null;
				}
			}))?.[0]?.result;
			if (result && result.loggedIn) {
				const userInfo = {
					...result,
					cachedAt: Date.now()
				};
				await chrome.storage.local.set({ wechat_user: userInfo });
				return {
					loggedIn: true,
					username: userInfo.username || "",
					avatar: userInfo.avatar || ""
				};
			}
		} catch (e) {
			console.log(`[COSE] wechat 页面脚本执行失败:`, e.message);
		}
		try {
			const html = await (await fetch("https://mp.weixin.qq.com/", {
				method: "GET",
				credentials: "include",
				headers: { Accept: "text/html" }
			})).text();
			if (html.includes("请使用微信扫描") || html.includes("扫码登录")) return { loggedIn: false };
			const nickMatch = html.match(/nick_name\s*[:=]\s*["']([^"']+)["']/);
			const avatarMatch = html.match(/head_img\s*[:=]\s*["']([^"']+)["']/);
			if (nickMatch) {
				const username = nickMatch[1];
				const avatar = avatarMatch ? avatarMatch[1] : "";
				await chrome.storage.local.set({ wechat_user: {
					loggedIn: true,
					username,
					avatar,
					cachedAt: Date.now()
				} });
				return {
					loggedIn: true,
					username,
					avatar
				};
			}
		} catch (e) {
			console.log(`[COSE] wechat fetch 失败:`, e.message);
		}
		return { loggedIn: false };
	} catch (e) {
		console.log(`[COSE] wechat 检测失败:`, e.message);
		return { loggedIn: false };
	}
}
var WECHAT_ACCOUNT_CACHE_KEY = "wechat_account";
var WECHAT_MP_ORIGIN = "https://mp.weixin.qq.com/";
function readWechatWxData() {
	const wxData = window.wx?.data;
	if (!wxData) return null;
	return {
		nick_name: wxData.nick_name || "",
		user_name: wxData.user_name || "",
		uin: wxData.uin ?? "",
		head_img: wxData.head_img || "",
		t: wxData.t ?? ""
	};
}
function wechatAccountLoggedOut(source, extra = {}) {
	return {
		loggedIn: false,
		accountId: null,
		username: "",
		avatar: "",
		token: null,
		source,
		...extra
	};
}
function wechatAccountFromIdentity(identity, source) {
	if (!identity) return null;
	const userName = identity.user_name || "";
	const nickName = identity.nick_name || "";
	const uin = identity.uin == null || identity.uin === "" ? "" : String(identity.uin);
	const accountId = userName || uin || nickName;
	if (!accountId) return null;
	const rawToken = identity.token ?? identity.t;
	return {
		loggedIn: true,
		accountId,
		username: nickName || userName || "",
		avatar: identity.head_img || identity.avatar || "",
		token: rawToken == null || rawToken === "" ? null : String(rawToken),
		source
	};
}
var WECHAT_LOGIN_PATH_RE = /\/cgi-bin\/login(?:page)?(?:\/|$)|bizlogin|scanlogin|\/login(?:\/|$)/i;
function isWechatLoginTabUrl(url) {
	try {
		const parsed = new URL(String(url || ""));
		if (parsed.origin !== "https://mp.weixin.qq.com") return true;
		const pathname = parsed.pathname.replace(/\/+$/, "") || "/";
		return WECHAT_LOGIN_PATH_RE.test(pathname);
	} catch {
		return true;
	}
}
function decodeHtmlRefs(text) {
	return String(text || "").replace(/&#(\d+);/g, (_m, dec) => {
		const cp = Number(dec);
		return Number.isInteger(cp) && cp >= 0 && cp <= 1114111 ? String.fromCodePoint(cp) : "";
	}).replace(/&#x([0-9a-f]+);/gi, (_m, hex) => {
		const cp = parseInt(hex, 16);
		return Number.isInteger(cp) && cp >= 0 && cp <= 1114111 ? String.fromCodePoint(cp) : "";
	}).replace(/&nbsp;/gi, " ").replace(/&amp;/gi, "&").replace(/&lt;/gi, "<").replace(/&gt;/gi, ">").replace(/&quot;/gi, "\"").replace(/&#39;|&apos;/gi, "'").replace(/&copy;/gi, "©").replace(/&reg;/gi, "®").replace(/&trade;/gi, "™").replace(/&mdash;/gi, "—").replace(/&ndash;/gi, "–").replace(/&hellip;/gi, "…");
}
function stripNestedElement(html, tagName) {
	let out = String(html || "");
	const innerRe = new RegExp(`<${tagName}(?=[\\s/>])[^>]*>(?:(?!<${tagName}(?=[\\s/>]))[\\s\\S])*?<\\/${tagName}\\s*>`, "gi");
	for (let i = 0; i < 16; i += 1) {
		const next = out.replace(innerRe, "");
		if (next === out) break;
		out = next;
	}
	return out;
}
function parseWechatAccountHtml(html) {
	const text = String(html || "");
	const pick = (pattern) => {
		const matched = text.match(pattern);
		return matched ? matched[1] : "";
	};
	const parsedNick = decodeHtmlRefs(pick(/nick_name\s*[:=]\s*['"]([^'"]+)['"]/)).trim();
	const parsedUser = decodeHtmlRefs(pick(/user_name\s*[:=]\s*['"]([^'"]+)['"]/)).trim();
	let activeHtml = text.replace(/<!--[\s\S]*?-->/g, "");
	activeHtml = stripNestedElement(activeHtml, "template");
	activeHtml = stripNestedElement(activeHtml, "noscript");
	const titleMatch = activeHtml.match(/<title(?=[\s/>])[^>]*>([\s\S]*?)<\/title\s*>/i);
	const titleText = decodeHtmlRefs(titleMatch ? titleMatch[1].replace(/<[^>]+>/g, "") : "");
	const hasCaptchaTitle = /人机验证|安全验证|滑动验证|图形验证码/i.test(titleText);
	const hasCaptchaWidget = /tcaptcha|wx_verify|captcha_frame|tcaptcha_transform/i.test(activeHtml);
	if (hasCaptchaTitle || hasCaptchaWidget) return wechatAccountLoggedOut("fetch", { reason: "captcha_required" });
	const rawVisibleBody = decodeHtmlRefs(activeHtml.replace(/<script(?=[\s/>])[\s\S]*?<\/script\s*>/gi, "\n").replace(/<style(?=[\s/>])[\s\S]*?<\/style\s*>/gi, "\n").replace(/<title(?=[\s/>])[\s\S]*?<\/title\s*>/gi, "\n").replace(/\b(?:nick_name|user_name)\s*[:=]\s*['"][^'"]*['"]/g, "\n").replace(/<\/?(?:div|p|section|article|header|footer|main|aside|nav|form|fieldset|legend|table|thead|tbody|tfoot|tr|td|th|ul|ol|li|dl|dt|dd|figure|figcaption|blockquote|pre|h[1-6]|br|hr)(?=[\s/>])[^>]*>/gi, "\n").replace(/<[^>]+>/g, ""));
	const exactChallengeRe = /^(?:人机验证|安全验证|滑动验证|图形验证码)$/;
	const skipNickLine = parsedNick && !exactChallengeRe.test(parsedNick);
	const skipUserLine = parsedUser && !exactChallengeRe.test(parsedUser);
	if (rawVisibleBody.split(/\r?\n/).map((line) => line.trim()).filter((line) => {
		if (!line) return false;
		if (skipNickLine && line === parsedNick) return false;
		if (skipUserLine && line === parsedUser) return false;
		return true;
	}).some((line) => /人机验证|安全验证|滑动验证|图形验证码/.test(line))) return wechatAccountLoggedOut("fetch", { reason: "captcha_required" });
	if (activeHtml.includes("请使用微信扫描") || activeHtml.includes("扫码登录")) return wechatAccountLoggedOut("fetch", { reason: "login_required" });
	const token = pick(/token\s*[:=]\s*['"](\d+)['"]/) || pick(/cgi-bin\/home\?[^'"]*token=(\d+)/) || "";
	return wechatAccountFromIdentity({
		user_name: parsedUser,
		uin: pick(/uin\s*[:=]\s*['"]?(\d+)['"]?/),
		nick_name: parsedNick,
		head_img: pick(/head_img\s*[:=]\s*['"]([^'"]+)['"]/),
		token
	}, "fetch");
}
async function executeWechatTabScript(chromeApi, tabId, func) {
	const base = {
		target: { tabId },
		func
	};
	try {
		return await chromeApi.scripting.executeScript({
			...base,
			world: "MAIN"
		});
	} catch (err) {
		try {
			return await chromeApi.scripting.executeScript(base);
		} catch {
			throw err;
		}
	}
}
function wechatAccountFromCache(cached) {
	if (!cached?.loggedIn) return null;
	const accountId = cached.accountId || cached.user_name || (cached.uin == null || cached.uin === "" ? "" : String(cached.uin)) || cached.nick_name || cached.username || "";
	if (!accountId) return null;
	const rawToken = cached.token ?? cached.t;
	return {
		loggedIn: true,
		accountId: String(accountId),
		username: cached.username || cached.nick_name || cached.user_name || "",
		avatar: cached.avatar || cached.head_img || "",
		token: rawToken == null || rawToken === "" ? null : String(rawToken),
		source: "cache"
	};
}
async function readWechatAccountCache(chromeApi, cacheTtlMs) {
	if (!chromeApi?.storage?.local?.get) return null;
	const stored = await chromeApi.storage.local.get(WECHAT_ACCOUNT_CACHE_KEY);
	const cached = stored?.[WECHAT_ACCOUNT_CACHE_KEY] ?? (stored?.loggedIn ? stored : null);
	if (!cached?.loggedIn) return null;
	if (Date.now() - (cached.cachedAt || 0) >= cacheTtlMs) {
		await chromeApi.storage.local.remove?.(WECHAT_ACCOUNT_CACHE_KEY);
		return null;
	}
	return wechatAccountFromCache(cached);
}
async function writeWechatAccountCache(chromeApi, account) {
	if (!account?.loggedIn || !chromeApi?.storage?.local?.set) return;
	try {
		await chromeApi.storage.local.set({ [WECHAT_ACCOUNT_CACHE_KEY]: {
			...account,
			cachedAt: Date.now()
		} });
	} catch (err) {
		console.log(`[COSE] wechat 账号缓存写入失败:`, err?.message || err);
	}
}
/**
* 探测当前微信公众号登录账号。默认跳过 1 小时缓存，直接看已打开的 mp 标签，再退回首页 HTML。
* @param {{ chrome?: object, fetchImpl?: Function, bypassCache?: boolean, cacheTtlMs?: number }} [options]
*/
async function detectWechatAccount(options = {}) {
	const { chrome: chromeApi = globalThis.chrome, fetchImpl = globalThis.fetch, bypassCache = true, preferLiveFetch = false, cacheTtlMs = 36e5 } = options;
	const probeLiveFetch = async () => {
		if (typeof fetchImpl !== "function") return null;
		try {
			const response = await fetchImpl(WECHAT_MP_ORIGIN, {
				method: "GET",
				credentials: "include",
				headers: { Accept: "text/html" }
			});
			if (!response || response.ok === false) return wechatAccountLoggedOut("fetch", { reason: "live_fetch_failed" });
			if (response.url) try {
				const finalUrl = new URL(String(response.url));
				if (finalUrl.origin !== "https://mp.weixin.qq.com" || /\/cgi-bin\/login(?:page)?(?:\/|$)|bizlogin|scanlogin|\/login(?:\/|$)/i.test(finalUrl.pathname)) return wechatAccountLoggedOut("fetch", { reason: "login_required" });
			} catch {
				return wechatAccountLoggedOut("fetch", { reason: "live_fetch_failed" });
			}
			const parsed = parseWechatAccountHtml(await response.text());
			if (parsed?.loggedIn) {
				await writeWechatAccountCache(chromeApi, parsed);
				return parsed;
			}
			if (parsed?.reason) return parsed;
			return wechatAccountLoggedOut("fetch");
		} catch (err) {
			console.log(`[COSE] wechat fetch 失败:`, err?.message || err);
			return null;
		}
	};
	try {
		if (bypassCache !== true) try {
			const cached = await readWechatAccountCache(chromeApi, cacheTtlMs);
			if (cached) {
				console.log(`[COSE] wechat 账号从缓存读取:`, cached.username || cached.accountId);
				return cached;
			}
		} catch (err) {
			console.log(`[COSE] wechat 账号缓存读取失败:`, err?.message || err);
		}
		if (preferLiveFetch === true) {
			if (typeof fetchImpl !== "function") return wechatAccountLoggedOut("fetch", { reason: "live_fetch_unavailable" });
			return await probeLiveFetch() || wechatAccountLoggedOut("fetch", { reason: "live_fetch_failed" });
		}
		if (chromeApi?.tabs?.query && chromeApi?.scripting?.executeScript) try {
			const candidateTabs = (await chromeApi.tabs.query({ url: "https://mp.weixin.qq.com/*" }) || []).filter((t) => !isWechatLoginTabUrl(t?.url));
			if (candidateTabs.length > 0) try {
				const account = wechatAccountFromIdentity((await executeWechatTabScript(chromeApi, candidateTabs[0].id, readWechatWxData))?.[0]?.result, "tab");
				if (account) {
					await writeWechatAccountCache(chromeApi, account);
					return account;
				}
			} catch (err) {
				console.log(`[COSE] wechat 页面脚本执行失败:`, err?.message || err);
			}
		} catch (err) {
			console.log(`[COSE] wechat 标签查询失败:`, err?.message || err);
		}
		return await probeLiveFetch() || wechatAccountLoggedOut("fetch");
	} catch (err) {
		console.log(`[COSE] wechat 账号检测失败:`, err?.message || err);
		return wechatAccountLoggedOut("fetch");
	}
}
//#endregion
//#region ../../packages/core/src/lib-wechat.js
/**
* COSE 微信平台无副作用库入口。
* 纯 Node（无 chrome 全局）可直接 import。
* 不导入 background，不注册 chrome.runtime 监听，不触碰 offscreen 文档与网络规则。
*/
var COSE_WECHAT_LIB_API_VERSION = 1;
//#endregion
export { COSE_WECHAT_LIB_API_VERSION, WECHAT_STEP_TIMEOUTS, WechatPlatform, buildWechatSummary, buildWechatSummaryInfo, countVisibleTextLength, detectWechatAccount, detectWechatUser, ensureWechatSummaryBeforeSave, fillWechatContent, pickWechatBodyProseMirrorCandidate, stripLeadingH1, stripLeadingHeading, stripLongBlockquotes, syncWechatContent, typeIntoTextareaViaDebugger };
