"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const bcrypt = require("bcrypt");
const { DC_PACKAGES, processPayment, findPaymentByOrderId } = require("./shop-dc");
const { PLAY_PRODUCTS, verificarECreditar } = require("./shop-google");
const { registrarRotasAdminMissoes } = require("./quests");
const { registrarRotasAdminDenuncias } = require("./player-reports");

function nowSeconds() {
  return Math.floor(Date.now() / 1000);
}

function escreverAtomico(filePath, data) {
  const tmp = `${filePath}.tmp`;
  fs.writeFileSync(tmp, data, "utf8");
  fs.renameSync(tmp, filePath);
}

function fmtArg(a) {
  if (a instanceof Error) return a.stack || a.message;
  if (typeof a === "string") return a;
  try {
    return JSON.stringify(a);
  } catch {
    return String(a);
  }
}

// ============================================================================
// BUFFER DE LOGS — envolve o Logger existente sem alterar o comportamento
// ============================================================================

function instalarBufferDeLogs(logger, max = 3000) {
  const buffer = [];
  const listeners = new Set();
  let seq = 0;

  for (const level of ["debug", "info", "warn", "error"]) {
    const original = logger[level].bind(logger);
    logger[level] = (...args) => {
      original(...args);
      const entry = { seq: ++seq, ts: Date.now(), level, msg: args.map(fmtArg).join(" ") };
      buffer.push(entry);
      if (buffer.length > max) buffer.shift();
      for (const fn of listeners) {
        try { fn(entry); } catch { /* listener morto */ }
      }
    };
  }
  return { buffer, listeners };
}

// ============================================================================
// VALIDAÇÃO DE CONFIG (espelha loadConfig do server.js)
// ============================================================================

function validarConfig(c) {
  if (!c || typeof c !== "object") return "config deve ser um objeto";
  const required = [
    "serverName", "host", "port", "publicBaseUrl", "tokenTTLSeconds",
    "heartbeatTTLSeconds", "rateLimit", "allowedClientBuilds",
    "latestClientBuild", "logLevel", "serverKey",
  ];
  for (const f of required) {
    if (c[f] === undefined || c[f] === null) return `campo obrigatório ausente: ${f}`;
  }
  if (!Number.isInteger(c.port) || c.port < 1 || c.port > 65535) return "port deve ser inteiro 1-65535";
  if (typeof c.tokenTTLSeconds !== "number") return "tokenTTLSeconds deve ser número";
  if (typeof c.heartbeatTTLSeconds !== "number") return "heartbeatTTLSeconds deve ser número";
  if (!c.rateLimit.windowSeconds || !c.rateLimit.maxRequests) return "rateLimit precisa de windowSeconds e maxRequests";
  if (!Array.isArray(c.allowedClientBuilds) || c.allowedClientBuilds.length === 0) return "allowedClientBuilds deve ser array não vazio";
  if (
    !c.latestClientBuild.version ||
    typeof c.latestClientBuild.sizeMB !== "number" ||
    !Array.isArray(c.latestClientBuild.changelog)
  ) return "latestClientBuild precisa de version, sizeMB (número) e changelog (array)";
  if (!["debug", "info", "warn", "error"].includes(c.logLevel)) return "logLevel inválido";
  if (typeof c.serverKey !== "string" || c.serverKey.length < 8) return "serverKey muito curta";
  if (c.jwtSecret !== undefined && (typeof c.jwtSecret !== "string" || c.jwtSecret.length < 16)) return "jwtSecret muito curto (mín. 16)";
  if (c.adminKey !== undefined && (typeof c.adminKey !== "string" || c.adminKey.length < 12)) return "adminKey muito curta (mín. 12)";
  return null;
}

// Campos que podem ser trocados sem reiniciar o processo.
const CAMPOS_HOT = [
  "serverName", "publicBaseUrl", "tokenTTLSeconds", "heartbeatTTLSeconds",
  "rateLimit", "allowedClientBuilds", "latestClientBuild", "logLevel",
  "serverKey", "adminKey", "push",
];
const CAMPOS_RESTART = ["host", "port", "jwtSecret", "jwtExpirySeconds", "fcm", "playWatcher", "pushStorePath", "googleClientId"];

// ============================================================================
// PACOTES DC — persistência em data/dc-packages.json + mutação in-place
// ============================================================================

function validarPacotes(list) {
  if (!Array.isArray(list) || list.length === 0) return "lista de pacotes vazia";
  const ids = new Set();
  for (const p of list) {
    if (typeof p.packageId !== "string" || !/^[a-z0-9_.]+$/.test(p.packageId)) return `packageId inválido: ${p.packageId}`;
    if (ids.has(p.packageId)) return `packageId duplicado: ${p.packageId}`;
    ids.add(p.packageId);
    if (!Number.isInteger(p.amountDC) || p.amountDC <= 0) return `${p.packageId}: amountDC deve ser inteiro > 0`;
    if (!Number.isInteger(p.bonusDC) || p.bonusDC < 0) return `${p.packageId}: bonusDC deve ser inteiro >= 0`;
    if (!Number.isInteger(p.priceCents) || p.priceCents <= 0) return `${p.packageId}: priceCents deve ser inteiro > 0`;
  }
  return null;
}

function aplicarPacotes(list) {
  const limpos = list.map((p) => ({
    packageId: p.packageId,
    amountDC: p.amountDC,
    bonusDC: p.bonusDC,
    priceCents: p.priceCents,
  }));
  DC_PACKAGES.splice(0, DC_PACKAGES.length, ...limpos);
  PLAY_PRODUCTS.splice(
    0,
    PLAY_PRODUCTS.length,
    ...limpos.map((p) => ({
      productId: p.packageId,
      packageId: p.packageId,
      amountDC: p.amountDC,
      bonusDC: p.bonusDC,
      totalDC: p.amountDC + p.bonusDC,
    })),
  );
}

// ============================================================================
// RELATÓRIOS — relógio local, rastreio de atividade, população e crescimento
// ============================================================================

const RETENCAO_DIAS = [1, 3, 7, 14, 30];

// Fixado no boot: mudar o fuso depois embaralha os dias já gravados.
function criarRelogioLocal(config) {
  const off = Number.isFinite(config.reportsUtcOffsetMinutes) ? config.reportsUtcOffsetMinutes : -180;
  return {
    offsetMin: off,
    mod: `${off} minutes`,
    dia: (ts = nowSeconds()) => new Date((ts + off * 60) * 1000).toISOString().slice(0, 10),
    inicioDia: (ts = nowSeconds()) => Math.floor((ts + off * 60) / 86400) * 86400 - off * 60,
  };
}

function diasEntre(a, b) {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);
}

function instalarRastreioDeAtividade(db, authStore, relogio, logger) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS player_daily_activity (
      playerId    INTEGER NOT NULL,
      day         TEXT    NOT NULL,
      firstSeenAt INTEGER NOT NULL,           -- primeiro login/partida do dia
      lastSeenAt  INTEGER NOT NULL,           -- último login/partida do dia
      logins      INTEGER NOT NULL DEFAULT 1, -- quantos logins no dia
      played      INTEGER NOT NULL DEFAULT 0, -- 1 = entrou em servidor de jogo nesse dia
      PRIMARY KEY (playerId, day)
    );
    CREATE INDEX IF NOT EXISTS idx_pda_day ON player_daily_activity(day);
    CREATE TABLE IF NOT EXISTS report_meta (k TEXT PRIMARY KEY, v TEXT);

    -- tempo de jogo por jogador × servidor × dia local (1 linha/dia, leve)
    CREATE TABLE IF NOT EXISTS player_server_daily (
      playerId INTEGER NOT NULL,
      serverId TEXT    NOT NULL,
      day      TEXT    NOT NULL,
      seconds  INTEGER NOT NULL DEFAULT 0,
      sessions INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (playerId, serverId, day)
    );
    CREATE INDEX IF NOT EXISTS idx_psd_day ON player_server_daily(day);
  `);

  // migração da versão anterior (coluna "hits" → "logins")
  const cols = db.prepare(`PRAGMA table_info(player_daily_activity)`).all().map((c) => c.name);
  if (!cols.includes("logins")) {
    db.exec(`ALTER TABLE player_daily_activity ADD COLUMN logins INTEGER NOT NULL DEFAULT 1`);
  }

  const vazia = db.prepare(`SELECT COUNT(*) c FROM player_daily_activity`).get().c === 0;
  db.prepare(`INSERT OR IGNORE INTO report_meta (k, v) VALUES ('activity_since', ?)`).run(relogio.dia());
  db.prepare(`INSERT OR IGNORE INTO report_meta (k, v) VALUES ('playtime_since', ?)`).run(relogio.dia());

  const upsertLogin = db.prepare(`
    INSERT INTO player_daily_activity (playerId, day, firstSeenAt, lastSeenAt, logins, played)
    VALUES (?, ?, ?, ?, 1, 0)
    ON CONFLICT(playerId, day) DO UPDATE SET
      lastSeenAt = excluded.lastSeenAt,
      logins = logins + 1`);

  // partida marca o dia mesmo sem login nele (ex.: logou 23:50, entrou na partida 00:05)
  const upsertPartida = db.prepare(`
    INSERT INTO player_daily_activity (playerId, day, firstSeenAt, lastSeenAt, logins, played)
    VALUES (?, ?, ?, ?, 0, 1)
    ON CONFLICT(playerId, day) DO UPDATE SET
      played = 1,
      lastSeenAt = MAX(lastSeenAt, excluded.lastSeenAt)`);

  // só grava tempo de contas que existem (mesma regra do agregado)
  const upsertTempo = db.prepare(`
    INSERT INTO player_server_daily (playerId, serverId, day, seconds, sessions)
    SELECT ?, ?, ?, ?, ?
    WHERE EXISTS (SELECT 1 FROM accounts WHERE playerId = ?)
    ON CONFLICT(playerId, serverId, day) DO UPDATE SET
      seconds  = seconds + excluded.seconds,
      sessions = sessions + excluded.sessions`);

  const registrarLogin = (playerId) => {
    const id = Number(playerId);
    if (!Number.isInteger(id) || id <= 0) return;
    const now = nowSeconds();
    try {
      upsertLogin.run(id, relogio.dia(now), now, now);
    } catch (e) {
      logger.warn(`[Relatórios] falha ao registrar login de ${id}: ${e.message}`);
    }
  };

  let diaCache = relogio.dia();
  const partidasMarcadas = new Set();
  const registrarPartida = (playerId) => {
    const id = Number(playerId);
    if (!Number.isInteger(id) || id <= 0) return;
    const now = nowSeconds();
    const day = relogio.dia(now);
    if (day !== diaCache) { partidasMarcadas.clear(); diaCache = day; }
    if (partidasMarcadas.has(id)) return;
    try {
      upsertPartida.run(id, day, now, now);
      partidasMarcadas.add(id);
    } catch (e) {
      logger.warn(`[Relatórios] falha ao marcar partida de ${id}: ${e.message}`);
    }
  };

  // lote do game server (a cada ~60s): entries já validados/clampados pela rota
  const registrarTempo = (serverId, entries) => {
    if (!serverId || !Array.isArray(entries) || entries.length === 0) return;
    const day = relogio.dia();
    try {
      db.transaction(() => {
        for (const e of entries) {
          upsertTempo.run(e.accountId, String(serverId), day, e.seconds, e.newSession ? 1 : 0, e.accountId);
        }
      })();
      for (const e of entries) registrarPartida(e.accountId);
    } catch (err) {
      logger.warn(`[Relatórios] falha ao registrar tempo de ${serverId}: ${err.message}`);
    }
  };

  const envolver = (nome, depois) => {
    const original = authStore[nome];
    if (typeof original !== "function") {
      logger.warn(`[Relatórios] authStore.${nome} não existe — rastreio parcial`);
      return;
    }
    authStore[nome] = function (...args) {
      const r = original.apply(this, args);
      try { depois(args, r); } catch { /* nunca quebra o fluxo original */ }
      return r;
    };
  };
  // _createSession roda em todo login/registro (email, guest, login/guest)
  envolver("_createSession", ([playerId]) => registrarLogin(playerId));
  // fallback: se algum servidor de jogo mandar stats com o id numérico da conta
  envolver("updateStats", ([playerId]) => registrarPartida(playerId));
  envolver("addXP", ([playerId]) => registrarPartida(playerId));
  // tempo de jogo: addPlaytimeBatch(serverId, serverName, entries)
  envolver("addPlaytimeBatch", ([serverId, , entries]) => registrarTempo(serverId, entries));
  // validateSession NÃO é envolvido: o chat usa ele. O /auth/validate-session registra explicitamente.

  // fonte principal de "jogou partida": /join/validate (ver server.js)
  authStore.registrarPartidaDiaria = registrarPartida;

  if (vazia) {
    const fontes = [
      `SELECT playerId, createdAt ts FROM accounts`, // registro = primeiro login
      `SELECT playerId, createdAt ts FROM sessions`, // último login de cada jogador
    ];
    let total = 0;
    for (const sql of fontes) {
      try {
        total += db.prepare(`
          INSERT OR IGNORE INTO player_daily_activity (playerId, day, firstSeenAt, lastSeenAt, logins, played)
          SELECT playerId, date(ts, 'unixepoch', ?), ts, ts, 1, 0 FROM (${sql})
          WHERE playerId IS NOT NULL AND ts IS NOT NULL`).run(relogio.mod).changes;
      } catch (e) {
        logger.warn(`[Relatórios] backfill ignorou fonte: ${e.message}`);
      }
    }
    logger.info(`[Relatórios] backfill: ${total} dia(s)-jogador estimados a partir de cadastros e sessões`);
  }

  return { registrarLogin, registrarPartida, registrarTempo };
}

function populacaoAgora(store, config) {
  const now = nowSeconds();
  let ccu = 0, servers = 0;
  for (const s of store.servers.values()) {
    if (now - s.lastHeartbeatAt <= config.heartbeatTTLSeconds) {
      servers++;
      ccu += s.playersOnline || 0;
    }
  }
  return { ccu, servers };
}

function iniciarAmostragemPopulacao(db, store, config, logger) {
  const cols = db.prepare(`PRAGMA table_info(population_samples)`).all().map((c) => c.name);
  if (cols.includes("chat")) {
    // migração: remove a coluna do chat preservando as amostras
    db.transaction(() => {
      db.exec(`
        CREATE TABLE population_samples_new (ts INTEGER PRIMARY KEY, ccu INTEGER NOT NULL, servers INTEGER NOT NULL);
        INSERT INTO population_samples_new (ts, ccu, servers) SELECT ts, ccu, servers FROM population_samples;
        DROP TABLE population_samples;
        ALTER TABLE population_samples_new RENAME TO population_samples;
      `);
    })();
    logger.info("[Relatórios] population_samples migrada (coluna chat removida)");
  } else {
    db.exec(`CREATE TABLE IF NOT EXISTS population_samples (
      ts INTEGER PRIMARY KEY, ccu INTEGER NOT NULL, servers INTEGER NOT NULL)`);
  }

  const ins = db.prepare(`INSERT OR REPLACE INTO population_samples (ts, ccu, servers) VALUES (?, ?, ?)`);
  const prune = db.prepare(`DELETE FROM population_samples WHERE ts < ?`);
  let n = 0;
  const tick = () => {
    try {
      const p = populacaoAgora(store, config);
      ins.run(Math.floor(nowSeconds() / 60) * 60, p.ccu, p.servers);
      if (++n % 60 === 0) prune.run(nowSeconds() - 400 * 86400);
    } catch (e) {
      logger.warn(`[Relatórios] falha na amostragem de população: ${e.message}`);
    }
  };
  tick();
  const t = setInterval(tick, 60000);
  t.unref?.();
}

function tendenciaSemanal(vals) {
  const n = vals.length;
  if (n < 7) return null;
  const mx = (n - 1) / 2;
  const my = vals.reduce((a, b) => a + b, 0) / n;
  if (!my) return null;
  let num = 0, den = 0;
  vals.forEach((y, i) => { num += (i - mx) * (y - my); den += (i - mx) ** 2; });
  return den ? ((num / den) * 7) / my : null;
}

function calcularVeredito(A, P, RA, RP, extra) {
  const rel = (a, b) => (a == null || b == null || !b ? null : (a - b) / b);
  const dif = (a, b) => (a == null || b == null ? null : a - b);
  const semBase = !extra.baseConfiavel;
  const sinais = [
    { nome: "Jogadores ativos/dia", v: semBase ? null : rel(A.dauMedio, P.dauMedio), peso: 3, nota: "aguardando histórico" },
    { nome: "Tendência do DAU", v: extra.tendenciaDAU, peso: 2, sufixo: "por semana", nota: "poucos dias rastreados" },
    { nome: "Novas contas/dia", v: rel(A.novosDia, P.novosDia), peso: 2 },
    { nome: "Voltaram no dia seguinte", v: semBase ? null : dif(A.retornoD1, P.retornoD1), pp: true, peso: 2, nota: "aguardando histórico" },
    { nome: "Retenção D1 de contas novas", v: dif(RA.d1, RP.d1), pp: true, peso: 2 },
    { nome: "Receita", v: rel(A.receita, P.receita), peso: 2 },
    { nome: "Pagantes únicos", v: rel(A.pagantes, P.pagantes), peso: 1 },
    { nome: "MAU (30 dias)", v: extra.mauConfiavel ? rel(extra.mau, extra.mauAnterior) : null, peso: 1, nota: "aguardando 60 dias" },
    // engajamento: tempo de jogo (vem de montarRelatorioTempo)
    ...((extra.tempo && extra.tempo.sinais) || []).map((s) => ({ ...s })),
  ];
  let soma = 0, pesos = 0;
  for (const s of sinais) {
    if (s.v == null || !Number.isFinite(s.v)) { s.v = null; continue; }
    // p.p. de retenção pesa mais: +2 p.p. ≈ +10%
    soma += Math.max(-0.5, Math.min(0.5, s.pp ? s.v * 5 : s.v)) * s.peso;
    pesos += s.peso;
  }
  const score = pesos >= 4 ? soma / pesos : null;
  let classe = "flat", titulo = "Estável", resumo;
  if (score == null) {
    titulo = "Dados insuficientes";
    resumo = "Ainda não há histórico suficiente para comparar os períodos.";
  } else {
    if (score > 0.05) { classe = "up"; titulo = "Crescendo"; }
    else if (score < -0.05) { classe = "down"; titulo = "Caindo"; }
    resumo = `Índice ${score >= 0 ? "+" : ""}${(score * 100).toFixed(1)}% — média ponderada de ${sinais.filter((s) => s.v != null).length} sinais`;
  }
  return { score, classe, titulo, resumo, sinais: sinais.map(({ peso, ...s }) => s) };
}

function montarRelatorioCrescimento(ctx, days) {
  const { db, relogio, skinCatalog } = ctx;
  const m = relogio.mod;
  const dia = relogio.dia;
  const hoje0 = relogio.inicioDia();
  const ini = hoje0 - days * 86400;
  const iniPrev = ini - days * 86400;
  const hoje = dia(hoje0);
  const ontem = dia(hoje0 - 86400);
  const lista = (from, n) => Array.from({ length: n }, (_, i) => dia(from + i * 86400));
  const diasAtual = lista(ini, days);
  const diasPrev = lista(iniPrev, days);
  const rastreioDesde = db.prepare(`SELECT v FROM report_meta WHERE k = 'activity_since'`).get()?.v || hoje;
  const preco = new Map(DC_PACKAGES.map((p) => [p.packageId, p.priceCents]));
  const q = (sql, ...p) => db.prepare(sql).all(...p);
  const one = (sql, ...p) => db.prepare(sql).get(...p);
  const mapa = (rows) => new Map(rows.map((r) => [r.day, r]));

  const PAGAMENTOS = `
    SELECT playerId, creditedAt ts FROM dc_orders WHERE status='approved' AND creditedAt IS NOT NULL
    UNION ALL
    SELECT playerId, creditedAt ts FROM play_orders WHERE status='credited' AND creditedAt IS NOT NULL
    UNION ALL
    SELECT playerId, createdAt ts FROM manual_sales`;

  // ── séries por dia (período anterior + atual, só dias completos) ──
  const dau = mapa(q(`SELECT day, COUNT(*) dau, COALESCE(SUM(played),0) jogaram, COALESCE(SUM(logins),0) logins
                      FROM player_daily_activity WHERE day >= ? AND day < ? GROUP BY day`, diasPrev[0], hoje));
  const novos = mapa(q(`SELECT date(createdAt,'unixepoch',?) day, COUNT(*) n, SUM(accountType='guest') guests
                        FROM accounts WHERE createdAt >= ? AND createdAt < ? GROUP BY day`, m, iniPrev, hoje0));
  const mp = mapa(q(`SELECT date(creditedAt,'unixepoch',?) day, COUNT(*) n, COALESCE(SUM(priceCents),0) cents,
                            COALESCE(SUM(amountDC + bonusDC),0) dc
                     FROM dc_orders WHERE status='approved' AND creditedAt >= ? AND creditedAt < ? GROUP BY day`, m, iniPrev, hoje0));
  const play = new Map();
  for (const r of q(`SELECT date(creditedAt,'unixepoch',?) day, productId, COUNT(*) n, COALESCE(SUM(quantity),0) qn,
                            COALESCE(SUM(totalDC),0) dc
                     FROM play_orders WHERE status='credited' AND creditedAt >= ? AND creditedAt < ?
                     GROUP BY day, productId`, m, iniPrev, hoje0)) {
    const a = play.get(r.day) || { n: 0, dc: 0, cents: 0 };
    a.n += r.n;
    a.dc += r.dc;
    a.cents += (preco.get(r.productId) || 0) * (r.qn || r.n);
    play.set(r.day, a);
  }
  const pagantes = mapa(q(`SELECT date(ts,'unixepoch',?) day, COUNT(DISTINCT playerId) n FROM (${PAGAMENTOS})
                           WHERE ts >= ? AND ts < ? GROUP BY day`, m, iniPrev, hoje0));
  const novosPagantes = mapa(q(`SELECT date(p,'unixepoch',?) day, COUNT(*) n
                                FROM (SELECT playerId, MIN(ts) p FROM (${PAGAMENTOS}) GROUP BY playerId)
                                WHERE p >= ? AND p < ? GROUP BY day`, m, iniPrev, hoje0));
  const ccu = mapa(q(`SELECT date(ts,'unixepoch',?) day, MAX(ccu) pico, AVG(ccu) media
                      FROM population_samples WHERE ts >= ? AND ts < ? GROUP BY day`, m, iniPrev, hoje0));
  // logou no dia X e logou de novo no dia X+1
  const voltou = mapa(q(`SELECT a.day, COUNT(*) base, SUM(b.playerId IS NOT NULL) voltou
                         FROM player_daily_activity a
                         LEFT JOIN player_daily_activity b ON b.playerId = a.playerId AND b.day = date(a.day, '+1 day')
                         WHERE a.day >= ? AND a.day < ? GROUP BY a.day`, diasPrev[0], hoje));
  // logou depois de 7+ dias sem logar (conta com mais de 7 dias)
  const ressurgidos = mapa(q(`
    SELECT a.day, COUNT(*) n FROM player_daily_activity a
    WHERE a.day >= ? AND a.day < ?
      AND NOT EXISTS (SELECT 1 FROM player_daily_activity b
                      WHERE b.playerId = a.playerId AND b.day < a.day AND b.day >= date(a.day, '-7 day'))
      AND EXISTS (SELECT 1 FROM accounts c
                  WHERE c.playerId = a.playerId AND date(c.createdAt, 'unixepoch', ?) < date(a.day, '-7 day'))
    GROUP BY a.day`, diasPrev[0], hoje, m));
  const manual = mapa(q(`SELECT date(createdAt,'unixepoch',?) day, COUNT(*) n, COALESCE(SUM(priceCents),0) cents,
                               COALESCE(SUM(amountDC),0) dc
                        FROM manual_sales WHERE createdAt >= ? AND createdAt < ? GROUP BY day`, m, iniPrev, hoje0));
  // DC dado de graça pelo admin (créditos marcados como venda manual ficam fora)
  const dcAdmin = mapa(q(`SELECT date(l.createdAt,'unixepoch',?) day, COALESCE(SUM(l.delta),0) n FROM dc_ledger l
                          WHERE l.source='admin' AND l.delta > 0 AND l.currency='DC' AND l.createdAt >= ? AND l.createdAt < ?
                            AND NOT EXISTS (SELECT 1 FROM manual_sales s WHERE s.ledgerId = l.id)
                          GROUP BY day`, m, iniPrev, hoje0));
  const gasto = new Map();
  for (const r of q(`SELECT date(acquiredAt,'unixepoch',?) day, skinId, COUNT(*) n FROM skins
                     WHERE acquiredAt >= ? AND acquiredAt < ? GROUP BY day, skinId`, m, iniPrev, hoje0)) {
    const e = skinCatalog.get(r.skinId);
    const a = gasto.get(r.day) || { DC: 0, DS: 0, n: 0 };
    if (e) a[e.currency] += e.price * r.n;
    a.n += r.n;
    gasto.set(r.day, a);
  }

  const linha = (day) => {
    const d = dau.get(day), mm = mp.get(day), pp = play.get(day), c = ccu.get(day), v = voltou.get(day), g = gasto.get(day);
    const mn = manual.get(day);
    const dauN = d?.dau || 0, novosN = novos.get(day)?.n || 0;
    const retornoMaduro = day < ontem && v?.base > 0; // o dia seguinte precisa estar fechado
    return {
      day,
      dau: dauN,
      logins: d?.logins || 0,
      jogaram: d?.jogaram || 0,
      novos: novosN,
      guests: novos.get(day)?.guests || 0,
      retornantes: Math.max(0, dauN - novosN),
      ressurgidos: ressurgidos.get(day)?.n || 0,
      voltouBase: retornoMaduro ? v.base : 0,
      voltou: retornoMaduro ? v.voltou : 0,
      retornoPct: retornoMaduro ? v.voltou / v.base : null,
      comprasMp: mm?.n || 0,
      comprasPlay: pp?.n || 0,
      comprasManual: mn?.n || 0,
      compras: (mm?.n || 0) + (pp?.n || 0) + (mn?.n || 0),
      receitaMp: mm?.cents || 0,
      receitaPlayEst: pp?.cents || 0,
      receitaManual: mn?.cents || 0,
      receita: (mm?.cents || 0) + (pp?.cents || 0) + (mn?.cents || 0),
      pagantes: pagantes.get(day)?.n || 0,
      novosPagantes: novosPagantes.get(day)?.n || 0,
      dcComprado: (mm?.dc || 0) + (pp?.dc || 0) + (mn?.dc || 0),
      dcAdmin: dcAdmin.get(day)?.n || 0,
      dcGastoSkins: g?.DC || 0,
      dsGastoSkins: g?.DS || 0,
      skinsAdquiridas: g?.n || 0,
      ccuPico: c ? c.pico : null,
      ccuMedio: c ? Math.round(c.media * 10) / 10 : null,
    };
  };

  const todas = [...diasPrev, ...diasAtual].map(linha);
  todas.forEach((r, i) => {
    const jan = todas.slice(Math.max(0, i - 6), i + 1);
    r.media7 = jan.length === 7 ? Math.round((jan.reduce((a, x) => a + x.dau, 0) / 7) * 10) / 10 : null;
  });
  const seriePrev = todas.slice(0, days);
  const serie = todas.slice(days);

  const agregar = (rows, diaA, diaB, tsA, tsB) => {
    const n = rows.length || 1;
    const soma = (k) => rows.reduce((a, r) => a + (r[k] || 0), 0);
    const base = soma("voltouBase"), volt = soma("voltou");
    const ativos = one(`SELECT COUNT(DISTINCT playerId) c FROM player_daily_activity WHERE day >= ? AND day < ?`, diaA, diaB).c;
    const pag = one(`SELECT COUNT(DISTINCT playerId) c FROM (${PAGAMENTOS}) WHERE ts >= ? AND ts < ?`, tsA, tsB).c;
    const comCcu = rows.filter((r) => r.ccuPico != null);
    const receita = soma("receita"), compras = soma("compras"), dauSoma = soma("dau");
    return {
      dauMedio: dauSoma / n,
      loginsDia: soma("logins") / n,
      jogaramMedio: soma("jogaram") / n,
      novos: soma("novos"),
      novosDia: soma("novos") / n,
      ressurgidosDia: soma("ressurgidos") / n,
      ativosUnicos: ativos,
      retornoD1: base ? volt / base : null,
      receita,
      receitaMp: soma("receitaMp"),
      receitaPlayEst: soma("receitaPlayEst"),
      receitaManual: soma("receitaManual"),
      receitaDia: receita / n,
      compras,
      comprasDia: compras / n,
      comprasMp: soma("comprasMp"),
      comprasPlay: soma("comprasPlay"),
      comprasManual: soma("comprasManual"),
      pagantes: pag,
      novosPagantes: soma("novosPagantes"),
      conversao: ativos ? pag / ativos : null,
      arpdau: dauSoma ? receita / dauSoma : null,
      arppu: pag ? receita / pag : null,
      ticket: compras ? receita / compras : null,
      ccuPico: comCcu.length ? Math.max(...comCcu.map((r) => r.ccuPico)) : null,
      ccuMedio: comCcu.length ? comCcu.reduce((a, r) => a + r.ccuMedio, 0) / comCcu.length : null,
      dcComprado: soma("dcComprado"),
      dcAdmin: soma("dcAdmin"),
      dcGastoSkins: soma("dcGastoSkins"),
    };
  };
  const atual = agregar(serie, diasAtual[0], hoje, ini, hoje0);
  const anterior = agregar(seriePrev, diasPrev[0], diasAtual[0], iniPrev, ini);

  // ── coortes de retenção (conta criada no dia X, logou exatamente no dia X+N) ──
  const coortesDesde = hoje0 - (30 + 2 * days + 1) * 86400;
  const coortes = q(`
    SELECT c.day, COUNT(*) size,
      ${RETENCAO_DIAS.map((n) => `SUM(EXISTS(SELECT 1 FROM player_daily_activity d
        WHERE d.playerId = c.playerId AND d.day = date(c.day, '+${n} day'))) d${n}`).join(",\n      ")}
    FROM (SELECT playerId, date(createdAt, 'unixepoch', ?) day FROM accounts WHERE createdAt >= ? AND createdAt < ?) c
    GROUP BY c.day ORDER BY c.day DESC`, m, coortesDesde, hoje0)
    .map((c) => {
      const idade = diasEntre(c.day, hoje);
      const antesDoRastreio = diasEntre(c.day, rastreioDesde); // > n ⇒ dia X+N não foi rastreado
      for (const n of RETENCAO_DIAS) {
        if (idade <= n || antesDoRastreio > n) c[`d${n}`] = null; // ainda não deu tempo OU não medido
      }
      return c;
    });
  const retJanela = (desloc) => {
    const out = {};
    for (const n of RETENCAO_DIAS) {
      const b = dia(hoje0 - (n + desloc) * 86400);
      const a = dia(hoje0 - (n + desloc + days) * 86400);
      let s = 0, r = 0;
      for (const c of coortes) {
        if (c.day >= a && c.day < b && c[`d${n}`] != null) { s += c.size; r += c[`d${n}`]; }
      }
      out[`d${n}`] = s ? r / s : null;
      out[`base${n}`] = s;
    }
    return out;
  };
  const retencao = { atual: retJanela(0), anterior: retJanela(days) };

  // ── audiência ──
  const distintos = (a, b) => one(`SELECT COUNT(DISTINCT playerId) c FROM player_daily_activity WHERE day >= ? AND day <= ?`, a, b).c;
  const mau = distintos(dia(hoje0 - 30 * 86400), ontem);
  const mauAnterior = distintos(dia(hoje0 - 60 * 86400), dia(hoje0 - 31 * 86400));
  const wau = distintos(dia(hoje0 - 7 * 86400), ontem);
  const dau7 = one(`SELECT COUNT(*) / 7.0 c FROM player_daily_activity WHERE day >= ? AND day <= ?`, dia(hoje0 - 7 * 86400), ontem).c;
  const mauConfiavel = dia(hoje0 - 60 * 86400) >= rastreioDesde;
  const audiencia = { wau, mau, mauAnterior, dau7, stickiness: mau ? dau7 / mau : null, mauConfiavel };

  const confiaveis = serie.filter((r) => r.day >= rastreioDesde);
  const tendenciaDAU = tendenciaSemanal(confiaveis.map((r) => r.dau));
  const baseConfiavel = diasPrev[0] >= rastreioDesde;

  // ── mapa de horários (média de jogadores em partida por dia da semana × hora, 4 semanas) ──
  const heatmap = q(`SELECT CAST(strftime('%w', ts, 'unixepoch', ?) AS INTEGER) dow,
                            CAST(strftime('%H', ts, 'unixepoch', ?) AS INTEGER) h,
                            AVG(ccu) m, MAX(ccu) mx
                     FROM population_samples WHERE ts >= ? GROUP BY dow, h`, m, m, hoje0 - 28 * 86400);

  // ── totais desde o início ──
  const mpTot = one(`SELECT COUNT(*) n, COALESCE(SUM(priceCents),0) c FROM dc_orders WHERE status='approved'`);
  let comprasPlay = 0, receitaPlayEst = 0;
  for (const x of q(`SELECT productId, COUNT(*) n, COALESCE(SUM(quantity),0) qn FROM play_orders
                     WHERE status='credited' GROUP BY productId`)) {
    comprasPlay += x.n;
    receitaPlayEst += (preco.get(x.productId) || 0) * (x.qn || x.n);
  }
  const manTot = one(`SELECT COUNT(*) n, COALESCE(SUM(priceCents),0) c FROM manual_sales`);
  const totais = {
    contas: one(`SELECT COUNT(*) c FROM accounts`).c,
    primeiraConta: one(`SELECT MIN(createdAt) c FROM accounts`).c,
    pedidosMp: mpTot.n,
    receitaMp: mpTot.c,
    comprasPlay,
    receitaPlayEst,
    vendasManual: manTot.n,
    receitaManual: manTot.c,
    receita: mpTot.c + receitaPlayEst + manTot.c,
    pagantes: one(`SELECT COUNT(DISTINCT playerId) c FROM (${PAGAMENTOS})`).c,
    dcCirculacao: one(`SELECT COALESCE(SUM(balanceDC),0) c FROM accounts`).c,
  };

  const veredito = calcularVeredito(atual, anterior, retencao.atual, retencao.anterior, {
    baseConfiavel, mauConfiavel, mau, mauAnterior, tendenciaDAU,
  });

  return {
    days, hoje, ontem, rastreioDesde, baseConfiavel,
    serie, atual, anterior, retencao, coortes: coortes.slice(0, 45),
    audiencia, tendenciaDAU, heatmap, totais, veredito,
  };
}

function snapshotAoVivo(ctx) {
  const { db, relogio, store, config } = ctx;
  const now = nowSeconds();
  const hoje0 = relogio.inicioDia(now);
  const ontem0 = hoje0 - 86400;
  const preco = new Map(DC_PACKAGES.map((p) => [p.packageId, p.priceCents]));
  const pop = populacaoAgora(store, config);

  // "ativos" = jogadores cujo PRIMEIRO login do dia aconteceu antes de `b`
  const janela = (a, b, diaStr) => {
    const at = db.prepare(`SELECT COUNT(*) c, COALESCE(SUM(played),0) j, COALESCE(SUM(logins),0) l
                           FROM player_daily_activity WHERE day = ? AND firstSeenAt < ?`).get(diaStr, b);
    const mp = db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(priceCents),0) c FROM dc_orders
                           WHERE status='approved' AND creditedAt >= ? AND creditedAt < ?`).get(a, b);
    let playN = 0, playC = 0;
    for (const x of db.prepare(`SELECT productId, COUNT(*) n, COALESCE(SUM(quantity),0) qn FROM play_orders
                                WHERE status='credited' AND creditedAt >= ? AND creditedAt < ? GROUP BY productId`).all(a, b)) {
      playN += x.n;
      playC += (preco.get(x.productId) || 0) * (x.qn || x.n);
    }
    const man = db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(priceCents),0) c FROM manual_sales
                            WHERE createdAt >= ? AND createdAt < ?`).get(a, b);
    const pag = db.prepare(`SELECT COUNT(DISTINCT playerId) c FROM (
        SELECT playerId FROM dc_orders WHERE status='approved' AND creditedAt >= ? AND creditedAt < ?
        UNION ALL
        SELECT playerId FROM play_orders WHERE status='credited' AND creditedAt >= ? AND creditedAt < ?
        UNION ALL
        SELECT playerId FROM manual_sales WHERE createdAt >= ? AND createdAt < ?)`).get(a, b, a, b, a, b).c;
    return {
      ativos: at.c,
      logins: at.l,
      jogaram: at.j,
      novos: db.prepare(`SELECT COUNT(*) c FROM accounts WHERE createdAt >= ? AND createdAt < ?`).get(a, b).c,
      compras: mp.n + playN + man.n,
      comprasMp: mp.n,
      comprasPlay: playN,
      comprasManual: man.n,
      receita: mp.c + playC + man.c,
      receitaMp: mp.c,
      receitaPlayEst: playC,
      receitaManual: man.c,
      pagantes: pag,
    };
  };

  // dos que logaram ontem, quantos já logaram hoje
  const voltaramHoje = db.prepare(`
    SELECT COUNT(*) base, SUM(b.playerId IS NOT NULL) voltou
    FROM player_daily_activity a
    LEFT JOIN player_daily_activity b ON b.playerId = a.playerId AND b.day = ?
    WHERE a.day = ?`).get(relogio.dia(now), relogio.dia(ontem0));

  const picoHoje = db.prepare(`SELECT COALESCE(MAX(ccu),0) p FROM population_samples WHERE ts >= ?`).get(hoje0).p;
  const ultimaHora = db.prepare(`SELECT ts, ccu FROM population_samples WHERE ts >= ? ORDER BY ts`).all(now - 3600);
  ultimaHora.push({ ts: now, ccu: pop.ccu });

  const ultimasCompras = db.prepare(`
    SELECT * FROM (
      SELECT 'mp' prov, o.playerId, a.playerName, o.packageId pacote, o.priceCents cents,
             (o.amountDC + o.bonusDC) dc, o.creditedAt ts
      FROM dc_orders o LEFT JOIN accounts a ON a.playerId = o.playerId
      WHERE o.status='approved' AND o.creditedAt IS NOT NULL
      UNION ALL
      SELECT 'play', p.playerId, a.playerName, p.productId, NULL, p.totalDC, p.creditedAt
      FROM play_orders p LEFT JOIN accounts a ON a.playerId = p.playerId
      WHERE p.status='credited' AND p.creditedAt IS NOT NULL
      UNION ALL
      SELECT 'manual', s.playerId, a.playerName, s.method, s.priceCents, s.amountDC, s.createdAt
      FROM manual_sales s LEFT JOIN accounts a ON a.playerId = s.playerId
    ) ORDER BY ts DESC LIMIT 8`).all()
    .map((c) => (c.prov === "play" ? { ...c, cents: preco.get(c.pacote) ?? null } : c));

  return {
    ts: now,
    ccu: pop.ccu,
    servidores: pop.servers,
    picoHoje: Math.max(picoHoje, pop.ccu),
    hoje: janela(hoje0, now + 1, relogio.dia(now)),
    ontemAteAgora: janela(ontem0, now - 86400 + 1, relogio.dia(ontem0)),
    ontemTotal: janela(ontem0, hoje0, relogio.dia(ontem0)),
    voltaramHoje: {
      base: voltaramHoje.base || 0,
      voltou: voltaramHoje.voltou || 0,
      pct: voltaramHoje.base ? voltaramHoje.voltou / voltaramHoje.base : null,
    },
    ultimaHora,
    ultimasCompras,
  };
}

const FAIXAS_TEMPO = [
  [0, 300, "< 5 min"],
  [300, 900, "5–15 min"],
  [900, 1800, "15–30 min"],
  [1800, 3600, "30–60 min"],
  [3600, 7200, "1–2 h"],
  [7200, Infinity, "2 h+"],
];
const faixaDe = (s) => FAIXAS_TEMPO.findIndex(([a, b]) => s >= a && s < b);

function montarRelatorioTempo(ctx, days) {
  const { db, relogio, store } = ctx;
  const dia = relogio.dia;
  const m = relogio.mod;
  const hoje0 = relogio.inicioDia();
  const hoje = dia(hoje0);
  const ontem = dia(hoje0 - 86400);
  const iniA = dia(hoje0 - days * 86400);
  const iniP = dia(hoje0 - 2 * days * 86400);
  const desde = db.prepare(`SELECT v FROM report_meta WHERE k = 'playtime_since'`).get()?.v || hoje;
  const q = (sql, ...p) => db.prepare(sql).all(...p);
  const one = (sql, ...p) => db.prepare(sql).get(...p);
  const rel = (a, b) => (a == null || b == null || !b ? null : (a - b) / b);

  // tempo por jogador por dia (soma de todos os servidores)
  const PD = `SELECT playerId, day, SUM(seconds) s, SUM(sessions) n
              FROM player_server_daily WHERE day >= ? AND day < ? GROUP BY playerId, day`;

  // ── série diária ──
  const porDia = new Map(q(`SELECT day, COUNT(*) jogadores, SUM(s) seg, SUM(n) sessoes FROM (${PD}) GROUP BY day`, iniA, hoje).map((r) => [r.day, r]));
  const logaram = new Map(q(`SELECT day, COUNT(*) c FROM player_daily_activity WHERE day >= ? AND day < ? GROUP BY day`, iniA, hoje).map((r) => [r.day, r.c]));
  const serie = Array.from({ length: days }, (_, i) => dia(hoje0 - (days - i) * 86400)).map((day) => {
    if (day < desde) return { day, jogadores: null, horas: null, mediaMin: null, sessaoMin: null, pctJogaram: null };
    const r = porDia.get(day);
    const lg = logaram.get(day) || 0;
    return {
      day,
      jogadores: r?.jogadores || 0,
      horas: r ? Math.round((r.seg / 3600) * 10) / 10 : 0,
      mediaMin: r?.jogadores ? Math.round((r.seg / r.jogadores / 60) * 10) / 10 : null,
      sessaoMin: r?.sessoes ? Math.round((r.seg / r.sessoes / 60) * 10) / 10 : null,
      pctJogaram: lg ? Math.min(1, (r?.jogadores || 0) / lg) : null,
    };
  });

  // ── agregados do período ──
  const agregar = (a, b) => {
    const nDias = Math.max(1, diasEntre(a, b));
    const t = one(`SELECT COUNT(*) pd, COUNT(DISTINCT playerId) unicos, COALESCE(SUM(s),0) seg, COALESCE(SUM(n),0) sessoes FROM (${PD})`, a, b);
    const diasMedio = one(`SELECT AVG(d) m FROM (SELECT COUNT(*) d FROM (${PD}) GROUP BY playerId)`, a, b).m;
    const lg = one(`SELECT COUNT(*) c FROM player_daily_activity WHERE day >= ? AND day < ?`, a, b).c;
    return {
      jogadoresUnicos: t.unicos,
      horasTotal: t.seg / 3600,
      horasDia: t.seg / 3600 / nDias,
      minPorJogadorDia: t.pd ? t.seg / t.pd / 60 : null,
      minPorJogadorPeriodo: t.unicos ? t.seg / t.unicos / 60 : null,
      sessaoMin: t.sessoes ? t.seg / t.sessoes / 60 : null,
      sessoesPorJogadorDia: t.pd ? t.sessoes / t.pd : null,
      diasJogadosMedio: diasMedio ?? null,
      pctJogaram: lg ? Math.min(1, t.pd / lg) : null,
    };
  };
  const atual = agregar(iniA, hoje);
  const anterior = agregar(iniP, iniA);
  const baseConfiavel = iniP >= desde;
  const atualCompleto = iniA >= desde;

  // ── distribuição de tempo por jogador-dia ──
  const cont = new Map(q(`SELECT CASE ${FAIXAS_TEMPO.map(([a, b], i) => `WHEN s >= ${a}${Number.isFinite(b) ? ` AND s < ${b}` : ""} THEN ${i}`).join(" ")} END f,
                                 COUNT(*) n FROM (${PD}) GROUP BY f`, iniA, hoje).map((r) => [r.f, r.n]));
  const distribuicao = FAIXAS_TEMPO.map(([, , faixa], i) => ({ faixa, n: cont.get(i) || 0 }));

  // ── frequência: quantos dias diferentes cada jogador jogou no período ──
  const freqOrdem = ["1 dia", "2–3 dias", "4–7 dias", "8+ dias"];
  const freqMap = new Map(q(`SELECT CASE WHEN d = 1 THEN '1 dia' WHEN d <= 3 THEN '2–3 dias' WHEN d <= 7 THEN '4–7 dias' ELSE '8+ dias' END faixa, COUNT(*) n
                             FROM (SELECT COUNT(*) d FROM (${PD}) GROUP BY playerId) GROUP BY faixa`, iniA, hoje).map((r) => [r.faixa, r.n]));
  const frequencia = freqOrdem.map((faixa) => ({ faixa, n: freqMap.get(faixa) || 0 }));

  // ── retenção por tempo jogado no 1º dia da conta (o indicador de "gostou") ──
  const coorteIni = hoje0 - (days + 7) * 86400;
  const coorteFim = hoje0 - 86400; // D1 precisa do dia seguinte fechado
  const d7Limite = dia(hoje0 - 8 * 86400);
  const grupos = [{ faixa: "não entrou em partida", contas: 0, d1: 0, b1: 0, d7: 0, b7: 0 },
    ...FAIXAS_TEMPO.map(([, , faixa]) => ({ faixa, contas: 0, d1: 0, b1: 0, d7: 0, b7: 0 }))];
  for (const c of q(`
    SELECT x.cday,
      COALESCE((SELECT SUM(p.seconds) FROM player_server_daily p WHERE p.playerId = x.playerId AND p.day = x.cday), 0) s,
      EXISTS(SELECT 1 FROM player_daily_activity d WHERE d.playerId = x.playerId AND d.day = date(x.cday, '+1 day')) r1,
      EXISTS(SELECT 1 FROM player_daily_activity d WHERE d.playerId = x.playerId AND d.day = date(x.cday, '+7 day')) r7
    FROM (SELECT playerId, date(createdAt, 'unixepoch', ?) cday FROM accounts WHERE createdAt >= ? AND createdAt < ?) x`,
    m, coorteIni, coorteFim)) {
    if (c.cday < desde) continue; // 1º dia sem medição de tempo
    const g = grupos[c.s > 0 ? faixaDe(c.s) + 1 : 0];
    g.contas++;
    g.b1++; g.d1 += c.r1;
    if (c.cday <= d7Limite) { g.b7++; g.d7 += c.r7; }
  }
  const retencaoPorTempo = grupos.map((g) => ({
    faixa: g.faixa, contas: g.contas,
    d1: g.b1 ? g.d1 / g.b1 : null,
    d7: g.b7 ? g.d7 / g.b7 : null, base7: g.b7,
  }));

  // ── por servidor ──
  const nomes = new Map(q(`SELECT serverId, MAX(serverName) n FROM playtime GROUP BY serverId`).map((r) => [r.serverId, r.n]));
  const prevSrv = new Map(q(`SELECT serverId, SUM(seconds) seg FROM player_server_daily WHERE day >= ? AND day < ? GROUP BY serverId`, iniP, iniA).map((r) => [r.serverId, r.seg]));
  const porServidor = q(`SELECT serverId, COUNT(DISTINCT playerId) jogadores, SUM(seconds) seg, SUM(sessions) sessoes
                         FROM player_server_daily WHERE day >= ? AND day < ? GROUP BY serverId ORDER BY seg DESC`, iniA, hoje)
    .map((s) => ({
      ...s,
      nome: store.getServer(s.serverId)?.name || nomes.get(s.serverId) || s.serverId,
      online: !!store.getServer(s.serverId),
      minPorJogador: s.jogadores ? s.seg / s.jogadores / 60 : null,
      sessaoMin: s.sessoes ? s.seg / s.sessoes / 60 : null,
      segAnterior: prevSrv.get(s.serverId) ?? null,
    }));

  // ── quem mais joga ──
  const top = q(`SELECT p.playerId, a.playerName, a.level, SUM(p.seconds) seg, COUNT(DISTINCT p.day) dias, SUM(p.sessions) sessoes
                 FROM player_server_daily p LEFT JOIN accounts a ON a.playerId = p.playerId
                 WHERE p.day >= ? AND p.day < ? GROUP BY p.playerId ORDER BY seg DESC LIMIT 15`, iniA, hoje);

  const sinais = [
    { nome: "Tempo por jogador/dia", v: baseConfiavel ? rel(atual.minPorJogadorDia, anterior.minPorJogadorDia) : null, peso: 2, nota: "aguardando histórico de tempo" },
    { nome: "Horas jogadas/dia", v: baseConfiavel ? rel(atual.horasDia, anterior.horasDia) : null, peso: 2, nota: "aguardando histórico de tempo" },
    { nome: "Dias jogados por jogador", v: baseConfiavel ? rel(atual.diasJogadosMedio, anterior.diasJogadosMedio) : null, peso: 1, nota: "aguardando histórico de tempo" },
  ];

  return {
    days, hoje, ontem, desde, baseConfiavel, atualCompleto,
    serie, atual, anterior, distribuicao, frequencia, retencaoPorTempo, porServidor, top, sinais,
  };
}

function tempoAoVivo(ctx) {
  const { db, relogio } = ctx;
  const now = nowSeconds();
  const soma = (day) => {
    const r = db.prepare(`SELECT COUNT(DISTINCT playerId) j, COALESCE(SUM(seconds),0) s, COALESCE(SUM(sessions),0) n
                          FROM player_server_daily WHERE day = ?`).get(day);
    return { jogadores: r.j, segundos: r.s, sessoes: r.n, mediaSeg: r.j ? r.s / r.j : null };
  };
  return { hoje: soma(relogio.dia(now)), ontem: soma(relogio.dia(relogio.inicioDia(now) - 86400)) };
}

function registrarRotasRelatorios(app, r, adminAuth, wrap, ctx) {
  const toInt = (v, def) => { const n = parseInt(v, 10); return Number.isFinite(n) ? n : def; };
  const clampDays = (v) => Math.max(7, Math.min(365, toInt(v, 30)));

  const cacheT = new Map();
  const tempo = (days) => {
    const c = cacheT.get(days);
    if (c && Date.now() - c.t < 30000) return c.v;
    const v = montarRelatorioTempo(ctx, days);
    cacheT.set(days, { t: Date.now(), v });
    return v;
  };

  const cacheG = new Map();
  app.get(`${r}/reports/growth`, adminAuth, wrap((req, res) => {
    const days = clampDays(req.query.days);
    const c = cacheG.get(days);
    if (c && Date.now() - c.t < 30000) return res.json(c.v);

    const g = montarRelatorioCrescimento(ctx, days);
    // veredito recalculado incluindo os sinais de engajamento (tempo de jogo)
    g.veredito = calcularVeredito(g.atual, g.anterior, g.retencao.atual, g.retencao.anterior, {
      baseConfiavel: g.baseConfiavel,
      mauConfiavel: g.audiencia.mauConfiavel,
      mau: g.audiencia.mau,
      mauAnterior: g.audiencia.mauAnterior,
      tendenciaDAU: g.tendenciaDAU,
      tempo: tempo(days),
    });

    const v = { ok: true, ...g };
    cacheG.set(days, { t: Date.now(), v });
    res.json(v);
  }));

  app.get(`${r}/reports/playtime`, adminAuth, wrap((req, res) => {
    res.json({ ok: true, ...tempo(clampDays(req.query.days)) });
  }));

  let cacheLive = null;
  const live = () => {
    if (!cacheLive || Date.now() - cacheLive.t > 3000) {
      cacheLive = { t: Date.now(), v: { ...snapshotAoVivo(ctx), tempo: tempoAoVivo(ctx) } };
    }
    return cacheLive.v;
  };

  app.get(`${r}/reports/live`, adminAuth, wrap((req, res) => res.json({ ok: true, ...live() })));

  app.get(`${r}/reports/stream`, adminAuth, (req, res) => {
    res.set({
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.flushHeaders?.();
    const send = () => {
      try {
        res.write(`data: ${JSON.stringify(live())}\n\n`);
      } catch (e) {
        ctx.logger.warn(`[Relatórios] stream: ${e.message}`);
      }
    };
    send();
    const t = setInterval(send, 5000);
    req.on("close", () => clearInterval(t));
  });
}

function registrarRotasBanDispositivo(app, r, adminAuth, wrap, ctx) {
  const { db, banStore, encerrarAcesso, audit, logger } = ctx;
  const bad = (res, msg, status = 400) => res.status(status).json({ ok: false, error: msg });

  const contas = (ids) => {
    const out = new Map();
    for (let i = 0; i < ids.length; i += 500) {
      const lote = ids.slice(i, i + 500);
      if (!lote.length) continue;
      db.prepare(
        `SELECT playerId, playerName, accountType, email, level, createdAt
         FROM accounts WHERE playerId IN (${lote.map(() => "?").join(",")})`,
      ).all(...lote).forEach((a) => out.set(a.playerId, a));
    }
    return out;
  };

  // Modelos já vistos que casam com a busca
  app.get(`${r}/devices/models`, adminAuth, wrap((req, res) => {
    const q = String(req.query.q || "").trim();
    if (q.length < 2) return bad(res, "Busca precisa de pelo menos 2 caracteres");
    res.json({ ok: true, models: banStore.listModels(q).slice(0, 200) });
  }));

  // Contas que já usaram o modelo
  app.get(`${r}/devices/search`, adminAuth, wrap((req, res) => {
    const model = String(req.query.model || "").trim();
    if (model.length < 2) return bad(res, "Informe o modelo (mín. 2 caracteres)");

    const achados = banStore.findPlayersByModel(model, {
      exact: req.query.exact === "1",
      platform: req.query.platform || null,
    });
    const info = contas(achados.map((x) => x.playerId));
    const rows = achados.map((x) => {
      const a = info.get(x.playerId);
      const ult = x.devices.reduce((m, d) => ((d.lastSeen || 0) > (m?.lastSeen || 0) ? d : m), null);
      return {
        playerId: x.playerId,
        playerName: a?.playerName ?? null,
        accountType: a?.accountType ?? null,
        email: a?.email ?? null,
        level: a?.level ?? null,
        createdAt: a?.createdAt ?? null,
        existe: !!a,
        banned: !!banStore.isPlayerBanned(x.playerId),
        devices: x.devices,
        lastSeen: ult?.lastSeen || null,
        lastIp: ult?.ip || null,
      };
    }).sort((p1, p2) => (p2.lastSeen || 0) - (p1.lastSeen || 0));

    res.json({ ok: true, total: rows.length, rows: rows.slice(0, 500) });
  }));

  app.get(`${r}/bans/models`, adminAuth, wrap((req, res) => {
    res.json({ ok: true, bans: banStore.listModelBans(req.query.all !== "1") });
  }));

  // Bane o modelo (bloqueia login e criação de conta) e, opcionalmente, todas as contas que já o usaram
  app.post(`${r}/bans/models`, adminAuth, wrap((req, res) => {
    const { model, platform, reason, banAccounts } = req.body || {};
    if (typeof model !== "string") return bad(res, "model obrigatório");

    const motivo = String(reason || "").trim() || "Modelo de dispositivo banido";
    const ban = banStore.banModel(model, { platform: platform || null, reason: motivo, admin: "painel" });

    let contasBanidas = 0, jaBanidas = 0;
    const ids = [];
    if (banAccounts !== false) {
      for (const x of banStore.findPlayersByModel(ban.model, { exact: true, platform: ban.platform })) {
        if (banStore.isPlayerBanned(x.playerId)) { jaBanidas++; continue; }
        banStore.banPlayer(x.playerId, `${motivo} (${ban.model})`, "painel:modelo");
        db.prepare(`DELETE FROM sessions WHERE playerId = ?`).run(x.playerId);
        encerrarAcesso?.(x.playerId);
        ids.push(x.playerId);
        contasBanidas++;
      }
    }

    audit(req, "ban.model", ban.model, { platform: ban.platform, reason: motivo, contasBanidas, jaBanidas, playerIds: ids.slice(0, 200) });
    logger.warn(`[Admin] modelo banido: "${ban.model}"${ban.platform ? ` (${ban.platform})` : ""} · ${contasBanidas} conta(s) banida(s)`);
    res.json({ ok: true, ban, contasBanidas, jaBanidas });
  }));

  // Remove o ban do modelo (as contas banidas continuam banidas)
  app.delete(`${r}/bans/models/:key`, adminAuth, wrap((req, res) => {
    const removido = banStore.unbanModel(req.params.key);
    if (!removido) return bad(res, "Ban de modelo não encontrado ou já removido", 404);
    audit(req, "ban.modelRemove", req.params.key);
    res.json({ ok: true, removido });
  }));
}

function registrarRotasAdmin(app, deps) {
  const {
    config, logger, store, authStore, banStore, pushStore, fcm,
    shopStore, googleShop, skinCatalog, playWatcher,
    encerrarAcesso, onCredited, rouletteStore, questStore, reportStore,
    bundleStore, promoStore,
  } = deps;

  const db = authStore.db;
  const dataDir = path.join(process.cwd(), "data");
  const configPath = path.join(process.cwd(), "master.config.json");
  const packagesPath = path.join(dataDir, "dc-packages.json");
  const skinsPath = path.join(dataDir, "skins.json");
  const painelPath = path.join(process.cwd(), "public", "admin.html");

  const logs = instalarBufferDeLogs(logger);

  // ── Schema extra ──────────────────────────────────────────────────────────
  db.exec(`
    CREATE TABLE IF NOT EXISTS admin_audit (
      id        INTEGER PRIMARY KEY AUTOINCREMENT,
      action    TEXT NOT NULL,
      target    TEXT,
      details   TEXT,
      ip        TEXT,
      createdAt INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_admin_audit_created ON admin_audit(createdAt);
    -- DC vendido "por fora" (Pix direto, etc.) e creditado manualmente pelo admin.
    -- Cada venda aponta para a linha do ledger que creditou o DC (1:1).
    CREATE TABLE IF NOT EXISTS manual_sales (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      ledgerId   INTEGER UNIQUE,
      playerId   INTEGER NOT NULL,
      amountDC   INTEGER NOT NULL,
      priceCents INTEGER NOT NULL,
      method     TEXT,
      note       TEXT,
      createdAt  INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_manual_sales_created ON manual_sales(createdAt);
    CREATE INDEX IF NOT EXISTS idx_manual_sales_player ON manual_sales(playerId);
  `);
  const ledgerCols = db.prepare(`PRAGMA table_info(dc_ledger)`).all().map((c) => c.name);
  if (!ledgerCols.includes("currency")) {
    db.exec(`ALTER TABLE dc_ledger ADD COLUMN currency TEXT NOT NULL DEFAULT 'DC'`);
  }

  const relogio = criarRelogioLocal(config);
  const atividade = instalarRastreioDeAtividade(db, authStore, relogio, logger);
  authStore.registrarLoginDiario = atividade.registrarLogin; // usado pelo /auth/validate-session
  iniciarAmostragemPopulacao(db, store, config, logger);

  function audit(req, action, target, details) {
    try {
      db.prepare(
        `INSERT INTO admin_audit (action, target, details, ip, createdAt) VALUES (?, ?, ?, ?, ?)`,
      ).run(action, target != null ? String(target) : null, details ? JSON.stringify(details) : null, req.ip || null, nowSeconds());
    } catch (e) {
      logger.warn(`[Admin] falha ao gravar auditoria: ${e.message}`);
    }
    logger.info(`[Admin] ${action}${target != null ? ` ${target}` : ""} (${req.ip})`);
  }

  // ── Pacotes persistidos ───────────────────────────────────────────────────
  try {
    if (fs.existsSync(packagesPath)) {
      const raw = JSON.parse(fs.readFileSync(packagesPath, "utf8"));
      const lista = raw.packages || raw;
      const err = validarPacotes(lista);
      if (err) logger.error(`[Admin] dc-packages.json inválido, usando catálogo do código: ${err}`);
      else {
        aplicarPacotes(lista);
        logger.info(`[Admin] ${lista.length} pacote(s) DC carregados de dc-packages.json`);
      }
    }
  } catch (e) {
    logger.error(`[Admin] falha ao ler dc-packages.json: ${e.message}`);
  }

  // ── Auth ──────────────────────────────────────────────────────────────────
  if (!config.adminKey) {
    logger.warn("[Admin] adminKey não definida no config — usando serverKey. Defina uma adminKey separada.");
  }
  function chaveValida(k) {
    const esperada = String(config.adminKey || config.serverKey || "");
    const dada = String(k || "");
    if (!esperada || dada.length !== esperada.length) return false;
    return crypto.timingSafeEqual(Buffer.from(dada), Buffer.from(esperada));
  }
  const adminAuth = (req, res, next) => {
    const k = req.headers["x-admin-key"] || req.query.key;
    if (!chaveValida(k)) {
      logger.warn(`[Admin] chave inválida de ${req.ip}`);
      return res.status(401).json({ ok: false, error: "Chave de administrador inválida" });
    }
    next();
  };

  const bad = (res, msg, status = 400) => res.status(status).json({ ok: false, error: msg });
  const wrap = (fn) => async (req, res) => {
    try {
      await fn(req, res);
    } catch (e) {
      if (e && e.status) return res.status(e.status).json({ ok: false, error: e.message });
      logger.error("[Admin] erro:", e);
      res.status(500).json({ ok: false, error: e.message || "Erro interno" });
    }
  };
  const toInt = (v, def) => {
    const n = parseInt(v, 10);
    return Number.isFinite(n) ? n : def;
  };

  // ── Painel estático ───────────────────────────────────────────────────────
  app.get(["/admin", "/admin/"], (req, res) => {
    if (!fs.existsSync(painelPath)) return res.status(404).send("public/admin.html não encontrado");
    res.sendFile(painelPath);
  });

  const r = "/admin/api";
  app.use(r, (req, res, next) => {
    res.header("Access-Control-Allow-Headers", "Content-Type, X-Server-Key, X-Admin-Key");
    if (req.method === "OPTIONS") return res.status(200).end();
    next();
  });

  app.get(`${r}/ping`, adminAuth, (req, res) => {
    res.json({ ok: true, serverName: config.serverName, time: nowSeconds(), usingServerKey: !config.adminKey });
  });

  // ══════════════════════════════════════════════════════════════════════════
  // VISÃO GERAL
  // ══════════════════════════════════════════════════════════════════════════
  app.get(`${r}/overview`, adminAuth, wrap((req, res) => {
    const now = nowSeconds();
    const d1 = now - 86400;
    const d7 = now - 7 * 86400;

    const contas = db.prepare(`SELECT COUNT(*) c, SUM(accountType='guest') guests, SUM(accountType='email') emails FROM accounts`).get();
    const novas24h = db.prepare(`SELECT COUNT(*) c FROM accounts WHERE createdAt >= ?`).get(d1).c;
    const saldos = db.prepare(`SELECT SUM(balanceDC) dc, SUM(balanceDS) ds FROM accounts`).get();
    const mp24 = db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(priceCents),0) c FROM dc_orders WHERE status='approved' AND creditedAt >= ?`).get(d1);
    const mp7 = db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(priceCents),0) c FROM dc_orders WHERE status='approved' AND creditedAt >= ?`).get(d7);
    const mpTotal = db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(priceCents),0) c FROM dc_orders WHERE status='approved'`).get();
    const play24 = db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(totalDC),0) dc FROM play_orders WHERE status='credited' AND creditedAt >= ?`).get(d1);
    const play7 = db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(totalDC),0) dc FROM play_orders WHERE status='credited' AND creditedAt >= ?`).get(d7);
    const manQ = db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(priceCents),0) c, COALESCE(SUM(amountDC),0) dc FROM manual_sales WHERE createdAt >= ?`);
    const manual = { h24: manQ.get(d1), d7: manQ.get(d7), total: manQ.get(0) };
    const review = db.prepare(`SELECT COUNT(*) c FROM dc_orders WHERE status='review'`).get().c;
    const pendentes = db.prepare(`SELECT COUNT(*) c FROM dc_orders WHERE status='pending' AND expiresAt > ?`).get(now).c;
    const skinsVendidas = db.prepare(`SELECT COUNT(*) c FROM skins WHERE acquiredAt >= ?`).get(d7).c;

    const servers = [...store.servers.values()].map((s) => ({
      ...s,
      online: now - s.lastHeartbeatAt <= config.heartbeatTTLSeconds,
    }));
    const playersEmServidores = servers.filter((s) => s.online).reduce((a, s) => a + (s.playersOnline || 0), 0);

    const ledgerRecente = db.prepare(
      `SELECT l.*, a.playerName, s.id saleId, s.priceCents saleCents, s.method saleMethod, s.note saleNote FROM dc_ledger l LEFT JOIN accounts a ON a.playerId = l.playerId
       LEFT JOIN manual_sales s ON s.ledgerId = l.id
       ORDER BY l.id DESC LIMIT 12`,
    ).all();

    res.json({
      ok: true,
      time: now,
      contas: { total: contas.c, guests: contas.guests, emails: contas.emails, novas24h },
      saldos: { dc: saldos.dc || 0, ds: saldos.ds || 0 },
      vendas: {
        mp: { h24: mp24, d7: mp7, total: mpTotal },
        play: { h24: play24, d7: play7 },
        manual,
        review, pendentes, skinsVendidas7d: skinsVendidas,
      },
      servidores: {
        total: servers.length,
        online: servers.filter((s) => s.online).length,
        players: playersEmServidores,
        lista: servers,
      },
      bans: banStore.listBans(true).length,
      push: pushStore.getStats(),
      play: playWatcher ? playWatcher.status() : null,
      fcmEnabled: !!fcm?.enabled,
      ledgerRecente,
      uptime: Math.floor(process.uptime()),
      memoriaMB: Math.round(process.memoryUsage().rss / 1048576),
    });
  }));

  app.get(`${r}/players`, adminAuth, wrap((req, res) => {
    const q = String(req.query.q || "").trim();
    const limit = Math.min(200, toInt(req.query.limit, 50));
    const offset = Math.max(0, toInt(req.query.offset, 0));
    const tipo = req.query.type;
    const orderBy = ["createdAt", "level", "kills", "balanceDC", "balanceDS", "playerName", "playtimeSeconds", "lastPlayedAt"].includes(req.query.sort)
      ? req.query.sort : "createdAt";
    const dir = req.query.dir === "asc" ? "ASC" : "DESC";

    // ── dispositivos (fingerprints.json): modelo, deviceId, hardwareId, IP ──
    const norm = (s) => String(s ?? "").trim().replace(/\s+/g, " ").toLowerCase();
    const casaDispositivo = new Map(); // playerId -> descrição do dispositivo que casou
    if (q.length >= 2) {
      const nq = norm(q);
      const parcialId = nq.length >= 6; // deviceId/hardwareId parcial só com 6+ caracteres
      for (const rec of banStore.fingerprints.values()) {
        for (const d of rec.devices || []) {
          const model = norm(d.model), plat = norm(d.platform);
          const dev = norm(d.deviceId), hw = norm(d.hardwareId), ip = norm(d.ip);
          let motivo = null;
          if (model && (model.includes(nq) || `${plat} ${model}`.includes(nq))) motivo = `${d.platform || "?"} ${d.model}`;
          else if (dev && (dev === nq || (parcialId && dev.includes(nq)))) motivo = `deviceId ${d.deviceId}`;
          else if (hw && (hw === nq || (parcialId && hw.includes(nq)))) motivo = `hardwareId ${d.hardwareId}`;
          else if (ip && (ip === nq || (nq.includes(".") && ip.startsWith(nq)))) motivo = `IP ${d.ip}`;
          if (motivo) {
            casaDispositivo.set(Number(rec.playerId), motivo);
            break;
          }
        }
        if (casaDispositivo.size >= 500) break;
      }
    }
    const idsDispositivo = [...casaDispositivo.keys()].filter(Number.isInteger);

    const where = [];
    const params = [];
    if (q) {
      const partes = [];
      if (/^\d+$/.test(q)) {
        partes.push(`a.playerId = ?`, `a.playerName LIKE ? COLLATE NOCASE`);
        params.push(Number(q), `%${q}%`);
      } else {
        partes.push(`a.playerName LIKE ? COLLATE NOCASE`, `a.email LIKE ? COLLATE NOCASE`, `a.guestDeviceId = ?`);
        params.push(`%${q}%`, `%${q}%`, q);
      }
      if (idsDispositivo.length) {
        partes.push(`a.playerId IN (${idsDispositivo.map(() => "?").join(",")})`);
        params.push(...idsDispositivo);
      }
      where.push(`(${partes.join(" OR ")})`);
    }
    if (tipo === "guest" || tipo === "email") {
      where.push(`a.accountType = ?`);
      params.push(tipo);
    }
    if (req.query.admin === "1") where.push(`a.isGlobalAdmin = 1`);
    const w = where.length ? `WHERE ${where.join(" AND ")}` : "";

    const rows = db.prepare(
      `SELECT a.playerId, a.playerName, a.email, a.accountType, a.balanceDC, a.balanceDS, a.level, a.xp,
              a.kills, a.deaths, a.headshots, a.createdAt, a.guestDeviceId, a.isGlobalAdmin,
              COALESCE(pt.seg, 0) playtimeSeconds, pt.ultima lastPlayedAt
       FROM accounts a
       LEFT JOIN (SELECT playerId, SUM(totalSeconds) seg, MAX(lastPlayedAt) ultima FROM playtime GROUP BY playerId) pt
         ON pt.playerId = a.playerId
       ${w} ORDER BY ${orderBy} ${dir} LIMIT ? OFFSET ?`,
    ).all(...params, limit, offset);
    const total = db.prepare(`SELECT COUNT(*) c FROM accounts a ${w}`).get(...params).c;

    for (const p of rows) {
      p.banned = !!banStore.isPlayerBanned(p.playerId);
      p.deviceMatch = casaDispositivo.get(p.playerId) || null;
    }
    res.json({ ok: true, rows, total, limit, offset, porDispositivo: idsDispositivo.length });
  }));

  app.get(`${r}/players/:id`, adminAuth, wrap((req, res) => {
    const id = toInt(req.params.id, NaN);
    if (!Number.isInteger(id)) return bad(res, "playerId inválido");
    const account = db.prepare(`SELECT * FROM accounts WHERE playerId = ?`).get(id);
    if (!account) return bad(res, "Conta não encontrada", 404);
    delete account.passwordHash;

    const skins = db.prepare(`SELECT skinId, acquiredAt, expiresAt FROM skins WHERE playerId = ?`).all(id);
    const equipped = authStore.getEquipped(id);
    const sessions = db.prepare(`SELECT sessionId, deviceId, expiresAt, createdAt FROM sessions WHERE playerId = ?`).all(id);
    const ordersMp = db.prepare(`SELECT * FROM dc_orders WHERE playerId = ? ORDER BY createdAt DESC LIMIT 50`).all(id);
    const ordersPlay = db.prepare(`SELECT * FROM play_orders WHERE playerId = ? ORDER BY createdAt DESC LIMIT 50`).all(id);
    const ledger = db.prepare(`SELECT l.*, s.id saleId, s.priceCents saleCents, s.method saleMethod, s.note saleNote FROM dc_ledger l LEFT JOIN manual_sales s ON s.ledgerId = l.id
                               WHERE l.playerId = ? ORDER BY l.id DESC LIMIT 100`).all(id);
    const fp = banStore.fingerprints.get(String(id)) || null;
    const bans = banStore.listBans(false).filter((b) => String(b.playerId) === String(id));
    const pushTokens = pushStore.getTokensForPlayer(id).map((t) => ({ ...t, token: `${t.token.slice(0, 14)}…` }));

    // ── tempo de jogo ──
    const pt = typeof authStore.getPlaytime === "function" ? authStore.getPlaytime(id) : { totalSeconds: 0, servers: [] };
    for (const s of pt.servers) {
      const vivo = store.getServer(s.serverId);
      s.serverName = vivo?.name || s.serverName || s.serverId;
      s.online = !!vivo;
    }
    const hoje0 = relogio.inicioDia();
    const dias30 = Array.from({ length: 30 }, (_, i) => relogio.dia(hoje0 - (29 - i) * 86400));
    const porDia = new Map(db.prepare(
      `SELECT day, SUM(seconds) seg, SUM(sessions) sessoes FROM player_server_daily
       WHERE playerId = ? AND day >= ? GROUP BY day`,
    ).all(id, dias30[0]).map((x) => [x.day, x]));
    const tempoDiario = dias30.map((day) => ({ day, seg: porDia.get(day)?.seg || 0, sessoes: porDia.get(day)?.sessoes || 0 }));
    const diasJogadosTotal = db.prepare(`SELECT COUNT(DISTINCT day) c FROM player_server_daily WHERE playerId = ?`).get(id).c;
    const playtime = {
      ...pt,
      sessions: pt.servers.reduce((a, s) => a + s.sessions, 0),
      firstPlayedAt: pt.servers.length ? Math.min(...pt.servers.map((s) => s.firstPlayedAt)) : null,
      lastPlayedAt: pt.servers.length ? Math.max(...pt.servers.map((s) => s.lastPlayedAt)) : null,
      diasJogadosTotal,
      diasJogados30: tempoDiario.filter((d) => d.seg > 0).length,
      tempoDiario,
    };
    const roleta = rouletteStore ? {
      ativa: rouletteStore.activeId,
      progresso: db.prepare(`SELECT * FROM roulette_progress WHERE playerId = ? ORDER BY updatedAt DESC`).all(id),
      giros: db.prepare(`SELECT * FROM roulette_spins WHERE playerId = ? ORDER BY spinId DESC LIMIT 50`).all(id),
      totalGiros: db.prepare(`SELECT COUNT(*) c FROM roulette_spins WHERE playerId = ?`).get(id).c,
    } : null;
    res.json({
      ok: true,
      account: {
        ...account,
        xpToNextLevel: authStore._xpRequiredForLevel(account.level),
        banned: !!banStore.isPlayerBanned(id),
      },
      skins, equipped, sessions, ordersMp, ordersPlay, ledger,
      fingerprints: fp ? fp.devices : [],
      bans, pushTokens, playtime,
      roleta,
    });
  }));

  app.post(`${r}/players`, adminAuth, wrap(async (req, res) => {
    const { accountType, email, password, deviceId, playerName, balanceDC, balanceDS, level } = req.body || {};
    let result;
    if (accountType === "email") {
      if (!email || !password) return bad(res, "email e password são obrigatórios");
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email).trim())) return bad(res, "email inválido");
      if (String(password).length < 6) return bad(res, "senha mínima de 6 caracteres");
      result = await authStore.registerEmail(email, password, deviceId || `admin_${crypto.randomBytes(6).toString("hex")}`);
    } else if (accountType === "guest") {
      result = authStore.registerGuest(deviceId || `admin_${crypto.randomBytes(8).toString("hex")}`);
    } else {
      return bad(res, "accountType deve ser 'email' ou 'guest'");
    }
    const id = result.playerId;
    // sessão criada pelo registro não é do admin: remove
    db.prepare(`DELETE FROM sessions WHERE playerId = ?`).run(id);

    if (playerName) {
      if (!/^[a-zA-Z0-9_]{3,20}$/.test(playerName)) return bad(res, "playerName inválido (3-20, letras/números/_)");
      authStore.setPlayerName(id, playerName);
    }
    const dc = toInt(balanceDC, 0), ds = toInt(balanceDS, 0), lv = toInt(level, 1);
    db.prepare(`UPDATE accounts SET balanceDC = ?, balanceDS = ?, level = ? WHERE playerId = ?`).run(dc, ds, Math.max(1, lv), id);
    if (dc) db.prepare(`INSERT INTO dc_ledger (playerId, delta, balance, source, refId, currency, createdAt) VALUES (?, ?, ?, 'admin', 'conta criada', 'DC', ?)`).run(id, dc, dc, nowSeconds());
    if (ds) db.prepare(`INSERT INTO dc_ledger (playerId, delta, balance, source, refId, currency, createdAt) VALUES (?, ?, ?, 'admin', 'conta criada', 'DS', ?)`).run(id, ds, ds, nowSeconds());

    audit(req, "player.create", id, { accountType, email, playerName });
    res.json({ ok: true, playerId: id });
  }));

  app.patch(`${r}/players/:id`, adminAuth, wrap(async (req, res) => {
    const id = toInt(req.params.id, NaN);
    if (!Number.isInteger(id)) return bad(res, "playerId inválido");
    if (!db.prepare(`SELECT 1 FROM accounts WHERE playerId = ?`).get(id)) return bad(res, "Conta não encontrada", 404);

    const b = req.body || {};
    const sets = [];
    const params = [];
    const novoId = b.playerId === undefined ? id : b.playerId;
    if (!Number.isSafeInteger(novoId) || novoId <= 0) return bad(res, "playerId deve ser um inteiro positivo seguro");
    const mudouId = novoId !== id;
    const tabelasId = ["skins", "equipped_skins", "playtime", "dc_orders", "play_orders", "dc_ledger", "manual_sales", "roulette_progress", "roulette_spins", "quest_progress", "player_daily_activity", "player_server_daily"];
    if (mudouId) {
      if (db.prepare(`SELECT 1 FROM accounts WHERE playerId = ?`).get(novoId) ||
          tabelasId.some((t) => db.prepare(`SELECT 1 FROM ${t} WHERE playerId = ? LIMIT 1`).get(novoId)) ||
          banStore.fingerprints.has(String(novoId)) || banStore.recallTokens.has(String(novoId)) ||
          [...banStore.bans.values()].some((ban) => Number(ban.playerId) === novoId) ||
          [...pushStore.tokens.values()].some((token) => token.playerId === novoId)) {
        return bad(res, "ID já utilizado ou associado a dados existentes", 409);
      }
      sets.push("playerId = ?"); params.push(novoId);
    }
    if (b.playerName !== undefined) {
      if (b.playerName === null || b.playerName === "") {
        sets.push("playerName = NULL");
      } else {
        if (!/^[a-zA-Z0-9_]{3,20}$/.test(b.playerName)) return bad(res, "playerName inválido");
        const dono = db.prepare(`SELECT playerId FROM accounts WHERE playerName = ?`).get(b.playerName);
        if (dono && dono.playerId !== id) return bad(res, "Nome já em uso", 409);
        sets.push("playerName = ?"); params.push(b.playerName);
      }
    }
    if (b.email !== undefined) {
      const email = typeof b.email === "string" ? b.email.trim().toLowerCase() : "";
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return bad(res, "email inválido");
      if (authStore.donoDoEmail(email, id)) return bad(res, "Email já em uso", 409);
      sets.push("email = ?"); params.push(email);
    }
    if (b.password !== undefined) {
      if (String(b.password).length < 6) return bad(res, "senha mínima de 6 caracteres");
      sets.push("passwordHash = ?"); params.push(await bcrypt.hash(String(b.password), 10));
    }
    for (const f of ["level", "xp", "kills", "deaths", "headshots"]) {
      if (b[f] !== undefined) {
        if (!Number.isInteger(b[f]) || b[f] < 0) return bad(res, `${f} deve ser inteiro >= 0`);
        sets.push(`${f} = ?`); params.push(f === "level" ? Math.max(1, b[f]) : b[f]);
      }
    }
    if (sets.length === 0) return bad(res, "nada para atualizar");
    params.push(id);
    db.transaction(() => {
      if (mudouId) {
        db.pragma("defer_foreign_keys = ON");
        db.prepare(`DELETE FROM sessions WHERE playerId = ?`).run(id);
        for (const tabela of tabelasId) db.prepare(`UPDATE ${tabela} SET playerId = ? WHERE playerId = ?`).run(novoId, id);
      }
      db.prepare(`UPDATE accounts SET ${sets.join(", ")} WHERE playerId = ?`).run(...params);
      if (b.password !== undefined) db.prepare(`DELETE FROM sessions WHERE playerId = ?`).run(novoId);
    })();
    if (mudouId) {
      for (const [map, file] of [[banStore.fingerprints, banStore.fingerprintsFile], [banStore.recallTokens, banStore.recallFile]]) {
        if (map.has(String(id))) { map.set(String(novoId), map.get(String(id))); map.delete(String(id)); banStore._saveSoon(file, map); }
      }
      for (const ban of banStore.bans.values()) if (Number(ban.playerId) === id) ban.playerId = novoId;
      banStore._reindexar(); banStore._indexarContasPorIp();
      banStore._saveSoon(banStore.bansFile, banStore.bans);
      for (const token of pushStore.tokens.values()) if (token.playerId === id) { token.playerId = novoId; pushStore._dirty = true; }
      for (const [key, token] of store.tokens) if (token.accountId === id) store.tokens.delete(key);
      store._save(store.tokensFile, store.tokens);
    }

    const safe = { ...b }; delete safe.password;
    audit(req, "player.update", id, safe);
    res.json({ ok: true, playerId: novoId });
  }));

  app.delete(`${r}/players/:id`, adminAuth, wrap((req, res) => {
    const id = toInt(req.params.id, NaN);
    if (!Number.isInteger(id)) return bad(res, "playerId inválido");
    const acc = db.prepare(`SELECT playerId, playerName, email FROM accounts WHERE playerId = ?`).get(id);
    if (!acc) return bad(res, "Conta não encontrada", 404);

    encerrarAcesso(id);
    db.transaction(() => {
      db.prepare(`DELETE FROM sessions WHERE playerId = ?`).run(id);
      db.prepare(`DELETE FROM skins WHERE playerId = ?`).run(id);
      db.prepare(`DELETE FROM equipped_skins WHERE playerId = ?`).run(id);
      db.prepare(`DELETE FROM accounts WHERE playerId = ?`).run(id);
      if (rouletteStore) db.prepare(`DELETE FROM roulette_progress WHERE playerId = ?`).run(id);
      // roulette_spins fica: é histórico, igual pedidos e ledger
      // pedidos e ledger ficam: são registro financeiro
    })();
    audit(req, "player.delete", id, acc);
    res.json({ ok: true });
  }));

  // Admin global: os game servers aplicam no próximo /join/validate e, para quem
  // já está online, no próximo /servers/bans/sync (~20s).
  app.post(`${r}/players/:id/global-admin`, adminAuth, wrap((req, res) => {
    const id = toInt(req.params.id, NaN);
    if (!Number.isInteger(id)) return bad(res, "playerId inválido");
    const enabled = req.body?.enabled;
    if (typeof enabled !== "boolean") return bad(res, "enabled deve ser true ou false");
    if (!authStore.setGlobalAdmin(id, enabled)) return bad(res, "Conta não encontrada", 404);
    audit(req, enabled ? "player.globalAdminGrant" : "player.globalAdminRevoke", id);
    res.json({ ok: true, playerId: id, isGlobalAdmin: enabled });
  }));

  app.post(`${r}/players/:id/sessions/revoke`, adminAuth, wrap((req, res) => {
    const id = toInt(req.params.id, NaN);
    const n = db.prepare(`DELETE FROM sessions WHERE playerId = ?`).run(id).changes;
    encerrarAcesso(id);
    audit(req, "player.revokeSessions", id, { removidas: n });
    res.json({ ok: true, removidas: n });
  }));

  app.post(`${r}/players/:id/skins`, adminAuth, wrap((req, res) => {
    const id = toInt(req.params.id, NaN);
    const skinId = req.body?.skinId;
    if (!Number.isInteger(skinId)) return bad(res, "skinId deve ser inteiro");
    if (!db.prepare(`SELECT 1 FROM accounts WHERE playerId = ?`).get(id)) return bad(res, "Conta não encontrada", 404);
    const ins = db.prepare(`INSERT OR IGNORE INTO skins (playerId, skinId, acquiredAt, expiresAt) VALUES (?, ?, ?, 0)`).run(id, skinId, nowSeconds());
    audit(req, "player.grantSkin", id, { skinId });
    res.json({ ok: true, jaPossuia: ins.changes === 0 });
  }));

  app.delete(`${r}/players/:id/skins/:skinId`, adminAuth, wrap((req, res) => {
    const id = toInt(req.params.id, NaN);
    const skinId = toInt(req.params.skinId, NaN);
    db.transaction(() => {
      db.prepare(`DELETE FROM skins WHERE playerId = ? AND skinId = ?`).run(id, skinId);
      db.prepare(`DELETE FROM equipped_skins WHERE playerId = ? AND skinId = ?`).run(id, skinId);
    })();
    audit(req, "player.removeSkin", id, { skinId });
    res.json({ ok: true });
  }));

  // ══════════════════════════════════════════════════════════════════════════
  // MOEDAS
  // ══════════════════════════════════════════════════════════════════════════
  function ajustarSaldo(playerId, currency, delta, reason, allowNegative) {
    const col = currency === "DS" ? "balanceDS" : "balanceDC";
    const acc = db.prepare(`SELECT balanceDC, balanceDS FROM accounts WHERE playerId = ?`).get(playerId);
    if (!acc) throw { status: 404, message: `Conta ${playerId} não encontrada` };

    const upd = allowNegative
      ? db.prepare(`UPDATE accounts SET ${col} = ${col} + ? WHERE playerId = ?`).run(delta, playerId)
      : db.prepare(`UPDATE accounts SET ${col} = ${col} + ? WHERE playerId = ? AND ${col} + ? >= 0`).run(delta, playerId, delta);
    if (upd.changes === 0) throw { status: 402, message: `Saldo ${currency} insuficiente no player ${playerId}` };

    const novo = db.prepare(`SELECT ${col} AS b FROM accounts WHERE playerId = ?`).get(playerId).b;
    const ins = db.prepare(
      `INSERT INTO dc_ledger (playerId, delta, balance, source, refId, currency, createdAt) VALUES (?, ?, ?, 'admin', ?, ?, ?)`,
    ).run(playerId, delta, novo, reason || null, currency, nowSeconds());
    return { balance: novo, ledgerId: Number(ins.lastInsertRowid) };
  }

  // ── Venda manual (DC vendido por fora) ────────────────────────────────────
  const METODOS_VENDA = ["pix", "dinheiro", "transferencia", "cartao", "cripto", "outro"];
  const MAX_VENDA_CENTS = 10_000_000; // R$ 100.000,00: acima disso é quase certamente erro de digitação
  // Valida os dados de venda vindos do painel. Retorna { priceCents, method, note } ou lança {status,message}.
  function lerVenda(b) {
    const priceCents = b.priceCents;
    if (!Number.isSafeInteger(priceCents) || priceCents < 1 || priceCents > MAX_VENDA_CENTS) {
      throw { status: 400, message: "Valor da venda inválido: informe um valor entre R$ 0,01 e R$ 100.000,00" };
    }
    const method = b.method == null || b.method === "" ? "pix" : String(b.method);
    if (!METODOS_VENDA.includes(method)) throw { status: 400, message: `Método inválido (use: ${METODOS_VENDA.join(", ")})` };
    const note = b.note == null ? null : String(b.note).trim().slice(0, 200) || null;
    return { priceCents, method, note };
  }
  const upsertVenda = db.prepare(`
    INSERT INTO manual_sales (ledgerId, playerId, amountDC, priceCents, method, note, createdAt)
    VALUES (@ledgerId, @playerId, @amountDC, @priceCents, @method, @note, @createdAt)
    ON CONFLICT(ledgerId) DO UPDATE SET priceCents = excluded.priceCents, method = excluded.method, note = excluded.note`);

  app.post(`${r}/coins/adjust`, adminAuth, wrap((req, res) => {
    const { playerId, currency, delta, reason, allowNegative, isSale } = req.body || {};
    const id = toInt(playerId, NaN);
    if (!Number.isInteger(id)) return bad(res, "playerId inválido");
    if (!["DC", "DS"].includes(currency)) return bad(res, "currency deve ser DC ou DS");
    if (!Number.isInteger(delta) || delta === 0) return bad(res, "delta deve ser inteiro diferente de zero");
    if (isSale !== undefined && typeof isSale !== "boolean") return bad(res, "isSale deve ser booleano");
    let venda = null;
    if (isSale) {
      if (currency !== "DC") return bad(res, "Só é possível registrar venda de DC");
      if (delta <= 0) return bad(res, "Venda exige quantidade positiva de DC");
      venda = lerVenda(req.body);
    }
    const motivo = (reason && String(reason).trim()) || (venda ? `venda manual (${venda.method})` : null);

    const out = db.transaction(() => {
      const a = ajustarSaldo(id, currency, delta, motivo, !!allowNegative && !venda);
      let saleId = null;
      if (venda) {
        saleId = Number(upsertVenda.run({ ledgerId: a.ledgerId, playerId: id, amountDC: delta, ...venda, createdAt: nowSeconds() }).lastInsertRowid);
      }
      return { ...a, saleId };
    })();
    if (currency === "DC" && delta > 0) onCredited?.(id, delta, out.balance, "admin");
    audit(req, venda ? "coins.sale" : "coins.adjust", id, { currency, delta, reason: motivo, ...(venda || {}) });
    res.json({ ok: true, playerId: id, currency, balance: out.balance, ledgerId: out.ledgerId, saleId: out.saleId });
  }));

  // Marca (ou corrige) um crédito admin já existente como venda manual.
  app.post(`${r}/coins/ledger/:id/sale`, adminAuth, wrap((req, res) => {
    const lid = toInt(req.params.id, NaN);
    if (!Number.isSafeInteger(lid)) return bad(res, "id do ledger inválido");
    const l = db.prepare(`SELECT * FROM dc_ledger WHERE id = ?`).get(lid);
    if (!l) return bad(res, "Movimentação não encontrada", 404);
    if (l.source !== "admin" || (l.currency || "DC") !== "DC" || !(l.delta > 0)) {
      return bad(res, "Só créditos de DC feitos pelo admin podem ser marcados como venda");
    }
    const venda = lerVenda(req.body || {});
    upsertVenda.run({ ledgerId: lid, playerId: l.playerId, amountDC: l.delta, ...venda, createdAt: l.createdAt });
    audit(req, "coins.markSale", l.playerId, { ledgerId: lid, amountDC: l.delta, ...venda });
    res.json({ ok: true, sale: db.prepare(`SELECT * FROM manual_sales WHERE ledgerId = ?`).get(lid) });
  }));

  app.delete(`${r}/coins/ledger/:id/sale`, adminAuth, wrap((req, res) => {
    const lid = toInt(req.params.id, NaN);
    if (!Number.isSafeInteger(lid)) return bad(res, "id do ledger inválido");
    const s = db.prepare(`SELECT * FROM manual_sales WHERE ledgerId = ?`).get(lid);
    if (!s) return bad(res, "Esta movimentação não está marcada como venda", 404);
    db.prepare(`DELETE FROM manual_sales WHERE ledgerId = ?`).run(lid);
    audit(req, "coins.unmarkSale", s.playerId, { ledgerId: lid, priceCents: s.priceCents });
    res.json({ ok: true });
  }));

  app.get(`${r}/coins/sales`, adminAuth, wrap((req, res) => {
    const limit = Math.max(1, Math.min(500, toInt(req.query.limit, 100)));
    const offset = Math.max(0, toInt(req.query.offset, 0));
    const days = toInt(req.query.days, 0);
    const where = [], params = [];
    if (days > 0) { where.push("s.createdAt >= ?"); params.push(nowSeconds() - Math.min(3650, days) * 86400); }
    if (req.query.playerId) { where.push("s.playerId = ?"); params.push(toInt(req.query.playerId, 0)); }
    const w = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const rows = db.prepare(
      `SELECT s.*, a.playerName FROM manual_sales s LEFT JOIN accounts a ON a.playerId = s.playerId
       ${w} ORDER BY s.createdAt DESC, s.id DESC LIMIT ? OFFSET ?`,
    ).all(...params, limit, offset);
    const tot = db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(priceCents),0) cents, COALESCE(SUM(amountDC),0) dc FROM manual_sales s ${w}`).get(...params);
    res.json({ ok: true, rows, total: tot.n, cents: tot.cents, dc: tot.dc, metodos: METODOS_VENDA });
  }));

  app.post(`${r}/coins/transfer`, adminAuth, wrap((req, res) => {
    const { fromPlayerId, toPlayerId, currency, amount, reason } = req.body || {};
    const from = toInt(fromPlayerId, NaN), to = toInt(toPlayerId, NaN);
    if (!Number.isInteger(from) || !Number.isInteger(to) || from === to) return bad(res, "playerIds inválidos");
    if (!["DC", "DS"].includes(currency)) return bad(res, "currency deve ser DC ou DS");
    if (!Number.isInteger(amount) || amount <= 0) return bad(res, "amount deve ser inteiro > 0");

    const motivo = reason || `transferência ${from} → ${to}`;
    const out = db.transaction(() => {
      const a = ajustarSaldo(from, currency, -amount, motivo, false).balance;
      const b = ajustarSaldo(to, currency, amount, motivo, false).balance;
      return { from: a, to: b };
    })();
    if (currency === "DC") onCredited?.(to, amount, out.to, "admin");
    audit(req, "coins.transfer", `${from}->${to}`, { currency, amount, reason });
    res.json({ ok: true, balances: out });
  }));

  app.get(`${r}/coins/ledger`, adminAuth, wrap((req, res) => {
    const limit = Math.min(500, toInt(req.query.limit, 100));
    const offset = Math.max(0, toInt(req.query.offset, 0));
    const where = [], params = [];
    if (req.query.playerId) { where.push("l.playerId = ?"); params.push(toInt(req.query.playerId, 0)); }
    if (req.query.source === "venda") where.push("EXISTS (SELECT 1 FROM manual_sales s2 WHERE s2.ledgerId = l.id)");
    else if (req.query.source) { where.push("l.source = ?"); params.push(req.query.source); }
    if (req.query.currency) { where.push("l.currency = ?"); params.push(req.query.currency); }
    const w = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const rows = db.prepare(
      `SELECT l.*, a.playerName, s.id saleId, s.priceCents saleCents, s.method saleMethod, s.note saleNote FROM dc_ledger l LEFT JOIN accounts a ON a.playerId = l.playerId
       LEFT JOIN manual_sales s ON s.ledgerId = l.id
       ${w} ORDER BY l.id DESC LIMIT ? OFFSET ?`,
    ).all(...params, limit, offset);
    const total = db.prepare(`SELECT COUNT(*) c FROM dc_ledger l ${w}`).get(...params).c;
    res.json({ ok: true, rows, total });
  }));

  // ══════════════════════════════════════════════════════════════════════════
  // BANIMENTOS
  // ══════════════════════════════════════════════════════════════════════════
  app.get(`${r}/bans`, adminAuth, (req, res) => {
    const all = req.query.all === "1";
    const bans = banStore.listBans(!all).sort((a, b) => b.createdAt - a.createdAt);
    const nomes = new Map();
    for (const b of bans) {
      if (!nomes.has(b.playerId)) {
        const a = db.prepare(`SELECT playerName FROM accounts WHERE playerId = ?`).get(Number(b.playerId));
        nomes.set(b.playerId, a?.playerName || null);
      }
      b.playerName = nomes.get(b.playerId);
    }
    res.json({ ok: true, bans });
  });

  app.post(`${r}/bans`, adminAuth, wrap((req, res) => {
    const { playerId, reason } = req.body || {};
    const id = toInt(playerId, NaN);
    if (!Number.isInteger(id)) return bad(res, "playerId inválido");
    const rec = banStore.banPlayer(id, reason || "Banido pelo painel", "painel");
    encerrarAcesso(id);
    audit(req, "ban.create", id, { reason });
    res.json({ ok: true, ban: rec });
  }));

  app.delete(`${r}/bans/:playerId`, adminAuth, wrap((req, res) => {
    const id = req.params.playerId;
    const n = banStore.unbanPlayer(id);
    audit(req, "ban.remove", id, { removidos: n });
    res.json({ ok: true, removidos: n });
  }));

  // Edita listas de um ban específico (remover IP compartilhado, por ex.)
  app.patch(`${r}/bans/:banId`, adminAuth, wrap((req, res) => {
    const ban = banStore.bans.get(req.params.banId);
    if (!ban) return bad(res, "Ban não encontrado", 404);
    const b = req.body || {};
    for (const f of ["deviceIds", "hardwareIds", "ips"]) {
      if (Array.isArray(b[f])) ban[f] = b[f].map(String);
    }
    if (typeof b.reason === "string") ban.reason = b.reason;
    if (typeof b.active === "boolean") {
      ban.active = b.active;
      if (!b.active) ban.unbannedAt = nowSeconds();
    }
    banStore._reindexar(); // sem isso, IP/device removido continuava bloqueando até reiniciar
    banStore._save(banStore.bansFile, banStore.bans);
    audit(req, "ban.update", req.params.banId, b);
    res.json({ ok: true, ban });
  }));

  app.get(`${r}/bans/settings`, adminAuth, (req, res) => {
    res.json({ ok: true, banByIp: banStore.banByIp });
  });
  app.put(`${r}/bans/settings`, adminAuth, (req, res) => {
    if (typeof req.body?.banByIp === "boolean") banStore.banByIp = req.body.banByIp;
    audit(req, "ban.settings", null, { banByIp: banStore.banByIp });
    res.json({ ok: true, banByIp: banStore.banByIp });
  });

  // ══════════════════════════════════════════════════════════════════════════
  // SERVIDORES
  // ══════════════════════════════════════════════════════════════════════════
  app.get(`${r}/servers`, adminAuth, (req, res) => {
    const now = nowSeconds();
    const rows = [...store.servers.values()].map((s) => ({
      ...s,
      online: now - s.lastHeartbeatAt <= config.heartbeatTTLSeconds,
      secondsSinceHeartbeat: now - s.lastHeartbeatAt,
    }));
    res.json({ ok: true, rows, tokensAtivos: store.tokens.size, heartbeatTTL: config.heartbeatTTLSeconds });
  });

  app.delete(`${r}/servers/:id`, adminAuth, (req, res) => {
    const ok = store.servers.delete(req.params.id);
    if (ok) store._save(store.serversFile, store.servers);
    audit(req, "server.remove", req.params.id);
    res.json({ ok: true, removido: ok });
  });

  app.patch(`${r}/servers/:id`, adminAuth, (req, res) => {
    const s = store.servers.get(req.params.id);
    if (!s) return bad(res, "Servidor não encontrado", 404);
    const b = req.body || {};
    if (["Online", "Cheio", "Offline", "Manutenção"].includes(b.status)) s.status = b.status;
    for (const f of ["name", "description", "discordUrl", "wipeDate", "region"]) {
      if (b[f] !== undefined) s[f] = b[f];
    }
    if (Number.isInteger(b.maxPlayers) && b.maxPlayers > 0) s.maxPlayers = b.maxPlayers;
    store._save(store.serversFile, store.servers);
    audit(req, "server.update", req.params.id, b);
    res.json({ ok: true, server: s });
  });

  // ══════════════════════════════════════════════════════════════════════════
  // PEDIDOS
  // ══════════════════════════════════════════════════════════════════════════
  app.get(`${r}/orders`, adminAuth, wrap((req, res) => {
    const provider = req.query.provider === "play" ? "play" : "mp";
    const limit = Math.min(500, toInt(req.query.limit, 100));
    const offset = Math.max(0, toInt(req.query.offset, 0));
    const where = [], params = [];
    if (req.query.status) { where.push("o.status = ?"); params.push(req.query.status); }
    if (req.query.playerId) { where.push("o.playerId = ?"); params.push(toInt(req.query.playerId, 0)); }
    if (req.query.hours) { where.push("o.createdAt >= ?"); params.push(nowSeconds() - toInt(req.query.hours, 24) * 3600); }
    if (req.query.q) {
      const q = `%${req.query.q}%`;
      if (provider === "mp") { where.push("(o.orderId LIKE ? OR o.paymentId LIKE ? OR a.playerName LIKE ?)"); params.push(q, q, q); }
      else { where.push("(o.purchaseToken LIKE ? OR o.gpOrderId LIKE ? OR a.playerName LIKE ?)"); params.push(q, q, q); }
    }
    const w = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const table = provider === "mp" ? "dc_orders" : "play_orders";
    const rows = db.prepare(
      `SELECT o.*, a.playerName FROM ${table} o LEFT JOIN accounts a ON a.playerId = o.playerId
       ${w} ORDER BY o.createdAt DESC LIMIT ? OFFSET ?`,
    ).all(...params, limit, offset);
    const total = db.prepare(`SELECT COUNT(*) c FROM ${table} o LEFT JOIN accounts a ON a.playerId = o.playerId ${w}`).get(...params).c;
    const porStatus = db.prepare(`SELECT status, COUNT(*) n FROM ${table} GROUP BY status`).all();
    res.json({ ok: true, provider, rows, total, porStatus });
  }));

  // Reconciliação: consulta o MP e processa (idempotente)
  app.post(`${r}/orders/mp/:orderId/reconcile`, adminAuth, wrap(async (req, res) => {
    const order = shopStore.getOrder(req.params.orderId);
    if (!order) return bad(res, "Pedido não encontrado", 404);
    const payment = order.paymentId ? { id: order.paymentId } : await findPaymentByOrderId(order.orderId);
    if (!payment?.id) {
      audit(req, "order.reconcile", order.orderId, { resultado: "sem pagamento no MP" });
      return res.json({ ok: true, found: false, order: shopStore.getOrder(order.orderId) });
    }
    const result = await processPayment(payment.id, { shopStore, logger, onCredited });
    audit(req, "order.reconcile", order.orderId, result);
    res.json({ ok: true, found: true, result, order: shopStore.getOrder(order.orderId) });
  }));

  // Crédito manual forçado (ex.: pagamento confirmado por fora, status 'review')
  app.post(`${r}/orders/mp/:orderId/force-credit`, adminAuth, wrap((req, res) => {
    const order = shopStore.getOrder(req.params.orderId);
    if (!order) return bad(res, "Pedido não encontrado", 404);
    if (order.creditedAt) return bad(res, "Pedido já creditado", 409);
    const result = shopStore.creditOrder(order.orderId, {
      id: order.paymentId || `manual_${nowSeconds()}`,
      payment_method_id: order.paymentMethod || "manual",
      transaction_amount: order.priceCents / 100,
    });
    if (result.credited) onCredited?.(result.playerId, result.totalDC, result.balanceDC, order.orderId);
    audit(req, "order.forceCredit", order.orderId, { ...result, reason: req.body?.reason });
    res.json({ ok: true, result });
  }));

  app.post(`${r}/orders/mp/:orderId/status`, adminAuth, wrap((req, res) => {
    const { status, reason } = req.body || {};
    if (!["pending", "approved", "rejected", "cancelled", "expired", "review", "failed", "refunded"].includes(status)) return bad(res, "status inválido");
    const order = shopStore.getOrder(req.params.orderId);
    if (!order) return bad(res, "Pedido não encontrado", 404);
    db.prepare(`UPDATE dc_orders SET status = ?, failReason = COALESCE(?, failReason) WHERE orderId = ?`).run(status, reason || null, order.orderId);
    audit(req, "order.setStatus", order.orderId, { status, reason });
    res.json({ ok: true, order: shopStore.getOrder(order.orderId) });
  }));

  // Reconsulta a compra no Google e credita se estiver paga (idempotente).
  // Use isto em vez de ajustar DC na mão: o ajuste manual não marca o pedido
  // como creditado e, quando o jogo reenvia a compra, o jogador recebe 2x.
  app.post(`${r}/orders/play/:token/reconcile`, adminAuth, wrap(async (req, res) => {
    const order = googleShop.get(req.params.token);
    if (!order) return bad(res, "Pedido não encontrado", 404);
    const result = await verificarECreditar(
      { productId: order.productId, purchaseToken: order.purchaseToken, playerId: order.playerId },
      { googleShop, logger, onCredited },
    );
    audit(req, "order.playReconcile", order.purchaseToken.slice(0, 16), result);
    res.json({ ok: true, result, order: googleShop.get(order.purchaseToken) });
  }));

  app.post(`${r}/orders/play/:token/revoke`, adminAuth, wrap((req, res) => {
    const result = googleShop.revoke(req.params.token, req.body?.reason || "revogado pelo painel");
    audit(req, "order.playRevoke", req.params.token.slice(0, 16), result);
    res.json({ ok: true, result });
  }));

  // ══════════════════════════════════════════════════════════════════════════
  // RELATÓRIOS
  // ══════════════════════════════════════════════════════════════════════════
  app.get(`${r}/reports/sales`, adminAuth, wrap((req, res) => {
    const days = Math.min(365, toInt(req.query.days, 30));
    const desde = nowSeconds() - days * 86400;
    const mp = db.prepare(
      `SELECT date(creditedAt, 'unixepoch') dia, COUNT(*) n, SUM(priceCents) cents, SUM(amountDC + bonusDC) dc
       FROM dc_orders WHERE status='approved' AND creditedAt >= ? GROUP BY dia ORDER BY dia`,
    ).all(desde);
    const play = db.prepare(
      `SELECT date(creditedAt, 'unixepoch') dia, COUNT(*) n, SUM(totalDC) dc
       FROM play_orders WHERE status='credited' AND creditedAt >= ? GROUP BY dia ORDER BY dia`,
    ).all(desde);
    const porPacote = db.prepare(
      `SELECT packageId, COUNT(*) n, SUM(priceCents) cents FROM dc_orders
       WHERE status='approved' AND creditedAt >= ? GROUP BY packageId ORDER BY n DESC`,
    ).all(desde);
    const porPacotePlay = db.prepare(
      `SELECT productId packageId, COUNT(*) n, SUM(totalDC) dc FROM play_orders
       WHERE status='credited' AND creditedAt >= ? GROUP BY productId ORDER BY n DESC`,
    ).all(desde);
    const funil = db.prepare(
      `SELECT status, COUNT(*) n FROM dc_orders WHERE createdAt >= ? GROUP BY status`,
    ).all(desde);
    const metodos = db.prepare(
      `SELECT COALESCE(paymentMethod,'?') metodo, COUNT(*) n, SUM(priceCents) cents FROM dc_orders
       WHERE status='approved' AND creditedAt >= ? GROUP BY metodo ORDER BY n DESC`,
    ).all(desde);
    const skins = db.prepare(
      `SELECT skinId, COUNT(*) n FROM skins WHERE acquiredAt >= ? GROUP BY skinId ORDER BY n DESC LIMIT 20`,
    ).all(desde);
    const manual = db.prepare(
      `SELECT date(createdAt, 'unixepoch') dia, COUNT(*) n, SUM(priceCents) cents, SUM(amountDC) dc
       FROM manual_sales WHERE createdAt >= ? GROUP BY dia ORDER BY dia`,
    ).all(desde);
    const metodosManual = db.prepare(
      `SELECT COALESCE(method,'?') metodo, COUNT(*) n, SUM(priceCents) cents FROM manual_sales
       WHERE createdAt >= ? GROUP BY metodo ORDER BY cents DESC`,
    ).all(desde);
    res.json({ ok: true, days, mp, play, manual, porPacote, porPacotePlay, funil, metodos, metodosManual, skins });
  }));

  app.get(`${r}/reports/players`, adminAuth, wrap((req, res) => {
    const days = Math.min(365, toInt(req.query.days, 30));
    const desde = nowSeconds() - days * 86400;
    const cadastros = db.prepare(
      `SELECT date(createdAt, 'unixepoch') dia, COUNT(*) n, SUM(accountType='guest') guests
       FROM accounts WHERE createdAt >= ? GROUP BY dia ORDER BY dia`,
    ).all(desde);
    const niveis = db.prepare(
      `SELECT CASE WHEN level < 5 THEN '1-4' WHEN level < 10 THEN '5-9' WHEN level < 20 THEN '10-19'
                   WHEN level < 40 THEN '20-39' ELSE '40+' END faixa, COUNT(*) n
       FROM accounts GROUP BY faixa`,
    ).all();
    const metric = ["kills", "level", "balanceDC", "balanceDS", "headshots"].includes(req.query.top) ? req.query.top : "kills";
    const top = db.prepare(
      `SELECT playerId, playerName, level, kills, deaths, headshots, balanceDC, balanceDS
       FROM accounts ORDER BY ${metric} DESC LIMIT 20`,
    ).all();
    const ativos = pushStore.tokens.size
      ? [...pushStore.tokens.values()].filter((t) => nowSeconds() - (t.lastSeenAt || 0) < 86400 * 7).length
      : null;
    res.json({ ok: true, days, cadastros, niveis, top, metric, ativos7dPush: ativos });
  }));

  registrarRotasRelatorios(app, r, adminAuth, wrap, {
    db, relogio, store, config, skinCatalog, logger,
  });

  registrarRotasBanDispositivo(app, r, adminAuth, wrap, { db, banStore, encerrarAcesso, audit, logger });

  // ══════════════════════════════════════════════════════════════════════════
  // SKINS
  // ══════════════════════════════════════════════════════════════════════════
  function lerSkinsRaw() {
    try {
      if (fs.existsSync(skinsPath)) return JSON.parse(fs.readFileSync(skinsPath, "utf8"));
    } catch (e) {
      logger.error(`[Admin] skins.json inválido: ${e.message}`);
    }
    return { skins: [] };
  }

  app.get(`${r}/skins`, adminAuth, (req, res) => {
    const raw = lerSkinsRaw();
    const owners = new Map(db.prepare(`SELECT skinId, COUNT(*) n FROM skins GROUP BY skinId`).all().map((x) => [x.skinId, x.n]));
    const skins = (raw.skins || []).map((s) => ({ ...s, owners: owners.get(s.skinId) || 0 }));
    res.json({ ok: true, skins, carregadas: skinCatalog.entries.size });
  });

  function validarSkins(list) {
    if (!Array.isArray(list)) return "skins deve ser array";
    const ids = new Set();
    for (const s of list) {
      if (!Number.isInteger(s.skinId)) return `skinId inválido: ${s.skinId}`;
      if (ids.has(s.skinId)) return `skinId duplicado: ${s.skinId}`;
      ids.add(s.skinId);
      if (typeof s.price !== "number" || s.price < 0) return `skin ${s.skinId}: price inválido`;
      if (s.currency !== undefined && !["DC", "DS"].includes(s.currency)) return `skin ${s.skinId}: currency deve ser DC ou DS`;
      if (s.slotKey !== undefined && s.slotKey !== null && typeof s.slotKey !== "string") return `skin ${s.skinId}: slotKey inválido`;
    }
    return null;
  }

  function salvarSkins(list) {
    const raw = lerSkinsRaw();
    raw.skins = list.map((s) => ({
      skinId: s.skinId,
      name: s.name || undefined,
      price: s.price,
      currency: s.currency || "DC",
      available: s.available !== false,
      slotKey: s.slotKey || null,
    }));
    escreverAtomico(skinsPath, JSON.stringify(raw, null, 2));
    return skinCatalog.reload();
  }

  app.put(`${r}/skins`, adminAuth, wrap((req, res) => {
    const list = req.body?.skins;
    const err = validarSkins(list);
    if (err) return bad(res, err);
    const n = salvarSkins(list);
    audit(req, "skins.replaceAll", null, { total: list.length });
    res.json({ ok: true, carregadas: n });
  }));

  app.post(`${r}/skins`, adminAuth, wrap((req, res) => {
    const s = req.body || {};
    const raw = lerSkinsRaw();
    const list = (raw.skins || []).filter((x) => x.skinId !== s.skinId);
    list.push(s);
    list.sort((a, b) => a.skinId - b.skinId);
    const err = validarSkins(list);
    if (err) return bad(res, err);
    const n = salvarSkins(list);
    audit(req, "skins.upsert", s.skinId, s);
    res.json({ ok: true, carregadas: n });
  }));

  app.delete(`${r}/skins/:skinId`, adminAuth, wrap((req, res) => {
    const skinId = toInt(req.params.skinId, NaN);
    const raw = lerSkinsRaw();
    const list = (raw.skins || []).filter((x) => x.skinId !== skinId);
    const n = salvarSkins(list);
    audit(req, "skins.delete", skinId);
    res.json({ ok: true, carregadas: n });
  }));

  app.post(`${r}/skins/reload`, adminAuth, (req, res) => {
    const n = skinCatalog.reload();
    audit(req, "skins.reload", null, { carregadas: n });
    res.json({ ok: true, carregadas: n });
  });

  // ══════════════════════════════════════════════════════════════════════════
  // CONJUNTOS / PROMOÇÕES (AIRDROP)
  // ══════════════════════════════════════════════════════════════════════════
  if (bundleStore && promoStore) {
    require("./ofertas").registrarRotasAdminOfertas(app, {
      r, adminAuth, wrap, audit, db, bundleStore, promoStore, skinsRaw: lerSkinsRaw,
    });
  }

  // ══════════════════════════════════════════════════════════════════════════
  // ROLETA
  // ══════════════════════════════════════════════════════════════════════════
  if (rouletteStore) {
    db.exec(`CREATE INDEX IF NOT EXISTS idx_roulette_spins_roulette ON roulette_spins(rouletteId, createdAt)`);

    const vazioRoleta = () => ({ activeRouletteId: null, roulettes: [] });

    app.get(`${r}/roulette`, adminAuth, wrap((req, res) => {
      let raw, erros = [], avisos = [];
      try {
        raw = rouletteStore.lerRaw();
        const v = rouletteStore.validarRaw(raw);
        erros = v.erros;
        avisos = v.avisos;
      } catch (e) {
        raw = vazioRoleta();
        erros = [e.message];
      }

      const resumo = db.prepare(
        `SELECT rouletteId, COUNT(*) giros, COUNT(DISTINCT playerId) jogadores, MAX(createdAt) ultimo
         FROM roulette_spins GROUP BY rouletteId`,
      ).all();

      const skins = (lerSkinsRaw().skins || []).map((s) => ({
        skinId: s.skinId,
        name: s.name || null,
        slotKey: s.slotKey || null,
        available: s.available !== false,
      }));

      res.json({ ok: true, raw, ativaCarregada: rouletteStore.activeId, erros, avisos, resumo, skins });
    }));

    // Validação estrita: qualquer roleta inválida recusa o arquivo inteiro.
    app.put(`${r}/roulette`, adminAuth, wrap((req, res) => {
      const novo = req.body?.config;
      if (!novo || typeof novo !== "object" || !Array.isArray(novo.roulettes)) {
        return bad(res, "config deve ter roulettes: []");
      }
      const ativaAntes = rouletteStore.activeId;
      const x = rouletteStore.salvarRaw(novo);
      audit(req, "roulette.save", x.activeId, { total: x.count, ativaAntes, avisos: x.avisos });
      res.json({ ok: true, ...x });
    }));

    app.post(`${r}/roulette/validate`, adminAuth, wrap((req, res) => {
      const v = rouletteStore.validarRaw(req.body?.config);
      res.json({ ok: true, erros: v.erros, avisos: v.avisos, activeId: v.activeId, count: v.map.size });
    }));

    app.post(`${r}/roulette/reload`, adminAuth, wrap((req, res) => {
      const count = rouletteStore.reload();
      audit(req, "roulette.reload", rouletteStore.activeId, { count });
      res.json({ ok: true, count, activeId: rouletteStore.activeId });
    }));

    // Simula o rascunho do painel (não precisa estar salvo).
    app.post(`${r}/roulette/simulate`, adminAuth, wrap((req, res) => {
      const b = req.body || {};
      let raw = b.roulette;
      if (!raw && b.rouletteId) {
        raw = (rouletteStore.lerRaw().roulettes || []).find((x) => x.rouletteId === b.rouletteId);
      }
      if (!raw) return bad(res, "informe roulette ou rouletteId");

      const sim = rouletteStore.simular(raw, {
        spins: b.spins,
        players: b.players,
        maxSpinsPerPlayer: b.maxSpinsPerPlayer,
      });
      res.json({ ok: true, sim });
    }));

    app.get(`${r}/roulette/stats`, adminAuth, wrap((req, res) => {
      const rid = String(req.query.rouletteId || rouletteStore.activeId || "");
      if (!rid) return bad(res, "informe rouletteId");

      const days = Math.max(1, Math.min(365, toInt(req.query.days, 30)));
      const desde = relogio.inicioDia() - (days - 1) * 86400; // inclui hoje
      const W = `rouletteId = ? AND createdAt >= ?`;
      const P = [rid, desde];

      const totais = db.prepare(
        `SELECT COUNT(*) giros, COALESCE(SUM(wasFree),0) gratis, COALESCE(SUM(charged),0) gasto,
                MAX(currency) moeda, COALESCE(SUM(pityTriggered),0) pity,
                COALESCE(SUM(alreadyOwned),0) duplicatas, COUNT(DISTINCT playerId) jogadores,
                COALESCE(SUM(rarity = 'legendary'),0) lendarios
         FROM roulette_spins WHERE ${W}`,
      ).get(...P);

      const reembolsos = db.prepare(
        `SELECT refundCurrency currency, SUM(refundAmount) total FROM roulette_spins
         WHERE ${W} AND alreadyOwned = 1 AND refundAmount > 0 GROUP BY refundCurrency`,
      ).all(...P);

      const porRaridade = db.prepare(
        `SELECT rarity, COUNT(*) n FROM roulette_spins WHERE ${W} GROUP BY rarity`,
      ).all(...P);

      const porSlot = db.prepare(
        `SELECT slotIndex, skinId, rarity, COUNT(*) n FROM roulette_spins
         WHERE ${W} GROUP BY slotIndex, skinId, rarity ORDER BY slotIndex`,
      ).all(...P);

      const diaRows = new Map(db.prepare(
        `SELECT date(createdAt, 'unixepoch', ?) day, COUNT(*) giros, COALESCE(SUM(charged),0) gasto,
                COUNT(DISTINCT playerId) jogadores
         FROM roulette_spins WHERE ${W} GROUP BY day`,
      ).all(relogio.mod, ...P).map((x) => [x.day, x]));

      const porDia = Array.from({ length: days }, (_, i) => {
        const day = relogio.dia(desde + i * 86400);
        const x = diaRows.get(day);
        return { day, giros: x?.giros || 0, gasto: x?.gasto || 0, jogadores: x?.jogadores || 0 };
      });

      const top = db.prepare(
        `SELECT s.playerId, a.playerName, COUNT(*) giros, COALESCE(SUM(s.charged),0) gasto,
                COALESCE(SUM(s.rarity = 'legendary'),0) lendarios
         FROM roulette_spins s LEFT JOIN accounts a ON a.playerId = s.playerId
         WHERE s.rouletteId = ? AND s.createdAt >= ?
         GROUP BY s.playerId ORDER BY giros DESC LIMIT 15`,
      ).all(...P);

      const recentes = db.prepare(
        `SELECT s.*, a.playerName FROM roulette_spins s LEFT JOIN accounts a ON a.playerId = s.playerId
         WHERE s.rouletteId = ? ORDER BY s.spinId DESC LIMIT 40`,
      ).all(rid);

      const cfg = rouletteStore.roulettes.get(rid) || null;
      const hardAt = cfg?.pity.hardAt || 0;

      const progresso = db.prepare(
        `SELECT COUNT(*) jogadores, COALESCE(SUM(freeSpinsAvailable),0) gratisPendentes,
                AVG(spinsSinceLegendary) mediaSemLendario,
                COALESCE(SUM(CASE WHEN ? > 0 AND spinsSinceLegendary >= ? - 5 THEN 1 ELSE 0 END),0) pertoDoPity
         FROM roulette_progress WHERE rouletteId = ?`,
      ).get(hardAt, hardAt, rid);

      res.json({
        ok: true,
        rouletteId: rid,
        days,
        ativa: rid === rouletteStore.activeId,
        config: cfg ? {
          price: cfg.price,
          currency: cfg.currency,
          pity: cfg.pity,
          slots: cfg.slots,
          esperado: {
            common: cfg.displayChances.common / 100,
            rare: cfg.displayChances.rare / 100,
            legendary: cfg.displayChances.legendary / 100,
          },
        } : null,
        totais, reembolsos, porRaridade, porSlot, porDia, top, recentes, progresso,
      });
    }));

    // Ajusta o progresso de um jogador. addFreeSpins soma; os demais campos definem o valor.
    app.patch(`${r}/players/:id/roulette/:rid`, adminAuth, wrap((req, res) => {
      const id = toInt(req.params.id, NaN);
      const rid = String(req.params.rid || "");
      if (!Number.isInteger(id)) return bad(res, "playerId inválido");
      if (!rid) return bad(res, "rouletteId inválido");
      if (!db.prepare(`SELECT 1 FROM accounts WHERE playerId = ?`).get(id)) return bad(res, "Conta não encontrada", 404);

      const b = req.body || {};
      const antes = db.prepare(
        `SELECT totalSpins, freeSpinProgress, freeSpinsAvailable, spinsSinceLegendary
         FROM roulette_progress WHERE playerId = ? AND rouletteId = ?`,
      ).get(id, rid) || { totalSpins: 0, freeSpinProgress: 0, freeSpinsAvailable: 0, spinsSinceLegendary: 0 };

      const depois = { ...antes };
      for (const f of ["freeSpinsAvailable", "freeSpinProgress", "spinsSinceLegendary"]) {
        if (b[f] === undefined) continue;
        if (!Number.isInteger(b[f]) || b[f] < 0) return bad(res, `${f} deve ser inteiro >= 0`);
        depois[f] = b[f];
      }
      if (b.addFreeSpins !== undefined) {
        if (!Number.isInteger(b.addFreeSpins) || b.addFreeSpins === 0) return bad(res, "addFreeSpins deve ser inteiro diferente de zero");
        depois.freeSpinsAvailable = Math.max(0, depois.freeSpinsAvailable + b.addFreeSpins);
      }

      rouletteStore._stmt.upsertProgress.run(
        id, rid, depois.totalSpins, depois.freeSpinProgress,
        depois.freeSpinsAvailable, depois.spinsSinceLegendary, nowSeconds(),
      );

      audit(req, "roulette.player.update", id, { rouletteId: rid, antes, depois });
      res.json({ ok: true, progresso: depois });
    }));

    app.delete(`${r}/players/:id/roulette/:rid`, adminAuth, wrap((req, res) => {
      const id = toInt(req.params.id, NaN);
      if (!Number.isInteger(id)) return bad(res, "playerId inválido");
      const n = db.prepare(`DELETE FROM roulette_progress WHERE playerId = ? AND rouletteId = ?`).run(id, req.params.rid).changes;
      audit(req, "roulette.player.reset", id, { rouletteId: req.params.rid, removido: n > 0 });
      res.json({ ok: true, removido: n > 0 });
    }));
  } else {
    logger.warn("[Admin] rouletteStore não informado — aba Roleta indisponível.");
  }

  // ══════════════════════════════════════════════════════════════════════════
  // PACOTES DC
  // ══════════════════════════════════════════════════════════════════════════
  app.get(`${r}/packages`, adminAuth, (req, res) => {
    const vendas = new Map(db.prepare(`SELECT packageId, COUNT(*) n FROM dc_orders WHERE status='approved' GROUP BY packageId`).all().map((x) => [x.packageId, x.n]));
    const vendasPlay = new Map(db.prepare(`SELECT productId, COUNT(*) n FROM play_orders WHERE status='credited' GROUP BY productId`).all().map((x) => [x.productId, x.n]));
    res.json({
      ok: true,
      packages: DC_PACKAGES.map((p) => ({ ...p, vendasMp: vendas.get(p.packageId) || 0, vendasPlay: vendasPlay.get(p.packageId) || 0 })),
      persistido: fs.existsSync(packagesPath),
    });
  });

  app.put(`${r}/packages`, adminAuth, wrap((req, res) => {
    const list = req.body?.packages;
    const err = validarPacotes(list);
    if (err) return bad(res, err);
    aplicarPacotes(list);
    escreverAtomico(packagesPath, JSON.stringify({ packages: DC_PACKAGES }, null, 2));
    audit(req, "packages.replaceAll", null, { total: list.length });
    res.json({ ok: true, packages: DC_PACKAGES });
  }));

  // ══════════════════════════════════════════════════════════════════════════
  // CONFIG
  // ══════════════════════════════════════════════════════════════════════════
  app.get(`${r}/config`, adminAuth, (req, res) => {
    let disco = null;
    try { disco = JSON.parse(fs.readFileSync(configPath, "utf8")); } catch { /* sem disco */ }
    res.json({ ok: true, memoria: config, disco, camposHot: CAMPOS_HOT, camposRestart: CAMPOS_RESTART });
  });

  app.put(`${r}/config`, adminAuth, wrap((req, res) => {
    const novo = req.body?.config;
    const err = validarConfig(novo);
    if (err) return bad(res, err);

    const precisaRestart = CAMPOS_RESTART.filter((f) => JSON.stringify(config[f]) !== JSON.stringify(novo[f]));

    // disco primeiro: se falhar, memória continua coerente com o arquivo antigo
    escreverAtomico(configPath, JSON.stringify(novo, null, 2));

    // memória: campos hot em cima do objeto compartilhado (as rotas leem config.*)
    for (const f of CAMPOS_HOT) {
      if (novo[f] !== undefined) config[f] = novo[f];
      else delete config[f];
    }
    // campos de restart também vão pra memória (só não têm efeito até reiniciar)
    for (const f of CAMPOS_RESTART) {
      if (novo[f] !== undefined) config[f] = novo[f];
    }
    logger.currentLevel = logger.levels[novo.logLevel] ?? logger.currentLevel;

    audit(req, "config.update", null, { precisaRestart });
    res.json({ ok: true, precisaRestart });
  }));

  app.post(`${r}/config/generate-secret`, adminAuth, (req, res) => {
    res.json({ ok: true, secret: crypto.randomBytes(32).toString("hex") });
  });

  // ══════════════════════════════════════════════════════════════════════════
  // PUSH / CHAT / PLAY
  // ══════════════════════════════════════════════════════════════════════════
  app.get(`${r}/push/stats`, adminAuth, (req, res) => {
    const agora = nowSeconds();
    const recs = [...pushStore.tokens.values()];
    res.json({
      ok: true,
      ...pushStore.getStats(),
      fcmEnabled: !!fcm?.enabled,
      dryRun: !!fcm?.dryRun,
      ativos24h: recs.filter((t) => agora - (t.lastSeenAt || 0) < 86400).length,
      inativos7d: recs.filter((t) => agora - (t.lastSeenAt || 0) > 7 * 86400).length,
      candidatosReengajamento: pushStore.listCandidatosReengajamento({
        inatividadeMinHoras: config.push?.reengagementInactiveHours ?? 24,
        inatividadeMaxDias: config.push?.reengagementMaxInactiveDays ?? 30,
        cooldownHoras: config.push?.reengagementCooldownHours ?? 48,
        horaLocalMin: 0, horaLocalMax: 23,
        maxSemRetorno: config.push?.reengagementMaxStreak ?? 4,
      }).length,
    });
  });

  app.post(`${r}/push/send`, adminAuth, wrap(async (req, res) => {
    const { playerId, playerIds, all, title, body, priority } = req.body || {};
    if (!title || !body) return bad(res, "title e body são obrigatórios");
    let tokens = [];
    if (all === true) tokens = [...pushStore.tokens.keys()];
    else if (Array.isArray(playerIds)) {
      for (const list of pushStore.getTokensForPlayers(playerIds).values()) tokens.push(...list.map((t) => t.token));
    } else if (playerId != null) tokens = pushStore.getTokensForPlayer(playerId).map((t) => t.token);
    else return bad(res, "informe playerId, playerIds ou all=true");
    if (tokens.length === 0) return res.json({ ok: true, enviados: 0, tokens: 0 });

    const resultados = await fcm.sendToTokens(tokens, {
      title, body,
      channelId: "novidades",
      priority: priority === "high" ? "high" : "normal",
      collapseKey: "admin_msg",
      ttlSeconds: 12 * 3600,
      data: { tipo: "admin" },
    });
    let enviados = 0, invalidos = 0;
    for (const x of resultados) {
      if (x.ok) enviados++;
      else if (x.invalid) { pushStore.removeToken(x.token); invalidos++; }
    }
    audit(req, "push.send", all ? "all" : playerId ?? "lista", { title, tokens: tokens.length, enviados });
    res.json({ ok: true, tokens: tokens.length, enviados, invalidos, fcmEnabled: !!fcm?.enabled });
  }));

  app.get(`${r}/play/status`, adminAuth, (req, res) => {
    res.json({ ok: true, status: playWatcher ? playWatcher.status() : null });
  });
  app.post(`${r}/play/check`, adminAuth, wrap(async (req, res) => {
    if (!playWatcher) return bad(res, "PlayWatcher indisponível");
    const result = await playWatcher.check({ manual: true });
    audit(req, "play.check", null, result);
    res.json({ ok: true, result });
  }));

  // ══════════════════════════════════════════════════════════════════════════
  // LOGS & AUDITORIA
  // ══════════════════════════════════════════════════════════════════════════
  app.get(`${r}/logs`, adminAuth, (req, res) => {
    const limit = Math.min(3000, toInt(req.query.limit, 300));
    const level = req.query.level;
    const q = String(req.query.q || "").toLowerCase();
    const after = toInt(req.query.after, 0);
    let rows = logs.buffer;
    if (after) rows = rows.filter((e) => e.seq > after);
    if (level && level !== "all") rows = rows.filter((e) => e.level === level);
    if (q) rows = rows.filter((e) => e.msg.toLowerCase().includes(q));
    res.json({ ok: true, rows: rows.slice(-limit), lastSeq: logs.buffer.length ? logs.buffer[logs.buffer.length - 1].seq : 0 });
  });

  app.get(`${r}/logs/stream`, adminAuth, (req, res) => {
    res.set({
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.flushHeaders?.();
    res.write(`: conectado\n\n`);
    const fn = (entry) => res.write(`data: ${JSON.stringify(entry)}\n\n`);
    logs.listeners.add(fn);
    const ping = setInterval(() => res.write(`: ping\n\n`), 25000);
    req.on("close", () => {
      logs.listeners.delete(fn);
      clearInterval(ping);
    });
  });

  app.get(`${r}/audit`, adminAuth, (req, res) => {
    const limit = Math.min(500, toInt(req.query.limit, 100));
    const offset = Math.max(0, toInt(req.query.offset, 0));
    const where = [], params = [];
    if (req.query.action) { where.push("action LIKE ?"); params.push(`${req.query.action}%`); }
    if (req.query.target) { where.push("target = ?"); params.push(String(req.query.target)); }
    const w = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const rows = db.prepare(`SELECT * FROM admin_audit ${w} ORDER BY id DESC LIMIT ? OFFSET ?`).all(...params, limit, offset);
    const total = db.prepare(`SELECT COUNT(*) c FROM admin_audit ${w}`).get(...params).c;
    res.json({ ok: true, rows, total });
  });
  // MISSÕES
  // ══════════════════════════════════════════════════════════════════════════
  if (questStore) {
    registrarRotasAdminMissoes(app, { logger, questStore, adminAuth, audit, prefix: r });
  } else {
    logger.warn("[Admin] questStore não informado — aba Missões indisponível.");
  }

  // ══════════════════════════════════════════════════════════════════════════
  // DENÚNCIAS
  // ══════════════════════════════════════════════════════════════════════════
  if (reportStore) {
    registrarRotasAdminDenuncias(app, { reportStore, banStore, adminAuth, audit, wrap, prefix: r });
  } else {
    logger.warn("[Admin] reportStore não informado — aba Denúncias indisponível.");
  }
  logger.info("[Admin] Painel disponível em /admin — API em /admin/api");
}

module.exports = { registrarRotasAdmin, validarConfig, validarPacotes };
