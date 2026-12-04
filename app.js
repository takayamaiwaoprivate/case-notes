/* 案件ノート — 入力アプリ（第1段階）
 * データはこの端末とDropboxのアプリフォルダにだけ置く。外部サーバーは使わない。
 */
(() => {
  "use strict";
  const CFG = window.CASE_NOTES_CONFIG || {};
  const INBOX = CFG.INBOX || "/00_受信箱";
  const $ = (id) => document.getElementById(id);
  const appKey = () => CFG.DROPBOX_APP_KEY || store.get("appKey", "");

  // ---------- 保存（端末内） ----------
  const store = {
    get(key, fallback) {
      try { const v = localStorage.getItem("cn:" + key); return v == null ? fallback : JSON.parse(v); }
      catch { return fallback; }
    },
    set(key, value) {
      try { localStorage.setItem("cn:" + key, JSON.stringify(value)); return true; }
      catch { return false; }
    },
    del(key) { try { localStorage.removeItem("cn:" + key); } catch {} },
  };

  // ---------- Dropbox（PKCE認証） ----------
  const redirectUri = () => location.origin + location.pathname;
  const b64url = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  // Dropbox-API-Arg ヘッダーは ASCII のみ許されるため、非ASCII文字を \uXXXX にする
  const apiArg = (obj) => JSON.stringify(obj).replace(/[\u007f-￿]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));

  async function startAuth() {
    if (!appKey()) { $("authState").textContent = "先にApp keyを入力してください。"; return; }
    const verifier = b64url(crypto.getRandomValues(new Uint8Array(48)));
    const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
    sessionStorage.setItem("cn:pkce", verifier);
    const q = new URLSearchParams({
      client_id: appKey(), response_type: "code", code_challenge: challenge,
      code_challenge_method: "S256", redirect_uri: redirectUri(), token_access_type: "offline",
    });
    location.href = "https://www.dropbox.com/oauth2/authorize?" + q;
  }

  async function finishAuth() {
    const params = new URLSearchParams(location.search);
    const code = params.get("code");
    if (!code) return;
    const verifier = sessionStorage.getItem("cn:pkce");
    history.replaceState(null, "", redirectUri());
    if (!verifier) return;
    const res = await fetch("https://api.dropboxapi.com/oauth2/token", {
      method: "POST",
      body: new URLSearchParams({ code, grant_type: "authorization_code", code_verifier: verifier,
        client_id: appKey(), redirect_uri: redirectUri() }),
    });
    sessionStorage.removeItem("cn:pkce");
    if (!res.ok) { alertBox("Dropboxへの接続に失敗しました。もう一度お試しください。"); return; }
    const t = await res.json();
    store.set("auth", { refresh: t.refresh_token, access: t.access_token, exp: Date.now() + (t.expires_in - 60) * 1000 });
  }

  async function accessToken() {
    const a = store.get("auth", null);
    if (!a || !a.refresh) throw new Error("not-connected");
    if (a.access && a.exp > Date.now()) return a.access;
    const res = await fetch("https://api.dropboxapi.com/oauth2/token", {
      method: "POST",
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: a.refresh, client_id: appKey() }),
    });
    if (!res.ok) throw new Error("refresh-failed");
    const t = await res.json();
    a.access = t.access_token; a.exp = Date.now() + (t.expires_in - 60) * 1000;
    store.set("auth", a);
    return a.access;
  }

  async function dbxUpload(path, text, overwrite) {
    const res = await fetch("https://content.dropboxapi.com/2/files/upload", {
      method: "POST",
      headers: { Authorization: "Bearer " + (await accessToken()), "Content-Type": "application/octet-stream",
        "Dropbox-API-Arg": apiArg(overwrite ? { path, mode: "overwrite", mute: true } : { path, mode: "add", autorename: true, mute: true }) },
      body: new TextEncoder().encode(text),
    });
    if (!res.ok) throw new Error("upload " + res.status);
  }

  async function dbxList(path) {
    const call = async (ep, body) => {
      const res = await fetch("https://api.dropboxapi.com/2/files/" + ep, {
        method: "POST",
        headers: { Authorization: "Bearer " + (await accessToken()), "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (res.status === 409) return { entries: [], has_more: false };
      if (!res.ok) throw new Error("list " + res.status);
      return res.json();
    };
    let r = await call("list_folder", { path, recursive: true }), out = r.entries;
    while (r.has_more) { r = await call("list_folder/continue", { cursor: r.cursor }); out = out.concat(r.entries); }
    return out;
  }

  // Dropboxは同時にたくさん頼むと断ってくる（ブラウザでは「通信がとぎれた」ように見える）ので、
  // 同時に読むのは数件までにし、断られたら少し待って読み直す
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  let active = 0; const queue = [];
  async function limited(fn) {
    if (active >= 3) await new Promise((r) => queue.push(r));
    active++;
    try { return await fn(); } finally { active--; const next = queue.shift(); if (next) next(); }
  }
  async function dbxDownload(path) {
    return limited(async () => {
      for (let i = 0; ; i++) {
        let res;
        try {
          res = await fetch("https://content.dropboxapi.com/2/files/download", {
            method: "POST",
            headers: { Authorization: "Bearer " + (await accessToken()), "Dropbox-API-Arg": apiArg({ path }) },
          });
        } catch (e) {
          if (i < 4 && navigator.onLine) { await wait(800 * 2 ** i); continue; }
          throw e;
        }
        if (res.status === 409) return null; // ファイルがまだない
        if ((res.status === 429 || res.status >= 500) && i < 4) {
          const ra = Number(res.headers.get("Retry-After")) || 0;
          await wait(Math.max(ra * 1000, 800 * 2 ** i)); continue;
        }
        if (!res.ok) throw new Error("download " + res.status);
        return await res.text();
      }
    });
  }

  // ---------- 今すぐ整理（先生の希望、2026-12-04） ----------
  // ボタンを押すと Dropbox に /臨時整理/依頼.json を置く。GitHub の見張り役（processor/watch.py）が数分おきに拾い、
  // 定時整理と同じ整理を1回動かす。進み具合は /臨時整理/状況.json（見張り役と整理が書く）で表示する。
  const RUN_REQ = "/臨時整理/依頼.json", RUN_STATE = "/臨時整理/状況.json";
  const hm = (iso) => { const d = new Date(iso); return isNaN(d) ? "" : d.toLocaleString("ja-JP", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }); };
  let runTimer = null;
  function runPending() {
    const mine = store.get("runReq", null), st = store.get("runState", null) || {};
    if (!mine) return false;
    if (Date.now() - new Date(mine).getTime() > 3 * 3600e3) return false; // 古い依頼は忘れる
    if (st.done_at && new Date(st.done_at) > new Date(mine)) return false; // 頼んだあとに整理が終わった
    if (st.requested_at !== mine) return true; // まだ受け付けられていない
    return st.state === "整理中" || st.state === "待ち" || st.state === "定時に任せる"
      ? !(st.done_at && new Date(st.done_at) > new Date(st.accepted_at || mine)) : false;
  }
  function renderRun() {
    const el = $("runState"); if (!el) return;
    const mine = store.get("runReq", null), st = store.get("runState", null) || {};
    let msg = "";
    el.classList.remove("warn");
    const doneAfter = mine && st.done_at && new Date(st.done_at) > new Date(mine);
    if (mine && !doneAfter && st.requested_at !== mine && Date.now() - new Date(mine).getTime() < 3 * 3600e3) {
      msg = `${hm(mine)} に頼みました。数分〜15分ほどで受け付けます。`;
    } else if (doneAfter || st.state === "完了" || (st.done_at && st.accepted_at && new Date(st.done_at) > new Date(st.accepted_at))) {
      msg = `最後に整理が終わったのは ${hm(st.done_at)} です。`;
    } else if (st.state === "失敗") {
      msg = st.message || "整理を始められませんでした。"; el.classList.add("warn");
    } else if (st.state) {
      msg = `${st.accepted_at ? hm(st.accepted_at) + " " : ""}${st.message || ""}`;
    } else {
      msg = "定時の整理を待たずに、今すぐ整理してほしいときに押してください。";
    }
    el.textContent = msg;
    $("runNow").disabled = runPending();
    $("runNow").textContent = runPending() ? "整理を頼んであります" : "今すぐ整理を頼む";
    // 頼んである間は、ホームを開いているあいだ2分ごとに進み具合を確かめる（小さいファイル1つだけ読む）
    if (runPending() && !runTimer) runTimer = setInterval(checkRun, 2 * 60e3);
    if (!runPending() && runTimer) { clearInterval(runTimer); runTimer = null; }
  }
  async function loadRunState() {
    const t = await dbxDownload(RUN_STATE);
    if (t != null) { try { store.set("runState", JSON.parse(t)); } catch {} }
  }
  async function checkRun() {
    if (document.hidden || $("view-home").hidden || !navigator.onLine || $("sync").disabled) return;
    const was = runPending();
    try { await loadRunState(); } catch { return; }
    renderRun();
    if (was && !runPending()) sync(); // 整理が終わったら、新しいダッシュボードを読み込む
  }
  async function requestRun() {
    if (!store.get("auth", null)) { openSettings(); return; }
    if (!navigator.onLine) { $("runState").textContent = "オフラインです。通信できるところで押してください。"; return; }
    $("runNow").disabled = true; $("runState").textContent = "頼んでいます…";
    try {
      try { await flushOutbox(); } catch {} // 送っていないメモがあれば先に送る
      const at = isoLocal(new Date());
      await dbxUpload(RUN_REQ, JSON.stringify({ requested_at: at, device: deviceName() }), true);
      store.set("runReq", at);
    } catch (e) {
      $("runState").textContent = "頼めませんでした。少しおいてもう一度押してください。";
      $("runNow").disabled = false; return;
    }
    renderRun();
  }

  // ---------- 状態 ----------
  let cases = store.get("cases", []);          // Claudeが作る cases.json の写し＋端末で作った新規案件
  let current = store.get("currentCase", null);
  let outbox = store.get("outbox", []);         // 送信待ちのメモ
  // 終了して非表示にした案件（削除はしない）。Dropboxの /hidden.json で端末間に共有する
  let sentLog = store.get("sentLog", []);      // この端末から送ったメモの控え
  let remoteSent = store.get("remoteSent", []);  // Dropbox上の送信済みメモ（全端末分の一覧）
  let hidden = store.get("hidden", { ids: [], updated: 0, dirty: false });
  const isHidden = (id) => hidden.ids.includes(id);
  // 特定の案件に紐づかない「Claudeへのお知らせ・お願い」用の入口（案件一覧の先頭に常に出す）
  const GENERAL = { id: "全体", client: "Claudeへのお知らせ・お願い", crime: "（案件なし）", general: true };
  const GENERAL_TYPE = "お知らせ・お願い";
  const findCase = (id) => (id === GENERAL.id ? GENERAL : cases.find((x) => x.id === id));

  // ---------- 宿題の「済」 ----------
  // 押した宿題はこの端末ですぐ画面から消し、受信箱に「宿題の済」を送る（定時整理が案件カードを [x] にする）。
  // 済になった宿題（[x]）は、読み込んだときにも表示しない。
  const taskKey = (s) => String(s).replace(/\*\*/g, "").replace(/^[☐☑]\s*/, "").replace(/\s*済$/, "").replace(/\s+/g, " ").trim();
  let doneTasks = store.get("doneTasks", []).filter((d) => Date.now() - d.at < 60 * 864e5); // 60日で忘れる
  // ダッシュボードの行は「A012 山田 示談書を作る」のように案件名が付くので、同じ案件の行に済の文が含まれていれば済とみなす
  const isDone = (text, caseId) => {
    const k = taskKey(text);
    // 逆向き（ダッシュボードで済にした長い行に、案件カードの宿題の文が含まれる）も同じ宿題とみなす
    return doneTasks.some((d) => d.key === k || (caseId && d.caseId === caseId &&
      ((d.key.length >= 4 && k.includes(d.key)) || (k.length >= 4 && d.key.includes(k)))));
  };
  const reloadDone = () => {
    const keys = new Set(doneTasks.map((d) => d.key));
    doneTasks = doneTasks.concat(store.get("doneTasks", []).filter((d) => d && d.key && !keys.has(d.key) && Date.now() - d.at < 60 * 864e5));
  };
  async function markDone(caseId, text) {
    const key = taskKey(text);
    reloadDone();
    if (!key || isDone(key)) return;
    doneTasks.push({ key, caseId, at: Date.now() });
    store.set("doneTasks", doneTasks);
    queueMemo(caseId || GENERAL.id, "宿題の済", `済: ${key}`);
    renderCases(); renderDashboard(); renderCaseCard(); renderTasks();
    alertBox("済にしました（次回の定時整理で案件カードにも反映します）");
    await flushOutbox();
  }
  // 表示した中の宿題の行に「済」ボタンを付ける。fixedId が無いときは行の中の案件番号から探す
  // ダッシュボードの「宿題」欄は [ ] の付かない箇条書きなので、見出しに「宿題」を含む欄の行にも付ける
  function addDoneButtons(root, fixedId) {
    const items = [];
    let inTodo = false;
    for (const el of root.querySelectorAll("h1,h2,h3,h4,li")) {
      if (el.tagName !== "LI") { inTodo = /宿題|やるべきこと/.test(el.textContent); continue; }
      if (el.classList.contains("task") || (inTodo && !el.classList.contains("ask-row"))) items.push(el);
    }
    for (const li of items) {
      if (li.dataset.done === "1" || isNoneRow(li.textContent)) continue;
      const text = taskKey(li.textContent);
      const id = fixedId || findCaseIdIn(text);
      if (isDone(text, id)) { li.remove(); continue; }
      const b = document.createElement("button");
      b.type = "button"; b.className = "done-btn"; b.textContent = "済";
      b.title = "この宿題を済にして画面から消す";
      b.addEventListener("click", (e) => { e.stopPropagation(); markDone(id, text); });
      li.append(" ", b);
    }
  }

  // 案件カードから宿題（未完了のチェック項目）と確認待ち（【要確認】の行）を取り出す
  function caseTasks(id) {
    const card = store.get("md:case:" + id, "") || "";
    const todo = [], ask = [];
    for (const l of card.split("\n")) {
      const m = l.match(/^\s*[-*]\s+\[ \]\s+(.*)/);
      if (m) { if (!isDone(m[1], id)) todo.push(m[1].trim()); }
      else if (l.includes("【要確認】") && !isAnswered(l, id)) ask.push(l.replace(/^\s*[-*]\s+/, "").replace("【要確認】", "").trim());
    }
    return { todo, ask };
  }

  function renderTasks() {
    const box = $("caseTasks");
    const c = cases.find((x) => x.id === current);
    if (!c) { box.hidden = true; return; }
    const t = caseTasks(c.id);
    box.hidden = false;
    const li = (a) => a.map((x) => `<li>${esc(x)}</li>`).join("");
    const askLi = t.ask.map((x, i) => `<li><button type="button" class="ask-link" data-i="${i}">${esc(x)}</button></li>`).join("");
    box.innerHTML = `<details ${t.todo.length + t.ask.length ? "open" : ""}><summary>この案件の宿題 ${t.todo.length}件・確認待ち ${t.ask.length}件</summary>`
      + (t.ask.length ? `<div class="tk-h warn">確認待ち（押すと回答欄を開きます）</div><ul>${askLi}</ul>` : "")
      + (t.todo.length ? `<div class="tk-h">宿題</div><ul>${t.todo.map((x, i) => `<li>${esc(taskKey(x))} <button type="button" class="done-btn" data-d="${i}" title="この宿題を済にして画面から消す">済</button></li>`).join("")}</ul>` : "")
      + (t.todo.length + t.ask.length ? "" : `<p class="muted small">今のところありません。</p>`) + `</details>`;
    for (const b of box.querySelectorAll(".ask-link")) b.addEventListener("click", () => openAnswer(c.id, t.ask[+b.dataset.i]));
    for (const b of box.querySelectorAll(".done-btn")) b.addEventListener("click", () => markDone(c.id, t.todo[+b.dataset.d]));
  }

  // ---------- 確認待ちに答える（押すと入力画面で回答の準備をする） ----------
  const ANSWER_TYPE = "期限・起案時間の回答";
  // 回答を送った確認待ちは、この端末ですぐ画面から消す（定時整理で確認待ちから外れるまでの間）。7日で忘れる
  const askKey = (s) => taskKey(String(s).replace(/^\s*[-*]\s+/, "").replace(/【要確認】/g, ""));
  // 同じ端末でアプリを2つの窓（タブ）で開いていても食い違わないよう、記録はいつも端末の保存から読み直す（2026-11-27）
  const freshAnswers = (a) => (Array.isArray(a) ? a : []).filter((d) => d && d.key && Date.now() - d.at < 7 * 864e5);
  let answeredAsks = freshAnswers(store.get("answeredAsks", []));
  const reloadAnswered = () => {
    const seen = new Set(answeredAsks.map((d) => d.caseId + "\n" + d.key));
    answeredAsks = freshAnswers(answeredAsks.concat(freshAnswers(store.get("answeredAsks", [])).filter((d) => !seen.has(d.caseId + "\n" + d.key))));
  };
  // 全角・半角、空白、句読点の違いでは別の質問にしない
  const askNorm = (s) => String(s).normalize("NFKC").replace(/[\s。、．，.,]/g, "");
  const isAnswered = (text, caseId) => {
    const k = askNorm(askKey(text));
    if (!k) return false;
    return answeredAsks.some((d) => {
      const dk = askNorm(d.key);
      return dk === k || ((!caseId || !d.caseId || d.caseId === caseId) &&
        ((dk.length >= 6 && k.includes(dk)) || (k.length >= 6 && dk.includes(k))));
    });
  };
  function rememberAnswers(caseId, body) {
    const qs = [...String(body).matchAll(/[（(]質問[）)]\s*(.+)/g)].map((m) => askKey(m[1])).filter(Boolean);
    if (!qs.length) return;
    reloadAnswered();
    for (const key of qs) if (!answeredAsks.some((d) => d.key === key && d.caseId === caseId)) answeredAsks.push({ key, caseId, at: Date.now() });
    store.set("answeredAsks", answeredAsks);
  }
  // この端末から送った回答の控えからも覚え直す（保存がうまくいかなかったときの備え）
  function learnAnswersFromSent() {
    for (const l of sentLog) {
      if (l.type !== ANSWER_TYPE || !l.body || Date.now() - new Date(l.at).getTime() > 7 * 864e5) continue;
      rememberAnswers(l.caseId, l.body);
    }
  }
  // 受信箱にある「確認待ちへの回答」（どの端末から送ったものでも）を読み、答えた質問を覚える
  async function learnAnswersFromInbox() {
    const files = (await dbxList(INBOX)).filter((e) => e[".tag"] === "file" && /\.txt$/.test(e.name));
    const seen = new Set(store.get("inboxAnswerSeen", []));
    for (const e of files) {
      if (seen.has(e.name)) continue;
      const t = await dbxDownload(e.path_display);
      seen.add(e.name);
      if (!t) continue;
      const { head, body } = parseMemo(t);
      if ((head["種類"] || "") === ANSWER_TYPE) rememberAnswers(head["案件"] || null, body);
    }
    store.set("inboxAnswerSeen", [...seen].slice(-300));
  }
  function openAnswer(id, question) {
    if (!findCase(id)) return;
    if (current !== id) selectCase(id);
    showView("input");
    $("memoType").value = ANSWER_TYPE;
    const q = (question || "").replace("【要確認】", "").trim();
    const memo = $("memo");
    if (q && !memo.value.includes(q)) {
      memo.value = (memo.value.trim() ? memo.value.replace(/\s+$/, "") + "\n\n" : "") + `（質問）${q}\n（回答）`;
      saveDraft();
    }
    updateSendState();
    alertBox("種類を「確認待ちへの回答」にしました。（回答）のあとに答えを書いて送ってください。");
    memo.focus();
    memo.setSelectionRange(memo.value.length, memo.value.length);
    memo.scrollIntoView({ block: "center" });
  }
  // 文中の案件番号（A176、B001など）を探す
  function findCaseIdIn(text) {
    for (const m of text.matchAll(/(?<![0-9A-Za-z])([A-Za-z]\d{3,})(?![0-9A-Za-z])/g)) if (findCase(m[1])) return m[1];
    return null;
  }
  // 表示したMarkdownの中の確認待ちの行を、押せるようにする
  // fixedId: 案件カードのときはその案件。ダッシュボードでは行の中の案件番号から探す
  function linkAsks(root, fixedId) {
    let section = "";
    for (const el of root.querySelectorAll("h1,h2,h3,h4,li")) {
      if (el.tagName !== "LI") { section = el.textContent; continue; }
      // 「お知らせ」欄の行は読むだけの連絡なので、【要確認】の文字があっても回答ボタンを付けない
      if (section.includes("お知らせ")) continue;
      const text = el.textContent;
      if (!text.includes("【要確認】") && !(!fixedId && section.includes("今日の確認"))) continue;
      // 定時整理が「（回答済み）」と書いた行は、受け取った記録なので回答ボタンを付けない（先生の希望、2026-11-27）
      if (/[（(]回答済み[）)]/.test(text)) { el.classList.add("answered-row"); continue; }
      const id = fixedId || findCaseIdIn(text);
      if (!id || id === GENERAL.id) continue;
      if (isAnswered(text, id)) { el.remove(); continue; }
      el.classList.add("ask-row");
      el.title = "押すと、この案件の回答欄を開きます";
      el.tabIndex = 0;
      const go = () => openAnswer(id, text);
      el.addEventListener("click", go);
      el.addEventListener("keydown", (e) => { if (e.key === "Enter") go(); });
    }
  }

  const caseLabel = (c) => [c.id, c.client || c.initials, c.crime].filter(Boolean).join(" ");

  // ---------- 画面: 案件一覧 ----------
  function renderCases() {
    const f = $("caseFilter").value.trim();
    const list = $("caseList");
    list.innerHTML = "";
    const showAll = $("showHidden").checked;
    const nHidden = cases.filter((c) => isHidden(c.id)).length;
    $("hiddenCount").textContent = nHidden ? `（${nHidden}件）` : "";
    const shown = cases.filter((c) => (showAll || !isHidden(c.id) || c.id === current) && (!f || JSON.stringify(c).includes(f)));
    {
      const li = document.createElement("li");
      const b = document.createElement("button");
      b.type = "button"; b.className = "general";
      b.setAttribute("aria-current", String(current === GENERAL.id));
      b.textContent = "✉ " + GENERAL.client;
      const sub = document.createElement("span");
      sub.className = "sub"; sub.textContent = "案件に関係のない連絡・指示はここから";
      b.append(sub);
      b.addEventListener("click", () => selectCase(GENERAL.id));
      li.append(b); list.append(li);
    }
    if (!shown.length) {
      const li = document.createElement("li");
      li.className = "muted small";
      li.textContent = cases.length ? "該当する案件はありません" : "まだ案件がありません。「＋新規」で作るか、同期してください。";
      list.append(li);
    }
    for (const c of shown) {
      const li = document.createElement("li");
      const b = document.createElement("button");
      b.type = "button";
      b.setAttribute("aria-current", String(current === c.id));
      b.textContent = caseLabel(c);
      const sub = document.createElement("span");
      sub.className = "sub";
      const tk = caseTasks(c.id);
      sub.textContent = [isHidden(c.id) ? "【終了・非表示】" : "", c.custody, tk.ask.length ? `確認待ち${tk.ask.length}` : "", tk.todo.length ? `宿題${tk.todo.length}` : "", c.next ? "次回 " + c.next : "", c.pending ? "（新規・未整理）" : ""].filter(Boolean).join("　");
      b.append(sub);
      b.addEventListener("click", () => selectCase(c.id));
      li.append(b);
      list.append(li);
    }
  }

  function selectCase(id) {
    saveDraft();
    current = id;
    store.set("currentCase", id);
    const c = findCase(id);
    const gen = !!(c && c.general);
    $("currentCase").textContent = c ? (gen ? GENERAL.client + "（案件なし）" : caseLabel(c)) : "案件を選んでください";
    $("memo").disabled = !c;
    $("memo").placeholder = gen
      ? "特定の案件に関係のない、Claudeへのお知らせ・お願いを書いてください。\n例: 進行中事件フォルダにあるが案件一覧にない事件（○○、△△）は、すべて終結案件です。\n例: 朝の「今日の確認」は3件までにしてください。"
      : MEMO_PLACEHOLDER;
    const sel = $("memoType");
    if (gen) { if (!sel.querySelector(`option[value="${GENERAL_TYPE}"]`)) sel.add(new Option(GENERAL_TYPE, GENERAL_TYPE)); sel.value = GENERAL_TYPE; sel.disabled = true; }
    else { const o = sel.querySelector(`option[value="${GENERAL_TYPE}"]`); if (o) o.remove(); sel.disabled = false; if (!sel.value) sel.value = "自動判定"; }
    $("toggleHidden").hidden = !c || gen;
    $("toggleHidden").textContent = c && isHidden(c.id) ? "再表示する" : "終了（非表示）";
    $("memo").value = store.get("draft:" + id, "");
    if ($("caseSearch")) { $("caseSearch").value = ""; $("caseSearchOut").hidden = true; }
    updateSendState();
    renderCases();
    renderCaseCard();
    renderTasks();
  }

  // ---------- 案件タブ: 番号か名前で案件を探して切り替える ----------
  function renderCasePick() {
    const q = $("casePick").value.trim().toLowerCase();
    const list = $("casePickList");
    list.innerHTML = "";
    const all = [GENERAL].concat(cases);
    const hits = all.filter((c) => {
      if (!q) return !isHidden(c.id);
      return [c.id, c.client, c.initials, c.crime].filter(Boolean).join(" ").toLowerCase().includes(q);
    }).slice(0, 30);
    if (!hits.length) {
      const li = document.createElement("li"); li.className = "muted small"; li.textContent = "該当する案件はありません";
      list.append(li);
    }
    for (const c of hits) {
      const li = document.createElement("li");
      const b = document.createElement("button");
      b.type = "button";
      b.setAttribute("aria-current", String(current === c.id));
      b.textContent = c.general ? "✉ " + GENERAL.client : caseLabel(c);
      if (!c.general && isHidden(c.id)) { const sub = document.createElement("span"); sub.className = "sub"; sub.textContent = "【終了・非表示】"; b.append(sub); }
      // フォーカスが外れる前に選べるよう mousedown で拾う
      b.addEventListener("mousedown", (e) => e.preventDefault());
      b.addEventListener("click", () => pickCase(c.id));
      li.append(b); list.append(li);
    }
    list.hidden = false;
  }
  function pickCase(id) {
    selectCase(id);
    $("casePick").value = "";
    $("casePickList").hidden = true;
    $("casePick").blur();
  }

  const MEMO_PLACEHOLDER = document.getElementById("memo").placeholder;

  // ---------- 下書き（打つたびに端末へ保存） ----------
  let draftTimer = null;
  function saveDraft() {
    if (!current) return;
    const v = $("memo").value;
    if (v) store.set("draft:" + current, v); else store.del("draft:" + current);
    $("draftState").textContent = v ? "下書きを端末に保存しました " + new Date().toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit" }) : "";
  }
  function updateSendState() { $("send").disabled = !current || !$("memo").value.trim(); }

  // ---------- 送信（オフライン時は送信待ちに積む） ----------
  const pad = (n) => String(n).padStart(2, "0");
  function stamp(d) { return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`; }
  function isoLocal(d) {
    const off = -d.getTimezoneOffset(), s = off >= 0 ? "+" : "-";
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}${s}${pad(Math.floor(Math.abs(off) / 60))}:${pad(Math.abs(off) % 60)}`;
  }
  function deviceName() {
    const ua = navigator.userAgent;
    if (/iPad|Macintosh.*Mobile/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return "iPad";
    if (/iPhone/.test(ua)) return "iPhone";
    if (/Android/.test(ua)) return "Android";
    return "PC";
  }

  function queueMemo(caseId, type, body) {
    const d = new Date();
    const text = `---\n案件: ${caseId}\n種類: ${type}\n作成: ${isoLocal(d)}\n端末: ${deviceName()}\n---\n${body.trim()}\n`;
    const safe = caseId === GENERAL.id ? "OSHIRASE" : caseId.replace(/[^0-9A-Za-z\-]/g, "_");
    const path = `${INBOX}/${stamp(d)}_${safe}.txt`;
    outbox.push({ path, text });
    store.set("outbox", outbox);
    sentLog.unshift({ name: path.split("/").pop(), caseId, type, at: isoLocal(d), body: body.trim() });
    sentLog = sentLog.slice(0, 300);
    store.set("sentLog", sentLog);
  }

  async function flushOutbox() {
    renderOutbox();
    if (!outbox.length || !navigator.onLine || !store.get("auth", null)) return;
    while (outbox.length) {
      try { await dbxUpload(outbox[0].path, outbox[0].text); }
      catch { break; }
      outbox.shift();
      store.set("outbox", outbox);
    }
    renderOutbox();
  }

  // ---------- 送信済み ----------
  const parseMemo = (text) => {
    const m = text.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
    const head = {}; if (m) for (const l of m[1].split("\n")) { const i = l.indexOf(":"); if (i > 0) head[l.slice(0, i).trim()] = l.slice(i + 1).trim(); }
    return { head, body: m ? m[2] : text };
  };

  const fmtAt = (at) => { if (!at) return ""; const d = new Date(at.replace(" ", "T")); return isNaN(d) ? at : `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`; };

  async function loadRemoteSent() {
    const setState = (t) => { $("sentState").textContent = t; const e = $("caseSentState"); if (e) e.textContent = t; };
    setState("Dropboxから読み込み中…");
    try {
      const inbox = (await dbxList(INBOX)).filter((e) => e[".tag"] === "file");
      const done = (await dbxList("/案件")).filter((e) => e[".tag"] === "file" && /\/メモ原本\//.test(e.path_display));
      remoteSent = inbox.map((e) => ({ name: e.name, path: e.path_display, state: "未整理" }))
        .concat(done.map((e) => ({ name: e.name, path: e.path_display, state: "整理済み" })));
      store.set("remoteSent", remoteSent);
      setState("");
    } catch { setState("読み込めませんでした。オンラインか、Dropboxに接続しているか確認してください。"); }
    renderSent();
  }

  // 送信済みの一覧。onlyId を渡すとその案件のものだけ（「案件」タブの「送信済み」ボタンでも使う、2026-11-27）
  function sentRows(onlyId) {
    const pendingNames = new Set(outbox.map((o) => o.path.split("/").pop()));
    const remote = new Map(remoteSent.map((r) => [r.name, r]));
    const rows = new Map();
    for (const l of sentLog) rows.set(l.name, { ...l, state: pendingNames.has(l.name) ? "送信待ち" : (remote.get(l.name)?.state || "送信済み") });
    for (const r of remoteSent) if (!rows.has(r.name)) {
      const m = r.name.match(/^(\d{8})-(\d{2})(\d{2})\d{2}_(.+)\.txt$/);
      rows.set(r.name, { name: r.name, path: r.path, state: r.state, caseId: m ? m[4] : "", at: m ? `${m[1].slice(0,4)}-${m[1].slice(4,6)}-${m[1].slice(6)} ${m[2]}:${m[3]}` : "", type: "", body: null });
    }
    let list = [...rows.values()].sort((a, b) => (b.name > a.name ? 1 : -1));
    if (onlyId) list = list.filter((x) => x.caseId === onlyId.replace(/[^0-9A-Za-z\-]/g, "_") || x.caseId === onlyId);
    return list;
  }

  // 本文の冒頭（一覧で件名代わりに出す）
  const leadOf = (b) => { if (b == null) return ""; const t = b.replace(/\s+/g, " ").trim(); return t.length > 40 ? t.slice(0, 40) + "…" : t; };
  function fillSentList(box, list, showCase) {
    box.innerHTML = "";
    if (!list.length) { box.innerHTML = '<p class="muted small">まだありません。</p>'; return; }
    for (const x of list.slice(0, 200)) {
      const c = findCase(x.caseId);
      const d = document.createElement("details"); d.className = "sent";
      d.innerHTML = `<summary><span class="st st-${x.state}">${esc(x.state)}</span> ${esc(fmtAt(x.at))}${showCase ? "　" + esc(c ? caseLabel(c) : x.caseId || "") : ""}　<span class="muted">${esc(x.type || "")}</span>${showCase ? "" : `<span class="sent-lead">${esc(leadOf(x.body))}</span>`}</summary><pre class="memo-body">${x.body != null ? esc(x.body) : "（開くと読み込みます）"}</pre>`;
      if (x.body == null && x.path) d.addEventListener("toggle", async () => {
        if (!d.open || d.dataset.loaded) return;
        try { const t = await dbxDownload(x.path); const p = parseMemo(t || ""); d.dataset.loaded = "1";
          d.querySelector("pre").textContent = p.body; const ld = d.querySelector(".sent-lead"); if (ld) ld.textContent = leadOf(p.body); if (p.head["種類"]) d.querySelector("summary .muted").textContent = p.head["種類"];
        } catch { d.querySelector("pre").textContent = "読み込めませんでした（オフラインかもしれません）。"; }
      });
      box.append(d);
    }
  }

  function renderSent() {
    const onlyCase = $("sentThisCase").checked && current;
    fillSentList($("sentList"), sentRows(onlyCase || null), true);
    // 案件タブで「送信済み」を開いているときは、そちらも新しくする
    if (caseSub === "sent" && !$("view-case").hidden && $("caseSentList")) renderCaseCard();
  }

  function renderOutbox() {
    const n = outbox.length;
    $("outbox").textContent = n
      ? `送信待ち ${n}件（${store.get("auth", null) ? "接続が戻ると自動で送ります" : "設定からDropboxに接続してください"}）`
      : "";
  }

  async function sendMemo() {
    const body = $("memo").value;
    if (!current || !body.trim()) return;
    queueMemo(current, $("memoType").value, body);
    if ($("memoType").value === ANSWER_TYPE) {
      rememberAnswers(current, body);
      renderDashboard(); renderCaseCard(); renderTasks();
    }
    $("memo").value = "";
    store.del("draft:" + current);
    if (current !== GENERAL.id) $("memoType").value = "自動判定";
    updateSendState();
    $("draftState").textContent = current === GENERAL.id
      ? "お知らせを送りました（次回の定時処理でClaudeが読み、「案件」タブの記録に載せます）"
      : "受信箱に送りました（次回の定時処理でClaudeが整理します）";
    await flushOutbox();
  }

  // ---------- 新規案件 ----------
  // 依頼者のいない区分（番号の頭文字・名称欄の見出し・例）
  const OTHER_KINDS = {
    "会務": { prefix: "B", label: "名称（委員会・会議名）", example: "刑事弁護委員会" },
    "執筆": { prefix: "C", label: "名称（原稿・書籍・論文名）", example: "季刊刑事弁護 原稿" },
    "研修準備": { prefix: "D", label: "名称（研修名）", example: "新人弁護士向け 接見研修" },
    "大学講義準備": { prefix: "E", label: "名称（大学・科目名）", example: "○○大学 刑事訴訟法" },
    "その他": { prefix: "F", label: "名称（用件）", example: "○○さんへ手紙の発送" },
  };
  function nextCaseId(kind) {
    // 事務所の番号（例: A000, A001）があれば、その続きを提案する。会務は B001、執筆は C001、研修準備は D001、大学講義準備は E001、その他は F001 から
    const pre = OTHER_KINDS[kind] && OTHER_KINDS[kind].prefix;
    if (pre) {
      const re = new RegExp(`^${pre}(\\d+)$`);
      const n = Math.max(0, ...cases.map((c) => (String(c.id).match(re) || [])[1]).filter(Boolean).map(Number));
      return pre + String(n + 1).padStart(3, "0");
    }
    let best = null;
    for (const c of cases.filter((x) => !/^[BCDEF]\d+$/.test(x.id))) {
      const m = String(c.id).match(/^([A-Za-z]+)(\d+)$/);
      if (m && (!best || parseInt(m[2], 10) > best.n)) best = { p: m[1], n: parseInt(m[2], 10), w: m[2].length };
    }
    if (best) return best.p + String(best.n + 1).padStart(best.w, "0");
    return "A001";
  }

  async function createCase(form) {
    const id = form.caseId.value.trim();
    if (cases.some((c) => c.id === id)) { alertBox("その案件番号はすでにあります。"); return; }
    const kind = form.kind.value, kaimu = !!OTHER_KINDS[kind];
    const c = kaimu
      ? { id, client: form.client.value.trim(), initials: "", crime: kind, custody: "", kind, pending: true }
      : { id, client: form.client.value.trim(), initials: form.initials.value.trim(), crime: form.crime.value.trim(), custody: form.custody.value, pending: true };
    cases.push(c);
    store.set("cases", cases);
    queueMemo(id, "新規案件", kaimu ? `区分: ${kind}\n案件番号: ${c.id}\n名称: ${c.client}` : `区分: 事件\n案件番号: ${c.id}\n依頼者名: ${c.client}\nイニシャル: ${c.initials}\n罪名: ${c.crime}\n身柄: ${c.custody}`);
    selectCase(id);
    await flushOutbox();
  }

  // ---------- 同期（Claudeの整理結果を読み込み、端末に保存） ----------
  async function pushHidden() {
    if (!hidden.dirty || !store.get("auth", null) || !navigator.onLine) return;
    try {
      await dbxUpload("/hidden.json", JSON.stringify({ ids: hidden.ids, updated: hidden.updated }), true);
      hidden.dirty = false; store.set("hidden", hidden);
    } catch {}
  }

  async function toggleHidden() {
    if (!current) return;
    const on = !isHidden(current);
    hidden.ids = on ? hidden.ids.concat(current) : hidden.ids.filter((x) => x !== current);
    hidden.updated = Date.now(); hidden.dirty = true;
    store.set("hidden", hidden);
    selectCase(current);
    renderDashboard();
    alertBox(on ? "終了にして一覧から隠しました（削除はしていません）。" : "一覧に戻しました。");
    await pushHidden();
  }

  async function syncHidden() {
    const hj = await dbxDownload("/hidden.json");
    const remote = hj ? JSON.parse(hj) : null;
    if (remote && (!hidden.dirty || remote.updated > hidden.updated)) {
      hidden = { ids: remote.ids || [], updated: remote.updated || 0, dirty: false };
      store.set("hidden", hidden);
    } else if (!remote && hidden.ids.length) hidden.dirty = true;
    await pushHidden();
  }

  // 端末の保存領域がいっぱいのときは、Dropboxから読み直せる控え（整理済みメモの本文）を消して空きを作る
  function freeSpace() {
    const done = new Set(remoteSent.filter((r) => r.state === "整理済み").map((r) => r.name));
    let freed = false;
    sentLog = sentLog.map((l) => {
      if (l.body != null && done.has(l.name)) { freed = true; return { ...l, body: null, path: (remoteSent.find((r) => r.name === l.name) || {}).path }; }
      return l;
    });
    if (freed) store.set("sentLog", sentLog);
    return freed;
  }
  function keep(key, value, problems) {
    if (store.set(key, value)) return true;
    if (freeSpace() && store.set(key, value)) return true;
    problems.add("端末の保存領域がいっぱいで、一部を保存できませんでした");
    return false;
  }
  function showSyncState(problems) {
    const t = store.get("lastSync", null);
    const when = t ? `最終同期 ${new Date(t).toLocaleString("ja-JP", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })}` : "まだ同期できていません";
    const el = $("syncState");
    el.textContent = problems && problems.size ? `同期できなかったものがあります: ${[...problems].join("／")}（${when}）` : when;
    el.classList.toggle("warn", !!(problems && problems.size));
  }

  async function sync() {
    if (!store.get("auth", null)) { openSettings(); return; }
    if (!navigator.onLine) { setNet(); return; }
    $("sync").disabled = true; $("sync").textContent = "同期中…";
    $("syncState").textContent = "同期中…"; $("syncState").classList.remove("warn");
    const problems = new Set();
    const reason = (e) => {
      const m = String(e && e.message || e);
      if (m.includes("not-connected") || m.includes("refresh")) return "Dropboxへの接続が切れています。設定から接続し直してください";
      if (m.includes("Failed to fetch") || m.includes("NetworkError") || m.includes("Load failed")) return "Dropboxとの通信がとぎれました";
      return m;
    };
    try {
      try { await flushOutbox(); } catch (e) { problems.add("メモの送信（" + reason(e) + "）"); }
      const cj = await dbxDownload("/cases.json");
      if (cj) {
        const remote = JSON.parse(cj).cases || [];
        const ids = new Set(remote.map((c) => c.id));
        cases = remote.concat(cases.filter((c) => c.pending && !ids.has(c.id)));
        keep("cases", cases, problems);
      }
      try { await syncHidden(); } catch (e) { problems.add("非表示の設定（" + reason(e) + "）"); }
      try { await syncAcks(); } catch (e) { problems.add("確認済みの記録（" + reason(e) + "）"); }
      // 別の端末で答えた確認待ちも、この端末で消す（受信箱にある未整理の回答を読む）
      reloadAnswered(); reloadDone();
      try { await learnAnswersFromInbox(); } catch {}
      renderCases();
      if (current) selectCase(current);
      // 1つ失敗しても残りは読み込む
      const one = async (label, path, key) => {
        try { const t = await dbxDownload(path); if (t != null) keep(key, t, problems); return t; }
        catch (e) { problems.add(label + "（" + reason(e) + "）"); return null; }
      };
      await one("ダッシュボード", "/ダッシュボード.md", "md:dashboard");
      await one("お知らせ", "/先生からのお知らせ.md", "md:notice");
      try { await loadRunState(); } catch {}
      // 案件カードを先に読む（ノートより大事なので、保存領域が足りないときもこちらを優先）
      const failedCards = [];
      await Promise.all(cases.filter((x) => !x.pending).map(async (c) => {
        try {
          const card = await dbxDownload(`/案件/${c.folder || c.id}/案件カード.md`);
          if (card != null) keep("md:case:" + c.id, card, problems);
        } catch (e) { failedCards.push(c.id); problems.add("案件カード（" + reason(e) + "）"); }
      }));
      if (failedCards.length) problems.add("読めなかった案件カード: " + failedCards.sort().join("、"));
      // 種類別ノート（接見メモなどを1つにまとめたもの）
      try {
        const notes = (await dbxList("/案件")).filter((e) => e[".tag"] === "file" && /\/ノート_[^/]+\.md$/.test(e.path_display));
        const byFolder = {};
        await Promise.all(notes.map(async (e) => {
          const parts = e.path_display.split("/"); const folder = parts[parts.length - 2];
          const kind = e.name.replace(/^ノート_/, "").replace(/\.md$/, "");
          try {
            const t = await dbxDownload(e.path_display);
            if (t != null) { (byFolder[folder] = byFolder[folder] || []).push(kind); keep(`md:note:${folder}:${kind}`, t, problems); }
          } catch (err) { problems.add("ノート（" + reason(err) + "）"); }
        }));
        keep("noteIndex", byFolder, problems);
      } catch (e) { problems.add("ノートの一覧（" + reason(e) + "）"); }
      if (!problems.size) store.set("lastSync", Date.now());
    } catch (e) {
      problems.add(reason(e));
    } finally {
      $("sync").disabled = false; $("sync").textContent = "同期";
      showSyncState(problems);
      if (problems.size) alertBox("同期できなかったものがあります。画面上の赤い字をご覧ください。");
      renderCases(); renderDashboard(); renderCaseCard(); renderTasks(); setNet();
      if (!$("view-review").hidden) renderReview(true);
      renderRun();
    }
  }

  // ---------- 簡易Markdown表示 ----------
  const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const inline = (s) => esc(s)
    .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
    .replace(/【要確認】|⚠/g, (m) => `<span class="warn">${m}</span>`);
  function md(src) {
    const lines = src.replace(/\r/g, "").split("\n");
    let html = "", list = false, i = 0;
    const closeList = () => { if (list) { html += "</ul>"; list = false; } };
    while (i < lines.length) {
      const l = lines[i];
      if (/^\s*\|/.test(l) && i + 1 < lines.length && /^\s*\|[\s\-:|]+\|\s*$/.test(lines[i + 1])) {
        closeList();
        const cells = (r) => r.trim().replace(/^\||\|$/g, "").split("|").map((x) => x.trim());
        html += "<table><thead><tr>" + cells(l).map((c) => `<th>${inline(c)}</th>`).join("") + "</tr></thead><tbody>";
        i += 2;
        while (i < lines.length && /^\s*\|/.test(lines[i])) { html += "<tr>" + cells(lines[i]).map((c) => `<td>${inline(c)}</td>`).join("") + "</tr>"; i++; }
        html += "</tbody></table>";
        continue;
      }
      let m;
      if ((m = l.match(/^(#{1,4})\s+(.*)/))) { closeList(); html += `<h${m[1].length}>${inline(m[2])}</h${m[1].length}>`; }
      else if ((m = l.match(/^\s*[-*]\s+\[( |x)\]\s+(.*)/i))) { if (!m[1].trim()) { if (!list) { html += "<ul>"; list = true; } html += `<li class="task">☐ ${inline(m[2])}</li>`; } } // 済（[x]）の宿題は表示しない
      else if ((m = l.match(/^\s*[-*]\s+(.*)/))) { if (!list) { html += "<ul>"; list = true; } html += `<li>${inline(m[1])}</li>`; }
      else if (!l.trim()) closeList();
      else { closeList(); html += `<p>${inline(l)}</p>`; }
      i++;
    }
    closeList();
    return html;
  }

  function syncNote() {
    const t = store.get("lastSync", null);
    return t ? `<p class="muted small">最終同期 ${new Date(t).toLocaleString("ja-JP")}</p>` : "";
  }
  // 期日の欄では、裁判所の期日（打合せ期日・弁論準備期日・公判前整理手続期日など）を太字にする。
  // 定時整理が太字を付け忘れた行も、ここで太字になる。すでに ** がある行はそのまま。
  const COURT_DATE = /(?<![\p{sc=Hiragana}\d])(?:打ち?合わ?せ|[\p{sc=Han}\p{sc=Katakana}ー・])*期日(?!候補|前|後|まで|の?確認)/gu;
  function boldCourtDates(src) {
    let inDates = false;
    return src.replace(/\r/g, "").split("\n").map((l) => {
      const h = l.match(/^#{1,4}\s+(.*)/);
      if (h) { inDates = /期日/.test(h[1]) && !/期限|宿題/.test(h[1]); return l; }
      if (!inDates || l.includes("**") || /^\s*\|[\s\-:|]+\|\s*$/.test(l)) return l;
      return l.replace(COURT_DATE, (m) => `**${m}**`);
    }).join("\n");
  }
  // 終了（非表示）にした案件の行をダッシュボードから省く。
  // 定時整理の前に非表示にした案件も、その場で消えるようにアプリ側でも省く。見出しは残す。
  function dropHiddenCases(src) {
    if (!hidden.ids.length) return src;
    const ids = hidden.ids.filter((id) => id !== GENERAL.id).map((id) => id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    if (!ids.length) return src;
    const re = new RegExp(`(?<![0-9A-Za-z])(?:${ids.join("|")})(?![0-9A-Za-z])`);
    return src.replace(/\r/g, "").split("\n").filter((l) => /^#{1,4}\s/.test(l) || !re.test(l)).join("\n");
  }
  function renderDashboard() {
    const d = store.get("md:dashboard", null);
    $("dashboard").innerHTML = d ? md(boldCourtDates(dropHiddenCases(d))) + syncNote() : '<p class="muted">同期するとダッシュボードが表示されます。</p>';
    linkAsks($("dashboard"));
    addDoneButtons($("dashboard"));
    addAckButtons($("dashboard"));
    addJumpButtons($("dashboard"));
  }
  // ダッシュボードの「質問への回答」の各項目に「了解」ボタンを付ける。押すと隠し、欄の下の「了解済みを表示」で見て「戻す」もできる（先生の希望、2026-11-26）
  // 「お知らせ」欄も同じ仕組みで「確認」ボタンを付ける。確認済みは隠し、上部の件数からも外す。消さずに「確認済みを表示」で再表示できる（先生の希望、2026-11-26）
  const ACK_KINDS = [
    { re: /質問への回答|Claudeからの回答/, store: "ackAnswers", verb: "了解", done: "了解済み" },
    { re: /お知らせ/, store: "ackNotices", verb: "確認", done: "確認済み" },
    // 「起案時間」欄も同じく「確認」で隠せる。定時整理が日時を移した行は文が変わるので、また表示される（先生の希望、2026-11-27）
    { re: /起案時間/, store: "ackDrafting", verb: "確認", done: "確認済み" },
  ];
  // 確認・了解の記録は Dropbox の /確認済み.json で端末間に共有する（スマホで確認したものがパソコンで再び出ないように。先生の希望、2026-11-27）
  // 「戻す」は記録を消さず off にして残す（他の端末の古い記録で再び隠れないように）。新しい方が勝つ
  const ACK_DAYS = 90; // 90日で忘れる
  const ackLists = {};
  const normAckKey = (k) => String(k).normalize("NFKC").replace(/\s+/g, "");
  // 以前の版で保存した記録も、同じ形に直して使う
  const freshAcks = (a) => (Array.isArray(a) ? a : []).filter((d) => d && d.key && Date.now() - d.at < ACK_DAYS * 864e5).map((d) => ({ ...d, key: normAckKey(d.key) }));
  for (const k of ACK_KINDS) ackLists[k.store] = freshAcks(store.get(k.store, []));
  let ackDirty = store.get("ackDirty", false);
  const showAcked = {};
  // 全角・半角や空白の違いでは別物にしない
  const ackKey = (el) => normAckKey(taskKey(el.textContent.replace(/(了解|確認|戻す)$/, "")));
  const isAcked = (storeKey, key) => ackLists[storeKey].some((d) => d.key === key && !d.off);
  function setAck(storeKey, key, on) {
    const keys = [].concat(key); // まとめて確認するときは複数
    ackLists[storeKey] = ackLists[storeKey].filter((d) => !keys.includes(d.key)).concat(keys.map((k) => ({ key: k, at: Date.now(), ...(on ? {} : { off: true }) })));
    store.set(storeKey, ackLists[storeKey]);
    ackDirty = true; store.set("ackDirty", true);
    renderDashboard();
    pushAcks();
  }
  function mergeAcks(a, b) {
    const m = new Map();
    for (const d of freshAcks(a).concat(freshAcks(b))) { const o = m.get(d.key); if (!o || d.at > o.at) m.set(d.key, d); }
    return [...m.values()];
  }
  async function pushAcks() {
    if (!ackDirty || !store.get("auth", null) || !navigator.onLine) return;
    try {
      const out = {};
      for (const k of ACK_KINDS) out[k.store] = ackLists[k.store];
      await dbxUpload("/確認済み.json", JSON.stringify(out), true);
      ackDirty = false; store.set("ackDirty", false);
    } catch {}
  }
  async function syncAcks() {
    const t = await dbxDownload("/確認済み.json");
    const remote = t ? JSON.parse(t) : {};
    for (const k of ACK_KINDS) {
      const merged = mergeAcks(ackLists[k.store], remote[k.store]);
      const same = JSON.stringify(freshAcks(remote[k.store]).map((d) => [d.key, d.at, !!d.off]).sort()) === JSON.stringify(merged.map((d) => [d.key, d.at, !!d.off]).sort());
      if (!same) ackDirty = true;
      ackLists[k.store] = merged; store.set(k.store, merged);
    }
    store.set("ackDirty", ackDirty);
    await pushAcks();
  }
  function addAckButtons(root) {
    for (const h of root.querySelectorAll("h2,h3")) {
      const kind = ACK_KINDS.find((k) => k.re.test(h.textContent));
      if (!kind) continue;
      const lis = [];
      for (let el = h.nextElementSibling; el && !/^H[1-3]$/.test(el.tagName); el = el.nextElementSibling) {
        if (el.tagName === "UL" || el.tagName === "OL") lis.push(...[...el.children].filter((x) => x.tagName === "LI"));
      }
      if (!lis.length) continue;
      let nAck = 0, last = lis[lis.length - 1].parentElement;
      for (const li of lis) {
        if (isNoneRow(li.textContent)) continue;
        const key = ackKey(li);
        const acked = isAcked(kind.store, key);
        const b = document.createElement("button");
        b.type = "button"; b.className = "done-btn ack-btn";
        if (acked) {
          nAck++;
          li.classList.add("acked");
          li.hidden = !showAcked[kind.store];
          b.textContent = "戻す"; b.title = `${kind.verb}を取り消して、また表示する`;
          b.addEventListener("click", (e) => { e.stopPropagation(); setAck(kind.store, key, false); });
        } else {
          b.textContent = kind.verb; b.title = `読んで${kind.verb}したら押す（画面から隠れます。あとで「${kind.done}を表示」で見られます）`;
          b.addEventListener("click", (e) => { e.stopPropagation(); setAck(kind.store, key, true); });
        }
        li.append(" ", b);
      }
      // まだ確認していない行が2件以上あれば、見出しの横に「すべて確認」を置く（1件ずつ押さなくてよいように。先生の希望、2026-11-27）
      const open = lis.filter((li) => !li.classList.contains("acked") && !isNoneRow(li.textContent)).map(ackKey);
      if (open.length >= 2) {
        const all = document.createElement("button");
        all.type = "button"; all.className = "done-btn ack-btn ack-all";
        all.textContent = `すべて${kind.verb}（${open.length}件）`;
        all.title = `この欄の${open.length}件をまとめて${kind.verb}済みにする（消えません。「${kind.done}を表示」で見られます）`;
        all.addEventListener("click", () => setAck(kind.store, open, true));
        h.after(all);
      }
      if (nAck) {
        const t = document.createElement("button");
        t.type = "button"; t.className = "link-btn small";
        t.textContent = showAcked[kind.store] ? `${kind.done}を隠す` : `${kind.done}を表示（${nAck}件）`;
        t.addEventListener("click", () => { showAcked[kind.store] = !showAcked[kind.store]; renderDashboard(); });
        last.after(t);
      }
    }
  }
  // ダッシュボードの上部に、各欄（今日の確認・期日・宿題・確認待ち・お知らせなど）へ飛ぶボタンを並べる
  // 上部と同じボタンを一番下にも置き、下の段には「一番上へ」も付ける（先生の希望、2026-11-26）
  // 「なし」「ありません」だけの行は件数に数えない（欄の表示と件数を合わせる）
  const isNoneRow = (t) => /^[（(]?\s*(なし|特になし|該当なし|ありません|今のところありません|今のところなし|未対応なし)\s*[）)]?\s*[。．.]?\s*$/.test(taskKey(t).replace(/済$/, "").trim());
  function addJumpButtons(root) {
    let heads = [...root.querySelectorAll("h2")];
    if (heads.length < 2) heads = [...root.querySelectorAll("h3")];
    if (heads.length < 2) return;
    const items = heads.map((h, i) => {
      h.id = "dash-sec-" + i;
      // 次の見出しまでの行数を数える
      let n = 0;
      for (let el = h.nextElementSibling; el && !heads.includes(el); el = el.nextElementSibling) {
        const lis = el.tagName === "LI" ? [el] : [...el.querySelectorAll(":scope > li")];
        n += lis.filter((li) => !li.hidden && !li.classList.contains("acked") && !isNoneRow(li.textContent)).length; // 了解済み・確認済みは数えない
      }
      return { h, n, label: h.textContent.replace(/[（(][^）)]*[）)]\s*$/, "").trim() };
    });
    const makeNav = (bottom) => {
      const nav = document.createElement("nav");
      nav.className = "jump" + (bottom ? " jump-bottom" : "");
      nav.setAttribute("aria-label", "欄へ移動");
      for (const { h, n, label } of items) {
        const b = document.createElement("button");
        b.type = "button";
        b.textContent = label + (n ? `（${n}）` : "");
        if (/確認/.test(label) && n) b.classList.add("warn");
        b.addEventListener("click", () => h.scrollIntoView({ behavior: "smooth", block: "start" }));
        nav.append(b);
      }
      if (bottom) {
        const top = document.createElement("button");
        top.type = "button"; top.className = "to-top"; top.textContent = "▲ 一番上へ";
        top.addEventListener("click", () => root.scrollIntoView({ behavior: "smooth", block: "start" }));
        nav.append(top);
      }
      return nav;
    };
    root.prepend(makeNav(false));
    root.append(makeNav(true));
  }
  const NOTE_ORDER = ["接見", "依頼者との打合せ", "会議メモ", "期日メモ", "裁判所打合せ", "検察官とのやりとり", "面談", "電話", "検討メモ", "活動記録", "その他"];
  let caseSub = store.get("caseSub", "card");

  function renderCaseCard() {
    const c = cases.find((x) => x.id === current);
    const tabs = $("caseSubTabs");
    $("caseSearchBox").hidden = !c;
    if (current === GENERAL.id) {
      tabs.innerHTML = ""; $("caseCard").classList.remove("note");
      const n = store.get("md:notice", null);
      $("caseCard").innerHTML = n ? md(n) + syncNote()
        : `<h1>${esc(GENERAL.client)}</h1><p class="muted">まだ記録がありません。お知らせを送ると、次回の定時処理でClaudeが読み、ここに受け取った内容と対応を書きます。</p>`;
      return;
    }
    if (!c) { tabs.innerHTML = ""; $("caseCard").innerHTML = '<p class="muted">上の欄に案件番号か名前を入れて、案件を選んでください。</p>'; return; }
    const folder = c.folder || c.id;
    const kinds = (store.get("noteIndex", {})[folder] || []).slice().sort((a, b) => NOTE_ORDER.indexOf(a) - NOTE_ORDER.indexOf(b));
    if (caseSub !== "card" && caseSub !== "sent" && !kinds.includes(caseSub)) caseSub = "card";
    tabs.innerHTML = "";
    for (const k of ["card"].concat(kinds, ["sent"])) {
      const b = document.createElement("button");
      b.type = "button"; b.textContent = k === "card" ? "案件カード" : k === "sent" ? "送信済み" : k + (k.endsWith("メモ") ? "" : "メモ");
      b.setAttribute("aria-pressed", String(k === caseSub));
      b.addEventListener("click", () => {
        caseSub = k; store.set("caseSub", k); renderCaseCard();
        if (k === "sent" && navigator.onLine && store.get("auth", null)) loadRemoteSent();
      });
      tabs.append(b);
    }
    $("caseCard").classList.toggle("note", caseSub !== "card" && caseSub !== "sent");
    if (caseSub === "sent") {
      $("caseCard").innerHTML = `<h2>送信済み（${esc(caseLabel(c))}）</h2>`
        + '<div class="sent-head"><button type="button" id="caseLoadSent" class="ghost small">Dropboxから更新</button><span id="caseSentState" class="muted small"></span></div>'
        + '<p class="muted small">この案件について送ったメモです。新しい順。「未整理」はClaudeの整理待ち、「整理済み」は案件カードに反映済みです。</p>'
        + '<div id="caseSentList"></div>';
      $("caseLoadSent").addEventListener("click", loadRemoteSent);
      fillSentList($("caseSentList"), sentRows(c.id), false);
    } else if (caseSub === "card") {
      const card = store.get("md:case:" + c.id, null);
      $("caseCard").innerHTML = card ? md(card) + syncNote()
        : `<h1>${esc(caseLabel(c))}</h1><p class="muted">まだ案件カードがありません。メモを送ると、次回の定時処理でClaudeが作成します。</p>`;
      linkAsks($("caseCard"), c.id);
      addDoneButtons($("caseCard"), c.id);
    } else {
      $("caseCard").innerHTML = md(store.get(`md:note:${folder}:${caseSub}`, "")) + '<p id="noteEnd" class="muted small">― ここまで ―</p>' + syncNote();
      if (!pendingHit) requestAnimationFrame(() => { const e = $("noteEnd"); if (e && !$("view-case").hidden) e.scrollIntoView({ block: "end" }); });
    }
    showPendingHit();
  }

  // ---------- 案件タブ: この案件の中（案件カードと各メモ）を検索する ----------
  // 言葉をスペースで区切ると、すべてを含む欄だけを出す。端末に保存済みの内容を探すのでオフラインでも使える。
  // 結果を押すと、そのカード・メモを開いて該当箇所に移動し、言葉に色を付ける（先生の希望、2026-11-27）
  const norm = (s) => s.normalize("NFKC").toLowerCase();
  const searchTerms = () => norm($("caseSearch").value).split(/\s+/).filter(Boolean);
  let pendingHit = null;
  function caseDocs(c) {
    const folder = c.folder || c.id;
    const kinds = (store.get("noteIndex", {})[folder] || []).slice().sort((a, b) => NOTE_ORDER.indexOf(a) - NOTE_ORDER.indexOf(b));
    const docs = [{ sub: "card", label: "案件カード", text: store.get("md:case:" + c.id, "") || "" }];
    for (const k of kinds) docs.push({ sub: k, label: k + (k.endsWith("メモ") ? "" : "メモ"), text: store.get(`md:note:${folder}:${k}`, "") || "" });
    return docs;
  }
  const plain = (l) => l.replace(/^\s*(#{1,4}\s+|[-*]\s+(\[ \]\s+)?)/, "").replace(/\*\*/g, "").replace(/^\s*\||\|\s*$/g, "").replace(/\s*\|\s*/g, "　").trim();
  function markTerms(text, terms) {
    let html = esc(text);
    for (const t of terms) {
      const re = new RegExp(esc(t).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
      html = html.replace(/(<mark>.*?<\/mark>)|([^<]+)/g, (m, mk, txt) => mk || txt.replace(re, (x) => `<mark>${x}</mark>`));
    }
    return html;
  }
  function renderCaseSearch() {
    const out = $("caseSearchOut");
    const c = cases.find((x) => x.id === current);
    const terms = searchTerms();
    if (!c || !terms.length) { out.hidden = true; out.innerHTML = ""; return; }
    const hits = [];
    for (const d of caseDocs(c)) {
      // 見出しごとに区切り、区切りの中にすべての言葉があれば当たりとする
      let sec = { head: "", lines: [] };
      const secs = [sec];
      for (const l of d.text.replace(/\r/g, "").split("\n")) {
        if (/^\s*[-*]\s+\[x\]/i.test(l) || /^\s*\|[\s\-:|]+\|\s*$/.test(l) || !l.trim()) continue; // 済の宿題・表の区切り線・空行は除く
        if (/^#{1,4}\s/.test(l)) { sec = { head: plain(l), lines: [] }; secs.push(sec); continue; }
        sec.lines.push(plain(l));
      }
      for (const s of secs) {
        const all = norm([s.head].concat(s.lines).join("\n"));
        if (!terms.every((t) => all.includes(t))) continue;
        let lines = s.lines.filter((l) => terms.some((t) => norm(l).includes(t)));
        if (!lines.length) lines = s.lines.slice(0, 1);
        hits.push({ d, head: s.head, lines: lines.slice(0, 3), more: Math.max(0, lines.length - 3) });
      }
    }
    out.innerHTML = "";
    const head = document.createElement("p");
    head.className = "muted small";
    head.textContent = hits.length ? `${hits.length}か所見つかりました。押すとその場所を開きます。` : "見つかりませんでした。言葉を短くするか、別の言い方で試してください。";
    out.append(head);
    for (const h of hits.slice(0, 50)) {
      const b = document.createElement("button");
      b.type = "button"; b.className = "hit";
      b.innerHTML = `<span class="hit-src">${esc(h.d.label)}${h.head ? "　›　" + markTerms(h.head, terms) : ""}</span>`
        + h.lines.map((l) => `<span class="hit-line">${markTerms(l.length > 140 ? l.slice(0, 140) + "…" : l, terms)}</span>`).join("")
        + (h.more ? `<span class="muted small">ほか${h.more}行</span>` : "");
      b.addEventListener("click", () => {
        caseSub = h.d.sub; store.set("caseSub", caseSub);
        pendingHit = { head: h.head, line: h.lines[0] || "", terms };
        out.hidden = true;
        renderCaseCard();
      });
      out.append(b);
    }
    // キーワードで探しにくい、ざっくりした質問はClaudeへ（次の定時整理で回答）
    const ask = document.createElement("div");
    ask.className = "ask-claude";
    const q = $("caseSearch").value.trim();
    const ab = document.createElement("button");
    ab.type = "button"; ab.className = "ghost small";
    ab.textContent = "この言葉でClaudeに質問する";
    ab.addEventListener("click", () => askClaudeAbout(c.id, q));
    const note = document.createElement("span");
    note.className = "muted small";
    note.textContent = "「保釈の話はどうなっていた？」のような、ざっくりした質問はこちらへ。次の定時整理でメモ全体を読んで答えます（急ぎはチャットで）。";
    ask.append(ab, note);
    out.append(ask);
    out.hidden = false;
  }
  function askClaudeAbout(id, q) {
    showView("input");
    if (current !== id) selectCase(id);
    $("memoType").value = "Claudeへの質問";
    const memo = $("memo");
    memo.value = (memo.value.trim() ? memo.value.replace(/\s+$/, "") + "\n\n" : "") + "（質問）" + q;
    memo.focus();
    memo.setSelectionRange(memo.value.length, memo.value.length);
    updateSendState(); saveDraft();
  }
  // 検索結果から開いたとき、該当箇所まで移動して言葉に色を付ける
  function showPendingHit() {
    const h = pendingHit; pendingHit = null;
    if (!h) return;
    const root = $("caseCard");
    const els = [...root.querySelectorAll("h1,h2,h3,h4,p,li,tr")];
    const key = (s) => norm(s).replace(/\s+/g, "");
    const want = key(h.line.replace(/…$/, "")).slice(0, 40);
    let target = want && els.find((e) => key(e.textContent).includes(want));
    if (!target && h.head) target = els.find((e) => /^H/.test(e.tagName) && key(e.textContent).includes(key(h.head)));
    if (!target) return;
    for (const e of target.tagName === "TR" ? target.querySelectorAll("td,th") : [target]) {
      const walk = document.createTreeWalker(e, NodeFilter.SHOW_TEXT);
      const nodes = []; while (walk.nextNode()) nodes.push(walk.currentNode);
      for (const n of nodes) {
        const span = document.createElement("span");
        span.innerHTML = markTerms(n.nodeValue, h.terms);
        if (span.querySelector("mark")) n.replaceWith(...span.childNodes);
      }
    }
    target.classList.add("hit-target");
    requestAnimationFrame(() => target.scrollIntoView({ behavior: "smooth", block: "center" }));
  }

  // ---------- 振り返り: 全案件の整理済みメモ（種類別ノート）を、新しい順に1列で見る ----------
  // 定時整理が書く ノート_<種類>.md の「## 2026-11-24（火）11:20 接見」の見出しごとに1件とする。
  // 端末に保存済みのノートを読むので、オフラインでも見られる（先生の希望、2026-12-03）
  const RV_PAGE = 60;
  let rvKinds = store.get("rvKinds", []);   // 選んだ種類（空ならすべて）
  let rvShown = RV_PAGE;
  function reviewEntries() {
    const idx = store.get("noteIndex", {});
    const byFolder = new Map(cases.map((c) => [c.folder || c.id, c]));
    const out = [];
    for (const folder of Object.keys(idx)) {
      const c = byFolder.get(folder) || cases.find((x) => x.id === folder.split("_")[0]);
      for (const kind of idx[folder]) {
        const text = (store.get(`md:note:${folder}:${kind}`, "") || "").replace(/\r/g, "");
        let e = null;
        for (const l of text.split("\n")) {
          const h = l.match(/^##\s+(.*)/);
          if (h) {
            if (e) out.push(e);
            const head = h[1].trim();
            const d = head.match(/(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})/);
            const t = head.match(/(\d{1,2}):(\d{2})/);
            const date = d ? `${d[1]}-${pad(+d[2])}-${pad(+d[3])}` : "";
            e = { folder, kind, c, caseId: c ? c.id : folder, head, date, time: t ? `${pad(+t[1])}:${t[2]}` : "", lines: [] };
            continue;
          }
          if (e) e.lines.push(l);
        }
        if (e) out.push(e);
      }
    }
    for (const e of out) {
      e.auto = e.lines.some((l) => /^（Claude判定）\s*$/.test(l.trim())) || /（Claude判定）/.test(e.head);
      e.src = (e.lines.find((l) => /^出典[:：]/.test(l.trim())) || "").trim().replace(/^出典[:：]\s*/, "");
      e.body = e.lines.filter((l) => !/^（Claude判定）\s*$/.test(l.trim()) && !/^出典[:：]/.test(l.trim()) && !/^---+\s*$/.test(l.trim())).join("\n").trim();
      // 見出しの残り（日時と種類以外）。例「11:20 接見（大阪拘置所）」の「（大阪拘置所）」
      e.extra = e.head.replace(/\d{4}[-/年]\d{1,2}[-/月]\d{1,2}日?/, "").replace(/[（(][月火水木金土日][）)]/, "").replace(/\d{1,2}:\d{2}/, "")
        .replace(/（Claude判定）/, "").replace(e.kind, "").replace(/^[\s　・〜~-]+|[\s　]+$/g, "");
      e.key = (e.date || "0000-00-00") + " " + (e.time || "99:99");
    }
    return out.sort((a, b) => (a.key < b.key ? 1 : a.key > b.key ? -1 : a.caseId < b.caseId ? -1 : 1));
  }
  const kindLabel = (k) => k + (k.endsWith("メモ") ? "" : "メモ");
  const WD = "日月火水木金土";
  const fmtDay = (iso) => { if (!iso) return "日付なし"; const d = new Date(iso + "T00:00"); return isNaN(d) ? iso : `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日（${WD[d.getDay()]}）`; };
  function highlightIn(root, terms) {
    if (!terms.length) return;
    const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const nodes = []; while (walk.nextNode()) nodes.push(walk.currentNode);
    for (const n of nodes) {
      const span = document.createElement("span");
      span.innerHTML = markTerms(n.nodeValue, terms);
      if (span.querySelector("mark")) n.replaceWith(...span.childNodes);
    }
  }
  function renderReview(keepPage) {
    if (!keepPage) rvShown = RV_PAGE;
    { const t = store.get("lastSync", null); if (!$("rvRefresh").disabled) $("rvState").textContent = t ? "最終更新 " + new Date(t).toLocaleString("ja-JP") : "まだ更新していません"; }
    const all = reviewEntries();
    const withHidden = $("rvHidden").checked;
    const visible = all.filter((e) => withHidden || !isHidden(e.caseId));
    // 種類のボタン（ノートのある種類だけ）
    const kinds = [...new Set(visible.map((e) => e.kind))].sort((a, b) => NOTE_ORDER.indexOf(a) - NOTE_ORDER.indexOf(b));
    rvKinds = rvKinds.filter((k) => kinds.includes(k));
    const kb = $("rvKinds"); kb.innerHTML = "";
    for (const k of [""].concat(kinds)) {
      const b = document.createElement("button");
      b.type = "button"; b.textContent = k ? kindLabel(k) : "すべての種類";
      b.setAttribute("aria-pressed", String(k ? rvKinds.includes(k) : !rvKinds.length));
      b.addEventListener("click", () => {
        rvKinds = !k ? [] : rvKinds.includes(k) ? rvKinds.filter((x) => x !== k) : rvKinds.concat(k);
        store.set("rvKinds", rvKinds); renderReview();
      });
      kb.append(b);
    }
    // 案件の選択肢（ノートのある案件だけ）
    const sel = $("rvCase"), was = sel.value || store.get("rvCase", "");
    const ids = [...new Set(visible.map((e) => e.caseId))].sort();
    sel.innerHTML = "";
    sel.add(new Option("案件: すべて", ""));
    for (const id of ids) { const c = findCase(id); sel.add(new Option(c ? caseLabel(c) : id, id)); }
    sel.value = ids.includes(was) ? was : "";
    $("rvPeriod").value = String(store.get("rvPeriod", "0"));
    const days = +$("rvPeriod").value;
    const since = days ? (() => { const d = new Date(); d.setDate(d.getDate() - days); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; })() : "";
    const terms = norm($("rvSearch").value).split(/\s+/).filter(Boolean);
    const list = visible.filter((e) => (!rvKinds.length || rvKinds.includes(e.kind)) && (!sel.value || e.caseId === sel.value)
      && (!since || (e.date && e.date >= since))
      && (!terms.length || (() => { const t = norm([e.caseId, e.c ? caseLabel(e.c) : "", e.kind, e.head, e.body].join("\n")); return terms.every((x) => t.includes(x)); })()));

    const box = $("rvList"); box.innerHTML = "";
    if (!all.length) {
      $("rvCount").textContent = "";
      box.innerHTML = '<p class="muted">まだ整理済みのメモがありません。同期すると、Claudeが整理した接見・打合せ・期日メモなどがここに新しい順に並びます。</p>';
      return;
    }
    $("rvCount").textContent = `${list.length}件${list.length > rvShown ? `（新しい${rvShown}件を表示）` : ""}。押すと全文を開きます。`;
    let day = null;
    for (const e of list.slice(0, rvShown)) {
      if (e.date !== day) { day = e.date; const h = document.createElement("h3"); h.className = "rv-day"; h.textContent = fmtDay(day); box.append(h); }
      const d = document.createElement("details"); d.className = "sent rv-item";
      const lead = e.body.replace(/^\s*[-*]\s+/gm, "").replace(/[#*|]/g, "").replace(/\s+/g, " ").trim();
      d.innerHTML = `<summary><span class="rv-time">${esc(e.time || "")}</span> <span class="st rv-kind">${esc(kindLabel(e.kind))}</span> <strong>${esc(e.c ? caseLabel(e.c) : e.caseId)}</strong>${e.extra ? ` <span class="muted">${esc(e.extra)}</span>` : ""}<span class="sent-lead">${esc(lead.length > 60 ? lead.slice(0, 60) + "…" : lead)}</span></summary>`;
      const body = document.createElement("div"); body.className = "rv-body";
      body.innerHTML = md(e.body || "（本文なし）")
        + `<p class="muted small">${e.auto ? "種類はClaudeが判定　" : ""}${e.src ? "出典: " + esc(e.src) : ""}</p>`;
      const open = document.createElement("button");
      open.type = "button"; open.className = "ghost small";
      open.textContent = `この案件の${kindLabel(e.kind)}で前後を見る`;
      open.addEventListener("click", () => {
        if (current !== e.caseId) selectCase(e.caseId);
        caseSub = e.kind; store.set("caseSub", caseSub);
        const first = e.body.split("\n").map(plain).find((l) => l) || "";
        pendingHit = { head: plain("## " + e.head), line: first.slice(0, 60), terms };
        showView("case");
      });
      body.append(open);
      highlightIn(body, terms);
      highlightIn(d.querySelector("summary"), terms);
      d.append(body);
      // 言葉で探しているときは、当たった本文がすぐ見えるよう最初の数件を開いておく
      if (terms.length && list.indexOf(e) < 3) d.open = true;
      box.append(d);
    }
    if (list.length > rvShown) {
      const more = document.createElement("button");
      more.type = "button"; more.className = "ghost"; more.textContent = `もっと見る（あと${list.length - rvShown}件）`;
      more.addEventListener("click", () => { rvShown += RV_PAGE; renderReview(true); });
      box.append(more);
    }
    if (!list.length) box.innerHTML = '<p class="muted">条件に合うメモはありません。種類・案件・期間を広げるか、言葉を短くしてください。</p>';
  }

  // ---------- その他の画面要素 ----------
  function setNet() {
    const on = navigator.onLine;
    $("net").textContent = on ? "オンライン" : "オフライン";
    $("net").classList.toggle("off", !on);
  }
  function alertBox(msg) { $("draftState").textContent = msg; }
  function openSettings() {
    const a = store.get("auth", null);
    $("authState").textContent = a ? "Dropboxに接続済みです。" : "まだDropboxに接続していません。";
    $("keyOut").textContent = "";
    $("appKey").value = appKey();
    $("settingsDialog").showModal();
  }
  function showView(v) {
    for (const b of document.querySelectorAll(".tabs button")) b.setAttribute("aria-selected", String(b.dataset.view === v));
    for (const s of document.querySelectorAll(".view")) s.hidden = s.id !== "view-" + v;
    store.set("view", v);
    if (v === "case") renderCaseCard();
    if (v === "review") renderReview();
    if (v === "home" && runPending()) checkRun();
    if (v === "sent") { renderSent(); if (navigator.onLine && store.get("auth", null)) loadRemoteSent(); }
  }

  // ---------- 起動 ----------
  async function init() {
    for (const b of document.querySelectorAll(".tabs button")) b.addEventListener("click", () => showView(b.dataset.view));
    $("caseFilter").addEventListener("input", renderCases);
    $("casePick").addEventListener("input", renderCasePick);
    $("casePick").addEventListener("focus", renderCasePick);
    $("casePick").addEventListener("blur", () => { $("casePickList").hidden = true; });
    $("casePick").addEventListener("keydown", (e) => {
      if (e.key === "Escape") { $("casePickList").hidden = true; $("casePick").blur(); }
      if (e.key === "Enter") { const b = $("casePickList").querySelector("button"); if (b) b.click(); }
    });
    $("caseSearch").addEventListener("input", renderCaseSearch);
    $("caseSearch").addEventListener("focus", () => { if ($("caseSearch").value.trim()) renderCaseSearch(); });
    $("caseSearch").addEventListener("keydown", (e) => { if (e.key === "Escape") { $("caseSearch").value = ""; renderCaseSearch(); } });
    $("rvSearch").addEventListener("input", () => renderReview());
    $("rvSearch").addEventListener("keydown", (e) => { if (e.key === "Escape") { $("rvSearch").value = ""; renderReview(); } });
    $("rvCase").addEventListener("change", () => { store.set("rvCase", $("rvCase").value); renderReview(); });
    $("rvPeriod").addEventListener("change", () => { store.set("rvPeriod", $("rvPeriod").value); renderReview(); });
    $("rvHidden").addEventListener("change", () => renderReview());
    // 振り返りタブの「最新に更新」: 上の「同期」と同じく、Dropboxから最新のメモ・案件カードを読み直す（先生の希望、2026-12-03）
    $("rvRefresh").addEventListener("click", async () => {
      if (!navigator.onLine) { $("rvState").textContent = "オフラインのため更新できません。保存済みの内容を表示しています。"; return; }
      if (!store.get("auth", null)) { $("rvState").textContent = "設定からDropboxに接続してください。"; return; }
      if ($("sync").disabled) return;
      $("rvRefresh").disabled = true; $("rvState").textContent = "Dropboxから読み込み中…";
      try { await sync(); } finally { $("rvRefresh").disabled = false; renderReview(true); }
    });
    $("sentThisCase").addEventListener("change", renderSent);
    $("loadSent").addEventListener("click", loadRemoteSent);
    $("showHidden").addEventListener("change", renderCases);
    $("toggleHidden").addEventListener("click", toggleHidden);
    $("memo").addEventListener("input", () => { updateSendState(); clearTimeout(draftTimer); draftTimer = setTimeout(saveDraft, 400); });
    $("send").addEventListener("click", sendMemo);
    $("sync").addEventListener("click", sync);
    $("openSettings").addEventListener("click", openSettings);
    $("appKey").addEventListener("change", () => store.set("appKey", $("appKey").value.trim()));
    $("connect").addEventListener("click", () => { store.set("appKey", $("appKey").value.trim() || appKey()); startAuth(); });
    $("disconnect").addEventListener("click", () => { store.del("auth"); openSettings(); renderOutbox(); });
    $("showKey").addEventListener("click", () => { const a = store.get("auth", null); $("keyOut").textContent = a ? a.refresh : "先にDropboxに接続してください。"; });
    $("newCase").addEventListener("click", () => { const f = $("newCaseForm"); f.reset(); f.caseId.value = nextCaseId(f.kind.value); setKind(); $("newCaseDialog").showModal(); });
    const setKind = () => {
      const f = $("newCaseForm"), k = OTHER_KINDS[f.kind.value], kaimu = !!k;
      $("clientLabel").textContent = kaimu ? k.label : "依頼者名";
      f.client.placeholder = kaimu ? k.example : "山田太郎";
      for (const el of f.querySelectorAll(".jiken")) el.hidden = kaimu;
    };
    $("runNow").addEventListener("click", requestRun);
    document.addEventListener("visibilitychange", () => { if (!document.hidden && runPending()) checkRun(); });
    $("caseKind").addEventListener("change", () => { const f = $("newCaseForm"); f.caseId.value = nextCaseId(f.kind.value); setKind(); });
    $("cancelNewCase").addEventListener("click", () => $("newCaseDialog").close());
    $("newCaseForm").addEventListener("submit", (e) => { if (e.submitter && e.submitter.value === "ok") createCase(e.target); });
    window.addEventListener("online", () => { setNet(); flushOutbox(); });
    window.addEventListener("offline", setNet);
    window.addEventListener("pagehide", saveDraft);
    // 開いたままの画面が古くならないように、画面に戻ったとき（前の同期から10分以上たっていれば）と30分ごとに同期する
    const autoSync = () => {
      if (document.hidden || !navigator.onLine || !store.get("auth", null) || $("sync").disabled) return;
      if (Date.now() - (store.get("lastSync", 0) || 0) >= 10 * 60e3) sync();
    };
    document.addEventListener("visibilitychange", autoSync);
    // 別の窓（タブ）で回答・済にしたら、この窓の表示もすぐ直す
    window.addEventListener("storage", (e) => {
      if (e.key !== "cn:answeredAsks" && e.key !== "cn:doneTasks") return;
      reloadAnswered(); reloadDone();
      renderCases(); renderDashboard(); renderCaseCard(); renderTasks();
    });
    // 窓に戻ったときも、同期の有無にかかわらず回答・済の記録を読み直して表示を直す
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) return;
      reloadAnswered(); reloadDone();
      renderCases(); renderDashboard(); renderCaseCard(); renderTasks();
    });
    setInterval(autoSync, 30 * 60e3);

    setNet();
    try { await finishAuth(); } catch {}
    learnAnswersFromSent();
    renderCases(); renderDashboard(); renderOutbox(); renderRun();
    if (current) selectCase(current);
    showView(store.get("view", "input"));
    if ("serviceWorker" in navigator) {
      // 新しい版が入ったら一度だけ自動で読み込み直す
      const hadController = !!navigator.serviceWorker.controller;
      navigator.serviceWorker.addEventListener("controllerchange", () => { if (hadController) location.reload(); });
      navigator.serviceWorker.register("sw.js").then((r) => r.update()).catch(() => {});
    }
    showSyncState();
    if (store.get("auth", null) && navigator.onLine) sync();
  }
  init();
})();
