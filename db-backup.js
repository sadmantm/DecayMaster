// ============================================================================
// db-backup.js - Snapshot do accounts.db a cada compra de DC Coin
//
// Cada crédito de compra chama dbBackup.request(ref). O backup usa a API de
// backup online do SQLite (consistente mesmo com WAL e escrita concorrente),
// comprime em gzip e grava em data/backups/accounts-<data>_<ref>.db.gz.
// O nome de cada arquivo pronto é anexado a data/backups/index.log, que o
// script de sincronização do PC (SSH/backup-sync.sh) acompanha via `tail -F`
// para baixar o backup assim que ele existe.
//
// Só os `keep` backups mais recentes ficam na VPS (o disco é pequeno); a cópia
// definitiva fica no PC.
// ============================================================================

const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const { pipeline } = require("stream/promises");

function pad(n) {
  return String(n).padStart(2, "0");
}

function stamp(d = new Date()) {
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_` +
    `${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`
  );
}

class DbBackup {
  /**
   * @param {import("better-sqlite3").Database} db
   * @param {object} logger
   * @param {{dir?: string, keep?: number, enabled?: boolean}} [opts]
   */
  constructor(db, logger, opts = {}) {
    this.db = db;
    this.logger = logger;
    this.enabled = opts.enabled !== false;
    this.dir = opts.dir || path.join(process.cwd(), "data", "backups");
    this.keep = Math.max(1, Number(opts.keep) || 10);
    this.indexPath = path.join(this.dir, "index.log");
    this.running = false;
    this.pendingRefs = [];
    if (this.enabled) fs.mkdirSync(this.dir, { recursive: true });
  }

  /** Agenda um backup. Pedidos que chegam durante um backup viram um único backup seguinte. */
  request(ref) {
    if (!this.enabled) return;
    this.pendingRefs.push(String(ref || "manual"));
    if (!this.running) this._drain();
  }

  async _drain() {
    this.running = true;
    try {
      while (this.pendingRefs.length) {
        const refs = this.pendingRefs.splice(0);
        try {
          await this._run(refs);
        } catch (err) {
          this.logger.error(`[Backup] Falha ao gerar backup (${refs.join(",")}): ${err.message}`);
        }
      }
    } finally {
      this.running = false;
    }
  }

  async _run(refs) {
    const ref = refs[refs.length - 1].replace(/[^A-Za-z0-9_-]/g, "").slice(0, 40) || "ref";
    const name = `accounts-${stamp()}_${ref}${refs.length > 1 ? `+${refs.length - 1}` : ""}.db.gz`;
    const rawTmp = path.join(this.dir, `.${name}.raw.tmp`);
    const gzTmp = path.join(this.dir, `.${name}.tmp`);
    const finalPath = path.join(this.dir, name);
    const t0 = Date.now();

    try {
      await this.db.backup(rawTmp);
      await pipeline(
        fs.createReadStream(rawTmp),
        zlib.createGzip({ level: 6 }),
        fs.createWriteStream(gzTmp, { mode: 0o644 }),
      );
      fs.renameSync(gzTmp, finalPath);
    } finally {
      fs.rmSync(rawTmp, { force: true });
      fs.rmSync(gzTmp, { force: true });
    }

    fs.appendFileSync(this.indexPath, name + "\n");
    const size = (fs.statSync(finalPath).size / 1048576).toFixed(1);
    this.logger.info(`[Backup] ${name} (${size} MB, ${Date.now() - t0} ms) refs=${refs.join(",")}`);
    this._prune();
  }

  _prune() {
    const files = fs
      .readdirSync(this.dir)
      .filter((f) => f.startsWith("accounts-") && f.endsWith(".db.gz"))
      .sort(); // nome começa com data ISO, então ordem alfabética = cronológica
    for (const f of files.slice(0, Math.max(0, files.length - this.keep))) {
      fs.rmSync(path.join(this.dir, f), { force: true });
    }
    // index.log só precisa das últimas linhas (o sync usa tail)
    try {
      const lines = fs.readFileSync(this.indexPath, "utf8").split("\n").filter(Boolean);
      if (lines.length > 500) fs.writeFileSync(this.indexPath, lines.slice(-100).join("\n") + "\n");
    } catch {}
  }
}

module.exports = { DbBackup };
