(() => {
  'use strict';

  // ---------- 小工具 ----------
  const $ = (sel, root = document) => root.querySelector(sel);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const uid = (n = 10) => {
    const abc = 'abcdefghijkmnpqrstuvwxyz23456789';
    return Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => abc[b % abc.length]).join('');
  };
  const hhmm = (t) => new Date(t).toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit', hour12: false });
  const getPath = (obj, path) => path.split('/').reduce((o, k) => (o == null ? undefined : o[k]), obj);
  const applyPaths = (obj, updates) => {
    for (const [path, val] of Object.entries(updates)) {
      const segs = path.split('/');
      let o = obj;
      for (let i = 0; i < segs.length - 1; i++) o = o[segs[i]] ??= {};
      if (val === null) delete o[segs.at(-1)];
      else o[segs.at(-1)] = val;
    }
  };

  const DEFAULT_CATS = [
    ['中央及地方首長', 100], ['民意代表', 90], ['教育主管機關', 80], ['友校校長', 70],
    ['家長會', 60], ['社區及民間團體', 50], ['校友及其他', 40],
  ];
  const NEW_MS = 90 * 1000; // 報到後多久內標示「剛到」

  // ---------- 資料層：示範模式（本機）與 Firebase ----------
  class LocalStore {
    constructor() {
      this.sub = null;
      this.ch = 'BroadcastChannel' in window ? new BroadcastChannel('vip-checkin') : null;
      if (this.ch) this.ch.onmessage = (e) => this.notify(e.data);
      window.addEventListener('storage', (e) => { if (e.key?.startsWith('vip:event:')) this.notify(e.key.slice(10)); });
    }
    read(id) { try { return JSON.parse(localStorage.getItem('vip:event:' + id)); } catch { return null; } }
    notify(id) { if (this.sub?.id === id) this.sub.cb(this.read(id)); }
    subscribe(id, cb) { this.sub = { id, cb }; cb(this.read(id)); return () => { this.sub = null; }; }
    update(id, updates) {
      const data = this.read(id) || {};
      applyPaths(data, updates);
      localStorage.setItem('vip:event:' + id, JSON.stringify(data));
      this.ch?.postMessage(id);
      this.notify(id);
      return Promise.resolve();
    }
    onConnection(cb) { cb(true); }
  }

  class FirebaseStore {
    constructor(db) { this.db = db; }
    subscribe(id, cb) {
      const ref = this.db.ref('events/' + id);
      const h = ref.on('value', (s) => cb(s.val()), () => cb(null));
      return () => ref.off('value', h);
    }
    update(id, updates) { return this.db.ref('events/' + id).update(updates); }
    onConnection(cb) { this.db.ref('.info/connected').on('value', (s) => cb(!!s.val())); }
  }

  // 校內網路模式：資料存在執行 server.py 的那台電腦
  class ServerStore {
    subscribe(id, cb) {
      const es = new EventSource('api/events/' + id + '/stream');
      es.onmessage = (e) => cb(JSON.parse(e.data));
      es.onopen = () => this.conn?.(true);
      es.onerror = () => this.conn?.(false); // 瀏覽器會自動重新連線，連上後伺服器會補送最新資料
      return () => es.close();
    }
    update(id, updates) {
      return fetch('api/events/' + id, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(updates) })
        .then((r) => { if (!r.ok) throw new Error('HTTP ' + r.status); });
    }
    onConnection(cb) { this.conn = cb; cb(true); }
  }

  const loadScript = (src) => new Promise((ok, fail) => {
    const s = document.createElement('script');
    s.src = src; s.onload = ok; s.onerror = () => fail(new Error('無法載入 ' + src));
    document.head.append(s);
  });

  let store, mode = 'local', online = true, initError = '';

  async function initStore() {
    const cfg = window.FIREBASE_CONFIG;
    if (cfg?.databaseURL) {
      try {
        const v = 'https://www.gstatic.com/firebasejs/10.12.2/';
        await loadScript(v + 'firebase-app-compat.js');
        await loadScript(v + 'firebase-database-compat.js');
        store = new FirebaseStore(firebase.initializeApp(cfg).database());
        mode = 'firebase';
      } catch (e) {
        initError = 'Firebase 連線設定失敗，暫時以示範模式執行。';
        console.error(e);
      }
    }
    if (!store) {
      try {
        const r = await fetch('api/ping', { cache: 'no-store' });
        if (r.ok && (await r.json()).ok) { store = new ServerStore(); mode = 'server'; }
      } catch { /* 沒有本機伺服器，使用示範模式 */ }
    }
    store ??= new LocalStore();
    store.onConnection((ok) => { online = ok; paintConn(); });
  }

  // ---------- 狀態 ----------
  let cur = null;        // { id, view, data, loaded }
  let unsub = null;
  let shellKey = '';
  const ui = { q: '', filter: 'all', seen: null };

  const recent = {
    all() { try { return JSON.parse(localStorage.getItem('vip:recent')) || []; } catch { return []; } },
    add(id, name) {
      const list = [{ id, name }, ...this.all().filter((e) => e.id !== id)].slice(0, 20);
      localStorage.setItem('vip:recent', JSON.stringify(list));
    },
  };

  const guestsOf = (d) => Object.entries(d.guests || {}).map(([id, g]) => ({ id, ...g }));
  const catsOf = (d) => Object.entries(d.categories || {}).map(([id, c]) => ({ id, ...c })).sort((a, b) => b.weight - a.weight);
  const catName = (d, g) => d.categories?.[g.cat]?.name || '未分類';
  const weightOf = (d, g) => g.weight ?? d.categories?.[g.cat]?.weight ?? 0;
  const rank = (d) => (a, b) =>
    weightOf(d, b) - weightOf(d, a) ||
    (a.checkedInAt || Infinity) - (b.checkedInAt || Infinity) ||
    a.name.localeCompare(b.name, 'zh-Hant');

  const upd = (updates) => store.update(cur.id, updates).catch((e) => { console.error(e); toast('儲存失敗，請檢查網路連線'); });
  function updUndo(updates, msg) {
    const id = cur.id, prev = {};
    for (const p in updates) {
      const v = getPath(cur.data, p);
      prev[p] = v === undefined ? null : JSON.parse(JSON.stringify(v));
    }
    upd(updates);
    toast(msg, () => store.update(id, prev).catch(() => toast('復原失敗，請檢查網路連線')));
  }

  // ---------- 提示與對話框 ----------
  let toastTimer;
  function toast(msg, undo) {
    const el = $('#toast');
    el.innerHTML = `<span>${esc(msg)}</span>${undo ? '<button type="button">復原</button>' : ''}`;
    el.hidden = false;
    if (undo) $('button', el).onclick = () => { undo(); el.hidden = true; };
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, undo ? 6000 : 3000);
  }

  function openDialog(html, onSubmit) {
    const dlg = $('#dlg');
    dlg.innerHTML = `<form method="dialog">${html}</form>`;
    $('form', dlg).onsubmit = (e) => {
      e.preventDefault();
      const fd = Object.fromEntries(new FormData(e.target));
      if (onSubmit(fd, e.submitter?.value) !== false) dlg.close();
    };
    dlg.showModal();
  }

  function guestDialog(id) {
    const d = cur.data, g = id ? d.guests[id] : {}, atDesk = cur.view === 'desk';
    const opts = catsOf(d).map((c) => `<option value="${c.id}" ${c.id === g.cat ? 'selected' : ''}>${esc(c.name)}（${c.weight}）</option>`).join('');
    openDialog(`
      <h3>${id ? '編輯貴賓' : atDesk ? '新增臨時貴賓' : '新增貴賓'}</h3>
      <label>姓名</label><input class="field" name="name" required value="${esc(g.name)}" autocomplete="off">
      <div class="two">
        <div><label>職稱</label><input class="field" name="title" value="${esc(g.title)}" autocomplete="off"></div>
        <div><label>單位</label><input class="field" name="org" value="${esc(g.org)}" autocomplete="off"></div>
      </div>
      <div class="two">
        <div><label>類別</label><select class="field" name="cat">${opts}<option value="" ${g.cat ? '' : id ? 'selected' : ''}>未分類</option></select></div>
        <div><label>個別權重（留空＝依類別）</label><input class="field" name="weight" type="number" inputmode="numeric" value="${esc(g.weight)}"></div>
      </div>
      <label>備註</label><input class="field" name="note" value="${esc(g.note)}" autocomplete="off">
      ${!id && atDesk ? '<label class="tick-row"><input type="checkbox" name="checkin" checked> 立即報到</label>' : ''}
      <div class="foot">
        ${id ? '<button class="btn danger left" value="delete" formnovalidate>刪除</button>' : ''}
        <button class="btn ghost" type="button" data-act="closeDlg">取消</button>
        <button class="btn primary" value="save">儲存</button>
      </div>`,
    (fd, action) => {
      if (action === 'delete') { updUndo({ ['guests/' + id]: null }, `已刪除 ${g.name}`); return; }
      const name = fd.name.trim();
      if (!name) return false;
      const fields = { name, title: fd.title.trim(), org: fd.org.trim(), cat: fd.cat || null, note: fd.note.trim(), weight: fd.weight === '' ? null : Number(fd.weight) };
      if (id) {
        upd(Object.fromEntries(Object.entries(fields).map(([k, v]) => [`guests/${id}/${k}`, v])));
      } else {
        const guest = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== null));
        guest.createdAt = Date.now();
        if (fd.checkin) guest.checkedInAt = Date.now();
        upd({ ['guests/' + uid()]: guest });
        toast(fd.checkin ? `${name} 已新增並報到` : `已新增 ${name}`);
      }
    });
  }

  function proxyDialog(id) {
    const g = cur.data.guests[id];
    openDialog(`
      <h3>代理出席</h3>
      <p class="muted small">代理 ${esc(g.org)} ${esc(g.name)} ${esc(g.title)} 出席</p>
      <label>代理人（姓名與職稱）</label>
      <input class="field" name="proxy" value="${esc(g.proxy)}" placeholder="例：陳美玲 主任" autocomplete="off">
      <div class="foot">
        ${g.proxy ? '<button class="btn danger left" value="clear">取消代理</button>' : ''}
        <button class="btn ghost" type="button" data-act="closeDlg">取消</button>
        <button class="btn primary" value="save">代理報到</button>
      </div>`,
    (fd, action) => {
      if (action === 'clear') { upd({ [`guests/${id}/proxy`]: null }); return; }
      const proxy = fd.proxy.trim();
      if (!proxy) return false;
      updUndo({ [`guests/${id}/proxy`]: proxy, [`guests/${id}/checkedInAt`]: g.checkedInAt || Date.now() }, `${proxy} 代理 ${g.name} 報到`);
    });
  }

  // ---------- 匯入 ----------
  function parseTable(text) {
    const delim = text.includes('\t') ? '\t' : ',';
    const rows = [];
    let row = [], cell = '', quoted = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (quoted) {
        if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else quoted = false; }
        else cell += c;
      } else if (c === '"' && cell === '') quoted = true;
      else if (c === delim) { row.push(cell); cell = ''; }
      else if (c === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
      else if (c !== '\r') cell += c;
    }
    row.push(cell); rows.push(row);
    return rows.map((r) => r.map((s) => s.trim())).filter((r) => r.some(Boolean));
  }

  function rowsToGuests(rows) {
    const heads = { name: ['姓名', '貴賓', '名字'], title: ['職稱', '頭銜'], org: ['單位', '機關'], cat: ['類別', '分類'], weight: ['權重'], note: ['備註'] };
    let map = { name: 0, title: 1, org: 2, cat: 3, weight: 4, note: 5 };
    const first = rows[0] || [];
    if (first.some((c) => heads.name.includes(c))) {
      map = {};
      for (const k in heads) {
        const i = first.findIndex((c) => heads[k].some((h) => c.includes(h)));
        if (i >= 0) map[k] = i;
      }
      rows = rows.slice(1);
    }
    const at = (r, k) => (map[k] === undefined ? '' : r[map[k]] || '');
    return rows.map((r) => ({ name: at(r, 'name'), title: at(r, 'title'), org: at(r, 'org'), cat: at(r, 'cat'), weight: at(r, 'weight'), note: at(r, 'note') })).filter((g) => g.name);
  }

  function importGuests(text) {
    const list = rowsToGuests(parseTable(text));
    if (!list.length) { toast('沒有讀到任何貴賓，請確認第一欄是姓名'); return false; }
    const d = cur.data, updates = {};
    const catIds = Object.fromEntries(catsOf(d).map((c) => [c.name, c.id]));
    const exists = new Set(guestsOf(d).map((g) => g.name + '|' + (g.org || '')));
    let added = 0, skipped = 0, newCats = 0;
    for (const g of list) {
      const key = g.name + '|' + g.org;
      if (exists.has(key)) { skipped++; continue; }
      exists.add(key);
      const guest = { name: g.name, title: g.title, org: g.org, note: g.note, createdAt: Date.now() };
      if (g.cat) {
        if (!catIds[g.cat]) { catIds[g.cat] = uid(6); updates['categories/' + catIds[g.cat]] = { name: g.cat, weight: 50 }; newCats++; }
        guest.cat = catIds[g.cat];
      }
      const w = Number(g.weight);
      if (g.weight !== '' && Number.isFinite(w)) guest.weight = w;
      updates['guests/' + uid()] = guest;
      added++;
    }
    if (added) upd(updates);
    toast(`匯入 ${added} 位` + (skipped ? `，略過重複 ${skipped} 位` : '') + (newCats ? `，新增 ${newCats} 個類別（權重預設 50）` : ''));
    return added > 0;
  }

  async function readFileText(file) {
    const buf = await file.arrayBuffer();
    try { return new TextDecoder('utf-8', { fatal: true }).decode(buf); }
    catch { return new TextDecoder('big5').decode(buf); } // Excel 另存的 CSV 常是 Big5
  }

  // ---------- 畫面 ----------
  const app = $('#app');

  function paintConn() {
    const el = $('#conn');
    if (!el) return;
    if (mode === 'local') { el.className = 'conn'; el.textContent = '示範模式（僅本機）'; }
    else if (online) { el.className = 'conn on'; el.textContent = mode === 'server' ? '即時同步中（校內網路）' : '即時同步中'; }
    else { el.className = 'conn off'; el.textContent = mode === 'server' ? '連線中斷，重新連線中…' : '離線中，恢復後自動同步'; }
  }

  function topBar() {
    const tab = (v, label) => `<a href="#/e/${cur.id}/${v}" class="${cur.view === v ? 'on' : ''}">${label}</a>`;
    return `<header class="top">
      <a class="home" href="#" aria-label="回首頁">‹</a>
      <div class="ev"><div class="ev-name" id="evName"></div><div class="conn" id="conn"></div></div>
      <nav class="tabs">${tab('desk', '報到處')}${tab('stage', '校長')}${tab('setup', '設定')}</nav>
    </header>`;
  }

  function renderHome() {
    const list = recent.all();
    app.innerHTML = `<div class="wrap">
      <div class="hero"><h1>貴賓報到</h1><p>報到處登記，校長的平板即時看到該介紹誰。</p></div>
      ${initError ? `<div class="banner">${esc(initError)}</div>` : ''}
      ${mode === 'local' ? '<div class="banner">目前是示範模式：資料只存在這台裝置，無法跨平板同步。設定 Firebase 後即可多台即時同步（見 README）。</div>' : ''}
      <div class="panel">
        <h2>建立新活動</h2><p class="hint">例如：113 學年度校慶典禮</p>
        <form class="row" id="newEvent">
          <input class="field grow" name="name" placeholder="活動名稱" required autocomplete="off">
          <button class="btn primary">建立</button>
        </form>
        <p style="margin-top:12px"><button class="btn sm ghost" data-act="demo">建立含範例名單的活動</button></p>
      </div>
      ${list.length ? `<div class="panel"><h2>這台裝置開過的活動</h2><p class="hint"></p>
        <ul class="ev-list">${list.map((e) => `<li><a href="#/e/${e.id}/desk">${esc(e.name || '未命名活動')}<span>›</span></a></li>`).join('')}</ul></div>` : ''}
    </div>`;
  }

  function createEvent(name, demo) {
    const id = uid(12);
    const categories = {}, ids = [];
    DEFAULT_CATS.forEach(([n, w], i) => { ids.push('c' + i); categories['c' + i] = { name: n, weight: w }; });
    const data = { name, createdAt: Date.now(), categories };
    if (demo) {
      const now = Date.now(), G = (name, title, org, cat, extra = {}) => ({ name, title, org, cat: ids[cat], createdAt: now, ...extra });
      data.guests = Object.fromEntries([
        G('林志明', '市長', '○○市政府', 0),
        G('王大明', '議員', '○○市議會', 1, { checkedInAt: now - 600000 }),
        G('陳淑芬', '立法委員', '立法院', 1, { checkedInAt: now - 300000, proxy: '張家豪 主任' }),
        G('李文雄', '局長', '○○市政府教育局', 2),
        G('黃美惠', '校長', '○○國民中學', 3, { checkedInAt: now - 480000, introducedAt: now - 120000 }),
        G('吳建宏', '校長', '○○國民小學', 3),
        G('劉雅婷', '會長', '本校家長會', 4, { checkedInAt: now - 900000 }),
        G('蔡明哲', '里長', '○○里辦公處', 5),
        G('許志偉', '理事長', '本校校友會', 6),
      ].map((g) => [uid(), g]));
    }
    store.update(id, data).then(() => { location.hash = `#/e/${id}/${demo ? 'desk' : 'setup'}`; })
      .catch((e) => { console.error(e); toast('建立失敗，請檢查網路連線'); });
  }

  // 報到處
  function deskShell() {
    return `<div class="wrap">
      <div class="toolbar">
        <input class="field" id="q" type="search" placeholder="搜尋姓名、單位、職稱…" value="${esc(ui.q)}" autocomplete="off">
        <button class="btn primary" data-act="addGuest">＋ 臨時貴賓</button>
      </div>
      <div class="filters" id="filters"></div>
      <ul class="list" id="list"></ul>
    </div>`;
  }
  function renderDesk() {
    const d = cur.data, all = guestsOf(d).sort(rank(d));
    const here = all.filter((g) => g.checkedInAt).length;
    const f = (k, label, n) => `<button data-act="filter" data-k="${k}" class="${ui.filter === k ? 'on' : ''}">${label}<b>${n}</b></button>`;
    $('#filters').innerHTML = f('all', '全部', all.length) + f('todo', '未到', all.length - here) + f('here', '已到', here);

    const q = ui.q.trim().toLowerCase();
    const shown = all.filter((g) =>
      (ui.filter === 'all' || (ui.filter === 'here') === !!g.checkedInAt) &&
      (!q || [g.name, g.org, g.title, g.proxy].some((s) => (s || '').toLowerCase().includes(q))));
    $('#list').innerHTML = shown.length ? shown.map((g) => `
      <li class="guest ${g.checkedInAt ? 'here' : ''}">
        <button class="info" data-act="editGuest" data-id="${g.id}">
          <div class="nm">${esc(g.name)}<em>${esc(g.title)}</em></div>
          <div class="sub"><span>${esc(g.org)}</span><span class="chip">${esc(catName(d, g))}</span></div>
          ${g.proxy ? `<div class="proxy">代理：${esc(g.proxy)}</div>` : ''}
        </button>
        <div class="acts">
          <button class="btn sm ghost" data-act="proxy" data-id="${g.id}">代理</button>
          <button class="btn check ${g.checkedInAt ? 'done' : 'primary'}" data-act="toggleCheck" data-id="${g.id}">${g.checkedInAt ? '✓ ' + hhmm(g.checkedInAt) : '報到'}</button>
        </div>
      </li>`).join('')
      : `<li class="empty">${all.length ? '沒有符合的貴賓，可按「＋ 臨時貴賓」新增' : '尚未建立名單，請到「設定」匯入或新增'}</li>`;
  }

  // 校長
  function stageShell() {
    ui.seen = null;
    return `<div class="wrap">
      <div class="stage-sum" id="sum"></div>
      <div class="cards" id="pending"></div>
      <div id="done"></div>
    </div>`;
  }
  function renderStage() {
    const d = cur.data, all = guestsOf(d), here = all.filter((g) => g.checkedInAt).sort(rank(d));
    const pending = here.filter((g) => !g.introducedAt);
    const done = here.filter((g) => g.introducedAt).sort((a, b) => b.introducedAt - a.introducedAt);
    const now = Date.now();

    $('#sum').innerHTML = `<div class="big">待介紹 <span>${pending.length}</span> 位</div>
      <div class="muted">已介紹 ${done.length}　·　已報到 ${here.length} / ${all.length}</div>`;

    $('#pending').innerHTML = pending.length ? pending.map((g, i) => {
      const fresh = now - g.checkedInAt < NEW_MS, enter = ui.seen && !ui.seen.has(g.id);
      const who = `${esc(g.name)}<em>${esc(g.title)}</em>`;
      return `<button class="card ${fresh ? 'new' : ''} ${enter ? 'enter' : ''}" data-act="intro" data-id="${g.id}">
        <span class="no">${i + 1}</span>
        <span class="body">
          <span class="org">${esc(g.org)}</span>
          <span class="nm">${g.proxy ? esc(g.proxy) : who}</span>
          ${g.proxy ? `<span class="proxy">代理 ${esc(g.name)} ${esc(g.title)}</span>` : ''}
          ${g.note ? `<span class="note">${esc(g.note)}</span>` : ''}
        </span>
        <span class="side">${fresh ? '<span class="badge-new">剛到</span>' : ''}<span class="chip">${esc(catName(d, g))}</span></span>
      </button>`;
    }).join('') : `<div class="empty">${here.length ? '已報到的貴賓都介紹完了' : '尚無貴賓報到'}</div>`;
    ui.seen = new Set(pending.map((g) => g.id));

    $('#done').innerHTML = done.length ? `<div class="sec-title">已介紹（點一下可取消）</div><div class="done-list">${done.map((g) => `
      <button class="done-item" data-act="unintro" data-id="${g.id}">
        <span class="tick">✓</span>
        <span class="grow">${esc(g.org)}　${esc(g.proxy || g.name + ' ' + (g.title || ''))}${g.proxy ? `（代理 ${esc(g.name)}）` : ''}</span>
        <span class="small">${hhmm(g.introducedAt)}</span>
      </button>`).join('')}</div>` : '';
  }

  // 設定
  function setupShell() {
    const base = location.href.split('#')[0] + `#/e/${cur.id}/`;
    const link = (v, label) => `<div class="link-row">
        <div class="qr">${qrSvg(base + v)}</div>
        <div class="grow"><b>${label}</b><div class="url">${esc(base + v)}</div></div>
        <button class="btn sm" data-act="copy" data-url="${esc(base + v)}">複製連結</button>
      </div>`;
    return `<div class="wrap">
      <div class="panel">
        <h2>活動名稱</h2><p class="hint"></p>
        <input class="field" id="evNameInput" autocomplete="off">
      </div>
      <div class="panel">
        <h2>平板連結</h2>
        <p class="hint">${mode === 'local' ? '示範模式下連結只能在這台裝置使用；設定 Firebase 後，其他平板掃 QR code 即可加入。' : location.hostname === 'localhost' || location.hostname === '127.0.0.1' ? '目前是用 localhost 開啟，這裡的連結與 QR code 平板無法使用。請改用啟動視窗顯示的內部網址開啟本頁，再讓平板掃描。' : '用平板掃 QR code 或開啟連結即可加入，建議「加入主畫面」全螢幕使用。'}</p>
        ${link('desk', '報到處')}${link('stage', '校長')}
      </div>
      <div class="panel">
        <h2>類別與權重</h2><p class="hint">數字越大越先介紹；同權重者先報到的在前。</p>
        <div id="cats"></div>
        <button class="btn sm" data-act="addCat">＋ 新增類別</button>
      </div>
      <div class="panel">
        <h2>匯入名單</h2>
        <p class="hint">從 Excel／Google 試算表直接複製貼上，或選擇 CSV 檔。欄位順序：姓名、職稱、單位、類別、權重（可省略）、備註（可省略）；有標題列會自動對應。</p>
        <textarea class="field" id="importText" rows="5" placeholder="王大明&#9;議員&#9;○○市議會&#9;民意代表"></textarea>
        <div class="row" style="margin-top:10px">
          <button class="btn primary" data-act="import">匯入</button>
          <label class="btn" style="display:inline-flex;align-items:center">選擇 CSV 檔<input type="file" id="importFile" accept=".csv,.tsv,.txt" hidden></label>
        </div>
      </div>
      <div class="panel">
        <div class="row"><h2 class="grow" id="guestCount"></h2><button class="btn sm primary" data-act="addGuest">＋ 新增貴賓</button></div>
        <p class="hint">點一下可編輯。</p>
        <div id="guests"></div>
      </div>
      <div class="panel">
        <h2>活動前重設</h2><p class="hint">測試完後，可清除所有報到與介紹紀錄，名單會保留。</p>
        <div class="row">
          <button class="btn danger" data-act="danger" data-do="resetStatus">清除報到紀錄</button>
          <button class="btn danger" data-act="danger" data-do="clearGuests">刪除全部名單</button>
        </div>
      </div>
    </div>`;
  }
  function renderSetup() {
    const d = cur.data, nameInput = $('#evNameInput');
    if (document.activeElement !== nameInput) nameInput.value = d.name || '';

    const catsBox = $('#cats');
    if (!catsBox.contains(document.activeElement)) {
      catsBox.innerHTML = catsOf(d).map((c) => `<div class="cat-row">
        <input class="field" data-cat="${c.id}" data-f="name" value="${esc(c.name)}" aria-label="類別名稱">
        <input class="field" data-cat="${c.id}" data-f="weight" type="number" inputmode="numeric" value="${esc(c.weight)}" aria-label="權重">
        <button class="x" data-act="delCat" data-id="${c.id}" aria-label="刪除類別">✕</button>
      </div>`).join('');
    }

    const all = guestsOf(d).sort(rank(d));
    $('#guestCount').textContent = `貴賓名單（${all.length}）`;
    $('#guests').innerHTML = all.map((g) => `<button class="g-row" data-act="editGuest" data-id="${g.id}">
      <span class="grow"><b>${esc(g.name)}</b> ${esc(g.title)} <span class="muted small">${esc(g.org)}</span></span>
      <span class="chip">${esc(catName(d, g))}</span><span class="w">${weightOf(d, g)}</span>
    </button>`).join('') || '<p class="muted small">尚無貴賓。</p>';
  }

  let qrLoading = false;
  function qrSvg(text) {
    if (typeof qrcode !== 'function') {
      if (!qrLoading) {
        qrLoading = true;
        loadScript('https://cdnjs.cloudflare.com/ajax/libs/qrcode-generator/1.4.4/qrcode.min.js')
          .then(() => { if (shellKey === 'setup') { shellKey = ''; refresh(); } }).catch(() => {});
      }
      return '';
    }
    try { const q = qrcode(0, 'M'); q.addData(text); q.make(); return q.createSvgTag({ cellSize: 4, margin: 0, scalable: true }); }
    catch { return ''; }
  }

  const views = {
    desk: [deskShell, renderDesk],
    stage: [stageShell, renderStage],
    setup: [setupShell, renderSetup],
  };

  function refresh() {
    if (!cur) return;
    const key = !cur.loaded ? 'loading' : !cur.data ? 'missing' : cur.view;
    if (key !== shellKey) {
      shellKey = key;
      const body = key === 'loading' ? '<p class="center-note">載入中…</p>'
        : key === 'missing' ? '<p class="center-note">找不到這個活動，請確認連結是否正確。<br><br><a href="#">回首頁</a></p>'
        : views[key][0]();
      app.innerHTML = topBar() + body;
      paintConn();
      window.scrollTo(0, 0);
    }
    $('#evName').textContent = cur.data?.name || '';
    document.title = (cur.data?.name ? cur.data.name + '｜' : '') + '貴賓報到';
    if (views[key]) views[key][1]();
  }

  function route() {
    const m = location.hash.match(/^#\/e\/([\w-]+)\/(setup|desk|stage)$/);
    if (!m || cur?.id !== m[1]) { unsub?.(); unsub = null; cur = null; shellKey = ''; }
    if (!m) { document.title = '貴賓報到'; renderHome(); return; }
    if (cur) { cur.view = m[2]; refresh(); }
    else {
      cur = { id: m[1], view: m[2], data: null, loaded: false };
      refresh();
      const mine = cur;
      unsub = store.subscribe(mine.id, (data) => {
        if (cur !== mine) return;
        cur.data = data; cur.loaded = true;
        if (data) recent.add(cur.id, data.name);
        refresh();
      });
    }
    keepAwake();
  }

  // 校長畫面保持螢幕不休眠
  let wakeLock = null;
  async function keepAwake() {
    const want = cur?.view === 'stage' && document.visibilityState === 'visible';
    try {
      if (want && !wakeLock) { wakeLock = await navigator.wakeLock?.request('screen'); wakeLock?.addEventListener('release', () => { wakeLock = null; }); }
      else if (!want && wakeLock) { await wakeLock.release(); wakeLock = null; }
    } catch { /* 裝置不支援時略過 */ }
  }

  // ---------- 事件 ----------
  const actions = {
    closeDlg: () => $('#dlg').close(),
    demo: () => createEvent('校慶典禮（範例）', true),
    filter: (el) => { ui.filter = el.dataset.k; renderDesk(); },
    addGuest: () => guestDialog(null),
    editGuest: (el) => guestDialog(el.dataset.id),
    proxy: (el) => proxyDialog(el.dataset.id),
    toggleCheck(el) {
      const id = el.dataset.id, g = cur.data.guests[id];
      if (g.checkedInAt) updUndo({ [`guests/${id}/checkedInAt`]: null, [`guests/${id}/introducedAt`]: null, [`guests/${id}/proxy`]: null }, `已取消 ${g.name} 的報到`);
      else updUndo({ [`guests/${id}/checkedInAt`]: Date.now() }, `${g.name} 已報到`);
    },
    intro(el) {
      const id = el.dataset.id, g = cur.data.guests[id];
      updUndo({ [`guests/${id}/introducedAt`]: Date.now() }, `已介紹 ${g.proxy || g.name}`);
    },
    unintro(el) {
      const id = el.dataset.id;
      updUndo({ [`guests/${id}/introducedAt`]: null }, `已將 ${cur.data.guests[id].name} 移回待介紹`);
    },
    addCat: () => upd({ ['categories/' + uid(6)]: { name: '新類別', weight: 50 } }),
    delCat: (el) => updUndo({ ['categories/' + el.dataset.id]: null }, '已刪除類別'),
    import() {
      const box = $('#importText');
      if (importGuests(box.value)) box.value = '';
    },
    copy(el) {
      // 內部網址不是 https，瀏覽器可能不提供剪貼簿功能
      if (!navigator.clipboard) { toast('此瀏覽器無法自動複製，請長按連結選取'); return; }
      navigator.clipboard.writeText(el.dataset.url).then(() => toast('已複製連結'), () => toast('無法複製，請長按連結選取'));
    },
    danger(el) {
      if (!el.classList.contains('armed')) {
        const label = el.textContent;
        el.classList.add('armed'); el.textContent = '再按一次確認';
        setTimeout(() => { el.classList.remove('armed'); el.textContent = label; }, 3000);
        return;
      }
      el.classList.remove('armed');
      if (el.dataset.do === 'clearGuests') { updUndo({ guests: null }, '已刪除全部名單'); return; }
      const updates = {};
      for (const g of guestsOf(cur.data)) for (const k of ['checkedInAt', 'introducedAt', 'proxy']) if (g[k] != null) updates[`guests/${g.id}/${k}`] = null;
      if (Object.keys(updates).length) updUndo(updates, '已清除報到紀錄'); else toast('目前沒有報到紀錄');
    },
  };

  document.addEventListener('click', (e) => {
    const el = e.target.closest('[data-act]');
    if (el && actions[el.dataset.act]) actions[el.dataset.act](el);
  });
  document.addEventListener('submit', (e) => {
    if (e.target.id !== 'newEvent') return;
    e.preventDefault();
    const name = e.target.name.value.trim();
    if (name) createEvent(name, false);
  });
  document.addEventListener('input', (e) => {
    if (e.target.id === 'q') { ui.q = e.target.value; renderDesk(); }
  });
  document.addEventListener('change', async (e) => {
    const t = e.target;
    if (t.id === 'evNameInput') { const name = t.value.trim(); if (name) upd({ name }); }
    else if (t.dataset.cat) {
      const v = t.dataset.f === 'weight' ? Number(t.value) || 0 : t.value.trim() || '未命名';
      upd({ [`categories/${t.dataset.cat}/${t.dataset.f}`]: v });
    } else if (t.id === 'importFile' && t.files[0]) {
      importGuests(await readFileText(t.files[0]));
      t.value = '';
    }
  });
  // 類別輸入框失焦後補上先前延後的重繪
  document.addEventListener('focusout', (e) => {
    if (e.target.dataset?.cat) setTimeout(() => { if (shellKey === 'setup') renderSetup(); }, 0);
  });
  document.addEventListener('visibilitychange', keepAwake);
  window.addEventListener('hashchange', route);
  // 讓「剛到」標示隨時間自動消失
  setInterval(() => { if (shellKey === 'stage') renderStage(); }, 20000);

  initStore().then(route);
})();
