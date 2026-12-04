"use strict";

/**
 * Ofertas controladas 100% pelo master:
 *
 *  - Conjuntos (data/bundles.json): várias skins vendidas juntas por um preço.
 *    Se o jogador já tem parte das peças, paga só a fração proporcional das que faltam.
 *  - Promoções "airdrop" (data/promos.json): oferta temporária com janela de tempo,
 *    limite por jogador e recompensas mistas (skins, conjuntos, moedas DC/DS).
 *
 * O cliente envia apenas o id e o preço que está exibindo (expectedPrice). Se o preço
 * real mudou (admin editou, jogador ganhou uma peça), a compra é recusada com
 * PRICE_CHANGED em vez de cobrar um valor diferente do que o jogador viu.
 *
 * Tempos são epoch em SEGUNDOS.
 */

const fs = require("fs");
const path = require("path");

const RARITIES = ["common", "rare", "legendary"];
const ID_RE = /^[a-z0-9_-]{1,40}$/;
const MAX_PRICE = 10000000;
const MAX_COINS = 1000000;

function nowSeconds() {
  return Math.floor(Date.now() / 1000);
}

function isInt(v, min = -Infinity, max = Infinity) {
  return Number.isInteger(v) && v >= min && v <= max;
}

function str(v, max, campo, obrigatorio) {
  if (v === undefined || v === null || v === "") {
    if (obrigatorio) throw new Error(`${campo} obrigatório`);
    return "";
  }
  if (typeof v !== "string") throw new Error(`${campo} deve ser texto`);
  const t = v.trim();
  if (obrigatorio && !t) throw new Error(`${campo} obrigatório`);
  if (t.length > max) throw new Error(`${campo} passa de ${max} caracteres`);
  return t;
}

function epochOpt(v, campo) {
  if (v === undefined || v === null || v === "" || v === 0) return 0;
  if (!isInt(v, 1)) throw new Error(`${campo} deve ser epoch em segundos (inteiro > 0) ou null`);
  // Proteção contra epoch em milissegundos colado por engano.
  if (v > 99999999999) throw new Error(`${campo} parece estar em milissegundos; use segundos`);
  return v;
}

function escreverAtomico(filePath, data) {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.tmp`;
  fs.writeFileSync(tmp, data, "utf8");
  fs.renameSync(tmp, filePath);
}

/** Skins ativas do jogador (expiradas não contam como posse). */
function ownedSet(stmt, playerId) {
  return new Set(stmt.all(playerId, nowSeconds()).map((r) => r.skinId));
}

/**
 * Entrega uma skin. Upsert: se existia uma linha expirada, ela volta a ser permanente
 * (INSERT OR IGNORE deixaria o jogador pagar sem receber).
 */
const SQL_GRANT = `INSERT INTO skins (playerId, skinId, acquiredAt, expiresAt) VALUES (?, ?, ?, 0)
  ON CONFLICT(playerId, skinId) DO UPDATE SET expiresAt = 0, acquiredAt = excluded.acquiredAt
  WHERE skins.expiresAt != 0 AND skins.expiresAt <= excluded.acquiredAt`;

const SQL_OWNED = `SELECT skinId FROM skins WHERE playerId = ? AND (expiresAt = 0 OR expiresAt > ?)`;

// ════════════════════════════════════════════════════════════════════════════
// CONJUNTOS
// ════════════════════════════════════════════════════════════════════════════

class BundleStore {
  constructor(db, { logger, skinCatalog, filePath } = {}) {
    this.db = db;
    this.logger = logger;
    this.skinCatalog = skinCatalog;
    this.filePath = filePath || path.join(process.cwd(), "data", "bundles.json");
    this.bundles = new Map();

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS bundle_purchases (
        id        INTEGER PRIMARY KEY AUTOINCREMENT,
        playerId  INTEGER NOT NULL,
        bundleId  TEXT    NOT NULL,
        charged   INTEGER NOT NULL,
        currency  TEXT    NOT NULL,
        granted   TEXT    NOT NULL,
        createdAt INTEGER NOT NULL,
        FOREIGN KEY (playerId) REFERENCES accounts(playerId) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_bundle_purchases_bundle ON bundle_purchases(bundleId, createdAt);
      CREATE INDEX IF NOT EXISTS idx_bundle_purchases_player ON bundle_purchases(playerId);
    `);

    const p = (sql) => this.db.prepare(sql);
    this._stmt = {
      account: p(`SELECT balanceDC, balanceDS FROM accounts WHERE playerId = ?`),
      owned: p(SQL_OWNED),
      grant: p(SQL_GRANT),
      debit: {
        DC: p(`UPDATE accounts SET balanceDC = balanceDC - ? WHERE playerId = ? AND balanceDC >= ?`),
        DS: p(`UPDATE accounts SET balanceDS = balanceDS - ? WHERE playerId = ? AND balanceDS >= ?`),
      },
      log: p(`INSERT INTO bundle_purchases (playerId, bundleId, charged, currency, granted, createdAt) VALUES (?, ?, ?, ?, ?, ?)`),
    };

    this.reload();
  }

  // ── Config ────────────────────────────────────────────────────────────────

  _parse(b, avisos) {
    if (!b || typeof b !== "object") throw new Error("conjunto deve ser um objeto");
    if (typeof b.bundleId !== "string" || !ID_RE.test(b.bundleId)) {
      throw new Error("bundleId obrigatório: minúsculas, números, _ ou - (até 40)");
    }
    const name = str(b.name, 60, "name", true);
    const description = str(b.description, 200, "description", false);

    if (!Array.isArray(b.items) || b.items.length < 2 || b.items.length > 12) {
      throw new Error("items deve ter de 2 a 12 skinIds");
    }
    const seen = new Set();
    for (const id of b.items) {
      if (!isInt(id, 1)) throw new Error(`skinId inválido em items: ${JSON.stringify(id)}`);
      if (seen.has(id)) throw new Error(`skin ${id} repetida em items`);
      if (this.skinCatalog && !this.skinCatalog.get(id)) throw new Error(`skin ${id} não existe em skins.json`);
      seen.add(id);
    }

    if (!isInt(b.price, 0, MAX_PRICE)) throw new Error(`price deve ser inteiro de 0 a ${MAX_PRICE}`);
    if (b.currency !== undefined && b.currency !== "DC" && b.currency !== "DS") throw new Error("currency deve ser DC ou DS");
    const currency = b.currency === "DS" ? "DS" : "DC";

    const rarity = b.rarity === undefined ? "legendary" : b.rarity;
    if (!RARITIES.includes(rarity)) throw new Error(`rarity deve ser ${RARITIES.join("/")}`);

    const order = b.order === undefined ? 0 : b.order;
    if (!isInt(order, -100000, 100000)) throw new Error("order deve ser inteiro");

    const startsAt = epochOpt(b.startsAt, "startsAt");
    const endsAt = epochOpt(b.endsAt, "endsAt");
    if (startsAt && endsAt && endsAt <= startsAt) throw new Error("endsAt deve ser depois de startsAt");

    const items = [...b.items];
    const pr = this._weights({ items, currency });
    if (pr.itemsValue !== null && b.price >= pr.itemsValue) {
      avisos.push(`'${b.bundleId}': preço ${b.price} não é menor que as peças separadas (${pr.itemsValue} ${currency}).`);
    }

    return {
      bundleId: b.bundleId,
      name,
      description,
      items,
      price: b.price,
      currency,
      rarity,
      order,
      available: b.available !== false,
      startsAt,
      endsAt,
    };
  }

  /**
   * Peso de cada peça no desconto proporcional. Usa o preço avulso quando TODAS as
   * peças têm preço > 0 na mesma moeda do conjunto; senão peso 1 por peça.
   * itemsValue = soma avulsa (só quando comparável) para o "de/por" no cliente.
   */
  _weights(b) {
    const entries = b.items.map((id) => (this.skinCatalog ? this.skinCatalog.get(id) : null));
    const comparavel = entries.every((e) => e && e.currency === b.currency && e.price > 0);
    const weights = entries.map((e) => (comparavel ? e.price : 1));
    return {
      weights,
      itemsValue: comparavel ? weights.reduce((a, x) => a + x, 0) : null,
    };
  }

  validarRaw(raw) {
    const erros = [];
    const avisos = [];
    const map = new Map();
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { erros: ["o arquivo deve ser um objeto JSON { bundles: [] }"], avisos, map };
    }
    if (raw.bundles !== undefined && !Array.isArray(raw.bundles)) erros.push("bundles deve ser um array");

    for (const b of Array.isArray(raw.bundles) ? raw.bundles : []) {
      try {
        const x = this._parse(b, avisos);
        if (map.has(x.bundleId)) throw new Error("bundleId duplicado");
        map.set(x.bundleId, x);
      } catch (e) {
        erros.push(`'${(b && b.bundleId) || "?"}': ${e.message || e}`);
      }
    }
    return { erros, avisos, map };
  }

  reload() {
    try {
      if (!fs.existsSync(this.filePath)) {
        this.bundles = new Map();
        this.logger?.info("[Bundles] bundles.json não encontrado. Nenhum conjunto.");
        return 0;
      }
      const v = this.validarRaw(JSON.parse(fs.readFileSync(this.filePath, "utf8")));
      for (const a of v.avisos) this.logger?.warn(`[Bundles] ${a}`);
      for (const e of v.erros) this.logger?.error(`[Bundles] ${e}`);
      this.bundles = v.map;
      this.logger?.info(`[Bundles] ${v.map.size} conjunto(s) carregado(s).`);
      return v.map.size;
    } catch (e) {
      this.logger?.error("[Bundles] Falha ao carregar bundles.json (config anterior mantida):", e);
      return this.bundles.size;
    }
  }

  lerRaw() {
    if (!fs.existsSync(this.filePath)) return { bundles: [] };
    try {
      return JSON.parse(fs.readFileSync(this.filePath, "utf8"));
    } catch (e) {
      throw new Error(`bundles.json não é um JSON válido: ${e.message}`);
    }
  }

  /** Validação estrita: qualquer conjunto inválido recusa o arquivo inteiro. */
  salvarRaw(raw) {
    const v = this.validarRaw(raw);
    if (v.erros.length) throw { status: 400, message: v.erros.join(" | ") };
    escreverAtomico(this.filePath, JSON.stringify(raw, null, 2));
    this.bundles = v.map;
    this.logger?.info(`[Bundles] bundles.json salvo pelo painel (${v.map.size}).`);
    return { count: v.map.size, avisos: v.avisos };
  }

  get(bundleId) {
    return this.bundles.get(bundleId) || null;
  }

  isVisible(b, now = nowSeconds()) {
    return b.available && (!b.startsAt || now >= b.startsAt) && (!b.endsAt || now < b.endsAt);
  }

  // ── Preço ─────────────────────────────────────────────────────────────────

  pricing(b, owned) {
    const { weights, itemsValue } = this._weights(b);
    const total = weights.reduce((a, x) => a + x, 0);
    let restante = 0;
    let ownedCount = 0;
    b.items.forEach((id, i) => {
      if (owned.has(id)) ownedCount++;
      else restante += weights[i];
    });

    const ownedAll = ownedCount === b.items.length;
    const effectivePrice = ownedAll ? 0
      : ownedCount === 0 ? b.price
      : Math.ceil((b.price * restante) / total);

    return { effectivePrice, itemsValue, ownedCount, ownedAll };
  }

  _toPublic(b, owned) {
    const pr = this.pricing(b, owned);
    return {
      bundleId: b.bundleId,
      name: b.name,
      description: b.description,
      items: b.items,
      price: b.price,
      currency: b.currency,
      rarity: b.rarity,
      effectivePrice: pr.effectivePrice,
      itemsValue: pr.itemsValue || 0,
      ownedCount: pr.ownedCount,
      ownedAll: pr.ownedAll,
      endsAt: b.endsAt || 0,
    };
  }

  listForPlayer(playerId) {
    const now = nowSeconds();
    const owned = ownedSet(this._stmt.owned, playerId);
    return [...this.bundles.values()]
      .filter((b) => this.isVisible(b, now))
      .sort((a, b) => a.order - b.order || a.bundleId.localeCompare(b.bundleId))
      .map((b) => this._toPublic(b, owned));
  }

  // ── Compra ────────────────────────────────────────────────────────────────

  buy(playerId, bundleId, expectedPrice) {
    const tx = this.db.transaction(() => {
      const b = this.get(bundleId);
      if (!b || !this.isVisible(b)) {
        throw { status: 404, code: "BUNDLE_NOT_FOUND", message: "Conjunto indisponível" };
      }
      if (!this._stmt.account.get(playerId)) {
        throw { status: 404, code: "ACCOUNT_NOT_FOUND", message: "Conta não encontrada" };
      }

      const owned = ownedSet(this._stmt.owned, playerId);
      const pr = this.pricing(b, owned);
      if (pr.ownedAll) throw { status: 409, code: "ALREADY_OWNED", message: "Você já possui todas as peças" };
      if (expectedPrice !== pr.effectivePrice) {
        throw {
          status: 409, code: "PRICE_CHANGED", message: "O preço do conjunto mudou",
          price: pr.effectivePrice, currency: b.currency,
        };
      }

      if (pr.effectivePrice > 0) {
        const d = this._stmt.debit[b.currency].run(pr.effectivePrice, playerId, pr.effectivePrice);
        if (d.changes === 0) {
          throw { status: 402, code: "INSUFFICIENT_FUNDS", message: "Saldo insuficiente", price: pr.effectivePrice, currency: b.currency };
        }
      }

      const now = nowSeconds();
      const granted = b.items.filter((id) => !owned.has(id));
      for (const id of granted) this._stmt.grant.run(playerId, id, now);
      this._stmt.log.run(playerId, b.bundleId, pr.effectivePrice, b.currency, JSON.stringify(granted), now);

      const bal = this._stmt.account.get(playerId);
      return {
        bundleId: b.bundleId,
        charged: pr.effectivePrice,
        currency: b.currency,
        granted,
        balanceDC: bal.balanceDC,
        balanceDS: bal.balanceDS,
      };
    });
    return tx.immediate();
  }
}

// ════════════════════════════════════════════════════════════════════════════
// PROMOÇÕES (AIRDROP)
// ════════════════════════════════════════════════════════════════════════════

class PromoStore {
  constructor(db, { logger, skinCatalog, bundleStore, filePath } = {}) {
    this.db = db;
    this.logger = logger;
    this.skinCatalog = skinCatalog;
    this.bundleStore = bundleStore;
    this.filePath = filePath || path.join(process.cwd(), "data", "promos.json");
    this.promos = new Map();

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS promo_purchases (
        id           INTEGER PRIMARY KEY AUTOINCREMENT,
        playerId     INTEGER NOT NULL,
        promoId      TEXT    NOT NULL,
        charged      INTEGER NOT NULL,
        currency     TEXT    NOT NULL,
        grantedSkins TEXT    NOT NULL,
        coinsDC      INTEGER NOT NULL DEFAULT 0,
        coinsDS      INTEGER NOT NULL DEFAULT 0,
        createdAt    INTEGER NOT NULL,
        FOREIGN KEY (playerId) REFERENCES accounts(playerId) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_promo_purchases_player ON promo_purchases(playerId, promoId);
      CREATE INDEX IF NOT EXISTS idx_promo_purchases_promo ON promo_purchases(promoId, createdAt);
    `);

    // dc_ledger nasce no shop-dc.js; a coluna currency, no admin-routes. Garante as duas.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS dc_ledger (
        id INTEGER PRIMARY KEY AUTOINCREMENT, playerId INTEGER NOT NULL, delta INTEGER NOT NULL,
        balance INTEGER NOT NULL, source TEXT NOT NULL, refId TEXT, createdAt INTEGER NOT NULL
      );
    `);
    const cols = this.db.prepare(`PRAGMA table_info(dc_ledger)`).all().map((c) => c.name);
    if (!cols.includes("currency")) this.db.exec(`ALTER TABLE dc_ledger ADD COLUMN currency TEXT NOT NULL DEFAULT 'DC'`);

    const p = (sql) => this.db.prepare(sql);
    this._stmt = {
      account: p(`SELECT balanceDC, balanceDS FROM accounts WHERE playerId = ?`),
      owned: p(SQL_OWNED),
      grant: p(SQL_GRANT),
      count: p(`SELECT COUNT(*) n FROM promo_purchases WHERE playerId = ? AND promoId = ?`),
      debit: {
        DC: p(`UPDATE accounts SET balanceDC = balanceDC - ? WHERE playerId = ? AND balanceDC >= ?`),
        DS: p(`UPDATE accounts SET balanceDS = balanceDS - ? WHERE playerId = ? AND balanceDS >= ?`),
      },
      credit: {
        DC: p(`UPDATE accounts SET balanceDC = balanceDC + ? WHERE playerId = ?`),
        DS: p(`UPDATE accounts SET balanceDS = balanceDS + ? WHERE playerId = ?`),
      },
      ledger: p(`INSERT INTO dc_ledger (playerId, delta, balance, source, refId, currency, createdAt) VALUES (?, ?, ?, 'promo', ?, ?, ?)`),
      log: p(`INSERT INTO promo_purchases (playerId, promoId, charged, currency, grantedSkins, coinsDC, coinsDS, createdAt)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?)`),
    };

    this.reload();
  }

  // ── Config ────────────────────────────────────────────────────────────────

  _parse(x, avisos) {
    if (!x || typeof x !== "object") throw new Error("promoção deve ser um objeto");
    if (typeof x.promoId !== "string" || !ID_RE.test(x.promoId)) {
      throw new Error("promoId obrigatório: minúsculas, números, _ ou - (até 40)");
    }
    const title = str(x.title, 40, "title", true);
    const subtitle = str(x.subtitle, 80, "subtitle", false);

    const startsAt = epochOpt(x.startsAt, "startsAt");
    const endsAt = epochOpt(x.endsAt, "endsAt");
    if (!startsAt || !endsAt) throw new Error("startsAt e endsAt são obrigatórios");
    if (endsAt <= startsAt) throw new Error("endsAt deve ser depois de startsAt");

    if (!isInt(x.price, 0, MAX_PRICE)) throw new Error(`price deve ser inteiro de 0 a ${MAX_PRICE}`);
    if (x.currency !== undefined && x.currency !== "DC" && x.currency !== "DS") throw new Error("currency deve ser DC ou DS");
    const currency = x.currency === "DS" ? "DS" : "DC";

    let originalPrice = x.originalPrice === undefined || x.originalPrice === null ? 0 : x.originalPrice;
    if (!isInt(originalPrice, 0, MAX_PRICE)) throw new Error("originalPrice deve ser inteiro >= 0 ou null");
    if (originalPrice > 0 && originalPrice <= x.price) {
      avisos.push(`'${x.promoId}': originalPrice (${originalPrice}) não é maior que price; o desconto não será exibido.`);
      originalPrice = 0;
    }

    const maxPerPlayer = x.maxPerPlayer === undefined ? 1 : x.maxPerPlayer;
    if (!isInt(maxPerPlayer, 0, 1000)) throw new Error("maxPerPlayer deve ser inteiro de 0 (ilimitado) a 1000");

    const priority = x.priority === undefined ? 0 : x.priority;
    if (!isInt(priority, -1000, 1000)) throw new Error("priority deve ser inteiro");

    if (!Array.isArray(x.rewards) || x.rewards.length === 0 || x.rewards.length > 12) {
      throw new Error("rewards deve ter de 1 a 12 itens");
    }

    const rewards = [];
    const skinIds = new Set();
    const coins = { DC: 0, DS: 0 };
    const usados = new Set();

    for (const r of x.rewards) {
      if (!r || typeof r !== "object") throw new Error("recompensa inválida");
      if (r.type === "skin") {
        if (!isInt(r.skinId, 1)) throw new Error(`skinId inválido: ${JSON.stringify(r.skinId)}`);
        if (this.skinCatalog && !this.skinCatalog.get(r.skinId)) throw new Error(`skin ${r.skinId} não existe em skins.json`);
        if (usados.has(`s${r.skinId}`)) throw new Error(`skin ${r.skinId} repetida`);
        usados.add(`s${r.skinId}`);
        rewards.push({ type: "skin", skinId: r.skinId });
        skinIds.add(r.skinId);
      } else if (r.type === "bundle") {
        const b = this.bundleStore && this.bundleStore.get(r.bundleId);
        if (!b) throw new Error(`conjunto '${r.bundleId}' não existe em bundles.json`);
        if (usados.has(`b${r.bundleId}`)) throw new Error(`conjunto ${r.bundleId} repetido`);
        usados.add(`b${r.bundleId}`);
        rewards.push({ type: "bundle", bundleId: r.bundleId });
        for (const id of b.items) skinIds.add(id);
      } else if (r.type === "coins") {
        if (r.currency !== "DC" && r.currency !== "DS") throw new Error("coins.currency deve ser DC ou DS");
        if (!isInt(r.amount, 1, MAX_COINS)) throw new Error(`coins.amount deve ser inteiro de 1 a ${MAX_COINS}`);
        rewards.push({ type: "coins", currency: r.currency, amount: r.amount });
        coins[r.currency] += r.amount;
      } else {
        throw new Error(`type de recompensa inválido: ${JSON.stringify(r.type)} (use skin, bundle ou coins)`);
      }
    }
    if (coins[currency] > 0 && coins[currency] >= x.price && x.price > 0) {
      avisos.push(`'${x.promoId}': devolve ${coins[currency]} ${currency} cobrando ${x.price} ${currency} (lucro garantido para o jogador).`);
    }

    return {
      promoId: x.promoId, title, subtitle, enabled: x.enabled !== false,
      startsAt, endsAt, price: x.price, originalPrice, currency, maxPerPlayer, priority,
      rewards, skinIds: [...skinIds], coins,
    };
  }

  validarRaw(raw) {
    const erros = [];
    const avisos = [];
    const map = new Map();
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { erros: ["o arquivo deve ser um objeto JSON { promos: [] }"], avisos, map };
    }
    if (raw.promos !== undefined && !Array.isArray(raw.promos)) erros.push("promos deve ser um array");

    for (const x of Array.isArray(raw.promos) ? raw.promos : []) {
      try {
        const p = this._parse(x, avisos);
        if (map.has(p.promoId)) throw new Error("promoId duplicado");
        map.set(p.promoId, p);
      } catch (e) {
        erros.push(`'${(x && x.promoId) || "?"}': ${e.message || e}`);
      }
    }
    return { erros, avisos, map };
  }

  reload() {
    try {
      if (!fs.existsSync(this.filePath)) {
        this.promos = new Map();
        this.logger?.info("[Promos] promos.json não encontrado. Nenhuma promoção.");
        return 0;
      }
      const v = this.validarRaw(JSON.parse(fs.readFileSync(this.filePath, "utf8")));
      for (const a of v.avisos) this.logger?.warn(`[Promos] ${a}`);
      for (const e of v.erros) this.logger?.error(`[Promos] ${e}`);
      this.promos = v.map;
      this.logger?.info(`[Promos] ${v.map.size} promoção(ões) carregada(s).`);
      return v.map.size;
    } catch (e) {
      this.logger?.error("[Promos] Falha ao carregar promos.json (config anterior mantida):", e);
      return this.promos.size;
    }
  }

  lerRaw() {
    if (!fs.existsSync(this.filePath)) return { promos: [] };
    try {
      return JSON.parse(fs.readFileSync(this.filePath, "utf8"));
    } catch (e) {
      throw new Error(`promos.json não é um JSON válido: ${e.message}`);
    }
  }

  salvarRaw(raw) {
    const v = this.validarRaw(raw);
    if (v.erros.length) throw { status: 400, message: v.erros.join(" | ") };
    escreverAtomico(this.filePath, JSON.stringify(raw, null, 2));
    this.promos = v.map;
    this.logger?.info(`[Promos] promos.json salvo pelo painel (${v.map.size}).`);
    return { count: v.map.size, avisos: v.avisos };
  }

  /**
   * Conjuntos podem mudar depois da promoção ser carregada. Reavalia as peças no
   * momento do uso; conjunto apagado deixa de contribuir (e o admin vê erro ao salvar).
   */
  _skinsAgora(p) {
    const ids = new Set();
    for (const r of p.rewards) {
      if (r.type === "skin") ids.add(r.skinId);
      else if (r.type === "bundle") {
        const b = this.bundleStore && this.bundleStore.get(r.bundleId);
        if (b) for (const id of b.items) ids.add(id);
      }
    }
    return [...ids];
  }

  isActive(p, now = nowSeconds()) {
    return p.enabled && now >= p.startsAt && now < p.endsAt;
  }

  _toPublic(p, owned, purchased, now) {
    const skins = this._skinsAgora(p);
    const temMoeda = p.coins.DC > 0 || p.coins.DS > 0;
    const tudoPossuido = skins.length > 0 && skins.every((id) => owned.has(id));
    const limite = p.maxPerPlayer > 0 && purchased >= p.maxPerPlayer;

    return {
      promoId: p.promoId,
      title: p.title,
      subtitle: p.subtitle,
      startsAt: p.startsAt,
      endsAt: p.endsAt,
      secondsLeft: Math.max(0, p.endsAt - now),
      price: p.price,
      originalPrice: p.originalPrice,
      discountPct: p.originalPrice > 0 ? Math.round((1 - p.price / p.originalPrice) * 100) : 0,
      currency: p.currency,
      maxPerPlayer: p.maxPerPlayer,
      purchased,
      canBuy: !limite && !(tudoPossuido && !temMoeda),
      blockReason: limite ? "LIMIT_REACHED" : tudoPossuido && !temMoeda ? "ALREADY_OWNED" : "",
      rewards: p.rewards.map((r) => {
        if (r.type === "skin") {
          return { type: "skin", skinId: r.skinId, bundleId: "", name: (this.skinCatalog && this.skinCatalog.get(r.skinId)?.name) || "", skinIds: [r.skinId], currency: "", amount: 0, owned: owned.has(r.skinId) };
        }
        if (r.type === "bundle") {
          const b = this.bundleStore && this.bundleStore.get(r.bundleId);
          const ids = b ? b.items : [];
          return {
            type: "bundle", skinId: 0, bundleId: r.bundleId, name: b ? b.name : r.bundleId,
            skinIds: ids, currency: "", amount: 0, owned: ids.length > 0 && ids.every((id) => owned.has(id)),
          };
        }
        return { type: "coins", skinId: 0, bundleId: "", name: "", skinIds: [], currency: r.currency, amount: r.amount, owned: false };
      }),
    };
  }

  listActiveForPlayer(playerId) {
    const now = nowSeconds();
    const owned = ownedSet(this._stmt.owned, playerId);
    return [...this.promos.values()]
      .filter((p) => this.isActive(p, now))
      .sort((a, b) => b.priority - a.priority || a.endsAt - b.endsAt)
      .map((p) => this._toPublic(p, owned, this._stmt.count.get(playerId, p.promoId).n, now));
  }

  buy(playerId, promoId, expectedPrice) {
    const tx = this.db.transaction(() => {
      const p = this.promos.get(promoId);
      if (!p || !p.enabled) throw { status: 404, code: "PROMO_NOT_FOUND", message: "Promoção indisponível" };

      const now = nowSeconds();
      if (now < p.startsAt || now >= p.endsAt) throw { status: 410, code: "PROMO_EXPIRED", message: "A promoção terminou" };
      if (!this._stmt.account.get(playerId)) throw { status: 404, code: "ACCOUNT_NOT_FOUND", message: "Conta não encontrada" };

      const comprados = this._stmt.count.get(playerId, promoId).n;
      if (p.maxPerPlayer > 0 && comprados >= p.maxPerPlayer) {
        throw { status: 409, code: "LIMIT_REACHED", message: "Limite de compras desta promoção atingido" };
      }

      const owned = ownedSet(this._stmt.owned, playerId);
      const skins = this._skinsAgora(p);
      const granted = skins.filter((id) => !owned.has(id));
      const temMoeda = p.coins.DC > 0 || p.coins.DS > 0;
      if (skins.length > 0 && granted.length === 0 && !temMoeda) {
        throw { status: 409, code: "ALREADY_OWNED", message: "Você já possui tudo desta promoção" };
      }

      if (expectedPrice !== p.price) {
        throw { status: 409, code: "PRICE_CHANGED", message: "O preço da promoção mudou", price: p.price, currency: p.currency };
      }

      if (p.price > 0) {
        const d = this._stmt.debit[p.currency].run(p.price, playerId, p.price);
        if (d.changes === 0) {
          throw { status: 402, code: "INSUFFICIENT_FUNDS", message: "Saldo insuficiente", price: p.price, currency: p.currency };
        }
      }

      for (const id of granted) this._stmt.grant.run(playerId, id, now);

      for (const cur of ["DC", "DS"]) {
        const amt = p.coins[cur];
        if (amt <= 0) continue;
        this._stmt.credit[cur].run(amt, playerId);
        const bal = this._stmt.account.get(playerId);
        this._stmt.ledger.run(playerId, amt, cur === "DC" ? bal.balanceDC : bal.balanceDS, p.promoId, cur, now);
      }

      this._stmt.log.run(playerId, p.promoId, p.price, p.currency, JSON.stringify(granted), p.coins.DC, p.coins.DS, now);

      const bal = this._stmt.account.get(playerId);
      return {
        promoId: p.promoId,
        charged: p.price,
        currency: p.currency,
        grantedSkins: granted,
        coinsDC: p.coins.DC,
        coinsDS: p.coins.DS,
        purchased: comprados + 1,
        balanceDC: bal.balanceDC,
        balanceDS: bal.balanceDS,
      };
    });
    return tx.immediate();
  }
}

// ════════════════════════════════════════════════════════════════════════════
// ROTAS
// ════════════════════════════════════════════════════════════════════════════

function erroJson(res, logger, tag, error) {
  if (error && error.status) {
    return res.status(error.status).json({
      ok: false, error: error.message, code: error.code || null,
      currency: error.currency, price: error.price,
    });
  }
  logger.error(`[${tag}] erro:`, error);
  return res.status(500).json({ ok: false, error: "Internal server error" });
}

function registrarRotasOfertas(app, { logger, bundleStore, promoStore, jwtAuth, rateLimiter }) {
  app.get("/shop/bundles", jwtAuth, (req, res) => {
    try {
      res.json({ ok: true, serverTime: nowSeconds(), bundles: bundleStore.listForPlayer(req.playerId) });
    } catch (e) {
      erroJson(res, logger, "Bundles", e);
    }
  });

  app.post("/shop/bundles/buy", jwtAuth, rateLimiter.middleware(), (req, res) => {
    const { bundleId, expectedPrice } = req.body || {};
    if (typeof bundleId !== "string" || !ID_RE.test(bundleId)) {
      return res.status(400).json({ ok: false, error: "bundleId inválido", code: "BAD_REQUEST" });
    }
    if (!isInt(expectedPrice, 0, MAX_PRICE)) {
      return res.status(400).json({ ok: false, error: "expectedPrice deve ser inteiro >= 0", code: "BAD_REQUEST" });
    }
    try {
      const out = bundleStore.buy(req.playerId, bundleId, expectedPrice);
      logger.info(`[Bundles] player ${req.playerId} comprou '${bundleId}' -${out.charged} ${out.currency} skins=[${out.granted.join(",")}]`);
      res.json({ ok: true, ...out });
    } catch (e) {
      if (e && e.status) logger.warn(`[Bundles] compra '${bundleId}' recusada (player ${req.playerId}): ${e.code}`);
      erroJson(res, logger, "Bundles", e);
    }
  });

  app.get("/promos/active", jwtAuth, (req, res) => {
    try {
      res.json({ ok: true, serverTime: nowSeconds(), promos: promoStore.listActiveForPlayer(req.playerId) });
    } catch (e) {
      erroJson(res, logger, "Promos", e);
    }
  });

  app.post("/promos/buy", jwtAuth, rateLimiter.middleware(), (req, res) => {
    const { promoId, expectedPrice } = req.body || {};
    if (typeof promoId !== "string" || !ID_RE.test(promoId)) {
      return res.status(400).json({ ok: false, error: "promoId inválido", code: "BAD_REQUEST" });
    }
    if (!isInt(expectedPrice, 0, MAX_PRICE)) {
      return res.status(400).json({ ok: false, error: "expectedPrice deve ser inteiro >= 0", code: "BAD_REQUEST" });
    }
    try {
      const out = promoStore.buy(req.playerId, promoId, expectedPrice);
      logger.info(
        `[Promos] player ${req.playerId} comprou '${promoId}' -${out.charged} ${out.currency}` +
          ` skins=[${out.grantedSkins.join(",")}] +${out.coinsDC}DC +${out.coinsDS}DS`,
      );
      res.json({ ok: true, ...out });
    } catch (e) {
      if (e && e.status) logger.warn(`[Promos] compra '${promoId}' recusada (player ${req.playerId}): ${e.code}`);
      erroJson(res, logger, "Promos", e);
    }
  });
}

/** Rotas do painel. Chamado de dentro do registrarRotasAdmin (usa adminAuth/audit/wrap de lá). */
function registrarRotasAdminOfertas(app, { r, adminAuth, wrap, audit, db, bundleStore, promoStore, skinsRaw }) {
  const nomesSkins = () => (skinsRaw().skins || []).map((s) => ({
    skinId: s.skinId, name: s.name || null, slotKey: s.slotKey || null,
    price: s.price, currency: s.currency || "DC", available: s.available !== false,
  }));

  // ── Conjuntos ──
  app.get(`${r}/bundles`, adminAuth, wrap((req, res) => {
    let raw, erros = [], avisos = [];
    try {
      raw = bundleStore.lerRaw();
      const v = bundleStore.validarRaw(raw);
      erros = v.erros; avisos = v.avisos;
    } catch (e) {
      raw = { bundles: [] }; erros = [e.message];
    }
    const vendas = db.prepare(
      `SELECT bundleId, COUNT(*) n, COALESCE(SUM(charged),0) total, MAX(createdAt) ultimo FROM bundle_purchases GROUP BY bundleId`,
    ).all();
    res.json({ ok: true, raw, carregados: bundleStore.bundles.size, erros, avisos, vendas, skins: nomesSkins() });
  }));

  app.put(`${r}/bundles`, adminAuth, wrap((req, res) => {
    const cfg = req.body?.config;
    if (!cfg || typeof cfg !== "object" || !Array.isArray(cfg.bundles)) {
      return res.status(400).json({ ok: false, error: "config deve ter bundles: []" });
    }
    const x = bundleStore.salvarRaw(cfg);
    // Promoções que apontam para conjuntos apagados ficam inválidas: reporta.
    const vp = promoStore.validarRaw(promoStore.lerRaw());
    audit(req, "bundles.save", null, { total: x.count, avisos: x.avisos });
    res.json({ ok: true, ...x, avisosPromos: vp.erros });
  }));

  app.post(`${r}/bundles/reload`, adminAuth, wrap((req, res) => {
    const n = bundleStore.reload();
    audit(req, "bundles.reload", null, { n });
    res.json({ ok: true, carregados: n });
  }));

  // ── Promoções ──
  app.get(`${r}/promos`, adminAuth, wrap((req, res) => {
    let raw, erros = [], avisos = [];
    try {
      raw = promoStore.lerRaw();
      const v = promoStore.validarRaw(raw);
      erros = v.erros; avisos = v.avisos;
    } catch (e) {
      raw = { promos: [] }; erros = [e.message];
    }
    const vendas = db.prepare(
      `SELECT promoId, currency, COUNT(*) n, COUNT(DISTINCT playerId) jogadores, COALESCE(SUM(charged),0) total, MAX(createdAt) ultimo
       FROM promo_purchases GROUP BY promoId, currency`,
    ).all();
    const bundles = [...bundleStore.bundles.values()].map((b) => ({ bundleId: b.bundleId, name: b.name, items: b.items, price: b.price, currency: b.currency }));
    res.json({
      ok: true, raw, carregadas: promoStore.promos.size, erros, avisos, vendas,
      skins: nomesSkins(), bundles, serverTime: nowSeconds(),
    });
  }));

  app.put(`${r}/promos`, adminAuth, wrap((req, res) => {
    const cfg = req.body?.config;
    if (!cfg || typeof cfg !== "object" || !Array.isArray(cfg.promos)) {
      return res.status(400).json({ ok: false, error: "config deve ter promos: []" });
    }
    const x = promoStore.salvarRaw(cfg);
    audit(req, "promos.save", null, { total: x.count, avisos: x.avisos });
    res.json({ ok: true, ...x });
  }));

  app.post(`${r}/promos/reload`, adminAuth, wrap((req, res) => {
    const n = promoStore.reload();
    audit(req, "promos.reload", null, { n });
    res.json({ ok: true, carregadas: n });
  }));

  app.get(`${r}/promos/purchases`, adminAuth, wrap((req, res) => {
    const id = String(req.query.promoId || "");
    const limit = Math.max(1, Math.min(500, parseInt(req.query.limit, 10) || 100));
    const rows = db.prepare(
      `SELECT p.id, p.playerId, a.playerName, p.promoId, p.charged, p.currency, p.grantedSkins, p.coinsDC, p.coinsDS, p.createdAt
       FROM promo_purchases p LEFT JOIN accounts a ON a.playerId = p.playerId
       WHERE (? = '' OR p.promoId = ?) ORDER BY p.id DESC LIMIT ?`,
    ).all(id, id, limit);
    res.json({ ok: true, rows });
  }));
}

module.exports = { BundleStore, PromoStore, registrarRotasOfertas, registrarRotasAdminOfertas };
