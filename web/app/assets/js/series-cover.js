/* ============================================================
   EFTV — Capa de série por título (paridade com o Android)

   O logo da playlist costuma apontar para uma imagem aleatória/trocada.
   O app Android ignora esse logo para séries e busca a capa em APIs
   públicas: IMDb (via backend, por causa do CORS) e TVMaze como reserva.

   O resultado fica em cache no localStorage; "sem capa" fica só em
   memória para tentar de novo na próxima abertura.
   ============================================================ */
(function () {
  "use strict";

  const CACHE_PREFIX = "eftv:series-cover:v2:";
  const MEMORY_LIMIT = 2048;
  const NEGATIVE_TTL = 6 * 60 * 60 * 1000;
  const REQUEST_TIMEOUT = 7000;

  const memoria = new Map();
  const semCapa = new Map();
  const emAndamento = new Map();

  function normalizar(valor) {
    return String(valor || "")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .trim();
  }

  function levenshtein(a, b) {
    const anterior = Array.from({ length: b.length + 1 }, (_, i) => i);
    const atual = new Array(b.length + 1).fill(0);
    for (let i = 1; i <= a.length; i++) {
      atual[0] = i;
      for (let j = 1; j <= b.length; j++) {
        const custo = a[i - 1] === b[j - 1] ? 0 : 1;
        atual[j] = Math.min(atual[j - 1] + 1, anterior[j] + 1, anterior[j - 1] + custo);
      }
      for (let j = 0; j <= b.length; j++) anterior[j] = atual[j];
    }
    return anterior[b.length];
  }

  // Mesma pontuação do app Android (SeriesCoverFetcher.kt).
  function score(query, title) {
    if (!query || !title) return 0;
    if (query === title) return 100;
    if (title.includes(query)) return 90;
    if (query.includes(title)) return 80;

    const qLista = query.split(" ").filter((token) => token.length > 1);
    const tLista = title.split(" ").filter((token) => token.length > 1);
    if (!qLista.length || !tLista.length) return 0;

    const qTokens = new Set(qLista);
    const tTokens = new Set(tLista);
    const comuns = [...qTokens].filter((token) => tTokens.has(token)).length;
    const uniao = new Set([...qTokens, ...tTokens]).size;
    let resultado = Math.trunc((comuns / uniao) * 80);

    const qPrimeiro = qLista[0];
    const tPrimeiro = tLista[0];
    if (qPrimeiro === tPrimeiro) {
      resultado += 25;
    } else if (
      /[0-9]/.test(qPrimeiro) &&
      /[0-9]/.test(tPrimeiro) &&
      levenshtein(qPrimeiro, tPrimeiro) <= 2
    ) {
      resultado += 20;
    }
    return resultado;
  }

  function melhor(candidatos, aceitarZero) {
    if (!candidatos.length) return null;
    const melhorItem = candidatos.reduce((a, b) => (b[0] > a[0] ? b : a));
    if (melhorItem[0] >= 20 || candidatos.length === 1 || (aceitarZero && melhorItem[0] === 0)) {
      return melhorItem[1];
    }
    return null;
  }

  function parseTvmaze(payload, name) {
    if (!Array.isArray(payload)) return null;
    const query = normalizar(name);
    if (!query) return null;

    const candidatos = [];
    for (const entrada of payload) {
      const show = entrada && entrada.show;
      const imagem = show && show.image;
      if (!imagem) continue;
      const url = String(imagem.original || imagem.medium || "").trim();
      if (!url.startsWith("https://")) continue;
      candidatos.push([score(query, normalizar(show.name)), url]);
    }
    return melhor(candidatos, false);
  }

  function chaveCache(titulo) {
    return CACHE_PREFIX + normalizar(titulo);
  }

  function lerCache(titulo) {
    try {
      return localStorage.getItem(chaveCache(titulo)) || "";
    } catch (erro) {
      return "";
    }
  }

  function gravarCache(titulo, url) {
    try {
      localStorage.setItem(chaveCache(titulo), url);
    } catch (erro) {
      // Cota cheia/modo privado: a memória continua valendo nesta sessão.
    }
  }

  function guardarMemoria(chave, valor) {
    memoria.set(chave, valor);
    if (memoria.size > MEMORY_LIMIT) {
      const primeira = memoria.keys().next().value;
      memoria.delete(primeira);
    }
  }

  async function buscarJson(url) {
    const controlador = typeof AbortController === "function" ? new AbortController() : null;
    const timer = setTimeout(() => {
      if (controlador) controlador.abort();
    }, REQUEST_TIMEOUT);
    try {
      const resposta = await fetch(url, {
        headers: { Accept: "application/json" },
        mode: "cors",
        signal: controlador ? controlador.signal : undefined,
      });
      if (!resposta.ok) throw new Error("HTTP " + resposta.status);
      return await resposta.json();
    } finally {
      clearTimeout(timer);
    }
  }

  function baseDaApi() {
    const config = window.EFTV_CONFIG || {};
    return String(config.API_URL || "").replace(/\/+$/, "");
  }

  // O backend consulta IMDb + TVMaze e devolve { cover_url }. `undefined`
  // significa "backend indisponível/inválido": aí tentamos o TVMaze direto.
  async function buscarNoBackend(titulo) {
    const base = baseDaApi();
    if (!base) return undefined;
    const url = base + "/app/series-cover?title=" + encodeURIComponent(titulo);
    const dados = await buscarJson(url);
    if (dados && typeof dados.cover_url === "string" && dados.cover_url.startsWith("https://")) {
      return dados.cover_url;
    }
    if (dados && dados.cover_url === null) return "";
    return undefined;
  }

  async function buscarNoTvmaze(titulo) {
    const url = "https://api.tvmaze.com/search/shows?q=" + encodeURIComponent(titulo);
    return parseTvmaze(await buscarJson(url), titulo);
  }

  async function buscarRemoto(titulo) {
    try {
      const capa = await buscarNoBackend(titulo);
      if (capa !== undefined) return capa || null;
    } catch (erro) {
      // Backend fora do ar: o TVMaze direto ainda funciona (tem CORS).
    }
    try {
      return await buscarNoTvmaze(titulo);
    } catch (erro) {
      return null;
    }
  }

  function fetchCapa(titulo) {
    const consulta = String(titulo || "").trim();
    const chave = normalizar(consulta);
    if (!chave) return Promise.resolve(null);

    if (memoria.has(chave)) return Promise.resolve(memoria.get(chave) || null);

    const salva = lerCache(consulta);
    if (salva) {
      guardarMemoria(chave, salva);
      return Promise.resolve(salva);
    }

    const negativa = semCapa.get(chave);
    if (negativa && negativa > Date.now()) return Promise.resolve(null);

    if (emAndamento.has(chave)) return emAndamento.get(chave);

    const promessa = buscarRemoto(consulta)
      .then((url) => {
        const valor = url || "";
        guardarMemoria(chave, valor);
        if (valor) gravarCache(consulta, valor);
        else semCapa.set(chave, Date.now() + NEGATIVE_TTL);
        return valor || null;
      })
      .catch(() => null)
      .finally(() => emAndamento.delete(chave));

    emAndamento.set(chave, promessa);
    return promessa;
  }

  /**
   * Título usado na busca de capa. Cards agrupados já trazem o título da
   * série; episódios soltos podem vir como "Série — T1 E2".
   */
  function tituloDaSerie(item) {
    if (!item || (item.tipo !== "serie" && item.categoria !== "series")) return null;

    const direto = String(item.serieTitulo || "").trim();
    if (direto) return direto;

    if (Array.isArray(item.episodios) && item.episodios.length) {
      return String(item.nome || "").trim() || null;
    }

    const parser = window.EFTV_PLAYLIST && window.EFTV_PLAYLIST.parseSeries;
    if (typeof parser === "function") {
      const info = parser(String(item.nome || ""));
      if (info && info.title) return String(info.title).trim() || null;
    }

    return String(item.nome || "").trim() || null;
  }

  window.EFTV_SERIES_COVER = {
    fetch: fetchCapa,
    titleOf: tituloDaSerie,
    normalize: normalizar,
    score,
    parseTvmaze,
  };
})();
