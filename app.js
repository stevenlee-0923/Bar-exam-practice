(() => {
  "use strict";

  const STORAGE_KEYS = {
    PROGRESS: "bar-exam-progress-v1",
    STATS: "bar-exam-stats-v1",
    NOTES: "bar-exam-notes-v1",
    CUSTOM_DECKS: "bar-exam-custom-decks-v1",
    SETTINGS: "bar-exam-settings-v1",
    THEME: "bar-exam-color-scheme"
  };

  const SUBJECT_LABELS = {
    "0101": "綜合法學(一) 憲法・行政",
    "0301": "綜合法學(一) 刑法・刑訴",
    "0201": "綜合法學(二) 民法・民訴",
    "0202": "綜合法學(二) 商法・法英",
    "0901": "法學知識與英文",
    "custom": "自訂上傳"
  };

  function loadJSON(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch {
      return fallback;
    }
  }

  function saveJSON(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch (err) {
      console.warn("localStorage save failed:", err);
    }
  }

  async function persistNote(key, record) {
    state.notes[key] = record;
    saveJSON(STORAGE_KEYS.NOTES, state.notes);
    if (location.protocol === "http:" || location.protocol === "https:") {
      try {
        await fetch("/api/explanations", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ key, record })
        });
      } catch (err) {
        console.warn("Disk persistence unavailable:", err);
      }
    }
  }

  async function syncDiskExplanations() {
    if (location.protocol !== "http:" && location.protocol !== "https:") return;
    try {
      const cfgRes = await fetch("/api/config", { cache: "no-store" });
      if (cfgRes.ok) {
        const cfg = await cfgRes.json();
        state.serverConfig = {
          hasBackend: true,
          serverAiEnabled: Boolean(cfg.serverAiEnabled),
          storageMode: cfg.storageMode || "local"
        };
      }
    } catch {
      // Static server without backend API
    }
    try {
      const res = await fetch("/api/explanations", { cache: "no-store" });
      if (!res.ok) return;
      const diskNotes = await res.json();
      if (diskNotes && typeof diskNotes === "object") {
        // Merge: newer updatedAt wins
        let merged = { ...diskNotes };
        let hasLocalOnly = false;
        for (const [k, v] of Object.entries(state.notes)) {
          if (!merged[k] || (v.updatedAt || 0) > (merged[k].updatedAt || 0)) {
            merged[k] = v;
            hasLocalOnly = true;
          }
        }
        state.notes = merged;
        saveJSON(STORAGE_KEYS.NOTES, state.notes);
        if (hasLocalOnly && Object.keys(state.notes).length > 0) {
          await fetch("/api/explanations", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ bulk: state.notes })
          });
        }
        renderQuestionWorkspace();
      }
    } catch {
      // Static file server without API endpoint; ignore silently
    }
  }

  // State
  const builtinAIExplanations = (window.AI_EXPLANATIONS && typeof window.AI_EXPLANATIONS === "object")
    ? window.AI_EXPLANATIONS
    : {};
  const localNotes = loadJSON(STORAGE_KEYS.NOTES, {});
  const savedSettings = loadJSON(STORAGE_KEYS.SETTINGS, {});

  const state = {
    builtinDecks: Array.isArray(window.BUILTIN_EXAMS) ? window.BUILTIN_EXAMS : [],
    customDecks: loadJSON(STORAGE_KEYS.CUSTOM_DECKS, []),
    progress: loadJSON(STORAGE_KEYS.PROGRESS, {}),
    stats: loadJSON(STORAGE_KEYS.STATS, { attempts: [], wrongBook: {} }),
    notes: { ...builtinAIExplanations, ...localNotes },
    serverConfig: { hasBackend: false, serverAiEnabled: false, storageMode: "local" },
    settings: {
      apiKey: savedSettings.apiKey || "",
      model: savedSettings.model || "gemini-2.5-flash"
    },
    currentView: "practice",
    filterYear: "all",
    filterCode: "all",
    activeDeckId: null,
    activeOrder: [],       // array of question indices in current deck (supports shuffle)
    activePos: 0,          // index into activeOrder
    shuffle: false,
    specialMode: null,     // null | { type: "wrong", questions: [...], title: "..." }
    pendingUploadDeck: null
  };

  // DOM helpers
  const $ = (id) => document.getElementById(id);

  function getAllDecks() {
    return [...state.customDecks, ...state.builtinDecks];
  }

  function qKey(deckId, number) {
    return `${deckId}::${number}`;
  }

  function escapeHTML(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  // Highlight legal citations & negative/positive question cues safely
  function formatStemHTML(stem) {
    let html = escapeHTML(stem);
    html = html.replace(
      /(憲法法庭[^，。；\s]*判決|司法院釋字第\s*\d+\s*號解釋|釋字第\s*\d+\s*號|[\u4e00-\u9fa5]{2,8}法第\s*\d+(?:\s*條之\s*\d+)?(?:\s*第\s*\d+\s*項)?(?:\s*第\s*\d+\s*款)?)/g,
      '<span class="law-highlight">$1</span>'
    );
    html = html.replace(
      /(下列敘述何者錯誤|下列何者錯誤|何者錯誤|下列何者違憲|下列何者不屬於|下列何者不正確|下列敘述，何者錯誤|which of the following[^\?\.]*(?:NOT|INCORRECT|not))/gi,
      '<span class="kw-highlight">$1</span>'
    );
    return html;
  }

  function detectQuestionType(stem) {
    if (/錯誤|不正確|不屬於|不得|未|INCORRECT|NOT/i.test(stem)) {
      return { label: "逆向題（選錯誤／例外）", isNegative: true };
    }
    if (/違憲/.test(stem)) {
      return { label: "違憲審查題（選違憲者）", isNegative: false };
    }
    if (/正確|屬於|合憲|有效|得主張/i.test(stem)) {
      return { label: "正向題（選正確）", isNegative: false };
    }
    return { label: "單選題", isNegative: false };
  }

  function extractLegalClues(question) {
    const combined = `${question.stem} ${Object.values(question.options || {}).join(" ")}`;
    const laws = new Set();
    const matches = combined.match(
      /(憲法法庭[^，。；、\s]{0,16}判決|司法院釋字第\s*\d+\s*號(?:解釋)?|釋字第\s*\d+\s*號|[\u4e00-\u9fa5]{2,8}法第\s*\d+(?:\s*條之\s*\d+)?(?:\s*第\s*\d+\s*項)?(?:\s*第\s*\d+\s*款)?)/g
    );
    if (matches) {
      for (const m of matches) laws.add(m.trim());
    }
    return Array.from(laws).slice(0, 6);
  }

  // Initialize Year Filter Options
  function populateYearFilter() {
    const sel = $("filter-year");
    const years = Array.from(new Set(state.builtinDecks.map((d) => String(d.year)))).sort((a, b) => Number(b) - Number(a));
    sel.innerHTML = '<option value="all">全部年度</option>';
    for (const y of years) {
      const opt = document.createElement("option");
      opt.value = y;
      opt.textContent = `${y} 年`;
      sel.appendChild(opt);
    }
    const customOpt = document.createElement("option");
    customOpt.value = "custom";
    customOpt.textContent = `自訂上傳 (${state.customDecks.length})`;
    sel.appendChild(customOpt);
    sel.value = state.filterYear;
  }

  function getFilteredDecks() {
    return getAllDecks().filter((d) => {
      if (state.filterYear === "custom" && !d.isCustom) return false;
      if (state.filterYear !== "all" && state.filterYear !== "custom" && String(d.year) !== state.filterYear) return false;
      if (state.filterCode !== "all" && d.code !== state.filterCode) return false;
      return true;
    });
  }

  function selectDeck(deckId, keepPos = false) {
    const deck = getAllDecks().find((d) => d.id === deckId);
    if (!deck) return;
    state.specialMode = null;
    state.activeDeckId = deckId;
    const indices = deck.questions.map((_, i) => i);
    if (state.shuffle) {
      for (let i = indices.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [indices[i], indices[j]] = [indices[j], indices[i]];
      }
    }
    state.activeOrder = indices;
    if (!keepPos) state.activePos = 0;
    renderAll();
  }

  function startWrongPractice(filterSubject = "all") {
    const wrongItems = Object.values(state.stats.wrongBook).filter((w) => {
      if (filterSubject === "all") return true;
      return w.code === filterSubject;
    });
    if (wrongItems.length === 0) {
      alert("目前沒有符合條件的錯題！繼續保持！");
      return;
    }
    // Resolve live question objects
    const decksById = new Map(getAllDecks().map((d) => [d.id, d]));
    const resolved = [];
    for (const w of wrongItems) {
      const deck = decksById.get(w.deckId);
      const q = deck?.questions.find((item) => item.number === w.number);
      if (q) {
        resolved.push({
          ...q,
          _deckId: deck.id,
          _year: deck.year,
          _shortSubject: deck.shortSubject,
          _code: deck.code
        });
      }
    }
    if (resolved.length === 0) {
      alert("找不到對應的錯題資料。");
      return;
    }
    state.specialMode = {
      type: "wrong",
      title: filterSubject === "all" ? `錯題重刷模式（共 ${resolved.length} 題）` : `錯題重刷：${SUBJECT_LABELS[filterSubject] || filterSubject}（${resolved.length} 題）`,
      questions: resolved,
      sessionAnswers: {}
    };
    state.activeOrder = resolved.map((_, i) => i);
    state.activePos = 0;
    switchView("practice");
    renderAll();
  }

  function getActiveContext() {
    if (state.specialMode) {
      const idx = state.activeOrder[state.activePos] ?? 0;
      const q = state.specialMode.questions[idx];
      return {
        isSpecial: true,
        deckId: q?._deckId || "wrong",
        yearLabel: q?._year ? `${q._year} 年` : "自訂",
        subjectLabel: q?._shortSubject || "錯題精選",
        questions: state.specialMode.questions,
        currentQuestion: q,
        selectedAnswer: q ? state.specialMode.sessionAnswers[qKey(q._deckId, q.number)] : undefined
      };
    }
    const deck = getAllDecks().find((d) => d.id === state.activeDeckId) || getFilteredDecks()[0] || getAllDecks()[0];
    if (!deck) return null;
    if (state.activeDeckId !== deck.id) {
      state.activeDeckId = deck.id;
      state.activeOrder = deck.questions.map((_, i) => i);
      state.activePos = 0;
    }
    const idx = state.activeOrder[state.activePos] ?? 0;
    const q = deck.questions[idx];
    const deckProg = state.progress[deck.id] || {};
    return {
      isSpecial: false,
      deck,
      deckId: deck.id,
      yearLabel: deck.isCustom ? String(deck.year || "自訂") : `${deck.year} 年`,
      subjectLabel: deck.shortSubject || deck.subject,
      questions: deck.questions,
      currentQuestion: q,
      selectedAnswer: q ? deckProg[q.number] : undefined
    };
  }

  // Record answer & update stats
  function handleAnswerSelection(chosenKey) {
    const ctx = getActiveContext();
    if (!ctx || !ctx.currentQuestion) return;
    const q = ctx.currentQuestion;
    const key = qKey(ctx.deckId, q.number);

    // Prevent double-answering if already answered in this session/deck
    if (ctx.selectedAnswer) return;

    const isCorrect = Array.isArray(q.answers) && q.answers.includes(chosenKey);

    if (ctx.isSpecial) {
      state.specialMode.sessionAnswers[key] = chosenKey;
    } else {
      if (!state.progress[ctx.deckId]) state.progress[ctx.deckId] = {};
      state.progress[ctx.deckId][q.number] = chosenKey;
      saveJSON(STORAGE_KEYS.PROGRESS, state.progress);
    }

    // Update global stats
    const deckObj = ctx.deck || getAllDecks().find((d) => d.id === ctx.deckId);
    state.stats.attempts.push({
      qKey: key,
      deckId: ctx.deckId,
      year: deckObj ? String(deckObj.year) : "自訂",
      code: deckObj ? deckObj.code : (q._code || "custom"),
      subject: deckObj ? deckObj.shortSubject : (q._shortSubject || "自訂"),
      number: q.number,
      selected: chosenKey,
      answers: q.answers,
      correct: isCorrect,
      timestamp: Date.now()
    });

    if (!isCorrect) {
      const existing = state.stats.wrongBook[key];
      state.stats.wrongBook[key] = {
        qKey: key,
        deckId: ctx.deckId,
        year: deckObj ? String(deckObj.year) : "自訂",
        code: deckObj ? deckObj.code : (q._code || "custom"),
        subject: deckObj ? deckObj.shortSubject : (q._shortSubject || "自訂"),
        number: q.number,
        stem: q.stem,
        answers: q.answers,
        wrongCount: (existing?.wrongCount || 0) + 1,
        lastSelected: chosenKey,
        lastAt: Date.now()
      };
    }

    saveJSON(STORAGE_KEYS.STATS, state.stats);
    renderAll();
  }

  // Render Sidebar Decks & Grid
  function renderSidebar(ctx) {
    const decks = getFilteredDecks();
    const listEl = $("deck-list");
    listEl.innerHTML = "";

    if (decks.length === 0) {
      listEl.innerHTML = '<li class="muted-text" style="padding: 0.5rem;">沒有符合篩選條件的試卷</li>';
    } else {
      for (const d of decks) {
        const li = document.createElement("li");
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "deck-item-btn";
        const isActive = !ctx?.isSpecial && ctx?.deckId === d.id;
        btn.setAttribute("aria-current", isActive ? "true" : "false");

        const prog = state.progress[d.id] || {};
        const answeredCount = Object.keys(prog).length;
        let wrongCount = 0;
        for (const q of d.questions) {
          const sel = prog[q.number];
          if (sel && !q.answers.includes(sel)) wrongCount++;
        }

        const titleText = d.isCustom ? d.subject : `${d.year} 年｜${d.shortSubject}`;
        btn.innerHTML = `
          <div class="deck-item-top">
            <span>${escapeHTML(titleText)}</span>
            <span>${answeredCount}/${d.questionCount}</span>
          </div>
          <div class="deck-item-sub">
            <span>${d.isCustom ? "自訂題庫" : `代號 ${d.code}`}</span>
            <span>${wrongCount > 0 ? `<strong style="color:var(--wrong)">錯 ${wrongCount} 題</strong>` : "尚無錯題"}</span>
          </div>
        `;
        btn.addEventListener("click", () => selectDeck(d.id));
        li.appendChild(btn);
        listEl.appendChild(li);
      }
    }

    // Question Grid
    const gridEl = $("question-grid");
    gridEl.innerHTML = "";
    if (!ctx) return;

    const total = ctx.questions.length;
    let answeredTotal = 0;

    state.activeOrder.forEach((qIdx, pos) => {
      const q = ctx.questions[qIdx];
      const dId = ctx.isSpecial ? q._deckId : ctx.deckId;
      const sel = ctx.isSpecial
        ? state.specialMode.sessionAnswers[qKey(dId, q.number)]
        : state.progress[dId]?.[q.number];

      if (sel) answeredTotal++;

      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "q-grid-btn";
      btn.textContent = String(q.number);
      btn.setAttribute("aria-label", `第 ${q.number} 題`);

      if (sel) {
        const ok = q.answers.includes(sel);
        btn.classList.add(ok ? "is-correct" : "is-wrong");
      }
      if (pos === state.activePos) {
        btn.classList.add("is-current");
      }
      btn.addEventListener("click", () => {
        state.activePos = pos;
        renderQuestionWorkspace();
        renderSidebar(getActiveContext());
      });
      gridEl.appendChild(btn);
    });

    $("deck-progress-text").textContent = `${answeredTotal} / ${total}`;

    const wrongTotal = Object.keys(state.stats.wrongBook).length;
    $("practice-wrong-shortcut").hidden = wrongTotal === 0;
    const navBadge = $("nav-wrong-count");
    navBadge.hidden = wrongTotal === 0;
    navBadge.textContent = String(wrongTotal);
  }

  // Render Question & Rationale
  function renderQuestionWorkspace() {
    const ctx = getActiveContext();
    if (!ctx || !ctx.currentQuestion) {
      $("q-stem").textContent = "目前沒有可練習的題目，請選擇試卷或上傳考題。";
      $("q-options").innerHTML = "";
      $("rationale-panel").hidden = true;
      return;
    }

    const q = ctx.currentQuestion;
    const banner = $("practice-banner");
    if (ctx.isSpecial) {
      banner.hidden = false;
      $("practice-banner-text").textContent = state.specialMode.title;
    } else {
      banner.hidden = true;
    }

    $("q-year-badge").textContent = ctx.yearLabel;
    $("q-subject-badge").textContent = ctx.subjectLabel;

    const qType = detectQuestionType(q.stem);
    const typeBadge = $("q-type-badge");
    typeBadge.hidden = false;
    typeBadge.textContent = qType.label;

    const key = qKey(ctx.deckId, q.number);
    const wrongEntry = state.stats.wrongBook[key];
    const wrongBadge = $("q-wrong-badge");
    if (wrongEntry && wrongEntry.wrongCount > 0) {
      wrongBadge.hidden = false;
      wrongBadge.textContent = `曾錯 ${wrongEntry.wrongCount} 次`;
    } else {
      wrongBadge.hidden = true;
    }

    $("q-title").textContent = `第 ${q.number} 題（${state.activePos + 1} / ${state.activeOrder.length}）`;
    const noteEl = $("q-answer-note");
    if (q.answerNote) {
      noteEl.hidden = false;
      noteEl.textContent = `※ ${q.answerNote}`;
    } else {
      noteEl.hidden = true;
    }

    $("q-stem").innerHTML = formatStemHTML(q.stem);

    // Render options
    const optionsEl = $("q-options");
    optionsEl.innerHTML = "";
    const selected = ctx.selectedAnswer;
    const isAnswered = Boolean(selected);

    for (const optKey of ["A", "B", "C", "D"]) {
      const optText = q.options?.[optKey];
      if (!optText) continue;

      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "option-btn";
      btn.disabled = isAnswered;

      const isCorrectOpt = q.answers.includes(optKey);
      const isChosen = selected === optKey;

      let statusText = "";
      if (isAnswered) {
        if (isCorrectOpt) {
          btn.classList.add("is-correct");
          statusText = isChosen ? "✅ 你的選擇（正確）" : "✅ 正確答案";
        } else if (isChosen) {
          btn.classList.add("is-wrong");
          statusText = "❌ 你的選擇";
        }
      }

      btn.innerHTML = `
        <span class="option-key">${optKey}</span>
        <span>${escapeHTML(optText)}</span>
        <span class="option-status">${statusText}</span>
      `;
      btn.addEventListener("click", () => handleAnswerSelection(optKey));
      optionsEl.appendChild(btn);
    }

    // Rationale Panel
    const rationalePanel = $("rationale-panel");
    if (!isAnswered) {
      rationalePanel.hidden = true;
    } else {
      rationalePanel.hidden = false;
      renderRationalePanel(ctx, q, selected);
    }

    $("prev-q-btn").disabled = state.activePos <= 0;
    $("next-q-btn").disabled = state.activePos >= state.activeOrder.length - 1;
  }

  function renderRationalePanel(ctx, q, selected) {
    const isCorrect = q.answers.includes(selected);
    const verdictEl = $("rationale-verdict");
    const ansLabel = q.answers.join(" 或 ");
    verdictEl.className = `verdict-banner ${isCorrect ? "correct" : "wrong"}`;
    verdictEl.textContent = isCorrect
      ? `✅ 答對了！正確答案為 (${ansLabel})`
      : `❌ 答錯了！你選了 (${selected})，正確答案應為 (${ansLabel})`;

    const key = qKey(ctx.deckId, q.number);
    const savedNote = state.notes[key];
    const explanationText = savedNote?.explanation || q.explanation || "";
    const optReasons = savedNote?.optionExplanations || q.optionExplanations || null;
    const savedLaws = Array.isArray(savedNote?.legalBasis)
      ? savedNote.legalBasis
      : (Array.isArray(q.legalBasis) ? q.legalBasis : []);
    const clueStrings = extractLegalClues(q);
    const qType = detectQuestionType(q.stem);

    const structuredLaws = [];
    const seenArticles = new Set();
    for (const item of savedLaws) {
      if (item && typeof item === "object" && item.article) {
        structuredLaws.push({ article: String(item.article), text: String(item.text || "") });
        seenArticles.add(String(item.article).trim());
      } else if (typeof item === "string" && item.trim()) {
        if (!seenArticles.has(item.trim())) {
          structuredLaws.push({ article: item.trim(), text: "" });
          seenArticles.add(item.trim());
        }
      }
    }
    for (const c of clueStrings) {
      if (!seenArticles.has(c)) {
        structuredLaws.push({ article: c, text: "" });
        seenArticles.add(c);
      }
    }

    // Cache badge & regenerate button state
    const cacheBadge = $("rationale-cache-badge");
    const aiBtn = $("ai-explain-btn");
    if (savedNote?.explanation) {
      cacheBadge.hidden = false;
      const dateStr = savedNote.updatedAt
        ? new Date(savedNote.updatedAt).toLocaleDateString("zh-TW")
        : "";
      const sourceLabel = savedNote.isAI ? `AI (${savedNote.model || "Gemini"})` : "本地筆記";
      cacheBadge.textContent = `💾 已儲存於本地端・${sourceLabel}${dateStr ? `・${dateStr}` : ""}`;
      aiBtn.textContent = "🔄 重新生成解析";
    } else {
      cacheBadge.hidden = true;
      aiBtn.textContent = "✨ AI 生成解析";
    }

    const bodyEl = $("rationale-body");
    let html = "";

    const quoteLaws = structuredLaws.filter((l) => l.text);
    const chipLaws = structuredLaws.filter((l) => !l.text);

    if (structuredLaws.length > 0) {
      html += `
        <div class="rationale-block">
          <h3>📜 援引法條與完整條文</h3>
          ${quoteLaws.length > 0 ? `
            <div class="law-quote-list">
              ${quoteLaws.map((l) => `
                <div class="law-quote-card">
                  <strong class="law-quote-title">${escapeHTML(l.article)}</strong>
                  <p class="law-quote-text">${escapeHTML(l.text)}</p>
                </div>
              `).join("")}
            </div>
          ` : ""}
          ${chipLaws.length > 0 ? `
            <div class="legal-basis-list">
              ${chipLaws.map((l) => `<span class="law-chip">${escapeHTML(l.article)}</span>`).join("")}
            </div>
          ` : ""}
        </div>
      `;
    }

    if (explanationText) {
      html += `
        <div class="rationale-block">
          <h3>💡 為什麼選 (${escapeHTML(ansLabel)}) 的理由</h3>
          <p style="margin:0; white-space:pre-wrap;">${escapeHTML(explanationText)}</p>
        </div>
      `;
    } else {
      html += `
        <div class="rationale-block">
          <h3>💡 選答理由與考點分析</h3>
          <p style="margin:0;">
            本題正確答案為 <strong>(${escapeHTML(ansLabel)}) ${escapeHTML(q.options?.[q.answers[0]] || "")}</strong>。
            ${qType.isNegative
              ? `題幹要求選出<strong>錯誤／例外</strong>之敘述，因此 (${escapeHTML(ansLabel)}) 與現行法規或實務見解不符，其餘選項敘述均屬正確。`
              : `題幹要求選出<strong>正確／合憲／符合題意</strong>之敘述，因此 (${escapeHTML(ansLabel)}) 符合現行法規或實務見解。`}
          </p>
          <p class="muted-text" style="margin-block-start:0.4rem;">
            （註：考選部官方試題未附詳解，可點擊「✏️ 編輯/補充理由」自行記錄筆記，或點擊「✨ AI 生成解析」產生含<strong>具體法條依據</strong>與各選項辨析的詳解並直接儲存在本地端。）
          </p>
        </div>
      `;
    }

    if (optReasons && typeof optReasons === "object") {
      const items = ["A", "B", "C", "D"]
        .filter((k) => optReasons[k])
        .map((k) => {
          const mark = q.answers.includes(k) ? "✅" : "❌";
          return `<li><strong>(${k}) ${mark}</strong> ${escapeHTML(optReasons[k])}</li>`;
        })
        .join("");
      if (items) {
        html += `
          <div class="rationale-block">
            <h3>📋 各選項逐一辨析</h3>
            <ul class="option-reasons-list">${items}</ul>
          </div>
        `;
      }
    }

    bodyEl.innerHTML = html;
    $("rationale-editor").hidden = true;
    $("rationale-textarea").value = explanationText;

    // Update Google / Law search link
    const searchQ = encodeURIComponent(q.stem.slice(0, 60) + " 司律 解析");
    $("search-law-link").href = `https://www.google.com/search?q=${searchQ}`;
  }

  // Render Error Stats & Wrong Book View
  function renderStatsView() {
    const attempts = state.stats.attempts;
    const total = attempts.length;
    const correctCount = attempts.filter((a) => a.correct).length;
    const wrongEntries = Object.values(state.stats.wrongBook);
    const accuracy = total > 0 ? ((correctCount / total) * 100).toFixed(1) : "0.0";

    $("stat-total-attempts").textContent = String(total);
    $("stat-correct-count").textContent = String(correctCount);
    $("stat-wrong-unique").textContent = String(wrongEntries.length);
    $("stat-accuracy").textContent = `${accuracy}%`;

    // Aggregate by subject code
    const bySubject = {};
    const byYear = {};
    for (const a of attempts) {
      const sKey = a.code || "custom";
      if (!bySubject[sKey]) bySubject[sKey] = { label: SUBJECT_LABELS[sKey] || a.subject || sKey, total: 0, wrong: 0 };
      bySubject[sKey].total++;
      if (!a.correct) bySubject[sKey].wrong++;

      const yKey = a.year || "自訂";
      if (!byYear[yKey]) byYear[yKey] = { label: /^\d+$/.test(yKey) ? `${yKey} 年` : yKey, total: 0, wrong: 0 };
      byYear[yKey].total++;
      if (!a.correct) byYear[yKey].wrong++;
    }

    renderBarList($("subject-stats-bars"), Object.values(bySubject));
    renderBarList(
      $("year-stats-bars"),
      Object.values(byYear).sort((a, b) => b.label.localeCompare(a.label))
    );

    // Render wrong questions list
    const filterSubj = $("wrong-filter-subject").value;
    const searchKw = $("wrong-search").value.trim().toLowerCase();
    const listEl = $("wrong-questions-list");

    const filteredWrong = wrongEntries
      .filter((w) => filterSubj === "all" || w.code === filterSubj)
      .filter((w) => !searchKw || w.stem.toLowerCase().includes(searchKw) || String(w.number).includes(searchKw))
      .sort((a, b) => b.wrongCount - a.wrongCount || b.lastAt - a.lastAt);

    if (filteredWrong.length === 0) {
      listEl.innerHTML = '<p class="muted-text">目前沒有符合條件的錯題紀錄。</p>';
      return;
    }

    listEl.innerHTML = "";
    for (const w of filteredWrong) {
      const item = document.createElement("div");
      item.className = "wrong-item";
      const note = state.notes[w.qKey]?.explanation;

      item.innerHTML = `
        <div class="wrong-item-head">
          <div class="meta-badges">
            <span class="pill pill-year">${escapeHTML(w.year)} 年</span>
            <span class="pill">${escapeHTML(w.subject)} 第 ${w.number} 題</span>
            <span class="pill pill-wrong-count">錯 ${w.wrongCount} 次</span>
            <span class="pill">正解：${escapeHTML((w.answers || []).join("/"))}（曾選 ${escapeHTML(w.lastSelected)}）</span>
          </div>
          <div class="wrong-item-actions">
            <button type="button" class="btn btn-sm btn-secondary jump-q-btn">前往練習</button>
            <button type="button" class="btn btn-sm btn-ghost mark-mastered-btn">✓ 已精熟移出</button>
          </div>
        </div>
        <p style="margin:0; font-size:0.95rem;">${escapeHTML(w.stem)}</p>
        ${note ? `<p class="muted-text" style="margin:0;"><strong>筆記理由：</strong>${escapeHTML(note)}</p>` : ""}
      `;

      item.querySelector(".jump-q-btn").addEventListener("click", () => {
        const deck = getAllDecks().find((d) => d.id === w.deckId);
        if (deck) {
          state.shuffle = false;
          $("shuffle-toggle").checked = false;
          selectDeck(deck.id, true);
          const pos = deck.questions.findIndex((q) => q.number === w.number);
          if (pos >= 0) state.activePos = pos;
          switchView("practice");
          renderAll();
        }
      });

      item.querySelector(".mark-mastered-btn").addEventListener("click", () => {
        delete state.stats.wrongBook[w.qKey];
        saveJSON(STORAGE_KEYS.STATS, state.stats);
        renderAll();
      });

      listEl.appendChild(item);
    }
  }

  function renderBarList(container, rows) {
    if (rows.length === 0) {
      container.innerHTML = '<p class="muted-text">尚無作答紀錄，開始刷題後將自動統計。</p>';
      return;
    }
    container.innerHTML = "";
    for (const r of rows) {
      const errRate = r.total > 0 ? Math.round((r.wrong / r.total) * 100) : 0;
      const okRate = 100 - errRate;
      const div = document.createElement("div");
      div.className = "bar-row";
      div.innerHTML = `
        <div class="bar-row-head">
          <strong>${escapeHTML(r.label)}</strong>
          <span>錯 ${r.wrong} / ${r.total} 題（錯誤率 ${errRate}%）</span>
        </div>
        <div class="bar-track" role="img" aria-label="${escapeHTML(r.label)} 錯誤率 ${errRate}%">
          <div class="bar-fill-correct" style="width:${okRate}%"></div>
          <div class="bar-fill-wrong" style="width:${errRate}%"></div>
        </div>
      `;
      container.appendChild(div);
    }
  }

  function switchView(view) {
    state.currentView = view;
    $("view-practice").hidden = view !== "practice";
    $("view-stats").hidden = view !== "stats";
    document.querySelectorAll(".nav-btn").forEach((btn) => {
      const active = btn.dataset.view === view;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-pressed", active ? "true" : "false");
    });
    if (view === "stats") renderStatsView();
  }

  function renderAll() {
    const ctx = getActiveContext();
    renderSidebar(ctx);
    renderQuestionWorkspace();
    if (state.currentView === "stats") renderStatsView();
  }

  // AI Explanation Generator (Uses Server Proxy when available -> Persisted in DB/Local)
  async function generateAIExplanation() {
    const ctx = getActiveContext();
    if (!ctx || !ctx.currentQuestion) return;
    const q = ctx.currentQuestion;
    const key = qKey(ctx.deckId, q.number);
    const existing = state.notes[key];

    const canUseServer = state.serverConfig.hasBackend && (state.serverConfig.serverAiEnabled || Boolean(state.settings.apiKey));
    if (!canUseServer && !state.settings.apiKey) {
      alert("請先點擊右上角「⚙️ 設定」填入 Gemini API Key（或在伺服器設定 GEMINI_API_KEY 環境變數），即可使用 AI 一鍵生成選答理由與法條依據！");
      $("settings-dialog").showModal();
      return;
    }

    if (existing?.explanation && !existing?.isAI) {
      if (!confirm("此題已有您手動編輯的筆記，確定要以 AI 重新生成並覆蓋嗎？")) {
        return;
      }
    }

    const btn = $("ai-explain-btn");
    const origText = btn.textContent;
    btn.disabled = true;
    btn.textContent = "⏳ 生成並儲存中…";

    try {
      const model = state.settings.model || "gemini-2.5-flash";

      if (state.serverConfig.hasBackend) {
        const res = await fetch("/api/ai-explain", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            key,
            question: q,
            model,
            force: Boolean(existing?.explanation),
            clientApiKey: state.settings.apiKey || ""
          })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
        state.notes[key] = data.record;
        saveJSON(STORAGE_KEYS.NOTES, state.notes);
        renderRationalePanel(ctx, q, ctx.selectedAnswer);
        return;
      }

      // Offline / file:// direct browser fallback
      const prompt = `你是台灣司法官、律師國家考試的專業法學講師。請針對以下第一試選擇題，用繁體中文回傳純 JSON 物件（不要加 Markdown 圍欄），格式如下：
{
  "legalBasis": [
    {
      "article": "法條條號或實務見解字號（例如：民法第 144 條、司法院釋字第 756 號解釋）",
      "text": "該法條的完整條文內容（逐條逐項完整引用，不可只寫大意；若為憲法法庭判決或釋字，請寫出解釋文／判決主文與核心理由）"
    }
  ],
  "explanation": "請將援引法條的「條號與完整條文內容」直接寫在解析答案中，再詳細說明為什麼選 (${q.answers.join("/")}) 的法學理由。格式範例：【援引法條】民法第 144 條第 1 項：「時效完成後，債務人得拒絕給付。」第 2 項：「請求權已經時效消滅，債務人仍為履行之給付者，不得以不知時效為理由，請求返還；其以契約承認該債務或提出擔保者亦同。」\\n\\n【解析理由】……",
  "optionExplanations": {
    "A": "說明 (A) 為何正確或錯誤，並寫明對應法條條號及相關條文內容",
    "B": "說明 (B) 為何正確或錯誤，並寫明對應法條條號及相關條文內容",
    "C": "說明 (C) 為何正確或錯誤，並寫明對應法條條號及相關條文內容",
    "D": "說明 (D) 為何正確或錯誤，並寫明對應法條條號及相關條文內容"
  }
}

務必確認：
1. 每個重要法條都必須附上「完整條文及條號」，並直接寫在 explanation 解析答案中。
2. 若為法學英文題目，請同時附上對應我國或英美法相關法條條號與完整條文／法理原則。

題目：${q.stem}
(A) ${q.options?.A || ""}
(B) ${q.options?.B || ""}
(C) ${q.options?.C || ""}
(D) ${q.options?.D || ""}
標準答案：${q.answers.join("、")}`;

      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(state.settings.apiKey)}`;
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { responseMimeType: "application/json" }
        })
      });
      if (!res.ok) {
        const errText = await res.text();
        throw new Error(`HTTP ${res.status}: ${errText.slice(0, 160)}`);
      }
      const data = await res.json();
      const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
      if (!rawText) throw new Error("API 未回傳內容");

      let parsed = null;
      try {
        const cleaned = rawText.replace(/^```json\s*/i, "").replace(/```$/i, "").trim();
        parsed = JSON.parse(cleaned);
      } catch {
        parsed = null;
      }

      const record = parsed && typeof parsed === "object" && parsed.explanation
        ? {
            legalBasis: Array.isArray(parsed.legalBasis) ? parsed.legalBasis : [],
            explanation: String(parsed.explanation),
            optionExplanations: parsed.optionExplanations || null,
            isAI: true,
            model,
            updatedAt: Date.now()
          }
        : {
            legalBasis: extractLegalClues(q),
            explanation: rawText,
            optionExplanations: null,
            isAI: true,
            model,
            updatedAt: Date.now()
          };

      await persistNote(key, record);
      renderRationalePanel(ctx, q, ctx.selectedAnswer);
    } catch (err) {
      alert(`AI 生成失敗：${err.message}`);
    } finally {
      btn.disabled = false;
      if (btn.textContent === "⏳ 生成並儲存中…") btn.textContent = origText;
    }
  }

  // Upload Parsers (JSON / CSV / TXT)
  function parseCSVRows(text) {
    const rows = [];
    let row = [];
    let field = "";
    let inQuotes = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (inQuotes) {
        if (ch === '"' && text[i + 1] === '"') {
          field += '"';
          i++;
        } else if (ch === '"') {
          inQuotes = false;
        } else {
          field += ch;
        }
      } else {
        if (ch === '"') inQuotes = true;
        else if (ch === ",") { row.push(field.trim()); field = ""; }
        else if (ch === "\n" || ch === "\r") {
          if (ch === "\r" && text[i + 1] === "\n") i++;
          row.push(field.trim());
          if (row.some((c) => c !== "")) rows.push(row);
          row = [];
          field = "";
        } else {
          field += ch;
        }
      }
    }
    if (field !== "" || row.length > 0) {
      row.push(field.trim());
      if (row.some((c) => c !== "")) rows.push(row);
    }
    return rows;
  }

  function parseUploadedText(raw, titleInput, yearInput) {
    const trimmed = raw.trim();
    if (!trimmed) throw new Error("請先上傳檔案或貼上考題內容");

    let questions = [];
    // 1. Try JSON
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      const parsed = JSON.parse(trimmed);
      const list = Array.isArray(parsed) ? parsed : (parsed.questions || []);
      questions = list.map((item, idx) => ({
        number: Number(item.number ?? item.no ?? idx + 1),
        stem: String(item.stem ?? item.question ?? item.題目 ?? "").trim(),
        options: item.options || {
          A: String(item.A ?? item.a ?? item["選項A"] ?? "").trim(),
          B: String(item.B ?? item.b ?? item["選項B"] ?? "").trim(),
          C: String(item.C ?? item.c ?? item["選項C"] ?? "").trim(),
          D: String(item.D ?? item.d ?? item["選項D"] ?? "").trim()
        },
        answers: Array.isArray(item.answers)
          ? item.answers.map((x) => String(x).toUpperCase())
          : String(item.answer ?? item.ans ?? item.答案 ?? "A").toUpperCase().split(/[,、\/\s]+/).filter(Boolean),
        explanation: item.explanation ?? item.reason ?? item.理由 ?? item.解析 ?? "",
        legalBasis: Array.isArray(item.legalBasis) ? item.legalBasis : [],
        optionExplanations: item.optionExplanations || null
      })).filter((q) => q.stem);
    } else if (trimmed.includes(",") && /^題號|^number|^stem|^題目/im.test(trimmed.split(/\r?\n/)[0])) {
      // 2. CSV with header
      const rows = parseCSVRows(trimmed);
      const headers = rows[0].map((h) => h.toLowerCase());
      const idxOf = (...names) => headers.findIndex((h) => names.some((n) => h.includes(n)));
      const iNum = idxOf("題號", "number", "no");
      const iStem = idxOf("題目", "stem", "question");
      const iA = idxOf("選項a", "a");
      const iB = idxOf("選項b", "b");
      const iC = idxOf("選項c", "c");
      const iD = idxOf("選項d", "d");
      const iAns = idxOf("答案", "answer", "ans");
      const iExp = idxOf("理由", "解析", "explanation", "reason");

      for (let r = 1; r < rows.length; r++) {
        const cols = rows[r];
        const stem = cols[iStem >= 0 ? iStem : 1] || "";
        if (!stem) continue;
        questions.push({
          number: Number(cols[iNum >= 0 ? iNum : 0]) || r,
          stem,
          options: {
            A: cols[iA >= 0 ? iA : 2] || "",
            B: cols[iB >= 0 ? iB : 3] || "",
            C: cols[iC >= 0 ? iC : 4] || "",
            D: cols[iD >= 0 ? iD : 5] || ""
          },
          answers: (cols[iAns >= 0 ? iAns : 6] || "A").toUpperCase().split(/[,、\/\s]+/).filter(Boolean),
          explanation: iExp >= 0 ? (cols[iExp] || "") : ""
        });
      }
    } else {
      // 3. Smart Plain Text / Markdown parser
      const blocks = trimmed.split(/(?=^(?:第\s*\d+\s*題|\d+[\.、\s]))/m).map((b) => b.trim()).filter(Boolean);
      blocks.forEach((blk, idx) => {
        const cleanBlk = blk.replace(/^(?:第\s*(\d+)\s*題|(\d+)[\.、\s]+)\s*/, "");
        const optMatch = cleanBlk.match(/[\(（]?A[\)）\.、]\s*([\s\S]*?)(?=[\(（]?B[\)）\.、])[\(（]?B[\)）\.、]\s*([\s\S]*?)(?=[\(（]?C[\)）\.、])[\(（]?C[\)）\.、]\s*([\s\S]*?)(?=[\(（]?D[\)）\.、])[\(（]?D[\)）\.、]\s*([\s\S]*)/);
        if (!optMatch) return;
        const stem = cleanBlk.slice(0, optMatch.index).trim();
        let optDAndTail = optMatch[4];
        let answers = ["A"];
        let explanation = "";

        const ansMatch = optDAndTail.match(/(?:答案|解答|正解|Answer)\s*[:：]\s*([A-Da-d,、\/\s]+)/i);
        if (ansMatch) {
          answers = ansMatch[1].trim().toUpperCase().split(/[,、\/\s]+/).filter((c) => ["A", "B", "C", "D"].includes(c));
          const tailAfterAns = optDAndTail.slice(ansMatch.index + ansMatch[0].length);
          optDAndTail = optDAndTail.slice(0, ansMatch.index).trim();
          const expMatch = tailAfterAns.match(/(?:理由|解析|說明|Explanation)\s*[:：]\s*([\s\S]*)/i);
          explanation = (expMatch ? expMatch[1] : tailAfterAns).trim();
        }

        questions.push({
          number: idx + 1,
          stem,
          options: {
            A: optMatch[1].trim(),
            B: optMatch[2].trim(),
            C: optMatch[3].trim(),
            D: optDAndTail.trim()
          },
          answers: answers.length ? answers : ["A"],
          explanation
        });
      });
    }

    if (questions.length === 0) {
      throw new Error("未能解析出任何題目，請檢查格式或參考範本。");
    }

    return {
      id: `custom-${Date.now()}`,
      year: yearInput || "自訂",
      code: "custom",
      subject: titleInput || `自訂考卷 (${new Date().toLocaleDateString()})`,
      shortSubject: titleInput || "自訂考卷",
      questionCount: questions.length,
      pointsPerQuestion: 2.0,
      isCustom: true,
      questions
    };
  }

  const SAMPLE_EXPLAINED_JSON = [
    {
      number: 1,
      stem: "下列關於消滅時效之敘述，何者正確？",
      options: {
        A: "消滅時效得由當事人以法律行為延長之",
        B: "請求權罹於時效後，其權利本身當然消滅",
        C: "請求權罹於時效，債務人仍為履行之給付者，不得以不知時效為理由請求返還",
        D: "以不行為為目的之請求權，消滅時效自請求權成立時起算"
      },
      answers: ["C"],
      legalBasis: [
        {
          article: "民法第 144 條",
          text: "第 1 項：時效完成後，債務人得拒絕給付。\n第 2 項：請求權已經時效消滅，債務人仍為履行之給付者，不得以不知時效為理由，請求返還；其以契約承認該債務或提出擔保者亦同。"
        },
        {
          article: "民法第 147 條",
          text: "時效期間，不得以法律行為加長或減短之，並不得預先拋棄時效之利益。"
        },
        {
          article: "民法第 128 條",
          text: "消滅時效，自請求權可行使時起算。以不行為為目的之請求權，自為行為時起算。"
        }
      ],
      explanation: "【援引法條】\n民法第 144 條：「時效完成後，債務人得拒絕給付。請求權已經時效消滅，債務人仍為履行之給付者，不得以不知時效為理由，請求返還；其以契約承認該債務或提出擔保者亦同。」\n\n【解析理由】\n我國消滅時效採「抗辯權發生主義」，時效完成後債務人僅取得拒絕給付之抗辯權，債權本身並未消滅。依民法第 144 條第 2 項前段明文規定，債務人不知時效完成而為履行之給付者，不得以不知時效為理由請求返還，故選 (C)。",
      optionExplanations: {
        A: "依民法第 147 條：「時效期間，不得以法律行為加長或減短之，並不得預先拋棄時效之利益。」故不得延長。",
        B: "依民法第 144 條第 1 項：「時效完成後，債務人得拒絕給付。」採抗辯權發生主義，權利本身並不消滅。",
        C: "符合民法第 144 條第 2 項：「請求權已經時效消滅，債務人仍為履行之給付者，不得以不知時效為理由，請求返還……。」故為正確選項。",
        D: "依民法第 128 條：「消滅時效，自請求權可行使時起算。以不行為為目的之請求權，自為行為時起算。」而非成立時。"
      }
    },
    {
      number: 2,
      stem: "依憲法法庭判決與司法院解釋意旨，下列何者未侵害憲法保障之基本權？",
      options: {
        A: "法律規定藥師執業處所應以一處為限，毫無例外",
        B: "法院得以判決命加害人強制道歉，以回復他人名譽",
        C: "監獄長官檢查受刑人書信有無夾帶違禁品",
        D: "強制全體國民換發身分證時須全面錄存指紋"
      },
      answers: ["C"],
      explanation: "依司法院釋字第 756 號解釋，監獄長官為維持監所秩序與安全，檢查受刑人書信「有無夾帶違禁品」，並未閱讀書信內容，屬必要之檢查手段，尚未侵害秘密通訊自由。",
      optionExplanations: {
        A: "釋字第 711 號解釋認一律限制藥師僅得於一處執業，欠缺必要例外，違憲侵害工作權。",
        B: "憲法法庭 111 年憲判字第 2 號判決認強制道歉侵害不表意自由及良心自由，違憲。",
        C: "釋字第 756 號解釋明認單純檢查夾帶違禁品合憲。",
        D: "釋字第 603 號解釋認全面強制按捺指紋違反比例原則，侵害資訊隱私權。"
      }
    }
  ];

  function setupDialogs() {
    // Fallback for Safari without closedby="any"
    if (!("closedBy" in HTMLDialogElement.prototype)) {
      for (const dialog of document.querySelectorAll('dialog[closedby="any"]')) {
        let pressedOutside = false;
        const isOutside = (e) => {
          const r = dialog.getBoundingClientRect();
          return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
        };
        dialog.addEventListener("pointerdown", (e) => { pressedOutside = isOutside(e); });
        dialog.addEventListener("pointerup", (e) => { if (pressedOutside && isOutside(e)) dialog.close(); });
      }
    }

    document.querySelectorAll("[data-close-dialog]").forEach((btn) => {
      btn.addEventListener("click", () => $(btn.dataset.closeDialog).close());
    });
  }

  function bindEvents() {
    // Nav view switch
    document.querySelectorAll(".nav-btn").forEach((btn) => {
      btn.addEventListener("click", () => switchView(btn.dataset.view));
    });

    // Filters
    $("filter-year").addEventListener("change", (e) => {
      state.filterYear = e.target.value;
      const first = getFilteredDecks()[0];
      if (first) selectDeck(first.id);
      else renderSidebar(null);
    });

    $("filter-code").addEventListener("change", (e) => {
      state.filterCode = e.target.value;
      const first = getFilteredDecks()[0];
      if (first) selectDeck(first.id);
      else renderSidebar(null);
    });

    $("shuffle-toggle").addEventListener("change", (e) => {
      state.shuffle = e.target.checked;
      if (state.activeDeckId && !state.specialMode) {
        selectDeck(state.activeDeckId);
      }
    });

    $("reset-deck-btn").addEventListener("click", () => {
      const ctx = getActiveContext();
      if (!ctx || ctx.isSpecial) return;
      if (confirm(`確定要清除「${ctx.subjectLabel}」目前的作答紀錄嗎？（全域錯誤統計與筆記會保留）`)) {
        delete state.progress[ctx.deckId];
        saveJSON(STORAGE_KEYS.PROGRESS, state.progress);
        state.activePos = 0;
        renderAll();
      }
    });

    $("prev-q-btn").addEventListener("click", () => {
      if (state.activePos > 0) {
        state.activePos--;
        renderAll();
      }
    });

    $("next-q-btn").addEventListener("click", () => {
      if (state.activePos < state.activeOrder.length - 1) {
        state.activePos++;
        renderAll();
      }
    });

    // Rationale edit & AI explain
    $("edit-rationale-btn").addEventListener("click", () => {
      $("rationale-editor").hidden = false;
      $("rationale-textarea").focus();
    });

    $("cancel-rationale-btn").addEventListener("click", () => {
      $("rationale-editor").hidden = true;
    });

    $("save-rationale-btn").addEventListener("click", async () => {
      const ctx = getActiveContext();
      if (!ctx || !ctx.currentQuestion) return;
      const text = $("rationale-textarea").value.trim();
      const key = qKey(ctx.deckId, ctx.currentQuestion.number);
      if (text) {
        await persistNote(key, {
          ...state.notes[key],
          explanation: text,
          isAI: false,
          updatedAt: Date.now()
        });
      } else {
        delete state.notes[key];
        saveJSON(STORAGE_KEYS.NOTES, state.notes);
      }
      renderRationalePanel(ctx, ctx.currentQuestion, ctx.selectedAnswer);
    });

    $("ai-explain-btn").addEventListener("click", generateAIExplanation);

    // Wrong practice shortcuts
    $("practice-wrong-shortcut").addEventListener("click", () => startWrongPractice("all"));
    $("practice-all-wrong-btn").addEventListener("click", () => startWrongPractice($("wrong-filter-subject").value));
    $("exit-special-mode-btn").addEventListener("click", () => {
      state.specialMode = null;
      selectDeck(state.activeDeckId || getAllDecks()[0]?.id);
    });

    // Stats filters & actions
    $("wrong-filter-subject").addEventListener("change", renderStatsView);
    $("wrong-search").addEventListener("input", renderStatsView);

    $("export-data-btn").addEventListener("click", () => {
      const payload = {
        exportedAt: new Date().toISOString(),
        stats: state.stats,
        notes: state.notes,
        customDecks: state.customDecks
      };
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `司律錯題與筆記備份_${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(a.href);
    });

    $("clear-stats-btn").addEventListener("click", () => {
      if (confirm("確定要清空所有作答統計與錯題本嗎？此動作無法復原。")) {
        state.stats = { attempts: [], wrongBook: {} };
        saveJSON(STORAGE_KEYS.STATS, state.stats);
        renderAll();
      }
    });

    // Upload Dialog
    $("open-upload-btn").addEventListener("click", () => {
      $("upload-preview-box").hidden = true;
      $("confirm-upload-btn").disabled = true;
      state.pendingUploadDeck = null;
      $("upload-dialog").showModal();
    });

    $("browse-file-btn").addEventListener("click", () => $("upload-file-input").click());

    const handleFile = (file) => {
      if (!file) return;
      if (!$("upload-deck-title").value.trim()) {
        $("upload-deck-title").value = file.name.replace(/\.[^.]+$/, "");
      }
      const reader = new FileReader();
      reader.onload = () => {
        $("upload-raw-text").value = String(reader.result || "");
        previewUpload();
      };
      reader.readAsText(file, "utf-8");
    };

    $("upload-file-input").addEventListener("change", (e) => handleFile(e.target.files?.[0]));

    const dropzone = $("upload-dropzone");
    dropzone.addEventListener("dragover", (e) => { e.preventDefault(); dropzone.classList.add("is-dragover"); });
    dropzone.addEventListener("dragleave", () => dropzone.classList.remove("is-dragover"));
    dropzone.addEventListener("drop", (e) => {
      e.preventDefault();
      dropzone.classList.remove("is-dragover");
      handleFile(e.dataTransfer?.files?.[0]);
    });

    const previewUpload = () => {
      const box = $("upload-preview-box");
      try {
        const deck = parseUploadedText(
          $("upload-raw-text").value,
          $("upload-deck-title").value.trim(),
          $("upload-deck-year").value.trim()
        );
        state.pendingUploadDeck = deck;
        const withExp = deck.questions.filter((q) => q.explanation).length;
        box.hidden = false;
        box.innerHTML = `
          <strong style="color:var(--correct)">✓ 解析成功！</strong>
          共解析出 <strong>${deck.questions.length}</strong> 題（其中 <strong>${withExp}</strong> 題附帶選答理由）。<br>
          <span class="muted-text">首題預覽：${escapeHTML(deck.questions[0].stem.slice(0, 65))}…</span>
        `;
        $("confirm-upload-btn").disabled = false;
      } catch (err) {
        state.pendingUploadDeck = null;
        box.hidden = false;
        box.innerHTML = `<strong style="color:var(--wrong)">✕ 解析失敗：</strong>${escapeHTML(err.message)}`;
        $("confirm-upload-btn").disabled = true;
      }
    };

    $("preview-upload-btn").addEventListener("click", previewUpload);

    $("confirm-upload-btn").addEventListener("click", () => {
      if (!state.pendingUploadDeck) return;
      state.customDecks.unshift(state.pendingUploadDeck);
      saveJSON(STORAGE_KEYS.CUSTOM_DECKS, state.customDecks);
      populateYearFilter();
      state.filterYear = "custom";
      $("filter-year").value = "custom";
      state.filterCode = "all";
      $("filter-code").value = "all";
      selectDeck(state.pendingUploadDeck.id);
      $("upload-dialog").close();
      switchView("practice");
    });

    $("load-sample-explained-btn").addEventListener("click", () => {
      $("upload-deck-title").value = "示範題庫（含完整選答理由）";
      $("upload-deck-year").value = "自訂";
      $("upload-raw-text").value = JSON.stringify(SAMPLE_EXPLAINED_JSON, null, 2);
      previewUpload();
    });

    $("download-json-template").addEventListener("click", () => {
      const blob = new Blob([JSON.stringify(SAMPLE_EXPLAINED_JSON, null, 2)], { type: "application/json" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = "exam_template.json";
      a.click();
    });

    $("download-csv-template").addEventListener("click", () => {
      const csv = [
        "題號,題目,選項A,選項B,選項C,選項D,答案,理由",
        '1,"下列關於消滅時效之敘述，何者正確？","得以法律行為延長","權利本身消滅","不知時效而給付不得請求返還","自成立時起算",C,"依民法第144條第2項，不知時效完成而為給付者，不得請求返還。"'
      ].join("\n");
      const blob = new Blob(["\uFEFF" + csv], { type: "text/csv;charset=utf-8" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = "exam_template.csv";
      a.click();
    });

    // Settings Dialog
    $("open-settings-btn").addEventListener("click", () => {
      const curTheme = localStorage.getItem(STORAGE_KEYS.THEME) || "light dark";
      document.querySelectorAll('input[name="color-scheme-pref"]').forEach((r) => {
        r.checked = r.value === curTheme;
      });
      $("gemini-api-key").value = state.settings.apiKey || "";
      $("gemini-model-select").value = state.settings.model || "gemini-2.5-flash";
      $("settings-dialog").showModal();
    });

    $("save-settings-btn").addEventListener("click", () => {
      const themeVal = document.querySelector('input[name="color-scheme-pref"]:checked')?.value || "light dark";
      const meta = document.querySelector('meta[name="color-scheme"]');
      meta.content = themeVal;
      try {
        if (themeVal === "light dark") localStorage.removeItem(STORAGE_KEYS.THEME);
        else localStorage.setItem(STORAGE_KEYS.THEME, themeVal);
      } catch {}

      state.settings.apiKey = $("gemini-api-key").value.trim();
      state.settings.model = $("gemini-model-select").value;
      saveJSON(STORAGE_KEYS.SETTINGS, state.settings);
      $("settings-dialog").close();
    });

    // Keyboard shortcuts
    document.addEventListener("keydown", (e) => {
      if (state.currentView !== "practice") return;
      if (document.querySelector("dialog[open]")) return;
      const tag = document.activeElement?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;

      const keyMap = { "1": "A", "2": "B", "3": "C", "4": "D", a: "A", b: "B", c: "C", d: "D" };
      const chosen = keyMap[e.key.toLowerCase()];
      if (chosen) {
        e.preventDefault();
        handleAnswerSelection(chosen);
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        if (state.activePos > 0) { state.activePos--; renderAll(); }
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        if (state.activePos < state.activeOrder.length - 1) { state.activePos++; renderAll(); }
      }
    });
  }

  // Boot
  populateYearFilter();
  setupDialogs();
  bindEvents();
  const initialDeck = getAllDecks()[0];
  if (initialDeck) selectDeck(initialDeck.id);
  else renderAll();
  syncDiskExplanations();
})();
