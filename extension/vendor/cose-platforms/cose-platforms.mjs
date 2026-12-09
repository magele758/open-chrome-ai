/**
* @license Apache-2.0
* cose-platforms — fixed-version ESM build of the COSE multi-platform library.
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
//#region ../../packages/core/src/platforms/publish-kit.js
function runPublishFlow(site, opts = {}) {
	const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
	const steps = [];
	const tag = `[COSE][${site}][发布]`;
	const log = (step, status, detail) => {
		steps.push({
			step,
			status,
			detail: detail === void 0 ? "" : String(detail)
		});
		console.log(`${tag} ${step}: ${status}`, detail === void 0 ? "" : detail);
	};
	const norm = (s) => (s || "").replace(/\s+/g, "").trim();
	const textOf = (el) => norm(el && el.textContent);
	const clsOf = (el) => String(el && (el.className?.baseVal ?? el.className) || "");
	const isVisible = (el) => {
		if (!el || !el.isConnected) return false;
		const r = el.getBoundingClientRect();
		if (r.width < 2 || r.height < 2) return false;
		const st = getComputedStyle(el);
		return st.visibility !== "hidden" && st.display !== "none" && st.opacity !== "0";
	};
	const isDisabled = (el) => {
		const t = el.closest("button,[role=button],[aria-disabled]") || el;
		return !!t.disabled || t.getAttribute("aria-disabled") === "true" || /(^|[\s-_])disabled($|[\s-_])/i.test(clsOf(t));
	};
	const fire = (el, type, Ctor = MouseEvent) => el.dispatchEvent(new Ctor(type, {
		bubbles: true,
		cancelable: true,
		view: window,
		button: 0,
		composed: true
	}));
	const clickEl = (el) => {
		const link = el.closest("a[target=_blank]");
		if (link) link.removeAttribute("target");
		try {
			el.scrollIntoView({
				block: "center",
				inline: "center"
			});
		} catch (_) {}
		if (typeof PointerEvent !== "undefined") fire(el, "pointerdown", PointerEvent);
		fire(el, "mousedown");
		if (typeof PointerEvent !== "undefined") fire(el, "pointerup", PointerEvent);
		fire(el, "mouseup");
		fire(el, "click");
	};
	const setNativeValue = (el, value) => {
		const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
		const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
		if (setter) setter.call(el, value);
		else el.value = value;
		el.dispatchEvent(new Event("input", { bubbles: true }));
		el.dispatchEvent(new Event("change", { bubbles: true }));
	};
	const pressEnter = (el) => {
		for (const type of [
			"keydown",
			"keypress",
			"keyup"
		]) el.dispatchEvent(new KeyboardEvent(type, {
			key: "Enter",
			code: "Enter",
			keyCode: 13,
			which: 13,
			bubbles: true,
			cancelable: true
		}));
	};
	const waitUntil = async (fn, timeout = 8e3, interval = 300) => {
		const start = Date.now();
		for (;;) {
			let v = null;
			try {
				v = fn();
			} catch (_) {
				v = null;
			}
			if (v) return v;
			if (Date.now() - start >= timeout) return null;
			await sleep(interval);
		}
	};
	const BTN_SELECTOR = "button,[role=button],a,[class*=btn],[class*=Btn],[class*=button],[class*=Button]";
	const GENERIC_SELECTOR = "div,span,li,label,a,p";
	const findClickable = (patterns, { root = document, pickLast = false } = {}) => {
		const list = Array.isArray(patterns) ? patterns : [patterns];
		for (const re of list) for (const selector of [BTN_SELECTOR, GENERIC_SELECTOR]) {
			const hits = [];
			for (const el of root.querySelectorAll(selector)) {
				if (!isVisible(el)) continue;
				if (selector === GENERIC_SELECTOR && el.children.length > 1) continue;
				if (!re.test(textOf(el))) continue;
				const target = el.closest("button,[role=button],a") || el;
				if (isDisabled(target) || !isVisible(target)) continue;
				if (!hits.includes(target)) hits.push(target);
			}
			if (hits.length) return pickLast ? hits[hits.length - 1] : hits[0];
		}
		return null;
	};
	const DIALOG_SELECTOR = "[role=dialog],[class*=modal],[class*=Modal],[class*=dialog],[class*=Dialog],[class*=drawer],[class*=Drawer],[class*=popup],[class*=Popup],[class*=PublishPanel],[class*=publish-panel]";
	const topLayer = () => {
		const layers = Array.from(document.querySelectorAll(DIALOG_SELECTOR)).filter((el) => {
			if (!isVisible(el)) return false;
			const r = el.getBoundingClientRect();
			return r.width > 200 && r.height > 120;
		});
		return layers.length ? layers[layers.length - 1] : null;
	};
	const readToasts = () => {
		const nodes = document.querySelectorAll("[role=alert],[class*=toast],[class*=Toast],[class*=notification],[class*=Notification],[class*=message],[class*=Message],[class*=tips],[class*=Tips]");
		const texts = [];
		for (const n of nodes) {
			if (!isVisible(n)) continue;
			const t = (n.textContent || "").trim();
			if (t && t.length < 120) texts.push(t);
		}
		return texts.join(" | ");
	};
	const pickFirstOption = (excludeRoot = null) => {
		for (const el of document.querySelectorAll("[role=option],[role=menuitem],[role=treeitem],.el-select-dropdown__item,.el-cascader-node,.ant-select-item-option,li[class*=option],li[class*=item],li[class*=Item],div[class*=option],div[class*=Option],[class*=dropdown] li,[class*=popper] li,[class*=popover] li,[class*=Popover] button,[class*=Menu] [class*=Item],[class*=category] [class*=item],[class*=category-item]")) {
			if (excludeRoot && excludeRoot.contains(el) && !el.closest(DIALOG_SELECTOR)) continue;
			if (!isVisible(el) || isDisabled(el)) continue;
			const t = (el.textContent || "").trim();
			if (!t || t.length > 24) continue;
			clickEl(el);
			return t;
		}
		return null;
	};
	const AGREE_RE = /同意|声明|原创|协议|须知|规范|已阅读|已知晓|我已|确认/;
	const checkAgreements = (root = document) => {
		let n = 0;
		for (const input of root.querySelectorAll("input[type=checkbox],input[type=radio]")) {
			const wrap = input.closest("label,[class*=checkbox],[class*=Checkbox],[class*=radio],[class*=Radio]");
			const label = textOf(wrap || input.parentElement);
			if (input.checked || isDisabled(input)) continue;
			if (input.type === "radio" && !/^(原创|我声明此文章为原创)/.test(label)) continue;
			if (input.type === "checkbox" && !AGREE_RE.test(label)) continue;
			const target = isVisible(input) ? input : wrap;
			if (!target || !isVisible(target)) continue;
			clickEl(target);
			n++;
		}
		for (const el of root.querySelectorAll("[class*=checkbox],[class*=Checkbox],[role=checkbox],[class*=radio],[class*=Radio]")) {
			if (!isVisible(el) || el.querySelector("input")) continue;
			const label = textOf(el.parentElement || el);
			const cls = clsOf(el);
			if (/checked|active|selected/i.test(cls) && !/unchecked/i.test(cls)) continue;
			if (el.getAttribute("aria-checked") === "true") continue;
			if (!/^(我声明此文章为原创|原创)|同意|协议|须知|已阅读/.test(label)) continue;
			clickEl(el);
			n++;
		}
		return n;
	};
	const result = {
		published: false,
		steps,
		error: "",
		finalUrl: location.href
	};
	const finish = (published, error = "") => {
		result.published = published;
		result.error = error;
		result.finalUrl = location.href;
		log("结果", published ? "成功" : "失败", error || location.href);
		return result;
	};
	async function bilibiliFlow() {
		const DONE_RE = /提交成功|发布成功|投稿成功|文章已提交|提交审核成功|已提交审核/;
		const isEditorUrl = () => /read-editor/.test(location.href);
		const isDone = () => !isEditorUrl() || DONE_RE.test(document.body.innerText || "");
		const MAIN_BTN = [/^(提交文章|发布文章|发布专栏|发表专栏|立即发布|发布|提交|下一步)$/, /(提交文章|发布文章|发布专栏)/];
		const CONFIRM_BTN = [/^(提交文章|确认发布|确定发布|确认提交|确认并发布|立即发布|发布文章|发布|提交|确定|确认|完成|下一步)$/];
		const COVER_RE = [
			/^(使用)?默认封面$/,
			/^(智能|自动生成)封面$/,
			/^(使用)?正文(首)?图(片)?$/,
			/从正文(中)?选择/
		];
		const CATEGORY_PLACEHOLDER_RE = [/^(请)?选择(文章|专栏)?(分类|分区)$/, /^(文章|专栏)?(分类|分区)请选择$/];
		const fillSettings = async (root = document) => {
			try {
				const n = checkAgreements(root);
				if (n) log("勾选声明/同意", "已处理", n);
			} catch (e) {
				log("勾选声明/同意", "异常", e.message);
			}
			try {
				for (let depth = 0; depth < 3; depth++) {
					const holder = findClickable(CATEGORY_PLACEHOLDER_RE, { root }) || Array.from(root.querySelectorAll("input[placeholder]")).find((i) => isVisible(i) && /选择.*(分类|分区)/.test(i.placeholder) && !i.value);
					if (!holder) break;
					if (depth === 0) {
						clickEl(holder);
						await sleep(500);
					}
					const picked = await waitUntil(() => pickFirstOption(), 2500, 250);
					log("选择分类", picked ? "已选" : "未找到选项", picked || `第${depth + 1}级`);
					if (!picked) break;
					await sleep(400);
				}
			} catch (e) {
				log("选择分类", "异常", e.message);
			}
			try {
				const cover = findClickable(COVER_RE, { root });
				if (cover && !cover.dataset.coseClicked) {
					cover.dataset.coseClicked = "1";
					clickEl(cover);
					log("选择封面", "已点击默认入口", textOf(cover));
					await sleep(500);
				}
			} catch (e) {
				log("选择封面", "异常", e.message);
			}
		};
		const fillTagIfNeeded = async (errText) => {
			if (!/标签|关键词/.test(errText)) return;
			try {
				const input = Array.from(document.querySelectorAll("input,textarea")).find((i) => isVisible(i) && /标签|关键词/.test(i.placeholder || "") && !i.value);
				if (!input) return;
				input.focus();
				setNativeValue(input, (opts.tag || opts.title || "专栏").slice(0, 6));
				await sleep(300);
				pressEnter(input);
				log("填写标签", "已兜底填入", input.value);
			} catch (e) {
				log("填写标签", "异常", e.message);
			}
		};
		await fillSettings(document);
		const mainBtn = await waitUntil(() => findClickable(MAIN_BTN, { pickLast: true }), 15e3);
		if (!mainBtn) return finish(false, "未找到发布/提交文章按钮");
		log("点击提交入口", "成功", textOf(mainBtn));
		clickEl(mainBtn);
		const TITLE_ERR_RE = /标题.{0,8}(太长|过长|超|字数|长度)|(太长|过长).{0,8}标题|字数.{0,6}(超|限|多)/;
		const titleFallbacks = Array.isArray(opts.titleFallbacks) ? [...opts.titleFallbacks] : [];
		let titleRetries = 0;
		let lastTitleRetryAt = 0;
		const retryShorterTitle = async () => {
			if (titleRetries >= 2 || !titleFallbacks.length) return false;
			if (Date.now() - lastTitleRetryAt < 3e3) return false;
			const input = document.querySelector("textarea.title-input__inner") || document.querySelector("textarea[placeholder*=\"标题\"]") || document.querySelector("textarea");
			if (!input) return false;
			const oldTitle = input.value;
			const newTitle = titleFallbacks.shift();
			titleRetries++;
			lastTitleRetryAt = Date.now();
			input.focus();
			setNativeValue(input, newTitle);
			log("缩短标题", `第${titleRetries}次`, `${Array.from(oldTitle).length} 字 → ${Array.from(newTitle).length} 字：${newTitle}`);
			await sleep(500);
			const btn = findClickable(MAIN_BTN, { pickLast: true });
			if (btn) {
				log("重新点击发布", "成功", textOf(btn));
				clickEl(btn);
			}
			return true;
		};
		const clickCount = {};
		let lastErr = "";
		for (let round = 0; round < 14; round++) {
			await sleep(1500);
			if (isDone()) return finish(true);
			const errText = readToasts();
			if (errText) lastErr = errText;
			if (TITLE_ERR_RE.test(errText)) {
				log("提示", "标题过长", errText);
				try {
					if (await retryShorterTitle()) continue;
				} catch (e) {
					log("缩短标题", "异常", e.message);
				}
			}
			if (/失败|请(先)?(选择|填写|添加|上传)|不能为空|必填|未选择/.test(errText)) {
				log("提示", "需补充", errText);
				await fillTagIfNeeded(errText);
			}
			const layer = topLayer();
			await fillSettings(layer || document);
			if (isDone()) return finish(true);
			if (/(发布|提交)中|上传中/.test(textOf(layer || document.body).slice(-400))) continue;
			const btn = findClickable(CONFIRM_BTN, {
				root: layer || document,
				pickLast: true
			});
			if (btn) {
				const key = textOf(btn);
				clickCount[key] = (clickCount[key] || 0) + 1;
				if (clickCount[key] <= 3) {
					log("点击确认", `第${clickCount[key]}次`, key);
					clickEl(btn);
				}
			} else if (round >= 4 && !layer) break;
		}
		return finish(false, lastErr || "发布未能完成（超时）");
	}
	async function zhihuFlow() {
		const isArticleUrl = () => /zhuanlan\.zhihu\.com\/p\/\d+\/?(\?|#|$)/.test(location.href) && !/\/edit/.test(location.href);
		const isDone = () => isArticleUrl() || /发布成功/.test(readToasts());
		if (!await waitUntil(() => {
			const t = document.querySelector("textarea[placeholder*=\"标题\"],input[placeholder*=\"标题\"]");
			const ed = document.querySelector(".public-DraftEditor-content,[contenteditable=\"true\"]");
			return t && t.value.trim() && ed && (ed.textContent || "").trim().length > 0;
		}, 2e4)) return finish(false, "标题或正文为空，已放弃发布（草稿保留）");
		log("校验内容", "通过");
		const PUBLISH_BTN = [/^发布$/, /^(发布文章|确认发布|确定发布|立即发布)$/];
		const hasTopicChip = (root) => !!root.querySelector("[class*=TopicTag],[class*=topic-tag],[class*=TopicList] [class*=Tag],[class*=PublishPanel-topic] [class*=Tag],[class*=Tag--topic]");
		const addTopic = async (root) => {
			const addBtn = findClickable([/^\+?添加话题$/, /^\+?(添加|选择)(文章)?话题/], { root });
			if (!addBtn) return false;
			clickEl(addBtn);
			log("添加话题", "展开");
			await sleep(800);
			let picked = pickFirstOption();
			if (!picked) {
				const input = await waitUntil(() => Array.from(document.querySelectorAll("input")).find((i) => isVisible(i) && /话题/.test(i.placeholder || "")), 3e3);
				if (input) {
					input.focus();
					const kw = (opts.topic || opts.title || "技术").replace(/[\s\p{P}]/gu, "").slice(0, 4) || "技术";
					setNativeValue(input, kw);
					log("添加话题", "搜索", kw);
					picked = await waitUntil(() => pickFirstOption(), 4e3, 400);
				}
			}
			log("添加话题", picked ? "已选" : "未找到可选话题", picked || "");
			await sleep(500);
			return !!picked;
		};
		let topicAttempts = 0;
		const fillSettings = async (root = document) => {
			try {
				const n = checkAgreements(root);
				if (n) log("勾选声明/同意", "已处理", n);
			} catch (e) {
				log("勾选声明/同意", "异常", e.message);
			}
			try {
				if (topicAttempts < 2 && !hasTopicChip(root)) {
					topicAttempts++;
					await addTopic(root);
				}
			} catch (e) {
				log("添加话题", "异常", e.message);
			}
		};
		await fillSettings(document);
		const pickPublish = (root) => findClickable(PUBLISH_BTN, {
			root,
			pickLast: true
		});
		const first = await waitUntil(() => pickPublish(document), 1e4);
		if (!first) return finish(false, "未找到「发布」按钮");
		let clicks = 0;
		let lastClickAt = 0;
		let lastErr = "";
		const doPublishClick = (btn) => {
			clicks++;
			lastClickAt = Date.now();
			log("点击发布", `第${clicks}次`, textOf(btn));
			clickEl(btn);
		};
		doPublishClick(first);
		for (let round = 0; round < 15; round++) {
			await sleep(1500);
			if (isDone()) return finish(true);
			const errText = readToasts();
			if (errText) lastErr = errText;
			if (/失败|请(至少)?(选择|添加|填写|上传)|不能为空|必须|话题/.test(errText)) {
				log("提示", "需补充", errText);
				if (/话题/.test(errText)) try {
					await addTopic(topLayer() || document);
				} catch (e) {
					log("添加话题", "异常", e.message);
				}
			}
			const layer = topLayer();
			if (layer) await fillSettings(layer);
			if (isDone()) return finish(true);
			if (findClickable([/^(发布|提交|上传)中/], { root: document })) continue;
			if (Date.now() - lastClickAt < 4e3 || clicks >= 4) continue;
			const btn = pickPublish(layer || document);
			if (btn) doPublishClick(btn);
			else if (round >= 5 && !layer) break;
		}
		return finish(false, lastErr || "发布未能完成（超时）");
	}
	const flow = {
		bilibili: bilibiliFlow,
		zhihu: zhihuFlow
	}[site];
	if (!flow) return Promise.resolve(finish(false, `未知平台: ${site}`));
	return flow().catch((e) => finish(false, e && e.message ? e.message : String(e)));
}
//#endregion
//#region ../../packages/core/src/platforms/zhihu.js
var ZhihuPlatform = {
	id: "zhihu",
	name: "Zhihu",
	icon: "https://static.zhihu.com/heifetz/favicon.ico",
	url: "https://www.zhihu.com",
	publishUrl: "https://zhuanlan.zhihu.com/write",
	title: "知乎",
	type: "zhihu"
};
function fillZhihuContent(title, markdown) {
	async function waitAndClickButton(textMatcher, timeout = 5e3) {
		const startTime = Date.now();
		while (Date.now() - startTime < timeout) {
			const buttons = document.querySelectorAll("button");
			for (const btn of buttons) if (textMatcher(btn.textContent)) {
				btn.click();
				console.log("[COSE] 已点击按钮:", btn.textContent);
				return true;
			}
			await new Promise((resolve) => setTimeout(resolve, 200));
		}
		return false;
	}
	async function fillContent() {
		await new Promise((resolve) => setTimeout(resolve, 2e3));
		async function fillTitle() {
			const titleInput = await window.waitFor("textarea[placeholder*=\"标题\"]");
			if (titleInput && title) {
				titleInput.focus();
				const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set;
				if (nativeSetter) nativeSetter.call(titleInput, title);
				else titleInput.value = title;
				titleInput.dispatchEvent(new Event("input", { bubbles: true }));
				titleInput.dispatchEvent(new Event("change", { bubbles: true }));
				console.log("[COSE] 知乎标题填充成功");
			}
		}
		await fillTitle();
		await new Promise((resolve) => setTimeout(resolve, 500));
		const editorSelectors = [
			".public-DraftEditor-content",
			"[contenteditable=\"true\"]",
			".DraftEditor-root"
		];
		let editor = null;
		for (const selector of editorSelectors) {
			editor = document.querySelector(selector);
			if (editor) break;
		}
		if (!editor) {
			console.log("[COSE] 未找到知乎编辑器");
			return {
				success: false,
				error: "Editor not found"
			};
		}
		const rect = editor.getBoundingClientRect();
		const centerX = rect.left + rect.width / 2;
		const centerY = rect.top + rect.height / 2;
		for (const eventType of [
			"mousedown",
			"mouseup",
			"click"
		]) {
			const event = new MouseEvent(eventType, {
				bubbles: true,
				cancelable: true,
				view: window,
				clientX: centerX,
				clientY: centerY,
				button: 0
			});
			editor.dispatchEvent(event);
		}
		editor.focus();
		document.execCommand("selectAll", false);
		document.execCommand("delete", false);
		await new Promise((resolve) => setTimeout(resolve, 100));
		const contentToFill = markdown || "";
		if (!contentToFill) {
			console.log("[COSE] 没有 Markdown 内容需要填充");
			await fillTitle();
			return {
				success: true,
				method: "empty"
			};
		}
		try {
			if (typeof DataTransfer === "undefined" || typeof ClipboardEvent === "undefined") throw new Error("浏览器不支持 DataTransfer 或 ClipboardEvent");
			const dt = new DataTransfer();
			dt.setData("text/plain", contentToFill);
			const pasteEvent = new ClipboardEvent("paste", {
				bubbles: true,
				cancelable: true,
				clipboardData: dt
			});
			editor.focus();
			const dispatched = editor.dispatchEvent(pasteEvent);
			console.log("[COSE] 已触发 ClipboardEvent，dispatched:", dispatched);
			await new Promise((resolve) => setTimeout(resolve, 500));
			if (await waitAndClickButton((text) => text.includes("确认并解析"), 5e3)) {
				console.log("[COSE] 已点击\"确认并解析\"");
				await new Promise((resolve) => setTimeout(resolve, 500));
				if (await waitAndClickButton((text) => text === "确认", 5e3)) console.log("[COSE] 已点击\"确认\"，Markdown 解析完成");
			} else console.log("[COSE] 未检测到 Markdown 弹窗");
		} catch (err) {
			console.log("[COSE] 内容插入失败:", err.message || err);
		}
		await new Promise((resolve) => setTimeout(resolve, 300));
		return {
			success: true,
			method: "paste-markdown"
		};
	}
	return fillContent();
}
/**
* 知乎同步处理器
* 知乎现在支持直接粘贴 Markdown，然后弹窗提示转换
* @param {object} tab - Chrome tab 对象
* @param {object} content - 内容对象 { title, body, markdown }
* @param {object} helpers - 帮助函数 { chrome, waitForTab, addTabToSyncGroup }
* @returns {Promise<{success: boolean, message?: string, tabId?: number}>}
*/
async function syncZhihuContent(tab, content, helpers) {
	const { waitForTab } = helpers;
	await waitForTab(tab.id);
	try {
		await chrome.tabs.update(tab.id, { active: true });
		console.log("[COSE] 已激活知乎标签页");
		await new Promise((resolve) => setTimeout(resolve, 500));
	} catch (err) {
		console.log("[COSE] 激活标签页失败:", err.message || err);
	}
	await injectUtils(globalThis.chrome, tab.id);
	const fillResult = (await globalThis.chrome.scripting.executeScript({
		target: { tabId: tab.id },
		func: fillZhihuContent,
		args: [content.title, content.markdown],
		world: "MAIN"
	}))?.[0]?.result;
	if (fillResult?.success) {
		await new Promise((resolve) => setTimeout(resolve, 2e3));
		console.log("[COSE] 开始监听图片上传请求...");
		if (await waitForImageUploadComplete(tab.id)) {
			console.log("[COSE] 图片上传完成，准备刷新页面");
			try {
				if (chrome?.tabs && tab?.id) {
					await chrome.tabs.reload(tab.id, { bypassCache: false });
					console.log("[COSE] 已模拟用户刷新知乎页面");
				} else console.log("[COSE] chrome.tabs 或 tab.id 不可用，跳过刷新");
			} catch (err) {
				console.log("[COSE] 刷新页面失败:", err.message || err);
			}
		} else console.log("[COSE] 未检测到图片上传请求或超时，跳过刷新");
		if (content.skipPublish) return {
			success: true,
			published: false,
			message: "已同步到知乎草稿（draft 模式，未点击发布）",
			tabId: tab.id
		};
		return publishZhihuArticle(tab, content, waitForTab);
	} else return {
		success: false,
		message: fillResult?.error || "内容同步失败",
		tabId: tab.id
	};
}
/**
* 内容填充并刷新确认草稿已保存后，自动发布文章。
* 发布失败时保留草稿（知乎自动保存），返回 success: true + published: false 供上层提示。
*/
async function publishZhihuArticle(tab, content, waitForTab) {
	const draftMessage = "已同步到知乎草稿，自动发布未完成，请在页面中手动点击发布";
	try {
		await new Promise((resolve) => setTimeout(resolve, 1e3));
		await waitForTab(tab.id);
		await new Promise((resolve) => setTimeout(resolve, 1500));
		let flow = null;
		try {
			flow = (await globalThis.chrome.scripting.executeScript({
				target: { tabId: tab.id },
				func: runPublishFlow,
				args: ["zhihu", { title: content.title }],
				world: "MAIN"
			}))?.[0]?.result || null;
		} catch (err) {
			console.log("[COSE] 知乎发布脚本被中断:", err.message || err);
		}
		if (!flow) {
			const current = await globalThis.chrome.tabs.get(tab.id).catch(() => null);
			if (current?.url && /zhuanlan\.zhihu\.com\/p\/\d+\/?(\?|#|$)/.test(current.url)) return {
				success: true,
				published: true,
				message: "已发布到知乎",
				tabId: tab.id
			};
			return {
				success: true,
				published: false,
				message: draftMessage,
				tabId: tab.id
			};
		}
		console.log("[COSE] 知乎发布步骤:", JSON.stringify(flow.steps));
		if (flow.published) return {
			success: true,
			published: true,
			message: "已发布到知乎",
			tabId: tab.id
		};
		return {
			success: true,
			published: false,
			message: `${draftMessage}（${flow.error || "未知原因"}）`,
			steps: flow.steps,
			tabId: tab.id
		};
	} catch (err) {
		console.log("[COSE] 知乎发布异常:", err.message || err);
		return {
			success: true,
			published: false,
			message: draftMessage,
			tabId: tab.id
		};
	}
}
/**
* 等待图片上传完成
* @param {number} tabId - 标签页 ID
* @param {number} timeout - 超时时间（毫秒）
* @returns {Promise<boolean>}
*/
async function waitForImageUploadComplete(tabId, timeout = 3e4) {
	const uploadResult = (await globalThis.chrome.scripting.executeScript({
		target: { tabId },
		func: () => {
			return new Promise((resolve) => {
				const pendingUploads = /* @__PURE__ */ new Map();
				let hasUploadRequests = false;
				let lastUploadTime = 0;
				const checkAllComplete = () => {
					if (pendingUploads.size === 0) return false;
					for (const [id, info] of pendingUploads) if (!info.completed) return false;
					return true;
				};
				const originalFetch = window.fetch;
				window.fetch = function(...args) {
					const url = args[0];
					const options = args[1] || {};
					const isImageUpload = typeof url === "string" && (url.includes("/api/v4/images") || url.includes("/api/v4/upload") || url.includes("upload") || options.method === "POST" && url.includes("zhihu.com"));
					if (isImageUpload) {
						hasUploadRequests = true;
						lastUploadTime = Date.now();
						const uploadId = Date.now() + Math.random();
						pendingUploads.set(uploadId, {
							url,
							completed: false
						});
						console.log("[COSE] 检测到图片上传请求:", url, uploadId);
					}
					return originalFetch.apply(this, args).then((response) => {
						if (isImageUpload) {
							console.log("[COSE] 图片上传请求完成:", url, response.status);
							for (const [id, info] of pendingUploads) if (info.url === url) {
								info.completed = true;
								break;
							}
						}
						return response;
					}).catch((error) => {
						if (isImageUpload) {
							console.log("[COSE] 图片上传请求失败:", url, error);
							for (const [id, info] of pendingUploads) if (info.url === url) {
								info.completed = true;
								break;
							}
						}
						throw error;
					});
				};
				const originalOpen = XMLHttpRequest.prototype.open;
				const originalSend = XMLHttpRequest.prototype.send;
				XMLHttpRequest.prototype.open = function(method, url, ...rest) {
					this._url = url;
					this._method = method;
					return originalOpen.apply(this, [
						method,
						url,
						...rest
					]);
				};
				XMLHttpRequest.prototype.send = function(...args) {
					if (this._url && (this._url.includes("/api/v4/images") || this._url.includes("/api/v4/upload") || this._url.includes("upload") || this._method === "POST" && this._url.includes("zhihu.com"))) {
						hasUploadRequests = true;
						lastUploadTime = Date.now();
						const uploadId = Date.now() + Math.random();
						pendingUploads.set(uploadId, {
							url: this._url,
							completed: false
						});
						console.log("[COSE] 检测到图片上传 XHR:", this._url, uploadId);
						this.addEventListener("loadend", () => {
							console.log("[COSE] 图片上传 XHR 完成:", this._url, this.status);
							for (const [id, info] of pendingUploads) if (info.url === this._url) {
								info.completed = true;
								break;
							}
						});
					}
					return originalSend.apply(this, args);
				};
				const checkTimer = setInterval(() => {
					if (!hasUploadRequests) {
						console.log("[COSE] 未检测到图片上传请求");
						clearInterval(checkTimer);
						resolve(true);
						return;
					}
					if (checkAllComplete() && Date.now() - lastUploadTime > 2e3) {
						console.log("[COSE] 所有图片上传请求已完成");
						clearInterval(checkTimer);
						resolve(true);
						return;
					}
				}, 500);
				setTimeout(() => {
					if (!hasUploadRequests) {
						console.log("[COSE] 10秒内未检测到上传请求，认为无图片");
						clearInterval(checkTimer);
						resolve(true);
					}
				}, 1e4);
				setTimeout(() => {
					console.log("[COSE] 等待图片上传超时");
					clearInterval(checkTimer);
					resolve(true);
				}, timeout);
			});
		},
		world: "MAIN"
	}))?.[0]?.result;
	console.log("[COSE] 图片上传监听结果:", uploadResult);
	await new Promise((resolve) => setTimeout(resolve, 2e3));
	return uploadResult !== false;
}
//#endregion
//#region ../../packages/core/src/platforms/wechat.js
function decodeHtmlText(html) {
	return html.replace(/<!--[\s\S]*?-->/g, "").replace(/<[^>]*>/g, "").replace(/&nbsp;/gi, " ").replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code))).replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16))).replace(/&lt;/gi, "<").replace(/&gt;/gi, ">").replace(/&quot;/gi, "\"").replace(/&amp;/gi, "&");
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
var READING_TIME_RE = /(?=.*\d)(?=.*(?:字|words?)).*(?:分钟|mins?\b)/i;
function stripScriptAndStyle(html) {
	return html.replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, "");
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
//#endregion
//#region ../../packages/core/src/platforms/diag.js
var resolved = (value) => Promise.resolve(value);
var NOOP_DIAG = {
	snapshot: () => resolved(null),
	screenshot: () => resolved(null),
	step() {},
	attachTab() {},
	recordClick: () => false,
	schedulePostClick() {},
	watchClickFlag: () => ({ stop: () => resolved(false) })
};
var getDiag = (helpers) => helpers && helpers.diag || NOOP_DIAG;
//#endregion
//#region ../../packages/core/src/platforms/xiaohongshu.js
var XHS_TITLE_MAX = 20;
var XHS_DESC_MAX = 900;
var XHS_TARGET_ATTR = "data-cose-xhs-target";
/** 小红书标题上限 20 字（按码点）：超长时先去掉末尾括号后缀，再截断并清理残缺的尾部标点。 */
function truncateXiaohongshuTitle(title, max = XHS_TITLE_MAX) {
	const clean = String(title || "").replace(/\s+/g, " ").trim();
	if (Array.from(clean).length <= max) return clean;
	const base = clean.replace(/\s*[（(【[][^）)】\]]*[）)】\]]?\s*$/u, "").trim() || clean;
	const chars = Array.from(base);
	if (chars.length <= max) return base;
	return chars.slice(0, max).join("").replace(/[\s,，、;；:：\-—–_·.。!！?？(（[【《"“'‘]+$/u, "");
}
/** 小红书笔记简介：优先 content.desc，否则取正文前若干有意义段落（复用公众号摘要的提取逻辑），≤900 字。 */
function buildXiaohongshuDesc(desc, html, title = "") {
	const { text } = buildWechatSummaryInfo(desc, html, {
		title,
		max: 902
	});
	return Array.from(text).slice(0, XHS_DESC_MAX).join("");
}
/**
* 「笔记发布页」判定条件（纯函数）。长文编辑页与发布页都有「发布类」文案与标题/编辑区，必须同时满足：
* URL 为 /publish/publish、存在笔记标题框(填写标题, maxlength≤20)、正文描述框，
* 且不存在长文编辑页特征（一键排版 / 下一步 / 模板卡片 / 长文大标题+大编辑区）。
* 「发布」按钮不参与判定（hasPublishBtn 仅作诊断信息），按钮在 publish 步骤中宽松查找并等待。
* facts 由页面步骤 pubFacts() 采集（与其内联判定保持一致）。
*/
function xhsPublishPageConditions(facts) {
	const f = facts || {};
	const url = String(f.url || "");
	return {
		url: /\/publish\/publish/.test(url) && !/login/.test(url),
		title: !!f.hasNoteTitle,
		desc: !!f.hasDesc,
		noFormat: !f.hasFormat,
		noNext: !f.hasNext,
		noTemplate: !f.hasTemplate,
		noLongEditor: !(f.hasLongTitle && f.hasLongEditor)
	};
}
function isXhsPublishPage(facts) {
	return Object.values(xhsPublishPageConditions(facts)).every(Boolean);
}
function describeXhsPublishPage(facts) {
	if (!facts) return "无页面信息";
	return `${Object.entries(xhsPublishPageConditions(facts)).map(([k, v]) => `${k}=${v ? "T" : "F"}`).join(" ")} (publishBtn=${facts.hasPublishBtn ? "T" : "F"} 仅诊断)`;
}
/** 按钮文案归一化：去空白、零宽字符、图标字体私有区字符。 */
function normalizeXhsButtonText(s) {
	return String(s || "").replace(/[\s\u200b-\u200f\u2060\ufeff\ue000-\uf8ff]/g, "");
}
var XHS_PUBLISH_AMBIGUOUS_RE = /^发布(设置|时间|到|范围|权限|方式|须知|规范|公约|成功|失败|记录|管理)/;
/** 文案为「发布」「发布笔记」或以「发布」开头且 ≤6 字（排除发布设置/发布时间/发布到… 等）。定时发布、立即发布不以「发布」开头，自然排除。 */
function isXhsPublishButtonText(text) {
	const t = normalizeXhsButtonText(text);
	if (t === "发布" || t === "发布笔记") return true;
	return t.startsWith("发布") && t.length <= 6 && !XHS_PUBLISH_AMBIGUOUS_RE.test(t);
}
var XiaohongshuPlatform = {
	id: "xiaohongshu",
	name: "Xiaohongshu",
	icon: "https://www.xiaohongshu.com/favicon.ico",
	url: "https://creator.xiaohongshu.com",
	publishUrl: "https://creator.xiaohongshu.com/publish/publish?from=menu&target=article",
	title: "小红书",
	type: "xiaohongshu"
};
/**
* 在页面主世界执行的单步逻辑（会被序列化，必须自包含，不能引用外部变量）。
* 创作平台需登录无法实测，因此：按钮文字匹配 + 多重选择器兜底 + 带超时等待。
* 每步幂等：若页面已经越过该步骤（例如页面刷新后重试），直接返回 ok。
* @param {'enter'|'fill'|'format'|'template'|'next'|'pubTitle'|'pubDesc'|'verify'|'scanPublish'|'prepare'|'clickCand'|'markCand'|'describe'} step
* @param {{title?: string, html?: string, pubTitle?: string, pubDesc?: string, kind?: string, text?: string, index?: number}} payload
* @returns {Promise<{ok: boolean, message: string}>}
*/
async function xiaohongshuPageStep(step, payload) {
	const TAG = "[COSE][小红书]";
	const TARGET_ATTR = "data-cose-xhs-target";
	const TITLE_SEL = "textarea.d-text[placeholder=\"输入标题\"], textarea[placeholder*=\"标题\"]";
	const EDITOR_SEL = "div.tiptap.ProseMirror, .ProseMirror[contenteditable=\"true\"]";
	const CLICKABLE_SEL = "button, [role=\"button\"], a, .d-button, [class*=\"btn\"], [class*=\"button\"]";
	const ok = (message) => ({
		ok: true,
		message
	});
	const fail = (message) => ({
		ok: false,
		message
	});
	const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
	const norm = (s) => (s || "").replace(/\s+/g, "");
	const isVisible = (el) => {
		const rect = el.getBoundingClientRect();
		if (!rect.width || !rect.height) return false;
		const style = getComputedStyle(el);
		return style.visibility !== "hidden" && style.display !== "none";
	};
	const isEnabled = (el) => !el.disabled && el.getAttribute("aria-disabled") !== "true" && !/(^|[\s_-])disabled([\s_-]|$)/.test(el.className?.toString?.() || "");
	const waitFor = (getter, timeout = 15e3) => new Promise((resolve) => {
		let finished = false;
		let lastCheck = 0;
		let observer = null;
		let timer = null;
		let timeoutTimer = null;
		const finish = (value) => {
			if (finished) return;
			finished = true;
			observer?.disconnect();
			clearInterval(timer);
			clearTimeout(timeoutTimer);
			resolve(value);
		};
		const check = () => {
			lastCheck = Date.now();
			try {
				const value = getter();
				if (value) finish(value);
			} catch (e) {}
		};
		observer = new MutationObserver(() => {
			if (Date.now() - lastCheck > 200) check();
		});
		observer.observe(document.documentElement, {
			childList: true,
			subtree: true,
			attributes: true
		});
		timer = setInterval(check, 500);
		timeoutTimer = setTimeout(() => finish(null), timeout);
		check();
	});
	const findByText = (text, selector = "button, [role=\"button\"], a, span, div, li") => {
		const target = norm(text);
		const nodes = Array.from(document.querySelectorAll(selector)).filter((el) => norm(el.textContent) === target && isVisible(el));
		return nodes.filter((n) => !nodes.some((m) => m !== n && n.contains(m))).map((n) => n.closest(CLICKABLE_SEL) || n);
	};
	const findButton = (text) => findByText(text)[0] || null;
	const CAND_ATTR = "data-cose-xhs-cand";
	const CAND_CLICK_SEL = `${CLICKABLE_SEL}, [class*="Btn"], [class*="publish"]`;
	const normBtn = (s) => (s || "").replace(/[\s\u200b-\u200f\u2060\ufeff\ue000-\uf8ff]/g, "");
	const AMBIGUOUS_RE = /^发布(设置|时间|到|范围|权限|方式|须知|规范|公约|成功|失败|记录|管理)/;
	const isPublishText = (text) => {
		const t = normBtn(text);
		if (t === "发布" || t === "发布笔记") return true;
		return t.startsWith("发布") && t.length <= 6 && !AMBIGUOUS_RE.test(t);
	};
	const CAND_TEXTS = [
		"定时发布",
		"立即发布",
		"发布设置",
		"暂存离开",
		"确认发布",
		"继续发布",
		"确定发布",
		"仍然发布"
	];
	const SIDE_SEL = "aside, nav, header, [role=\"banner\"], [class*=\"sidebar\"], [class*=\"side-bar\"]";
	const DIALOG_SEL = ".d-modal, [role=\"dialog\"]";
	const BAR_SEL = "[class*=\"footer\"], [class*=\"bottom\"], [class*=\"action\"], [class*=\"publish\"], [class*=\"submit\"]";
	const queryAllDeep = (selector, root = document, out = []) => {
		root.querySelectorAll(selector).forEach((n) => out.push(n));
		root.querySelectorAll("*").forEach((n) => {
			if (n.shadowRoot) queryAllDeep(selector, n.shadowRoot, out);
		});
		return out;
	};
	const getFormRoot = () => {
		const t = findPublishTitle();
		const d = findPublishDesc();
		if (!t || !d) return null;
		let n = t.parentElement;
		while (n && !n.contains(d)) n = n.parentElement;
		return n && n !== document.body && n !== document.documentElement ? n : null;
	};
	const collectPublishCandidates = (mark) => {
		if (mark) document.querySelectorAll(`[${CAND_ATTR}]`).forEach((n) => n.removeAttribute(CAND_ATTR));
		const nodes = queryAllDeep("button, [role=\"button\"], a, div, span, li, .d-button").filter((el) => {
			const t = normBtn(el.textContent);
			return (isPublishText(t) || CAND_TEXTS.includes(t)) && isVisible(el);
		});
		const leaves = nodes.filter((n) => !nodes.some((m) => m !== n && n.contains(m)));
		const els = [];
		for (const leaf of leaves) {
			const near = leaf.closest(CAND_CLICK_SEL);
			const el = near && normBtn(near.textContent) === normBtn(leaf.textContent) ? near : leaf;
			if (!els.includes(el)) els.push(el);
		}
		const formRoot = getFormRoot();
		return els.slice(0, 20).map((el, index) => {
			if (mark) el.setAttribute(CAND_ATTR, String(index));
			const rect = el.getBoundingClientRect();
			const rgb = (getComputedStyle(el).backgroundColor.match(/\d+/g) || []).map(Number);
			return {
				index,
				el,
				tag: el.tagName,
				cls: (el.className?.toString?.() || "").slice(0, 120),
				role: el.getAttribute("role") || "",
				text: normBtn(el.textContent),
				disabled: !isEnabled(el),
				visible: isVisible(el),
				inDialog: !!el.closest(DIALOG_SEL),
				inSide: !!el.closest(SIDE_SEL),
				inForm: !!formRoot?.contains(el),
				inBar: !!el.closest(BAR_SEL),
				red: rgb[0] > 200 && rgb[1] < 120 && rgb[2] < 120,
				topRatio: rect.top / (window.innerHeight || 1),
				w: Math.round(rect.width),
				h: Math.round(rect.height)
			};
		});
	};
	const isMainPublishCand = (c) => isPublishText(c.text) && c.visible && !c.inDialog && !c.inSide && (normBtn(c.text) === "发布" || c.topRatio > .25);
	const scrollToBottom = () => {
		window.scrollTo(0, document.documentElement.scrollHeight);
		document.querySelectorAll("div, main, section, form").forEach((el) => {
			if (el.scrollHeight > el.clientHeight + 40 && /(auto|scroll)/.test(getComputedStyle(el).overflowY)) el.scrollTop = el.scrollHeight;
		});
	};
	const collectPublishDiagLists = () => {
		const vh = window.innerHeight || 1;
		const short = (el) => {
			const cls = (el.className?.toString?.() || "").slice(0, 40);
			return `${el.tagName}.${cls}"${norm(el.textContent).slice(0, 12)}"`;
		};
		const bottomButtons = queryAllDeep("button, [role=\"button\"], .d-button").filter((el) => isVisible(el) && el.getBoundingClientRect().top > vh * .5).slice(0, 15).map((el) => short(el));
		const withWord = queryAllDeep("button, [role=\"button\"], a, div, span, li").filter((el) => norm(el.textContent).includes("发布") && norm(el.textContent).length <= 30 && isVisible(el));
		return {
			bottomButtons,
			publishWords: withWord.filter((n) => !withWord.some((m) => m !== n && n.contains(m))).slice(0, 12).map((el) => `${short(el)}${el.closest(SIDE_SEL) ? "(侧栏)" : ""}`),
			bars: Array.from(document.querySelectorAll("div, footer, section")).filter((el) => {
				const pos = getComputedStyle(el).position;
				if (pos !== "fixed" && pos !== "sticky") return false;
				const r = el.getBoundingClientRect();
				return r.width > 100 && r.height > 20 && r.top > vh * .5;
			}).slice(0, 4).map((el) => `${short(el)}=>${(el.outerHTML || "").replace(/\s+/g, " ").slice(0, 400)}`),
			scrollers: Array.from(document.querySelectorAll("div, main, section, form")).filter((el) => el.scrollHeight > el.clientHeight + 40 && /(auto|scroll)/.test(getComputedStyle(el).overflowY)).slice(0, 5).map((el) => `${short(el)} top=${Math.round(el.scrollTop)}/${el.scrollHeight}`)
		};
	};
	const findPublishButton = () => collectPublishCandidates(false).find(isMainPublishCand)?.el || null;
	const click = (el) => {
		el.closest("a[target=_blank]")?.removeAttribute("target");
		el.scrollIntoView?.({ block: "center" });
		const rect = el.getBoundingClientRect();
		const pos = {
			bubbles: true,
			cancelable: true,
			view: window,
			clientX: rect.left + rect.width / 2,
			clientY: rect.top + rect.height / 2
		};
		const fire = (Ctor, type, extra) => el.dispatchEvent(new Ctor(type, {
			...pos,
			...extra
		}));
		const pointer = {
			pointerId: 1,
			pointerType: "mouse",
			isPrimary: true
		};
		fire(PointerEvent, "pointerover", pointer);
		fire(MouseEvent, "mouseover");
		fire(PointerEvent, "pointerdown", {
			...pointer,
			buttons: 1
		});
		fire(MouseEvent, "mousedown", { buttons: 1 });
		fire(PointerEvent, "pointerup", pointer);
		fire(MouseEvent, "mouseup");
		el.click();
	};
	const getEditor = () => document.querySelector(EDITOR_SEL) || Array.from(document.querySelectorAll("[contenteditable=\"true\"]")).find((el) => !el.closest("textarea, input") && isVisible(el)) || null;
	const pubFacts = () => {
		const visibleBoxes = Array.from(document.querySelectorAll("input[placeholder], textarea[placeholder]")).filter(isVisible).filter((el) => !el.closest(".tiptap, .ProseMirror"));
		const maxOf = (el) => el.maxLength > 0 ? el.maxLength : 0;
		const hasNoteTitle = visibleBoxes.some((el) => {
			const ph = el.getAttribute("placeholder") || "";
			return /填写标题/.test(ph) || /输入标题/.test(ph) && maxOf(el) > 0 && maxOf(el) <= 20;
		});
		const hasLongTitle = visibleBoxes.some((el) => /输入标题/.test(el.getAttribute("placeholder") || "") && !(maxOf(el) > 0 && maxOf(el) <= 20));
		const hasFormat = !!findButton("一键排版");
		return {
			url: location.href,
			hasNoteTitle,
			hasLongTitle,
			hasLongEditor: Array.from(document.querySelectorAll(EDITOR_SEL)).some(isVisible),
			hasDesc: !!findPublishDesc(),
			hasPublishBtn: !!findPublishButton(),
			hasFormat,
			hasNext: !!findButton("下一步"),
			hasTemplate: !!document.querySelector(".template-card")
		};
	};
	const isPubPage = () => {
		const f = pubFacts();
		return /\/publish\/publish/.test(f.url) && !/login/.test(f.url) && f.hasNoteTitle && f.hasDesc && !f.hasFormat && !f.hasNext && !f.hasTemplate && !(f.hasLongTitle && f.hasLongEditor);
	};
	const htmlToText = (html) => {
		return (new DOMParser().parseFromString(html || "", "text/html").body.textContent || "").replace(/\s+/g, " ").trim();
	};
	const pasteInto = (editor, html, text) => {
		editor.focus();
		const dt = new DataTransfer();
		if (html) dt.setData("text/html", html);
		dt.setData("text/plain", text);
		editor.dispatchEvent(new ClipboardEvent("paste", {
			bubbles: true,
			cancelable: true,
			clipboardData: dt
		}));
	};
	const isTextBox = (el) => el.tagName === "INPUT" || el.tagName === "TEXTAREA";
	const readText = (el) => (isTextBox(el) ? el.value : el.innerText ?? el.textContent) || "";
	const shortHtml = (el, max) => (el?.outerHTML || "").replace(/\s+/g, " ").slice(0, max);
	const describeTarget = (el, kind) => ({
		kind,
		tag: el.tagName,
		text: (el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 60),
		cls: (el.className?.toString?.() || "").slice(0, 160),
		outer: shortHtml(el, 500),
		disabledBefore: !isEnabled(el),
		ariaDisabled: el.getAttribute("aria-disabled"),
		urlBefore: location.href,
		clickedAt: Date.now()
	});
	const findPublishTitle = () => {
		const list = Array.from(document.querySelectorAll("input[placeholder*=\"标题\"], textarea[placeholder*=\"标题\"], [contenteditable=\"true\"][placeholder*=\"标题\"], [contenteditable=\"true\"][data-placeholder*=\"标题\"], input.d-text, textarea.d-text, .d-text input, .d-text textarea")).filter((el) => isVisible(el) && !el.closest(".tiptap, .ProseMirror"));
		return list.find((el) => /填写标题/.test(el.getAttribute("placeholder") || "")) || list.find((el) => /标题/.test(el.getAttribute("placeholder") || "")) || list[0] || null;
	};
	const findPublishDesc = () => {
		const boxes = Array.from(document.querySelectorAll("#post-textarea, div.tiptap.ProseMirror, .ProseMirror[contenteditable=\"true\"], [contenteditable=\"true\"]")).filter((el) => isVisible(el) && !el.closest(".publish-page-publish-btn") && el !== findPublishTitle());
		const score = (el) => {
			let s = 0;
			if (el.id === "post-textarea") s += 5;
			const hint = `${el.getAttribute("placeholder") || ""}${el.getAttribute("data-placeholder") || ""}${el.closest("[class*=\"desc\"], [class*=\"post\"], [class*=\"content\"]")?.className || ""}${el.className?.toString?.() || ""}`;
			if (/desc|post|简介|描述|正文/.test(hint)) s += 3;
			if ((el.textContent || "").length > 1500) s -= 10;
			return s;
		};
		const ranked = boxes.map((el) => [el, score(el)]).filter(([, s]) => s > -5);
		if (!ranked.length) return null;
		return ranked.reduce((best, cur) => cur[1] >= best[1] ? cur : best)[0];
	};
	const selectAllIn = (el) => {
		el.focus();
		if (isTextBox(el)) {
			el.select?.();
			return;
		}
		const range = document.createRange();
		range.selectNodeContents(el);
		const sel = window.getSelection();
		sel.removeAllRanges();
		sel.addRange(range);
	};
	const textMatches = (el, text, strict) => {
		const got = norm(readText(el));
		const want = norm(text);
		if (!want || got === want) return true;
		return !strict && got.length >= want.length * .95 && got.startsWith(want.slice(0, 10));
	};
	const typeText = async (el, text, strict) => {
		const dispatchInput = () => el.dispatchEvent(new InputEvent("input", {
			bubbles: true,
			inputType: "insertText",
			data: text
		}));
		const attempts = [["paste", () => pasteInto(el, "", text)], ["insertText", () => document.execCommand("insertText", false, text)]];
		if (isTextBox(el)) attempts.push(["setter", () => {
			const proto = el.tagName === "INPUT" ? HTMLInputElement : HTMLTextAreaElement;
			Object.getOwnPropertyDescriptor(proto.prototype, "value")?.set?.call(el, text);
			dispatchInput();
			el.dispatchEvent(new Event("change", { bubbles: true }));
		}]);
		for (const [name, run] of attempts) {
			try {
				el.scrollIntoView?.({ block: "center" });
				selectAllIn(el);
				run();
			} catch (e) {
				console.log(TAG, `${name} 输入异常:`, e.message);
			}
			await sleep(500);
			if (textMatches(el, text, strict)) return name;
		}
		return "";
	};
	const readCounter = (el) => {
		let node = el;
		for (let i = 0; i < 4 && node; i++) {
			node = node.parentElement;
			const m = (node?.textContent || "").match(/\d+\s*\/\s*\d+/);
			if (m) return m[0].replace(/\s+/g, "");
		}
		return "";
	};
	const markTarget = (el, kind) => {
		document.querySelectorAll(`[${TARGET_ATTR}="${kind}"]`).forEach((n) => n.removeAttribute(TARGET_ATTR));
		el.setAttribute(TARGET_ATTR, kind);
	};
	const buildDiag = () => {
		const t = findPublishTitle();
		const d = findPublishDesc();
		const cands = collectPublishCandidates(false);
		const buttons = collectPublishDiagLists().bottomButtons.join("/");
		return [
			`标题框: ${t ? shortHtml(t, 350) : "未找到"}`,
			`描述框: ${d ? shortHtml(d, 350) : "未找到"}`,
			`发布候选: ${cands.length ? cands.map((c) => `${c.tag}.${c.cls.slice(0, 40)}"${c.text}"${c.disabled ? "(禁用)" : ""}`).join(" ; ") : `无(可见按钮: ${buttons})`}`
		].join(" | ").slice(0, 1500);
	};
	const failWithDiag = (message, extra = {}) => {
		const diag = buildDiag();
		console.warn(TAG, message, diag);
		return {
			ok: false,
			message,
			diag,
			...extra
		};
	};
	const TOAST_SEL = "[class*=\"toast\"], [class*=\"message\"], [role=\"alert\"], .d-modal, [role=\"dialog\"]";
	const toastTexts = () => Array.from(document.querySelectorAll(TOAST_SEL)).map((el) => (el.textContent || "").trim()).filter(Boolean);
	const isPublishSuccess = () => {
		if (/publish\/success|published=true|note-manager/.test(location.href)) return true;
		const onPubPage = /\/publish\/publish/.test(location.href);
		const body = document.body.innerText || "";
		if (!onPubPage && /发布成功|提交成功/.test(body)) return true;
		if (toastTexts().some((t) => t.length < 60 && /发布成功|已发布|审核中|提交成功|笔记.{0,8}成功|成功.{0,8}笔记/.test(t))) return true;
		return !onPubPage && /已发布|审核中/.test(body);
	};
	const findBlocker = () => {
		const dialogs = Array.from(document.querySelectorAll(".d-modal, [role=\"dialog\"], [class*=\"modal\"], [class*=\"dialog\"]")).filter(isVisible);
		for (const d of dialogs) {
			const t = (d.textContent || "").replace(/\s+/g, " ").trim();
			if (t.length < 300 && /违规|内容需修改|需要修改|无法发布|不能发布|不予发布|审核不通过/.test(t)) return t.slice(0, 80);
		}
		return "";
	};
	const findConfirmButton = () => {
		for (const text of [
			"确认发布",
			"继续发布",
			"确定发布",
			"仍然发布",
			"确认并发布",
			"同意并发布"
		]) {
			const b = findButton(text);
			if (b) return b;
		}
		const modals = Array.from(document.querySelectorAll(".d-modal, .d-popover, [role=\"dialog\"], [class*=\"modal\"], [class*=\"dialog\"]")).filter(isVisible);
		for (const modal of modals) {
			const b = Array.from(modal.querySelectorAll(CLICKABLE_SEL)).find((el) => ["确定", "确认"].includes(norm(el.textContent)) && isVisible(el));
			if (b) return b;
		}
		return null;
	};
	const capByLimit = (el, text, hardMax, minCounterMax) => {
		const limits = [hardMax];
		if (el.maxLength > 0) limits.push(el.maxLength);
		const counterMax = Number((readCounter(el).split("/")[1] || "").trim());
		if (counterMax >= minCounterMax) limits.push(counterMax);
		return Array.from(text).slice(0, Math.min(...limits)).join("");
	};
	const fillPublishField = async (kind, label, el, rawText, strict) => {
		markTarget(el, kind);
		const text = kind === "title" ? capByLimit(el, rawText, 20, 1) : capByLimit(el, rawText, 900, 100);
		const method = await typeText(el, text, strict);
		const counter = readCounter(el);
		const len = Array.from(readText(el)).length;
		if (method) {
			console.log(TAG, `${label}已填充(${method}) ${len}字${counter ? ` 计数${counter}` : ""}`);
			return ok(`${label}已填充(${method}) ${len}字${counter ? ` 计数${counter}` : ""}`);
		}
		return failWithDiag(`${label}填充后回读校验失败(当前${len}字)`, { fallback: true });
	};
	if (document.readyState !== "complete") await waitFor(() => document.readyState === "complete", 15e3);
	const runStep = async () => {
		switch (step) {
			case "pubTitle": {
				const el = await waitFor(() => isPubPage() ? findPublishTitle() : null, 2e4);
				if (!el) return failWithDiag("当前不是笔记发布页，未找到发布页标题输入框(20s)", { fatal: true });
				if (!payload.pubTitle) return ok("无标题可填，跳过");
				return fillPublishField("title", "标题", el, payload.pubTitle, true);
			}
			case "pubDesc": {
				if (!payload.pubDesc) return ok("无简介可填，跳过");
				if (!isPubPage()) return failWithDiag("当前不是笔记发布页，不填简介");
				const el = await waitFor(findPublishDesc, 15e3);
				if (!el) return failWithDiag("未找到发布页正文描述框");
				return fillPublishField("desc", "简介", el, payload.pubDesc, false);
			}
			case "verify": {
				const el = document.querySelector(`[${TARGET_ATTR}="${payload.kind}"]`);
				if (!el) return fail("未找到已标记的输入框");
				const strict = payload.kind === "title";
				return textMatches(el, payload.text, strict) ? ok(`回读校验通过 ${Array.from(readText(el)).length}字`) : failWithDiag("debugger 输入后回读校验仍失败");
			}
			case "enter": {
				if (/login/.test(location.href)) return fail("未登录小红书");
				const editorReady = () => document.querySelector(TITLE_SEL) && getEditor();
				if (editorReady()) return ok("长文编辑器已就绪");
				let createBtn = await waitFor(() => findButton("新的创作"), 8e3);
				if (!createBtn) {
					const tab = findByText("写长文", ".creator-tab, [class*=\"tab\"], span, div")[0];
					if (tab) {
						console.log(TAG, "未见\"新的创作\"，先点击\"写长文\"标签");
						click(tab);
						createBtn = await waitFor(() => findButton("新的创作"), 8e3);
					}
				}
				if (!createBtn) return fail("未找到\"新的创作\"按钮");
				click(createBtn);
				console.log(TAG, "已点击\"新的创作\"");
				return await waitFor(editorReady, 15e3) ? ok("长文编辑器已加载") : fail("等待长文编辑器超时");
			}
			case "fill": {
				const titleEl = await waitFor(() => document.querySelector(TITLE_SEL) || document.querySelector("input[placeholder*=\"标题\"]"), 15e3);
				if (!titleEl) return fail("未找到标题输入框");
				if (payload.title) {
					const proto = titleEl.tagName === "INPUT" ? window.HTMLInputElement : window.HTMLTextAreaElement;
					const setter = Object.getOwnPropertyDescriptor(proto.prototype, "value")?.set;
					titleEl.focus();
					if (setter) setter.call(titleEl, payload.title);
					else titleEl.value = payload.title;
					titleEl.dispatchEvent(new Event("input", { bubbles: true }));
					titleEl.dispatchEvent(new Event("change", { bubbles: true }));
					console.log(TAG, "标题已填充");
				}
				await sleep(300);
				const editor = await waitFor(getEditor, 15e3);
				if (!editor) return fail("未找到正文编辑器");
				const html = payload.html || "";
				if (html) {
					const text = htmlToText(html);
					if (/从这里开始写正文|请输入正文|写点什么/.test(editor.textContent || "")) editor.innerHTML = "";
					pasteInto(editor, html, text);
					await sleep(600);
					if (!(editor.textContent || "").trim()) {
						console.log(TAG, "paste 事件未生效，改用 insertHTML");
						editor.focus();
						document.execCommand("insertHTML", false, html);
						await sleep(300);
					}
					if (!(editor.textContent || "").trim()) {
						console.log(TAG, "insertHTML 未生效，改写 innerHTML");
						editor.innerHTML = html;
						editor.dispatchEvent(new Event("input", { bubbles: true }));
					}
					if (!(editor.textContent || "").trim()) return fail("正文注入失败");
				}
				console.log(TAG, "正文已填充");
				return ok("标题与正文已填充");
			}
			case "format": {
				if (isPubPage()) return ok("已在发布页，跳过一键排版");
				if (document.querySelector(".template-card")) return ok("排版面板已打开");
				const btn = await waitFor(() => {
					const b = findButton("一键排版");
					return b && isEnabled(b) ? b : null;
				}, 15e3);
				if (!btn) return fail("未找到可用的\"一键排版\"按钮");
				click(btn);
				console.log(TAG, "已点击\"一键排版\"");
				if (!await waitFor(() => document.querySelectorAll(".template-card").length || findButton("下一步"), 15e3)) return fail("点击一键排版后未出现排版面板");
				const count = document.querySelectorAll(".template-card").length;
				return ok(count ? `排版面板已出现，模板 ${count} 个` : "排版面板已出现（未识别模板卡片）");
			}
			case "template": {
				if (isPubPage()) return ok("已在发布页，跳过选模板");
				const cards = Array.from(document.querySelectorAll(".template-card")).filter(isVisible);
				if (!cards.length) return ok("未发现模板卡片，沿用默认排版");
				const isSelected = (c) => c.classList.contains("selected") || /(^|[\s_-])(selected|active|checked)([\s_-]|$)/.test(c.className);
				const nameOf = (c) => c.querySelector(".template-title")?.textContent?.trim() || "未命名";
				const selected = cards.find(isSelected);
				if (selected) {
					console.log(TAG, "默认推荐模板已选中:", nameOf(selected));
					return ok(`默认模板已选中: ${nameOf(selected)}`);
				}
				click(cards[0]);
				const done = await waitFor(() => isSelected(cards[0]) || null, 3e3);
				console.log(TAG, "已点击第一个模板:", nameOf(cards[0]), done ? "(已选中)" : "(未确认选中态)");
				return ok(`已选择模板: ${nameOf(cards[0])}`);
			}
			case "next": {
				const skipped = () => ({
					ok: true,
					skipped: true,
					message: "已在发布页，无需下一步"
				});
				if (isPubPage()) return skipped();
				const btn = await waitFor(() => {
					if (isPubPage()) return "pub";
					const b = findButton("下一步");
					return b && isEnabled(b) ? b : null;
				}, 15e3);
				if (btn === "pub") return skipped();
				if (!btn) return fail("未找到可用的\"下一步\"按钮");
				click(btn);
				console.log(TAG, "已点击\"下一步\"");
				return await waitFor(isPubPage, 2e4) ? ok("已进入发布页") : fail("点击下一步后未检测到发布页");
			}
			case "scanPublish": {
				let cands = collectPublishCandidates(true);
				let diagLists = null;
				if (!cands.some(isMainPublishCand) && isPubPage()) {
					scrollToBottom();
					await sleep(400);
					cands = collectPublishCandidates(true);
					if (!cands.some(isMainPublishCand)) diagLists = collectPublishDiagLists();
				}
				const confirmEl = findConfirmButton();
				if (confirmEl) markTarget(confirmEl, "confirm");
				const toast = Array.from(document.querySelectorAll("[class*=\"toast\"], [class*=\"message\"], [role=\"alert\"]")).map((el) => (el.textContent || "").trim()).find((t) => /失败|错误|不能为空|请填写|请输入|请先|请选择|至少|^请|内容需修改|违规|不符合|超出|超过/.test(t) && t.length < 80) || "";
				const facts = pubFacts();
				const hasNext = facts.hasNext;
				const hasTemplate = facts.hasTemplate;
				return {
					ok: true,
					message: "scan",
					url: location.href,
					readyState: document.readyState,
					facts,
					onPublishPage: isPubPage(),
					hasNext,
					hasTemplate,
					titleFound: !!findPublishTitle(),
					descFound: !!findPublishDesc(),
					success: isPublishSuccess(),
					generating: /图片生成中|正在生成|生成中，请稍后/.test(document.body?.innerText || ""),
					shadowBar: (() => {
						const host = document.querySelector("xhs-publish-btn");
						if (!host) return null;
						const r = host.getBoundingClientRect();
						return {
							submitText: host.getAttribute("submit-text") || "",
							disabled: host.getAttribute("submit-disabled") === "true",
							loading: host.getAttribute("submit-loading") === "true",
							visible: r.width > 0 && r.height > 0
						};
					})(),
					toast: toast.slice(0, 80),
					blocker: findBlocker(),
					confirm: confirmEl ? {
						text: norm(confirmEl.textContent),
						disabled: !isEnabled(confirmEl),
						tag: confirmEl.tagName,
						cls: (confirmEl.className?.toString?.() || "").slice(0, 80)
					} : null,
					candidates: cands.map(({ el, ...rest }) => ({
						...rest,
						outer: shortHtml(el, 260)
					})),
					bottomButtons: diagLists?.bottomButtons || [],
					publishWords: diagLists?.publishWords || [],
					bars: diagLists?.bars || [],
					scrollers: diagLists?.scrollers || []
				};
			}
			case "prepare": {
				const actions = [];
				const checkedOf = (node) => {
					const input = node.matches("input") ? node : node.querySelector("input[type=\"checkbox\"], input[type=\"radio\"]");
					if (input) return input.checked;
					return node.getAttribute("aria-checked") === "true" || /(^|[\s_-])(checked|selected|active)([\s_-]|$)/.test(node.className?.toString?.() || "");
				};
				const boxes = Array.from(document.querySelectorAll("input[type=\"checkbox\"], [role=\"checkbox\"], .d-checkbox"));
				for (const box of boxes) {
					const scope = box.closest("label, [class*=\"agree\"], [class*=\"protocol\"], [class*=\"declar\"]") || box.parentElement;
					if (!/同意|协议|声明|已阅读|公约|规范/.test((scope?.textContent || "").slice(0, 80))) continue;
					if (checkedOf(box)) continue;
					click(box.matches("input") ? box : box.querySelector("input") || box);
					actions.push(`勾选: ${(scope?.textContent || "").trim().slice(0, 20)}`);
					await sleep(200);
				}
				const radio = findByText("立即发布")[0]?.closest("label, .d-radio, [class*=\"radio\"]");
				if (radio && !checkedOf(radio)) {
					click(radio);
					actions.push("选中: 立即发布");
					await sleep(200);
				}
				return ok(actions.length ? actions.join(" / ") : "无需补选项");
			}
			case "clickCand": {
				if (payload.kind !== "confirm" && !isPubPage()) return failWithDiag("当前不是笔记发布页（疑似仍在长文编辑页），拒绝点击\"发布\"");
				const el = payload.kind === "confirm" ? document.querySelector(`[${TARGET_ATTR}="confirm"]`) : document.querySelector(`[${CAND_ATTR}="${payload.index}"]`);
				if (!el) return fail("未找到待点击元素（页面已变化）");
				markTarget(el, payload.kind === "confirm" ? "confirm" : "publish");
				const target = describeTarget(el, payload.kind === "confirm" ? "confirm" : "publish");
				click(el);
				console.log(TAG, `已合成点击 ${payload.kind || "publish"}:`, shortHtml(el, 200));
				return {
					...ok(`已点击 ${norm(el.textContent)}`),
					target
				};
			}
			case "markCand": {
				const el = document.querySelector(`[${CAND_ATTR}="${payload.index}"]`);
				if (!el) return fail("未找到待标记元素（页面已变化）");
				markTarget(el, "publish");
				return {
					...ok("已标记"),
					target: describeTarget(el, "publish")
				};
			}
			case "describe": {
				const el = document.querySelector(`[${CAND_ATTR}="${payload.index}"]`);
				if (!el) return fail("未找到元素");
				return {
					ok: true,
					message: "describe",
					outer: shortHtml(el, 500),
					parentOuter: shortHtml(el.parentElement, 700)
				};
			}
			default: return fail(`未知步骤: ${step}`);
		}
	};
	const result = await runStep();
	try {
		if (!result.facts) result.facts = pubFacts();
	} catch (e) {}
	return result;
}
var XHS_CREATOR_HOST = "creator.xiaohongshu.com";
var XHS_PUBLISH_URL_PREFIX = `https://${XHS_CREATOR_HOST}/publish/publish`;
var XHS_PUBLISH_DONE_URL_RE = /publish\/success|published=true|note-manager|creator\.xiaohongshu\.com\/(new\/)?home/;
var XHS_TAB_CLOSE_MIN_DELAY = 8e3;
var XHS_DEFAULT_TIMING = {
	initialDelay: 3e3,
	poll: 1e3,
	findTimeout: 9e4,
	quickRetry: 8e3,
	total: 6e4,
	stepRetryDelay: 2e3,
	nextRetryDelay: 4e3,
	goneMs: 8e3,
	activeEveryMs: 1e4
};
var LOG = "[COSE][小红书]";
/**
* 点击发布后的结果判定（纯函数）。
* success：URL 命中成功/管理页，或页面出现成功文案；
* failed：存在拦截类报错（errorText）；
* 「发布按钮消失」仅为辅助信号：必须持续 > goneMs(8s)、且无报错/确认弹窗/表单元素才算成功，
* 页面重渲染导致的短暂消失一律 pending。
*/
function evaluateXhsPublishOutcome({ url = "", successText = false, errorText = "", buttonGoneMs = 0, hasForm = false, hasConfirm = false, goneMs = XHS_DEFAULT_TIMING.goneMs } = {}) {
	if (XHS_PUBLISH_DONE_URL_RE.test(url)) return {
		status: "success",
		basis: `url: ${url}`
	};
	if (successText) return {
		status: "success",
		basis: "页面出现发布成功文案"
	};
	if (errorText) return {
		status: "failed",
		basis: `报错提示: ${errorText}`
	};
	if (buttonGoneMs > goneMs && !hasForm && !hasConfirm) return {
		status: "success",
		basis: `发布按钮持续消失 ${Math.round(buttonGoneMs / 1e3)}s`
	};
	return {
		status: "pending",
		basis: buttonGoneMs ? `按钮消失 ${buttonGoneMs}ms，未达确认条件` : "无成功信号"
	};
}
/**
* 发布后是否关闭标签页（纯函数）：未确认成功绝不关；确认成功（URL 命中成功/管理页或出现成功文案，
* 而非仅按钮消失）也至少延迟 8s；其余情况保留页面，由用户确认。
*/
function planXiaohongshuTabClose({ published = false, url = "", successText = false } = {}) {
	if (!published) return {
		close: false,
		delayMs: 0,
		reason: "未确认发布成功，保留标签页"
	};
	if (!XHS_PUBLISH_DONE_URL_RE.test(url) && !successText) return {
		close: false,
		delayMs: 0,
		reason: "成功依据不足（无成功页 URL/成功文案），保留标签页"
	};
	return {
		close: true,
		delayMs: XHS_TAB_CLOSE_MIN_DELAY,
		reason: "已确认发布成功，延迟关闭"
	};
}
var defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/**
* 「发布」候选打分（纯函数，候选由页面步骤 scanPublish 采集）。
* 不合格（非发布文案/不可见/侧栏顶栏/弹窗）返回 -Infinity；
* 「发布笔记」等非精确「发布」文案还需位于主表单/底部操作区、或 class 含 publish 才合格，且得分低于精确「发布」；
* class 含 publishBtn / publish-page-publish-btn、红色主按钮、在主表单/底部操作栏、靠下者优先。
*/
function scoreXiaohongshuPublishCandidate(c) {
	if (!c) return -Infinity;
	const text = normalizeXhsButtonText(c.text);
	if (!isXhsPublishButtonText(text)) return -Infinity;
	if (c.visible === false || c.inDialog || c.inSide) return -Infinity;
	const cls = String(c.cls || "");
	const strongCls = /publishBtn|publish-page-publish-btn|publish-btn/i.test(cls);
	const exact = text === "发布";
	if (!exact && Number(c.topRatio) < .25) return -Infinity;
	if (!exact && !(c.inForm || c.inBar || strongCls || Number(c.topRatio) > .6)) return -Infinity;
	let s = exact ? 2 : -2;
	if (c.tag === "BUTTON") s += 2;
	if (c.role === "button") s += 1;
	if (strongCls) s += 8;
	else if (/publish/i.test(cls)) s += 3;
	if (/(^|[\s_-])red([\s_-]|$)/.test(cls) || c.red) s += 4;
	if (/btn|button/i.test(cls)) s += 1;
	if (c.inForm) s += 2;
	if (c.inBar) s += 2;
	return s + (Number(c.topRatio) || 0);
}
/** 选出最佳「发布」按钮；返回 { best, scored }，best 可能是禁用态（由调用方判断）。 */
function pickXiaohongshuPublishCandidate(candidates) {
	const scored = (candidates || []).map((c) => ({
		c,
		score: scoreXiaohongshuPublishCandidate(c)
	})).filter((x) => x.score > -Infinity);
	if (!scored.length) return {
		best: null,
		scored
	};
	return {
		best: scored.reduce((b, x) => x.score > b.score ? x : b).c,
		scored
	};
}
/** 在普通候选之外兜底识别 <xhs-publish-btn> 的 closed shadow DOM「发布」按钮（需 CDP 点击）。 */
function pickXiaohongshuPublishTarget(scan) {
	const picked = pickXiaohongshuPublishCandidate(scan?.candidates);
	const bar = scan?.shadowBar;
	if (picked.best || !bar || bar.visible === false) return picked;
	const text = normalizeXhsButtonText(bar.submitText || "发布");
	if (!isXhsPublishButtonText(text)) return picked;
	return {
		...picked,
		best: {
			shadow: true,
			tag: "XHS-PUBLISH-BTN",
			text,
			index: -1,
			disabled: !!(bar.disabled || bar.loading)
		}
	};
}
function formatXiaohongshuCandidates(candidates, max = 10) {
	return (candidates || []).slice(0, max).map((c) => `${c.tag}.${String(c.cls || "").slice(0, 50)}"${c.text}"${c.disabled ? "(禁用)" : ""}${c.visible === false ? "(不可见)" : ""}${c.inDialog ? "(弹窗)" : ""}${c.inSide ? "(侧栏)" : ""}`).join(" ; ");
}
/** scanPublish 结果是否为笔记发布页：优先用页面事实按 isXhsPublishPage 重算。 */
function scanIsPublishPage(scan) {
	if (!scan) return false;
	return scan.facts ? isXhsPublishPage(scan.facts) : !!scan.onPublishPage;
}
/** 发布失败诊断（≤1500 字符）：URL、关键元素、候选清单、按钮及外层容器 outerHTML。 */
function buildXiaohongshuPublishDiag({ url, scan, outer, parentOuter, extra }) {
	const flags = scan ? `isPublishPage=${scanIsPublishPage(scan)} [${describeXhsPublishPage(scan.facts)}] 标题框=${scan.titleFound} 描述框=${scan.descFound} 下一步=${scan.hasNext} 模板=${scan.hasTemplate}` : "页面扫描失败";
	return [
		`URL: ${url || "未知"}`,
		flags,
		`候选: ${scan ? formatXiaohongshuCandidates(scan.candidates) || "无" : "无"}`,
		scan?.bottomButtons?.length ? `底部按钮: ${scan.bottomButtons.slice(0, 15).join(" ; ").slice(0, 450)}` : "",
		scan?.publishWords?.length ? `含发布: ${scan.publishWords.slice(0, 12).join(" ; ").slice(0, 350)}` : "",
		extra ? `附加: ${extra}` : "",
		outer ? `按钮: ${outer}` : "",
		parentOuter ? `容器: ${parentOuter}` : ""
	].filter(Boolean).join(" | ").slice(0, 1500);
}
/**
* 点击「下一步」后可能在新标签页打开发布页：从 tabs 中挑出应接管的 tab（纯函数）。
* 仅当 URL 以 creator.xiaohongshu.com/publish/publish 开头、openerTabId 为当前 tab、且不在 knownIds 中；
* about:blank / chrome:// / 空 URL 一律忽略。多个取 id 最大者。
*/
function chooseXiaohongshuTab({ currentTabId, tabs, knownIds }) {
	const known = knownIds || /* @__PURE__ */ new Set();
	const picked = (tabs || []).filter((t) => t && t.id !== void 0 && t.id !== currentTabId && !known.has(t.id)).filter((t) => t.openerTabId === currentTabId).filter((t) => String(t.url || "").startsWith(XHS_PUBLISH_URL_PREFIX)).sort((a, b) => b.id - a.id)[0];
	return picked ? picked.id : currentTabId;
}
/** 跟踪同步所用 tab；每个页面步骤前调用 refresh()，发现同域新 tab 就切换后续步骤过去。 */
function createXiaohongshuTabTracker(chrome, initialTabId, { waitForTab, addTabToSyncGroup, sleep }) {
	const known = /* @__PURE__ */ new Set([initialTabId]);
	const state = { tabId: initialTabId };
	const onCreated = (tab) => {
		if (tab?.id !== void 0 && tab.openerTabId === state.tabId) created.set(tab.id, tab);
	};
	const created = /* @__PURE__ */ new Map();
	chrome.tabs.onCreated?.addListener?.(onCreated);
	return {
		get tabId() {
			return state.tabId;
		},
		async init() {
			(await chrome.tabs.query?.({}).catch?.(() => []) || []).forEach((t) => known.add(t.id));
		},
		async refresh() {
			let tabs = [];
			try {
				tabs = await chrome.tabs.query?.({ url: `https://${XHS_CREATOR_HOST}/*` }) || [];
			} catch {
				tabs = [];
			}
			for (const [id, t] of created) {
				if (tabs.some((x) => x.id === id)) continue;
				const fresh = await chrome.tabs.get(id).catch(() => null);
				tabs.push({
					...t,
					...fresh || {},
					openerTabId: fresh?.openerTabId ?? t.openerTabId
				});
			}
			const from = state.tabId;
			const next = chooseXiaohongshuTab({
				currentTabId: from,
				tabs,
				knownIds: known
			});
			if (next === from) return false;
			const picked = tabs.find((t) => t.id === next);
			console.log(`${LOG} 切换标签页 from=${from} to=${next} url=${picked?.url || ""}`);
			known.add(next);
			created.delete(next);
			state.tabId = next;
			try {
				const t = await chrome.tabs.get(next);
				if (t?.windowId !== void 0) await addTabToSyncGroup?.(next, t.windowId);
			} catch (e) {}
			await chrome.tabs.update(next, { active: true }).catch(() => {});
			await waitForTab?.(next);
			await sleep(1500);
			return true;
		},
		/** 把当前 tab 保持在前台（失败后停留供用户手动处理）。 */
		async keepForeground() {
			const t = await chrome.tabs.get(state.tabId).catch(() => null);
			await chrome.tabs.update(state.tabId, { active: true }).catch(() => {});
			if (t?.windowId !== void 0) await chrome.windows?.update?.(t.windowId, { focused: true })?.catch?.(() => {});
		},
		dispose() {
			chrome.tabs.onCreated?.removeListener?.(onCreated);
		}
	};
}
async function runXiaohongshuStep(chrome, tabId, step, payload, { retries = 2, retryDelay = XHS_DEFAULT_TIMING.stepRetryDelay } = {}) {
	let lastError = null;
	for (let attempt = 0; attempt < retries; attempt++) {
		try {
			const result = (await chrome.scripting.executeScript({
				target: { tabId },
				func: xiaohongshuPageStep,
				args: [step, payload],
				world: "MAIN"
			}))?.[0]?.result;
			if (result) return result;
			lastError = /* @__PURE__ */ new Error("脚本无返回值");
		} catch (e) {
			lastError = e;
			console.log(`[COSE] 小红书步骤 ${step} 执行异常:`, e.message);
		}
		await new Promise((resolve) => setTimeout(resolve, retryDelay));
	}
	return {
		ok: false,
		message: lastError?.message || "步骤执行失败"
	};
}
/** 附着 debugger 执行 fn(send)；已被占用则复用且不负责 detach。helpers.withDebugger 存在时委托给它。 */
async function withXiaohongshuDebugger(chrome, tabId, fn, helpers) {
	if (typeof helpers?.withDebugger === "function") {
		try {
			await chrome?.tabs?.update?.(tabId, { active: true })?.catch?.(() => {});
		} catch {}
		try {
			return await helpers.withDebugger(tabId, fn);
		} catch (e) {
			console.warn("[COSE][小红书] debugger 操作失败:", e?.message || e);
			return {
				ok: false,
				reason: e?.message || String(e)
			};
		}
	}
	if (!chrome?.debugger?.attach || !chrome.debugger.sendCommand) return {
		ok: false,
		reason: "chrome.debugger 不可用"
	};
	const debuggee = { tabId };
	let attachedByUs = false;
	const send = (method, params) => chrome.debugger.sendCommand(debuggee, method, params);
	try {
		await chrome.tabs.update(tabId, { active: true }).catch(() => {});
		try {
			await chrome.debugger.attach(debuggee, "1.3");
			attachedByUs = true;
		} catch (e) {
			if (!/already attached/i.test(e?.message || "")) throw e;
		}
		await send("Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => {});
		return await fn(send);
	} catch (e) {
		console.warn("[COSE][小红书] debugger 操作失败:", e?.message || e);
		return {
			ok: false,
			reason: e?.message || String(e)
		};
	} finally {
		if (attachedByUs) await chrome.debugger.detach(debuggee).catch(() => {});
	}
}
/**
* paste 校验失败时的降级：chrome.debugger + Input.insertText 产生 isTrusted 输入。
* 目标元素由页面步骤用 data-cose-xhs-target 标记；运行在 service worker。
*/
async function typeViaDebugger(chrome, tabId, kind, text, helpers) {
	return !!(await withXiaohongshuDebugger(chrome, tabId, async (send) => {
		if (!(await send("Runtime.evaluate", {
			returnByValue: true,
			expression: `(() => {
        const el = document.querySelector('[${XHS_TARGET_ATTR}="${kind}"]')
        if (!el) return false
        el.scrollIntoView({ block: 'center' })
        el.focus()
        if (el.select) el.select()
        else {
          const range = document.createRange()
          range.selectNodeContents(el)
          const sel = getSelection()
          sel.removeAllRanges()
          sel.addRange(range)
        }
        return true
      })()`
		}))?.result?.value) return {
			ok: false,
			reason: "未找到标记元素"
		};
		await send("Input.insertText", { text });
		return { ok: true };
	}, helpers)).ok;
}
/**
* 点击 <xhs-publish-btn> closed shadow root 内的红色「发布」按钮：
* DOM.getDocument({pierce:true}) 可穿透 closed shadow root，取 BoxModel 中心后发送真实鼠标事件。
*/
async function trustedClickShadowPublish(chrome, tabId, helpers) {
	return withXiaohongshuDebugger(chrome, tabId, async (send) => {
		const { root } = await send("DOM.getDocument", {
			depth: -1,
			pierce: true
		});
		const walk = (node, pred) => {
			if (!node) return null;
			if (pred(node)) return node;
			const kids = [
				...node.shadowRoots || [],
				...node.children || [],
				...node.contentDocument ? [node.contentDocument] : []
			];
			for (const k of kids) {
				const hit = walk(k, pred);
				if (hit) return hit;
			}
			return null;
		};
		const host = walk(root, (n) => n.nodeName === "XHS-PUBLISH-BTN");
		if (!host) return {
			ok: false,
			reason: "未找到 xhs-publish-btn"
		};
		const shadow = host.shadowRoots?.[0];
		if (!shadow) return {
			ok: false,
			reason: "xhs-publish-btn 无 shadowRoot"
		};
		const isButton = (n) => n.nodeName === "BUTTON";
		const btnText = (n) => walk(n, (c) => c.nodeType === 3 && c.nodeValue)?.nodeValue?.trim() || "";
		const btn = walk(shadow, (n) => isButton(n) && /bg-red/.test((n.attributes || []).join(" "))) || walk(shadow, (n) => isButton(n) && btnText(n) === "发布");
		if (!btn) return {
			ok: false,
			reason: "shadow 内未找到发布按钮"
		};
		await send("DOM.scrollIntoViewIfNeeded", { nodeId: btn.nodeId }).catch(() => {});
		const { model } = await send("DOM.getBoxModel", { nodeId: btn.nodeId });
		const q = model?.content;
		if (!q || q.length < 8) return {
			ok: false,
			reason: "无法获取按钮坐标"
		};
		const x = (q[0] + q[2] + q[4] + q[6]) / 4;
		const y = (q[1] + q[3] + q[5] + q[7]) / 4;
		const mouse = {
			x,
			y,
			button: "left",
			clickCount: 1
		};
		await send("Input.dispatchMouseEvent", {
			type: "mouseMoved",
			x,
			y
		});
		await send("Input.dispatchMouseEvent", {
			...mouse,
			type: "mousePressed",
			buttons: 1
		});
		await send("Input.dispatchMouseEvent", {
			...mouse,
			type: "mouseReleased",
			buttons: 0
		});
		await new Promise((resolve) => setTimeout(resolve, 300));
		return {
			ok: true,
			x: Math.round(x),
			y: Math.round(y)
		};
	}, helpers);
}
/** 可信鼠标点击（isTrusted）：scrollIntoView 后取中心坐标，mouseMoved → mousePressed → mouseReleased。 */
async function trustedClickViaDebugger(chrome, tabId, kind, helpers) {
	return withXiaohongshuDebugger(chrome, tabId, async (send) => {
		const pos = (await send("Runtime.evaluate", {
			returnByValue: true,
			expression: `(() => {
        const el = document.querySelector('[${XHS_TARGET_ATTR}="${kind}"]')
        if (!el) return null
        el.scrollIntoView({ block: 'center' })
        const r = el.getBoundingClientRect()
        return r.width && r.height ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null
      })()`
		}))?.result?.value;
		if (!pos) return {
			ok: false,
			reason: "未找到标记元素或元素不可见"
		};
		const mouse = {
			x: pos.x,
			y: pos.y,
			button: "left",
			clickCount: 1
		};
		await send("Input.dispatchMouseEvent", {
			type: "mouseMoved",
			x: pos.x,
			y: pos.y
		});
		await send("Input.dispatchMouseEvent", {
			...mouse,
			type: "mousePressed",
			buttons: 1
		});
		await send("Input.dispatchMouseEvent", {
			...mouse,
			type: "mouseReleased",
			buttons: 0
		});
		await new Promise((resolve) => setTimeout(resolve, 300));
		return { ok: true };
	}, helpers);
}
/** 发布页输入步骤：页面内 paste 方案失败（回读不一致）时降级到 debugger，再回读校验。 */
async function runXiaohongshuTypedStep(chrome, tabId, step, kind, text, payload, stepOpts, helpers) {
	let result = await runXiaohongshuStep(chrome, tabId, step, payload, stepOpts);
	if (result.ok || !result.fallback) return result;
	console.warn("[COSE][小红书] paste 方案校验失败，降级 debugger Input.insertText:", result.diag);
	if (!await typeViaDebugger(chrome, tabId, kind, text, helpers)) return {
		...result,
		message: `${result.message}；debugger 降级不可用或失败`
	};
	await new Promise((resolve) => setTimeout(resolve, 500));
	const verified = await runXiaohongshuStep(chrome, tabId, "verify", {
		kind,
		text
	}, stepOpts);
	return verified.ok ? {
		ok: true,
		message: `${kind === "title" ? "标题" : "简介"}已填充(debugger)`
	} : verified;
}
/**
* 发布页点击「发布」：扫描候选 → 打分选择 → 必要时补选必填项 → 合成点击 →
* 8s 无变化则可信点击重试一次 → 处理确认弹窗 → 判定成功。结果必须如实（点不到/未确认即 ok:false）。
*/
async function runXiaohongshuPublish(chrome, tracker, { sleep, timing, diag: sessionDiag = getDiag(), helpers }) {
	const step = (id, payload = {}, opts = { retries: 1 }) => runXiaohongshuStep(chrome, tracker.tabId, id, payload, {
		...opts,
		retryDelay: timing.stepRetryDelay
	});
	const currentUrl = async () => (await chrome.tabs.get(tracker.tabId).catch(() => null))?.url || "";
	const scan = async () => {
		const run = async () => {
			await tracker.refresh();
			return step("scanPublish");
		};
		let timer;
		const timeout = new Promise((resolve) => {
			timer = setTimeout(() => resolve({
				ok: false,
				message: "页面扫描超时(20s)"
			}), 2e4);
		});
		try {
			return await Promise.race([run(), timeout]);
		} finally {
			clearTimeout(timer);
		}
	};
	const failWith = async (message, lastScan, pickedBest) => {
		let outer = "";
		let parentOuter = "";
		if (lastScan?.ok && pickedBest && pickedBest.index >= 0) {
			const d = await step("describe", { index: pickedBest.index });
			if (d.ok) ({outer, parentOuter} = d);
		}
		const url = lastScan?.url || await currentUrl();
		const diag = buildXiaohongshuPublishDiag({
			url,
			scan: lastScan?.ok ? lastScan : null,
			outer,
			parentOuter,
			extra: lastScan?.ok ? "" : lastScan?.message
		});
		const pubPage = !!lastScan?.ok && scanIsPublishPage(lastScan);
		console.warn(`${LOG} publish failed url=${url} isPublishPage=${pubPage}`, message, diag);
		await sessionDiag.snapshot("failure:publish", tracker.tabId);
		await sessionDiag.screenshot("failure:publish", tracker.tabId);
		return {
			ok: false,
			message,
			diag,
			reachedPublishPage: pubPage,
			isPublishPage: pubPage
		};
	};
	let last = null;
	let pick = { best: null };
	let prepared = false;
	const findDeadline = Date.now() + timing.findTimeout;
	let findLogAt = 0;
	while (Date.now() < findDeadline) {
		await chrome.tabs.update(tracker.tabId, { active: true }).catch(() => {});
		last = await scan();
		if (Date.now() - findLogAt >= 5e3) {
			findLogAt = Date.now();
			console.log(`${LOG} 查找发布按钮 ok=${last.ok} msg=${last.message || ""} generating=${!!last.generating} isPublishPage=${last.ok ? scanIsPublishPage(last) : "n/a"} 候选: ${formatXiaohongshuCandidates(last.candidates)} | 底部按钮: ${(last.bottomButtons || []).join(" ; ")} | 含发布: ${(last.publishWords || []).join(" ; ")} | 固定栏: ${(last.bars || []).join(" ## ")} | 滚动容器: ${(last.scrollers || []).join(" ; ")}`);
		}
		if (last.ok) {
			if (last.success && XHS_PUBLISH_DONE_URL_RE.test(last.url || "")) return {
				ok: true,
				message: "发布成功",
				basis: `url: ${last.url}`,
				url: last.url
			};
			if (!scanIsPublishPage(last)) {
				pick = { best: null };
				await sleep(timing.poll);
				continue;
			}
			pick = pickXiaohongshuPublishTarget(last);
			if (last.generating) {
				await chrome.tabs.update(tracker.tabId, { active: true }).catch(() => {});
				await sleep(timing.poll);
				continue;
			}
			if (pick.best && !pick.best.disabled) break;
			if (pick.best && !prepared) {
				prepared = true;
				const p = await step("prepare");
				console.log("[COSE][小红书] 按钮禁用，尝试补选必填项:", p.message);
			}
		}
		await sleep(timing.poll);
	}
	console.log(`${LOG} 发布步骤开始 url=${last?.url} isPublishPage=${last?.ok ? scanIsPublishPage(last) : "n/a"}`, describeXhsPublishPage(last?.facts), "| 候选:", formatXiaohongshuCandidates(last?.candidates));
	if (!last?.ok || !scanIsPublishPage(last)) return failWith("当前不是笔记发布页（疑似仍在长文编辑页），未点击\"发布\"", last, null);
	if (!pick.best) return failWith("未找到\"发布\"按钮", last, null);
	if (pick.best.disabled) return failWith("\"发布\"按钮一直为禁用状态（标题/正文/必填项可能未通过校验）", last, pick.best);
	const startUrl = last.url;
	sessionDiag.step("xhs:publish-before-click", "info", {
		url: last.url,
		bestCandidate: pick.best,
		candidates: formatXiaohongshuCandidates(last.candidates),
		toast: last.toast,
		blocker: last.blocker
	});
	await sessionDiag.snapshot("before-publish", tracker.tabId);
	await sessionDiag.screenshot("before-publish", tracker.tabId);
	let trustedTried = false;
	if (pick.best.shadow) {
		const t = await trustedClickShadowPublish(chrome, tracker.tabId, helpers);
		console.log(`${LOG} shadow DOM 发布按钮可信点击:`, JSON.stringify(t));
		sessionDiag.recordClick(tracker.tabId, "publish", {
			tag: "XHS-PUBLISH-BTN",
			text: "发布",
			method: `可信点击(CDP shadow DOM) ${t.ok ? "已发送" : "失败: " + t.reason}`
		});
		if (!t.ok) return failWith(`点击"发布"失败(shadow): ${t.reason}`, last, pick.best);
	} else {
		const clicked = await step("clickCand", {
			index: pick.best.index,
			kind: "publish"
		});
		if (!clicked.ok) return failWith(`点击"发布"失败: ${clicked.message}`, last, pick.best);
		sessionDiag.recordClick(tracker.tabId, "publish", {
			...clicked.target,
			method: "合成事件(pointer/mouse 事件序列 + click, isTrusted=false)"
		});
	}
	let clickedAt = Date.now();
	const publishClickedAt = clickedAt;
	let confirmClicks = 0;
	let goneSince = 0;
	let toast = "";
	let toastAt = 0;
	let lastActiveAt = 0;
	let lastLogAt = 0;
	const waited = () => Math.round((Date.now() - publishClickedAt) / 1e3);
	const succeed = (message, basis, url, successText = false) => {
		console.log(`${LOG} 点击发布 → 等待成功信号 ${waited()}s → 判定依据: ${basis}`);
		return {
			ok: true,
			message,
			basis,
			url,
			successText
		};
	};
	console.log(`${LOG} 已点击发布，等待成功信号（最长 ${Math.round(timing.total / 1e3)}s）`);
	const deadline = Date.now() + timing.total;
	while (Date.now() < deadline) {
		await sleep(timing.poll);
		if (Date.now() - lastActiveAt >= timing.activeEveryMs) {
			lastActiveAt = Date.now();
			await chrome.tabs.update(tracker.tabId, { active: true }).catch(() => {});
			await chrome.runtime?.getPlatformInfo?.()?.catch?.(() => {});
		}
		const s = await scan();
		const url = await currentUrl();
		if (!s.ok) {
			const outcome = evaluateXhsPublishOutcome({ url });
			if (outcome.status === "success") return succeed("发布成功（根据跳转地址判断）", outcome.basis, url);
			continue;
		}
		last = s;
		const facts = s.facts || {};
		const hasForm = !!(facts.hasNoteTitle || facts.hasDesc || facts.hasLongTitle || facts.hasLongEditor);
		if (s.blocker) return failWith(`点击发布后页面弹窗拦截: ${s.blocker}`, s, null);
		if (s.confirm && !s.confirm.disabled && !XHS_PUBLISH_DONE_URL_RE.test(url)) {
			confirmClicks++;
			const r = await step("clickCand", { kind: "confirm" });
			console.log(`${LOG} 发布确认弹窗:`, s.confirm.text, r.message);
			if (r.target) sessionDiag.recordClick(tracker.tabId, "confirm", {
				...r.target,
				method: "合成事件(isTrusted=false)"
			});
			if (confirmClicks >= 3) await trustedClickViaDebugger(chrome, tracker.tabId, "confirm", helpers);
			clickedAt = Date.now();
			goneSince = 0;
			continue;
		}
		const p = pickXiaohongshuPublishTarget(s);
		const anyPublishBtn = !!p.best || s.candidates.some((c) => isXhsPublishButtonText(c.text) && c.visible !== false && !c.inSide);
		if (!p.best && !anyPublishBtn && !s.confirm) goneSince ||= Date.now();
		else goneSince = 0;
		if (s.toast && s.toast !== toast) {
			toast = s.toast;
			toastAt = Date.now();
		}
		const errorText = toast && Date.now() - toastAt > 3e3 ? toast : "";
		const outcome = evaluateXhsPublishOutcome({
			url,
			successText: !!s.success,
			errorText,
			buttonGoneMs: goneSince ? Date.now() - goneSince : 0,
			hasForm,
			hasConfirm: !!s.confirm,
			goneMs: timing.goneMs
		});
		if (Date.now() - lastLogAt >= 5e3) {
			lastLogAt = Date.now();
			console.log(`${LOG} 等待成功信号 ${waited()}s url=${url} 判定=${outcome.status}(${outcome.basis})`);
		}
		if (outcome.status === "success") return succeed(`发布成功（${outcome.basis}）`, outcome.basis, url, !!s.success);
		if (outcome.status === "failed") return failWith(`点击发布后页面提示: ${toast}`, s, p.best);
		if (!trustedTried && !toast && p.best && !p.best.disabled && scanIsPublishPage(s) && s.url === startUrl && Date.now() - clickedAt > timing.quickRetry) {
			trustedTried = true;
			const marked = p.best.shadow ? {} : await step("markCand", { index: p.best.index });
			const t = p.best.shadow ? await trustedClickShadowPublish(chrome, tracker.tabId, helpers) : await trustedClickViaDebugger(chrome, tracker.tabId, "publish", helpers);
			console.log("[COSE][小红书] 合成点击无反应，可信点击重试:", t.ok ? "已发送" : t.reason);
			clickedAt = Date.now();
			sessionDiag.recordClick(tracker.tabId, "publish", {
				...marked.target,
				clickedAt,
				method: `可信点击(CDP Input.dispatchMouseEvent, isTrusted=true) ${t.ok ? "已发送" : "失败: " + t.reason}`
			});
		}
	}
	const p = pickXiaohongshuPublishTarget(last);
	return {
		...await failWith(toast ? `未检测到发布成功，页面提示: ${toast}；请在小红书页面确认是否发布成功` : "点击发布后未检测到成功信号（URL 跳转/成功文案）；请在小红书页面确认是否发布成功", last, p.best),
		unconfirmed: true
	};
}
var XIAOHONGSHU_STEPS = [
	{
		id: "enter",
		label: "进入长文编辑器",
		abortOnFail: true
	},
	{
		id: "fill",
		label: "填充标题正文",
		abortOnFail: true
	},
	{
		id: "format",
		label: "一键排版"
	},
	{
		id: "template",
		label: "选择排版模板"
	},
	{
		id: "next",
		label: "下一步",
		gate: true
	},
	{
		id: "pubTitle",
		label: "发布页填标题"
	},
	{
		id: "pubDesc",
		label: "发布页填简介"
	},
	{
		id: "publish",
		label: "点击发布"
	}
];
/**
* 小红书同步处理器：填充 → 一键排版 → 默认模板 → 下一步 → 补填标题/简介 → 发布
* format/template 失败可继续；「下一步」必须确认到达笔记发布页（isXhsPublishPage）才会进入发布，绝不在长文编辑页点「发布」。
* @param {object} tab - Chrome tab 对象
* @param {object} content - 内容对象 { title, body, markdown, wechatHtml, desc, skipPublish }
* @param {object} helpers - { chrome, waitForTab, addTabToSyncGroup, timing?, sleep?, withDebugger? }
* @returns {Promise<{success: boolean, message: string, tabId: number, published: boolean, steps: object}>}
*/
async function syncXiaohongshuContent(tab, content, helpers) {
	const { chrome, waitForTab, addTabToSyncGroup } = helpers;
	const diag = getDiag(helpers);
	const sleep = helpers.sleep || defaultSleep;
	const timing = {
		...XHS_DEFAULT_TIMING,
		...helpers.timing || {}
	};
	await waitForTab(tab.id);
	await sleep(timing.initialDelay);
	await diag.snapshot("enter-page", tab.id);
	const html = content.wechatHtml || content.body || "";
	const pubTitle = truncateXiaohongshuTitle(content.title);
	const pubDesc = buildXiaohongshuDesc(content.desc, html, content.title);
	const payload = {
		title: content.title,
		html,
		pubTitle,
		pubDesc
	};
	console.log("[COSE][小红书] HTML 内容长度:", html.length, "发布页标题:", pubTitle, "简介字数:", Array.from(pubDesc).length);
	const tracker = createXiaohongshuTabTracker(chrome, tab.id, {
		waitForTab,
		addTabToSyncGroup,
		sleep
	});
	await tracker.init();
	try {
		return await runXiaohongshuFlow({
			chrome,
			tracker,
			content,
			payload,
			pubTitle,
			pubDesc,
			sleep,
			timing,
			diag,
			helpers
		});
	} finally {
		tracker.dispose();
	}
}
var summarizeXhsSteps = (steps) => XIAOHONGSHU_STEPS.filter((s) => steps[s.id]).map((s) => `${s.id}:${steps[s.id].ok ? "ok" : "failed"}`).join(" ");
/** 「下一步」后未进发布页时，根据页面事实判断实际停在哪一步。 */
function xhsStoppedStepLabel(facts) {
	if (facts?.hasFormat && !facts.hasNext && !facts.hasTemplate) return "一键排版";
	if (facts?.hasTemplate && !facts.hasNext) return "选择排版模板";
	return "下一步";
}
/**
* 「下一步」门禁：点击后必须扫描确认已到达笔记发布页（isXhsPublishPage 为真）才算成功；
* 失败则等待后再点一次「下一步」，仍失败则返回 ok:false（调用方停在当前页）。
*/
async function enterXiaohongshuPublishPage({ chrome, tracker, payload, sleep, timing, stepOpts }) {
	let result = {
		ok: false,
		message: "未执行"
	};
	let scan = null;
	for (let attempt = 0; attempt < 2; attempt++) {
		if (attempt) {
			console.log(`${LOG} 未到达发布页，${timing.nextRetryDelay}ms 后重试点击"下一步"`);
			await sleep(timing.nextRetryDelay);
		}
		await tracker.refresh();
		result = await runXiaohongshuStep(chrome, tracker.tabId, "next", payload, stepOpts);
		await tracker.refresh();
		scan = await runXiaohongshuStep(chrome, tracker.tabId, "scanPublish", {}, {
			retries: 2,
			...stepOpts
		});
		if (scan.ok && scanIsPublishPage(scan)) {
			const skipped = !!result.skipped || !result.ok;
			return {
				ok: true,
				skipped,
				message: skipped ? "已在发布页，无需下一步" : result.message || "已进入发布页",
				facts: scan.facts
			};
		}
	}
	const facts = scan?.ok ? scan.facts : null;
	return {
		ok: false,
		message: `未能进入发布页：停在「${xhsStoppedStepLabel(facts)}」步骤（${result.message}）`,
		facts,
		gateFailed: true
	};
}
async function runXiaohongshuFlow({ chrome, tracker, content, payload, pubTitle, pubDesc, sleep, timing, diag: sessionDiag = getDiag(), helpers }) {
	const steps = {};
	const warnings = [];
	const stepOpts = { retryDelay: timing.stepRetryDelay };
	let failed = null;
	let lastFacts = null;
	let lastUrl = "";
	for (const { id, label, abortOnFail, gate } of XIAOHONGSHU_STEPS) {
		if (content.skipPublish && id === "next") return {
			success: true,
			published: false,
			message: "已填充并排版到小红书（draft 模式，未发布）",
			tabId: tracker.tabId,
			steps
		};
		let result;
		try {
			await tracker.refresh();
			const tabId = tracker.tabId;
			if (id === "publish") result = await runXiaohongshuPublish(chrome, tracker, {
				sleep,
				timing,
				diag: sessionDiag,
				helpers
			});
			else if (gate) result = await enterXiaohongshuPublishPage({
				chrome,
				tracker,
				payload,
				sleep,
				timing,
				stepOpts
			});
			else if (id === "pubTitle" && pubTitle) result = await runXiaohongshuTypedStep(chrome, tabId, id, "title", pubTitle, payload, stepOpts, helpers);
			else if (id === "pubDesc") result = await runXiaohongshuTypedStep(chrome, tabId, id, "desc", pubDesc, payload, stepOpts, helpers);
			else result = await runXiaohongshuStep(chrome, tabId, id, payload, stepOpts);
		} catch (e) {
			result = {
				ok: false,
				message: `步骤异常: ${e?.message || e}`
			};
		}
		const tabNow = await chrome.tabs.get(tracker.tabId).catch(() => null);
		result.url = tabNow?.url || "";
		lastUrl = result.url || lastUrl;
		if (result.facts) lastFacts = result.facts;
		steps[id] = result;
		{
			const { candidates, bottomButtons, publishWords, ...brief } = result;
			sessionDiag.step(`xhs:${id}`, result.ok ? "ok" : "failed", brief);
		}
		const isPub = result.facts ? isXhsPublishPage(result.facts) : result.isPublishPage === void 0 ? "n/a" : result.isPublishPage;
		console.log(`${LOG} ${id} ${result.ok ? "ok" : "failed"} url=${result.url} isPublishPage=${isPub} tab=${tracker.tabId}`, result.message, result.facts ? `| ${describeXhsPublishPage(result.facts)}` : "", result.diag ? `\n诊断: ${result.diag}` : "");
		if (!result.ok) {
			if (id === "publish" || gate || abortOnFail) {
				failed = {
					id,
					label,
					message: result.message,
					reachedPublishPage: result.reachedPublishPage,
					unconfirmed: !!result.unconfirmed,
					gate: !!gate
				};
				break;
			}
			warnings.push(`${label}: ${result.message}`);
		}
		if (id === "fill") await sleep(800);
	}
	if (failed && failed.id !== "publish") await sessionDiag.snapshot(`failure:${failed.id}`, tracker.tabId);
	const warnText = warnings.length ? `（部分步骤未完成: ${warnings.join("；")}）` : "";
	if (!failed) {
		const pub = steps.publish || {};
		const tabClose = planXiaohongshuTabClose({
			published: true,
			url: pub.url,
			successText: pub.successText
		});
		await sessionDiag.snapshot("end:after-publish", tracker.tabId);
		console.log(`${LOG} 保留标签页 tabId=${tracker.tabId} 原因=扩展不自动关闭小红书页（${tabClose.reason}，最早可关 ${tabClose.delayMs}ms 后）`);
		return {
			success: true,
			published: true,
			message: `已发布到小红书${warnText}`,
			tabId: tracker.tabId,
			tabClose,
			steps
		};
	}
	console.log(`${LOG} 保留标签页 tabId=${tracker.tabId} 原因=未确认发布成功/步骤失败（${failed.id}）`);
	await tracker.keepForeground();
	const contentFilled = !!steps.fill?.ok;
	const diag = `URL: ${lastUrl || "未知"}; 步骤: ${summarizeXhsSteps(steps)}; 发布页条件: ${describeXhsPublishPage(lastFacts)}`;
	console.warn(`${LOG} 同步失败 ${failed.id}: ${failed.message} | ${diag}`);
	let message;
	if (!contentFilled) message = `小红书「${failed.label}」失败: ${failed.message}`;
	else if (failed.gate) message = `${failed.message}，请在小红书页面手动继续`;
	else if (failed.id === "publish" && failed.unconfirmed) message = failed.message;
	else if (failed.id === "publish" && failed.reachedPublishPage) message = `已到发布页，请手动点击发布（${failed.message}）`;
	else if (failed.id === "publish") message = `未能进入发布页：停在「${failed.label}」步骤（${failed.message}），请在小红书页面手动继续`;
	else message = `已填充到小红书，但「${failed.label}」未完成: ${failed.message}，请在页面手动继续`;
	return {
		success: false,
		published: false,
		filled: contentFilled,
		message: `${message} [${diag}]`.slice(0, 700),
		diag,
		tabId: tracker.tabId,
		steps
	};
}
//#endregion
//#region ../../packages/core/src/platforms/bilibili.js
var BilibiliPlatform = {
	id: "bilibili",
	name: "Bilibili",
	icon: "https://www.bilibili.com/favicon.ico",
	url: "https://member.bilibili.com",
	publishUrl: "https://member.bilibili.com/york/read-editor",
	title: "B站专栏",
	type: "bilibili"
};
var BILIBILI_TITLE_MIN_KEEP = 8;
var TRAILING_JUNK_RE = /[\s，,。.、；;：:|｜\-—–·~～!！?？"'“”‘’《「『([（【]+$/;
var TRAILING_BRACKET_RE = /\s*[（(【[][^（(【[）)】\]]*[）)】\]]\s*$/;
var SUBTITLE_SEPARATORS = [
	"——",
	"—",
	"：",
	":",
	"｜",
	"|",
	" - ",
	" – "
];
var OPEN_BRACKETS = "（(【[《「『";
var CLOSE_BRACKETS = "）)】]》」』";
var len = (s) => Array.from(s).length;
function cleanTail(s) {
	let out = s;
	for (;;) {
		const next = out.replace(TRAILING_JUNK_RE, "");
		if (next === out) return out;
		out = next;
	}
}
function dropUnclosedBracket(s) {
	const chars = Array.from(s);
	const stack = [];
	chars.forEach((ch, i) => {
		if (OPEN_BRACKETS.includes(ch)) stack.push(i);
		else if (CLOSE_BRACKETS.includes(ch)) stack.pop();
	});
	if (!stack.length) return s;
	const cut = stack[0];
	return cut >= 2 ? chars.slice(0, cut).join("") : s;
}
/**
* 将标题压缩到 max 个码点以内：
* 1) 先去末尾括号后缀；2) 再去最后一段副标题（—— ： | 之后）；3) 最后硬截断并清理残缺标点。
* 前两步仅在剩余内容 ≥ BILIBILI_TITLE_MIN_KEEP 字时采用，避免只剩几个字。
*/
function truncateBilibiliTitle(title, max = 40) {
	const limit = Math.max(1, Math.floor(Number(max)) || 40);
	let t = String(title ?? "").replace(/\s+/g, " ").trim();
	if (len(t) <= limit) return t;
	const minKeep = Math.min(BILIBILI_TITLE_MIN_KEEP, limit);
	for (let guard = 0; guard < 5 && len(t) > limit; guard++) {
		const next = cleanTail(t.replace(TRAILING_BRACKET_RE, ""));
		if (next === t || len(next) < minKeep) break;
		t = next;
	}
	for (let guard = 0; guard < 5 && len(t) > limit; guard++) {
		let cutAt = -1;
		for (const sep of SUBTITLE_SEPARATORS) cutAt = Math.max(cutAt, t.lastIndexOf(sep));
		if (cutAt < 0) break;
		const next = cleanTail(t.slice(0, cutAt));
		if (len(next) < minKeep) break;
		t = next;
	}
	if (len(t) > limit) {
		t = Array.from(t).slice(0, limit).join("");
		t = cleanTail(dropUnclosedBracket(t));
		if (!t) t = Array.from(String(title).trim()).slice(0, limit).join("");
	}
	return t;
}
function resolveBilibiliTitleMax(maxlengthAttr, fallback = 40) {
	const n = parseInt(maxlengthAttr, 10);
	return Number.isFinite(n) && n > 0 ? n : fallback;
}
function shortenBilibiliTitle(title, by = 3) {
	const t = String(title ?? "");
	return truncateBilibiliTitle(t, Math.max(4, len(t) - by));
}
function buildBilibiliTitleFallbacks(title, steps = [4, 8]) {
	const out = [];
	let prev = String(title ?? "");
	for (const by of steps) {
		const next = shortenBilibiliTitle(title, by);
		if (next && next !== prev && len(next) < len(prev)) {
			out.push(next);
			prev = next;
		}
	}
	return out;
}
async function bilibiliTitleStepInPage(title, waitMs = 0) {
	const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
	const find = () => document.querySelector("textarea.title-input__inner") || document.querySelector("textarea[placeholder*=\"标题\"]") || document.querySelector("textarea");
	let input = find();
	const start = Date.now();
	while (!input && Date.now() - start < waitMs) {
		await sleep(200);
		input = find();
	}
	if (!input) return {
		found: false,
		maxlength: null,
		value: "",
		warn: ""
	};
	const maxlength = input.getAttribute("maxlength") || input.maxLength;
	const maxNum = parseInt(maxlength, 10);
	if (title == null) return {
		found: true,
		maxlength: maxNum > 0 ? maxNum : null,
		value: input.value,
		warn: ""
	};
	input.focus();
	Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(input, title);
	input.dispatchEvent(new Event("input", { bubbles: true }));
	input.dispatchEvent(new Event("change", { bubbles: true }));
	await sleep(400);
	const WARN_RE = /标题.{0,8}(过长|太长|超出|超过)|超出.{0,6}(字|限制)|字数.{0,6}(超|限|多)/;
	const visible = (el) => {
		const r = el.getBoundingClientRect();
		return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden";
	};
	let warn = "";
	const scopes = [
		input.parentElement,
		input.parentElement && input.parentElement.parentElement,
		document
	];
	for (const scope of scopes) {
		if (!scope) continue;
		const nodes = scope.querySelectorAll("[role=alert],[class*=error],[class*=warn],[class*=tip],[class*=toast],[class*=Toast],[class*=message],[class*=limit],[class*=count]");
		for (const n of nodes) {
			const text = (n.textContent || "").trim();
			if (text && text.length < 120 && WARN_RE.test(text) && visible(n)) {
				warn = text;
				break;
			}
		}
		if (warn) break;
	}
	return {
		found: true,
		maxlength: maxNum > 0 ? maxNum : null,
		value: input.value,
		warn
	};
}
/**
* B站专栏同步：Tiptap/UEditor 填正文、标题按上限截断、存草稿，再按需发布。
* @param {object} tab
* @param {object} content - { title, body, wechatHtml, skipPublish }
* @param {object} helpers - { chrome?, waitForTab? }
*/
async function syncBilibiliContent(tab, content, helpers) {
	if (helpers?.waitForTab) await helpers.waitForTab(tab.id);
	const chromeApi = helpers?.chrome || globalThis.chrome;
	const htmlContent = content.wechatHtml || content.body;
	console.log("[COSE] B站专栏 HTML 内容长度:", htmlContent?.length || 0);
	const fillResult = await chromeApi.scripting.executeScript({
		target: { tabId: tab.id },
		func: async (htmlBody) => {
			const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
			const findEditor = () => {
				const pm = document.querySelector(".editor-container .ProseMirror, .ProseMirror");
				if (pm && pm.editor && pm.editor.commands) return {
					type: "tiptap",
					pm
				};
				const UE = window.UE;
				const inst = UE && UE.instants && UE.instants["ueditorInstant0"];
				if (inst && inst.isReady) return {
					type: "ueditor",
					inst
				};
				return null;
			};
			let found = null;
			const start = Date.now();
			while (Date.now() - start < 15e3) {
				found = findEditor();
				if (found) break;
				await sleep(200);
			}
			if (!found) return {
				success: false,
				error: "未找到B站专栏编辑器"
			};
			if (found.type === "tiptap") {
				const editor = found.pm.editor;
				editor.commands.setContent(htmlBody || "", true);
				return {
					success: true,
					editor: "tiptap",
					length: editor.getText().length
				};
			}
			found.inst.setContent("");
			found.inst.execCommand("inserthtml", htmlBody);
			found.inst.fireEvent("contentchange");
			return {
				success: true,
				editor: "ueditor",
				length: found.inst.getContentLength()
			};
		},
		args: [htmlContent],
		world: "MAIN"
	});
	console.log("[COSE] B站专栏填充结果:", fillResult);
	const bilibiliTitle = {
		original: content.title || "",
		final: "",
		max: 40
	};
	if (fillResult?.[0]?.result?.success && content.title) {
		const runTitleStep = (title, waitMs) => chromeApi.scripting.executeScript({
			target: { tabId: tab.id },
			func: bilibiliTitleStepInPage,
			args: [title, waitMs],
			world: "MAIN"
		}).then((r) => r?.[0]?.result || {
			found: false,
			value: "",
			warn: ""
		}).catch(() => ({
			found: false,
			value: "",
			warn: ""
		}));
		bilibiliTitle.max = resolveBilibiliTitleMax((await runTitleStep(null, 5e3)).maxlength);
		let nextTitle = truncateBilibiliTitle(content.title, bilibiliTitle.max);
		let step = null;
		for (let attempt = 0; attempt <= 3; attempt++) {
			step = await runTitleStep(nextTitle, 0);
			if (!step.found || !step.warn) break;
			console.log("[COSE][B站] 标题仍提示超长，继续缩短:", step.warn);
			nextTitle = shortenBilibiliTitle(nextTitle, 3);
		}
		bilibiliTitle.final = step?.found ? step.value || nextTitle : nextTitle;
		console.log(`[COSE][B站] 标题 ${Array.from(bilibiliTitle.original).length} 字 → ${Array.from(bilibiliTitle.final).length} 字（上限 ${bilibiliTitle.max}）`, bilibiliTitle.final);
	}
	await new Promise((resolve) => setTimeout(resolve, 800));
	await chromeApi.scripting.executeScript({
		target: { tabId: tab.id },
		func: () => {
			const saveDraftBtn = Array.from(document.querySelectorAll("button")).find((b) => b.textContent && /存草稿|保存为草稿/.test(b.textContent));
			if (saveDraftBtn) {
				saveDraftBtn.click();
				console.log("[COSE] B站专栏已点击存草稿");
			}
		},
		world: "MAIN"
	});
	await new Promise((resolve) => setTimeout(resolve, 1500));
	if (!fillResult?.[0]?.result?.success) return {
		success: false,
		message: "未能填充B站专栏编辑器，请手动检查",
		tabId: tab.id
	};
	if (content.skipPublish) return {
		success: true,
		published: false,
		message: "已保存草稿到B站专栏（draft 模式，未提交）",
		bilibiliTitle,
		tabId: tab.id
	};
	const bilibiliDraftMessage = "已保存草稿到B站专栏，自动发布未完成，请在页面中手动提交";
	let bilibiliFlow = null;
	try {
		await chromeApi.tabs.update(tab.id, { active: true });
		await new Promise((resolve) => setTimeout(resolve, 500));
		bilibiliFlow = (await chromeApi.scripting.executeScript({
			target: { tabId: tab.id },
			func: runPublishFlow,
			args: ["bilibili", {
				title: bilibiliTitle.final || content.title,
				titleFallbacks: buildBilibiliTitleFallbacks(bilibiliTitle.final || content.title)
			}],
			world: "MAIN"
		}))?.[0]?.result || null;
	} catch (err) {
		console.log("[COSE] B站专栏发布脚本被中断:", err.message || err);
	}
	if (!bilibiliFlow) {
		const current = await chromeApi.tabs.get(tab.id).catch(() => null);
		if (current?.url && !/read-editor/.test(current.url)) return {
			success: true,
			published: true,
			message: "已提交B站专栏文章",
			bilibiliTitle,
			tabId: tab.id
		};
		return {
			success: true,
			published: false,
			message: bilibiliDraftMessage,
			bilibiliTitle,
			tabId: tab.id
		};
	}
	const bilibiliSteps = [{
		step: "标题处理",
		status: bilibiliTitle.original === bilibiliTitle.final ? "无需截断" : "已截断",
		detail: `${Array.from(bilibiliTitle.original).length} 字 → ${Array.from(bilibiliTitle.final).length} 字（上限 ${bilibiliTitle.max}）：${bilibiliTitle.final}`
	}, ...bilibiliFlow.steps || []];
	console.log("[COSE] B站专栏发布步骤:", JSON.stringify(bilibiliSteps));
	if (bilibiliFlow.published) return {
		success: true,
		published: true,
		message: "已提交B站专栏文章",
		bilibiliTitle,
		steps: bilibiliSteps,
		tabId: tab.id
	};
	return {
		success: true,
		published: false,
		message: `${bilibiliDraftMessage}（${bilibiliFlow.error || "未知原因"}）`,
		bilibiliTitle,
		steps: bilibiliSteps,
		tabId: tab.id
	};
}
//#endregion
//#region ../../packages/core/src/platforms/douyin.js
var DouyinPlatform = {
	id: "douyin",
	name: "Douyin",
	icon: "https://lf3-static.bytednsdoc.com/obj/eden-cn/yvahlyj_upfbvk_zlp/ljhwZthlaukjlkulzlp/pc_creator/favicon_v2_7145ff0.ico",
	url: "https://creator.douyin.com/",
	publishUrl: "https://creator.douyin.com/creator-micro/content/post/article?default-tab=5&enter_from=publish_page&media_type=article&type=new",
	title: "抖音",
	type: "douyin"
};
/**
* 抖音发布页分步执行函数（在页面 MAIN world 中执行，必须自包含，不能引用外部变量）
* 页面无法登录实测，选择器全部采用「按文案匹配 + 多重兜底 + 轮询等待(带超时)」
*
* @param {'fill'|'cover'|'music'|'publish'} step
* @param {object} params
* @returns {Promise<{ok: boolean, skipped?: boolean, message?: string, [k: string]: any}>}
*/
async function douyinStepInPage(step, params) {
	const TAG = "[COSE][抖音]";
	const log = (...a) => console.log(TAG, `[${step}]`, ...a);
	const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
	const norm = (s) => (s || "").replace(/\s+/g, "").trim();
	const MODAL_SEL = "[role=\"dialog\"],.semi-modal,.semi-modal-content,[class*=\"modal\"],[class*=\"Modal\"],[class*=\"dialog\"],[class*=\"Dialog\"],[class*=\"drawer\"],[class*=\"Drawer\"],[class*=\"popover\"],[class*=\"Popover\"]";
	const CLICKABLE = "button,[role=\"button\"],a,[class*=\"btn\"],[class*=\"Btn\"],[class*=\"button\"],[class*=\"Button\"]";
	const isVisible = (el) => {
		if (!el || !el.isConnected) return false;
		const r = el.getBoundingClientRect();
		if (r.width < 2 || r.height < 2) return false;
		const cs = (el.ownerDocument && el.ownerDocument.defaultView || window).getComputedStyle(el);
		return cs.visibility !== "hidden" && cs.display !== "none" && cs.opacity !== "0";
	};
	const isDisabled = (el) => {
		const c = el.closest(CLICKABLE) || el;
		return c.disabled === true || c.getAttribute("aria-disabled") === "true" || /disabled/i.test(String(c.className || ""));
	};
	const findByText = (matcher, opts = {}) => {
		const { root = document, scope = "button,[role=\"button\"],a,span,div,li,p,label", maxLen = 20 } = opts;
		const out = [];
		for (const el of root.querySelectorAll(scope)) {
			if (!isVisible(el)) continue;
			const t = norm(el.textContent);
			if (!t || t.length > maxLen) continue;
			if (!(matcher instanceof RegExp ? matcher.test(t) : t === matcher)) continue;
			out.push(el);
		}
		return out.filter((el) => !out.some((o) => o !== el && el.contains(o)));
	};
	const clickTarget = (el) => {
		const c = el.closest(CLICKABLE);
		return c && norm(c.textContent).length <= 40 ? c : el;
	};
	const click = (el) => {
		el.closest("a[target=_blank]")?.removeAttribute("target");
		el.scrollIntoView?.({ block: "center" });
		const r = el.getBoundingClientRect();
		const o = {
			bubbles: true,
			cancelable: true,
			view: window,
			clientX: r.left + r.width / 2,
			clientY: r.top + r.height / 2,
			button: 0
		};
		for (const type of [
			"pointerdown",
			"mousedown",
			"pointerup",
			"mouseup"
		]) {
			const Ctor = type.startsWith("pointer") && window.PointerEvent ? PointerEvent : MouseEvent;
			el.dispatchEvent(new Ctor(type, o));
		}
		el.click();
	};
	const waitFor = async (fn, timeout = 1e4, interval = 400) => {
		const end = Date.now() + timeout;
		while (Date.now() < end) {
			try {
				const v = fn();
				if (v) return v;
			} catch (_) {}
			await sleep(interval);
		}
		try {
			return fn() || null;
		} catch (_) {
			return null;
		}
	};
	const getModals = () => Array.from(document.querySelectorAll(MODAL_SEL)).filter(isVisible);
	const topModal = () => {
		const ms = getModals();
		return ms.length ? ms[ms.length - 1] : null;
	};
	const isTop = typeof window !== "undefined" && window.top === window;
	const STEP_LABEL = {
		fill: "填充",
		cover: "AI封面",
		music: "音乐",
		ensure: "校验",
		publish: "发布"
	};
	const skippedClicks = [];
	let publishClickInfo = null;
	const describeClick = (el, kind) => ({
		kind,
		tag: el.tagName,
		text: (el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 60),
		cls: String((el.className && el.className.baseVal) ?? el.className ?? "").slice(0, 160),
		outer: (el.outerHTML || "").replace(/\s+/g, " ").slice(0, 500),
		disabledBefore: isDisabled(el),
		ariaDisabled: el.getAttribute?.("aria-disabled") ?? null,
		method: "合成事件(pointerdown/mousedown/pointerup/mouseup + el.click(), isTrusted=false)",
		urlBefore: location.href,
		clickedAt: Date.now()
	});
	const markClicked = (info) => {
		try {
			window.__coseClickAt = info.clickedAt;
			window.__coseClickInfo = info;
		} catch (_) {}
	};
	const isArticleUrl = (u) => /\/content\/post\/article/.test(String(u || "").split(/[?#]/)[0]);
	const hrefLeavesPage = (href, base) => {
		const h = String(href || "").trim();
		if (!h || h.charAt(0) === "#" || /^javascript:/i.test(h)) return false;
		let u = null;
		let b = null;
		try {
			u = new URL(h, base);
			b = new URL(base);
		} catch (_) {
			return true;
		}
		if (!/^https?:$/.test(u.protocol)) return false;
		return u.origin !== b.origin || u.pathname !== b.pathname;
	};
	const unsafeClickReason = ({ outOfScope, href, base }) => {
		if (outOfScope) return "位于导航/侧栏或发布表单区域之外";
		if (href && hrefLeavesPage(href, base)) return "链接指向其它页面: " + String(href).slice(0, 80);
		return "";
	};
	const guardVerdict = (stepName, from, to) => {
		if (isArticleUrl(to)) return { ok: true };
		return {
			ok: false,
			urlLeft: true,
			from,
			to,
			message: `步骤${STEP_LABEL[stepName] || stepName}导致页面跳转：${String(from).slice(0, 100)}→${String(to).slice(0, 100)}`
		};
	};
	const KNOWN_EDITOR_SELECTORS = [
		".public-DraftEditor-content",
		"[data-slate-editor=\"true\"]",
		"[data-lexical-editor=\"true\"]",
		".ProseMirror",
		".editor-kit-container [contenteditable]",
		"[class*=\"editor\"] [contenteditable=\"true\"]"
	];
	const EDITOR_CANDIDATE_SEL = [
		"[contenteditable]:not([contenteditable=\"false\"])",
		"textarea",
		".ProseMirror",
		"[data-slate-editor]",
		"[data-lexical-editor]",
		".public-DraftEditor-content",
		".editor-kit-container [contenteditable]"
	].join(",");
	const TITLE_HINT = /title|标题/i;
	const classifyModalAncestor = (a) => {
		if (!a) return "";
		const role = String(a.role || "").toLowerCase();
		if (role === "dialog" || role === "alertdialog") return "role=" + role;
		if (String(a.ariaModal) === "true") return "aria-modal";
		const z = parseInt(a.zIndex, 10);
		if (a.position === "fixed" && Number.isFinite(z) && z >= 1e3 && Number(a.areaRatio) > .4) return "fixed-overlay";
		return "";
	};
	const modalReasonOf = (el) => {
		const view = el.ownerDocument && el.ownerDocument.defaultView || window;
		const vw = view.innerWidth || 1;
		const vh = view.innerHeight || 1;
		let p = el.nodeType === 1 ? el.parentNode : null;
		for (let i = 0; p && i < 60; i++) {
			if (p.nodeType === 11) {
				p = p.host;
				continue;
			}
			if (p.nodeType !== 1) break;
			let cs = null;
			try {
				cs = view.getComputedStyle(p);
			} catch (_) {
				cs = null;
			}
			const r = p.getBoundingClientRect();
			const reason = classifyModalAncestor({
				role: p.getAttribute("role"),
				ariaModal: p.getAttribute("aria-modal"),
				position: cs && cs.position,
				zIndex: cs && cs.zIndex,
				areaRatio: r.width * r.height / (vw * vh)
			});
			if (reason && isVisible(p)) return reason;
			p = p.parentNode;
		}
		return "";
	};
	const scoreEditorCandidate = (c, opts = {}) => {
		if (!c || c.isTitle || c.visible === false) return -1;
		if ((c.inModal || c.modalReason) && !opts.ignoreModal) return -1;
		const known = c.knownRank >= 0 ? 1e9 - c.knownRank * 1e6 : 0;
		const rich = c.tag === "textarea" ? 0 : 1e7;
		return 1 + known + rich + Math.max(0, Number(c.area) || 0);
	};
	const pickBestEditor = (cands) => {
		const run = (ignoreModal) => {
			let index = -1;
			let best = 0;
			cands.forEach((c, i) => {
				const sc = scoreEditorCandidate(c, { ignoreModal });
				if (sc > best) {
					best = sc;
					index = i;
				}
			});
			return index;
		};
		let index = run(false);
		let relaxed = false;
		if (index < 0) {
			index = run(true);
			relaxed = index >= 0;
		}
		return {
			index,
			relaxed
		};
	};
	const bodyText = (el) => {
		if (!el) return "";
		const raw = el.tagName === "TEXTAREA" ? el.value : el.innerText || el.textContent;
		return String(raw || "").replace(/[\u200b\u200c\u200d\ufeff]/g, "");
	};
	const bodyLen = (el) => bodyText(el).trim().length;
	const describeEditorEl = (el) => {
		const r = el.getBoundingClientRect();
		const own = [
			el.className,
			el.getAttribute("data-placeholder"),
			el.getAttribute("placeholder"),
			el.getAttribute("aria-label")
		].filter(Boolean).join(" ");
		let isTitle = TITLE_HINT.test(own);
		for (let p = el.parentElement, i = 0; p && i < 3 && !isTitle; p = p.parentElement, i++) if (TITLE_HINT.test(String(p.className || ""))) isTitle = true;
		const modalReason = modalReasonOf(el);
		return {
			el,
			tag: el.tagName.toLowerCase(),
			cls: String(el.className || "").slice(0, 60),
			knownRank: KNOWN_EDITOR_SELECTORS.findIndex((sel) => {
				try {
					return el.matches(sel);
				} catch (_) {
					return false;
				}
			}),
			area: Math.round(r.width * r.height),
			inModal: !!modalReason,
			modalReason,
			isTitle,
			visible: isVisible(el),
			textLen: bodyLen(el)
		};
	};
	const collectRoots = () => {
		const roots = [document];
		const stats = {
			iframes: 0,
			blockedIframes: 0,
			shadowHosts: 0,
			iframeSrcs: []
		};
		for (let i = 0; i < roots.length && roots.length < 80; i++) {
			let all = [];
			try {
				all = roots[i].querySelectorAll("*");
			} catch (_) {
				continue;
			}
			for (const el of all) {
				if (el.shadowRoot) {
					stats.shadowHosts++;
					roots.push(el.shadowRoot);
				}
				if (el.tagName === "IFRAME" || el.tagName === "FRAME") {
					stats.iframes++;
					if (stats.iframeSrcs.length < 5) stats.iframeSrcs.push(String(el.src || "").slice(0, 80));
					let d = null;
					try {
						d = el.contentDocument;
					} catch (_) {
						d = null;
					}
					if (d) roots.push(d);
					else stats.blockedIframes++;
				}
			}
		}
		return {
			roots,
			stats
		};
	};
	const collectEditorCandidates = () => {
		const { roots, stats } = collectRoots();
		const seen = /* @__PURE__ */ new Set();
		const cands = [];
		for (const root of roots) {
			let list = [];
			try {
				list = root.querySelectorAll(EDITOR_CANDIDATE_SEL);
			} catch (_) {
				continue;
			}
			for (const el of list) {
				if (seen.has(el)) continue;
				seen.add(el);
				try {
					cands.push(describeEditorEl(el));
				} catch (_) {}
			}
		}
		return {
			cands,
			stats
		};
	};
	const findDouyinBodyEditor = () => {
		const { cands, stats } = collectEditorCandidates();
		const { index, relaxed } = pickBestEditor(cands);
		const best = index >= 0 ? cands[index] : null;
		if (relaxed) log("严格排除弹窗后无候选，已放宽弹窗排除:", best && best.cls);
		return {
			el: best ? best.el : null,
			desc: best,
			candidates: cands,
			relaxed,
			stats
		};
	};
	const getEditor = () => findDouyinBodyEditor().el;
	const STRICT_NAV_SEL = "aside,nav,header,[role=\"navigation\"],[class*=\"sider\"],[class*=\"Sider\"],[class*=\"sidebar\"],[class*=\"Sidebar\"]";
	const NAV_SEL = `${STRICT_NAV_SEL},[class*="menu"],[class*="Menu"],[class*="nav"],[class*="Nav"]`;
	let forcedRoot = null;
	const resolveMain = () => {
		const body = document.body || document.documentElement;
		const ed = getEditor();
		if (forcedRoot && forcedRoot.isConnected) return {
			root: forcedRoot,
			editor: ed
		};
		if (!ed) return {
			root: body,
			editor: null
		};
		const edText = String(ed.textContent || "");
		let p = ed.parentElement;
		for (let i = 0; p && p !== body && p !== document.documentElement && i < 40; i++) {
			const t = edText ? String(p.textContent || "").split(edText).join("") : String(p.textContent || "");
			if (/封面|发布设置/.test(t)) return {
				root: p,
				editor: ed
			};
			p = p.parentElement;
		}
		return {
			root: body,
			editor: ed
		};
	};
	const makeScope = () => {
		const { root, editor } = resolveMain();
		const body = document.body || document.documentElement;
		const rootIsBody = root === body || root === document.documentElement;
		const navSel = rootIsBody ? NAV_SEL : STRICT_NAV_SEL;
		const navBetween = (el, stop, sel) => {
			for (let p = el; p && p !== stop; p = p.parentElement) if (p.matches && p.matches(sel) && !(editor && p.contains(editor))) return true;
			return false;
		};
		const allowed = (el) => {
			if (!el || !el.isConnected) return false;
			if (root.contains(el)) return !navBetween(el, root, navSel);
			let top = el;
			while (top.parentElement && top.parentElement !== body) top = top.parentElement;
			if (top.parentElement !== body) return false;
			if (editor && top.contains(editor)) return false;
			return !navBetween(el, top.parentElement, STRICT_NAV_SEL);
		};
		return {
			root,
			editor,
			rootIsBody,
			allowed
		};
	};
	let scopeCache = null;
	let scopeAt = 0;
	const getScope = () => {
		if (!scopeCache || Date.now() - scopeAt > 2e3) {
			scopeCache = makeScope();
			scopeAt = Date.now();
		}
		return scopeCache;
	};
	const allowedEl = (el) => getScope().allowed(el);
	const scopedModal = () => {
		const ms = getModals().filter(allowedEl);
		return ms.length ? ms[ms.length - 1] : null;
	};
	const hrefOf = (el) => {
		const a = el && el.closest ? el.closest("a[href]") : null;
		return a ? a.getAttribute("href") : null;
	};
	const safeClick = (el, what, opts = {}) => {
		const reason = unsafeClickReason({
			outOfScope: !opts.skipScope && !allowedEl(el),
			href: hrefOf(el),
			base: location.href
		});
		if (reason) {
			const info = `${what || "点击"}「${norm(el.textContent).slice(0, 12)}」${reason}`;
			skippedClicks.push(info);
			log("跳过点击:", info);
			return false;
		}
		click(el);
		return true;
	};
	const installClickGuard = () => {
		const base = location.href;
		const blocked = [];
		const onClick = (e) => {
			const a = e.target && e.target.closest ? e.target.closest("a[href]") : null;
			const href = a && a.getAttribute("href");
			if (href && hrefLeavesPage(href, base)) {
				e.preventDefault();
				blocked.push(String(href).slice(0, 80));
			}
		};
		window.addEventListener("click", onClick, true);
		return {
			blocked,
			restore: () => window.removeEventListener("click", onClick, true)
		};
	};
	const editorDiagnostics = () => {
		const { candidates, stats } = findDouyinBodyEditor();
		const dialogs = Array.from(document.querySelectorAll("[role=\"dialog\"],[role=\"alertdialog\"],[aria-modal=\"true\"],.semi-modal")).filter(isVisible).length;
		const list = candidates.slice(0, 15).map((c) => {
			const why = [
				c.visible ? "" : "hidden",
				c.modalReason ? "modal:" + c.modalReason : "",
				c.isTitle ? "title" : ""
			].filter(Boolean).join("/");
			return `${c.tag}.${c.cls}[vis=${c.visible ? 1 : 0},area=${c.area},len=${c.textLen}${why ? ",excl=" + why : ""}]`;
		}).join("; ");
		const text = (document.body ? document.body.innerText || "" : "").replace(/\s+/g, " ").slice(0, 200);
		return `url=${location.href.slice(0, 120)} ready=${document.readyState} dialogs=${dialogs} iframes=${stats.iframes}(跨域${stats.blockedIframes}) shadowHosts=${stats.shadowHosts} 候选${candidates.length}个: ${list || "无"} | body: ${text}`;
	};
	const plainOf = (html) => html.replace(/<\/(p|div|h[1-6]|li|blockquote)>|<br\s*\/?>/gi, "\n").replace(/<[^>]*>/g, "").replace(/&nbsp;/g, " ").replace(/\n{3,}/g, "\n\n");
	const selectAllIn = (el) => {
		const doc = el.ownerDocument || document;
		const sel = (doc.defaultView || window).getSelection();
		const range = doc.createRange();
		range.selectNodeContents(el);
		sel.removeAllRanges();
		sel.addRange(range);
	};
	const setNativeValue = (el, value) => {
		const view = el.ownerDocument && el.ownerDocument.defaultView || window;
		const setter = Object.getOwnPropertyDescriptor(view.HTMLTextAreaElement.prototype, "value")?.set;
		if (setter) setter.call(el, value);
		else el.value = value;
		el.dispatchEvent(new Event("input", { bubbles: true }));
		el.dispatchEvent(new Event("change", { bubbles: true }));
	};
	const writeBody = async (editor, html) => {
		if (editor.tagName === "TEXTAREA") {
			editor.focus();
			setNativeValue(editor, plainOf(html));
			await sleep(300);
			return bodyLen(editor) > 0 ? "textarea" : null;
		}
		const doc = editor.ownerDocument || document;
		editor.focus();
		selectAllIn(editor);
		const dt = new DataTransfer();
		dt.setData("text/html", html);
		dt.setData("text/plain", plainOf(html));
		editor.dispatchEvent(new ClipboardEvent("paste", {
			bubbles: true,
			cancelable: true,
			clipboardData: dt
		}));
		await sleep(800);
		if (bodyLen(editor) > 0) return "paste";
		log("paste 未生效，回退 insertHTML");
		editor.focus();
		selectAllIn(editor);
		try {
			doc.execCommand("insertHTML", false, html);
		} catch (_) {}
		await sleep(500);
		if (bodyLen(editor) > 0) return "insertHTML";
		log("insertHTML 未生效，回退 innerHTML");
		editor.innerHTML = html;
		editor.dispatchEvent(new Event("input", { bubbles: true }));
		await sleep(500);
		return bodyLen(editor) > 0 ? "innerHTML" : null;
	};
	const getTitleInput = () => document.querySelector("input[placeholder*=\"标题\"]") || document.querySelector("textarea[placeholder*=\"标题\"]");
	const writeTitle = (titleInput, title) => {
		titleInput.focus();
		const proto = titleInput instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
		const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
		if (setter) setter.call(titleInput, title);
		else titleInput.value = title;
		titleInput.dispatchEvent(new Event("input", { bubbles: true }));
		titleInput.dispatchEvent(new Event("change", { bubbles: true }));
	};
	const ensureContent = async ({ title, html, waitMs }) => {
		const wait = Number.isFinite(waitMs) ? waitMs : 15e3;
		const fixed = [];
		await waitFor(() => document.readyState === "complete", Math.min(wait, 1e4));
		const el = await waitFor(getEditor, wait);
		if (!el) return {
			ok: false,
			noEditor: true,
			wordCount: 0,
			message: `正文编辑器未出现（等待${wait}ms）；诊断: ${editorDiagnostics()}`
		};
		const titleInput = await waitFor(getTitleInput, Math.min(3e3, wait));
		if (titleInput && title && !titleInput.value) {
			log("标题为空，重新填充");
			writeTitle(titleInput, title);
			fixed.push("标题");
		}
		const found = findDouyinBodyEditor();
		let target = found.el || el;
		log("正文编辑器:", found.desc ? `${found.desc.tag}.${found.desc.cls} len=${found.desc.textLen}` : "?");
		if (bodyLen(target) === 0 && html) {
			log("正文为空，重新填充");
			const how = await writeBody(target, html);
			log("重填结果:", how, "len=" + bodyLen(target));
			if (how) fixed.push("正文");
			await sleep(800);
			target = findDouyinBodyEditor().el || target;
		}
		const wordCount = bodyLen(target);
		if (wordCount === 0) return {
			ok: false,
			wordCount,
			message: "正文为空且重新填充失败；诊断: " + editorDiagnostics()
		};
		if (titleInput && title && !titleInput.value) return {
			ok: false,
			message: "标题为空且重新填充失败"
		};
		return {
			ok: true,
			wordCount,
			fixed,
			message: fixed.length ? `已重新填充${fixed.join("、")}（正文${wordCount}字）` : `正文${wordCount}字`
		};
	};
	const COVER_LABEL_RE = /^(更换封面|重新选择|编辑封面|修改封面|替换封面|重新生成)$/;
	const coverSnapshot = () => {
		const srcs = /* @__PURE__ */ new Set();
		const scope = getScope();
		const regions = Array.from(scope.root.querySelectorAll("[class*=\"cover\"],[class*=\"Cover\"]")).filter((el) => isVisible(el) && scope.allowed(el));
		for (const el of regions) {
			const imgs = el.tagName === "IMG" ? [el] : Array.from(el.querySelectorAll("img"));
			for (const i of imgs) {
				const s = i.currentSrc || i.src || "";
				if (isVisible(i) && !i.closest(MODAL_SEL) && /^(https?:|blob:|data:)/.test(s)) srcs.add(s);
			}
			try {
				const bg = (el.ownerDocument.defaultView || window).getComputedStyle(el).backgroundImage;
				if (bg && bg !== "none" && /url\(/.test(bg)) srcs.add("bg:" + bg.slice(0, 200));
			} catch (_) {}
		}
		return {
			srcs,
			labelled: findByText(COVER_LABEL_RE, {
				root: scope.root,
				maxLen: 8
			}).filter(scope.allowed).length > 0
		};
	};
	const hasCover = () => {
		if (isTop && !isArticleUrl(location.href)) return false;
		scopeCache = null;
		const s = coverSnapshot();
		return s.srcs.size > 0 || s.labelled;
	};
	const coverCandidatesDetail = () => {
		const scope = getScope();
		const sel = `${CLICKABLE},[class*="cover"],[class*="Cover"]`;
		const seen = /* @__PURE__ */ new Set();
		const rows = [];
		for (const el of scope.root.querySelectorAll(sel)) {
			if (seen.has(el) || !isVisible(el)) continue;
			seen.add(el);
			const t = norm(el.textContent);
			const cls = String(el.className && el.className.baseVal !== void 0 ? "" : el.className || "");
			if (t.length > 16 && !/cover/i.test(cls)) continue;
			const href = hrefOf(el);
			rows.push(`${t.slice(0, 14) || "-"}|${el.tagName.toLowerCase()}|${cls.slice(0, 40)}|nav=${scope.allowed(el) ? 0 : 1}|href=${href ? String(href).slice(0, 40) : "-"}`);
			if (rows.length >= 30) break;
		}
		return `${`主区域=${scope.root.tagName.toLowerCase()}.${String(scope.root.className || "").slice(0, 30)}${scope.rootIsBody ? "(退化为body)" : ""}`}${skippedClicks.length ? ` 已跳过点击: ${skippedClicks.join("; ")}` : ""} 候选${rows.length}: ${rows.join(" ; ")}`.slice(0, 1500);
	};
	const MUSIC_STRONG_RE = /^(选择音乐|添加音乐|选择背景音乐|添加背景音乐|添加配乐|选择配乐|选音乐|添加背景配乐|选择背景配乐)$/;
	const scoreMusicTrigger = (c) => {
		if (!c || !c.visible || !c.allowed || c.leaves) return -1;
		if (/^(audio|video|svg|img|input|textarea)$/.test(c.tag)) return -1;
		const text = c.text || "";
		const cls = c.cls || "";
		if (text.length > 40) return -1;
		const bare = text.replace(/^[+＋]+|[+＋>›»]+$/g, "");
		let s = 0;
		let byText = true;
		if (MUSIC_STRONG_RE.test(bare)) s = 100;
		else if (/^(背景音乐|音乐|配乐)$/.test(bare)) s = 60;
		else if (/(音乐|配乐)/.test(text)) s = 50;
		else if (/(music|bgm)/i.test(cls)) {
			s = 40;
			byText = false;
		} else if (/(audio|sound)/i.test(cls)) {
			s = 25;
			byText = false;
		} else return -1;
		if (c.tag === "button" || c.tag === "a" || c.role === "button") s += 10;
		if (/(btn|button|trigger|select|add|entry)/i.test(cls)) s += 5;
		if (/[+＋]/.test(text) || /(add|plus)/i.test(cls)) s += 5;
		if (!byText && /(panel|list|player|playing|item|wave|progress)/i.test(cls)) s -= 10;
		if (c.inSettings) s += 6;
		s -= Math.min(10, text.length * .3);
		return Math.max(1, Math.round(s));
	};
	const pickMusicTab = (texts) => {
		const rank = (t) => {
			if (/^(热门|热门音乐|热门歌曲|热歌)$/.test(t)) return 100;
			if (/^(推荐|推荐音乐|为你推荐|音乐推荐)$/.test(t)) return 95;
			if (/^(热歌榜|热歌榜单)$/.test(t)) return 90;
			if (/^飙升榜$/.test(t)) return 80;
			if (/^(收藏|我的收藏)$/.test(t)) return 10;
			return -1;
		};
		let best = -1;
		let bestRank = 49;
		texts.forEach((t, i) => {
			const r = rank(String(t || ""));
			if (r > bestRank) {
				bestRank = r;
				best = i;
			}
		});
		return best;
	};
	const pickMusicItem = (items) => {
		const UI_RE = /^(热门|推荐|热歌榜|飙升榜|收藏|我的收藏|搜索|取消|关闭|确定|确认|完成|使用|选用|选择|更多|加载中.*|暂无.*|没有.*|无结果|刷新|重试|音乐|热门音乐|推荐音乐|全部|返回)$/;
		let best = -1;
		let bestTier = 9;
		(items || []).forEach((it, i) => {
			if (!it || !it.visible || it.disabled || it.nested > 0) return;
			const text = it.text || "";
			const cls = it.cls || "";
			if (text.length < 2 || text.length > 150 || UI_RE.test(text)) return;
			const strong = /(music|song|track|audio|bgm)[-_]?(item|card|row|cell)/i.test(cls);
			if (!strong && /(tab|search|header|title|empty|loading|footer|nav)/i.test(cls)) return;
			let tier = 2;
			if (strong) tier = 0;
			else if (it.tag === "li" || it.role === "listitem" || /(item|card|row)/i.test(cls)) tier = 1;
			if (tier === 2 && !(/\d{1,2}:\d{2}/.test(text) || it.hasUse)) return;
			if (tier < bestTier) {
				bestTier = tier;
				best = i;
			}
		});
		return best;
	};
	const slimHtml = (html, max) => String(html || "").replace(/<svg[\s\S]*?<\/svg>/gi, "<svg/>").replace(/\sstyle="[^"]*"/gi, "").replace(/\s(?:src|href)="data:[^"]*"/gi, "").replace(/\s(?:data-[\w-]+|aria-[\w-]+)="[^"]*"/gi, "").replace(/\s+/g, " ").replace(/> </g, "><").slice(0, max || 1500);
	if (step === "musicTrigger") {
		const scores = (params.cands || []).map(scoreMusicTrigger);
		return {
			scores,
			order: scores.map((s, i) => [s, i]).filter((x) => x[0] > 0).sort((a, b) => b[0] - a[0]).map((x) => x[1])
		};
	}
	if (step === "musicTab") return { index: pickMusicTab(params.texts || []) };
	if (step === "musicItem") return { index: pickMusicItem(params.items || []) };
	if (step === "slimHtml") return { html: slimHtml(params.html, params.max) };
	if (step === "rankEditor") {
		const { index, relaxed } = pickBestEditor(params.candidates || []);
		return {
			ok: index >= 0,
			index,
			relaxed
		};
	}
	if (step === "modalCheck") return { reason: classifyModalAncestor(params.ancestor) };
	if (step === "probe") {
		const { candidates, stats, desc } = findDouyinBodyEditor();
		return {
			ok: true,
			isTop: window.top === window,
			url: location.href.slice(0, 120),
			usable: desc ? 1 : 0,
			total: candidates.length,
			stats,
			diag: editorDiagnostics()
		};
	}
	if (step === "urlGuard") return guardVerdict(params.step, params.from, params.to);
	if (step === "clickFilter") return { reason: unsafeClickReason({
		outOfScope: !!params.outOfScope,
		href: params.href,
		base: params.base
	}) };
	if (step === "articleUrl") return { article: isArticleUrl(params.url) };
	const fromUrl = typeof location !== "undefined" ? location.href : "";
	if (isTop && !isArticleUrl(fromUrl)) return {
		ok: false,
		urlLeft: true,
		from: fromUrl,
		to: fromUrl,
		message: `步骤${STEP_LABEL[step] || step}执行前页面已不在文章发布页：${fromUrl.slice(0, 100)}；诊断: ${editorDiagnostics()}`
	};
	const runStep = async () => {
		if (step === "fill") {
			const { title, html } = params;
			findByText(/^(我知道了|知道了|跳过|关闭引导)$/, { maxLen: 6 }).forEach((el) => {
				try {
					safeClick(clickTarget(el), "引导");
				} catch (_) {}
			});
			const editor = await waitFor(getEditor, Number.isFinite(params.waitMs) ? params.waitMs : 15e3);
			if (!editor) return {
				ok: false,
				noEditor: true,
				message: "未找到编辑器（可能未登录或页面改版）；诊断: " + editorDiagnostics()
			};
			const titleInput = await waitFor(getTitleInput, Number.isFinite(params.waitMs) ? 1e3 : 5e3);
			if (titleInput && title) {
				writeTitle(titleInput, title);
				log("标题已填充");
			}
			if (!html) return {
				ok: false,
				message: "内容为空"
			};
			const desc = findDouyinBodyEditor().desc;
			log("选中正文编辑器:", desc ? `${desc.tag}.${desc.cls} area=${desc.area}` : "?");
			const how = await writeBody(editor, html);
			const wordCount = bodyLen(editor);
			log("正文写入方式:", how, "长度:", wordCount);
			return {
				ok: wordCount > 0,
				wordCount,
				via: how,
				titleFilled: !!titleInput && titleInput.value === title,
				message: wordCount > 0 ? `内容已填充（${wordCount}字${wordCount < 300 ? "，不足300字，抖音可能拒绝发布" : ""}；编辑器 ${desc ? desc.tag + "." + desc.cls.slice(0, 30) : "?"}）` : "正文注入失败"
			};
		}
		if (step === "ensure") return ensureContent(params || {});
		if (step === "cover") {
			const aiRe = /AI.{0,4}封面|智能.{0,2}封面|^AI.{0,2}生成$/i;
			const findAi = () => findByText(aiRe, { maxLen: 14 }).filter(allowedEl)[0];
			const fail = (message) => ({
				ok: false,
				message,
				detail: coverCandidatesDetail()
			});
			scopeCache = null;
			const baseline = coverSnapshot();
			const coverChanged = () => {
				scopeCache = null;
				const s = coverSnapshot();
				if (Array.from(s.srcs).some((x) => !baseline.srcs.has(x))) return "img";
				if (s.labelled && !baseline.labelled) return "label";
				return "";
			};
			let ai = findAi();
			if (!ai) {
				const triggers = [...findByText(/^(设置封面|选择封面|添加封面|上传封面|设置文章封面|选择文章封面|封面设置|编辑封面|更换封面|点击上传封面.*)$/, { maxLen: 16 }), ...Array.from(getScope().root.querySelectorAll("[class*=\"cover-upload\"],[class*=\"coverUpload\"],[class*=\"cover\"] [class*=\"upload\"],[class*=\"cover\"] [class*=\"add\"],[class*=\"cover\"] [class*=\"select\"]")).filter(isVisible)].filter(allowedEl);
				for (const t of triggers) {
					log("尝试打开封面入口:", norm(t.textContent).slice(0, 12) || t.className);
					if (!safeClick(clickTarget(t), "封面入口")) continue;
					ai = await waitFor(findAi, 3500);
					if (ai) break;
				}
			}
			if (!ai) {
				if (hasCover()) return {
					ok: true,
					skipped: true,
					message: "未找到「AI 生成封面」入口，但页面已有封面"
				};
				return fail("未找到「AI 生成封面」入口");
			}
			log("点击 AI 生成封面");
			if (!safeClick(clickTarget(ai), "AI封面入口")) return fail("「AI 生成封面」入口不在安全点击范围内，已跳过");
			await sleep(1200);
			const modalImgs = () => {
				const m = scopedModal();
				return m ? Array.from(m.querySelectorAll("img")).filter((i) => isVisible(i) && i.getBoundingClientRect().width >= 60 && allowedEl(i)) : [];
			};
			const baselineImgs = new Set(modalImgs().map((i) => i.currentSrc || i.src));
			const genBtn = findByText(/^(立即生成|开始生成|生成封面|一键生成|生成|AI生成封面|重新生成)$/, {
				root: scopedModal() || getScope().root,
				maxLen: 8
			}).find((el) => el !== ai && !isDisabled(el) && allowedEl(el));
			if (genBtn && scopedModal()) {
				log("点击弹窗内的生成按钮");
				safeClick(clickTarget(genBtn), "生成按钮");
			}
			const isGenerating = () => /生成中|正在生成|生成封面中|加载中/.test(document.body.innerText || "");
			const newCandidates = () => modalImgs().filter((i) => !baselineImgs.has(i.currentSrc || i.src) && i.complete && i.naturalWidth > 0 && (i.currentSrc || i.src));
			const done = await waitFor(() => {
				if (isTop && !isArticleUrl(location.href)) return "left";
				if (!scopedModal() && coverChanged()) return "direct";
				if (newCandidates().length && !isGenerating()) return "candidates";
				return false;
			}, 9e4, 1e3);
			if (done === "left") return fail("等待封面生成期间页面已离开发布页");
			if (!done) {
				if (!newCandidates().length) return fail("AI 封面生成超时（90s）或未出现候选封面");
			}
			log("AI 封面生成完成:", done);
			if (done !== "direct") {
				await sleep(1e3);
				const first = newCandidates()[0] || modalImgs()[0];
				if (first) {
					log("选择第一张候选封面");
					const target = first.closest(CLICKABLE) || first.parentElement || first;
					if (!safeClick(target, "候选封面")) safeClick(first, "候选封面图");
					await sleep(600);
				}
				const confirmRe = /^(确定|确认|完成|使用|保存|应用|使用封面|确认使用|下一步)$/;
				const confirmRoot = () => scopedModal() || getScope().root;
				for (let i = 0; i < 3; i++) {
					const btn = findByText(confirmRe, {
						root: confirmRoot(),
						maxLen: 6
					}).filter((el) => !isDisabled(el) && allowedEl(el)).pop();
					if (!btn) break;
					log("点击确认:", norm(btn.textContent));
					if (!safeClick(clickTarget(btn), "确认")) break;
					await sleep(1200);
					if (!scopedModal()) break;
				}
				await waitFor(() => !scopedModal(), 1e4);
			}
			if (isTop && !isArticleUrl(location.href)) return fail("封面设置后页面已离开发布页");
			const how = await waitFor(coverChanged, 8e3);
			return how ? {
				ok: true,
				message: `AI 封面已设置（封面区域${how === "img" ? "图片变化" : "出现更换封面文案"}）`
			} : fail("已点击生成/选择，但封面区域未检测到图片变化或「更换封面」文案");
		}
		if (step === "music") {
			const TOTAL = 7;
			const logs = [];
			const mlog = (n, msg) => {
				const line = `[COSE][抖音][音乐] ${n}/${TOTAL} ${msg}`;
				logs.push(line);
				console.log(line);
			};
			const clsOf = (el) => String(el.className && el.className.baseVal !== void 0 ? el.className.baseVal : el.className || "");
			const leftPage = () => isTop && !isArticleUrl(location.href);
			const TAB_RE = /^(热门|热门音乐|热门歌曲|热歌|热歌榜|飙升榜|推荐|推荐音乐|为你推荐|音乐推荐|收藏|我的收藏)$/;
			const MARKER_RE = /^(使用|推荐|热门|推荐音乐|热门音乐|热歌榜|飙升榜|收藏|我的收藏)$/;
			const POP_SEL = "[class*=\"popover\" i],[class*=\"dropdown\" i],[class*=\"drawer\" i],[class*=\"panel\" i],[class*=\"popup\" i]";
			const SCOPE_BTN = "button,[role=\"button\"],a,span,div";
			const USE_RE = /^(使用|选用|使用此音乐|立即使用|确认使用)$/;
			const EXISTING_RE = /^(更换音乐|更换配乐|删除音乐|删除配乐|移除音乐|取消使用|取消选择)$/;
			let anchor = null;
			let anchorKind = "";
			let triggerEl = null;
			let triggerText0 = "";
			const markers = () => findByText(MARKER_RE, { maxLen: 8 }).filter(allowedEl);
			const pops = () => Array.from(document.querySelectorAll(POP_SEL)).filter((el) => isVisible(el) && allowedEl(el));
			const panel = () => anchor && anchor.isConnected ? anchor : scopedModal() || getScope().root;
			const isPanelOpen = () => !!anchor && anchor.isConnected && isVisible(anchor) && (anchorKind !== "marker" || markers().some((m) => anchor.contains(m)));
			const climbPanel = (el) => {
				const ed = getScope().editor;
				let best = el;
				for (let p = el.parentElement, i = 0; p && i < 5; p = p.parentElement, i++) {
					if (p === document.body || p === document.documentElement) break;
					if (ed && p.contains(ed)) break;
					if (norm(p.textContent).length > 4e3 || !allowedEl(p)) break;
					best = p;
				}
				return best;
			};
			const gatherTriggers = () => {
				scopeCache = null;
				const seen = /* @__PURE__ */ new Set();
				const els = [];
				const add = (el) => {
					if (el && !seen.has(el) && els.length < 80) {
						seen.add(el);
						els.push(el);
					}
				};
				findByText(/音乐|配乐/, { maxLen: 20 }).forEach(add);
				document.querySelectorAll("[class*=\"music\" i],[class*=\"bgm\" i],[class*=\"audio\" i],[class*=\"sound\" i]").forEach((el) => isVisible(el) && add(el));
				return els.map((el) => {
					const href = hrefOf(el);
					let inSettings = false;
					for (let p = el, i = 0; p && i < 8; p = p.parentElement, i++) if (/setting|advanced|more/i.test(clsOf(p))) inSettings = true;
					const c = {
						el,
						text: norm(el.textContent),
						tag: el.tagName.toLowerCase(),
						cls: clsOf(el),
						role: el.getAttribute("role") || "",
						visible: isVisible(el),
						allowed: allowedEl(el),
						leaves: !!href && hrefLeavesPage(href, location.href),
						href,
						inSettings
					};
					return {
						c,
						s: scoreMusicTrigger(c)
					};
				});
			};
			const rankTriggers = () => gatherTriggers().filter((r) => r.s > 0).sort((a, b) => b.s - a.s);
			const musicDetail = () => {
				let rows = "";
				let entryHtml = "";
				try {
					const all = gatherTriggers().sort((a, b) => b.s - a.s);
					rows = all.slice(0, 20).map(({ c, s }) => `${c.text.slice(0, 14) || "-"}|${c.tag}|${c.cls.slice(0, 40)}|nav=${c.allowed ? 0 : 1}|href=${c.href ? String(c.href).slice(0, 40) : "-"}|s=${s}`).join(" ; ");
					const top = all.find((r) => r.s > 0);
					if (top && !anchor) {
						const host = top.c.el.parentElement || top.c.el;
						entryHtml = ` | 入口HTML: ${slimHtml(host.outerHTML || "", 600)}`;
					}
				} catch (_) {
					rows = "(采集失败)";
				}
				let html = "";
				if (anchor) try {
					html = slimHtml(panel().outerHTML || "", 1500);
				} catch (_) {
					html = "(采集失败)";
				}
				return `入口候选: ${rows || "无"}${entryHtml} | 面板HTML: ${html || "无"} | 日志: ${logs.join(" ; ")}`.slice(0, 4800);
			};
			const fail = (message) => {
				mlog("x", `失败：${message}`);
				return {
					ok: false,
					skipped: true,
					message,
					detail: musicDetail()
				};
			};
			const closePanel = async () => {
				const close = findByText(/^(取消|关闭)$/, {
					root: panel(),
					maxLen: 4
				}).filter(allowedEl)[0];
				if (close) safeClick(clickTarget(close), "关闭");
				await sleep(300);
			};
			{
				forcedRoot = null;
				scopeCache = null;
				const base = getScope().root;
				const bodyEl = document.body || document.documentElement;
				const edText = String(getScope().editor && getScope().editor.textContent || "");
				for (let p = base; p && p !== bodyEl && p !== document.documentElement; p = p.parentElement) {
					const t = edText ? String(p.textContent || "").split(edText).join("") : String(p.textContent || "");
					if (/配乐|音乐/.test(t)) {
						forcedRoot = p;
						break;
					}
				}
				if (!forcedRoot) forcedRoot = bodyEl;
				mlog(1, `作用域扩展至 ${forcedRoot.tagName}.${clsOf(forcedRoot).slice(0, 40)}`);
			}
			scopeCache = null;
			const existing = findByText(EXISTING_RE, { maxLen: 8 }).filter(allowedEl)[0];
			if (existing) {
				mlog(1, "页面已存在配乐（" + norm(existing.textContent) + "），跳过");
				return {
					ok: true,
					message: "页面已有配乐，无需重复选择"
				};
			}
			let ranked = rankTriggers();
			mlog(1, `定位音乐入口：可用候选 ${ranked.length} 个`);
			if (!ranked.length) {
				mlog(2, "未找到入口，尝试展开设置区并滚动页面");
				const expRe = /^(更多设置|展开|展开更多|展开全部|高级设置|更多选项)$/;
				const expanded = /* @__PURE__ */ new Set();
				for (let i = 0; i < 3 && !ranked.length; i++) {
					const ex = findByText(expRe, { maxLen: 8 }).filter((el) => allowedEl(el) && !expanded.has(el))[0];
					try {
						const r = getScope().root;
						r.scrollTop = r.scrollHeight;
						const se = document.scrollingElement || document.documentElement;
						se.scrollTop = se.scrollHeight;
					} catch (_) {}
					if (ex) {
						expanded.add(ex);
						mlog(2, "点击展开：" + norm(ex.textContent));
						safeClick(clickTarget(ex), "展开设置");
					}
					await sleep(900);
					if (leftPage()) return fail("展开设置区后页面已离开发布页");
					ranked = rankTriggers();
				}
				mlog(2, `展开后可用候选 ${ranked.length} 个`);
			}
			if (!ranked.length) return fail("未找到音乐入口（发布表单区域内无可用候选），已跳过");
			for (const r of ranked.slice(0, 6)) {
				const base = {
					markers: new Set(markers()),
					pops: new Set(pops()),
					modal: scopedModal()
				};
				const t = r.c.el;
				mlog(3, `点击入口「${r.c.text.slice(0, 10) || r.c.cls.slice(0, 20)}」(得分${r.s})`);
				triggerText0 = r.c.text;
				if (!safeClick(clickTarget(t), "音乐入口")) continue;
				const found = await waitFor(() => {
					if (leftPage()) return { left: true };
					const m = scopedModal();
					if (m && m !== base.modal) return {
						el: m,
						kind: "modal"
					};
					const mk = markers().find((el) => !base.markers.has(el));
					if (mk) return {
						el: climbPanel(mk),
						kind: "marker"
					};
					const p = pops().find((el) => !base.pops.has(el));
					if (p) return {
						el: p,
						kind: "popover"
					};
					return false;
				}, 3500, 300);
				if (found && found.left) return fail("打开音乐面板后页面已离开发布页");
				if (found) {
					anchor = found.el;
					anchorKind = found.kind;
					triggerEl = t;
					mlog(3, `面板已打开（${found.kind}）`);
					break;
				}
			}
			if (!anchor) return fail("已点击音乐入口，但未检测到音乐面板出现，已跳过");
			const clickTab = async () => {
				const tabs = findByText(TAB_RE, {
					root: panel(),
					maxLen: 8
				}).filter(allowedEl);
				const i = pickMusicTab(tabs.map((x) => norm(x.textContent)));
				if (i < 0) return "";
				safeClick(clickTarget(tabs[i]), "音乐tab");
				await sleep(1e3);
				return norm(tabs[i].textContent);
			};
			const tabName = await clickTab();
			mlog(4, tabName ? `已切换页签「${tabName}」` : "未找到热门/推荐页签，使用默认列表");
			if (leftPage()) return fail("切换音乐页签后页面已离开发布页");
			const itemSel = "li,[role=\"listitem\"],[class*=\"item\" i],[class*=\"card\" i],[class*=\"row\" i],[class*=\"song\" i],[class*=\"track\" i]";
			const collectItems = () => {
				const ed = getScope().editor;
				const feats = Array.from(panel().querySelectorAll(itemSel)).filter((el) => allowedEl(el) && !(ed && (el.contains(ed) || ed.contains(el)))).slice(0, 300).map((el) => ({
					el,
					text: norm(el.textContent),
					cls: clsOf(el),
					tag: el.tagName.toLowerCase(),
					role: el.getAttribute("role") || "",
					visible: isVisible(el),
					disabled: el.getAttribute("aria-disabled") === "true" || /disabled/i.test(clsOf(el)),
					hasUse: findByText(USE_RE, {
						root: el,
						maxLen: 8,
						scope: SCOPE_BTN
					}).length > 0
				}));
				for (const f of feats) f.nested = feats.filter((g) => g !== f && g.visible && g.text.length >= 2 && f.el.contains(g.el)).length;
				return feats;
			};
			const tried = /* @__PURE__ */ new Set();
			const nextItem = () => {
				const feats = collectItems().map((f) => tried.has(f.el) ? {
					...f,
					disabled: true
				} : f);
				const i = pickMusicItem(feats);
				return i >= 0 ? feats[i] : null;
			};
			const refreshBtn = () => findByText(/^(刷新|重试|重新加载|点击重试|换一批)$/, {
				root: panel(),
				maxLen: 6
			}).filter((el) => allowedEl(el) && !isDisabled(el))[0];
			let item = null;
			for (let round = 0; round < 3 && !item; round++) {
				item = await waitFor(nextItem, 5e3, 500);
				if (item) break;
				if (leftPage()) return fail("等待音乐列表期间页面已离开发布页");
				mlog(5, `列表为空（第${round + 1}/3 轮，每轮5s），重试`);
				const rb = refreshBtn();
				if (rb) safeClick(clickTarget(rb), "刷新");
				else await clickTab();
			}
			if (!item) {
				const input = Array.from(panel().querySelectorAll("input")).find((i) => isVisible(i) && allowedEl(i) && (!i.type || /^(text|search)$/.test(i.type)));
				if (input) for (const kw of ["热门", "纯音乐"]) {
					mlog(5, `列表仍为空，搜索「${kw}」`);
					input.focus();
					const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
					if (setter) setter.call(input, kw);
					else input.value = kw;
					input.dispatchEvent(new Event("input", { bubbles: true }));
					input.dispatchEvent(new Event("change", { bubbles: true }));
					for (const type of [
						"keydown",
						"keypress",
						"keyup"
					]) input.dispatchEvent(new KeyboardEvent(type, {
						key: "Enter",
						code: "Enter",
						keyCode: 13,
						bubbles: true
					}));
					const sb = findByText(/^(搜索|查找)$/, {
						root: panel(),
						maxLen: 4
					}).filter(allowedEl)[0];
					if (sb) safeClick(clickTarget(sb), "搜索");
					item = await waitFor(nextItem, 5e3, 500);
					if (item) break;
					if (leftPage()) return fail("搜索音乐后页面已离开发布页");
				}
				else mlog(5, "面板无搜索框");
			}
			if (!item) {
				await closePanel();
				return fail("音乐面板中未找到可用音乐（轮询15s、重试页签/刷新、搜索兜底均无列表项），已跳过");
			}
			mlog(5, `列表已加载，首选「${item.text.slice(0, 16)}」`);
			const trustedPoint = async (el, moveOnly) => {
				if (!el || !el.isConnected) return false;
				document.querySelectorAll("[data-cose-dy-click]").forEach((n) => n.removeAttribute("data-cose-dy-click"));
				el.scrollIntoView?.({ block: "center" });
				el.setAttribute("data-cose-dy-click", "1");
				const id = `${Date.now()}-${Math.random()}`;
				window.__coseClickAck = null;
				window.__coseClickReq = {
					id,
					moveOnly: !!moveOnly
				};
				const acked = await waitFor(() => window.__coseClickAck === id, 5e3, 100);
				window.__coseClickReq = null;
				return !!acked;
			};
			const hover = async (el) => {
				if (await trustedPoint(el, true)) return;
				for (const type of [
					"pointerover",
					"mouseover",
					"mouseenter",
					"pointermove",
					"mousemove"
				]) el.dispatchEvent(new MouseEvent(type, {
					bubbles: true,
					cancelable: true,
					view: window
				}));
			};
			const safeTrusted = async (el, what) => {
				const reason = unsafeClickReason({
					outOfScope: !allowedEl(el),
					href: hrefOf(el),
					base: location.href
				});
				if (reason) {
					skippedClicks.push(`${what}「${norm(el.textContent).slice(0, 12)}」${reason}`);
					return false;
				}
				if (await trustedPoint(el, false)) {
					mlog(6, `可信点击：${what}`);
					return true;
				}
				return safeClick(el, what);
			};
			const findUseFor = (el) => {
				for (let p = el, i = 0; p && i < 4; p = p.parentElement, i++) {
					if (i > 0 && norm(p.textContent).length > 200) break;
					const b = findByText(USE_RE, {
						root: p,
						maxLen: 8,
						scope: SCOPE_BTN
					}).filter((x) => !isDisabled(x) && allowedEl(x))[0];
					if (b) return b;
					if (p === panel()) break;
				}
				return null;
			};
			const globalUse = () => findByText(USE_RE, {
				root: panel(),
				maxLen: 8,
				scope: SCOPE_BTN
			}).filter((x) => !isDisabled(x) && allowedEl(x))[0];
			const labelNow = () => findByText(/^(更换音乐|更换配乐|删除音乐|删除配乐|移除音乐|取消使用|取消选择|已选择)$/, { maxLen: 8 }).filter((el) => allowedEl(el) && !(isPanelOpen() && panel().contains(el)))[0];
			const verify = (name, timeout) => waitFor(() => {
				if (leftPage()) return "left";
				if (labelNow()) return "label";
				if (isPanelOpen()) return false;
				const gone = !triggerEl || !triggerEl.isConnected || norm(triggerEl.textContent) !== triggerText0;
				const shown = !!name && norm(getScope().root.textContent).includes(name.slice(0, 6));
				return gone || shown ? "closed" : false;
			}, timeout, 500);
			let how = "";
			for (let attempt = 1; attempt <= 3 && item; attempt++) {
				const name = item.text.slice(0, 20);
				tried.add(item.el);
				mlog(6, `选择第${attempt}首「${name.slice(0, 12)}」`);
				await hover(item.el);
				await sleep(300);
				let useBtn = findUseFor(item.el);
				if (!useBtn) {
					if (!await safeTrusted(item.el, "音乐条目")) {
						item = nextItem();
						continue;
					}
					await sleep(900);
					await hover(item.el);
					useBtn = findUseFor(item.el) || await waitFor(globalUse, 2500, 400);
				}
				if (useBtn) {
					mlog(6, "点击「使用」：" + norm(useBtn.textContent));
					if (!await safeTrusted(clickTarget(useBtn), "使用音乐")) {
						item = nextItem();
						continue;
					}
				} else mlog(6, "未出现「使用」按钮，按点击即选中处理");
				await sleep(900);
				if (leftPage()) return fail("选择音乐后页面已离开发布页");
				if (isPanelOpen()) {
					const confirm = findByText(/^(确定|确认|完成|保存)$/, {
						root: panel(),
						maxLen: 4
					}).filter((el) => !isDisabled(el) && allowedEl(el))[0];
					if (confirm) {
						mlog(6, "点击确认：" + norm(confirm.textContent));
						safeClick(clickTarget(confirm), "音乐确认");
					}
				}
				mlog(7, "校验选择结果");
				how = await verify(name, 5e3);
				if (how === "left") return fail("选择音乐后页面已离开发布页");
				if (how) {
					mlog(7, `校验通过（${how}）：${name.slice(0, 12)}`);
					return {
						ok: true,
						message: `音乐已选择：${name.slice(0, 16)}`,
						via: how
					};
				}
				if (!isPanelOpen()) break;
				mlog(7, "面板仍打开且未见选中标记，尝试下一首");
				item = nextItem();
			}
			if (isPanelOpen()) {
				await closePanel();
				return fail("已点击音乐条目/使用，但未能确认选中结果（面板仍打开），已跳过");
			}
			return {
				ok: true,
				verified: false,
				message: "已点击使用音乐，面板已关闭但未能确认入口区域变化",
				detail: musicDetail()
			};
		}
		if (step === "publish") {
			if (!params?.skipEnsure) {
				const ensured = await ensureContent({
					title: params?.title,
					html: params?.html
				});
				if (!ensured.ok) return {
					ok: false,
					message: "发布前校验失败：" + ensured.message
				};
			}
			if (params?.requireCover && !hasCover()) return {
				ok: false,
				message: "发布前校验失败：未检测到封面"
			};
			const findPublish = () => {
				const cands = Array.from(document.querySelectorAll("button,[role=\"button\"],[class*=\"button\"],[class*=\"btn\"]")).filter((el) => {
					if (!isVisible(el)) return false;
					if (el.closest("nav,[class*=\"sidebar\"],[class*=\"Sidebar\"],[class*=\"menu\"],[class*=\"Menu\"]")) return false;
					const t = norm(el.textContent);
					return t === "发布" || t === "发布文章";
				});
				const inner = cands.filter((el) => !cands.some((o) => o !== el && el.contains(o)));
				inner.sort((a, b) => {
					const pa = /primary/i.test(String(a.className)) ? 1 : 0;
					return (/primary/i.test(String(b.className)) ? 1 : 0) - pa;
				});
				return inner[0] || null;
			};
			const btn = await waitFor(() => {
				const b = findPublish();
				return b && !isDisabled(b) ? b : null;
			}, 3e4);
			if (!btn) return {
				ok: false,
				message: "未找到可点击的「发布」按钮（可能仍为禁用状态）"
			};
			const startUrl = location.href;
			log("点击发布");
			const publishTarget = clickTarget(btn);
			const clickInfo = describeClick(publishTarget, "publish");
			if (!safeClick(publishTarget, "发布按钮", { skipScope: true })) return {
				ok: false,
				message: "「发布」按钮是指向其它页面的链接，已跳过点击",
				detail: skippedClicks.join("; ")
			};
			markClicked(clickInfo);
			publishClickInfo = clickInfo;
			const successRe = /发布成功|提交成功|已提交审核|作品已发布|文章已发布|审核中/;
			const toastSel = ".semi-toast,[class*=\"toast\"],[class*=\"Toast\"],[class*=\"notification\"],[class*=\"Notification\"],[class*=\"message-\"],[class*=\"Message\"]";
			const errRe = /请(设置|选择|上传|添加|输入).{0,8}|不能为空|不得少于|至少|失败|超出|不足/;
			let confirmed = 0;
			const end = Date.now() + 25e3;
			while (Date.now() < end) {
				await sleep(700);
				if (location.href !== startUrl && !/post\/article/.test(location.href)) return {
					ok: true,
					message: "发布后页面已跳转",
					url: location.href
				};
				const bodyText = document.body.innerText || "";
				if (successRe.test(bodyText)) return {
					ok: true,
					message: "检测到发布成功提示"
				};
				const toastText = Array.from(document.querySelectorAll(toastSel)).filter(isVisible).map((e) => e.textContent || "").join("|");
				if (errRe.test(toastText)) return {
					ok: false,
					message: "发布被拒绝: " + toastText.slice(0, 80)
				};
				const m = topModal();
				if (m && confirmed < 2) {
					const c = findByText(/^(确认发布|继续发布|仍要发布|确定发布|确定|确认)$/, {
						root: m,
						maxLen: 6
					}).filter((el) => !isDisabled(el))[0];
					if (c) {
						confirmed++;
						log("确认二次弹窗:", norm(c.textContent));
						const confirmTarget = clickTarget(c);
						const confirmInfo = describeClick(confirmTarget, "confirm");
						if (safeClick(confirmTarget, "发布确认", { skipScope: true })) markClicked(confirmInfo);
					}
				}
			}
			return {
				ok: true,
				verified: false,
				message: "已点击发布，25s 内未检测到成功提示/跳转"
			};
		}
		return {
			ok: false,
			message: "未知步骤: " + step
		};
	};
	const clickGuard = step === "cover" || step === "music" ? installClickGuard() : null;
	let result;
	try {
		result = await runStep();
	} finally {
		if (clickGuard) clickGuard.restore();
	}
	if (publishClickInfo) result.clickInfo = publishClickInfo;
	if (skippedClicks.length) result.skippedClicks = skippedClicks.slice(0, 10);
	if (clickGuard && clickGuard.blocked.length) result.blockedLinks = clickGuard.blocked.slice(0, 5);
	if (isTop && step !== "publish") {
		await sleep(600);
		const verdict = guardVerdict(step, fromUrl, location.href);
		if (!verdict.ok) {
			const base = result.detail ? String(result.detail).slice(0, 1e3) : "";
			return {
				ok: false,
				urlLeft: true,
				from: fromUrl,
				to: location.href,
				message: verdict.message,
				detail: [base, result.skippedClicks && "已跳过点击: " + result.skippedClicks.join("; ")].filter(Boolean).join(" | ").slice(0, 1500)
			};
		}
	}
	return result;
}
/**
* 抖音同步处理器：填充内容 → AI 生成封面 → 选择音乐 → 发布
* 各步骤独立 try/catch，返回 steps 明细；封面失败则不点击发布
* @param {object} tab
* @param {object} content - { title, body, wechatHtml }
* @param {object} helpers - { chrome, waitForTab, withDebugger? }
*/
/** 对带 data-cose-dy-click 标记的元素发送 CDP 真实鼠标事件（moveOnly 仅悬停）。 */
async function trustedClickMarked(chrome, tabId, moveOnly, helpers) {
	const perform = async (send) => {
		const pos = (await send("Runtime.evaluate", {
			returnByValue: true,
			expression: `(() => {
        const el = document.querySelector('[data-cose-dy-click]')
        if (!el) return null
        const r = el.getBoundingClientRect()
        return r.width && r.height ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null
      })()`
		}))?.result?.value;
		if (!pos) return {
			ok: false,
			reason: "未找到标记元素或元素不可见"
		};
		await send("Input.dispatchMouseEvent", {
			type: "mouseMoved",
			x: pos.x,
			y: pos.y
		});
		if (!moveOnly) {
			const mouse = {
				x: pos.x,
				y: pos.y,
				button: "left",
				clickCount: 1
			};
			await send("Input.dispatchMouseEvent", {
				...mouse,
				type: "mousePressed",
				buttons: 1
			});
			await send("Input.dispatchMouseEvent", {
				...mouse,
				type: "mouseReleased",
				buttons: 0
			});
		}
		await new Promise((resolve) => setTimeout(resolve, 200));
		return { ok: true };
	};
	if (typeof helpers?.withDebugger === "function") try {
		return await helpers.withDebugger(tabId, async (send) => perform(send));
	} catch (e) {
		return {
			ok: false,
			reason: e?.message || String(e)
		};
	}
	if (!chrome?.debugger?.attach || !chrome.debugger.sendCommand) return {
		ok: false,
		reason: "chrome.debugger 不可用"
	};
	const debuggee = { tabId };
	let attachedByUs = false;
	const send = (method, params) => chrome.debugger.sendCommand(debuggee, method, params);
	try {
		try {
			await chrome.debugger.attach(debuggee, "1.3");
			attachedByUs = true;
		} catch (e) {
			if (!/already attached/i.test(e?.message || "")) throw e;
		}
		return await perform(send);
	} catch (e) {
		return {
			ok: false,
			reason: e?.message || String(e)
		};
	} finally {
		if (attachedByUs) await chrome.debugger.detach(debuggee).catch(() => {});
	}
}
var isDouyinArticleUrl = (url) => /\/content\/post\/article/.test(String(url || "").split(/[?#]/)[0]);
async function syncDouyinContent(tab, content, helpers) {
	const { chrome, waitForTab } = helpers;
	const diag = getDiag(helpers);
	const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
	const html = content.wechatHtml || content.body || "";
	const steps = {};
	const run = async (step, params, frameId) => {
		try {
			const r = (await chrome.scripting.executeScript({
				target: frameId ? {
					tabId: tab.id,
					frameIds: [frameId]
				} : { tabId: tab.id },
				func: douyinStepInPage,
				args: [step, params],
				world: "MAIN"
			}))?.[0]?.result ?? {
				ok: false,
				message: "脚本无返回值"
			};
			console.log(`[COSE] 抖音步骤 ${step}${frameId ? "@frame" + frameId : ""}:`, JSON.stringify(r));
			return r;
		} catch (e) {
			console.error(`[COSE] 抖音步骤 ${step} 异常:`, e);
			return {
				ok: false,
				message: "脚本异常: " + e.message,
				thrown: true
			};
		}
	};
	const runWithTrustedClicks = async (step, params) => {
		let stop = false;
		let handled = "";
		const pollOnce = async () => {
			const req = (await chrome.scripting.executeScript({
				target: { tabId: tab.id },
				func: () => window.__coseClickReq || null,
				world: "MAIN"
			}))?.[0]?.result;
			if (!req || req.id === handled) return;
			handled = req.id;
			const r = await trustedClickMarked(chrome, tab.id, req.moveOnly, helpers);
			console.log(`[COSE][抖音] 可信${req.moveOnly ? "悬停" : "点击"}:`, JSON.stringify(r));
			await chrome.scripting.executeScript({
				target: { tabId: tab.id },
				func: (id) => {
					window.__coseClickAck = id;
				},
				args: [req.id],
				world: "MAIN"
			});
		};
		const poller = (async () => {
			while (!stop) {
				await sleep(150);
				try {
					await pollOnce();
				} catch (e) {
					console.warn("[COSE][抖音] 可信点击轮询异常:", e?.message || e);
				}
			}
		})();
		try {
			await chrome.tabs.update(tab.id, { active: true }).catch(() => {});
			return await run(step, params);
		} finally {
			stop = true;
			await poller;
		}
	};
	const state = { frameId: 0 };
	const probeFrames = async () => {
		try {
			const res = await chrome.scripting.executeScript({
				target: {
					tabId: tab.id,
					allFrames: true
				},
				func: douyinStepInPage,
				args: ["probe", {}],
				world: "MAIN"
			});
			console.log("[COSE] 抖音 frame 探测:", JSON.stringify(res?.map((r) => [r.frameId, r.result])));
			return res || [];
		} catch (e) {
			console.error("[COSE] 抖音 frame 探测异常:", e);
			return [];
		}
	};
	const runWithFrames = async (step, params) => {
		let r = await run(step, params, state.frameId);
		if (r.ok || !r.noEditor) return r;
		const probes = await probeFrames();
		for (const p of probes) {
			if (p.frameId === state.frameId || !p.result?.usable) continue;
			const r2 = await run(step, params, p.frameId);
			if (r2.ok) {
				state.frameId = p.frameId;
				return r2;
			}
		}
		const frames = probes.map((p) => `frame${p.frameId}[${p.result ? p.result.usable + "/" + p.result.total : "无结果"}]`).join(" ");
		return {
			...r,
			message: `${r.message} | frames: ${frames}`.slice(0, 1800)
		};
	};
	const currentUrl = async () => {
		try {
			return (await chrome.tabs.get(tab.id))?.url || "";
		} catch (_) {
			return "";
		}
	};
	let retryNote = "";
	const STEP_LABEL = {
		fill: "填充",
		cover: "AI封面",
		music: "音乐",
		ensure: "校验",
		publish: "发布"
	};
	const short = (u) => String(u || "").slice(0, 100);
	const summarize = () => {
		let out = Object.entries(steps).map(([k, v]) => `${STEP_LABEL[k]}${v.ok ? "✓" : v.skipped ? "跳过" : "✗"}${v.message ? "(" + v.message + ")" : ""}`).join(" ");
		if (retryNote) out = `[${retryNote}] ${out}`;
		const d = steps.cover && !steps.cover.ok && steps.cover.detail;
		if (d) out += ` | 封面诊断: ${String(d).slice(0, 1500)}`;
		const md = steps.music && !steps.music.ok && steps.music.detail;
		if (md) out += ` | 音乐诊断: ${String(md).slice(0, 4800)}`;
		return out;
	};
	const detectJump = async (r, fromUrl) => {
		const now = await currentUrl();
		if (r && r.urlLeft) return {
			from: r.from || fromUrl,
			to: r.to || now
		};
		if (now && !isDouyinArticleUrl(now)) return {
			from: fromUrl,
			to: now
		};
		return null;
	};
	try {
		await waitForTab(tab.id);
		await sleep(2500);
	} catch (e) {
		console.error("[COSE] 抖音等待页面加载失败:", e);
	}
	await diag.snapshot("enter-page", tab.id);
	const runAttempt = async (skip) => {
		const st = {};
		const url0 = await currentUrl();
		st.fill = await runWithFrames("fill", {
			title: content.title,
			html
		});
		if (!st.fill.ok) return { st };
		for (const name of ["cover", "music"]) {
			await sleep(800);
			if (skip.has(name)) {
				st[name] = {
					ok: false,
					skipped: true,
					message: "该步骤上次导致页面跳转，重试时已跳过"
				};
				continue;
			}
			const before = await currentUrl() || url0;
			st[name] = name === "music" ? await runWithTrustedClicks("music", {}) : await run(name, {});
			const jump = await detectJump(st[name], before);
			if (jump) {
				st[name] = {
					...st[name],
					ok: false,
					skipped: false,
					navigated: true,
					message: `步骤${STEP_LABEL[name]}导致页面跳转：${short(jump.from)}→${short(jump.to)}`
				};
				return {
					st,
					jumped: name,
					jump
				};
			}
		}
		try {
			await waitForTab(tab.id);
		} catch (e) {
			console.error("[COSE] 抖音 ensure 前等待页面稳定失败:", e);
		}
		const before = await currentUrl() || url0;
		st.ensure = await runWithFrames("ensure", {
			title: content.title,
			html
		});
		if (!st.ensure.ok) {
			const jump = await detectJump(st.ensure, before);
			if (jump) {
				st.ensure = {
					...st.ensure,
					message: `页面已离开发布页：${short(jump.from)}→${short(jump.to)}；${st.ensure.message || ""}`.slice(0, 1800)
				};
				return {
					st,
					jumped: "ensure",
					jump
				};
			}
			if (url0 && before && url0 !== before) st.ensure.message = `${st.ensure.message} | URL已变化: ${url0.slice(0, 80)} -> ${before.slice(0, 80)}`;
		}
		return { st };
	};
	const skip = /* @__PURE__ */ new Set();
	let out = await runAttempt(skip);
	if (out.jumped) {
		const culprits = out.jumped === "ensure" ? ["cover", "music"] : [out.jumped];
		culprits.forEach((c) => skip.add(c));
		retryNote = `${culprits.map((c) => STEP_LABEL[c]).join("、")}步骤导致页面跳转（${short(out.jump.from)}→${short(out.jump.to)}），已回到发布页重试一次并跳过该步骤`;
		console.error("[COSE] 抖音", retryNote);
		try {
			await chrome.tabs.update(tab.id, { url: DouyinPlatform.publishUrl });
			await sleep(1e3);
			await waitForTab(tab.id);
			await sleep(2500);
		} catch (e) {
			console.error("[COSE] 抖音回到发布页失败:", e);
		}
		state.frameId = 0;
		out = await runAttempt(skip);
	}
	Object.assign(steps, out.st);
	for (const [name, v] of Object.entries(steps)) diag.step(`douyin:${name}`, v.ok ? "ok" : v.skipped ? "skipped" : "failed", v);
	if (!steps.fill.ok || !steps.ensure?.ok || !content.skipPublish && !steps.cover?.ok) await diag.snapshot("failure-before-publish", tab.id);
	if (!steps.fill.ok) return {
		success: false,
		message: `抖音内容填充失败: ${steps.fill.message || ""}${retryNote ? " | " + retryNote : ""}`,
		tabId: tab.id,
		steps
	};
	if (!steps.ensure || !steps.ensure.ok) {
		console.error("[COSE] 抖音 ensure 失败详情:", steps.ensure && steps.ensure.message);
		return {
			success: false,
			message: `抖音发布未完成：${summarize()}`,
			tabId: tab.id,
			steps
		};
	}
	if (content.skipPublish) return {
		success: true,
		published: false,
		message: `抖音已填充（draft 模式，未发布）：${summarize()}`,
		tabId: tab.id,
		steps
	};
	if (!steps.cover.ok) {
		steps.publish = {
			ok: false,
			skipped: true,
			message: "封面未设置，未点击发布"
		};
		return {
			success: false,
			message: `抖音已填充内容，但未发布：${summarize()}，请手动设置封面并发布`,
			tabId: tab.id,
			steps
		};
	}
	await sleep(800);
	await diag.snapshot("before-publish", tab.id);
	await diag.screenshot("before-publish", tab.id);
	const clickWatch = diag.watchClickFlag(tab.id, "publish");
	steps.publish = await run("publish", {
		requireCover: true,
		title: content.title,
		html,
		skipEnsure: !!state.frameId
	}, 0);
	if (!await clickWatch.stop() && steps.publish.clickInfo) diag.recordClick(tab.id, "publish", steps.publish.clickInfo);
	if (steps.publish.thrown) {
		await sleep(1500);
		try {
			const t = await chrome.tabs.get(tab.id);
			if (t?.url && !/post\/article/.test(t.url)) steps.publish = {
				ok: true,
				message: "发布后页面已跳转",
				url: t.url
			};
		} catch (_) {
			steps.publish = {
				ok: true,
				verified: false,
				message: "发布后标签页上下文已关闭"
			};
		}
	}
	const ok = steps.publish.ok;
	diag.step("douyin:publish", ok ? "ok" : "failed", steps.publish);
	await diag.snapshot(ok ? "end:after-publish" : "failure", tab.id);
	await diag.screenshot("after-publish", tab.id);
	return {
		success: ok,
		message: (ok ? "抖音已发布：" : "抖音发布未完成：") + summarize(),
		tabId: tab.id,
		steps
	};
}
//#endregion
//#region ../../packages/core/src/platforms/juejin.js
var JuejinPlatform = {
	id: "juejin",
	name: "Juejin",
	icon: "https://lf-web-assets.juejin.cn/obj/juejin-web/xitu_juejin_web/static/favicons/favicon-32x32.png",
	url: "https://juejin.cn",
	publishUrl: "https://juejin.cn/editor/drafts/new",
	title: "掘金",
	type: "juejin"
};
function fillJuejinContent(title, markdown, body) {
	const contentToFill = markdown || body || "";
	async function fill() {
		const titleInput = await window.waitFor("input[placeholder*=\"标题\"]");
		if (titleInput && title) {
			titleInput.focus();
			titleInput.value = title;
			titleInput.dispatchEvent(new Event("input", { bubbles: true }));
		}
		await new Promise((resolve) => setTimeout(resolve, 1e3));
		const cmElement = document.querySelector(".CodeMirror");
		if (cmElement && cmElement.CodeMirror) {
			cmElement.CodeMirror.setValue(contentToFill);
			console.log("[COSE] 掘金 CodeMirror 填充成功");
			return {
				success: true,
				method: "CodeMirror"
			};
		} else {
			const textarea = document.querySelector(".bytemd-body textarea");
			if (textarea) {
				textarea.focus();
				textarea.value = contentToFill;
				textarea.dispatchEvent(new Event("input", { bubbles: true }));
				console.log("[COSE] 掘金 textarea 填充成功");
				return {
					success: true,
					method: "textarea"
				};
			} else {
				console.log("[COSE] 掘金 未找到编辑器");
				return {
					success: false,
					error: "Editor not found"
				};
			}
		}
	}
	return fill();
}
/**
* 掘金同步处理器
* @param {object} tab - Chrome tab 对象
* @param {object} content - 内容对象 { title, body, markdown }
* @param {object} helpers - 帮助函数 { chrome, waitForTab, addTabToSyncGroup }
* @returns {Promise<{success: boolean, message?: string, tabId?: number}>}
*/
async function syncJuejinContent(tab, content, helpers) {
	const { chrome } = helpers;
	await new Promise((resolve) => setTimeout(resolve, 2e3));
	await injectUtils(chrome, tab.id);
	const fillResult = (await chrome.scripting.executeScript({
		target: { tabId: tab.id },
		func: fillJuejinContent,
		args: [
			content.title,
			content.markdown,
			content.body
		],
		world: "MAIN"
	}))?.[0]?.result;
	if (fillResult?.success) return {
		success: true,
		message: "已同步到掘金",
		tabId: tab.id
	};
	else return {
		success: false,
		message: fillResult?.error || "内容填充失败",
		tabId: tab.id
	};
}
//#endregion
//#region ../../packages/core/src/platforms/csdn.js
var CSDNPlatform = {
	id: "csdn",
	name: "CSDN",
	icon: "https://g.csdnimg.cn/static/logo/favicon32.ico",
	url: "https://blog.csdn.net",
	publishUrl: "https://editor.csdn.net/md/",
	title: "CSDN",
	type: "csdn"
};
function fillCSDNContent(title, markdown, body) {
	const contentToFill = markdown || body || "";
	async function fill() {
		const titleInput = await window.waitFor(".article-bar__title input, input[placeholder*=\"标题\"]");
		if (titleInput && title) {
			titleInput.focus();
			titleInput.value = title;
			titleInput.dispatchEvent(new Event("input", { bubbles: true }));
		}
		await new Promise((resolve) => setTimeout(resolve, 1e3));
		const editor = document.querySelector(".editor__inner[contenteditable=\"true\"], [contenteditable=\"true\"].markdown-highlighting");
		if (editor) {
			editor.focus();
			editor.textContent = "";
			editor.textContent = contentToFill;
			editor.dispatchEvent(new Event("input", { bubbles: true }));
			console.log("[COSE] CSDN contenteditable 填充成功");
			return {
				success: true,
				method: "contenteditable"
			};
		} else {
			const cmElement = document.querySelector(".CodeMirror");
			if (cmElement && cmElement.CodeMirror) {
				cmElement.CodeMirror.setValue(contentToFill);
				console.log("[COSE] CSDN CodeMirror 填充成功");
				return {
					success: true,
					method: "CodeMirror"
				};
			} else {
				console.log("[COSE] CSDN 未找到编辑器元素");
				return {
					success: false,
					error: "Editor not found"
				};
			}
		}
	}
	return fill();
}
/**
* CSDN 同步处理器
* @param {object} tab - Chrome tab 对象
* @param {object} content - 内容对象 { title, body, markdown }
* @param {object} helpers - 帮助函数 { chrome, waitForTab, addTabToSyncGroup }
* @returns {Promise<{success: boolean, message?: string, tabId?: number}>}
*/
async function syncCSDNContent(tab, content, helpers) {
	const { chrome } = helpers;
	await new Promise((resolve) => setTimeout(resolve, 2e3));
	await injectUtils(chrome, tab.id);
	const fillResult = (await chrome.scripting.executeScript({
		target: { tabId: tab.id },
		func: fillCSDNContent,
		args: [
			content.title,
			content.markdown,
			content.body
		],
		world: "MAIN"
	}))?.[0]?.result;
	if (fillResult?.success) return {
		success: true,
		message: "已同步到 CSDN",
		tabId: tab.id
	};
	else return {
		success: false,
		message: fillResult?.error || "内容填充失败",
		tabId: tab.id
	};
}
//#endregion
//#region ../../packages/core/src/platforms/toutiao.js
var ToutiaoPlatform = {
	id: "toutiao",
	name: "Toutiao",
	icon: "https://sf3-cdn-tos.toutiaostatic.com/obj/eden-cn/uhbfnupkbps/toutiao_favicon.ico",
	url: "https://mp.toutiao.com",
	publishUrl: "https://mp.toutiao.com/profile_v4/graphic/publish",
	title: "今日头条",
	type: "toutiao"
};
function fillToutiaoContentInPage(title, body, html) {
	function waitForElement(predicate, timeout = 1e4) {
		return new Promise((resolve) => {
			const el = predicate();
			if (el) return resolve(el);
			const observer = new MutationObserver(() => {
				const el = predicate();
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
				resolve(predicate());
			}, timeout);
		});
	}
	async function fillContent() {
		const titleInput = await waitForElement(() => document.querySelector("textarea[placeholder*=\"标题\"]"));
		if (titleInput && title) {
			titleInput.focus();
			Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value").set.call(titleInput, title);
			titleInput.dispatchEvent(new InputEvent("input", {
				bubbles: true,
				data: title,
				inputType: "insertText"
			}));
			titleInput.dispatchEvent(new Event("change", { bubbles: true }));
			titleInput.dispatchEvent(new Event("blur", { bubbles: true }));
			console.log("[COSE] 头条标题填充成功:", title);
		} else console.log("[COSE] 头条未找到标题输入框");
		await new Promise((resolve) => setTimeout(resolve, 500));
		const editor = await waitForElement(() => document.querySelector(".ProseMirror"));
		if (editor && html) {
			editor.focus();
			const dt = new DataTransfer();
			dt.setData("text/html", html);
			dt.setData("text/plain", html.replace(/<[^>]*>/g, ""));
			const pasteEvent = new ClipboardEvent("paste", {
				bubbles: true,
				cancelable: true,
				clipboardData: dt
			});
			editor.dispatchEvent(pasteEvent);
			if (!pasteEvent.defaultPrevented) {
				document.execCommand("insertHTML", false, html);
				editor.dispatchEvent(new InputEvent("input", { bubbles: true }));
			}
			console.log("[COSE] 头条内容(微信排版 HTML)填充成功");
			return { success: true };
		}
		if (editor && body) {
			editor.focus();
			editor.innerHTML = "";
			const lines = body.split("\n").filter((line) => line.trim() !== "");
			const selection = window.getSelection();
			const range = document.createRange();
			range.selectNodeContents(editor);
			range.collapse(false);
			selection.removeAllRanges();
			selection.addRange(range);
			const htmlContent = lines.map((line) => `<p>${line}</p>`).join("");
			document.execCommand("insertHTML", false, htmlContent);
			editor.dispatchEvent(new InputEvent("input", { bubbles: true }));
			editor.dispatchEvent(new Event("change", { bubbles: true }));
			console.log("[COSE] 头条内容填充成功");
			return { success: true };
		} else {
			console.log("[COSE] 头条未找到编辑器");
			return {
				success: false,
				error: "未找到编辑器"
			};
		}
	}
	return fillContent();
}
/**
* 今日头条同步处理器
* @param {object} tab - Chrome tab 对象
* @param {object} content - 内容对象 { title, body, markdown }
* @param {object} helpers - 帮助函数 { chrome, waitForTab, addTabToSyncGroup }
* @returns {Promise<{success: boolean, message?: string, tabId?: number}>}
*/
async function syncToutiaoContent(tab, content, helpers) {
	const { chrome, waitForTab } = helpers;
	await waitForTab(tab.id);
	await new Promise((resolve) => setTimeout(resolve, 2500));
	await injectUtils(chrome, tab.id);
	const fillResult = (await chrome.scripting.executeScript({
		target: { tabId: tab.id },
		func: fillToutiaoContentInPage,
		args: [
			content.title,
			content.body || content.markdown || "",
			content.wechatHtml || ""
		],
		world: "MAIN"
	}))?.[0]?.result;
	if (fillResult?.success) return {
		success: true,
		message: "已打开头条号并填充内容",
		tabId: tab.id
	};
	else return {
		success: false,
		message: fillResult?.error || "内容填充失败",
		tabId: tab.id
	};
}
//#endregion
//#region ../../packages/core/src/platforms/wangyihao.js
var WangyihaoPlatform = {
	id: "wangyihao",
	name: "Wangyihao",
	icon: "https://static.ws.126.net/163/f2e/news/yxybd_pc/resource/static/share-icon.png",
	url: "https://mp.163.com",
	publishUrl: "https://mp.163.com/#/article-publish",
	title: "网易号",
	type: "wangyihao"
};
function fillWangyihaoContent(title, htmlBody) {
	async function fill() {
		const titleInput = await window.waitFor("textarea.netease-textarea", 1e4) || await window.waitFor("textarea[placeholder*=\"标题\"]", 3e3);
		if (titleInput && title) {
			titleInput.focus();
			Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value").set.call(titleInput, title);
			titleInput.dispatchEvent(new InputEvent("input", {
				bubbles: true,
				data: title,
				inputType: "insertText"
			}));
			titleInput.dispatchEvent(new Event("change", { bubbles: true }));
			titleInput.dispatchEvent(new Event("blur", { bubbles: true }));
			console.log("[COSE] 网易号标题已填充");
		} else console.log("[COSE] 网易号未找到标题输入框");
		const editor = await window.waitFor(".public-DraftEditor-content", 1e4) || await window.waitFor("[contenteditable=\"true\"]", 3e3);
		if (editor && htmlBody) {
			editor.focus();
			const placeholder = editor.querySelector("[data-text=\"true\"]");
			if (placeholder && placeholder.textContent.includes("请输入正文")) editor.innerHTML = "";
			const dt = new DataTransfer();
			dt.setData("text/html", htmlBody);
			dt.setData("text/plain", htmlBody.replace(/<[^>]*>/g, ""));
			const pasteEvent = new ClipboardEvent("paste", {
				bubbles: true,
				cancelable: true,
				clipboardData: dt
			});
			editor.dispatchEvent(pasteEvent);
			console.log("[COSE] 网易号内容已通过 paste 事件注入");
			return { success: true };
		} else {
			console.log("[COSE] 网易号未找到编辑器元素");
			return {
				success: false,
				error: "Editor not found"
			};
		}
	}
	return fill();
}
/**
* 网易号同步处理器
* 网易号使用剪贴板 HTML 粘贴到 Draft.js 编辑器
* @param {object} tab - Chrome tab 对象
* @param {object} content - 内容对象 { title, body, markdown, wechatHtml }
* @param {object} helpers - 帮助函数 { chrome, waitForTab, addTabToSyncGroup }
* @returns {Promise<{success: boolean, message?: string, tabId?: number}>}
*/
async function syncWangyihaoContent(tab, content, helpers) {
	const { chrome, waitForTab } = helpers;
	await waitForTab(tab.id);
	await injectUtils(chrome, tab.id);
	const htmlContent = content.wechatHtml || content.body;
	console.log("[COSE] 网易号 HTML 内容长度:", htmlContent?.length || 0);
	const fillResult = (await chrome.scripting.executeScript({
		target: { tabId: tab.id },
		func: fillWangyihaoContent,
		args: [content.title, htmlContent],
		world: "MAIN"
	}))?.[0]?.result;
	if (fillResult?.success) return {
		success: true,
		message: "已同步到网易号",
		tabId: tab.id
	};
	else return {
		success: false,
		message: fillResult?.error || "网易号内容填充失败",
		tabId: tab.id
	};
}
var LOGIN_CHECK_CONFIG = {
	juejin: {
		api: "https://api.juejin.cn/user_api/v1/user/get",
		method: "GET",
		checkLogin: (response) => response?.err_no === 0 && response?.data?.user_id,
		getUserInfo: (response) => ({
			username: response?.data?.user_name,
			avatar: response?.data?.avatar_large
		})
	},
	zhihu: {
		api: "https://www.zhihu.com/api/v4/me",
		method: "GET",
		checkLogin: (response) => response?.id,
		getUserInfo: (response) => ({
			username: response?.name,
			avatar: response?.avatar_url
		})
	},
	toutiao: {
		api: "https://mp.toutiao.com/mp/agw/creator_center/user_info?app_id=1231",
		method: "GET",
		checkLogin: (response) => response?.code === 0 && response?.name,
		getUserInfo: (response) => ({
			username: response?.name,
			avatar: response?.avatar_url
		})
	},
	baijiahao: {
		api: "https://baijiahao.baidu.com/builder/app/appinfo",
		method: "GET",
		checkLogin: (response) => response?.errno === 0 && response?.data?.user?.name,
		getUserInfo: (response) => ({
			username: response?.data?.user?.name,
			avatar: response?.data?.user?.avatar
		})
	},
	douyin: {
		api: "https://creator.douyin.com/web/api/media/user/info/",
		method: "GET",
		checkLogin: (response) => response?.status_code === 0 && (response?.user?.uid || response?.user_info?.uid),
		getUserInfo: (response) => ({
			username: response?.user?.nickname || response?.user_info?.nickname,
			avatar: response?.user?.avatar_thumb?.url_list?.[0] || response?.user_info?.avatar_thumb?.url_list?.[0]
		})
	}
};
//#endregion
//#region ../../packages/detection/src/utils.js
/**
* Convert an avatar URL to a base64 data URL to bypass CORS/ORB blocking.
* The service worker can fetch with a custom Referer header.
* @param {string} avatarUrl - The original avatar URL
* @param {string} referer - The Referer header to use for the fetch
* @returns {Promise<string>} - base64 data URL, or original URL if conversion fails
*/
async function convertAvatarToBase64(avatarUrl, referer) {
	try {
		const imgResp = await fetch(avatarUrl, { headers: { Referer: referer } });
		if (imgResp.ok) {
			const blob = await imgResp.blob();
			const buffer = await blob.arrayBuffer();
			const bytes = new Uint8Array(buffer);
			let binary = "";
			for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
			const base64 = btoa(binary);
			return `data:${blob.type || "image/jpeg"};base64,${base64}`;
		}
	} catch (e) {
		console.log("[COSE] avatar base64 conversion failed:", e.message);
	}
	return avatarUrl;
}
async function checkLoginByCookie(platformId, config) {
	try {
		const cookieMap = {};
		if (config.cookieNames) for (const name of config.cookieNames) {
			const cookie = await chrome.cookies.get({
				url: config.cookieUrl || `https://${config.cookieDomain}`,
				name
			});
			if (cookie) cookieMap[name] = cookie.value;
		}
		console.log(`[COSE] ${platformId} 找到的cookies:`, Object.keys(cookieMap));
		if (!(config.cookieNames && config.cookieNames.some((name) => cookieMap[name]))) {
			console.log(`[COSE] ${platformId} 未找到登录 cookie`);
			return { loggedIn: false };
		}
		if (config.customCheck && config.checkCookieValue) {
			console.log(`[COSE] ${platformId} 使用自定义 cookie 检测`);
			const result = config.checkCookieValue(cookieMap);
			console.log(`[COSE] ${platformId} 自定义检测结果:`, result);
			return result;
		}
		let username = "";
		let avatar = "";
		if (config.getUsernameFromCookie && config.usernameCookie) username = decodeURIComponent(cookieMap[config.usernameCookie] || "");
		if (config.fetchAvatar && typeof config.fetchAvatar === "function") try {
			const fetchedAvatar = await config.fetchAvatar(cookieMap);
			if (fetchedAvatar) {
				avatar = fetchedAvatar;
				console.log(`[COSE] ${platformId} 找到头像:`, avatar);
			}
		} catch (e) {
			console.log(`[COSE] ${platformId} 获取头像失败:`, e.message);
		}
		return {
			loggedIn: true,
			username,
			avatar
		};
	} catch (e) {
		console.log(`[COSE] ${platformId} Cookie 检测失败:`, e.message);
		return {
			loggedIn: false,
			error: e.message
		};
	}
}
async function detectByApi(platformId, config) {
	try {
		console.log(`[COSE] ${platformId} 开始 API 检测: ${config.api}`);
		const controller = new AbortController();
		const timeoutId = setTimeout(() => controller.abort(), 8e3);
		let cookieStr = "";
		try {
			const domain = new URL(config.api).hostname.split(".").slice(-2).join(".");
			const domainCookies = await chrome.cookies.getAll({ domain: `.${domain}` });
			const urlCookies = await chrome.cookies.getAll({ url: config.api });
			const allCookies = [...domainCookies, ...urlCookies];
			const seen = /* @__PURE__ */ new Set();
			cookieStr = allCookies.filter((c) => {
				const key = `${c.name}=${c.value}`;
				if (seen.has(key)) return false;
				seen.add(key);
				return true;
			}).map((c) => `${c.name}=${c.value}`).join("; ");
		} catch (e) {
			console.log(`[COSE] ${platformId} cookie 收集失败:`, e.message);
		}
		const origin = new URL(config.api).origin;
		const fetchOptions = {
			method: config.method || "GET",
			headers: {
				Accept: config.isHtml ? "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8" : "application/json",
				"Cache-Control": "no-cache",
				...cookieStr ? { Cookie: cookieStr } : {},
				Origin: origin,
				Referer: origin + "/",
				...config.headers || {}
			},
			signal: controller.signal
		};
		if (config.body) fetchOptions.body = config.body;
		const response = await fetch(config.api, fetchOptions);
		clearTimeout(timeoutId);
		console.log(`[COSE] ${platformId} API 响应状态: ${response.status}`);
		let data = null;
		if (config.isHtml) try {
			data = await response.text();
		} catch (e) {
			data = "";
		}
		else try {
			data = await response.json();
		} catch (e) {
			data = null;
		}
		const loggedIn = config.checkLogin(data);
		if (loggedIn && config.getUserInfo) {
			const userInfo = config.getUserInfo(data);
			console.log(`[COSE] ${platformId} 用户信息:`, userInfo);
			return {
				loggedIn: true,
				...userInfo
			};
		}
		return { loggedIn: !!loggedIn };
	} catch (error) {
		console.log(`[COSE] ${platformId} API 检测失败: ${error.message}`);
		return {
			loggedIn: false,
			error: error.message
		};
	}
}
//#endregion
//#region ../../packages/detection/src/platforms/csdn.js
/**
* CSDN platform detection logic
* Strategy:
* 1. Check 'UserName' cookie (reliable indicator of login)
* 2. Use 'UserNick' cookie for display name (UserName is the user ID, UserNick is the display name)
* 3. If logged in, fetch public blog page to get avatar
*/
async function detectCSDNUser() {
	try {
		console.log("[COSE] CSDN Detection: Starting cookie check");
		const userNameCookie = await chrome.cookies.get({
			url: "https://www.csdn.net",
			name: "UserName"
		});
		if (userNameCookie && userNameCookie.value) {
			const userId = userNameCookie.value;
			console.log(`[COSE] CSDN UserName cookie found: ${userId}`);
			const userNickCookie = await chrome.cookies.get({
				url: "https://www.csdn.net",
				name: "UserNick"
			});
			const username = userNickCookie && userNickCookie.value ? decodeURIComponent(userNickCookie.value) : userId;
			console.log(`[COSE] CSDN display name: ${username}`);
			let avatar = "";
			try {
				const blogUrl = `https://blog.csdn.net/${userId}`;
				const blogHtml = await (await fetch(blogUrl, { method: "GET" })).text();
				const avatarMatch = blogHtml.match(/<img[^>]*src=["'](https:\/\/(?:profile|i-avatar)\.csdnimg\.cn\/[^"']+)["']/i) || blogHtml.match(/<img[^>]*class=["']avatar[^"']*["'][^>]*src=["']([^"']+)["']/i);
				if (avatarMatch) avatar = avatarMatch[1];
			} catch (e) {
				console.warn("[COSE] CSDN Avatar fetch failed:", e);
			}
			if (avatar && avatar.includes("csdnimg.cn")) avatar = await convertAvatarToBase64(avatar, "https://blog.csdn.net/");
			return {
				loggedIn: true,
				username,
				avatar
			};
		}
		console.log("[COSE] CSDN: No login detected");
		return { loggedIn: false };
	} catch (e) {
		console.error("[COSE] CSDN Detection Error:", e);
		return {
			loggedIn: false,
			error: e.message
		};
	}
}
//#endregion
//#region ../../packages/detection/src/platforms/xiaohongshu.js
/**
* Xiaohongshu (Little Red Book) platform detection logic
* Strategy:
* 1. Check `a1` cookie on creator.xiaohongshu.com as login indicator
* 2. Best-effort: fetch user info via offscreen document or open tab
* 3. Fall back to chrome.storage.local cache for user details
*/
async function detectXiaohongshuUser() {
	try {
		const a1Cookie = await chrome.cookies.get({
			url: "https://creator.xiaohongshu.com",
			name: "a1"
		});
		if (!a1Cookie || !a1Cookie.value) return { loggedIn: false };
		try {
			const offscreenDetect = globalThis.__coseDetectXiaohongshu;
			if (offscreenDetect) {
				const offResult = await offscreenDetect();
				if (offResult && offResult.loggedIn) {
					const userInfo = {
						...offResult,
						cachedAt: Date.now()
					};
					await chrome.storage.local.set({ xiaohongshu_user: userInfo });
					return {
						loggedIn: true,
						username: offResult.username || "",
						avatar: offResult.avatar || ""
					};
				}
			}
		} catch (e) {
			console.log("[COSE] xiaohongshu offscreen detection failed:", e.message);
		}
		try {
			const tabs = await chrome.tabs.query({ url: "https://creator.xiaohongshu.com/*" });
			if (tabs.length > 0) {
				const result = (await chrome.scripting.executeScript({
					target: { tabId: tabs[0].id },
					func: async () => {
						try {
							const response = await fetch("https://creator.xiaohongshu.com/api/galaxy/user/info", {
								method: "GET",
								credentials: "include",
								headers: { Accept: "application/json" }
							});
							if (!response.ok) return null;
							const data = await response.json();
							if (data?.success === true && data?.code === 0 && data?.data?.userId) return {
								loggedIn: true,
								username: data.data.userName || data.data.redId || "",
								avatar: data.data.userAvatar || "",
								userId: data.data.userId
							};
							return null;
						} catch (e) {
							return null;
						}
					}
				}))?.[0]?.result;
				if (result && result.loggedIn) {
					const userInfo = {
						...result,
						cachedAt: Date.now()
					};
					await chrome.storage.local.set({ xiaohongshu_user: userInfo });
					return {
						loggedIn: true,
						username: userInfo.username || "",
						avatar: userInfo.avatar || ""
					};
				}
			}
		} catch (e) {
			console.log("[COSE] xiaohongshu tab detection failed:", e.message);
		}
		const cachedUser = (await chrome.storage.local.get("xiaohongshu_user")).xiaohongshu_user;
		if (cachedUser && cachedUser.username) {
			if (Date.now() - (cachedUser.cachedAt || 0) < 6048e5) {
				console.log("[COSE] xiaohongshu 从缓存读取:", cachedUser.username);
				return {
					loggedIn: true,
					username: cachedUser.username || "",
					avatar: cachedUser.avatar || ""
				};
			}
		}
		return {
			loggedIn: true,
			username: "",
			avatar: ""
		};
	} catch (e) {
		console.log("[COSE] xiaohongshu 检测失败:", e.message);
		return { loggedIn: false };
	}
}
//#endregion
//#region ../../packages/detection/src/platforms/bilibili.js
/**
* Bilibili platform detection logic
* Strategy:
* 1. Call https://api.bilibili.com/x/web-interface/nav API
* 2. Extract username (uname) and avatar (face)
* 3. Convert hdslb.com avatar to base64 data URL to bypass CORS/ORB
*/
async function detectBilibiliUser() {
	try {
		const data = await (await fetch("https://api.bilibili.com/x/web-interface/nav", {
			method: "GET",
			credentials: "include",
			headers: {
				Accept: "application/json",
				"Cache-Control": "no-cache"
			}
		})).json();
		if (data?.code !== 0 || !data?.data?.isLogin) return { loggedIn: false };
		const username = data.data.uname || "";
		let avatar = data.data.face || "";
		if (avatar && avatar.includes("hdslb.com")) avatar = await convertAvatarToBase64(avatar, "https://www.bilibili.com/");
		return {
			loggedIn: true,
			username,
			avatar
		};
	} catch (e) {
		console.log(`[COSE] bilibili 检测失败:`, e.message);
		return { loggedIn: false };
	}
}
//#endregion
//#region ../../packages/detection/src/platforms/wangyihao.js
/**
* 网易号 detection logic
* Strategy:
* 1. Collect cookies via chrome.cookies.getAll (MV3 service worker compatible)
* 2. Fetch user info via mp.163.com/wemedia/navinfo.do with cookies attached manually
* 3. Extract username and avatar from API response
*/
async function detectWangyihaoUser() {
	try {
		const cookies = await chrome.cookies.getAll({ domain: ".163.com" });
		const mpCookies = await chrome.cookies.getAll({ url: "https://mp.163.com" });
		const allCookies = [...cookies, ...mpCookies];
		const seen = /* @__PURE__ */ new Set();
		const cookieStr = allCookies.filter((c) => {
			const key = `${c.name}=${c.value}`;
			if (seen.has(key)) return false;
			seen.add(key);
			return true;
		}).map((c) => `${c.name}=${c.value}`).join("; ");
		if (!cookieStr) return { loggedIn: false };
		const response = await fetch(`https://mp.163.com/wemedia/navinfo.do?_=${Date.now()}`, {
			method: "GET",
			headers: {
				Accept: "application/json",
				Cookie: cookieStr
			}
		});
		if (!response.ok) return { loggedIn: false };
		const data = await response.json();
		if (data?.code !== 1 || !data?.data?.wemediaId) return { loggedIn: false };
		const username = data.data.tname || "";
		let avatar = data.data.icon || "";
		if (avatar && (avatar.includes("126.net") || avatar.includes("163.com"))) avatar = await convertAvatarToBase64(avatar, "https://mp.163.com/");
		return {
			loggedIn: true,
			username,
			avatar
		};
	} catch (e) {
		console.error("[COSE] Wangyihao Detection Error:", e);
		return {
			loggedIn: false,
			error: e.message
		};
	}
}
//#endregion
//#region ../../packages/core/src/lib-platforms.js
var COSE_PLATFORMS_LIB_API_VERSION = 1;
var MULTI_PLATFORM_IDS = [
	"zhihu",
	"xiaohongshu",
	"bilibili",
	"douyin",
	"juejin",
	"csdn",
	"toutiao",
	"wangyihao"
];
var AUTO_PUBLISH_PLATFORM_IDS = [
	"zhihu",
	"bilibili",
	"xiaohongshu",
	"douyin"
];
var WECHAT_HTML_PLATFORM_IDS = [
	"xiaohongshu",
	"bilibili",
	"douyin",
	"toutiao",
	"wangyihao"
];
var PLATFORM_BY_ID = {
	zhihu: ZhihuPlatform,
	xiaohongshu: XiaohongshuPlatform,
	bilibili: BilibiliPlatform,
	douyin: DouyinPlatform,
	juejin: JuejinPlatform,
	csdn: CSDNPlatform,
	toutiao: ToutiaoPlatform,
	wangyihao: WangyihaoPlatform
};
var AUTO_PUBLISH_IDS = new Set(AUTO_PUBLISH_PLATFORM_IDS);
var WECHAT_HTML_IDS = new Set(WECHAT_HTML_PLATFORM_IDS);
var MULTI_PLATFORMS = MULTI_PLATFORM_IDS.map((id) => {
	const platform = PLATFORM_BY_ID[id];
	const autoPublish = AUTO_PUBLISH_IDS.has(id);
	return {
		id: platform.id,
		name: platform.name,
		title: platform.title,
		url: platform.url,
		publishUrl: platform.publishUrl,
		type: platform.type,
		autoPublish,
		draftOnly: !autoPublish,
		usesWechatHtml: WECHAT_HTML_IDS.has(id)
	};
});
var MULTI_SYNC_HANDLERS = {
	zhihu: syncZhihuContent,
	xiaohongshu: syncXiaohongshuContent,
	bilibili: syncBilibiliContent,
	douyin: syncDouyinContent,
	juejin: syncJuejinContent,
	csdn: syncCSDNContent,
	toutiao: syncToutiaoContent,
	wangyihao: syncWangyihaoContent
};
var MULTI_PLATFORM_DETECTORS = {
	csdn: detectCSDNUser,
	xiaohongshu: detectXiaohongshuUser,
	bilibili: detectBilibiliUser,
	wangyihao: detectWangyihaoUser
};
async function detectUser(platformId) {
	if (MULTI_PLATFORM_DETECTORS[platformId]) return MULTI_PLATFORM_DETECTORS[platformId]();
	const config = LOGIN_CHECK_CONFIG[platformId];
	if (config) {
		if (config.useCookie || config.cookieNames && config.cookieNames.length > 0) return checkLoginByCookie(platformId, config);
		if (config.api) return detectByApi(platformId, config);
	}
	return {
		loggedIn: false,
		error: "No detection available"
	};
}
//#endregion
export { AUTO_PUBLISH_PLATFORM_IDS, BilibiliPlatform, COSE_PLATFORMS_LIB_API_VERSION, CSDNPlatform, DouyinPlatform, JuejinPlatform, LOGIN_CHECK_CONFIG, MULTI_PLATFORMS, MULTI_PLATFORM_IDS, MULTI_SYNC_HANDLERS, ToutiaoPlatform, WECHAT_HTML_PLATFORM_IDS, WangyihaoPlatform, XiaohongshuPlatform, ZhihuPlatform, detectUser, syncBilibiliContent, syncCSDNContent, syncDouyinContent, syncJuejinContent, syncToutiaoContent, syncWangyihaoContent, syncXiaohongshuContent, syncZhihuContent };
