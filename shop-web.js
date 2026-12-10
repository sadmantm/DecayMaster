// ============================================================================
// shop-web.js — Compra de DC Coin pelo SITE (decaysurvival.com.br)
//
// O site não fala com o Mercado Pago sozinho: ele chama estas rotas
// servidor-a-servidor (header X-Web-Shop-Key) e o master cria o pedido na
// mesma tabela dc_orders da loja do jogo. Pagamento, webhook
// (/webhooks/mercadopago), reconciliação e crédito são os MESMOS da loja do
// jogo (shop-dc.js). Nada passa pela Play Store.
//
// Diferenças em relação à loja do jogo:
//   - pedido com prefixo "web_" (orderId)
//   - preço com desconto (padrão 10%) gravado em priceCents do pedido, então o
//     anti-fraude de valor (processPayment) compara com o preço com desconto
//   - o jogador é identificado pelo nome ou ID (não há sessão do jogo no site)
//   - back_urls voltam para o site, não para o jogo
//
// Configuração (master):
//   .env                 WEB_SHOP_KEY=<segredo compartilhado com o site>
//   master.config.json   "webShop": { "discountPercent": 10 }   (opcional)
//
// Uso no app.js:
//   const { registrarRotasLojaWeb } = require("./shop-web");
//   registrarRotasLojaWeb(app, { config, logger, shopStore, onCredited, isBanned });
// ============================================================================

require("dotenv").config();

const crypto = require("crypto");
const {
  processPayment,
  findPaymentByOrderId,
  mpRequest,
  mpDate,
  DC_PACKAGES,
} = require("./shop-dc");

const ORDER_ID_RE = /^web_\d+_\d+_[a-f0-9]{8}$/;

function nowSeconds() {
  return Math.floor(Date.now() / 1000);
}

function brl(cents) {
  return `R$ ${(cents / 100).toFixed(2).replace(".", ",")}`;
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function registrarRotasLojaWeb(app, deps) {
  const { config, logger, shopStore, onCredited, isBanned = () => false } = deps;

  const key = process.env.WEB_SHOP_KEY || config.webShop?.key || "";
  const discountPercent = Math.min(
    90,
    Math.max(0, Number(config.webShop?.discountPercent ?? 10)),
  );
  const masterBaseUrl = String(config.publicBaseUrl || "").replace(/\/+$/, "");

  if (!key) {
    logger.warn("[WebShop] WEB_SHOP_KEY ausente — loja do site desativada");
  }

  const db = shopStore.db;
  const stmts = {
    byId: db.prepare(`SELECT playerId, playerName, level FROM accounts WHERE playerId = ?`),
    byName: db.prepare(
      `SELECT playerId, playerName, level FROM accounts WHERE playerName = ? COLLATE NOCASE`,
    ),
  };

  // ── Catálogo com desconto (fonte da verdade: DC_PACKAGES do shop-dc) ──────
  function webPackage(p) {
    const webPriceCents = Math.round((p.priceCents * (100 - discountPercent)) / 100);
    return { ...p, priceCents: webPriceCents, originalPriceCents: p.priceCents };
  }

  function webPackageToPublic(p) {
    const w = webPackage(p);
    return {
      packageId: w.packageId,
      amountDC: w.amountDC,
      bonusDC: w.bonusDC,
      totalDC: w.amountDC + w.bonusDC,
      currency: "BRL",
      priceCents: w.priceCents,
      priceLabel: brl(w.priceCents),
      originalPriceCents: w.originalPriceCents,
      originalPriceLabel: brl(w.originalPriceCents),
      discountPercent,
    };
  }

  function findPlayer(query) {
    const q = String(query || "").trim().replace(/^#/, "");
    if (!q || q.length > 32) return null;
    const row = /^\d+$/.test(q) ? stmts.byId.get(Number(q)) : stmts.byName.get(q);
    return row || null;
  }

  function publicPlayer(row) {
    return {
      playerId: row.playerId,
      playerName: row.playerName || `Jogador #${row.playerId}`,
      level: row.level || 1,
    };
  }

  // ── Autenticação servidor-a-servidor ──────────────────────────────────────
  function webShopAuth(req, res, next) {
    if (!key) return res.status(503).json({ ok: false, error: "Loja do site desativada" });
    const got = req.headers["x-web-shop-key"];
    if (!got || !safeEqual(got, key)) {
      logger.warn(`[WebShop] Chave inválida de ${req.ip}`);
      return res.status(401).json({ ok: false, error: "Não autorizado" });
    }
    next();
  }

  // ── Catálogo ──────────────────────────────────────────────────────────────
  app.get("/web/shop/packages", webShopAuth, (req, res) => {
    res.json({
      ok: true,
      currency: "BRL",
      discountPercent,
      packages: DC_PACKAGES.map(webPackageToPublic),
    });
  });

  // ── Busca o jogador pelo nome ou ID (confirmação antes de pagar) ──────────
  app.post("/web/shop/player", webShopAuth, (req, res) => {
    const row = findPlayer(req.body?.query);
    if (!row || isBanned(row.playerId)) {
      return res.status(404).json({ ok: false, error: "Jogador não encontrado" });
    }
    res.json({ ok: true, player: publicPlayer(row) });
  });

  // ── Cria o pedido e a preferência do Mercado Pago ─────────────────────────
  app.post("/web/shop/checkout", webShopAuth, async (req, res) => {
    const { playerId, packageId, returnUrl } = req.body || {};

    const base = DC_PACKAGES.find((p) => p.packageId === packageId);
    if (!base) return res.status(404).json({ ok: false, error: "Pacote não encontrado" });

    const row = Number.isInteger(playerId) ? stmts.byId.get(playerId) : null;
    if (!row || isBanned(row.playerId)) {
      return res.status(404).json({ ok: false, error: "Jogador não encontrado" });
    }

    let back = null;
    try {
      const u = new URL(String(returnUrl || ""));
      if (u.protocol === "https:" || u.protocol === "http:") back = u;
    } catch {
      /* sem returnUrl válido: segue sem back_urls */
    }

    const pkg = webPackage(base);
    const total = pkg.amountDC + pkg.bonusDC;
    let order;

    try {
      order = shopStore.createOrder(row.playerId, pkg, { prefix: "web" });

      const backUrl = (r) => {
        const u = new URL(back.href);
        u.searchParams.set("order", order.orderId);
        u.searchParams.set("r", r);
        return u.href;
      };

      const pref = await mpRequest("/checkout/preferences", {
        method: "POST",
        idempotencyKey: order.orderId,
        body: {
          items: [
            {
              id: pkg.packageId,
              title: `${total} DC Coin`,
              description: `${total} DC Coin para ${row.playerName || `#${row.playerId}`} (site, -${discountPercent}%)`,
              category_id: "virtual_goods",
              quantity: 1,
              currency_id: "BRL",
              unit_price: pkg.priceCents / 100,
            },
          ],
          external_reference: order.orderId,
          notification_url: `${masterBaseUrl}/webhooks/mercadopago`,
          ...(back && {
            back_urls: {
              success: backUrl("success"),
              pending: backUrl("pending"),
              failure: backUrl("failure"),
            },
            // MP só aceita auto_return com back_urls https.
            ...(back.protocol === "https:" && { auto_return: "approved" }),
          }),
          statement_descriptor: "DCGAME",
          binary_mode: false,
          expires: true,
          expiration_date_from: mpDate(order.createdAt * 1000),
          expiration_date_to: mpDate(order.expiresAt * 1000),
          metadata: {
            player_id: order.playerId,
            order_id: order.orderId,
            package_id: pkg.packageId,
            channel: "web",
          },
        },
      });

      shopStore.attachPreference(order.orderId, pref.id, pref.init_point);

      logger.info(
        `[WebShop] Checkout criado: player ${row.playerId} | ${pkg.packageId} | ${brl(pkg.priceCents)} (de ${brl(pkg.originalPriceCents)}) | ${order.orderId}`,
      );

      res.json({
        ok: true,
        orderId: order.orderId,
        initPoint: pref.init_point,
        expiresAt: order.expiresAt,
        totalDC: total,
        priceCents: pkg.priceCents,
        player: publicPlayer(row),
      });
    } catch (error) {
      if (order) shopStore.markFailed(order.orderId, "failed", "preference_error");
      logger.error("[WebShop] Falha ao criar preferência:", error.message);
      res.status(502).json({ ok: false, error: "Não foi possível iniciar o pagamento" });
    }
  });

  // ── Status do pedido (o site faz polling na volta do checkout) ────────────
  app.get("/web/shop/orders/:orderId", webShopAuth, async (req, res) => {
    const { orderId } = req.params;
    if (!ORDER_ID_RE.test(orderId)) {
      return res.status(404).json({ ok: false, error: "Pedido não encontrado" });
    }

    const order = shopStore.getOrder(orderId);
    if (!order) return res.status(404).json({ ok: false, error: "Pedido não encontrado" });

    // Mesma rede de segurança da loja do jogo: se o webhook não chegou,
    // consulta o MP direto.
    if (!order.creditedAt && (order.status === "pending" || order.status === "expired")) {
      try {
        const payment = order.paymentId
          ? { id: order.paymentId }
          : await findPaymentByOrderId(order.orderId);
        if (payment?.id) await processPayment(payment.id, { shopStore, logger, onCredited });
      } catch (error) {
        logger.warn(`[WebShop] Reconciliação falhou para ${orderId}: ${error.message}`);
      }
    }

    const fresh = shopStore.getOrder(orderId);
    const player = stmts.byId.get(fresh.playerId);

    res.json({
      ok: true,
      order: {
        orderId: fresh.orderId,
        packageId: fresh.packageId,
        status: fresh.status,
        credited: !!fresh.creditedAt,
        totalDC: fresh.amountDC + fresh.bonusDC,
        priceCents: fresh.priceCents,
        paymentMethod: fresh.paymentMethod,
        expiresAt: fresh.expiresAt,
        expired: fresh.status === "pending" && fresh.expiresAt < nowSeconds(),
        playerName: player?.playerName || `Jogador #${fresh.playerId}`,
      },
    });
  });

  // ── Pedidos do site para o painel admin do site ───────────────────────────
  app.get("/web/shop/admin/orders", webShopAuth, (req, res) => {
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 100));
    const orders = db
      .prepare(
        `SELECT o.orderId, o.playerId, a.playerName, o.packageId, o.amountDC, o.bonusDC,
                o.priceCents, o.status, o.paymentMethod, o.createdAt, o.creditedAt
         FROM dc_orders o LEFT JOIN accounts a ON a.playerId = o.playerId
         WHERE o.orderId LIKE 'web\\_%' ESCAPE '\\'
         ORDER BY o.createdAt DESC LIMIT ?`,
      )
      .all(limit);

    const totals = db
      .prepare(
        `SELECT COUNT(*) n, COALESCE(SUM(priceCents),0) cents,
                COALESCE(SUM(amountDC + bonusDC),0) dc
         FROM dc_orders
         WHERE orderId LIKE 'web\\_%' ESCAPE '\\' AND status = 'approved'`,
      )
      .get();

    res.json({ ok: true, discountPercent, totals, orders });
  });

  logger.info(`[WebShop] Rotas da loja do site registradas (desconto ${discountPercent}%)`);
}

module.exports = { registrarRotasLojaWeb };
