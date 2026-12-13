(() => {
  "use strict";

  /**
   * Gemini 側の HTML 変更に備え、DOM セレクタを1か所に集約する。
   * 実画面で異なる場合はここを調整する。
   */
  const SELECTORS = {
    // 1ターン（質問＋回答）をまとめるコンテナ候補
    turnContainer: [
      ".conversation-container",
      '[data-test-id="conversation-turn"]',
    ],
    // 自分のメッセージ要素（優先順に評価）
    userMessages: [
      "user-query",
      '[data-message-author-role="user"]',
      ".user-query-container",
    ],
    // 自分のメッセージ本文
    userMessageText: [
      ".query-text",
      ".user-query-text",
      ".query-text-line",
      "p",
    ],
    // Gemini の回答要素
    assistantMessages: [
      "model-response",
      '[data-message-author-role="assistant"]',
      ".model-response-container",
    ],
    // Gemini の回答本文
    assistantMessageText: [
      ".markdown",
      ".model-response-text",
      "message-content",
    ],
    // 数式の要素（data-math は実画面で未確認）
    math: ".katex-display, .katex, math, [data-math]",
    // 本文抽出時に除外する UI 要素（Angular CDK の visually-hidden を含む）
    ignoredInText:
      "button, mat-icon, [aria-hidden='true'], .sr-only, .cdk-visually-hidden, .visually-hidden",
  };

  const MAX_LABEL_LENGTH = 30;
  const PREVIEW_ANSWER_LENGTH = 200;
  const PREVIEW_DELAY_MS = 300;
  const UPDATE_THROTTLE_MS = 250;
  const ACTIVE_OFFSET_PX = 120;
  const RAPID_NAV_WINDOW_MS = 600;
  const STORAGE_KEY_COLLAPSED = "gct_collapsed";
  const STORAGE_KEY_NAMES_PREFIX = "gct_names:";
  const SVG_NS = "http://www.w3.org/2000/svg";

  let rootEl = null;
  let toggleEl = null;
  let panelEl = null;
  let countEl = null;
  let searchInputEl = null;
  let searchWrapEl = null;
  let searchBtnEl = null;
  let listEl = null;
  let previewEl = null;
  let copyBtnEl = null;
  let saveBtnEl = null;

  let currentItems = []; // { key: string, el: Element, answerEl: Element | null, rawLen: number, answerLen: number, fullText: string, displayName: string, headings: [], rowEl: HTMLElement, itemBtn: HTMLButtonElement }[]
  let searchQuery = "";
  let editingEl = null;
  const expandedHeadingKeys = new Set();

  let searchClearBtnEl = null;

  let lastScrollTarget = null;
  let lastUrl = location.href;
  let updateTimer = null;
  let pendingForceRebuild = false;
  let scrollRafId = null;

  let previewTimer = null;
  let previewTargetKey = null;

  let lastNavIndex = -1;
  let lastNavTime = 0;

  /* --------------------------------------------------------------------------
   * DOM Extraction & Pairing
   * ----------------------------------------------------------------------- */

  function findFirstMatchingElements(selectors) {
    for (const selector of selectors) {
      const nodes = document.querySelectorAll(selector);
      if (nodes.length > 0) return Array.from(nodes);
    }
    return [];
  }

  function findPairedAssistant(userEl) {
    for (const turnSel of SELECTORS.turnContainer) {
      const turn = userEl.closest(turnSel);
      if (turn) {
        for (const ansSel of SELECTORS.assistantMessages) {
          const found = turn.querySelector(ansSel);
          if (found) return found;
        }
      }
    }

    const userSelectorUnion = SELECTORS.userMessages.join(", ");
    const assistantSelectorUnion = SELECTORS.assistantMessages.join(", ");
    let sib = userEl.nextElementSibling;
    while (sib) {
      if (sib.matches(userSelectorUnion)) break;
      if (sib.matches(assistantSelectorUnion)) return sib;
      const nested = sib.querySelector(assistantSelectorUnion);
      if (nested) return nested;
      sib = sib.nextElementSibling;
    }
    return null;
  }

  function extractCleanText(el) {
    const clone = el.cloneNode(true);
    clone.querySelectorAll(SELECTORS.ignoredInText).forEach((n) => n.remove());
    return (clone.textContent || "").replace(/\s+/g, " ").trim();
  }

  function stripSpeakerPrefix(text) {
    return text.replace(/^(you\s*said|あなたの発言)\s*[:：]?\s*/i, "").trim();
  }

  function extractAttachmentFallback(messageEl) {
    const fileEl = messageEl.querySelector("[data-test-id*='file'], .file-name");
    if (fileEl) {
      const name = (fileEl.textContent || "").trim();
      if (name) return `[File: ${name}]`;
    }

    const img = messageEl.querySelector("img");
    if (img) {
      const alt = (img.getAttribute("alt") || "").trim();
      return alt ? `[Image: ${alt}]` : "[Image]";
    }
    return "";
  }

  function extractMessageText(messageEl) {
    for (const selector of SELECTORS.userMessageText) {
      const textEls = messageEl.querySelectorAll(selector);
      if (textEls.length > 0) {
        const joined = stripSpeakerPrefix(
          Array.from(textEls)
            .map((el) => extractCleanText(el))
            .filter(Boolean)
            .join(" ")
            .replace(/\s+/g, " ")
            .trim()
        );
        if (joined) return joined;
      }
    }

    const fallbackText = stripSpeakerPrefix(extractCleanText(messageEl));
    if (fallbackText) return fallbackText;
    return extractAttachmentFallback(messageEl);
  }

  function extractAssistantBodyEl(answerEl) {
    if (!answerEl) return null;
    for (const selector of SELECTORS.assistantMessageText) {
      const el = answerEl.querySelector(selector);
      if (el) return el;
    }
    return answerEl;
  }

  function extractAnswerPreviewText(answerEl) {
    const bodyEl = extractAssistantBodyEl(answerEl);
    if (!bodyEl) return "";
    const clone = bodyEl.cloneNode(true);
    clone
      .querySelectorAll(
        `${SELECTORS.ignoredInText}, pre, code-block, .code-block`
      )
      .forEach((n) => n.remove());
    const text = (clone.textContent || "").replace(/\s+/g, " ").trim();
    if (!text) return "";
    const chars = Array.from(text);
    if (chars.length <= PREVIEW_ANSWER_LENGTH) return text;
    return chars.slice(0, PREVIEW_ANSWER_LENGTH).join("") + "…";
  }

  function extractAnswerHeadings(answerEl) {
    const bodyEl = extractAssistantBodyEl(answerEl);
    if (!bodyEl) return [];
    const nodes = bodyEl.querySelectorAll("h1, h2, h3, h4");
    const headings = [];
    for (const h of nodes) {
      if (h.closest("pre, code")) continue;
      const text = (h.textContent || "").replace(/\s+/g, " ").trim();
      if (!text) continue;
      const level = Number(h.tagName.slice(1));
      headings.push({ level, text, el: h });
    }
    return headings;
  }

  function hashText(str) {
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return `h_${(h >>> 0).toString(16)}`;
  }

  function computeMessageKey(userEl, fullText) {
    const attrs = ["id", "data-message-id", "data-id", "data-turn-id"];
    for (const attr of attrs) {
      const val = userEl.getAttribute(attr);
      if (val) return `id_${val}`;
    }
    for (const turnSel of SELECTORS.turnContainer) {
      const turn = userEl.closest(turnSel);
      if (turn) {
        for (const attr of attrs) {
          const val = turn.getAttribute(attr);
          if (val) return `turn_${val}`;
        }
      }
    }
    return hashText(fullText);
  }

  function truncateLabel(text) {
    if (!text) return "(Empty message)";
    const chars = Array.from(text);
    if (chars.length <= MAX_LABEL_LENGTH) return text;
    return chars.slice(0, MAX_LABEL_LENGTH).join("") + "…";
  }

  /* --------------------------------------------------------------------------
   * Custom Display Names (localStorage per chat ID)
   * ----------------------------------------------------------------------- */

  function getChatId() {
    const match = location.pathname.match(/\/app\/([^/?#]+)/);
    return match ? match[1] : null;
  }

  function loadCustomNames() {
    const chatId = getChatId();
    if (!chatId) return {};
    try {
      const raw = localStorage.getItem(STORAGE_KEY_NAMES_PREFIX + chatId);
      return raw ? JSON.parse(raw) : {};
    } catch {
      return {};
    }
  }

  function saveCustomName(key, name) {
    const chatId = getChatId();
    if (!chatId) return;
    const map = loadCustomNames();
    const trimmed = name.trim();
    if (trimmed) {
      map[key] = trimmed;
    } else {
      delete map[key];
    }
    try {
      if (Object.keys(map).length === 0) {
        localStorage.removeItem(STORAGE_KEY_NAMES_PREFIX + chatId);
      } else {
        localStorage.setItem(
          STORAGE_KEY_NAMES_PREFIX + chatId,
          JSON.stringify(map)
        );
      }
    } catch {
      // Ignore quota errors
    }
  }

  /* --------------------------------------------------------------------------
   * Theme & UI Construction
   * ----------------------------------------------------------------------- */

  function createSvgIcon(paths, className) {
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("viewBox", "0 0 16 16");
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "1.5");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    svg.classList.add("gct-icon");
    if (className) svg.classList.add(className);

    for (const d of paths) {
      const path = document.createElementNS(SVG_NS, "path");
      path.setAttribute("d", d);
      svg.appendChild(path);
    }
    return svg;
  }

  function parseOpaqueBg(el) {
    if (!el) return null;
    const bg = getComputedStyle(el).backgroundColor;
    const match = bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
    if (!match) return null;
    const alpha = match[4] !== undefined ? Number(match[4]) : 1;
    if (alpha === 0) return null;
    return [Number(match[1]), Number(match[2]), Number(match[3])];
  }

  function syncThemeClass() {
    if (!rootEl) return;
    const rgb =
      parseOpaqueBg(document.body) || parseOpaqueBg(document.documentElement);
    if (!rgb) {
      rootEl.classList.remove("gct-dark", "gct-light");
      return;
    }
    const luminance = (0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2]) / 255;
    const isDark = luminance < 0.5;
    rootEl.classList.toggle("gct-dark", isDark);
    rootEl.classList.toggle("gct-light", !isDark);
  }

  function buildUI() {
    if (document.getElementById("gct-root")) return;

    rootEl = document.createElement("aside");
    rootEl.id = "gct-root";
    rootEl.setAttribute("aria-label", "Chat Table of Contents");

    toggleEl = document.createElement("button");
    toggleEl.id = "gct-toggle";
    toggleEl.type = "button";
    toggleEl.setAttribute("aria-controls", "gct-panel");

    toggleEl.title = "Table of contents";
    toggleEl.setAttribute("aria-label", "Table of contents");

    const listIcon = createSvgIcon(["M3 4h10", "M3 8h10", "M3 12h7"]);
    const chevronIcon = createSvgIcon(["M4 6l4 4 4-4"], "gct-chevron");
    toggleEl.append(listIcon, chevronIcon);

    panelEl = document.createElement("div");
    panelEl.id = "gct-panel";

    // Header
    const header = document.createElement("div");
    header.className = "gct-header";

    const titleWrap = document.createElement("div");
    titleWrap.className = "gct-header-title";
    const title = document.createElement("span");
    title.textContent = "Your Messages";
    countEl = document.createElement("span");
    countEl.className = "gct-count";
    titleWrap.append(title, countEl);

    const actions = document.createElement("div");
    actions.className = "gct-header-actions";

    copyBtnEl = document.createElement("button");
    copyBtnEl.type = "button";
    copyBtnEl.className = "gct-action-btn";
    copyBtnEl.textContent = "Copy";
    copyBtnEl.title = "Copy chat as Markdown";
    copyBtnEl.addEventListener("click", handleCopyMarkdown);

    saveBtnEl = document.createElement("button");
    saveBtnEl.type = "button";
    saveBtnEl.className = "gct-action-btn";
    saveBtnEl.textContent = "Save";
    saveBtnEl.title = "Save chat as Markdown file";
    saveBtnEl.addEventListener("click", handleSaveMarkdown);

    searchBtnEl = document.createElement("button");
    searchBtnEl.type = "button";
    searchBtnEl.className = "gct-action-btn gct-search-toggle";
    searchBtnEl.title = "Search messages";
    searchBtnEl.setAttribute("aria-label", "Search messages");
    searchBtnEl.setAttribute("aria-expanded", "false");
    searchBtnEl.appendChild(
      createSvgIcon(["M7 3a4 4 0 1 0 0 8a4 4 0 1 0 0-8z", "M10 10l3.5 3.5"])
    );
    searchBtnEl.addEventListener("click", () => {
      setSearchOpen(searchWrapEl.classList.contains("gct-hidden"));
    });

    actions.append(searchBtnEl, copyBtnEl, saveBtnEl);
    header.append(titleWrap, actions);

    // Search bar (hidden until the magnifier button is pressed)
    searchWrapEl = document.createElement("div");
    searchWrapEl.className = "gct-search-wrap gct-hidden";
    searchInputEl = document.createElement("input");
    searchInputEl.type = "text";
    searchInputEl.className = "gct-search-input";
    searchInputEl.placeholder = "Search messages...";
    searchInputEl.setAttribute("aria-label", "Search messages");

    searchClearBtnEl = document.createElement("button");
    searchClearBtnEl.type = "button";
    searchClearBtnEl.className = "gct-search-clear gct-hidden";
    searchClearBtnEl.setAttribute("aria-label", "Clear search");
    searchClearBtnEl.appendChild(
      createSvgIcon(["M4 4l8 8", "M12 4l-8 8"])
    );
    searchClearBtnEl.addEventListener("click", () => {
      searchQuery = "";
      searchInputEl.value = "";
      applyFilterAndCount();
      searchInputEl.focus();
    });

    searchInputEl.addEventListener("input", () => {
      searchQuery = searchInputEl.value;
      applyFilterAndCount();
    });
    searchWrapEl.append(searchInputEl, searchClearBtnEl);

    listEl = document.createElement("ul");
    listEl.className = "gct-list";

    previewEl = document.createElement("div");
    previewEl.id = "gct-preview";
    previewEl.className = "gct-hidden";
    previewEl.setAttribute("role", "tooltip");

    panelEl.append(header, searchWrapEl, listEl);
    rootEl.append(toggleEl, panelEl, previewEl);
    document.body.appendChild(rootEl);

    syncThemeClass();

    // 既定は閉じる。前回開いたままにした場合だけ開く
    setCollapsed(localStorage.getItem(STORAGE_KEY_COLLAPSED) !== "false");

    toggleEl.addEventListener("click", () => {
      const next = !panelEl.classList.contains("gct-collapsed");
      setCollapsed(next);
      localStorage.setItem(STORAGE_KEY_COLLAPSED, String(next));
      if (!next) {
        updateActiveItem();
      }
    });

    rootEl.addEventListener("keydown", (e) => {
      if (e.key !== "Escape") return;
      if (editingEl !== null) return;
      // 1回目で検索語を消し、次で検索欄を閉じ、最後にパネルを閉じる
      if (searchQuery) {
        e.preventDefault();
        e.stopPropagation();
        searchQuery = "";
        searchInputEl.value = "";
        applyFilterAndCount();
        return;
      }
      if (!searchWrapEl.classList.contains("gct-hidden")) {
        e.preventDefault();
        e.stopPropagation();
        setSearchOpen(false);
        searchBtnEl.focus();
        return;
      }
      if (!panelEl.classList.contains("gct-collapsed")) {
        e.preventDefault();
        setCollapsed(true);
        localStorage.setItem(STORAGE_KEY_COLLAPSED, "true");
        toggleEl.focus();
      }
    });
  }

  function setCollapsed(collapsed) {
    if (!panelEl || !toggleEl) return;
    panelEl.classList.toggle("gct-collapsed", collapsed);
    toggleEl.setAttribute("aria-expanded", String(!collapsed));
    if (collapsed) {
      hidePreview();
    }
  }

  /* --------------------------------------------------------------------------
   * Search & Filtering (Feature 1)
   * ----------------------------------------------------------------------- */

  function setSearchOpen(open) {
    if (!searchWrapEl) return;
    searchWrapEl.classList.toggle("gct-hidden", !open);
    searchBtnEl.setAttribute("aria-expanded", String(open));
    if (open) {
      searchInputEl.focus();
    } else {
      searchQuery = "";
      searchInputEl.value = "";
      applyFilterAndCount();
    }
  }

  function normalizeForSearch(str) {
    return (str || "").normalize("NFKC").toLowerCase();
  }

  function matchesQuery(item, tokens) {
    if (tokens.length === 0) return true;
    const haystack = normalizeForSearch(
      `${item.fullText} ${item.displayName}`
    );
    return tokens.every((t) => haystack.includes(t));
  }

  function applyFilterAndCount() {
    if (!countEl || !listEl) return;
    if (searchClearBtnEl) {
      searchClearBtnEl.classList.toggle("gct-hidden", !searchQuery);
    }
    const total = currentItems.length;
    const tokens = normalizeForSearch(searchQuery)
      .split(/\s+/)
      .filter(Boolean);

    const existingNoMatch = listEl.querySelector(".gct-no-matches");
    if (existingNoMatch) existingNoMatch.remove();

    if (total === 0) {
      countEl.textContent = "0";
      return;
    }

    let matched = 0;
    for (const item of currentItems) {
      const show = matchesQuery(item, tokens);
      item.rowEl.classList.toggle("gct-hidden", !show);
      if (show) matched++;
    }

    countEl.textContent =
      tokens.length > 0 ? `${matched}/${total}` : String(total);

    if (tokens.length > 0 && matched === 0) {
      const li = document.createElement("li");
      li.className = "gct-empty gct-no-matches";
      li.textContent = "No matches";
      listEl.appendChild(li);
    }
  }

  /* --------------------------------------------------------------------------
   * Hover Preview (Feature 8)
   * ----------------------------------------------------------------------- */

  function schedulePreview(item) {
    clearTimeout(previewTimer);
    previewTargetKey = item.key;
    previewTimer = setTimeout(() => {
      if (previewTargetKey !== item.key) return;
      showPreview(item);
    }, PREVIEW_DELAY_MS);
  }

  function hidePreview() {
    clearTimeout(previewTimer);
    previewTargetKey = null;
    if (previewEl) {
      previewEl.classList.add("gct-hidden");
    }
  }

  function showPreview(item) {
    if (
      !previewEl ||
      !panelEl ||
      panelEl.classList.contains("gct-collapsed") ||
      window.innerWidth < 640
    ) {
      return;
    }
    previewEl.textContent = "";

    const qSection = document.createElement("div");
    qSection.className = "gct-preview-section";
    const qLabel = document.createElement("div");
    qLabel.className = "gct-preview-label";
    qLabel.textContent = "Question";
    const qBody = document.createElement("div");
    qBody.className = "gct-preview-text";
    qBody.textContent = item.fullText || "(Empty message)";
    qSection.append(qLabel, qBody);

    const aSection = document.createElement("div");
    aSection.className = "gct-preview-section";
    const aLabel = document.createElement("div");
    aLabel.className = "gct-preview-label";
    aLabel.textContent = "Answer";
    const aBody = document.createElement("div");
    aBody.className = "gct-preview-text";
    const answerText = extractAnswerPreviewText(item.answerEl);
    aBody.textContent = answerText || "Generating...";
    aSection.append(aLabel, aBody);

    previewEl.append(qSection, aSection);
    previewEl.classList.remove("gct-hidden");

    // Position vertically aligned to the hovered row, clamped to viewport
    const rootRect = rootEl.getBoundingClientRect();
    const rowRect = item.rowEl.getBoundingClientRect();
    const previewHeight = previewEl.offsetHeight || 160;
    const margin = 12;
    let topPx = rowRect.top - rootRect.top;
    const maxTop = window.innerHeight - rootRect.top - previewHeight - margin;
    const minTop = margin - rootRect.top;
    topPx = Math.max(minTop, Math.min(topPx, maxTop));
    previewEl.style.top = `${topPx}px`;
  }

  /* --------------------------------------------------------------------------
   * Inline Display Name Editing (Feature 10)
   * ----------------------------------------------------------------------- */

  function startEditingName(item) {
    if (!getChatId()) return;
    editingEl = item.el;
    hidePreview();

    const mainRow = item.itemBtn.parentElement;
    if (!mainRow) return;

    const input = document.createElement("input");
    input.type = "text";
    input.className = "gct-name-input";
    const customNames = loadCustomNames();
    input.value = customNames[item.key] || "";
    input.placeholder = truncateLabel(item.fullText);

    item.itemBtn.classList.add("gct-hidden");
    mainRow.insertBefore(input, item.itemBtn.nextSibling);
    input.focus();
    input.select();

    const finish = (save) => {
      if (editingEl !== item.el) return;
      editingEl = null;
      if (save) {
        saveCustomName(item.key, input.value);
      }
      input.remove();
      item.itemBtn.classList.remove("gct-hidden");
      renderTOC(true);
    };

    input.addEventListener("click", (e) => e.stopPropagation());
    input.addEventListener("keydown", (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Enter") {
        e.preventDefault();
        e.stopPropagation();
        finish(true);
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        finish(false);
      }
    });
    input.addEventListener("blur", () => finish(false));
  }

  /* --------------------------------------------------------------------------
   * Render TOC (Shared + Features 1, 6, 8, 10)
   * ----------------------------------------------------------------------- */

  function createItem(pair, customNames, canEdit) {
    const fullText = extractMessageText(pair.userEl);
    const key = computeMessageKey(pair.userEl, fullText);
    const displayName = customNames[key] || truncateLabel(fullText);

    const li = document.createElement("li");
    li.className = "gct-item-row";

    const mainRow = document.createElement("div");
    mainRow.className = "gct-item-main";

    // Feature 6: heading toggle (shown only while the answer has headings)
    const expandBtn = document.createElement("button");
    expandBtn.type = "button";
    expandBtn.className = "gct-expand-btn gct-hidden";
    expandBtn.setAttribute("aria-expanded", String(expandedHeadingKeys.has(key)));
    expandBtn.setAttribute("aria-label", "Toggle answer headings");
    expandBtn.appendChild(createSvgIcon(["M6 4l4 4-4 4"], "gct-expand-icon"));

    const subList = document.createElement("ul");
    subList.className = "gct-heading-list gct-hidden";

    const itemBtn = document.createElement("button");
    itemBtn.type = "button";
    itemBtn.className = "gct-item-btn";

    const indexSpan = document.createElement("span");
    indexSpan.className = "gct-index";

    const labelSpan = document.createElement("span");
    labelSpan.className = "gct-label";
    labelSpan.textContent = displayName;

    itemBtn.append(indexSpan, labelSpan);
    mainRow.append(expandBtn, itemBtn);

    const item = {
      key,
      el: pair.userEl,
      answerEl: null,
      rawLen: pair.rawLen,
      answerLen: 0,
      fullText,
      displayName,
      headings: [],
      rowEl: li,
      itemBtn,
      indexSpan,
      expandBtn,
      subList,
    };

    expandBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      if (expandedHeadingKeys.has(key)) {
        expandedHeadingKeys.delete(key);
      } else {
        expandedHeadingKeys.add(key);
      }
      const expanded = expandedHeadingKeys.has(key);
      expandBtn.setAttribute("aria-expanded", String(expanded));
      subList.classList.toggle("gct-hidden", !expanded);
    });

    itemBtn.addEventListener("click", () => {
      if (editingEl === item.el) return;
      item.el.scrollIntoView({ behavior: "smooth", block: "start" });
    });

    // Feature 10: pencil button for custom display name
    if (canEdit) {
      const editBtn = document.createElement("button");
      editBtn.type = "button";
      editBtn.className = "gct-edit-btn";
      editBtn.setAttribute("aria-label", "Edit display name");
      editBtn.appendChild(createSvgIcon(["M11.5 2.5l2 2L5 13H3v-2l8.5-8.5z"]));
      editBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        startEditingName(item);
      });
      mainRow.appendChild(editBtn);
    }

    // Feature 8: hover / focus preview
    mainRow.addEventListener("mouseenter", () => schedulePreview(item));
    mainRow.addEventListener("mouseleave", hidePreview);
    mainRow.addEventListener("focusin", () => schedulePreview(item));
    mainRow.addEventListener("focusout", (e) => {
      if (!mainRow.contains(e.relatedTarget)) hidePreview();
    });

    li.append(mainRow, subList);
    return item;
  }

  // 見出しボタンは使い回す（生成中もフォーカスとスクロール位置を保つ）
  function syncAnswer(item, pair) {
    item.answerEl = pair.answerEl;
    item.answerLen = pair.answerLen;
    item.headings = extractAnswerHeadings(pair.answerEl);

    item.headings.forEach((h, i) => {
      let subLi = item.subList.children[i];
      if (!subLi) {
        subLi = document.createElement("li");
        const subBtn = document.createElement("button");
        subBtn.type = "button";
        subBtn.className = "gct-heading-btn";
        subBtn.addEventListener("click", () => {
          item.headings[i]?.el.scrollIntoView({
            behavior: "smooth",
            block: "start",
          });
        });
        subLi.appendChild(subBtn);
        item.subList.appendChild(subLi);
      }
      const btn = subLi.firstElementChild;
      btn.dataset.level = String(h.level);
      if (btn.textContent !== h.text) btn.textContent = h.text;
    });
    while (item.subList.children.length > item.headings.length) {
      item.subList.lastElementChild.remove();
    }

    const hasHeadings = item.headings.length > 0;
    item.expandBtn.classList.toggle("gct-hidden", !hasHeadings);
    item.subList.classList.toggle(
      "gct-hidden",
      !hasHeadings || !expandedHeadingKeys.has(item.key)
    );
  }

  function renderTOC(forceRebuild = false) {
    if (!listEl || !countEl) return;
    if (editingEl !== null && !forceRebuild) return;

    const userEls = findFirstMatchingElements(SELECTORS.userMessages);
    const pairs = userEls.map((userEl) => {
      const answerEl = findPairedAssistant(userEl);
      return {
        userEl,
        answerEl,
        rawLen: (userEl.textContent || "").length,
        answerLen: answerEl ? (answerEl.textContent || "").length : 0,
      };
    });

    const isUnchanged =
      !forceRebuild &&
      pairs.length === currentItems.length &&
      currentItems.every(
        (item, idx) =>
          item.el === pairs[idx].userEl &&
          item.rawLen === pairs[idx].rawLen &&
          item.answerEl === pairs[idx].answerEl &&
          item.answerLen === pairs[idx].answerLen
      );

    if (isUnchanged) return;

    if (forceRebuild) {
      editingEl = null; // 入力欄を消すと blur が走るので先に解除する
      hidePreview();
      currentItems = [];
      listEl.textContent = "";
    }

    const customNames = loadCustomNames();
    const canEdit = Boolean(getChatId());
    const previous = new Map(currentItems.map((item) => [item.el, item]));

    currentItems = pairs.map((pair, idx) => {
      let item = previous.get(pair.userEl);
      const isNew = !item || item.rawLen !== pair.rawLen;
      if (isNew) item = createItem(pair, customNames, canEdit);
      item.indexSpan.textContent = `${idx + 1}.`;
      if (
        isNew ||
        item.answerEl !== pair.answerEl ||
        item.answerLen !== pair.answerLen
      ) {
        syncAnswer(item, pair);
      }
      return item;
    });

    // 不要な行だけ外し、足りない行だけ差し込む
    const rows = new Set(currentItems.map((item) => item.rowEl));
    for (const child of Array.from(listEl.children)) {
      if (!rows.has(child)) {
        child.remove();
        hidePreview();
      }
    }
    currentItems.forEach((item, idx) => {
      if (listEl.children[idx] !== item.rowEl) {
        listEl.insertBefore(item.rowEl, listEl.children[idx] || null);
      }
    });

    if (currentItems.length === 0) {
      const empty = document.createElement("li");
      empty.className = "gct-empty";
      empty.textContent = "No messages yet";
      listEl.appendChild(empty);
      lastScrollTarget = null;
    }

    applyFilterAndCount();
    updateActiveItem();
  }

  /* --------------------------------------------------------------------------
   * Scroll Tracking & Active Highlight + Alt+Arrow Navigation (Feature 3)
   * ----------------------------------------------------------------------- */

  function onScroll(e) {
    if (rootEl && e.target instanceof Node && rootEl.contains(e.target)) {
      return;
    }
    hidePreview();
    // サイドバーやコードブロックなど、本文を含まないスクロールは無視する
    const firstMessage = currentItems[0]?.el;
    if (!firstMessage || !e.target.contains(firstMessage)) return;
    if (e.target instanceof Element) {
      lastScrollTarget = e.target;
    } else if (e.target === document) {
      lastScrollTarget = document.scrollingElement || document.documentElement;
    }
    if (scrollRafId !== null) return;
    scrollRafId = requestAnimationFrame(() => {
      scrollRafId = null;
      updateActiveItem();
    });
  }

  function scrollListItemIntoView(button) {
    if (!listEl || !panelEl || panelEl.classList.contains("gct-collapsed")) {
      return;
    }
    const itemTop = button.offsetTop;
    const itemBottom = itemTop + button.offsetHeight;
    const viewTop = listEl.scrollTop;
    const viewBottom = viewTop + listEl.clientHeight;

    if (itemTop < viewTop) {
      listEl.scrollTop = itemTop;
    } else if (itemBottom > viewBottom) {
      listEl.scrollTop = itemBottom - listEl.clientHeight;
    }
  }

  function getActiveItemIndex() {
    if (currentItems.length === 0) return -1;

    const scrollEl =
      lastScrollTarget && lastScrollTarget.isConnected ? lastScrollTarget : null;
    const containerTop = scrollEl ? scrollEl.getBoundingClientRect().top : 0;
    const threshold = containerTop + ACTIVE_OFFSET_PX;

    const isAtBottom =
      scrollEl &&
      scrollEl.scrollHeight > scrollEl.clientHeight &&
      scrollEl.scrollTop + scrollEl.clientHeight >= scrollEl.scrollHeight - 24;

    if (isAtBottom) {
      return currentItems.length - 1;
    }

    let activeIdx = 0;
    for (let i = 0; i < currentItems.length; i++) {
      const rect = currentItems[i].el.getBoundingClientRect();
      if (rect.top <= threshold) {
        activeIdx = i;
      } else {
        break;
      }
    }
    return activeIdx;
  }

  function applyActiveHighlight(activeIdx) {
    if (
      currentItems.length === 0 ||
      !panelEl ||
      panelEl.classList.contains("gct-collapsed")
    ) {
      return;
    }

    currentItems.forEach((item, idx) => {
      const isActive = idx === activeIdx;
      item.itemBtn.classList.toggle("gct-active", isActive);
      if (isActive) {
        item.itemBtn.setAttribute("aria-current", "location");
        scrollListItemIntoView(item.itemBtn);
      } else {
        item.itemBtn.removeAttribute("aria-current");
      }
    });
  }

  function updateActiveItem() {
    if (
      currentItems.length === 0 ||
      !panelEl ||
      panelEl.classList.contains("gct-collapsed")
    ) {
      return;
    }
    applyActiveHighlight(getActiveItemIndex());
  }

  function handleGlobalKeydown(e) {
    if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
    if (currentItems.length === 0) return;

    e.preventDefault();
    const now = Date.now();
    const baseIdx =
      now - lastNavTime < RAPID_NAV_WINDOW_MS && lastNavIndex >= 0
        ? lastNavIndex
        : getActiveItemIndex();

    const nextIdx =
      e.key === "ArrowUp"
        ? Math.max(0, baseIdx - 1)
        : Math.min(currentItems.length - 1, baseIdx + 1);

    if (nextIdx === baseIdx && now - lastNavTime < RAPID_NAV_WINDOW_MS) {
      return;
    }

    lastNavIndex = nextIdx;
    lastNavTime = now;
    currentItems[nextIdx].el.scrollIntoView({
      behavior: "smooth",
      block: "start",
    });
    applyActiveHighlight(nextIdx);
  }

  /* --------------------------------------------------------------------------
   * Markdown Export (Feature 5)
   * ----------------------------------------------------------------------- */

  // タブのタイトルは「チャット名 - Google Gemini」。無題なら既定名にする
  function getChatTitle() {
    const title = document.title
      .replace(/\s*[-–—|]?\s*(Google\s+)?Gemini\s*$/i, "")
      .trim();
    return title || "gemini_chat";
  }

  function formatDateYMD(date) {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, "0");
    const d = String(date.getDate()).padStart(2, "0");
    return `${y}${m}${d}`;
  }

  function sanitizeFilename(name) {
    return (name || "gemini_chat")
      .replace(/[\\/:*?"<>|\s]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 80) || "gemini_chat";
  }

  // 書き出す Markdown には、開いても安全な絶対 URL だけを残す
  function webUrl(href) {
    if (!href) return "";
    try {
      const url = new URL(href, location.href);
      return /^(https?|mailto):$/.test(url.protocol) ? url.href : "";
    } catch {
      return "";
    }
  }

  // 本文中の ``` より長い区切りで囲む
  function fenceCode(code, lang) {
    const longest = Math.max(2, ...(code.match(/`+/g) || []).map((run) => run.length));
    const fence = "`".repeat(longest + 1);
    return `${fence}${lang}\n${code.replace(/\n$/, "")}\n${fence}\n\n`;
  }

  function inlineDomToMd(node) {
    if (node.nodeType === Node.TEXT_NODE) {
      return node.textContent || "";
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return "";
    if (node.matches(SELECTORS.ignoredInText)) return "";

    const tag = node.tagName.toLowerCase();
    if (tag === "br") return "\n";
    if (tag === "img") {
      const alt = (node.getAttribute("alt") || "").trim();
      return alt ? `[Image: ${alt}]` : "[Image]";
    }
    if (tag === "code") {
      return `\`${node.textContent || ""}\``;
    }
    if (tag === "strong" || tag === "b") {
      const inner = Array.from(node.childNodes).map(inlineDomToMd).join("");
      return inner ? `**${inner}**` : "";
    }
    if (tag === "em" || tag === "i") {
      const inner = Array.from(node.childNodes).map(inlineDomToMd).join("");
      return inner ? `*${inner}*` : "";
    }
    if (tag === "del" || tag === "s") {
      const inner = Array.from(node.childNodes).map(inlineDomToMd).join("");
      return inner ? `~~${inner}~~` : "";
    }
    if (tag === "a") {
      const href = webUrl(node.getAttribute("href"));
      const inner = Array.from(node.childNodes).map(inlineDomToMd).join("").trim();
      return href ? `[${inner || href}](${href})` : inner;
    }

    // 数式要素そのものだけを LaTeX にする（親の段落は通常どおり辿る）
    if (node.matches(SELECTORS.math)) {
      const tex = (
        node.getAttribute("data-math") ||
        node.querySelector('annotation[encoding="application/x-tex"]')
          ?.textContent ||
        ""
      ).trim();
      if (tex) {
        const isBlock =
          node.classList.contains("katex-display") ||
          node.classList.contains("math-block");
        return isBlock ? `\n$$\n${tex}\n$$\n` : `$${tex}$`;
      }
    }

    return Array.from(node.childNodes).map(inlineDomToMd).join("");
  }

  function tableToMd(tableEl) {
    const rows = Array.from(tableEl.querySelectorAll("tr"));
    if (rows.length === 0) return "";
    const matrix = rows.map((tr) =>
      Array.from(tr.children).map((cell) =>
        inlineDomToMd(cell).replace(/\s+/g, " ").replace(/\|/g, "\\|").trim()
      )
    );
    const colCount = Math.max(...matrix.map((r) => r.length));
    const padRow = (r) =>
      Array.from({ length: colCount }, (_, i) => r[i] || "").join(" | ");
    const lines = [`| ${padRow(matrix[0])} |`];
    lines.push(
      `| ${Array.from({ length: colCount }, () => "---").join(" | ")} |`
    );
    for (let i = 1; i < matrix.length; i++) {
      lines.push(`| ${padRow(matrix[i])} |`);
    }
    return lines.join("\n") + "\n\n";
  }

  const BLOCK_SELECTOR =
    "pre, code-block, .code-block, table, ul, ol, blockquote, .katex-display, .math-block";

  function listItemBlocks(li) {
    const blocks = [];
    let inline = "";
    const flush = () => {
      const text = inline.replace(/\s+/g, " ").trim();
      if (text) blocks.push(text);
      inline = "";
    };
    const walk = (n) => {
      if (n.nodeType !== Node.ELEMENT_NODE) {
        inline += inlineDomToMd(n);
        return;
      }
      if (n.matches(SELECTORS.ignoredInText)) return;
      if (n.matches(BLOCK_SELECTOR)) {
        flush();
        const md = blockDomToMd(n).trim();
        if (md) blocks.push(md);
      } else if (n.tagName.toLowerCase() === "p" || n.querySelector(BLOCK_SELECTOR)) {
        flush();
        n.childNodes.forEach(walk);
        flush();
      } else {
        inline += inlineDomToMd(n);
      }
    };
    li.childNodes.forEach(walk);
    flush();
    return blocks;
  }

  function listToMd(listNode) {
    const ordered = listNode.tagName.toLowerCase() === "ol";
    const lines = [];
    let num = 1;
    for (const child of listNode.children) {
      if (child.tagName.toLowerCase() !== "li") continue;
      const prefix = ordered ? `${num++}. ` : "- ";
      const pad = " ".repeat(prefix.length);
      const body = listItemBlocks(child)
        .join("\n")
        .split("\n")
        .map((line, i) => (i === 0 ? prefix + line : pad + line));
      lines.push(...body);
    }
    return lines.join("\n") + "\n\n";
  }

  function blockDomToMd(node) {
    if (node.nodeType === Node.TEXT_NODE) {
      const txt = (node.textContent || "").trim();
      return txt ? `${txt}\n\n` : "";
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return "";
    if (node.matches(SELECTORS.ignoredInText)) return "";

    if (node.matches(SELECTORS.math)) {
      const math = inlineDomToMd(node).trim();
      return math ? `${math}\n\n` : "";
    }

    const tag = node.tagName.toLowerCase();
    if (/^h[1-6]$/.test(tag)) {
      const origLevel = Number(tag.slice(1));
      const shiftedLevel = Math.min(6, origLevel + 2);
      const text = inlineDomToMd(node).replace(/\s+/g, " ").trim();
      return text ? `${"#".repeat(shiftedLevel)} ${text}\n\n` : "";
    }
    if (tag === "pre") {
      const codeEl = node.querySelector("code");
      const langMatch = (codeEl?.className || "").match(/language-([\w-]+)/);
      const lang = langMatch ? langMatch[1] : "";
      const code = (codeEl ? codeEl.textContent : node.textContent) || "";
      return fenceCode(code, lang);
    }
    if (tag === "code-block" || node.classList?.contains("code-block")) {
      const pre = node.querySelector("pre");
      if (pre) {
        const codeEl = pre.querySelector("code");
        const langMatch = (codeEl?.className || "").match(/language-([\w-]+)/);
        let lang = langMatch ? langMatch[1] : "";
        if (!lang) {
          const headerLang = node.querySelector(
            ".code-block-decoration span, [class*='header'] span"
          );
          const rawLang = (headerLang?.textContent || "").trim().toLowerCase();
          if (rawLang && /^[\w+#.-]+$/.test(rawLang)) {
            lang = rawLang;
          }
        }
        const code = (codeEl ? codeEl.textContent : pre.textContent) || "";
        return fenceCode(code, lang);
      }
    }
    if (tag === "hr") {
      return "---\n\n";
    }
    if (tag === "table") {
      return tableToMd(node);
    }
    if (tag === "ul" || tag === "ol") {
      return listToMd(node);
    }
    if (tag === "p" || tag === "blockquote") {
      const text = inlineDomToMd(node).trim();
      if (!text) return "";
      if (tag === "blockquote") {
        return (
          text
            .split("\n")
            .map((l) => `> ${l}`)
            .join("\n") + "\n\n"
        );
      }
      return `${text}\n\n`;
    }

    return Array.from(node.childNodes).map(blockDomToMd).join("");
  }

  function buildChatMarkdown() {
    const title = getChatTitle();
    const now = new Date();
    const isoDate = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(
      2,
      "0"
    )}-${String(now.getDate()).padStart(2, "0")}`;

    const sections = [
      `# ${title}`,
      `- URL: ${location.origin}${location.pathname}`,
      `- Exported: ${isoDate}`,
      "",
    ];

    currentItems.forEach((item, idx) => {
      sections.push(`## ${idx + 1}. ${item.displayName}`);
      sections.push("");
      const qLines = (item.fullText || "(Empty message)")
        .split("\n")
        .map((l) => `> ${l}`);
      sections.push(...qLines, "");

      const bodyEl = extractAssistantBodyEl(item.answerEl);
      if (bodyEl) {
        const mdBody = blockDomToMd(bodyEl).trim();
        sections.push(mdBody || "_No response_");
      } else {
        sections.push("_Generating..._");
      }
      sections.push("");
    });

    return {
      title,
      filename: `gemini_${formatDateYMD(now)}_${sanitizeFilename(title)}.md`,
      content: sections.join("\n"),
    };
  }

  function findScrollElFallback() {
    if (lastScrollTarget && lastScrollTarget.isConnected) {
      return lastScrollTarget;
    }
    let el = currentItems[0]?.el?.parentElement || null;
    while (el && el !== document.body && el !== document.documentElement) {
      const overflowY = getComputedStyle(el).overflowY;
      if (
        (overflowY === "auto" || overflowY === "scroll") &&
        el.scrollHeight > el.clientHeight
      ) {
        lastScrollTarget = el;
        return el;
      }
      el = el.parentElement;
    }
    return document.scrollingElement || document.documentElement;
  }

  function confirmIfMayHaveUnloaded() {
    const scrollEl = findScrollElFallback();
    if (scrollEl && scrollEl.scrollTop > 200) {
      return window.confirm(
        "Older messages above may not be loaded yet. Export loaded messages anyway?"
      );
    }
    return true;
  }

  async function handleCopyMarkdown() {
    if (currentItems.length === 0 || !confirmIfMayHaveUnloaded()) return;
    const { content } = buildChatMarkdown();
    try {
      await navigator.clipboard.writeText(content);
      const orig = copyBtnEl.textContent;
      copyBtnEl.textContent = "Copied";
      setTimeout(() => {
        copyBtnEl.textContent = orig;
      }, 1500);
    } catch {
      // Clipboard permission denied
    }
  }

  function handleSaveMarkdown() {
    if (currentItems.length === 0 || !confirmIfMayHaveUnloaded()) return;
    const { filename, content } = buildChatMarkdown();
    const blob = new Blob([content], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  /* --------------------------------------------------------------------------
   * Lifecycle & Observers
   * ----------------------------------------------------------------------- */

  function scheduleUpdate(forceRebuild = false) {
    if (forceRebuild) {
      pendingForceRebuild = true;
    }
    if (updateTimer !== null) return;
    updateTimer = setTimeout(() => {
      updateTimer = null;
      const force = pendingForceRebuild;
      pendingForceRebuild = false;
      const urlChanged = location.href !== lastUrl;
      if (urlChanged) {
        lastUrl = location.href;
        lastScrollTarget = null;
        editingEl = null;
        expandedHeadingKeys.clear();
        setSearchOpen(false);
        syncThemeClass();
      }
      renderTOC(force || urlChanged);
    }, UPDATE_THROTTLE_MS);
  }

  function init() {
    buildUI();
    renderTOC(true);

    const observer = new MutationObserver((mutations) => {
      const hasExternalChange = mutations.some(
        (m) => !rootEl || !rootEl.contains(m.target)
      );
      if (hasExternalChange) {
        scheduleUpdate(false);
      }
    });

    observer.observe(document.body, {
      childList: true,
      subtree: true,
    });

    const themeObserver = new MutationObserver(syncThemeClass);
    themeObserver.observe(document.body, {
      attributes: true,
      attributeFilter: ["class", "style"],
    });

    document.addEventListener("scroll", onScroll, {
      capture: true,
      passive: true,
    });
    document.addEventListener("keydown", handleGlobalKeydown);
    window.addEventListener("popstate", () => scheduleUpdate(true));
    if (window.navigation && typeof window.navigation.addEventListener === "function") {
      window.navigation.addEventListener("navigate", () => scheduleUpdate(true));
    }
  }

  if (document.body) {
    init();
  } else {
    document.addEventListener("DOMContentLoaded", init, { once: true });
  }
})();
