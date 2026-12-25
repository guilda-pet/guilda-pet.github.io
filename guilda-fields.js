/**
 * guilda-fields.js — comportamento comum da biblioteca de campos (24/12/2026)
 *
 * «Hoje» nos campos de data (regra do Flavio): todo o <input type="date" class="gf-input"> ganha, à direita do seu
 * rótulo, uma caixa «Hoje» que o preenche com o dia de hoje (D0). Marcar → valor de hoje + eventos input/change (o
 * ecrã reage como se a pessoa tivesse escolhido); desmarcar → limpa; escolher outra data → a caixa desmarca-se.
 * Não aparece onde hoje é impossível (min depois de hoje, max antes de hoje) nem com o atributo data-gf-noday.
 * Campos que já trazem a sua caixa (classe gf-today com data-today-for) ficam como estão, só sincronizados.
 * Filtros (.gf-filter): «Todos» sozinho; pares em 2 colunas, ímpares em 3; a última linha incompleta estica.
 * Aspecto em design-system.css (.gf-today, .gf-filter, .gf-chip). Funciona em HTML fixo e no que os ecrãs desenham depois.
 */
(function (global) {
  'use strict';
  function today() { var d = new Date(); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }
  function possible(inp) { var t = today(); return !(inp.min && inp.min > t) && !(inp.max && inp.max < t); }
  function isLabel(el) {
    if (!el || el.querySelector('input,select,textarea,button')) return false;
    var tx = (el.textContent || '').trim(); if (!tx || tx.length > 70) return false;
    if (el.tagName === 'LABEL' || /(^|[\s-])(gf-label|field-label|lbl|label|vf-l|sh-lbl|bk-lbl|cf-l|sec-title)/i.test(el.className || '')) return true;
    try { return getComputedStyle(el).textTransform === 'uppercase'; } catch (e) { return false; }
  }
  // numa linha com outros campos lado a lado (flex em linha), o rótulo é o da linha inteira
  function inFlexRow(el) {
    var p = el && el.parentElement; if (!p || p === document.body) return false;
    try { var cs = getComputedStyle(p); return /flex/.test(cs.display) && !/column/.test(cs.flexDirection); } catch (e) { return false; }
  }
  function findLabel(inp) {
    var el = inp;
    for (var i = 0; i < 3 && el; i++) {
      var prev = el.previousElementSibling;
      if (prev && isLabel(prev)) return prev.querySelector('.gf-today') ? null : prev;
      if (prev && !inFlexRow(el)) return null;
      el = el.parentElement;
    }
    return null;
  }
  function box(id) {
    var l = document.createElement('label'); l.className = 'gf-today';
    l.innerHTML = '<input type="checkbox" data-today-for="' + id + '">Hoje';
    return l;
  }
  var seq = 0;
  function enhance(inp) {
    if (inp.getAttribute('data-gf-today')) return;
    inp.setAttribute('data-gf-today', '1');
    if (inp.hasAttribute('data-gf-noday')) return;
    if (!inp.id) inp.id = 'gf-date-' + (++seq);
    if (document.querySelector('input[data-today-for="' + inp.id + '"]')) { sync(inp); return; } // já tem a sua caixa
    if (!possible(inp)) return;
    var lab = findLabel(inp), b = box(inp.id);
    if (lab) {
      lab.classList.add('gf-label-row');
      var wrap = document.createElement('span'); wrap.className = 'gf-label-txt';
      while (lab.firstChild) wrap.appendChild(lab.firstChild);
      lab.appendChild(wrap); lab.appendChild(b);
    } else {
      var row = document.createElement('div'), target = inp; row.className = 'gf-today-row';
      while (inFlexRow(target)) target = target.parentElement; // nunca dentro de uma linha de campos lado a lado
      try { var cs = getComputedStyle(target); row.style.marginLeft = cs.marginLeft; row.style.marginRight = cs.marginRight; } catch (e) {}
      row.appendChild(b); target.parentNode.insertBefore(row, target);
    }
    sync(inp);
  }
  function sync(inp) {
    var cb = document.querySelector('input[data-today-for="' + inp.id + '"]');
    if (cb) cb.checked = !!inp.value && inp.value === today();
  }

  // ── Filtros (biblioteca .gf-filter) ──
  // «Todos» (.gf-chip-all) sozinho; os outros em 2 colunas (pares) ou 3 (ímpares); a última linha incompleta estica.
  function layoutFilter(box) {
    var chips = Array.prototype.filter.call(box.children, function (c) {
      if (!c.classList || !c.classList.contains('gf-chip') || c.classList.contains('gf-chip-all')) return false;
      try { return getComputedStyle(c).display !== 'none'; } catch (e) { return true; }
    });
    var n = chips.length, cols = n % 2 === 0 ? 2 : 3, full = Math.floor(n / cols) * cols, rest = n - full;
    chips.forEach(function (c, i) { c.style.gridColumn = 'span ' + (i < full ? 6 / cols : 6 / rest); });
  }
  function layoutFilters(root) { Array.prototype.forEach.call((root || document).querySelectorAll('.gf-filter'), function (b) { try { layoutFilter(b); } catch (e) {} }); }
  function scan(root) {
    layoutFilters(root);
    var list = (root || document).querySelectorAll ? (root || document).querySelectorAll('input.gf-input[type="date"]:not([data-gf-today])') : [];
    Array.prototype.forEach.call(list, function (i) { try { enhance(i); } catch (e) { console.error('[guilda-fields] Hoje', e); } });
  }
  document.addEventListener('change', function (e) {
    var t = e.target; if (!t || t.tagName !== 'INPUT') return;
    var forId = t.getAttribute('data-today-for');
    if (forId && t.type === 'checkbox') {
      var inp = document.getElementById(forId); if (!inp) return;
      if (t.getAttribute('data-today-own') === '1') return; // a caixa antiga trata de si (vacina, peso)
      inp.value = t.checked ? today() : '';
      try { inp.dispatchEvent(new Event('input', { bubbles: true })); inp.dispatchEvent(new Event('change', { bubbles: true })); } catch (e2) {}
      return;
    }
    if (t.type === 'date' && t.id) sync(t);
  }, true);
  document.addEventListener('input', function (e) { var t = e.target; if (t && t.type === 'date' && t.id) sync(t); }, true);
  function start() {
    scan(document);
    try { new MutationObserver(function (ms) { for (var i = 0; i < ms.length; i++) if (ms[i].addedNodes.length) { scan(document); break; } }).observe(document.body, { childList: true, subtree: true }); } catch (e) {}
    // um filtro que aparece ou desaparece (ex.: modo do mapa) volta a arrumar a grelha
    try { new MutationObserver(function () { layoutFilters(document); }).observe(document.body, { attributes: true, attributeFilter: ['class'] }); } catch (e) {}
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
  global.GuildaFields = { today: today, scan: scan, layoutFilters: layoutFilters };

  // ── Lista de escolha (24/12/2026): GuildaPick ──
  // GuildaPick.html({ id, items:[{ v, label, icon?, sev?, group? }], selected:[v…], placeholder?, onchange:'fn', info?:'fn' })
  //   onchange: nome de uma função global, chamada com (lista escolhida) a cada mudança
  //   info:     nome de uma função global, chamada com (v) ao tocar no ⓘ de um escolhido
  // Um de cada vez: tocar no campo abre a lista; o escolhido aparece por baixo e fica riscado na lista.
  var PICK = {};
  function pesc(t) { return String(t == null ? '' : t).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function pickItemsHtml(c) {
    return c.selected.map(function (v) {
      var it = c.items.filter(function (x) { return x.v === v; })[0]; if (!it) return '';
      return '<div class="gf-pick-item' + (it.sev ? ' sev' : '') + '" data-v="' + pesc(v) + '"><span>' + (it.icon ? it.icon + ' ' : '') + pesc(it.label) + '</span>'
        + (c.info ? '<button type="button" data-i aria-label="Saber mais">ⓘ</button>' : '') + '<button type="button" data-x aria-label="Tirar">✕</button></div>';
    }).join('');
  }
  function pickHtml(o) {
    var c = { id: o.id, items: o.items || [], selected: (o.selected || []).filter(function (v) { return (o.items || []).some(function (x) { return x.v === v; }); }), onchange: o.onchange || '', info: o.info || '', placeholder: o.placeholder || 'Escolher…' };
    PICK[o.id] = c;
    return '<div class="gf-pick" data-pick="' + pesc(o.id) + '"><button type="button" class="gf-select gf-pick-btn">' + pesc(c.placeholder) + '</button><div class="gf-pick-items">' + pickItemsHtml(c) + '</div></div>';
  }
  function pickBox(id) { return document.querySelector('.gf-pick[data-pick="' + (window.CSS && CSS.escape ? CSS.escape(id) : id) + '"]'); }
  function pickChanged(c) {
    var box = pickBox(c.id); if (box) box.querySelector('.gf-pick-items').innerHTML = pickItemsHtml(c);
    try { if (c.onchange && typeof global[c.onchange] === 'function') global[c.onchange](c.selected.slice()); } catch (e) { console.error('[GuildaPick]', e); }
  }
  var pdd = null, pov = null, pcur = null;
  function pickBuild() {
    if (pdd) return;
    pov = document.createElement('div'); pov.className = 'gf-pick-ov';
    pdd = document.createElement('div'); pdd.className = 'gf-pick-dd'; pdd.innerHTML = '<div class="gf-pick-dd-list"></div>';
    document.body.appendChild(pov); document.body.appendChild(pdd);
    pov.addEventListener('click', pickClose);
    pdd.addEventListener('click', function (e) {
      var b = e.target.closest ? e.target.closest('.gf-pick-opt') : null; if (!b || b.classList.contains('done') || !pcur) return;
      var c = PICK[pcur]; var v = b.getAttribute('data-v'); pickClose();
      if (c && c.selected.indexOf(v) < 0) { c.selected.push(v); pickChanged(c); }
    });
  }
  function pickOpen(btn, id) {
    var c = PICK[id]; if (!c) return; pickBuild(); pcur = id;
    var html = '', grp = null;
    c.items.forEach(function (it) {
      if (it.group && it.group !== grp) { grp = it.group; html += '<div class="gf-pick-grp">' + pesc(grp) + '</div>'; }
      var done = c.selected.indexOf(it.v) > -1;
      html += '<button type="button" class="gf-pick-opt' + (done ? ' done' : '') + (it.sev ? ' sev' : '') + '" data-v="' + pesc(it.v) + '"' + (done ? ' aria-disabled="true"' : '') + '>' + (it.icon ? '<span>' + it.icon + '</span>' : '') + '<span>' + pesc(it.label) + '</span>' + (done ? '<small>escolhido</small>' : '') + '</button>';
    });
    pdd.querySelector('.gf-pick-dd-list').innerHTML = html;
    var r = btn.getBoundingClientRect(), below = innerHeight - r.bottom - 12, above = r.top - 12, useBelow = below >= 240 || below >= above;
    pdd.style.left = Math.max(12, r.left) + 'px'; pdd.style.width = Math.min(innerWidth - 24, r.width) + 'px';
    pdd.style.setProperty('--gp-max-h', Math.min(useBelow ? below : above, 380) + 'px');
    if (useBelow) { pdd.style.top = (r.bottom + 6) + 'px'; pdd.style.bottom = 'auto'; } else { pdd.style.bottom = (innerHeight - r.top + 6) + 'px'; pdd.style.top = 'auto'; }
    pov.classList.add('open'); pdd.classList.add('open');
  }
  function pickClose() { if (pdd) { pdd.classList.remove('open'); pov.classList.remove('open'); } pcur = null; }
  document.addEventListener('click', function (e) {
    var t = e.target; if (!t || !t.closest) return;
    var box = t.closest('.gf-pick'); if (!box) return;
    var id = box.getAttribute('data-pick'), c = PICK[id]; if (!c) return;
    if (t.closest('.gf-pick-btn')) { e.preventDefault(); pickOpen(t.closest('.gf-pick-btn'), id); return; }
    var item = t.closest('.gf-pick-item'); if (!item) return;
    var v = item.getAttribute('data-v');
    if (t.closest('[data-x]')) { e.preventDefault(); c.selected = c.selected.filter(function (x) { return x !== v; }); pickChanged(c); return; }
    if (t.closest('[data-i]')) { e.preventDefault(); try { if (typeof global[c.info] === 'function') global[c.info](v); } catch (eI) {} }
  });
  global.GuildaPick = {
    html: pickHtml,
    get: function (id) { return PICK[id] ? PICK[id].selected.slice() : []; },
    set: function (id, list) { var c = PICK[id]; if (!c) return; c.selected = (list || []).slice(); var box = pickBox(id); if (box) box.querySelector('.gf-pick-items').innerHTML = pickItemsHtml(c); },
    close: pickClose
  };
})(window);
