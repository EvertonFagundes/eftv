"use strict";
/* Proxy de teste: serve o app novo do disco e usa a API do celular.
 * /api/catalogo-leve.json?tipo=... é dividido aqui (simula o server.py novo)
 * para validar o cliente com o catálogo REAL do celular sem atualizar o celular. */
const http = require("http");
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");

const RAIZ = path.resolve(__dirname, "..", "..");
const PHONE = process.env.EFTV_PHONE || "http://192.168.3.15:8124";
const PORTA = Number(process.env.EFTV_PROXY_PORTA || 8127);
const TIPOS = ["canal", "filme", "serie"];
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

let completo = null;
let carregando = null;

async function pegarCompleto() {
  if (completo) return completo;
  if (!carregando) {
    carregando = fetch(PHONE + "/api/catalogo-leve.json")
      .then((r) => r.json())
      .then((d) => {
        completo = d;
        carregando = null;
        console.log("catálogo real carregado:", d.canais.length, "cards");
        return d;
      });
  }
  return carregando;
}

http
  .createServer(async (req, res) => {
    const u = new URL(req.url, "http://localhost");
    try {
      if (u.pathname === "/api/catalogo-leve.json" && req.method === "GET") {
        const d = await pegarCompleto();
        const tipo = u.searchParams.get("tipo");
        let corpo;
        if (tipo && TIPOS.includes(tipo)) {
          const canais = d.canais.filter((c) => c.tipo === tipo);
          corpo = {
            ok: true,
            parcial: true,
            tipo,
            total: d.canais.length,
            playlists: d.playlists,
            categorias: d.categorias || [],
            canais,
          };
        } else {
          corpo = d;
        }
        const buf = Buffer.from(JSON.stringify(corpo));
        const aceitaGzip = /gzip/.test(String(req.headers["accept-encoding"] || ""));
        const saida = aceitaGzip ? zlib.gzipSync(buf) : buf;
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          ...(aceitaGzip ? { "Content-Encoding": "gzip" } : {}),
          "Content-Length": saida.length,
          "Cache-Control": "no-store",
        });
        res.end(saida);
        return;
      }
      if (u.pathname.startsWith("/api/")) {
        const partes = [];
        for await (const pedaco of req) partes.push(pedaco);
        const corpo = partes.length ? Buffer.concat(partes) : undefined;
        const cabecalhos = {};
        for (const [k, v] of Object.entries(req.headers)) {
          if (!["host", "connection", "content-length", "accept-encoding"].includes(k)) cabecalhos[k] = v;
        }
        const r = await fetch(PHONE + req.url, {
          method: req.method,
          headers: cabecalhos,
          body: req.method === "GET" || req.method === "HEAD" ? undefined : corpo,
          redirect: "manual",
        });
        // Transmite em streaming: vídeos (mp4) podem ter GBs e o range pedido
        // pelo navegador é aberto; bufferizar tudo travava o player.
        const saidaCab = {};
        for (const [k, v] of r.headers) {
          if (!["content-encoding", "transfer-encoding", "connection"].includes(k)) saidaCab[k] = v;
        }
        res.writeHead(r.status, saidaCab);
        if (req.method === "HEAD" || !r.body) {
          res.end();
          return;
        }
        const { Readable } = require("stream");
        const fluxo = Readable.fromWeb(r.body);
        fluxo.on("error", () => res.destroy());
        res.on("close", () => fluxo.destroy());
        fluxo.pipe(res);
        return;
      }
      let p = decodeURIComponent(u.pathname);
      if (p === "/") p = "/index.html";
      const arq = path.normalize(path.join(RAIZ, p));
      if (!arq.startsWith(RAIZ)) {
        res.writeHead(403);
        res.end();
        return;
      }
      fs.readFile(arq, (erro, dados) => {
        if (erro) {
          res.writeHead(404, { "Content-Type": "text/plain" });
          res.end("404");
          return;
        }
        res.writeHead(200, {
          "Content-Type": MIME[path.extname(arq).toLowerCase()] || "application/octet-stream",
          "Cache-Control": "no-store",
        });
        res.end(dados);
      });
    } catch (e) {
      res.writeHead(502, { "Content-Type": "text/plain" });
      res.end("proxy erro: " + e.message);
    }
  })
  .listen(PORTA, "127.0.0.1", () => console.log("proxy-real em http://127.0.0.1:" + PORTA));
