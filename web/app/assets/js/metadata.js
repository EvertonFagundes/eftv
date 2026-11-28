/* ============================================================
   EFTV — Metadados de filmes e séries
   Busca sinopse, ano, elenco, gêneros, direção e duração em
   fontes públicas e gratuitas (Wikidata, Wikipédia e TVMaze).
   O resultado fica em cache local para não repetir consultas.
   ============================================================ */

(function () {
  "use strict";

  const CACHE_KEY = "eftv:metadata:v1";
  const CACHE_TTL = 30 * 24 * 60 * 60 * 1000; // 30 dias
  const TIMEOUT = 9000;
  const MAX_ELENCO = 10;

  // Tipos do Wikidata aceitos para filme e série.
  const TIPOS_FILME = new Set([
    "Q11424",    // filme
    "Q202866",   // filme de animação
    "Q1261214",  // telefilme
    "Q24856",    // série de filmes
    "Q506240",   // filme televisivo
    "Q63952888", // projeto de filme
    "Q29168811", // filme em produção
    "Q93204",    // filme documentário
    "Q17517379", // filme em live-action
  ]);
  const TIPOS_SERIE = new Set([
    "Q5398426",  // série de televisão
    "Q581714",   // série de animação
    "Q117467246",// série de televisão em produção
    "Q1259759",  // minissérie
    "Q15416",    // programa de televisão
    "Q63952888", // projeto de série
  ]);

  const cacheMemoria = new Map();

  function normalizar(texto) {
    return String(texto || "")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .trim();
  }

  function limparTitulo(nome) {
    let texto = String(nome || "").trim();
    let ano = 0;

    // Extensão de arquivo e prefixos de provedor.
    texto = texto.replace(/\.(mkv|mp4|avi|mov|wmv|flv|webm|m4v|ts)$/i, "");
    texto = texto.replace(
      /^(?:filmes?|s[eé]ries?|series?|canais?|vod|lan[cç]amentos?|cinema)\s*[:\-|]\s*/i,
      ""
    );

    // Ano entre parênteses/colchetes: guarda como fallback.
    const anoMatch = texto.match(/[\[(]\s*((?:19|20)\d{2})\s*[\])]/);
    if (anoMatch) ano = Number(anoMatch[1]);
    if (!ano) {
      const anoSolto = texto.match(/\b((?:19|20)\d{2})\b/);
      if (anoSolto) ano = Number(anoSolto[1]);
    }

    // Tags de qualidade, idioma e lançamento.
    texto = texto.replace(/\[[^\]]*\]/g, " ");
    texto = texto.replace(/\((?:19|20)\d{2}\)/g, " ");
    texto = texto.replace(/\b(?:19|20)\d{2}\b/g, " ");
    texto = texto.replace(
      /\b(?:4K|UHD|FHD|HD|SD|HDR|LEG|LEGENDADO|DUB|DUBLADO|NOVO|LAN[CÇ]AMENTO|VIP|CAM|TS)\b/gi,
      " "
    );
    texto = texto.replace(
      /\b(?:S\d{1,2}\s*E\d{1,3}|T\d{1,2}\s*E\d{1,3}|S\d{1,2}|T\d{1,2}|Temporada\s*\d+|Season\s*\d+)\b/gi,
      " "
    );
    texto = texto.replace(/\s*[-–—:|]\s*$/g, " ");
    texto = texto.replace(/\s{2,}/g, " ").trim();

    return { titulo: texto, ano };
  }

  function extrairAno(nome) {
    return limparTitulo(nome).ano;
  }

  function pontuar(consulta, titulo) {
    const q = normalizar(consulta);
    const t = normalizar(titulo);
    if (!q || !t) return 0;
    if (q === t) return 100;
    if (t.startsWith(q) || q.startsWith(t)) return 82;
    if (t.includes(q) || q.includes(t)) return 74;

    const qTokens = q.split(" ").filter((p) => p.length > 1);
    const tTokens = t.split(" ").filter((p) => p.length > 1);
    if (!qTokens.length || !tTokens.length) return 0;
    const comuns = qTokens.filter((p) => tTokens.includes(p)).length;
    const uniao = new Set([...qTokens, ...tTokens]).size;
    return Math.round((comuns / uniao) * 70);
  }

  function comTimeout(promessa, ms) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Tempo esgotado")), ms || TIMEOUT);
      promessa.then(
        (valor) => { clearTimeout(timer); resolve(valor); },
        (erro) => { clearTimeout(timer); reject(erro); }
      );
    });
  }

  async function buscarJson(url) {
    const resposta = await comTimeout(fetch(url, {
      headers: { Accept: "application/json" },
      mode: "cors",
      cache: "no-store",
    }));
    if (!resposta.ok) throw new Error("HTTP " + resposta.status);
    return resposta.json();
  }

  function limparHtml(texto) {
    return String(texto || "")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/p>/gi, "\n\n")
      .replace(/<[^>]+>/g, "")
      .replace(/&nbsp;/gi, " ")
      .replace(/&amp;/gi, "&")
      .replace(/&quot;/gi, '"')
      .replace(/&#39;/gi, "'")
      .replace(/&lt;/gi, "<")
      .replace(/&gt;/gi, ">")
      .replace(/\r/g, "")
      .replace(/[ \t]{2,}/g, " ")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }

  function limitarSinopse(texto) {
    const limpo = limparHtml(texto);
    if (limpo.length <= 1400) return limpo;
    const corte = limpo.slice(0, 1400);
    const ponto = Math.max(corte.lastIndexOf(". "), corte.lastIndexOf("\n"));
    return (ponto > 600 ? corte.slice(0, ponto + 1) : corte.trim()) + "…";
  }

  function lerCache(chave) {
    try {
      const bruto = localStorage.getItem(CACHE_KEY);
      if (!bruto) return null;
      const mapa = JSON.parse(bruto);
      const item = mapa && mapa[chave];
      if (!item || !item.atualizadoEm) return null;
      if (Date.now() - item.atualizadoEm > CACHE_TTL) return null;
      return item.dados || null;
    } catch (_) {
      return null;
    }
  }

  function gravarCache(chave, dados) {
    try {
      const bruto = localStorage.getItem(CACHE_KEY);
      const mapa = bruto ? JSON.parse(bruto) : {};
      mapa[chave] = { atualizadoEm: Date.now(), dados };
      // Evita crescer sem limite em aparelhos usados por muito tempo.
      const chaves = Object.keys(mapa);
      if (chaves.length > 300) {
        chaves
          .sort((a, b) => (mapa[a].atualizadoEm || 0) - (mapa[b].atualizadoEm || 0))
          .slice(0, chaves.length - 300)
          .forEach((k) => delete mapa[k]);
      }
      localStorage.setItem(CACHE_KEY, JSON.stringify(mapa));
    } catch (_) {}
  }

  function listaTexto(valor) {
    if (Array.isArray(valor)) return valor.map((v) => String(v || "").trim()).filter(Boolean);
    return String(valor || "")
      .split(/\s*[,;|]\s*/)
      .map((v) => v.trim())
      .filter(Boolean);
  }

  function metadadosLocais(item) {
    const limpo = limparTitulo(item.serieTitulo || item.nome);
    return {
      titulo: item.serieTitulo || item.nome || "",
      sinopse: String(item.sinopse || item.descricao || "").trim(),
      ano: Number(item.ano) || limpo.ano || 0,
      elenco: listaTexto(item.elenco || item.atores),
      generos: listaTexto(item.generos || item.genero),
      diretor: String(item.diretor || "").trim(),
      duracao: Number(item.duracaoMinutos) || 0,
      nota: String(item.nota || item.avaliacao || "").trim(),
      fonte: "",
    };
  }

  function mesclar(base, online) {
    const dados = online || {};
    const elenco = base.elenco.length ? base.elenco : listaTexto(dados.elenco);
    const generos = base.generos.length ? base.generos : listaTexto(dados.generos);
    return {
      titulo: base.titulo || dados.titulo || "",
      sinopse: base.sinopse || dados.sinopse || "",
      ano: base.ano || Number(dados.ano) || 0,
      elenco,
      generos,
      diretor: base.diretor || dados.diretor || "",
      duracao: base.duracao || Number(dados.duracao) || 0,
      nota: base.nota || dados.nota || "",
      fonte: dados.fonte || base.fonte || "",
    };
  }

  // ------------------------------------------------------------------
  // Wikidata + Wikipédia
  // ------------------------------------------------------------------

  async function buscarEntidades(ids) {
    const url =
      "https://www.wikidata.org/w/api.php?action=wbgetentities" +
      "&ids=" + encodeURIComponent(ids.join("|")) +
      "&props=claims|labels|descriptions|sitelinks|aliases" +
      "&languages=pt|en&sitefilter=ptwiki|enwiki&format=json&origin=*";
    return buscarJson(url);
  }

  async function buscarRotulos(ids) {
    const unicos = [...new Set(ids.filter(Boolean))].slice(0, 24);
    if (!unicos.length) return {};
    const url =
      "https://www.wikidata.org/w/api.php?action=wbgetentities" +
      "&ids=" + encodeURIComponent(unicos.join("|")) +
      "&props=labels&languages=pt|en&format=json&origin=*";
    const dados = await buscarJson(url);
    const mapa = {};
    Object.entries((dados && dados.entities) || {}).forEach(([id, entidade]) => {
      const rotulo = entidade && entidade.labels
        ? (entidade.labels.pt || entidade.labels.en || {}).value
        : "";
      if (rotulo) mapa[id] = rotulo;
    });
    return mapa;
  }

  function idsDaClaim(entidade, propriedade) {
    return ((entidade && entidade.claims && entidade.claims[propriedade]) || [])
      .map((claim) => claim && claim.mainsnak && claim.mainsnak.datavalue && claim.mainsnak.datavalue.value)
      .filter((valor) => valor && valor.id)
      .map((valor) => valor.id);
  }

  function valoresDaClaim(entidade, propriedade) {
    return ((entidade && entidade.claims && entidade.claims[propriedade]) || [])
      .map((claim) => claim && claim.mainsnak && claim.mainsnak.datavalue && claim.mainsnak.datavalue.value)
      .filter(Boolean);
  }

  function anoDaEntidade(entidade) {
    const datas = [];
    ["P577", "P580", "P571"].forEach((prop) => {
      valoresDaClaim(entidade, prop).forEach((valor) => {
        if (valor && typeof valor.time === "string") {
          const ano = Number((valor.time.match(/[+-](\d{4})/) || [])[1]);
          if (ano > 1800 && ano < 2100) datas.push(ano);
        }
      });
    });
    return datas.length ? Math.min(...datas) : 0;
  }

  function duracaoDaEntidade(entidade) {
    const valores = valoresDaClaim(entidade, "P2047");
    for (const valor of valores) {
      const quantidade = Number(String(valor.amount || "").replace("+", ""));
      if (quantidade > 0 && String(valor.unit || "").includes("Q7727")) return quantidade;
    }
    for (const valor of valores) {
      const quantidade = Number(String(valor.amount || "").replace("+", ""));
      if (quantidade > 0 && quantidade < 600) return quantidade;
    }
    return 0;
  }

  async function buscarSinopse(sitelinks) {
    const links = sitelinks || {};
    const alvos = [];
    if (links.ptwiki) alvos.push({ wiki: "pt", titulo: links.ptwiki.title });
    if (links.enwiki) alvos.push({ wiki: "en", titulo: links.enwiki.title });
    for (const alvo of alvos) {
      try {
        const url =
          `https://${alvo.wiki}.wikipedia.org/w/api.php?action=query` +
          "&prop=extracts&exintro=1&explaintext=1&redirects=1&format=json&origin=*" +
          "&titles=" + encodeURIComponent(alvo.titulo);
        const dados = await buscarJson(url);
        const paginas = (dados && dados.query && dados.query.pages) || {};
        const pagina = Object.values(paginas)[0];
        if (pagina && pagina.extract) return limitarSinopse(pagina.extract);
      } catch (_) {}
    }
    return "";
  }

  async function buscarWikidata(titulo, tipo) {
    const buscaUrl =
      "https://www.wikidata.org/w/api.php?action=wbsearchentities" +
      "&search=" + encodeURIComponent(titulo) +
      "&language=pt&uselang=pt&type=item&limit=8&format=json&origin=*";
    const busca = await buscarJson(buscaUrl);
    const candidatos = (busca && busca.search) || [];
    if (!candidatos.length) return null;

    const ids = candidatos.slice(0, 6).map((c) => c.id).filter(Boolean);
    // wbgetentities pode devolver labels vazios mesmo para entidades válidas;
    // o rótulo/descrição da busca fica como reserva.
    const daBusca = {};
    candidatos.forEach((c) => {
      if (c && c.id) {
        daBusca[c.id] = {
          rotulo: String(c.label || (c.display && c.display.label && c.display.label.value) || ""),
          descricao: String(c.description || (c.display && c.display.description && c.display.description.value) || ""),
        };
      }
    });
    const dados = await buscarEntidades(ids);
    const entidades = (dados && dados.entities) || {};
    const aceitos = tipo === "series" ? TIPOS_SERIE : TIPOS_FILME;
    const termo = tipo === "series" ? /s[eé]rie|serie|television series|miniss[eé]rie/i : /filme|movie|film|longa/i;

    let melhor = null;
    ids.forEach((id) => {
      const entidade = entidades[id];
      if (!entidade) return;
      const buscaInfo = daBusca[id] || {};
      const rotulo = (entidade.labels && (entidade.labels.pt || entidade.labels.en) || {}).value
        || buscaInfo.rotulo
        || "";
      const descricao = (entidade.descriptions && (entidade.descriptions.pt || entidade.descriptions.en) || {}).value
        || buscaInfo.descricao
        || "";
      const aliases = ((entidade.aliases && (entidade.aliases.pt || entidade.aliases.en)) || [])
        .map((a) => a.value);
      const p31 = idsDaClaim(entidade, "P31");
      const tipoOk = p31.some((t) => aceitos.has(t));
      const descricaoOk = termo.test(descricao);
      if (!tipoOk && !descricaoOk) return;

      let nota = pontuar(titulo, rotulo);
      aliases.forEach((alias) => { nota = Math.max(nota, pontuar(titulo, alias) - 2); });
      if (descricaoOk) nota += 12;
      if (tipoOk) nota += 20;
      if (!melhor || nota > melhor.nota) {
        melhor = { id, entidade, rotulo, descricao, nota };
      }
    });

    if (!melhor || melhor.nota < 48) return null;

    const entidade = melhor.entidade;
    const elencoIds = idsDaClaim(entidade, "P161").slice(0, MAX_ELENCO);
    const generoIds = idsDaClaim(entidade, "P136").slice(0, 4);
    const diretorIds = idsDaClaim(entidade, "P57").slice(0, 2);
    const rotulos = await buscarRotulos([...elencoIds, ...generoIds, ...diretorIds]).catch(() => ({}));
    const sinopse = await buscarSinopse(entidade.sitelinks).catch(() => "");

    return {
      titulo: melhor.rotulo || titulo,
      sinopse,
      ano: anoDaEntidade(entidade),
      elenco: elencoIds.map((id) => rotulos[id]).filter(Boolean),
      generos: generoIds.map((id) => rotulos[id]).filter(Boolean),
      diretor: diretorIds.map((id) => rotulos[id]).filter(Boolean).join(", "),
      duracao: duracaoDaEntidade(entidade),
      nota: "",
      fonte: sinopse ? "Wikidata · Wikipédia" : "Wikidata",
    };
  }

  // ------------------------------------------------------------------
  // TVMaze (reserva, principalmente para séries em inglês)
  // ------------------------------------------------------------------

  async function buscarTvmaze(titulo) {
    const url = "https://api.tvmaze.com/search/shows?q=" + encodeURIComponent(titulo);
    const lista = await buscarJson(url);
    if (!Array.isArray(lista) || !lista.length) return null;

    let melhor = null;
    lista.forEach((item) => {
      const show = item && item.show;
      if (!show || !show.name) return;
      const nota = pontuar(titulo, show.name);
      if (!melhor || nota > melhor.nota) melhor = { id: show.id, nota, show };
    });
    if (!melhor || melhor.nota < 55) return null;

    let show = melhor.show;
    try {
      show = await buscarJson(
        "https://api.tvmaze.com/shows/" + encodeURIComponent(melhor.id) + "?embed[]=cast"
      );
    } catch (_) {}

    const elenco = (((show._embedded || {}).cast) || [])
      .slice(0, MAX_ELENCO)
      .map((c) => (c && c.person && c.person.name) || "")
      .filter(Boolean);
    const ano = Number((String(show.premiered || "").match(/^(\d{4})/) || [])[1]) || 0;

    return {
      titulo: show.name || melhor.show.name,
      sinopse: limitarSinopse(show.summary || ""),
      ano,
      elenco,
      generos: Array.isArray(show.genres) ? show.genres.slice(0, 4) : [],
      diretor: "",
      duracao: Number(show.averageRuntime || show.runtime) || 0,
      nota: show.rating && show.rating.average ? String(show.rating.average) : "",
      fonte: "TVMaze",
    };
  }

  // ------------------------------------------------------------------
  // Wikipédia (fallback quando o Wikidata não encontra)
  // ------------------------------------------------------------------

  async function buscarWikipedia(titulo, tipo) {
    const termo = tipo === "series" ? titulo + " série" : titulo + " filme";
    const url =
      "https://pt.wikipedia.org/w/api.php?action=query&generator=search" +
      "&gsrsearch=" + encodeURIComponent(termo) +
      "&gsrlimit=6&prop=extracts|pageimages|pageprops&exintro=1&explaintext=1" +
      "&format=json&origin=*";
    const dados = await buscarJson(url);
    const paginas = Object.values((dados && dados.query && dados.query.pages) || {});
    if (!paginas.length) return null;

    let melhor = null;
    paginas.forEach((pagina) => {
      const tituloPagina = String(pagina.title || "").replace(/\s*\([^)]*\)\s*$/, "");
      const nota = pontuar(titulo, tituloPagina);
      const extract = String(pagina.extract || "");
      const pareceTipo = tipo === "series"
        ? /s[eé]rie|serie|telenovela|miniss[eé]rie/i.test(extract)
        : /filme|longa-metragem|longa metragem|document[aá]rio/i.test(extract);
      if (!pareceTipo) return;
      if (!melhor || nota > melhor.nota) melhor = { pagina, nota, extract };
    });
    if (!melhor || melhor.nota < 45) return null;

    const extract = melhor.extract;
    const ano = Number((extract.match(/\b((?:19|20)\d{2})\b/) || [])[1]) || 0;
    return {
      titulo: melhor.pagina.title || titulo,
      sinopse: limitarSinopse(extract),
      ano,
      elenco: [],
      generos: [],
      diretor: "",
      duracao: 0,
      nota: "",
      fonte: "Wikipédia",
    };
  }

  // ------------------------------------------------------------------
  // API pública
  // ------------------------------------------------------------------

  async function buscar(item, opcoes = {}) {
    const base = metadadosLocais(item || {});
    const tipo = item && (item.tipo === "serie" || item.categoria === "series") ? "series" : "movie";
    const limpo = limparTitulo(item && (item.serieTitulo || item.nome));
    const titulo = limpo.titulo;
    if (!titulo || titulo.length < 2) return base;

    const chave = tipo + ":" + normalizar(titulo);
    const emMemoria = cacheMemoria.get(chave);
    if (emMemoria) return mesclar(base, emMemoria);

    const emCache = lerCache(chave);
    if (emCache) {
      cacheMemoria.set(chave, emCache);
      return mesclar(base, emCache);
    }

    let online = null;
    if (!opcoes.semRede) {
      try {
        online = await buscarWikidata(titulo, tipo);
      } catch (_) {}
      if (!online && tipo === "series") {
        try { online = await buscarTvmaze(titulo); } catch (_) {}
      }
      if (!online) {
        try { online = await buscarWikipedia(titulo, tipo); } catch (_) {}
      }
    }

    if (online && (online.sinopse || online.ano || (online.elenco && online.elenco.length))) {
      cacheMemoria.set(chave, online);
      gravarCache(chave, online);
    }
    return mesclar(base, online || {});
  }

  window.EFTV_METADATA = {
    buscar,
    limparTitulo,
    extrairAno,
    normalizar,
  };
})();
