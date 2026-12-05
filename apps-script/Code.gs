/**
 * Strefa Pakowania – synchronizacja aplikacji z arkuszem.
 *
 * Skrypt powiązany z arkuszem "Strefa pakowania - dane".
 * Aplikacja na telefonie wysyła kolejkę operacji (POST) i pobiera plan (GET).
 * Każda operacja ma własne id, więc ponowna wysyłka niczego nie dubluje.
 */

var ARKUSZ = {
  serie: 'Serie',
  cws: 'Ćwiczenia w sesji',
  waga: 'Waga',
  makro: 'Makrocykl',
  dieta: 'Dieta – założenia',
  cwiczenia: 'Ćwiczenia',
  plan: 'Plan',
  zasady: 'Zasady',
  korekty: 'Korekty',
  zgloszenia: 'Trener – zgłoszenia',
  progres: 'Progres',
  cele: 'Cele i rekordy',
  przeglady: '_przeglady',
  log: '_sync'
};

var ZABURZONY = /cheat|alko|wino|piwo|sauna|chorob|święt|po wakacjach|impreza/i;

/* ---------- wejście ---------- */

function doGet(e) {
  return wrap_(function () {
    sprawdzToken_(e.parameter.token);
    var akcja = e.parameter.action || 'bootstrap';
    if (akcja === 'ping') return { ok: true, czas: new Date().toISOString() };
    if (akcja === 'bootstrap') return bootstrap_();
    if (akcja === 'przeglad') return stanPrzegladu_();
    throw new Error('Nieznana akcja: ' + akcja);
  });
}

function doPost(e) {
  return wrap_(function () {
    var body = JSON.parse(e.postData.contents || '{}');
    sprawdzToken_(body.token);
    var akcje = { sync: function () { return synchronizuj_(body.ops || []); },
      przeglad: function () { return zlecPrzeglad_(body.uwagi || '', body.poprawka || ''); },
      zatwierdz: function () { return zatwierdzPrzeglad_(body.id); } };
    if (!akcje[body.action]) throw new Error('Nieznana akcja: ' + body.action);
    var lock = LockService.getScriptLock();
    lock.waitLock(30000);
    try {
      return akcje[body.action]();
    } finally {
      lock.releaseLock();
    }
  });
}

function wrap_(fn) {
  var wynik;
  try {
    wynik = fn();
  } catch (err) {
    wynik = { ok: false, blad: String(err && err.message || err) };
  }
  return ContentService.createTextOutput(JSON.stringify(wynik))
    .setMimeType(ContentService.MimeType.JSON);
}

function sprawdzToken_(token) {
  var wzor = PropertiesService.getScriptProperties().getProperty('TOKEN');
  if (!wzor) throw new Error('Brak TOKEN we właściwościach skryptu. Uruchom funkcję ustawToken.');
  if (token !== wzor) throw new Error('Zły token');
}

/** Uruchom raz z edytora: tworzy losowy token i wypisuje go w dzienniku. */
function ustawToken() {
  var token = Utilities.getUuid().replace(/-/g, '');
  PropertiesService.getScriptProperties().setProperty('TOKEN', token);
  Logger.log('TOKEN: ' + token);
}

/* ---------- synchronizacja ---------- */

function synchronizuj_(ops) {
  var ss = SpreadsheetApp.getActive();
  var log = arkuszLogu_(ss);
  var znane = {};
  var ostatni = log.getLastRow();
  if (ostatni > 1) {
    log.getRange(2, 1, ostatni - 1, 1).getValues().forEach(function (r) { znane[r[0]] = true; });
  }

  var potwierdzone = [];
  var bledy = [];
  var noweLogi = [];
  var serie = [];
  var cws = [];

  ops.forEach(function (op) {
    if (!op || !op.id) return;
    if (znane[op.id]) { potwierdzone.push(op.id); return; }
    try {
      if (op.type === 'sesja') {
        var w = wierszeSesji_(op.data);
        serie = serie.concat(w.serie);
        cws = cws.concat(w.cws);
      } else if (op.type === 'waga') {
        zapiszWage_(ss, op.data);
      } else if (op.type === 'dieta') {
        zapiszDiete_(ss, op.data);
      } else {
        throw new Error('Nieznany typ: ' + op.type);
      }
      potwierdzone.push(op.id);
      noweLogi.push([op.id, op.type, new Date()]);
      znane[op.id] = true;
    } catch (err) {
      bledy.push({ id: op.id, blad: String(err.message || err) });
    }
  });

  dopisz_(ss.getSheetByName(ARKUSZ.serie), serie, 12);
  dopisz_(ss.getSheetByName(ARKUSZ.cws), cws, 8);
  if (noweLogi.length) log.getRange(log.getLastRow() + 1, 1, noweLogi.length, 3).setValues(noweLogi);

  return { ok: true, potwierdzone: potwierdzone, bledy: bledy };
}

/**
 * data = { data:'2026-12-08', sesja:'PUSH', uwagi:'...', cwiczenia:[
 *   { kol:1, nazwa:'Wyciskanie leżąc', plan:'4x5, 107,5 kg', jednostka:'kg', status:'wykonane', uwagi:'',
 *     serie:[{ ciezar:107.5, powt:5, typ:'P', rir:2, uwagi:'' }] } ] }
 */
function wierszeSesji_(d) {
  var dzien = naDate_(d.data);
  var out = { serie: [], cws: [] };
  if (d.uwagi) out.cws.push([dzien, '', d.sesja || '', 0, '(sesja)', d.uwagi, '', '']);
  (d.cwiczenia || []).forEach(function (c) {
    out.cws.push([dzien, '', d.sesja || '', c.kol || '', c.nazwa, c.plan || '', c.status || 'wykonane', c.uwagi || '']);
    (c.serie || []).forEach(function (s, i) {
      out.serie.push([
        dzien, '', d.sesja || '', c.kol || '', c.nazwa, i + 1,
        s.ciezar === '' || s.ciezar == null ? '' : Number(s.ciezar),
        c.jednostka || 'kg',
        s.powt === '' || s.powt == null ? '' : Number(s.powt),
        s.rir === '' || s.rir == null ? '' : Number(s.rir),
        s.typ || 'P',
        s.uwagi || ''
      ]);
    });
  });
  return out;
}

/** data = { data:'2026-12-08', masa:83.2, uwagi:'' } – nadpisuje wpis z tego dnia. */
function zapiszWage_(ss, d) {
  var sh = ss.getSheetByName(ARKUSZ.waga);
  var dzien = naDate_(d.data);
  var zab = ZABURZONY.test(d.uwagi || '') ? 'TAK' : '';
  var wiersz = [dzien, Number(d.masa), d.uwagi || '', zab];
  var n = ostatniWiersz_(sh);
  if (n > 1) {
    var daty = sh.getRange(2, 1, n - 1, 1).getValues();
    for (var i = 0; i < daty.length; i++) {
      if (daty[i][0] instanceof Date && klucz_(daty[i][0]) === klucz_(dzien)) {
        sh.getRange(i + 2, 1, 1, 4).setValues([wiersz]);
        return;
      }
    }
  }
  sh.getRange(n + 1, 1, 1, 4).setValues([wiersz]);
  if (n > 1 && dzien < sh.getRange(n, 1).getValue()) {
    sh.getRange(2, 1, n, 4).sort({ column: 1, ascending: true });
  }
}

/** data = { data:'2026-12-07', ocena:'tak'|'częściowo'|'nie', uwagi:'' } – tydzień wg Makrocyklu. */
function zapiszDiete_(ss, d) {
  var sh = ss.getSheetByName(ARKUSZ.makro);
  var dzien = naDate_(d.data);
  var n = ostatniWiersz_(sh);
  var zakresy = sh.getRange(2, 1, Math.max(n - 1, 1), 2).getValues();
  for (var i = 0; i < zakresy.length; i++) {
    var od = zakresy[i][0], doo = zakresy[i][1];
    if (od instanceof Date && doo instanceof Date && dzien >= od && dzien <= doo) {
      sh.getRange(i + 2, 9).setValue(d.ocena);
      if (d.uwagi) {
        var u = sh.getRange(i + 2, 11);
        u.setValue([u.getValue(), 'dieta: ' + d.uwagi].filter(String).join('; '));
      }
      return;
    }
  }
  throw new Error('Brak tygodnia w Makrocyklu dla ' + d.data + '. Dopisz tydzień i wyślij ponownie.');
}

/* ---------- bootstrap dla aplikacji ---------- */

function bootstrap_() {
  var ss = SpreadsheetApp.getActive();
  var dzis = new Date();
  dzis.setHours(0, 0, 0, 0);

  var cw = ss.getSheetByName(ARKUSZ.cwiczenia);
  var cwiczenia = cw.getRange(2, 1, Math.max(ostatniWiersz_(cw) - 1, 1), 4).getValues()
    .filter(function (r) { return r[0]; })
    .map(function (r) { return { nazwa: r[0], partia: r[1], rola: r[2], jednostka: r[3] }; });

  // Plan: od 7 dni wstecz do przodu
  var pl = ss.getSheetByName(ARKUSZ.plan);
  var plan = [];
  var np = ostatniWiersz_(pl);
  if (np > 1) {
    var granica = new Date(dzis.getTime() - 7 * 864e5);
    plan = pl.getRange(2, 1, np - 1, 12).getValues()
      .filter(function (r) { return r[1] instanceof Date && r[1] >= granica; })
      .map(function (r) {
        return {
          tydzien: r[0] instanceof Date ? klucz_(r[0]) : r[0], data: klucz_(r[1]), dzien: r[2], sesja: r[3],
          kol: r[4], nazwa: r[5], serie: r[6], powt: r[7], ciezar: r[8], jednostka: r[9], rir: r[10], uwagi: r[11]
        };
      });
  }

  // Ostatni wynik każdego ćwiczenia (serie robocze z ostatniej sesji z tym ćwiczeniem)
  var se = ss.getSheetByName(ARKUSZ.serie);
  var ns = ostatniWiersz_(se);
  var ostatnie = {};
  if (ns > 1) {
    var start = Math.max(2, ns - 1500);
    var dane = se.getRange(start, 1, ns - start + 1, 12).getValues();
    for (var i = dane.length - 1; i >= 0; i--) {
      var r = dane[i];
      var nazwa = r[4];
      if (!nazwa || !(r[0] instanceof Date)) continue;
      var k = klucz_(r[0]);
      if (!ostatnie[nazwa]) ostatnie[nazwa] = { data: k, serie: [] };
      if (ostatnie[nazwa].data !== k) continue;
      ostatnie[nazwa].serie.unshift({ ciezar: r[6], powt: r[8], typ: r[10], rir: r[9] });
    }
  }

  // Waga: ostatnie 14 wpisów
  var wg = ss.getSheetByName(ARKUSZ.waga);
  var nw = ostatniWiersz_(wg);
  var waga = [];
  if (nw > 1) {
    var od = Math.max(2, nw - 13);
    waga = wg.getRange(od, 1, nw - od + 1, 5).getValues().map(function (r) {
      return { data: klucz_(r[0]), masa: r[1], uwagi: r[2], srednia: r[4] };
    });
  }

  // Dieta: aktualne założenie
  var dt = ss.getSheetByName(ARKUSZ.dieta);
  var nd = ostatniWiersz_(dt);
  var dieta = null;
  if (nd > 1) {
    dt.getRange(2, 1, nd - 1, 10).getValues().forEach(function (r) {
      if (r[0] instanceof Date && r[0] <= dzis) {
        dieta = { od: klucz_(r[0]), kcal: r[4], bialko: r[5], wegle: r[6], tluszcz: r[8], uwagi: r[9] };
      }
    });
  }

  // Makrocykl: tygodnie z blokiem, fazą i numerem (do nagłówków w aplikacji)
  var mk = ss.getSheetByName(ARKUSZ.makro);
  var nm = ostatniWiersz_(mk);
  var tygodnie = [];
  if (nm > 1) {
    var mr = mk.getRange(2, 1, nm - 1, 6).getValues().filter(function (r) { return r[0] instanceof Date; });
    var razem = {};
    mr.forEach(function (r) { var nr = Number(r[4]) || 0; razem[r[2]] = Math.max(razem[r[2]] || 0, nr); });
    tygodnie = mr.map(function (r) {
      return { od: klucz_(r[0]), do: r[1] instanceof Date ? klucz_(r[1]) : '', blok: r[2], faza: r[3], nr: r[4], razem: razem[r[2]] || '', opis: r[5] };
    });
  }

  return { ok: true, czas: new Date().toISOString(), cwiczenia: cwiczenia, plan: plan, ostatnie: ostatnie, waga: waga, dieta: dieta, tygodnie: tygodnie };
}

/* ---------- pomocnicze ---------- */

function arkuszLogu_(ss) {
  var sh = ss.getSheetByName(ARKUSZ.log);
  if (!sh) {
    sh = ss.insertSheet(ARKUSZ.log);
    sh.getRange(1, 1, 1, 3).setValues([['id operacji', 'typ', 'zapisano']]);
    sh.hideSheet();
  }
  return sh;
}

/** Ostatni wiersz z wartością w kolumnie A (formuły tablicowe zawyżają getLastRow). */
function ostatniWiersz_(sh) {
  var max = sh.getMaxRows();
  var kol = sh.getRange(1, 1, max, 1).getValues();
  for (var i = kol.length - 1; i >= 0; i--) {
    if (kol[i][0] !== '' && kol[i][0] !== null) return i + 1;
  }
  return 0;
}

function dopisz_(sh, wiersze, szer) {
  if (!wiersze.length) return;
  var n = ostatniWiersz_(sh);
  if (n + wiersze.length > sh.getMaxRows()) {
    sh.insertRowsAfter(sh.getMaxRows(), n + wiersze.length - sh.getMaxRows() + 100);
  }
  // kolumna B (Tydzień) jest liczona formułą z wiersza 1, więc zapis idzie w dwóch blokach
  var a = wiersze.map(function (w) { return [w[0]]; });
  var reszta = wiersze.map(function (w) { return w.slice(2, szer); });
  sh.getRange(n + 1, 1, wiersze.length, 1).setValues(a);
  sh.getRange(n + 1, 3, wiersze.length, szer - 2).setValues(reszta);
}

function naDate_(s) {
  var m = String(s).match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) throw new Error('Zła data: ' + s);
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

function klucz_(d) {
  if (!(d instanceof Date)) return String(d || '');
  return Utilities.formatDate(d, Session.getScriptTimeZone(), 'yyyy-MM-dd');
}

/* ---------- trener: przegląd tygodnia przez Claude API ---------- */
/*
 * Klucz API Anthropic trzymany jest we właściwościach skryptu (ANTHROPIC_API_KEY), nigdy w kodzie.
 * Zapytanie idzie przez Message Batches API: skrypt zleca przegląd i od razu odpowiada,
 * a aplikacja co kilkanaście sekund pyta o wynik. Dzięki temu długie myślenie trenera
 * nie zderza się z limitem czasu pojedynczego zapytania w Apps Script.
 */

var TRENER_MODEL = 'claude-opus-5-5';
var TRENER_SKILL = 'https://raw.githubusercontent.com/marcin477/strefa_pakowania/main/trener/';
var TRENER_PLIKI = ['SKILL.md', 'reference/programowanie.md', 'reference/arkusz-struktura.md', 'reference/styl.md'];
var DNI_TYG = ['niedziela', 'poniedziałek', 'wtorek', 'środa', 'czwartek', 'piątek', 'sobota'];
var DNI_SKROT = ['nd', 'pn', 'wt', 'śr', 'czw', 'pt', 'sob'];

/** Uruchom raz z edytora po wklejeniu klucza w miejsce KLUCZ (potem usuń klucz z kodu). */
function ustawKluczAPI() {
  var KLUCZ = '';
  if (!KLUCZ) throw new Error('Wklej klucz w zmienną KLUCZ albo dodaj go ręcznie we właściwościach skryptu jako ANTHROPIC_API_KEY.');
  PropertiesService.getScriptProperties().setProperty('ANTHROPIC_API_KEY', KLUCZ);
  Logger.log('Zapisano klucz.');
}

function kluczAPI_() {
  var k = PropertiesService.getScriptProperties().getProperty('ANTHROPIC_API_KEY');
  if (!k) throw new Error('Brak ANTHROPIC_API_KEY we właściwościach skryptu.');
  return k;
}

function anthropic_(metoda, sciezka, cialo) {
  var opcje = {
    method: metoda,
    muteHttpExceptions: true,
    headers: { 'x-api-key': kluczAPI_(), 'anthropic-version': '2026-10-21' }
  };
  if (cialo) { opcje.contentType = 'application/json'; opcje.payload = JSON.stringify(cialo); }
  var url = sciezka.indexOf('https://') === 0 ? sciezka : 'https://api.anthropic.com' + sciezka;
  var r = UrlFetchApp.fetch(url, opcje);
  var kod = r.getResponseCode();
  var tekst = r.getContentText();
  if (kod >= 300) throw new Error('Claude API ' + kod + ': ' + tekst.slice(0, 300));
  return tekst;
}

function arkuszPrzegladow_(ss) {
  var sh = ss.getSheetByName(ARKUSZ.przeglady);
  if (!sh) {
    sh = ss.insertSheet(ARKUSZ.przeglady);
    sh.getRange(1, 1, 1, 8).setValues([['id', 'utworzono', 'status', 'batch', 'tydzień od', 'uwagi', 'wynik (JSON)', 'błąd']]);
    sh.hideSheet();
  }
  return sh;
}

/** Poniedziałek tygodnia, który trener planuje: dziś, jeśli dziś poniedziałek, inaczej najbliższy poniedziałek. */
function tydzienDocelowy_() {
  var d = new Date();
  d = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  var dodaj = (8 - d.getDay()) % 7;
  d.setDate(d.getDate() + dodaj);
  return d;
}

function dodajDni_(d, n) { var x = new Date(d.getTime()); x.setDate(x.getDate() + n); return x; }

function tsv_(sh, wiersze, kolumny, od) {
  if (!sh) return '(brak zakładki)';
  var n = ostatniWiersz_(sh);
  if (n < 1) return '(pusto)';
  var start = Math.max(1, od || 1);
  var naglowek = sh.getRange(1, 1, 1, kolumny).getDisplayValues()[0].join('\t');
  if (n < 2) return naglowek;
  var dane = sh.getRange(Math.max(2, start), 1, n - Math.max(2, start) + 1, kolumny).getValues();
  if (wiersze) dane = dane.filter(wiersze);
  return naglowek + '\n' + dane.map(function (r) {
    return r.map(function (v) { return v instanceof Date ? klucz_(v) : String(v).replace(/\s+/g, ' '); }).join('\t');
  }).join('\n');
}

function odDaty_(granica) { return function (r) { return r[0] instanceof Date && r[0] >= granica; }; }

function plikiSkilla_() {
  var cache = CacheService.getScriptCache();
  var z = cache.get('skill');
  if (z) return z;
  var tekst = TRENER_PLIKI.map(function (p) {
    return '=== ' + p + ' ===\n' + UrlFetchApp.fetch(TRENER_SKILL + p).getContentText();
  }).join('\n\n');
  cache.put('skill', tekst.slice(0, 95000), 3600);
  return tekst;
}

function daneDoPrzegladu_(ss, poniedzialek) {
  var dzis = new Date();
  var d56 = dodajDni_(dzis, -56), d28 = dodajDni_(dzis, -28), d21 = dodajDni_(dzis, -21);
  var kal = [0, 2, 4].map(function (i) {
    var d = dodajDni_(poniedzialek, i);
    return klucz_(d) + ' ' + DNI_TYG[d.getDay()];
  }).join(', ');
  var czesci = [
    ['Dzisiaj', klucz_(dzis) + ' (' + DNI_TYG[dzis.getDay()] + ')'],
    ['Planowany tydzień', 'od ' + klucz_(poniedzialek) + ' do ' + klucz_(dodajDni_(poniedzialek, 6)) + '. Dni treningowe: ' + kal + ' (PULL, PUSH, LEGS w tej kolejności, chyba że zasady albo notatki mówią inaczej).'],
    ['Zasady', tsv_(ss.getSheetByName(ARKUSZ.zasady), null, 6)],
    ['Korekty', tsv_(ss.getSheetByName(ARKUSZ.korekty), null, 6)],
    ['Trener – zgłoszenia', tsv_(ss.getSheetByName(ARKUSZ.zgloszenia), null, 7)],
    ['Makrocykl', tsv_(ss.getSheetByName(ARKUSZ.makro), null, 11)],
    ['Plan (ostatnie 3 tygodnie)', tsv_(ss.getSheetByName(ARKUSZ.plan), function (r) { return r[1] instanceof Date && r[1] >= d21; }, 12)],
    ['Ćwiczenia w sesji (ostatnie 4 tygodnie)', tsv_(ss.getSheetByName(ARKUSZ.cws), odDaty_(d28), 8)],
    ['Serie (ostatnie 8 tygodni)', tsv_(ss.getSheetByName(ARKUSZ.serie), odDaty_(d56), 14)],
    ['Waga (ostatnie 4 tygodnie)', tsv_(ss.getSheetByName(ARKUSZ.waga), odDaty_(d28), 5)],
    ['Progres', tsv_(ss.getSheetByName(ARKUSZ.progres), null, 9)],
    ['Cele i rekordy', ss.getSheetByName(ARKUSZ.cele) ? ss.getSheetByName(ARKUSZ.cele).getDataRange().getDisplayValues().map(function (r) { return r.join('\t'); }).join('\n') : ''],
    ['Dieta – założenia', tsv_(ss.getSheetByName(ARKUSZ.dieta), null, 10)],
    ['Ćwiczenia (słownik)', tsv_(ss.getSheetByName(ARKUSZ.cwiczenia), null, 5)]
  ];
  return czesci.map(function (c) { return '## ' + c[0] + '\n' + c[1]; }).join('\n\n');
}

var SCHEMAT_PRZEGLADU = {
  type: 'object',
  additionalProperties: false,
  required: ['raport', 'tydzien', 'plan', 'nowe_cwiczenia', 'korekty', 'zgloszenia'],
  properties: {
    raport: { type: 'string', description: 'Raport dla użytkownika w markdown, zgodnie z sekcją Raport skilla.' },
    tydzien: {
      type: 'object', additionalProperties: false,
      required: ['blok', 'faza', 'nr', 'opis', 'uwagi'],
      properties: { blok: { type: 'string' }, faza: { type: 'string' }, nr: { type: 'integer' }, opis: { type: 'string' }, uwagi: { type: 'string' } }
    },
    plan: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false,
        required: ['data', 'sesja', 'kol', 'cwiczenie', 'serie', 'powtorzenia', 'ciezar', 'jednostka', 'rir', 'uwagi'],
        properties: {
          data: { type: 'string', format: 'date' }, sesja: { type: 'string' }, kol: { type: 'integer' },
          cwiczenie: { type: 'string' }, serie: { type: 'integer' }, powtorzenia: { type: 'string' },
          ciezar: { type: 'string', description: 'Liczba z przecinkiem dziesiętnym albo pusty tekst.' },
          jednostka: { type: 'string' }, rir: { type: 'string' }, uwagi: { type: 'string' }
        }
      }
    },
    nowe_cwiczenia: {
      type: 'array', description: 'Tylko ćwiczenia, których nie ma w słowniku, a które są w planie.',
      items: { type: 'object', additionalProperties: false, required: ['nazwa', 'partia', 'rola', 'jednostka', 'uwagi'],
        properties: { nazwa: { type: 'string' }, partia: { type: 'string' }, rola: { type: 'string' }, jednostka: { type: 'string' }, uwagi: { type: 'string' } } }
    },
    korekty: {
      type: 'array', description: 'Wiersze do zakładki Korekty, gdy uwaga użytkownika dotyczy złego planu (tryb B).',
      items: { type: 'object', additionalProperties: false, required: ['cwiczenie', 'zaplanowano', 'uwaga', 'wniosek', 'zasada'],
        properties: { cwiczenie: { type: 'string' }, zaplanowano: { type: 'string' }, uwaga: { type: 'string' }, wniosek: { type: 'string' }, zasada: { type: 'string' } } }
    },
    zgloszenia: {
      type: 'array', description: 'Wiersze do zakładki Trener – zgłoszenia, gdy uwaga dotyczy sposobu pracy trenera (tryb D).',
      items: { type: 'object', additionalProperties: false, required: ['co_zle', 'przyklad', 'gdzie', 'poprawka'],
        properties: { co_zle: { type: 'string' }, przyklad: { type: 'string' }, gdzie: { type: 'string' }, poprawka: { type: 'string' } } }
    }
  }
};

var TRENER_DOPISEK = [
  'Uruchomienie z aplikacji (przycisk „Omów tydzień”). Nie masz narzędzi: wszystkie potrzebne dane z arkusza są w wiadomości użytkownika, a zapis do arkusza wykona skrypt na podstawie zwróconego JSON, dopiero gdy użytkownik zatwierdzi plan.',
  'Instrukcje skilla o odczycie zakładek oznaczają: korzystaj z danych w wiadomości. Instrukcje o zapisie oznaczają: wpisz to do odpowiednich pól JSON (plan, tydzien, nowe_cwiczenia, korekty, zgloszenia). Wiersz Makrocyklu ze średnią masą i kcal skrypt uzupełni sam.',
  'Daty sesji weź dokładnie z sekcji „Planowany tydzień”; nie licz dni tygodnia samodzielnie. W polu „ciezar” podaj liczbę z przecinkiem dziesiętnym (np. „27,5”) albo pusty tekst. W „powtorzenia” i „rir” podaj liczbę albo zakres (np. „8-10”). Nazwy ćwiczeń przepisuj ze słownika co do znaku.',
  'Liczby, których nie ma w danych, licz starannie krok po kroku w myśleniu; w raporcie podaj tylko wynik i źródło.',
  'Raport ma być gotowy do przeczytania na telefonie: krótki, w markdown, bez tabel. Plan sesji nie musi być powtórzony w raporcie, bo aplikacja pokaże go z pola plan; w raporcie zostaw opis tygodnia, liczby, decyzje z numerami zasad i sprawy do decyzji.'
].join('\n');

function zlecPrzeglad_(uwagi, poprawka) {
  var ss = SpreadsheetApp.getActive();
  var sh = arkuszPrzegladow_(ss);
  var pon = tydzienDocelowy_();
  var tresc = 'Omów poprzedni tydzień i ułóż plan na tydzień od ' + klucz_(pon) + ' (tryb A).';
  if (uwagi) tresc += '\n\nUwagi użytkownika do minionego tygodnia: ' + uwagi;
  if (poprawka) {
    var ost = ostatniPrzeglad_(sh);
    tresc += '\n\nTo jest poprawka poprzedniej propozycji. Uwaga użytkownika do propozycji (traktuj jak tryb B albo D, zależnie od treści): ' + poprawka;
    if (ost && ost.wynik) tresc += '\n\nPoprzednia propozycja (JSON):\n' + JSON.stringify(ost.wynik);
  }
  tresc += '\n\n# Dane z arkusza\n\n' + daneDoPrzegladu_(ss, pon);

  var id = 'p' + Date.now();
  var zapytanie = {
    model: TRENER_MODEL,
    max_tokens: 32000,
    thinking: { type: 'adaptive' },
    output_config: { effort: 'high', format: { type: 'json_schema', schema: SCHEMAT_PRZEGLADU } },
    system: plikiSkilla_() + '\n\n=== Tryb pracy ===\n' + TRENER_DOPISEK,
    messages: [{ role: 'user', content: tresc }]
  };
  var batch = JSON.parse(anthropic_('post', '/v1/messages/batches', { requests: [{ custom_id: id, params: zapytanie }] }));
  sh.appendRow([id, new Date(), 'w toku', batch.id, pon, (poprawka ? 'POPRAWKA: ' + poprawka : uwagi), '', '']);
  return { ok: true, id: id, status: 'w toku' };
}

function ostatniPrzeglad_(sh) {
  var n = sh.getLastRow();
  if (n < 2) return null;
  var r = sh.getRange(n, 1, 1, 8).getValues()[0];
  return { wiersz: n, id: r[0], utworzono: r[1], status: r[2], batch: r[3], od: r[4], uwagi: r[5], wynik: r[6] ? JSON.parse(r[6]) : null, blad: r[7] };
}

function stanPrzegladu_() {
  var ss = SpreadsheetApp.getActive();
  var sh = arkuszPrzegladow_(ss);
  var p = ostatniPrzeglad_(sh);
  if (!p) return { ok: true, status: 'brak' };
  if (p.status === 'w toku') {
    var b = JSON.parse(anthropic_('get', '/v1/messages/batches/' + p.batch));
    if (b.processing_status === 'ended') {
      try {
        var linie = anthropic_('get', b.results_url).split('\n').filter(String);
        var wynik = JSON.parse(linie[0]).result;
        if (wynik.type !== 'succeeded') throw new Error('Przegląd nie powiódł się: ' + wynik.type + ' ' + JSON.stringify(wynik.error || '').slice(0, 300));
        var msg = wynik.message;
        if (msg.stop_reason === 'refusal') throw new Error('Model odmówił odpowiedzi.');
        if (msg.stop_reason === 'max_tokens') throw new Error('Odpowiedź ucięta (limit długości).');
        var tekst = msg.content.filter(function (c) { return c.type === 'text'; }).map(function (c) { return c.text; }).join('');
        var dane = JSON.parse(tekst);
        dane.ostrzezenia = sprawdzPlan_(ss, dane, p.od);
        sh.getRange(p.wiersz, 3).setValue('gotowy');
        sh.getRange(p.wiersz, 7).setValue(JSON.stringify(dane));
        p.status = 'gotowy'; p.wynik = dane;
      } catch (err) {
        sh.getRange(p.wiersz, 3).setValue('błąd');
        sh.getRange(p.wiersz, 8).setValue(String(err.message || err));
        p.status = 'błąd'; p.blad = String(err.message || err);
      }
    }
  }
  return { ok: true, id: p.id, status: p.status, utworzono: p.utworzono instanceof Date ? p.utworzono.toISOString() : '', od: klucz_(p.od), uwagi: p.uwagi, wynik: p.wynik, blad: p.blad };
}

/** Kontrola po stronie skryptu: daty w tygodniu, dni pn/śr/pt, nazwy ze słownika. */
function sprawdzPlan_(ss, dane, od) {
  var uwagi = [];
  var pon = od instanceof Date ? od : naDate_(od);
  var koniec = dodajDni_(pon, 6);
  var slownik = {};
  var cw = ss.getSheetByName(ARKUSZ.cwiczenia);
  cw.getRange(2, 1, Math.max(1, ostatniWiersz_(cw) - 1), 1).getValues().forEach(function (r) { slownik[r[0]] = true; });
  (dane.nowe_cwiczenia || []).forEach(function (c) { slownik[c.nazwa] = true; });
  (dane.plan || []).forEach(function (p) {
    var d;
    try { d = naDate_(p.data); } catch (e) { uwagi.push('Zła data: ' + p.data); return; }
    if (d < pon || d > koniec) uwagi.push(p.cwiczenie + ': data ' + p.data + ' poza planowanym tygodniem');
    if ([1, 3, 5].indexOf(d.getDay()) < 0) uwagi.push(p.cwiczenie + ': ' + p.data + ' to ' + DNI_TYG[d.getDay()] + ', a treningi są w pn, śr, pt');
    if (!slownik[p.cwiczenie]) uwagi.push('„' + p.cwiczenie + '” nie ma w słowniku ćwiczeń');
  });
  return uwagi;
}

function liczbaZ_(t) {
  var s = String(t == null ? '' : t).trim().replace(',', '.');
  if (s === '') return '';
  var n = Number(s);
  return isFinite(n) ? n : String(t);
}

function zatwierdzPrzeglad_(id) {
  var ss = SpreadsheetApp.getActive();
  var sh = arkuszPrzegladow_(ss);
  var p = ostatniPrzeglad_(sh);
  if (!p || p.id !== id) throw new Error('Ten przegląd nie jest już aktualny.');
  if (p.status === 'zatwierdzony') return { ok: true, status: 'zatwierdzony' };
  if (p.status !== 'gotowy') throw new Error('Przegląd nie jest gotowy.');
  var w = p.wynik;
  var pon = p.od instanceof Date ? p.od : naDate_(p.od);
  var dzis = new Date();
  var tz = Session.getScriptTimeZone();

  // 1. Nowe ćwiczenia do słownika
  var cw = ss.getSheetByName(ARKUSZ.cwiczenia);
  var znane = {};
  cw.getRange(2, 1, Math.max(1, ostatniWiersz_(cw) - 1), 1).getValues().forEach(function (r) { znane[r[0]] = true; });
  (w.nowe_cwiczenia || []).forEach(function (c) {
    if (!znane[c.nazwa]) cw.appendRow([c.nazwa, c.partia, c.rola, c.jednostka, c.uwagi]);
  });

  // 2. Plan: usuń wcześniejsze wiersze tego tygodnia i dopisz nowe
  var pl = ss.getSheetByName(ARKUSZ.plan);
  var np = ostatniWiersz_(pl);
  var koniec = dodajDni_(pon, 6);
  if (np > 1) {
    var daty = pl.getRange(2, 2, np - 1, 1).getValues();
    for (var i = daty.length - 1; i >= 0; i--) {
      var d = daty[i][0];
      if (d instanceof Date && d >= pon && d <= koniec) pl.deleteRow(i + 2);
    }
  }
  var wiersze = (w.plan || []).map(function (x) {
    var d = naDate_(x.data);
    return [pon, d, DNI_SKROT[d.getDay()], x.sesja, x.kol, x.cwiczenie, x.serie, String(x.powtorzenia), liczbaZ_(x.ciezar), x.jednostka, String(x.rir), x.uwagi];
  });
  if (wiersze.length) {
    var start = ostatniWiersz_(pl) + 1;
    pl.getRange(start, 8, wiersze.length, 1).setNumberFormat('@');
    pl.getRange(start, 11, wiersze.length, 1).setNumberFormat('@');
    pl.getRange(start, 1, wiersze.length, 12).setValues(wiersze);
  }

  // 3. Makrocykl: wiersz tygodnia (aktualizacja albo nowy z formułami)
  var mk = ss.getSheetByName(ARKUSZ.makro);
  var nm = ostatniWiersz_(mk);
  var od = mk.getRange(2, 1, nm - 1, 1).getValues();
  var wiersz = -1;
  od.forEach(function (r, i) { if (r[0] instanceof Date && klucz_(r[0]) === klucz_(pon)) wiersz = i + 2; });
  var t = w.tydzien;
  if (wiersz < 0) {
    wiersz = nm + 1;
    mk.getRange(wiersz, 1, 1, 2).setValues([[pon, koniec]]);
    mk.getRange(wiersz, 7).setFormula('=IFERROR(ROUND(AVERAGEIFS(Waga!$B:$B;Waga!$A:$A;">="&A' + wiersz + ';Waga!$A:$A;"<="&B' + wiersz + ';Waga!$D:$D;"<>TAK");2);"")');
    mk.getRange(wiersz, 8).setFormula('=IF(OR(G' + wiersz + '="";G' + (wiersz - 1) + '="");"";ROUND(G' + wiersz + '-G' + (wiersz - 1) + ';2))');
    mk.getRange(wiersz, 10).setFormula("=IFNA(XLOOKUP(A" + wiersz + ";'Dieta – założenia'!$A:$A;'Dieta – założenia'!$E:$E;;-1);\"\")");
    // poprzedni tydzień kończy się dzień przed nowym
    if (mk.getRange(wiersz - 1, 2).getValue() instanceof Date && mk.getRange(wiersz - 1, 2).getValue() >= pon) mk.getRange(wiersz - 1, 2).setValue(dodajDni_(pon, -1));
  }
  mk.getRange(wiersz, 3, 1, 4).setValues([[t.blok, t.faza, t.nr, t.opis]]);
  mk.getRange(wiersz, 11).setValue(t.uwagi);

  // 4. Korekty i zgłoszenia
  var dzisK = Utilities.formatDate(dzis, tz, 'yyyy-MM-dd');
  (w.korekty || []).forEach(function (k) {
    ss.getSheetByName(ARKUSZ.korekty).appendRow([naDate_(dzisK), k.cwiczenie, "'" + k.zaplanowano, k.uwaga, k.wniosek, "'" + k.zasada]);
  });
  (w.zgloszenia || []).forEach(function (z) {
    ss.getSheetByName(ARKUSZ.zgloszenia).appendRow([naDate_(dzisK), z.co_zle, z.przyklad, z.gdzie, z.poprawka, 'otwarte', '']);
  });

  sh.getRange(p.wiersz, 3).setValue('zatwierdzony');
  return { ok: true, status: 'zatwierdzony', wierszyPlanu: wiersze.length };
}

/* ---------- test z edytora ---------- */

function testBootstrap() {
  Logger.log(JSON.stringify(bootstrap_()).slice(0, 2000));
}

/** Podgląd danych, które trener dostanie (bez wywołania API). */
function testDanePrzegladu() {
  var t = daneDoPrzegladu_(SpreadsheetApp.getActive(), tydzienDocelowy_());
  Logger.log(t.length + ' znaków');
  Logger.log(t.slice(0, 3000));
}
