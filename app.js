'use strict';
/* Strefa Pakowania: zapis treningu offline, kolejka i synchronizacja z Google Sheets. */

const WERSJA = '1.4.2';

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
const ms = k => new Date(k + 'T12:00:00').getTime();
const okr = (v, n = 1) => Math.round(v * 10 ** n) / 10 ** n;
const WYKRESY = {};   // id -> dane do podpowiedzi

function odcinek(lista, klucz) {
  const z = ZAKRESY.find(x => x[0] === S.zakres) || ZAKRESY[2];
  if (!z[2] || !lista.length) return lista;
  const od = kluczDaty(new Date(Date.now() - z[2] * 864e5));
  return lista.filter(p => klucz(p) >= od);
}

function krokOsi(min, max) {
  const r = max - min || 1;
  const k = [1, 2, 2.5, 5, 10, 20, 25, 50].find(s => r / s <= 5) || 100;
  return k;
}

/* Wykres liniowy w SVG: jedna oś Y, oś X proporcjonalna do czasu.
   seria: [{x: ms, y, txt}], tlo: opcjonalne punkty surowe (waga), cel: liczba */
function wykres(id, { seria, tlo = [], cel = null, jedn = 'kg' }) {
  const W = 600, H = 260, L = 52, R = 12, T = 16, B = 34;
  const wszystkie = seria.concat(tlo);
  if (seria.length < 2) return '<div class="muted">Za mało danych na wykres.</div>';
  let ymin = Math.min(...wszystkie.map(p => p.y)), ymax = Math.max(...wszystkie.map(p => p.y));
  if (cel != null && cel <= ymax * 1.15) ymax = Math.max(ymax, cel);
  const k = krokOsi(ymin, ymax);
  ymin = Math.floor(ymin / k) * k; ymax = Math.ceil(ymax / k) * k;
  if (ymax === ymin) ymax += k;
  const xmin = Math.min(...wszystkie.map(p => p.x)), xmax = Math.max(...wszystkie.map(p => p.x));
  const sx = x => L + (x - xmin) / ((xmax - xmin) || 1) * (W - L - R);
  const sy = y => T + (1 - (y - ymin) / (ymax - ymin)) * (H - T - B);
  let s = '';
  for (let y = ymin; y <= ymax + 1e-9; y += k) {
    s += `<line x1="${L}" x2="${W - R}" y1="${sy(y)}" y2="${sy(y)}" class="ch-grid"/><text x="${L - 6}" y="${sy(y) + 4}" class="ch-ax" text-anchor="end">${fmt(okr(y))}</text>`;
  }
  // etykiety miesięcy na osi X (co tyle, żeby się nie zderzały)
  const d0 = new Date(xmin), mies = [];
  for (let d = new Date(d0.getFullYear(), d0.getMonth() + 1, 1); d.getTime() <= xmax; d.setMonth(d.getMonth() + 1)) mies.push(new Date(d));
  const co = Math.ceil(mies.length / 6) || 1;
  mies.forEach((d, i) => {
    if (i % co) return;
    const x = sx(d.getTime());
    s += `<line x1="${x}" x2="${x}" y1="${H - B}" y2="${H - B + 4}" class="ch-grid"/><text x="${x}" y="${H - 10}" class="ch-ax" text-anchor="middle">${MIES[d.getMonth()].slice(0, 3)}${d.getMonth() === 0 ? ' ' + String(d.getFullYear()).slice(2) : ''}</text>`;
  });
  if (cel != null && cel <= ymax) {
    s += `<line x1="${L}" x2="${W - R}" y1="${sy(cel)}" y2="${sy(cel)}" class="ch-cel"/><text x="${W - R}" y="${sy(cel) - 4}" class="ch-ax" text-anchor="end">cel ${fmt(cel)}</text>`;
  }
  tlo.forEach(p => { s += `<circle cx="${sx(p.x)}" cy="${sy(p.y)}" r="3.5" class="${p.zab ? 'ch-tlo zab' : 'ch-tlo'}"/>`; });
  s += `<polyline points="${seria.map(p => `${sx(p.x)},${sy(p.y)}`).join(' ')}" class="ch-line"/>`;
  if (seria.length <= 40) seria.forEach(p => { s += `<circle cx="${sx(p.x)}" cy="${sy(p.y)}" r="5.5" class="ch-dot"/>`; });
  s += `<line class="ch-cross" x1="0" x2="0" y1="${T}" y2="${H - B}" visibility="hidden"/><circle class="ch-hl" r="7" visibility="hidden"/>`;
  WYKRESY[id] = { pts: seria.map(p => ({ ...p, px: sx(p.x), py: sy(p.y) })), W, jedn };
  return `<div class="chart" data-chart="${id}"><svg viewBox="0 0 ${W} ${H}" role="img" aria-label="wykres">${s}</svg><div class="ch-tip" hidden></div></div>`;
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

function kartaBoju(nazwa, i) {
  const dane = (S.boot.analityka || {})[nazwa] || [];
  const pkt = odcinek(dane.filter(p => p[1] > 0), p => p[0]);
  if (!pkt.length) return '';
  const cel = S.boot.cele && S.boot.cele[nazwa];
  const celE = cel ? num(cel.e1rm) : null;
  const bw = jednostkaDla(nazwa) === 'kg+BW';
  const seria = pkt.map(p => ({
    x: ms(p[0]), y: p[1],
    txt: `<b>${dataKrotka(p[0])}.${p[0].slice(2, 4)}</b> e1RM ${fmt(p[1])} kg<br>najcięższa seria: ${bw ? '+' + fmt(okr(p[2] - wagaDnia(p[0]))) : fmt(p[2])}×${p[3]}`
  }));
  const naj = Math.max(...pkt.map(p => p[1]));
  const zm = okr(pkt[pkt.length - 1][1] - pkt[0][1]);
  return `<div class="card">
    <div class="ex-head"><h3>${esc(nazwa)}</h3><span class="muted">${pkt.length} sesji</span></div>
    <div class="ch-kpi"><span><b>${fmt(naj)}</b> kg najlepszy e1RM</span><span>${zm >= 0 ? '+' : ''}${fmt(zm)} kg w zakresie</span>${cel ? `<span>cel ${fmt(cel.ciezar)}×${cel.powt}${celE && celE > naj ? ` · brakuje ${fmt(okr(celE - naj))} kg` : ''}</span>` : ''}</div>
    ${wykres('b' + i, { seria, cel: celE })}
    ${bw ? '<div class="muted">e1RM liczony z masą ciała i obciążeniem.</div>' : ''}
  </div>`;
}

function wagaDnia(k) {
  const w = (S.boot.waga || []).filter(x => x.data <= k).pop();
  return w ? num(w.masa) || 0 : 0;
}

function vAnalityka() {
  if (!S.boot || !S.boot.analityka) return `<h2>Analityka</h2><div class="card"><div class="muted">${S.boot ? 'Skrypt w arkuszu, z którego pobrano dane, to stara wersja: nie wysyła historii serii ani tygodni. Wklej nowy Code.gs i wdróż go jako nową wersję tego samego wdrożenia (Wdróż → Zarządzaj wdrożeniami → ołówek → Nowa wersja), a potem pobierz dane jeszcze raz.' : 'Brak pobranych danych.'}</div>
      ${S.lastError ? `<div class="warn-box">Ostatni błąd: ${esc(S.lastError)}</div>` : ''}
      <button class="btn main block" style="margin-top:10px" data-act="pull">Pobierz dane z arkusza</button></div>`;
  const cw = S.boot.cwiczenia || [];
  const glowne = cw.filter(c => c.rola === 'bój główny' && (S.boot.analityka[c.nazwa] || []).length > 1).map(c => c.nazwa);
  const inne = Object.keys(S.boot.analityka).filter(n => !glowne.includes(n) && S.boot.analityka[n].filter(p => p[1] > 0).length > 2).sort((a, b) => a.localeCompare(b, 'pl'));
  if (!S.inne || !inne.includes(S.inne)) S.inne = inne.includes('Wyciskanie nad głowę (OHP)') ? 'Wyciskanie nad głowę (OHP)' : inne[0];
  // waga: surowe odczyty w tle, średnia 7 dni jako linia
  const wg = odcinek((S.boot.waga || []).filter(w => num(w.masa) !== ''), w => w.data);
  const sr = wg.filter(w => num(w.srednia) !== '').map(w => ({ x: ms(w.data), y: num(w.srednia), txt: `<b>${dataKrotka(w.data)}.${w.data.slice(2, 4)}</b> średnia 7 dni ${fmt(w.srednia)} kg<br>odczyt ${fmt(w.masa)} kg${w.zab ? ' (zaburzony)' : ''}` }));
  const tlo = wg.map(w => ({ x: ms(w.data), y: num(w.masa), zab: w.zab }));
  const zmW = sr.length > 1 ? okr(sr[sr.length - 1].y - sr[0].y, 2) : 0;
  return `<h2>Analityka</h2>
    <div class="chips" style="margin-bottom:12px">${ZAKRESY.map(z => `<button class="chip${(S.zakres || 'all') === z[0] ? ' on' : ''}" data-act="zakres" data-z="${z[0]}">${z[1]}</button>`).join('')}</div>
    ${glowne.map((n, i) => kartaBoju(n, i)).join('')}
    <div class="card">
      <div class="ex-head"><h3>Masa ciała</h3><span class="muted">${wg.length} odczytów</span></div>
      <div class="ch-kpi"><span><b>${sr.length ? fmt(sr[sr.length - 1].y) : '–'}</b> kg średnia 7 dni</span><span>${zmW >= 0 ? '+' : ''}${fmt(zmW)} kg w zakresie</span></div>
      ${wykres('waga', { seria: sr, tlo })}
      <div class="ch-leg"><span><i class="lg-line"></i>średnia 7 dni</span><span><i class="lg-dot"></i>odczyt</span><span><i class="lg-dot zab"></i>zaburzony</span></div>
    </div>
    ${inne.length ? `<div class="card"><label>Pozostałe ćwiczenia</label><select id="aInne">${inne.map(n => `<option${n === S.inne ? ' selected' : ''}>${esc(n)}</option>`).join('')}</select></div>${kartaBoju(S.inne, 'x')}` : ''}
    <div class="muted">e1RM = ciężar × (1 + powtórzenia/30) z najlepszej serii roboczej dnia (wzór Epleya, 1–12 powtórzeń). Dotknij wykresu, żeby zobaczyć szczegóły.</div>`;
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
