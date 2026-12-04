/* 案件ノート — タイムチャージ（作業時間の記録と、顧客に渡すExcel明細の作成）
 * 先生の希望（2026-12-04）: 案件メモの画面でスタート／ストップを押して作業時間を記録し、
 * Excel表にまとめて顧客に提示できるようにする。
 *
 * 記録はこの端末に保存し、Dropbox の /タイムチャージ/<案件番号>.json で端末間に共有する
 * （スマホで開始してPCで終了してもよい）。定時整理のClaudeはこのフォルダを書き換えない。
 * Excel（.xlsx）は外部の部品を使わずにこのファイルの中で作るので、電波がなくても出力できる。
 */
(() => {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const CN = () => window.CN;
  const DIR = "/タイムチャージ";
  const pad = (n) => String(n).padStart(2, "0");
  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const WD = ["日", "月", "火", "水", "木", "金", "土"];

  // 端数処理の標準（案件ごとに変えられる）
  const DEFAULTS = { on: false, title: "", rate: 0, travelRate: 0, unit: 6, rounding: "up", tax: true, updated: 0 };
  const ROUNDING = { up: "切上げ", round: "四捨五入", down: "切捨て" };

  // ---------- データ ----------
  const key = (id) => "tc:" + id;
  function load(id) {
    const d = CN().store.get(key(id), null) || {};
    return { id, settings: Object.assign({}, DEFAULTS, d.settings || {}), entries: d.entries || [], dirty: !!d.dirty };
  }
  function save(d, push = true) {
    d.dirty = d.dirty || push;
    CN().store.set(key(d.id), { settings: d.settings, entries: d.entries, dirty: d.dirty });
    const idx = new Set(CN().store.get("tcIndex", []));
    if (!idx.has(d.id)) { idx.add(d.id); CN().store.set("tcIndex", [...idx]); }
    if (push) schedulePush();
  }
  const index = () => CN().store.get("tcIndex", []);
  const liveEntries = (d) => d.entries.filter((e) => !e.deleted);
  const running = (d) => liveEntries(d).find((e) => !e.end);
  function allRunning() {
    const out = [];
    for (const id of index()) { const d = load(id); const r = running(d); if (r) out.push({ d, r }); }
    return out;
  }
  function global() { return Object.assign({ sender: "", updated: 0 }, CN().store.get("tcGlobal", {})); }

  // 2つの記録を合わせる（同じ作業は、後で直した方を残す。消したものは消したまま）
  function merge(local, remote) {
    const byId = new Map();
    for (const e of remote.entries || []) byId.set(e.id, e);
    for (const e of local.entries) { const r = byId.get(e.id); if (!r || (e.updated || 0) >= (r.updated || 0)) byId.set(e.id, e); }
    const rs = Object.assign({}, DEFAULTS, remote.settings || {});
    const settings = (local.settings.updated || 0) >= (rs.updated || 0) ? local.settings : rs;
    return { id: local.id, settings, entries: [...byId.values()].sort((a, b) => a.start - b.start), dirty: local.dirty };
  }

  // ---------- Dropboxとの共有 ----------
  let pushTimer = null, pushing = false;
  function schedulePush() { clearTimeout(pushTimer); pushTimer = setTimeout(() => push().catch(() => {}), 1200); }
  const canNet = () => navigator.onLine && CN().store.get("auth", null);
  async function push() {
    if (pushing || !canNet()) return;
    pushing = true;
    try {
      for (const id of index()) {
        let d = load(id);
        if (!d.dirty) continue;
        // 別の端末の記録を消さないように、読んで合わせてから書く
        const t = await CN().dbxDownload(`${DIR}/${id}.json`);
        if (t) d = merge(d, JSON.parse(t));
        await CN().dbxUpload(`${DIR}/${id}.json`, JSON.stringify({ id, settings: d.settings, entries: d.entries }, null, 1), true);
        d.dirty = false; save(d, false);
      }
      const g = CN().store.get("tcGlobal", null);
      if (g && g.dirty) {
        const t = await CN().dbxDownload(`${DIR}/_設定.json`);
        const r = t ? JSON.parse(t) : null;
        if (!r || (g.updated || 0) >= (r.updated || 0)) await CN().dbxUpload(`${DIR}/_設定.json`, JSON.stringify({ sender: g.sender, updated: g.updated }), true);
        CN().store.set("tcGlobal", Object.assign({}, (!r || (g.updated || 0) >= (r.updated || 0)) ? g : r, { dirty: false }));
      }
    } finally { pushing = false; }
  }
  // 「同期」のときに呼ばれる: Dropbox側の記録を読み込んで合わせ、この端末で変えた分を書く
  async function sync() {
    const files = (await CN().dbxList(DIR)).filter((e) => e[".tag"] === "file" && /\.json$/.test(e.name));
    for (const f of files) {
      const t = await CN().dbxDownload(f.path_display);
      if (!t) continue;
      const r = JSON.parse(t);
      if (f.name === "_設定.json") {
        const g = CN().store.get("tcGlobal", null);
        if (!g || (!g.dirty && (r.updated || 0) >= (g.updated || 0)) || (r.updated || 0) > (g.updated || 0)) CN().store.set("tcGlobal", { sender: r.sender || "", updated: r.updated || 0, dirty: false });
        continue;
      }
      const id = r.id || f.name.replace(/\.json$/, "");
      const d = merge(load(id), r);
      const same = JSON.stringify({ s: d.settings, e: d.entries }) === JSON.stringify({ s: Object.assign({}, DEFAULTS, r.settings || {}), e: (r.entries || []).slice().sort((a, b) => a.start - b.start) });
      d.dirty = d.dirty || !same;
      save(d, false);
    }
    await push();
    render(); onCase(CN().getCurrent());
  }

  // ---------- 計算 ----------
  const minutesOf = (e, now = Date.now()) => Math.max(0, Math.round(((e.end || now) - e.start) / 60000));
  function billed(min, s) {
    const u = Math.max(1, +s.unit || 1);
    const q = min / u;
    const n = s.rounding === "down" ? Math.floor(q) : s.rounding === "round" ? Math.round(q) : Math.ceil(q - 1e-9);
    return Math.max(0, n * u);
  }
  const hm = (min) => `${Math.floor(min / 60)}:${pad(min % 60)}`;
  const hmLong = (min) => (min >= 60 ? `${Math.floor(min / 60)}時間` : "") + (min % 60 || min < 60 ? `${min % 60}分` : "");
  const yen = (n) => "¥" + Math.round(n).toLocaleString("ja-JP");
  // 移動時間は割安の単価にすることがある（先生の希望、2026-12-04）。移動の単価が空欄なら通常の単価
  const rateOf = (e, s) => (e && e.travel && +s.travelRate ? +s.travelRate : +s.rate || 0);
  const amountOf = (bmin, s, e) => Math.round((bmin * rateOf(e, s)) / 60);
  const hasRate = (s) => !!(+s.rate || +s.travelRate);
  const workText = (e) => (e.travel ? "【移動】" + (e.work || "") : e.work || "");
  const dayStr = (t) => { const d = new Date(t); return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}(${WD[d.getDay()]})`; };
  const clock = (t) => { const d = new Date(t); return `${d.getHours()}:${pad(d.getMinutes())}`; };
  const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const parseYmd = (s, end) => { if (!s) return null; const [y, m, d] = s.split("-").map(Number); return end ? new Date(y, m - 1, d + 1).getTime() - 1 : new Date(y, m - 1, d).getTime(); };
  const rateText = (s, short) => {
    const yen0 = (n) => (short ? "¥" + Number(n).toLocaleString("ja-JP") : Number(n).toLocaleString("ja-JP") + "円");
    const parts = [];
    if (+s.rate) parts.push(`${short ? "単価" : "単価：1時間あたり"} ${yen0(s.rate)}${short ? "／時間" : ""}`);
    if (+s.travelRate) parts.push(`${short ? "移動時間" : "移動時間：1時間あたり"} ${yen0(s.travelRate)}${short ? "／時間" : ""}`);
    else if (+s.rate) parts.push(short ? "移動も同じ単価" : "");
    return parts.filter(Boolean).join(short ? "、" : "　") + "（税抜）";
  };
  const unitText = (s) => (+s.unit > 1 ? `${s.unit}分単位で${ROUNDING[s.rounding] || "切上げ"}（1件ごと）` : "1分単位");

  // ---------- 入力タブ: スタート／ストップ ----------
  let tick = null;
  function onCase(id) {
    const panel = $("tcPanel"), btn = $("tcEnable");
    if (!panel || !CN()) return;
    const c = id && CN().findCase(id);
    const usable = c && !c.general;
    const d = usable ? load(id) : null;
    btn.hidden = !usable || d.settings.on;
    panel.hidden = !usable || !d.settings.on;
    if (!panel.hidden) renderPanel(d);
    renderOthers();
    startTick();
  }
  function renderPanel(d) {
    const r = running(d);
    const today = liveEntries(d).filter((e) => e.end && new Date(e.start).toDateString() === new Date().toDateString());
    const todayMin = today.reduce((a, e) => a + minutesOf(e), 0);
    $("tcPanel").innerHTML =
      `<div class="tc-row"><strong class="tc-title">⏱ タイムチャージ</strong>`
      + (r ? `<span class="tc-run" id="tcElapsed"></span>${r.travel ? '<span class="tc-badge">移動</span>' : ""}` : `<span class="muted small">${todayMin ? "今日の記録 " + hmLong(todayMin) : "今日の記録はまだありません"}</span>`)
      + `<button type="button" class="link-btn small" id="tcOpenList">記録を見る・Excelに出力</button></div>`
      + `<div class="tc-row"><input id="tcWork" type="text" placeholder="作業内容・移動先（例: 準備書面の検討／大阪→東京）" value="${esc(r ? r.work : CN().store.get("tcDraft:" + d.id, ""))}" aria-label="作業内容">`
      + (r ? `<button type="button" class="tc-stop" id="tcStop">■ ストップ</button>` : `<button type="button" class="tc-start" id="tcStart">▶ スタート</button><button type="button" class="tc-start tc-travel" id="tcTravel">🚃 移動スタート</button>`) + `</div>`
      + (r ? `<div class="muted small">${r.travel ? "<strong>移動時間</strong>として" : ""}${clock(r.start)} から記録中です。アプリを閉じても記録は続きます。作業内容はあとから直せます。</div>` : "");
    $("tcWork").addEventListener("input", (ev) => {
      const v = ev.target.value;
      const dd = load(d.id), rr = running(dd);
      if (rr) { rr.work = v; rr.updated = Date.now(); save(dd); } else CN().store.set("tcDraft:" + d.id, v);
    });
    $("tcOpenList").addEventListener("click", () => { CN().store.set("tcCase", d.id); CN().showView("tc"); });
    if (r) $("tcStop").addEventListener("click", () => stop(d.id));
    else { $("tcStart").addEventListener("click", () => start(d.id)); $("tcTravel").addEventListener("click", () => start(d.id, true)); }
    updateElapsed();
  }
  // 他の案件で記録中のものがあれば、入力欄の上に知らせる（止め忘れ防止）
  function renderOthers() {
    const box = $("tcOthers");
    if (!box) return;
    const cur = CN().getCurrent();
    const others = allRunning().filter((x) => x.d.id !== cur);
    box.hidden = !others.length;
    box.innerHTML = others.map(({ d, r }) => {
      const c = CN().findCase(d.id);
      return `<div>⏱ <strong>${esc(c ? CN().caseLabel(c) : d.id)}</strong> を ${clock(r.start)} から記録中 <button type="button" class="tc-stop small" data-stop="${esc(d.id)}">■ ストップ</button></div>`;
    }).join("");
    for (const b of box.querySelectorAll("[data-stop]")) b.addEventListener("click", () => stop(b.dataset.stop));
  }
  function updateElapsed() {
    const el = $("tcElapsed");
    if (!el) return;
    const d = load(CN().getCurrent()), r = running(d);
    if (!r) return;
    const s = Math.max(0, Math.floor((Date.now() - r.start) / 1000));
    el.textContent = `記録中 ${Math.floor(s / 3600)}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}`;
  }
  function startTick() {
    clearInterval(tick);
    if (!allRunning().length) return;
    tick = setInterval(() => { if (!document.hidden) { updateElapsed(); if (!$("view-tc").hidden) renderList(); } }, 1000);
  }
  function msg(t) { const el = $("draftState"); if (el) el.textContent = t; }

  function start(id, travel) {
    // 別の案件で記録中なら、そちらを止めてから始める（同時に2件は数えない）
    const stopped = [];
    for (const { d, r } of allRunning()) {
      if (d.id === id) return;
      r.end = Date.now(); r.updated = Date.now(); save(d);
      stopped.push(d.id);
    }
    const d = load(id);
    const work = ($("tcWork") && $("tcWork").value.trim()) || "";
    d.entries.push(Object.assign({ id: uid(), start: Date.now(), end: null, work, updated: Date.now() }, travel ? { travel: true } : {}));
    save(d);
    CN().store.del("tcDraft:" + id);
    onCase(id);
    msg((stopped.length ? `${stopped.join("、")} の記録を止めて、こちらの` : "タイムチャージの") + (travel ? "移動時間の記録を始めました。" : "記録を始めました。"));
  }
  function stop(id) {
    const d = load(id), r = running(d);
    if (!r) return;
    r.end = Date.now(); r.updated = Date.now();
    if (id === CN().getCurrent() && $("tcWork")) r.work = $("tcWork").value.trim();
    save(d);
    onCase(CN().getCurrent());
    if (!$("view-tc").hidden) render();
    msg(`記録しました: ${clock(r.start)}〜${clock(r.end)}（${hmLong(minutesOf(r))}）${r.work ? "" : "　作業内容は「記録を見る」から書き足せます。"}`);
  }
  function enable() {
    const id = CN().getCurrent();
    const d = load(id);
    d.settings.on = true; d.settings.updated = Date.now();
    save(d);
    onCase(id);
  }

  // ---------- タイムチャージタブ: 一覧・設定・Excel出力 ----------
  let range = { from: "", to: "" };
  function tcCases() {
    const ids = index().filter((id) => load(id).settings.on);
    const cur = CN().getCurrent();
    return ids.concat([]).sort().map((id) => ({ id, c: CN().findCase(id) })).concat(
      cur && !ids.includes(cur) && CN().findCase(cur) && !CN().findCase(cur).general ? [{ id: cur, c: CN().findCase(cur), off: true }] : []);
  }
  function render() {
    const root = $("tcView");
    if (!root || !CN()) return;
    const list = tcCases();
    let sel = CN().store.get("tcCase", null);
    if (!list.some((x) => x.id === sel)) sel = list.length ? list[0].id : null;
    if (!list.length) {
      root.innerHTML = `<h2>タイムチャージ</h2><p class="muted">まだタイムチャージの案件がありません。「入力」タブで案件を選び、下の「⏱ タイムチャージを使う」を押すと、その案件でスタート／ストップが使えるようになります。</p>`;
      return;
    }
    const d = load(sel), s = d.settings, g = global();
    root.innerHTML =
      `<div class="rv-row"><select id="tcCaseSel" aria-label="案件を選ぶ">${list.map((x) => `<option value="${esc(x.id)}"${x.id === sel ? " selected" : ""}>${esc(x.c ? CN().caseLabel(x.c) : x.id)}${x.off ? "（タイムチャージ未使用）" : ""}${running(load(x.id)) ? " ⏱記録中" : ""}</option>`).join("")}</select></div>`
      + (s.on ? "" : `<p><button type="button" class="primary" id="tcOn">この案件でタイムチャージを使う</button></p>`)
      + `<details class="tc-set"${hasRate(s) ? "" : " open"}><summary>この案件の設定（単価・端数処理・件名）</summary>
          <label>件名（明細の上に出ます）<input id="tcTitle" value="${esc(s.title)}" placeholder="${esc(defaultTitle(sel))}"></label>
          <label>単価（1時間あたり・税抜、円）<input id="tcRate" type="number" inputmode="numeric" min="0" step="1000" value="${s.rate || ""}" placeholder="例: 30000（空欄なら金額を出しません）"></label>
          <label>移動時間の単価（1時間あたり・税抜、円）<input id="tcTravelRate" type="number" inputmode="numeric" min="0" step="1000" value="${s.travelRate || ""}" placeholder="例: 15000（空欄なら上の単価と同じ）"></label>
          <div class="rv-row"><label>端数の単位<select id="tcUnit">${[1, 5, 6, 10, 15, 30].map((u) => `<option value="${u}"${+s.unit === u ? " selected" : ""}>${u === 1 ? "1分（端数処理なし）" : u + "分"}</option>`).join("")}</select></label>
            <label>端数の扱い<select id="tcRounding">${Object.entries(ROUNDING).map(([k, v]) => `<option value="${k}"${s.rounding === k ? " selected" : ""}>${v}</option>`).join("")}</select></label></div>
          <label class="tc-check"><input type="checkbox" id="tcTax"${s.tax ? " checked" : ""}> 消費税（10%）を加えた合計も出す</label>
          <label>差出人（全案件共通。例: ○○法律事務所　弁護士 高山○○）<input id="tcSender" value="${esc(g.sender)}" placeholder="空欄なら出しません"></label>
          ${s.on ? `<p><button type="button" class="ghost small" id="tcOff">この案件のタイムチャージをやめる（記録は残ります）</button></p>` : ""}
        </details>`
      + `<div class="rv-row tc-range"><span class="small">期間</span><input type="date" id="tcFrom" value="${range.from}"> 〜 <input type="date" id="tcTo" value="${range.to}">
          <button type="button" class="ghost small" data-r="this">今月</button><button type="button" class="ghost small" data-r="last">先月</button><button type="button" class="ghost small" data-r="all">すべて</button></div>`
      + `<div id="tcList"></div>`
      + `<div class="tc-actions"><button type="button" class="ghost" id="tcAdd">＋ 手で追加（押し忘れたとき）</button><button type="button" class="primary" id="tcExcel">Excelに出力</button></div>`
      + `<p class="muted small" id="tcState"></p>`;
    $("tcCaseSel").addEventListener("change", (e) => { CN().store.set("tcCase", e.target.value); render(); });
    if ($("tcOn")) $("tcOn").addEventListener("click", () => { const dd = load(sel); dd.settings.on = true; dd.settings.updated = Date.now(); save(dd); render(); onCase(CN().getCurrent()); });
    if ($("tcOff")) $("tcOff").addEventListener("click", () => { if (running(load(sel))) stop(sel); const dd = load(sel); dd.settings.on = false; dd.settings.updated = Date.now(); save(dd); render(); onCase(CN().getCurrent()); });
    const setS = (k, v) => { const dd = load(sel); dd.settings[k] = v; dd.settings.updated = Date.now(); save(dd); renderList(); };
    $("tcTitle").addEventListener("change", (e) => setS("title", e.target.value.trim()));
    $("tcRate").addEventListener("change", (e) => setS("rate", Math.max(0, Math.round(+e.target.value || 0))));
    $("tcTravelRate").addEventListener("change", (e) => setS("travelRate", Math.max(0, Math.round(+e.target.value || 0))));
    $("tcUnit").addEventListener("change", (e) => setS("unit", +e.target.value));
    $("tcRounding").addEventListener("change", (e) => setS("rounding", e.target.value));
    $("tcTax").addEventListener("change", (e) => setS("tax", e.target.checked));
    $("tcSender").addEventListener("change", (e) => { CN().store.set("tcGlobal", { sender: e.target.value.trim(), updated: Date.now(), dirty: true }); schedulePush(); });
    $("tcFrom").addEventListener("change", (e) => { range.from = e.target.value; renderList(); });
    $("tcTo").addEventListener("change", (e) => { range.to = e.target.value; renderList(); });
    for (const b of root.querySelectorAll("[data-r]")) b.addEventListener("click", () => { setRange(b.dataset.r); render(); });
    $("tcAdd").addEventListener("click", () => openEdit(sel, null));
    $("tcExcel").addEventListener("click", () => exportExcel(sel));
    renderList();
  }
  function setRange(r) {
    const n = new Date();
    if (r === "this") range = { from: ymd(new Date(n.getFullYear(), n.getMonth(), 1)), to: ymd(new Date(n.getFullYear(), n.getMonth() + 1, 0)) };
    else if (r === "last") range = { from: ymd(new Date(n.getFullYear(), n.getMonth() - 1, 1)), to: ymd(new Date(n.getFullYear(), n.getMonth(), 0)) };
    else range = { from: "", to: "" };
  }
  function defaultTitle(id) {
    const c = CN().findCase(id);
    if (!c) return id;
    return c.crime && !/（/.test(c.crime) ? `${c.crime}事件` : (c.client || id);
  }
  function inRange(d) {
    const f = parseYmd(range.from), t = parseYmd(range.to, true);
    return liveEntries(d).filter((e) => (f == null || e.start >= f) && (t == null || e.start <= t)).sort((a, b) => a.start - b.start);
  }
  function renderList() {
    const box = $("tcList");
    if (!box) return;
    const sel = $("tcCaseSel").value, d = load(sel), s = d.settings;
    const rows = inRange(d);
    if (!rows.length) { box.innerHTML = `<p class="muted">この期間の記録はありません。</p>`; return; }
    let tReal = 0, tBill = 0, tAmt = 0;
    const body = rows.map((e) => {
      const m = minutesOf(e), b = e.end ? billed(m, s) : 0, a = amountOf(b, s, e);
      if (e.end) { tReal += m; tBill += b; tAmt += a; }
      return `<tr><td><div class="tc-when">${dayStr(e.start).replace(/^\d+\//, "")}　${clock(e.start)}〜${e.end ? clock(e.end) : "<span class=\"tc-run\">記録中</span>"}</div>`
        + `<div>${e.travel ? '<span class="tc-badge">移動</span>' : ""}${esc(e.work) || '<span class="muted">（' + (e.travel ? "行き先なし" : "作業内容なし") + '）</span>'}</div></td><td class="num">${e.end ? hm(b) : ""}${e.end && b !== m ? `<span class="muted small">実${hm(m)}</span>` : ""}</td>`
        + (hasRate(s) ? `<td class="num">${e.end ? yen(a) : ""}</td>` : "")
        + `<td class="nw"><button type="button" class="ghost small" data-edit="${esc(e.id)}">直す</button></td></tr>`;
    }).join("");
    box.innerHTML = `<div class="tc-table"><table><thead><tr><th>日時・作業内容</th><th>時間</th>${hasRate(s) ? "<th>金額</th>" : ""}<th></th></tr></thead><tbody>${body}</tbody>`
      + `<tfoot><tr><th>合計（${rows.filter((e) => e.end).length}件）</th><th class="num">${hm(tBill)}</th>${hasRate(s) ? `<th class="num">${yen(tAmt)}</th>` : ""}<th></th></tr></tfoot></table></div>`
      + `<p class="muted small">時間は ${unitText(s)}。実際の合計は ${hmLong(tReal)}。${hasRate(s) ? `${rateText(s, true)}${s.tax ? `、消費税込み ${yen(tAmt + Math.floor(tAmt * 0.1))}` : ""}。` : "単価を入れると金額も出ます。"}</p>`;
    for (const b of box.querySelectorAll("[data-edit]")) b.addEventListener("click", () => openEdit(sel, b.dataset.edit));
  }

  // 記録を直す・手で足す
  function openEdit(caseId, entryId) {
    const d = load(caseId);
    const e = entryId ? d.entries.find((x) => x.id === entryId) : null;
    const dlg = $("tcDialog"), f = $("tcForm");
    const st = e ? new Date(e.start) : new Date(Date.now() - 3600e3);
    const en = e && e.end ? new Date(e.end) : e ? null : new Date();
    f.day.value = ymd(st);
    f.start.value = `${pad(st.getHours())}:${pad(st.getMinutes())}`;
    f.end.value = en ? `${pad(en.getHours())}:${pad(en.getMinutes())}` : "";
    f.work.value = e ? e.work || "" : "";
    f.travel.checked = !!(e && e.travel);
    $("tcDlgTitle").textContent = e ? "記録を直す" : "記録を手で追加";
    $("tcDelete").hidden = !e;
    $("tcDlgNote").textContent = e && !e.end ? "記録中です。終了を空のままにすると記録を続けます。" : "";
    dlg.dataset.case = caseId; dlg.dataset.entry = entryId || "";
    dlg.showModal();
  }
  function saveEdit() {
    const dlg = $("tcDialog"), f = $("tcForm");
    const d = load(dlg.dataset.case);
    const [y, mo, da] = f.day.value.split("-").map(Number);
    const at = (hhmm) => { const [h, m] = hhmm.split(":").map(Number); return new Date(y, mo - 1, da, h, m).getTime(); };
    if (!f.day.value || !f.start.value) return false;
    const start = at(f.start.value);
    let end = f.end.value ? at(f.end.value) : null;
    if (end != null && end <= start) end += 864e5; // 日をまたいだ作業
    let e = dlg.dataset.entry ? d.entries.find((x) => x.id === dlg.dataset.entry) : null;
    if (!e) { if (end == null) return false; e = { id: uid() }; d.entries.push(e); }
    Object.assign(e, { start, end, work: f.work.value.trim(), updated: Date.now() });
    if (f.travel.checked) e.travel = true; else delete e.travel;
    save(d);
    return true;
  }

  // ---------- Excel（.xlsx）を作る ----------
  // .xlsx は決まった形のXMLをzipにまとめたもの。ここで直接組み立てる（外部の部品なし・オフライン可）
  const xml = (s) => String(s == null ? "" : s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c])).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "");
  // Excelの日付は1900年起点の通し日数、時刻は1日を1とした割合（分単位でずれないように分から計算する）
  const dayNo = (t) => { const d = new Date(t); return Math.round((Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) - Date.UTC(1899, 11, 30)) / 864e5); };
  const timeOf = (t) => { const d = new Date(t); return (d.getHours() * 60 + d.getMinutes()) / 1440; };
  const col = (i) => String.fromCharCode(65 + i);

  function buildSheet(d, rows, opts) {
    const s = d.settings, hasAmt = hasRate(s);
    const cols = hasAmt ? 7 : 6; // No 日付 開始 終了 作業内容 時間 (金額)
    const last = col(cols - 1);
    const out = []; const merges = [];
    const row = (r, cells, ht) => out.push(`<row r="${r}"${ht ? ` ht="${ht}" customHeight="1"` : ""}>${cells.join("")}</row>`);
    const str = (ref, v, st) => `<c r="${ref}" t="inlineStr" s="${st}"><is><t xml:space="preserve">${xml(v)}</t></is></c>`;
    const num = (ref, v, st) => `<c r="${ref}" s="${st}"><v>${v}</v></c>`;
    const fml = (ref, f, v, st) => `<c r="${ref}" s="${st}"><f>${xml(f)}</f><v>${v}</v></c>`;
    const blank = (ref, st) => `<c r="${ref}" s="${st}"/>`;
    let r = 1;
    row(r, [str("A1", "タイムチャージ明細書", 1)], 28); merges.push(`A1:${last}1`); r += 2;
    row(r, [str(`A${r}`, opts.client ? `${opts.client}　様` : "", 13), str(`${last}${r}`, `作成日　${opts.today}`, 12)]); merges.push(`A${r}:D${r}`); r++;
    row(r, [str(`A${r}`, `件名：${opts.title}`, 0)]); merges.push(`A${r}:${col(cols - 2)}${r}`); r++;
    row(r, [str(`A${r}`, `期間：${opts.period}`, 0)]); merges.push(`A${r}:${col(cols - 2)}${r}`); r++;
    row(r, [str(`A${r}`, `時間の計算：${unitText(s)}${hasAmt ? "　" + rateText(s) : ""}`, 0)]); merges.push(`A${r}:${last}${r}`); r++;
    if (opts.sender) { row(r, [str(`${last}${r}`, opts.sender, 12)]); r++; }
    r++;
    const head = ["No.", "日付", "開始", "終了", "作業内容", "時間"].concat(hasAmt ? ["金額（税抜）"] : []);
    row(r, head.map((h, i) => str(`${col(i)}${r}`, h, 2)), 22);
    const first = r + 1;
    let tB = 0, tA = 0;
    rows.forEach((e, i) => {
      r++;
      const b = billed(minutesOf(e), s), a = amountOf(b, s, e);
      tB += b; tA += a;
      const lines = Math.max(1, Math.ceil(workText(e).length / 28));
      const cells = [num(`A${r}`, i + 1, 11), num(`B${r}`, dayNo(e.start), 4), num(`C${r}`, timeOf(e.start), 5), num(`D${r}`, timeOf(e.end), 5),
        str(`E${r}`, workText(e), 3), num(`F${r}`, b / 1440, 6)];
      if (hasAmt) cells.push(fml(`G${r}`, `ROUND(F${r}*24*${rateOf(e, s)},0)`, a, 7));
      row(r, cells, lines > 1 ? Math.min(409, 18 * lines) : 0);
    });
    if (!rows.length) { r++; row(r, [str(`A${r}`, "（この期間の記録はありません）", 3)].concat([1, 2, 3, 4, 5].concat(hasAmt ? [6] : []).map((i) => blank(`${col(i)}${r}`, 3)))); merges.push(`A${r}:${last}${r}`); }
    const lastRow = r;
    r++;
    const tot = [str(`A${r}`, "合計", 8)].concat([1, 2, 3, 4].map((i) => blank(`${col(i)}${r}`, 8)));
    tot.push(rows.length ? fml(`F${r}`, `SUM(F${first}:F${lastRow})`, tB / 1440, 9) : num(`F${r}`, 0, 9));
    if (hasAmt) tot.push(rows.length ? fml(`G${r}`, `SUM(G${first}:G${lastRow})`, tA, 10) : num(`G${r}`, 0, 10));
    row(r, tot, 22); merges.push(`A${r}:E${r}`);
    const totRow = r;
    if (hasAmt && s.tax) {
      const tax = Math.floor(tA * 0.1);
      r++; row(r, [str(`E${r}`, "消費税（10%）", 14), fml(`G${r}`, `ROUNDDOWN(G${totRow}*0.1,0)`, tax, 7)]); merges.push(`E${r}:F${r}`);
      r++; row(r, [str(`E${r}`, "合計（税込）", 8), blank(`F${r}`, 8), fml(`G${r}`, `G${totRow}+G${r - 1}`, tA + tax, 10)], 22); merges.push(`E${r}:F${r}`);
    }
    const widths = [5, 14, 7, 7, 46, 9].concat(hasAmt ? [14] : []);
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<sheetPr><pageSetUpPr fitToPage="1"/></sheetPr>
<sheetViews><sheetView workbookViewId="0" showGridLines="0"/></sheetViews>
<sheetFormatPr defaultRowHeight="18"/>
<cols>${widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join("")}</cols>
<sheetData>${out.join("")}</sheetData>
<mergeCells count="${merges.length}">${merges.map((m) => `<mergeCell ref="${m}"/>`).join("")}</mergeCells>
<printOptions horizontalCentered="1"/>
<pageMargins left="0.6" right="0.6" top="0.75" bottom="0.75" header="0.3" footer="0.3"/>
<pageSetup paperSize="9" orientation="portrait" fitToWidth="1" fitToHeight="0"/>
<headerFooter><oddFooter>&amp;C&amp;P / &amp;N</oddFooter></headerFooter>
</worksheet>`;
  }

  const STYLES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<numFmts count="4"><numFmt numFmtId="164" formatCode="[$-411]yyyy/m/d(aaa)"/><numFmt numFmtId="165" formatCode="h:mm"/><numFmt numFmtId="166" formatCode="[h]:mm"/><numFmt numFmtId="167" formatCode="&quot;¥&quot;#,##0"/></numFmts>
<fonts count="3"><font><sz val="11"/><name val="游ゴシック"/><family val="3"/><charset val="128"/></font><font><b/><sz val="11"/><name val="游ゴシック"/><family val="3"/><charset val="128"/></font><font><b/><sz val="16"/><name val="游ゴシック"/><family val="3"/><charset val="128"/></font></fonts>
<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFE8EEF6"/><bgColor indexed="64"/></patternFill></fill></fills>
<borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border><border><left style="thin"><color rgb="FF808080"/></left><right style="thin"><color rgb="FF808080"/></right><top style="thin"><color rgb="FF808080"/></top><bottom style="thin"><color rgb="FF808080"/></bottom><diagonal/></border></borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="15">
<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
<xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyFont="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
<xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>
<xf numFmtId="164" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="top"/></xf>
<xf numFmtId="165" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="top"/></xf>
<xf numFmtId="166" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="top"/></xf>
<xf numFmtId="167" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="top"/></xf>
<xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
<xf numFmtId="166" fontId="1" fillId="2" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>
<xf numFmtId="167" fontId="1" fillId="2" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>
<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="top"/></xf>
<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment horizontal="right"/></xf>
<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>
<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
</cellXfs>
<cellStyles count="1"><cellStyle name="標準" xfId="0" builtinId="0"/></cellStyles>
</styleSheet>`;

  function buildXlsx(sheetXml, sheetName) {
    const files = {
      "[Content_Types].xml": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`,
      "_rels/.rels": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
      "xl/workbook.xml": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="${xml(sheetName)}" sheetId="1" r:id="rId1"/></sheets><calcPr calcId="0" fullCalcOnLoad="1"/></workbook>`,
      "xl/_rels/workbook.xml.rels": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`,
      "xl/worksheets/sheet1.xml": sheetXml,
      "xl/styles.xml": STYLES,
    };
    return zip(files);
  }

  // 圧縮なしのzip（Excelはこれで開ける）
  const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
  const crc32 = (b) => { let c = 0xffffffff; for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  function zip(files) {
    const enc = new TextEncoder(), parts = [], central = [];
    let offset = 0;
    const now = new Date();
    const dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
    const dosDate = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
    for (const [name, text] of Object.entries(files)) {
      const nb = enc.encode(name), data = enc.encode(text), crc = crc32(data);
      const h = new DataView(new ArrayBuffer(30));
      h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, 0x0800, true); h.setUint16(8, 0, true);
      h.setUint16(10, dosTime, true); h.setUint16(12, dosDate, true); h.setUint32(14, crc, true);
      h.setUint32(18, data.length, true); h.setUint32(22, data.length, true); h.setUint16(26, nb.length, true); h.setUint16(28, 0, true);
      parts.push(new Uint8Array(h.buffer), nb, data);
      const c = new DataView(new ArrayBuffer(46));
      c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint16(8, 0x0800, true); c.setUint16(10, 0, true);
      c.setUint16(12, dosTime, true); c.setUint16(14, dosDate, true); c.setUint32(16, crc, true);
      c.setUint32(20, data.length, true); c.setUint32(24, data.length, true); c.setUint16(28, nb.length, true);
      c.setUint32(42, offset, true);
      central.push(new Uint8Array(c.buffer), nb);
      offset += 30 + nb.length + data.length;
    }
    const csize = central.reduce((a, b) => a + b.length, 0);
    const e = new DataView(new ArrayBuffer(22));
    e.setUint32(0, 0x06054b50, true); e.setUint16(8, Object.keys(files).length, true); e.setUint16(10, Object.keys(files).length, true);
    e.setUint32(12, csize, true); e.setUint32(16, offset, true);
    return new Blob([...parts, ...central, new Uint8Array(e.buffer)], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
  }

  function exportExcel(caseId) {
    const d = load(caseId), c = CN().findCase(caseId);
    // 1分に満たない記録（押し間違いなど）は明細に入れない
    const rows = inRange(d).filter((e) => e.end && minutesOf(e) > 0);
    const running = inRange(d).some((e) => !e.end);
    const now = new Date();
    const fmtD = (t) => { const x = new Date(t); return `${x.getFullYear()}年${x.getMonth() + 1}月${x.getDate()}日`; };
    const from = range.from ? parseYmd(range.from) : rows.length ? rows[0].start : null;
    const to = range.to ? parseYmd(range.to, true) : rows.length ? rows[rows.length - 1].start : null;
    const opts = {
      client: c && c.client ? c.client : "",
      title: d.settings.title || defaultTitle(caseId),
      period: from != null ? `${fmtD(from)} 〜 ${fmtD(to)}` : "（記録なし）",
      today: fmtD(now),
      sender: global().sender,
    };
    const blob = buildXlsx(buildSheet(d, rows, opts), "明細");
    const ym = from != null ? (() => { const a = new Date(from), b = new Date(to); const s = `${a.getFullYear()}${pad(a.getMonth() + 1)}`, t = `${b.getFullYear()}${pad(b.getMonth() + 1)}`; return s === t ? s : `${s}-${t}`; })() : ymd(now).replace(/-/g, "");
    const name = `タイムチャージ明細_${caseId}${opts.client ? "_" + opts.client.replace(/[\\/:*?"<>|\s]/g, "") : ""}_${ym}.xlsx`;
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob); a.download = name;
    document.body.append(a); a.click();
    setTimeout(() => a.remove(), 1000);
    setTimeout(() => URL.revokeObjectURL(a.href), 60e3);
    $("tcState").textContent = `「${name}」を作りました（${rows.length}件）。${running ? "記録中の作業は入れていません。" : ""}`;
  }

  // ---------- 起動 ----------
  function init() {
    $("tcEnable").addEventListener("click", enable);
    $("tcForm").addEventListener("submit", (ev) => {
      if (!ev.submitter || ev.submitter.value !== "ok") return;
      if (!saveEdit()) { ev.preventDefault(); $("tcDlgNote").textContent = "日付と開始・終了の時刻を入れてください。"; return; }
      render(); onCase(CN().getCurrent());
    });
    $("tcCancel").addEventListener("click", () => $("tcDialog").close());
    $("tcDelete").addEventListener("click", () => {
      const dlg = $("tcDialog"), d = load(dlg.dataset.case), e = d.entries.find((x) => x.id === dlg.dataset.entry);
      if (e) { e.deleted = true; e.updated = Date.now(); save(d); }
      dlg.close(); render(); onCase(CN().getCurrent());
    });
    setRange("this");
    window.addEventListener("online", () => schedulePush());
    document.addEventListener("visibilitychange", () => { if (!document.hidden) { onCase(CN().getCurrent()); if (!$("view-tc").hidden) render(); } });
    window.addEventListener("storage", (e) => { if (e.key && e.key.startsWith("cn:tc:")) { onCase(CN().getCurrent()); if (!$("view-tc").hidden) render(); } });
  }

  window.TC = { init, onCase, render, sync, push, _test: { billed, buildSheet, buildXlsx, merge } };
})();
