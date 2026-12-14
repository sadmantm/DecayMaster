"use strict";

/**
 * Battle Wars: fila, reserva de partida nas centrais, resultado e classificação.
 *
 * Cliente (jwtAuth):
 *   POST /bw/fila/entrar     { modalidade, plataforma, playerName, clientBuildVersion } -> { ticketId }
 *   GET  /bw/fila/estado?ticketId=...   (poll ~2 s; ticket sem poll por ticketTimeoutSeg some)
 *   POST /bw/fila/cancelar   { ticketId }
 *   POST /bw/reconectar      { playerName, clientBuildVersion }  -> novo joinToken da partida ativa
 *   GET  /bw/perfil?modalidade=duo
 *
 * Central de salas (serverAuth; servidor registrado com gameMode "battlewars"):
 *   POST /bw/central/heartbeat { serverId, maxSalas, salasAtivas, jogadores } -> { partidas, cancelar }
 *   POST /bw/central/partida   { serverId, matchId, ok, erro }   (sala criada ou falhou)
 *   POST /bw/resultado         { serverId, matchId, motivo, duracaoSeg, equipes:[...] }  (idempotente)
 *
 * Regras:
 *   - Uma conta tem no máximo um ticket; conta em partida ativa não entra na fila (reconecta).
 *   - Fila separada por modalidade e plataforma (sem crossplay).
 *   - Faixa de MMR: +-janelaInicial, +janelaPasso a cada janelaIntervaloSeg, sem limite após janelaLivreSeg.
 *   - Partidas públicas só fecham com a capacidade completa (bots ainda não existem).
 *   - Partida de teste (opção de desenvolvimento, desligada por padrão) nunca altera o ranking.
 *   - Join tokens só são emitidos depois que a central confirma a sala criada.
 *   - Cancelamento/expiração de um ticket reservado desfaz a reserva: os outros voltam à fila
 *     mantendo o tempo de espera, e a central recebe o matchId em "cancelar".
 *   - Resultado: só a central dona da partida envia; mesmo matchId = mesma resposta.
 */

const crypto = require("crypto");

// Sem protótipo: MODALIDADES["constructor"] / ["toString"] (vindos do cliente) dão undefined.
const MODALIDADES = Object.assign(Object.create(null), {
  solo: { porEquipe: 1, equipes: 12, ativa: false },
  duo: { porEquipe: 2, equipes: 6, ativa: true },
  squad: { porEquipe: 4, equipes: 4, ativa: false },
});
const PLATAFORMAS = ["pc", "mobile"];

const MOTIVOS_RANKING = ["UltimaEquipe", "Tempo"];
const MOTIVOS_VALIDOS = ["UltimaEquipe", "Tempo", "Abandono", "Cancelada", "FalhaCarregamento", "Forcada"];

const PADROES = {
  temporada: 1,
  temporadaFim: "2027-03-01T00:00:00Z",
  mmrInicial: 1000,
  kFator: 48,
  penalidadeAbandono: 15,
  partidasClassificacao: 5,
  divisoes: [
    { nome: "Bronze", min: 0 },
    { nome: "Silver", min: 1100 },
    { nome: "Gold", min: 1250 },
    { nome: "Platinum", min: 1400 },
    { nome: "Diamond", min: 1550 },
    { nome: "Master", min: 1750 },
    { nome: "Legendary", min: 2000 },
  ],
  janelaInicial: 100,
  janelaPasso: 50,
  janelaIntervaloSeg: 10,
  janelaLivreSeg: 60,
  ticketTimeoutSeg: 20,
  reservaTimeoutSeg: 45,
  centralTimeoutSeg: 10,
  centralPunicaoSeg: 30,
  partidaTTLSeg: 3600,
  mapaPadrao: { duo: "BattleWars_Duo_01" },
  // Desenvolvimento: >0 fecha partida de TESTE com esse mínimo depois de testeEsperaSeg.
  testeMinJogadores: 0,
  testeEsperaSeg: 5,
  testeMapa: "",
};

function agoraSeg() {
  return Math.floor(Date.now() / 1000);
}

function inteiroNaoNegativo(v) {
  return Number.isInteger(v) && v >= 0;
}

class BattleWarsStore {
  /**
   * @param db  better-sqlite3 (accounts.db)
   * @param opts.config     bloco battleWars do master.config.json (opcional)
   * @param opts.isBanned   (accountId) => truthy
   * @param opts.servidor   (serverId) => { ip, port, gameMode, lastHeartbeatAt } | null
   * @param opts.emitirJoin ({ serverId, accountId, playerName, clientBuildVersion }) => { ip, port, playerId, joinToken, expiresAt }
   * @param opts.agora      () => segundos (testes)
   */
  constructor(db, { logger, config, isBanned, servidor, emitirJoin, agora } = {}) {
    this.db = db;
    this.logger = logger || console;
    this.cfg = Object.assign({}, PADROES, config || {});
    this.isBanned = isBanned || (() => false);
    this.servidor = servidor || (() => null);
    this.emitirJoin = emitirJoin;
    this.agora = agora || agoraSeg;

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS bw_stats (
        playerId INTEGER NOT NULL,
        modalidade TEXT NOT NULL,
        temporada INTEGER NOT NULL,
        mmr INTEGER NOT NULL,
        partidas INTEGER NOT NULL DEFAULT 0,
        vitorias INTEGER NOT NULL DEFAULT 0,
        derrotas INTEGER NOT NULL DEFAULT 0,
        somaColocacao INTEGER NOT NULL DEFAULT 0,
        abates INTEGER NOT NULL DEFAULT 0,
        mortes INTEGER NOT NULL DEFAULT 0,
        camas INTEGER NOT NULL DEFAULT 0,
        sequencia INTEGER NOT NULL DEFAULT 0,
        melhorSequencia INTEGER NOT NULL DEFAULT 0,
        abandonos INTEGER NOT NULL DEFAULT 0,
        atualizadoEm INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (playerId, modalidade, temporada)
      );
      CREATE TABLE IF NOT EXISTS bw_partidas (
        matchId TEXT PRIMARY KEY,
        serverId TEXT NOT NULL,
        modalidade TEXT NOT NULL,
        temporada INTEGER NOT NULL,
        teste INTEGER NOT NULL DEFAULT 0,
        estado TEXT NOT NULL,
        criadoEm INTEGER NOT NULL,
        finalizadoEm INTEGER,
        jogadoresJson TEXT NOT NULL,
        resultadoJson TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_bw_partidas_estado ON bw_partidas(estado);
    `);

    this._stmtStats = this.db.prepare(
      "SELECT * FROM bw_stats WHERE playerId = ? AND modalidade = ? AND temporada = ?",
    );
    this._stmtSalvarStats = this.db.prepare(`
      INSERT INTO bw_stats (playerId, modalidade, temporada, mmr, partidas, vitorias, derrotas, somaColocacao,
        abates, mortes, camas, sequencia, melhorSequencia, abandonos, atualizadoEm)
      VALUES (@playerId, @modalidade, @temporada, @mmr, @partidas, @vitorias, @derrotas, @somaColocacao,
        @abates, @mortes, @camas, @sequencia, @melhorSequencia, @abandonos, @atualizadoEm)
      ON CONFLICT(playerId, modalidade, temporada) DO UPDATE SET
        mmr = excluded.mmr, partidas = excluded.partidas, vitorias = excluded.vitorias,
        derrotas = excluded.derrotas, somaColocacao = excluded.somaColocacao, abates = excluded.abates,
        mortes = excluded.mortes, camas = excluded.camas, sequencia = excluded.sequencia,
        melhorSequencia = excluded.melhorSequencia, abandonos = excluded.abandonos,
        atualizadoEm = excluded.atualizadoEm
    `);
    this._stmtPartida = this.db.prepare("SELECT * FROM bw_partidas WHERE matchId = ?");
    this._stmtCriarPartida = this.db.prepare(`
      INSERT INTO bw_partidas (matchId, serverId, modalidade, temporada, teste, estado, criadoEm, jogadoresJson)
      VALUES (?, ?, ?, ?, ?, 'ativa', ?, ?)
    `);
    this._stmtFinalizar = this.db.prepare(
      "UPDATE bw_partidas SET estado = ?, finalizadoEm = ?, resultadoJson = ? WHERE matchId = ?",
    );
    this._stmtAtivas = this.db.prepare("SELECT * FROM bw_partidas WHERE estado = 'ativa'");
    this._stmtExpirar = this.db.prepare(
      "UPDATE bw_partidas SET estado = 'expirada', finalizadoEm = ? WHERE estado = 'ativa' AND criadoEm < ?",
    );

    this.tickets = new Map(); // ticketId -> ticket
    this.ticketDaConta = new Map(); // accountId -> ticketId
    this.centrais = new Map(); // serverId -> { at, maxSalas, salasAtivas, jogadores, punidaAte }
    this.reservas = new Map(); // matchId -> reserva (aguardando a central)
    this.canceladas = new Map(); // serverId -> Set(matchId) a avisar no próximo heartbeat
    this.partidaDaConta = new Map(); // accountId -> matchId (partidas ativas)

    for (const p of this._stmtAtivas.all()) {
      for (const j of JSON.parse(p.jogadoresJson)) this.partidaDaConta.set(j.accountId, p.matchId);
    }
  }

  // ── Classificação ────────────────────────────────────────────────────────

  divisao(mmr) {
    let nome = this.cfg.divisoes[0].nome;
    for (const d of this.cfg.divisoes) if (mmr >= d.min) nome = d.nome;
    return nome;
  }

  stats(playerId, modalidade) {
    const t = this.cfg.temporada;
    const s = this._stmtStats.get(playerId, modalidade, t);
    if (s) return s;
    return {
      playerId, modalidade, temporada: t, mmr: this.cfg.mmrInicial, partidas: 0, vitorias: 0, derrotas: 0,
      somaColocacao: 0, abates: 0, mortes: 0, camas: 0, sequencia: 0, melhorSequencia: 0, abandonos: 0,
      atualizadoEm: 0,
    };
  }

  perfil(playerId, modalidade) {
    const s = this.stats(playerId, modalidade);
    const fim = Date.parse(this.cfg.temporadaFim);
    const dias = Number.isFinite(fim) ? Math.max(0, Math.ceil((fim / 1000 - this.agora()) / 86400)) : 0;
    return {
      modalidade,
      temporada: s.temporada,
      diasRestantesTemporada: dias,
      mmr: s.mmr,
      classificado: s.partidas >= this.cfg.partidasClassificacao,
      divisao: this.divisao(s.mmr),
      partidas: s.partidas,
      vitorias: s.vitorias,
      derrotas: s.derrotas,
      colocacaoMedia: s.partidas > 0 ? Math.round((s.somaColocacao / s.partidas) * 100) / 100 : 0,
      abates: s.abates,
      mortes: s.mortes,
      camas: s.camas,
      sequencia: s.sequencia,
      melhorSequencia: s.melhorSequencia,
      abandonos: s.abandonos,
      emPartida: this.partidaDaConta.get(playerId) || null,
    };
  }

  // ── Fila ─────────────────────────────────────────────────────────────────

  janela(ticket, agora) {
    const espera = agora - ticket.entrouEm;
    if (espera >= this.cfg.janelaLivreSeg) return Infinity;
    return this.cfg.janelaInicial + this.cfg.janelaPasso * Math.floor(espera / this.cfg.janelaIntervaloSeg);
  }

  /** Devolve { ok, ticket } ou { ok:false, status, erro, ... }. */
  entrar({ accountId, modalidade, plataforma, playerName, clientBuildVersion }) {
    const mod = MODALIDADES[modalidade];
    if (!mod) return { ok: false, status: 400, erro: "modalidade_invalida" };
    if (!mod.ativa) return { ok: false, status: 409, erro: "modalidade_inativa" };
    if (!PLATAFORMAS.includes(plataforma)) return { ok: false, status: 400, erro: "plataforma_invalida" };
    if (typeof playerName !== "string" || playerName.length === 0 || playerName.length > 32) {
      return { ok: false, status: 400, erro: "playerName_invalido" };
    }

    const emPartida = this.partidaDaConta.get(accountId);
    if (emPartida) return { ok: false, status: 409, erro: "em_partida", matchId: emPartida };

    const existente = this.tickets.get(this.ticketDaConta.get(accountId));
    if (existente) {
      // Mesmo pedido repetido (retry do cliente): devolve o ticket que já existe.
      if (existente.modalidade === modalidade && existente.plataforma === plataforma) {
        existente.ultimoPoll = this.agora();
        return { ok: true, ticket: existente };
      }
      return { ok: false, status: 409, erro: "ja_na_fila", ticketId: existente.id };
    }

    const agora = this.agora();
    const ticket = {
      id: crypto.randomUUID(),
      accountId,
      playerName,
      clientBuildVersion,
      modalidade,
      plataforma,
      mmr: this.stats(accountId, modalidade).mmr,
      entrouEm: agora,
      ultimoPoll: agora,
      estado: "procurando",
      matchId: null,
      join: null,
      erro: null,
    };
    this.tickets.set(ticket.id, ticket);
    this.ticketDaConta.set(accountId, ticket.id);
    return { ok: true, ticket };
  }

  ticketDe(accountId, ticketId) {
    const t = this.tickets.get(ticketId);
    return t && t.accountId === accountId ? t : null;
  }

  estado(ticket) {
    const agora = this.agora();
    ticket.ultimoPoll = agora;
    const mod = MODALIDADES[ticket.modalidade];
    const necessarios = mod.porEquipe * mod.equipes;
    const r = {
      ticketId: ticket.id,
      estado: ticket.estado,
      modalidade: ticket.modalidade,
      segundosNaFila: agora - ticket.entrouEm,
      jogadoresNecessarios: necessarios,
      jogadoresEncontrados: Math.min(necessarios, this._compativeis(ticket, agora).length),
      faixaAmpliada: this.janela(ticket, agora) > this.cfg.janelaInicial,
    };
    if (ticket.estado === "encontrada") Object.assign(r, { matchId: ticket.matchId, ...ticket.join });
    if (ticket.estado === "falhou") r.erro = ticket.erro;
    return r;
  }

  cancelar(ticket, motivo = "cancelado") {
    this.tickets.delete(ticket.id);
    if (this.ticketDaConta.get(ticket.accountId) === ticket.id) this.ticketDaConta.delete(ticket.accountId);
    if (ticket.estado === "reservado" && ticket.matchId) this._desfazerReserva(ticket.matchId, motivo);
  }

  _compativeis(ticket, agora) {
    const lista = [];
    for (const t of this.tickets.values()) {
      if (t.estado !== "procurando") continue;
      if (t.modalidade !== ticket.modalidade || t.plataforma !== ticket.plataforma) continue;
      const faixa = Math.max(this.janela(ticket, agora), this.janela(t, agora));
      if (Math.abs(t.mmr - ticket.mmr) <= faixa) lista.push(t);
    }
    return lista;
  }

  // ── Centrais ─────────────────────────────────────────────────────────────

  heartbeatCentral(serverId, { maxSalas, salasAtivas, jogadores }) {
    const c = this.centrais.get(serverId) || { punidaAte: 0 };
    Object.assign(c, { at: this.agora(), maxSalas, salasAtivas, jogadores });
    this.centrais.set(serverId, c);

    const partidas = [];
    for (const r of this.reservas.values()) {
      if (r.serverId === serverId) partidas.push(r.spec);
    }
    const canc = this.canceladas.get(serverId);
    this.canceladas.delete(serverId);
    return { partidas, cancelar: canc ? [...canc] : [] };
  }

  _escolherCentral(agora) {
    let melhor = null;
    let melhorLivres = 0;
    for (const [serverId, c] of this.centrais) {
      if (agora - c.at > this.cfg.centralTimeoutSeg || c.punidaAte > agora) continue;
      const s = this.servidor(serverId);
      if (!s || s.gameMode !== "battlewars") continue;
      let reservadas = 0;
      for (const r of this.reservas.values()) if (r.serverId === serverId) reservadas++;
      const livres = c.maxSalas - c.salasAtivas - reservadas;
      if (livres > melhorLivres) {
        melhor = serverId;
        melhorLivres = livres;
      }
    }
    return melhor;
  }

  // ── Formação de partidas ─────────────────────────────────────────────────

  /** Chamado a cada segundo. */
  tick() {
    const agora = this.agora();

    for (const t of [...this.tickets.values()]) {
      if (agora - t.ultimoPoll > this.cfg.ticketTimeoutSeg) {
        this.logger.info(`[BW] ticket de ${t.accountId} expirou sem poll (${t.estado})`);
        this.cancelar(t, "ticket_expirado");
      }
    }

    for (const r of [...this.reservas.values()]) {
      if (agora - r.criadaEm > this.cfg.reservaTimeoutSeg) {
        const c = this.centrais.get(r.serverId);
        if (c) c.punidaAte = agora + this.cfg.centralPunicaoSeg;
        this.logger.warn(`[BW] central ${r.serverId} não confirmou ${r.matchId} a tempo`);
        this._desfazerReserva(r.matchId, "central_sem_resposta");
      }
    }

    const fila = [...this.tickets.values()]
      .filter((t) => t.estado === "procurando")
      .sort((a, b) => a.entrouEm - b.entrouEm || (a.id < b.id ? -1 : 1));

    for (const ancora of fila) {
      if (ancora.estado !== "procurando") continue;
      const mod = MODALIDADES[ancora.modalidade];
      const necessarios = mod.porEquipe * mod.equipes;
      const candidatos = this._compativeis(ancora, agora);

      let escolhidos = null;
      let teste = false;
      if (candidatos.length >= necessarios) {
        candidatos.sort((a, b) => Math.abs(a.mmr - ancora.mmr) - Math.abs(b.mmr - ancora.mmr) || a.entrouEm - b.entrouEm);
        escolhidos = candidatos.slice(0, necessarios);
        if (!escolhidos.includes(ancora)) escolhidos[escolhidos.length - 1] = ancora;
      } else if (
        this.cfg.testeMinJogadores > 0 &&
        candidatos.length >= this.cfg.testeMinJogadores &&
        agora - ancora.entrouEm >= this.cfg.testeEsperaSeg
      ) {
        escolhidos = candidatos;
        teste = true;
      }
      if (!escolhidos) continue;

      const serverId = this._escolherCentral(agora);
      if (!serverId) continue; // sem central livre: todos seguem procurando

      this._reservar(serverId, ancora.modalidade, escolhidos, teste, agora);
    }
  }

  /** Divide em equipes por MMR (serpentina) para equilibrar a média das equipes. */
  static montarEquipes(tickets, equipes) {
    const ordenados = [...tickets].sort((a, b) => b.mmr - a.mmr || a.accountId - b.accountId);
    const lista = Array.from({ length: equipes }, () => []);
    ordenados.forEach((t, i) => {
      const volta = Math.floor(i / equipes);
      const pos = i % equipes;
      lista[volta % 2 === 0 ? pos : equipes - 1 - pos].push(t.accountId);
    });
    return lista;
  }

  _reservar(serverId, modalidade, tickets, teste, agora) {
    const mod = MODALIDADES[modalidade];
    const matchId = crypto.randomUUID();
    const equipes = BattleWarsStore.montarEquipes(tickets, mod.equipes);
    const spec = {
      matchId,
      modalidade,
      mapa: teste && this.cfg.testeMapa ? this.cfg.testeMapa : this.cfg.mapaPadrao[modalidade] || "",
      teste,
      vagasPorEquipe: mod.porEquipe,
      equipes,
    };
    this.reservas.set(matchId, { matchId, serverId, spec, criadaEm: agora, tickets: tickets.map((t) => t.id), teste });
    for (const t of tickets) {
      t.estado = "reservado";
      t.matchId = matchId;
    }
    this.logger.info(`[BW] partida ${matchId} reservada em ${serverId}: ${tickets.length} jogadores${teste ? " (TESTE)" : ""}`);
  }

  _desfazerReserva(matchId, motivo) {
    const r = this.reservas.get(matchId);
    if (!r) return;
    this.reservas.delete(matchId);
    for (const id of r.tickets) {
      const t = this.tickets.get(id);
      if (t && t.estado === "reservado") {
        t.estado = "procurando"; // mantém entrouEm: não perde o tempo de espera
        t.matchId = null;
      }
    }
    if (!this.canceladas.has(r.serverId)) this.canceladas.set(r.serverId, new Set());
    this.canceladas.get(r.serverId).add(matchId);
    this.logger.info(`[BW] reserva ${matchId} desfeita: ${motivo}`);
  }

  /** A central respondeu à reserva. */
  confirmarPartida(serverId, matchId, ok, erro) {
    const r = this.reservas.get(matchId);
    if (!r || r.serverId !== serverId) {
      const p = this._stmtPartida.get(matchId);
      if (p && p.serverId === serverId) return { ok: true, jaConfirmada: true };
      return { ok: false, status: 404, erro: "reserva_desconhecida" };
    }
    if (!ok) {
      this._desfazerReserva(matchId, `central falhou: ${String(erro || "").slice(0, 120)}`);
      return { ok: true };
    }

    const agora = this.agora();
    this.reservas.delete(matchId);
    const jogadores = [];
    r.spec.equipes.forEach((membros, i) => membros.forEach((accountId) => jogadores.push({ accountId, equipe: i, tipo: "humano" })));
    this._stmtCriarPartida.run(matchId, serverId, r.spec.modalidade, this.cfg.temporada, r.teste ? 1 : 0, agora, JSON.stringify(jogadores));
    for (const j of jogadores) this.partidaDaConta.set(j.accountId, matchId);

    for (const id of r.tickets) {
      const t = this.tickets.get(id);
      if (!t) continue; // cancelou entre a reserva e a confirmação: vira ausência na partida
      try {
        t.join = this.emitirJoin({ serverId, accountId: t.accountId, playerName: t.playerName, clientBuildVersion: t.clientBuildVersion });
        t.estado = "encontrada";
      } catch (e) {
        t.estado = "falhou";
        t.erro = "join_indisponivel";
        this.logger.error(`[BW] join token para ${t.accountId} falhou:`, e);
      }
    }
    this.logger.info(`[BW] partida ${matchId} ativa em ${serverId}`);
    return { ok: true };
  }

  reconectar(accountId, playerName, clientBuildVersion) {
    const matchId = this.partidaDaConta.get(accountId);
    if (!matchId) return { ok: false, status: 404, erro: "sem_partida" };
    const p = this._stmtPartida.get(matchId);
    if (!p || p.estado !== "ativa") {
      this.partidaDaConta.delete(accountId);
      return { ok: false, status: 404, erro: "sem_partida" };
    }
    const join = this.emitirJoin({ serverId: p.serverId, accountId, playerName, clientBuildVersion });
    return { ok: true, matchId, ...join };
  }

  // ── Resultado ────────────────────────────────────────────────────────────

  /**
   * Valida e aplica. Devolve { status, body }. Mesmo matchId finalizado = mesma resposta.
   * equipes: [{ equipe, colocacao, jogadores: [{ accountId, abates, mortes, camas, abandonou }] }]
   */
  registrarResultado(serverId, body) {
    const { matchId, motivo, equipes } = body || {};
    if (typeof matchId !== "string" || matchId.length === 0 || matchId.length > 64) {
      return { status: 400, body: { ok: false, error: "matchId inválido" } };
    }
    const p = this._stmtPartida.get(matchId);
    if (!p) return { status: 404, body: { ok: false, error: "Partida desconhecida" } };
    if (p.serverId !== serverId) return { status: 403, body: { ok: false, error: "Partida pertence a outra central" } };
    if (p.estado === "finalizada" && p.resultadoJson) return { status: 200, body: JSON.parse(p.resultadoJson).resposta };
    if (p.estado !== "ativa") return { status: 409, body: { ok: false, error: `Partida ${p.estado}` } };
    if (!MOTIVOS_VALIDOS.includes(motivo)) return { status: 400, body: { ok: false, error: "motivo inválido" } };
    if (!Array.isArray(equipes) || equipes.length === 0 || equipes.length > 16) {
      return { status: 400, body: { ok: false, error: "equipes inválido" } };
    }

    const inscritos = new Map(JSON.parse(p.jogadoresJson).map((j) => [j.accountId, j]));
    const vistos = new Set();
    const linhas = [];
    for (const e of equipes) {
      if (!e || !Number.isInteger(e.colocacao) || e.colocacao < 1 || e.colocacao > equipes.length) {
        return { status: 400, body: { ok: false, error: "colocacao inválida" } };
      }
      if (!Array.isArray(e.jogadores)) return { status: 400, body: { ok: false, error: "jogadores inválido" } };
      for (const j of e.jogadores) {
        if (
          !j || !inscritos.has(j.accountId) || vistos.has(j.accountId) ||
          !inteiroNaoNegativo(j.abates) || !inteiroNaoNegativo(j.mortes) || !inteiroNaoNegativo(j.camas) ||
          j.abates > 200 || j.mortes > 200 || j.camas > 16
        ) {
          return { status: 400, body: { ok: false, error: `jogador inválido: ${j && j.accountId}` } };
        }
        if (inscritos.get(j.accountId).equipe !== e.equipe) {
          return { status: 400, body: { ok: false, error: `conta ${j.accountId} fora da equipe reservada` } };
        }
        vistos.add(j.accountId);
        linhas.push({ ...j, equipe: e.equipe, colocacao: e.colocacao, abandonou: !!j.abandonou });
      }
    }
    // Inscrito que nem chegou a entrar conta como abandono, na última colocação.
    for (const [accountId, j] of inscritos) {
      if (!vistos.has(accountId)) {
        linhas.push({ accountId, equipe: j.equipe, colocacao: equipes.length, abates: 0, mortes: 0, camas: 0, abandonou: true });
      }
    }

    const conta = !p.teste && MOTIVOS_RANKING.includes(motivo);
    const mudancas = {};
    const agora = this.agora();

    const tx = this.db.transaction(() => {
      if (conta) {
        const deltas = this._deltasMmr(linhas, p.modalidade);
        for (const l of linhas) {
          if (this.isBanned(l.accountId)) continue;
          const s = this.stats(l.accountId, p.modalidade);
          const antes = s.mmr;
          let d = deltas.get(l.accountId) || 0;
          if (l.abandonou) d = Math.min(d, 0) - this.cfg.penalidadeAbandono;
          s.mmr = Math.max(0, antes + d);
          s.partidas += 1;
          const venceu = l.colocacao === 1 && !l.abandonou;
          if (venceu) {
            s.vitorias += 1;
            s.sequencia += 1;
            s.melhorSequencia = Math.max(s.melhorSequencia, s.sequencia);
          } else {
            s.derrotas += 1;
            s.sequencia = 0;
          }
          s.somaColocacao += l.colocacao;
          s.abates += l.abates;
          s.mortes += l.mortes;
          s.camas += l.camas;
          if (l.abandonou) s.abandonos += 1;
          s.atualizadoEm = agora;
          this._stmtSalvarStats.run(s);
          mudancas[l.accountId] = { antes, depois: s.mmr, divisao: this.divisao(s.mmr) };
        }
      }
      const resposta = { ok: true, matchId, contouRanking: conta, mmr: mudancas };
      this._stmtFinalizar.run("finalizada", agora, JSON.stringify({ motivo, duracaoSeg: body.duracaoSeg | 0, linhas, resposta }), matchId);
      return resposta;
    });

    const resposta = tx();
    for (const accountId of inscritos.keys()) {
      if (this.partidaDaConta.get(accountId) === matchId) this.partidaDaConta.delete(accountId);
    }
    this.logger.info(`[BW] resultado ${matchId} (${motivo}) ${conta ? "aplicado" : "sem ranking"}`);
    return { status: 200, body: resposta };
  }

  /** Elo par a par entre equipes pela colocação; equipe = média do MMR dos membros. */
  _deltasMmr(linhas, modalidade) {
    const porEquipe = new Map();
    for (const l of linhas) {
      if (!porEquipe.has(l.equipe)) porEquipe.set(l.equipe, { colocacao: l.colocacao, mmrs: [], contas: [] });
      const e = porEquipe.get(l.equipe);
      e.mmrs.push(this.stats(l.accountId, modalidade).mmr);
      e.contas.push(l.accountId);
    }
    const lista = [...porEquipe.values()].map((e) => ({ ...e, media: e.mmrs.reduce((a, b) => a + b, 0) / e.mmrs.length }));
    const deltas = new Map();
    const n = lista.length;
    for (const a of lista) {
      let soma = 0;
      for (const b of lista) {
        if (a === b) continue;
        const esperado = 1 / (1 + Math.pow(10, (b.media - a.media) / 400));
        const real = a.colocacao < b.colocacao ? 1 : a.colocacao === b.colocacao ? 0.5 : 0;
        soma += real - esperado;
      }
      const d = n > 1 ? Math.round((this.cfg.kFator * soma) / (n - 1)) : 0;
      for (const id of a.contas) deltas.set(id, d);
    }
    return deltas;
  }

  limpar() {
    const agora = this.agora();
    const r = this._stmtExpirar.run(agora, agora - this.cfg.partidaTTLSeg);
    if (r.changes > 0) {
      const ativas = new Set(this._stmtAtivas.all().map((p) => p.matchId));
      for (const [conta, matchId] of this.partidaDaConta) if (!ativas.has(matchId)) this.partidaDaConta.delete(conta);
      this.logger.warn(`[BW] ${r.changes} partidas expiradas sem resultado`);
    }
  }
}

function registrarRotasBattleWars(app, { logger, bwStore, serverAuth, jwtAuth, rateLimiter, allowedClientBuilds }) {
  const limite = rateLimiter.middleware();
  const erro = (res, r) => res.status(r.status || 400).json({ ok: false, error: r.erro, matchId: r.matchId, ticketId: r.ticketId });

  app.post("/bw/fila/entrar", limite, jwtAuth, (req, res) => {
    const { modalidade, plataforma, playerName, clientBuildVersion } = req.body || {};
    if (!allowedClientBuilds().includes(clientBuildVersion)) {
      return res.status(400).json({ ok: false, error: "Incompatible client version" });
    }
    const r = bwStore.entrar({ accountId: req.playerId, modalidade, plataforma, playerName, clientBuildVersion });
    if (!r.ok) return erro(res, r);
    res.json({ ok: true, ...bwStore.estado(r.ticket) });
  });

  // Sem rate limiter: é o poll de 2 s; o custo é um Map lookup.
  app.get("/bw/fila/estado", jwtAuth, (req, res) => {
    const t = bwStore.ticketDe(req.playerId, String(req.query.ticketId || ""));
    if (!t) return res.status(404).json({ ok: false, error: "ticket_desconhecido" });
    const r = bwStore.estado(t);
    if (t.estado === "encontrada" || t.estado === "falhou") bwStore.cancelar(t, "entregue"); // entrega uma vez
    res.json({ ok: true, ...r });
  });

  app.post("/bw/fila/cancelar", limite, jwtAuth, (req, res) => {
    const t = bwStore.ticketDe(req.playerId, String((req.body || {}).ticketId || ""));
    if (t) bwStore.cancelar(t, "cancelado pelo jogador");
    res.json({ ok: true });
  });

  app.post("/bw/reconectar", limite, jwtAuth, (req, res) => {
    const { playerName, clientBuildVersion } = req.body || {};
    if (!allowedClientBuilds().includes(clientBuildVersion)) {
      return res.status(400).json({ ok: false, error: "Incompatible client version" });
    }
    try {
      const r = bwStore.reconectar(req.playerId, String(playerName || ""), clientBuildVersion);
      if (!r.ok) return erro(res, r);
      res.json(r);
    } catch (e) {
      logger.error("[BW] reconectar:", e);
      res.status(500).json({ ok: false, error: "Internal server error" });
    }
  });

  app.get("/bw/perfil", limite, jwtAuth, (req, res) => {
    const modalidade = String(req.query.modalidade || "duo");
    if (!MODALIDADES[modalidade]) return res.status(400).json({ ok: false, error: "modalidade_invalida" });
    res.json({ ok: true, perfil: bwStore.perfil(req.playerId, modalidade) });
  });

  app.post("/bw/central/heartbeat", serverAuth, (req, res) => {
    const { serverId, maxSalas, salasAtivas, jogadores } = req.body || {};
    const s = typeof serverId === "string" ? bwStore.servidor(serverId) : null;
    if (!s || s.gameMode !== "battlewars") {
      return res.status(404).json({ ok: false, error: "Central não registrada como battlewars" });
    }
    if (![maxSalas, salasAtivas, jogadores].every(inteiroNaoNegativo)) {
      return res.status(400).json({ ok: false, error: "maxSalas/salasAtivas/jogadores inválidos" });
    }
    res.json({ ok: true, ...bwStore.heartbeatCentral(serverId, { maxSalas, salasAtivas, jogadores }) });
  });

  app.post("/bw/central/partida", serverAuth, (req, res) => {
    const { serverId, matchId, ok, erro: motivo } = req.body || {};
    if (typeof serverId !== "string" || typeof matchId !== "string" || typeof ok !== "boolean") {
      return res.status(400).json({ ok: false, error: "serverId, matchId e ok obrigatórios" });
    }
    const r = bwStore.confirmarPartida(serverId, matchId, ok, motivo);
    if (!r.ok) return erro(res, r);
    res.json(r);
  });

  app.post("/bw/resultado", serverAuth, (req, res) => {
    const { serverId } = req.body || {};
    if (typeof serverId !== "string") return res.status(400).json({ ok: false, error: "serverId obrigatório" });
    try {
      const r = bwStore.registrarResultado(serverId, req.body);
      res.status(r.status).json(r.body);
    } catch (e) {
      logger.error("[BW] resultado:", e);
      res.status(500).json({ ok: false, error: "Internal server error" });
    }
  });

  setInterval(() => {
    try {
      bwStore.tick();
    } catch (e) {
      logger.error("[BW] tick:", e);
    }
  }, 1000).unref();
  setInterval(() => bwStore.limpar(), 5 * 60 * 1000).unref();
}

module.exports = { BattleWarsStore, registrarRotasBattleWars, MODALIDADES, PADROES };
