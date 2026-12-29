/**
 * 带编号的控件快照与按引用操作。参考 browser-use/jev-ultrafast 的 snapshot.js。
 * 这些函数通过 chrome.scripting.executeScript 注入，必须自包含（不能引用模块变量）。
 * 默认在隔离世界执行：节点缓存挂在该世界的 window 上，页面脚本读不到。
 */

export function snapshotControls(opts) {
  const o = opts || {};
  if (!document.body) return null;
  const maxItems = Math.min(Math.max(Number(o.limit) || 120, 10), 250);
  const textLimit = Math.min(Math.max(Number(o.textLimit) || 3000, 0), 6000);
  const viewportOnly = o.viewportOnly !== false;

  const cache = (window.__pagelensSnap ||= { ids: new WeakMap(), nodes: new Map(), meta: new Map(), next: 1, generation: 0 });
  cache.meta ||= new Map();
  cache.generation = (Number(cache.generation) || 0) + 1;
  const identity = (el) => {
    if (!cache.ids.has(el)) cache.ids.set(el, cache.next++);
    const id = cache.ids.get(el);
    cache.nodes.set(id, el);
    return id;
  };
  for (const [id, el] of cache.nodes) {
    if (!el.isConnected) {
      cache.nodes.delete(id);
      cache.meta.delete(id);
    }
  }

  const visible = (el) => {
    if (el.closest?.('[aria-hidden="true"],[inert]')) return false;
    if (typeof el.checkVisibility === "function") {
      return el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
    }
    const st = getComputedStyle(el);
    return st.display !== "none" && st.visibility !== "hidden" && Number(st.opacity) !== 0;
  };

  const clean = (s) => String(s || "").replace(/\s+/g, " ").trim();
  const name = (el, seen = new Set()) => {
    if (!el || seen.has(el)) return "";
    seen.add(el);
    const referenced = (el.getAttribute("aria-labelledby") || "")
      .split(/\s+/)
      .map((id) => name(el.getRootNode().getElementById?.(id), seen))
      .filter(Boolean)
      .join(" ");
    if (referenced) return clean(referenced);
    const aria = el.getAttribute("aria-label");
    if (aria) return clean(aria);
    const labels = [...(el.labels || [])].map((l) => name(l, seen)).filter(Boolean).join(" ");
    if (labels) return clean(labels);
    if (["button", "submit", "reset"].includes(el.type) && el.value) return clean(el.value);
    const alt = el.getAttribute("alt");
    if (alt) return clean(alt);
    if (el.tagName !== "INPUT" && el.tagName !== "TEXTAREA" && el.tagName !== "SELECT") {
      let text = [...el.childNodes]
        .map((n) =>
          n.nodeType === 3
            ? n.textContent
            : n.nodeType === 1 && n.getAttribute("aria-hidden") !== "true"
              ? name(n, seen)
              : "",
        )
        .join(" ");
      if (!clean(text) && el.shadowRoot) text = el.shadowRoot.textContent || "";
      if (clean(text)) return clean(text);
    }
    return clean(el.getAttribute("title") || el.getAttribute("placeholder") || "");
  };

  const roles = [
    "button", "link", "checkbox", "radio", "switch", "tab", "menuitem", "menuitemradio",
    "menuitemcheckbox", "option", "gridcell", "combobox", "textbox", "searchbox", "spinbutton", "treeitem",
  ];
  const selector =
    'a[href],button,input,textarea,select,summary,[contenteditable="true"],[contenteditable=""],[onclick],[tabindex]:not([tabindex^="-"]),' +
    roles.map((r) => `[role="${r}"]`).join(",");
  const role = (el) => {
    const explicit = el.getAttribute("role");
    if (roles.includes(explicit)) return explicit;
    const tag = el.tagName;
    if (tag === "BUTTON" || tag === "SUMMARY") return "button";
    if (tag === "A") return "link";
    if (tag === "SELECT") return "combobox";
    const editableAttr = el.getAttribute?.("contenteditable");
    if (tag === "TEXTAREA" || el.isContentEditable || (editableAttr != null && String(editableAttr).toLowerCase() !== "false")) return "textbox";
    if (tag === "INPUT") {
      const t = el.type;
      if (t === "checkbox" || t === "radio") return t;
      if (["button", "submit", "reset", "image"].includes(t)) return "button";
      if (t === "search") return "searchbox";
      if (t === "number") return "spinbutton";
      return "textbox";
    }
    return "button";
  };
  cache.name = name;
  cache.role = role;
  cache.visible = visible;

  const found = [];
  const gather = (root) => {
    for (const el of root.querySelectorAll(selector)) found.push(el);
    for (const host of root.querySelectorAll("*")) if (host.shadowRoot) gather(host.shadowRoot);
  };
  gather(document);

  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const items = [];
  const seen = new Set();
  for (const el of found) {
    if (seen.has(el)) continue;
    seen.add(el);
    if (["file", "hidden"].includes(el.type)) continue;
    if (el.matches?.(":disabled") || el.closest?.('[aria-disabled="true"]')) continue;
    if (!visible(el)) continue;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) continue;
    const cx = r.x + r.width / 2;
    const cy = r.y + r.height / 2;
    if (viewportOnly && (cx < 0 || cy < 0 || cx >= vw || cy >= vh)) continue;
    const r0 = role(el);
    if (r0 === "gridcell" && el.querySelector("button,[role='button']")) continue;
    const tag = el.tagName;
    const isSecret = el.type === "password";
    const label = name(el).slice(0, 80) || r0;
    const nodeId = identity(el);
    cache.meta.set(nodeId, {
      generation: cache.generation,
      tag: tag.toLowerCase(),
      role: r0,
      type: el.getAttribute("type") || "",
      name: label,
    });
    const item = {
      node: nodeId,
      role: r0,
      label,
      rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
    };
    for (const key of ["checked", "selected", "expanded"]) {
      const v = el.getAttribute("aria-" + key);
      if (v !== null) item[key] = v;
    }
    if (el.type === "checkbox" || el.type === "radio") item.checked = String(el.checked);
    if (tag === "SELECT") {
      item.kind = "select";
      item.value = [...el.selectedOptions].map((x) => clean(x.label || x.text)).join(", ");
      item.options = [...el.options]
        .filter((x) => !x.disabled && !x.closest("optgroup[disabled]"))
        .slice(0, 40)
        .map((x) => ({ value: x.value, label: clean(x.label || x.text).slice(0, 60) }));
    } else {
      const editable =
        !el.readOnly &&
        el.getAttribute("aria-readonly") !== "true" &&
        (["textbox", "searchbox", "spinbutton"].includes(r0) ||
          (r0 === "combobox" && (tag === "INPUT" || tag === "TEXTAREA")));
      item.kind = editable ? "fill" : "click";
      if (isSecret) item.secret = true;
      else if (editable) item.value = "value" in el ? String(el.value).slice(0, 120) : clean(el.innerText).slice(0, 120);
    }
    items.push(item);
  }
  items.sort((a, b) => Math.round(a.rect.y / 12) - Math.round(b.rect.y / 12) || a.rect.x - b.rect.x);
  const omitted = Math.max(0, items.length - maxItems);
  items.length = Math.min(items.length, maxItems);

  const words = [];
  let length = 0;
  if (textLimit > 0) {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    let node;
    while ((node = walker.nextNode()) && length < textLimit) {
      const value = clean(node.textContent);
      const parent = node.parentElement;
      if (!value || !parent || parent.closest("script,style,noscript,template") || !visible(parent)) continue;
      range.selectNodeContents(node);
      const r = range.getBoundingClientRect();
      if (r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < vh && r.right > 0 && r.left < vw) {
        words.push(value);
        length += value.length;
      }
    }
  }

  return {
    generation: cache.generation,
    url: location.href,
    title: document.title || "",
    isTop: window === window.top,
    w: vw,
    h: vh,
    scroll: { y: Math.round(window.scrollY), height: document.documentElement.scrollHeight },
    text: words.join("\n").slice(0, textLimit),
    items,
    omitted,
  };
}

/**
 * 对 snapshotControls 返回的节点执行动作。
 * kind: click | fill | select
 * spec: { node, label, value, submit }
 */
export async function actOnRef(kind, spec) {
  const o = spec || {};
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const clean = (s) => String(s || "").replace(/\s+/g, " ").trim();
  const cache = window.__pagelensSnap;
  const stale = (why) => ({ ok: false, stale: true, error: `${why}，请重新 snapshot_controls 后再操作` });

  if (o.expectedOrigin && location.origin !== o.expectedOrigin) {
    return stale(`目标来源已变化（当前 ${location.origin}，期望 ${o.expectedOrigin}）`);
  }
  if (o.expectedGeneration != null && Number(o.expectedGeneration) !== Number(cache?.generation)) {
    return stale(`快照代次不匹配（当前 ${cache?.generation ?? "无"}，期望 ${o.expectedGeneration}）`);
  }
  const el = cache?.nodes.get(Number(o.node));
  if (!el || !el.isConnected) return stale("目标元素已不在页面上");
  const meta = cache.meta?.get(Number(o.node));
  if (meta) {
    const tag = el.tagName.toLowerCase();
    const type = el.getAttribute("type") || "";
    if (meta.tag !== tag || (meta.type || "") !== type) {
      return stale(`目标标签或类型已变化（${meta.tag}/${meta.type || "-"} → ${tag}/${type || "-"}）`);
    }
    if (meta.role && cache.role && meta.role !== cache.role(el)) {
      return stale(`目标角色已变化（${meta.role} → ${cache.role(el)}）`);
    }
  }
  if (!cache.visible(el)) return stale("目标元素已不可见");
  if (o.label != null) {
    const now = clean(cache.name(el)).slice(0, 80) || cache.role(el);
    if (now !== clean(o.label).slice(0, 80)) return stale(`目标名称已变化（现为「${now}」）`);
  }
  if (el.disabled || el.matches?.(":disabled") || el.getAttribute("aria-disabled") === "true" || el.closest?.('[aria-disabled="true"]')) {
    return { ok: false, disabled: true, error: "目标已禁用" };
  }

  const describe = (n) => ({
    tag: n.tagName.toLowerCase(),
    id: n.id || "",
    text: clean(n.innerText || n.value || n.getAttribute?.("aria-label")).slice(0, 80),
  });
  const composedContains = (a, b) => {
    for (let n = b; n; n = n.parentNode || n.host) if (n === a) return true;
    return false;
  };
  const deepFromPoint = (x, y) => {
    let hit = document.elementFromPoint(x, y);
    while (hit?.shadowRoot && typeof hit.shadowRoot.elementFromPoint === "function") {
      const inner = hit.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === hit) break;
      hit = inner;
    }
    return hit;
  };

  el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  const r = el.getBoundingClientRect();
  if (r.width <= 0 || r.height <= 0) return stale("目标元素没有可点击区域");
  const cx = r.x + r.width / 2;
  const cy = r.y + r.height / 2;
  if (cx < 0 || cy < 0 || cx >= window.innerWidth || cy >= window.innerHeight) {
    return { ok: false, error: "目标元素在视口外，无法操作（可能在内部滚动容器里）" };
  }
  const hit = deepFromPoint(cx, cy);
  if (hit && !composedContains(el, hit)) {
    return {
      ok: false,
      covered: true,
      error: "目标被其他元素遮挡（弹窗/遮罩/悬浮层），先处理遮挡物或关闭它",
      blocker: describe(hit),
    };
  }

  const settle = async (combobox) => {
    if (combobox) {
      const t0 = performance.now();
      while (performance.now() - t0 < 200) {
        const box = document.querySelector('[role="listbox"],[role="option"]');
        if (box && cache.visible(box)) return;
        await sleep(25);
      }
      return;
    }
    await Promise.race([
      new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res))),
      sleep(50),
    ]);
  };

  if (kind === "click") {
    const stateOf = (node) => [
      node.isConnected,
      node.checked,
      node.value,
      node.open,
      node.getAttribute?.("aria-checked"),
      node.getAttribute?.("aria-selected"),
      node.getAttribute?.("aria-expanded"),
      node.getAttribute?.("aria-pressed"),
    ];
    el.focus?.();
    const beforeUrl = location.href;
    const beforeScrollX = window.scrollX;
    const beforeScrollY = window.scrollY;
    const beforeActive = document.activeElement;
    const beforeState = stateOf(el);
    let observed = false;
    const markObserved = () => { observed = true; };
    const eventNames = ["submit", "hashchange", "popstate", "beforeunload", "change", "input"];
    for (const name of eventNames) window.addEventListener?.(name, markObserved, true);
    const observers = [];
    if (typeof MutationObserver === "function") {
      const watchRoots = new Set();
      if (document.documentElement) watchRoots.add(document.documentElement);
      else if (document.body) watchRoots.add(document.body);
      const rootNode = el.getRootNode?.();
      if (rootNode && rootNode !== document && rootNode.nodeType === 11) watchRoots.add(rootNode);
      for (const root of watchRoots) {
        const observer = new MutationObserver(markObserved);
        observer.observe(root, { childList: true, subtree: true, attributes: true, characterData: true });
        observers.push(observer);
      }
    }
    try {
      const init = { bubbles: true, cancelable: true, clientX: cx, clientY: cy, view: window };
      for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup"]) {
        const Ctor = type.startsWith("pointer") && typeof PointerEvent === "function" ? PointerEvent : MouseEvent;
        el.dispatchEvent(new Ctor(type, init));
      }
      el.click();
      await settle(false);
      for (const observer of observers) {
        if (observer.takeRecords().length > 0) observed = true;
      }
    } finally {
      for (const observer of observers) observer.disconnect();
      for (const name of eventNames) window.removeEventListener?.(name, markObserved, true);
    }
    const afterState = stateOf(el);
    const stateChanged = beforeState.some((v, i) => v !== afterState[i]);
    const effectObserved =
      observed ||
      location.href !== beforeUrl ||
      window.scrollX !== beforeScrollX ||
      window.scrollY !== beforeScrollY ||
      document.activeElement !== beforeActive ||
      stateChanged;
    return { ok: true, action: "click", match: describe(el), url: location.href, effectObserved };
  }

  const richText = (node) => {
    if (!node || node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement) return false;
    if (node.isContentEditable) return true;
    const raw = node.getAttribute?.("contenteditable");
    return raw != null && String(raw).toLowerCase() !== "false";
  };
  const canFill = (node) => {
    if (!node || node.disabled || node.readOnly) return false;
    if (node.getAttribute?.("aria-disabled") === "true" || node.getAttribute?.("aria-readonly") === "true") return false;
    if (richText(node)) return true;
    const field = node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement;
    if (!field) return false;
    const type = String(node.getAttribute?.("type") || node.type || "").toLowerCase();
    if (["button", "submit", "reset", "checkbox", "radio", "file", "image", "hidden"].includes(type)) return false;
    return true;
  };

  if (kind === "fill") {
    if (!canFill(el)) return { ok: false, error: "目标不可编辑" };
    const value = String(o.value ?? "");
    el.focus?.();
    const rich = richText(el);
    if (rich) {
      let done = false;
      if (typeof document.execCommand === "function") {
        document.execCommand("selectAll", false);
        done = document.execCommand("insertText", false, value) === true && String(el.textContent ?? "") === value;
      }
      if (!done) {
        el.textContent = value;
        el.dispatchEvent(new InputEvent("input", { bubbles: true, data: value, inputType: "insertText" }));
      }
      el.dispatchEvent(new Event("change", { bubbles: true }));
    } else {
      const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const desc = Object.getOwnPropertyDescriptor(proto, "value");
      if (desc?.set) desc.set.call(el, value);
      else el.value = value;
      el.dispatchEvent(new InputEvent("input", { bubbles: true, data: value, inputType: "insertText" }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    }
    if (o.submit) {
      const form = el.form || el.closest?.("form");
      if (form && typeof form.requestSubmit === "function") form.requestSubmit();
      else {
        for (const type of ["keydown", "keypress", "keyup"]) {
          el.dispatchEvent(new KeyboardEvent(type, { key: "Enter", code: "Enter", bubbles: true, cancelable: true }));
        }
      }
    }
    await settle(cache.role(el) === "combobox" || cache.role(el) === "searchbox");
    const actual = rich ? String(el.textContent ?? "") : String(el.value ?? "");
    const secret = String(el.type || "").toLowerCase() === "password";
    const match = describe(el);
    if (secret) match.text = "";
    return { ok: true, action: "fill", match, length: value.length, verified: actual === value, valueLength: actual.length };
  }

  if (kind === "select") {
    if (!(el instanceof HTMLSelectElement)) return { ok: false, error: "目标不是 <select>，请改用 click" };
    const wantRaw = String(o.value ?? "");
    const want = clean(wantRaw);
    const labelOf = (x) => clean(x.label || x.text);
    const enabled = (x) => !x.disabled && !x.closest?.("optgroup[disabled]");
    const options = [...el.options];
    const pack = (list) => list.map((x) => ({ value: x.value, text: labelOf(x) }));
    const exact = (x) => x.value === wantRaw || x.value === want || labelOf(x) === want;
    const exactEnabled = options.filter((x) => enabled(x) && exact(x));
    let opt = null;
    if (exactEnabled.length === 1) opt = exactEnabled[0];
    else if (exactEnabled.length > 1) return { ok: false, ambiguous: true, matches: pack(exactEnabled) };
    else {
      const exactDisabled = options.filter((x) => !enabled(x) && exact(x));
      if (exactDisabled.length) return { ok: false, disabled: true, error: `选项已禁用：${wantRaw}` };
      const lower = want.toLowerCase();
      const ci = want
        ? options.filter((x) => enabled(x) && (String(x.value).toLowerCase() === lower || labelOf(x).toLowerCase() === lower))
        : [];
      if (ci.length === 1) opt = ci[0];
      else if (ci.length > 1) return { ok: false, ambiguous: true, matches: pack(ci) };
      else if (want) {
        const partial = options.filter(
          (x) => enabled(x) && (String(x.value).toLowerCase().includes(lower) || labelOf(x).toLowerCase().includes(lower)),
        );
        if (partial.length === 1) opt = partial[0];
        else if (partial.length > 1) return { ok: false, ambiguous: true, matches: pack(partial) };
      }
    }
    if (!opt) return { ok: false, error: `没有可选项：${wantRaw}` };
    el.value = opt.value;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    await settle(false);
    return { ok: true, action: "select", value: el.value, text: clean(opt.label || opt.text) };
  }

  return { ok: false, error: `未知动作 ${kind}` };
}

export function scrollViewport(dir, amount) {
  const step = Math.round(window.innerHeight * Math.min(Math.max(Number(amount) || 0.8, 0.1), 1));
  const before = window.scrollY;
  window.scrollBy(0, dir === "up" ? -step : step);
  const y = window.scrollY;
  return {
    ok: true,
    action: dir === "up" ? "scroll_up" : "scroll_down",
    moved: y !== before,
    atEnd: y + window.innerHeight >= document.documentElement.scrollHeight - 2,
    scrollY: Math.round(y),
  };
}

/**
 * 找到目标并滚到视口中央，返回它在本 frame 视口里的中心坐标（供 CDP 可信输入使用）。
 * spec: { node } 用 snapshotControls 的引用；或 { selector | text, nth }。必须自包含。
 */
export function locateElement(spec) {
  const o = spec || {};
  const clean = (s) => String(s || "").replace(/\s+/g, " ").trim();
  const visible = (el) => {
    const st = getComputedStyle(el);
    if (st.display === "none" || st.visibility === "hidden" || Number(st.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const collect = (selector) => {
    const out = [...document.querySelectorAll(selector)];
    if (out.some(visible)) return out;
    const walk = (root) => {
      for (const host of root.querySelectorAll("*")) {
        if (!host.shadowRoot) continue;
        out.push(...host.shadowRoot.querySelectorAll(selector));
        walk(host.shadowRoot);
      }
    };
    walk(document);
    return out;
  };

  if (o.expectedGeneration != null) {
    const gen = window.__pagelensSnap?.generation;
    if (Number(o.expectedGeneration) !== Number(gen)) {
      return {
        ok: false,
        stale: true,
        error: `快照代次不匹配（当前 ${gen ?? "无"}，期望 ${o.expectedGeneration}），请重新 snapshot_controls`,
      };
    }
  }

  let el = null;
  let count = 1;
  if (o.node != null) {
    const cache = window.__pagelensSnap;
    el = cache?.nodes.get(Number(o.node)) || null;
    if (!el || !el.isConnected) return { ok: false, stale: true, error: "目标元素已不在页面上，请重新 snapshot_controls" };
    const meta = cache.meta?.get(Number(o.node));
    if (meta) {
      const tag = el.tagName.toLowerCase();
      const type = el.getAttribute("type") || "";
      if (meta.tag !== tag || (meta.type || "") !== type) {
        return { ok: false, stale: true, error: `目标标签或类型已变化（${meta.tag} → ${tag}），请重新 snapshot_controls` };
      }
      if (meta.role && cache.role && meta.role !== cache.role(el)) {
        return { ok: false, stale: true, error: `目标角色已变化（${meta.role} → ${cache.role(el)}），请重新 snapshot_controls` };
      }
    }
  } else {
    const provided = o.nth != null && o.nth !== "";
    const nth = Number(o.nth);
    let nodes;
    if (o.selector) {
      try {
        nodes = collect(String(o.selector)).filter(visible);
      } catch (err) {
        return { ok: false, error: err?.message || String(err) };
      }
      if (!nodes.length) return { ok: false, notFound: true, error: `没有可见元素：${o.selector}` };
    } else {
      const needle = clean(o.text).toLowerCase();
      if (!needle) return { ok: false, error: "需要 node、selector 或 text" };
      nodes = collect("a, button, [role='button'], input, textarea, select, label, summary, [role='link'], [role='tab'], [role='menuitem'], [onclick]")
        .filter(visible)
        .filter((n) => {
          const t = clean(`${n.innerText || ""} ${n.value || ""} ${n.getAttribute("aria-label") || ""} ${n.getAttribute("placeholder") || ""}`).toLowerCase();
          return t === needle || t.includes(needle);
        });
      if (!nodes.length) return { ok: false, notFound: true, error: `没有匹配「${o.text}」的可见控件` };
    }
    if (provided && (!Number.isInteger(nth) || nth < 0 || nth >= nodes.length)) {
      return { ok: false, error: `匹配到 ${nodes.length} 个元素，nth=${Number.isInteger(nth) ? nth : o.nth} 超出范围` };
    }
    count = nodes.length;
    el = nodes[provided ? nth : 0];
  }

  if (
    !o.labelOnly &&
    !o.allowDisabled &&
    (el.disabled || el.matches?.(":disabled") || el.getAttribute("aria-disabled") === "true" || el.closest?.('[aria-disabled="true"]'))
  ) {
    return { ok: false, disabled: true, error: "目标已禁用" };
  }

  // 只取可见文字，不滚动、不点。给不可逆清单用，避免选择器点击看不到按钮文案。
  if (o.labelOnly) {
    const bits = [];
    const aria = el.getAttribute("aria-label");
    const title = el.getAttribute("title");
    const alt = el.getAttribute("alt");
    if (aria) bits.push(aria);
    if (title) bits.push(title);
    if (alt) bits.push(alt);
    if (el.tagName === "INPUT" && ["button", "submit", "reset", "image"].includes(el.type) && el.value) bits.push(el.value);
    else if (el.tagName !== "INPUT" && el.tagName !== "TEXTAREA" && el.innerText) bits.push(el.innerText);
    return { ok: true, tag: el.tagName.toLowerCase(), text: clean(bits.join(" ")).slice(0, 200) };
  }

  if (!o.noScroll) el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  const r = el.getBoundingClientRect();
  if (r.width <= 0 || r.height <= 0) return { ok: false, error: "目标没有可点击区域" };
  const x = Math.round(r.x + r.width / 2);
  const y = Math.round(r.y + r.height / 2);
  if (x < 0 || y < 0 || x >= window.innerWidth || y >= window.innerHeight) {
    return { ok: false, error: "目标在视口外（可能在内部滚动容器里）" };
  }
  const composedContains = (a, b) => {
    for (let n = b; n; n = n.parentNode || n.host) if (n === a) return true;
    return false;
  };
  let hit = document.elementFromPoint(x, y);
  while (hit?.shadowRoot && typeof hit.shadowRoot.elementFromPoint === "function") {
    const inner = hit.shadowRoot.elementFromPoint(x, y);
    if (!inner || inner === hit) break;
    hit = inner;
  }
  if (hit && !composedContains(el, hit)) {
    return {
      ok: false,
      covered: true,
      error: "目标被其他元素遮挡（弹窗/遮罩/悬浮层），先处理遮挡物",
      blocker: { tag: hit.tagName.toLowerCase(), text: clean(hit.innerText || "").slice(0, 60) },
    };
  }
  const editableAttr = el.getAttribute?.("contenteditable");
  const tag = el.tagName.toLowerCase();
  const inputType = String(el.type || "").toLowerCase();
  const editable =
    tag === "textarea" ||
    (tag === "input" &&
      !["button", "submit", "reset", "image", "checkbox", "radio", "file", "hidden", "color", "range"].includes(inputType)) ||
    Boolean(el.isContentEditable || (editableAttr != null && String(editableAttr).toLowerCase() !== "false"));
  return {
    ok: true,
    x,
    y,
    page: {
      x: Math.round(r.x + window.scrollX),
      y: Math.round(r.y + window.scrollY),
      w: Math.round(r.width),
      h: Math.round(r.height),
    },
    tag,
    text: clean(el.innerText || el.value || el.getAttribute("aria-label")).slice(0, 60),
    editable,
    url: typeof location !== "undefined" ? String(location.href || "") : "",
    count,
  };
}

/**
 * 探测视口坐标 (x, y) 命中的控件与接收帧信息（供 input_batch 坐标安全刹车使用）。必须自包含。
 */
export function inspectPointTarget(spec) {
  const x = Math.round(Number(spec?.x));
  const y = Math.round(Number(spec?.y));
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  const clean = (s) => String(s || "").replace(/\s+/g, " ").trim();
  const isEditable = (el) => {
    if (!el) return false;
    const tag = String(el.tagName || "").toLowerCase();
    const inputType = String(el.type || "").toLowerCase();
    const editableAttr = el.getAttribute?.("contenteditable");
    return (
      tag === "textarea" ||
      (tag === "input" &&
        !["button", "submit", "reset", "image", "checkbox", "radio", "file", "hidden", "color", "range"].includes(inputType)) ||
      Boolean(el.isContentEditable || (editableAttr != null && String(editableAttr).toLowerCase() !== "false"))
    );
  };
  const labelOf = (el) => {
    if (!el) return "";
    const bits = [];
    const aria = el.getAttribute?.("aria-label");
    const title = el.getAttribute?.("title");
    const alt = el.getAttribute?.("alt");
    if (aria) bits.push(aria);
    if (title) bits.push(title);
    if (alt) bits.push(alt);
    const tag = String(el.tagName || "").toUpperCase();
    if (tag === "INPUT" && ["button", "submit", "reset", "image"].includes(String(el.type || "").toLowerCase()) && el.value) {
      bits.push(el.value);
    } else if (tag !== "INPUT" && tag !== "TEXTAREA") {
      if (el.innerText) bits.push(el.innerText);
      else if (el.textContent) bits.push(el.textContent);
    }
    return clean(bits.join(" ")).slice(0, 200);
  };
  const directTextOf = (el) => {
    if (!el) return "";
    const bits = [];
    const aria = el.getAttribute?.("aria-label");
    const title = el.getAttribute?.("title");
    const alt = el.getAttribute?.("alt");
    if (aria) bits.push(aria);
    if (title) bits.push(title);
    if (alt) bits.push(alt);
    const tag = String(el.tagName || "").toUpperCase();
    if (tag === "INPUT" && ["button", "submit", "reset", "image"].includes(String(el.type || "").toLowerCase()) && el.value) {
      bits.push(el.value);
    } else if (tag !== "INPUT" && tag !== "TEXTAREA" && tag !== "CANVAS") {
      if ((el.children?.length || 0) === 0) {
        if (el.innerText) bits.push(el.innerText);
        else if (el.textContent) bits.push(el.textContent);
      } else {
        for (const child of el.childNodes || []) {
          if (child.nodeType === 3 && child.textContent) bits.push(child.textContent);
        }
      }
    }
    return clean(bits.join(" ")).slice(0, 200);
  };
  const INTERACTIVE_RE = /^(?:button|a|summary)$/i;
  const INTERACTIVE_ROLES = new Set([
    "button", "link", "menuitem", "menuitemradio", "menuitemcheckbox", "tab", "switch", "checkbox", "radio",
  ]);
  const isInteractive = (el) => {
    if (!el || el.nodeType !== 1) return false;
    const tag = String(el.tagName || "");
    if (INTERACTIVE_RE.test(tag)) return true;
    if (tag === "INPUT" && ["button", "submit", "reset", "image"].includes(String(el.type || "").toLowerCase())) return true;
    const role = String(el.getAttribute?.("role") || "").toLowerCase();
    if (INTERACTIVE_ROLES.has(role)) return true;
    if (
      typeof el.hasAttribute === "function" &&
      el.hasAttribute("onclick") &&
      tag.toUpperCase() !== "CANVAS" &&
      (el.children?.length || 0) <= 4 &&
      !el.querySelector?.("canvas")
    ) {
      return true;
    }
    return false;
  };
  const deepFromPoint = (doc, px, py) => {
    if (!doc || typeof doc.elementFromPoint !== "function") return null;
    let hit = doc.elementFromPoint(px, py);
    while (hit?.shadowRoot && typeof hit.shadowRoot.elementFromPoint === "function") {
      const inner = hit.shadowRoot.elementFromPoint(px, py);
      if (!inner || inner === hit) break;
      hit = inner;
    }
    return hit;
  };

  let doc = document;
  let px = x;
  let py = y;
  let frameUrl = "";
  let frameDepth = 0;

  while (frameDepth < 6) {
    const el = deepFromPoint(doc, px, py);
    if (!el) return { found: false, inFrame: frameDepth > 0, ...(frameDepth > 0 ? { frameUrl } : {}), tag: "", text: "", match: "坐标" };
    const tag = String(el.tagName || "").toLowerCase();
    if (tag === "iframe" || tag === "frame") {
      const r = el.getBoundingClientRect();
      const localX = Math.round(px - r.left - (el.clientLeft || 0));
      const localY = Math.round(py - r.top - (el.clientTop || 0));
      const frameSrc = String(el.src || el.getAttribute?.("src") || "");
      let sameOriginDoc = null;
      let innerUrl = "";
      try {
        sameOriginDoc = el.contentDocument || null;
        innerUrl = String(el.contentWindow?.location?.href || sameOriginDoc?.location?.href || "");
      } catch {
        return {
          found: true,
          isFrame: true,
          crossOrigin: true,
          inFrame: true,
          nested: frameDepth > 0,
          frameSrc,
          localX,
          localY,
          tag,
          text: "",
          match: `iframe ${frameSrc}`.trim(),
        };
      }
      if (!sameOriginDoc) {
        return {
          found: true,
          isFrame: true,
          crossOrigin: true,
          inFrame: true,
          nested: frameDepth > 0,
          frameSrc,
          localX,
          localY,
          tag,
          text: "",
          match: `iframe ${frameSrc}`.trim(),
        };
      }
      const isInherited = !innerUrl || innerUrl === "about:blank" || innerUrl === "about:srcdoc";
      frameUrl = isInherited ? (frameUrl || String(doc.location?.href || "")) : innerUrl;
      doc = sameOriginDoc;
      px = localX;
      py = localY;
      frameDepth += 1;
      continue;
    }

    let control = null;
    for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentNode || cur.host) {
      if (isInteractive(cur)) {
        control = cur;
        break;
      }
    }
    const reportEl = control || el;
    const reportTag = String(reportEl.tagName || "").toLowerCase();
    const rawText = control
      ? labelOf(control)
      : (tag !== "body" && tag !== "html" ? directTextOf(el) : "");
    return {
      found: true,
      isFrame: false,
      inFrame: frameDepth > 0,
      ...(frameDepth > 0 ? { frameUrl } : {}),
      tag: reportTag,
      text: rawText,
      match: `${reportTag} ${rawText}`.trim() || "坐标",
      editable: isEditable(reportEl) || isEditable(el),
      isInteractive: Boolean(control),
    };
  }
  return {
    found: true,
    isFrame: true,
    crossOrigin: true,
    inFrame: true,
    nested: true,
    frameSrc: "",
    localX: px,
    localY: py,
    tag: "iframe",
    text: "",
    match: "iframe",
  };
}

/**
 * 探测当前键盘输入接收者（activeElement 及所在帧，用于无目标 keys/type 安全校验）。必须自包含。
 */
export function inspectActiveTarget() {
  const clean = (s) => String(s || "").replace(/\s+/g, " ").trim();
  const labelOf = (el) => {
    if (!el) return "";
    const bits = [];
    const aria = el.getAttribute?.("aria-label");
    const title = el.getAttribute?.("title");
    const alt = el.getAttribute?.("alt");
    if (aria) bits.push(aria);
    if (title) bits.push(title);
    if (alt) bits.push(alt);
    const tag = String(el.tagName || "").toUpperCase();
    if (tag === "INPUT" && ["button", "submit", "reset", "image"].includes(String(el.type || "").toLowerCase()) && el.value) {
      bits.push(el.value);
    } else if (tag !== "INPUT" && tag !== "TEXTAREA") {
      if (el.innerText) bits.push(el.innerText);
      else if (el.textContent) bits.push(el.textContent);
    }
    return clean(bits.join(" ")).slice(0, 200);
  };
  const isEditable = (el) => {
    if (!el) return false;
    const tag = String(el.tagName || "").toLowerCase();
    const inputType = String(el.type || "").toLowerCase();
    const editableAttr = el.getAttribute?.("contenteditable");
    return (
      tag === "textarea" ||
      (tag === "input" &&
        !["button", "submit", "reset", "image", "checkbox", "radio", "file", "hidden", "color", "range"].includes(inputType)) ||
      Boolean(el.isContentEditable || (editableAttr != null && String(editableAttr).toLowerCase() !== "false"))
    );
  };

  let doc = document;
  let frameUrl = "";
  let frameDepth = 0;
  while (frameDepth < 6) {
    let el = doc.activeElement;
    while (el?.shadowRoot?.activeElement) {
      el = el.shadowRoot.activeElement;
    }
    if (!el || el === doc.body || el === doc.documentElement) {
      return {
        focused: false,
        isFrame: false,
        inFrame: frameDepth > 0,
        ...(frameDepth > 0 ? { frameUrl } : {}),
        tag: "",
        text: "",
        match: "",
        editable: false,
      };
    }
    const tag = String(el.tagName || "").toLowerCase();
    if (tag === "iframe" || tag === "frame") {
      const frameSrc = String(el.src || el.getAttribute?.("src") || "");
      let sameOriginDoc = null;
      let innerUrl = "";
      try {
        sameOriginDoc = el.contentDocument || null;
        innerUrl = String(el.contentWindow?.location?.href || sameOriginDoc?.location?.href || "");
      } catch {
        return {
          focused: true,
          isFrame: true,
          crossOrigin: true,
          inFrame: true,
          nested: frameDepth > 0,
          frameSrc,
          tag,
          text: "",
          match: `iframe ${frameSrc}`.trim(),
          editable: false,
        };
      }
      if (!sameOriginDoc) {
        return {
          focused: true,
          isFrame: true,
          crossOrigin: true,
          inFrame: true,
          nested: frameDepth > 0,
          frameSrc,
          tag,
          text: "",
          match: `iframe ${frameSrc}`.trim(),
          editable: false,
        };
      }
      const isInherited = !innerUrl || innerUrl === "about:blank" || innerUrl === "about:srcdoc";
      frameUrl = isInherited ? (frameUrl || String(doc.location?.href || "")) : innerUrl;
      doc = sameOriginDoc;
      frameDepth += 1;
      continue;
    }
    const text = labelOf(el);
    return {
      focused: true,
      isFrame: false,
      inFrame: frameDepth > 0,
      ...(frameDepth > 0 ? { frameUrl } : {}),
      tag,
      text,
      match: `${tag} ${text}`.trim(),
      editable: isEditable(el),
    };
  }
  return {
    focused: true,
    isFrame: true,
    crossOrigin: true,
    inFrame: true,
    nested: true,
    frameSrc: "",
    tag: "iframe",
    text: "",
    match: "iframe",
    editable: false,
  };
}

/** 顶层 frame 里找到承载某个 iframe 的元素，返回它内容区左上角在顶层视口的坐标。 */
export function iframeRect(url) {
  const frames = [...document.querySelectorAll("iframe, frame")].filter((f) => {
    const r = f.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  });
  const exact = frames.filter((f) => f.src === url || f.getAttribute("src") === url);
  if (exact.length > 1) return { ambiguous: true, count: exact.length };
  const pick = exact[0] || (frames.length === 1 ? frames[0] : null);
  if (!pick) return null;
  const r = pick.getBoundingClientRect();
  return { x: Math.round(r.x + pick.clientLeft), y: Math.round(r.y + pick.clientTop), ambiguous: !exact.length };
}

/** 滚动某个控件所在的最近可滚动容器（用于页面内部的滚动区域）。 */
export function scrollContainerOf(node, dir, amount) {
  const el = window.__pagelensSnap?.nodes.get(Number(node));
  if (!el || !el.isConnected) return { ok: false, stale: true, error: "目标元素已不在页面上，请重新 snapshot_controls" };
  let box = el.parentElement;
  while (box && box !== document.body && box !== document.documentElement) {
    const st = getComputedStyle(box);
    if (/(auto|scroll)/.test(st.overflowY) && box.scrollHeight > box.clientHeight + 2) break;
    box = box.parentElement;
  }
  if (!box || box === document.body || box === document.documentElement) {
    return { ok: false, error: "该控件不在内部滚动容器里，请用不带编号的 scroll_down / scroll_up" };
  }
  const step = Math.round(box.clientHeight * Math.min(Math.max(Number(amount) || 0.8, 0.1), 1));
  const before = box.scrollTop;
  box.scrollBy(0, dir === "up" ? -step : step);
  return {
    ok: true,
    action: dir === "up" ? "scroll_up" : "scroll_down",
    container: box.tagName.toLowerCase(),
    moved: box.scrollTop !== before,
    atEnd: box.scrollTop + box.clientHeight >= box.scrollHeight - 2,
  };
}
