'use strict';
/* Strefa Pakowania: zapis treningu offline, kolejka i synchronizacja z Google Sheets. */

const WERSJA = '1.7.2';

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
// Każde urządzenie trzyma własną kopię danych: przy otwarciu aplikacji odśwież ją, gdy ma ponad 15 minut
function odswiezDane() {
  if (!navigator.onLine || !S.cfg.url || !S.cfg.token) return;
  const wiek = S.boot && S.boot.czas ? Date.now() - new Date(S.boot.czas).getTime() : Infinity;
  if (wiek > 15 * 60 * 1000) pobierzPlan(true);
}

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
    await sprzatnijDraft();
    S.lastError = '';
    if (!cichy) toast('Plan pobrany');
  } catch (e) {
    S.lastError = e.name === 'AbortError' ? 'skrypt nie odpowiedział w 90 s' : String(e.message || e);
    if (!cichy) toast('Nie udało się pobrać planu: ' + S.lastError, 8000);
  } finally {
    clearTimeout(limit);
    pobieranie = false;
    // ciche odświeżenie nie przerywa wpisywania (przebudowa ekranu zamknęłaby klawiaturę)
    const pisze = document.activeElement && /INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName);
    if (!(cichy && pisze)) render();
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

// Trening bez żadnych wpisów nie blokuje planu: po dniu treningu albo gdy arkusz ma już zapis tej sesji, znika
const draftNieruszony = d => !d.uwagi && d.cwiczenia.every(c => !String(c.tekst || '').trim() && !c.serie.length && !c.uwagi);
const sesjaWArkuszu = d => ((S.boot && S.boot.wykonanie) || []).some(w => w[0] === d.data);
async function sprzatnijDraft() {
  const d = S.draft;
  if (d && !d.edycja && draftNieruszony(d) && (d.data < dzis() || sesjaWArkuszu(d))) { S.draft = null; await db.del('draft'); }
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
  if (d.edycja) data.zastap = d.edycja;
  await db.set('ostatniTrening', data);
  await doKolejki('sesja', data);
  await dopiszDoHistorii(data, d.edycja);
  S.draft = null;
  await zapiszDraft();
  toast(d.edycja ? 'Poprawka zapisana' : 'Trening zapisany');
  render();
}

/* ---------- widoki ---------- */
function vHistoria() {
  return S.hist ? vHistoriaSzczegoly() : `<h2>Historia</h2>${vHistoriaLista()}`;
}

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
      <button class="btn block" data-act="start-wolny">Trening bez planu albo zaległy</button>
      <button class="btn block ghost" style="margin-top:8px" data-act="idz-hist">Historia treningów</button>`;
  }
  const d = S.draft;
  d.cwiczenia.forEach(c => { if (c.tekst === undefined) c.tekst = tekstZSerii(c.serie); przeliczSerie(c); });
  const nazwy = ((S.boot && S.boot.cwiczenia) || []).map(c => `<option value="${esc(c.nazwa)}">`).join('');
  const zrobione = d.cwiczenia.filter(c => c.serie.length).length;
  const robocze = d.cwiczenia.reduce((a, c) => a + c.serie.filter(x => x.typ !== 'R').length, 0);
  const zaleglosc = d.edycja ? `<div class="card info-card"><b>Poprawka treningu ${esc(d.edycja.sesja)} z ${dataKrotka(d.edycja.data)}</b>
      <div class="muted" style="margin-top:4px">Po zapisaniu ta wersja zastąpi poprzednią w arkuszu (Serie i Ćwiczenia w sesji).</div></div>`
    : d.data < dzis() ? `<div class="card warn-card"><b>Trening ${esc(d.sesja)} z ${dataKrotka(d.data)} (${dzienTyg(d.data)}) nie został zakończony.</b>
      <div class="muted" style="margin:4px 0 10px">${sesjaWArkuszu(d) ? 'Arkusz ma już zapis sesji z tego dnia, więc ten trening to najpewniej niepotrzebna kopia. ' : ''}Zakończ go, żeby wysłać wpisane serie, albo porzuć, żeby wrócić do planu.</div>
      <div class="row"><button class="btn danger" data-act="cancel">Porzuć i pokaż plan</button><button class="btn grow" data-act="finish">Zakończ i wyślij</button></div></div>` : '';
  return `${zaleglosc}<div class="card hero">
      <div class="sesja-top"><span class="sesja-nazwa">${esc(d.sesja)}</span>${tydzienDla(d.data) ? `<span class="hero-chip">${esc(etykietaTygodnia(tydzienDla(d.data)))}</span>` : ''}</div>
      <div class="sesja-pod">${dzienTyg(d.data)} ${dataKrotka(d.data)}${tydzienDla(d.data) && tydzienDla(d.data).blok ? ' · ' + esc(tydzienDla(d.data).blok) : ''}</div>
      <div class="hero-stat"><span><b>${zrobione}/${d.cwiczenia.length}</b> ćwiczeń</span><span><b>${robocze}</b> serii roboczych</span></div>
      <details class="hero-zm"><summary>zmień datę albo sesję</summary>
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
      <div class="ex-top"><span class="kafl${c.serie.length ? ' ok' : ''}">${c.serie.length ? '✓' : ci + 1}</span><h3 class="ex-nazwa">${esc(c.nazwa)}</h3></div>
      ${znacznikiPlanu(c)}
      <textarea class="serie-in" data-c="tekst" rows="2" autocapitalize="off" autocomplete="off" spellcheck="false"
        placeholder="${c.jednostka === 'kg+BW' ? 'np. 10x4, 15x5, 27,5x2, 15x5' : c.jednostka === 'poz' ? 'np. 10x12, 11x12, 11x10' : 'np. 60x10, 100x5, 115x5, 115x5'}">${esc(c.tekst)}</textarea>
      <div class="podglad">${podgladHTML(c)}</div>
      <input class="uwagi-in" data-c="uwagi" value="${esc(c.uwagi)}" placeholder="uwagi do ćwiczenia (np. ledwo, łokieć czuć)">
      <div class="row" style="justify-content:space-between;margin-top:6px">
        <select data-c="status" class="status-sel">
          ${['wykonane', 'przerwane', 'pominięte'].map(s => `<option ${s === c.status ? 'selected' : ''}>${s}</option>`).join('')}
        </select>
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
    <div class="pasek-dolny"><div class="row">
      <button class="btn danger" data-act="cancel">Porzuć</button>
      <button class="btn main grow" data-act="finish">${d.edycja ? 'Zapisz poprawkę' : 'Zakończ trening'}</button>
    </div></div>`;
}

function odswiezPostep() {
  const d = S.draft, st = document.querySelectorAll('.hero-stat b');
  if (!d || st.length < 2) return;
  st[0].textContent = `${d.cwiczenia.filter(c => c.serie.length).length}/${d.cwiczenia.length}`;
  st[1].textContent = d.cwiczenia.reduce((a, c) => a + c.serie.filter(x => x.typ !== 'R').length, 0);
  document.querySelectorAll('[data-ci]').forEach(el => {
    const c = d.cwiczenia[Number(el.dataset.ci)], k = el.querySelector('.kafl');
    if (c && k) { k.classList.toggle('ok', c.serie.length > 0); k.textContent = c.serie.length ? '✓' : Number(el.dataset.ci) + 1; }
  });
}

/* ---------- archiwum treningów ---------- */
const odm = (n, f) => `${n} ${n === 1 ? f[0] : [2, 3, 4].includes(n % 10) && ![12, 13, 14].includes(n % 100) ? f[1] : f[2]}`;
const CW = ['ćwiczenie', 'ćwiczenia', 'ćwiczeń'], SR = ['seria robocza', 'serie robocze', 'serii roboczych'];
const robocze = h => h.c.reduce((a, c) => a + c[6].filter(x => x[2] !== 'R').length, 0);
const kluczH = h => h.d + '|' + h.s;

function vHistoriaLista() {
  const hist = (S.boot && S.boot.historia) || null;
  if (!hist) return `<div class="card muted">Historia pojawi się po wdrożeniu nowego skryptu w arkuszu i pobraniu planu.</div>`;
  const mies = {};
  hist.forEach(h => { (mies[h.d.slice(0, 7)] = mies[h.d.slice(0, 7)] || []).push(h); });
  const klucze = Object.keys(mies).sort().reverse();
  return `<div class="muted" style="margin:-4px 2px 6px">${odm(hist.length, ['sesja', 'sesje', 'sesji'])} w arkuszu</div>
    ${klucze.map((k, i) => `<details class="hist-mies"${i === 0 ? ' open' : ''}><summary><span>${MIES[Number(k.slice(5)) - 1]} ${k.slice(0, 4)}</span><span class="muted">${mies[k].length}</span></summary>
      ${mies[k].map(h => {
        const pom = h.c.filter(c => /pomini|nie wyk|nieodbyta/.test(c[3])).length;
        return `<button class="wiersz" data-act="hist" data-k="${esc(kluczH(h))}"><span class="kafl ses">${esc((h.s || '?').slice(0, 2))}</span>
          <span class="w-nazwa"><b>${esc(h.s || 'Trening')} · ${dzienTyg(h.d)} ${dataKrotka(h.d)}</b><span class="muted">${odm(h.c.length, CW)}, ${odm(robocze(h), SR)}${pom ? `, pominięte: ${pom}` : ''}</span></span><span class="w-war muted">›</span></button>`;
      }).join('')}</details>`).join('')}`;
}

function vHistoriaSzczegoly() {
  const h = ((S.boot && S.boot.historia) || []).find(x => kluczH(x) === S.hist);
  if (!h) { S.hist = null; return vHistoria(); }
  const bw = c => c[5] === 'kg+BW';
  return `<button class="btn ghost small" data-act="hist-wroc">‹ Historia</button>
    <div class="card hero" style="margin-top:8px">
      <div class="sesja-top"><span class="sesja-nazwa">${esc(h.s || 'Trening')}</span>${h.t ? `<span class="hero-chip">${esc(h.t)}</span>` : ''}</div>
      <div class="sesja-pod">${dzienTyg(h.d)} ${dataKrotka(h.d)}</div>
      <div class="hero-stat"><span><b>${h.c.length}</b> ${odm(h.c.length, CW).split(' ')[1]}</span><span><b>${robocze(h)}</b> ${odm(robocze(h), SR).replace(/^\d+ /, '')}</span></div>
      ${h.u ? `<div class="hist-uw">${esc(h.u)}</div>` : ''}
    </div>
    ${h.c.map(c => `<div class="card">
      <div class="ex-top"><h3 class="ex-nazwa">${esc(c[1])}</h3><span class="tag st-${/pomini|nie wyk|nieodbyta/.test(c[3]) ? 'pom' : /przerw/.test(c[3]) ? 'prz' : 'ok'}">${esc(c[3] || 'wykonane')}</span></div>
      ${c[2] ? `<div class="tagi"><span class="tag plan-t">plan: ${esc(c[2])}</span></div>` : ''}
      ${c[6].length ? `<div class="podglad">${c[6].map(x => `<span class="pchip ${esc(x[2])}"><b>${esc(x[2])}</b> ${bw(c) && num(x[0]) > 0 ? '+' : ''}${esc(fmt(x[0]))}${x[0] === '' ? '' : '×'}${esc(fmt(x[1]))}${x[3] !== '' && x[3] != null ? ' @' + esc(fmt(x[3])) : ''}</span>`).join('')}</div>` : '<div class="muted" style="margin-top:6px">bez zapisanych serii</div>'}
      ${c[4] ? `<div class="plan-uw">${esc(c[4])}</div>` : ''}
    </div>`).join('')}
    <div class="pasek-dolny"><div class="row"><button class="btn main grow" data-act="hist-popraw">Popraw ten trening</button></div></div>`;
}

function poprawTrening(h) {
  const cw = h.c.map((c, i) => {
    const serie = c[6].map(x => ({ ciezar: x[0] === '' ? '' : num(x[0]), powt: x[1] === '' ? '' : num(x[1]), typ: x[2], rir: x[3] === '' || x[3] == null ? '' : num(x[3]), uwagi: x[4] || '' }));
    const typyRecznie = {};
    serie.forEach((x, si) => { typyRecznie[si] = { typ: x.typ, ciezar: x.ciezar, powt: x.powt }; });
    const st = /pomini/.test(c[3]) ? 'pominięte' : /przerw/.test(c[3]) ? 'przerwane' : 'wykonane';
    return { kol: c[0] || i + 1, nazwa: c[1], jednostka: c[5] || jednostkaDla(c[1]), planObj: null, plan: c[2], status: st, uwagi: c[4], tekst: tekstZSerii(serie), serie, typyRecznie };
  });
  S.draft = { data: h.d, sesja: h.s || 'INNE', uwagi: h.u || '', cwiczenia: cw, start: new Date().toISOString(), edycja: { data: h.d, sesja: h.s } };
  S.hist = null;
  zapiszDraft();
  render();
  window.scrollTo(0, 0);
}

// Zapisany trening od razu trafia do archiwum w telefonie, zanim arkusz odeśle nową historię
async function dopiszDoHistorii(data, edycja) {
  if (!S.boot) return;
  const h = { d: data.data, s: data.sesja, t: '', u: data.uwagi || '', c: data.cwiczenia.map(c => [c.kol, c.nazwa, c.plan || '', c.status, c.uwagi || '', c.jednostka, c.serie.map(x => [x.ciezar, x.powt, x.typ, x.rir, x.uwagi || ''])]) };
  const lista = (S.boot.historia || []).filter(x => !(edycja && x.d === edycja.data && x.s === edycja.sesja));
  const stary = (S.boot.historia || []).find(x => x.d === h.d && x.s === h.s);
  if (stary && !edycja) { stary.c = stary.c.concat(h.c); if (h.u) stary.u = h.u; }
  else { lista.push(h); S.boot.historia = lista; }
  S.boot.historia.sort((a, b) => b.d.localeCompare(a.d));
  await db.set('boot', S.boot);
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
const dataTxt = k => `${dataKrotka(k)}.${k.slice(2, 4)}`;

function odDaty() {
  const z = ZAKRESY.find(x => x[0] === S.zakres) || ZAKRESY[2];
  return z[2] ? kluczDaty(new Date(Date.now() - z[2] * DZIEN_MS)) : '0000';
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
  (o.poziome || []).forEach(p => { s += `<line x1="${L}" x2="${W - R}" y1="${sy(p.y)}" y2="${sy(p.y)}" class="ch-cel"/><text x="${L + 6}" y="${sy(p.y) - 6}" class="ch-ax">${esc(p.txt)}</text>`; });
  if (o.slupki) {
    const bw = Math.max(Math.min((W - L - R) / (o.slupki.length + 1) * 0.7, 26), 3);
    o.slupki.forEach(p => { const y0 = sy(0), y1 = sy(p.y); s += `<rect x="${sx(p.x) - bw / 2}" y="${Math.min(y0, y1)}" width="${bw}" height="${Math.max(Math.abs(y1 - y0), 1)}" rx="2" class="${p.cls || 'ch-bar'}"/>`; });
  }
  (o.tlo || []).forEach(p => { s += `<circle cx="${sx(p.x)}" cy="${sy(p.y)}" r="3.5" class="${p.zab ? 'ch-tlo zab' : 'ch-tlo'}"/>`; });
  if (o.proj) s += `<line x1="${sx(o.proj[0].x)}" y1="${sy(o.proj[0].y)}" x2="${sx(o.proj[1].x)}" y2="${sy(o.proj[1].y)}" class="ch-proj"/>`;
  if (o.linia) {
    const pts = o.linia.map(p => `${sx(p.x)},${sy(p.y)}`);
    s += `<defs><linearGradient id="gr-${id}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" class="ch-g0"/><stop offset="1" class="ch-g1"/></linearGradient></defs>`;
    s += `<polygon points="${sx(o.linia[0].x)},${H - B} ${pts.join(' ')} ${sx(o.linia[o.linia.length - 1].x)},${H - B}" fill="url(#gr-${id})"/>`;
    s += `<polyline points="${pts.join(' ')}" class="ch-line"/>`;
    const last = o.linia[o.linia.length - 1];
    if (o.linia.length <= 45) o.linia.forEach(p => { s += `<circle cx="${sx(p.x)}" cy="${sy(p.y)}" r="${p.pr ? 7 : 5}" class="${p.pr ? 'ch-dot pr' : 'ch-dot'}"/>`; });
    if (o.dymek) {
      const lx = sx(last.x), ly = sy(last.y), t = o.dymek, w = t.length * 12 + 24;
      const bx = Math.min(Math.max(lx - w / 2, L), W - R - w), by = Math.max(ly - 50, 0);
      s += `<line x1="${lx}" x2="${lx}" y1="${ly}" y2="${H - B}" class="ch-pion"/><circle cx="${lx}" cy="${ly}" r="8" class="ch-hl stale"/>`;
      s += `<rect x="${bx}" y="${by}" width="${w}" height="34" rx="17" class="ch-dym"/><text x="${bx + w / 2}" y="${by + 23}" text-anchor="middle" class="ch-dymt">${esc(t)}</text>`;
    }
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

/* ---- karty analityki ---- */
function kartaBoju(nazwa, id, od) {
  const dane = ((S.boot.analityka || {})[nazwa] || []).filter(p => p[0] >= od && (p[1] > 0 || p[4] > 0));
  if (!dane.length) return '';
  const tryb = (S.trybWyk && S.trybWyk[nazwa]) || 'sila';
  const bw = jednostkaDla(nazwa) === 'kg+BW';
  const seria = p => `${bw ? '+' + fmt(okr(p[2] - wagaDnia(p[0]))) : fmt(p[2])}×${p[3]}`;
  const txt = p => `<b>${dataTxt(p[0])}</b><br>e1RM ${fmt(p[1])} kg<br>najcięższa seria: ${seria(p)}<br>objętość ${fmt(p[4])} kg`;
  const zE1 = dane.filter(p => p[1] > 0);
  const naj = zE1.length ? Math.max(...zE1.map(p => p[1])) : 0;
  const cel = S.boot.cele && S.boot.cele[nazwa];
  const celE = cel ? num(cel.e1rm) : null;
  const ost = dane[dane.length - 1];
  const wyk = tryb === 'sila'
    ? wykres(id, { dymek: zE1.length ? fmt(zE1[zE1.length - 1][1]) + ' kg' : '', linia: zE1.map(p => ({ x: ms(p[0]), y: p[1], txt: txt(p) })), poziome: celE && celE <= naj * 1.15 ? [{ y: celE, txt: 'cel ' + fmt(celE) }] : [] })
    : wykres(id, { slupki: dane.filter(p => p[4] > 0).map(p => ({ x: ms(p[0]), y: p[4], txt: txt(p) })) });
  const glowna = tryb === 'sila'
    ? `<span><b>${fmt(naj)}</b> kg najlepszy e1RM</span>${cel ? `<span>cel ${fmt(cel.ciezar)}×${cel.powt}${celE > naj ? ` · brakuje ${fmt(okr(celE - naj))} kg` : ' · osiągnięty'}</span>` : ''}`
    : `<span><b>${fmt(ost[4])}</b> kg objętość ostatniej sesji</span><span>${dataTxt(ost[0])}, ${ost[5]} serii roboczych</span>`;
  return `<div class="card">
    <div class="ex-head"><h3 class="ex-nazwa">${esc(nazwa)}</h3></div>
    <div class="seg" data-n="${esc(nazwa)}"><button class="${tryb === 'sila' ? 'on' : ''}" data-act="tryb" data-t="sila">Siła</button><button class="${tryb === 'obj' ? 'on' : ''}" data-act="tryb" data-t="obj">Objętość</button></div>
    <div class="ch-kpi">${glowna}</div>
    ${wyk}
  </div>`;
}

function wierszCw(n, od) {
  const d = (S.boot.analityka[n] || []).filter(p => p[0] >= od && p[1] > 0);
  const on = n === S.inne;
  const naj = d.length ? Math.max(...d.map(p => p[1])) : 0;
  const tr = d.length > 1 ? d[d.length - 1][1] - d[0][1] : 0;
  return `<button class="wiersz${on ? ' on' : ''}" data-act="inne" data-n="${esc(n)}"><span class="kafl${tr > 0 ? ' ok' : ''}">${tr > 0 ? '↑' : tr < 0 ? '↓' : '→'}</span>
      <span class="w-nazwa"><b>${esc(n)}</b><span class="muted">${d.length} sesji</span></span><span class="w-war">${naj ? fmt(naj) + ' kg' : '–'}</span></button>
    ${on ? kartaBoju(n, 'x', od) : ''}`;
}

function wagaDnia(k) {
  const w = (S.boot.waga || []).filter(x => x.data <= k).pop();
  return w ? num(w.masa) || 0 : 0;
}

function vAnalityka() {
  if (!S.boot || !S.boot.analityka) return `<h2>Analityka</h2><div class="card"><div class="muted">${S.boot ? 'Skrypt w arkuszu to starsza wersja. Wklej nowy Code.gs, wdróż go jako nową wersję tego samego wdrożenia i pobierz dane jeszcze raz.' : 'Brak pobranych danych.'}</div>
      ${S.lastError ? `<div class="warn-box">Ostatni błąd: ${esc(S.lastError)}</div>` : ''}
      <button class="btn main block" style="margin-top:10px" data-act="pull">Pobierz dane z arkusza</button></div>`;
  const od = odDaty();
  const cw = S.boot.cwiczenia || [];
  const glowne = cw.filter(c => c.rola === 'bój główny' && (S.boot.analityka[c.nazwa] || []).filter(p => p[1] > 0).length > 1).map(c => c.nazwa);
  const inne = Object.keys(S.boot.analityka).filter(n => !glowne.includes(n) && S.boot.analityka[n].filter(p => p[1] > 0 || p[4] > 0).length > 2).sort((a, b) => a.localeCompare(b, 'pl'));
  if (!S.inneRecznie && (!S.inne || !inne.includes(S.inne))) S.inne = inne.includes('Wyciskanie nad głowę (OHP)') ? 'Wyciskanie nad głowę (OHP)' : inne[0];
  const wg = (S.boot.waga || []).filter(w => num(w.masa) !== '' && w.data >= od);
  const sr = wg.filter(w => num(w.srednia) !== '').map(w => ({ x: ms(w.data), y: num(w.srednia), txt: `<b>${dataTxt(w.data)}</b><br>średnia 7 dni ${fmt(w.srednia)} kg<br>odczyt ${fmt(w.masa)} kg${w.zab ? ' (zaburzony)' : ''}` }));
  const tlo = wg.map(w => ({ x: ms(w.data), y: num(w.masa), zab: w.zab }));
  const zmW = sr.length > 1 ? okr(sr[sr.length - 1].y - sr[0].y, 1) : 0;
  const zCelem = glowne.find(n => S.boot.cele && S.boot.cele[n]);
  let kafelCel = '';
  if (zCelem) {
    const c = S.boot.cele[zCelem], naj = Math.max(0, ...(S.boot.analityka[zCelem] || []).map(p => p[1]));
    const br = okr(num(c.e1rm) - naj);
    kafelCel = `<div class="kafel-g hero"><span class="kg-ik">↑</span><div><div class="kg-et">${esc(zCelem)}, cel ${fmt(c.ciezar)}×${c.powt}</div><b>${br > 0 ? 'brakuje ' + fmt(br) + ' kg' : 'osiągnięty'}</b></div></div>`;
  }
  const kafelWaga = sr.length ? `<div class="kafel-g"><span class="kg-ik">${zmW >= 0 ? '↑' : '↓'}</span><div><div class="kg-et">Masa ciała, średnia</div><b>${fmt(sr[sr.length - 1].y)} kg</b></div></div>` : '';
  return `<h2>Analityka</h2>
    <div class="kafle-g">${kafelCel}${kafelWaga}</div>
    <div class="seg duzy">${ZAKRESY.map(z => `<button class="${(S.zakres || 'all') === z[0] ? 'on' : ''}" data-act="zakres" data-z="${z[0]}">${z[1]}</button>`).join('')}</div>
    ${glowne.map((n, i) => kartaBoju(n, 'b' + i, od)).join('')}
    <div class="card">
      <h3>Masa ciała</h3>
      <div class="ch-kpi"><span><b>${sr.length ? fmt(sr[sr.length - 1].y) : '–'}</b> kg średnia 7 dni</span><span>${znak(zmW)} kg w zakresie</span></div>
      ${wykres('waga', { linia: sr, tlo, dymek: sr.length ? fmt(sr[sr.length - 1].y) + ' kg' : '' })}
      <div class="ch-leg"><span><i class="lg-line"></i>średnia 7 dni</span><span><i class="lg-dot"></i>odczyt</span><span><i class="lg-dot zab"></i>zaburzony</span></div>
    </div>
    ${inne.length ? `<div class="sekcja"><h3>Pozostałe ćwiczenia</h3></div>
      ${inne.map(n => wierszCw(n, od)).join('')}` : ''}
    <div class="muted">e1RM = ciężar × (1 + powtórzenia/30) z najlepszej serii roboczej sesji. Objętość = suma ciężar × powtórzenia bez rozgrzewki. Dotknij wykresu, żeby zobaczyć szczegóły.</div>`;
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
  const v = { trening: vTrening, historia: vHistoria, waga: vWaga, analityka: vAnalityka, tydzien: vTydzien, ustawienia: vUstawienia }[S.tab];
  $('#view').innerHTML = v();
  badge();
}

/* ---------- zdarzenia ---------- */
document.addEventListener('click', async e => {
  const tab = e.target.closest('.tabs button');
  if (tab) { if (tab.dataset.tab === 'historia') S.hist = null; S.tab = tab.dataset.tab; render(); window.scrollTo(0, 0); return; }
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
    case 'hist': S.hist = b.dataset.k; render(); window.scrollTo(0, 0); return;
    case 'hist-wroc': S.hist = null; render(); return;
    case 'idz-hist': S.tab = 'historia'; S.hist = null; render(); window.scrollTo(0, 0); return;
    case 'hist-popraw': {
      const h = ((S.boot && S.boot.historia) || []).find(x => kluczH(x) === S.hist);
      if (!h) return;
      // jedno miejsce na otwarty trening: nieruszony z planu można zastąpić, z wpisami trzeba najpierw zakończyć albo porzucić
      if (S.draft && !draftNieruszony(S.draft)) { alert(`Otwarty jest trening ${S.draft.sesja} z ${dataKrotka(S.draft.data)} z wpisanymi seriami. Zakończ go albo porzuć na zakładce Trening, a potem wróć do poprawki.`); return; }
      S.tab = 'trening';
      poprawTrening(h);
      return;
    }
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
      if (confirm(S.draft && S.draft.edycja ? 'Porzucić poprawkę? Trening w arkuszu zostanie bez zmian.' : 'Porzucić trening? Wpisane serie zostaną usunięte.')) { S.draft = null; zapiszDraft(); render(); }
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
    case 'inne': S.inne = S.inne === b.dataset.n ? '' : b.dataset.n; S.inneRecznie = true; render(); return;
    case 'tryb': { const n = b.closest('[data-n]').dataset.n; S.trybWyk = S.trybWyk || {}; S.trybWyk[n] = b.dataset.t; render(); return; }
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
    if (t.dataset.c === 'tekst') { przeliczSerie(c); ciEl.querySelector('.podglad').innerHTML = podgladHTML(c); odswiezPostep(); }
    zapiszDraft();
  }
});

document.addEventListener('pointerdown', podpowiedz);
document.addEventListener('pointermove', e => { if (e.buttons || e.pointerType === 'mouse') podpowiedz(e); });

window.addEventListener('online', () => { synchronizuj(true); odswiezDane(); });
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') { synchronizuj(true); odswiezDane(); } });

/* ---------- start ---------- */
(async function start() {
  S.cfg = (await db.get('cfg')) || S.cfg;
  S.boot = (await db.get('boot')) || null;
  S.draft = (await db.get('draft')) || null;
  await sprzatnijDraft();
  S.lastSync = (await db.get('lastSync')) || null;
  await odswiezKolejke();
  if (!S.cfg.url) S.tab = 'ustawienia';
  render();
  odswiezDane();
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
