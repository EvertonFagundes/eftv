#!/usr/bin/env node
/* Exporta a playlist M3U para arquivos legíveis (CSV/JSON).

   Serve para guardar o catálogo antes de a assinatura do provedor vencer:
   nomes, grupos, categorias, capas, temporadas/episódios e URLs.

   Uso (na raiz do repositório):
     node web/tools/exportar-playlist.js --file "C:\caminho\lista.m3u"
     node web/tools/exportar-playlist.js --url "http://provedor/get.php?..."
     $env:IPTV_PLAYLIST_URL="http://..."; node web/tools/exportar-playlist.js

   Opções:
     --out <pasta>       pasta de saída (padrão: backup-playlist-AAAA-MM-DD)
     --sem-urls          não grava URLs nem headers (arquivo seguro para compartilhar)
     --sem-m3u           não grava a cópia integral da playlist
     --json              também grava catalogo.json
     --encoding <nome>   utf8 (padrão) ou latin1, para arquivos antigos
     --user-agent <ua>   User-Agent do download (padrão: VLC)
     --referer <url>     Referer do download, se o provedor exigir

   Aviso: a M3U e os CSVs com URL contêm usuário/senha do provedor.
   Guarde-os em local privado e nunca versione no Git.
*/
"use strict";

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const crypto = require("crypto");

const RAIZ = path.resolve(__dirname, "..", "..");
const ARQUIVO_PARSER = path.join(RAIZ, "web", "app", "assets", "js", "playlist.js");
const UA_PADRAO = "VLC/3.0.20 LibVLC/3.0.20";

function carregarParser() {
  const codigo = fs.readFileSync(ARQUIVO_PARSER, "utf8");
  const sandbox = { window: {}, console, TextDecoder };
  vm.runInNewContext(codigo, sandbox, { filename: ARQUIVO_PARSER });
  return sandbox.window.EFTV_PLAYLIST;
}

function lerArgumentos(argv) {
  const opcoes = {
    file: "",
    url: process.env.IPTV_PLAYLIST_URL || "",
    out: "",
    semUrls: false,
    semM3u: false,
    json: false,
    ajuda: false,
    encoding: "utf8",
    userAgent: process.env.IPTV_PLAYLIST_USER_AGENT || UA_PADRAO,
    referer: process.env.IPTV_PLAYLIST_REFERER || "",
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const proximo = () => {
      const valor = argv[i + 1];
      if (!valor || valor.startsWith("--")) {
        throw new Error(`Faltou o valor de ${arg}`);
      }
      i += 1;
      return valor;
    };
    switch (arg) {
      case "--file":
        opcoes.file = proximo();
        break;
      case "--url":
        opcoes.url = proximo();
        break;
      case "--out":
        opcoes.out = proximo();
        break;
      case "--encoding":
        opcoes.encoding = proximo().toLowerCase();
        break;
      case "--user-agent":
        opcoes.userAgent = proximo();
        break;
      case "--referer":
        opcoes.referer = proximo();
        break;
      case "--sem-urls":
        opcoes.semUrls = true;
        break;
      case "--sem-m3u":
        opcoes.semM3u = true;
        break;
      case "--json":
        opcoes.json = true;
        break;
      case "--help":
      case "-h":
        opcoes.ajuda = true;
        break;
      default:
        throw new Error(`Opção desconhecida: ${arg}`);
    }
  }
  return opcoes;
}

function mostrarAjuda() {
  console.log(`Uso:
  node web/tools/exportar-playlist.js --file lista.m3u [--out pasta]
  node web/tools/exportar-playlist.js --url "http://..." [--out pasta]
  $env:IPTV_PLAYLIST_URL="http://..."; node web/tools/exportar-playlist.js

Opções:
  --out <pasta>       pasta de saída (padrão: backup-playlist-AAAA-MM-DD)
  --sem-urls          não grava URLs nem headers (seguro para compartilhar)
  --sem-m3u           não grava a cópia integral da playlist
  --json              também grava catalogo.json
  --encoding <nome>   utf8 (padrão) ou latin1
  --user-agent <ua>   User-Agent do download (padrão: VLC)
  --referer <url>     Referer do download, se o provedor exigir`);
}

async function baixar(url, opcoes) {
  const headers = {
    "User-Agent": opcoes.userAgent,
    Accept: "*/*",
  };
  if (opcoes.referer) headers.Referer = opcoes.referer;

  const resposta = await fetch(url, {
    headers,
    redirect: "follow",
    signal: AbortSignal.timeout(300000),
  });
  if (!resposta.ok) {
    throw new Error(`O provedor respondeu HTTP ${resposta.status}`);
  }
  if (!resposta.body) {
    return Buffer.from(await resposta.arrayBuffer());
  }

  const leitor = resposta.body.getReader();
  const partes = [];
  let recebido = 0;
  let ultimoAviso = 0;
  for (;;) {
    const { done, value } = await leitor.read();
    if (done) break;
    const parte = Buffer.from(value);
    partes.push(parte);
    recebido += parte.length;
    if (recebido - ultimoAviso >= 5 * 1024 * 1024) {
      process.stdout.write(`\rBaixando... ${(recebido / 1048576).toFixed(1)} MB`);
      ultimoAviso = recebido;
    }
  }
  if (recebido >= 5 * 1024 * 1024) process.stdout.write("\n");
  return Buffer.concat(partes);
}

function csvCell(valor) {
  const texto = valor == null ? "" : String(valor);
  return /[",\r\n]/.test(texto) ? `"${texto.replace(/"/g, '""')}"` : texto;
}

function escreverCsv(caminho, cabecalho, linhas) {
  const fd = fs.openSync(caminho, "w");
  try {
    fs.writeSync(fd, "\uFEFF" + cabecalho.map(csvCell).join(",") + "\r\n");
    const lote = [];
    for (const linha of linhas) {
      lote.push(linha.map(csvCell).join(",") + "\r\n");
      if (lote.length >= 1000) {
        fs.writeSync(fd, lote.join(""));
        lote.length = 0;
      }
    }
    if (lote.length) fs.writeSync(fd, lote.join(""));
  } finally {
    fs.closeSync(fd);
  }
}

function jsonCell(valor) {
  if (!valor || !Object.keys(valor).length) return "";
  return JSON.stringify(valor);
}

function formatarData(data) {
  return new Intl.DateTimeFormat("pt-BR", {
    dateStyle: "short",
    timeStyle: "short",
  }).format(data);
}

function fingerprint(texto) {
  return crypto.createHash("sha256").update(texto).digest("hex").slice(0, 12);
}

function contarPorCategoria(cards) {
  const contagem = new Map();
  for (const card of cards) {
    const id = card.categoria || "outros";
    contagem.set(id, (contagem.get(id) || 0) + 1);
  }
  return [...contagem.entries()].sort((a, b) => b[1] - a[1]);
}

async function main() {
  const opcoes = lerArgumentos(process.argv.slice(2));
  if (opcoes.ajuda) {
    mostrarAjuda();
    return 0;
  }
  if (!opcoes.file && !opcoes.url) {
    mostrarAjuda();
    console.error("\nInforme --file ou --url (ou defina IPTV_PLAYLIST_URL).");
    return 2;
  }

  const playlist = carregarParser();
  let bruto;
  let origem;
  if (opcoes.file) {
    const caminho = path.resolve(opcoes.file);
    bruto = fs.readFileSync(caminho);
    origem = `arquivo ${path.basename(caminho)}`;
  } else {
    const url = opcoes.url.trim();
    console.log(`Fingerprint da URL: ${fingerprint(url)}`);
    bruto = await baixar(url, opcoes);
    origem = "download direto";
  }

  const encoding = opcoes.encoding === "latin1" ? "latin1" : "utf8";
  const texto = bruto.toString(encoding);
  const itens = playlist.parse(texto);
  if (!itens.length) {
    console.error(playlist.diagnosticar(texto));
    return 1;
  }
  const declarados = (texto.match(/^#EXTINF/gim) || []).length;

  const catalogo = playlist.montarCatalogo(itens);
  const porUrl = new Map();
  for (const item of itens) porUrl.set(item.url, item);

  const canais = [];
  const filmes = [];
  const series = [];
  const episodios = [];
  for (const card of catalogo.canais) {
    if (card.tipo === "canal") {
      canais.push(card);
    } else if (card.tipo === "filme") {
      filmes.push(card);
    } else if (card.tipo === "serie") {
      series.push(card);
      for (const ep of card.episodios || []) episodios.push(ep);
    }
  }
  series.sort((a, b) => a.nome.localeCompare(b.nome, "pt-BR"));
  episodios.sort(
    (a, b) =>
      a.nome.localeCompare(b.nome, "pt-BR") ||
      a.temporada - b.temporada ||
      a.episodio - b.episodio
  );

  const data = new Date();
  const pasta = path.resolve(
    opcoes.out || `backup-playlist-${data.toISOString().slice(0, 10)}`
  );
  fs.mkdirSync(pasta, { recursive: true });

  const tvgId = (url) => porUrl.get(url)?.tvgId || "";
  const headersJson = (url) => jsonCell(porUrl.get(url)?.headers);

  const colunasCanal = ["nome", "grupo", "categoria", "adulto", "tvg_id", "logo", "stream_type"];
  if (!opcoes.semUrls) colunasCanal.push("url", "headers");
  function* linhasCanais() {
    for (const c of canais) {
      const linha = [c.nome, c.grupo, c.categoria, c.adulto ? "sim" : "não", tvgId(c.url), c.logo, c.streamType];
      if (!opcoes.semUrls) linha.push(c.url, headersJson(c.url));
      yield linha;
    }
  }

  const colunasFilme = colunasCanal.slice();
  function* linhasFilmes() {
    for (const f of filmes) {
      const linha = [f.nome, f.grupo, f.categoria, f.adulto ? "sim" : "não", tvgId(f.url), f.logo, f.streamType];
      if (!opcoes.semUrls) linha.push(f.url, headersJson(f.url));
      yield linha;
    }
  }

  const colunasSerie = ["nome", "grupo", "modo", "temporadas", "total_episodios", "adulto", "logo"];
  if (!opcoes.semUrls) colunasSerie.push("url");
  function* linhasSeries() {
    for (const s of series) {
      const agrupada = (s.episodios || []).length > 0;
      const linha = [
        s.nome,
        s.grupo,
        agrupada ? "agrupada" : "solta",
        agrupada ? s.temporadas : 0,
        agrupada ? s.totalEpisodios : 0,
        s.adulto ? "sim" : "não",
        s.logo,
      ];
      if (!opcoes.semUrls) linha.push(agrupada ? "" : s.url || "");
      yield linha;
    }
  }

  const colunasEpisodio = [
    "serie",
    "temporada",
    "episodio",
    "titulo_episodio",
    "grupo",
    "adulto",
    "tvg_id",
    "logo",
    "stream_type",
  ];
  if (!opcoes.semUrls) colunasEpisodio.push("url", "headers");
  function* linhasEpisodios() {
    for (const e of episodios) {
      const linha = [
        e.nome.split(" — ")[0] || "",
        e.temporada,
        e.episodio,
        e.episodioTitulo || "",
        e.grupo,
        e.adulto ? "sim" : "não",
        tvgId(e.url),
        e.logo,
        e.streamType,
      ];
      if (!opcoes.semUrls) linha.push(e.url, headersJson(e.url));
      yield linha;
    }
  }

  escreverCsv(path.join(pasta, "canais.csv"), colunasCanal, linhasCanais());
  escreverCsv(path.join(pasta, "filmes.csv"), colunasFilme, linhasFilmes());
  escreverCsv(path.join(pasta, "series.csv"), colunasSerie, linhasSeries());
  escreverCsv(path.join(pasta, "episodios.csv"), colunasEpisodio, linhasEpisodios());

  if (!opcoes.semM3u && !opcoes.semUrls) {
    fs.writeFileSync(path.join(pasta, "playlist.m3u"), bruto);
  }
  if (opcoes.json) {
    const dados = opcoes.semUrls
      ? { gerado_em: data.toISOString(), resumo: { canais: canais.length, filmes: filmes.length, series: series.length, episodios: episodios.length }, categorias: catalogo.categorias }
      : { gerado_em: data.toISOString(), categorias: catalogo.categorias, canais: catalogo.canais };
    fs.writeFileSync(path.join(pasta, "catalogo.json"), JSON.stringify(dados), "utf8");
  }

  const agrupadas = series.filter((s) => (s.episodios || []).length > 0).length;
  const soltas = series.length - agrupadas;
  const adultos = catalogo.canais.filter((c) => c.adulto).length;
  const resumo = [
    "EFTV — backup do catálogo da playlist",
    `Gerado em: ${formatarData(data)}`,
    `Fonte: ${origem}${opcoes.file ? "" : ` (fingerprint ${fingerprint(opcoes.url.trim())})`}`,
    `Itens reconhecidos: ${itens.length}${declarados > itens.length ? ` de ${declarados} declarados (os demais usam URL não HTTP(S) ou estão incompletos)` : ""}${itens.length >= playlist.MAX_ITENS ? " (limite do parser; a M3U integral foi preservada)" : ""}`,
    `Canais ao vivo: ${canais.length}`,
    `Filmes: ${filmes.length}`,
    `Séries: ${series.length} (${agrupadas} agrupadas, ${soltas} sem marcador de episódio)`,
    `Episódios: ${episodios.length}`,
    `Itens adultos: ${adultos}`,
    "",
    "Categorias:",
    ...contarPorCategoria(catalogo.canais).map(([id, total]) => `  ${id}: ${total}`),
    "",
    "Arquivos:",
    "  canais.csv, filmes.csv, series.csv, episodios.csv",
    ...(opcoes.json ? ["  catalogo.json"] : []),
    ...(!opcoes.semM3u && !opcoes.semUrls ? ["  playlist.m3u (cópia integral)"] : []),
    "",
    opcoes.semUrls
      ? "Exportação sem URLs: pode ser compartilhada."
      : "ATENÇÃO: os arquivos contêm usuário/senha do provedor nas URLs. Guarde em local privado e não versione no Git.",
  ].join("\r\n");
  fs.writeFileSync(path.join(pasta, "resumo.txt"), "\uFEFF" + resumo, "utf8");

  console.log(resumo.replace(/\r\n/g, "\n"));
  console.log(`\nPasta: ${pasta}`);
  return 0;
}

main()
  .then((codigo) => {
    process.exitCode = codigo;
  })
  .catch((erro) => {
    console.error(erro && erro.message ? erro.message : erro);
    process.exitCode = 1;
  });
