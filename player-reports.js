"use strict";

/**
 * Denúncias de jogadores (player reports).
 *
 * Fluxo:
 *   cliente (tela de morte) → Command Mirror (só motivo + comentário)
 *   servidor de partida     → POST /player-reports (X-Server-Key)
 *                             quem denunciou / quem foi denunciado vêm do SERVIDOR
 *                             (registrados na hora da morte), nunca do cliente.
 *   painel                  → /admin/api/player-reports/...  (registrarRotasAdminDenuncias)
 *   painel ADM do jogo      → GET /player-reports?serverId=...  (X-Server-Key, só leitura)
 *                             denúncias ABERTAS daquele servidor; quem pede é o servidor de partida.
 *
 * Tabela: player_reports no accounts.db.
 *
 * Respostas do POST /player-reports:
 *   200 { ok:true, id }                         gravada
 *   400 { ok:false, error }                     corpo inválido (tipos, tamanhos, motivo)
 *   401 { ok:false, error }                     X-Server-Key ausente/errada (serverAuth)
 *   409 { ok:false, duplicate:true, id, error } mesmo denunciante → mesmo denunciado em < 10 min
 *   413 { ok:false, error }                     corpo grande demais (body-parser)
 *   429 { ok:false, error }                     denunciante passou do teto por hora
 */

// Mesma ordem/códigos de DenunciaRegras.Codigos no jogo.
const REASONS = [
  { code: "hack", label: "Hack" },
  { code: "toxic", label: "Tóxico" },
  { code: "team_limit", label: "Limite de time" },
  { code: "bug_exploit", label: "Exploração de bug" },
  { code: "offensive_name", label: "Nome ofensivo" },
  { code: "scam", label: "Golpe / Scam" },
  { code: "other", label: "Outro" },
  // Gerada pelo próprio servidor de partida (anti-cheat de mira), nunca pelo jogador.
  { code: "anticheat", label: "Anti-cheat (automático)" },
];
const REASON_CODES = new Set(REASONS.map((r) => r.code));

const STATUSES = ["open", "reviewed", "dismissed", "actioned"];

const MAX_COMMENT = 200;
const MAX_NAME = 64;
const MAX_WEAPON = 64;
const MAX_SERVER_ID = 64;
const MAX_NOTE = 500;
const MAX_PLAYER_ID = 2147483647;
const MAX_SERVER_LIST = 100;

const DEDUP_WINDOW_SECONDS = 600;
const MAX_PER_REPORTER_PER_HOUR = 30;
// reporterId 0 = anti-cheat automático (todas as partidas somadas).
const ANTICHEAT_REPORTER_ID = 0;
const MAX_ANTICHEAT_PER_HOUR = 300;

function nowSeconds() {
  return Math.floor(Date.now() / 1000);
}

/** Tira tags (<...>), '<' '>' soltos e caracteres de controle; colapsa espaços. */
function limparTexto(s) {
  return String(s)
    .replace(/<[^>]*>/g, "")
    .replace(/[<>]/g, "")
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function idValido(v) {
  return Number.isInteger(v) && v > 0 && v <= MAX_PLAYER_ID;
}

/**
 * Valida o corpo vindo do servidor de partida. Semântica, não só formato:
 * ids inteiros positivos e diferentes, motivo da lista, textos limpos e limitados.
 * @returns {{error: string} | {value: object}}
 */
function validarDenuncia(body, agora = nowSeconds()) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { error: "corpo JSON obrigatório" };
  const b = body;

  if (typeof b.serverId !== "string") return { error: "serverId deve ser string" };
  const serverId = b.serverId.trim();
  if (!serverId || serverId.length > MAX_SERVER_ID) return { error: `serverId obrigatório (até ${MAX_SERVER_ID} caracteres)` };

  const automatica = b.reason === "anticheat";
  if (automatica) {
    if (b.reporterId !== ANTICHEAT_REPORTER_ID) return { error: "reason anticheat exige reporterId 0" };
  } else if (!idValido(b.reporterId)) return { error: "reporterId deve ser inteiro > 0" };
  if (!idValido(b.reportedId)) return { error: "reportedId deve ser inteiro > 0" };
  if (b.reporterId === b.reportedId) return { error: "jogador não pode denunciar a si mesmo" };

  if (typeof b.reason !== "string" || !REASON_CODES.has(b.reason)) {
    return { error: `reason inválido (aceitos: ${[...REASON_CODES].join(", ")})` };
  }

  const textoOpcional = (campo, max) => {
    const v = b[campo];
    if (v === undefined || v === null) return { v: "" };
    if (typeof v !== "string") return { error: `${campo} deve ser string` };
    if (v.length > max * 4) return { error: `${campo} muito longo (máx. ${max})` };
    const limpo = limparTexto(v);
    if (limpo.length > max) return { error: `${campo} muito longo (máx. ${max})` };
    return { v: limpo };
  };

  const reporterName = textoOpcional("reporterName", MAX_NAME);
  if (reporterName.error) return reporterName;
  const reportedName = textoOpcional("reportedName", MAX_NAME);
  if (reportedName.error) return reportedName;
  const comment = textoOpcional("comment", MAX_COMMENT);
  if (comment.error) return comment;
  const weapon = textoOpcional("weapon", MAX_WEAPON);
  if (weapon.error) return weapon;

  let deathAt = null;
  if (b.deathAt !== undefined && b.deathAt !== null) {
    if (!Number.isInteger(b.deathAt)) return { error: "deathAt deve ser inteiro (unix segundos)" };
    // Relógio do servidor de partida: aceita até 1 dia para trás e 5 min para frente.
    if (b.deathAt < agora - 86400 || b.deathAt > agora + 300) return { error: "deathAt fora da janela aceita" };
    deathAt = b.deathAt;
  }

  let distance = null;
  if (b.distance !== undefined && b.distance !== null) {
    if (typeof b.distance !== "number" || !Number.isFinite(b.distance)) return { error: "distance deve ser número" };
    if (b.distance > 100000) return { error: "distance fora da faixa" };
    // O jogo manda -1 quando não sabe.
    distance = b.distance >= 0 ? Math.round(b.distance * 10) / 10 : null;
  }

  return {
    value: {
      serverId,
      reporterId: b.reporterId,
      reporterName: reporterName.v,
      reportedId: b.reportedId,
      reportedName: reportedName.v,
      reason: b.reason,
      comment: comment.v,
      weapon: weapon.v,
      deathAt,
      distance,
    },
  };
}

/** Aceita unix segundos ou "AAAA-MM-DD". fimDoDia: AAAA-MM-DD vira 23:59:59 local. */
function parseData(v, fimDoDia = false) {
  if (v === undefined || v === null || v === "") return null;
  const s = String(v).trim();
  if (/^\d{1,12}$/.test(s)) return Number(s);
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return NaN;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), fimDoDia ? 23 : 0, fimDoDia ? 59 : 0, fimDoDia ? 59 : 0);
  return Math.floor(d.getTime() / 1000);
}

class PlayerReportStore {
  constructor(db, { logger } = {}) {
    this.db = db;
    this.logger = logger;
    this._schema();

    this._stmtDup = db.prepare(
      `SELECT id FROM player_reports WHERE reporter_id = ? AND reported_id = ? AND created_at > ? ORDER BY id DESC LIMIT 1`,
    );
    this._stmtCountReporter = db.prepare(
      `SELECT COUNT(*) c FROM player_reports WHERE reporter_id = ? AND created_at > ?`,
    );
    this._stmtInsert = db.prepare(`
      INSERT INTO player_reports
        (created_at, server_id, server_name, reporter_id, reporter_name, reported_id, reported_name,
         reason, comment, weapon, death_at, distance, status)
      VALUES (@createdAt, @serverId, @serverName, @reporterId, @reporterName, @reportedId, @reportedName,
              @reason, @comment, @weapon, @deathAt, @distance, 'open')`);
    this._stmtGet = db.prepare(`SELECT * FROM player_reports WHERE id = ?`);
  }

  _schema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS player_reports (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        created_at    INTEGER NOT NULL,
        server_id     TEXT    NOT NULL,
        server_name   TEXT,
        reporter_id   INTEGER NOT NULL,
        reporter_name TEXT,
        reported_id   INTEGER NOT NULL,
        reported_name TEXT,
        reason        TEXT    NOT NULL,
        comment       TEXT,
        weapon        TEXT,
        death_at      INTEGER,
        distance      REAL,
        status        TEXT    NOT NULL DEFAULT 'open',
        admin_note    TEXT,
        reviewed_by   TEXT,
        reviewed_at   INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_preports_reported ON player_reports(reported_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_preports_reporter ON player_reports(reporter_id, reported_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_preports_status   ON player_reports(status, created_at);
      CREATE INDEX IF NOT EXISTS idx_preports_created  ON player_reports(created_at);
    `);
  }

  /**
   * Grava (já validado). Dedup + teto por denunciante numa transação.
   * @returns {{id:number} | {duplicate:true, id:number} | {rateLimited:true}}
   */
  create(v, serverName = null, agora = nowSeconds()) {
    const tx = this.db.transaction(() => {
      const dup = this._stmtDup.get(v.reporterId, v.reportedId, agora - DEDUP_WINDOW_SECONDS);
      if (dup) return { duplicate: true, id: dup.id };

      const n = this._stmtCountReporter.get(v.reporterId, agora - 3600).c;
      const teto = v.reporterId === ANTICHEAT_REPORTER_ID ? MAX_ANTICHEAT_PER_HOUR : MAX_PER_REPORTER_PER_HOUR;
      if (n >= teto) return { rateLimited: true };

      const info = this._stmtInsert.run({ ...v, createdAt: agora, serverName });
      return { id: Number(info.lastInsertRowid) };
    });
    return tx();
  }

  get(id) {
    return this._stmtGet.get(id) || null;
  }

  _where(f, { incluirStatus = true } = {}) {
    const where = [];
    const params = [];
    if (incluirStatus && f.status && f.status !== "all") { where.push("status = ?"); params.push(f.status); }
    if (f.reason) { where.push("reason = ?"); params.push(f.reason); }
    if (f.server) { where.push("server_id = ?"); params.push(f.server); }
    if (f.reported) {
      if (/^\d+$/.test(f.reported)) { where.push("reported_id = ?"); params.push(Number(f.reported)); }
      else { where.push("reported_name LIKE ? ESCAPE '\\'"); params.push(`%${escLike(f.reported)}%`); }
    }
    if (f.reporter) {
      if (/^\d+$/.test(f.reporter)) { where.push("reporter_id = ?"); params.push(Number(f.reporter)); }
      else { where.push("reporter_name LIKE ? ESCAPE '\\'"); params.push(`%${escLike(f.reporter)}%`); }
    }
    if (Number.isFinite(f.from)) { where.push("created_at >= ?"); params.push(f.from); }
    if (Number.isFinite(f.to)) { where.push("created_at <= ?"); params.push(f.to); }
    return { w: where.length ? `WHERE ${where.join(" AND ")}` : "", params };
  }

  list(f) {
    const { w, params } = this._where(f);
    const rows = this.db
      .prepare(`SELECT * FROM player_reports ${w} ORDER BY id DESC LIMIT ? OFFSET ?`)
      .all(...params, f.limit, f.offset);
    const total = this.db.prepare(`SELECT COUNT(*) c FROM player_reports ${w}`).get(...params).c;

    // Contagem por status com os MESMOS filtros (menos o status), para as abas.
    const s = this._where(f, { incluirStatus: false });
    const counts = Object.fromEntries(STATUSES.map((k) => [k, 0]));
    for (const r of this.db.prepare(`SELECT status, COUNT(*) n FROM player_reports ${s.w} GROUP BY status`).all(...s.params)) {
      counts[r.status] = r.n;
    }
    return { rows, total, counts };
  }

  /** Mais denunciados: total, abertas, por motivo, denunciantes distintos, última. */
  players(f) {
    const { w, params } = this._where(f);
    const somaMotivos = REASONS.map((r) => `SUM(CASE WHEN reason = '${r.code}' THEN 1 ELSE 0 END) AS r_${r.code}`).join(", ");
    const rows = this.db.prepare(`
      SELECT reported_id,
             (SELECT p2.reported_name FROM player_reports p2 WHERE p2.reported_id = p.reported_id AND p2.reported_name <> '' ORDER BY p2.id DESC LIMIT 1) AS reported_name,
             COUNT(*) AS total,
             SUM(CASE WHEN status = 'open' THEN 1 ELSE 0 END) AS open,
             COUNT(DISTINCT reporter_id) AS reporters,
             MAX(created_at) AS last_at,
             ${somaMotivos}
        FROM player_reports p ${w}
       GROUP BY reported_id
       ORDER BY open DESC, total DESC, last_at DESC
       LIMIT ? OFFSET ?`).all(...params, f.limit, f.offset);
    const total = this.db.prepare(`SELECT COUNT(DISTINCT reported_id) c FROM player_reports ${w}`).get(...params).c;

    return {
      total,
      rows: rows.map((r) => {
        const byReason = {};
        for (const m of REASONS) {
          byReason[m.code] = r[`r_${m.code}`] || 0;
          delete r[`r_${m.code}`];
        }
        return { ...r, byReason };
      }),
    };
  }

  summary(agora = nowSeconds()) {
    const counts = Object.fromEntries(STATUSES.map((k) => [k, 0]));
    for (const r of this.db.prepare(`SELECT status, COUNT(*) n FROM player_reports GROUP BY status`).all()) counts[r.status] = r.n;
    const last24h = this.db.prepare(`SELECT COUNT(*) c FROM player_reports WHERE created_at > ?`).get(agora - 86400).c;
    const openByReason = Object.fromEntries(REASONS.map((r) => [r.code, 0]));
    for (const r of this.db.prepare(`SELECT reason, COUNT(*) n FROM player_reports WHERE status = 'open' GROUP BY reason`).all()) {
      openByReason[r.reason] = r.n;
    }
    const servers = this.db.prepare(`SELECT DISTINCT server_id FROM player_reports ORDER BY server_id`).all().map((r) => r.server_id);
    return { counts, last24h, openByReason, servers };
  }

  update(id, { status, note }, reviewedBy, agora = nowSeconds()) {
    const atual = this.get(id);
    if (!atual) return null;
    const novoStatus = status ?? atual.status;
    const novaNota = note !== undefined ? note : atual.admin_note;
    this.db.prepare(
      `UPDATE player_reports SET status = ?, admin_note = ?, reviewed_by = ?, reviewed_at = ? WHERE id = ?`,
    ).run(novoStatus, novaNota, reviewedBy, agora, id);
    return this.get(id);
  }

  /** Resolve todas as denúncias ABERTAS contra um jogador de uma vez. */
  resolveOpenForPlayer(reportedId, status, note, reviewedBy, agora = nowSeconds()) {
    const info = this.db.prepare(
      `UPDATE player_reports SET status = ?, admin_note = COALESCE(?, admin_note), reviewed_by = ?, reviewed_at = ?
        WHERE reported_id = ? AND status = 'open'`,
    ).run(status, note ?? null, reviewedBy, agora, reportedId);
    return info.changes;
  }
}

/** Formato do GET /player-reports. Nunca manda null: o jogo lê com JsonUtility. */
function paraOServidor(row, agora = nowSeconds()) {
  return {
    id: row.id,
    ageSeconds: Math.max(0, agora - row.created_at),
    reporterId: row.reporter_id,
    reporterName: row.reporter_name || "",
    reportedId: row.reported_id,
    reportedName: row.reported_name || "",
    reason: row.reason,
    reasonLabel: REASONS.find((r) => r.code === row.reason)?.label || row.reason,
    comment: row.comment || "",
    weapon: row.weapon || "",
    distance: row.distance ?? -1,
  };
}

function escLike(s) {
  return String(s).replace(/[\\%_]/g, (c) => `\\${c}`);
}

/** Rota do servidor de partida. Registrar DEPOIS do express.json(). */
function registrarRotasDenuncias(app, { logger, reportStore, serverAuth, store }) {
  app.post("/player-reports", serverAuth, (req, res) => {
    const r = validarDenuncia(req.body);
    if (r.error) {
      logger.debug(`[Denúncia] rejeitada: ${r.error}`);
      return res.status(400).json({ ok: false, error: r.error });
    }

    const v = r.value;
    try {
      const server = store && typeof store.getServer === "function" ? store.getServer(v.serverId) : null;
      const out = reportStore.create(v, server?.name ?? null);

      if (out.duplicate) {
        return res.status(409).json({ ok: false, duplicate: true, id: out.id, error: "Denúncia duplicada (mesmo jogador há menos de 10 min)" });
      }
      if (out.rateLimited) {
        logger.warn(`[Denúncia] ${v.reporterId} passou do teto de ${MAX_PER_REPORTER_PER_HOUR}/h`);
        return res.status(429).json({ ok: false, error: "Limite de denúncias por hora atingido" });
      }

      logger.info(`[Denúncia] #${out.id} ${v.reporterName} (${v.reporterId}) → ${v.reportedName} (${v.reportedId}) motivo=${v.reason} servidor=${v.serverId}`);
      res.json({ ok: true, id: out.id });
    } catch (error) {
      logger.error("[Denúncia] erro ao gravar:", error);
      res.status(500).json({ ok: false, error: "Internal server error" });
    }
  });

  // Painel ADM do jogo: denúncias abertas de UM servidor, mais recentes primeiro. Só leitura.
  app.get("/player-reports", serverAuth, (req, res) => {
    const serverId = typeof req.query.serverId === "string" ? req.query.serverId.trim() : "";
    if (!serverId || serverId.length > MAX_SERVER_ID) {
      return res.status(400).json({ ok: false, error: `serverId obrigatório (até ${MAX_SERVER_ID} caracteres)` });
    }
    const limit = Math.min(MAX_SERVER_LIST, Math.max(1, parseInt(req.query.limit, 10) || MAX_SERVER_LIST));
    try {
      const r = reportStore.list({ status: "open", server: serverId, limit, offset: 0 });
      const agora = nowSeconds();
      res.set("Cache-Control", "no-store");
      res.json({ ok: true, total: r.total, reports: r.rows.map((row) => paraOServidor(row, agora)) });
    } catch (error) {
      logger.error("[Denúncia] erro ao listar:", error);
      res.status(500).json({ ok: false, error: "Internal server error" });
    }
  });

  // Falhas do body-parser (JSON malformado, corpo grande) nesta rota viram JSON, não HTML.
  app.use("/player-reports", (err, req, res, next) => {
    if (!err) return next();
    const status = err.status || err.statusCode || 500;
    if (status === 413) return res.status(413).json({ ok: false, error: "Corpo grande demais" });
    if (status === 400) return res.status(400).json({ ok: false, error: "JSON inválido" });
    logger.error("[Denúncia] erro:", err);
    return res.status(500).json({ ok: false, error: "Internal server error" });
  });
}

/** Rotas do painel. Chamado de dentro do registrarRotasAdmin (usa o adminAuth/audit de lá). */
function registrarRotasAdminDenuncias(app, { reportStore, banStore, adminAuth, audit, wrap, prefix = "/admin/api" }) {
  const p = `${prefix}/player-reports`;
  const bad = (res, msg, status = 400) => res.status(status).json({ ok: false, error: msg });

  const lerFiltros = (q) => {
    const status = q.status ? String(q.status) : "";
    if (status && status !== "all" && !STATUSES.includes(status)) return { error: "status inválido" };
    const reason = q.reason ? String(q.reason) : "";
    if (reason && !REASON_CODES.has(reason)) return { error: "motivo inválido" };
    const from = parseData(q.from, false);
    const to = parseData(q.to, true);
    if (Number.isNaN(from) || Number.isNaN(to)) return { error: "data inválida (use AAAA-MM-DD ou unix)" };
    const limit = Math.min(200, Math.max(1, parseInt(q.limit, 10) || 50));
    const offset = Math.max(0, parseInt(q.offset, 10) || 0);
    return {
      status,
      reason,
      server: q.server ? String(q.server).slice(0, MAX_SERVER_ID) : "",
      reported: q.reported ? String(q.reported).trim().slice(0, MAX_NAME) : "",
      reporter: q.reporter ? String(q.reporter).trim().slice(0, MAX_NAME) : "",
      from,
      to,
      limit,
      offset,
    };
  };

  const quem = (req) => `painel (${req.ip || "?"})`;
  const banido = (id) => {
    try { return !!banStore?.isPlayerBanned(id); } catch { return false; }
  };

  app.get(`${p}/meta`, adminAuth, (req, res) => {
    res.json({ ok: true, reasons: REASONS, statuses: STATUSES, ...reportStore.summary() });
  });

  app.get(p, adminAuth, wrap((req, res) => {
    const f = lerFiltros(req.query);
    if (f.error) return bad(res, f.error);
    const r = reportStore.list(f);
    for (const row of r.rows) row.reported_banned = banido(row.reported_id);
    res.json({ ok: true, ...r });
  }));

  app.get(`${p}/players`, adminAuth, wrap((req, res) => {
    const f = lerFiltros(req.query);
    if (f.error) return bad(res, f.error);
    const r = reportStore.players(f);
    for (const row of r.rows) row.banned = banido(row.reported_id);
    res.json({ ok: true, ...r });
  }));

  app.patch(`${p}/:id`, adminAuth, wrap((req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return bad(res, "id inválido");
    const b = req.body || {};
    if (b.status !== undefined && !STATUSES.includes(b.status)) return bad(res, "status inválido");
    if (b.note !== undefined && b.note !== null && typeof b.note !== "string") return bad(res, "note deve ser string");
    if (typeof b.note === "string" && b.note.length > MAX_NOTE) return bad(res, `nota muito longa (máx. ${MAX_NOTE})`);
    if (b.status === undefined && b.note === undefined) return bad(res, "nada para alterar");
    const note = typeof b.note === "string" ? b.note.trim() : b.note;
    const row = reportStore.update(id, { status: b.status, note }, quem(req));
    if (!row) return bad(res, "Denúncia não encontrada", 404);
    audit(req, "reports.update", row.reported_id, { reportId: id, status: row.status, note: row.admin_note });
    res.json({ ok: true, report: row });
  }));

  app.post(`${p}/player/:reportedId/resolve`, adminAuth, wrap((req, res) => {
    const reportedId = Number(req.params.reportedId);
    if (!idValido(reportedId)) return bad(res, "reportedId inválido");
    const b = req.body || {};
    if (!STATUSES.includes(b.status) || b.status === "open") return bad(res, "status deve ser reviewed, dismissed ou actioned");
    if (b.note !== undefined && b.note !== null && (typeof b.note !== "string" || b.note.length > MAX_NOTE)) return bad(res, "nota inválida");
    const n = reportStore.resolveOpenForPlayer(reportedId, b.status, typeof b.note === "string" ? b.note.trim() : null, quem(req));
    audit(req, "reports.resolve", reportedId, { status: b.status, changed: n });
    res.json({ ok: true, changed: n });
  }));
}

module.exports = {
  PlayerReportStore,
  registrarRotasDenuncias,
  registrarRotasAdminDenuncias,
  validarDenuncia,
  REASONS,
  STATUSES,
};
