'use strict';
/* Strefa Pakowania: zapis treningu offline, kolejka i synchronizacja z Google Sheets. */

const WERSJA = '1.3.0';

/* ---------- IndexedDB ---------- */
const db = (() => {
  let p;
  function open() {
    if (!p) {
      p = new Promise((res, rej) => {
        const r = indexedDB.open('strefa-pakowania', 1);
        r.onupgradeneeded = () => {
          r.result.createObjectStore('kv');
          r.result.createObjectStore('queue', { keyPath: 'id' });
        };
        r.onsuccess = () => res(r.result);
        r.onerror = () => rej(r.error);
      });
    }
    return p;
  }
  async function tx(store, mode, fn) {
    const d = await open();
    return new Promise((res, rej) => {
      const t = d.transaction(store, mode);
      const s = t.objectStore(store);
      let out;
      Promise.resolve(fn(s)).then(v => { out = v; });
      t.oncomplete = () => res(out);
      t.onerror = () => rej(t.error);
    });
  }
  const req = r => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  return {
    get: k => tx('kv', 'readonly', s => req(s.get(k))),
    set: (k, v) => tx('kv', 'readwrite', s => { s.put(v, k); }),
    del: k => tx('kv', 'readwrite', s => { s.delete(k); }),
    qAdd: op => tx('queue', 'readwrite', s => { s.put(op); }),
    qAll: () => tx('queue', 'readonly', s => req(s.getAll())),
    qDel: ids => tx('queue', 'readwrite', s => { ids.forEach(id => s.delete(id)); })
  };
})();

/* ---------- stan ---------- */
const S = {
  tab: 'trening',
  cfg: { url: '', token: '' },
  boot: null,        // dane z arkusza
  draft: null,       // trwający trening
  queue: [],
  syncing: false,
  lastSync: null,
  lastError: '',
  przeglad: null     // ostatni przegląd tygodnia z trenerem
};

const $ = sel => document.querySelector(sel);
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const dzis = () => { const d = new Date(); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 10); };
const num = v => { if (v === '' || v == null) return ''; const n = Number(String(v).replace(',', '.')); return isFinite(n) ? n : ''; };
const fmt = v => (v === '' || v == null) ? '' : String(v).replace('.', ',');
const dataPL = k => { if (!k) return ''; const [y, m, d] = k.split('-'); return `${d}.${m}`; };
const DNI = ['niedziela', 'poniedziałek', 'wtorek', 'środa', 'czwartek', 'piątek', 'sobota'];
const dzienTyg = k => DNI[new Date(k + 'T12:00:00').getDay()];
const dataKrotka = k => { if (!k) return ''; const [, m, d] = k.split('-'); return `${Number(d)}.${m}`; };

function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.remove('show'), 2200);
}

async function zapiszDraft() { if (S.draft) await db.set('draft', S.draft); else await db.del('draft'); }
async function odswiezKolejke() { S.queue = await db.qAll(); badge(); }

function badge() {
  const b = $('#syncBadge');
  const n = S.queue.length;
  b.classList.toggle('pending', n > 0);
  b.classList.toggle('ok', n === 0 && !!S.lastSync);
  if (S.syncing) b.textContent = 'wysyłam…';
  else if (n) b.textContent = `do wysłania: ${n}`;
  else b.textContent = S.lastSync ? 'zsynchronizowane' : 'offline';
}

/* ---------- sieć ---------- */
async function pobierzPlan(cichy) {
  if (!S.cfg.url || !S.cfg.token) { if (!cichy) toast('Uzupełnij adres i token w Ustawieniach'); return; }
  try {
    const r = await fetch(`${S.cfg.url}?action=bootstrap&token=${encodeURIComponent(S.cfg.token)}`, { redirect: 'follow' });
    const j = await r.json();
    if (!j.ok) throw new Error(j.blad || 'błąd serwera');
    S.boot = j;
    await db.set('boot', j);
    if (!cichy) toast('Plan pobrany');
    render();
  } catch (e) {
    S.lastError = String(e.message || e);
    if (!cichy) toast('Brak połączenia, zostaje ostatni zapisany plan');
  }
}

/* ---------- przegląd tygodnia z trenerem ---------- */
async function postAkcja(action, extra) {
  const r = await fetch(S.cfg.url, {
    method: 'POST', redirect: 'follow',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify(Object.assign({ token: S.cfg.token, action }, extra || {}))
  });
  const j = await r.json();
  if (!j.ok) throw new Error(j.blad || 'błąd serwera');
  return j;
}

async function pobierzPrzeglad() {
  if (!S.cfg.url || !navigator.onLine) return;
  try {
    const r = await fetch(`${S.cfg.url}?action=przeglad&token=${encodeURIComponent(S.cfg.token)}`, { redirect: 'follow' });
    const j = await r.json();
    if (!j.ok) throw new Error(j.blad || 'błąd serwera');
    S.przeglad = j;
    await db.set('przeglad', j);
  } catch (e) {
    S.przeglad = Object.assign({}, S.przeglad, { bladPobrania: String(e.message || e) });
  }
  if (S.tab === 'tydzien') render();
  clearTimeout(pobierzPrzeglad._t);
  if (S.przeglad && S.przeglad.status === 'w toku' && S.tab === 'tydzien') pobierzPrzeglad._t = setTimeout(pobierzPrzeglad, 20000);
}

async function zlecPrzeglad(uwagi, poprawka) {
  if (!navigator.onLine) { toast('Przegląd wymaga internetu'); return; }
  try {
    toast('Wysyłam do trenera…');
    await synchronizuj(true); // najpierw dane z ostatnich treningów
    await postAkcja('przeglad', { uwagi, poprawka });
    await pobierzPrzeglad();
  } catch (e) { toast('Nie udało się: ' + (e.message || e)); }
}

async function zatwierdzPrzeglad() {
  try {
    const j = await postAkcja('zatwierdz', { id: S.przeglad.id });
    toast(`Plan zapisany (${j.wierszyPlanu || 0} pozycji)`);
    await pobierzPrzeglad();
    await pobierzPlan(true);
  } catch (e) { toast('Nie udało się: ' + (e.message || e)); }
}

function md(t) {
  const linie = esc(t || '').replace(/\*\*(.+?)\*\*/g, '<b>$1</b>').split('\n');
  let out = '', lista = false;
  linie.forEach(l => {
    const li = l.match(/^\s*(?:[-*]|\d+\.)\s+(.*)/);
    if (li) { if (!lista) { out += '<ul>'; lista = true; } out += `<li>${li[1]}</li>`; return; }
    if (lista) { out += '</ul>'; lista = false; }
    const h = l.match(/^#{1,4}\s+(.*)/);
    if (h) out += `<h3 style="margin-top:12px">${h[1]}</h3>`;
    else if (l.trim()) out += `<p>${l}</p>`;
  });
  if (lista) out += '</ul>';
  return out;
}

function planPrzegladuHTML(plan) {
  const grupy = new Map();
  (plan || []).forEach(p => { const k = p.data + '|' + p.sesja; if (!grupy.has(k)) grupy.set(k, []); grupy.get(k).push(p); });
  return [...grupy.entries()].sort().map(([k, cw]) => {
    const [data, sesja] = k.split('|');
    return `<div style="margin-top:10px"><b>${esc(sesja)} · ${dzienTyg(data)} ${dataKrotka(data)}</b>
      ${cw.sort((a, b) => a.kol - b.kol).map(c => `<div class="stat" style="display:block"><b>${esc(c.cwiczenie)}</b>: ${esc(c.serie)}x${esc(c.powtorzenia)}${c.ciezar ? ', ' + esc(c.ciezar) + ' ' + esc(c.jednostka === 'kg+BW' ? 'kg (dołożone)' : c.jednostka) : ''}${c.rir ? ', RIR ' + esc(c.rir) : ''}${c.uwagi ? `<div class="muted">${esc(c.uwagi)}</div>` : ''}</div>`).join('')}
    </div>`;
  }).join('');
}

function vPrzeglad() {
  const p = S.przeglad;
  const formularz = `<label>Co warto wiedzieć o minionym tygodniu? (opcjonalnie)</label>
      <textarea id="pUwagi" placeholder="np. bieganie w środę, słaby sen, łokieć"></textarea>
      <button class="btn main block" style="margin-top:10px" data-act="przeglad">Omów tydzień i zaplanuj następny</button>`;
  let tresc;
  if (!S.cfg.url) tresc = '<div class="muted">Najpierw uzupełnij Ustawienia.</div>';
  else if (!p || p.status === 'brak') tresc = formularz;
  else if (p.status === 'w toku') tresc = `<p>Trener analizuje tydzień. Zwykle trwa to kilka minut. Aplikację można zamknąć, wynik poczeka.</p>
      <button class="btn block" data-act="przeglad-odswiez">Sprawdź teraz</button>`;
  else if (p.status === 'błąd') tresc = `<div class="warn-box">Przegląd się nie udał: ${esc(p.blad)}</div>${formularz}`;
  else {
    const w = p.wynik || {};
    const gotowy = p.status === 'gotowy';
    tresc = `${gotowy ? '' : '<div class="muted">Plan z tego przeglądu jest zapisany.</div>'}
      <details ${gotowy ? 'open' : ''}><summary class="muted">Omówienie tygodnia (${dataKrotka((p.utworzono || '').slice(0, 10))})</summary><div class="raport">${md(w.raport)}</div></details>
      ${(w.ostrzezenia || []).length ? `<div class="warn-box">Do sprawdzenia: ${w.ostrzezenia.map(esc).join('; ')}</div>` : ''}
      ${gotowy ? `<h3 style="margin-top:14px">Proponowany plan${w.tydzien ? ' · ' + esc(w.tydzien.opis) : ''}</h3>${planPrzegladuHTML(w.plan)}
        <button class="btn main block" style="margin-top:14px" data-act="zatwierdz">Zatwierdź plan</button>
        <label>Co poprawić w propozycji?</label>
        <textarea id="pPoprawka" placeholder="np. przysiad za ciężko, bez dipów, nogi w środę"></textarea>
        <button class="btn block" style="margin-top:8px" data-act="popraw">Popraw propozycję</button>` : `<div style="margin-top:12px">${formularz}</div>`}`;
  }
  return `<div class="card"><h3>Przegląd tygodnia z trenerem</h3>${p && p.bladPobrania ? `<div class="muted">Brak połączenia z arkuszem.</div>` : ''}<div style="margin-top:8px">${tresc}</div></div>`;
}

async function synchronizuj(cichy) {
  await odswiezKolejke();
  if (!S.queue.length || S.syncing) { if (!S.queue.length && !cichy) toast('Nic do wysłania'); return; }
  if (!S.cfg.url || !S.cfg.token) { if (!cichy) toast('Uzupełnij adres i token w Ustawieniach'); return; }
  S.syncing = true; badge();
  try {
    const r = await fetch(S.cfg.url, {
      method: 'POST',
      redirect: 'follow',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ token: S.cfg.token, action: 'sync', ops: S.queue })
    });
    const j = await r.json();
    if (!j.ok) throw new Error(j.blad || 'błąd serwera');
    await db.qDel(j.potwierdzone || []);
    S.lastSync = new Date().toISOString();
    await db.set('lastSync', S.lastSync);
    S.lastError = (j.bledy || []).map(b => b.blad).join('; ');
    if (S.lastError) toast('Część danych odrzucona: ' + S.lastError);
    else if (!cichy) toast('Wysłane');
    pobierzPlan(true);
  } catch (e) {
    S.lastError = String(e.message || e);
    if (!cichy) toast('Nie wysłano, spróbuję później');
  } finally {
    S.syncing = false;
    await odswiezKolejke();
    if (S.tab === 'ustawienia') render();
  }
}

async function doKolejki(type, data) {
  await db.qAdd({ id: uid(), type, data, utworzono: new Date().toISOString() });
  await odswiezKolejke();
  synchronizuj(true);
}

/* ---------- plan i trening ---------- */
function sesjeZPlanu() {
  const plan = (S.boot && S.boot.plan) || [];
  const mapa = new Map();
  plan.forEach(p => {
    const k = p.data + '|' + p.sesja;
    if (!mapa.has(k)) mapa.set(k, { data: p.data, sesja: p.sesja, cwiczenia: [] });
    mapa.get(k).cwiczenia.push(p);
  });
  return [...mapa.values()].sort((a, b) => a.data.localeCompare(b.data));
}

function tydzienDla(data) {
  const t = ((S.boot && S.boot.tygodnie) || []).filter(w => w.od <= data && (!w.do || data <= w.do));
  return t.length ? t[t.length - 1] : null;
}

function etykietaTygodnia(w) {
  if (!w) return '';
  const faza = w.faza ? w.faza.charAt(0).toUpperCase() + w.faza.slice(1) : (w.opis || w.blok || '');
  return w.nr ? `${faza} ${w.nr}/${w.razem || w.nr}` : faza;
}

function opisPlanu(p) {
  if (!p) return '';
  const cz = [];
  if (p.serie || p.powt) cz.push(`${p.serie || '?'}x${p.powt || '?'}`);
  if (p.ciezar !== '' && p.ciezar != null) cz.push(`${fmt(p.ciezar)} ${p.jednostka === 'kg+BW' ? 'kg (dołożone)' : (p.jednostka || 'kg')}`);
  if (p.rir !== '' && p.rir != null && !/^\d{4}-\d\d-\d\dT/.test(String(p.rir))) cz.push(`RIR ${p.rir}`);
  let s = cz.join(', ');
  if (p.uwagi) s += ` · ${p.uwagi}`;
  return s;
}

function jednostkaDla(nazwa) {
  const c = ((S.boot && S.boot.cwiczenia) || []).find(x => x.nazwa === nazwa);
  return c ? c.jednostka : 'kg';
}

function ostatnioTekst(nazwa) {
  const o = S.boot && S.boot.ostatnie && S.boot.ostatnie[nazwa];
  if (!o) return '';
  const robocze = o.serie.filter(s => s.typ !== 'R');
  const s = (robocze.length ? robocze : o.serie).map(x => `${fmt(x.ciezar)}×${x.powt}`).join(', ');
  return `ostatnio ${dataPL(o.data)}: ${s}`;
}

function nowyTrening(sesja) {
  const cw = sesja ? sesja.cwiczenia.slice().sort((a, b) => (a.kol || 0) - (b.kol || 0)).map((p, i) => ({
    kol: p.kol || i + 1,
    nazwa: p.nazwa,
    jednostka: p.jednostka || jednostkaDla(p.nazwa),
    planObj: p,
    plan: opisPlanu(p),
    status: 'wykonane',
    uwagi: '',
    tekst: '',
    serie: []
  })) : [];
  S.draft = { data: sesja ? sesja.data : dzis(), sesja: sesja ? sesja.sesja : 'PUSH', uwagi: '', cwiczenia: cw, start: new Date().toISOString() };
  zapiszDraft();
  render();
}

function pierwszaLiczba(v) { const m = String(v == null ? '' : v).match(/\d+(?:[.,]\d+)?/); return m ? num(m[0]) : ''; }

/* Szybki zapis serii: „60x10, 100x5, 115x5@1, 115x5x3” (ciężar x powt., opcjonalnie x liczba serii, @RIR). */
const RE_SERIA = /(\d+(?:[.,]\d+)?|bw)?\s*[x×*]\s*(\d+)(?:[x×*](\d+))?(?:\s*@\s*(\d+(?:[.,]\d+)?))?/gi;

function parsujSerie(tekst, jednostka) {
  const serie = [];
  const t = String(tekst || '');
  let m;
  RE_SERIA.lastIndex = 0;
  while ((m = RE_SERIA.exec(t))) {
    let ciezar = m[1] == null ? (jednostka === 'kg+BW' ? 0 : '') : (/bw/i.test(m[1]) ? 0 : num(m[1]));
    const powt = num(m[2]);
    const ile = m[3] ? Math.min(Number(m[3]), 20) : 1;
    const rir = m[4] != null ? num(m[4]) : '';
    for (let i = 0; i < ile; i++) serie.push({ ciezar, powt, rir: i === ile - 1 ? rir : '', typ: 'P', uwagi: '' });
  }
  const reszta = t.replace(RE_SERIA, '').replace(/[\s,;]+/g, ' ').trim();
  return { serie, reszta: /\d/.test(reszta) ? reszta : '' };
}

// Typ serii z planu: lżejsze przed pierwszą roboczą to rozgrzewka, wyraźnie lżejsze po roboczych to dobicie.
function typyAuto(serie, planObj) {
  const wagi = serie.map(x => Number(x.ciezar) || 0);
  let W = Number(pierwszaLiczba(planObj && planObj.ciezar)) || 0;
  if (!W) W = Math.max(0, ...wagi);
  if (!W) return serie.map(() => 'P');
  const f = wagi.findIndex(w => w >= 0.95 * W);
  if (f < 0) return serie.map(() => 'P');
  return wagi.map((w, i) => (i < f ? 'R' : w < 0.8 * W ? 'D' : 'P'));
}

function przeliczSerie(c) {
  const { serie, reszta } = parsujSerie(c.tekst, c.jednostka);
  const auto = typyAuto(serie, c.planObj);
  const recz = c.typyRecznie || {};
  serie.forEach((x, i) => {
    const r = recz[i];
    x.typ = r && r.ciezar === x.ciezar && r.powt === x.powt ? r.typ : auto[i];
  });
  c.serie = serie;
  c.reszta = reszta;
}

function tekstZSerii(serie) {
  return (serie || []).filter(x => x.ciezar !== '' || x.powt !== '')
    .map(x => `${fmt(x.ciezar === '' ? '' : x.ciezar)}x${fmt(x.powt)}${x.rir !== '' && x.rir != null ? '@' + fmt(x.rir) : ''}`).join(', ');
}

function podgladHTML(c) {
  if (!c.serie.length && !c.reszta) return '';
  return `${c.serie.map((x, si) => `<button class="pchip ${x.typ}" data-act="typ" data-si="${si}" title="${TYP_OPIS[x.typ]}">
      <b>${x.typ}</b> ${esc(fmt(x.ciezar))}${x.ciezar === '' ? '' : '×'}${esc(fmt(x.powt))}${x.rir !== '' ? ' @' + esc(fmt(x.rir)) : ''}</button>`).join('')}
    ${c.reszta ? `<div class="warn">Nie rozpoznano: ${esc(c.reszta)}</div>` : ''}`;
}

const TYPY = ['R', 'P', 'D', 'T'];
const TYP_OPIS = { R: 'rozgrzewka', P: 'robocza', D: 'dobicie', T: 'test' };

async function zakonczTrening() {
  const d = S.draft;
  d.cwiczenia.forEach(przeliczSerie);
  const zle = d.cwiczenia.filter(c => c.reszta);
  if (zle.length && !confirm(`Nie wszystko udało się odczytać: ${zle.map(c => c.nazwa + ' („' + c.reszta + '”)').join(', ')}.\nZapisać bez tych fragmentów?`)) return;
  const puste = d.cwiczenia.filter(c => c.status === 'wykonane' && !c.serie.length);
  if (puste.length && !confirm(`Bez zapisanych serii: ${puste.map(c => c.nazwa).join(', ')}.\nOznaczyć je jako „nie wykonano” i zakończyć?`)) return;
  puste.forEach(c => { c.status = 'nie wykonano'; });
  const data = {
    data: d.data,
    sesja: d.sesja,
    uwagi: d.uwagi,
    cwiczenia: d.cwiczenia.map(c => ({
      kol: c.kol, nazwa: c.nazwa, plan: c.plan, jednostka: c.jednostka, status: c.status, uwagi: c.uwagi,
      serie: c.serie.filter(s => s.ciezar !== '' || s.powt !== '').map(s => ({ ciezar: num(s.ciezar), powt: num(s.powt), typ: s.typ, rir: num(s.rir), uwagi: s.uwagi || '' }))
    }))
  };
  await db.set('ostatniTrening', data);
  await doKolejki('sesja', data);
  S.draft = null;
  await zapiszDraft();
  toast('Trening zapisany');
  render();
}

/* ---------- widoki ---------- */
function vTrening() {
  if (!S.draft) {
    const sesje = sesjeZPlanu();
    const dzisK = dzis();
    const przyszle = sesje.filter(s => s.data >= dzisK);
    const minione = sesje.filter(s => s.data < dzisK);
    const pozycja = s => `<button class="btn list-item" data-act="start" data-k="${esc(s.data + '|' + s.sesja)}">
        <strong>${esc(s.sesja)}</strong> · ${dzienTyg(s.data)} ${dataKrotka(s.data)}${tydzienDla(s.data) ? ' · ' + esc(etykietaTygodnia(tydzienDla(s.data))) : ''}
        <div class="muted">${s.cwiczenia.map(c => esc(c.nazwa)).join(', ')}</div></button>`;
    return `<h2>Trening</h2>
      ${przyszle.length ? `<div class="card"><h3>Z planu</h3><div style="margin-top:8px">${przyszle.map(pozycja).join('')}</div></div>` : ''}
      ${minione.length ? `<details class="card"><summary class="muted">Minione z planu (${minione.length})</summary><div style="margin-top:8px">${minione.map(pozycja).join('')}</div></details>` : ''}
      ${!sesje.length ? `<div class="card muted">Brak planu na ten tydzień. ${S.boot ? 'Arkusz Plan jest pusty.' : 'Pobierz plan w Ustawieniach, gdy będzie internet.'}</div>` : ''}
      <button class="btn block" data-act="start-wolny">Trening bez planu</button>`;
  }
  const d = S.draft;
  d.cwiczenia.forEach(c => { if (c.tekst === undefined) c.tekst = tekstZSerii(c.serie); przeliczSerie(c); });
  const nazwy = ((S.boot && S.boot.cwiczenia) || []).map(c => `<option value="${esc(c.nazwa)}">`).join('');
  return `<div class="card">
      <h2 style="margin:0">${esc(d.sesja)} · ${dzienTyg(d.data)} ${dataKrotka(d.data)}${tydzienDla(d.data) ? ' · ' + esc(etykietaTygodnia(tydzienDla(d.data))) : ''}</h2>
      ${tydzienDla(d.data) && tydzienDla(d.data).blok ? `<div class="muted">${esc(tydzienDla(d.data).blok)}</div>` : ''}
      <details style="margin-top:6px"><summary class="muted">zmień datę albo sesję</summary>
        <div class="row">
          <div class="grow"><label>Data</label><input type="date" data-d="data" value="${esc(d.data)}"></div>
          <div class="grow"><label>Sesja</label><select data-d="sesja">${['PUSH', 'PULL', 'LEGS', 'INNE'].map(s => `<option ${s === d.sesja ? 'selected' : ''}>${s}</option>`).join('')}</select></div>
        </div>
      </details>
    </div>
    ${d.cwiczenia.map((c, ci) => `
    <div class="card" data-ci="${ci}">
      <div class="ex-head">
        <div class="grow">
          <h3>${esc(c.nazwa)}</h3>
          ${c.plan ? `<div class="plan">plan: ${esc(c.plan)}</div>` : ''}
          ${ostatnioTekst(c.nazwa) ? `<div class="last">${esc(ostatnioTekst(c.nazwa))}</div>` : ''}
        </div>
        <select data-c="status" style="width:auto;min-height:36px;padding:4px 8px;font-size:14px">
          ${['wykonane', 'przerwane', 'pominięte'].map(s => `<option ${s === c.status ? 'selected' : ''}>${s}</option>`).join('')}
        </select>
      </div>
      <textarea class="serie-in" data-c="tekst" rows="2" autocapitalize="off" autocomplete="off" spellcheck="false"
        placeholder="${c.jednostka === 'kg+BW' ? 'np. 10x4, 15x5, 27,5x2, 15x5' : c.jednostka === 'poz' ? 'np. 10x12, 11x12, 11x10' : 'np. 60x10, 100x5, 115x5, 115x5'}">${esc(c.tekst)}</textarea>
      <div class="podglad">${podgladHTML(c)}</div>
      <input class="uwagi-in" data-c="uwagi" value="${esc(c.uwagi)}" placeholder="uwagi do ćwiczenia (np. ledwo, łokieć czuć)">
      <div class="row" style="justify-content:flex-end;margin-top:6px">
        <button class="btn small ghost" data-act="del-ex">usuń ćwiczenie</button>
      </div>
    </div>`).join('')}
    <div class="card">
      <label>Dodaj ćwiczenie spoza planu</label>
      <div class="row"><input list="cwlist" id="nowe" placeholder="nazwa ćwiczenia"><button class="btn" data-act="add-ex">Dodaj</button></div>
      <datalist id="cwlist">${nazwy}</datalist>
      <label>Notatka do całego treningu</label>
      <textarea data-d="uwagi" placeholder="samopoczucie, sen, zmęczenie">${esc(d.uwagi)}</textarea>
    </div>
    <div class="muted" style="margin-bottom:8px">Serie wpisuj jako ciężar x powtórzenia, po przecinku: <b>60x10, 100x5, 115x5</b>. Kilka takich samych serii: <b>115x5x3</b>. RIR: <b>115x5@1</b>. Bez ciężaru: <b>x15</b>. Pod polem widać, jak aplikacja odczytała serie: R rozgrzewka, P robocza, D dobicie, T test. Dotknij serii, aby zmienić typ.</div>
    <div class="sticky-bottom row">
      <button class="btn danger" data-act="cancel">Porzuć</button>
      <button class="btn main grow" data-act="finish">Zakończ trening</button>
    </div>`;
}

function vWaga() {
  const lista = ((S.boot && S.boot.waga) || []).slice().reverse();
  const wKolejce = S.queue.filter(q => q.type === 'waga').map(q => q.data);
  return `<h2>Waga</h2>
    <div class="card">
      <div class="row">
        <div class="grow"><label>Data</label><input type="date" id="wData" value="${dzis()}"></div>
        <div class="grow"><label>Masa (kg)</label><input inputmode="decimal" id="wMasa" placeholder="83,4"></div>
      </div>
      <label>Uwagi (cheat, alkohol, sauna, choroba itp.)</label>
      <input id="wUwagi" placeholder="opcjonalnie">
      <button class="btn main block" style="margin-top:12px" data-act="save-waga">Zapisz</button>
    </div>
    ${wKolejce.length ? `<div class="card"><h3>Czeka na wysłanie</h3>${wKolejce.map(w => `<div class="stat"><span>${dataPL(w.data)}</span><span>${fmt(w.masa)} kg</span></div>`).join('')}</div>` : ''}
    ${lista.length ? `<div class="card"><h3>Ostatnie dni</h3>${lista.map(w => `<div class="stat"><span>${dataPL(w.data)} ${w.uwagi ? `<span class="muted">· ${esc(w.uwagi)}</span>` : ''}</span><span>${fmt(w.masa)} kg <span class="muted">śr. ${fmt(w.srednia)}</span></span></div>`).join('')}</div>` : ''}`;
}

function vTydzien() {
  const d = S.boot && S.boot.dieta;
  return `<h2>Tydzień</h2>
    <div class="card">
      <h3>Założenia diety</h3>
      ${d ? `<div class="stat"><span>kcal</span><span>${fmt(d.kcal)}</span></div>
        <div class="stat"><span>białko</span><span>${fmt(d.bialko)} g</span></div>
        <div class="stat"><span>węglowodany</span><span>${fmt(d.wegle)} g</span></div>
        <div class="stat"><span>tłuszcz</span><span>${fmt(d.tluszcz)} g</span></div>` : '<div class="muted">Brak danych, pobierz plan.</div>'}
    </div>
    <div class="card">
      <h3>Czy dieta w tym tygodniu była trzymana?</h3>
      <div class="chips" style="margin-top:10px">
        ${['tak', 'częściowo', 'nie'].map(o => `<button class="chip" data-act="dieta" data-o="${o}">${o}</button>`).join('')}
      </div>
      <label>Uwagi (opcjonalnie)</label>
      <input id="dUwagi" placeholder="np. dwa dni bez liczenia, wyjazd">
      <div class="muted" style="margin-top:8px">Odpowiedź trafia do bieżącego tygodnia w Makrocyklu.</div>
    </div>
    ${vPrzeglad()}`;
}

function vUstawienia() {
  return `<h2>Ustawienia</h2>
    <div class="card">
      <label>Adres skryptu (URL wdrożenia Apps Script)</label>
      <input id="cUrl" value="${esc(S.cfg.url)}" placeholder="https://script.google.com/macros/s/…/exec">
      <label>Token</label>
      <input id="cToken" value="${esc(S.cfg.token)}" autocomplete="off">
      <button class="btn main block" style="margin-top:12px" data-act="save-cfg">Zapisz ustawienia</button>
    </div>
    <div class="card">
      <div class="stat"><span>W kolejce</span><span>${S.queue.length}</span></div>
      <div class="stat"><span>Ostatnia synchronizacja</span><span>${S.lastSync ? new Date(S.lastSync).toLocaleString('pl-PL') : 'nigdy'}</span></div>
      <div class="stat"><span>Plan pobrany</span><span>${S.boot ? new Date(S.boot.czas).toLocaleString('pl-PL') : 'nie'}</span></div>
      ${S.lastError ? `<div class="muted" style="color:var(--warn)">Ostatni błąd: ${esc(S.lastError)}</div>` : ''}
      <div class="row" style="margin-top:10px">
        <button class="btn grow" data-act="sync">Wyślij teraz</button>
        <button class="btn grow" data-act="pull">Pobierz plan</button>
      </div>
      <button class="btn ghost block" style="margin-top:8px" data-act="export">Kopia kolejki (plik JSON)</button>
      <button class="btn ghost block" style="margin-top:8px" data-act="update">Sprawdź aktualizację aplikacji</button>
    </div>
    <div class="muted">Wersja ${WERSJA}</div>`;
}

function render() {
  document.querySelectorAll('.tabs button').forEach(b => b.classList.toggle('on', b.dataset.tab === S.tab));
  const v = { trening: vTrening, waga: vWaga, tydzien: vTydzien, ustawienia: vUstawienia }[S.tab];
  $('#view').innerHTML = v();
  badge();
}

/* ---------- zdarzenia ---------- */
document.addEventListener('click', async e => {
  const tab = e.target.closest('.tabs button');
  if (tab) { S.tab = tab.dataset.tab; render(); window.scrollTo(0, 0); if (S.tab === 'tydzien') pobierzPrzeglad(); return; }
  if (e.target.closest('#syncBadge')) { synchronizuj(false); return; }
  const b = e.target.closest('[data-act]');
  if (!b) return;
  const act = b.dataset.act;
  const ciEl = b.closest('[data-ci]');
  const ci = ciEl ? Number(ciEl.dataset.ci) : -1;
  const siEl = b.closest('[data-si]');
  const si = siEl ? Number(siEl.dataset.si) : -1;

  switch (act) {
    case 'start': {
      const s = sesjeZPlanu().find(x => x.data + '|' + x.sesja === b.dataset.k);
      nowyTrening(s);
      break;
    }
    case 'start-wolny': nowyTrening(null); break;
    case 'typ': {
      const c = S.draft.cwiczenia[ci];
      const x = c.serie[si];
      const typ = TYPY[(TYPY.indexOf(x.typ) + 1) % TYPY.length];
      c.typyRecznie = c.typyRecznie || {};
      c.typyRecznie[si] = { typ, ciezar: x.ciezar, powt: x.powt };
      przeliczSerie(c);
      ciEl.querySelector('.podglad').innerHTML = podgladHTML(c);
      zapiszDraft();
      break;
    }
    case 'del-ex':
      if (confirm(`Usunąć ${S.draft.cwiczenia[ci].nazwa} z tego treningu?`)) { S.draft.cwiczenia.splice(ci, 1); zapiszDraft(); render(); }
      break;
    case 'add-ex': {
      const n = $('#nowe').value.trim();
      if (!n) return;
      const kol = Math.max(0, ...S.draft.cwiczenia.map(c => Number(c.kol) || 0)) + 1;
      S.draft.cwiczenia.push({ kol, nazwa: n, jednostka: jednostkaDla(n), plan: '', status: 'wykonane', uwagi: '', tekst: '', serie: [] });
      zapiszDraft(); render();
      break;
    }
    case 'cancel':
      if (confirm('Porzucić trening? Wpisane serie zostaną usunięte.')) { S.draft = null; zapiszDraft(); render(); }
      break;
    case 'finish': zakonczTrening(); break;
    case 'save-waga': {
      const masa = num($('#wMasa').value);
      if (masa === '' || masa < 30 || masa > 250) { toast('Wpisz masę w kg'); return; }
      await doKolejki('waga', { data: $('#wData').value || dzis(), masa, uwagi: $('#wUwagi').value.trim() });
      toast('Waga zapisana'); render();
      break;
    }
    case 'przeglad': zlecPrzeglad(($('#pUwagi').value || '').trim(), ''); break;
    case 'przeglad-odswiez': pobierzPrzeglad(); break;
    case 'zatwierdz':
      if (confirm('Zapisać ten plan w arkuszu? Zastąpi wcześniejszy plan na ten tydzień.')) zatwierdzPrzeglad();
      break;
    case 'popraw': {
      const t = ($('#pPoprawka').value || '').trim();
      if (!t) { toast('Napisz, co poprawić'); return; }
      zlecPrzeglad('', t);
      break;
    }
    case 'dieta':
      await doKolejki('dieta', { data: dzis(), ocena: b.dataset.o, uwagi: ($('#dUwagi').value || '').trim() });
      document.querySelectorAll('.chip').forEach(c => c.classList.toggle('on', c === b));
      toast('Zapisane: ' + b.dataset.o);
      break;
    case 'save-cfg':
      S.cfg = { url: $('#cUrl').value.trim(), token: $('#cToken').value.trim() };
      await db.set('cfg', S.cfg);
      toast('Zapisano'); pobierzPlan(false);
      break;
    case 'sync': synchronizuj(false); break;
    case 'pull': pobierzPlan(false); break;
    case 'update': {
      const r = 'serviceWorker' in navigator && await navigator.serviceWorker.getRegistration();
      if (r) await r.update().catch(() => {});
      toast('Sprawdzam… jeśli jest nowa wersja, aplikacja się przeładuje');
      setTimeout(() => location.reload(), 2500);
      break;
    }
    case 'export': {
      const blob = new Blob([JSON.stringify({ kolejka: S.queue, trening: S.draft }, null, 2)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `strefa-pakowania-kolejka-${dzis()}.json`;
      a.click();
      break;
    }
  }
});

document.addEventListener('input', e => {
  const t = e.target;
  if (!S.draft) return;
  if (t.dataset.d) { S.draft[t.dataset.d] = t.value; zapiszDraft(); return; }
  const ciEl = t.closest('[data-ci]');
  if (!ciEl) return;
  const c = S.draft.cwiczenia[Number(ciEl.dataset.ci)];
  if (t.dataset.c) {
    c[t.dataset.c] = t.value;
    if (t.dataset.c === 'tekst') { przeliczSerie(c); ciEl.querySelector('.podglad').innerHTML = podgladHTML(c); }
    zapiszDraft();
  }
});

window.addEventListener('online', () => synchronizuj(true));
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') synchronizuj(true); });

/* ---------- start ---------- */
(async function start() {
  S.cfg = (await db.get('cfg')) || S.cfg;
  S.boot = (await db.get('boot')) || null;
  S.draft = (await db.get('draft')) || null;
  S.lastSync = (await db.get('lastSync')) || null;
  S.przeglad = (await db.get('przeglad')) || null;
  await odswiezKolejke();
  if (!S.cfg.url) S.tab = 'ustawienia';
  render();
  if ('serviceWorker' in navigator) {
    // Gdy wejdzie nowa wersja aplikacji, przeładuj stronę (trwający trening jest zapisany w pamięci telefonu).
    const mialKontroler = !!navigator.serviceWorker.controller;
    let przeladowano = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (mialKontroler && !przeladowano) { przeladowano = true; location.reload(); }
    });
    navigator.serviceWorker.register('sw.js').then(r => r.update()).catch(() => {});
  }
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  if (navigator.onLine) { synchronizuj(true); pobierzPlan(true); }
})();
