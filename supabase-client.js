/**
 * supabase-client.js — Guilda Pet
 * Cliente centralizado de comunicação com o Supabase.
 *
 * PRINCÍPIOS:
 *   · Os módulos NUNCA chamam o Supabase directamente — usam sempre este cliente.
 *   · O GuildaStore continua a ser a fonte de verdade local (cache offline-first).
 *   · Este cliente faz a ponte: lê/escreve no Supabase e sincroniza o GuildaStore.
 *   · Todas as operações são assíncronas e retornam { data, error }.
 *   · Em caso de erro de rede, os dados locais do GuildaStore mantêm-se intactos.
 *
 * CONFIGURAÇÃO:
 *   Antes de usar, definir as variáveis de ambiente no ficheiro de configuração
 *   do projecto (não commitar valores reais para o repositório):
 *
 *     window.SUPABASE_URL  = 'https://xxxx.supabase.co'
 *     window.SUPABASE_ANON_KEY = 'eyJ...'
 *
 *   Em Capacitor, estes valores vêm de um ficheiro .env processado no build.
 *   Ver: capacitor.config.ts → android/app/src/main/assets/public/env.js
 *
 * TABELAS NECESSÁRIAS NO SUPABASE (Sprint 0 — schema v1.0.0):
 *   - profiles       (id, email, phone, name, role, plan, created_at, updated_at)
 *   - pets           (id, owner_id, ...PET_SCHEMA fields, created_at, updated_at)
 *   - appointments   (id, owner_id, pet_id, ...APPOINTMENT_SCHEMA fields, ...)
 *   - clinical       (id, pet_id, owner_id, ...CLINICAL_SCHEMA fields, ...)
 *   - reminders      (id, pet_id, owner_id, data jsonb, created_at)
 *
 * RLS (Row Level Security) — obrigatório em todas as tabelas:
 *   - SELECT: auth.uid() = owner_id
 *   - INSERT: auth.uid() = owner_id
 *   - UPDATE: auth.uid() = owner_id
 *   - DELETE: auth.uid() = owner_id
 *
 * STORAGE BUCKETS:
 *   - pet-photos     (público — URLs partilháveis)
 *   - user-avatars   (público)
 *
 */

'use strict';

var SupabaseClient = (function () {

  // Configuração
  // Os valores reais NUNCA ficam neste ficheiro.
  // São injectados em runtime via env.js (Capacitor build) ou window globals.
  var _url     = null;
  var _anonKey = null;
  var _initialized = false;

  // Sessão activa
  var _session = null;   // { access_token, refresh_token, user: { id, email } }

  // Chave de localStorage para sessão persistida
  var SESSION_KEY = 'guilda_supabase_session';

  // 
  // INICIALIZAÇÃO
  // 

  /**
   * init(url, anonKey)
   * Deve ser chamado uma única vez, em index.html, antes de qualquer operação.
   * Restaura a sessão persistida em localStorage, se existir.
   */
  function init(url, anonKey) {
    if (!url || !anonKey) {
      console.error('[SupabaseClient] init() chamado sem url ou anonKey.');
      return false;
    }
    _url     = url.replace(/\/$/, '');   // remover trailing slash
    _anonKey = anonKey;
    _initialized = true;

    // Restaurar sessão persistida
    try {
      var stored = localStorage.getItem(SESSION_KEY);
      if (stored) {
        _session = JSON.parse(stored);
        console.info('[SupabaseClient] Sessão restaurada.'); // 23/12/2026: sem o email no registo do telemóvel (dado pessoal)
      }
    } catch (e) {
      console.warn('[SupabaseClient] Erro ao restaurar sessão:', e);
      _session = null;
    }

    return true;
  }

  // 
  // UTILITÁRIOS INTERNOS
  // 

  function _assertInit() {
    if (!_initialized) {
      throw new Error('[SupabaseClient] Não inicializado. Chamar SupabaseClient.init() em index.html.');
    }
  }

  function _headers(withAuth) {
    var h = {
      'Content-Type':  'application/json',
      'apikey':        _anonKey,
      'Accept':        'application/json',
    };
    if (withAuth && _session && _session.access_token) {
      h['Authorization'] = 'Bearer ' + _session.access_token;
    }
    return h;
  }

  async function consumeAuthRedirect() {
    var href = '';
    try { href = String(location.href || ''); } catch (e) { href = ''; }
    var hash = '';
    try { hash = String(location.hash || '').replace(/^#/, ''); } catch (e2) {}
    var search = '';
    try { search = String(location.search || '').replace(/^\?/, ''); } catch (e3) {}
    var raw = hash || search;
    if (!raw) return { recovery: false };
    var params = {};
    raw.split('&').forEach(function(part) {
      var i = part.indexOf('=');
      if (i < 0) return;
      var k = decodeURIComponent(part.slice(0, i));
      var v = decodeURIComponent(part.slice(i + 1).replace(/\+/g, ' '));
      params[k] = v;
    });
    if (params.type !== 'recovery' || !params.access_token) return { recovery: false };
    var session = {
      access_token: params.access_token,
      refresh_token: params.refresh_token || '',
      expires_in: params.expires_in,
      token_type: params.token_type || 'bearer',
      user: null
    };
    _persistSession(session);
    var me = await _request('GET', '/auth/v1/user', null, true);
    if (me && me.data) {
      session.user = me.data;
      _persistSession(session);
    }
    try {
      if (location.hash) history.replaceState(null, '', location.pathname + location.search);
    } catch (e4) {}
    return { recovery: true, session: session };
  }

  function _persistSession(session) {
    _session = session;
    try {
      if (session) {
        localStorage.setItem(SESSION_KEY, JSON.stringify(session));
        try {
          if (typeof GuildaStore !== 'undefined' && GuildaStore.setActiveUser) {
            GuildaStore.setActiveUser(session && session.user && session.user.id);
          }
        } catch (eU) {}
      } else {
        localStorage.removeItem(SESSION_KEY);
        try {
          if (typeof GuildaStore !== 'undefined' && GuildaStore.setActiveUser) GuildaStore.setActiveUser('');
        } catch (eU2) {}
      }
    } catch (e) {
      console.warn('[SupabaseClient] Erro ao persistir sessão:', e);
    }
  }

  // Auto-refresh silencioso de JWT expirado
  // _refreshingPromise: partilhado entre chamadas concorrentes que apanhem 401
  // ao mesmo tempo (ex.: vários pedidos em paralelo no boot/sync) — só uma
  // chamada real a refreshSession() é feita, as restantes esperam pelo mesmo
  // resultado em vez de disparar refresh em duplicado.
  var _refreshingPromise = null;

  function _ensureFreshSession() {
    if (!_refreshingPromise) {
      _refreshingPromise = _refreshNow().then(function (r) {
        _refreshingPromise = null;
        return r;
      }, function (e) {
        _refreshingPromise = null;
        return { data: null, error: { message: (e && e.message) || 'Erro ao renovar sessão' } };
      });
    }
    return _refreshingPromise;
  }

  /**
   * _fetchWithAuthRetry(url, opts, canRetry)
   * PONTO ÚNICO do auto-refresh silencioso de JWT expirado — usado por
   * _request()/_db() e por TODAS as chamadas autenticadas que, por
   * construção própria (Storage, Edge Functions, upserts com
   * on_conflict), não passavam por esses dois wrappers. Antes de 30/07,
   * o retry só existia dentro de _request()/_db(); qualquer função que
   * fizesse fetch() por conta própria ficava de fora — foi o que
   * aconteceu com savePublicProfileConfig() ("index / profile"),
   * saveClinical(), e as funções de Storage. Qualquer novo endpoint que
   * precise de autenticação deve chamar ESTA função em vez de fetch()
   * directamente, para nunca mais se repetir este gap.
   *
   * canRetry: false para chamadas sem sessão de utilizador a proteger
   * (ex: o próprio refresh de token, ou chamadas só com apikey anónima)
   * — evita tentar renovar uma sessão que não existe/o próprio refresh.
   * opts.headers, se tiver 'Authorization', é reconstruído com o token
   * fresco após um refresh bem-sucedido (o _session global já vem
   * actualizado por _persistSession() dentro de refreshSession()).
   */
  // Segundos até o token de acesso expirar (lê o "exp" do próprio token; null se não der)
  function _tokenSecondsLeft() {
    try {
      var t = _session && _session.access_token;
      if (!t) return null;
      var p = t.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
      var exp = JSON.parse(atob(p + '==='.slice((p.length + 3) % 4))).exp;
      return exp ? exp - Math.floor(Date.now() / 1000) : null;
    } catch (e) { return null; }
  }
  // Alguns serviços (ex.: Storage) respondem a um token expirado com 400/403 em vez de 401
  async function _isExpiredTokenResponse(res) {
    if (res.status === 401) return true;
    if (res.status !== 400 && res.status !== 403) return false;
    try {
      var t = (await res.clone().text()).toLowerCase();
      return t.indexOf('jwt expired') > -1 || t.indexOf('"exp" claim') > -1 || t.indexOf('token is expired') > -1 || t.indexOf('invalid jwt') > -1;
    } catch (e) { return false; }
  }

  async function _fetchWithAuthRetry(url, opts, canRetry, _isRetry) {
    if (canRetry === undefined) canRetry = true;
    // 12/12/2026: com a app em segundo plano o temporizador de renovação pára e o token
    // expira; renova-se antes do pedido se faltar menos de 1 minuto (ou já tiver expirado).
    if (canRetry && !_isRetry && _session && _session.refresh_token && opts.headers && opts.headers['Authorization']) {
      var left = _tokenSecondsLeft();
      if (left !== null && left < 60) {
        var pre = await _ensureFreshSession();
        if (!pre.error) opts.headers['Authorization'] = 'Bearer ' + _session.access_token;
      }
    }
    var res = await fetch(url, opts);
    if (canRetry && !_isRetry && _session && _session.refresh_token && (await _isExpiredTokenResponse(res))) {
      var refreshResult = await _ensureFreshSession();
      if (!refreshResult.error) {
        if (opts.headers && opts.headers['Authorization']) {
          opts.headers['Authorization'] = 'Bearer ' + _session.access_token;
        }
        return _fetchWithAuthRetry(url, opts, canRetry, true);
      }
    }
    return res;
  }

  /**
   * _request(method, path, body, auth)
   * Wrapper base para todas as chamadas REST ao Supabase.
   * Retorna sempre { data, error }.
   *
   * O auto-refresh de JWT expirado (401) é feito por _fetchWithAuthRetry()
   * acima — silencioso, sem log/toast. Só se a renovação falhar
   * (refresh_token também inválido) é que o erro original segue o
   * caminho normal (log/toast já existentes).
   */
  async function _request(method, path, body, auth) {
    _assertInit();
    var url = _url + path;
    var opts = {
      method:  method,
      headers: _headers(auth !== false),
    };
    if (body && method !== 'GET') {
      opts.body = JSON.stringify(body);
    }

    try {
      var res = await _fetchWithAuthRetry(url, opts, auth !== false);
      var json = null;
      try { json = await res.json(); } catch (e) { json = null; }

      if (!res.ok) {
        var errMsg = (json && (json.error_description || json.message || json.msg)) || 'Erro ' + res.status;
        return { data: null, error: { message: errMsg, status: res.status } };
      }
      return { data: json, error: null };
    } catch (e) {
      return { data: null, error: { message: e.message || 'Erro de rede', status: 0 } };
    }
  }

  /**
   * _db(method, table, query, body)
   * Wrapper para operações na REST API de dados do Supabase (PostgREST).
   * query: string de query params (ex: 'id=eq.abc&select=*')
   */
  async function _db(method, table, query, body) {
    var path = '/rest/v1/' + table + (query ? '?' + query : '');
    // Para DELETE/PATCH que retornam a linha alterada
    var _origHeaders = _headers(true);
    if (method === 'DELETE' || method === 'PATCH') {
      _origHeaders['Prefer'] = 'return=representation';
    }
    if (method === 'POST') {
      _origHeaders['Prefer'] = 'return=representation';
    }

    _assertInit();
    var url = _url + path;
    var opts = {
      method:  method,
      headers: _origHeaders,
    };
    if (body) opts.body = JSON.stringify(body);

    try {
      var res = await _fetchWithAuthRetry(url, opts, true);
      var json = null;
      try { json = await res.json(); } catch (e) { json = null; }
      if (!res.ok) {
        var errMsg = (json && (json.message || json.details || json.hint)) || 'Erro ' + res.status;
        return { data: null, error: { message: errMsg, status: res.status } };
      }
      return { data: json, error: null };
    } catch (e) {
      return { data: null, error: { message: e.message || 'Erro de rede', status: 0 } };
    }
  }

  // 
  // SYNC — utilitários internos (delta sync GuildaStore ↔ Supabase, Jul/2026)
  // 
  // Contrato completo em guilda-store.js (PET_DEFAULTS/APPOINTMENT_DEFAULTS,
  // upsertPet/upsertAppointment). Aqui só o lado "servidor": construir queries
  // delta e garantir que _dirty/_syncedAt nunca chegam a uma coluna Supabase.

  /**
   * _stripSyncMeta(obj)
   * Remove _dirty/_syncedAt de um objecto antes de este ser usado como
   * payload de escrita. savePet() já não precisa disto (usa uma whitelist
   * de colunas — PET_ALLOWED_DB_COLUMNS — que por definição já exclui
   * qualquer campo não mapeado). saveAppointment() PRECISA: faz
   * Object.assign(apptData, ...) directo, sem whitelist, por isso qualquer
   * campo interno do GuildaStore que apptData tenha entra tal e qual no
   * PATCH/POST — sem este strip, _dirty/_syncedAt seriam enviados como
   * colunas inexistentes e o Supabase rejeitava o pedido.
   */
  function _stripSyncMeta(obj) {
    var out = Object.assign({}, obj);
    delete out._dirty;
    delete out._syncedAt;
    return out;
  }

  /**
   * Mapeamento de campos de appointment (app → coluna Supabase), mesmo
   * padrão de PET_FIELD_MAP/PET_ALLOWED_DB_COLUMNS. NECESSÁRIO desde
   * Jul/2026: descobrimos que saveAppointment() mandava o objecto do
   * agenda-owner.html tal e qual (petId, provId, pet, provider — nenhum
   * destes é o nome real da coluna: pet_id, provider_id, pet_name/
   * pet_icon/pet_breed, provider_name) e o PostgREST rejeitava o POST
   * inteiro por coluna desconhecida — appointments nunca chegavam à
   * Supabase, de forma 100% silenciosa (só console.warn). Cobre também
   * providerId (nome usado por _normalizeAppointmentRow ao ler de volta),
   * para aceitar objectos vindos de ambos os caminhos sem quebrar.
   */
  var APPT_FIELD_MAP = {
    petId:         'pet_id',
    petName:       'pet_name',
    petIcon:       'pet_icon',
    petBreed:      'pet_breed',
    provId:        'provider_id',
    providerId:    'provider_id',
    provName:      'provider_name',
    provider:      'provider_name',
    providerName:  'provider_name',
    providerIcon:  'provider_icon',
    providerType:  'provider_type',
    providerPhone: 'provider_phone',
    catId:         'service_id',
    serviceId:     'service_id',
    // 28/11/2026 — requer a migração 20261128140000_appointments_providers_reschedule.sql
    providerPlaceId: 'provider_place_id', // só o id do Google (nunca o nome)
    confirmBy:       'confirm_by',        // 'owner' (hoje) | 'provider' (futuro)
    proposedDate:    'proposed_date',
    proposedTime:    'proposed_time',
    proposedDur:     'proposed_dur',
  };
  var APPT_SAME_NAME_FIELDS = [
    'id', 'date', 'time', 'dur', 'price', 'service', 'category', 'notes',
    'status', 'source', 'reminder_minutes', 'notified', 'booking_ref',
    'review_id', 'platform_account',
  ];

  /**
   * _mapApptToDb(apptData)
   * Constrói o payload só com colunas reais da tabela `appointments` —
   * qualquer campo não mapeado (ex: o label combinado "pet"/"provider",
   * já cobertos pelas versões separadas acima) é descartado em vez de
   * seguir tal e qual e rebentar o POST/PATCH inteiro.
   */
  function _mapApptToDb(apptData) {
    var out = {};
    APPT_SAME_NAME_FIELDS.forEach(function(k) {
      if (apptData.hasOwnProperty(k)) out[k] = apptData[k];
    });
    Object.keys(APPT_FIELD_MAP).forEach(function(localKey) {
      if (apptData.hasOwnProperty(localKey)) out[APPT_FIELD_MAP[localKey]] = apptData[localKey];
    });
    return out;
  }

  /**
   * _deltaQuery(baseQuery, lastPulledAt)
   * Acrescenta o filtro de delta (updated_at > lastPulledAt) a uma query
   * PostgREST já construída, só quando existe um ponto de partida local.
   * Sem lastPulledAt (primeiro sync neste dispositivo, ou após clearAll()),
   * a query fica tal como veio — pull completo, como sempre foi.
   */
  function _deltaQuery(baseQuery, lastPulledAt) {
    if (!lastPulledAt) return baseQuery;
    return baseQuery + '&updated_at=gt.' + encodeURIComponent(lastPulledAt);
  }

  // 
  // AUTH
  // 

  /**
   * signUp({ email, password, name, username, phone, role })
   * Cria conta com email/password.
   * Após signup, o Supabase envia email de confirmação.
   * O perfil é criado em `profiles` via trigger no Supabase (ver SQL abaixo).
   *
   * SQL trigger recomendado (executar no Supabase SQL Editor):
   *
   *   create or replace function public.handle_new_user()
   *   returns trigger as $$
   *   begin
   *     insert into public.profiles (id, email, name, username, phone, role, plan)
   *     values (
   *       new.id,
   *       new.email,
   *       new.raw_user_meta_data->>'name',
   *       new.raw_user_meta_data->>'username',
   *       new.raw_user_meta_data->>'phone',
   *       coalesce(new.raw_user_meta_data->>'role', 'owner'),
   *       'free'
   *     );
   *     return new;
   *   end;
   *   $$ language plpgsql security definer;
   *
   *   create trigger on_auth_user_created
   *   after insert on auth.users
   *   for each row execute procedure public.handle_new_user();
   *
   * NOTA: antes desta correcção, este metadata só levava 'name'/'role' —
   * 'username' e 'phone' introduzidos no registo eram descartados aqui,
   * nunca chegavam sequer ao Supabase Auth. Ver AUTH_SUCCESS em index.html
   * para o reforço adicional (PATCH explícito) que cobre o caso em que a
   * confirmação por OTP atrasa a criação de sessão.
   */
  async function signUp(opts) {
    var result = await _request('POST', '/auth/v1/signup', {
      email:    opts.email,
      password: opts.password,
      data: {
        name:     opts.name     || '',
        username: opts.username || '',
        phone:    opts.phone    || '',
        role:     opts.role     || 'owner',
      }
    }, false);

    if (result.error) return result;

    // Supabase pode retornar sessão imediatamente (se email confirm desactivado)
    // ou user sem sessão (se email confirm activo)
    var session = result.data.session || null;
    if (session) _persistSession(session);

    return { data: result.data, error: null };
  }

  /**
   * signIn({ email, password }) ou signIn({ phone, password })
   * Login com email/password ou telefone/password.
   * Antes desta correcção, o pedido enviava sempre o campo 'email' — se o
   * utilizador introduzisse um telemóvel, o Supabase Auth procurava um user
   * com esse valor no campo email (nunca existe) e devolvia sempre
   * invalid_grant, mesmo quando a conta com esse telefone existia.
   * Agora envia 'phone' quando não há email, para o GoTrue fazer a
   * pesquisa correcta.
   * Em caso de sucesso, persiste sessão e devolve { user, session }.
   */
  async function signIn(opts) {
    var body = { password: opts.password };
    if (opts.phone && !opts.email) {
      body.phone = opts.phone;
    } else {
      body.email = opts.email;
    }
    var result = await _request('POST', '/auth/v1/token?grant_type=password', body, false);

    if (result.error) return result;

    _persistSession(result.data);
    // Depois de login bem-sucedido, tenta limpar identidades de email antigas
    cleanupOldEmailIdentities().catch(function(){});
    return { data: result.data, error: null };
  }

  // ── LOGIN SOCIAL (29/11/2026) ───────────────────────────────────────────
  // Google: login NATIVO do Android (Credential Manager) — o Google bloqueia
  // login dentro de WebViews. A app recebe o id_token e entrega-o aqui.
  // Microsoft/Apple: Supabase /authorize numa aba do browser do sistema com
  // PKCE; o regresso (pt.guildapet.app://login-callback?code=…) chega ao
  // shell, que chama oauthExchange(code).
  async function signInWithIdToken(opts) {
    opts = opts || {};
    if (!opts.provider || !opts.token) return { data: null, error: { message: 'Dados de login em falta.' } };
    var body = { provider: opts.provider, id_token: opts.token };
    if (opts.nonce) body.nonce = opts.nonce;
    var result = await _request('POST', '/auth/v1/token?grant_type=id_token', body, false);
    if (result.error) return result;
    _persistSession(result.data);
    return { data: result.data, error: null };
  }

  // Etapas do login social, para perceber onde falha (sem dados pessoais).
  function authDiag(attempt, provider, stage, detail) {
    try {
      var app = '';
      try { var v = window.GuildaVersion && window.GuildaVersion.installed(); if (v && v.native) app = v.name + ' (' + v.code + ')'; } catch (e) {}
      var m = (navigator.userAgent || '').match(/Android [\d.]+/);
      return _request('POST', '/rest/v1/rpc/auth_diag_log', {
        p_attempt: attempt, p_provider: provider, p_stage: stage,
        p_detail: detail ? String(detail) : null, p_app: app || 'web', p_os: m ? m[0] : 'outro'
      }, false).catch(function () {});
    } catch (e) { return Promise.resolve(); }
  }

  var PKCE_KEY = 'guilda_oauth_pkce_verifier';
  function _b64url(bytes) {
    var bin = '';
    for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  async function oauthStartUrl(provider, redirectTo, scopes) {
    if (['azure', 'apple', 'google'].indexOf(provider) < 0) throw new Error('Fornecedor inválido.');
    var rnd = new Uint8Array(48);
    crypto.getRandomValues(rnd);
    var verifier = _b64url(rnd);
    try { localStorage.setItem(PKCE_KEY, verifier); } catch (e) {}
    var digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
    var challenge = _b64url(new Uint8Array(digest));
    return _url + '/auth/v1/authorize?provider=' + encodeURIComponent(provider)
      + '&redirect_to=' + encodeURIComponent(redirectTo)
      + '&code_challenge=' + challenge + '&code_challenge_method=s256'
      + (scopes ? '&scopes=' + encodeURIComponent(scopes) : '');
  }
  // Regresso do login social com a sessão no fragmento (#access_token=…)
  async function adoptSession(p) {
    if (!p || !p.access_token) return { data: null, error: { message: 'Sessão em falta.' } };
    var sess = { access_token: p.access_token, refresh_token: p.refresh_token || '', expires_in: Number(p.expires_in) || 3600, token_type: p.token_type || 'bearer', user: null };
    _persistSession(sess);
    var me = await _request('GET', '/auth/v1/user', null, true);
    if (me.error || !me.data) { _persistSession(null); return { data: null, error: me.error || { message: 'Não foi possível concluir o login.' } }; }
    sess.user = me.data;
    _persistSession(sess);
    return { data: sess, error: null };
  }
  async function oauthExchange(code) {
    var verifier = null;
    try { verifier = localStorage.getItem(PKCE_KEY); } catch (e) {}
    if (!code || !verifier) return { data: null, error: { message: 'O pedido de login expirou. Tenta outra vez.' } };
    var result = await _request('POST', '/auth/v1/token?grant_type=pkce', { auth_code: code, code_verifier: verifier }, false);
    try { localStorage.removeItem(PKCE_KEY); } catch (e) {}
    if (result.error) return result;
    _persistSession(result.data);
    return { data: result.data, error: null };
  }

  async function cleanupOldEmailIdentities() {
    if (!isAuthenticated()) return;
    try {
      var userRes = await _request('GET', '/auth/v1/user', null, true);
      var identities = (userRes.data && userRes.data.identities) || [];
      var currentEmail = (userRes.data && userRes.data.email || '').toLowerCase();
      var oldOnes = identities.filter(function(id) {
        return id.provider === 'email' && id.identity_data && id.identity_data.email && /* 29/11/2026: nunca identidades Google/Microsoft/Apple */
               id.identity_data.email.toLowerCase() !== currentEmail;
      });
      for (var i = 0; i < oldOnes.length; i++) {
        await _request('DELETE', '/auth/v1/user/identities/' + oldOnes[i].identity_id, null, true);
      }
    } catch (e) {}
  }

  /**
   * signInWithOTP({ email })
   * Envia magic link / OTP por email.
   * Usado no fluxo de login sem password.
   */
  async function signInWithOTP(opts) {
    var body = { email: opts.email };
    if (opts.redirectTo) body.options = { emailRedirectTo: opts.redirectTo };
    return _request('POST', '/auth/v1/otp', body, false);
  }

  /**
   * verifyOTP({ email, token, type })
   * Verifica o código OTP recebido por email.
   * type: 'email' | 'sms' | 'magiclink'
   */
  async function verifyOTP(opts) {
    var body = {
      token: opts.token,
      type:  opts.type || 'email',
    };
    if (opts.phone) body.phone = opts.phone;
    else body.email = opts.email;
    var result = await _request('POST', '/auth/v1/verify', body, false);

    if (result.error) return result;

    _persistSession(result.data);
    return { data: result.data, error: null };
  }

  /**
   * resend({ email, type })
   * Reenvia o email/SMS de confirmação de um pedido já iniciado (signup,
   * email_change, phone_change). Endpoint dedicado do GoTrue — NÃO reusar
   * signUp()/signInWithOTP() para isto: signUp() com o mesmo email só
   * reenvia por acidente (comportamento variável consoante confirmação),
   * e signInWithOTP() é para login sem password, outro fluxo.
   * type: 'signup' | 'email_change' | 'sms' | 'phone_change'
   * Sujeito ao rate-limit do Supabase (1 pedido a cada 60s por defeito).
   */
  async function resend(opts) {
    var body = { type: opts.type || 'signup' };
    if (opts.phone) body.phone = opts.phone;
    else body.email = opts.email;
    return _request('POST', '/auth/v1/resend', body, false);
  }

  /**
   * resetPassword({ email })
   * Envia email de recuperação de password.
   */
  async function resetPassword(opts) {
    return _request('POST', '/auth/v1/recover', {
      email: opts.email,
    }, false);
  }

  /**
   * signOut()
   * Invalida o token no servidor e limpa sessão local.
   */
  async function signOut() {
    if (_session && _session.access_token) {
      await _request('POST', '/auth/v1/logout', {}, true);
    }
    _persistSession(null);
    return { data: null, error: null };
  }

  /**
   * refreshSession()
   * Renova o access_token usando o refresh_token.
   * Chamar quando uma request retornar 401.
   */
  function refreshSession() { return _ensureFreshSession(); }

  // 23/12/2026: a ficha do pet, as Configurações e o super-admin têm cada um o seu SupabaseClient (cópia da
  // sessão em memória). Se outro ecrã já renovou a sessão, a chave antiga deixou de valer: adopta-se a que está
  // guardada em vez de pedir com a antiga (o servidor recusava e este ecrã apagava a sessão de toda a app).
  function _adoptStoredIfNewer() {
    try {
      var st = JSON.parse(localStorage.getItem(SESSION_KEY) || 'null');
      if (st && st.refresh_token && (!_session || st.refresh_token !== _session.refresh_token)) { _session = st; return true; }
    } catch (eSt) {}
    return false;
  }
  function _accessStillValid(s) {
    var exp = s && (s.expires_at || 0);
    return !!(s && s.access_token && exp && exp - Math.floor(Date.now() / 1000) > 60);
  }

  async function _refreshNow() {
    if (_adoptStoredIfNewer() && _accessStillValid(_session)) return { data: _session, error: null };
    if (!_session || !_session.refresh_token) {
      return { data: null, error: { message: 'Sem refresh_token disponível.' } };
    }
    var _usedRefresh = _session.refresh_token;
    var result = await _request('POST', '/auth/v1/token?grant_type=refresh_token', {
      refresh_token: _usedRefresh,
    }, false);

    if (result.error) {
      // 27/11/2026: só uma RECUSA real do servidor invalida a sessão. Antes
      // qualquer falha (incl. sem rede, "Failed to fetch") apagava a sessão
      // guardada — o utilizador ficava deslogado mesmo depois de a rede
      // voltar. Erro passageiro (rede/5xx) → mantém a sessão, o chamador
      // decide (index.html arranca em modo offline).
      if (isTransientError(result.error)) {
        result.error.transient = true;
        return result;
      }
      // 30/11/2026: a conta ainda existe? Se foi apagada (na base ou pela
      // limpeza dos 30 dias), a app tem de apagar também tudo o que dela
      // ficou no telemóvel. Pergunta-se com o token antigo (se ainda válido).
      var _old = _session;
      try {
        var _m = String(result.error.message || result.error.msg || '').toLowerCase();
        if (_old && _old.access_token && _m.indexOf('not found') > -1) {
          var _pr = await fetch(_url + '/auth/v1/user', { headers: { apikey: _anonKey, Authorization: 'Bearer ' + _old.access_token } });
          if (!_pr.ok) {
            var _pj = null; try { _pj = await _pr.json(); } catch (eJ) {}
            var _t = JSON.stringify(_pj || {}).toLowerCase();
            if (_t.indexOf('user_not_found') > -1 || _t.indexOf('does not exist') > -1) {
              result.error.accountGone = true;
              result.error.uid = _old.user && _old.user.id;
            }
          }
        }
      } catch (eGone) {}
      // Outro ecrã renovou entretanto? Então a recusa era da chave antiga: fica a sessão nova, ninguém sai.
      if (_adoptStoredIfNewer() && _session && _session.refresh_token !== _usedRefresh) {
        return { data: _session, error: null };
      }
      _persistSession(null);   // sessão recusada pelo servidor — forçar novo login
      return result;
    }

    _persistSession(result.data);
    return { data: result.data, error: null };
  }

  /**
   * isTransientError(err)
   * true para falhas que NÃO dizem nada sobre a validade da conta/sessão:
   * sem rede (status 0 / "Failed to fetch"), timeout, rate limit ou erro do
   * servidor (5xx). Nesses casos nunca se faz logout nem se apagam dados.
   */
  function isTransientError(err) {
    if (!err) return false;
    var st = err.status;
    if (st === 0 || st === 408 || st === 429 || (typeof st === 'number' && st >= 500)) return true;
    if (/failed to fetch|networkerror|network request failed|load failed|erro de rede|timeout|offline/i.test(String(err.message || ''))) return true;
    try { if (typeof navigator !== 'undefined' && navigator.onLine === false) return true; } catch (e) {}
    return false;
  }

  /**
   * getUser()
   * Devolve o utilizador da sessão activa, ou null.
   */
  function getUser() {
    return (_session && _session.user) ? _session.user : null;
  }

  /**
   * getSession()
   * Devolve a sessão completa, ou null.
   */
  function getSession() {
    return _session;
  }

  /**
   * isAuthenticated()
   * Devolve true se existe sessão com access_token.
   * Não valida expiração — usar refreshSession() para garantir validade.
   */
  function isAuthenticated() {
    return !!(_session && _session.access_token);
  }

  // 
  // ADMIN
  // 

  /**
   * checkIsAdmin()
   * Verifica se o utilizador autenticado tem a flag de admin, via RPC
   * `is_current_user_admin` (SECURITY DEFINER no Supabase) — nunca lê a
   * tabela admin_users directamente, só recebe true/false do servidor.
   * Retorna { data: boolean, error }.
   */
  async function checkIsAdmin() {
    if (!isAuthenticated()) {
      return { data: false, error: null };
    }
    var result = await _request('POST', '/rest/v1/rpc/is_current_user_admin', {}, true);
    if (result.error) {
      return { data: false, error: result.error };
    }
    return { data: result.data === true, error: null };
  }

  /* Painel admin. A confirmação de admin é no servidor. */
  async function adminOverviewStats() {
    if (!isAuthenticated()) return { data: null, error: null };
    var result = await _request('POST', '/rest/v1/rpc/admin_overview_stats', {}, true);
    if (result.error) return { data: null, error: result.error };
    var row = Array.isArray(result.data) ? result.data[0] : result.data;
    return { data: row || null, error: null };
  }
  async function adminUserGrowth(days) {
    if (!isAuthenticated()) return { data: [], error: null };
    var result = await _request('POST', '/rest/v1/rpc/admin_user_growth', { p_days: days || 30 }, true);
    if (result.error) return { data: [], error: result.error };
    return { data: result.data || [], error: null };
  }
  async function adminPlanDistribution() {
    if (!isAuthenticated()) return { data: [], error: null };
    var result = await _request('POST', '/rest/v1/rpc/admin_plan_distribution', {}, true);
    if (result.error) return { data: [], error: result.error };
    return { data: result.data || [], error: null };
  }
  // Prestadores registados na Guilda (pesquisa do dono). O servidor decide quem aparece
  // (perfis visíveis, bloqueios, prestadores de teste) e nunca devolve contactos nem equipa.
  async function guildaProviders(opts) {
    opts = opts || {};
    if (!isAuthenticated()) return { data: [], error: null };
    var result = await _request('POST', '/rest/v1/rpc/provider_search', {
      p_lat: isFinite(+opts.lat) && opts.lat != null ? +opts.lat : null,
      p_lon: isFinite(+opts.lng) && opts.lng != null ? +opts.lng : null,
      p_category: opts.category && opts.category !== 'all' ? opts.category : null,
      p_species: opts.species === 'dog' || opts.species === 'cat' ? opts.species : null,
      p_limit: Math.min(100, Math.max(1, +opts.limit || 30))
    }, true);
    if (result.error) return { data: [], error: result.error };
    return { data: Array.isArray(result.data) ? result.data : [], error: null };
  }
  async function adminUsersList(limit, offset, search) {
    if (!isAuthenticated()) return { data: [], error: null };
    var result = await _request('POST', '/rest/v1/rpc/admin_users_list', {
      p_limit: limit || 50, p_offset: offset || 0, p_search: search || null
    }, true);
    if (result.error) return { data: [], error: result.error };
    return { data: result.data || [], error: null };
  }
  async function adminPetsStats() {
    if (!isAuthenticated()) return { data: null, error: null };
    var result = await _request('POST', '/rest/v1/rpc/admin_pets_stats', {}, true);
    if (result.error) return { data: null, error: result.error };
    var row = Array.isArray(result.data) ? result.data[0] : result.data;
    return { data: row || null, error: null };
  }
  async function adminPetsSpeciesDistribution() {
    if (!isAuthenticated()) return { data: [], error: null };
    var result = await _request('POST', '/rest/v1/rpc/admin_pets_species_distribution', {}, true);
    if (result.error) return { data: [], error: result.error };
    return { data: result.data || [], error: null };
  }
  async function adminAppointmentsWeekdayVolume() {
    if (!isAuthenticated()) return { data: [], error: null };
    var result = await _request('POST', '/rest/v1/rpc/admin_appointments_weekday_volume', {}, true);
    if (result.error) return { data: [], error: result.error };
    return { data: result.data || [], error: null };
  }
  async function adminRecentActivity(limit) {
    if (!isAuthenticated()) return { data: [], error: null };
    var result = await _request('POST', '/rest/v1/rpc/admin_recent_activity', { p_limit: limit || 20 }, true);
    if (result.error) return { data: [], error: result.error };
    return { data: result.data || [], error: null };
  }
  async function adminProviderAppointmentCounts() {
    if (!isAuthenticated()) return { data: [], error: null };
    var result = await _request('POST', '/rest/v1/rpc/admin_provider_appointment_counts', {}, true);
    if (result.error) return { data: [], error: result.error };
    return { data: result.data || [], error: null };
  }
  /**
   * adminGetUserDetail(userId) — detalhe de uma conta para o modal "Ver"
   * em super-admin.html: perfil + contagem de pets por status (active/
   * archived/deceased). RPC ainda por criar na Supabase — ver nota enviada
   * ao Flavio (Jul/2026), tem de seguir o mesmo padrão de verificação de
   * admin já usado nas restantes admin_* RPCs.
   */
  async function adminGetUserDetail(userId) {
    if (!isAuthenticated()) return { data: null, error: null };
    var result = await _request('POST', '/rest/v1/rpc/admin_get_user_detail', { p_user_id: userId }, true);
    if (result.error) return { data: null, error: result.error };
    var row = Array.isArray(result.data) ? result.data[0] : result.data;
    return { data: row || null, error: null };
  }
  /**
   * adminSetOnboardingCompleted(userId, completed) — desbloqueio manual de
   * contas presas no onboarding por falha de sincronização (ver modal "Ver"
   * em super-admin.html). RPC ainda por criar na Supabase — mesma nota
   * acima.
   */
  async function adminSetOnboardingCompleted(userId, completed) {
    if (!isAuthenticated()) return { data: null, error: null };
    var result = await _request('POST', '/rest/v1/rpc/admin_set_onboarding_completed', { p_user_id: userId, p_completed: !!completed }, true);
    if (result.error) return { data: null, error: result.error };
    var row = Array.isArray(result.data) ? result.data[0] : result.data;
    return { data: row || null, error: null };
  }

  /**
   * checkHandleAvailability(handle) — verificação SEM efeitos secundários
   * (não grava nada), para usar em tempo real enquanto o dono escreve.
   * claimHandle() é que faz a atribuição a sério, só no submit.
   */
  async function checkHandleAvailability(handle) {
    if (!isAuthenticated()) return { data: null, error: null };
    var result = await _request('POST', '/rest/v1/rpc/check_handle_availability', { p_handle: handle }, true);
    if (result.error) return { data: null, error: result.error };
    var row = Array.isArray(result.data) ? result.data[0] : result.data;
    return { data: row || null, error: null };
  }

  /**
   * claimHandle(handle) — 1ª atribuição de @handle (onboarding). Aprovação
   * automática ou rejeição com sugestões, nunca fica pendente.
   * @returns {Promise<{data:{ok,reason,suggestions}, error}>}
   */
  async function claimHandle(handle) {
    if (!isAuthenticated()) return { data: null, error: null };
    var result = await _request('POST', '/rest/v1/rpc/claim_handle', { p_handle: handle }, true);
    if (result.error) return { data: null, error: result.error };
    var row = Array.isArray(result.data) ? result.data[0] : result.data;
    return { data: row || null, error: null };
  }
  /**
   * changeHandle(handle) — troca de @handle já existente, com limite de
   * 30 dias entre trocas e máx. 3 por ano.
   * @returns {Promise<{data:{ok,reason,suggestions,changes_used,changes_limit,next_change_available_at}, error}>}
   */
  async function changeHandle(handle) {
    if (!isAuthenticated()) return { data: null, error: null };
    var result = await _request('POST', '/rest/v1/rpc/change_handle', { p_handle: handle }, true);
    if (result.error) return { data: null, error: result.error };
    var row = Array.isArray(result.data) ? result.data[0] : result.data;
    return { data: row || null, error: null };
  }
  /**
   * getHandleChangeStatus() — estado actual (handle, contador x/3, próxima
   * data disponível), sem tentar nenhuma mudança. Usar para mostrar a
   * mensagem/contador na UI antes de o dono sequer tentar mudar.
   */
  async function getHandleChangeStatus() {
    if (!isAuthenticated()) return { data: null, error: null };
    var result = await _request('POST', '/rest/v1/rpc/get_handle_change_status', {}, true);
    if (result.error) return { data: null, error: result.error };
    var row = Array.isArray(result.data) ? result.data[0] : result.data;
    return { data: row || null, error: null };
  }

  /* Handles reservados */
  async function adminListReservedHandles() {
    if (!isAuthenticated()) return { data: [], error: null };
    var result = await _request('POST', '/rest/v1/rpc/admin_list_reserved_handles', {}, true);
    if (result.error) return { data: [], error: result.error };
    return { data: result.data || [], error: null };
  }
  async function adminAssignReservedHandle(handle, ownerEmail) {
    if (!isAuthenticated()) return { data: null, error: null };
    var result = await _request('POST', '/rest/v1/rpc/admin_assign_reserved_handle', { p_handle: handle, p_owner_email: ownerEmail }, true);
    if (result.error) return { data: null, error: result.error };
    var row = Array.isArray(result.data) ? result.data[0] : result.data;
    return { data: row || null, error: null };
  }
  async function adminUnassignReservedHandle(handle) {
    if (!isAuthenticated()) return { data: null, error: null };
    var result = await _request('POST', '/rest/v1/rpc/admin_unassign_reserved_handle', { p_handle: handle }, true);
    if (result.error) return { data: null, error: result.error };
    var row = Array.isArray(result.data) ? result.data[0] : result.data;
    return { data: row || null, error: null };
  }
  async function adminAddReservedHandle(handle) {
    if (!isAuthenticated()) return { data: null, error: null };
    var result = await _request('POST', '/rest/v1/rpc/admin_add_reserved_handle', { p_handle: handle }, true);
    if (result.error) return { data: null, error: result.error };
    var row = Array.isArray(result.data) ? result.data[0] : result.data;
    return { data: row || null, error: null };
  }
  async function adminRemoveReservedHandle(handle) {
    if (!isAuthenticated()) return { data: null, error: null };
    var result = await _request('POST', '/rest/v1/rpc/admin_remove_reserved_handle', { p_handle: handle }, true);
    if (result.error) return { data: null, error: result.error };
    var row = Array.isArray(result.data) ? result.data[0] : result.data;
    return { data: row || null, error: null };
  }

  /**
   * verifyAdminPin(pin)
   * Confirma, no servidor, que o utilizador autenticado é admin E que o PIN
   * introduzido bate certo com o hash guardado (bcrypt via pgcrypto).
   * Uma única RPC resolve as duas verificações — nunca compara PIN no cliente.
   * Retorna { data: boolean, error }.
   */
  async function verifyAdminPin(pin) {
    if (!isAuthenticated()) {
      return { data: false, error: null };
    }
    var result = await _request('POST', '/rest/v1/rpc/verify_admin_pin', { pin: pin }, true);
    if (result.error) {
      return { data: false, error: result.error };
    }
    return { data: result.data === true, error: null };
  }

  /**
   * getPetInterestStats(interestIds)
   * RPC pública e agregada `get_pet_interest_stats` (SECURITY DEFINER,
   * migration Jul/2026) — para cada interesse pedido, devolve quantos pets
   * NA PLATAFORMA TODA (não só do dono em vista) têm esse interesse
   * marcado, e o total de pets com a secção "Gosta de" preenchida
   * (denominador da percentagem mostrada no public-profile.html). NUNCA
   * devolve pets individuais, só contagens agregadas — não é uma fuga de
   * dados de outros donos.
   * @param {string[]} interestIds — ids tal como guardados em pet.interests
   * @returns {Promise<{data: Array<{interest_id, pets_with_interest,
   *   total_pets_with_interests}>, error}>}
   */
  async function getPetInterestStats(interestIds) {
    if (!interestIds || !interestIds.length) return { data: [], error: null };
    var result = await _request('POST', '/rest/v1/rpc/get_pet_interest_stats', { p_interest_ids: interestIds }, true);
    if (result.error) {
      return { data: [], error: result.error };
    }
    return { data: result.data || [], error: null };
  }

  /**
   * getPetAvoidStats(traitIds)
   * Mesmo padrão de getPetInterestStats, mas para a coluna `avoid`
   * (traços "não gosta de / evitar") — RPC `get_pet_avoid_stats`
   * (SECURITY DEFINER, migration Jul/2026). Nunca devolve pets
   * individuais, só contagens agregadas.
   * @param {string[]} traitIds
   * @returns {Promise<{data: Array<{interest_id, pets_with_interest,
   *   total_pets_with_interests}>, error}>}
   */
  async function getPetAvoidStats(traitIds) {
    if (!traitIds || !traitIds.length) return { data: [], error: null };
    var result = await _request('POST', '/rest/v1/rpc/get_pet_avoid_stats', { p_trait_ids: traitIds }, true);
    if (result.error) {
      return { data: [], error: result.error };
    }
    return { data: result.data || [], error: null };
  }

  // 
  // PROFILES — MAPEAMENTO DE CAMPOS (FONTE ÚNICA DE VERDADE)
  // 
  // Mesmo padrão do PET_FIELD_MAP (ver secção "PETS" abaixo): só existe UMA
  // lista de tradução camelCase (memória/onboarding/settings) ↔ snake_case
  // (coluna Supabase). signUp(), saveProfileRemote() e fetchProfile() são
  // todas DERIVADAS desta lista — um campo novo só precisa de ser adicionado
  // AQUI. Antes desta correcção, PROFILE_UPDATE (index.html) só escrevia no
  // GuildaStore local (nunca na Supabase) e AUTH_SUCCESS não persistia
  // phone/username/city em lado nenhum — por isso só 'name' sobrevivia
  // (é o único campo que o trigger handle_new_user() grava a partir dos
  // metadados do signup). Ver comentário do signUp() para o SQL actualizado.
  // 

  var PROFILE_FIELD_MAP = {
    fullName:         'full_name',
    lastName:         'last_name',
    createdAt:        'created_at',
    updatedAt:        'updated_at',
    taxId:            'tax_id',
    passportNumber:   'passport_number',
    phoneCountryCode: 'phone_country_code',
    // 28/11/2026 — foto do dono (escrita só por uploadOwnerAvatar/
    // removeOwnerAvatar; o servidor valida o URL e decide o estado).
    avatarUrl:        'avatar_url',
    avatarStatus:     'avatar_status',
    noPetReason:      'no_pet_reason', // 03/12/2026: 'share_ended' = único caso em que a conta pode ficar sem pet
  };

  // Campos cujo nome é IGUAL dos dois lados — passam sem tradução.
  // CORRIGIDO 01/08/2026: 'verified' foi removido — a coluna não existe em
  // `profiles` ("Could not find the 'verified' column of 'profiles' in the
  // schema cache"). Bug latente desde sempre, só disparou agora porque
  // PROFILE_UPDATE nunca tinha sido chamado antes de saveDetentorDocs()
  // (settings-owner.html) existir.
  var PROFILE_SAME_NAME_FIELDS = [
    'id', 'email', 'name', 'username', 'phone', 'city', 'role', 'plan', 'address',
    'email_verified', 'phone_verified', // sincronizados por trigger a partir de auth.users — ver SQL
    'onboarding_completed', // grava tal e qual — nome já snake_case/boolean simples, sem equivalente camelCase distinto
  ];

  var PROFILE_REVERSE_FIELD_MAP = (function () {
    var rev = {};
    Object.keys(PROFILE_FIELD_MAP).forEach(function (camelKey) {
      rev[PROFILE_FIELD_MAP[camelKey]] = camelKey;
    });
    return rev;
  })();

  /**
   * _profileToDbPayload(data)
   * ÚNICA função que traduz um perfil em memória (camelCase) para o payload
   * da tabela "profiles" no Supabase (snake_case). Só inclui no payload os
   * campos que o objecto `data` efectivamente tem (hasOwnProperty) — um
   * PROFILE_UPDATE parcial (ex: só telefone) nunca força a null os restantes.
   */
  function _profileToDbPayload(data) {
    data = data || {};
    var payload = {};
    Object.keys(PROFILE_FIELD_MAP).forEach(function (camelKey) {
      if (data.hasOwnProperty(camelKey)) {
        var v = data[camelKey];
        payload[PROFILE_FIELD_MAP[camelKey]] = (v === undefined) ? null : v;
      }
    });
    PROFILE_SAME_NAME_FIELDS.forEach(function (key) {
      if (payload.hasOwnProperty(key)) return;
      if (data.hasOwnProperty(key)) {
        var v = data[key];
        payload[key] = (v === undefined) ? null : v;
      }
    });
    return payload;
  }

  /**
   * _normalizeProfileRow(row)
   * Inverso de _profileToDbPayload() — traduz uma linha "profiles" da
   * Supabase (snake_case) para o formato usado em memória (camelCase),
   * mantendo os campos de nome igual como estão.
   */
  function _normalizeProfileRow(row) {
    if (!row) return row;
    var out = Object.assign({}, row);
    Object.keys(PROFILE_REVERSE_FIELD_MAP).forEach(function (snakeKey) {
      if (out.hasOwnProperty(snakeKey)) {
        out[PROFILE_REVERSE_FIELD_MAP[snakeKey]] = out[snakeKey];
        delete out[snakeKey];
      }
    });
    return out;
  }

  /**
   * getProfile()
   * Lê o perfil do utilizador autenticado.
   */


  async function fetchOwnerPublicCard(ownerId) {
    if (!ownerId) return { data: null, error: { message: 'Sem dono.' } };
    var result = await _db('POST', 'rpc/owner_public_card', null, { oid: ownerId });
    if (result.error) return result;
    var row = Array.isArray(result.data) ? result.data[0] : result.data;
    return { data: row ? _normalizeProfileRow(row) : null, error: null };
  }

  async function fetchProfileById(ownerId) {
    if (!ownerId) return { data: null, error: { message: 'Sem dono.' } };
    var result = await _db('GET', 'profiles', 'id=eq.' + ownerId + '&select=id,name,full_name,last_name,city,plan,created_at');
    if (result.error) return result;
    var profile = Array.isArray(result.data) ? result.data[0] : result.data;
    return { data: profile ? _normalizeProfileRow(profile) : null, error: null };
  }
  async function fetchPetsByOwner(ownerId) {
    if (!ownerId) return { data: [], error: { message: 'Sem dono.' } };
    var result = await _db('POST', 'rpc/owner_published_pets', null, { oid: ownerId });
    if (result.error) {
      var me = getUser();
      if (me && String(me.id) === String(ownerId)) {
        result = await _db('GET', 'pets', 'owner_id=eq.' + ownerId + '&status=eq.active&select=*');
      }
    }
    if (result.error) return result;
    var rows = Array.isArray(result.data) ? result.data : [];
    return { data: rows.map(_normalizePetRow), error: null };
  }
  async function fetchPetRow(petId) {
    if (!petId) return { data: null, error: { message: 'Sem pet.' } };
    // 14/12/2026: pets de outras pessoas só pela função pública (campos privados apagados conforme
    // o que o dono escolheu mostrar). A tabela só deixa ler os próprios e os partilhados.
    var result = await _db('POST', 'rpc/public_pet', null, { pid: petId });
    if (result.error) result = await _db('GET', 'pets', 'id=eq.' + petId + '&select=*');
    if (result.error) return result;
    var row = Array.isArray(result.data) ? result.data[0] : result.data;
    return { data: row ? _normalizePetRow(row) : null, error: null };
  }

  async function fetchProfile() {
    var user = getUser();
    if (!user) return { data: null, error: { message: 'Não autenticado.' } };

    var result = await _db('GET', 'profiles', 'id=eq.' + user.id + '&select=*');
    if (result.error) return result;

    var profile = Array.isArray(result.data) ? result.data[0] : result.data;
    return { data: profile ? _normalizeProfileRow(profile) : null, error: null };
  }

  /**
   * saveProfile(data)
   * Actualiza o perfil do utilizador autenticado.
   * Aceita tanto camelCase (fullName, createdAt, ...) como as colunas
   * snake_case directamente — _profileToDbPayload() (PROFILE_FIELD_MAP)
   * trata sempre da tradução, nunca o chamador.
   */
  async function saveProfileRemote(data) {
    var user = getUser();
    if (!user) return { data: null, error: { message: 'Não autenticado.' } };

    var mapped = _profileToDbPayload(data);
    var payload = Object.assign({}, mapped, {
      id:         user.id,
      updated_at: new Date().toISOString(),
    });
    delete payload.created_at;   // não sobrescrever data de criação

    var result = await _db('PATCH', 'profiles', 'id=eq.' + user.id, payload);
    if (result.error) return result;
    var saved = Array.isArray(result.data) ? result.data[0] : result.data;
    return { data: saved ? _normalizeProfileRow(saved) : null, error: null };
  }

  // 
  // PETS — MAPEAMENTO DE CAMPOS (FONTE ÚNICA DE VERDADE)
  // 
  // HISTÓRICO DO BUG (ler antes de tocar nisto):
  // Existiam 3 listas mantidas à mão em 3 sítios diferentes para traduzir
  // entre os nomes de campo em memória (camelCase, usados por pet-detail.html
  // e GuildaStore) e os nomes reais das colunas Supabase (snake_case):
  //   1) o objecto literal de _petToSupabasePayload() em pet-detail.html
  //   2) a whitelist "allowed" dentro de savePet() (abaixo)
  //   3) o renameMap de _normalizePetRow() (abaixo)
  // Estas 3 listas já divergiram DUAS vezes sem ninguém notar:
  //   - bio/fun_fact/interests/show_*_public ficaram de fora da whitelist
  //     original;
  //   - vet_name/vet_address/vet_phone/vet_email/chip_implant_date/
  //     chip_location/chip_instructions NUNCA estiveram na whitelist de
  //     savePet(), por isso eram sempre descartados antes de chegar à
  //     Supabase, mesmo quando _petToSupabasePayload() os construía bem;
  //   - a criação de um pet novo (ADD_PET em index.html) chamava
  //     SupabaseClient.savePet() directamente com o objecto PET em bruto
  //     (camelCase), SEM passar por _petToSupabasePayload() — como a
  //     whitelist espera nomes snake_case, quase nenhum campo "interessante"
  //     (sex, hasChip, breedId, srdPelo, heroPreset, statsFields, ...) era
  //     alguma vez gravado no INSERT inicial. Esses campos ficavam NULL na
  //     Supabase desde a criação do pet — e como fetchPets() (mais abaixo)
  //     deixa a Supabase sobrepor-se ao cache local em cada sync (que corre
  //     em TODA navegação, via _decideNavigation() → syncAll()), o valor local
  //     correcto era apagado sempre que o utilizador saía e voltava a entrar.
  //
  // PARA NÃO REPETIR ISTO PELA TERCEIRA VEZ: só existe agora UMA lista
  // (PET_FIELD_MAP). _petToDbPayload(), _normalizePetRow() e a whitelist de
  // savePet() são todas DERIVADAS desta lista. Um campo novo só precisa de
  // ser adicionado AQUI — nunca directamente nas funções abaixo.
  // 

  // local (camelCase) → coluna Supabase (snake_case). Só campos cujo nome
  // difere de um lado para o outro. Ordem sem significado.
  var PET_FIELD_MAP = {
    sex:                 'gender',
    hasChip:             'chip',
    hasPedigree:         'pedigree',
    chipNumber:          'chip_number',
    pedigreeNumber:      'pedigree_number',
    pedigreeStatus:      'pedigree_status',
    breedId:             'breed_id',
    profileId:           'profile_id',
    largeBreed:          'large_breed',
    srdPelo:             'fur_length',
    furType:             'fur_type',
    tailType:            'tail_type',
    srdPorte:            'size',
    srdEnergia:          'energy_level',
    specialMarks:        'special_marks',
    dobUnknown:          'dob_unknown',
    chipImplantDate:     'chip_implant_date',
    chipLocation:        'chip_location',
    chipInstructions:    'chip_instructions',
    vetName:             'vet_name',
    vetOmv:              'vet_omv',
    vetAddress:          'vet_address',
    vetPhone:            'vet_phone',
    vetEmail:            'vet_email',
    heroPreset:          'hero_preset',
    heroCustomFields:    'hero_custom_fields',
    statsFields:         'stats_fields',
    funFact:             'fun_fact',
    showBioPublic:       'show_bio_public',
    showFunFactPublic:   'show_fun_fact_public',
    showInterestsPublic: 'show_interests_public',
    showAvoidPublic:     'show_avoid_public',
    showEnergyPublic:    'show_energy_public',
    showMarksPublic:     'show_marks_public',
    gotchaDate:          'gotcha_date',
    showGotchaPublic:    'show_gotcha_public',
    archivedAt:          'archived_at',
    deceasedAt:          'deceased_at',
    neuteredDate:        'neutered_date',
    // 12/08/2026 — "Numa frase" + "Características divertidas" (pet-detail.html)
    funTraits:            'fun_traits',
    showTaglinePublic:    'show_tagline_public',
    showFunTraitsPublic:  'show_fun_traits_public',
  };

  // Campos cujo nome é IGUAL dos dois lados — passam sem tradução.
  // ('dob', 'neutered', 'photos', 'interests' têm tratamento especial em
  // _petToDbPayload() por causa de normalização de formato/tipo, por isso
  // não entram nesta lista simples.)
  var PET_SAME_NAME_FIELDS = [
    'id', 'name', 'species', 'breed', 'icon', 'status', 'bio', 'giant', 'tagline',
    // Campos do esquema antigo (ver PET_DEFAULTS em guilda-store.js) — não
    // populados pelo objecto PET actual de pet-detail.html, mas mantidos
    // aqui para não quebrar se algum dia voltarem a ser escritos.
    'color', 'photo', 'passport', 'share_token', 'privacy_level',
    'public_fields', 'emergency_contact', 'registration_code',
    'card_key',   // 22/12/2026: chave do QR do Card ID (gerada pela base; só leitura na app)
  ];

  var PET_REVERSE_FIELD_MAP = (function () {
    var rev = {};
    Object.keys(PET_FIELD_MAP).forEach(function (camelKey) {
      rev[PET_FIELD_MAP[camelKey]] = camelKey;
    });
    return rev;
  })();

  // Whitelist final de colunas Supabase aceites por savePet() — derivada
  // automaticamente de PET_FIELD_MAP, nunca mantida à parte.
  var PET_ALLOWED_DB_COLUMNS = Object.keys(PET_REVERSE_FIELD_MAP)
    .concat(PET_SAME_NAME_FIELDS)
    .concat(['owner_id', 'created_at', 'updated_at', 'dob', 'neutered', 'photos', 'interests', 'avoid']);

  /**
   * _petToDbPayload(pet)
   * ÚNICA função que traduz um pet em memória (camelCase) para o payload da
   * tabela "pets" no Supabase (snake_case). Usada por savePet() — nenhum
   * chamador precisa de fazer esta tradução por si próprio; basta passar o
   * objecto pet tal como existe em memória (PET / newPet de pet-detail.html).
   * Só inclui no payload os campos que o objecto `pet` efectivamente tem
   * (hasOwnProperty) — um pet parcial nunca força a null colunas que não lhe
   * dizem respeito (protecção extra contra PATCHes parciais no futuro).
   */
  function _petToDbPayload(pet) {
    pet = pet || {};
    var payload = {};

    // Campos com transformação especial (não é só troca de nome)
    if (pet.hasOwnProperty('dob')) {
      payload.dob = pet.dob ? (String(pet.dob).length === 7 ? pet.dob + '-01' : pet.dob) : null;
    }
    if (pet.hasOwnProperty('neutered')) {
      payload.neutered = (pet.neutered === undefined) ? null : pet.neutered;
    }
    ['showBioPublic', 'showFunFactPublic', 'showInterestsPublic', 'showAvoidPublic', 'showEnergyPublic', 'showMarksPublic', 'showGotchaPublic', 'showTaglinePublic', 'showFunTraitsPublic']
      .forEach(function (camelKey) {
        if (pet.hasOwnProperty(camelKey)) payload[PET_FIELD_MAP[camelKey]] = pet[camelKey] === true;
      });
    // Arrays estruturais — nunca null, sempre '[]' por omissão.
    if (pet.hasOwnProperty('photos'))           payload.photos            = pet.photos || [];
    if (pet.hasOwnProperty('interests'))        payload.interests         = pet.interests || [];
    if (pet.hasOwnProperty('avoid'))             payload.avoid             = pet.avoid || [];
    if (pet.hasOwnProperty('funTraits'))        payload.fun_traits        = pet.funTraits || [];
    if (pet.hasOwnProperty('heroCustomFields')) payload.hero_custom_fields = pet.heroCustomFields || [];
    if (pet.hasOwnProperty('statsFields'))      payload.stats_fields       = pet.statsFields || [];

    // Tradução mecânica do resto dos campos mapeados
    Object.keys(PET_FIELD_MAP).forEach(function (camelKey) {
      var dbKey = PET_FIELD_MAP[camelKey];
      if (payload.hasOwnProperty(dbKey)) return; // já tratado acima
      if (pet.hasOwnProperty(camelKey)) {
        var v = pet[camelKey];
        payload[dbKey] = (v === undefined) ? null : v;
      }
    });

    // Campos com nome igual em ambos os lados
    PET_SAME_NAME_FIELDS.forEach(function (key) {
      if (payload.hasOwnProperty(key)) return;
      if (pet.hasOwnProperty(key)) {
        var v = pet[key];
        payload[key] = (v === undefined) ? null : v;
      }
    });

    return payload;
  }

  /**
   * fetchPets()
   * Lê todos os pets do utilizador autenticado.
   * Sincroniza o GuildaStore após leitura.
   */
  /**
   * fetchPets()
   * DELTA SYNC (Jul/2026): já não puxa sempre a colecção inteira. Pede ao
   * Supabase só as linhas alteradas desde o último pull neste dispositivo
   * (GuildaStore.getSyncMeta('pets')). Sem ponto de partida (primeiro sync,
   * ou depois de clearAll()), o comportamento é o mesmo de sempre — pull
   * completo. Isto é o que reduz o custo de syncAll() correr em toda
   * navegação (ver _decideNavigation em index.html) sem mudar o resultado
   * final para quem consome fetchPets()/GuildaStore.getPets().
   */

  async function fetchCommunityPets() {
    var user = getUser();
    var result = await _db('POST', 'rpc/community_pets', null, {});
    if (result.error) return result;
    var rows = Array.isArray(result.data) ? result.data : [];
    var normalized = rows.map(_normalizePetRow);
    if (user && user.id) {
      normalized = normalized.filter(function(p) {
        var oid = p.ownerId || p.owner_id || '';
        return String(oid) !== String(user.id);
      });
    }
    return { data: normalized, error: null };
  }

  // ── Pet partilhado (02/12/2026) ─────────────────────────────────────────
  // _SHARE: { petId: { role: 'owner'|'co', count: nº de donos } } dos pets em
  // que sou membro. Guardado por conta para os ecrãs lerem (petShareInfo).
  var _SHARE = {};
  function _shareKey() { var u = getUser(); return u ? 'guilda_share_info__' + u.id : null; }
  function _loadShareCache() {
    try { var k = _shareKey(); if (k) _SHARE = JSON.parse(localStorage.getItem(k) || '{}') || {}; } catch (e) { _SHARE = {}; }
  }
  async function fetchPetMemberships() {
    var u = getUser();
    if (!u) return { data: {}, error: null };
    var r = await _db('GET', 'pet_members', 'select=pet_id,user_id,role');
    if (r.error) { _loadShareCache(); return { data: _SHARE, error: r.error }; }
    // 03/12/2026: pets que eram partilhados comigo ANTES desta leitura
    if (!Object.keys(_SHARE).length) _loadShareCache();
    var wasCo = _sharedWithMeIds();
    var map = {};
    (r.data || []).forEach(function(m) {
      var e = map[m.pet_id] || (map[m.pet_id] = { role: null, count: 0 });
      e.count++;
      if (String(m.user_id) === String(u.id)) e.role = m.role;
    });
    Object.keys(map).forEach(function(k) { if (!map[k].role) delete map[k]; });
    _SHARE = map;
    try { var k = _shareKey(); if (k) localStorage.setItem(k, JSON.stringify(map)); } catch (e2) {}
    // 03/12/2026 (crítico): fui removido de uma partilha → o pet sai JÁ deste
    // telemóvel. Antes só saía no "Sair" do próprio co-dono; quando era o dono
    // principal a remover, a cópia local ficava e parecia um pet meu (duplicado).
    var gone = wasCo.filter(function(id) { return !map[id]; });
    // e qualquer pet de outro dono que já não esteja partilhado comigo
    try {
      (typeof GuildaStore !== 'undefined' ? GuildaStore.getPetsArray() : []).forEach(function(p) {
        var oid = (p && (p.ownerId || p.owner_id)) || '';
        if (p && p.id && oid && String(oid) !== String(u.id) && !map[p.id] && gone.indexOf(p.id) < 0) gone.push(p.id);
      });
    } catch (eG) {}
    if (gone.length) _dropLocalPets(gone);
    return { data: map, error: null, removed: gone };
  }
  // Tira do telemóvel um pet que deixou de ser meu/partilhado (e o que é dele)
  function _dropLocalPets(ids) {
    if (typeof GuildaStore === 'undefined') return;
    var names = [];
    ids.forEach(function(petId) {
      try { var lp = GuildaStore.getPets()[petId]; if (lp && lp.name) names.push(lp.name); } catch (eN) {}
      try {
        (GuildaStore.getAppointments ? GuildaStore.getAppointments() : []).forEach(function(a) {
          if (a && String(a.petId || a.pet_id) === String(petId) && GuildaStore.removeAppointment) GuildaStore.removeAppointment(a.id);
        });
        if (GuildaStore.getReminders && GuildaStore.setReminders) {
          var all = GuildaStore.getReminders() || {}; delete all[petId]; GuildaStore.setReminders(all);
        }
        GuildaStore.removePet(petId);
      } catch (e) {}
    });
    try { window.dispatchEvent(new CustomEvent('guilda:pets-removed', { detail: { ids: ids, names: names } })); } catch (e3) {}
  }
  function _sharedWithMeIds() {
    return Object.keys(_SHARE).filter(function(k) { return _SHARE[k] && _SHARE[k].role === 'co'; });
  }
  /** { role:'owner'|'co', count, shared:boolean } ou null */
  function petShareInfo(petId) {
    if (!Object.keys(_SHARE).length) _loadShareCache();
    var e = _SHARE[petId];
    return e ? { role: e.role, count: e.count, shared: e.count > 1 } : null;
  }
  function _resetPetPulls() {
    if (typeof GuildaStore === 'undefined' || !GuildaStore.setSyncMeta) return;
    try { GuildaStore.setSyncMeta('pets', null); GuildaStore.setSyncMeta('appointments', null); } catch (e) {}
  }
  async function shareCreateInvite(petId) {
    if (!getUser()) return { data: null, error: { message: 'Não autenticado.' } };
    return _db('POST', 'rpc/pet_invite_create', null, { p_pet: petId });
  }
  async function shareAccept(code) {
    if (!getUser()) return { data: null, error: { message: 'Não autenticado.' } };
    var r = await _db('POST', 'rpc/pet_invite_accept', null, { p_code: String(code || '').trim().toUpperCase() });
    // 03/12/2026: o servidor devolve { error } (para registar tentativas falhadas)
    if (!r.error && r.data && r.data.error) return { data: null, error: { message: r.data.error } };
    if (!r.error) { _resetPetPulls(); await fetchPetMemberships(); }
    return r;
  }
  /** Cópias do histórico de pets partilhados (30 dias depois de ser removido) */
  async function fetchShareExports() {
    var u = getUser();
    if (!u) return { data: [], error: null };
    return _db('GET', 'pet_share_exports', 'select=id,pet_name,created_at,expires_at,data&order=created_at.desc');
  }
  async function shareChangeLog(petId, page) {
    if (!getUser()) return { data: [], error: null };
    // 03/12/2026: 10 por página, mais recentes primeiro; cada linha traz "total"
    return _db('POST', 'rpc/pet_change_log_list', null, { p_pet: petId, p_page: page || 0 });
  }
  async function shareMembers(petId) {
    if (!getUser()) return { data: [], error: null };
    return _db('POST', 'rpc/pet_members_list', null, { p_pet: petId });
  }
  /** Remover co-dono (principal) ou sair (o próprio). Ao sair, o pet sai deste telemóvel. */
  async function shareRemove(petId, userId) {
    var u = getUser();
    if (!u) return { data: null, error: { message: 'Não autenticado.' } };
    var r = await _db('POST', 'rpc/pet_member_remove', null, { p_pet: petId, p_user: userId });
    if (!r.error && String(userId) === String(u.id) && typeof GuildaStore !== 'undefined') {
      // saí eu: o pet sai deste telemóvel (a leitura a seguir já não o vê como "era meu")
      if (_SHARE[petId]) delete _SHARE[petId];
      try {
        (GuildaStore.getAppointments ? GuildaStore.getAppointments() : []).forEach(function(a) {
          if (a && String(a.petId || a.pet_id) === String(petId) && GuildaStore.removeAppointment) GuildaStore.removeAppointment(a.id);
        });
        if (GuildaStore.getReminders && GuildaStore.setReminders) {
          var all = GuildaStore.getReminders() || {}; delete all[petId]; GuildaStore.setReminders(all);
        }
        GuildaStore.removePet(petId);
      } catch (e) {}
    }
    if (!r.error) await fetchPetMemberships();
    return r;
  }

  // Pets que não são meus NEM partilhados comigo saem deste telemóvel
  function _pruneLocalPetsToOwner(ownerId) {
    if (typeof GuildaStore === 'undefined' || !ownerId) return;
    var shared = {};
    _sharedWithMeIds().forEach(function(id) { shared[id] = true; });
    try {
      (GuildaStore.getPetsArray() || []).forEach(function(p) {
        var oid = (p && (p.ownerId || p.owner_id)) || '';
        if (oid && String(oid) !== String(ownerId) && !shared[p.id]) GuildaStore.removePet(p.id);
      });
    } catch (e) {}
  }

  async function fetchPets() {
    var user = getUser();
    if (!user) return { data: null, error: { message: 'Não autenticado.' } };
    await fetchPetMemberships();
    _pruneLocalPetsToOwner(user.id);

    var lastPulledAt = (typeof GuildaStore !== 'undefined') ? GuildaStore.getSyncMeta('pets') : null;
    var localN = 0;
    try { localN = GuildaStore.getPetsArray().length; } catch (eN) { localN = 0; }
    if (!localN) lastPulledAt = null;
    var _sharedIds = _sharedWithMeIds();
    var _who = _sharedIds.length
      ? 'or=(owner_id.eq.' + user.id + ',id.in.(' + _sharedIds.join(',') + '))'
      : 'owner_id=eq.' + user.id;
    var query = _deltaQuery(
      _who + '&status=neq.deleted&select=*&order=created_at.asc',
      lastPulledAt
    );
    var pullStartedAt = new Date().toISOString();   // gravado só após sucesso — ver abaixo

    var result = await _db('GET', 'pets', query);
    if (result.error) return result;

    var pets = Array.isArray(result.data) ? result.data : [];
    var normalizedPets = pets.map(_normalizePetRow);

    if (typeof GuildaStore !== 'undefined') {
      if (normalizedPets.length > 0) {
        // Merge por pet, campo a campo, e NULL-SAFE: um valor null/undefined/
        // vazio devolvido pela Supabase NUNCA apaga um valor local existente.
        // A Supabase continua a ganhar prioridade sempre que tem um valor
        // real — isto só protege contra colunas que, por bug de escrita
        // (passado ou futuro) ou por uma linha antiga anterior a uma
        // correcção, ficaram null na base de dados apesar de o utilizador já
        // ter definido esse campo localmente. Ver nota extensa acima
        // (PET_FIELD_MAP) sobre o bug concreto que motivou isto.
        var localPets = GuildaStore.getPets();
        normalizedPets.forEach(function(p) {
          var existing = localPets[p.id];
          var merged = existing ? _mergePetPreferNonNull(existing, p) : p;
          // isPull:true → se o pet local estiver _dirty (edição por enviar),
          // GuildaStore ignora este pull para ele e mantém a versão local.
          GuildaStore.upsertPet(merged, { fromRemote: true, isPull: true });
        });
      }
      // Se Supabase devolveu lista vazia, pode ser "não há novidades desde o
      // último pull" (delta) ou "sem pets" (primeiro sync) — em nenhum dos
      // casos há nada a limpar no store local.

      // Só avança o ponteiro de sync depois do merge acima ter corrido com
      // sucesso — se algo acima lançasse excepção, o próximo sync repetia
      // este intervalo em vez de o dar por perdido.
      if (!lastPulledAt && normalizedPets.length > 0) {
        var remoteIds = {};
        normalizedPets.forEach(function(p) { if (p && p.id) remoteIds[p.id] = true; });
        (GuildaStore.getPetsArray() || []).forEach(function(p) {
          if (!p || !p.id) return;
          if (String(p.id).indexOf('pet_') === 0) return;
          if (!remoteIds[p.id]) GuildaStore.removePet(p.id);
        });
      }
      GuildaStore.setSyncMeta('pets', pullStartedAt);
    }

    return { data: normalizedPets, error: null };
  }

  /**
   * _mergePetPreferNonNull(local, remote)
   * Faz Object.assign({}, local, remote) campo a campo, mas ignora qualquer
   * campo do "remote" (Supabase) que venha vazio (null/undefined/''/[] vazio)
   * quando o "local" já tem um valor real para esse campo. Um valor remoto
   * real substitui sempre o local (a Supabase continua a ser a fonte de
   * verdade quando tem dados) — isto só evita que um "vazio" apague um "bom".
   * NOTA (trade-off deliberado): num cenário multi-dispositivo em que o
   * utilizador limpa deliberadamente um campo noutro aparelho, este merge
   * pode manter o valor antigo em cache um pouco mais tempo neste aparelho,
   * até este voltar a gravar algo. Dado que a app é hoje de utilização
   * essencialmente num único dispositivo por conta (offline-first, GuildaStore
   * como fonte de verdade local — ver cabeçalho do ficheiro), este trade-off
   * é preferível a repetir o bug de perda de dados pela terceira vez.
   */
  function _mergePetPreferNonNull(local, remote) {
    var out = Object.assign({}, local);
    Object.keys(remote).forEach(function(k) {
      var rv = remote[k];
      var remoteEmpty = (rv === null || rv === undefined || rv === ''
        || (Array.isArray(rv) && rv.length === 0));
      var localHasValue = local.hasOwnProperty(k) && local[k] !== null
        && local[k] !== undefined && local[k] !== '';
      if (remoteEmpty && localHasValue) return; // preservar valor local
      out[k] = rv;
    });
    return out;
  }

  /**
   * _normalizePetRow(row)
   * Inverso exacto de _petToSupabasePayload() em pet-detail.html. A tabela 'pets'
   * usa snake_case; PET_DEFAULTS em guilda-store.js e todo o pet-detail.html usam
   * camelCase. setPets() não passa por _applyDefaults (sem filtragem), por isso,
   * sem esta conversão, uma linha da Supabase fica guardada literalmente com
   * 'fun_fact', 'special_marks', 'gender', etc. — e pet-detail.html, que lê
   * PET.funFact/PET.specialMarks/PET.sex, encontra tudo undefined a seguir a
   * qualquer sync (syncAll() corre em todo o arranque da app).
   */
  function _normalizePetRow(row) {
    if (!row) return row;
    var out = Object.assign({}, row);
    // Traduz snake_case (colunas Supabase) → camelCase (memória), usando o
    // mesmo PET_FIELD_MAP invertido que _petToDbPayload() usa no sentido
    // contrário. Ver nota extensa em "PETS — MAPEAMENTO DE CAMPOS" acima.
    Object.keys(PET_REVERSE_FIELD_MAP).forEach(function(snakeKey) {
      if (out.hasOwnProperty(snakeKey)) {
        out[PET_REVERSE_FIELD_MAP[snakeKey]] = out[snakeKey];
        delete out[snakeKey];
      }
    });
    return out;
  }

  /**
   * savePet(petData)
   * Cria ou actualiza um pet.
   * Sincroniza o GuildaStore após operação.
   */
  async function savePet(petData) {
    var user = getUser();
    if (!user) return { data: null, error: { message: 'Não autenticado.' } };

    // Tradução SEMPRE feita aqui dentro, através da fonte única de verdade
    // (_petToDbPayload / PET_FIELD_MAP) — não importa se quem chama (pet-
    // detail.html, index.html, ou qualquer módulo futuro) passa o pet em
    // camelCase "cru" ou já traduzido: o resultado é sempre correcto. Isto é
    // o que elimina em definitivo a classe de bug em que um chamador
    // esquecia de traduzir os nomes de campo antes de chamar savePet().
    var mapped = _petToDbPayload(petData);
    var payload = { owner_id: user.id, updated_at: new Date().toISOString() };
    PET_ALLOWED_DB_COLUMNS.forEach(function(k) {
      if (k === 'owner_id' || k === 'updated_at') return;
      if (mapped.hasOwnProperty(k)) payload[k] = mapped[k];
    });
    if (!payload.created_at) payload.created_at = new Date().toISOString();

    var isNew = !petData.id || String(petData.id).indexOf('pet_') === 0;   // IDs locais começam por 'pet_'

    var result;
    if (isNew) {
      delete payload.id;   // Supabase gera o UUID real
      delete payload.registration_code;   // a base gera o número de registo
      delete payload.card_key;            // a base gera a chave do QR
      result = await _db('POST', 'pets', null, payload);
    } else {
      delete payload.registration_code;   // permanente, a base não deixa mudar
      delete payload.card_key;            // a chave do QR só muda no servidor
      result = await _db('PATCH', 'pets', 'id=eq.' + petData.id, payload);
    }

    if (result.error) return result;

    // BUG CORRIGIDO (22/07/2026): um PATCH que corresponda a 0 linhas (RLS a
    // bloquear silenciosamente a actualização, ID já não existir, etc.) não
    // é reportado como erro pelo PostgREST — vem com status 200/204 e
    // result.data vazio. Antes disto, o código seguia como se tivesse
    // gravado com sucesso: nenhum aviso, nenhuma reconciliação do
    // GuildaStore, e a edição só sobrevivia em memória local até ao
    // próximo syncAll() (arranque seguinte) a sobrescrever com a versão
    // antiga, nunca actualizada, da Supabase — dando a sensação de que os
    // dados "desapareciam" mesmo sem trocar de dispositivo.
    var hasResult = Array.isArray(result.data) ? result.data.length > 0 : !!result.data;
    if (!isNew && !hasResult) {
      return { data: null, error: { message: 'A actualização não afectou nenhuma linha — verificar permissões (RLS) ou se o pet ainda existe.' } };
    }

    var savedRaw = Array.isArray(result.data) ? result.data[0] : result.data;
    // IMPORTANTE: normalizar já aqui (snake_case → camelCase). Sem isto,
    // 'saved' ficava com chaves cruas da Supabase ('gender', 'chip', ...) que
    // nunca batiam certo com as chaves camelCase do petData local ('sex',
    // 'hasChip', ...) — o merge abaixo achava que essas colunas "não existem
    // no saved" e duplicava-as: o GuildaStore ficava com AMBAS as versões
    // (sex E gender) em simultâneo, uma delas sempre desactualizada.
    var saved = _normalizePetRow(savedRaw);

    // Sincronizar GuildaStore com ID real do backend
    if (saved && typeof GuildaStore !== 'undefined') {
      if (isNew && petData.id) {
        // Remover entrada com ID temporário
        GuildaStore.removePet(petData.id);
      }
      // Merge: preservar campos locais que não existem na tabela Supabase
      // (ex: icon, pastel, fotos locais em upload, etc.)
      // O `saved` (já normalizado) só tem os campos do schema — os restantes
      // ficam do petData original.
      var localFields = {};
      Object.keys(petData).forEach(function(k) {
        if (!(k in saved) && k !== 'id') localFields[k] = petData[k];
      });
      var merged = Object.assign({}, localFields, saved); // saved tem prioridade para campos partilhados
      // fromRemote:true — esta escrita acabou de ser confirmada pelo
      // servidor, por isso marca _dirty:false (deixa de estar pendente de
      // push). Sem isto, um pet gravado com sucesso continuava marcado como
      // "por enviar" e voltaria a ser reenviado no próximo pushDirty().
      GuildaStore.upsertPet(merged, { fromRemote: true });
    }

    return { data: saved, error: null };
  }

  /**
   * deletePet(petId)
   * Remove um pet (soft delete via status='deleted' recomendado — ver nota).
   *
   * NOTA: Não usar DELETE real em produção — usar PATCH com status='deleted'.
   * Isto preserva o histórico clínico e de appointments associados ao pet.
   * O hard delete fica reservado para eliminação de conta (RGPD).
   */
  async function deletePet(petId) {
    var user = getUser();
    if (!user) return { data: null, error: { message: 'Não autenticado.' } };

    // Soft delete
    var result = await _db('PATCH', 'pets', 'id=eq.' + petId + '&owner_id=eq.' + user.id, {
      status:     'deleted',
      updated_at: new Date().toISOString(),
    });

    if (result.error) return result;

    // Remover do GuildaStore
    if (typeof GuildaStore !== 'undefined') {
      GuildaStore.removePet(petId);
    }

    return { data: true, error: null };
  }

  // 
  // APPOINTMENTS
  // 

  /**
   * fetchAppointments(petId?)
   * Lê appointments do utilizador. Se petId fornecido, filtra por pet.
   */
  /**
   * fetchAppointments(petId?)
   * DELTA SYNC (Jul/2026): mesmo padrão de fetchPets() — ver comentário lá.
   * NOTA: quando petId é passado (filtro por pet), o pull delta NÃO é
   * aplicado — usar lastPulledAt global nesse caso arriscava um cenário raro
   * mas real (pet A sincronizado às 10h, pedido filtrado por pet B às 10h05
   * ficaria a comparar contra um ponteiro que não diz respeito a B). Filtro
   * por pet continua a fazer pull completo desse pet, como sempre fez.
   */
  async function fetchReminders() {
    var user = getUser();
    if (!user) return { data: {}, error: { message: 'Não autenticado.' } };
    var result = await _db('GET', 'reminders', 'select=id,pet_id,data'); // os meus + os dos pets partilhados comigo (RLS)
    if (result.error) return { data: {}, error: result.error };
    var byPet = {};
    (result.data || []).forEach(function (row) {
      var rem = Object.assign({}, row.data || {});
      rem.id = rem.id || row.id;
      rem.petId = rem.petId || row.pet_id;
      var pid = String(row.pet_id || rem.petId || '');
      if (!pid) return;
      if (!byPet[pid]) byPet[pid] = [];
      byPet[pid].push(rem);
    });
    if (typeof GuildaStore !== 'undefined' && GuildaStore.setReminders) GuildaStore.setReminders(byPet);
    return { data: byPet, error: null };
  }

  async function saveReminder(petId, rem) {
    var user = getUser();
    if (!user) return { data: null, error: { message: 'Não autenticado.' } };
    if (!petId || !rem || !rem.id) return { data: null, error: { message: 'Lembrete incompleto.' } };
    // 23/12/2026: campos internos do ecrã (começam por «_», ex.: _nextTs, que muda todos os dias) não vão para o
    // servidor — contavam como «alterou um lembrete» no histórico dos pets partilhados sem ninguém ter mexido
    var clean = {};
    Object.keys(rem).forEach(function (k) { if (k.charAt(0) !== '_') clean[k] = rem[k]; });
    var payload = {
      id: String(rem.id),
      pet_id: String(petId),
      owner_id: user.id,
      data: clean,
      updated_at: new Date().toISOString()
    };
    var url = _url + '/rest/v1/reminders?on_conflict=id';
    var headers = _headers(true);
    headers['Prefer'] = 'resolution=merge-duplicates,return=representation';
    try {
      var res = await _fetchWithAuthRetry(url, { method: 'POST', headers: headers, body: JSON.stringify(payload) }, true);
      var json = await res.json().catch(function () { return null; });
      if (!res.ok) return { data: null, error: { message: (json && json.message) || ('Erro ' + res.status) } };
      return { data: Array.isArray(json) ? json[0] : json, error: null };
    } catch (e) {
      return { data: null, error: { message: e.message || 'Erro de rede' } };
    }
  }

  async function deleteReminder(id) {
    var user = getUser();
    if (!user || !id) return { data: null, error: null };
    return _db('DELETE', 'reminders', 'id=eq.' + encodeURIComponent(id)); // RLS: dono ou membro do pet
  }

  async function pushReminders() {
    if (typeof GuildaStore === 'undefined' || !GuildaStore.getReminders) return { ok: true, errors: [] };
    var user = getUser();
    if (!user) return { ok: true, errors: [] };
    var local = GuildaStore.getReminders() || {};
    // 27/11/2026: só lembretes de pets DESTE dono. Antes enviava tudo o que
    // houvesse no telemóvel — lembretes de outra conta (mesmo dispositivo)
    // iam com a sessão desta e a RLS recusava-os em massa ("new row violates
    // row-level security policy (USING expression) for table reminders").
    // Pet desconhecido localmente → não se envia (nunca se adivinha o dono).
    // Os lembretes locais são depois substituídos pelos do servidor no pull
    // (fetchReminders), o que limpa os estranhos do dispositivo.
    var ownPetIds = {};
    (GuildaStore.getPetsArray ? GuildaStore.getPetsArray() : []).forEach(function (p) {
      if (!p || !p.id) return;
      var oid = p.ownerId || p.owner_id || '';
      if (!oid || String(oid) === String(user.id)) ownPetIds[String(p.id)] = true;
    });
    var tasks = [];
    Object.keys(local).forEach(function (petId) {
      if (!ownPetIds[String(petId)]) return;
      (local[petId] || []).forEach(function (rem) {
        if (!rem || !rem.id) return;
        tasks.push(saveReminder(petId, rem));
      });
    });
    var saved = await Promise.all(tasks);
    var errors = saved.filter(function (r) { return r && r.error; }).map(function (r) { return r.error.message; });
    return { ok: errors.length === 0, errors: errors };
  }

  async function fetchAppointments(petId) {
    var user = getUser();
    if (!user) return { data: null, error: { message: 'Não autenticado.' } };

    if (!petId && typeof GuildaStore !== 'undefined') {
      try {
        (GuildaStore.getAppointments() || []).forEach(function(a) {
          var oid = (a && (a.ownerId || a.owner_id)) || '';
          var _apPet = String((a && (a.petId || a.pet_id)) || '');
          if (oid && String(oid) !== String(user.id) && !(_apPet && _SHARE[_apPet]) && GuildaStore.removeAppointment) {
            GuildaStore.removeAppointment(a.id);
          }
        });
      } catch (eA) {}
    }

    var lastPulledAt = (!petId && typeof GuildaStore !== 'undefined')
      ? GuildaStore.getSyncMeta('appointments') : null;
    try {
      if (!petId && !(GuildaStore.getAppointments() || []).length) lastPulledAt = null;
    } catch (eB) {}
    var query = 'select=*&order=date.desc,time.desc'; // os meus + os dos pets partilhados comigo (RLS)
    if (petId) {
      query += '&pet_id=eq.' + petId;
    } else {
      query = _deltaQuery(query, lastPulledAt);
    }
    var pullStartedAt = new Date().toISOString();

    var result = await _db('GET', 'appointments', query);
    if (result.error) return result;

    var appts = Array.isArray(result.data) ? result.data : [];

    if (typeof GuildaStore !== 'undefined') {
      appts.forEach(function (a) {
        GuildaStore.upsertAppointment(_normalizeAppointmentRow(a), { fromRemote: true, isPull: true });
      });
      // Só avança o ponteiro global quando este foi um pull não filtrado —
      // um fetchAppointments(petId) não representa "vi tudo até agora".
      if (!petId) {
        if (!lastPulledAt) {
          var remoteA = {};
          appts.forEach(function(a) { var id = a && (a.id); if (id) remoteA[id] = true; });
          (GuildaStore.getAppointments() || []).forEach(function(a) {
            if (!a || !a.id) return;
            if (String(a.id).indexOf('apt_') === 0 || String(a.id).indexOf('appt_') === 0) return;
            if (!remoteA[a.id] && GuildaStore.removeAppointment) GuildaStore.removeAppointment(a.id);
          });
        }
        GuildaStore.setSyncMeta('appointments', pullStartedAt);
      }
    }

    return { data: appts, error: null };
  }

  /**
   * _normalizeAppointmentRow(row)
   * A tabela 'appointments' usa snake_case (pet_id, service_id, provider_id, ...).
   * APPOINTMENT_DEFAULTS em guilda-store.js usa camelCase (petId, serviceId, providerId, ...).
   * _applyDefaults() só mantém chaves que batem certo com APPOINTMENT_DEFAULTS — sem esta
   * conversão, pet_id nunca corresponde a petId e fica sempre null, desligando o compromisso
   * do respectivo pet a cada fetch/sync (exactamente o mesmo tipo de bug já encontrado em pets).
   */
  function _normalizeAppointmentRow(row) {
    if (!row) return row;
    var out = Object.assign({}, row);
    var renameMap = {
      pet_id:       'petId',
      pet_name:     'petName',
      pet_icon:     'petIcon',
      pet_breed:    'petBreed',
      service_id:   'serviceId',
      provider_id:  'providerId',
      provider_name:'providerName',
      provider_icon:'providerIcon',
      provider_type:'providerType',
      provider_phone:'providerPhone',
      provider_place_id:'providerPlaceId',
      confirm_by:   'confirmBy',
      proposed_date:'proposedDate',
      proposed_time:'proposedTime',
      proposed_dur: 'proposedDur',
      // 17/12/2026: prestador da Guilda (migração 20261217150000) — só leitura no telemóvel
      response_due_at: 'responseDueAt',
      provider_response_at: 'providerResponseAt',
      cancelled_by: 'cancelledBy',
      cancel_reason: 'cancelReason',
    };
    Object.keys(renameMap).forEach(function(snakeKey) {
      if (out.hasOwnProperty(snakeKey)) {
        out[renameMap[snakeKey]] = out[snakeKey];
        delete out[snakeKey];
      }
    });
    // BUG CORRIGIDO (27 Jul 2026): buildApptCard() (components-owner.js) lê
    // a.pet / a.provider (labels combinados), não os campos longos acima —
    // sem isto, QUALQUER appointment vindo de um pull normal (não só da
    // reconciliação de ID temporário) aparecia sem prestador nem pet no
    // cartão, em qualquer dispositivo, mesmo sem nenhuma alteração de
    // ficheiros. provId/catId mantidos como aliases curtos, já usados pelos
    // dois fluxos de criação (bkConfirm()/_ibConfirm()).
    if (out.petName || out.petIcon || out.petBreed) {
      out.pet = (out.petIcon || '') + ' ' + (out.petName || '') + (out.petBreed ? ' · ' + out.petBreed : '');
    }
    if (out.providerName) out.provider = out.providerName;
    if (out.providerId)   out.provId   = out.providerId;
    if (out.serviceId)    out.catId    = out.serviceId;
    return out;
  }

  /**
   * saveAppointment(apptData)
   * Cria ou actualiza um appointment.
   */
  async function saveAppointment(apptData) {
    var user = getUser();
    if (!user) return { data: null, error: { message: 'Não autenticado.' } };

    // _stripSyncMeta: saveAppointment() não tem whitelist de colunas (ao
    // contrário de savePet()/PET_ALLOWED_DB_COLUMNS) — sem isto, _dirty e
    // _syncedAt (campos internos do GuildaStore) seguiam tal e qual para o
    // PATCH/POST e o Supabase rejeitava por colunas inexistentes.
    // _mapApptToDb: agora com whitelist/mapeamento de colunas reais (ver
    // APPT_FIELD_MAP acima) — antes o objecto local seguia tal e qual e o
    // PostgREST rejeitava o pedido inteiro por colunas como petId/provId/
    // pet/provider não existirem na tabela.
    var payload = Object.assign({}, _mapApptToDb(_stripSyncMeta(apptData)), {
      owner_id:   user.id,
      updated_at: new Date().toISOString(),
    });
    if (!payload.created_at) payload.created_at = new Date().toISOString();

    var isNew = !apptData.id || apptData.id.startsWith('appt_');

    var result;
    if (isNew) {
      delete payload.id;
      result = await _db('POST', 'appointments', null, payload);
    } else {
      result = await _db('PATCH', 'appointments', 'id=eq.' + apptData.id, payload);
    }

    if (result.error) {
      // 17/12/2026: recusas do servidor nas marcações com prestador da Guilda (migração 20261217150000)
      var _am = String(result.error.message || '');
      var _AE = { appt_outside_hours: 'Fora do horário do prestador. Escolhe outra hora.',
                  appt_provider_holiday: 'Nesse dia é feriado e este prestador está fechado. Escolhe outro dia.',
                  appt_provider_paused: 'Este prestador está em pausa nesse dia. Escolhe um dia depois do regresso.',
                  appt_too_soon: 'Muito em cima da hora: o prestador precisa de tempo para responder. Escolhe uma hora mais tarde.',
                  appt_in_past: 'Essa hora já passou.', appt_not_started: 'Só podes marcar como concluído depois da hora marcada.', appt_provider_unavailable: 'Este prestador já não está disponível na Guilda.',
                  rules_one_pending: 'Por agora só podes ter um pedido de marcação pendente de cada vez (Regras da comunidade). Vê em Definições › Regras da comunidade.',
                  rules_suspended: 'A tua conta está suspensa e não pode fazer marcações. Vê o motivo em Definições › Regras da comunidade.' };
      Object.keys(_AE).forEach(function(k) { if (_am.indexOf(k) >= 0) result.error.message = _AE[k]; });
      return result;
    }
    var saved = Array.isArray(result.data) ? result.data[0] : result.data;
    // Normalizar snake_case → camelCase (mesma função usada em fetchAppointments())
    // — sem isto, o registo guardado no GuildaStore logo após criar/editar ficava
    // com a forma errada (pet_id/provider_name em vez de petId/provider), só
    // corrigindo-se no próximo pull completo.
    var savedNormalized = saved ? _normalizeAppointmentRow(saved) : saved;

    if (savedNormalized && typeof GuildaStore !== 'undefined') {
      if (isNew && apptData.id) GuildaStore.removeAppointment(apptData.id);
      // fromRemote:true — escrita confirmada no servidor, deixa de estar
      // pendente de push. Ver comentário equivalente em savePet().
      GuildaStore.upsertAppointment(savedNormalized, { fromRemote: true });
    }

    return { data: savedNormalized, error: null };
  }

  /**
   * Perdidos (29/11/2026) — acesso só à tabela lost_alerts e às 2 RPCs dela.
   * Usado por guilda-lost-sync.js. Requer a migração 20261129130000_lost_alerts.sql.
   */
  async function lostRequest(method, query, body) {
    if (['GET', 'POST', 'PATCH', 'DELETE'].indexOf(method) < 0) return { data: null, error: { message: 'Método inválido.' } };
    if (!getUser()) return { data: null, error: { message: 'Não autenticado.' } };
    return _db(method, 'lost_alerts', query || '', body);
  }
  // ── Moderação (01/12/2026) — migração 20261201120000 ─────────────────
  // reason: sexual | violencia | odio | perigo | falso | abusivo | spam | outro
  async function reportContent(type, id, reason, details) {
    if (!getUser()) return { data: null, error: { message: 'Não autenticado.' } };
    return _db('POST', 'rpc/report_content', null, { p_type: type, p_id: id, p_reason: reason, p_details: details || null });
  }
  async function blockUser(userId, label) {
    var me = getUser();
    if (!me) return { data: null, error: { message: 'Não autenticado.' } };
    if (!userId || String(userId) === String(me.id)) return { data: null, error: { message: 'Conta inválida.' } };
    var url = _url + '/rest/v1/user_blocks?on_conflict=blocker_id,blocked_id';
    var headers = _headers(true);
    headers['Prefer'] = 'resolution=merge-duplicates,return=minimal';
    try {
      var res = await _fetchWithAuthRetry(url, { method: 'POST', headers: headers,
        body: JSON.stringify({ blocker_id: me.id, blocked_id: userId, label: String(label || '').slice(0, 80) || null }) }, true);
      if (!res.ok) { var t = ''; try { t = await res.text(); } catch (e0) {} return { data: null, error: { message: t || ('Erro ' + res.status) } }; }
      return { data: true, error: null };
    } catch (e) { return { data: null, error: { message: 'Sem ligação.' } }; }
  }
  async function unblockUser(userId) {
    var me = getUser();
    if (!me) return { data: null, error: { message: 'Não autenticado.' } };
    return _db('DELETE', 'user_blocks', 'blocker_id=eq.' + me.id + '&blocked_id=eq.' + userId);
  }
  async function fetchMyBlocks() {
    var me = getUser();
    if (!me) return { data: [], error: null };
    return _db('GET', 'user_blocks', 'blocker_id=eq.' + me.id + '&select=blocked_id,label,created_at&order=created_at.desc');
  }
  async function myProfileModeration() {
    if (!getUser()) return { data: null, error: null };
    return _db('POST', 'rpc/my_profile_moderation', null, {});
  }
  async function adminReportsList(status) {
    if (!getUser()) return { data: [], error: null };
    return _db('POST', 'rpc/admin_reports_list', null, { p_status: status || 'open' });
  }
  async function adminReportDecide(type, id, action, reason) {
    if (!getUser()) return { data: null, error: { message: 'Não autenticado.' } };
    return _db('POST', 'rpc/admin_report_decide', null, { p_type: type, p_id: id, p_action: action, p_reason: reason || null });
  }

  // ── Moderação fase 2 (04/12/2026) — migração 20261204120000 ────────────
  // Autor: decisões em vigor sobre o meu conteúdo e contestação (6 meses, DSA art. 20.º)
  async function myModerationDecisions() {
    if (!getUser()) return { data: [], error: null };
    return _db('POST', 'rpc/my_moderation_decisions', null, {});
  }
  var APPEAL_ERRORS = {
    appeal_exists: 'Já contestaste esta decisão.',
    appeal_expired: 'O prazo de 6 meses para contestar já terminou.',
    appeal_text_short: 'Explica em pelo menos 10 caracteres porque discordas.',
    appeal_not_allowed: 'Esta decisão não pode ser contestada.',
    appeal_not_found: 'Decisão não encontrada.',
  };
  async function appealSubmit(actionId, text) {
    if (!getUser()) return { data: null, error: { message: 'Não autenticado.' } };
    var r = await _db('POST', 'rpc/appeal_submit', null, { p_action: actionId, p_text: String(text || '') });
    if (r.error) {
      var key = Object.keys(APPEAL_ERRORS).filter(function(k) { return String(r.error.message || '').indexOf(k) >= 0; })[0];
      if (key) r.error.message = APPEAL_ERRORS[key];
    }
    return r;
  }
  // Super-admin
  async function adminAiQueue() {
    if (!getUser()) return { data: [], error: null };
    return _db('POST', 'rpc/admin_ai_queue', null, {});
  }
  async function adminModerationDecide(type, id, action, reason) {
    if (!getUser()) return { data: null, error: { message: 'Não autenticado.' } };
    return _db('POST', 'rpc/admin_moderation_decide', null, { p_type: type, p_id: id, p_action: action, p_reason: reason || null });
  }
  async function adminAppealsList(status) {
    if (!getUser()) return { data: [], error: null };
    return _db('POST', 'rpc/admin_appeals_list', null, { p_status: status || 'open' });
  }
  async function adminAppealDecide(appealId, result, reason) {
    if (!getUser()) return { data: null, error: { message: 'Não autenticado.' } };
    return _db('POST', 'rpc/admin_appeal_decide', null, { p_appeal: appealId, p_result: result, p_reason: reason || '' });
  }
  // Verificação de prestadores (migração 20261214190000)
  async function adminProviderResponsible(providerId) {
    if (!getUser()) return { data: null, error: { message: 'Sem sessão.' } };
    return _db('POST', 'rpc/admin_provider_responsible', null, { p_provider: providerId });
  }
  async function adminProviderVerifications(status) {
    if (!getUser()) return { data: [], error: null };
    return _db('POST', 'rpc/admin_provider_verifications', null, { p_status: status || null });
  }
  async function adminProviderVerify(id, action, reason) {
    if (!getUser()) return { data: null, error: { message: 'Não autenticado.' } };
    return _db('POST', 'rpc/admin_provider_verify', null, { p_id: id, p_action: action, p_reason: reason || null });
  }

  // ── Chat 1:1 (05/12/2026, release 13) — migração 20261205120000 ─────────
  // Só alertas do Lost nesta versão. Mensagens por consulta periódica com o
  // ecrã aberto (sem Realtime ainda) e push com a app fechada.
  var CHAT_ERRORS = {
    chat_own_alert: 'É o teu próprio alerta.',
    chat_alert_closed: 'Este alerta já não está activo.',
    chat_alert_not_found: 'Este alerta já não existe.',
    chat_blocked: 'Não é possível conversar com esta pessoa.',
    chat_closed: 'Esta conversa está fechada (só leitura).',
    chat_rate_limit: 'Estás a enviar muitas mensagens. Espera um pouco.',
    chat_photo_wait_owner: 'Podes enviar fotos depois de o dono do alerta te responder.',
    chat_photo_limit: 'Limite de 3 fotos por hora nesta conversa.',
    chat_photo_invalid: 'Foto inválida.',
    chat_empty: 'Escreve uma mensagem.',
    chat_no_phone: 'Ainda não tens um telefone no teu perfil (Definições › Conta).',
    chat_not_found: 'Conversa não encontrada.',
    report_rate_limit: 'Já fizeste muitas denúncias hoje.',
    // 14/12/2026: conversas com prestadores
    chat_photo_wait_provider: 'Podes enviar fotos depois de o prestador te responder.',
    chat_provider_not_found: 'Este prestador já não está disponível.',
    chat_provider_to_provider: 'Contas de prestador não enviam mensagens a outros prestadores.',
    chat_own_profile: 'É o teu próprio perfil.',
    // 15/12/2026: conversas entre donos
    chat_photo_wait_other: 'Podes enviar fotos depois de a outra pessoa te responder.',
    chat_request_limit: 'Já enviaste 5 pedidos de conversa hoje. Tenta amanhã.',
    chat_request_expired: 'Este pedido já não está disponível.',
    chat_request_not_found: 'Este pedido já não está disponível.',
    chat_request_invalid: 'Não foi possível responder ao pedido.',
    // 15/12/2026: conversa com a equipa
    chat_support_block: 'Não é possível bloquear a equipa. Podes silenciar os avisos desta conversa (⋮ › Silenciar avisos).',
    // 17/12/2026: documentos PDF nas conversas
    chat_file_invalid: 'Este documento não pôde ser enviado. Só PDF.',
    chat_file_too_big: 'O documento tem mais de 10 MB.',
    chat_file_limit: 'Limite de 5 documentos por hora nesta conversa.',
  };
  function _chatErr(r) {
    if (r && r.error) {
      var key = Object.keys(CHAT_ERRORS).filter(function(k) { return String(r.error.message || '').indexOf(k) >= 0; })[0];
      if (key) r.error.message = CHAT_ERRORS[key];
    }
    return r;
  }
  async function chatStart(alertId, lat, lng) {
    if (!getUser()) return { data: null, error: { message: 'Não autenticado.' } };
    return _chatErr(await _db('POST', 'rpc/chat_start', null, { p_alert: alertId, p_lat: lat == null ? null : lat, p_lng: lng == null ? null : lng }));
  }
  // 14/12/2026: o dono começa uma conversa com um prestador (migração 20261214200000)
  async function chatStartProvider(providerId) {
    if (!getUser()) return { data: null, error: { message: 'Não autenticado.' } };
    return _chatErr(await _db('POST', 'rpc/chat_start_provider', null, { p_provider: providerId }));
  }
  // 15/12/2026: conversas entre donos (migração 20261215150000)
  async function chatRequestState(userId) {
    if (!getUser()) return { data: null, error: { message: 'Não autenticado.' } };
    return _chatErr(await _db('POST', 'rpc/chat_request_state', null, { p_to: userId }));
  }
  async function chatRequestSend(userId) {
    if (!getUser()) return { data: null, error: { message: 'Não autenticado.' } };
    return _chatErr(await _db('POST', 'rpc/chat_request_send', null, { p_to: userId }));
  }
  // 22/12/2026: conversas do Card ID (quem encontrou um pet do dono) — migração 20261222140000
  var CARD_ERRORS = { closed: 'Esta conversa já está fechada.', bad_body: 'Escreve uma mensagem (até 1000 caracteres).', rate_limited: 'Já enviaste muitas mensagens hoje. Tenta amanhã.', not_found: 'Conversa não encontrada.' };
  async function _cardRpc(fn, body) {
    if (!getUser()) return { data: null, error: { message: 'Não autenticado.' } };
    var r = await _db('POST', 'rpc/' + fn, null, body || {});
    if (r.error) return { data: null, error: { message: 'Não foi possível concluir agora.' } };
    var d = r.data;
    if (d && d.status && d.status !== 'ok') return { data: null, error: { message: CARD_ERRORS[d.status] || 'Não foi possível concluir agora.', code: d.status } };
    return { data: d, error: null };
  }
  async function cardThreadsMine() { return _cardRpc('card_threads_mine'); }
  async function cardThread(id) { return _cardRpc('card_thread_owner_get', { p_thread: id }); }
  async function cardThreadPost(id, body) { return _cardRpc('card_thread_owner_post', { p_thread: id, p_body: body || '' }); }
  async function cardThreadClose(id) { return _cardRpc('card_thread_owner_close', { p_thread: id }); }

  async function chatRequestsIncoming() {
    if (!getUser()) return { data: [], error: null };
    return _db('POST', 'rpc/chat_requests_incoming', null, {});
  }
  async function chatRequestRespond(requestId, action) {
    if (!getUser()) return { data: null, error: { message: 'Não autenticado.' } };
    return _chatErr(await _db('POST', 'rpc/chat_request_respond', null, { p_req: requestId, p_action: action }));
  }
  async function chatRequestsPref(on) {
    if (!getUser()) return { data: null, error: { message: 'Não autenticado.' } };
    return _db('POST', 'rpc/chat_requests_pref', null, { p_on: (on === true || on === false) ? on : null });
  }
  // 15/12/2026: conversa da equipa (migração 20261215160000)
  async function chatMute(convId, on) {
    if (!getUser()) return { data: null, error: { message: 'Não autenticado.' } };
    return _chatErr(await _db('POST', 'rpc/chat_mute', null, { p_conv: convId, p_on: !!on }));
  }
  async function adminSupportStart(email) {
    if (!getUser()) return { data: null, error: { message: 'Sem sessão.' } };
    return _db('POST', 'rpc/admin_support_start', null, { p_email: email });
  }
  async function adminSupportList() {
    if (!getUser()) return { data: null, error: { message: 'Sem sessão.' } };
    return _db('POST', 'rpc/admin_support_list', null, {});
  }
  async function adminSupportClose(convId) {
    if (!getUser()) return { data: null, error: { message: 'Sem sessão.' } };
    return _db('POST', 'rpc/admin_support_close', null, { p_conv: convId });
  }
  // 15/12/2026: indicar prestador dentro da app (migração 20261215180000)
  async function providerSuggest(o) {
    if (!getUser()) return { data: null, error: { message: 'Não autenticado.' } };
    o = o || {};
    var r = await _db('POST', 'rpc/provider_suggest', null, { p_name: o.name, p_location: o.location, p_service: o.service, p_contact: o.contact || null });
    if (r && r.error && String(r.error.message || '').indexOf('suggest_rate_limit') >= 0) r.error.message = 'Já enviaste muitas indicações hoje. Tenta amanhã.';
    return r;
  }
  async function adminOpenAlerts() {
    if (!getUser()) return { data: null, error: { message: 'Sem sessão.' } };
    return _db('POST', 'rpc/admin_open_alerts', null, {});
  }
  async function adminProviderSuggestions() {
    if (!getUser()) return { data: null, error: { message: 'Sem sessão.' } };
    return _db('POST', 'rpc/admin_provider_suggestions', null, {});
  }
  async function adminProviderSuggestionStatus(id, status) {
    if (!getUser()) return { data: null, error: { message: 'Sem sessão.' } };
    return _db('POST', 'rpc/admin_provider_suggestion_status', null, { p_id: id, p_status: status });
  }
  // 15/12/2026: sugestões com votos (migração 20261215190000)
  function _ideaErr(r) {
    if (r && r.error) {
      var m = String(r.error.message || '');
      if (m.indexOf('idea_vote_limit') >= 0) r.error.message = 'Já usaste os teus 3 votos. Retira um voto para votares noutra ideia.';
      else if (m.indexOf('idea_closed') >= 0) r.error.message = 'Esta ideia já não está em votação.';
    }
    return r;
  }
  async function ideasList() {
    if (!getUser()) return { data: null, error: { message: 'Não autenticado.' } };
    return _db('POST', 'rpc/ideas_list', null, {});
  }
  async function ideaVote(topicId, on) {
    if (!getUser()) return { data: null, error: { message: 'Não autenticado.' } };
    return _ideaErr(await _db('POST', 'rpc/idea_vote', null, { p_topic: topicId, p_on: !!on }));
  }
  async function ideaCredit(topicId, on) {
    if (!getUser()) return { data: null, error: { message: 'Não autenticado.' } };
    return _db('POST', 'rpc/idea_credit', null, { p_topic: topicId, p_on: !!on });
  }
  async function adminIdeas() {
    if (!getUser()) return { data: null, error: { message: 'Sem sessão.' } };
    return _db('POST', 'rpc/admin_ideas', null, {});
  }
  async function adminIdeaSave(o) {
    if (!getUser()) return { data: null, error: { message: 'Sem sessão.' } };
    o = o || {};
    return _db('POST', 'rpc/admin_idea_save', null, {
      p_id: o.id || null, p_title: o.title, p_description: o.description || null, p_category: o.category || 'outros',
      p_species: o.species || 'all', p_region: o.region || null, p_status: o.status || 'voting',
      p_done_version: o.doneVersion || null, p_decline_reason: o.declineReason || null, p_feedback: o.feedback || null,
      p_audience: o.audience || 'owners',
    });
  }
  async function adminIdeaUnlink(feedbackId) {
    if (!getUser()) return { data: null, error: { message: 'Sem sessão.' } };
    return _db('POST', 'rpc/admin_idea_unlink', null, { p_feedback: String(feedbackId) });
  }
  async function adminIdeaDelete(id) {
    if (!getUser()) return { data: null, error: { message: 'Sem sessão.' } };
    return _db('POST', 'rpc/admin_idea_delete', null, { p_id: id });
  }
  // Sugestões: fechar o ciclo
  async function adminFeedbackList(kind) {
    if (!getUser()) return { data: null, error: { message: 'Sem sessão.' } };
    return _db('POST', 'rpc/admin_feedback_list', null, { p_kind: kind || null });
  }
  async function adminFeedbackDone(id, version) {
    if (!getUser()) return { data: null, error: { message: 'Sem sessão.' } };
    return _db('POST', 'rpc/admin_feedback_done', null, { p_id: String(id), p_version: version });
  }
  async function myFeedbackDone() {
    if (!getUser()) return { data: [], error: null };
    return _db('POST', 'rpc/my_feedback_done', null, {});
  }
  async function myFeedbackDoneSeen(id) {
    if (!getUser()) return { data: null, error: null };
    return _db('POST', 'rpc/my_feedback_done_seen', null, { p_id: String(id) });
  }
  async function chatList(alertId) {
    if (!getUser()) return { data: [], error: null };
    return _db('POST', 'rpc/chat_list', null, { p_alert: alertId || null });
  }
  async function chatConversation(convId) {
    if (!getUser()) return { data: null, error: null };
    var r = await _db('POST', 'rpc/chat_list', null, { p_alert: null });
    if (r.error) return r;
    return { data: (r.data || []).filter(function(c) { return c.id === convId; })[0] || null, error: null };
  }
  async function chatMessages(convId, afterId) {
    if (!getUser()) return { data: [], error: null };
    return _db('GET', 'chat_messages', 'conversation_id=eq.' + encodeURIComponent(convId) + (afterId ? '&id=gt.' + afterId : '') + '&select=id,sender_id,kind,body,photo_path,created_at&order=id.asc&limit=300');
  }
  async function chatSend(convId, body, photoPath) {
    if (!getUser()) return { data: null, error: { message: 'Não autenticado.' } };
    return _chatErr(await _db('POST', 'rpc/chat_send', null, { p_conv: convId, p_body: body || null, p_photo_path: photoPath || null }));
  }
  async function chatUploadPhoto(convId, blob) {
    var name = convId + '/' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8) + '.jpg';
    var r = await uploadPhoto('chat-photos', name, blob);
    return r.error ? r : { data: { path: name }, error: null };
  }
  // 17/12/2026: documento PDF da app numa conversa (mesmo bucket privado das fotos; migração 20261217120000)
  async function chatSendFile(convId, blob, fileName) {
    if (!getUser()) return { data: null, error: { message: 'Não autenticado.' } };
    if (!blob || blob.size > 10 * 1024 * 1024) return { data: null, error: { message: 'O documento tem mais de 10 MB.' } };
    var path = convId + '/' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8) + '.pdf';
    var pdf = blob.type === 'application/pdf' ? blob : new Blob([blob], { type: 'application/pdf' });
    var up = await uploadPhoto('chat-photos', path, pdf);
    if (up.error) return up;
    var r = _chatErr(await _db('POST', 'rpc/chat_send_file', null, { p_conv: convId, p_path: path, p_name: String(fileName || 'documento.pdf').slice(0, 120) }));
    if (r.error && /fotos/.test(r.error.message || '')) r.error.message = r.error.message.replace('fotos', 'documentos');
    return r;
  }
  // 17/12/2026: outro dono pelo @ (migração 20261217130000) → { state, user_id, handle, avatar, conv }
  async function chatFindOwner(handle) {
    if (!getUser()) return { data: null, error: { message: 'Não autenticado.' } };
    return _chatErr(await _db('POST', 'rpc/chat_find_owner', null, { p_handle: String(handle || '').slice(0, 40) }));
  }
  // Documento para outro dono sem conversa: pede para conversar e o PDF fica à espera do «aceitar»
  async function chatRequestWithFile(userId, blob, fileName) {
    var me = getUser();
    if (!me) return { data: null, error: { message: 'Não autenticado.' } };
    if (!blob || blob.size > 10 * 1024 * 1024) return { data: null, error: { message: 'O documento tem mais de 10 MB.' } };
    var path = 'pending/' + me.id + '/' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8) + '.pdf';
    var pdf = blob.type === 'application/pdf' ? blob : new Blob([blob], { type: 'application/pdf' });
    var up = await uploadPhoto('chat-photos', path, pdf);
    if (up.error) return up;
    return _chatErr(await _db('POST', 'rpc/chat_request_with_file', null, { p_to: userId, p_path: path, p_name: String(fileName || 'documento.pdf').slice(0, 120) }));
  }
  // 18/12/2026: conta acabada de criar (≤ 15 min, sem uso) passa a prestador — escolha do tipo depois de um login social novo
  async function claimProviderRole() {
    if (!getUser()) return { data: null, error: { message: 'Não autenticado.' } };
    return _db('POST', 'rpc/claim_provider_role', null, {});
  }
  // 17/12/2026: avaliações de donos aos prestadores da Guilda (migração 20261217190000)
  function _revErr(r) {
    if (r && r.error) {
      var m = String(r.error.message || '');
      r.error.message = /review_not_allowed/.test(m) ? 'Só podes avaliar depois de uma marcação concluída com este prestador pela Guilda.'
        : /review_rate_limit/.test(m) ? 'Já fizeste muitas avaliações hoje. Tenta amanhã.'
        : /report_own_content/.test(m) ? 'Não podes denunciar a tua própria avaliação.'
        : /report_rate_limit/.test(m) ? 'Já fizeste muitas denúncias hoje.'
        : 'Não foi possível concluir agora.';
    }
    return r;
  }
  async function reviewState(providerId) { if (!getUser()) return { data: null, error: null }; return _revErr(await _db('POST', 'rpc/review_state', null, { p_provider: providerId })); }
  async function reviewSave(providerId, rating, comment) { if (!getUser()) return { data: null, error: { message: 'Não autenticado.' } }; return _revErr(await _db('POST', 'rpc/review_save', null, { p_provider: providerId, p_rating: +rating, p_comment: comment || null })); }
  async function reviewDelete(providerId) { if (!getUser()) return { data: null, error: null }; return _revErr(await _db('POST', 'rpc/review_delete', null, { p_provider: providerId })); }
  async function providerRatings(ids) { if (!getUser() || !ids || !ids.length) return { data: [], error: null }; return _db('POST', 'rpc/provider_ratings', null, { p_ids: ids }); }
  async function providerReviews(providerId) { if (!getUser()) return { data: null, error: null }; return _revErr(await _db('POST', 'rpc/provider_reviews_list', null, { p_provider: providerId, p_limit: 50 })); }
  async function myReviews() { if (!getUser()) return { data: [], error: null }; return _revErr(await _db('POST', 'rpc/my_reviews_written', null, {})); }
  async function reviewReport(id, reason, details) { if (!getUser()) return { data: null, error: null }; return _revErr(await _db('POST', 'rpc/review_report', null, { p_review: id, p_reason: reason, p_details: details || null })); }
  // 17/12/2026: o dono aceita (true) ou recusa (false) a nova hora proposta pelo prestador da Guilda
  async function ownerApptProposal(id, accept) {
    if (!getUser()) return { data: null, error: { message: 'Não autenticado.' } };
    var r = await _db('POST', 'rpc/owner_appt_proposal', null, { p_id: String(id), p_accept: !!accept });
    if (r.error) {
      var m = String(r.error.message || '');
      r.error.message = /appt_expired/.test(m) ? 'A proposta já expirou.' : /appt_no_proposal/.test(m) ? 'Esta proposta já não está activa.' : 'Não foi possível responder agora.';
    }
    return r;
  }
  async function chatPhotoUrl(path) { return getSignedPhotoUrl('chat-photos', path, 3600); }
  async function chatSharePhone(convId) { return _chatErr(await _db('POST', 'rpc/chat_share_phone', null, { p_conv: convId })); }
  async function chatMarkRead(convId) { return _db('POST', 'rpc/chat_mark_read', null, { p_conv: convId }); }
  async function chatUnreadCount() {
    if (!getUser()) return { data: 0, error: null };
    return _db('POST', 'rpc/chat_unread_count', null, {});
  }
  async function chatBlock(convId) { return _chatErr(await _db('POST', 'rpc/chat_block', null, { p_conv: convId })); }
  async function chatReport(convId, reason, details) {
    return _chatErr(await _db('POST', 'rpc/chat_report', null, { p_conv: convId, p_reason: reason, p_details: details || null }));
  }
  async function adminConversationMessages(convId) { return _db('POST', 'rpc/admin_conversation_messages', null, { p_conv: convId }); }
  async function adminConversationDecide(convId, action, reason) {
    return _db('POST', 'rpc/admin_conversation_decide', null, { p_conv: convId, p_action: action, p_reason: reason || null });
  }

  // ── Premium oferecido de boas-vindas (06/12/2026) — migração 20261206120000 ──
  async function welcomeTrialStatus() {
    if (!getUser()) return { data: null, error: null };
    return _db('POST', 'rpc/my_welcome_trial', null, {});
  }
  async function welcomeTrialSeen(which) {
    if (!getUser()) return { data: null, error: null };
    return _db('POST', 'rpc/welcome_trial_seen', null, { p_which: which });
  }
  // Versões da app (super-admin) e registo da versão desta instalação
  async function reportAppVersion(code, name) {
    if (!getUser() || !code) return { data: null, error: null };
    return _db('POST', 'rpc/report_app_version', null, { p_code: code, p_name: name || null });
  }
  // 23/12/2026: só o nome do concelho (região + nome oficial), para os totais de donos activos por concelho
  // (Termos dos prestadores 16.7; Privacidade do Dono 2.11). O servidor ignora contas que não são de dono.
  async function reportOwnerConcelho(region, name) {
    if (!getUser() || !region || !name) return { data: null, error: null };
    return _db('POST', 'rpc/report_owner_concelho', null, { p_region: String(region), p_concelho: String(name) });
  }
  // 23/12/2026: painel «Planos e Fundadores» (migrações 20261223160000–20261223180000)
  async function adminFoundersOverview() {
    if (!getUser()) return { data: null, error: null };
    return _db('POST', 'rpc/admin_founders_overview', null, {});
  }
  async function adminOpsAlertResolve(id) {
    if (!getUser()) return { data: null, error: null };
    return _db('POST', 'rpc/admin_ops_alert_resolve', null, { p_id: Number(id) });
  }
  async function adminSetDate(key, at) {
    if (!getUser()) return { data: null, error: null };
    return _db('POST', 'rpc/admin_set_date', null, { p_key: String(key), p_at: at || null });
  }
  async function adminTermsNotices() {
    if (!getUser()) return { data: null, error: null };
    return _db('POST', 'rpc/admin_terms_notices', null, {});
  }
  async function adminTermsPublish(doc, version, summary, effectiveAt, priceChange) {
    if (!getUser()) return { data: null, error: null };
    return _db('POST', 'rpc/admin_terms_publish', null, { p_doc: doc, p_version: version, p_summary: summary, p_effective_at: effectiveAt, p_price_change: !!priceChange });
  }
  // 23/12/2026: Regras da comunidade (migração 20261223220000)
  async function rulesMine() { if (!getUser()) return { data: null, error: null }; return _db('POST', 'rpc/rules_mine', null, {}); }
  async function rulesJustify(id, text) { if (!getUser()) return { data: null, error: null }; return _db('POST', 'rpc/rules_justify', null, { p_event: Number(id), p_text: String(text || '') }); }
  async function rulesContest(id, text) { if (!getUser()) return { data: null, error: null }; return _db('POST', 'rpc/rules_contest', null, { p_event: Number(id), p_text: String(text || '') }); }
  async function reportProviderNoShow(apptId) { if (!getUser()) return { data: null, error: null }; return _db('POST', 'rpc/owner_report_provider_no_show', null, { p_appt: String(apptId) }); }
  async function adminRulesCases() { if (!getUser()) return { data: null, error: null }; return _db('POST', 'rpc/admin_rules_cases', null, {}); }
  async function adminRulesResolve(id, uphold, note) { if (!getUser()) return { data: null, error: null }; return _db('POST', 'rpc/admin_rules_resolve', null, { p_event: Number(id), p_uphold: !!uphold, p_note: String(note || '') }); }
  async function adminRulesCaseDecide(id, days, note) { if (!getUser()) return { data: null, error: null }; return _db('POST', 'rpc/admin_rules_case_decide', null, { p_measure: Number(id), p_suspend_days: Number(days) || 0, p_note: String(note || '') }); }
  async function adminRulesEvent(userId, kind, note) { if (!getUser()) return { data: null, error: null }; return _db('POST', 'rpc/admin_rules_event', null, { p_user: String(userId), p_kind: kind, p_note: String(note || '') }); }
  // 23/12/2026: Destaque — bloco «Patrocinado» por cima da lista da Pesquisa (migração 20261223260000)
  async function destaqueForSearch(region, concelho, category) {
    if (!getUser() || !region || !concelho || !category) return { data: [], error: null };
    return _db('POST', 'rpc/destaque_for_search', null, { p_region: String(region), p_concelho: String(concelho), p_category: String(category) });
  }
  async function destaqueTap(providerId) { if (!getUser()) return { data: null, error: null }; return _db('POST', 'rpc/destaque_tap', null, { p_provider: String(providerId) }); }
  // 24/12/2026: pedidos feitos no site (testar / avisar) — migração 20261224140000
  async function adminSiteRequests(status) { if (!getUser()) return { data: null, error: null }; return _db('POST', 'rpc/admin_site_requests', null, { p_status: status || null }); }
  async function adminSiteRequestDecide(id, status, note) { if (!getUser()) return { data: null, error: null }; return _db('POST', 'rpc/admin_site_request_decide', null, { p_id: Number(id), p_status: status, p_note: note || null }); }
  async function adminSiteRequestsPurgeAdded() { if (!getUser()) return { data: null, error: null }; return _db('POST', 'rpc/admin_site_requests_purge_added', null, {}); }
  async function adminAppVersions() {
    if (!getUser()) return { data: null, error: null };
    return _db('POST', 'rpc/admin_app_versions', null, {});
  }
  // Estatísticas de utilização (15/12/2026) — só com consentimento; totais, sem a conta.
  async function usageTrack(counts, versionCode) {
    if (!getUser() || !counts) return { data: null, error: null };
    return _db('POST', 'rpc/usage_track', null, { p_counts: counts, p_version: versionCode || 0 });
  }
  async function adminUsage(days, versionCode) {
    if (!getUser()) return { data: null, error: { message: 'Sem sessão.' } };
    return _db('POST', 'rpc/admin_usage', null, { p_days: days || 30, p_version: versionCode || null });
  }
  // Avisos direccionados (15/12/2026) — app_announcements.
  async function myAnnouncements() {
    if (!getUser()) return { data: [], error: null };
    return _db('POST', 'rpc/my_announcements', null, {});
  }
  async function adminAnnouncements() {
    if (!getUser()) return { data: null, error: { message: 'Sem sessão.' } };
    return _db('POST', 'rpc/admin_announcements', null, {});
  }
  async function adminAnnouncementReach(audience, kind) {
    if (!getUser()) return { data: null, error: { message: 'Sem sessão.' } };
    return _db('POST', 'rpc/admin_announcement_reach', null, { p_audience: audience, p_kind: kind });
  }
  async function adminAnnouncementSave(a) {
    if (!getUser()) return { data: null, error: { message: 'Sem sessão.' } };
    a = a || {};
    return _db('POST', 'rpc/admin_announcement_save', null, {
      p_id: a.id || null, p_kind: a.kind, p_audience: a.audience, p_title: a.title, p_body: a.body,
      p_cta_route: a.ctaRoute || null, p_cta_label: a.ctaLabel || null,
      p_starts: a.startsAt || null, p_ends: a.endsAt, p_push: !!a.push,
    });
  }
  async function adminAnnouncementArchive(id) {
    if (!getUser()) return { data: null, error: { message: 'Sem sessão.' } };
    return _db('POST', 'rpc/admin_announcement_archive', null, { p_id: id });
  }
  async function adminAnnouncementPush(id) {
    if (!getUser()) return { data: null, error: { message: 'Sem sessão.' } };
    return _db('POST', 'rpc/admin_announcement_push', null, { p_id: id });
  }
  // Assinaturas das versões (15/12/2026) — app_releases.
  // Versões com build entre fromCode e toCode (inclusive), da mais antiga para a mais nova.
  async function appReleases(fromCode, toCode) {
    if (!getUser()) return { data: null, error: { message: 'Sem sessão.' } };
    var a = parseInt(fromCode, 10) || 1, b = parseInt(toCode, 10) || a;
    return _db('GET', 'app_releases', 'version_code=gte.' + a + '&version_code=lte.' + b + '&select=*&order=version_code.asc');
  }
  async function adminUpsertAppRelease(rel) {
    if (!getUser()) return { data: null, error: { message: 'Sem sessão.' } };
    rel = rel || {};
    return _db('POST', 'rpc/admin_upsert_app_release', null, {
      p_code: rel.code, p_name: rel.name, p_from: rel.from,
      p_days: rel.days == null ? 20 : rel.days, p_critical: !!rel.critical,
    });
  }
  async function adminDeleteAppRelease(code) {
    if (!getUser()) return { data: null, error: { message: 'Sem sessão.' } };
    return _db('POST', 'rpc/admin_delete_app_release', null, { p_code: code });
  }
  async function adminPushUpdate(userIds) {
    if (!getUser()) return { data: null, error: { message: 'Sem sessão.' } };
    return _db('POST', 'rpc/admin_push_update', null, { p_users: userIds || [] });
  }
  async function adminPushOutdated(minDays) {
    if (!getUser()) return { data: null, error: { message: 'Sem sessão.' } };
    return _db('POST', 'rpc/admin_push_outdated', null, { p_min_days: minDays == null ? 7 : minDays });
  }

  async function adminHealth() {
    if (!getUser()) return { data: null, error: null };
    return _db('POST', 'rpc/admin_health', null, {});
  }

  // ── Notificações push (02/12/2026) — migração 20261202120000 ──────────
  async function registerPushToken(token) {
    var me = getUser();
    if (!me || !token) return { data: null, error: { message: 'Sem sessão.' } };
    var url = _url + '/rest/v1/push_tokens?on_conflict=token';
    var headers = _headers(true);
    headers['Prefer'] = 'resolution=merge-duplicates,return=minimal';
    try {
      var res = await _fetchWithAuthRetry(url, { method: 'POST', headers: headers,
        body: JSON.stringify({ token: token, user_id: me.id, platform: 'android', updated_at: new Date().toISOString() }) }, true);
      if (res.ok) return { data: true, error: null };
      var why = ''; try { why = (await res.text()).slice(0, 120); } catch (e2) {}
      return { data: null, error: { message: 'Erro ' + res.status + (why ? ' ' + why : '') } };
    } catch (e) { return { data: null, error: { message: 'Sem ligação.' } }; }
  }
  async function unregisterPushToken(token) {
    if (!getUser() || !token) return { data: null, error: null };
    return _db('DELETE', 'push_tokens', 'token=eq.' + encodeURIComponent(token));
  }
  async function fetchPushPrefs() {
    var me = getUser();
    if (!me) return { data: null, error: null };
    var r = await _db('GET', 'push_prefs', 'user_id=eq.' + me.id + '&select=*'); // 05/12/2026: + chat (mensagens)
    if (r.error) return r;
    var row = Array.isArray(r.data) ? r.data[0] : null;
    if (row && row.chat === undefined) row.chat = true;
    if (row && row.news === undefined) row.news = false;
    return { data: row || { lost: true, incident: true, radius_km: 10, chat: true, news: false }, error: null };
  }
  async function savePushPrefs(patch) {
    var me = getUser();
    if (!me) return { data: null, error: { message: 'Sem sessão.' } };
    var url = _url + '/rest/v1/push_prefs?on_conflict=user_id';
    var headers = _headers(true);
    headers['Prefer'] = 'resolution=merge-duplicates,return=minimal';
    try {
      var res = await _fetchWithAuthRetry(url, { method: 'POST', headers: headers,
        body: JSON.stringify(Object.assign({ user_id: me.id }, patch || {})) }, true);
      return res.ok ? { data: true, error: null } : { data: null, error: { message: 'Erro ' + res.status } };
    } catch (e) { return { data: null, error: { message: 'Sem ligação.' } }; }
  }

  async function lostRpc(fn, args) {
    if (['lost_confirm', 'lost_collaborate'].indexOf(fn) < 0) return { data: null, error: { message: 'Função inválida.' } };
    if (!getUser()) return { data: null, error: { message: 'Não autenticado.' } };
    return _db('POST', 'rpc/' + fn, null, args || {});
  }

  /**
   * fetchAppointmentEvents(apptId) — 28/11/2026
   * Histórico de um compromisso (tabela appointment_events, escrita pelo
   * servidor). Só compromissos já gravados (id uuid). → [{ kind, actor, from_date, from_time, to_date, to_time, created_at }]
   */
  async function fetchAppointmentEvents(apptId) {
    if (!apptId || !/^[0-9a-f-]{36}$/i.test(String(apptId))) return { data: [], error: null };
    var r = await _db('GET', 'appointment_events', 'appointment_id=eq.' + apptId + '&select=kind,actor,from_date,from_time,to_date,to_time,created_at&order=created_at.asc');
    if (r.error) return { data: [], error: r.error };
    return { data: Array.isArray(r.data) ? r.data : [], error: null };
  }

  /**
   * deleteAppointment(apptId)
   */
  async function deleteAppointment(apptId) {
    var user = getUser();
    if (!user) return { data: null, error: { message: 'Não autenticado.' } };

    var result = await _db('DELETE', 'appointments', 'id=eq.' + apptId); // RLS: dono ou membro do pet
    if (result.error) return result;

    if (typeof GuildaStore !== 'undefined') GuildaStore.removeAppointment(apptId);
    return { data: true, error: null };
  }

  // 
  // FAVORITES
  // 
  // Tabela de junção simples (owner_id, provider_id) — padrão standard de
  // mercado para "saved items" (Airbnb wishlists, Google Maps saved places,
  // etc). provider_id é texto livre, não FK — ainda não existe tabela
  // `providers` na Supabase (os providers vêm de fora: Google Places / mock).
  // provider_snapshot guarda um retrato leve (nome/ícone/categoria/foto) para
  // não depender de rechamar a fonte externa só para listar favoritos.
  // Ver SQL de criação da tabela entregue ao Flavio antes desta alteração.

  /**
   * fetchFavorites()
   * Lê os favoritos do utilizador e actualiza o cache local (GuildaStore).
   */
  async function fetchFavorites() {
    var user = getUser();
    if (!user) return { data: null, error: { message: 'Não autenticado.' } };

    var result = await _db('GET', 'favorites', 'owner_id=eq.' + user.id + '&select=*&order=created_at.desc');
    if (result.error) return result;

    var rows = Array.isArray(result.data) ? result.data : [];

    if (typeof GuildaStore !== 'undefined') {
      GuildaStore.saveFavorites(rows.map(function (r) { return r.provider_id; }));
      GuildaStore.saveFavoritesData(rows.map(function (r) {
        return Object.assign({ id: r.provider_id }, r.provider_snapshot || {});
      }));
    }

    return { data: rows, error: null };
  }

  /**
   * addFavorite(providerId, snapshot)
   * Marca um provider como favorito. Idempotente — se já existir (unique
   * owner_id+provider_id), a violação 409 é tratada como sucesso.
   */
  async function addFavorite(providerId, snapshot) {
    var user = getUser();
    if (!user) return { data: null, error: { message: 'Não autenticado.' } };
    if (!providerId) return { data: null, error: { message: 'providerId em falta.' } };

    var payload = {
      owner_id:           user.id,
      provider_id:        String(providerId),
      provider_snapshot:  snapshot || null,
    };

    var result = await _db('POST', 'favorites', null, payload);
    if (result.error) {
      // 409 = já favoritado (unique constraint) — não é um erro real aqui
      if (result.error.status === 409) return { data: true, error: null };
      return result;
    }
    return { data: Array.isArray(result.data) ? result.data[0] : result.data, error: null };
  }

  /**
   * removeFavorite(providerId)
   */
  async function removeFavorite(providerId) {
    var user = getUser();
    if (!user) return { data: null, error: { message: 'Não autenticado.' } };
    if (!providerId) return { data: null, error: { message: 'providerId em falta.' } };

    var result = await _db('DELETE', 'favorites', 'owner_id=eq.' + user.id + '&provider_id=eq.' + String(providerId));
    if (result.error) return result;
    return { data: true, error: null };
  }

  // 
  // LEARN — "Aprende com a Guilda" (contagens reais de artigos, 16 Ago 2026)
  // O texto/estrutura dos artigos continua em código (home-owner.html,
  // EDU_ARTICLES) — só o engagement (gostos/partilhas/comentários/vistas)
  // vive aqui. Ver SQL entregue ao Flavio para criar learn_article_stats/
  // learn_article_likes + triggers/RPCs antes de usar isto.
  // 

  /**
   * fetchLearnArticleStats(articleIds)
   * Lê as contagens públicas (likes/shares/comments/views) de uma lista de
   * artigos. Não depende de sessão — leitura pública (RLS: select using true).
   */
  async function fetchLearnArticleStats(articleIds) {
    if (!articleIds || !articleIds.length) return { data: [], error: null };
    var list = articleIds.map(function(id){ return String(id); }).join(',');
    var result = await _db('GET', 'learn_article_stats', 'article_id=in.(' + list + ')&select=*');
    if (result.error) return result;
    return { data: Array.isArray(result.data) ? result.data : [], error: null };
  }

  /**
   * fetchMyLearnArticleLikes()
   * IDs dos artigos que o utilizador actual já gostou — para saber que
   * ícone mostrar (❤️/🤍) sem depender de estado local.
   */
  async function fetchMyLearnArticleLikes() {
    var user = getUser();
    if (!user) return { data: [], error: null };
    var result = await _db('GET', 'learn_article_likes', 'owner_id=eq.' + user.id + '&select=article_id');
    if (result.error) return result;
    var rows = Array.isArray(result.data) ? result.data : [];
    return { data: rows.map(function(r){ return r.article_id; }), error: null };
  }

  /**
   * likeLearnArticle(articleId) / unlikeLearnArticle(articleId)
   * Idempotentes — like duplicado (409, unique owner_id+article_id) e
   * unlike de algo que já não existe não são tratados como erro.
   */
  async function likeLearnArticle(articleId) {
    var user = getUser();
    if (!user) return { data: null, error: { message: 'Não autenticado.' } };
    var result = await _db('POST', 'learn_article_likes', null, { owner_id: user.id, article_id: String(articleId) });
    if (result.error) {
      if (result.error.status === 409) return { data: true, error: null };
      return result;
    }
    return { data: true, error: null };
  }

  // 21/12/2026: comentários nos artigos (migração 20261221190000; desligados na app até ao site)
  var ARTICLE_ERRORS = {
    comment_off: 'Os comentários ainda não estão abertos.', comment_too_short: 'Escreve pelo menos 2 caracteres.', comment_too_long: 'O comentário pode ter até 500 caracteres.',
    comment_rate_limit: 'Estás a comentar muito depressa. Espera uns minutos.', comment_bad_article: 'Este artigo não aceita comentários.',
    report_own_content: 'Não podes denunciar o teu próprio comentário.', report_rate_limit: 'Já fizeste muitas denúncias hoje. Tenta amanhã.',
    report_not_found: 'Este comentário já não existe.'
  };
  async function _artRpc(fn, body) {
    if (!getUser()) return { data: null, error: { message: 'Entra na tua conta para comentar.' } };
    var r = await _db('POST', 'rpc/' + fn, null, body);
    if (r.error) {
      var raw = String(r.error.message || '');
      var k = Object.keys(ARTICLE_ERRORS).filter(function (x) { return raw.indexOf(x) >= 0; })[0];
      r.error = { message: k ? ARTICLE_ERRORS[k] : 'Não foi possível concluir agora.' };
    }
    return r;
  }
  // Interruptores no servidor (app_flags): o super-admin liga/desliga sem nova versão da app
  async function appFlags() { var r = await _db('GET', 'app_flags', 'select=key,enabled,note,updated_at&order=key'); return r.error ? { data: [], error: r.error } : { data: r.data || [], error: null }; }
  async function appFlag(key) { var r = await _db('GET', 'app_flags', 'key=eq.' + encodeURIComponent(key) + '&select=enabled'); return { data: !!(r.data && r.data[0] && r.data[0].enabled), error: r.error || null }; }
  async function adminSetFlag(key, on) { return _db('POST', 'rpc/admin_set_flag', null, { p_key: key, p_enabled: !!on }); }
  async function articleComments(id) { return _artRpc('article_comments_list', { p_article: String(id), p_limit: 50 }); }
  async function articleCommentAdd(id, body) { return _artRpc('article_comment_add', { p_article: String(id), p_body: body || '' }); }
  async function articleCommentDelete(cid) { return _artRpc('article_comment_delete', { p_comment: cid }); }
  async function articleCommentReport(cid, reason) { return _artRpc('article_comment_report', { p_comment: cid, p_reason: reason, p_details: null }); }

  async function unlikeLearnArticle(articleId) {
    var user = getUser();
    if (!user) return { data: null, error: { message: 'Não autenticado.' } };
    var result = await _db('DELETE', 'learn_article_likes', 'owner_id=eq.' + user.id + '&article_id=eq.' + String(articleId));
    if (result.error) return result;
    return { data: true, error: null };
  }

  /**
   * incrementLearnArticleView(articleId) / incrementLearnArticleShare(articleId)
   * RPCs SECURITY DEFINER — incrementam sem precisar de UPDATE directo na
   * tabela de stats. Partilha não é toggle (não há "des-partilhar").
   */
  async function incrementLearnArticleView(articleId) {
    var result = await _request('POST', '/rest/v1/rpc/increment_learn_article_view', { p_article_id: String(articleId) }, true);
    if (result.error) return result;
    return { data: true, error: null };
  }

  async function incrementLearnArticleShare(articleId) {
    var result = await _request('POST', '/rest/v1/rpc/increment_learn_article_share', { p_article_id: String(articleId) }, true);
    if (result.error) return result;
    return { data: true, error: null };
  }

  // 
  // CLINICAL
  // 

  /**
   * fetchClinical(petId)
   * Lê os dados clínicos de um pet.
   */
  async function fetchClinical(petId) {
    var user = getUser();
    if (!user) return { data: null, error: { message: 'Não autenticado.' } };

    var result = await _db('GET', 'clinical', 'pet_id=eq.' + petId + '&select=*'); // RLS: dono ou membro do pet
    if (result.error) return result;

    var clinical = Array.isArray(result.data) ? result.data[0] : result.data;
    return { data: clinical || null, error: null };
  }

  /**
   * saveClinical(petId, data)
   * Cria ou actualiza os dados clínicos de um pet (upsert).
   */
  async function saveClinical(petId, data) {
    if (!petId || String(petId).indexOf('pet_') === 0) {
      return { data: null, error: { message: 'Pet ainda sem id definitivo.' } };
    }
    var user = getUser();
    if (!user) return { data: null, error: { message: 'Não autenticado.' } };

    var payload = Object.assign({}, data, {
      pet_id:     petId,
      owner_id:   user.id,
      updated_at: new Date().toISOString(),
    });

    // Upsert via POST com header de conflito.
    // BUG CORRIGIDO (22/07/2026): faltava on_conflict=pet_id no URL — sem
    // isto, "resolution=merge-duplicates" não sabe contra que constraint
    // verificar o conflito e tenta sempre inserir uma linha nova. Como
    // "clinical" tem pet_id único (uma linha por pet), isso rebentava com
    // "duplicate key value violates unique constraint clinical_pet_id_key"
    // sempre que já existia uma linha para o pet — ou seja, em todas as
    // gravações a partir da segunda.
    var url = _url + '/rest/v1/clinical?on_conflict=pet_id';
    var headers = _headers(true);
    headers['Prefer'] = 'resolution=merge-duplicates,return=representation';

    try {
      var res = await _fetchWithAuthRetry(url, {
        method:  'POST',
        headers: headers,
        body:    JSON.stringify(payload),
      }, true);
      var json = await res.json().catch(function () { return null; });
      if (!res.ok) {
        return { data: null, error: { message: (json && json.message) || 'Erro ' + res.status } };
      }
      var saved = Array.isArray(json) ? json[0] : json;
      if (saved && typeof GuildaStore !== 'undefined') {
        GuildaStore.saveClinicalForPet(petId, saved);
      }
      return { data: saved, error: null };
    } catch (e) {
      return { data: null, error: { message: e.message || 'Erro de rede' } };
    }
  }

  // 
  // PERFIL PÚBLICO — configuração de publicação (bio, toggles, pets visíveis,
  // interesses, cta, banner) — tabela "public_profiles", uma linha por dono.
  // 
  // Distinta da tabela "profiles" (nome/telefone/cidade/plano da conta,
  // gerida por PROFILE_UPDATE) — esta é especificamente a configuração de
  // publicação de profile-owner.html, que até 22/07/2026 nunca chegava à
  // Supabase (só gravava local, no GuildaStore).

  var PUBLIC_PROFILE_FIELD_MAP = {
    showBio:         'show_bio',
    showPets:        'show_pets',
    showInterests:   'show_interests',
    showMilestones:  'show_milestones',
    showTemperament: 'show_temperament',
    showServicos:    'show_servicos',
    bannerStatKeys:  'banner_stat_keys',
    bannerChips:     'banner_chips',
    // 27/11/2026: faltava — a escolha de Marcos nunca era gravada (requer a
    // migração 20261127130000_public_profiles_banner_milestone_keys.sql).
    bannerMilestoneKeys: 'banner_milestone_keys',
  };
  var PUBLIC_PROFILE_SAME_NAME_FIELDS = ['bio', 'pets', 'interests', 'cta'];
  var PUBLIC_PROFILE_REVERSE_FIELD_MAP = (function () {
    var rev = {};
    Object.keys(PUBLIC_PROFILE_FIELD_MAP).forEach(function (camelKey) {
      rev[PUBLIC_PROFILE_FIELD_MAP[camelKey]] = camelKey;
    });
    return rev;
  })();

  function _publicProfileToDbPayload(data) {
    data = data || {};
    var payload = {};
    Object.keys(PUBLIC_PROFILE_FIELD_MAP).forEach(function (camelKey) {
      if (data.hasOwnProperty(camelKey)) payload[PUBLIC_PROFILE_FIELD_MAP[camelKey]] = data[camelKey];
    });
    PUBLIC_PROFILE_SAME_NAME_FIELDS.forEach(function (key) {
      if (data.hasOwnProperty(key)) payload[key] = data[key];
    });
    return payload;
  }

  function _normalizePublicProfileRow(row) {
    if (!row) return row;
    var out = Object.assign({}, row);
    // 28/11/2026: foto pública do dono — só leitura (preenchida por trigger a
    // partir de profiles; nunca enviada por savePublicProfileConfig).
    if (out.hasOwnProperty('avatar_url')) { out.avatarUrl = out.avatar_url; delete out.avatar_url; }
    Object.keys(PUBLIC_PROFILE_REVERSE_FIELD_MAP).forEach(function (snakeKey) {
      if (out.hasOwnProperty(snakeKey)) {
        out[PUBLIC_PROFILE_REVERSE_FIELD_MAP[snakeKey]] = out[snakeKey];
        delete out[snakeKey];
      }
    });
    return out;
  }

  /**
   * fetchPublicProfileConfig(ownerId)
   * Lê a configuração pública de um dono. Recebe ownerId explícito (em vez
   * de usar sempre o utilizador autenticado) porque public-profile.html
   * também é acedido por visitantes anónimos a ver o perfil de outra pessoa.
   */
  async function fetchPublicProfileConfig(ownerId) {
    if (!ownerId) return { data: null, error: { message: 'owner_id em falta.' } };
    var result = await _db('GET', 'public_profiles', 'owner_id=eq.' + ownerId + '&select=*');
    if (result.error) return result;
    var row = Array.isArray(result.data) ? result.data[0] : result.data;
    return { data: row ? _normalizePublicProfileRow(row) : null, error: null };
  }

  /**
   * savePublicProfileConfig(data)
   * Cria ou actualiza a configuração pública do utilizador autenticado (upsert).
   */
  /**
   * updatePublicRegion(region)
   * 27/11/2026 — grava SÓ a região pública do dono (chave de
   * guilda-pt-regions.js: 'norte', 'centro', …) em public_profiles.region.
   * Nunca a cidade nem coordenadas. PATCH (não upsert) de propósito: não cria
   * a linha de quem ainda nunca publicou o perfil (evita perfis públicos com
   * defaults não escolhidos). Devolve data = [] se a linha ainda não existe —
   * o shell volta a tentar depois de PUBLISH_PROFILE. Requer a migração
   * 20261127120000_public_profiles_region.sql.
   */
  var PUBLIC_REGION_KEYS = ['norte', 'centro', 'lisboa', 'alentejo', 'algarve', 'acores', 'madeira'];
  async function updatePublicRegion(region) {
    var user = getUser();
    if (!user) return { data: null, error: { message: 'Não autenticado.' } };
    if (region !== null && PUBLIC_REGION_KEYS.indexOf(region) < 0) {
      return { data: null, error: { message: 'Região inválida: ' + region } };
    }
    return _db('PATCH', 'public_profiles', 'owner_id=eq.' + user.id, {
      region: region,
      updated_at: new Date().toISOString(),
    });
  }

  async function savePublicProfileConfig(data) {
    var user = getUser();
    if (!user) return { data: null, error: { message: 'Não autenticado.' } };

    var payload = Object.assign({}, _publicProfileToDbPayload(data), {
      owner_id:   user.id,
      updated_at: new Date().toISOString(),
    });

    var url = _url + '/rest/v1/public_profiles?on_conflict=owner_id';
    var headers = _headers(true);
    headers['Prefer'] = 'resolution=merge-duplicates,return=representation';

    try {
      var res = await _fetchWithAuthRetry(url, { method: 'POST', headers: headers, body: JSON.stringify(payload) }, true);
      var json = await res.json().catch(function () { return null; });
      if (!res.ok) return { data: null, error: { message: (json && json.message) || 'Erro ' + res.status } };
      var saved = Array.isArray(json) ? json[0] : json;
      return { data: saved ? _normalizePublicProfileRow(saved) : null, error: null };
    } catch (e) {
      return { data: null, error: { message: e.message || 'Erro de rede' } };
    }
  }

  // 
  // PROTOCOLO DE EMERGÊNCIA — ficha da casa (contactos, clínica, nota, opt-ins
  // do extracto, geofence) — tabela "emergency_protocols", uma linha por dono.
  // 
  // Nível conta (owner_id), não por pet — ver protocolo-emergencia-spec.md.
  // Fonte de verdade = remoto; PROTOCOLO_SNAPSHOT em settings-owner.html é só
  // cache de sessão, nunca a origem dos dados.

  var PROTOCOLO_FIELD_MAP = {
    contact2Name:     'contact2_name',
    contact2Relation: 'contact2_relation',
    contact2Phone:    'contact2_phone',
    contact3Name:     'contact3_name',
    contact3Phone:    'contact3_phone',
    clinicName:       'clinic_name',
    clinicPhone:      'clinic_phone',
    optPhoto:         'opt_photo',
    optChip:          'opt_chip',
    optMarks:         'opt_marks',
    optContact:       'opt_contact',
    geoEnabled:       'geo_enabled',
    homeLat:          'home_lat',
    homeLng:          'home_lng',
    homeLabel:        'home_label',
    // 29/11/2026 — requer a migração 20261129120000_emergency_home.sql
    homeRadius:       'home_radius',
    tz:               'home_tz',
    homeSetAt:        'home_set_at',
  };
  var PROTOCOLO_SAME_NAME_FIELDS = ['note'];
  var PROTOCOLO_REVERSE_FIELD_MAP = (function () {
    var rev = {};
    Object.keys(PROTOCOLO_FIELD_MAP).forEach(function (camelKey) {
      rev[PROTOCOLO_FIELD_MAP[camelKey]] = camelKey;
    });
    return rev;
  })();

  function _protocoloToDbPayload(data) {
    data = data || {};
    var payload = {};
    Object.keys(PROTOCOLO_FIELD_MAP).forEach(function (camelKey) {
      if (data.hasOwnProperty(camelKey)) payload[PROTOCOLO_FIELD_MAP[camelKey]] = data[camelKey];
    });
    PROTOCOLO_SAME_NAME_FIELDS.forEach(function (key) {
      if (data.hasOwnProperty(key)) payload[key] = data[key];
    });
    return payload;
  }

  function _normalizeProtocoloRow(row) {
    if (!row) return row;
    var out = Object.assign({}, row);
    Object.keys(PROTOCOLO_REVERSE_FIELD_MAP).forEach(function (snakeKey) {
      if (out.hasOwnProperty(snakeKey)) {
        out[PROTOCOLO_REVERSE_FIELD_MAP[snakeKey]] = out[snakeKey];
        delete out[snakeKey];
      }
    });
    return out;
  }

  /**
   * fetchProtocoloRemote()
   * Lê a ficha de protocolo do utilizador autenticado. Sem parâmetro ownerId
   * (ao contrário de fetchPublicProfileConfig) porque esta tabela nunca é
   * lida por terceiros — só o próprio dono, sempre via getUser().
   */
  async function fetchProtocoloRemote() {
    var user = getUser();
    if (!user) return { data: null, error: { message: 'Não autenticado.' } };
    var result = await _db('GET', 'emergency_protocols', 'owner_id=eq.' + user.id + '&select=*');
    if (result.error) return result;
    var row = Array.isArray(result.data) ? result.data[0] : result.data;
    return { data: row ? _normalizeProtocoloRow(row) : null, error: null };
  }

  /**
   * saveProtocoloRemote(data)
   * Cria ou actualiza a ficha de protocolo do utilizador autenticado (upsert).
   */
  async function saveProtocoloRemote(data) {
    var user = getUser();
    if (!user) return { data: null, error: { message: 'Não autenticado.' } };

    var payload = Object.assign({}, _protocoloToDbPayload(data), {
      owner_id:   user.id,
      updated_at: new Date().toISOString(),
    });

    var url = _url + '/rest/v1/emergency_protocols?on_conflict=owner_id';
    var headers = _headers(true);
    headers['Prefer'] = 'resolution=merge-duplicates,return=representation';

    try {
      var res = await _fetchWithAuthRetry(url, { method: 'POST', headers: headers, body: JSON.stringify(payload) }, true);
      var json = await res.json().catch(function () { return null; });
      if (!res.ok) return { data: null, error: { message: (json && json.message) || 'Erro ' + res.status } };
      var saved = Array.isArray(json) ? json[0] : json;
      return { data: saved ? _normalizeProtocoloRow(saved) : null, error: null };
    } catch (e) {
      return { data: null, error: { message: e.message || 'Erro de rede' } };
    }
  }

  // Feedback / suporte / avaliação — várias linhas por dono (tabela feedback).
  async function saveFeedbackRemote(data) {
    var user = getUser();
    if (!user) return { data: null, error: { message: 'Não autenticado.' } };
    var kind = (data && data.kind) || 'support';
    if (['bug', 'idea', 'support', 'rate'].indexOf(kind) === -1) kind = 'support';
    var payload = {
      owner_id: user.id,
      kind: kind,
      body: (data && (data.text || data.body)) || null,
      mail: (data && data.mail) || null,
      stars: (data && data.stars) ? parseInt(data.stars, 10) : null,
      href: (data && data.href) || null
    };
    // 15/12/2026: sugestões — escolhas do autor (colunas da migração 20261215160000)
    if (kind === 'idea') {
      payload.notify_done = !(data && data.notifyDone === false);
      payload.credit_ok = !!(data && data.creditOk);
    }
    var r = await _db('POST', 'feedback', '', payload);
    // 16/12/2026: limite de 3 sugestões em 7 dias (trigger no servidor)
    if (r && r.error) {
      var lm = String(r.error.message || '').match(/idea_week_limit:([0-9]{2}.[0-9]{2})/);
      if (lm) { r.error.message = 'Já enviaste 3 sugestões nos últimos 7 dias. Podes enviar outra a partir de ' + lm[1] + '. Entretanto, podes votar nas ideias em ☰ › Sugestões.'; r.error.limit = true; }
    }
    return r;
  }

  async function fetchFeedbackRemote() {
    var user = getUser();
    if (!user) return { data: null, error: { message: 'Não autenticado.' } };
    return _db('GET', 'feedback', 'owner_id=eq.' + user.id + '&select=*&order=created_at.desc');
  }

  async function fetchAppConfig(key) {
    var q = 'select=*';
    if (key) q = 'key=eq.' + encodeURIComponent(key) + '&select=*';
    return _db('GET', 'app_config', q);
  }

  /**
   * fetchLinkedAccounts() — 29/11/2026
   * Lê as identidades reais da conta no Supabase (email, google, azure, apple).
   * → { data: [{ provider, email }], error }
   */
  async function fetchLinkedAccounts() {
    if (!getUser()) return { data: [], error: { message: 'Não autenticado.' } };
    var r = await _request('GET', '/auth/v1/user', null, true);
    if (r.error || !r.data) return { data: [], error: r.error || { message: 'Sem resposta.' } };
    var ids = (r.data.identities || []).map(function(id) {
      var d = id.identity_data || {};
      return { provider: id.provider, email: d.email || r.data.email || '' };
    });
    return { data: ids, error: null };
  }

  /**
   * deleteOwnAccount() — 30/11/2026
   * Pede a eliminação da conta à Edge Function account-delete (o Supabase não
   * deixa um utilizador apagar-se a si próprio). A conta fica suspensa 30 dias
   * e depois é apagada de vez (account-purge). Só termina a sessão local se o
   * pedido for aceite — nunca se finge uma eliminação.
   * → { data: { ok, purgeAfter }, error }
   */
  async function deleteOwnAccount() {
    _assertInit();
    if (!isAuthenticated()) return { data: null, error: { message: 'Não autenticado.' } };
    try {
      var res = await _fetchWithAuthRetry(_url + '/functions/v1/account-delete', {
        method:  'POST',
        headers: {
          'Content-Type':  'application/json',
          'apikey':        _anonKey,
          'Authorization': 'Bearer ' + _session.access_token,
        },
        body: JSON.stringify({ source: 'app' }),
      }, true);
      var json = null;
      try { json = await res.json(); } catch (e) { json = null; }
      if (!res.ok || !json || !json.ok) {
        return { data: null, error: { message: (json && json.error) || ('Erro ' + res.status), status: res.status } };
      }
      _persistSession(null);
      return { data: json, error: null };
    } catch (e) {
      return { data: null, error: { message: 'Sem ligação. Verifica a internet e tenta outra vez.', status: 0 } };
    }
  }

  /**
   * Perfil público (30/11/2026) — public_profiles.is_visible (migração
   * 20261130150000): desligado, os outros donos não vêem o perfil nem os pets.
   */
  async function setProfileVisible(on) {
    var user = getUser();
    if (!user) return { data: null, error: { message: 'Não autenticado.' } };
    var url = _url + '/rest/v1/public_profiles?on_conflict=owner_id';
    var headers = _headers(true);
    headers['Prefer'] = 'resolution=merge-duplicates,return=minimal';
    try {
      var res = await _fetchWithAuthRetry(url, {
        method: 'POST', headers: headers,
        body: JSON.stringify({ owner_id: user.id, is_visible: !!on, updated_at: new Date().toISOString() }),
      }, true);
      if (!res.ok) {
        var t = ''; try { t = await res.text(); } catch (e0) {}
        return { data: null, error: { message: t || ('Erro ' + res.status), status: res.status } };
      }
      return { data: !!on, error: null };
    } catch (e) {
      return { data: null, error: { message: 'Sem ligação.' } };
    }
  }
  async function fetchProfileVisible() {
    var user = getUser();
    if (!user) return { data: null, error: { message: 'Não autenticado.' } };
    var r = await _db('GET', 'public_profiles', 'owner_id=eq.' + user.id + '&select=is_visible');
    if (r.error) return r;
    var row = Array.isArray(r.data) ? r.data[0] : null;
    return { data: row ? row.is_visible !== false : true, error: null };
  }

  async function exportOwnData() {
    var user = getUser();
    if (!user) return { data: null, error: { message: 'Não autenticado.' } };
    var uid = user.id;
    var perfil = await _db('GET', 'profiles', 'id=eq.' + uid + '&select=*');
    var pets = await _db('GET', 'pets', 'owner_id=eq.' + uid + '&select=*');
    var agenda = await _db('GET', 'appointments', 'owner_id=eq.' + uid + '&select=*&order=date.desc');
    var favoritos = await _db('GET', 'favorites', 'owner_id=eq.' + uid + '&select=*');
    var protocolo = await _db('GET', 'emergency_protocols', 'owner_id=eq.' + uid + '&select=*');
    var pedidos = await _db('GET', 'feedback', 'owner_id=eq.' + uid + '&select=*');
    return {
      data: {
        perfil: perfil.data || [],
        pets: pets.data || [],
        agenda: agenda.data || [],
        favoritos: favoritos.data || [],
        protocolo: protocolo.data || [],
        pedidos: pedidos.data || [],
        // 30/11/2026: tudo o que a conta tem no servidor (alertas Lost, lembretes,
        // vacinas, documentos, avaliações, subscrição…) — rpc export_my_data
        completo: await (async function() {
          try {
            var all = await _request('POST', '/rest/v1/rpc/export_my_data', {}, true);
            return all && !all.error ? all.data : null;
          } catch (eX) { return null; }
        })(),
        // 05/12/2026: chat 1:1 — conversas e as mensagens que enviei (rpc export_my_chats)
        mensagens: await (async function() {
          try {
            var ch = await _request('POST', '/rest/v1/rpc/export_my_chats', {}, true);
            return ch && !ch.error ? ch.data : null;
          } catch (eC) { return null; }
        })(),
        // 17/12/2026: avaliações de prestadores que escrevi (rpc export_my_reviews)
        avaliacoes: await (async function() {
          try {
            var rv = await _request('POST', '/rest/v1/rpc/export_my_reviews', {}, true);
            return rv && !rv.error ? rv.data : null;
          } catch (eR) { return null; }
        })()
      },
      error: null
    };
  }

  async function changePassword(nextPassword) {
    if (!nextPassword) return { data: null, error: { message: 'Palavra-passe em falta.' } };
    var check = await _request('POST', '/rest/v1/rpc/guilda_password_history', { next_password: nextPassword }, true);
    if (check && check.error && check.error.code !== 'PGRST202') {
      var msg = (check.error.message || '');
      if (msg.indexOf('recente') >= 0 || msg.indexOf('ultima') >= 0) {
        return { data: null, error: { message: 'Não podes repetir uma das últimas 3 senhas.' } };
      }
    }
    var saved = await _request('PUT', '/auth/v1/user', { password: nextPassword }, true);
    return saved;
  }

  async function requestContactChange(kind, value) {
    var body = {};
    if (kind === 'phone') body.phone = value;
    else body.email = value;
    return _request('PUT', '/auth/v1/user', body, true);
  }

  async function verifyContactChange(kind, value, code) {
    var result = await verifyOTP({
      email: kind === 'email' ? value : undefined,
      phone: kind === 'phone' ? value : undefined,
      token: code,
      type: kind === 'phone' ? 'phone_change' : 'email_change'
    });
    if (result.error || kind !== 'email') return result;


    // Força refresh para garantir token válido
    var refreshed = await refreshSession();

    try {
      var userRes = await _request('GET', '/auth/v1/user', null, true);
      var identities = (userRes.data && userRes.data.identities) || [];
      var oldOnes = identities.filter(function(id) {
        return id.provider === 'email' && id.identity_data && id.identity_data.email && /* 29/11/2026: nunca identidades Google/Microsoft/Apple */
               id.identity_data.email.toLowerCase() !== String(value || '').toLowerCase();
      });
      for (var i = 0; i < oldOnes.length; i++) {
        var del = await _request('DELETE', '/auth/v1/user/identities/' + oldOnes[i].identity_id, null, true);
      }
      // Mantém profiles.email alinhado com auth.users
      var uid = userRes.data && userRes.data.id;
      if (uid && value) {
        await _db('PATCH', 'profiles', 'id=eq.' + uid, { email: String(value).toLowerCase() });
      }
    } catch (e) {
      console.warn('[email-change] cleanup failed', e);
    }
    return result;
  }

  async function enrollMfa() {
    if (!isAuthenticated()) return { data: null, error: { message: 'Não autenticado.' } };
    return _request('POST', '/auth/v1/factors', { factor_type: 'totp', friendly_name: 'Guilda Pet' }, true);
  }

  async function verifyMfa(factorId, code) {
    if (!isAuthenticated() || !factorId || !code) return { data: null, error: { message: 'Código em falta.' } };
    var challenge = await _request('POST', '/auth/v1/factors/' + factorId + '/challenge', {}, true);
    if (challenge.error) return challenge;
    var cid = challenge.data && challenge.data.id;
    return _request('POST', '/auth/v1/factors/' + factorId + '/verify', { challenge_id: cid, code: code }, true);
  }

  // 23/12/2026: dois passos (guilda-mfa.js) — pedidos ao Auth com a sessão e gravação da sessão já confirmada (aal2)
  function authRequest(method, path, body) { return _request(method, path, body, true); }
  function accessToken() { return _session && _session.access_token; }
  function adoptAuthSession(d) {
    if (!d || !d.access_token) return;
    if (!d.user && _session) d.user = _session.user;
    _persistSession(d);
  }

  async function reauthenticate(password) {
    var user = getUser();
    if (!user || !user.email || !password) return { data: null, error: { message: 'Dados em falta.' } };
    return _request('POST', '/auth/v1/token?grant_type=password', { email: user.email, password: password }, false);
  }

  // 
  // VACINAS — histórico de doses (tabelas `vaccines` + `vaccine_doses`)
  // 
  // Substitui o array JSONB `clinical.vacinas` (um registo só, sempre
  // sobrescrito) — ver vaccine_history_migration.sql para o desenho e a
  // migração dos dados antigos. `clinical.vacinas` mantém-se por agora,
  // sem uso, para recuo seguro.

  /**
   * fetchVaccines(petId) — lista as vacinas activas (não apagadas) de um pet.
   * Não traz as doses; usar fetchVaccineDoses(vaccineId) por vacina, ou
   * fetchVaccinesWithDoses(petId) para as duas coisas de uma vez.
   */
  async function fetchVaccines(petId) {
    var user = getUser();
    if (!user) return { data: [], error: { message: 'Não autenticado.' } };
    var result = await _db('GET', 'vaccines',
      'pet_id=eq.' + petId + '&deleted_at=is.null&order=name.asc');
    if (result.error) return { data: [], error: result.error };
    return { data: result.data || [], error: null };
  }

  /**
   * fetchVaccineDoses(vaccineId, limit) — últimas N doses de uma vacina,
   * mais recente primeiro. `limit` por omissão 5 (histórico curto no modal).
   */
  async function fetchVaccineDoses(vaccineId, limit) {
    var user = getUser();
    if (!user) return { data: [], error: { message: 'Não autenticado.' } };
    var n = limit || 5;
    var result = await _db('GET', 'vaccine_doses',
      'vaccine_id=eq.' + vaccineId +
      '&deleted_at=is.null&order=dose_date.desc&limit=' + n);
    if (result.error) return { data: [], error: result.error };
    return { data: result.data || [], error: null };
  }

  /**
   * fetchVaccinesWithDoses(petId, dosesPerVaccine) — conveniência: lista de
   * vacinas, cada uma já com o seu array `doses` preenchido. Duas idas à
   * base (vacinas, depois todas as doses de uma vez), não N+1 — a segunda
   * query traz as doses de TODAS as vacinas do pet e agrupa-se em JS.
   */
  async function fetchVaccinesWithDoses(petId, dosesPerVaccine) {
    var vaxResult = await fetchVaccines(petId);
    if (vaxResult.error) return vaxResult;
    var vaccines = vaxResult.data;
    if (!vaccines.length) return { data: [], error: null };

    var user = getUser();
    var result = await _db('GET', 'vaccine_doses',
      'pet_id=eq.' + petId +
      '&deleted_at=is.null&order=dose_date.desc');
    if (result.error) return { data: vaccines.map(function(v){ v.doses = []; return v; }), error: result.error };

    var byVaccine = {};
    (result.data || []).forEach(function (d) {
      (byVaccine[d.vaccine_id] = byVaccine[d.vaccine_id] || []).push(d);
    });
    var n = dosesPerVaccine || 5;
    vaccines.forEach(function (v) {
      v.doses = (byVaccine[v.id] || []).slice(0, n);
    });
    return { data: vaccines, error: null };
  }

  /**
   * addVaccine(petId, {name, next_due}) — cria uma vacina nova (sem doses).
   * Normalmente seguido de addVaccineDose() logo a seguir, para a 1ª dose.
   */
  async function addVaccine(petId, data) {
    var user = getUser();
    if (!user) return { data: null, error: { message: 'Não autenticado.' } };
    var payload = { pet_id: petId, owner_id: user.id, name: data.name, next_due: data.next_due || null };
    var result = await _db('POST', 'vaccines', '', payload);
    if (result.error) return { data: null, error: result.error };
    var row = Array.isArray(result.data) ? result.data[0] : result.data;
    return { data: row, error: null };
  }

  /**
   * addVaccineDose(vaccineId, petId, {dose_date, clinic}) — regista uma
   * "Nova dose" a sério: acrescenta, nunca sobrescreve a anterior.
   * Actualiza também vaccines.next_due se for passado em data.next_due.
   */
  async function addVaccineDose(vaccineId, petId, data) {
    var user = getUser();
    if (!user) return { data: null, error: { message: 'Não autenticado.' } };
    var payload = {
      vaccine_id: vaccineId, pet_id: petId, owner_id: user.id,
      dose_date: data.dose_date, clinic: data.clinic || null, created_by: user.id,
    };
    // Campos do Passaporte Sanitário — opcionais, só entram se fornecidos
    ['manufacturer', 'batch_number', 'titer_value', 'titer_date', 'titer_lab'].forEach(function (k) {
      if (data.hasOwnProperty(k)) payload[k] = data[k];
    });
    var result = await _db('POST', 'vaccine_doses', '', payload);
    if (result.error) return { data: null, error: result.error };

    if (data.next_due !== undefined) {
      await _db('PATCH', 'vaccines', 'id=eq.' + vaccineId,
        { next_due: data.next_due, updated_at: new Date().toISOString() });
    }
    var row = Array.isArray(result.data) ? result.data[0] : result.data;
    return { data: row, error: null };
  }

  /** updateVaccine(vaccineId, {name, next_due}) — corrigir a vacina em si (não uma dose). */
  async function updateVaccine(vaccineId, data) {
    var user = getUser();
    if (!user) return { data: null, error: { message: 'Não autenticado.' } };
    var payload = Object.assign({}, data, { updated_at: new Date().toISOString() });
    var result = await _db('PATCH', 'vaccines', 'id=eq.' + vaccineId, payload);
    return result.error ? { data: null, error: result.error } : { data: true, error: null };
  }

  /** updateVaccineDose(doseId, {dose_date, clinic}) — corrigir uma dose específica (ex: data errada). */
  async function updateVaccineDose(doseId, data) {
    var user = getUser();
    if (!user) return { data: null, error: { message: 'Não autenticado.' } };
    var payload = Object.assign({}, data, { updated_at: new Date().toISOString() });
    var result = await _db('PATCH', 'vaccine_doses', 'id=eq.' + doseId, payload);
    return result.error ? { data: null, error: result.error } : { data: true, error: null };
  }

  /** softDeleteVaccine(vaccineId) — nunca apaga a sério; histórico médico não se apaga. */
  async function softDeleteVaccine(vaccineId) {
    var user = getUser();
    if (!user) return { data: null, error: { message: 'Não autenticado.' } };
    var result = await _db('PATCH', 'vaccines', 'id=eq.' + vaccineId,
      { deleted_at: new Date().toISOString() });
    return result.error ? { data: null, error: result.error } : { data: true, error: null };
  }

  /** softDeleteVaccineDose(doseId) — idem, para corrigir um registo de dose enganado. */
  async function softDeleteVaccineDose(doseId) {
    var user = getUser();
    if (!user) return { data: null, error: { message: 'Não autenticado.' } };
    var result = await _db('PATCH', 'vaccine_doses', 'id=eq.' + doseId,
      { deleted_at: new Date().toISOString() });
    return result.error ? { data: null, error: result.error } : { data: true, error: null };
  }

  // 
  // ANTIPARASITÁRIOS (tabela `antiparasitics`) — Passaporte Sanitário/Relatório Clínico
  // Hora exacta (não só data) por exigência da janela 24h-120h de viagem
  // (Echinococcus multilocularis e afins). Mesmo padrão soft-delete das vacinas.
  // 

  /** fetchAntiparasitics(petId) — histórico, mais recente primeiro. */
  async function fetchAntiparasitics(petId) {
    var result = await _db('GET', 'antiparasitics',
      'pet_id=eq.' + petId + '&deleted_at=is.null&order=applied_at.desc');
    return result;
  }

  /**
   * addAntiparasitic(petId, {product, active_ingredient, target, applied_at,
   * applied_by_vet, next_dose}) — applied_at deve ser um timestamp ISO
   * completo (data+hora), não só a data.
   */
  async function addAntiparasitic(petId, data) {
    var user = getUser();
    if (!user) return { data: null, error: { message: 'Não autenticado.' } };
    var payload = {
      pet_id: petId, owner_id: user.id,
      product: data.product, active_ingredient: data.active_ingredient || null,
      target: data.target || null, applied_at: data.applied_at,
      applied_by_vet: data.applied_by_vet || null, next_dose: data.next_dose || null,
    };
    var result = await _db('POST', 'antiparasitics', '', payload);
    if (result.error) return { data: null, error: result.error };
    var row = Array.isArray(result.data) ? result.data[0] : result.data;
    return { data: row, error: null };
  }

  /** updateAntiparasitic(id, data) */
  async function updateAntiparasitic(id, data) {
    var user = getUser();
    if (!user) return { data: null, error: { message: 'Não autenticado.' } };
    var payload = Object.assign({}, data, { updated_at: new Date().toISOString() });
    var result = await _db('PATCH', 'antiparasitics', 'id=eq.' + id, payload);
    return result.error ? { data: null, error: result.error } : { data: true, error: null };
  }

  /** softDeleteAntiparasitic(id) — nunca apaga a sério; histórico médico não se apaga. */
  async function softDeleteAntiparasitic(id) {
    var user = getUser();
    if (!user) return { data: null, error: { message: 'Não autenticado.' } };
    var result = await _db('PATCH', 'antiparasitics', 'id=eq.' + id,
      { deleted_at: new Date().toISOString() });
    return result.error ? { data: null, error: result.error } : { data: true, error: null };
  }

  // 
  // DOCUMENTOS GERADOS (tabelas `generated_documents` + `document_validations`)
  // Motor de geração de PDFs (Relatório Clínico / Passaporte Sanitário) — ver
  // GUILDA-DOC no backlog. Só o último documento de cada tipo fica em destaque;
  // gerar um novo arquiva o anterior automaticamente (ver createGeneratedDocument).
  // 

  /**
   * createGeneratedDocument(petId, docType, snapshot) — cria um novo
   * documento como 'issued' e arquiva (status='archived') qualquer
   * documento anterior do mesmo pet+tipo que ainda estivesse 'issued'.
   * docType: 'clinical_report' | 'travel_passport'
   */
  async function createGeneratedDocument(petId, docType, snapshot, storagePath) {
    var user = getUser();
    if (!user) return { data: null, error: { message: 'Não autenticado.' } };

    // Arquivar o(s) anterior(es) do mesmo tipo antes de criar o novo — só
    // o último de cada tipo fica "em destaque"; os restantes ficam no
    // Histórico de Documentos, sempre acessíveis (nunca apagados sozinhos).
    await _db('PATCH', 'generated_documents',
      'pet_id=eq.' + petId + '&doc_type=eq.' + docType + '&status=eq.issued',
      { status: 'archived' });

    var payload = {
      pet_id: petId, owner_id: user.id, doc_type: docType,
      snapshot: snapshot, status: 'issued', read_count: 0,
      issued_at: new Date().toISOString(), storage_path: storagePath || null,
    };
    var result = await _db('POST', 'generated_documents', '', payload);
    if (result.error) return { data: null, error: result.error };
    var row = Array.isArray(result.data) ? result.data[0] : result.data;
    return { data: row, error: null };
  }

  /** updateGeneratedDocument(id, data) — ex: gravar storage_path depois do upload do PDF. */
  async function updateGeneratedDocument(id, data) {
    var user = getUser();
    if (!user) return { data: null, error: { message: 'Não autenticado.' } };
    var result = await _db('PATCH', 'generated_documents', 'id=eq.' + id, data);
    return result.error ? { data: null, error: result.error } : { data: true, error: null };
  }

  /** fetchLatestGeneratedDocument(petId, docType) — o que fica em destaque no ecrã. */
  async function fetchLatestGeneratedDocument(petId, docType) {
    var result = await _db('GET', 'generated_documents',
      'pet_id=eq.' + petId + '&doc_type=eq.' + docType + '&status=eq.issued&order=issued_at.desc&limit=1');
    if (result.error) return { data: null, error: result.error };
    var row = Array.isArray(result.data) ? result.data[0] : null;
    return { data: row, error: null };
  }

  /** fetchDocumentHistory(petId, docType) — arquivados, para o "Histórico de Documentos". */
  async function fetchDocumentHistory(petId, docType, limit) {
    var result = await _db('GET', 'generated_documents',
      'pet_id=eq.' + petId + '&doc_type=eq.' + docType + '&status=eq.archived&order=issued_at.desc&limit=' + (limit || 3));
    return result;
  }

  /** deleteGeneratedDocument(id) — remoção a sério, a pedido explícito do dono (não é histórico clínico). */
  async function deleteGeneratedDocument(id) {
    var user = getUser();
    if (!user) return { data: null, error: { message: 'Não autenticado.' } };
    var result = await _db('DELETE', 'generated_documents', 'id=eq.' + id);
    return result.error ? { data: null, error: result.error } : { data: true, error: null };
  }

  /**
   * upsertDocumentValidation(documentId, section, data) — selo de validação
   * profissional, nunca bloqueante. section: 'titer' | 'travel_antiparasitic'.
   * data: {validated_by_vet_name, validated_by_vet_omv, validated_at}.
   */
  async function upsertDocumentValidation(documentId, section, data) {
    var existing = await _db('GET', 'document_validations',
      'document_id=eq.' + documentId + '&section=eq.' + section + '&limit=1');
    if (existing.error) return { data: null, error: existing.error };
    var row = Array.isArray(existing.data) ? existing.data[0] : null;

    var payload = Object.assign({
      document_id: documentId, section: section,
      validated_at: data.validated_at || new Date().toISOString(),
    }, data);

    var result = row
      ? await _db('PATCH', 'document_validations', 'id=eq.' + row.id, payload)
      : await _db('POST', 'document_validations', '', payload);
    if (result.error) return { data: null, error: result.error };
    return { data: true, error: null };
  }

  /** fetchDocumentValidations(documentId) — os dois selos (titer + travel_antiparasitic), se existirem. */
  async function fetchDocumentValidations(documentId) {
    var result = await _db('GET', 'document_validations', 'document_id=eq.' + documentId);
    return result;
  }

  // 
  // STORAGE — UPLOAD DE FOTOS
  // 

  /**
   * getSignedPhotoUrl(bucket, path, expiresIn)
   * Pede ao Storage uma URL temporária assinada para um path privado.
   * Segue a MESMA convenção de fetch directo que uploadPhoto/deletePhoto
   * (não usa _request(), que espera um path relativo e prefixa _url — aqui
   * construímos a URL da mesma forma que as funções vizinhas).
   * Exige que o utilizador esteja autenticado e tenha uma policy de SELECT
   * que cubra este path (ver "Dono lê as próprias fotos do pet" — RLS
   * adicionada em Jul/2026 quando a policy pública do bucket 'pet-photos'
   * foi restringida). expiresIn em segundos (default 3600 = 1h).
   * Retorna { data: { signedUrl }, error }.
   */
  async function getSignedPhotoUrl(bucket, path, expiresIn) {
    _assertInit();
    if (!_session || !_session.access_token) {
      return { data: null, error: { message: 'Não autenticado.' } };
    }
    var signUrl = _url + '/storage/v1/object/sign/' + bucket + '/' + path;
    try {
      var res = await _fetchWithAuthRetry(signUrl, {
        method:  'POST',
        headers: {
          'apikey':        _anonKey,
          'Authorization': 'Bearer ' + _session.access_token,
          'Content-Type':  'application/json',
        },
        body: JSON.stringify({ expiresIn: expiresIn || 3600 }),
      }, true);
      var json = await res.json().catch(function () { return null; });
      if (!res.ok) {
        return { data: null, error: { message: (json && json.message) || 'Erro ao assinar URL' } };
      }
      // A Supabase devolve um path relativo em signedURL (ex: "/object/sign/...&token=...")
      var signedPath = json && (json.signedUrl || json.signedURL);
      if (!signedPath) return { data: null, error: { message: 'Resposta inesperada ao assinar URL.' } };
      var full = signedPath.indexOf('http') === 0 ? signedPath : (_url + '/storage/v1' + signedPath);
      return { data: { signedUrl: full }, error: null };
    } catch (e) {
      return { data: null, error: { message: e.message || 'Erro de rede ao assinar URL' } };
    }
  }

  /**
   * resolvePhotoUrls(items)
   * items: [{ path, bucket, expiresIn }] — bucket default 'pet-photos'.
   * Pede todas as signed URLs em paralelo. Cada falha individual não chumba
   * as restantes — vem marcada com error:true nesse item específico, para
   * quem chama poder decidir o fallback (ex: manter a URL pública antiga
   * ainda gravada em photo.url, enquanto a policy pública não for removida).
   * Retorna array na MESMA ordem/tamanho de items.
   */
  async function resolvePhotoUrls(items) {
    return Promise.all((items || []).map(async function(it) {
      if (!it || !it.path) return { signedUrl: null, error: true };
      var r = await getSignedPhotoUrl(it.bucket || 'pet-photos', it.path, it.expiresIn);
      return r.error ? { signedUrl: null, error: true } : { signedUrl: r.data.signedUrl, error: false };
    }));
  }

  /**
   * uploadPhoto(bucket, path, file)
   * Faz upload de uma foto para o Supabase Storage.
   *
   * bucket: 'pet-photos' | 'user-avatars'
   * path:   caminho dentro do bucket (ex: 'owner_id/pet_id/photo.jpg')
   * file:   File | Blob
   *
   * Retorna { data: { publicUrl }, error }.
   */
  async function uploadPhoto(bucket, path, file) {
    _assertInit();

    var uploadUrl = _url + '/storage/v1/object/' + bucket + '/' + path;
    var headers = {
      'apikey':        _anonKey,
      'Authorization': 'Bearer ' + ((_session && _session.access_token) || _anonKey),
      'Content-Type':  file.type || 'image/jpeg',
    };

    try {
      var res = await _fetchWithAuthRetry(uploadUrl, {
        method:  'POST',
        headers: headers,
        body:    file,
      }, true);
      var json = await res.json().catch(function () { return null; });
      if (!res.ok) {
        return { data: null, error: { message: (json && json.message) || 'Erro no upload' } };
      }

      // Construir URL pública
      var publicUrl = _url + '/storage/v1/object/public/' + bucket + '/' + path;
      return { data: { publicUrl: publicUrl, path: path }, error: null };
    } catch (e) {
      return { data: null, error: { message: e.message || 'Erro de rede no upload' } };
    }
  }

  /**
   * deletePhoto(bucket, path)
   * Remove uma foto do Storage.
   */
  async function deletePhoto(bucket, path) {
    _assertInit();
    var deleteUrl = _url + '/storage/v1/object/' + bucket + '/' + path;
    try {
      var res = await _fetchWithAuthRetry(deleteUrl, {
        method:  'DELETE',
        headers: {
          'apikey':        _anonKey,
          'Authorization': 'Bearer ' + ((_session && _session.access_token) || _anonKey),
        },
      }, true);
      if (!res.ok) {
        var json = await res.json().catch(function () { return null; });
        return { data: null, error: { message: (json && json.message) || 'Erro ao eliminar foto' } };
      }
      return { data: true, error: null };
    } catch (e) {
      return { data: null, error: { message: e.message || 'Erro de rede' } };
    }
  }

  //
  // FOTO DO DONO (28/11/2026) — bucket 'user-avatars', pasta <uid>/.
  // Nome novo a cada troca (avatar-<timestamp>.jpg): evita cache antiga e não
  // precisa de política de UPDATE no bucket. A foto antiga só é apagada
  // DEPOIS de profiles.avatar_url apontar para a nova — nunca fica sem foto
  // por uma falha a meio. Requer a migração 20261128120000_owner_avatar.sql.
  //

  var AVATAR_BUCKET = 'user-avatars';

  function _avatarPathFromUrl(url, userId) {
    if (!url) return null;
    var marker = '/storage/v1/object/public/' + AVATAR_BUCKET + '/';
    var i = String(url).indexOf(marker);
    if (i < 0) return null;
    var path = String(url).slice(i + marker.length).split('?')[0];
    // Só apaga ficheiros da pasta do próprio dono.
    return path.indexOf(String(userId) + '/') === 0 ? path : null;
  }

  function _rememberAvatar(url, status) {
    if (typeof GuildaStore !== 'undefined' && GuildaStore.saveProfile) {
      try { GuildaStore.saveProfile({ avatarUrl: url, avatarStatus: status }); } catch (e) {}
    }
  }

  /**
   * uploadOwnerAvatar(blob, previousUrl)
   * Envia a foto (já recortada, JPEG) e grava-a em profiles.avatar_url.
   * Retorna { data: { avatarUrl, avatarStatus }, error }.
   */
  async function uploadOwnerAvatar(blob, previousUrl) {
    var user = getUser();
    if (!user) return { data: null, error: { message: 'Não autenticado.', code: 'no_session' } };
    if (!blob) return { data: null, error: { message: 'Sem imagem.' } };

    var path = user.id + '/avatar-' + Date.now() + '.jpg';
    var up = await uploadPhoto(AVATAR_BUCKET, path, blob);
    if (up.error) return { data: null, error: up.error };

    var url = up.data.publicUrl;
    var saved = await _db('PATCH', 'profiles', 'id=eq.' + user.id, {
      avatar_url: url,
      updated_at: new Date().toISOString(),
    });
    if (saved.error) {
      deletePhoto(AVATAR_BUCKET, path).catch(function () {}); // não deixar ficheiros órfãos
      return { data: null, error: saved.error };
    }
    var row = Array.isArray(saved.data) ? saved.data[0] : saved.data;
    var status = (row && row.avatar_status) || 'approved';

    var oldPath = _avatarPathFromUrl(previousUrl, user.id);
    if (oldPath && oldPath !== path) deletePhoto(AVATAR_BUCKET, oldPath).catch(function () {});

    _rememberAvatar(url, status);
    return { data: { avatarUrl: url, avatarStatus: status }, error: null };
  }

  /**
   * removeOwnerAvatar(currentUrl)
   * Remove a foto: limpa profiles.avatar_url e apaga o ficheiro.
   */
  async function removeOwnerAvatar(currentUrl) {
    var user = getUser();
    if (!user) return { data: null, error: { message: 'Não autenticado.', code: 'no_session' } };
    var saved = await _db('PATCH', 'profiles', 'id=eq.' + user.id, {
      avatar_url: null,
      updated_at: new Date().toISOString(),
    });
    if (saved.error) return { data: null, error: saved.error };
    var oldPath = _avatarPathFromUrl(currentUrl, user.id);
    if (oldPath) deletePhoto(AVATAR_BUCKET, oldPath).catch(function () {});
    _rememberAvatar(null, null);
    return { data: true, error: null };
  }

  //
  // SYNC — PUSH (delta sync GuildaStore ↔ Supabase, Jul/2026)
  // 

  /**
   * pushDirtyPets()
   * Envia ao Supabase todos os pets marcados _dirty (edições locais ainda
   * não confirmadas no servidor) — sequencial, não em paralelo: savePet()
   * já actualiza o GuildaStore a cada chamada, paralelizar arriscaria dois
   * upserts a pisarem-se um ao outro no mesmo localStorage.
   * Retorna { ok, sent, errors }.
   */
  async function pushDirtyPets() {
    if (typeof GuildaStore === 'undefined') return { ok: true, sent: 0, errors: [] };
    var dirty = GuildaStore.getDirtyPets();
    var errors = [];
    for (var i = 0; i < dirty.length; i++) {
      var r = await savePet(dirty[i]);
      if (r.error) errors.push('pet[' + dirty[i].id + ']: ' + r.error.message);
    }
    return { ok: errors.length === 0, sent: dirty.length, errors: errors };
  }

  /**
   * pushDirtyAppointments()
   * Mesmo padrão de pushDirtyPets(), para appointments.
   */
  async function pushDirtyAppointments() {
    if (typeof GuildaStore === 'undefined') return { ok: true, sent: 0, errors: [] };
    var dirty = GuildaStore.getDirtyAppointments();
    var errors = [];
    for (var i = 0; i < dirty.length; i++) {
      var r = await saveAppointment(dirty[i]);
      if (r.error) errors.push('appt[' + dirty[i].id + ']: ' + r.error.message);
    }
    return { ok: errors.length === 0, sent: dirty.length, errors: errors };
  }

  // 
  // SINCRONIZAÇÃO COMPLETA
  // 

  /**
   * syncAll()
   * Sincroniza todos os dados do utilizador autenticado com o GuildaStore.
   * Chamar após login ou ao arrancar a app com sessão existente.
   * Retorna { ok: true } ou { ok: false, errors: [...] }.
   *
   * ORDEM (Jul/2026 — delta sync): push ANTES de pull. Se um pet/appointment
   * local _dirty for puxado antes de ser enviado, a protecção isPull do
   * GuildaStore ignora esse pull para ele — o push a seguir seria redundante
   * mas inofensivo. Fazer push primeiro evita esse desperdício e garante que
   * o pull already vê o estado mais recente que este dispositivo enviou.
   */
  async function syncAll() {
    if (!isAuthenticated()) {
      return { ok: false, errors: ['Não autenticado.'] };
    }

    var errors = [];

    var [pushPetsResult, pushApptsResult, pushRemsResult] = await Promise.all([
      pushDirtyPets(),
      pushDirtyAppointments(),
      pushReminders(),
    ]);
    if (pushPetsResult.errors.length)  errors = errors.concat(pushPetsResult.errors);
    if (pushApptsResult.errors.length) errors = errors.concat(pushApptsResult.errors);
    if (pushRemsResult.errors && pushRemsResult.errors.length) errors = errors.concat(pushRemsResult.errors);

    var [profileResult, petsResult, apptsResult, favsResult, remsResult] = await Promise.all([
      fetchProfile(),
      fetchPets(),
      fetchAppointments(),
      fetchFavorites(),
      fetchReminders(),
    ]);

    if (profileResult.error) errors.push('profile: ' + profileResult.error.message);
    if (petsResult.error)    errors.push('pets: '    + petsResult.error.message);
    if (apptsResult.error)   errors.push('appts: '   + apptsResult.error.message);
    if (favsResult.error)    errors.push('favorites: ' + favsResult.error.message);
    if (remsResult.error)    errors.push('reminders: ' + remsResult.error.message);

    // Sincronizar dados clínicos para cada pet.
    // IMPORTANTE (delta sync, Jul/2026): petsResult.data é agora só o DELTA
    // (pets alterados desde o último pull), não a colecção completa — usar
    // isso aqui deixaria de sincronizar dados clínicos de pets sem
    // alterações recentes no registo do pet em si (mas com alterações no
    // clinical, ex: vacina nova). Por isso usa-se sempre GuildaStore.
    // getPetsArray(), que reflecte o estado local completo e actualizado
    // (pull delta já fez merge acima).
    var allLocalPets = (typeof GuildaStore !== 'undefined') ? GuildaStore.getPetsArray() : (petsResult.data || []);

    // 22/12/2026: chave do QR do Card ID (pets.card_key, criada pela migração 20261221200000). O pull é por
    // delta e a coluna nova não mexeu em updated_at, por isso os pets já guardados no telemóvel não a traziam:
    // vai-se buscar só a chave dos que não a têm (uma vez) e guarda-se sem marcar o pet como alterado.
    try {
      var noKey = allLocalPets.filter(function (p) { return p && /^[0-9a-f-]{36}$/i.test(String(p.id || '')) && !p.card_key; }).map(function (p) { return p.id; });
      if (noKey.length && typeof GuildaStore !== 'undefined') {
        var rk = await _db('GET', 'pets', 'id=in.(' + noKey.join(',') + ')&select=id,card_key');
        if (!rk.error && Array.isArray(rk.data) && rk.data.length) {
          var petsObj = GuildaStore.getPets() || {};
          rk.data.forEach(function (row) { if (row && row.card_key && petsObj[row.id]) petsObj[row.id].card_key = row.card_key; });
          GuildaStore.setPets(petsObj);
          allLocalPets = GuildaStore.getPetsArray();
        }
      }
    } catch (eKey) { console.warn('[SupabaseClient] chave do Card ID:', eKey); }
    if (allLocalPets.length > 0) {
      var clinicalResults = await Promise.all(
        allLocalPets.map(function (pet) { return fetchClinical(pet.id); })
      );
      clinicalResults.forEach(function (r, i) {
        if (r.error) {
          errors.push('clinical[' + allLocalPets[i].id + ']: ' + r.error.message);
        } else if (r.data && typeof GuildaStore !== 'undefined') {
          GuildaStore.saveClinicalForPet(allLocalPets[i].id, r.data);
        }
      });
    }

    if (errors.length > 0) {
      console.warn('[SupabaseClient] syncAll() com erros:', errors);
    } else {
      console.info('[SupabaseClient] syncAll() concluído com sucesso.');
    }

    return { ok: errors.length === 0, errors: errors };
  }

  // 
  // PLACES — PRESTADORES REAIS VIA GOOGLE PLACES API (New)
  // 

  /**
   * fetchNearbyPlaces({ lat, lng, types, radius })
   * Chama a Edge Function `places-nearby` que actua como proxy seguro para a
   * Google Places API (New). A API key Google nunca é exposta no frontend.
   *
   * types: array de tipos Google (opcional — default cobre todos os contextos)
   *   ['veterinary_care', 'pet_store', 'dog_trainer', 'kennel']
   * radius: raio em metros (default 5000, máx 50000)
   *
   * Retorna { data: [ { id, name, lat, lng, category, rating, totalRatings,
   *                     address, open, phone, photo, types, source } ], error }
   *
   * CORRIGIDO (20 Ago 2026, a pedido do Flavio — ele reparou que a Pet
   * Friendly carrega dados reais e a agenda/busca não, ambas atrás do
   * mesmo mecanismo): esta função fazia um fetch() manual, sem
   * 'Authorization', enquanto fetchPetFriendlyPlaces() (abaixo) já usava
   * _fetchWithAuthRetry() com 'Authorization: Bearer'. Isto viola a regra
   * já documentada em _fetchWithAuthRetry(): "Qualquer novo endpoint que
   * precise de autenticação deve chamar ESTA função em vez de fetch()
   * directamente". Se a Edge Function `places-nearby` exigir um JWT válido
   * (comportamento por omissão do Supabase), um pedido sem 'Authorization'
   * falha com 401 antes de sequer chegar à Google — o que bate certo com
   * o sintoma (agenda cai sempre em mock, busca fica vazia). Alinhado
   * agora byte-a-byte com fetchPetFriendlyPlaces(). NOTA: se isto não
   * resolver por completo, falta confirmar do lado da Google Cloud
   * Console se a Places API (New) está activada/facturada para a chave
   * usada por `places-nearby` especificamente (fora do alcance daqui —
   * não tenho acesso a essa consola nem ao código da própria Edge
   * Function, que corre no servidor, não neste repositório).
   */
  function _geoapifyKey() {
    return (typeof window !== 'undefined' && window.GUILDA_GEOAPIFY_KEY) ? String(window.GUILDA_GEOAPIFY_KEY).trim() : '';
  }

  function _placesProvider() {
    var forced = (typeof window !== 'undefined' && window.GUILDA_PLACES_PROVIDER)
      ? String(window.GUILDA_PLACES_PROVIDER).toLowerCase()
      : '';
    if (forced === 'google' || forced === 'geoapify') return forced;
    return _geoapifyKey() ? 'geoapify' : 'google';
  }

  function _geoapifyCat(types) {
    if (types && types.length) {
      var map = {
        veterinary_care: 'pet.veterinary',
        pet_store: 'pet',
        dog_trainer: 'pet',
        kennel: 'pet',
        vet: 'pet.veterinary',
        petshop: 'pet',
        cuidados: 'pet',
        cuidadores: 'pet',
        hospedagem: 'accommodation',
        adestradores: 'pet'
      };
      return types.map(function(t) { return map[t] || 'pet'; }).join(',');
    }
    return 'pet.veterinary,pet,commercial.pet';
  }

  function _mapGeoapifyFeature(f) {
    var p = (f && f.properties) || {};
    var coords = (f.geometry && f.geometry.coordinates) || [];
    var cats = p.categories || [];
    var blob = (cats.join(' ') + ' ' + (p.name || '')).toLowerCase();
    var cat = 'cuidados';
    if (/veterinar|pet\.veterinary/.test(blob)) cat = 'vet';
    else if (/kennel|shelter|hotel|accommodation|boarding/.test(blob)) cat = 'hospedagem';
    else if (/train|adestr|school|education/.test(blob)) cat = 'adestradores';
    else if (/sitter|walker|passeio|cuidadores/.test(blob)) cat = 'cuidadores';
    else if (/groom|tosqui|banho|beauty|hairdresser/.test(blob)) cat = 'cuidados';
    else if (/pet.?store|commercial\.pet|\bpet\b|animal_boarding/.test(blob)) cat = 'petshop';
    var phone = (p.contact && (p.contact.phone || p.contact.phone_international)) || p.phone || null;
    var site = (p.contact && p.contact.website) || p.website || null;
    var originPf = /dog|pets_allowed|allows.?dog|pet.friendly/i.test(blob)
      || p.dog === 'yes' || (p.facilities && (p.facilities.dog === true || p.facilities.dog === 'yes'));
    return {
      id: p.place_id || ('osm-' + (p.osm_id || '') + '-' + (p.name || 'x')),
      name: p.name || p.address_line1 || 'Local',
      lat: typeof coords[1] === 'number' ? coords[1] : p.lat,
      lng: typeof coords[0] === 'number' ? coords[0] : p.lon,
      cat: cat,
      category: cat,
      rating: p.rating || null,
      totalRatings: p.rating_count || 0,
      address: p.formatted || [p.address_line1, p.address_line2].filter(Boolean).join(', '),
      open: null,
      phone: phone,
      website: site,
      photo: null,
      types: cats,
      source: 'geoapify',
      sponsored: false,
      originPf: !!originPf,
      allowsDogs: originPf ? true : null
    };
  }

  async function _fetchGeoapifyPlaces(opts) {
    var key = _geoapifyKey();
    if (!key) return { data: null, error: { message: 'Sem chave Geoapify.' } };
    var lat = opts.lat;
    var lng = opts.lng;
    var radius = opts.radius || 5000;
    var cats = opts.categories || _geoapifyCat(opts.types);
    var url = 'https://api.geoapify.com/v2/places'
      + '?categories=' + encodeURIComponent(cats)
      + '&filter=circle:' + lng + ',' + lat + ',' + radius
      + '&bias=proximity:' + lng + ',' + lat
      + '&limit=40'
      + '&apiKey=' + encodeURIComponent(key);
    try {
      var res = await fetch(url);
      var json = null;
      try { json = await res.json(); } catch (e1) { json = null; }
      if (!res.ok) {
        return { data: null, error: { message: (json && json.message) || ('Geoapify ' + res.status) } };
      }
      var feats = (json && json.features) || [];
      var mapped = feats.map(_mapGeoapifyFeature);
      if (opts.petFriendly) {
        mapped = mapped.map(function(p) {
          p.allowsDogs = null;
          p.source = 'geoapify';
          return p;
        });
      }
      return { data: mapped, error: null };
    } catch (e) {
      return { data: null, error: { message: e.message || 'Erro Geoapify' } };
    }
  }

  //
  // SUBSCRIÇÕES (27/11/2026) — lado servidor da faturação. A lógica de
  // negócio (produtos, lojas, textos) vive em guilda-billing.js; aqui só o
  // acesso a dados. Escrita SEMPRE via Edge Function billing-verify (a app
  // nunca escreve em subscriptions nem em profiles.plan).
  //

  /** Subscrição mais relevante do utilizador autenticado (ou null). */
  async function fetchMySubscription() {
    var user = getUser();
    if (!user) return { data: null, error: { message: 'Não autenticado.' } };
    var result = await _db('GET', 'subscriptions',
      'owner_id=eq.' + user.id + '&select=id,store,product_id,plan_cycle,status,started_at,current_period_end,auto_renew,updated_at&order=updated_at.desc');
    if (result.error) return result;
    var rows = Array.isArray(result.data) ? result.data : [];
    // Preferir a que dá direito a Premium agora; senão a mais recente.
    var now = Date.now();
    var grants = rows.filter(function (s) {
      var end = s.current_period_end ? Date.parse(s.current_period_end) : null;
      if (s.store === 'manual') return s.status === 'active' && (end === null || end > now);
      return ['active', 'in_grace', 'canceled'].indexOf(s.status) >= 0 && end !== null && end > now;
    });
    return { data: grants[0] || rows[0] || null, error: null };
  }

  /**
   * Fecha as subscrições do próprio que já passaram do fim do período e
   * recalcula o plano (RPC refresh_my_plan — migração 20261127150000).
   * Devolve { data: 'free'|'premium' }. Sem a migração aplicada, devolve
   * erro e nada muda (o arranque segue normalmente).
   */
  async function refreshMyPlan() {
    if (!isAuthenticated()) return { data: null, error: { message: 'Não autenticado.' } };
    return _request('POST', '/rest/v1/rpc/refresh_my_plan', {}, true);
  }

  /**
   * Plano Free com pets em pausa ('plan_locked'): o dono escolhe quais ficam
   * activos (máx. = limite do plano). RPC choose_active_pets — migração
   * 20261127170000. Os outros passam a 'plan_locked' (nada é apagado).
   */
  async function chooseActivePets(petIds) {
    if (!isAuthenticated()) return { data: null, error: { message: 'Não autenticado.' } };
    return _request('POST', '/rest/v1/rpc/choose_active_pets', { p_ids: petIds || [] }, true);
  }

  /**
   * Quando pode o dono trocar os pets activos (regra anti-abuso, migração
   * 20261127180000): { can_change, in_grace, grace_until, next_change_at }.
   */
  async function fetchPetChoiceStatus() {
    if (!isAuthenticated()) return { data: null, error: { message: 'Não autenticado.' } };
    return _request('POST', '/rest/v1/rpc/my_pet_choice_status', {}, true);
  }

  /** Envia um comprovativo/acção à Edge Function billing-verify. */
  async function verifyPurchase(payload) {
    _assertInit();
    if (!isAuthenticated()) return { data: null, error: { message: 'Não autenticado.' } };
    try {
      var res = await _fetchWithAuthRetry(_url + '/functions/v1/billing-verify', {
        method:  'POST',
        headers: {
          'Content-Type':  'application/json',
          'apikey':        _anonKey,
          'Authorization': 'Bearer ' + _session.access_token,
        },
        body: JSON.stringify(payload || {}),
      }, true);
      var json = null;
      try { json = await res.json(); } catch (e) { json = null; }
      if (!res.ok || !json || !json.ok) {
        return { data: null, error: { message: (json && json.error) || ('Erro ' + res.status), status: res.status } };
      }
      return { data: json, error: null };
    } catch (e) {
      return { data: null, error: { message: e.message || 'Erro de rede', status: 0 } };
    }
  }

  async function fetchNearbyPlaces(opts) {
    opts = opts || {};
    return _fetchGeoapifyPlaces(opts);
    /* GOOGLE / Edge places-nearby — reactivar no go-live
    _assertInit();
    var url = _url + '/functions/v1/places-nearby';
    var body = {
      lat:    opts.lat,
      lng:    opts.lng,
      types:  opts.types  || null,
      radius: opts.radius || 5000,
    };
    try {
      var res = await _fetchWithAuthRetry(url, {
        method:  'POST',
        headers: {
          'Content-Type':  'application/json',
          'apikey':        _anonKey,
          'Authorization': 'Bearer ' + ((_session && _session.access_token) || _anonKey),
        },
        body: JSON.stringify(body),
      }, true);
      var json = null;
      try { json = await res.json(); } catch (e) { json = null; }
      if (!res.ok) {
        var errMsg = (json && json.error) || 'Erro ' + res.status;
        return { data: null, error: { message: errMsg, status: res.status } };
      }
      return { data: json.places || [], error: null };
    } catch (e) {
      return { data: null, error: { message: e.message || 'Erro de rede', status: 0 } };
    }
    */
  }

  /**
   * fetchPetFriendlyPlaces({ lat, lng, radius })
   * MVP: Geoapify. Google Edge comentada abaixo — mesma assinatura.
   */
  async function fetchPetFriendlyPlaces(opts) {
    opts = opts || {};
    return _fetchGeoapifyPlaces({
      lat: opts.lat,
      lng: opts.lng,
      radius: opts.radius || 3000,
      petFriendly: true,
      categories: 'leisure.park,catering.cafe,catering.restaurant,beach,entertainment,tourism.attraction,pet,commercial.shopping_mall'
    });
    /* GOOGLE / Edge places-pet-friendly — reactivar no go-live
    _assertInit();
    var url = _url + '/functions/v1/places-pet-friendly';
    var body = {
      lat:    opts.lat,
      lng:    opts.lng,
      radius: opts.radius || 3000,
    };
    try {
      var res = await _fetchWithAuthRetry(url, {
        method:  'POST',
        headers: {
          'Content-Type':  'application/json',
          'apikey':        _anonKey,
          'Authorization': 'Bearer ' + ((_session && _session.access_token) || _anonKey),
        },
        body: JSON.stringify(body),
      }, true);
      var json = null;
      try { json = await res.json(); } catch (e) { json = null; }
      if (!res.ok) {
        var errMsg = (json && json.error) || 'Erro ' + res.status;
        return { data: null, error: { message: errMsg, status: res.status } };
      }
      return { data: json.data || [], error: null };
    } catch (e) {
      return { data: null, error: { message: e.message || 'Erro de rede', status: 0 } };
    }
    */
  }

  // 
  // API PÚBLICA
  // 

  return {
    // Inicialização
    init:             init,

    // Sessão (uso interno do shell)
    persistSession:   _persistSession,
    fetchPetMemberships: fetchPetMemberships,
    petShareInfo:        petShareInfo,
    shareCreateInvite:   shareCreateInvite,
    shareAccept:         shareAccept,
    shareMembers:        shareMembers,
    fetchShareExports:   fetchShareExports,
    shareChangeLog:      shareChangeLog,
    shareRemove:         shareRemove,
    registerPushToken:   registerPushToken,
    unregisterPushToken: unregisterPushToken,
    fetchPushPrefs:      fetchPushPrefs,
    savePushPrefs:       savePushPrefs,
    reportContent:       reportContent,
    blockUser:           blockUser,
    unblockUser:         unblockUser,
    fetchMyBlocks:       fetchMyBlocks,
    myProfileModeration: myProfileModeration,
    adminReportsList:    adminReportsList,
    myModerationDecisions: myModerationDecisions,
    welcomeTrialStatus: welcomeTrialStatus, welcomeTrialSeen: welcomeTrialSeen, adminHealth: adminHealth,
    chatStart: chatStart, chatStartProvider: chatStartProvider, chatList: chatList, chatConversation: chatConversation, chatMessages: chatMessages,
    chatSend: chatSend, chatSendFile: chatSendFile, ownerApptProposal: ownerApptProposal, reviewState: reviewState, claimProviderRole: claimProviderRole, reviewSave: reviewSave, reviewDelete: reviewDelete, providerRatings: providerRatings, providerReviews: providerReviews, reviewReport: reviewReport, myReviews: myReviews, chatFindOwner: chatFindOwner, chatRequestWithFile: chatRequestWithFile, chatUploadPhoto: chatUploadPhoto, chatPhotoUrl: chatPhotoUrl, chatSharePhone: chatSharePhone,
    chatMarkRead: chatMarkRead, chatUnreadCount: chatUnreadCount, chatBlock: chatBlock, chatReport: chatReport,
    adminConversationMessages: adminConversationMessages, adminConversationDecide: adminConversationDecide,
    appealSubmit:        appealSubmit,
    adminAiQueue:        adminAiQueue,
    adminModerationDecide: adminModerationDecide,
    adminAppealsList:    adminAppealsList,
    adminAppealDecide:   adminAppealDecide,
    adminProviderVerifications: adminProviderVerifications,
    adminProviderVerify:        adminProviderVerify,
    adminReportDecide:   adminReportDecide,
    setProfileVisible:   setProfileVisible,
    fetchProfileVisible: fetchProfileVisible,
    adoptSession:     adoptSession,

    // Auth
    signUp:           signUp,
    signIn:           signIn,
    signInWithOTP:    signInWithOTP,
    verifyOTP:        verifyOTP,
    resend:           resend,
    resetPassword:    resetPassword,
    changePassword:   changePassword,
    signOut:          signOut,
    refreshSession:   refreshSession,
    isTransientError: isTransientError,
    getUser:          getUser,
    getSession:       getSession,
    isAuthenticated:  isAuthenticated,

    // Admin
    checkIsAdmin:     checkIsAdmin,
    adminOverviewStats:            adminOverviewStats,
    adminUserGrowth:               adminUserGrowth,
    adminPlanDistribution:         adminPlanDistribution,
    guildaProviders:               guildaProviders,
    adminUsersList:                adminUsersList,
    adminGetUserDetail:            adminGetUserDetail,
    adminSetOnboardingCompleted:   adminSetOnboardingCompleted,
    adminPetsStats:                adminPetsStats,
    adminPetsSpeciesDistribution:  adminPetsSpeciesDistribution,
    adminAppointmentsWeekdayVolume: adminAppointmentsWeekdayVolume,
    adminRecentActivity:            adminRecentActivity,
    adminProviderAppointmentCounts: adminProviderAppointmentCounts,
    claimHandle:            claimHandle,
    checkHandleAvailability: checkHandleAvailability,
    changeHandle:           changeHandle,
    getHandleChangeStatus:  getHandleChangeStatus,
    adminListReservedHandles:   adminListReservedHandles,
    adminAssignReservedHandle:  adminAssignReservedHandle,
    adminUnassignReservedHandle: adminUnassignReservedHandle,
    adminAddReservedHandle:     adminAddReservedHandle,
    adminRemoveReservedHandle:  adminRemoveReservedHandle,
    verifyAdminPin:   verifyAdminPin,

    // Profiles
    fetchProfile:     fetchProfile,
    saveProfile:      saveProfileRemote,

    // Pets
    fetchPets:        fetchPets,
    savePet:          savePet,
    deletePet:        deletePet,
    // Exposto para depuração/consola e para eventual reutilização por outros
    // módulos que precisem de pré-visualizar o payload sem gravar.
    petToDbPayload:   _petToDbPayload,

    // Appointments
    fetchAppointments:  fetchAppointments,
    saveAppointment:    saveAppointment,
    deleteAppointment:  deleteAppointment,
    fetchReminders:     fetchReminders,
    saveReminder:       saveReminder,
    deleteReminder:     deleteReminder,
    fetchFavorites:     fetchFavorites,
    addFavorite:        addFavorite,
    removeFavorite:     removeFavorite,
    getPetInterestStats: getPetInterestStats,
    getPetAvoidStats:    getPetAvoidStats,

    // Learn — "Aprende com a Guilda"
    fetchLearnArticleStats:       fetchLearnArticleStats,
    fetchMyLearnArticleLikes:     fetchMyLearnArticleLikes,
    likeLearnArticle:             likeLearnArticle,
    unlikeLearnArticle:           unlikeLearnArticle,
    appFlags: appFlags, appFlag: appFlag, adminSetFlag: adminSetFlag,
    articleComments: articleComments, articleCommentAdd: articleCommentAdd, articleCommentDelete: articleCommentDelete, articleCommentReport: articleCommentReport,
    incrementLearnArticleView:    incrementLearnArticleView,
    incrementLearnArticleShare:   incrementLearnArticleShare,

    // Clinical
    fetchClinical:    fetchClinical,
    saveClinical:     saveClinical,

    // Perfil público (bio/toggles/pets visíveis/interesses/cta/banner)
    fetchCommunityPets:         fetchCommunityPets,
    fetchOwnerPublicCard:       fetchOwnerPublicCard,
    fetchProfileById:           fetchProfileById,
    fetchPetsByOwner:           fetchPetsByOwner,
    fetchPetRow:                fetchPetRow,
    fetchPublicProfileConfig: fetchPublicProfileConfig,
    savePublicProfileConfig:  savePublicProfileConfig,
    updatePublicRegion:       updatePublicRegion,
    fetchMySubscription:      fetchMySubscription,
    refreshMyPlan:            refreshMyPlan,
    chooseActivePets:         chooseActivePets,
    fetchPetChoiceStatus:     fetchPetChoiceStatus,
    verifyPurchase:           verifyPurchase,
    fetchProtocoloRemote: fetchProtocoloRemote,
    saveProtocoloRemote:  saveProtocoloRemote,
    saveFeedbackRemote:   saveFeedbackRemote,
    fetchFeedbackRemote:  fetchFeedbackRemote,
    fetchAppConfig:       fetchAppConfig,
    deleteOwnAccount:     deleteOwnAccount,
    fetchLinkedAccounts:  fetchLinkedAccounts,
    exportOwnData:        exportOwnData,
    consumeAuthRedirect:  consumeAuthRedirect,
    requestContactChange: requestContactChange,
    verifyContactChange:  verifyContactChange,
    enrollMfa:            enrollMfa,
    verifyMfa:            verifyMfa,
    authRequest:          authRequest,
    accessToken:          accessToken,
    adoptAuthSession:     adoptAuthSession,
    reauthenticate:       reauthenticate,
    verifyContactChange:  verifyContactChange,
    fetchVaccines:          fetchVaccines,
    fetchVaccineDoses:      fetchVaccineDoses,
    fetchVaccinesWithDoses: fetchVaccinesWithDoses,
    addVaccine:             addVaccine,
    addVaccineDose:         addVaccineDose,
    updateVaccine:          updateVaccine,
    updateVaccineDose:      updateVaccineDose,
    softDeleteVaccine:      softDeleteVaccine,
    softDeleteVaccineDose:  softDeleteVaccineDose,

    // Antiparasitários (Passaporte Sanitário / Relatório Clínico)
    fetchAntiparasitics:      fetchAntiparasitics,
    addAntiparasitic:         addAntiparasitic,
    updateAntiparasitic:      updateAntiparasitic,
    softDeleteAntiparasitic:  softDeleteAntiparasitic,

    // Documentos gerados (motor de PDF)
    createGeneratedDocument:      createGeneratedDocument,
    updateGeneratedDocument:      updateGeneratedDocument,
    fetchLatestGeneratedDocument: fetchLatestGeneratedDocument,
    fetchDocumentHistory:         fetchDocumentHistory,
    deleteGeneratedDocument:      deleteGeneratedDocument,
    upsertDocumentValidation:     upsertDocumentValidation,
    fetchDocumentValidations:     fetchDocumentValidations,

    // Storage
    uploadPhoto:      uploadPhoto,
    deletePhoto:      deletePhoto,
    fetchAppointmentEvents: fetchAppointmentEvents,
    lostRequest: lostRequest,
    signInWithIdToken: signInWithIdToken,
    authDiag: authDiag,
    reportAppVersion: reportAppVersion,
    reportOwnerConcelho: reportOwnerConcelho,
    adminAppVersions: adminAppVersions,
    adminSiteRequests: adminSiteRequests,
    adminSiteRequestDecide: adminSiteRequestDecide,
    adminSiteRequestsPurgeAdded: adminSiteRequestsPurgeAdded,
    destaqueForSearch: destaqueForSearch,
    destaqueTap: destaqueTap,
    rulesMine: rulesMine,
    rulesJustify: rulesJustify,
    rulesContest: rulesContest,
    reportProviderNoShow: reportProviderNoShow,
    adminRulesCases: adminRulesCases,
    adminRulesResolve: adminRulesResolve,
    adminRulesCaseDecide: adminRulesCaseDecide,
    adminRulesEvent: adminRulesEvent,
    adminFoundersOverview: adminFoundersOverview,
    adminOpsAlertResolve: adminOpsAlertResolve,
    adminSetDate: adminSetDate,
    adminTermsNotices: adminTermsNotices,
    adminTermsPublish: adminTermsPublish,
    appReleases: appReleases,
    usageTrack: usageTrack,
    adminUsage: adminUsage,
    myAnnouncements: myAnnouncements,
    chatRequestState: chatRequestState,
    chatMute: chatMute,
    ideasList: ideasList, ideaVote: ideaVote, ideaCredit: ideaCredit,
    adminIdeas: adminIdeas, adminIdeaSave: adminIdeaSave, adminIdeaUnlink: adminIdeaUnlink, adminIdeaDelete: adminIdeaDelete,
    providerSuggest: providerSuggest,
    adminProviderSuggestions: adminProviderSuggestions,
    adminOpenAlerts: adminOpenAlerts,
    adminProviderResponsible: adminProviderResponsible,
    adminProviderSuggestionStatus: adminProviderSuggestionStatus,
    adminSupportStart: adminSupportStart,
    adminSupportList: adminSupportList,
    adminSupportClose: adminSupportClose,
    adminFeedbackList: adminFeedbackList,
    adminFeedbackDone: adminFeedbackDone,
    myFeedbackDone: myFeedbackDone,
    myFeedbackDoneSeen: myFeedbackDoneSeen,
    chatRequestSend: chatRequestSend,
    chatRequestsIncoming: chatRequestsIncoming,
    cardThreadsMine: cardThreadsMine, cardThread: cardThread, cardThreadPost: cardThreadPost, cardThreadClose: cardThreadClose,
    chatRequestRespond: chatRequestRespond,
    chatRequestsPref: chatRequestsPref,
    adminAnnouncements: adminAnnouncements,
    adminAnnouncementReach: adminAnnouncementReach,
    adminAnnouncementSave: adminAnnouncementSave,
    adminAnnouncementArchive: adminAnnouncementArchive,
    adminAnnouncementPush: adminAnnouncementPush,
    adminUpsertAppRelease: adminUpsertAppRelease,
    adminDeleteAppRelease: adminDeleteAppRelease,
    adminPushOutdated: adminPushOutdated,
    adminPushUpdate: adminPushUpdate,
    oauthStartUrl: oauthStartUrl,
    oauthExchange: oauthExchange,
    lostRpc: lostRpc,
    uploadOwnerAvatar: uploadOwnerAvatar,
    removeOwnerAvatar: removeOwnerAvatar,
    getSignedPhotoUrl:  getSignedPhotoUrl,
    resolvePhotoUrls:   resolvePhotoUrls,

    // Sincronização
    syncAll:          syncAll,

    // Places — prestadores reais Google
    fetchNearbyPlaces:      fetchNearbyPlaces,
    fetchPetFriendlyPlaces: fetchPetFriendlyPlaces,
    fetchPfVoteCounts:      fetchPfVoteCounts,
    savePfVote:             savePfVote,
    savePfRules:            savePfRules,
    fetchPfConfirmed:       fetchPfConfirmed,
    fetchPfRulesSummary:    fetchPfRulesSummary,
    fetchMyPfVotes:         fetchMyPfVotes,
    fetchPlaceRatings:      fetchPlaceRatings,
    savePlaceRating:        savePlaceRating,
  };

  async function fetchPfVoteCounts(placeIds) {
    if (!placeIds || !placeIds.length) return { data: {}, error: null };
    // 14/12/2026: contagens pelo servidor, sem receber quem votou
    var rpc = await _db('POST', 'rpc/pf_vote_counts', null, { p_places: placeIds.map(String) });
    if (!rpc.error) {
      var c2 = {};
      (rpc.data || []).forEach(function(r) { c2[r.place_id] = Number(r.votes) || 0; });
      return { data: c2, error: null };
    }
    var q = 'place_id=in.(' + placeIds.map(function(id) {
      return '"' + String(id).replace(/"/g, '') + '"';
    }).join(',') + ')&select=place_id,user_id';
    var result = await _db('GET', 'pet_friendly_votes', q);
    if (result.error) return { data: {}, error: result.error };
    var counts = {};
    var seen = {};
    (result.data || []).forEach(function(row) {
      var key = row.place_id + '::' + row.user_id;
      if (seen[key]) return;
      seen[key] = true;
      counts[row.place_id] = (counts[row.place_id] || 0) + 1;
    });
    return { data: counts, error: null };
  }

  async function fetchMyPfVotes() {
    var user = getUser();
    if (!user) return { data: [], error: { message: 'Não autenticado.' } };
    var result = await _db('GET', 'pet_friendly_votes', 'user_id=eq.' + user.id + '&select=place_id');
    if (result.error) return { data: [], error: result.error };
    return { data: (result.data || []).map(function(r) { return r.place_id; }), error: null };
  }

  // region (28/11/2026): região de QUEM confirma (guilda-pt-regions.js), dado
  // nosso — permite "Só confirmados" perto do dono sem guardar coordenadas.
  var PF_REGIONS = ['norte', 'centro', 'lisboa', 'alentejo', 'algarve', 'acores', 'madeira'];
  function _pfRegion(r) { return PF_REGIONS.indexOf(r) >= 0 ? r : null; }

  async function savePfVote(placeId, region) {
    var user = getUser();
    if (!user) return { data: null, error: { message: 'Não autenticado.' } };
    if (!placeId) return { data: null, error: { message: 'Sítio em falta.' } };
    var row = { place_id: String(placeId), user_id: user.id };
    if (_pfRegion(region)) row.region = region;
    return _db('POST', 'pet_friendly_votes', '', row);
  }

  /**
   * savePfRules(placeId, rules, region) — 28/11/2026
   * Regras pet de um local indicadas pelo dono (upsert, 1 linha por local/dono).
   * rules = { cat, especies[], acesso, circulacao|null, porte[], servicos[] }
   * Requer a migração 20261128130000_pet_friendly_rules.sql.
   */
  async function savePfRules(placeId, rules, region) {
    var user = getUser();
    if (!user) return { data: null, error: { message: 'Não autenticado.' } };
    if (!placeId || !rules) return { data: null, error: { message: 'Dados em falta.' } };
    var payload = {
      place_id:   String(placeId),
      user_id:    user.id,
      region:     _pfRegion(region),
      cat:        rules.cat,
      especies:   rules.especies || [],
      acesso:     rules.acesso,
      circulacao: rules.circulacao || null,
      porte:      rules.porte || [],
      servicos:   rules.servicos || [],
      updated_at: new Date().toISOString(),
    };
    var url = _url + '/rest/v1/pet_friendly_rules?on_conflict=place_id,user_id';
    var headers = _headers(true);
    headers['Prefer'] = 'resolution=merge-duplicates,return=minimal';
    try {
      var res = await _fetchWithAuthRetry(url, { method: 'POST', headers: headers, body: JSON.stringify(payload) }, true);
      if (!res.ok) {
        var json = await res.json().catch(function () { return null; });
        return { data: null, error: { message: (json && json.message) || 'Erro ' + res.status, status: res.status } };
      }
      return { data: true, error: null };
    } catch (e) {
      return { data: null, error: { message: e.message || 'Erro de rede', status: 0 } };
    }
  }

  /** fetchPfConfirmed(region, min, limit) → [{ place_id, votes }] (RPC pf_confirmed_places) */
  async function fetchPfConfirmed(region, min, limit) {
    var r = await _db('POST', 'rpc/pf_confirmed_places', null, {
      p_region: _pfRegion(region), p_min: min || 3, p_limit: limit || 30,
    });
    if (r.error) return { data: [], error: r.error };
    return { data: Array.isArray(r.data) ? r.data : [], error: null };
  }

  /**
   * fetchPfRulesSummary(placeIds) → { [placeId]: { cat:{v:n}, especies:{v:n}, … } }
   * Contagens agregadas (RPC pf_rules_summary) — nunca identifica quem indicou.
   */
  async function fetchPfRulesSummary(placeIds) {
    var out = {};
    if (!placeIds || !placeIds.length) return { data: out, error: null };
    var r = await _db('POST', 'rpc/pf_rules_summary', null, { p_place_ids: placeIds.map(String).slice(0, 50) });
    if (r.error) return { data: out, error: r.error };
    (r.data || []).forEach(function (row) {
      var p = out[row.place_id] = out[row.place_id] || {};
      var f = p[row.field] = p[row.field] || {};
      f[row.value] = Number(row.n) || 0;
    });
    return { data: out, error: null };
  }

  async function fetchPlaceRatings(placeIds) {
    var out = { avgs: {}, counts: {}, mine: {} };
    if (!placeIds || !placeIds.length) return { data: out, error: null };
    // 14/12/2026: médias pelo servidor, sem receber quem avaliou
    var rpc = await _db('POST', 'rpc/place_ratings_summary', null, { p_places: placeIds.map(String) });
    if (!rpc.error) {
      (rpc.data || []).forEach(function(r) {
        out.counts[r.place_id] = Number(r.n_ratings) || 0;
        out.avgs[r.place_id] = r.avg_stars == null ? null : Number(r.avg_stars);
        if (r.my_stars != null) out.mine[r.place_id] = Number(r.my_stars) || 0;
      });
      return { data: out, error: null };
    }
    var list = placeIds.map(function(id) { return '"' + String(id).replace(/"/g, '') + '"'; }).join(',');
    var result = await _db('GET', 'place_ratings', 'place_id=in.(' + list + ')&select=place_id,user_id,stars');
    if (result.error) return { data: out, error: result.error };
    var sums = {};
    var uid = getUser() && getUser().id;
    (result.data || []).forEach(function(row) {
      var pid = row.place_id;
      sums[pid] = sums[pid] || { s: 0, n: 0 };
      sums[pid].s += Number(row.stars) || 0;
      sums[pid].n += 1;
      if (uid && row.user_id === uid) out.mine[pid] = Number(row.stars) || 0;
    });
    Object.keys(sums).forEach(function(pid) {
      out.counts[pid] = sums[pid].n;
      out.avgs[pid] = sums[pid].n ? Math.round((sums[pid].s / sums[pid].n) * 10) / 10 : null;
    });
    return { data: out, error: null };
  }

  async function savePlaceRating(placeId, stars) {
    var user = getUser();
    if (!user) return { data: null, error: { message: 'Não autenticado.' } };
    var n = parseInt(stars, 10);
    if (!placeId || n < 1 || n > 5) return { data: null, error: { message: 'Avaliação inválida.' } };
    return _db('POST', 'place_ratings', '', { place_id: String(placeId), user_id: user.id, stars: n })
      .then(function(res) {
        if (res && res.error && res.error.status === 409) {
          return _db('PATCH', 'place_ratings', 'place_id=eq.' + encodeURIComponent(placeId) + '&user_id=eq.' + user.id, { stars: n });
        }
        return res;
      });
  }

})();

// Disponibilizar globalmente
if (typeof window !== 'undefined') {
  window.SupabaseClient = SupabaseClient;
}
if (typeof module !== 'undefined' && module.exports) {
  module.exports = SupabaseClient;
}
