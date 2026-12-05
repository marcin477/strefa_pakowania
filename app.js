'use strict';
/* Strefa Pakowania: zapis treningu offline, kolejka i synchronizacja z Google Sheets. */

const WERSJA = '1.5.1';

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
  lastError: ''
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

function toast(msg, ms = 2200) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.remove('show'), ms);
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
let pobieranie = false;
async function pobierzPlan(cichy) {
  if (!S.cfg.url || !S.cfg.token) { if (!cichy) toast('Uzupełnij adres i token w Ustawieniach'); return; }
  if (pobieranie) { if (!cichy) toast('Pobieranie już trwa…'); return; }
  pobieranie = true;
  if (!cichy) { toast('Pobieram plan…', 90000); document.querySelectorAll('[data-act="pull"]').forEach(b => { b.disabled = true; b.textContent = 'Pobieram…'; }); }
  const ctrl = new AbortController();
  const limit = setTimeout(() => ctrl.abort(), 90000);
  try {
    const r = await fetch(`${S.cfg.url}?action=bootstrap&token=${encodeURIComponent(S.cfg.token)}`, { redirect: 'follow', signal: ctrl.signal });
    const tekst = await r.text();
    let j;
    try { j = JSON.parse(tekst); } catch (_) { throw new Error(`skrypt nie zwrócił danych (HTTP ${r.status}); możliwe, że wymaga ponownej autoryzacji albo wdrożenia`); }
    if (!j.ok) throw new Error(j.blad || 'błąd serwera');
    S.boot = j;
    await db.set('boot', j);
    S.lastError = '';
    if (!cichy) toast('Plan pobrany');
  } catch (e) {
    S.lastError = e.name === 'AbortError' ? 'skrypt nie odpowiedział w 90 s' : String(e.message || e);
    if (!cichy) toast('Nie udało się pobrać planu: ' + S.lastError, 8000);
  } finally {
    clearTimeout(limit);
    pobieranie = false;
    render();
  }
}

/* ---------- przegląd tygodnia z trenerem (claude.ai) ---------- */
const kluczDaty = d => { const x = new Date(d); x.setMinutes(x.getMinutes() - x.getTimezoneOffset()); return x.toISOString().slice(0, 10); };
function dodajDni(k, n) { const d = new Date(k + 'T12:00:00'); d.setDate(d.getDate() + n); return kluczDaty(d); }

// Planowany tydzień: dziś, jeśli dziś poniedziałek, inaczej najbliższy poniedziałek.
function tydzienDocelowy() {
  const dzisK = dzis();
  const dz = new Date(dzisK + 'T12:00:00').getDay();
  return dodajDni(dzisK, (8 - dz) % 7);
}

function poleceniePrzegladu(uwagi) {
  const pon = tydzienDocelowy();
  const omawiany = dodajDni(pon, -7);
  const dni = [0, 2, 4].map(i => { const k = dodajDni(pon, i); return `${dzienTyg(k)} ${dataKrotka(k)}`; }).join(', ');
  let t = `Trener Strefa Pakowania (skill trener-strefa-pakowania): omów tydzień ${dataKrotka(omawiany)}–${dataKrotka(dodajDni(omawiany, 6))} i zaproponuj plan na tydzień od ${dataKrotka(pon)}.${pon.slice(0, 4)} (treningi: ${dni}). Plan zapisz w arkuszu dopiero po mojej akceptacji.`;
  if (uwagi) t += `\n\nMoje uwagi do minionego tygodnia: ${uwagi}`;
  return t;
}

const linkPrzegladu = uwagi => 'https://claude.ai/new?q=' + encodeURIComponent(poleceniePrzegladu(uwagi));

// Zwykły link (nie window.open), żeby telefon go nie blokował; polecenie trafia też do schowka.
function kopiujPolecenie() {
  const tekst = poleceniePrzegladu(($('#pUwagi').value || '').trim());
  if (navigator.clipboard) navigator.clipboard.writeText(tekst).catch(() => {});
}

function vPrzeglad() {
  const pon = tydzienDocelowy();
  return `<div class="card"><h3>Przegląd tygodnia z trenerem</h3>
      <div class="muted" style="margin-top:4px">Otwiera rozmowę z trenerem w claude.ai: omówienie tygodnia i plan od ${dzienTyg(pon)} ${dataKrotka(pon)}. Plan trafi do arkusza po Twoim „OK”, potem wystarczy „Pobierz plan” w Ustawieniach.</div>
      <label>Co warto wiedzieć o minionym tygodniu? (opcjonalnie)</label>
      <textarea id="pUwagi" placeholder="np. bieganie w środę, słaby sen, łokieć"></textarea>
      <a class="btn main block" id="pLink" style="margin-top:10px;display:block;text-align:center;text-decoration:none" href="${linkPrzegladu('')}" target="_blank" rel="noopener" data-act="przeglad">Omów tydzień z trenerem</a>
      <div class="muted" style="margin-top:6px">Polecenie trafia też do schowka. Jeśli pole w claude.ai będzie puste, wklej je.</div>
    </div>`;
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

// Plan i ostatni trening jako osobne znaczniki; uwagi planu bez numerów zasad
function znacznikiPlanu(c) {
  const p = c.planObj;
  const tagi = [];
  let uw = '';
  if (p) {
    const cz = [];
    if (p.serie || p.powt) cz.push(`${p.serie || '?'}x${p.powt || '?'}`);
    if (p.ciezar !== '' && p.ciezar != null) cz.push(p.jednostka === 'kg+BW' ? `+${fmt(p.ciezar)} kg` : p.jednostka === 'poz' ? `poz. ${fmt(p.ciezar)}` : `${fmt(p.ciezar)} ${p.jednostka || 'kg'}`);
    if (cz.length) tagi.push(`<span class="tag plan-t">plan: ${esc(cz.join(', '))}</span>`);
    if (p.rir !== '' && p.rir != null && !/^\d{4}-\d\d-\d\dT/.test(String(p.rir))) tagi.push(`<span class="tag">RIR ${esc(p.rir)}</span>`);
    uw = String(p.uwagi || '').replace(/\s*\((z\.|zasada)[^)]*\)/g, '').replace(/[;,]\s*$/, '').trim();
  } else if (c.plan) tagi.push(`<span class="tag plan-t">plan: ${esc(c.plan)}</span>`);
  const o = ostatnioTekst(c.nazwa);
  return `${tagi.length ? `<div class="tagi">${tagi.join('')}</div>` : ''}${o ? `<div class="tagi"><span class="tag last-t">${esc(o)}</span></div>` : ''}${uw ? `<div class="plan-uw">${esc(uw)}</div>` : ''}`;
}

function jednostkaDla(nazwa) {
  const c = ((S.boot && S.boot.cwiczenia) || []).find(x => x.nazwa === nazwa);
  return c ? c.jednostka : 'kg';
}

function ostatnioTekst(nazwa) {
  const o = S.boot && S.boot.ostatnie && S.boot.ostatnie[nazwa];
  if (!o) return '';
  const robocze = o.serie.filter(s => s.typ !== 'R');
  const bw = jednostkaDla(nazwa) === 'kg+BW';
  const s = (robocze.length ? robocze : o.serie).map(x => `${bw && num(x.ciezar) > 0 ? '+' : ''}${fmt(x.ciezar)}×${x.powt}`).join(', ');
  return `ostatni trening: ${dataPL(o.data)}: ${s}`;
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
    ${!d.cwiczenia.length && sesjeZPlanu().length ? `<div class="card"><h3>Ten trening nie ma ćwiczeń</h3><div class="muted" style="margin:4px 0 8px">Wczytaj sesję z planu albo dodaj ćwiczenia ręcznie niżej.</div>
      ${sesjeZPlanu().filter(s => s.data >= dodajDni(dzis(), -3)).map(s => `<button class="btn list-item" data-act="wczytaj" data-k="${esc(s.data + '|' + s.sesja)}"><strong>${esc(s.sesja)}</strong> · ${dzienTyg(s.data)} ${dataKrotka(s.data)}<div class="muted">${s.cwiczenia.map(c => esc(c.nazwa)).join(', ')}</div></button>`).join('')}</div>` : ''}
    ${d.cwiczenia.map((c, ci) => `
    <div class="card" data-ci="${ci}">
      <div class="ex-head">
        <div class="grow">
          <h3>${esc(c.nazwa)}</h3>
          ${znacznikiPlanu(c)}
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
  const grupy = grupyMiesiecy((S.boot && S.boot.waga) || []);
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
    ${grupy.map((m, i) => {
      const poprz = grupy[i + 1];
      const zm = poprz && m.sr !== '' && poprz.sr !== '' ? okr(m.sr - poprz.sr, 2) : null;
      const [r, mm] = m.k.split('-');
      return `<details class="card mies"${i === 0 ? ' open' : ''}>
        <summary><span><b>${MIES[Number(mm) - 1]} ${r}</b></span><span>${m.sr !== '' ? `śr. ${fmt(m.sr)} kg` : ''}${zm != null ? ` <span class="muted">(${zm >= 0 ? '+' : ''}${fmt(zm)})</span>` : ''}</span></summary>
        <div class="muted" style="margin:6px 0">${m.wpisy.length} odczytów${m.min !== '' ? ` · min ${fmt(m.min)} · max ${fmt(m.max)}` : ''} · średnia bez dni zaburzonych</div>
        ${m.wpisy.map(w => `<div class="stat"><span>${dataPL(w.data)} ${w.uwagi ? `<span class="muted">· ${esc(w.uwagi)}</span>` : ''}</span><span>${fmt(w.masa)} kg${w.srednia !== '' && w.srednia != null ? ` <span class="muted">śr. ${fmt(w.srednia)}</span>` : ''}</span></div>`).join('')}
      </details>`;
    }).join('')}`;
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
      <div class="stat"><span>Wersja skryptu w arkuszu</span><span>${S.boot ? (S.boot.skrypt ? esc(S.boot.skrypt) : '<span style="color:var(--warn)">stara</span>') : '–'}</span></div>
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

/* ---------- analityka i wykresy ---------- */
const MIES = ['styczeń', 'luty', 'marzec', 'kwiecień', 'maj', 'czerwiec', 'lipiec', 'sierpień', 'wrzesień', 'październik', 'listopad', 'grudzień'];
const ZAKRESY = [['3m', '3 mies.', 92], ['6m', '6 mies.', 183], ['all', 'wszystko', 0]];
const DZIEN_MS = 864e5;
const ms = k => new Date(k + 'T12:00:00').getTime();
const okr = (v, n = 1) => Math.round(v * 10 ** n) / 10 ** n;
const znak = v => (v > 0 ? '+' : '') + fmt(v);
const WYKRESY = {};   // id -> punkty do podpowiedzi
const PASMO_MASY = [0.3, 0.5];   // zasada 12
const PARTIE = { 'klatka': 'klatka', 'plecy': 'plecy', 'barki': 'barki', 'tył barku': 'barki', 'nogi': 'nogi i tył', 'tył': 'nogi i tył', 'tył uda': 'nogi i tył', 'czworogłowe': 'nogi i tył', 'dwójki': 'nogi i tył', 'pośladki': 'nogi i tył', 'triceps': 'ramiona', 'biceps': 'ramiona' };
const KOLEJNOSC_PARTII = ['klatka', 'plecy', 'barki', 'nogi i tył', 'ramiona'];

function tydzienK(k) { const d = new Date(k + 'T12:00:00'); const dz = (d.getDay() + 6) % 7; d.setDate(d.getDate() - dz); return kluczDaty(d); }
const dataTxt = k => `${dataKrotka(k)}.${k.slice(2, 4)}`;

function odDaty() {
  const z = ZAKRESY.find(x => x[0] === S.zakres) || ZAKRESY[2];
  return z[2] ? kluczDaty(new Date(Date.now() - z[2] * DZIEN_MS)) : '0000';
}

function tygodnieDeloadu() {
  return ((S.boot && S.boot.tygodnie) || []).filter(t => /deload/i.test(t.faza || '') && t.od).map(t => [ms(t.od) - DZIEN_MS / 2, ms(t.do || dodajDni(t.od, 6)) + DZIEN_MS / 2]);
}
const wDeloadzie = (x, pasy) => pasy.some(p => x >= p[0] && x <= p[1]);

// Tygodnie ćwiczenia: najlepszy e1RM, tonaż, serie robocze, najcięższa seria
function tygodnieCwiczenia(nazwa) {
  const g = {};
  ((S.boot.analityka || {})[nazwa] || []).forEach(p => {
    const t = tydzienK(p[0]);
    const w = g[t] || (g[t] = { t, e1: 0, ton: 0, serie: 0, top: null, sesje: 0 });
    w.sesje++;
    if (p[1] > w.e1) { w.e1 = p[1]; w.top = p; }
    w.ton += p[4] || 0;
    w.serie += p[5] || 0;
  });
  return Object.values(g).sort((a, b) => a.t.localeCompare(b.t));
}

// Nachylenie prostej (kg na tydzień) z ostatnich 8 tygodni bez deloadu
function tempo(punkty, pasy) {
  const p = punkty.filter(q => !wDeloadzie(q.x, pasy)).slice(-8);
  if (p.length < 3) return null;
  const n = p.length, mx = p.reduce((a, q) => a + q.x, 0) / n, my = p.reduce((a, q) => a + q.y, 0) / n;
  const sxx = p.reduce((a, q) => a + (q.x - mx) ** 2, 0);
  if (!sxx) return null;
  const nach = p.reduce((a, q) => a + (q.x - mx) * (q.y - my), 0) / sxx;   // kg na ms
  return nach * 7 * DZIEN_MS;
}

/* ---- wykres w SVG: jedna oś Y, oś X proporcjonalna do czasu ----
   o.linia: [{x,y,txt,pr}], o.slupki: [{x,y,txt}], o.tlo: [{x,y,zab}], o.pasy: [[x0,x1]] (deload),
   o.znaczniki: [{x,txt}], o.poziome: [{y,txt}], o.pasY: [y0,y1], o.proj: [{x,y},{x,y}], o.od0: oś od zera */
function wykres(id, o) {
  const W = 600, H = o.h || 250, L = 56, R = 14, T = 18, B = 34;
  const glowne = o.linia || o.slupki || [];
  if (glowne.length < 2) return '<div class="muted">Za mało danych na wykres.</div>';
  const ys = glowne.map(p => p.y).concat((o.tlo || []).map(p => p.y), (o.poziome || []).map(p => p.y), o.pasY || [], (o.proj || []).map(p => p.y));
  let ymin = Math.min(...ys), ymax = Math.max(...ys);
  if (o.od0 || o.slupki) { ymin = Math.min(0, ymin); ymax = Math.max(0, ymax); }
  const k = krokOsi(ymin, ymax);
  ymin = Math.floor(ymin / k) * k; ymax = Math.ceil(ymax / k) * k; if (ymax === ymin) ymax += k;
  const xs = glowne.map(p => p.x).concat((o.proj || []).map(p => p.x));
  let xmin = Math.min(...xs), xmax = Math.max(...xs);
  const polS = o.slupki ? 3.5 * DZIEN_MS : 0; xmin -= polS; xmax += polS;
  const sx = x => L + (x - xmin) / ((xmax - xmin) || 1) * (W - L - R);
  const sy = y => T + (1 - (y - ymin) / (ymax - ymin)) * (H - T - B);
  let s = '';
  (o.pasy || []).forEach(([a, b]) => { if (b < xmin || a > xmax) return; const x0 = sx(Math.max(a, xmin)), x1 = sx(Math.min(b, xmax)); s += `<rect x="${x0}" y="${T}" width="${Math.max(x1 - x0, 2)}" height="${H - T - B}" class="ch-pas"/>`; });
  if (o.pasY) s += `<rect x="${L}" y="${sy(o.pasY[1])}" width="${W - L - R}" height="${sy(o.pasY[0]) - sy(o.pasY[1])}" class="ch-pasY"/>`;
  for (let y = ymin; y <= ymax + 1e-9; y += k) s += `<line x1="${L}" x2="${W - R}" y1="${sy(y)}" y2="${sy(y)}" class="ch-grid"/><text x="${L - 8}" y="${sy(y) + 6}" class="ch-ax" text-anchor="end">${fmt(okr(y, 2))}</text>`;
  const mies = [];
  const d0 = new Date(xmin);
  for (let d = new Date(d0.getFullYear(), d0.getMonth() + 1, 1); d.getTime() <= xmax; d.setMonth(d.getMonth() + 1)) mies.push(new Date(d));
  const co = Math.ceil(mies.length / 6) || 1;
  mies.forEach((d, i) => { if (i % co) return; const x = sx(d.getTime()); s += `<line x1="${x}" x2="${x}" y1="${H - B}" y2="${H - B + 5}" class="ch-grid"/><text x="${x}" y="${H - 8}" class="ch-ax" text-anchor="middle">${MIES[d.getMonth()].slice(0, 3)}${d.getMonth() === 0 ? ' ' + String(d.getFullYear()).slice(2) : ''}</text>`; });
  let ostZn = -1e9, rzad = 0;
  (o.znaczniki || []).forEach(m => { if (m.x < xmin || m.x > xmax) return; const x = sx(m.x); rzad = x - ostZn < 130 ? 1 - rzad : 0; ostZn = x; s += `<line x1="${x}" x2="${x}" y1="${T}" y2="${H - B}" class="ch-znak"/><text x="${x + 5}" y="${T + 16 + rzad * 22}" class="ch-ax">${esc(m.txt)}</text>`; });
  (o.poziome || []).forEach(p => { s += `<line x1="${L}" x2="${W - R}" y1="${sy(p.y)}" y2="${sy(p.y)}" class="ch-cel"/><text x="${W - R}" y="${sy(p.y) - 6}" class="ch-ax" text-anchor="end">${esc(p.txt)}</text>`; });
  if (o.slupki) {
    const bw = Math.max(Math.min((W - L - R) / (o.slupki.length + 1) * 0.7, 26), 3);
    o.slupki.forEach(p => { const y0 = sy(0), y1 = sy(p.y); s += `<rect x="${sx(p.x) - bw / 2}" y="${Math.min(y0, y1)}" width="${bw}" height="${Math.max(Math.abs(y1 - y0), 1)}" rx="2" class="${p.cls || 'ch-bar'}"/>`; });
  }
  (o.tlo || []).forEach(p => { s += `<circle cx="${sx(p.x)}" cy="${sy(p.y)}" r="3.5" class="${p.zab ? 'ch-tlo zab' : 'ch-tlo'}"/>`; });
  if (o.proj) s += `<line x1="${sx(o.proj[0].x)}" y1="${sy(o.proj[0].y)}" x2="${sx(o.proj[1].x)}" y2="${sy(o.proj[1].y)}" class="ch-proj"/>`;
  if (o.linia) {
    s += `<polyline points="${o.linia.map(p => `${sx(p.x)},${sy(p.y)}`).join(' ')}" class="ch-line"/>`;
    if (o.linia.length <= 45) o.linia.forEach(p => { s += `<circle cx="${sx(p.x)}" cy="${sy(p.y)}" r="${p.pr ? 7 : 5}" class="${p.pr ? 'ch-dot pr' : 'ch-dot'}"/>`; });
  }
  s += `<line class="ch-cross" x1="0" x2="0" y1="${T}" y2="${H - B}" visibility="hidden"/><circle class="ch-hl" r="7" visibility="hidden"/>`;
  WYKRESY[id] = { pts: glowne.map(p => ({ ...p, px: sx(p.x), py: sy(p.y) })), W };
  return `<div class="chart" data-chart="${id}"><svg viewBox="0 0 ${W} ${H}" role="img" aria-label="wykres">${s}</svg><div class="ch-tip" hidden></div></div>`;
}

function krokOsi(min, max) {
  const r = max - min || 1;
  return [0.1, 0.2, 0.25, 0.5, 1, 2, 2.5, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1000, 2000, 2500, 5000, 10000].find(s => r / s <= 5) || 20000;
}

function podpowiedz(e) {
  const box = e.target.closest('.chart');
  if (!box) return;
  const d = WYKRESY[box.dataset.chart];
  if (!d) return;
  const svg = box.querySelector('svg'), r = svg.getBoundingClientRect();
  const x = (e.clientX - r.left) / r.width * d.W;
  let best = d.pts[0];
  d.pts.forEach(p => { if (Math.abs(p.px - x) < Math.abs(best.px - x)) best = p; });
  const cross = svg.querySelector('.ch-cross'), hl = svg.querySelector('.ch-hl'), tip = box.querySelector('.ch-tip');
  cross.setAttribute('x1', best.px); cross.setAttribute('x2', best.px); cross.setAttribute('visibility', 'visible');
  hl.setAttribute('cx', best.px); hl.setAttribute('cy', best.py); hl.setAttribute('visibility', 'visible');
  tip.hidden = false;
  tip.innerHTML = best.txt;
  const lewo = best.px / d.W * r.width;
  tip.style.left = Math.min(Math.max(lewo - tip.offsetWidth / 2, 0), r.width - tip.offsetWidth) + 'px';
}

/* ---- wyliczenia trenera ---- */
function analizaBoju(nazwa, pasy) {
  const tyg = tygodnieCwiczenia(nazwa).filter(w => w.e1 > 0);
  const pkt = tyg.map(w => ({ x: ms(w.t) + 3 * DZIEN_MS, y: w.e1, w }));
  let rek = 0;
  pkt.forEach(p => { p.pr = p.y > rek && rek > 0; rek = Math.max(rek, p.y); });
  const tem = tempo(pkt, pasy);
  const cel = S.boot.cele && S.boot.cele[nazwa];
  const celE = cel ? num(cel.e1rm) : null;
  const ostatni = pkt.length ? pkt[pkt.length - 1] : null;
  const naj = rek;
  let prognoza = null;
  if (celE && naj < celE && tem && tem > 0.1) {
    const tygDo = (celE - naj) / tem;
    if (tygDo < 104) prognoza = { x: Date.now() + tygDo * 7 * DZIEN_MS, y: celE };
  }
  const ostRek = pkt.filter(p => p.y === naj).pop();
  const tygBezRek = ostRek ? Math.floor((Date.now() - ostRek.x) / (7 * DZIEN_MS)) : 0;
  return { tyg, pkt, tem, cel, celE, naj, ostatni, prognoza, tygBezRek };
}

function stojace(pasy) {
  const cw = S.boot.cwiczenia || [];
  const out = [];
  cw.filter(c => c.rola === 'bój główny' || c.rola === 'pomocnicze').forEach(c => {
    const a = analizaBoju(c.nazwa, pasy);
    if (a.pkt.length < 4 || !a.ostatni) return;
    const poRek = a.pkt.filter(p => p.x > (a.pkt.find(q => q.y === a.naj) || {}).x).length;
    if (a.tygBezRek >= 3 && poRek >= 2 && (Date.now() - a.ostatni.x) < 21 * DZIEN_MS) out.push({ nazwa: c.nazwa, tyg: a.tygBezRek, naj: a.naj });
  });
  return out.sort((a, b) => b.tyg - a.tyg);
}

function tygodnieMasy() {
  const g = {};
  (S.boot.waga || []).forEach(w => {
    if (w.zab || num(w.masa) === '') return;
    const t = tydzienK(w.data);
    (g[t] = g[t] || []).push(num(w.masa));
  });
  const dzisT = tydzienK(dzis());
  return Object.keys(g).sort().map(t => ({ t, x: ms(t) + 3 * DZIEN_MS, sr: okr(g[t].reduce((a, b) => a + b, 0) / g[t].length, 2), n: g[t].length, pelny: t < dzisT }))
    .map((w, i, a) => ({ ...w, zm: i ? okr(w.sr - a[i - 1].sr, 2) : null }));
}

function startMasy() {
  const t = (S.boot.tygodnie || []);
  let start = null;
  t.forEach((w, i) => { if (/^masa/i.test(w.blok || '') && (!i || !/^masa/i.test(t[i - 1].blok || ''))) start = w.od; });
  return start;
}

function seriePartii() {
  const cw = {};
  (S.boot.cwiczenia || []).forEach(c => { const p = PARTIE[String(c.partia || '').split(' /')[0].trim()]; if (p) cw[c.nazwa] = p; });
  const g = {};
  Object.entries(S.boot.analityka || {}).forEach(([nz, dni]) => {
    const p = cw[nz]; if (!p) return;
    dni.forEach(d => { const t = tydzienK(d[0]); g[t] = g[t] || {}; g[t][p] = (g[t][p] || 0) + (d[5] || 0); });
  });
  return g;
}

function wykonanieTyg() {
  const g = {};
  (S.boot.wykonanie || []).forEach(d => {
    const t = tydzienK(d[0]);
    const w = g[t] || (g[t] = { ok: 0, prz: 0, pom: 0, nazwy: [] });
    w.ok += d[1]; w.prz += d[2]; w.pom += d[3]; w.nazwy.push(...d[4].map(n => `${n} (${dataKrotka(d[0])})`));
  });
  return g;
}

/* ---- widoki ---- */
function kartaBoju(nazwa, id, pasy, od) {
  const a = analizaBoju(nazwa, pasy);
  const pkt = a.pkt.filter(p => p.w.t >= tydzienK(od === '0000' ? '2000-01-03' : od));
  if (!pkt.length) return '';
  const bw = jednostkaDla(nazwa) === 'kg+BW';
  const linia = pkt.map(p => ({ x: p.x, y: p.y, pr: p.pr, txt: `<b>tydzień od ${dataTxt(p.w.t)}</b>${p.pr ? ' · rekord' : ''}<br>e1RM ${fmt(p.y)} kg<br>najlepsza seria: ${bw ? '+' + fmt(okr(p.w.top[2] - wagaDnia(p.w.top[0]))) : fmt(p.w.top[2])}×${p.w.top[3]} (${dataKrotka(p.w.top[0])})` }));
  const tyg = a.tyg.filter(w => w.t >= tydzienK(od === '0000' ? '2000-01-03' : od) && w.ton > 0);
  const slupki = tyg.map(w => ({ x: ms(w.t) + 3 * DZIEN_MS, y: w.ton, txt: `<b>tydzień od ${dataTxt(w.t)}</b><br>objętość ${fmt(w.ton)} kg<br>${w.serie} serii roboczych, ${w.sesje} ${w.sesje === 1 ? 'sesja' : 'sesje'}` }));
  const ostT = a.tyg[a.tyg.length - 1];
  const sr6 = a.tyg.slice(-7, -1);
  const srTon = sr6.length ? Math.round(sr6.reduce((x, w) => x + w.ton, 0) / sr6.length) : null;
  const opisTempa = a.tem == null ? 'za mało tygodni na tempo' : `${znak(okr(a.tem, 2))} kg/tydz. (8 tyg. bez deloadu)`;
  let opisCelu = '';
  if (a.cel) {
    if (a.naj >= a.celE) opisCelu = `cel ${fmt(a.cel.ciezar)}×${a.cel.powt} osiągnięty`;
    else if (a.prognoza) opisCelu = `cel ${fmt(a.cel.ciezar)}×${a.cel.powt}: przy tym tempie ok. ${dataTxt(kluczDaty(new Date(a.prognoza.x)))}`;
    else opisCelu = `cel ${fmt(a.cel.ciezar)}×${a.cel.powt}: brakuje ${fmt(okr(a.celE - a.naj))} kg e1RM, obecne tempo nie daje prognozy`;
  }
  const proj = a.prognoza && pkt.length ? [{ x: pkt[pkt.length - 1].x, y: pkt[pkt.length - 1].y }, a.prognoza] : null;
  return `<div class="card">
    <div class="ex-head"><h3>${esc(nazwa)}</h3><span class="muted">${a.tyg.length} tyg.</span></div>
    <div class="ch-kpi"><span><b>${fmt(a.naj)}</b> kg najlepszy e1RM</span><span>${opisTempa}</span>${a.tygBezRek >= 3 ? `<span class="warn-t">bez rekordu od ${a.tygBezRek} tyg.</span>` : ''}</div>
    ${opisCelu ? `<div class="muted" style="margin-top:4px">${opisCelu}</div>` : ''}
    <div class="ch-tytul">Siła: najlepszy e1RM w tygodniu</div>
    ${wykres(id + 's', { linia, pasy, poziome: a.celE && a.celE <= a.naj * 1.15 ? [{ y: a.celE, txt: 'cel ' + fmt(a.celE) }] : [], proj })}
    <div class="ch-tytul">Objętość: kilogramy razy powtórzenia w tygodniu (bez rozgrzewki)</div>
    ${wykres(id + 'v', { slupki, pasy, h: 180 })}
    <div class="muted">ostatni tydzień: ${ostT ? `${fmt(ostT.ton)} kg, ${ostT.serie} serii` : '–'}${srTon != null ? ` · średnio z 6 poprzednich: ${fmt(srTon)} kg` : ''}${bw ? ' · obciążenie liczone z masą ciała' : ''}</div>
  </div>`;
}

function wagaDnia(k) {
  const w = (S.boot.waga || []).filter(x => x.data <= k).pop();
  return w ? num(w.masa) || 0 : 0;
}

function vAnalityka() {
  if (!S.boot || !S.boot.analityka || !S.boot.wykonanie) return `<h2>Analityka</h2><div class="card"><div class="muted">${S.boot ? 'Skrypt w arkuszu, z którego pobrano dane, to starsza wersja. Wklej nowy Code.gs i wdróż go jako nową wersję tego samego wdrożenia (Wdróż → Zarządzaj wdrożeniami → ołówek → Nowa wersja), a potem pobierz dane jeszcze raz.' : 'Brak pobranych danych.'}</div>
      ${S.lastError ? `<div class="warn-box">Ostatni błąd: ${esc(S.lastError)}</div>` : ''}
      <button class="btn main block" style="margin-top:10px" data-act="pull">Pobierz dane z arkusza</button></div>`;
  const pasy = tygodnieDeloadu();
  const od = odDaty();
  const cw = S.boot.cwiczenia || [];
  const glowne = cw.filter(c => c.rola === 'bój główny' && tygodnieCwiczenia(c.nazwa).filter(w => w.e1 > 0).length > 1).map(c => c.nazwa);
  const inne = Object.keys(S.boot.analityka).filter(n => !glowne.includes(n) && S.boot.analityka[n].filter(p => p[1] > 0 || p[4] > 0).length > 2).sort((a, b) => a.localeCompare(b, 'pl'));
  if (!S.inne || !inne.includes(S.inne)) S.inne = inne.includes('Wyciskanie nad głowę (OHP)') ? 'Wyciskanie nad głowę (OHP)' : inne[0];

  // masa
  const tm = tygodnieMasy();
  const pelne = tm.filter(w => w.pelny && w.zm != null);
  const ost4 = pelne.slice(-4);
  const tempoMasy = ost4.length ? okr(ost4.reduce((a, w) => a + w.zm, 0) / ost4.length, 2) : null;
  const ost2 = pelne.slice(-2);
  let sygnalMasy = '';
  if (ost2.length === 2 && ost2.every(w => w.zm < PASMO_MASY[0])) sygnalMasy = 'Dwa tygodnie poniżej +0,3 kg: kalorie w górę o 100–150 (z. 12).';
  else if (ost2.length === 2 && ost2.every(w => w.zm > PASMO_MASY[1])) sygnalMasy = 'Dwa tygodnie powyżej +0,5 kg: kalorie w dół o 100–150 (z. 12).';
  const st = startMasy();
  const tmZakres = tm.filter(w => w.t >= tydzienK(od === '0000' ? '2000-01-03' : od));
  const znaczniki = (S.boot.dietaHist || []).map((d, i, a) => ({ x: ms(d.od), txt: `${fmt(d.kcal)} kcal`, kcal: d.kcal, prev: i ? a[i - 1].kcal : null })).filter(d => d.kcal !== d.prev);
  const lutyK = '2027-02-01';
  const ostM = tm.filter(w => w.pelny).pop();
  const prognozaLuty = ostM && tempoMasy != null && ostM.t < lutyK ? okr(ostM.sr + tempoMasy * (ms(lutyK) - ostM.x) / (7 * DZIEN_MS), 1) : null;

  // bilans od startu masy
  let bilans = '';
  if (st) {
    const m0 = tm.find(w => w.t >= tydzienK(st)), m1 = tm.filter(w => w.pelny).pop();
    const linie = glowne.map(n => {
      const t = tygodnieCwiczenia(n).filter(w => w.e1 > 0);
      const przed = t.filter(w => w.t < tydzienK(st)).slice(-4), po = t.filter(w => w.t >= tydzienK(st));
      const baza = przed.length ? Math.max(...przed.map(w => w.e1)) : (po[0] && po[0].e1);
      const teraz = po.length ? Math.max(...po.map(w => w.e1)) : null;
      return baza && teraz ? `<div class="stat"><span>${esc(n)}</span><span>${znak(okr(teraz - baza))} kg e1RM</span></div>` : '';
    }).join('');
    if (m0 && m1) bilans = `<div class="ch-tytul">Od startu masy (${dataTxt(st)})</div><div class="stat"><span>Masa ciała (średnie tygodniowe)</span><span>${znak(okr(m1.sr - m0.sr, 1))} kg</span></div>${linie}`;
  }

  // sygnały trenera
  const stoi = stojace(pasy);
  const wt = wykonanieTyg();
  const tygK = Object.keys(wt).sort();
  const ost2T = tygK.slice(-2);
  const pominiete = ost2T.flatMap(t => wt[t].nazwy);
  const ostDeload = pasy.filter(p => p[1] < Date.now()).pop();
  const tygOdDeloadu = ostDeload ? Math.floor((Date.now() - ostDeload[1]) / (7 * DZIEN_MS)) : null;

  // objętość partii i wykonanie: ostatnie 6 tygodni
  const sp = seriePartii();
  const kol = [...new Set(Object.keys(sp).concat(tygK))].sort().slice(-6);
  const tabela = `<div class="tab-wrap"><table class="tab"><thead><tr><th></th>${kol.map(t => `<th>${dataKrotka(t)}</th>`).join('')}</tr></thead><tbody>
    ${KOLEJNOSC_PARTII.map(p => `<tr><td>${p}</td>${kol.map(t => `<td>${(sp[t] && sp[t][p]) || '–'}</td>`).join('')}</tr>`).join('')}
    <tr class="sum"><td>wykonanie</td>${kol.map(t => { const w = wt[t]; const n = w ? w.ok + w.prz + w.pom : 0; return `<td>${n ? Math.round((w.ok + w.prz * 0.5) / n * 100) + '%' : '–'}</td>`; }).join('')}</tr>
  </tbody></table></div>`;

  const kafelBoju = n => {
    const a = analizaBoju(n, pasy);
    const krotka = n === 'Martwy ciąg trap bar' ? 'Trap bar' : n.replace('Wyciskanie leżąc', 'Wyciskanie leżąc');
    const prog = a.cel ? (a.naj >= a.celE ? 'cel osiągnięty' : a.prognoza ? `cel ok. ${dataTxt(kluczDaty(new Date(a.prognoza.x)))}` : 'tempo za małe na cel') : '';
    return `<div class="kafel"><div class="muted">${esc(krotka)}</div><b>${fmt(a.naj)}</b><div class="muted">${a.tem == null ? '–' : znak(okr(a.tem, 1)) + ' kg/tydz.'}${prog ? ' · ' + prog : ''}</div></div>`;
  };
  const statusMasy = tempoMasy == null ? '' : tempoMasy < PASMO_MASY[0] ? 'poniżej celu' : tempoMasy > PASMO_MASY[1] ? 'powyżej celu' : 'w celu';

  return `<h2>Analityka</h2>
    <div class="chips" style="margin-bottom:12px">${ZAKRESY.map(z => `<button class="chip${(S.zakres || 'all') === z[0] ? ' on' : ''}" data-act="zakres" data-z="${z[0]}">${z[1]}</button>`).join('')}</div>

    <div class="card">
      <h3>Podsumowanie</h3>
      <div class="kafle">
        <div class="kafel"><div class="muted">Masa: tempo 4 tyg.</div><b>${tempoMasy == null ? '–' : znak(tempoMasy) + ' kg'}</b><div class="muted">${statusMasy} (cel +0,3 do +0,5)</div></div>
        ${glowne.map(kafelBoju).join('')}
      </div>
      <div class="ch-tytul">Sygnały</div>
      ${sygnalMasy ? `<div class="warn-box">${sygnalMasy}</div>` : ''}
      ${tygOdDeloadu != null ? `<div class="stat"><span>Tygodnie od ostatniego deloadu</span><span>${tygOdDeloadu}</span></div>` : ''}
      ${stoi.length ? stoi.map(x => `<div class="stat"><span>${esc(x.nazwa)}</span><span class="warn-t">bez rekordu od ${x.tyg} tyg.</span></div>`).join('') : '<div class="stat"><span>Ćwiczenia bez postępu</span><span>brak</span></div>'}
      ${pominiete.length ? `<div class="stat"><span>Pominięte w ostatnich 2 tyg.</span><span class="r">${esc(pominiete.join(', '))}</span></div>` : ''}
    </div>

    ${glowne.map((n, i) => kartaBoju(n, 'b' + i, pasy, od)).join('')}

    <div class="card">
      <h3>Masa i dieta</h3>
      <div class="ch-kpi"><span><b>${ostM ? fmt(ostM.sr) : '–'}</b> kg średnia ostatniego pełnego tygodnia</span>${prognozaLuty ? `<span>prognoza na 1.02: ok. ${fmt(prognozaLuty)} kg</span>` : ''}</div>
      <div class="ch-tytul">Średnia tygodniowa masy (bez dni zaburzonych), pionowe kreski to zmiany kalorii</div>
      ${wykres('mw', { linia: tmZakres.map(w => ({ x: w.x, y: w.sr, txt: `<b>tydzień od ${dataTxt(w.t)}</b><br>średnia ${fmt(w.sr)} kg (${w.n} odcz.)${w.zm != null ? `<br>zmiana ${znak(w.zm)} kg` : ''}${w.pelny ? '' : '<br>tydzień w toku'}` })), znaczniki })}
      <div class="ch-tytul">Zmiana tydzień do tygodnia, zielony pas to cel +0,3 do +0,5 kg</div>
      ${wykres('mz', { slupki: tmZakres.filter(w => w.zm != null && w.pelny).map(w => ({ x: w.x, y: w.zm, cls: w.zm >= PASMO_MASY[0] && w.zm <= PASMO_MASY[1] ? 'ch-bar' : 'ch-bar poza', txt: `<b>tydzień od ${dataTxt(w.t)}</b><br>zmiana ${znak(w.zm)} kg<br>${w.zm < PASMO_MASY[0] ? 'poniżej celu' : w.zm > PASMO_MASY[1] ? 'powyżej celu' : 'w celu'}` })), pasY: PASMO_MASY, h: 180 })}
      ${bilans}
    </div>

    <div class="card">
      <h3>Objętość i wykonanie</h3>
      <div class="muted" style="margin:4px 0 8px">Serie robocze na partię w tygodniu (zapisane serie, bez rozgrzewki) i odsetek wykonanych ćwiczeń z planu. Kolumny to poniedziałki.</div>
      ${tabela}
    </div>

    ${inne.length ? `<div class="card"><label>Pozostałe ćwiczenia</label><select id="aInne">${inne.map(n => `<option${n === S.inne ? ' selected' : ''}>${esc(n)}</option>`).join('')}</select></div>${kartaBoju(S.inne, 'x', pasy, od) || '<div class="card muted">To ćwiczenie nie ma zapisanych ciężarów.</div>'}` : ''}
    <div class="muted">e1RM = ciężar × (1 + powtórzenia/30) z najlepszej serii roboczej (wzór Epleya, 1–12 powtórzeń). Szare pasy to tygodnie deloadu, większe kropki to rekordy, przerywana linia to prognoza przy obecnym tempie. Dotknij wykresu, żeby zobaczyć szczegóły.</div>`;
}

/* ---------- waga: podział na miesiące ---------- */
function grupyMiesiecy(lista) {
  const g = {};
  lista.forEach(w => { (g[w.data.slice(0, 7)] = g[w.data.slice(0, 7)] || []).push(w); });
  return Object.keys(g).sort().reverse().map(k => {
    const czyste = g[k].filter(w => !w.zab && num(w.masa) !== '').map(w => num(w.masa));
    const sr = czyste.length ? okr(czyste.reduce((a, b) => a + b, 0) / czyste.length, 2) : '';
    return { k, wpisy: g[k].slice().reverse(), sr, min: czyste.length ? Math.min(...czyste) : '', max: czyste.length ? Math.max(...czyste) : '' };
  });
}

function render() {
  document.querySelectorAll('.tabs button').forEach(b => b.classList.toggle('on', b.dataset.tab === S.tab));
  const v = { trening: vTrening, waga: vWaga, analityka: vAnalityka, tydzien: vTydzien, ustawienia: vUstawienia }[S.tab];
  $('#view').innerHTML = v();
  badge();
}

/* ---------- zdarzenia ---------- */
document.addEventListener('click', async e => {
  const tab = e.target.closest('.tabs button');
  if (tab) { S.tab = tab.dataset.tab; render(); window.scrollTo(0, 0); return; }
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
    case 'wczytaj': {
      const s = sesjeZPlanu().find(x => x.data + '|' + x.sesja === b.dataset.k);
      if (s) { const uw = S.draft ? S.draft.uwagi : ''; nowyTrening(s); if (uw) { S.draft.uwagi = uw; zapiszDraft(); } }
      break;
    }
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
    case 'przeglad': kopiujPolecenie(); return;
    case 'zakres': S.zakres = b.dataset.z; render(); return;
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
  if (t.id === 'pUwagi') { const a = $('#pLink'); if (a) a.href = linkPrzegladu(t.value.trim()); return; }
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

document.addEventListener('pointerdown', podpowiedz);
document.addEventListener('pointermove', e => { if (e.buttons || e.pointerType === 'mouse') podpowiedz(e); });
document.addEventListener('change', e => { if (e.target.id === 'aInne') { S.inne = e.target.value; render(); } });

window.addEventListener('online', () => synchronizuj(true));
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') synchronizuj(true); });

/* ---------- start ---------- */
(async function start() {
  S.cfg = (await db.get('cfg')) || S.cfg;
  S.boot = (await db.get('boot')) || null;
  S.draft = (await db.get('draft')) || null;
  if (S.draft && !S.draft.cwiczenia.length && !S.draft.uwagi && S.draft.data < dzis()) { S.draft = null; await db.del('draft'); }
  S.lastSync = (await db.get('lastSync')) || null;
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
