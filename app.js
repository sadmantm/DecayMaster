const express = require("express");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const Database = require("better-sqlite3");
const bcrypt = require("bcrypt");
const jwt = require("jsonwebtoken");
const http = require("http");
const { GoogleAuth } = require("google-auth-library");
const {
  GoogleShopStore,
  registrarRotasGooglePlay,
  iniciarJobsGooglePlay,
  bloquearMercadoPagoNaPlayStore,
} = require("./shop-google");
const { iniciarReconciliacao } = require("./shop-reconcile");
const { DbBackup } = require("./db-backup");
const { PlayWatcher } = require("./play-watcher");

const { ShopStore, registrarRotasLoja, iniciarJobsDaLoja,
  processPayment, findPaymentByOrderId } = require("./shop-dc");
const { registrarRotasAdmin } = require("./admin-routes");
const { RouletteStore, registrarRotasRoleta } = require("./roulette");


// ===== UTILITY FUNCTIONS =====

function generateGuid() {
  return crypto.randomUUID();
}

function generateJoinToken() {
  return crypto.randomBytes(32).toString("hex");
}

function nowSeconds() {
  return Math.floor(Date.now() / 1000);
}

function validateRequired(fields, body) {
  if (!body || typeof body !== "object") {
    return "Request body must be a JSON object";
  }

  const missing = [];

  for (const field of fields) {
    const value = body[field];

    if (value === undefined || value === null) {
      missing.push(field);
      continue;
    }

    if (typeof value === "string" && value.trim().length === 0) {
      missing.push(field);
    }
  }

  return missing.length > 0
    ? `Missing required field(s): ${missing.join(", ")}`
    : null;
}

/**
 * Tipos esperados. Aceita: "number", "integer", "string", "boolean", "array".
 *
 * Campo ausente é ignorado de propósito — obrigatoriedade é responsabilidade
 * do validateRequired, e as rotas chamam ele primeiro. Assim um campo
 * opcional não vira erro de tipo só por não ter sido enviado.
 *
 * "number" recusa NaN/Infinity via Number.isFinite (JSON.parse não produz
 * esses valores, mas a função também é usada com objetos montados à mão).
 */
function validateTypes(spec, body) {
  const errors = [];

  for (const [field, expected] of Object.entries(spec)) {
    const value = body ? body[field] : undefined;

    if (value === undefined || value === null) continue;

    let ok;
    switch (expected) {
      case "number":
        ok = typeof value === "number" && Number.isFinite(value);
        break;
      case "integer":
        ok = Number.isInteger(value);
        break;
      case "string":
        ok = typeof value === "string";
        break;
      case "boolean":
        ok = typeof value === "boolean";
        break;
      case "array":
        ok = Array.isArray(value);
        break;
      default:
        ok = typeof value === expected;
    }

    if (!ok) errors.push(`${field} must be of type ${expected}`);
  }

  return errors.length > 0 ? errors.join("; ") : null;
}
function onCredited(playerId, totalDC, balanceDC, orderId) {
  logger.info(`[Loja] ${playerId} creditado: +${totalDC} DC (saldo ${balanceDC}) ref=${orderId}`);
  // Backup do banco a cada compra real (ajustes manuais do admin usam ref "admin")
  if (orderId !== "admin") {
    try { dbBackup.request(orderId); } catch (err) { logger.error(`[Backup] ${err.message}`); }
  }
}
// ===== LOGGER =====

class Logger {
  constructor(level) {
    this.levels = { debug: 0, info: 1, warn: 2, error: 3 };
    this.currentLevel = this.levels[level] || this.levels.info;
  }

  debug(...args) {
    if (this.currentLevel <= this.levels.debug) {
      console.log("[DEBUG]", ...args);
    }
  }

  info(...args) {
    if (this.currentLevel <= this.levels.info) {
      console.log("[INFO]", ...args);
    }
  }

  warn(...args) {
    if (this.currentLevel <= this.levels.warn) {
      console.warn("[WARN]", ...args);
    }
  }

  error(...args) {
    if (this.currentLevel <= this.levels.error) {
      console.error("[ERROR]", ...args);
    }
  }
}

// ===== CONFIG LOADER =====

function loadConfig() {
  const fs = require("fs");
  const path = require("path");

  const configPath = path.join(process.cwd(), "master.config.json");

  if (!fs.existsSync(configPath)) {
    throw new Error(`Configuration file not found: ${configPath}`);
  }

  let config;
  try {
    const configData = fs.readFileSync(configPath, "utf8");
    config = JSON.parse(configData);
  } catch (error) {
    throw new Error(`Failed to parse configuration file: ${error.message}`);
  }

  const required = [
    "serverName",
    "host",
    "port",
    "publicBaseUrl",
    "tokenTTLSeconds",
    "heartbeatTTLSeconds",
    "rateLimit",
    "allowedClientBuilds",
    "latestClientBuild",
    "logLevel",
    "serverKey",
  ];
  
  for (const field of required) {
    if (config[field] === undefined || config[field] === null) {
      throw new Error(`Missing required configuration field: ${field}`);
    }
  }
  
  if (!config.rateLimit.windowSeconds || !config.rateLimit.maxRequests) {
    throw new Error("rateLimit must have windowSeconds and maxRequests");
  }
  
  if (
    !config.latestClientBuild.version ||
    typeof config.latestClientBuild.sizeMB !== "number" ||
    !Array.isArray(config.latestClientBuild.changelog)
  ) {
    throw new Error(
      "latestClientBuild must have version (string), sizeMB (number), and changelog (array)",
    );
  }

  if (typeof config.tokenTTLSeconds !== "number") {
    throw new Error("tokenTTLSeconds must be a number");
  }
  if (typeof config.heartbeatTTLSeconds !== "number") {
    throw new Error("heartbeatTTLSeconds must be a number");
  }
  if (!Array.isArray(config.allowedClientBuilds)) {
    throw new Error("allowedClientBuilds must be an array");
  }
  if (!["debug", "info", "warn", "error"].includes(config.logLevel)) {
    throw new Error("logLevel must be one of: debug, info, warn, error");
  }

  return config;
}

// ===== MIDDLEWARE =====

function serverAuthMiddleware(config, logger) {
  return (req, res, next) => {
    const providedKey = req.headers["x-server-key"];

    if (!providedKey) {
      logger.warn("Server auth failed: missing X-Server-Key header");
      return res.status(401).json({
        ok: false,
        error: "Missing X-Server-Key header",
      });
    }

    if (providedKey !== config.serverKey) {
      logger.warn("Server auth failed: invalid X-Server-Key");
      return res.status(401).json({
        ok: false,
        error: "Invalid server key",
      });
    }

    next();
  };
}

// ===== RATE LIMITER =====

class RateLimiter {
  constructor(config, logger) {
    this.config = config;
    this.logger = logger;
    this.requests = new Map();
    this.ipCompartilhado = () => false; // ligado ao BanStore depois de criado
  }

  // Vários jogadores dividem o mesmo IP (CGNAT): o limite normal vale por
  // IP+dispositivo (ou IP+token), e o IP inteiro só tem um teto bem maior
  // (maxRequestsPerIp). IP compartilhado (VPN/booster com centenas de contas)
  // não tem teto de IP: só vale o limite por dispositivo/token.
  middleware() {
    return (req, res, next) => {
      const ip = BanStore.normIp(req.ip || req.socket?.remoteAddress);
      const rl = this.config.rateLimit;
      const now = nowSeconds();
      const windowStart = now - rl.windowSeconds;
      const tetoIp = rl.maxRequestsPerIp ?? rl.maxRequests * 20;

      const dev = req.headers["x-device-id"] || req.body?.deviceId;
      const auth = req.headers["authorization"];
      const sub =
        typeof dev === "string" && dev ? `dev:${dev.slice(0, 128)}`
        : typeof auth === "string" && auth ? `tok:${auth.slice(-64)}`
        : null;
      const compartilhado = this.ipCompartilhado(ip);

      const chaves = [];
      if (sub) {
        if (!compartilhado) chaves.push([`ip:${ip}`, tetoIp]);
        chaves.push([`${ip}|${sub}`, rl.maxRequests]);
      } else {
        chaves.push([`ip:${ip}`, compartilhado ? tetoIp : rl.maxRequests]);
      }

      const historicos = chaves.map(([k]) => {
        const h = (this.requests.get(k) || []).filter((ts) => ts > windowStart);
        this.requests.set(k, h);
        return h;
      });

      const estourou = chaves.findIndex(([, max], i) => historicos[i].length >= max);
      if (estourou >= 0) {
        this.logger.warn(`Rate limit exceeded for ${chaves[estourou][0]}`);
        return res.status(429).json({
          ok: false,
          error: "Rate limit exceeded",
          details: `Max ${chaves[estourou][1]} requests per ${rl.windowSeconds} seconds`,
        });
      }

      for (const h of historicos) h.push(now);
      next();
    };
  }

  cleanup() {
    const now = nowSeconds();
    const windowStart = now - this.config.rateLimit.windowSeconds;
    let cleaned = 0;

    for (const [ip, history] of this.requests.entries()) {
      const validRequests = history.filter((ts) => ts > windowStart);
      if (validRequests.length === 0) {
        this.requests.delete(ip);
        cleaned++;
      } else {
        this.requests.set(ip, validRequests);
      }
    }

    return cleaned;
  }
}

class BanStore {
  constructor(config, logger) {
    this.config = config;
    this.logger = logger;

    const cfg = config.bans || {};
    this.propagarEvasao = cfg.propagateEvasion !== false;
    // IP NUNCA bloqueia login sozinho (CGNAT). Só bloqueia CRIAÇÃO de conta
    // vinda do IP de um ban recente. Janela curta: o mesmo IP de operadora é
    // reaproveitado por muita gente inocente.
    this.ipBloqueiaCriacao = cfg.ipBlocksAccountCreation !== false;
    this.ipJanela = (cfg.ipWindowHours ?? 24) * 3600;
    // IP com muitas contas diferentes (VPN/booster de jogo, ex. AWS) é tratado
    // como compartilhado: não entra em ban, limite de criação nem teto de IP.
    this.ipCompartilhadoMin = cfg.sharedIpMinAccounts ?? 15;
    this.ipsCompartilhadosFixos = new Set((cfg.sharedIps || []).map(BanStore.normIp).filter(Boolean));

    const dataDir = path.join(process.cwd(), "data");
    if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });

    this.bansFile = path.join(dataDir, "bans.json");
    this.fingerprintsFile = path.join(dataDir, "fingerprints.json");
    this.modelBansFile = path.join(dataDir, "model-bans.json");
    this.recallFile = path.join(dataDir, "recall-tokens.json");

    this.bans = this._load(this.bansFile);                 // banId -> banRecord
    this.fingerprints = this._load(this.fingerprintsFile); // playerId -> fpRecord
    this.modelBans = this._load(this.modelBansFile);       // modelKey -> modelBanRecord
    this.recallTokens = this._load(this.recallFile);       // playerId -> [{token, at, deviceId}]

    this._timers = new Map();

    // Callbacks configurados no app.js (revogar sessão, gravar device recall).
    this.aoBanir = null;
    this.aoDesbanir = null;

    this._reindexar();
    this._indexarContasPorIp();
  }

  // Toggle "Ban por IP" do painel (admin-routes /bans/settings).
  get banByIp() { return this.ipBloqueiaCriacao; }
  set banByIp(v) { this.ipBloqueiaCriacao = !!v; }

  // ===== normalização =====

  static normModel(s) {
    return String(s ?? "").trim().replace(/\s+/g, " ").toLowerCase();
  }

  static normIp(ip) {
    if (!ip) return null;
    let s = String(ip).trim().toLowerCase();
    if (s.startsWith("::ffff:")) s = s.slice(7);
    return s || null;
  }

  /** IPv4 -> /24, IPv6 -> /64. */
  static prefixoRede(ip) {
    const s = BanStore.normIp(ip);
    if (!s) return null;
    if (s.includes(".")) {
      const p = s.split(".");
      return p.length === 4 ? `${p[0]}.${p[1]}.${p[2]}.0/24` : null;
    }
    const [cabeca, cauda = ""] = s.split("::");
    const a = cabeca ? cabeca.split(":") : [];
    const b = s.includes("::") && cauda ? cauda.split(":") : [];
    const zeros = s.includes("::") ? Array(Math.max(0, 8 - a.length - b.length)).fill("0") : [];
    const full = [...a, ...zeros, ...b];
    return full.slice(0, 4).join(":") + "::/64";
  }

  // ===== persistência =====

  _load(filePath) {
    try {
      if (fs.existsSync(filePath)) {
        return new Map(Object.entries(JSON.parse(fs.readFileSync(filePath, "utf8"))));
      }
    } catch (e) {
      console.error(`[BanStore] Falha ao carregar ${filePath}:`, e.message);
    }
    return new Map();
  }

  _save(filePath, map) {
    try {
      const tmp = filePath + ".tmp";
      fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(map), null, 2), "utf8");
      fs.renameSync(tmp, filePath); // escrita atômica: crash no meio não corrompe o arquivo
    } catch (e) {
      console.error(`[BanStore] Falha ao salvar ${filePath}:`, e.message);
    }
  }

  _saveSoon(filePath, map, delayMs = 2000) {
    if (this._timers.has(filePath)) return;
    const t = setTimeout(() => {
      this._timers.delete(filePath);
      this._save(filePath, map);
    }, delayMs);
    t.unref?.();
    this._timers.set(filePath, t);
  }

  _saveModelBansSoon() {
    this._saveSoon(this.modelBansFile, this.modelBans, 5000);
  }

  /** Chame no shutdown do master. */
  flush() {
    for (const t of this._timers.values()) clearTimeout(t);
    this._timers.clear();
    this._save(this.bansFile, this.bans);
    this._save(this.fingerprintsFile, this.fingerprints);
    this._save(this.modelBansFile, this.modelBans);
    this._save(this.recallFile, this.recallTokens);
  }

  // ===== índices (busca O(1) em vez de varrer todos os bans) =====

  _reindexar() {
    this._idx = {
      deviceId: new Map(),
      hardwareId: new Map(),
      ip: new Map(),
      rede: new Map(),
      player: new Map(),
    };
    for (const ban of this.bans.values()) if (ban.active) this._indexar(ban);
  }

  _addIdx(map, chave, banId) {
    if (!chave) return;
    let s = map.get(chave);
    if (!s) map.set(chave, (s = new Set()));
    s.add(banId);
  }

  _indexar(ban) {
    for (const d of ban.deviceIds || []) this._addIdx(this._idx.deviceId, d, ban.banId);
    for (const h of ban.hardwareIds || []) this._addIdx(this._idx.hardwareId, h, ban.banId);
    for (const ip of ban.ips || []) {
      this._addIdx(this._idx.ip, BanStore.normIp(ip), ban.banId);
      this._addIdx(this._idx.rede, BanStore.prefixoRede(ip), ban.banId);
    }
    this._addIdx(this._idx.player, String(ban.playerId), ban.banId);
  }

  _indexarContasPorIp() {
    this._contasPorIp = new Map(); // ip -> Set(playerId)
    for (const [playerId, rec] of this.fingerprints) {
      for (const d of rec.devices || []) this._addIdx(this._contasPorIp, BanStore.normIp(d.ip), playerId);
    }
  }

  ipCompartilhado(ip) {
    const s = BanStore.normIp(ip);
    if (!s) return false;
    if (this.ipsCompartilhadosFixos.has(s)) return true;
    return this.ipCompartilhadoMin > 0 && (this._contasPorIp.get(s)?.size || 0) >= this.ipCompartilhadoMin;
  }

  _bansAtivos(map, chave) {
    const ids = chave ? map.get(chave) : null;
    if (!ids) return [];
    const out = [];
    for (const id of ids) {
      const b = this.bans.get(id);
      if (b?.active) out.push(b);
    }
    return out;
  }

  // ===== fingerprints =====

  recordFingerprint(playerId, fp) {
    const key = String(playerId);
    const now = nowSeconds();
    const ip = BanStore.normIp(fp.ip);
    const existing = this.fingerprints.get(key) || { playerId, devices: [] };

    const already = existing.devices.find(
      (d) => d.deviceId === fp.deviceId && d.hardwareId === fp.hardwareId,
    );

    if (already) {
      already.lastSeen = now;
      already.ip = ip;
      already.seenCount = (already.seenCount || 1) + 1;
      if (fp.model) already.model = fp.model;
      if (fp.platform) already.platform = fp.platform;
      already.integrityOk = fp.integrityOk === true;
    } else {
      existing.devices.push({
        deviceId: fp.deviceId || null,
        hardwareId: fp.hardwareId || null,
        ip,
        platform: fp.platform || null,
        model: fp.model || null,
        integrityOk: fp.integrityOk === true,
        firstSeen: now,
        lastSeen: now,
        seenCount: 1,
      });
      // limita o histórico: um spoofer gera IDs novos a cada login
      if (existing.devices.length > 50) existing.devices.splice(0, existing.devices.length - 50);
    }

    this.fingerprints.set(key, existing);
    this._addIdx(this._contasPorIp, ip, key);
    this._saveSoon(this.fingerprintsFile, this.fingerprints);

    if (fp.integrityToken) this._guardarTokenRecall(playerId, fp.integrityToken, fp.deviceId);
  }

  // Guarda o último token verificado por aparelho: no ban, ele grava o device recall.
  _guardarTokenRecall(playerId, token, deviceId) {
    const key = String(playerId);
    const agora = nowSeconds();
    const lista = (this.recallTokens.get(key) || []).filter(
      (t) => agora - t.at < 13 * 86400 && t.deviceId !== deviceId,
    );
    lista.unshift({ token, at: agora, deviceId: deviceId || null });
    this.recallTokens.set(key, lista.slice(0, 5));
    this._saveSoon(this.recallFile, this.recallTokens);
  }

  /** Tokens ainda dentro da janela de 14 dias do Google (margem de 1 dia). */
  tokensRecall(playerId) {
    const agora = nowSeconds();
    return (this.recallTokens.get(String(playerId)) || []).filter((t) => agora - t.at < 13 * 86400);
  }

  // ===== avaliação de risco =====

  /**
   * Forte (bloqueia sempre): device recall, hardwareId/deviceId de ban, modelo banido.
   * Fraco: IP/rede de ban — só loga, e bloqueia CRIAÇÃO de conta se o ban é recente.
   */
  avaliarRisco(fp, { criandoConta = false } = {}) {
    const motivos = [];
    let bloquear = false;
    let matchForte = false;
    let banRelacionado = null;

    if (fp.recallBanido) {
      bloquear = matchForte = true;
      motivos.push("device_recall");
    }

    const fortes = [
      ...this._bansAtivos(this._idx.hardwareId, fp.hardwareId),
      ...this._bansAtivos(this._idx.deviceId, fp.deviceId),
    ];
    if (fortes.length) {
      bloquear = matchForte = true;
      banRelacionado = fortes[0];
      motivos.push("hardware_ou_device_banido");
    }

    const agora = nowSeconds();
    const recente = (b) => agora - Math.max(b.createdAt || 0, b.ultimaEvasaoAt || 0) <= this.ipJanela;
    const ipNorm = BanStore.normIp(fp.ip);
    const ipCompartilhado = this.ipCompartilhado(ipNorm);
    const porIp = ipCompartilhado ? [] : this._bansAtivos(this._idx.ip, ipNorm);

    if (ipCompartilhado) {
      // centenas de inocentes usam esse IP: não serve como sinal
    } else if (porIp.length) {
      motivos.push("ip_de_banido");
      const r = porIp.find(recente);
      if (criandoConta && this.ipBloqueiaCriacao && r) {
        bloquear = true;
        banRelacionado ??= r;
      }
    } else if (this._bansAtivos(this._idx.rede, BanStore.prefixoRede(ipNorm)).length) {
      motivos.push("rede_de_banido");
    }

    const porModelo = this.checkModelBanned(fp);
    if (porModelo) {
      bloquear = matchForte = true;
      banRelacionado ??= porModelo;
      motivos.push("modelo_banido");
    }

    return { bloquear, matchForte, banRelacionado, motivos, suspeito: motivos.length > 0 };
  }

  /** Compatibilidade com código antigo (admin-routes etc.). */
  checkBanned(fp) {
    const r = this.avaliarRisco(fp);
    return r.bloquear ? r.banRelacionado || { reason: "Dispositivo banido" } : null;
  }

  
  checkModelBanned(fp) {
    const key = BanStore.normModel(fp?.model);
    if (!key) return null;

    const ban = this.modelBans.get(key);
    if (!ban || !ban.active) return null;
    if (ban.platform && BanStore.normModel(fp.platform) !== ban.platform) return null;

    ban.hits = (ban.hits || 0) + 1;
    ban.lastHitAt = nowSeconds();
    ban.lastHitIp = fp.ip || null;
    ban.lastHitDeviceId = fp.deviceId || null;
    this._saveModelBansSoon();
    this.logger?.warn?.(`[BanStore] modelo banido bloqueado: "${ban.model}" device=${fp.deviceId} ip=${fp.ip}`);

    return { ...ban, banId: `model:${key}`, type: "model" };
  }

  banModel(model, { platform = null, reason, admin = "console" } = {}) {
    const key = BanStore.normModel(model);
    if (key.length < 3) throw { status: 400, message: "Modelo inválido (mín. 3 caracteres)" };
    if (key.length > 120) throw { status: 400, message: "Modelo longo demais" };

    const antigo = this.modelBans.get(key);
    const rec = {
      key,
      model: String(model).trim().replace(/\s+/g, " "),
      platform: platform ? BanStore.normModel(platform) : null,
      reason: reason || "Modelo de dispositivo banido",
      admin,
      active: true,
      createdAt: nowSeconds(),
      hits: antigo?.hits || 0,
      lastHitAt: antigo?.lastHitAt || null,
      lastHitIp: antigo?.lastHitIp || null,
      lastHitDeviceId: antigo?.lastHitDeviceId || null,
    };
    this.modelBans.set(key, rec);
    this._save(this.modelBansFile, this.modelBans);
    return rec;
  }

  unbanModel(modelOrKey) {
    const ban = this.modelBans.get(BanStore.normModel(modelOrKey));
    if (!ban || !ban.active) return false;
    ban.active = false;
    ban.unbannedAt = nowSeconds();
    this._save(this.modelBansFile, this.modelBans);
    return true;
  }

  listModelBans(activeOnly = true) {
    return [...this.modelBans.values()]
      .filter((b) => !activeOnly || b.active)
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  listModels(query = "") {
    const q = BanStore.normModel(query);
    const agg = new Map();
    for (const rec of this.fingerprints.values()) {
      const pid = String(rec.playerId);
      for (const d of rec.devices || []) {
        const key = BanStore.normModel(d.model);
        if (!key) continue;
        const plat = BanStore.normModel(d.platform);
        if (q && !key.includes(q) && !`${plat} ${key}`.includes(q)) continue;

        let a = agg.get(key);
        if (!a) {
          a = { key, model: String(d.model).trim(), platforms: new Set(), players: new Set(), devices: 0, lastSeen: 0 };
          agg.set(key, a);
        }
        if (plat) a.platforms.add(plat);
        a.players.add(pid);
        a.devices++;
        if ((d.lastSeen || 0) > a.lastSeen) {
          a.lastSeen = d.lastSeen || 0;
          a.model = String(d.model).trim();
        }
      }
    }
    return [...agg.values()]
      .map((a) => ({
        key: a.key,
        model: a.model,
        platforms: [...a.platforms],
        players: a.players.size,
        devices: a.devices,
        lastSeen: a.lastSeen || null,
        banned: !!this.modelBans.get(a.key)?.active,
      }))
      .sort((x, y) => (y.lastSeen || 0) - (x.lastSeen || 0));
  }

  findPlayersByModel(model, { exact = true, platform = null } = {}) {
    const q = BanStore.normModel(model);
    const plat = platform ? BanStore.normModel(platform) : null;
    if (!q) return [];
    const out = [];
    for (const rec of this.fingerprints.values()) {
      const devices = (rec.devices || []).filter((d) => {
        const k = BanStore.normModel(d.model);
        if (!k || !(exact ? k === q : k.includes(q))) return false;
        return !plat || BanStore.normModel(d.platform) === plat;
      });
      if (devices.length) out.push({ playerId: Number(rec.playerId), devices });
    }
    return out;
  }
  
  banPlayer(playerId, reason, admin = "console", { origemBanId = null, extra = null } = {}) {
    const existente = this.isPlayerBanned(playerId);
    if (existente) {
      if (extra) this.adicionarSinais(existente.banId, extra);
      return existente;
    }

    const fp = this.fingerprints.get(String(playerId));
    const deviceIds = new Set();
    const hardwareIds = new Set();
    const ips = new Set();

    for (const d of fp?.devices || []) {
      if (d.deviceId) deviceIds.add(d.deviceId);
      if (d.hardwareId) hardwareIds.add(d.hardwareId);
      if (d.ip) ips.add(BanStore.normIp(d.ip));
    }
    if (extra) {
      if (extra.deviceId) deviceIds.add(extra.deviceId);
      if (extra.hardwareId) hardwareIds.add(extra.hardwareId);
      if (extra.ip) ips.add(BanStore.normIp(extra.ip));
    }

    const now = nowSeconds();
    const record = {
      banId: `ban_${playerId}_${now}_${crypto.randomBytes(3).toString("hex")}`,
      playerId,
      reason: reason || "Sem motivo especificado",
      admin,
      active: true,
      deviceIds: [...deviceIds],
      hardwareIds: [...hardwareIds],
      ips: [...ips],
      origemBanId,
      createdAt: now,
      ultimaEvasaoAt: null,
    };

    this.bans.set(record.banId, record);
    this._indexar(record);
    this._save(this.bansFile, this.bans);

    this.logger?.warn?.(
      `[BanStore] player ${playerId} banido por ${admin}` +
        (origemBanId ? ` (evasão de ${origemBanId})` : "") + `: ${record.reason}`,
    );

    try { this.aoBanir?.(record); } catch (e) { this.logger?.error?.("[BanStore] aoBanir:", e); }
    return record;
  }

  /** Ban "aprende" os IDs novos que o cheater gerou ao tentar voltar. */
  adicionarSinais(banId, fp) {
    const ban = this.bans.get(banId);
    if (!ban || !ban.active || !fp) return;

    let mudou = false;
    const add = (arr, v) => {
      if (v && !arr.includes(v)) { arr.push(v); mudou = true; }
    };
    add(ban.deviceIds, fp.deviceId);
    add(ban.hardwareIds, fp.hardwareId);
    if (!this.ipCompartilhado(fp.ip)) add(ban.ips, BanStore.normIp(fp.ip));

    ban.ultimaEvasaoAt = nowSeconds();
    if (mudou) this._indexar(ban);
    this._saveSoon(this.bansFile, this.bans);
  }

  /** Desbane o player. Com cascata, desbane também as contas banidas por evasão dele. */
  unbanPlayer(playerId, { cascata = true } = {}) {
    const agora = nowSeconds();
    const desativados = [];

    for (const ban of this.bans.values()) {
      if (ban.active && String(ban.playerId) === String(playerId)) {
        ban.active = false;
        ban.unbannedAt = agora;
        desativados.push(ban);
      }
    }

    if (cascata) {
      let mudou = desativados.length > 0;
      while (mudou) {
        mudou = false;
        const ids = new Set(desativados.map((b) => b.banId));
        for (const ban of this.bans.values()) {
          if (ban.active && ban.origemBanId && ids.has(ban.origemBanId)) {
            ban.active = false;
            ban.unbannedAt = agora;
            desativados.push(ban);
            mudou = true;
          }
        }
      }
    }

    if (desativados.length > 0) {
      this._reindexar();
      this._save(this.bansFile, this.bans);
      const players = new Set(desativados.map((b) => String(b.playerId)));
      for (const pid of players) {
        try { this.aoDesbanir?.(Number(pid)); } catch (e) { this.logger?.error?.("[BanStore] aoDesbanir:", e); }
      }
    }
    return desativados.length;
  }

  isPlayerBanned(playerId) {
    return this._bansAtivos(this._idx.player, String(playerId))[0] || null;
  }

  listBans(activeOnly = true) {
    return [...this.bans.values()].filter((b) => !activeOnly || b.active);
  }

  /** Para o game server: quem foi banido/desbanido desde `since` (0 = lista completa). */
  mudancasDesde(since) {
    const banidos = new Set();
    const desbanidos = new Set();

    for (const ban of this.bans.values()) {
      const pid = Number(ban.playerId);
      if (!Number.isInteger(pid) || pid <= 0) continue;
      if (ban.active && (since === 0 || ban.createdAt >= since)) banidos.add(pid);
      else if (!ban.active && since > 0 && (ban.unbannedAt || 0) >= since) desbanidos.add(pid);
    }

    for (const pid of [...desbanidos]) {
      if (banidos.has(pid) || this.isPlayerBanned(pid)) desbanidos.delete(pid);
    }
    return { banidos: [...banidos], desbanidos: [...desbanidos] };
  }
}

class DataStore {
  constructor(config) {
    this.config = config;
    this.fs = require("fs");
    this.path = require("path");

    this.serversFile = this.path.join(process.cwd(), "data", "servers.json");
    this.tokensFile = this.path.join(process.cwd(), "data", "tokens.json");

    const dataDir = this.path.join(process.cwd(), "data");
    if (!this.fs.existsSync(dataDir)) {
      this.fs.mkdirSync(dataDir, { recursive: true });
    }

    this.servers = this._load(this.serversFile);
    this.tokens = this._load(this.tokensFile);
    this._saveTimers = new Map();
  }

  // ===== GENERIC FILE OPERATIONS =====

  _load(filePath) {
    try {
      if (this.fs.existsSync(filePath)) {
        const data = this.fs.readFileSync(filePath, "utf8");
        const parsed = JSON.parse(data);
        return new Map(Object.entries(parsed));
      }
    } catch (error) {
      console.error(`[ERROR] Failed to load ${filePath}:`, error.message);
    }
    return new Map();
  }

  _save(filePath, map) {
    try {
      const obj = Object.fromEntries(map);
      this.fs.writeFileSync(filePath, JSON.stringify(obj, null, 2), "utf8");
    } catch (error) {
      console.error(`[ERROR] Failed to save ${filePath}:`, error.message);
    }
  }

  // ===== SERVER MANAGEMENT =====

  _saveDebounced(filePath, map, delayMs = 10000) {
    if (this._saveTimers.has(filePath)) return; // já há um save agendado

    const timer = setTimeout(() => {
      this._saveTimers.delete(filePath);
      this._save(filePath, map);
    }, delayMs);

    // unref() impede que o timer segure o processo aberto no shutdown
    if (timer.unref) timer.unref();
    this._saveTimers.set(filePath, timer);
  }

  flush() {
    for (const [, timer] of this._saveTimers) clearTimeout(timer);
    this._saveTimers.clear();
    this._save(this.serversFile, this.servers);
    this._save(this.tokensFile, this.tokens);
  }

  registerServer(serverData) {
    const now = nowSeconds();
    const existing = this.servers.get(serverData.serverId);

    const record = {
      serverId: serverData.serverId,
      name: serverData.name,
      ip: serverData.ip,
      port: serverData.port,
      serverType: serverData.serverType,
      gameMode: serverData.gameMode || "survival",
      teamLimit: serverData.teamLimit || null,
      region: serverData.region,
      maxPlayers: serverData.maxPlayers,
      playersOnline: serverData.playersOnline || 0,
      status: serverData.status || "Online",
      mapId: serverData.mapId || null,
      buildVersion: serverData.buildVersion,
      description: serverData.description || null,
      discordUrl: serverData.discordUrl || null,
      latencyMs: existing ? existing.latencyMs : null,
      registeredAt: existing ? existing.registeredAt : now,
      lastHeartbeatAt: now,
      wipeDate:
        serverData.wipeDate !== undefined
          ? serverData.wipeDate
          : existing
            ? existing.wipeDate
            : null,
    };

    this.servers.set(serverData.serverId, record);
    this._save(this.serversFile, this.servers);
    return record;
  }

  updateLatency(serverId, latencyMs) {
    const server = this.servers.get(serverId);
    if (!server) return null;

    server.latencyMs = latencyMs;
    this._save(this.serversFile, this.servers);
    return server;
  }

  updateHeartbeat(serverId, playersOnline, status, wipeDate) {
    const server = this.servers.get(serverId);
    if (!server) return null;

    server.lastHeartbeatAt = nowSeconds();
    server.playersOnline = playersOnline;
    if (wipeDate !== undefined) server.wipeDate = wipeDate;

    // ✅ Padronizado com o valor que o /join verifica ("Cheio").
    // Antes setava "FULL", que nenhuma outra parte do sistema reconhecia.
    if (playersOnline >= server.maxPlayers) {
      server.status = "Cheio";
    } else if (status) {
      server.status = status;
    }
    this._saveDebounced(this.serversFile, this.servers);
    return server;
  }

  getServer(serverId) {
    return this.servers.get(serverId);
  }

  getActiveServers(region = null) {
    const now = nowSeconds();
    const ttl = this.config.heartbeatTTLSeconds;
    const active = [];

    for (const server of this.servers.values()) {
      const timeSinceHeartbeat = now - server.lastHeartbeatAt;

      if (timeSinceHeartbeat <= ttl) {
        if (region === null || server.region === region) {
          active.push(server);
        }
      }
    }

    return active;
  }

  cleanupExpiredServers() {
    const now = nowSeconds();
    const ttl = this.config.heartbeatTTLSeconds;
    let removed = 0;

    for (const [serverId, server] of this.servers.entries()) {
      const timeSinceHeartbeat = now - server.lastHeartbeatAt;
      if (timeSinceHeartbeat > ttl) {
        this.servers.delete(serverId);
        removed++;
      }
    }

    if (removed > 0) {
      this._save(this.serversFile, this.servers);
    }

    return removed;
  }

  // ===== TOKEN MANAGEMENT =====

  createJoinToken(tokenData) {
    const record = {
      joinToken: tokenData.joinToken,
      serverId: tokenData.serverId,
      playerId: tokenData.playerId,
      accountId: tokenData.accountId ?? null, // playerId numérico da conta, se o cliente mandou a sessão
      playerName: tokenData.playerName,
      clientBuildVersion: tokenData.clientBuildVersion,
      expiresAt: tokenData.expiresAt,
      used: false,
    };

    this.tokens.set(tokenData.joinToken, record);
    this._save(this.tokensFile, this.tokens);
    return record;
  }

  validateToken(serverId, playerId, joinToken) {
    const token = this.tokens.get(joinToken);

    if (!token) {
      return { valid: false, reason: "token_not_found" };
    }

    const now = nowSeconds();

    if (now > token.expiresAt) {
      return { valid: false, reason: "token_expired" };
    }

    if (token.used) {
      return { valid: false, reason: "token_already_used" };
    }

    if (token.serverId !== serverId) {
      return { valid: false, reason: "server_mismatch" };
    }

    if (token.playerId !== playerId) {
      return { valid: false, reason: "player_mismatch" };
    }

    token.used = true;
    this._save(this.tokensFile, this.tokens);

    return {
      valid: true,
      playerName: token.playerName,
      clientBuildVersion: token.clientBuildVersion,
      accountId: token.accountId ?? null,
    };
  }

  cleanupExpiredTokens() {
    const now = nowSeconds();
    let removed = 0;

    for (const [tokenKey, token] of this.tokens.entries()) {
      if (now > token.expiresAt) {
        this.tokens.delete(tokenKey);
        removed++;
      }
    }

    if (removed > 0) {
      this._save(this.tokensFile, this.tokens);
    }

    return removed;
  }

  // ===== STATS =====

  getStats() {
    return {
      totalServers: this.servers.size,
      activeServers: this.getActiveServers().length,
      totalTokens: this.tokens.size,
    };
  }
}

class SkinCatalogStore {
  constructor(config, logger) {
    this.logger = logger;
    this.path = path.join(process.cwd(), "data", "skins.json");
    this.entries = new Map();
    this.reload();
  }

  reload() {
    try {
      if (!fs.existsSync(this.path)) {
        this.logger.warn(`[SkinCatalog] ${this.path} não encontrado. Catálogo vazio.`);
        this.entries = new Map();
        return 0;
      }

      const raw = JSON.parse(fs.readFileSync(this.path, "utf8"));
      const map = new Map();

      for (const s of raw.skins || []) {
        if (typeof s.skinId !== "number" || typeof s.price !== "number" || s.price < 0) {
          this.logger.error(`[SkinCatalog] Entrada inválida ignorada: ${JSON.stringify(s)}`);
          continue;
        }
        if (map.has(s.skinId)) {
          this.logger.error(`[SkinCatalog] skinId duplicado ignorado: ${s.skinId}`);
          continue;
        }
        map.set(s.skinId, {
          skinId: s.skinId,
          price: s.price,
          currency: s.currency === "DS" ? "DS" : "DC",
          available: s.available !== false,
          slotKey: typeof s.slotKey === "string" ? s.slotKey : null,
        });
      }

      this.entries = map;
      this.logger.info(`[SkinCatalog] ${map.size} skins carregadas.`);
      return map.size;
    } catch (e) {
      this.logger.error("[SkinCatalog] Falha ao carregar:", e);
      return 0;
    }
  }

  get(skinId) {
    return this.entries.get(skinId) || null;
  }

  listAvailable() {
    return [...this.entries.values()].filter((e) => e.available);
  }
}

function toPublicServer(server) {
  return {
    serverId: server.serverId,
    name: server.name,
    description: server.description ?? null,
    region: server.region,
    playersOnline: server.playersOnline,
    maxPlayers: server.maxPlayers,
    status: server.status,
    serverType: server.serverType,
    gameMode: server.gameMode || "survival",
    teamLimit: server.teamLimit ?? null,
    mapId: server.mapId ?? null,
    buildVersion: server.buildVersion,
    discordUrl: server.discordUrl ?? null,
    wipeDate: server.wipeDate ?? null,
    latencyMs: server.latencyMs ?? null,
  };
}

// Servidor master (app.js)
class AuthStore {
  constructor(config, logger) {
    this.config = config;
    this.logger = logger;
    this.jwtSecret = config.jwtSecret || "CHANGE_THIS_SECRET_KEY";
    this.jwtExpiry = config.jwtExpirySeconds || 86400 * 7;

    const dbDir = path.join(process.cwd(), "data");
    if (!fs.existsSync(dbDir)) {
      fs.mkdirSync(dbDir, { recursive: true });
    }

    this.db = new Database(path.join(dbDir, "accounts.db"));
    this.db.pragma("journal_mode = WAL");
    this._initSchema();
    this._initPlaytimeSchema();
  }

  _initSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS accounts (
        playerId INTEGER PRIMARY KEY,
        email TEXT UNIQUE,
        passwordHash TEXT,
        accountType TEXT NOT NULL CHECK(accountType IN ('email', 'guest')),
        playerName TEXT UNIQUE,
        balanceDC INTEGER DEFAULT 0,
        balanceDS INTEGER DEFAULT 0,
        guestDeviceId TEXT,
        kills INTEGER DEFAULT 0,
        deaths INTEGER DEFAULT 0,
        headshots INTEGER DEFAULT 0,
        level INTEGER DEFAULT 1,
        xp INTEGER DEFAULT 0,
        createdAt INTEGER NOT NULL,
        CONSTRAINT check_auth CHECK (
          (accountType = 'email' AND email IS NOT NULL AND passwordHash IS NOT NULL) OR
          (accountType = 'guest' AND guestDeviceId IS NOT NULL)
        )
      );

      CREATE TABLE IF NOT EXISTS sessions (
        sessionId TEXT PRIMARY KEY,
        playerId INTEGER NOT NULL,
        deviceId TEXT NOT NULL,
        token TEXT NOT NULL UNIQUE,
        expiresAt INTEGER NOT NULL,
        createdAt INTEGER NOT NULL,
        FOREIGN KEY (playerId) REFERENCES accounts(playerId) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS skins (
        playerId   INTEGER NOT NULL,
        skinId     INTEGER NOT NULL,
        acquiredAt INTEGER NOT NULL,
        expiresAt  INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (playerId, skinId),
        FOREIGN KEY (playerId) REFERENCES accounts(playerId) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS equipped_skins (
        playerId INTEGER NOT NULL,
        slotKey  TEXT    NOT NULL,
        skinId   INTEGER NOT NULL,
        equippedAt INTEGER NOT NULL,
        PRIMARY KEY (playerId, slotKey),
        FOREIGN KEY (playerId) REFERENCES accounts(playerId) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_sessions_playerId ON sessions(playerId);
      CREATE INDEX IF NOT EXISTS idx_sessions_token ON sessions(token);
    `);
    this._migrateSkinsTable();
    this._migrateEmailCase();
    this._migrateGlobalAdmin();
  }

  // Admin global: ganha admin automaticamente em todo servidor que entrar.
  _migrateGlobalAdmin() {
    const cols = this.db.prepare(`PRAGMA table_info(accounts)`).all().map((c) => c.name);
    if (!cols.includes("isGlobalAdmin")) {
      this.db.exec(`ALTER TABLE accounts ADD COLUMN isGlobalAdmin INTEGER NOT NULL DEFAULT 0`);
    }
  }

  isGlobalAdmin(playerId) {
    const row = this.db.prepare(`SELECT isGlobalAdmin FROM accounts WHERE playerId = ?`).get(playerId);
    return !!row?.isGlobalAdmin;
  }

  listGlobalAdminIds() {
    return this.db.prepare(`SELECT playerId FROM accounts WHERE isGlobalAdmin = 1`).all().map((r) => r.playerId);
  }

  /** Retorna false se a conta não existe. */
  setGlobalAdmin(playerId, valor) {
    return this.db.prepare(`UPDATE accounts SET isGlobalAdmin = ? WHERE playerId = ?`).run(valor ? 1 : 0, playerId).changes > 0;
  }

  static normEmail(email) {
    return typeof email === "string" ? email.trim().toLowerCase() : email;
  }

  // Email é case-insensitive: grava em minúsculas e busca com NOCASE.
  // Contas antigas com maiúsculas são normalizadas; se já existem duplicatas
  // (ex.: "Fulano@x.com" e "fulano@x.com"), ficam como estão e o login tenta
  // a senha em cada uma (ver _contasPorEmail).
  _migrateEmailCase() {
    const linhas = this.db
      .prepare("SELECT playerId, email FROM accounts WHERE email IS NOT NULL AND email != lower(trim(email))")
      .all();
    const ocupado = this.db.prepare("SELECT 1 FROM accounts WHERE email = ? AND playerId != ?");
    const upd = this.db.prepare("UPDATE accounts SET email = ? WHERE playerId = ?");
    let normalizados = 0;
    this.db.transaction(() => {
      for (const l of linhas) {
        const novo = AuthStore.normEmail(l.email);
        if (ocupado.get(novo, l.playerId)) continue;
        upd.run(novo, l.playerId);
        normalizados++;
      }
    })();
    if (normalizados) this.logger?.info?.(`[Auth] ${normalizados} email(s) normalizado(s) para minúsculas.`);

    const dups = this.db
      .prepare(
        `SELECT lower(email) e, GROUP_CONCAT(playerId) ids FROM accounts
         WHERE email IS NOT NULL GROUP BY lower(email) HAVING COUNT(*) > 1`,
      )
      .all();
    if (dups.length) {
      for (const d of dups) this.logger?.warn?.(`[Auth] email duplicado (maiúsc/minúsc): ${d.e} -> contas ${d.ids}`);
      this.db.exec("CREATE INDEX IF NOT EXISTS idx_accounts_email_nocase ON accounts(email COLLATE NOCASE)");
    } else {
      this.db.exec("DROP INDEX IF EXISTS idx_accounts_email_nocase");
      this.db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_accounts_email_nocase_u ON accounts(email COLLATE NOCASE)");
    }
  }

  /** Contas com esse email (ignorando maiúsc/minúsc). Mais de uma só em duplicata legada. */
  _contasPorEmail(email) {
    return this.db
      .prepare(
        `SELECT playerId, email, passwordHash, playerName FROM accounts
         WHERE email = ? COLLATE NOCASE ORDER BY createdAt ASC`,
      )
      .all(AuthStore.normEmail(email));
  }

  /** Primeira conta cuja senha confere (resolve duplicatas legadas). */
  async _contaPorCredenciais(email, password) {
    for (const a of this._contasPorEmail(email)) {
      if (a.passwordHash && (await bcrypt.compare(password, a.passwordHash))) return a;
    }
    return null;
  }

  // Uma linha por (jogador, servidor). Agregado: nada de log por sessão.
  _initPlaytimeSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS playtime (
        playerId      INTEGER NOT NULL,
        serverId      TEXT    NOT NULL,
        serverName    TEXT,
        totalSeconds  INTEGER NOT NULL DEFAULT 0,
        sessions      INTEGER NOT NULL DEFAULT 0,
        firstPlayedAt INTEGER NOT NULL,
        lastPlayedAt  INTEGER NOT NULL,
        PRIMARY KEY (playerId, serverId),
        FOREIGN KEY (playerId) REFERENCES accounts(playerId) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_playtime_server ON playtime(serverId);
    `);

    this._stmtPlaytimeUpsert = this.db.prepare(`
      INSERT INTO playtime (playerId, serverId, serverName, totalSeconds, sessions, firstPlayedAt, lastPlayedAt)
      SELECT ?, ?, ?, ?, ?, ?, ?
      WHERE EXISTS (SELECT 1 FROM accounts WHERE playerId = ?)
      ON CONFLICT(playerId, serverId) DO UPDATE SET
        totalSeconds = totalSeconds + excluded.totalSeconds,
        sessions     = sessions + excluded.sessions,
        serverName   = COALESCE(excluded.serverName, serverName),
        lastPlayedAt = excluded.lastPlayedAt
    `);
  }

  /**
   * entries: [{ accountId, seconds, newSession }] — já validados na rota.
   * Uma transação só pro lote inteiro (rápido no SQLite).
   */
  addPlaytimeBatch(serverId, serverName, entries) {
    const now = nowSeconds();
    let applied = 0;

    const tx = this.db.transaction(() => {
      for (const e of entries) {
        const r = this._stmtPlaytimeUpsert.run(
          e.accountId, serverId, serverName || null,
          e.seconds, e.newSession ? 1 : 0, now, now,
          e.accountId,
        );
        applied += r.changes;
      }
    });

    tx();
    return applied;
  }

  getPlaytime(playerId) {
    const servers = this.db
      .prepare(
        `SELECT serverId, serverName, totalSeconds, sessions, firstPlayedAt, lastPlayedAt
         FROM playtime WHERE playerId = ?
         ORDER BY totalSeconds DESC`,
      )
      .all(playerId);

    const totalSeconds = servers.reduce((acc, s) => acc + s.totalSeconds, 0);
    return { totalSeconds, servers };
  }

_migrateSkinsTable() {
    const cols = this.db.prepare(`PRAGMA table_info(skins)`).all();
    if (cols.length === 0) return;

    const hasCategory = cols.some((c) => c.name === "category");
    const hasAcquiredAt = cols.some((c) => c.name === "acquiredAt");
    if (!hasCategory && hasAcquiredAt) return; // já migrado

    this.logger.warn("[Migration] Recriando tabela `skins` (novo schema de posse)...");

    const now = nowSeconds();
    const run = this.db.transaction(() => {
      this.db.exec(`
        CREATE TABLE skins_new (
          playerId   INTEGER NOT NULL,
          skinId     INTEGER NOT NULL,
          acquiredAt INTEGER NOT NULL,
          expiresAt  INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (playerId, skinId),
          FOREIGN KEY (playerId) REFERENCES accounts(playerId) ON DELETE CASCADE
        );
      `);

      // INSERT OR IGNORE colapsa duplicatas que o schema antigo permitia.
      this.db.exec(`
        INSERT OR IGNORE INTO skins_new (playerId, skinId, acquiredAt, expiresAt)
        SELECT playerId, skinId, ${now}, COALESCE(expiresAt, 0) FROM skins;
      `);

      this.db.exec(`DROP TABLE skins;`);
      this.db.exec(`ALTER TABLE skins_new RENAME TO skins;`);
      this.db.exec(`DROP INDEX IF EXISTS idx_skins_playerId;`);
    });

    run();
    this.logger.info("[Migration] Tabela `skins` migrada com sucesso.");
}

  _xpRequiredForLevel(level) {
    return Math.floor(100 * Math.pow(level, 1.5));
  }

  addXP(playerId, xpAmount) {
    if (xpAmount <= 0) {
      throw { status: 400, message: "XP amount must be positive" };
    }

    const account = this.db
      .prepare(`SELECT level, xp FROM accounts WHERE playerId = ?`)
      .get(playerId);

    if (!account) {
      throw { status: 404, message: "Conta não encontrada" };
    }

    let { level, xp } = account;
    xp += xpAmount;
    let levelsGained = 0;

    while (true) {
      const xpNeeded = this._xpRequiredForLevel(level);
      if (xp >= xpNeeded) {
        xp -= xpNeeded;
        level += 1;
        levelsGained++;
      } else {
        break;
      }
    }

    this.db
      .prepare(`UPDATE accounts SET level = ?, xp = ? WHERE playerId = ?`)
      .run(level, xp, playerId);

    return {
      level,
      xp,
      levelsGained,
      xpToNextLevel: this._xpRequiredForLevel(level),
    };
  }

  /**
   * Compra atômica. `entry` vem do SkinCatalogStore — NUNCA do cliente.
   * Ordem proposital: INSERT primeiro, débito depois.
   *   - INSERT falha (0 changes) => já possui => idempotente, não cobra.
   *   - Débito falha (0 changes) => saldo insuficiente => throw => rollback
   *     desfaz o INSERT. Impossível receber skin sem pagar.
   */
  buySkin(playerId, entry) {
    const column = entry.currency === "DS" ? "balanceDS" : "balanceDC";

    const tx = this.db.transaction(() => {
      const account = this.db
        .prepare(`SELECT balanceDC, balanceDS FROM accounts WHERE playerId = ?`)
        .get(playerId);

      if (!account) throw { status: 404, message: "Conta não encontrada" };

      const inserted = this.db
        .prepare(
          `INSERT OR IGNORE INTO skins (playerId, skinId, acquiredAt, expiresAt)
           VALUES (?, ?, ?, 0)`,
        )
        .run(playerId, entry.skinId, nowSeconds());

      if (inserted.changes === 0) {
        return {
          alreadyOwned: true,
          charged: 0,
          balanceDC: account.balanceDC,
          balanceDS: account.balanceDS,
        };
      }

      if (entry.price > 0) {
        // Débito condicional: o WHERE é a trava anti-race. Nada de SELECT+UPDATE.
        const debit = this.db
          .prepare(
            `UPDATE accounts SET ${column} = ${column} - ?
             WHERE playerId = ? AND ${column} >= ?`,
          )
          .run(entry.price, playerId, entry.price);

        if (debit.changes === 0) {
          throw { status: 402, message: "Saldo insuficiente" };
        }
      }

      const updated = this.db
        .prepare(`SELECT balanceDC, balanceDS FROM accounts WHERE playerId = ?`)
        .get(playerId);

      return {
        alreadyOwned: false,
        charged: entry.price,
        balanceDC: updated.balanceDC,
        balanceDS: updated.balanceDS,
      };
    });

    return tx();
  }

  getOwnedSkinIds(playerId) {
    return this.db
      .prepare(
        `SELECT skinId FROM skins
         WHERE playerId = ? AND (expiresAt = 0 OR expiresAt > ?)`,
      )
      .all(playerId, nowSeconds())
      .map((r) => r.skinId);
  }
  
  equipSkin(playerId, entry) {
    if (!entry.slotKey) throw { status: 400, message: "Skin sem slot definido" };
  
    const owns = this.db
      .prepare(
        `SELECT 1 FROM skins
         WHERE playerId = ? AND skinId = ? AND (expiresAt = 0 OR expiresAt > ?)`,
      )
      .get(playerId, entry.skinId, nowSeconds());
  
    if (!owns) throw { status: 403, message: "Você não possui esta skin" };
  
    this.db
      .prepare(
        `INSERT INTO equipped_skins (playerId, slotKey, skinId, equippedAt)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(playerId, slotKey) DO UPDATE SET skinId = excluded.skinId, equippedAt = excluded.equippedAt`,
      )
      .run(playerId, entry.slotKey, entry.skinId, nowSeconds());
  
    return { slotKey: entry.slotKey, skinId: entry.skinId };
  }
  
  unequipSlot(playerId, slotKey) {
    // NOCASE: o game server trata slotKey sem diferenciar maiúsculas.
    const r = this.db
      .prepare(`DELETE FROM equipped_skins WHERE playerId = ? AND slotKey = ? COLLATE NOCASE`)
      .run(playerId, slotKey);
    return r.changes > 0;
  }
  
  getEquipped(playerId) {
    // Só devolve o que ainda é possuído: skin expirada não volta a ser aplicada.
    return this.db
      .prepare(
        `SELECT e.slotKey, e.skinId
         FROM equipped_skins e
         JOIN skins s ON s.playerId = e.playerId AND s.skinId = e.skinId
         WHERE e.playerId = ? AND (s.expiresAt = 0 OR s.expiresAt > ?)`,
      )
      .all(playerId, nowSeconds());
  }
  
  // Busca players por nick (parcial, case-insensitive). Limite pra não travar console.
  findPlayersByName(query, limit = 25) {
    return this.db
      .prepare(
        `SELECT playerId, playerName, accountType, level, kills, deaths, createdAt
         FROM accounts
         WHERE playerName LIKE ? COLLATE NOCASE
         ORDER BY playerName ASC
         LIMIT ?`,
      )
      .all(`%${query}%`, limit);
  }

  searchPlayers(requesterId, query, limit = 20) {
    return this.db
      .prepare(
        `SELECT playerId, playerName, level, kills, deaths
         FROM accounts
         WHERE playerName IS NOT NULL
           AND playerName LIKE ? COLLATE NOCASE
           AND playerId != ?
         ORDER BY
           CASE WHEN playerName = ? COLLATE NOCASE THEN 0 ELSE 1 END,
           playerName ASC
         LIMIT ?`,
      )
      .all(`%${query}%`, requesterId, query, limit);
  }

  // Lista todos os players (paginado). offset/limit evitam despejar milhares de linhas.
  listAllPlayers(limit = 50, offset = 0) {
    const rows = this.db
      .prepare(
        `SELECT playerId, playerName, accountType, level, kills, deaths, createdAt
         FROM accounts
         ORDER BY createdAt DESC
         LIMIT ? OFFSET ?`,
      )
      .all(limit, offset);

    const total = this.db
      .prepare(`SELECT COUNT(*) AS c FROM accounts`)
      .get().c;

    return { rows, total, limit, offset };
  }

  getProfile(playerId) {
    const account = this.db
      .prepare(
        `SELECT playerId, playerName, accountType, balanceDC, balanceDS,
                kills, deaths, headshots, level, xp, createdAt
         FROM accounts WHERE playerId = ?`,
      )
      .get(playerId);

    if (!account) {
      throw { status: 404, message: "Conta não encontrada" };
    }

    const skins = this.db
    .prepare(`SELECT skinId, acquiredAt, expiresAt FROM skins WHERE playerId = ?`)
    .all(playerId);

    return {
      ...account,
      xpToNextLevel: this._xpRequiredForLevel(account.level),
      skins,
      equipped: this.getEquipped(playerId),   // ← ESTA
    };
  }

  updateStats(playerId, kills, deaths, headshots) {
    this.db
      .prepare(
        `
      UPDATE accounts 
      SET kills = kills + ?, deaths = deaths + ?, headshots = headshots + ?
      WHERE playerId = ?
    `,
      )
      .run(kills, deaths, headshots, playerId);
  }

  _generatePlayerId() {
    const min = 10000000;
    const max = 99999999;
    let playerId;
    let exists = true;

    while (exists) {
      playerId = Math.floor(Math.random() * (max - min + 1)) + min;
      const stmt = this.db.prepare(
        "SELECT playerId FROM accounts WHERE playerId = ?",
      );
      exists = stmt.get(playerId) !== undefined;
    }

    return playerId;
  }

  _createSession(playerId, deviceId) {
    const now = nowSeconds();
    const expiresAt = now + this.jwtExpiry;
    const sessionId = crypto.randomUUID();

    const token = jwt.sign({ playerId, sessionId, deviceId }, this.jwtSecret, {
      expiresIn: this.jwtExpiry,
    });

    this.db.prepare("DELETE FROM sessions WHERE playerId = ?").run(playerId);

    this.db
      .prepare(
        `
      INSERT INTO sessions (sessionId, playerId, deviceId, token, expiresAt, createdAt)
      VALUES (?, ?, ?, ?, ?, ?)
    `,
      )
      .run(sessionId, playerId, deviceId, token, expiresAt, now);

    return { token, expiresAt };
  }

  async registerEmail(email, password, deviceId) {
    email = AuthStore.normEmail(email);
    if (this.emailExiste(email)) {
      throw { status: 409, message: "Email already registered" };
    }

    const passwordHash = await bcrypt.hash(password, 10);
    const playerId = this._generatePlayerId();
    const now = nowSeconds();

    this.db
      .prepare(
        `
      INSERT INTO accounts (playerId, email, passwordHash, accountType, createdAt)
      VALUES (?, ?, ?, 'email', ?)
    `,
      )
      .run(playerId, email, passwordHash, now);

    const session = this._createSession(playerId, deviceId);

    return {
      playerId,
      token: session.token,
      expiresAt: session.expiresAt,
      needsName: true,
    };
  }

  async loginOrRegisterEmail(email, password, deviceId) {
    email = AuthStore.normEmail(email);

    if (this.emailExiste(email)) {
      const account = await this._contaPorCredenciais(email, password);
      if (!account) {
        throw { status: 401, message: "Senha incorreta" };
      }

      const session = this._createSession(account.playerId, deviceId);

      return {
        playerId: account.playerId,
        token: session.token,
        expiresAt: session.expiresAt,
        needsName: !account.playerName,
        isNewAccount: false,
      };
    } else {
      const passwordHash = await bcrypt.hash(password, 10);
      const playerId = this._generatePlayerId();
      const now = nowSeconds();

      this.db
        .prepare(
          `
        INSERT INTO accounts (playerId, email, passwordHash, accountType, createdAt)
        VALUES (?, ?, ?, 'email', ?)
      `,
        )
        .run(playerId, email, passwordHash, now);

      const session = this._createSession(playerId, deviceId);

      return {
        playerId,
        token: session.token,
        expiresAt: session.expiresAt,
        needsName: true,
        isNewAccount: true,
      };
    }
  }

  registerGuest(deviceId) {
    const existing = this.db
      .prepare("SELECT playerId FROM accounts WHERE guestDeviceId = ?")
      .get(deviceId);
    if (existing) {
      throw {
        status: 409,
        message: "Conta convidado já existe para este dispositivo",
      };
    }

    const playerId = this._generatePlayerId();
    const now = nowSeconds();

    this.db
      .prepare(
        `
      INSERT INTO accounts (playerId, guestDeviceId, accountType, createdAt)
      VALUES (?, ?, 'guest', ?)
    `,
      )
      .run(playerId, deviceId, now);

    const session = this._createSession(playerId, deviceId);

    return {
      playerId,
      token: session.token,
      expiresAt: session.expiresAt,
      needsName: true,
    };
  }

  loginGuest(deviceId) {
    const account = this.db
      .prepare(
        `
      SELECT playerId, playerName FROM accounts WHERE guestDeviceId = ?
    `,
      )
      .get(deviceId);

    if (!account) {
      throw { status: 404, message: "Conta convidado não encontrada para este dispositivo" };
    }

    const session = this._createSession(account.playerId, deviceId);

    return {
      playerId: account.playerId,
      token: session.token,
      expiresAt: session.expiresAt,
      needsName: !account.playerName,
    };
  }

  validateSession(token, deviceId) {
    let decoded;
    try {
      decoded = jwt.verify(token, this.jwtSecret);
    } catch (error) {
      return { valid: false, reason: "invalid_token" };
    }

    const session = this.db
      .prepare(
        `
      SELECT playerId, deviceId, expiresAt FROM sessions WHERE token = ?
    `,
      )
      .get(token);

    if (!session) {
      return { valid: false, reason: "session_not_found" };
    }

    if (nowSeconds() > session.expiresAt) {
      return { valid: false, reason: "session_expired" };
    }

    if (session.deviceId !== deviceId) {
      return { valid: false, reason: "device_mismatch" };
    }

    return { valid: true, playerId: session.playerId };
  }

  logout(token) {
    this.db.prepare("DELETE FROM sessions WHERE token = ?").run(token);
  }

  checkNameAvailable(playerName) {
    const existing = this.db
      .prepare("SELECT playerId FROM accounts WHERE playerName = ?")
      .get(playerName);
    return !existing;
  }

  setPlayerName(playerId, playerName) {
    if (!this.checkNameAvailable(playerName)) {
      throw { status: 409, message: "Nome já existe" };
    }

    this.db
      .prepare("UPDATE accounts SET playerName = ? WHERE playerId = ?")
      .run(playerName, playerId);
  }

  cleanupExpiredSessions() {
    const now = nowSeconds();
    const result = this.db
      .prepare("DELETE FROM sessions WHERE expiresAt < ?")
      .run(now);
    return result.changes;
  }

  revogarSessoes(playerId) {
    return this.db.prepare("DELETE FROM sessions WHERE playerId = ?").run(playerId).changes;
  }

  emailExiste(email) {
    return !!this.db
      .prepare("SELECT 1 FROM accounts WHERE email = ? COLLATE NOCASE")
      .get(AuthStore.normEmail(email));
  }

  /** playerId de outra conta que já usa esse email (ignorando maiúsc/minúsc), ou null. */
  donoDoEmail(email, excetoPlayerId = null) {
    return this.db
      .prepare("SELECT playerId FROM accounts WHERE email = ? COLLATE NOCASE AND playerId IS NOT ?")
      .get(AuthStore.normEmail(email), excetoPlayerId)?.playerId ?? null;
  }

  contaGuestPorDevice(deviceId) {
    return this.db
      .prepare("SELECT playerId FROM accounts WHERE guestDeviceId = ?")
      .get(deviceId)?.playerId ?? null;
  }

  /** Confere senha SEM criar sessão. Usado só para descobrir a conta de quem tenta evadir. */
  async verificarCredenciais(email, password) {
    return (await this._contaPorCredenciais(email, password))?.playerId ?? null;
  }
}
// ===== LOAD CONFIG =====
let config;
try {
  config = loadConfig();
} catch (error) {
  console.error("[FATAL]", error.message);
  process.exit(1);
}

const logger = new Logger(config.logLevel);
const store = new DataStore(config);
const authStore = new AuthStore(config, logger);
const dbBackup = new DbBackup(authStore.db, logger, config.dbBackup);
const banStore = new BanStore(config, logger);
const rateLimiter = new RateLimiter(config, logger);
rateLimiter.ipCompartilhado = (ip) => banStore.ipCompartilhado(ip);
const app = express();
const shopStore = new ShopStore(authStore.db, config, logger);
const googleShop = new GoogleShopStore(authStore.db, config, logger);
const skinCatalog = new SkinCatalogStore(config, logger);
const { IntegrityService } = require("./integrity");
const integrity = new IntegrityService(config, logger);

class LimiteCriacaoConta {
  constructor(config, ipCompartilhado = () => false) {
    this.ipCompartilhado = ipCompartilhado;
    const c = config.accountCreation || {};
    this.janela = (c.windowHours ?? 24) * 3600;
    // IP é compartilhado (CGNAT, Wi-Fi de escola/lan house): teto alto, 0 desliga.
    // Quem segura multi-conta de verdade é o limite por dispositivo.
    this.maxPorIp = c.maxPerIp ?? 30;
    this.maxPorDispositivo = c.maxPerDevice ?? 2;
    this.hist = new Map(); // chave -> [timestamps]
    setInterval(() => this._limpar(), 10 * 60 * 1000).unref();
  }

  _chaves(fp) {
    const k = [];
    const ip = BanStore.normIp(fp.ip);
    if (ip && this.maxPorIp > 0 && !this.ipCompartilhado(ip)) k.push([`ip:${ip}`, this.maxPorIp]);
    if (fp.hardwareId) k.push([`hw:${fp.hardwareId}`, this.maxPorDispositivo]);
    if (fp.deviceId) k.push([`dev:${fp.deviceId}`, this.maxPorDispositivo]);
    return k;
  }

  _recentes(chave, agora) {
    const l = (this.hist.get(chave) || []).filter((t) => t > agora - this.janela);
    this.hist.set(chave, l);
    return l;
  }

  verificar(fp) {
    const agora = nowSeconds();
    for (const [chave, max] of this._chaves(fp)) {
      if (this._recentes(chave, agora).length >= max) return chave.split(":")[0];
    }
    return null;
  }

  registrar(fp) {
    const agora = nowSeconds();
    for (const [chave] of this._chaves(fp)) this._recentes(chave, agora).push(agora);
  }

  _limpar() {
    const agora = nowSeconds();
    for (const chave of [...this.hist.keys()]) {
      if (this._recentes(chave, agora).length === 0) this.hist.delete(chave);
    }
  }
}
const limiteCriacao = new LimiteCriacaoConta(config, (ip) => banStore.ipCompartilhado(ip));

// Ban => derruba a sessão na hora e marca o(s) aparelho(s) no Google.
banStore.aoBanir = (ban) => {
  const n = authStore.revogarSessoes(ban.playerId);
  if (n > 0) logger.info(`[Ban] ${n} sessão(ões) do player ${ban.playerId} revogada(s).`);
  for (const t of banStore.tokensRecall(ban.playerId)) {
    integrity.escreverRecall(t.token, { bitFirst: true })
      .then((ok) => ok && logger.info(`[Ban] device recall gravado (player ${ban.playerId}).`));
  }
};

banStore.aoDesbanir = (playerId) => {
  for (const t of banStore.tokensRecall(playerId)) {
    integrity.escreverRecall(t.token, { bitFirst: false });
  }
};

const { PopupStore, registrarRotasPopups } = require("./popups");

const popupStore = new PopupStore({ config, logger });

function extractFingerprint(req, integridade = null) {
  const b = req.body || {};
  const str = (v, max) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);

  return {
    deviceId: str(b.deviceId, 128),
    hardwareId: str(b.hardwareId, 128),
    platform: str(b.platform, 16)?.toLowerCase() || null,
    model: str(b.model, 120),
    ip: BanStore.normIp(req.ip || req.socket?.remoteAddress),
    integrityOk: integridade?.ok === true,
    recallBanido: integridade?.recallBanido === true,
    // só guarda token que o Google decodificou (serve para gravar recall depois)
    integrityToken: integridade?.avaliado ? integridade.token : null,
  };
}

/** Integridade + risco + limite de criação. Retorna ctx, ou null se já respondeu. */
async function prepararAuth(req, res, { criandoConta, rotulo }) {
  const integridade = await integrity.verificarRequisicao(req.body);
  const fp = extractFingerprint(req, integridade);

  if (!integridade.ok && integrity.modo !== "off") {
    const exigir = integrity.exige(fp.platform);
    // Google fora do ar não impede login de conta existente; criação de conta sim.
    const toleravel = integridade.erroInfra && !criandoConta;
    const recusar = exigir && !toleravel;

    logger.warn(
      `[Integrity] ${rotulo}: ${integridade.motivos.join(",")} ip=${fp.ip} plat=${fp.platform}` +
        (recusar ? " -> RECUSADO" : " -> apenas log"),
    );

    if (recusar) {
      res.status(403).json({
        ok: false,
        error: "Não foi possível verificar este dispositivo. Instale o jogo pela Play Store.",
        code: "INTEGRITY_FAILED",
        reasons: integridade.motivos,
      });
      return null;
    }
  }

  const risco = banStore.avaliarRisco(fp, { criandoConta });

  if (!risco.bloquear && criandoConta) {
    const limite = limiteCriacao.verificar(fp);
    if (limite) {
      logger.warn(`[Conta] criação bloqueada por limite (${limite}) ip=${fp.ip}`);
      res.status(429).json({
        ok: false,
        error: "Muitas contas criadas recentemente nesta rede/dispositivo. Tente mais tarde.",
        code: "ACCOUNT_CREATION_LIMIT",
      });
      return null;
    }
  }

  return { fp, integridade, risco };
}

function marcarDispositivo(ctx) {
  const token = ctx.fp.integrityToken;
  if (!integrity.recallHabilitado || !token || ctx.fp.recallBanido) return;
  integrity.escreverRecall(token, { bitFirst: true })
    .then((ok) => ok && logger.info(`[Ban] device recall gravado (ip=${ctx.fp.ip}).`));
}

/** Bloqueia, propaga o ban para a conta usada na evasão e aprende os IDs novos. */
function responderBanido(res, ctx, playerIdAlvo, rotulo) {
  const { fp, risco } = ctx;
  const ban = risco.banRelacionado;
  const banDeModelo = ban?.type === "model";

  if (risco.matchForte && !banDeModelo) {
    if (playerIdAlvo && banStore.propagarEvasao && !banStore.isPlayerBanned(playerIdAlvo)) {
      banStore.banPlayer(
        playerIdAlvo,
        `Evasão de banimento (${ban?.reason || "dispositivo banido"})`,
        "auto-evasao",
        { origemBanId: ban?.banId || null, extra: fp },
      );
    } else if (ban?.banId) {
      banStore.adicionarSinais(ban.banId, fp);
    }
    marcarDispositivo(ctx);
  }

  logger.warn(
    `[Ban] ${rotulo} BLOQUEADO: ${risco.motivos.join(",")} ip=${fp.ip} hw=${fp.hardwareId} dev=${fp.deviceId}`,
  );

  if (!risco.matchForte) {
    // Só IP: pode ser inocente atrás do mesmo CGNAT. Mensagem neutra.
    return res.status(403).json({
      ok: false,
      error: "Criação de conta temporariamente indisponível nesta rede.",
      code: "NETWORK_RESTRICTED",
    });
  }

  return res.status(403).json({
    ok: false,
    error: "Conta ou dispositivo banido",
    reason: ban?.reason || "Dispositivo banido",
    banned: true,
  });
}

/** Pós-login: registra o aparelho e barra conta banida (revogando a sessão recém-criada). */
function finalizarAuth(res, ctx, result, rotulo) {
  const { fp, risco } = ctx;

  banStore.recordFingerprint(result.playerId, fp);
  if (result.isNewAccount) limiteCriacao.registrar(fp);

  const playerBan = banStore.isPlayerBanned(result.playerId);
  if (playerBan) {
    authStore.revogarSessoes(result.playerId);
    banStore.adicionarSinais(playerBan.banId, fp);
    marcarDispositivo(ctx);
    logger.warn(`[Ban] ${rotulo}: conta ${result.playerId} banida tentou logar (ip=${fp.ip}).`);
    return res.status(403).json({
      ok: false,
      error: "Conta banida",
      reason: playerBan.reason,
      banned: true,
    });
  }

  if (risco.suspeito) {
    logger.warn(`[Ban] login permitido mas SUSPEITO: player ${result.playerId} (${risco.motivos.join(",")})`);
  }

  logger.info(`${rotulo} -> playerId ${result.playerId} (new: ${!!result.isNewAccount})`);
  return res.json({ ok: true, ...result });
}

// ===== MIDDLEWARE =====
app.use((req, res, next) => {
  logger.debug(`${req.method} ${req.path} from ${req.ip}`);
  res.header("Access-Control-Allow-Origin", "*");
  res.header("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
  res.header(
    "Access-Control-Allow-Headers",
    "Content-Type, Authorization, X-Server-Key, X-Admin-Key, X-Device-Id, X-Store, X-Platform",
  );
  res.header("Access-Control-Max-Age", "86400");
  if (req.method === "OPTIONS") return res.status(200).end();
  next();
});

app.use(express.json());
app.set("trust proxy", config.trustProxy ?? false);

const serverAuth = serverAuthMiddleware(config, logger);
const jwtAuth = (req, res, next) => {
  const authHeader = req.headers["authorization"];
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return res.status(401).json({ ok: false, error: "Missing or invalid token" });
  }

  const token = authHeader.substring(7);
  const deviceId = req.headers["x-device-id"];
  if (!deviceId) {
    return res.status(401).json({ ok: false, error: "Missing device ID" });
  }

  const validation = authStore.validateSession(token, deviceId);
  if (!validation.valid) {
    return res.status(401).json({ ok: false, error: "Invalid session", reason: validation.reason });
  }

  // Rede de segurança: mesmo que alguma sessão escape da revogação, ban vence.
  const ban = banStore.isPlayerBanned(validation.playerId);
  if (ban) {
    authStore.revogarSessoes(validation.playerId);
    return res.status(403).json({ ok: false, error: "Conta banida", reason: ban.reason, banned: true });
  }

  req.playerId = validation.playerId;
  req.token = token;
  next();
};

app.use("/shop/dc/checkout", jwtAuth, bloquearMercadoPagoNaPlayStore(config, logger));

const { QuestStore, registrarRotasMissoes } = require("./quests");
const questStore = new QuestStore(authStore.db, config, logger, authStore);
registrarRotasMissoes(app, { logger, questStore, store, serverAuth, jwtAuth, rateLimiter });

// Ranking global (kills/mortes/headshots do servidor de partida + nível + tempo de jogo).
const { RankingStore, registrarRotasRanking } = require("./ranking");
const rankingStore = new RankingStore(authStore.db, {
  logger,
  isBanned: (playerId) => !!banStore.isPlayerBanned(playerId),
});
registrarRotasRanking(app, { logger, rankingStore, serverAuth, jwtAuth, rateLimiter, servidorConta: servidorGanhaXp });

// Battle Wars: fila, reserva nas centrais de salas, resultado e classificação (battlewars.js).
const { BattleWarsStore, registrarRotasBattleWars } = require("./battlewars");
const bwStore = new BattleWarsStore(authStore.db, {
  logger,
  config: config.battleWars,
  isBanned: (playerId) => !!banStore.isPlayerBanned(playerId),
  servidor: (serverId) => {
    const s = store.getServer(serverId);
    if (!s || nowSeconds() - s.lastHeartbeatAt > config.heartbeatTTLSeconds) return null;
    return s;
  },
  emitirJoin: ({ serverId, accountId, playerName, clientBuildVersion }) => {
    const s = store.getServer(serverId);
    if (!s) throw new Error(`central ${serverId} sumiu`);
    const playerId = generateGuid();
    const joinToken = generateJoinToken();
    const expiresAt = nowSeconds() + config.tokenTTLSeconds;
    store.createJoinToken({ joinToken, serverId, playerId, accountId, playerName, clientBuildVersion, expiresAt });
    return { serverId, ip: s.ip, port: s.port, playerId, joinToken, expiresAt };
  },
});
registrarRotasBattleWars(app, {
  logger, bwStore, serverAuth, jwtAuth, rateLimiter,
  allowedClientBuilds: () => config.allowedClientBuilds,
});

// Denúncias de jogadores (tela de morte → servidor de partida → master).
const { PlayerReportStore, registrarRotasDenuncias } = require("./player-reports");
const reportStore = new PlayerReportStore(authStore.db, { logger });
registrarRotasDenuncias(app, { logger, reportStore, serverAuth, store });
setInterval(() => questStore.cleanup(), 6 * 3600 * 1000).unref();

registrarRotasLoja(app, {
  config, logger, shopStore, authStore, jwtAuth, serverAuth, rateLimiter, onCredited,
});

registrarRotasGooglePlay(app, {
  config, logger, googleShop, jwtAuth, rateLimiter, onCredited,
});

// Loja do site (DC Coin com desconto, Mercado Pago direto, sem Play Store).
const { registrarRotasLojaWeb } = require("./shop-web");
registrarRotasLojaWeb(app, {
  config, logger, shopStore, onCredited,
  isBanned: (playerId) => !!banStore.isPlayerBanned(playerId),
});

registrarRotasPopups(app, {
  config,
  logger,
  popupStore,
  rateLimiter,
   audit: (acao, alvo, det, req) => auditStore.registrar(acao, alvo, det, req.ip),
});

//#region Rotas servidores

// Health check
app.get("/health", (req, res) => {
  res.json({ ok: true, time: nowSeconds() });
});

// Server registration
app.post("/servers/register", serverAuth, (req, res) => {
  const {
    serverId,
    name,
    ip,
    port,
    region,
    maxPlayers,
    mapId,
    buildVersion,
    serverType,
    description,
    discordUrl,
    wipeDate,
    gameMode,
    teamLimit
  } = req.body;

  const validation = validateRequired(
    [
      "serverId",
      "name",
      "ip",
      "port",
      "region",
      "maxPlayers",
      "buildVersion",
      "serverType",
    ],
    req.body,
  );
  if (validation) {
    logger.warn("Server registration failed: missing required fields");
    return res.status(400).json({ ok: false, error: validation });
  }

  if (wipeDate != null && typeof wipeDate !== "string") {
    return res.status(400).json({ ok: false, error: "wipeDate must be an ISO-8601 string or null" });
  }
  if (description != null && String(description).length > 500) {
    return res.status(400).json({ ok: false, error: "description too long (max 500)" });
  }

  const typeValidation = validateTypes(
    { port: "number", maxPlayers: "number" },
    req.body,
  );
  if (typeValidation) {
    return res.status(400).json({ ok: false, error: typeValidation });
  }

  const validServerTypes = ["community", "official", "modded"];
  if (!validServerTypes.includes(serverType)) {
    return res.status(400).json({
      ok: false,
      error: `serverType must be one of: ${validServerTypes.join(", ")}`,
    });
  }

  // Battle Wars (2026-12-13): campos opcionais. Servidores antigos não os enviam
  // e continuam válidos (gameMode cai em "survival", teamLimit fica null).
  const validGameModes = ["survival", "battlewars"];
  if (gameMode != null && !validGameModes.includes(gameMode)) {
    return res.status(400).json({ ok: false, error: `gameMode must be one of: ${validGameModes.join(", ")}` });
  }
  const validTeamLimits = ["solo", "duo", "squad", "unlimited"];
  if (teamLimit != null && !validTeamLimits.includes(teamLimit)) {
    return res.status(400).json({ ok: false, error: `teamLimit must be one of: ${validTeamLimits.join(", ")}` });
  }

  const serverData = {
    serverId,
    name,
    ip,
    port,
    region,
    maxPlayers,
    playersOnline: 0,
    mapId,
    buildVersion,
    serverType,
    description,
    discordUrl,
    wipeDate,
    gameMode: gameMode || "survival",
    teamLimit: teamLimit || null
  };

  store.registerServer(serverData);
  logger.info(
    `Server registered: ${serverId} (${name}) [${serverType}] (${ip}:${port})`,
  );
  res.json({ ok: true });
});

// Server heartbeat
app.post("/servers/heartbeat", serverAuth, (req, res) => {
  const { serverId, playersOnline, status, wipeDate } = req.body;

  const validation = validateRequired(["serverId", "playersOnline"], req.body);
  if (validation) {
    return res.status(400).json({ ok: false, error: validation });
  }

  const typeValidation = validateTypes({ playersOnline: "integer" }, req.body);
  if (typeValidation) {
    return res.status(400).json({ ok: false, error: typeValidation });
  }

  if (playersOnline < 0) {
    return res
      .status(400)
      .json({ ok: false, error: "playersOnline must be >= 0" });
  }

  const validStatuses = ["Online", "Cheio", "Offline", "Manutenção"];
  if (status && !validStatuses.includes(status)) {
    return res.status(400).json({
      ok: false,
      error: `Status must be one of: ${validStatuses.join(", ")}`,
    });
  }

  if (
    wipeDate !== undefined &&
    wipeDate !== null &&
    typeof wipeDate !== "string"
  ) {
    return res
      .status(400)
      .json({ ok: false, error: "wipeDate must be an ISO-8601 string or null" });
  }

  const server = store.updateHeartbeat(serverId, playersOnline, status, wipeDate);
  if (!server) {
    logger.warn(`Heartbeat failed: server not found ${serverId}`);
    return res.status(404).json({
      ok: false,
      error: "Server not found",
    });
  }

  logger.debug(`Heartbeat received: ${serverId} (${playersOnline} players)`);
  res.json({ ok: true });
});

// Server latency update
app.post("/servers/latency", serverAuth, (req, res) => {
  const { serverId, latencyMs } = req.body;

  const validation = validateRequired(["serverId", "latencyMs"], req.body);
  if (validation) {
    return res.status(400).json({ ok: false, error: validation });
  }

  if (typeof latencyMs !== "number" || latencyMs < 0) {
    return res.status(400).json({
      ok: false,
      error: "latencyMs must be a positive number",
    });
  }

  const server = store.updateLatency(serverId, latencyMs);
  if (!server) {
    logger.warn(`Latency update failed: server not found ${serverId}`);
    return res.status(404).json({ ok: false, error: "Server not found" });
  }

  logger.debug(`Latency updated: ${serverId} (${latencyMs}ms)`);
  res.json({ ok: true });
});

// Server listing
app.get("/servers", rateLimiter.middleware(), (req, res) => {
  const region = req.query.region || null;
  const servers = store.getActiveServers(region).map(toPublicServer);
  logger.debug(
    `Server list requested: ${servers.length} servers (region: ${region || "all"})`,
  );
  res.json({ servers });
});


// Join token issuance
app.post("/join", rateLimiter.middleware(), jwtAuth, (req, res) => {
  const { serverId, playerName, clientBuildVersion } = req.body;

  const validation = validateRequired(["serverId", "playerName", "clientBuildVersion"], req.body);
  if (validation) return res.status(400).json({ ok: false, error: validation });

  if (!config.allowedClientBuilds.includes(clientBuildVersion)) {
    logger.warn(`Join rejected: incompatible client build ${clientBuildVersion}`);
    return res.status(400).json({ ok: false, error: "Incompatible client version", latestBuild: config.latestClientBuild });
  }

  const server = store.getServer(serverId);
  if (!server) {
    return res.status(409).json({ ok: false, error: "Server not available", details: "Server not found or offline" });
  }
  // Battle Wars só entra pela fila (/bw/fila/*): a central recusa quem não tem partida.
  if (server.gameMode === "battlewars") {
    return res.status(409).json({ ok: false, error: "Server not available", details: "Battle Wars usa matchmaking" });
  }

  const now = nowSeconds();
  if (now - server.lastHeartbeatAt > config.heartbeatTTLSeconds) {
    return res.status(409).json({ ok: false, error: "Server not available", details: "Server is offline" });
  }
  if (server.status === "Cheio") {
    return res.status(409).json({ ok: false, error: "Server full", details: "Server has reached maximum capacity" });
  }
  if (server.status === "Offline" || server.status === "Manutenção") {
    return res.status(409).json({ ok: false, error: "Server not available", details: `Server status: ${server.status}` });
  }

  const accountId = req.playerId; // garantido pelo jwtAuth (que também já barrou ban)
  const playerId = generateGuid();
  const joinToken = generateJoinToken();
  const expiresAt = now + config.tokenTTLSeconds;

  store.createJoinToken({ joinToken, serverId, playerId, accountId, playerName, clientBuildVersion, expiresAt });
  logger.info(`Join token issued: ${playerName} (${accountId}) -> ${server.name} (expires in ${config.tokenTTLSeconds}s)`);

  res.json({ ok: true, ip: server.ip, port: server.port, playerId, joinToken, expiresAt });
});

app.post("/join/validate", serverAuth, (req, res) => {
  const { serverId, playerId, joinToken } = req.body;

  const validation = validateRequired(["serverId", "playerId", "joinToken"], req.body);
  if (validation) {
    logger.warn("[VALIDATE] Missing required fields");
    return res.status(400).json({ ok: false, error: validation });
  }

  const result = store.validateToken(serverId, playerId, joinToken);
  if (!result.valid) {
    logger.warn(`[VALIDATE] falhou: ${result.reason} (serverId=${serverId}, playerId=${playerId})`);
    return res.json({ ok: true, valid: false, reason: result.reason, accountId: 0 });
  }

  if (!result.accountId) {
    logger.warn(`[VALIDATE] ${result.playerName} sem conta vinculada — recusado.`);
    return res.json({ ok: true, valid: false, reason: "no_account", accountId: 0 });
  }

  // O token pode ter sido emitido segundos antes do ban.
  if (banStore.isPlayerBanned(result.accountId)) {
    logger.warn(`[VALIDATE] conta ${result.accountId} banida tentou entrar em ${serverId}.`);
    return res.json({ ok: true, valid: false, reason: "banned", accountId: 0 });
  }

  authStore.registrarPartidaDiaria?.(result.accountId);
  const isGlobalAdmin = authStore.isGlobalAdmin(result.accountId);
  logger.info(`[VALIDATE] ✓ ${result.playerName} (${result.accountId})${isGlobalAdmin ? " [ADMIN GLOBAL]" : ""} joined server ${serverId}`);

  res.json({
    ok: true,
    valid: true,
    playerId,
    accountId: result.accountId,
    clientBuildVersion: result.clientBuildVersion,
    isGlobalAdmin,
  });
});

// Game server consulta periodicamente para expulsar quem foi banido com a partida rolando.
app.get("/servers/bans/sync", serverAuth, (req, res) => {
  const since = Math.max(0, parseInt(req.query.since, 10) || 0);
  const now = nowSeconds();
  const { banidos, desbanidos } = banStore.mudancasDesde(since);
  // Lista completa (é pequena): o servidor aplica concessões e revogações em quem já está online.
  const adminsGlobais = authStore.listGlobalAdminIds();
  res.json({ ok: true, now, banidos, desbanidos, adminsGlobais });
});

// Join token validation
app.post("/join/validate", serverAuth, (req, res) => {
  const { serverId, playerId, joinToken } = req.body;

  logger.info(`[VALIDATE] Request from ${req.ip}`);
  logger.debug(`[VALIDATE] Headers: ${JSON.stringify(req.headers)}`);
  logger.debug(
    `[VALIDATE] Body: serverId=${serverId}, playerId=${playerId}, token=${joinToken?.substring(0, 8)}...`,
  );

  const validation = validateRequired(
    ["serverId", "playerId", "joinToken"],
    req.body,
  );
  if (validation) {
    logger.warn("[VALIDATE] Missing required fields");
    return res.status(400).json({ ok: false, error: validation });
  }

  const result = store.validateToken(serverId, playerId, joinToken);

  if (!result.valid) {
    logger.warn(
      `[VALIDATE] Token validation failed: ${result.reason} (serverId=${serverId}, playerId=${playerId})`,
    );
    return res.json({
      ok: true,
      valid: false,
      reason: result.reason,
      accountId: 0,
    });
  }

  // o jogador realmente entrou no servidor: marca "jogou partida" no dia
  if (result.accountId) authStore.registrarPartidaDiaria?.(result.accountId);

  if (!result.accountId) {
    logger.warn(
      `[VALIDATE] ${result.playerName} entrou SEM conta vinculada — o /join chegou sem Authorization/X-Device-Id (tempo de jogo não será contado).`,
    );
  }

  logger.info(
    `[VALIDATE] ✓ Token validated: ${result.playerName}${result.accountId ? ` (${result.accountId})` : ""} joined server ${serverId}`,
  );

  res.json({
    ok: true,
    valid: true,
    playerId: playerId,
    accountId: result.accountId || 0, // nunca null: JsonUtility não lida bem com null em int
    clientBuildVersion: result.clientBuildVersion,
  });
});

// Stats
app.get("/stats", (req, res) => {
  res.json(store.getStats());
});

//#endregion

//#region Rotas Contas

app.post("/auth/integrity/nonce", rateLimiter.middleware(), (req, res) => {
  res.json({ ok: true, nonce: integrity.criarNonce() });
});

app.post("/auth/email", rateLimiter.middleware(), async (req, res) => {
  const { password, deviceId, clientBuildVersion } = req.body;
  const email = AuthStore.normEmail(req.body.email);

  const validation = validateRequired(["email", "password", "deviceId", "clientBuildVersion"], req.body);
  if (validation) return res.status(400).json({ ok: false, error: validation });

  if (!config.allowedClientBuilds.includes(clientBuildVersion)) {
    logger.warn(`Email auth rejected: incompatible client build ${clientBuildVersion}`);
    return res.status(400).json({ ok: false, error: "Incompatible client version", latestBuild: config.latestClientBuild });
  }
  if (typeof email !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ ok: false, error: "Invalid email format" });
  }
  if (typeof password !== "string" || password.length < 6) {
    return res.status(400).json({ ok: false, error: "Password must be at least 6 characters" });
  }

  try {
    const contaExiste = authStore.emailExiste(email);
    const ctx = await prepararAuth(req, res, { criandoConta: !contaExiste, rotulo: `email ${email}` });
    if (!ctx) return;

    if (ctx.risco.bloquear) {
      // descobre a conta SEM criar sessão, só para propagar o ban a ela
      const alvo = contaExiste ? await authStore.verificarCredenciais(email, password) : null;
      return responderBanido(res, ctx, alvo, `email ${email}`);
    }

    const result = await authStore.loginOrRegisterEmail(email, password, deviceId);
    return finalizarAuth(res, ctx, result, `Email auth: ${email}`);
  } catch (error) {
    if (error.status) return res.status(error.status).json({ ok: false, error: error.message });
    logger.error("Email auth error:", error);
    res.status(500).json({ ok: false, error: "Internal server error" });
  }
});

app.post("/auth/guest", rateLimiter.middleware(), async (req, res) => {
  const { deviceId, clientBuildVersion } = req.body;

  const validation = validateRequired(["deviceId", "clientBuildVersion"], req.body);
  if (validation) return res.status(400).json({ ok: false, error: validation });

  if (!config.allowedClientBuilds.includes(clientBuildVersion)) {
    logger.warn(`Guest auth rejected: incompatible client build ${clientBuildVersion}`);
    return res.status(400).json({ ok: false, error: "Incompatible client version", latestBuild: config.latestClientBuild });
  }

  try {
    const existente = authStore.contaGuestPorDevice(deviceId);
    const ctx = await prepararAuth(req, res, { criandoConta: !existente, rotulo: `guest ${deviceId}` });
    if (!ctx) return;

    if (ctx.risco.bloquear) return responderBanido(res, ctx, existente, `guest ${deviceId}`);

    let result;
    if (existente) {
      result = authStore.loginGuest(deviceId);
      result.isNewAccount = false;
    } else {
      result = authStore.registerGuest(deviceId);
      result.isNewAccount = true;
    }
    return finalizarAuth(res, ctx, result, `Guest auth: deviceId ${deviceId}`);
  } catch (error) {
    if (error.status) return res.status(error.status).json({ ok: false, error: error.message });
    logger.error("Guest auth error:", error);
    res.status(500).json({ ok: false, error: "Internal server error" });
  }
});

app.post("/auth/login/guest", rateLimiter.middleware(), async (req, res) => {
  const { deviceId, clientBuildVersion } = req.body;

  const validation = validateRequired(["deviceId", "clientBuildVersion"], req.body);
  if (validation) return res.status(400).json({ ok: false, error: validation });

  if (!config.allowedClientBuilds.includes(clientBuildVersion)) {
    logger.warn(`Guest login rejected: incompatible client build ${clientBuildVersion}`);
    return res.status(400).json({ ok: false, error: "Incompatible client version", latestBuild: config.latestClientBuild });
  }

  try {
    const existente = authStore.contaGuestPorDevice(deviceId);
    const ctx = await prepararAuth(req, res, { criandoConta: false, rotulo: `guest login ${deviceId}` });
    if (!ctx) return;

    if (ctx.risco.bloquear) return responderBanido(res, ctx, existente, `guest login ${deviceId}`);

    const result = authStore.loginGuest(deviceId); // 404 se não existir
    result.isNewAccount = false;
    return finalizarAuth(res, ctx, result, `Guest login: deviceId ${deviceId}`);
  } catch (error) {
    if (error.status) return res.status(error.status).json({ ok: false, error: error.message });
    logger.error("Guest login error:", error);
    res.status(500).json({ ok: false, error: "Internal server error" });
  }
});

app.post("/auth/check-name", (req, res) => {
  const { playerName } = req.body;

  if (!playerName || playerName.length < 3 || playerName.length > 20) {
    return res
      .status(400)
      .json({ ok: false, error: "Name must be 3-20 characters" });
  }

  if (!/^[a-zA-Z0-9_]+$/.test(playerName)) {
    return res.status(400).json({
      ok: false,
      error: "Name can only contain letters, numbers and underscore",
    });
  }

  const available = authStore.checkNameAvailable(playerName);
  res.json({ ok: true, available });
});

app.post("/auth/set-name", jwtAuth, (req, res) => {
  const { playerName } = req.body;

  if (!playerName || playerName.length < 3 || playerName.length > 20) {
    return res
      .status(400)
      .json({ ok: false, error: "Name must be 3-20 characters" });
  }

  if (!/^[a-zA-Z0-9_]+$/.test(playerName)) {
    return res.status(400).json({
      ok: false,
      error: "Name can only contain letters, numbers and underscore",
    });
  }

  try {
    authStore.setPlayerName(req.playerId, playerName);
    logger.info(`Player ${req.playerId} set name: ${playerName}`);
    res.json({ ok: true, playerName });
  } catch (error) {
    if (error.status) {
      return res.status(error.status).json({ ok: false, error: error.message });
    }
    logger.error("Set name error:", error);
    res.status(500).json({ ok: false, error: "Internal server error" });
  }
});

app.post("/auth/logout", jwtAuth, (req, res) => {
  authStore.logout(req.token);
  logger.info(`Player ${req.playerId} logged out`);
  res.json({ ok: true });
});

app.get("/auth/profile", jwtAuth, (req, res) => {
  try {
    const profile = authStore.getProfile(req.playerId);
    res.json({ ok: true, profile });
  } catch (error) {
    if (error.status) {
      return res.status(error.status).json({ ok: false, error: error.message });
    }
    logger.error("Profile error:", error);
    res.status(500).json({ ok: false, error: "Internal server error" });
  }
});

app.post("/auth/validate-session", (req, res) => {
  const { token, deviceId } = req.body;

  const validation = validateRequired(["token", "deviceId"], req.body);
  if (validation) return res.status(400).json({ ok: false, error: validation });

  const result = authStore.validateSession(token, deviceId);

  if (result.valid) {
    const ban = banStore.isPlayerBanned(result.playerId);
    if (ban) {
      authStore.revogarSessoes(result.playerId);
      return res.json({ ok: true, valid: false, reason: "banned", banned: true });
    }
    authStore.registrarLoginDiario?.(result.playerId);
  }

  res.json({ ok: true, ...result });
});

app.get("/players/search", jwtAuth, (req, res) => {
  const { query } = req.query;

  if (!query || query.trim().length < 2) {
    return res.status(400).json({ ok: false, error: "Query must be at least 2 characters" });
  }

  if (query.trim().length > 30) {
    return res.status(400).json({ ok: false, error: "Query too long" });
  }

  try {
    const results = authStore.searchPlayers(req.playerId, query.trim());
    res.json({ ok: true, results });
  } catch (error) {
    logger.error("Search players error:", error);
    res.status(500).json({ ok: false, error: "Internal server error" });
  }
});

app.post("/stats/update", serverAuth, (req, res) => {
  const { playerId, kills, deaths, headshots } = req.body;

  const validation = validateRequired(
    ["playerId", "kills", "deaths", "headshots"],
    req.body,
  );
  if (validation) {
    return res.status(400).json({ ok: false, error: validation });
  }

  const typeValidation = validateTypes(
    {
      playerId: "number",
      kills: "number",
      deaths: "number",
      headshots: "number",
    },
    req.body,
  );
  if (typeValidation) {
    return res.status(400).json({ ok: false, error: typeValidation });
  }

  try {
    authStore.updateStats(playerId, kills, deaths, headshots);
    logger.debug(
      `Stats updated for player ${playerId}: +${kills}K/${deaths}D/${headshots}H`,
    );
    res.json({ ok: true });
  } catch (error) {
    logger.error("Update stats error:", error);
    res.status(500).json({ ok: false, error: "Internal server error" });
  }
});

// ===== XP =====
const XP_MAX_POR_ENTRADA = 100000;
const XP_MAX_ENTRADAS = 500;
const XP_LOTE_TTL_SEG = 600;

// batchId -> { at, body }. Um retry do mesmo lote (resposta perdida no caminho)
// devolve a resposta original em vez de somar XP de novo.
const _lotesXpProcessados = new Map();
setInterval(() => {
  const limite = nowSeconds() - XP_LOTE_TTL_SEG;
  for (const [id, v] of _lotesXpProcessados) if (v.at < limite) _lotesXpProcessados.delete(id);
}, 60 * 1000).unref();

// Mesmo critério das missões: com xpOnlyOfficialServers, só "official" dá XP.
function servidorGanhaXp(serverId) {
  if (config.xpOnlyOfficialServers !== true) return true;
  const s = store.getServer(serverId);
  return !!s && s.serverType === "official";
}

// Avulso (admin/ferramentas). O gameplay usa o /stats/xp/batch.
app.post("/stats/xp", serverAuth, (req, res) => {
  const { playerId, xpAmount } = req.body || {};

  if (!Number.isInteger(playerId) || playerId <= 0) {
    return res.status(400).json({ ok: false, error: "playerId deve ser inteiro > 0" });
  }
  if (!Number.isInteger(xpAmount) || xpAmount <= 0 || xpAmount > XP_MAX_POR_ENTRADA) {
    return res.status(400).json({ ok: false, error: `xpAmount deve ser inteiro entre 1 e ${XP_MAX_POR_ENTRADA}` });
  }

  try {
    const result = authStore.addXP(playerId, xpAmount);
    logger.info(
      `XP added for player ${playerId}: +${xpAmount}xp` +
        (result.levelsGained > 0 ? ` | LEVEL UP x${result.levelsGained} -> level ${result.level}` : ""),
    );
    res.json({ ok: true, ...result });
  } catch (error) {
    if (error.status) {
      return res.status(error.status).json({ ok: false, error: error.message });
    }
    logger.error("Add XP error:", error);
    res.status(500).json({ ok: false, error: "Internal server error" });
  }
});

/**
 * Lote do servidor de partida: [{ accountId, xp }] já somado por conta.
 * Uma transação para o lote todo. Conta inexistente é rejeitada sem derrubar o resto.
 */
app.post("/stats/xp/batch", serverAuth, (req, res) => {
  const { serverId, batchId, entries } = req.body || {};

  if (typeof serverId !== "string" || serverId.length === 0) {
    return res.status(400).json({ ok: false, error: "serverId obrigatório" });
  }
  if (typeof batchId !== "string" || batchId.length === 0 || batchId.length > 64) {
    return res.status(400).json({ ok: false, error: "batchId obrigatório (até 64 caracteres)" });
  }
  if (!Array.isArray(entries) || entries.length > XP_MAX_ENTRADAS) {
    return res.status(400).json({ ok: false, error: `entries deve ser um array (máx. ${XP_MAX_ENTRADAS})` });
  }
  if (!servidorGanhaXp(serverId)) {
    return res.status(403).json({ ok: false, error: "Servidor não concede XP" });
  }

  const chave = `${serverId}|${batchId}`;
  const jaProcessado = _lotesXpProcessados.get(chave);
  if (jaProcessado) return res.json(jaProcessado.body);

  const results = [];
  let rejected = 0;

  try {
    const tx = authStore.db.transaction(() => {
      for (const e of entries) {
        if (!e || !Number.isInteger(e.accountId) || e.accountId <= 0 || !Number.isInteger(e.xp) || e.xp <= 0) {
          rejected++;
          continue;
        }

        const xp = Math.min(e.xp, XP_MAX_POR_ENTRADA);
        try {
          const r = authStore.addXP(e.accountId, xp);
          results.push({
            accountId: e.accountId,
            granted: xp,
            level: r.level,
            levelsGained: r.levelsGained,
            xp: r.xp,
            xpToNextLevel: r.xpToNextLevel,
          });
          if (r.levelsGained > 0) {
            logger.info(`[XP] ${e.accountId} LEVEL UP x${r.levelsGained} -> ${r.level} (${serverId})`);
          }
        } catch (err) {
          // addXP lança objetos ({status, message}) ANTES de escrever: seguro continuar.
          rejected++;
        }
      }
    });
    tx();
  } catch (error) {
    logger.error("[XP] batch error:", error);
    return res.status(500).json({ ok: false, error: "Internal server error" });
  }

  const body = { ok: true, rejected, results };
  _lotesXpProcessados.set(chave, { at: nowSeconds(), body });

  if (rejected > 0) logger.debug(`[XP] ${serverId}: ${rejected} entradas rejeitadas`);
  res.json(body);
});

// Intervalo de flush do game server é 60s. Aceitamos folga pra retry/atraso,
// mas nunca mais que isso: impede um servidor bugado/malicioso de inflar horas.
const PLAYTIME_MAX_SECONDS_PER_REPORT = 180;
const PLAYTIME_MAX_ENTRIES = 500;

app.post("/playtime/report", serverAuth, (req, res) => {
  const { serverId, entries } = req.body;

  const validation = validateRequired(["serverId", "entries"], req.body);
  if (validation) return res.status(400).json({ ok: false, error: validation });

  if (!Array.isArray(entries) || entries.length > PLAYTIME_MAX_ENTRIES) {
    return res.status(400).json({ ok: false, error: `entries must be an array (max ${PLAYTIME_MAX_ENTRIES})` });
  }

  const server = store.getServer(serverId);
  if (!server) return res.status(404).json({ ok: false, error: "Server not found" });

  const clean = [];
  for (const e of entries) {
    if (!e || !Number.isInteger(e.accountId) || e.accountId <= 0) continue;
    if (!Number.isInteger(e.seconds) || e.seconds <= 0) continue;
    clean.push({
      accountId: e.accountId,
      seconds: Math.min(e.seconds, PLAYTIME_MAX_SECONDS_PER_REPORT),
      newSession: e.newSession === true,
    });
  }

  if (clean.length === 0) return res.json({ ok: true, applied: 0 });

  try {
    const applied = authStore.addPlaytimeBatch(serverId, server.name, clean);
    logger.debug(`[Playtime] ${serverId}: ${applied}/${clean.length} entradas aplicadas`);
    res.json({ ok: true, applied });
  } catch (error) {
    logger.error("Playtime report error:", error);
    res.status(500).json({ ok: false, error: "Internal server error" });
  }
});

// Cliente consulta o próprio tempo de jogo
app.get("/auth/playtime", jwtAuth, (req, res) => {
  try {
    res.json({ ok: true, ...authStore.getPlaytime(req.playerId) });
  } catch (error) {
    logger.error("Get playtime error:", error);
    res.status(500).json({ ok: false, error: "Internal server error" });
  }
});

// Admin / game server consulta de qualquer jogador
app.get("/players/:playerId/playtime", serverAuth, (req, res) => {
  const playerId = parseInt(req.params.playerId, 10);
  if (!Number.isInteger(playerId))
    return res.status(400).json({ ok: false, error: "Invalid playerId" });

  try {
    res.json({ ok: true, playerId, ...authStore.getPlaytime(playerId) });
  } catch (error) {
    logger.error("Get playtime (server) error:", error);
    res.status(500).json({ ok: false, error: "Internal server error" });
  }
});
//#endregion

//#region Rotas Skins

app.get("/shop/catalog", jwtAuth, (req, res) => {
  try {
    res.json({
      ok: true,
      skins: skinCatalog.listAvailable(),
      owned: authStore.getOwnedSkinIds(req.playerId),
    });
  } catch (error) {
    logger.error("Shop catalog error:", error);
    res.status(500).json({ ok: false, error: "Internal server error" });
  }
});

app.post("/shop/buy", jwtAuth, rateLimiter.middleware(), (req, res) => {
  const { skinId } = req.body;

  // Só o ID. Preço/moeda vindos do cliente são ignorados por construção.
  if (typeof skinId !== "number" || !Number.isInteger(skinId)) {
    return res.status(400).json({ ok: false, error: "skinId must be an integer" });
  }

  const entry = skinCatalog.get(skinId);
  if (!entry || !entry.available) {
    logger.warn(`Buy rejeitado: skin ${skinId} inexistente/indisponível (player ${req.playerId})`);
    return res.status(404).json({ ok: false, error: "Skin não encontrada" });
  }

  try {
    const result = authStore.buySkin(req.playerId, entry);

    logger.info(
      `Buy skin ${skinId} por player ${req.playerId} | ` +
        (result.alreadyOwned
          ? "JÁ POSSUÍA (idempotente)"
          : `-${result.charged} ${entry.currency}`),
    );

    res.json({ ok: true, skinId, currency: entry.currency, ...result });
  } catch (error) {
    if (error.status === 402) {
      return res.status(402).json({
        ok: false, error: error.message, code: "INSUFFICIENT_FUNDS",
        currency: entry.currency, price: entry.price,
      });
    }
    if (error.status === 404) {
      return res.status(404).json({ ok: false, error: error.message, code: "ACCOUNT_NOT_FOUND" });
    }
    if (error.status) {
      return res.status(error.status).json({ ok: false, error: error.message });
    }
    logger.error("Buy skin error:", error);
    res.status(500).json({ ok: false, error: "Internal server error" });
  }
});

app.post("/shop/equip", jwtAuth, (req, res) => {
  const { skinId } = req.body;
  if (!Number.isInteger(skinId))
    return res.status(400).json({ ok: false, error: "skinId must be an integer" });

  const entry = skinCatalog.get(skinId);
  if (!entry) return res.status(404).json({ ok: false, error: "Skin não encontrada", code: "SKIN_NOT_FOUND" });

  try {
    const result = authStore.equipSkin(req.playerId, entry);
    logger.info(`Player ${req.playerId} equipou skin ${skinId} em ${result.slotKey}`);
    res.json({ ok: true, ...result });
  } catch (error) {
    if (error.status) return res.status(error.status).json({ ok: false, error: error.message });
    logger.error("Equip error:", error);
    res.status(500).json({ ok: false, error: "Internal server error" });
  }
});

app.post("/shop/unequip", jwtAuth, (req, res) => {
  const { slotKey } = req.body;
  if (typeof slotKey !== "string" || !slotKey)
    return res.status(400).json({ ok: false, error: "slotKey required" });

  const removed = authStore.unequipSlot(req.playerId, slotKey);
  res.json({ ok: true, slotKey, removed });
});

app.get("/players/:playerId/equipped", serverAuth, (req, res) => {
  const playerId = parseInt(req.params.playerId, 10);
  if (!Number.isInteger(playerId) || playerId <= 0)
    return res.status(400).json({ ok: false, error: "Invalid playerId" });

  try {
    // Posse com o slot vindo do catálogo do master (fonte da verdade).
    // Skin sem slotKey no skins.json não é equipável, então fica de fora.
    // Não filtra por `available`: skin fora de venda continua sendo do jogador.
    const owned = [];
    for (const skinId of authStore.getOwnedSkinIds(playerId)) {
      const entry = skinCatalog.get(skinId);
      if (entry?.slotKey) owned.push({ slotKey: entry.slotKey, skinId });
    }

    res.json({
      ok: true,
      playerId,
      equipped: authStore.getEquipped(playerId),
      owned,
    });
  } catch (error) {
    logger.error("Get equipped error:", error);
    res.status(500).json({ ok: false, error: "Internal server error" });
  }
});

app.post("/players/:playerId/equip", serverAuth, (req, res) => {
  const playerId = parseInt(req.params.playerId, 10);
  const { slotKey, skinId } = req.body || {};

  if (!Number.isInteger(playerId) || playerId <= 0)
    return res.status(400).json({ ok: false, error: "Invalid playerId" });
  if (typeof slotKey !== "string" || !slotKey || slotKey.length > 64)
    return res.status(400).json({ ok: false, error: "slotKey required (max 64)" });
  if (!Number.isInteger(skinId) || skinId < 0)
    return res.status(400).json({ ok: false, error: "skinId must be an integer >= 0" });

  try {
    // 0 = voltar ao visual padrão.
    if (skinId === 0) {
      const removed = authStore.unequipSlot(playerId, slotKey);
      logger.info(`[Skin] game server desequipou ${slotKey} do player ${playerId}`);
      return res.json({ ok: true, slotKey, skinId: 0, removed });
    }

    const entry = skinCatalog.get(skinId);
    if (!entry)
      return res.status(404).json({ ok: false, error: "Skin não encontrada", code: "SKIN_NOT_FOUND" });

    // O game server não escolhe o slot: ele tem que bater com o do catálogo.
    if (!entry.slotKey || entry.slotKey.toLowerCase() !== slotKey.toLowerCase())
      return res.status(400).json({ ok: false, error: "Skin não pertence a este slot", code: "SLOT_MISMATCH" });

    const result = authStore.equipSkin(playerId, entry); // 403 se não possui/expirou
    logger.info(`[Skin] game server equipou skin ${skinId} em ${result.slotKey} (player ${playerId})`);
    res.json({ ok: true, ...result });
  } catch (error) {
    if (error.status) return res.status(error.status).json({ ok: false, error: error.message });
    logger.error("Server equip error:", error);
    res.status(500).json({ ok: false, error: "Internal server error" });
  }
});
//#endregion

//#region Push e notificações
// Formato em disco:
// {
//   "tokens": {
//     "<fcmToken>": {
//       playerId, deviceId, platform, model, utcOffsetMinutes, language,
//       createdAt, updatedAt, lastSeenAt, lastRaidPushAt, lastReengagementAt,
//       reengagementIndex, reengagementStreak
//     }
//   }
// }
class PushStore {
  constructor(config, logger) {
    this.logger = logger;
    this.filePath =
      config.pushStorePath || path.join(process.cwd(), "data", "push-tokens.json");

    this.tokens = new Map();
    this._dirty = false;
    this._flushTimer = null;

    this._load();

    this._flushTimer = setInterval(() => this.flush(), 5000);
    if (this._flushTimer.unref) this._flushTimer.unref();
  }

  _load() {
    try {
      if (!fs.existsSync(this.filePath)) {
        this.logger.info(`[Push] Store vazio, será criado em ${this.filePath}`);
        return;
      }

      const raw = JSON.parse(fs.readFileSync(this.filePath, "utf8"));
      for (const [token, rec] of Object.entries(raw.tokens || {})) {
        this.tokens.set(token, rec);
      }

      this.logger.info(`[Push] ${this.tokens.size} token(s) carregado(s).`);
    } catch (e) {
      this.logger.error(`[Push] Falha ao carregar store: ${e.message}`);
    }
  }

  flush() {
    if (!this._dirty) return;

    try {
      const dir = path.dirname(this.filePath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

      const out = { tokens: Object.fromEntries(this.tokens) };
      const tmp = `${this.filePath}.tmp`;

      // Escrita atômica: um SIGKILL no meio de um writeFile direto deixaria o
      // arquivo truncado e todo mundo perderia as notificações.
      fs.writeFileSync(tmp, JSON.stringify(out), "utf8");
      fs.renameSync(tmp, this.filePath);

      this._dirty = false;
    } catch (e) {
      this.logger.error(`[Push] Falha ao gravar store: ${e.message}`);
    }
  }

  // ── Registro ──────────────────────────────────────────────────────────────

  registerToken(playerId, info) {
    const { fcmToken } = info;
    if (!fcmToken) return null;

    const agora = nowSeconds();
    const existente = this.tokens.get(fcmToken);

    const rec = {
      playerId: Number(playerId),
      deviceId: info.deviceId || existente?.deviceId || null,
      platform: info.platform || existente?.platform || null,
      model: info.model || existente?.model || null,
      utcOffsetMinutes:
        typeof info.utcOffsetMinutes === "number"
          ? info.utcOffsetMinutes
          : existente?.utcOffsetMinutes ?? 0,
      language: info.language || existente?.language || "pt-BR",
      createdAt: existente?.createdAt ?? agora,
      updatedAt: agora,
      lastSeenAt: agora,
      lastRaidPushAt: existente?.lastRaidPushAt ?? 0,
      lastReengagementAt: existente?.lastReengagementAt ?? 0,
      reengagementIndex: existente?.reengagementIndex ?? 0,
      reengagementStreak: 0,
    };

    this.tokens.set(fcmToken, rec);
    this._dirty = true;
    return rec;
  }

  removeToken(fcmToken) {
    const removido = this.tokens.delete(fcmToken);
    if (removido) this._dirty = true;
    return removido;
  }

  removeTokensOfPlayer(playerId) {
    let n = 0;
    for (const [token, rec] of this.tokens) {
      if (rec.playerId === Number(playerId)) {
        this.tokens.delete(token);
        n++;
      }
    }
    if (n > 0) this._dirty = true;
    return n;
  }

  // ── Consulta ──────────────────────────────────────────────────────────────

  getTokensForPlayer(playerId) {
    const alvo = Number(playerId);
    const out = [];
    for (const [token, rec] of this.tokens) {
      if (rec.playerId === alvo) out.push({ token, ...rec });
    }
    return out;
  }

  /** @returns {Map<number, Array<{token:string}>>} playerId → tokens */
  getTokensForPlayers(playerIds) {
    const alvos = new Set(playerIds.map(Number));
    const mapa = new Map();

    for (const [token, rec] of this.tokens) {
      if (!alvos.has(rec.playerId)) continue;
      if (!mapa.has(rec.playerId)) mapa.set(rec.playerId, []);
      mapa.get(rec.playerId).push({ token, ...rec });
    }

    return mapa;
  }

  // ── Atividade / cooldowns ─────────────────────────────────────────────────

  /** Marca os players como ativos: reengajamento e raid alert usam isto. */
  touchActivity(playerIds) {
    const alvos = new Set(playerIds.map(Number));
    const agora = nowSeconds();

    for (const rec of this.tokens.values()) {
      if (!alvos.has(rec.playerId)) continue;
      rec.lastSeenAt = agora;
      rec.reengagementStreak = 0;
      this._dirty = true;
    }
  }

  markRaidPush(fcmToken) {
    const rec = this.tokens.get(fcmToken);
    if (!rec) return;
    rec.lastRaidPushAt = nowSeconds();
    this._dirty = true;
  }

  markReengagement(fcmToken, novoIndice) {
    const rec = this.tokens.get(fcmToken);
    if (!rec) return;
    rec.lastReengagementAt = nowSeconds();
    rec.reengagementIndex = novoIndice;
    rec.reengagementStreak = (rec.reengagementStreak || 0) + 1;
    this._dirty = true;
  }

  listCandidatosReengajamento(opts) {
    const {
      inatividadeMinHoras = 24,
      inatividadeMaxDias = 30,
      cooldownHoras = 48,
      horaLocalMin = 11,
      horaLocalMax = 21,
      maxSemRetorno = 4,
    } = opts || {};

    const agora = nowSeconds();
    const out = [];
    const jaIncluidos = new Set(); // 1 push por player, não por aparelho

    for (const [token, rec] of this.tokens) {
      if (jaIncluidos.has(rec.playerId)) continue;

      const inativoHa = (agora - (rec.lastSeenAt || 0)) / 3600;
      if (inativoHa < inatividadeMinHoras) continue;
      if (inativoHa > inatividadeMaxDias * 24) continue;

      const desdeUltimo = (agora - (rec.lastReengagementAt || 0)) / 3600;
      if (desdeUltimo < cooldownHoras) continue;

      if ((rec.reengagementStreak || 0) >= maxSemRetorno) continue;

      const horaLocal = new Date(
        (agora + (rec.utcOffsetMinutes || 0) * 60) * 1000,
      ).getUTCHours();

      if (horaLocal < horaLocalMin || horaLocal > horaLocalMax) continue;

      jaIncluidos.add(rec.playerId);
      out.push({ token, ...rec });
    }

    return out;
  }

  getStats() {
    const porPlataforma = {};
    for (const rec of this.tokens.values()) {
      const p = rec.platform || "?";
      porPlataforma[p] = (porPlataforma[p] || 0) + 1;
    }

    return {
      tokens: this.tokens.size,
      players: new Set([...this.tokens.values()].map((r) => r.playerId)).size,
      porPlataforma,
    };
  }
}

const pushStore = new PushStore(config, logger);

const FCM_SCOPE = "https://www.googleapis.com/auth/firebase.messaging";

class FcmSender {
  constructor(config, logger) {
    this.logger = logger;
    const fcm = config.fcm || {};

    this.projectId = fcm.projectId || null;
    this.serviceAccountPath = fcm.serviceAccountPath || null;
    this.dryRun = Boolean(fcm.dryRun);
    this.concurrency = fcm.concurrency || 10;

    this.enabled = Boolean(this.projectId && this.serviceAccountPath);

    if (!this.enabled) {
      logger.warn(
        "[FCM] projectId/serviceAccountPath ausentes — push DESATIVADO (modo log-only).",
      );
      return;
    }

    this._auth = new GoogleAuth({
      keyFile: this.serviceAccountPath,
      scopes: [FCM_SCOPE],
    });

    this._client = null;
    this._endpoint = `https://fcm.googleapis.com/v1/projects/${this.projectId}/messages:send`;
  }

  async _getClient() {
    if (!this._client) {
      this._client = await this._auth.getClient();
    }
    return this._client;
  }

  _montarMensagem(token, payload) {
    const data = {};
    for (const [k, v] of Object.entries(payload.data || {})) {
      data[k] = String(v); // FCM v1 exige data como <string, string>
    }

    return {
      message: {
        token,
        data,
        android: {
          priority: payload.priority === "normal" ? "NORMAL" : "HIGH",
          collapse_key: payload.collapseKey || undefined,
          ttl: payload.ttlSeconds ? `${payload.ttlSeconds}s` : undefined,
          notification: {
            title: payload.title,
            body: payload.body,
            channel_id: payload.channelId || "geral",
            tag: payload.tag || undefined,
            sound: "default",
            notification_priority:
              payload.priority === "normal" ? "PRIORITY_DEFAULT" : "PRIORITY_HIGH",
          },
        },
        apns: {
          headers: {
            "apns-priority": payload.priority === "normal" ? "5" : "10",
            "apns-collapse-id": payload.collapseKey || undefined,
          },
          payload: {
            aps: {
              alert: { title: payload.title, body: payload.body },
              sound: "default",
            },
          },
        },
      },
    };
  }

  async sendToToken(token, payload) {
    if (!this.enabled) {
      this.logger.warn(`[FCM] (log-only) DESCARTADO :: ${payload.title}`);
      return { token, ok: false, invalid: false, error: "FCM_DISABLED" };
    }

    try {
      const client = await this._getClient();
      const body = this._montarMensagem(token, payload);

      if (this.dryRun) body.validate_only = true;

      await client.request({
        url: this._endpoint,
        method: "POST",
        data: body,
      });

      return { token, ok: true, invalid: false };
    } catch (err) {
      const status = err?.response?.status;
      const fcmError =
        err?.response?.data?.error?.details?.[0]?.errorCode ||
        err?.response?.data?.error?.status ||
        err.message;

      const invalid =
        status === 404 ||
        fcmError === "UNREGISTERED" ||
        fcmError === "INVALID_ARGUMENT" ||
        fcmError === "NOT_FOUND";

      if (!invalid) {
        this.logger.warn(`[FCM] Falha (${status}): ${fcmError}`);
      }

      return { token, ok: false, invalid, error: String(fcmError) };
    }
  }

  async sendToTokens(tokens, payload) {
    const resultados = [];
    const fila = [...new Set(tokens)];
    const limite = Math.max(1, this.concurrency);

    while (fila.length > 0) {
      const lote = fila.splice(0, limite);
      const parciais = await Promise.all(
        lote.map((t) => this.sendToToken(t, payload)),
      );
      resultados.push(...parciais);
    }

    return resultados;
  }
}

const fcm = new FcmSender(config, logger);

const MENSAGENS_REENGAJAMENTO = [
  // Competitivas e provocativas
  {
    title: "Vão ficar com seu loot?",
    body: "Enquanto você está fora, alguém está ficando mais forte. Vai deixar?"
  },
  {
    title: "Estão passando você",
    body: "A ilha não espera. Entre, evolua e volte para a disputa."
  },
  {
    title: "Seu rival agradece",
    body: "Cada dia longe é mais recurso para quem continua jogando."
  },
  {
    title: "A ilha ficou competitiva",
    body: "Tem jogador crescendo rápido por aí. Hora de responder."
  },
  {
    title: "Vai entregar o território?",
    body: "Espaço vazio sempre encontra um novo dono."
  },
  {
    title: "Você ficou para trás?",
    body: "Só existe um jeito de descobrir. Entre e confira."
  },
  {
    title: "A concorrência não dorme",
    body: "Mas tudo bem. Você ainda pode estragar o dia deles."
  },
  {
    title: "Seu lugar está em jogo",
    body: "Volte antes que alguém decida ocupar."
  },
  {
    title: "O servidor seguiu em frente",
    body: "Agora é sua vez de alcançar — ou ultrapassar — todo mundo."
  },
  {
    title: "Hora da revanche",
    body: "Você ainda tem contas para acertar nessa ilha."
  },

  // Humoradas e provocativas
  {
    title: "Seu machado sente saudades",
    body: "Ele anda dizendo que você não corta mais como antigamente."
  },
  {
    title: "As árvores estão tranquilas",
    body: "Até demais. Entre e resolva esse problema."
  },
  {
    title: "O loot não vem sozinho",
    body: "Já tentamos conversar com ele. Não funcionou."
  },
  {
    title: "Sua base pediu ajuda",
    body: "Ela não falou nada, mas o silêncio foi preocupante."
  },
  {
    title: "Você abandonou a ilha?",
    body: "Porque ela definitivamente não abandonou seus recursos."
  },
  {
    title: "Cinco minutinhos",
    body: "É assim que começa. Depois você percebe que construiu uma fortaleza."
  },
  {
    title: "Más notícias",
    body: "Os outros jogadores também aprenderam a coletar recursos."
  },
  {
    title: "Seu inventário está leve",
    body: "Uma situação triste, porém totalmente reversível."
  },
  {
    title: "Diagnóstico: pouco loot",
    body: "Tratamento recomendado: entrar no servidor imediatamente."
  },
  {
    title: "A ilha está suspeita",
    body: "Calma demais. Melhor entrar e causar um pouco."
  },

  // Importância e urgência leve
  {
    title: "Muita coisa pode mudar",
    body: "Alguns dias fazem diferença em um servidor de sobrevivência."
  },
  {
    title: "Proteja seu progresso",
    body: "Entre para revisar seus recursos, equipamentos e próximos passos."
  },
  {
    title: "Não perca o ritmo",
    body: "Uma visita rápida pode manter você perto dos jogadores mais fortes."
  },
  {
    title: "Seu próximo avanço começa agora",
    body: "Colete, melhore sua base e prepare-se para o que vier."
  },
  {
    title: "A disputa continua",
    body: "Volte para acompanhar o servidor e planejar sua próxima jogada."
  },
  {
    title: "Hora de conferir a base",
    body: "Veja o que falta e deixe tudo pronto para sua próxima batalha."
  },
  {
    title: "Seu progresso importa",
    body: "Entre, organize seus recursos e continue evoluindo."
  },
  {
    title: "Não deixe a vantagem escapar",
    body: "Alguns minutos hoje podem fazer diferença na próxima disputa."
  },

  // Descontraídas
  {
    title: "Dá uma passada na ilha",
    body: "Sem compromisso. Só você, alguns recursos e possíveis confusões."
  },
  {
    title: "Bora buscar loot?",
    body: "Uma coleta rápida nunca fez mal. Quase nunca."
  },
  {
    title: "Tem espaço na mochila",
    body: "E isso é praticamente um convite para entrar."
  },
  {
    title: "A base ainda está lá",
    body: "Provavelmente. Melhor dar uma olhada."
  },
  {
    title: "Partiu sobrevivência?",
    body: "Entre, pegue recursos e tente não virar recurso de alguém."
  },
  {
    title: "Só uma voltinha",
    body: "Confira a base, colete alguma coisa e provoque os vizinhos."
  },
  {
    title: "A ilha chamou",
    body: "Ela quer saber quando você vai voltar a causar problemas."
  },
  {
    title: "Hora de fazer barulho",
    body: "O servidor está calmo demais sem você."
  },

  // Foco direto na competição entre jogadores
  {
    title: "Quem manda nessa ilha?",
    body: "Entre e lembre os outros jogadores."
  },
  {
    title: "Eles estão ficando confiantes",
    body: "Talvez confiantes demais. Faça uma visita."
  },
  {
    title: "Tem gente querendo seu lugar",
    body: "Mostre que ele ainda tem dono."
  },
  {
    title: "Suba no ranking da sobrevivência",
    body: "Mais recursos, mais poder e menos espaço para os rivais."
  },
  {
    title: "Construa. Domine. Repita.",
    body: "Sua próxima disputa já pode começar."
  },
  {
    title: "Não facilite para eles",
    body: "Volte, evolua e obrigue seus rivais a trabalharem mais."
  },
  {
    title: "A ilha precisa de um problema",
    body: "Entre e seja esse problema."
  },
  {
    title: "O topo não fica vazio",
    body: "Ou você volta para disputar, ou alguém ocupa."
  },
  {
    title: "Seus rivais ganharam folga",
    body: "Já está na hora de acabar com isso."
  },
  {
    title: "Volte para a briga",
    body: "Recursos esperando, território disputado e rivais confortáveis demais."
  }
];

function registrarRotasPush(app, deps) {
  const {
    config,
    logger,
    pushStore,
    fcm,
    jwtAuth,
    serverAuth,
    rateLimiter,
  } = deps;

  const raidCooldownSegundos = config.push?.raidCooldownSeconds ?? 300;
  const limiter = rateLimiter ? rateLimiter.middleware() : (req, res, next) => next();

  // ── Cliente ───────────────────────────────────────────────────────────────

  app.post("/push/register", jwtAuth, limiter, (req, res) => {
    const { fcmToken, deviceId, platform, model, utcOffsetMinutes, language } = req.body;

    if (!fcmToken || typeof fcmToken !== "string" || fcmToken.length < 20) {
      return res.status(400).json({ ok: false, error: "Invalid fcmToken" });
    }

    const rec = pushStore.registerToken(req.playerId, {
      fcmToken,
      deviceId: deviceId || req.headers["x-device-id"] || null,
      platform,
      model,
      utcOffsetMinutes,
      language,
    });

    logger.info(
      `[Push] Token registrado: player=${req.playerId} platform=${rec.platform} model=${rec.model}`,
    );

    res.json({ ok: true });
  });

  app.post("/push/unregister", jwtAuth, (req, res) => {
    const { fcmToken } = req.body;

    if (fcmToken) {
      pushStore.removeToken(fcmToken);
    } else {
      pushStore.removeTokensOfPlayer(req.playerId);
    }

    logger.info(`[Push] Token removido: player=${req.playerId}`);
    res.json({ ok: true });
  });

  // ── Servidor de jogo ──────────────────────────────────────────────────────

  app.post("/push/activity", serverAuth, (req, res) => {
    const { playerIds } = req.body;

    if (!Array.isArray(playerIds)) {
      return res.status(400).json({ ok: false, error: "playerIds must be an array" });
    }

    pushStore.touchActivity(playerIds);
    res.json({ ok: true });
  });

  app.post("/push/raid-alert", serverAuth, async (req, res) => {
    const {
      serverId,
      serverName,
      playerIds,
      donoNome,
      atacanteNome,
      pecasAtingidas,
      algumaDestruida,
      posX,
      posY,
      posZ,
    } = req.body;

    if (!Array.isArray(playerIds) || playerIds.length === 0) {
      return res.status(400).json({ ok: false, error: "playerIds must be a non-empty array" });
    }

    if (playerIds.length > 64) {
      return res.status(400).json({ ok: false, error: "Too many playerIds" });
    }

    const agora = nowSeconds();
    const mapa = pushStore.getTokensForPlayers(playerIds);

    let enviados = 0;
    let semToken = 0;
    let emCooldown = 0;
    let ignoradosOnline = 0;

    const payload = montarPayloadRaid({
      serverName,
      donoNome,
      atacanteNome,
      pecasAtingidas,
      algumaDestruida,
      serverId,
      posX,
      posY,
      posZ,
    });

    const tokensParaEnviar = [];

    for (const playerId of playerIds) {
      const tokens = mapa.get(Number(playerId));
      if (!tokens || tokens.length === 0) {
        semToken++;
        continue;
      }

      let algumPassou = false;
      for (const t of tokens) {
        if (agora - (t.lastRaidPushAt || 0) < raidCooldownSegundos) {
          continue;
        }
        tokensParaEnviar.push(t.token);
        algumPassou = true;
      }

      if (!algumPassou) emCooldown++;
    }

    if (tokensParaEnviar.length === 0) {
      return res.json({ ok: true, enviados: 0, semToken, emCooldown });
    }

    const resultados = await fcm.sendToTokens(tokensParaEnviar, payload);

    for (const r of resultados) {
      if (r.ok) {
        enviados++;
        pushStore.markRaidPush(r.token);
      } else {
        logger.warn(
          `[Push] Falha no token ${String(r.token).slice(0, 12)}...: ` +
            `${r.error} (invalid=${!!r.invalid})`
        );
        if (r.invalid) pushStore.removeToken(r.token);
      }
    }

    logger.info(
      `[Push] Raid alert '${serverName || serverId}': ${enviados} enviado(s), ` +
        `${semToken} sem token, ${emCooldown} em cooldown, ${ignoradosOnline} online.`,
    );

    res.json({ ok: true, enviados, semToken, emCooldown });
  });

  app.get("/push/stats", serverAuth, (req, res) => {
    res.json({ ok: true, ...pushStore.getStats() });
  });
}

function montarPayloadRaid(info) {
  const {
    serverName,
    donoNome,
    atacanteNome,
    pecasAtingidas,
    algumaDestruida,
    serverId,
    posX,
    posY,
    posZ,
  } = info;

  const quem = atacanteNome ? atacanteNome : "Alguém";
  const alvo = donoNome ? `base de ${donoNome}` : "sua base";

  const title = algumaDestruida ? "⚠️ Sua base está caindo" : "⚠️ Sua base está sob ataque";

  let body;
  if (algumaDestruida) {
    body = `${quem} destruiu estruturas na ${alvo}.`;
  } else if (pecasAtingidas > 1) {
    body = `${quem} está atacando ${alvo} (${pecasAtingidas} estruturas atingidas).`;
  } else {
    body = `${quem} está atacando ${alvo}.`;
  }

  if (serverName) body += ` — ${serverName}`;

  return {
    title,
    body,
    channelId: "raid_alerts",
    priority: "high",
    // Mesma collapseKey = a notificação nova SUBSTITUI a anterior na bandeja,
    // em vez de empilhar 5 avisos do mesmo raid.
    collapseKey: `raid_${serverId || "srv"}`,
    tag: `raid_${serverId || "srv"}`,
    ttlSeconds: 900, // 15 min: alerta de raid velho não serve pra nada
    data: {
      tipo: "raid",
      serverId: serverId || "",
      posX: posX ?? 0,
      posY: posY ?? 0,
      posZ: posZ ?? 0,
      atacante: atacanteNome || "",
    },
  };
}

function iniciarJobsDePush(deps) {
  const { config, logger, pushStore, fcm } = deps;

  const opts = {
    intervaloMinutos: config.push?.reengagementIntervalMinutes ?? 60,
    maxPorRodada: config.push?.reengagementMaxPerRun ?? 200,
    inatividadeMinHoras: config.push?.reengagementInactiveHours ?? 24,
    inatividadeMaxDias: config.push?.reengagementMaxInactiveDays ?? 30,
    cooldownHoras: config.push?.reengagementCooldownHours ?? 48,
    horaLocalMin: config.push?.quietHoursEnd ?? 11,
    horaLocalMax: config.push?.quietHoursStart ?? 21,
    maxSemRetorno: config.push?.reengagementMaxStreak ?? 4,
    habilitado: config.push?.reengagementEnabled !== false,
  };

  if (!opts.habilitado) {
    logger.info("[Push] Reengajamento desabilitado por config.");
    return;
  }

  const rodar = async () => {
    try {
      const candidatos = pushStore
        .listCandidatosReengajamento(opts)
        .slice(0, opts.maxPorRodada);

      if (candidatos.length === 0) return;

      let enviados = 0;

      for (const c of candidatos) {
        const idx = (c.reengagementIndex || 0) % MENSAGENS_REENGAJAMENTO.length;
        const msg = MENSAGENS_REENGAJAMENTO[idx];

        const r = await fcm.sendToToken(c.token, {
          title: msg.title,
          body: msg.body,
          channelId: "novidades",
          priority: "normal",
          collapseKey: "reengajamento",
          tag: "reengajamento",
          ttlSeconds: 12 * 3600,
          data: { tipo: "reengajamento" },
        });

        if (r.ok) {
          pushStore.markReengagement(c.token, idx + 1);
          enviados++;
        } else if (r.invalid) {
          pushStore.removeToken(r.token);
        }
      }

      pushStore.flush();
      logger.info(
        `[Push] Reengajamento: ${enviados}/${candidatos.length} enviado(s).`,
      );
    } catch (e) {
      logger.error(`[Push] Job de reengajamento falhou: ${e.message}`);
    }
  };

  const intervalo = Math.max(5, opts.intervaloMinutos) * 60 * 1000;
  const timer = setInterval(rodar, intervalo);
  if (timer.unref) timer.unref();

  logger.info(
    `[Push] Job de reengajamento ativo (a cada ${opts.intervaloMinutos} min, ` +
      `inativos > ${opts.inatividadeMinHoras}h, janela local ${opts.horaLocalMin}h–${opts.horaLocalMax}h).`,
  );
}
//#endregion

const playWatcher = new PlayWatcher({
  config,
  logger,
  onNewVersion: ({ version, removidas }) => {
    logger.info(`[Play] nova versão ${version}${removidas.length ? ` · builds removidas: ${removidas.join(", ")}` : ""}`);
  },
});

const rouletteStore = new RouletteStore(authStore.db, { logger, skinCatalog });
registrarRotasRoleta(app, { logger, rouletteStore, jwtAuth, serverAuth, rateLimiter });

const { BundleStore, PromoStore, registrarRotasOfertas } = require("./ofertas");
const bundleStore = new BundleStore(authStore.db, { logger, skinCatalog });
const promoStore = new PromoStore(authStore.db, { logger, skinCatalog, bundleStore });
registrarRotasOfertas(app, { logger, bundleStore, promoStore, jwtAuth, rateLimiter });

registrarRotasAdmin(app, {
  config, logger, store, authStore, banStore, pushStore, fcm,
  shopStore, googleShop, skinCatalog, playWatcher,
  rateLimiter, encerrarAcesso, onCredited, rouletteStore, questStore, reportStore,
  bundleStore, promoStore,
});

// ===== BACKGROUND JOBS =====
function startBackgroundJobs() {
  setInterval(() => {
    const removed = store.cleanupExpiredServers();
    if (removed > 0) {
      logger.info(`Cleanup: removed ${removed} expired server(s)`);
    }
  }, 1200000);

  setInterval(() => {
    const removed = store.cleanupExpiredTokens();
    if (removed > 0) {
      logger.debug(`Cleanup: removed ${removed} expired token(s)`);
    }
  }, 60000);

  setInterval(() => {
    const cleaned = rateLimiter.cleanup();
    if (cleaned > 0) {
      logger.debug(`Cleanup: removed ${cleaned} rate limit entries`);
    }
  }, 60000);

  setInterval(() => {
    const removed = authStore.cleanupExpiredSessions();
    if (removed > 0) {
      logger.debug(`Cleanup: removed ${removed} expired session(s)`);
    }
  }, 120000);
  iniciarJobsDePush({ config, logger, pushStore, fcm });
  iniciarReconciliacao({ shopStore, logger, onCredited });
  playWatcher.start();
  logger.info("Background cleanup jobs started");
}
iniciarJobsDaLoja({ shopStore, logger });
iniciarJobsGooglePlay({ googleShop, logger, onCredited });

function encerrarAcesso(playerId) {
  pushStore.removeTokensOfPlayer(playerId);
  authStore.db.prepare(`DELETE FROM sessions WHERE playerId = ?`).run(Number(playerId));
}

async function reconcileOrderNow(orderId, { shopStore, logger, onCredited }) {
  const order = shopStore.getOrder(orderId);
  if (!order) return { ok: false, error: "pedido não encontrado" };

  const payment = order.paymentId
    ? { id: order.paymentId }
    : await findPaymentByOrderId(order.orderId);

  if (!payment?.id) {
    return { ok: true, found: false, status: order.status, msg: "nenhum pagamento no MP para este pedido" };
  }

  const result = await processPayment(payment.id, { shopStore, logger, onCredited });
  const fresh = shopStore.getOrder(orderId);
  return { ok: true, found: true, paymentId: payment.id, status: fresh.status, credited: !!fresh.creditedAt, result };
}

// Resumo de pedidos MP das últimas N horas + pedidos pendentes há muito tempo.
function relatorioPedidos(shopStore, horas = 24) {
  const desde = nowSeconds() - horas * 3600;

  const rows = shopStore.db
    .prepare(
      `SELECT status, COUNT(*) AS total, COALESCE(SUM(priceCents), 0) AS cents
       FROM dc_orders WHERE createdAt >= ?
       GROUP BY status ORDER BY total DESC`,
    )
    .all(desde);

  // "travado": pendente com paymentId (Pix gerado) e passou do prazo, ou em review
  const stuck = shopStore.db
    .prepare(
      `SELECT orderId, playerId, status, paymentId, createdAt,
              CAST((? - createdAt) / 3600 AS INTEGER) AS checkCount
       FROM dc_orders
       WHERE creditedAt IS NULL
         AND (status = 'review' OR (status IN ('pending','expired') AND paymentId IS NOT NULL AND expiresAt < ?))
         AND createdAt >= ?
       ORDER BY createdAt DESC LIMIT 50`,
    )
    .all(nowSeconds(), nowSeconds(), desde);

  return { rows, stuck };
}

// ===== ADMIN CONSOLE (stdin) =====
function startAdminConsole() {
  const readline = require("readline");
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: "admin> ",
  });

  const help = () => {
    console.log(`
Comandos disponíveis:
  ban <playerId> [motivo...]   Bane um player (device + hardware + ip)
  unban <playerId>             Remove o banimento de um player
  list [all]                   Lista bans ativos (ou todos com "all")
  find <playerId>              Mostra dispositivos/ips conhecidos do player
  findnick <nick>              Busca players pelo nome (parcial)
  players [limit] [offset]     Lista todos os players (paginado)
  help                         Mostra esta ajuda
`);
  };

  console.log("\n[ADMIN] Console pronto. Digite 'help' para comandos.\n");
  rl.prompt();

  rl.on("line", (line) => {
    const parts = line.trim().split(/\s+/);
    const cmd = (parts[0] || "").toLowerCase();

    try {
      switch (cmd) {
        case "": break;

        case "help":
          help();
          break;

        case "ban": {
          const playerId = parts[1];
          if (!playerId) { console.log("Uso: ban <playerId> [motivo]"); break; }
          const reason = parts.slice(2).join(" ") || "Banido pelo admin";
          const rec = banStore.banPlayer(playerId, reason, "console");
          encerrarAcesso(playerId, reason);
          console.log(`✓ Player ${playerId} banido.`);
          console.log(`  Motivo: ${reason}`);
          console.log(`  Devices: ${rec.deviceIds.length} | Hardware: ${rec.hardwareIds.length} | IPs: ${rec.ips.length}`);
          if (rec.deviceIds.length === 0 && rec.hardwareIds.length === 0) {
            console.log("  ⚠ Nenhum fingerprint conhecido — só bane por playerId. O player pode ter nunca logado nesta versão.");
          }
          break;
        }
        case "findnick": {
          const q = parts.slice(1).join(" ");
          if (!q) { console.log("Uso: findnick <nick>"); break; }
          const rows = authStore.findPlayersByName(q);
          if (rows.length === 0) { console.log(`Nenhum player com nick contendo "${q}".`); break; }
          console.log(`\n${rows.length} resultado(s) para "${q}":`);
          for (const p of rows) {
            const banned = banStore.isPlayerBanned(p.playerId) ? " [BANIDO]" : "";
            console.log(`  ${p.playerId} | ${p.playerName || "(sem nome)"} | ${p.accountType} | lvl ${p.level} | ${p.kills}K/${p.deaths}D${banned}`);
          }
          console.log("");
          break;
        }
        case "pedido": {
          const orderId = parts[1];
          if (!orderId) { console.log("Uso: pedido <orderId>"); break; }
          reconcileOrderNow(orderId, { shopStore, logger, onCredited })
            .then((r) => console.log(r));
          break;
        }

        case "play": {
          const s = playWatcher.status();
          console.log(`\n  track: ${s.track} | intervalo: ${s.intervalSeconds}s | rodando: ${s.running}`);
          console.log(`  versão atual: ${s.currentVersion}`);
          console.log(`  builds aceitas: ${s.allowedClientBuilds.join(", ")}`);
          console.log(`  último check: ${s.lastCheckAt ? new Date(s.lastCheckAt * 1000).toISOString() : "nunca"}`);
          if (s.lastError) console.log(`  ⚠ último erro: ${s.lastError}`);
          console.log("");
          break;
        }
        
        case "playcheck": {
          console.log("Verificando o Play agora...");
          playWatcher.check({ manual: true })
            .then((r) => console.log(r.changed ? `✓ atualizado para ${r.version}` : `sem mudança (${r.reason})`))
            .catch((e) => console.error("✗ erro:", e.message));
          break;
        }
        
        case "vendas": {
          const { rows, stuck } = relatorioPedidos(shopStore, parseInt(parts[1], 10) || 24);
          for (const r of rows) {
            console.log(`  ${r.status}: ${r.total} pedido(s) | R$ ${(r.cents / 100).toFixed(2)}`);
          }
          if (stuck.length > 0) {
            console.log(`\n  ⚠ ${stuck.length} pedido(s) travado(s):`);
            for (const s of stuck) console.log(`    ${s.orderId} | player ${s.playerId} | ${s.status} | ${s.checkCount} checagens`);
          }
          break;
        }
        case "players": {
          const limit = parseInt(parts[1], 10) || 50;
          const offset = parseInt(parts[2], 10) || 0;
          const { rows, total } = authStore.listAllPlayers(limit, offset);
          if (rows.length === 0) { console.log("Nenhum player encontrado."); break; }
          console.log(`\nPlayers ${offset + 1}-${offset + rows.length} de ${total}:`);
          for (const p of rows) {
            const banned = banStore.isPlayerBanned(p.playerId) ? " [BANIDO]" : "";
            const when = new Date(p.createdAt * 1000).toISOString().slice(0, 10);
            console.log(`  ${p.playerId} | ${p.playerName || "(sem nome)"} | ${p.accountType} | lvl ${p.level} | ${when}${banned}`);
          }
          if (offset + rows.length < total) {
            console.log(`  ... use: players ${limit} ${offset + limit}  (próxima página)`);
          }
          console.log("");
          break;
        }
        case "unban": {
          const playerId = parts[1];
          if (!playerId) { console.log("Uso: unban <playerId>"); break; }
          const count = banStore.unbanPlayer(playerId);
          console.log(count > 0
            ? `✓ Player ${playerId} desbanido (${count} ban(s) removido(s)).`
            : `Nenhum ban ativo encontrado para ${playerId}.`);
          break;
        }

        case "list": {
          const all = parts[1] === "all";
          const bans = banStore.listBans(!all);
          if (bans.length === 0) { console.log("Nenhum ban encontrado."); break; }
          console.log(`\n${bans.length} ban(s):`);
          for (const b of bans) {
            const status = b.active ? "ATIVO" : "inativo";
            const when = new Date(b.createdAt * 1000).toISOString();
            console.log(`  [${status}] player=${b.playerId} | ${b.reason} | devices=${b.deviceIds.length} ips=${b.ips.length} | ${when}`);
          }
          console.log("");
          break;
        }

        case "find": {
          const playerId = parts[1];
          if (!playerId) { console.log("Uso: find <playerId>"); break; }
          const fp = banStore.fingerprints.get(String(playerId));
          if (!fp) { console.log(`Nenhum fingerprint para ${playerId}.`); break; }
          console.log(`\nDispositivos de ${playerId}:`);
          for (const d of fp.devices) {
            console.log(`  - platform=${d.platform || "?"} model=${d.model || "?"}`);
            console.log(`    deviceId=${d.deviceId || "?"}`);
            console.log(`    hardwareId=${d.hardwareId || "?"}`);
            console.log(`    ip=${d.ip || "?"} | visto ${d.seenCount}x | último=${new Date(d.lastSeen * 1000).toISOString()}`);
          }
          const banned = banStore.isPlayerBanned(playerId);
          console.log(banned ? `  Status: BANIDO (${banned.reason})` : "  Status: livre");
          console.log("");
          break;
        }

        default:
          console.log(`Comando desconhecido: '${cmd}'. Digite 'help'.`);
      }
    } catch (e) {
      console.error("[ADMIN] Erro ao executar comando:", e.message);
    }

    rl.prompt();
  });

  rl.on("close", () => {
    logger.info("[ADMIN] Console encerrado.");
  });
}

// ===== START SERVER =====
const httpServer = http.createServer(app);
registrarRotasPush(app, {
  config,
  logger,
  pushStore,
  fcm,
  jwtAuth,
  serverAuth,
  rateLimiter
});

httpServer.listen(config.port, config.host, () => {
  logger.info("=".repeat(60));
  logger.info(`${config.serverName} started`);
  logger.info(`Listening on ${config.host}:${config.port}`);
  logger.info(`Public URL: ${config.publicBaseUrl}`);
  logger.info(`Log level: ${config.logLevel}`);
  logger.info(`Token TTL: ${config.tokenTTLSeconds}s`);
  logger.info(`Heartbeat TTL: ${config.heartbeatTTLSeconds}s`);
  logger.info(`Allowed client builds: ${config.allowedClientBuilds.join(", ")}`);
  logger.info(`Rate limit: ${config.rateLimit.maxRequests} req/${config.rateLimit.windowSeconds}s`);
  logger.info("=".repeat(60));

  startBackgroundJobs();
  startAdminConsole(); 
});

process.on("SIGTERM", () => {
  logger.info("SIGTERM received, shutting down gracefully");
  store.flush();
  pushStore.flush();   // ✅ NOVO
  process.exit(0);
});

process.on("SIGINT", () => {
  logger.info("SIGINT received, shutting down gracefully");
  store.flush();
  pushStore.flush();   // ✅ NOVO
  process.exit(0);
});