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
    throw new Error('Nieznana akcja: ' + akcja);
  });
}

function doPost(e) {
  return wrap_(function () {
    var body = JSON.parse(e.postData.contents || '{}');
    sprawdzToken_(body.token);
    var akcje = { sync: function () { return synchronizuj_(body.ops || []); } };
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
        // Poprawka archiwalnego treningu: najpierw usuń poprzednią wersję tej sesji
        if (op.data.zastap) {
          usunSesje_(ss.getSheetByName(ARKUSZ.serie), op.data.zastap.data, op.data.zastap.sesja);
          usunSesje_(ss.getSheetByName(ARKUSZ.cws), op.data.zastap.data, op.data.zastap.sesja);
        }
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

/** Usuwa wiersze jednej sesji (data + nazwa sesji), od dołu, blokami. */
function usunSesje_(sh, data, sesja) {
  var n = ostatniWiersz_(sh);
  if (n < 2) return;
  var w = sh.getRange(2, 1, n - 1, 3).getValues();
  var i = w.length - 1;
  while (i >= 0) {
    if (klucz_(w[i][0]) === data && String(w[i][2]) === String(sesja)) {
      var koniec = i;
      while (i - 1 >= 0 && klucz_(w[i - 1][0]) === data && String(w[i - 1][2]) === String(sesja)) i--;
      sh.deleteRows(i + 2, koniec - i + 1);
    }
    i--;
  }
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

  // Waga: cała historia (podział na miesiące i wykres w aplikacji)
  var wg = ss.getSheetByName(ARKUSZ.waga);
  var nw = ostatniWiersz_(wg);
  var waga = [];
  if (nw > 1) {
    waga = wg.getRange(2, 1, nw - 1, 5).getValues()
      .filter(function (r) { return r[0] instanceof Date && r[1] !== ''; })
      .map(function (r) {
        return { data: klucz_(r[0]), masa: r[1], uwagi: r[2], zab: r[3] === 'TAK', srednia: r[4] };
      });
  }

  // Analityka: dla każdego ćwiczenia i dnia [data, najlepszy e1RM, najcięższe obciążenie, powt. przy nim, tonaż kg, serie robocze]
  // Rozgrzewka (R) pominięta. Obciążenie i e1RM liczy arkusz (kolumny M i N w Serie).
  var analityka = {};
  if (ns > 1) {
    var as = se.getRange(2, 1, ns - 1, 14).getValues();
    as.forEach(function (r) {
      if (!(r[0] instanceof Date) || !r[4] || r[10] === 'R') return;
      var nz = r[4], dk = klucz_(r[0]);
      var dni = analityka[nz] || (analityka[nz] = {});
      var ost = dni[dk] || (dni[dk] = [dk, 0, 0, 0, 0, 0]);
      var powt = Number(r[8]) || 0, obc = r[12] === '' ? 0 : Number(r[12]) || 0, e1 = r[13] === '' ? 0 : Number(r[13]) || 0;
      if (r[10] === 'P' || r[10] === 'T') ost[5]++;
      if (e1 > ost[1]) ost[1] = e1;
      if (obc > ost[2] || (obc === ost[2] && powt > ost[3])) { ost[2] = obc; ost[3] = powt; }
      ost[4] += Math.round(obc * powt);
    });
    Object.keys(analityka).forEach(function (nz) {
      var dni = analityka[nz];
      analityka[nz] = Object.keys(dni).sort().map(function (k) { return dni[k]; });
    });
  }

  // Wykonanie planu: dla każdego dnia [data, wykonane, przerwane, pominięte, nazwy pominiętych]
  var wykonanie = [];
  var cs = ss.getSheetByName(ARKUSZ.cws);
  var nc = cs ? ostatniWiersz_(cs) : 0;
  if (nc > 1) {
    var wd = {};
    cs.getRange(2, 1, nc - 1, 7).getValues().forEach(function (r) {
      if (!(r[0] instanceof Date) || !r[4] || r[4] === '(sesja)') return;
      var st = String(r[6] || '').toLowerCase();
      if (st.indexOf('(plan)') >= 0) return;
      var dk = klucz_(r[0]);
      var w = wd[dk] || (wd[dk] = [dk, 0, 0, 0, []]);
      if (st.indexOf('wykonane') === 0 || st.indexOf('zrobione') === 0) w[1]++;
      else if (st.indexOf('przerwane') === 0) w[2]++;
      else { w[3]++; w[4].push(r[4]); }
    });
    wykonanie = Object.keys(wd).sort().map(function (k) { return wd[k]; });
  }

  // Historia treningów: każda sesja z ćwiczeniami i seriami (archiwum w aplikacji)
  // { d: data, s: sesja, t: tydzień, u: uwagi do sesji, c: [[kol, nazwa, plan, status, uwagi, jednostka, [[ciężar, powt, typ, rir, uwagi]]]] }
  var historia = [];
  var hm = {};
  var hKlucz = function (dk, ses) {
    var k = dk + '|' + ses;
    if (!hm[k]) { hm[k] = { d: dk, s: ses, t: '', u: '', c: [] }; historia.push(hm[k]); }
    return hm[k];
  };
  var hCw = function (h, kol, nazwa) {
    for (var j = 0; j < h.c.length; j++) if (h.c[j][1] === nazwa && String(h.c[j][0]) === String(kol)) return h.c[j];
    var c = [kol, nazwa, '', '', '', '', []];
    h.c.push(c);
    return c;
  };
  if (nc > 1) {
    cs.getRange(2, 1, nc - 1, 8).getValues().forEach(function (r) {
      if (!(r[0] instanceof Date) || !r[4]) return;
      var h = hKlucz(klucz_(r[0]), String(r[2] || ''));
      if (r[1]) h.t = String(r[1]);
      if (r[4] === '(sesja)') { h.u = String(r[5] || ''); return; }
      var c = hCw(h, r[3], r[4]);
      c[2] = String(r[5] || ''); c[3] = String(r[6] || ''); c[4] = String(r[7] || '');
    });
  }
  if (ns > 1) {
    se.getRange(2, 1, ns - 1, 12).getValues().forEach(function (r) {
      if (!(r[0] instanceof Date) || !r[4]) return;
      var h = hKlucz(klucz_(r[0]), String(r[2] || ''));
      if (r[1] && !h.t) h.t = String(r[1]);
      var c = hCw(h, r[3], r[4]);
      if (!c[3]) c[3] = 'wykonane';
      c[5] = String(r[7] || 'kg');
      c[6].push([r[6], r[8], r[10] || 'P', r[9], String(r[11] || '')]);
    });
  }
  historia.forEach(function (h) { h.c.sort(function (a, b) { return (Number(a[0]) || 0) - (Number(b[0]) || 0); }); });
  historia.sort(function (a, b) { return a.d < b.d ? 1 : a.d > b.d ? -1 : 0; });

  // Cele (zakładka Cele i rekordy, wiersze z bojami głównymi)
  var cele = {};
  var cr = ss.getSheetByName('Cele i rekordy');
  if (cr) {
    cr.getRange(2, 1, 6, 4).getValues().forEach(function (r) {
      if (r[0] && r[1] !== '') cele[r[0]] = { ciezar: r[1], powt: r[2], e1rm: r[3] };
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

  // Historia założeń diety (znaczniki zmian kcal na wykresie masy)
  var dietaHist = [];
  if (nd > 1) {
    dt.getRange(2, 1, nd - 1, 5).getValues().forEach(function (r) {
      if (r[0] instanceof Date && r[4] !== '') dietaHist.push({ od: klucz_(r[0]), kcal: r[4] });
    });
  }

  // Makrocykl: tygodnie z blokiem, fazą i numerem (do nagłówków w aplikacji)
  var mk = ss.getSheetByName(ARKUSZ.makro);
  var nm = ostatniWiersz_(mk);
  var tygodnie = [];
  if (nm > 1) {
    var mr = mk.getRange(2, 1, nm - 1, 10).getValues().filter(function (r) { return r[0] instanceof Date; });
    var razem = {};
    mr.forEach(function (r) { var nr = Number(r[4]) || 0; razem[r[2]] = Math.max(razem[r[2]] || 0, nr); });
    tygodnie = mr.map(function (r) {
      return { od: klucz_(r[0]), do: r[1] instanceof Date ? klucz_(r[1]) : '', blok: r[2], faza: r[3], nr: r[4], razem: razem[r[2]] || '', opis: r[5], srednia: r[6], zmiana: r[7], dietaTrzymana: r[8], kcal: r[9] };
    });
  }

  return { ok: true, skrypt: '1.6', czas: new Date().toISOString(), cwiczenia: cwiczenia, plan: plan, ostatnie: ostatnie, waga: waga, dieta: dieta, tygodnie: tygodnie, analityka: analityka, cele: cele, wykonanie: wykonanie, dietaHist: dietaHist, historia: historia };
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

/* ---------- test z edytora ---------- */

function testBootstrap() {
  Logger.log(JSON.stringify(bootstrap_()).slice(0, 2000));
}

