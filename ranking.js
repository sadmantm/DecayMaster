"use strict";

/**
 * Ranking global.
 *
 * Entrada (servidor de partida, serverAuth):
 *   POST /stats/combat/batch  { serverId, batchId, entries: [{ accountId, kills, deaths, headshots }] }
 *   Somado por conta no servidor de partida e enviado em lote. Mesmo batchId = mesma
 *   resposta (retry não soma de novo). Só servidores que dão XP (oficiais) contam.
 *
 * Saída (cliente, jwtAuth):
 *   GET /ranking?category=kills           top 50 + posição de quem pediu
 *   GET /ranking/player/:playerId         estatísticas e posição em todas as categorias
 *
 * As posições vêm de um snapshot refeito no máximo a cada SNAPSHOT_TTL_SEG, então o
 * custo de leitura é fixo, não importa quantos jogadores abram o ranking.
 */

const CATEGORIAS = ["level", "playtime", "kills", "deaths", "headshots", "kd"];

const TOP_LIMITE = 50;
const SNAPSHOT_TTL_SEG = 60;

// K/D só entra com um mínimo de kills: 1 kill e 0 mortes não pode ser o melhor do servidor.
const KD_MIN_KILLS = 10;

// Teto por entrada de lote (o servidor envia a cada poucos segundos). Acima disso é bug
// ou servidor comprometido: a entrada é rejeitada, o resto do lote segue.
const COMBATE_MAX_POR_ENTRADA = 500;
const COMBATE_MAX_ENTRADAS = 500;
const LOTE_TTL_SEG = 3600;

const SLOT_CABECA = "character:head";

function nowSeconds() {
  return Math.floor(Date.now() / 1000);
}

function inteiroNaoNegativo(v) {
  return Number.isInteger(v) && v >= 0;
}

class RankingStore {
  /**
   * @param db        better-sqlite3 (accounts.db)
   * @param opts.isBanned  (playerId) => truthy se banido; banido some do ranking
   */
  constructor(db, { logger, isBanned } = {}) {
    this.db = db;
    this.logger = logger || console;
    this.isBanned = isBanned || (() => false);

    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_playtime_player ON playtime(playerId);
    `);

    this._stmtTodos = this.db.prepare(`
      SELECT a.playerId, a.playerName, a.level, a.xp, a.kills, a.deaths, a.headshots,
             COALESCE(p.total, 0) AS playtime
      FROM accounts a
      LEFT JOIN (SELECT playerId, SUM(totalSeconds) AS total FROM playtime GROUP BY playerId) p
        ON p.playerId = a.playerId
      WHERE a.playerName IS NOT NULL AND a.playerName != ''
    `);

    this._stmtCombate = this.db.prepare(`
      UPDATE accounts
      SET kills = kills + ?, deaths = deaths + ?, headshots = headshots + ?
      WHERE playerId = ?
    `);

    this._stmtEquipados = this.db.prepare(`
      SELECT e.slotKey, e.skinId
      FROM equipped_skins e
      JOIN skins s ON s.playerId = e.playerId AND s.skinId = e.skinId
      WHERE e.playerId = ? AND (s.expiresAt = 0 OR s.expiresAt > ?)
    `);

    this._snapshot = null;
    this._lotes = new Map(); // `${serverId}|${batchId}` -> { at, body }
  }

  // ── Escrita ──────────────────────────────────────────────────────────────

  /** Aplica um lote já validado no formato. Devolve { applied, rejected }. */
  aplicarCombate(entries) {
    let applied = 0;
    let rejected = 0;

    const tx = this.db.transaction(() => {
      for (const e of entries) {
        if (
          !e ||
          !Number.isInteger(e.accountId) || e.accountId <= 0 ||
          !inteiroNaoNegativo(e.kills) || !inteiroNaoNegativo(e.deaths) || !inteiroNaoNegativo(e.headshots) ||
          e.kills > COMBATE_MAX_POR_ENTRADA || e.deaths > COMBATE_MAX_POR_ENTRADA ||
          e.headshots > e.kills ||
          e.kills + e.deaths === 0
        ) {
          rejected++;
          continue;
        }

        const r = this._stmtCombate.run(e.kills, e.deaths, e.headshots, e.accountId);
        if (r.changes > 0) applied++;
        else rejected++; // conta não existe
      }
    });

    tx();
    return { applied, rejected };
  }

  loteProcessado(chave) {
    return this._lotes.get(chave) || null;
  }

  guardarLote(chave, body) {
    this._lotes.set(chave, { at: nowSeconds(), body });
  }

  limparLotes() {
    const limite = nowSeconds() - LOTE_TTL_SEG;
    for (const [k, v] of this._lotes) if (v.at < limite) this._lotes.delete(k);
  }

  // ── Leitura ──────────────────────────────────────────────────────────────

  static valorDe(linha, categoria) {
    switch (categoria) {
      case "level": return linha.level;
      case "playtime": return linha.playtime;
      case "kills": return linha.kills;
      case "deaths": return linha.deaths;
      case "headshots": return linha.headshots;
      case "kd": return Math.round((linha.kills / Math.max(1, linha.deaths)) * 100) / 100;
      default: return 0;
    }
  }

  static entraNoRanking(linha, categoria) {
    switch (categoria) {
      case "level": return true;
      case "kd": return linha.kills >= KD_MIN_KILLS;
      default: return RankingStore.valorDe(linha, categoria) > 0;
    }
  }

  /** Ordem: valor desc; desempates fixos para a posição não "pular" entre pedidos. */
  static comparador(categoria) {
    return (a, b) => {
      const va = RankingStore.valorDe(a, categoria);
      const vb = RankingStore.valorDe(b, categoria);
      if (vb !== va) return vb - va;
      if (categoria === "level" && b.xp !== a.xp) return b.xp - a.xp;
      if (categoria === "kd" && b.kills !== a.kills) return b.kills - a.kills;
      return a.playerId - b.playerId;
    };
  }

  _montarSnapshot() {
    const linhas = this._stmtTodos.all().filter((l) => !this.isBanned(l.playerId));
    const porId = new Map();
    for (const l of linhas) porId.set(l.playerId, l);

    const categorias = {};
    for (const cat of CATEGORIAS) {
      const lista = linhas.filter((l) => RankingStore.entraNoRanking(l, cat));
      lista.sort(RankingStore.comparador(cat));
      const posicao = new Map();
      lista.forEach((l, i) => posicao.set(l.playerId, i + 1));
      categorias[cat] = { lista, posicao };
    }

    return { at: nowSeconds(), porId, categorias };
  }

  snapshot() {
    const agora = nowSeconds();
    if (!this._snapshot || agora - this._snapshot.at >= SNAPSHOT_TTL_SEG) {
      const t0 = Date.now();
      this._snapshot = this._montarSnapshot();
      const ms = Date.now() - t0;
      if (ms > 200) this.logger.warn(`[Ranking] snapshot lento: ${ms} ms (${this._snapshot.porId.size} jogadores)`);
    }
    return this._snapshot;
  }

  _cabeca(playerId) {
    const eq = this._stmtEquipados.all(playerId, nowSeconds());
    const h = eq.find((e) => e.slotKey === SLOT_CABECA);
    return h ? h.skinId : 0;
  }

  getTop(categoria, requesterId) {
    const snap = this.snapshot();
    const { lista, posicao } = snap.categorias[categoria];

    const top = lista.slice(0, TOP_LIMITE).map((l, i) => ({
      position: i + 1,
      playerId: l.playerId,
      playerName: l.playerName,
      level: l.level,
      value: RankingStore.valorDe(l, categoria),
      headSkinId: this._cabeca(l.playerId),
    }));

    const eu = snap.porId.get(requesterId);
    const me = eu
      ? {
          position: posicao.get(requesterId) || 0, // 0 = fora do ranking desta categoria
          playerId: eu.playerId,
          playerName: eu.playerName,
          level: eu.level,
          value: RankingStore.valorDe(eu, categoria),
          headSkinId: this._cabeca(eu.playerId),
        }
      : null;

    return { category: categoria, updatedAt: snap.at, total: lista.length, top, me };
  }

  getJogador(playerId) {
    const snap = this.snapshot();
    const l = snap.porId.get(playerId);
    if (!l) return null;

    const stats = {};
    for (const cat of CATEGORIAS) {
      stats[cat] = {
        value: RankingStore.valorDe(l, cat),
        position: snap.categorias[cat].posicao.get(playerId) || 0,
      };
    }

    return {
      playerId: l.playerId,
      playerName: l.playerName,
      level: l.level,
      updatedAt: snap.at,
      equipped: this._stmtEquipados.all(playerId, nowSeconds()),
      stats,
    };
  }
}

function registrarRotasRanking(app, { logger, rankingStore, serverAuth, jwtAuth, rateLimiter, servidorConta }) {
  app.post("/stats/combat/batch", serverAuth, (req, res) => {
    const { serverId, batchId, entries } = req.body || {};

    if (typeof serverId !== "string" || serverId.length === 0) {
      return res.status(400).json({ ok: false, error: "serverId obrigatório" });
    }
    if (typeof batchId !== "string" || batchId.length === 0 || batchId.length > 64) {
      return res.status(400).json({ ok: false, error: "batchId obrigatório (até 64 caracteres)" });
    }
    if (!Array.isArray(entries) || entries.length > COMBATE_MAX_ENTRADAS) {
      return res.status(400).json({ ok: false, error: `entries deve ser um array (máx. ${COMBATE_MAX_ENTRADAS})` });
    }
    if (!servidorConta(serverId)) {
      return res.status(403).json({ ok: false, error: "Servidor não conta para o ranking" });
    }

    const chave = `${serverId}|${batchId}`;
    const ja = rankingStore.loteProcessado(chave);
    if (ja) return res.json(ja.body);

    try {
      const { applied, rejected } = rankingStore.aplicarCombate(entries);
      const body = { ok: true, applied, rejected };
      rankingStore.guardarLote(chave, body);
      if (rejected > 0) logger.debug(`[Ranking] ${serverId}: ${rejected} entradas de combate rejeitadas`);
      res.json(body);
    } catch (error) {
      logger.error("[Ranking] combat batch error:", error);
      res.status(500).json({ ok: false, error: "Internal server error" });
    }
  });

  app.get("/ranking", rateLimiter.middleware(), jwtAuth, (req, res) => {
    const categoria = String(req.query.category || "level");
    if (!CATEGORIAS.includes(categoria)) {
      return res.status(400).json({ ok: false, error: `category inválida (${CATEGORIAS.join(", ")})` });
    }
    try {
      res.json({ ok: true, ...rankingStore.getTop(categoria, req.playerId) });
    } catch (error) {
      logger.error("[Ranking] GET error:", error);
      res.status(500).json({ ok: false, error: "Internal server error" });
    }
  });

  app.get("/ranking/player/:playerId", rateLimiter.middleware(), jwtAuth, (req, res) => {
    const id = Number(req.params.playerId);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ ok: false, error: "playerId inválido" });
    }
    try {
      const jogador = rankingStore.getJogador(id);
      if (!jogador) return res.status(404).json({ ok: false, error: "Jogador não encontrado" });
      res.json({ ok: true, player: jogador });
    } catch (error) {
      logger.error("[Ranking] player error:", error);
      res.status(500).json({ ok: false, error: "Internal server error" });
    }
  });

  setInterval(() => rankingStore.limparLotes(), 10 * 60 * 1000).unref();
}

module.exports = { RankingStore, registrarRotasRanking, CATEGORIAS, KD_MIN_KILLS };
