// ==UserScript==
// @name         智慧树助手 v3.0（DeepSeek 答题 + 弹题 + 自动下一节）
// @namespace    local.dsh.quizkit
// @version      5.5.0
// @description  三种模式：①随堂弹题用 AI 作答并关窗续播；②视频播完自动点下一节；③测试页逐题用 AI 作答（下一题→保存→提交）。
// @author       you
// @match        *://*.zhihuishu.com/*
// @run-at       document-idle
// @grant        GM_xmlhttpRequest
// @connect      api.deepseek.com
// @connect      127.0.0.1
// @connect      *
// ==/UserScript==

(function () {
  'use strict';
  if (window.__quizkit_loaded__) return;
  window.__quizkit_loaded__ = true;

  const CFG = {
    tickMs: 1000,
    minGapMs: 1500,
    chooseDelay: [350, 1100],
    maxTriesPerPopup: 3,
    autoResume: true,
    antiIdleMs: 0,            // 0=关闭防挂机模拟（默认关，稳）
    watchdogMs: 8000,         // 每 8 秒检查一次是否莫名暂停（0=关）
    closeAfterSubmit: true,
    resumeWindowMs: 12000,
    resumeGapMs: 1200,
    fillText: '略',
    showBadge: true,
    debug: true,
    // —— 自动下一节 ——
    autoNextLesson: false,    // 关：平台过滤合成点击，代点会跳回首页。播完只提醒，由你点真按钮
    highlightNextOnEnd: true, // 播完：叮一声 + 在「下一节」上画红圈
    // 本机"可信点击"：油猴点不了（平台过滤 isTrusted=false），改由本机 Python 用系统 API 点
    localClickEnabled: true,  // 已开启：播完由本机 Python 做可信点击（需一键安装过点击服务）
    localClickUrl: 'http://127.0.0.1:8765/click',
    lessonSwitchCooldownMs: 20000,
    autoExpandChapters: false,  // 关：章节你自己展开，脚本绝不点目录三角（之前闪退的嫌疑之一）
    // —— 测试页 ——
    examEnabled: true,        // 测试页自动逐题作答
    examSaveBeforeSubmit: true, // 提交前必须先点「保存」，否则 0 分
    examAutoSubmit: true,     // 全部做完后自动提交（关掉就只作答不提交）
    examStepMs: 1600,         // 每题间隔
    examMaxQuestions: 40,
    // —— AI 答题（DeepSeek）——
    aiEnabled: true,
    aiBase: 'https://api.deepseek.com/v1',
    aiModel: 'deepseek-flash',   // 你的账号下可用：deepseek-flash / deepseek-v4-pro
    aiKey: '',                   // 留空则用面板里保存的（localStorage），见徽标面板
    aiMaxTokens: 1200,            // 这个模型会先"思考"，太小会返回空
    aiTimeoutMs: 30000,
    aiEnabledForQuiz: false,     // 随堂弹题：不调 API，随机选（答错无所谓，只求过）
    aiEnabledForExam: true       // 单元测试用 AI
  };

  /* ================= 通用 ================= */
  const TAG = '%c[智慧树助手]';
  const STY = 'color:#0a0;font-weight:bold';
  const LOGS = [];
  const log = (...a) => {
    const line = a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ');
    LOGS.push(`[${new Date().toLocaleTimeString()}] ${line}`);
    if (LOGS.length > 60) LOGS.shift();
    if (CFG.debug) console.log(TAG, STY, ...a);
    paint();
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const rand = (a, b) => a + Math.random() * (b - a);
  // 重要：用 textContent，不用 innerText。
  // innerText 每次都会强制重排（reflow），我们对上千个元素调用它 → CPU 打满 → 标签页卡死/闪退。
  const txt = (el) => (el && (el.textContent || '') || '').replace(/\s+/g, ' ').trim();
  // 去掉所有空白后再比对按钮文字（"保 存" / "下一 题" 这种写法到处都有）
  const norm = (el) => txt(el).replace(/\s+/g, '');

  /* ================= AI 答题（DeepSeek） ================= */
  const KEY_LS = '__qk_ai_key';
  const getAiKey = () => { try { return localStorage.getItem(KEY_LS) || CFG.aiKey || ''; } catch (e) { return CFG.aiKey || ''; } };
  const setAiKey = (k) => { try { localStorage.setItem(KEY_LS, k); } catch (e) {} };

  function apiPost(path, payload) {
    return new Promise((resolve, reject) => {
      const url = CFG.aiBase.replace(/\/+$/, '') + path;
      const data = JSON.stringify(payload);
      const headers = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + getAiKey() };
      if (typeof GM_xmlhttpRequest === 'function') {
        GM_xmlhttpRequest({
          method: 'POST', url, headers, data, timeout: CFG.aiTimeoutMs,
          onload: (res) => {
            if (res.status >= 200 && res.status < 300) {
              try { resolve(JSON.parse(res.responseText)); } catch (e) { reject(new Error('返回不是 JSON')); }
            } else reject(new Error('HTTP ' + res.status + ' ' + String(res.responseText).slice(0, 160)));
          },
          onerror: () => reject(new Error('网络错误')),
          ontimeout: () => reject(new Error('超时'))
        });
      } else {
        fetch(url, { method: 'POST', headers, body: data }).then((r) => r.json()).then(resolve).catch(reject);
      }
    });
  }

  // 问 AI：返回选项下标数组（0=A），失败返回 null
  async function askAI(stem, optionTexts, kind) {
    if (!CFG.aiEnabled || !getAiKey()) return null;
    if (!stem || !optionTexts || optionTexts.length < 2) return null;
    const letters = optionTexts.map((t, i) => String.fromCharCode(65 + i) + '. ' + t).join('\n');
    const body = (maxTok) => ({
      model: CFG.aiModel, temperature: 0, max_tokens: maxTok,
      messages: [
        { role: 'system', content: '你是考试答题助手。根据题干和选项选出正确答案。只输出 JSON，不要任何解释，格式：{"answer":["B"]}；多选题输出多个字母，如 {"answer":["A","C","D"]}。' },
        { role: 'user', content: `【${kind || '选择题'}】${stem}\n${letters}` }
      ]
    });

    const once = async (maxTok) => {
      const r = await apiPost('/chat/completions', body(maxTok));
      const msg = (r.choices && r.choices[0] && r.choices[0].message) || {};
      let c = (msg.content || '').trim();
      if (!c) c = (msg.reasoning_content || '').trim();   // 思考用完了正文，退而取思考内容里的 JSON
      return c;
    };

    try {
      const t0 = Date.now();
      let content = await once(CFG.aiMaxTokens);
      if (!content) {
        log('AI 返回空（多半是思考把 token 吃完了），加倍额度重试');
        content = await once(CFG.aiMaxTokens * 2);
      }
      if (!content) { log('AI 两次都返回空'); return null; }

      const m = content.match(/\{[\s\S]*\}/);
      let obj;
      try { obj = JSON.parse(m ? m[0] : content); }
      catch (e) { log('AI 返回无法解析：' + content.slice(0, 60)); return null; }

      const raw = obj.answer || obj.answers || [];
      const arr = (Array.isArray(raw) ? raw : [raw])
        .map((x) => String(x).toUpperCase().replace(/[^A-H]/g, '')).filter(Boolean);
      const idx = [...new Set(arr.map((c) => c.charCodeAt(0) - 65))].filter((i) => i >= 0 && i < optionTexts.length);
      log(`AI(${Date.now() - t0}ms)：` + (idx.length ? idx.map((i) => String.fromCharCode(65 + i)).join(',') : '没解析出字母 ' + content.slice(0, 40)));
      return idx.length ? idx : null;
    } catch (e) {
      log('AI 调用失败：' + e.message);
      return null;
    }
  }

  function visible(el) {
    if (!el || !el.getBoundingClientRect) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 8 || r.height < 8) return false;
    const st = getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden') return false;
    if (parseFloat(st.opacity) < 0.05) return false;
    return r.bottom > 0 && r.right > 0 && r.top < innerHeight * 1.2 && r.left < innerWidth * 1.2;
  }

  function realClick(el) {
    if (!el) return;
    const r = el.getBoundingClientRect();
    const opt = { bubbles: true, cancelable: true, view: window,
      clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 };
    for (const t of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
      const E = t.startsWith('pointer') ? PointerEvent : MouseEvent;
      try { el.dispatchEvent(new E(t, opt)); } catch (e) { el.click(); return; }
    }
  }

  // 轻点击：只发一次 click。用于"小节"这种会触发页面跳转的元素，
  // 五连发鼠标事件可能触发多次路由跳转，表现为页面反复重载/闪退。
  function softClick(el) {
    if (!el) return;
    try { el.click(); return; } catch (e) {}
    el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
  }

  /* ================= 徽标 / 诊断 ================= */
  let badge, badgeText, panel, panelBody;
  const inBadge = (el) => !!(el && el.closest && el.closest('#__qk_badge'));

  function buildBadge() {
    if (!CFG.showBadge) return;
    badge = document.createElement('div');
    badge.id = '__qk_badge';
    Object.assign(badge.style, {
      position: 'fixed', right: '14px', bottom: '14px', zIndex: 2147483647,
      background: '#2563eb', color: '#fff', font: '12px/1.5 system-ui,"Microsoft YaHei"',
      padding: '6px 10px', borderRadius: '8px', cursor: 'pointer',
      boxShadow: '0 2px 10px rgba(0,0,0,.28)', userSelect: 'none'
    });
    badgeText = document.createElement('span');
    badgeText.textContent = '助手 · 启动中';
    badge.appendChild(badgeText);
    badge.onclick = togglePanel;
    document.documentElement.appendChild(badge);
  }
  function setState(t, c) { if (badgeText) { badgeText.textContent = t; badge.style.background = c; } }
  function paint() { if (panelBody && panel && panel.style.display !== 'none') panelBody.textContent = LOGS.join('\n'); }

  function togglePanel() {
    if (!panel) {
      panel = document.createElement('div');
      Object.assign(panel.style, {
        position: 'fixed', right: '14px', bottom: '52px', zIndex: 2147483647,
        width: '470px', maxHeight: '46vh', overflow: 'auto',
        background: '#111827', color: '#d1d5db', font: '11px/1.5 ui-monospace,Consolas',
        padding: '10px', borderRadius: '10px', boxShadow: '0 6px 24px rgba(0,0,0,.45)'
      });
      const bar = document.createElement('div');
      bar.style.cssText = 'display:flex;gap:8px;margin-bottom:8px';
      const b1 = document.createElement('button'); b1.textContent = '下载诊断'; b1.onclick = downloadDiag;
      const b0 = document.createElement('button'); b0.textContent = '▶ 切下一节'; b0.onclick = () => { lastLessonSwitch = 0; lastTargetAt = 0; gotoNextLesson(true); }
      const b2 = document.createElement('button'); b2.textContent = '立即扫描';
      b2.onclick = () => log('模式：', MODE, '｜弹题：', findQuiz() ? '有' : '无', '｜下一节：', findNextLesson() ? txt(findNextLesson()).slice(0, 20) : '无');
      const bp = document.createElement('button'); bp.textContent = '⏸ 暂停5分钟';
      bp.onclick = () => {
        navPauseUntil = Date.now() + 5 * 60 * 1000;
        log('脚本已暂停 5 分钟（期间不扫描、不点击），方便你手动对照测试');
        setState('助手 · 已暂停', '#6b7280');
      };
      bar.append(b0, b1, b2, bp);

      // API Key 输入行
      const keyRow = document.createElement('div');
      keyRow.style.cssText = 'display:flex;gap:6px;margin-bottom:8px';
      const ki = document.createElement('input');
      ki.placeholder = 'DeepSeek API Key (sk-...)';
      ki.value = getAiKey();
      ki.style.cssText = 'flex:1;padding:3px 6px;background:#1f2937;border:1px solid #374151;color:#e5e7eb;border-radius:5px;font-size:11px';
      const kb = document.createElement('button');
      kb.textContent = '保存 Key';
      kb.onclick = () => { setAiKey(ki.value.trim()); log('已保存 API Key（' + ki.value.trim().slice(0, 7) + '…）'); };
      keyRow.append(ki, kb);

      panelBody = document.createElement('pre');
      panelBody.style.cssText = 'margin:0;white-space:pre-wrap;word-break:break-all';
      panel.append(bar, keyRow, panelBody);
      document.documentElement.appendChild(panel);
    }
    panel.style.display = panel.style.display === 'none' ? 'block' : 'none';
    paint();
  }

  function downloadDiag() {
    const data = { url: location.href, mode: MODE, time: new Date().toString(),
      logs: LOGS.slice(-40), exam: collectExamState(), lessons: (findLessonItems() || []).map(txt).slice(0, 40) };
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'text/plain;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `智慧树诊断_${Date.now()}.txt`;
    a.click();
    log('诊断已下载');
  }

  /* ================= 模式判定 ================= */
  const MODE = (function () {
    const u = location.href;
    if (/onlineexam/i.test(u) || /stuExamWeb/i.test(u) || /\/exam\//i.test(u)) return 'exam';
    if (/\/study\/|mooc\.zhihuishu/i.test(u)) return 'study';
    return 'other';
  })();

  /* ================= A. 随堂弹题（AI随堂练习） ================= */
  const SUBMIT_RE = /^(提\s*交\s*作\s*答|提\s*交\s*答\s*案|确\s*定|确\s*认|保\s*存|下一题|下一步|完成|我知道了|知道了)$/;
  const NEVER_CLICK_RE = /提交作业|提交试卷|交卷|开始考试/;   // 这些绝不点

  const inNever = (el) => NEVER_CLICK_RE.test(txt(el));
  const isSubmitLike = (el) => { const t = txt(el); return t.length > 0 && t.length <= 10 && SUBMIT_RE.test(t); };

  function roots() {
    const out = [document];
    for (const f of document.querySelectorAll('iframe')) {
      try { if (f.contentDocument && f.contentDocument.body) out.push(f.contentDocument); } catch (e) {}
    }
    return out;
  }

  function findSubmit(scope) {
    // 先用窄选择器缩小范围，避免对整页 div/span 逐个做 layout 读取
    const sel = 'button,[class*="btn"],[class*="button"],input[type=button],input[type=submit],a';
    const out = [];
    for (const root of scope === document ? roots() : [scope]) {
      for (const el of root.querySelectorAll(sel)) {
        if (inBadge(el) || inNever(el)) continue;
        const t = txt(el);
        if (!t || t.length > 10) continue;          // 先做便宜的文本判断
        if (!SUBMIT_RE.test(t)) continue;
        if (el.querySelector('textarea')) continue;
        if (!visible(el)) continue;                 // 最后才做 layout 读取
        out.push(el);
      }
    }
    return out.filter((el) => !out.some((o) => o !== el && el.contains(o)))[0] || null;
  }

  // 收集叶子文字节点（有文字、且子元素里没有文字）
  function collectLeaves(box) {
    const out = [];
    const walk = (el, depth) => {
      if (depth > 12) return;
      for (const c of el.children) {
        if (!visible(c) || inBadge(c)) continue;
        if (c.querySelector && c.querySelector('video,iframe')) continue;
        let childHasText = false;
        for (const g of c.children) { if (visible(g) && txt(g).length > 0) { childHasText = true; break; } }
        if (childHasText) walk(c, depth + 1);
        else { const t = txt(c); if (t) out.push(c); }
      }
    };
    walk(box, 0);
    return out;
  }

  // 选项识别：按 y 坐标聚类成"行"，再取行高度相同的那一组（真选项行高度/间距一致）
  // yMin / yMax 可限定只在某个纵向区间里找（测试页用：题干下面、按钮上面）
  function optionsIn(root, yMin, yMax) {
    if (!root) return [];
    const lo = typeof yMin === 'number' ? yMin : -Infinity;
    const hi = typeof yMax === 'number' ? yMax : Infinity;
    const leaves = collectLeaves(root);
    if (!leaves.length) return [];

    const items = leaves
      .map((el) => ({ el, r: el.getBoundingClientRect(), t: txt(el) }))
      .filter((i) => i.t.length <= 80 && i.r.height >= 10)
      .filter((i) => { const cy = i.r.top + i.r.height / 2; return cy > lo && cy < hi; });
    items.sort((a, b) => (a.r.top + a.r.height / 2) - (b.r.top + b.r.height / 2));

    // 同一水平线上的文字聚成一簇（字母 A 和 选项文字 会被聚到一起）
    const clusters = [];
    for (const it of items) {
      const cy = it.r.top + it.r.height / 2;
      const last = clusters[clusters.length - 1];
      if (last && Math.abs(last.cy - cy) <= 12) { last.items.push(it); last.cy = (last.cy + cy) / 2; }
      else clusters.push({ cy, items: [it] });
    }

    // 每簇 → 它们的公共父容器（就是"这一行"）
    const rows = [];
    for (const c of clusters) {
      let el = c.items[0].el;
      for (const it of c.items.slice(1)) {
        while (el && !el.contains(it.el)) el = el.parentElement;
        if (!el) break;
      }
      if (!el || el === root) el = c.items[0].el.parentElement || c.items[0].el;
      const r = el.getBoundingClientRect();
      const t = txt(el);
      if (!t || t.length > 80 || r.height > 140 || r.height < 12) continue;
      rows.push({ el, t, top: r.top, h: r.height });
    }
    if (rows.length < 2) return [];

    // 真选项行的高度几乎一样，按高度分桶取最大一组
    const buckets = new Map();
    for (const rw of rows) {
      const k = Math.round(rw.h / 8) * 8;
      if (!buckets.has(k)) buckets.set(k, []);
      buckets.get(k).push(rw);
    }
    let best = [];
    for (const list of buckets.values()) if (list.length > best.length) best = list;
    if (best.length < 2 || best.length > 10) return [];

    best.sort((a, b) => a.top - b.top);
    return best.map((x) => x.el);
  }

  function inputsIn(root) {
    return [...root.querySelectorAll('textarea, input[type=text], input:not([type]), [contenteditable="true"]')]
      .filter((el) => visible(el) && !el.readOnly && !el.disabled && !inBadge(el));
  }

  function typeInto(el, text) {
    el.focus();
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype
      : el instanceof HTMLInputElement ? HTMLInputElement.prototype : null;
    const desc = proto && Object.getOwnPropertyDescriptor(proto, 'value');
    if (desc && desc.set) desc.set.call(el, text); else el.value = text;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function findQuiz() {
    const sub = findSubmit(document);
    if (sub && !inNever(sub)) {
      let node = sub;
      for (let i = 0; i < 8 && node && node.parentElement; i++) {
        node = node.parentElement;
        if (node === document.body || node === document.documentElement) break;
        if (!visible(node) || txt(node).length > 800) break;
        const opts = optionsIn(node);
        if (opts.length >= 2) return { box: node, opts, inputs: [], question: txt(node).slice(0, 90), anchor: true };
      }
    }
    for (const root of roots()) {
      for (const box of root.querySelectorAll('[class*="dialog"],[class*="modal"],[class*="popup"],[class*="overlay"]')) {
        if (!visible(box)) continue;
        const t = txt(box);
        if (t.length < 6 || t.length > 800) continue;
        if (!/[？?题]|作答|提交|练习|判断|选择/.test(t)) continue;   // 排除"好的"这类提示框
        const br = box.getBoundingClientRect();
        if (br.height > innerHeight * 0.92) continue;
        const opts = optionsIn(box);
        if (opts.length >= 2) return { box, opts, inputs: [], question: t.slice(0, 90) };
        const inputs = inputsIn(box);
        if (inputs.length >= 1) return { box, opts: [], inputs, question: t.slice(0, 90) };
      }
    }
    return null;
  }

  // 全局找"×"关闭键，取离弹窗右上角最近的那个
  function findCloseBtn(box) {
    const br = box ? box.getBoundingClientRect() : { top: 0, right: innerWidth };
    const cands = [...document.querySelectorAll('svg,i,span,div,button,a,img,b')].filter((el) => {
      if (!visible(el) || inBadge(el)) return false;
      const r = el.getBoundingClientRect();
      if (r.width > 56 || r.height > 56 || r.width < 6) return false;
      const c = (el.className || '').toString();
      const t = txt(el);
      const aria = (el.getAttribute && (el.getAttribute('aria-label') || el.getAttribute('title'))) || '';
      return /^[×✕xX]$/.test(t) || /close/i.test(c) || /关闭|close/i.test(aria);
    });
    if (!cands.length) return null;
    cands.sort((a, b) => {
      const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
      const da = Math.abs(ra.top - br.top) + Math.abs(br.right - ra.right);
      const db = Math.abs(rb.top - br.top) + Math.abs(br.right - rb.right);
      return da - db;
    });
    return cands[0];
  }

  function clickTopRightCorner(box) {
    const r = box.getBoundingClientRect();
    const el = document.elementFromPoint(Math.min(innerWidth - 4, r.right - 22), Math.max(4, r.top + 22));
    if (el && !inBadge(el)) { realClick(el); return true; }
    return false;
  }

  async function closePopup(box) {
    const c = findCloseBtn(box);
    if (c) { log('点关闭 ×', (c.className || c.tagName || '').toString().slice(0, 40)); realClick(c); await sleep(450); if (!findQuiz()) return true; }
    if (clickTopRightCorner(box)) { log('点右上角坐标'); await sleep(450); if (!findQuiz()) return true; }
    ['keydown', 'keyup'].forEach((t) => document.dispatchEvent(
      new KeyboardEvent(t, { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true })));
    await sleep(350);
    const done = !findQuiz();
    if (!done) log('Esc 无效');
    return done;
  }

  // 选中校验：看这行/它内部有没有变成"已选中"
  function looksSelected(el) {
    const c = (el.className || '').toString();
    if (/active|selected|checked|cur|choose/i.test(c)) return true;
    const inner = el.querySelector && el.querySelector('input:checked, [class*="active"], [class*="selected"], [class*="checked"]');
    if (inner && visible(inner)) return true;
    const par = el.parentElement;
    return !!(par && /active|selected|checked/i.test((par.className || '').toString()));
  }

  /* ================= B. 播放续播 ================= */
  // 取"最大且可见"的那个 video，避免抓到隐藏的预览/小窗而误判暂停
  const videoEl = () => {
    const vs = [...document.querySelectorAll('video')];
    if (!vs.length) return null;
    let best = null, bestScore = -1;
    for (const v of vs) {
      const r = v.getBoundingClientRect();
      const area = Math.max(0, r.width) * Math.max(0, r.height);
      const score = (r.width > 60 && r.height > 60) ? area : area * 0.01;
      if (score > bestScore) { bestScore = score; best = v; }
    }
    return best;
  };
  const isPlaying = () => { const v = videoEl(); return !!v && !v.paused && !v.ended; };

  function findPlayToggle() {
    const sel = '[class*="play" i],[class*="pause" i],[aria-label*="播放"],[aria-label*="暂停"],[title*="播放"],[title*="暂停"]';
    const cands = [...document.querySelectorAll(sel)].filter((el) => {
      if (!visible(el) || inBadge(el)) return false;
      const r = el.getBoundingClientRect();
      if (r.width > 120 || r.height > 120 || r.width < 10) return false;
      if (/播放列表|播放下一|下一节|剧集/.test(txt(el))) return false;
      return true;
    });
    return cands[0] || null;
  }

  async function ensurePlaying(reason) {
    if (!CFG.autoResume) return;
    const v = videoEl();
    // 铁律：只有在"确实暂停"时才动手，正在播绝不碰
    if (v && !v.paused) return;
    if (v && v.ended) return;

    // 1) 原生 play()，最安全
    if (v) {
      try { await v.play(); if (!v.paused) { log('续播：play() 成功'); return; } } catch (e) {}
    }

    // 2) 点播放图标（点完立刻回读状态）
    const btn = findPlayToggle();
    if (btn) {
      log('续播：点播放键', reason || '');
      realClick(btn);
      await sleep(600);
      if (!v || !v.paused) return;
    }

    // 3) 点视频画面（点完立刻回读状态，若反而变成暂停就再点回来）
    if (v && v.paused) {
      realClick(v);
      await sleep(500);
      if (!v.paused) return;
    }

    // 4) 空格（只在确认仍暂停时发，且只发一次）
    if (v && v.paused) {
      log('续播：发空格');
      ['keydown', 'keyup'].forEach((t) => document.body.dispatchEvent(
        new KeyboardEvent(t, { key: ' ', code: 'Space', keyCode: 32, which: 32, bubbles: true })));
      await sleep(600);
    }
  }

  /* ---------- 本机"可信点击"：交给 Python 用系统 API 点 ---------- */
  // 用显式坐标点（不依赖元素此刻还能不能量到）
  function localClickAt(x, y, dry) {
    // 保护 1：页面不可见（最小化/切后台）时绝不发系统点击，否则会点到别的窗口
    if (document.hidden) {
      log('❌ 浏览器已最小化或在后台，跳过系统点击（避免点错窗口）');
      return Promise.resolve({ ok: false, error: 'page hidden' });
    }
    if (!(x > 0 && y > 0) || x > innerWidth || y > innerHeight) {
      log(`❌ 坐标非法 (${Math.round(x)},${Math.round(y)})，放弃点击（避免点到屏幕外）`);
      return Promise.resolve({ ok: false, error: 'bad coords' });
    }
    const payload = JSON.stringify({
      x, y,
      chromeH: window.outerHeight - window.innerHeight,
      borderX: Math.max(0, (window.outerWidth - window.innerWidth) / 2),
      dry: dry !== undefined ? dry : false
    });
    log(`请求本机点击：网页内(${Math.round(x)},${Math.round(y)})`);
    return new Promise((resolve) => {
      if (typeof GM_xmlhttpRequest !== 'function') { resolve({ ok: false, error: 'no GM_xmlhttpRequest' }); return; }
      GM_xmlhttpRequest({
        method: 'POST', url: CFG.localClickUrl,
        headers: { 'Content-Type': 'application/json' },
        data: payload, timeout: 5000,
        onload: (res) => {
          let obj = {};
          try { obj = JSON.parse(res.responseText); } catch (e) {}
          if (obj.ok) log('✅ 本机点击成功：' + JSON.stringify(obj.screen) + (obj.dry ? '（dry-run）' : ''));
          else log('❌ 本机点击失败：' + (obj.error || res.status));
          resolve(obj);
        },
        onerror: () => { log('❌ 连不上本机服务（启动点击服务.bat 没开？）'); resolve({ ok: false }); },
        ontimeout: () => { log('❌ 本机点击超时'); resolve({ ok: false }); }
      });
    });
  }

  // 兼容旧调用：量元素中心，量不到就报错不点
  function localClick(el, dry) {
    if (!el) return Promise.resolve({ ok: false, error: 'no element' });
    const r = el.getBoundingClientRect();
    if (r.width < 4 || r.height < 4) {
      log('❌ 目标元素此刻没有尺寸（多半被隐藏了），不点击');
      return Promise.resolve({ ok: false, error: 'zero size' });
    }
    return localClickAt(r.left + r.width / 2, r.top + r.height / 2, dry);
  }

  // 让"真鼠标"移到某个点（不点击）。用来让播放器控件因为真悬停而显示。
  function localMove(x, y) {
    if (!(x > 0 && y > 0)) return Promise.resolve({ ok: false });
    const payload = JSON.stringify({
      x, y,
      chromeH: window.outerHeight - window.innerHeight,
      borderX: Math.max(0, (window.outerWidth - window.innerWidth) / 2)
    });
    return new Promise((resolve) => {
      if (typeof GM_xmlhttpRequest !== 'function') { resolve({ ok: false }); return; }
      GM_xmlhttpRequest({
        method: 'POST', url: CFG.localClickUrl.replace(/\/click$/, '/move'),
        headers: { 'Content-Type': 'application/json' },
        data: payload, timeout: 4000,
        onload: (res) => { let o = {}; try { o = JSON.parse(res.responseText); } catch (e) {} resolve(o); },
        onerror: () => resolve({ ok: false }),
        ontimeout: () => resolve({ ok: false })
      });
    });
  }

  // 播完后的流程：叫出控件 → 量坐标 → 点击
  async function handleAfterEnd(videoAtEnd) {
    const url0 = location.href;
    await sleep(600);
    if (location.href !== url0) { log('平台已自动切换'); return; }
    const v = videoEl();
    if (v && !v.paused && !v.ended) { log('已重新播放'); clearRing(); return; }

    // 1) 先把真鼠标移到视频中间，让控件显示出来
    const vr = videoAtEnd ? videoAtEnd.getBoundingClientRect() : null;
    if (vr && vr.width > 10) {
      if (CFG.localClickEnabled) {
        await localMove(vr.left + vr.width / 2, vr.top + vr.height / 2);
        log('真鼠标已移到视频上，等控件弹出…');
      } else {
        hoverVideo();
      }
      await sleep(600);
    }

    // 2) 找「下一节」按钮
    let pn = findPlayerNext();
    if (!pn) { hoverVideo(); await sleep(400); pn = findPlayerNext(); }

    if (pn) {
      const r = pn.getBoundingClientRect();
      if (r.width > 4 && r.height > 4) {
        const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
        showRing(pn);
        log(`已锁定「下一节」位置：网页内(${Math.round(cx)},${Math.round(cy)})`);
        setState('助手 · 正在切下一节', '#f43f5e');
        if (CFG.localClickEnabled) {
          const res = await localClickAt(cx, cy);
          if (res && res.ok) clearRing();
          return;
        }
        return;   // 未启用本机点击 → 圈在那里，你手动点
      }
    }

    log('没抓到「下一节」按钮位置，改用目录点击');
    setState('助手 · 本节完，请手动切', '#f43f5e');
    if (CFG.autoNextLesson) gotoNextLesson(true);
  }

  // 合成鼠标移动（叫不出 CSS :hover，但能触发 JS 的 mouseenter 处理）
  function hoverVideo() {
    const v = videoEl();
    if (!v) return;
    const r = v.getBoundingClientRect();
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    ['pointerover', 'mouseover', 'pointermove', 'mousemove'].forEach((t) => {
      try {
        const E = t.startsWith('pointer') ? PointerEvent : MouseEvent;
        v.dispatchEvent(new E(t, { bubbles: true, clientX: x, clientY: y }));
      } catch (e) {}
    });
  }

  /* ---------- 播完提醒：叮一声 + 在「下一节」上画个红圈 ---------- */
  let ringEl = null;
  function beep() {
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      const ac = new AC();
      const o = ac.createOscillator(), g = ac.createGain();
      o.connect(g); g.connect(ac.destination);
      o.type = 'sine'; o.frequency.value = 880;
      const t = ac.currentTime;
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(0.3, t + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.7);
      o.start(t); o.stop(t + 0.75);
      setTimeout(() => { try { ac.close(); } catch (e) {} }, 1500);
    } catch (e) { log('提示音失败：' + e.message); }
  }

  function clearRing() {
    if (ringEl && ringEl.parentNode) ringEl.parentNode.removeChild(ringEl);
    ringEl = null;
  }

  function showRing(target) {
    if (!target || !CFG.highlightNextOnEnd) return;
    clearRing();
    const r = target.getBoundingClientRect();
    if (!r.width) return;
    ringEl = document.createElement('div');
    Object.assign(ringEl.style, {
      position: 'fixed',
      left: (r.left - 9) + 'px', top: (r.top - 9) + 'px',
      width: (r.width + 18) + 'px', height: (r.height + 18) + 'px',
      border: '3px solid #f43f5e', borderRadius: '50%',
      pointerEvents: 'none',            // 关键：不挡你点击，鼠标会点到下面的真按钮
      zIndex: 2147483646,
      boxShadow: '0 0 0 5px rgba(244,63,94,.30)',
      animation: '__qkPulse 1s ease-in-out infinite'
    });
    if (!document.getElementById('__qk_pulse_style')) {
      const st = document.createElement('style');
      st.id = '__qk_pulse_style';
      st.textContent = '@keyframes __qkPulse{0%,100%{opacity:.35;transform:scale(1)}50%{opacity:1;transform:scale(1.12)}}';
      document.documentElement.appendChild(st);
    }
    document.documentElement.appendChild(ringEl);
    log('已在本节「下一节」按钮上画出提示圈（这个圈不挡点击）');
  }
  /* ---------- 防挂机 + 暂停看门狗 ---------- */
  let watchdogStarted = false;
  function startWatchdog() {
    if (watchdogStarted) return;
    watchdogStarted = true;

    // 平台会"长时间无操作自动暂停"：定时在视频区域模拟鼠标移动（antiIdleMs=0 时关闭）
    if (CFG.antiIdleMs > 0) {
      const tickIdle = () => {
        const v = videoEl();
        if (v && !v.paused && !v.ended) {
          const r = v.getBoundingClientRect();
          const x = r.left + 30 + Math.random() * Math.max(10, r.width - 60);
          const y = r.top + 30 + Math.random() * Math.max(10, r.height - 60);
          ['pointermove', 'mousemove'].forEach((t) => {
            try { document.dispatchEvent(new MouseEvent(t, { bubbles: true, clientX: x, clientY: y })); } catch (e) {}
          });
        }
        setTimeout(tickIdle, CFG.antiIdleMs + Math.random() * 15000);
      };
      setTimeout(tickIdle, CFG.antiIdleMs);
    }

    // 暂停看门狗：只读 video.paused，不去全页扫 DOM
    if (CFG.watchdogMs > 0) {
      setInterval(() => {
        if (MODE !== 'study') return;
        if (findQuiz()) return;                       // 弹题时不干预
        const v = videoEl();
        if (!v || v.ended || !v.paused) return;
        if (Date.now() - lastEndedAt < 30000) return;   // 刚播完，别去 play() 造成循环
        log(`看门狗：检测到暂停 @${Math.round(v.currentTime)}s，尝试续播`);
        ensurePlaying('看门狗');
      }, CFG.watchdogMs);
    }

    log('看门狗已启动（防挂机=' + (CFG.antiIdleMs > 0 ? '开' : '关') + '）');
  }

  /* ================= C. 自动下一节 ================= */
  // 真正的"节"是三级编号：5.1.1 / 4.3.3 / 7.3.2（5.1 只是分组标题，不点）
  const LESSON_RE = /^\d+\.\d+\.\d+\s*\S/;
  const CHAPTER_RE = /^第[一二三四五六七八九十百零]+章/;
  const leafOf = (el, re) => ![...el.children].some((c) => visible(c) && re.test(txt(c)));

  function findLessonItems() {
    return [...document.querySelectorAll('li,div,span,a,p')].filter((el) => {
      if (!visible(el) || inBadge(el)) return false;
      const t = txt(el);
      if (!LESSON_RE.test(t) || t.length > 40) return false;
      return leafOf(el, LESSON_RE);
    });
  }

  function findChapterHeads() {
    return [...document.querySelectorAll('li,div,span,a,p,h1,h2,h3')].filter((el) => {
      if (!visible(el) || inBadge(el)) return false;
      const t = txt(el);
      if (!CHAPTER_RE.test(t) || t.length > 30) return false;
      return leafOf(el, CHAPTER_RE);
    });
  }

  // 章节右侧那个展开三角
  function findArrow(head) {
    let node = head;
    for (let d = 0; d < 4 && node && node !== document.body; d++, node = node.parentElement) {
      const cands = [...node.querySelectorAll('i,svg,span,em,img,div')].filter((el) => {
        if (!visible(el) || inBadge(el)) return false;
        const r = el.getBoundingClientRect();
        if (r.width > 36 || r.height > 36 || r.width < 5) return false;
        const c = (el.className || '').toString();
        return /arrow|expand|caret|triangle|icon|fold|open|switch|chevron|down|right/i.test(c);
      });
      if (!cands.length) continue;
      const hr = head.getBoundingClientRect();
      cands.sort((a, b) => {
        const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
        const da = Math.abs(ra.left - hr.right) + Math.abs(ra.top - hr.top);
        const db = Math.abs(rb.left - hr.right) + Math.abs(rb.top - hr.top);
        return da - db;
      });
      return cands[0];
    }
    return null;
  }

  // 把没展开的章（第八章/第九章这种）点开
  async function expandCollapsedChapters() {
    const heads = findChapterHeads();
    if (!heads.length) return false;
    const lessons = findLessonItems();
    let acted = false;
    for (let i = 0; i < heads.length; i++) {
      const h = heads[i], next = heads[i + 1];
      const inside = lessons.filter((l) =>
        (h.compareDocumentPosition(l) & Node.DOCUMENT_POSITION_FOLLOWING) &&
        (!next || (l.compareDocumentPosition(next) & Node.DOCUMENT_POSITION_FOLLOWING)));
      if (inside.length) continue;                 // 已展开
      const arrow = findArrow(h);
      if (!arrow) continue;
      log('展开章节：' + txt(h).slice(0, 14));
      realClick(arrow);
      acted = true;
      await sleep(700);
    }
    return acted;
  }

  const isActiveItem = (el) => {
    for (let n = el, i = 0; n && i < 3; i++, n = n.parentElement) {
      if (/active|current|playing|selected|cur/i.test((n.className || '').toString())) return true;
    }
    return false;
  };
  const isDoneItem = (el) => {
    const c = (el.className || '').toString();
    if (/finish|complete|done|success|checked|passed/i.test(c)) return true;
    if (/[✓✔]/.test(txt(el))) return true;
    const icon = el.querySelector('[class*="finish"],[class*="complete"],[class*="done"],[class*="success"],[class*="check"]');
    if (icon && visible(icon)) return true;
    return !!(el.previousElementSibling && /[✓✔]/.test(txt(el.previousElementSibling)));
  };

  function findNextLesson() {
    const items = findLessonItems();
    if (!items.length) return null;
    let idx = items.findIndex(isActiveItem);
    if (idx < 0 && lastTargetText) {
      const i2 = items.findIndex((it) => txt(it) === lastTargetText);
      if (i2 >= 0) idx = i2;
    }
    if (idx >= 0 && idx + 1 < items.length) return items[idx + 1];
    if (idx >= 0) return null;                      // 已经是最后一节
    return items.find((it) => !isDoneItem(it)) || null;
  }

  let lastLessonSwitch = 0, lastTarget = null, lastTargetText = '', lastTargetAt = 0;
  let navPauseUntil = 0;   // 切课后的静默期：这段时间脚本什么都不做，免得干扰页面路由
  let lastEndedAt = 0;     // 最近一次「播放结束」的时间，防止看门狗和切课互相打架
  let switchTrying = false;

  // 播放器自带的"下一节"控件（⏭）——它走播放器自己的逻辑，不碰路由，最安全
  function findPlayerNext() {
    const okBox = (r) => r.width >= 8 && r.width <= 64 && r.height >= 8 && r.height <= 64;

    // 方案 1（主）：先找"播放/暂停"键，取它正右侧、同一水平线的那个图标
    const playSel = '[class*="play"],[class*="pause"],[aria-label*="播放"],[aria-label*="暂停"],[title*="播放"],[title*="暂停"]';
    const plays = [...document.querySelectorAll(playSel)].filter((el) => {
      if (!visible(el) || inBadge(el)) return false;
      return okBox(el.getBoundingClientRect());
    });
    for (const play of plays) {
      const pr = play.getBoundingClientRect();
      const pcy = pr.top + pr.height / 2;
      const cands = [...document.querySelectorAll('i,span,div,svg,button,a,em')].filter((el) => {
        if (!visible(el) || inBadge(el) || el === play || play.contains(el) || el.contains(play)) return false;
        const r = el.getBoundingClientRect();
        if (!okBox(r)) return false;
        const sameRow = Math.abs((r.top + r.height / 2) - pcy) < 14;
        const rightOf = r.left >= pr.right - 4 && r.left <= pr.right + 90;
        return sameRow && rightOf;
      });
      if (!cands.length) continue;
      // 取"最靠左"的那个 = 紧挨着暂停键右边
      cands.sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left);
      return cands[0];
    }

    // 方案 2（兜底）：按类名/aria 找
    const sel = '[class*="next"],[aria-label*="下一"],[title*="下一"],[data-role*="next"]';
    const cands = [...document.querySelectorAll(sel)].filter((el) => {
      if (!visible(el) || inBadge(el)) return false;
      if (!okBox(el.getBoundingClientRect())) return false;
      if (/播放列表|下一章|目录/.test(norm(el))) return false;
      return true;
    });
    if (!cands.length) return null;
    const v = videoEl();
    if (!v) return cands[0];
    const vr = v.getBoundingClientRect();
    cands.sort((a, b) => {
      const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
      return (Math.abs(ra.top - vr.bottom) + Math.abs(ra.left - vr.left)) -
             (Math.abs(rb.top - vr.bottom) + Math.abs(rb.left - vr.left));
    });
    return cands[0];
  }

  // 优先用播放器按钮切；成功返回 true
  async function tryPlayerNext() {
    const pn = findPlayerNext();
    if (!pn) return false;
    const v0 = videoEl();
    const t0 = v0 ? v0.currentTime : 0;
    const url0 = location.href;
    log('尝试播放器「下一节」控件：<' + pn.tagName + ' class="' + (pn.className || '').toString().slice(0, 30) + '">');
    navPauseUntil = Date.now() + 12000;   // 切课前先闭嘴，别在路由切换时捣乱
    softClick(pn);                        // 只发一次 click：五连发会让平台触发两次切课
    await sleep(5000);
    const v1 = videoEl();
    if (location.href !== url0) { log('✅ 播放器按钮切换成功（URL 变了）'); return true; }
    if (v1 && v1 !== v0) { log('✅ 播放器按钮切换成功（视频换了）'); return true; }
    if (v1 && Math.abs(v1.currentTime - t0) > 5) { log('✅ 播放器按钮切换成功（进度变了）'); return true; }
    log('播放器按钮没切动');
    return false;
  }

  async function gotoNextLesson(force) {
    if (switchTrying) return;
    if (!force && !CFG.autoNextLesson) return;
    if (!force && Date.now() - lastLessonSwitch < CFG.lessonSwitchCooldownMs) return;

    switchTrying = true;
    try {
      // 第 0 步：先试播放器自带的"下一节"，这是最安全的方式
      if (await tryPlayerNext()) {
        lastLessonSwitch = Date.now();
        resumeUntil = Date.now() + 15000;
        return;
      }

      // 只有开启时才去点折叠的章（默认关：你自己会展开，脚本不碰目录三角）
      if (CFG.autoExpandChapters) { await expandCollapsedChapters(); }

      const items = findLessonItems();
      if (!items.length) { log('目录里没找到小节（确认章节已展开）'); setState('助手 · 没找到目录', '#dc2626'); return; }

      let idx = items.findIndex(isActiveItem);
      if (idx < 0 && lastTargetText) {
        const i2 = items.findIndex((it) => txt(it) === lastTargetText);
        if (i2 >= 0) idx = i2;
      }

      let target = null;
      if (idx >= 0 && idx + 1 < items.length) target = items[idx + 1];
      else if (idx < 0) target = items.find((it) => !isDoneItem(it));
      if (!target) { log('已经是最后一节'); setState('助手 · 已到最后一节', '#6b7280'); return; }

      const tText = txt(target);
      if (!force && tText === lastTargetText && Date.now() - lastTargetAt < 90000) {
        log('同一节刚点过，跳过（避免重复跳转）');
        return;
      }

      lastLessonSwitch = Date.now();
      lastTarget = target; lastTargetText = tText; lastTargetAt = Date.now();

      // 安全检查：小节必须在左侧目录区（x < 页面 55%）
      const tr = target.getBoundingClientRect();
      const a = target.closest ? target.closest('a') : null;
      const href = (a && a.getAttribute('href')) || target.getAttribute('href') || '';
      log(`目标：<${target.tagName}> class="${(target.className || '').toString().slice(0, 40)}" href="${href.slice(0, 60)}" x=${Math.round(tr.left)}`);
      if (tr.left > innerWidth * 0.55) {
        log('⚠️ 该元素不在左侧目录区，放弃点击（避免跳回首页）');
        setState('助手 · 目标异常，已放弃', '#dc2626');
        return;
      }

      // 方式 A：如果是真链接，直接用 URL 跳转（比模拟点击稳，不会触发多重路由）
      if (href && /^(https?:\/\/|\/)/.test(href) && !/^javascript:/i.test(href)) {
        log('用 URL 跳转：' + href.slice(0, 80));
        setState('助手 · 切下一节(URL)', '#7c3aed');
        location.assign(href);
        return;
      }

      // 方式 B：没链接，就按坐标点一次（点文字稍微靠右一点，避开左侧图标）
      log('切到下一节：' + tText.slice(0, 24));
      setState('助手 · 切下一节', '#7c3aed');
      try { target.scrollIntoView({ block: 'center' }); } catch (e) {}
      const cx = tr.left + Math.min(tr.width - 6, Math.max(24, tr.width * 0.4));
      const cy = tr.top + tr.height / 2;
      const hit = document.elementFromPoint(cx, cy);
      if (hit && !inBadge(hit)) {
        log('坐标点击 (' + Math.round(cx) + ',' + Math.round(cy) + ') → <' + hit.tagName + '>');
        realClick(hit);
      } else {
        log('坐标落空，改点元素本身');
        realClick(target);
      }

      // 验证：6 秒后看视频是不是真的换了
      await sleep(6000);
      const v = videoEl();
      if (v && v.currentTime < 5) { log('✅ 已切到新一节'); resumeUntil = Date.now() + 15000; }
      else if (v) log('⚠️ 切换后视频没变（可能没点中），90 秒内不再重试这一节');
      else log('⚠️ 切换后找不到视频');
    } finally {
      switchTrying = false;
    }
  }

  // 监听视频结束
  let boundVideo = null;
  function bindVideoEnd() {
    const v = videoEl();
    if (!v || v === boundVideo) return;
    boundVideo = v;
    v.addEventListener('ended', () => {
      log('本节播放结束');
      lastEndedAt = Date.now();
      beep();
      handleAfterEnd(v);
    });
    log('已挂上视频结束监听（提醒模式）');
  }

  /* ================= D. 测试页（逐题作答） ================= */
  function findNextBtn() {
    const cs = [...document.querySelectorAll('button,a,span,div')].filter((el) => {
      if (!visible(el) || inBadge(el)) return false;
      return norm(el) === '下一题';
    });
    return cs[0] || null;
  }
  function isDisabled(el) {
    if (!el) return true;
    if (el.disabled) return true;
    if (el.getAttribute('aria-disabled') === 'true') return true;
    const c = (el.className || '').toString();
    if (/disabled|is-disabled|gray/i.test(c)) return true;
    return getComputedStyle(el).pointerEvents === 'none';
  }
  function findExamSubmit() {
    const cs = [...document.querySelectorAll('button,a,span,div')].filter((el) => {
      if (!visible(el) || inBadge(el)) return false;
      const t = norm(el);
      return t.length <= 8 && /^(提交作业|提交试卷|交卷|提交)$/.test(t);
    });
    return cs[0] || null;
  }

  // 「上一题」——用它定位底部按钮条，进而找到真正的「保存」
  function findPrevBtn() {
    const cs = [...document.querySelectorAll('button,a,span,div')].filter((el) => {
      if (!visible(el) || inBadge(el)) return false;
      return norm(el) === '上一题';
    });
    return cs[0] || null;
  }

  // 底部按钮条（"上一题 / 下一题 / 保存" 所在的那一行）
  function footerBar() {
    const prev = findPrevBtn();
    if (!prev) return null;
    let n = prev.parentElement;
    for (let i = 0; i < 3 && n && n !== document.body; i++) {
      if (n.getBoundingClientRect().width > 240) return n;
      n = n.parentElement;
    }
    return prev.parentElement;
  }

  // 保存键＝最后一题时「下一题」变形来的。注意：**不是**右上角的「暂存作业」
  function findExamSave() {
    // 1) 优先在底部按钮条里找
    const bar = footerBar();
    if (bar) {
      const inBar = [...bar.querySelectorAll('button,a,span,div,li')].find((el) => {
        if (!visible(el) || inBadge(el)) return false;
        const t = norm(el);
        return t.length <= 6 && /^(保存|保存答案|保存本题|保\s*存)$/.test(t);
      });
      if (inBar) return inBar;
    }
    // 2) 全页找"保存"，但排除"暂存作业"（那是草稿，不是收尾）
    const cands = [...document.querySelectorAll('button,a,span,div')].filter((el) => {
      if (!visible(el) || inBadge(el)) return false;
      const t = norm(el);
      return t.length <= 6 && /^(保存|保存答案|保存本题)$/.test(t);
    });
    if (!cands.length) return null;
    const prev = findPrevBtn();
    if (prev) {
      const pr = prev.getBoundingClientRect();
      cands.sort((a, b) => {
        const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
        return (Math.abs(ra.top - pr.top) + Math.abs(ra.left - pr.left)) -
               (Math.abs(rb.top - pr.top) + Math.abs(rb.left - pr.left));
      });
    }
    return cands[0];
  }

  // 「开始答题 / 继续答题」——只用来提示，不自动点
  function findStartBtn() {
    const cs = [...document.querySelectorAll('button,a,span,div')].filter((el) => {
      if (!visible(el) || inBadge(el)) return false;
      const t = norm(el);
      return t.length <= 8 && /^(开始答题|开始作答|进入答题|开始考试|继续答题|继续作答|重新答题)$/.test(t);
    });
    return cs[0] || null;
  }
  function confirmDialog() {
    const cs = [...document.querySelectorAll('button,a,span,div')].filter((el) => {
      if (!visible(el) || inBadge(el)) return false;
      return el.closest('[class*="dialog"],[class*="modal"],[class*="popup"]') && /^(确定|确认|是)$/.test(txt(el));
    });
    return cs[0] || null;
  }
  function cancelDialog() {
    const cs = [...document.querySelectorAll('button,a,span,div')].filter((el) => {
      if (!visible(el) || inBadge(el)) return false;
      return el.closest('[class*="dialog"],[class*="modal"],[class*="popup"]') && /^(取消|否|返回)$/.test(txt(el));
    });
    return cs[0] || null;
  }
  // 当前弹框的文字（用来读"还有N道题未作答"）
  function dialogText() {
    const box = [...document.querySelectorAll('[class*="dialog"],[class*="modal"],[class*="popup"]')]
      .filter(visible).sort((a, b) => {
        const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
        return ra.width * ra.height - rb.width * rb.height;
      })[0];
    return box ? txt(box) : '';
  }
  // 找"保存成功/已保存"这类提示
  function toastText() {
    const re = /保存成功|暂存成功|已保存|保存完成|提交成功|交卷成功|答题已保存/;
    const el = [...document.querySelectorAll('div,span,p,li')].find((e) =>
      visible(e) && txt(e).length <= 30 && re.test(txt(e)));
    return el ? txt(el) : '';
  }
  function examQuestionText() {
    const all = [...document.querySelectorAll('div,p,span')].filter((el) => visible(el) && /^\s*\d+\s*[.．、,，]?\s*[\[【（(]?\s*(单选题|多选题|判断题|填空题|简答题|不定项)/.test(txt(el)));
    return all.length ? txt(all[all.length - 1]) : '';
  }
  function examOptions() {
    return [...document.querySelectorAll('input[type=radio],input[type=checkbox]')].filter(visible);
  }

  // 题干元素（"1. 【单选题】…"）——取最短的那个，避免选到包含选项的大容器
  function findStem(card) {
    const scope = card || document.body;
    const list = [...scope.querySelectorAll('div,p,span,li')].filter((el) =>
      visible(el) && /^\s*\d+\s*[.．、,，]?\s*[\[【（(]?\s*(单选题|多选题|判断题|填空题|简答题|不定项)/.test(txt(el)) && txt(el).length < 220);
    if (!list.length) return null;
    list.sort((a, b) => txt(a).length - txt(b).length);
    return list[0];
  }

  // 测试卡片：题干和按钮的"最小公共祖先"（之前往按钮上找 6 层，够不到选项区）
  function examCard() {
    const btn = findNextBtn() || findExamSave() || findExamSubmit();
    const stem = findStem();
    if (!stem) return document.body;
    let n = stem;
    while (n && n.parentElement && n !== document.body) {
      n = n.parentElement;
      if (!btn || n.contains(btn)) return n;
    }
    return document.body;
  }

  // 兜底：按 "A. 拆分 / B. 结构重组" 这种字母开头的行来找选项
  function optionsByLetters() {
    const pick = (re) => {
      const all = [...document.querySelectorAll('div,span,p,li,label')].filter((el) => {
        if (!visible(el) || inBadge(el)) return false;
        const t = txt(el);
        if (t.length > 120) return false;
        if (!re.test(t)) return false;
        return ![...el.children].some((c) => visible(c) && txt(c).length > 0);
      });
      return all;
    };

    // 1) A. / B. / C. / D. 形式
    const all = pick(/^[A-H][.、．)）]\s*\S/);
    if (all.length >= 2) {
      const seq = [];
      let want = 'A'.charCodeAt(0);
      for (const el of all) {
        const ch = txt(el)[0].toUpperCase();
        if (ch.charCodeAt(0) === want) { seq.push(el); want++; }
      }
      if (seq.length >= 2) return seq;
    }

    // 2) 判断题：对 / 错 / 正确 / 错误 / √ / ×
    const yn = pick(/^(对|错|正确|错误|√|×|T|F|True|False)$/i);
    if (yn.length >= 2) return yn.slice(0, 2);

    return [];
  }

  // 暴力选中：整行 + 行内小圆圈/文字都点一遍（补救"点了没反应"）
  function bruteSelect() {
    const rows = examOptionRows();
    if (!rows.length) return false;
    const row = rows[Math.floor(Math.random() * rows.length)];
    const rr = row.getBoundingClientRect();
    const targets = [row, ...row.querySelectorAll('*')].filter((el) => {
      const r = el.getBoundingClientRect();
      return r.width <= 320 && r.height <= 80;
    }).slice(0, 10);
    for (const t of targets) { realClick(t); }
    log('暴力点击补选（' + targets.length + ' 个目标）');
    return true;
  }

  // 最硬的定位：选项前面那个圆圈。不要求有边框（这版 UI 是浅灰实心圆）
  function optionsByCircles() {
    const cands = [...document.querySelectorAll('div,span,i,em,label,b')].filter((el) => {
      if (!visible(el) || inBadge(el)) return false;
      const r = el.getBoundingClientRect();
      if (r.width < 8 || r.width > 34) return false;
      if (Math.abs(r.width - r.height) > 6) return false;
      if (r.left > innerWidth * 0.72) return false;        // 排除右侧"答题卡"的圆形数字
      const st = getComputedStyle(el);
      const radius = parseFloat(st.borderRadius) || 0;
      if (!(radius >= r.width * 0.3 || /50%/.test(st.borderRadius || ''))) return false;
      return txt(el).length <= 4;                          // 圆圈里文字很少（"A"或空）
    });
    if (cands.length < 2) return [];

    // 按 x 聚成列，取"数量最多且垂直间隔合理"的那一列 = 选项列表
    const cols = new Map();
    for (const el of cands) {
      const r = el.getBoundingClientRect();
      const k = Math.round(r.left / 10) * 10;
      if (!cols.has(k)) cols.set(k, []);
      cols.get(k).push(el);
    }
    let best = [];
    for (const list of cols.values()) {
      list.sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);
      if (list.length > best.length) best = list;
    }
    if (best.length < 2) return [];
    return best.slice(0, 8);
  }

  // 选项行：圆圈优先，其次"题干下方～底部按钮条上方"，再其次字母行
  function examOptionRows() {
    const circ = optionsByCircles();
    if (circ.length >= 2) return circ;

    const card = examCard();
    const stem = findStem(card);
    const bar = footerBar();
    const yMin = stem ? stem.getBoundingClientRect().bottom - 4 : -Infinity;
    // 上边界必须用底部按钮条；用"暂存作业"（在右上角）会把整块选项区切掉
    const yMax = bar ? bar.getBoundingClientRect().top - 4
      : (findNextBtn() ? findNextBtn().getBoundingClientRect().top - 4 : Infinity);
    const rows = optionsIn(card, yMin, yMax);
    if (rows.length >= 2) return rows;

    return optionsByLetters();
  }

  // 右上角"完成率 0%"——用来验证答题真的生效了
  function progressPct() {
    const el = [...document.querySelectorAll('div,span,p,em')].find((e) =>
      visible(e) && /完成率/.test(txt(e)) && txt(e).length < 60);
    if (!el) return null;
    const scope = el.parentElement || el;
    const m = txt(scope).match(/(\d+)\s*%/);
    return m ? Number(m[1]) : null;
  }

  // 等完成率变化（页面统计可能有延迟）
  async function waitProgressChange(before, ms) {
    const t0 = Date.now();
    let last = progressPct();
    while (Date.now() - t0 < ms) {
      await sleep(400);
      last = progressPct();
      if (before === null || last === null) return last;
      if (last > before) return last;
    }
    return last;
  }

  function collectExamState() {
    return { next: txt(findNextBtn() || {}), nextDisabled: isDisabled(findNextBtn()),
      save: txt(findExamSave() || {}), submit: txt(findExamSubmit() || {}),
      start: txt(findStartBtn() || {}),
      stem: txt(findStem() || {}).slice(0, 40),
      question: examQuestionText().slice(0, 60), inputs: examOptions().length,
      rows: examOptionRows().length, letters: optionsByLetters().length,
      progress: progressPct(), answered: examStats ? examStats.answered : 0 };
  }

  // 取"这一行"的文字：圆圈本身没文字，就往父级找
  const rowText = (el) => {
    const t = txt(el);
    if (t.length > 1) return t.slice(0, 120);
    let p = el.parentElement;
    for (let i = 0; i < 3 && p; i++, p = p.parentElement) {
      const s = txt(p);
      if (s.length > 1 && s.length < 160) return s.slice(0, 120);
    }
    return t;
  };

  // 当前这道题是不是"已经选过了"（覆盖模式要靠它跳过完成率校验）
  function anySelected() {
    const inputs = examOptions();
    if (inputs.some((i) => i.checked)) return true;
    const rows = examOptionRows();
    if (!rows.length) return false;
    if (rows.some((r) => looksSelected(r))) return true;
    for (const r of rows) {
      const dot = [...r.querySelectorAll('div,span,i,em')].find((el) => {
        const rr = el.getBoundingClientRect();
        return rr.width >= 9 && rr.width <= 30 && Math.abs(rr.width - rr.height) <= 5;
      });
      if (!dot) continue;
      const bg = getComputedStyle(dot).backgroundColor || '';
      if (bg && !/rgba?\(\s*0,\s*0,\s*0,\s*0\s*\)|transparent/.test(bg)) return true;   // 圆圈被填色
    }
    return false;
  }

  async function pickExamAnswer() {
    const q = examQuestionText();
    const multi = /多选题/.test(q);
    const inputs = examOptions();
    const rows = inputs.length ? [] : examOptionRows();
    const stem = q || txt(findStem());

    let texts, targets;
    if (inputs.length) {
      texts = inputs.map((inp) => txt(inp.closest('label') || inp.parentElement || inp).slice(0, 120));
      targets = inputs.map((inp) => inp.closest('label') || inp.parentElement || inp);
    } else if (rows.length) {
      texts = rows.map(rowText);
      targets = rows.map((row) => {
        const rr = row.getBoundingClientRect();
        const isDot = Math.abs(rr.width - rr.height) <= 6 && rr.width <= 34;
        if (isDot) return row;                       // 本身就是圆圈
        const dot = [...row.querySelectorAll('span,div,i,em')].find((el) => {
          const r = el.getBoundingClientRect();
          return r.width >= 8 && r.width <= 30 && Math.abs(r.width - r.height) <= 5 &&
            Math.abs((r.top + r.height / 2) - (rr.top + rr.height / 2)) < 14 && r.left <= rr.left + 60;
        });
        return dot || row;
      });
    } else {
      log('❌ 没有找到任何选项');
      log('诊断：题干=' + (stem ? stem.slice(0, 26) : '无') + '｜圆圈=' + optionsByCircles().length +
          '｜几何行=' + examOptionRows().length + '｜字母行=' + optionsByLetters().length +
          '｜下一题=' + norm(findNextBtn() || {}) + '｜保存=' + norm(findExamSave() || {}) + '｜提交=' + norm(findExamSubmit() || {}));
      setState('助手 · 找不到选项', '#dc2626');
      return null;
    }

    // 先用 AI，失败退回随机
    let picks = null;
    if (CFG.aiEnabledForExam && getAiKey()) {
      setState('助手 · AI 思考中…', '#0ea5e9');
      picks = await askAI(stem, texts, multi ? '多选题' : '单选题');
    }
    if (!picks) {
      const n = multi ? Math.min(texts.length, 2) : 1;
      picks = [];
      let guard = 0;
      while (picks.length < n && guard++ < 50) {
        const k = Math.floor(Math.random() * texts.length);
        if (!picks.includes(k)) picks.push(k);
      }
      log('随机作答（未用 AI）');
    }

    for (const i of picks) {
      const el = targets[i];
      if (!el) continue;
      const bg0 = getComputedStyle(el).backgroundColor;
      const cls0 = (el.className || '').toString();
      realClick(el);                                  // 只点一次
      await sleep(300);

      let ok = (el.className || '').toString() !== cls0 ||
               looksSelected(el) || looksSelected(el.parentElement || el) ||
               getComputedStyle(el).backgroundColor !== bg0 ||
               (inputs[i] && inputs[i].checked);

      if (!ok) {
        // 只在确实没选上时补点一次父级。多选时绝不重复点同一个元素——会把勾选取消掉
        log('这个选项没选上，补点父级一次');
        realClick(el.parentElement || el);
        await sleep(250);
      }
    }
    log('作答：', picks.map((i) => String.fromCharCode(65 + i)).join(','));
    return picks;
  }

  let examStats = { answered: 0, lastQ: "", lastStep: 0, finished: false, saved: false, submitted: false, stuck: 0 };

  async function examTick() {
    if (!CFG.examEnabled || examStats.finished) return;
    if (Date.now() - examStats.lastStep < CFG.examStepMs) return;

    // 1) 若弹出了确认框（提交确认）→ 点确定
    const cd = confirmDialog();
    if (cd && examStats.submitted) { log('确认提交'); realClick(cd); examStats.finished = true; setState('助手 · 已提交', '#059669'); return; }

    if (examStats.answered >= CFG.examMaxQuestions) { log('达到题数上限，停止'); examStats.finished = true; return; }

    // 0) 没有题干时：先看有没有选项（判断题的题干写法可能不带小数点），有就照答；没有才等
    let stemNow = examQuestionText() || txt(findStem());
    if (!stemNow) {
      const probeRows = examOptionRows();
      if (probeRows.length >= 2) {
        stemNow = '(题干未识别)';
        log('题干没认出来，但发现 ' + probeRows.length + ' 个选项，继续作答');
      } else {
        if (Date.now() - (examStats.waitLogAt || 0) > 12000) {
          examStats.waitLogAt = Date.now();
          const start = findStartBtn();
          log('页面没有题目' + (start ? '（等你手动点「' + txt(start) + '」）' : '（也没有「开始答题」，可能已提交/只读）') +
              '｜圆圈=' + optionsByCircles().length + '｜题干=' + (findStem() ? '有' : '无') +
              '｜下一题=' + norm(findNextBtn() || {}) + '｜保存=' + norm(findExamSave() || {}));
          setState('助手 · 等待题目', '#6b7280');
        }
        examStats.lastStep = Date.now();
        return;
      }
    }

    examStats.lastStep = Date.now();

    // 2) 作答当前题。注意：这个平台"选了选项不会立刻涨完成率"，
    //    底部红字写着"答题后请点【下一题】保存答案"——所以校验必须放在点完下一题之后。
    const wasAnswered = anySelected();
    const pctBefore = progressPct();
    await pickExamAnswer();
    await sleep(300);

    // 3) 点「下一题」（同时也是"保存本题"动作）
    const next = findNextBtn();
    if (next && !isDisabled(next)) {
      const qBefore = examQuestionText();
      realClick(next);
      await sleep(900);
      const qAfter = examQuestionText();
      const advanced = !(qBefore && qAfter && qBefore === qAfter);

      if (!advanced) {
        examStats.stuck++;
        log(`⚠️ 点下一题后题目没变（第 ${examStats.stuck} 次）`);
        const cd0 = confirmDialog();
        if (cd0) { log('弹出提示，点确定'); realClick(cd0); }
        if (examStats.stuck < 3) return;
        log('连续 3 次没前进，转去走保存→提交');
        examStats.stuck = 0;
      } else {
        examStats.stuck = 0;
        examStats.answered++;
        setState(`助手 · 测试 第 ${examStats.answered} 题`, '#0891b2');

        // 这里才校验完成率
        const pctAfter = await waitProgressChange(pctBefore, 2500);
        if (wasAnswered) {
          log('覆盖作答完成（已答过的题完成率不会涨，正常）');
        } else if (pctBefore !== null && pctAfter !== null && pctAfter > pctBefore) {
          log(`✅ 完成率 ${pctBefore}% → ${pctAfter}%`);
        } else if (pctBefore !== null) {
          log(`⚠️ 这题可能没保存上（仍是 ${pctAfter}%），已前进，稍后可回补`);
        }
        return;
      }
    }

    // 4) 下一题不可点 → 才是最后一题 → 先保存，再提交
    log('「下一题」不可用，准备收尾');
    if (!CFG.examAutoSubmit) { log('已关闭自动提交，停在这里'); examStats.finished = true; return; }

    // 4.1 必须先「保存」，否则提交上去是 0 分
    if (CFG.examSaveBeforeSubmit) {
      const save = findExamSave();
      if (save) {
        log('先点保存：' + txt(save));
        realClick(save);
        await sleep(1200);
        const t = toastText();
        if (t) log('✅ 保存提示：' + t);
        else log('⚠️ 点过保存，但没看到"保存成功"提示，请人工确认');
        const cd0 = confirmDialog();
        if (cd0) { log('保存确认'); realClick(cd0); await sleep(800); }
        setState(t ? '助手 · 已保存' : '助手 · 保存待确认', t ? '#059669' : '#d97706');
        examStats.saved = true;
      } else {
        log('⚠️ 没找到「保存」按钮，直接提交（可能 0 分）');
        setState('助手 · 未找到保存键', '#dc2626');
      }
    }

    // 4.2 再提交
    const sub = findExamSubmit();
    if (sub) {
      log('点提交：' + txt(sub));
      realClick(sub);
      examStats.submitted = true;
      await sleep(1000);

      // 关键拦截：确认框里如果写着"还有N道题未作答"，就取消，别交白卷
      const dtext = dialogText();
      const m = dtext.match(/还有\s*(\d+)\s*道题?\s*未作答/);
      if (m && Number(m[1]) > 0) {
        log(`⚠️ 还有 ${m[1]} 道题未作答，已点取消，不提交`);
        const cancel = cancelDialog();
        if (cancel) realClick(cancel);
        setState(`助手 · 有${m[1]}题未答，已取消提交`, '#dc2626');
        examStats.finished = true;
        return;
      }

      const cd2 = confirmDialog();
      if (cd2) { log('提交确认'); realClick(cd2); await sleep(800); }
      const t2 = toastText();
      if (t2) log('✅ 提交提示：' + t2);
      examStats.finished = true;
      setState('助手 · 已保存并提交', '#059669');
    } else {
      log('没找到提交按钮');
      examStats.finished = true;
    }
  }

  /* ================= 主循环 ================= */
  let st = { el: null, tries: 0, last: 0 };
  let resumeUntil = 0, lastResumeTry = 0;
  let lastSubmitBox = null, lastSubmitAt = 0;

  async function studyTick() {
    bindVideoEnd();
    startWatchdog();

    // 视频播完了还没被切走 → 兜底再切一次
    const v = videoEl();
    if (v && v.ended && CFG.autoNextLesson) { await gotoNextLesson(); }

    const q = findQuiz();
    if (!q) {
      if (st.tries > 0) { resumeUntil = Date.now() + CFG.resumeWindowMs; st = { el: null, tries: 0, last: 0 }; }
      if (CFG.autoResume && Date.now() < resumeUntil && !isPlaying() && Date.now() - lastResumeTry > CFG.resumeGapMs) {
        lastResumeTry = Date.now();
        await ensurePlaying('弹层消失');
      }
      if (isPlaying()) resumeUntil = 0;
      if (!v || !v.ended) setState('助手 · 待命', '#2563eb');
      return;
    }

    setState(`助手 · 认到题(${q.opts.length}项)`, '#059669');
    if (st.el !== q.box) st = { el: q.box, tries: 0, last: 0 };
    if (Date.now() - st.last < CFG.minGapMs) return;
    if (st.tries >= CFG.maxTriesPerPopup) {
      if (st.tries === CFG.maxTriesPerPopup) { setState('助手 · 3轮没消', '#dc2626'); log('三轮未消失，点徽标可下载诊断'); st.tries++; }
      return;
    }

    st.tries++;
    st.last = Date.now();
    log(`发现弹题：${q.question} | 选项${q.opts.length} | ${q.anchor ? '锚点' : '类名'}`);

    if (q.opts.length >= 2) {
      // 先用 AI 选，失败再随机
      const texts = q.opts.map((el) => txt(el).slice(0, 120));
      let idxs = null;
      if (CFG.aiEnabledForQuiz && getAiKey()) {
        setState('助手 · AI 解题中…', '#0ea5e9');
        idxs = await askAI(q.question, texts, /多选/.test(q.question) ? '多选题' : /判断/.test(q.question) ? '判断题' : '单选题');
      }
      const targets = idxs || [Math.floor(Math.random() * q.opts.length)];
      for (const i of targets) {
        const pick = q.opts[i];
        if (!pick) continue;
        log('选中：' + txt(pick).slice(0, 30));
        try { pick.scrollIntoView({ block: 'center' }); } catch (e) {}
        realClick(pick);
        await sleep(300);
        if (!looksSelected(pick)) {
          const alt = pick.querySelector('input,label') || pick.firstElementChild || pick;
          log('未选中，补点', (alt.tagName || '').toString());
          realClick(alt);
          await sleep(250);
        }
      }
    } else {
      log('填空/简答，填占位内容');
      q.inputs.slice(0, 8).forEach((el) => { try { typeInto(el, CFG.fillText); } catch (e) {} });
    }

    await sleep(rand(CFG.chooseDelay[0], CFG.chooseDelay[1]));

    const btn = findSubmit(q.box) || findSubmit(document);
    if (btn) {
      if (lastSubmitBox === q.box && Date.now() - lastSubmitAt < 2500) {
        log('刚提交过，跳过重复提交');
      } else {
        log('提交：' + txt(btn));
        realClick(btn);
        lastSubmitBox = q.box; lastSubmitAt = Date.now();
        await sleep(900);
      }
    } else { log('没找到提交按钮（可能已提交）'); }

    if (CFG.closeAfterSubmit && findQuiz()) {
      const ok = await closePopup(q.box);
      log(ok ? '✅ 弹窗已关闭' : '⚠️ 仍未关闭');
      if (ok) resumeUntil = Date.now() + CFG.resumeWindowMs;
    }
    await sleep(700);
  }

  window.__quizDebug = () => ({ mode: MODE, quiz: !!findQuiz(), nextLesson: txt(findNextLesson() || {}), exam: collectExamState(), logs: LOGS.slice(-20) });

  buildBadge();
  setState('助手 · 已注入(' + MODE + ')', '#2563eb');
  log('已注入 @', location.host, '｜模式', MODE, '｜v5.5.0');

  // 串行执行：上一轮（含 AI 请求）没结束，绝不开始下一轮。
  let running = false, errCount = 0, lastErrAt = 0;
  async function loop() {
    if (errCount >= 10) return;                    // 连续出错太多 → 自我停止，别拖死页面
    if (Date.now() < navPauseUntil) { setTimeout(loop, 1000); return; }   // 切课静默期：不扫描、不点击
    if (!running) {
      running = true;
      try {
        if (MODE === 'exam') await examTick();
        else await studyTick();
        errCount = 0;
      } catch (e) {
        errCount++;
        if (Date.now() - lastErrAt > 5000) {
          lastErrAt = Date.now();
          log(`⚠️ 出错(${errCount}/10)：` + e.message);
        }
        if (errCount === 10) {
          log('❌ 连续出错，已自动停止，避免拖死页面');
          setState('助手 · 已自动停止', '#dc2626');
        }
      } finally {
        running = false;
      }
    }
    setTimeout(loop, CFG.tickMs);
  }
  loop();
})();
