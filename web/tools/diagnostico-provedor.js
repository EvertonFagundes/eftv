/* ============================================================
   EFTV — diagnóstico do provedor para o navegador
   ------------------------------------------------------------
   Roda na sua rede (onde o provedor funciona) e responde:
   - a playlist baixa e é M3U?
   - o primeiro stream tem CORS para o domínio do PWA?
   - o stream funciona em HTTPS ou só em HTTP?
   - o proxy (Cloudflare Worker ou server.py) alcança a playlist
     e o stream?

   Nada é enviado ao backend. A URL e as credenciais nunca são
   impressas: só o host, o tipo e um resumo seguro.

   Uso (PowerShell):
     $env:IPTV_PLAYLIST_URL = "<url completa do provedor>"
     node web/tools/diagnostico-provedor.js
     node web/tools/diagnostico-provedor.js --proxy https://seu-worker.workers.dev
   ============================================================ */

"use strict";

const { createHash } = require("node:crypto");

const ORIGEM_PADRAO = "https://evertonfagundes.github.io";
const UA_PADRAO = "VLC/3.0.20 LibVLC/3.0.20";
const LIMITE_PADRAO = 2 * 1024 * 1024;

function lerArgs(argv) {
  const args = {};
  for (let i = 2; i < argv.length; i++) {
    const item = argv[i];
    if (item === "--help" || item === "-h") {
      args.help = true;
      continue;
    }
    if (!item.startsWith("--")) continue;
    const corpo = item.slice(2);
    const igual = corpo.indexOf("=");
    if (igual >= 0) {
      args[corpo.slice(0, igual)] = corpo.slice(igual + 1);
      continue;
    }
    const proximo = argv[i + 1];
    if (proximo && !proximo.startsWith("--")) {
      args[corpo] = proximo;
      i++;
    } else {
      args[corpo] = "";
    }
  }
  return args;
}

function uso() {
  console.log(
    [
      "EFTV — diagnóstico do provedor",
      "",
      "Uso:",
      "  $env:IPTV_PLAYLIST_URL = \"<url completa do provedor>\"",
      "  node web/tools/diagnostico-provedor.js",
      "  node web/tools/diagnostico-provedor.js --proxy https://seu-worker.workers.dev",
      "",
      "Opções:",
      "  --url <url>       URL da playlist (ou use IPTV_PLAYLIST_URL)",
      "  --proxy <url>     Proxy HTTPS opcional (Worker ou server.py)",
      "  --origin <url>    Origem do PWA (padrão: https://evertonfagundes.github.io)",
      "  --limit <bytes>   Amostra da playlist (padrão: 2 MiB)",
      "  --help            Mostra esta ajuda",
      "",
      "A URL completa e as credenciais não são impressas.",
    ].join("\n")
  );
}

function fingerprint(url) {
  return createHash("sha256").update(String(url || "")).digest("hex").slice(0, 12);
}

function mascararUrl(bruta) {
  try {
    const url = new URL(bruta);
    const partes = url.pathname.split("/").filter(Boolean);
    const caminho = partes
      .map((parte, indice) => {
        if (indice === 0) return parte;
        if (/\.(ts|m3u8|mpd|mp4|m4s|mkv|avi|mp3|aac|key)$/i.test(parte)) return parte;
        if (parte.length > 24 || /^[A-Za-z0-9_-]{12,}$/.test(parte)) return "***";
        return parte;
      })
      .join("/");
    return `${url.protocol}//${url.host}/${caminho}`;
  } catch {
    return "(url invalida)";
  }
}

function tipoStream(url) {
  const caminho = new URL(url).pathname.toLowerCase();
  if (caminho.endsWith(".m3u8") || caminho.endsWith(".m3u")) return "HLS";
  if (caminho.endsWith(".mpd")) return "DASH";
  if (caminho.endsWith(".ts")) return "MPEG-TS";
  if (caminho.endsWith(".mp4") || caminho.endsWith(".m4v")) return "MP4";
  if (caminho.endsWith(".mkv")) return "MKV";
  if (caminho.endsWith(".mp3") || caminho.endsWith(".aac")) return "Áudio";
  return "desconhecido";
}

function erroSeguro(erro) {
  const causa = erro && erro.cause && (erro.cause.code || erro.cause.name);
  return [erro && erro.name, causa].filter(Boolean).join(" / ") || "erro";
}

async function lerAmostra(resposta, limite) {
  if (!resposta.body) return Buffer.alloc(0);
  const leitor = resposta.body.getReader();
  const partes = [];
  let total = 0;
  try {
    while (total < limite) {
      const { value, done } = await leitor.read();
      if (done) break;
      const pedaco = Buffer.from(value);
      const restante = limite - total;
      partes.push(pedaco.subarray(0, restante));
      total += Math.min(pedaco.length, restante);
      if (pedaco.length >= restante) break;
    }
  } finally {
    await leitor.cancel().catch(() => {});
  }
  return Buffer.concat(partes);
}

async function buscarAmostra(url, { origem, limite, timeout = 30000, range = true }) {
  const headers = {
    "User-Agent": UA_PADRAO,
    Accept: "*/*",
    "Accept-Encoding": "identity",
    Origin: origem,
  };
  if (range) headers.Range = `bytes=0-${Math.max(0, limite - 1)}`;

  const resposta = await fetch(url, {
    headers,
    redirect: "follow",
    signal: AbortSignal.timeout(timeout),
  });
  const bytes = await lerAmostra(resposta, limite);
  return { resposta, bytes };
}

function corsDe(resposta) {
  return resposta.headers.get("access-control-allow-origin") || "";
}

async function testarPreflight(url, origem) {
  try {
    const resposta = await fetch(url, {
      method: "OPTIONS",
      headers: {
        Origin: origem,
        "Access-Control-Request-Method": "GET",
        "Access-Control-Request-Headers": "Range",
      },
      redirect: "follow",
      signal: AbortSignal.timeout(10000),
    });
    return corsDe(resposta);
  } catch {
    return "";
  }
}

function descreverCors(cors) {
  if (!cors) return "ausente";
  if (cors === "*") return "liberado (*)";
  return "liberado";
}

function extrairStreams(texto, limite = 20) {
  const vistos = new Set();
  const lista = [];
  for (const linha of texto.split(/\r?\n/)) {
    const limpa = linha.trim();
    if (!limpa || limpa.startsWith("#")) continue;
    if (!/^https?:\/\//i.test(limpa)) continue;
    if (vistos.has(limpa)) continue;
    vistos.add(limpa);
    lista.push(limpa);
    if (lista.length >= limite) break;
  }
  return lista;
}

function contarItens(texto) {
  return (texto.match(/#EXTINF/gi) || []).length;
}

function primeiroUriManifesto(texto, base) {
  for (const linha of texto.split(/\r?\n/)) {
    const limpa = linha.trim();
    if (!limpa || limpa.startsWith("#")) continue;
    try {
      return new URL(limpa, base).toString();
    } catch {
      continue;
    }
  }
  return "";
}

async function testarStream(url, origem, profundidade = 0) {
  const tipo = tipoStream(url);
  let dados;
  try {
    dados = await buscarAmostra(url, {
      origem,
      limite: tipo === "HLS" || tipo === "DASH" ? 512 * 1024 : 64 * 1024,
      timeout: 12000,
      range: true,
    });
  } catch (erro) {
    return { tipo, ok: false, erro: erroSeguro(erro), url };
  }

  const { resposta, bytes } = dados;
  const texto = bytes.toString("utf8");
  const cors = corsDe(resposta) || (await testarPreflight(url, origem));
  const resultado = {
    tipo,
    ok: resposta.ok,
    status: resposta.status,
    contentType: resposta.headers.get("content-type") || "",
    cors,
    bytes: bytes.length,
    url,
  };

  if ((tipo === "HLS" || tipo === "DASH") && profundidade < 2) {
    const proximo = primeiroUriManifesto(texto, url);
    if (proximo) {
      resultado.filho = await testarStream(proximo, origem, profundidade + 1);
    }
  }
  return resultado;
}

async function testarHttps(url, origem) {
  if (!/^http:\/\//i.test(url)) return { pulado: true };
  const https = url.replace(/^http:/i, "https:");
  try {
    const { resposta, bytes } = await buscarAmostra(https, {
      origem,
      limite: 64 * 1024,
      timeout: 8000,
      range: true,
    });
    return {
      ok: resposta.ok,
      status: resposta.status,
      contentType: resposta.headers.get("content-type") || "",
      cors: corsDe(resposta),
      bytes: bytes.length,
    };
  } catch (erro) {
    return { ok: false, erro: erroSeguro(erro) };
  }
}

async function testarProxy(proxy, playlistUrl, streamUrl, origem) {
  const base = String(proxy || "").replace(/\/+$/, "");
  if (!base) return null;

  const resultado = { base, status: null, playlist: null, stream: null };

  try {
    const resposta = await fetch(`${base}/api/status`, {
      headers: { Origin: origem, Accept: "application/json" },
      signal: AbortSignal.timeout(15000),
    });
    resultado.status = {
      ok: resposta.ok,
      http: resposta.status,
      corpo: await resposta.text(),
    };
  } catch (erro) {
    resultado.status = { ok: false, erro: erroSeguro(erro) };
  }

  try {
    const alvo = `${base}/api/playlist-remote?url=${encodeURIComponent(playlistUrl)}`;
    const { resposta, bytes } = await buscarAmostra(alvo, {
      origem,
      limite: 512 * 1024,
      timeout: 45000,
      range: false,
    });
    const texto = bytes.toString("utf8");
    resultado.playlist = {
      ok: resposta.ok,
      http: resposta.status,
      contentType: resposta.headers.get("content-type") || "",
      cors: corsDe(resposta),
      m3u: /^\s*#EXTM3U/i.test(texto),
      itens: contarItens(texto),
      bytes: bytes.length,
    };
  } catch (erro) {
    resultado.playlist = { ok: false, erro: erroSeguro(erro) };
  }

  if (streamUrl) {
    try {
      const alvo = `${base}/api/proxy?url=${encodeURIComponent(streamUrl)}`;
      const { resposta, bytes } = await buscarAmostra(alvo, {
        origem,
        limite: 128 * 1024,
        timeout: 15000,
        range: true,
      });
      const texto = bytes.toString("utf8");
      resultado.stream = {
        ok: resposta.ok,
        http: resposta.status,
        contentType: resposta.headers.get("content-type") || "",
        cors: corsDe(resposta),
        bytes: bytes.length,
        manifesto: /^\s*#EXTM3U/i.test(texto),
        reescrito: /\/api\/proxy\?/i.test(texto),
      };
    } catch (erro) {
      resultado.stream = { ok: false, erro: erroSeguro(erro) };
    }
  }

  return resultado;
}

function imprimirStream(rotulo, info, indentacao = "  ") {
  if (!info) return;
  if (info.pulado) {
    console.log(`${indentacao}${rotulo}: não se aplica (já é HTTPS)`);
    return;
  }
  if (info.erro) {
    console.log(`${indentacao}${rotulo}: falhou (${info.erro})`);
    return;
  }
  const partes = [
    info.ok ? `HTTP ${info.status}` : `HTTP ${info.status || "?"}`,
    `CORS ${descreverCors(info.cors)}`,
  ];
  if (info.contentType) partes.push(info.contentType.split(";")[0]);
  if (info.bytes) partes.push(`${info.bytes} bytes`);
  console.log(`${indentacao}${rotulo}: ${partes.join(" · ")}`);
  if (info.filho) imprimirStream("Próximo", info.filho, indentacao + "  ");
}

function recomendacao(playlist, stream, https, proxy) {
  const dicas = [];
  if (!playlist || !playlist.ok || !playlist.m3u) {
    dicas.push(
      "A playlist não baixou como M3U nesta rede. Confira a URL no painel do provedor e tente de novo."
    );
    return dicas;
  }
  if (!stream) {
    dicas.push("A playlist não trouxe nenhum stream na amostra; aumente --limit.");
    return dicas;
  }
  const corsAusente = !stream.cors || (stream.filho && !stream.filho.cors);
  const httpsFalhou = https && https.ok === false;
  if (corsAusente || httpsFalhou) {
    dicas.push(
      "O navegador não consegue tocar direto: falta CORS e/ou o stream é HTTP em página HTTPS."
    );
    if (proxy) {
      dicas.push(
        "Use o proxy HTTPS no PWA: Ajustes → Servidor/proxy → cole a URL do proxy → Testar."
      );
    } else {
      dicas.push(
        "Configure um proxy HTTPS (Cloudflare Worker em proxy/ ou server.py com túnel) e informe --proxy para validar."
      );
    }
  } else {
    dicas.push(
      "O stream respondeu com CORS e HTTPS; o PWA deve tocar direto. Se ainda falhar, o proxy é o próximo teste."
    );
  }
  if (proxy && proxy.playlist && !proxy.playlist.ok) {
    dicas.push(
      "O proxy não baixou a playlist. Confira ALLOWED_HOSTS no Worker e se o provedor bloqueia o IP do proxy."
    );
  }
  return dicas;
}

async function principal() {
  const args = lerArgs(process.argv);
  if (args.help) {
    uso();
    return;
  }

  const playlistUrl = String(args.url || process.env.IPTV_PLAYLIST_URL || "").trim();
  if (!playlistUrl) {
    uso();
    process.exitCode = 1;
    return;
  }

  const origem = String(args.origin || ORIGEM_PADRAO).replace(/\/+$/, "");
  const limite = Math.min(
    Math.max(Number(args.limit) || LIMITE_PADRAO, 64 * 1024),
    16 * 1024 * 1024
  );
  const proxy = String(args.proxy || "").trim();

  console.log("EFTV — diagnóstico do provedor");
  console.log(`URL fingerprint: ${fingerprint(playlistUrl)}`);
  console.log(`Origem testada: ${origem}`);
  console.log("");

  let playlist;
  try {
    const { resposta, bytes } = await buscarAmostra(playlistUrl, {
      origem,
      limite,
      timeout: 45000,
      range: true,
    });
    const texto = bytes.toString("utf8");
    playlist = {
      ok: resposta.ok,
      status: resposta.status,
      contentType: resposta.headers.get("content-type") || "",
      cors: corsDe(resposta) || (await testarPreflight(playlistUrl, origem)),
      m3u: /^\s*#EXTM3U/i.test(texto),
      itens: contarItens(texto),
      bytes: bytes.length,
      streams: extrairStreams(texto),
    };
  } catch (erro) {
    playlist = { ok: false, erro: erroSeguro(erro) };
  }

  if (playlist.erro) {
    console.log(`Playlist direta: falhou (${playlist.erro})`);
    console.log("");
    console.log("Recomendação: confira a URL e a rede; nada foi enviado ao backend.");
    process.exitCode = 2;
    return;
  }

  console.log(
    `Playlist direta: ${playlist.ok ? "OK" : "HTTP " + playlist.status} · ` +
      `${playlist.bytes} bytes na amostra · ${playlist.itens} #EXTINF · ` +
      `CORS ${descreverCors(playlist.cors)}`
  );
  console.log(`  ${mascararUrl(playlistUrl)} · ${playlist.contentType.split(";")[0] || "sem content-type"}`);

  if (!playlist.m3u) {
    console.log("");
    console.log("A resposta não começa com #EXTM3U. O provedor devolveu HTML ou outro conteúdo.");
    console.log("Recomendação: corrija IPTV_PLAYLIST_URL no painel do provedor/Render.");
    process.exitCode = 2;
    return;
  }

  const primeiro = playlist.streams[0] || "";
  let stream = null;
  let https = null;
  if (primeiro) {
    console.log("");
    console.log(`Primeiro stream: ${tipoStream(primeiro)} · ${mascararUrl(primeiro)}`);
    stream = await testarStream(primeiro, origem);
    imprimirStream("Direto", stream);
    https = await testarHttps(primeiro, origem);
    imprimirStream("HTTPS alternativo", https);
  } else {
    console.log("");
    console.log("Nenhum stream encontrado na amostra da playlist.");
  }

  let proxyInfo = null;
  if (proxy) {
    console.log("");
    console.log(`Proxy: ${proxy}`);
    proxyInfo = await testarProxy(proxy, playlistUrl, primeiro, origem);
    if (proxyInfo.status) {
      console.log(
        `  /api/status: ${proxyInfo.status.ok ? "OK" : "falhou"} ` +
          `(${proxyInfo.status.http || proxyInfo.status.erro || "?"})`
      );
    }
    if (proxyInfo.playlist) {
      const p = proxyInfo.playlist;
      console.log(
        `  Playlist: ${p.ok ? "OK" : "falhou"} · HTTP ${p.http || "?"} · ` +
          `${p.bytes || 0} bytes · ${p.itens || 0} #EXTINF · ` +
          `M3U ${p.m3u ? "sim" : "não"} · CORS ${descreverCors(p.cors)}` +
          (p.erro ? ` · ${p.erro}` : "")
      );
    }
    if (proxyInfo.stream) {
      const s = proxyInfo.stream;
      console.log(
        `  Stream: ${s.ok ? "OK" : "falhou"} · HTTP ${s.http || "?"} · ` +
          `${s.contentType || "sem tipo"} · ${s.bytes || 0} bytes · ` +
          `manifesto ${s.manifesto ? "sim" : "não"} · ` +
          `reescrito ${s.reescrito ? "sim" : "não"}` +
          (s.erro ? ` · ${s.erro}` : "")
      );
    }
  }

  console.log("");
  console.log("Recomendação:");
  for (const dica of recomendacao(playlist, stream, https, proxyInfo)) {
    console.log(`- ${dica}`);
  }
  if (!proxy) {
    console.log(
      "- Para validar o proxy: node web/tools/diagnostico-provedor.js --proxy https://seu-worker.workers.dev"
    );
  }
}

principal().catch((erro) => {
  console.error(`Falha inesperada: ${erroSeguro(erro)}`);
  process.exitCode = 2;
});
