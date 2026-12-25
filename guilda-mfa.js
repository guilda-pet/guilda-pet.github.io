/*
 * guilda-mfa.js — dois passos com app autenticadora (TOTP), partilhado pelas duas entradas (23/12/2026).
 * Cada entrada dá um «api» com:
 *   request(method, path, body) → { data, error }   (pedido ao Supabase Auth com a sessão actual)
 *   token()                     → access_token actual
 *   save(sessionData)           → grava a sessão devolvida pelo Supabase (fica aal2 depois do código)
 * O servidor faz a parte que conta (migração 20261223120000_mfa): quem tem os dois passos não lê nem grava
 * dados sem ter passado pelo código. Isto é só a parte do ecrã.
 */
(function (g) {
  'use strict';

  function aalOf(token) {
    try {
      var p = String(token).split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
      while (p.length % 4) p += '=';
      return JSON.parse(atob(p)).aal || 'aal1';
    } catch (e) { return 'aal1'; }
  }

  async function factors(api) {
    var r = await api.request('GET', '/auth/v1/user', null);
    if (r.error) return { error: r.error, list: [] };
    var list = ((r.data && r.data.factors) || []).filter(function (f) { return f.factor_type === 'totp'; });
    return { list: list };
  }

  // Devolve o id do factor a confirmar, ou null se não for preciso (ou sem rede: o servidor protege na mesma)
  async function needed(api) {
    var t = api.token();
    if (!t || aalOf(t) === 'aal2') return null;
    var f = await factors(api);
    var v = f.list.filter(function (x) { return x.status === 'verified'; })[0];
    return v ? v.id : null;
  }

  async function status(api) {
    var f = await factors(api);
    if (f.error) return { error: f.error };
    var v = f.list.filter(function (x) { return x.status === 'verified'; })[0];
    return { active: !!v, factorId: v ? v.id : null };
  }

  async function verify(api, factorId, code) {
    code = String(code || '').replace(/\D/g, '');
    if (!factorId || code.length !== 6) return { error: { message: 'bad_code' } };
    var c = await api.request('POST', '/auth/v1/factors/' + factorId + '/challenge', {});
    if (c.error) return { error: c.error };
    var v = await api.request('POST', '/auth/v1/factors/' + factorId + '/verify', { challenge_id: c.data && c.data.id, code: code });
    if (v.error) return { error: v.error };
    if (v.data && v.data.access_token) api.save(v.data);
    return { data: true };
  }

  // Começa a activação: apaga tentativas por confirmar e cria um factor novo (QR + chave)
  async function enroll(api) {
    var f = await factors(api);
    for (var i = 0; i < f.list.length; i++) {
      if (f.list[i].status !== 'verified') { try { await api.request('DELETE', '/auth/v1/factors/' + f.list[i].id, null); } catch (e) {} }
    }
    return api.request('POST', '/auth/v1/factors', { factor_type: 'totp', friendly_name: 'Guilda Pet ' + Date.now(), issuer: 'Guilda Pet' });
  }

  async function disable(api, factorId) {
    if (!factorId) return { error: { message: 'no_factor' } };
    return api.request('DELETE', '/auth/v1/factors/' + factorId, null);
  }

  // Ecrã «Confirma que és tu» por cima de tudo. Resolve true (código certo) ou false (saiu da conta).
  function ask(api, factorId, opts) {
    opts = opts || {};
    var color = opts.color || '#3B82F6';
    return new Promise(function (resolve) {
      var old = document.getElementById('gmfa-wrap'); if (old) old.remove();
      var w = document.createElement('div');
      w.id = 'gmfa-wrap';
      w.setAttribute('role', 'dialog'); w.setAttribute('aria-modal', 'true'); w.setAttribute('aria-label', 'Dois passos');
      w.innerHTML = '<style>#gmfa-wrap{position:fixed;inset:0;z-index:2147483000;background:rgba(15,20,30,.55);display:flex;align-items:center;justify-content:center;padding:20px;font-family:Nunito,system-ui,sans-serif}'
        + '#gmfa-wrap .c{background:#fff;color:#1B2430;border-radius:24px;padding:24px 20px;width:100%;max-width:380px;box-shadow:0 24px 60px rgba(0,0,0,.25);text-align:center}'
        + '#gmfa-wrap .i{font-size:34px;line-height:1}#gmfa-wrap h2{margin:10px 0 6px;font:900 20px/1.2 Nunito,system-ui,sans-serif}'
        + '#gmfa-wrap p{margin:0 0 16px;color:#4B5563;font-weight:600;font-size:14.5px;line-height:1.45}'
        + '#gmfa-wrap input{width:100%;box-sizing:border-box;text-align:center;letter-spacing:.35em;font:800 26px/1 ui-monospace,Consolas,monospace;padding:14px 10px;border:2px solid #E6EAF0;border-radius:16px;outline:none;color:#1B2430}'
        + '#gmfa-wrap input:focus{border-color:' + color + '}'
        + '#gmfa-wrap .e{min-height:20px;margin:8px 0 4px;color:#B91C1C;font-weight:700;font-size:13.5px}'
        + '#gmfa-wrap .b{width:100%;border:0;border-radius:999px;padding:14px;background:' + color + ';color:#fff;font:800 15px/1 Nunito,system-ui,sans-serif;cursor:pointer}'
        + '#gmfa-wrap .b[disabled]{opacity:.6}#gmfa-wrap .s{margin-top:12px;border:0;background:none;color:#6B7684;font:700 13.5px/1.2 Nunito,system-ui,sans-serif;text-decoration:underline;cursor:pointer}</style>'
        + '<div class="c"><div class="i">🔐</div><h2>Confirma que és tu</h2>'
        + '<p>Abre a tua app autenticadora e escreve o código de 6 dígitos da Guilda Pet.</p>'
        + '<input id="gmfa-code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="000000" aria-label="Código de 6 dígitos">'
        + '<div class="e" id="gmfa-err" role="alert"></div>'
        + '<button type="button" class="b" id="gmfa-ok">Confirmar</button>'
        + '<button type="button" class="s" id="gmfa-out">Sair da conta</button></div>';
      document.body.appendChild(w);
      var inp = w.querySelector('#gmfa-code'), btn = w.querySelector('#gmfa-ok'), er = w.querySelector('#gmfa-err'), busy = false;
      function done(v) { try { w.remove(); } catch (e) {} resolve(v); }
      async function go() {
        if (busy) return;
        var code = inp.value.replace(/\D/g, '');
        if (code.length !== 6) { er.textContent = 'Escreve os 6 dígitos.'; return; }
        busy = true; btn.disabled = true; btn.textContent = 'A confirmar…'; er.textContent = '';
        var r = null;
        try { r = await verify(api, factorId, code); } catch (e) { r = { error: { message: 'network' } }; }
        busy = false; btn.disabled = false; btn.textContent = 'Confirmar';
        if (r && r.data) { done(true); return; }
        var m = String((r && r.error && (r.error.message || r.error.msg)) || '');
        er.textContent = /network|fetch/i.test(m) ? 'Sem ligação. Tenta de novo.' : 'Código errado ou expirado. Usa o código que está agora na app.';
        inp.value = ''; inp.focus();
      }
      btn.onclick = go;
      inp.addEventListener('input', function () { inp.value = inp.value.replace(/\D/g, '').slice(0, 6); if (inp.value.length === 6) go(); });
      inp.addEventListener('keydown', function (e) { if (e.key === 'Enter') go(); });
      w.querySelector('#gmfa-out').onclick = function () { done(false); };
      setTimeout(function () { try { inp.focus(); } catch (e) {} }, 60);
    });
  }

  g.GuildaMFA = { aalOf: aalOf, needed: needed, status: status, verify: verify, enroll: enroll, disable: disable, ask: ask };
})(window);
