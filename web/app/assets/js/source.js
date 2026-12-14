/* ============================================================
   EFTV — Fonte de mídia e servidor local
   Decide entre URL direta e proxy (server.py) e resolve o catálogo
   magro do modo local (/api/catalogo.json + /api/canal?slug=).
   Nenhuma credencial de playlist é logada ou exibida.
   ============================================================ */

(() => {
  "use strict";

  const cfg = window.EFTV_CONFIG;
  const store = window.EFTV_STORE;
  const CHAVE_PROXY = "proxy_url";

  const status = {
    testado: false,
    disponivel: false,
    mesmoServidor: false,
    base: "",
    motivo: "não testado",
    versao: "",
    web: "",
    processo: "",
    canais: 0,
    playlists: 0,
    readonly: false,
    atualizadoEm: "",
  };

  let deteccao = null;

  function normalizarBase(valor) {
    let base = String(valor || "").trim();
    if (!base) return "";
    base = base.replace(/\/+$/, "");
    if (!/^https?:\/\//i.test(base)) return "";
    return base;
  }

  function baseConfigurada() {
    return normalizarBase(store.ler(CHAVE_PROXY, "") || cfg.PROXY_URL || "");
  }

  function paginaHttps() {
    return location.protocol === "https:";
  }

  function ehLocalhost(base) {
    try {
      const host = new URL(base).hostname.toLowerCase();
      return host === "localhost" || host === "127.0.0.1" || host === "::1";
    } catch (_) {
      return false;
    }
  }

  function proxyPermitido(base) {
    if (!base) return false;
    // Página HTTPS não pode falar com http:// de outro host (mixed content).
    // localhost/127.0.0.1 são tratados como origem confiável pelo navegador.
    if (paginaHttps() && /^http:\/\//i.test(base) && !ehLocalhost(base)) return false;
    return true;
  }

  function absoluta(url) {
    const valor = String(url || "").trim();
    if (!valor) return "";
    if (/^(https?:|data:|blob:)/i.test(valor)) return valor;
    if (valor.startsWith("//")) return location.protocol + valor;
    if (valor.startsWith("/")) {
      if (status.base && valor.startsWith("/api/")) return status.base + valor;
      return location.origin + valor;
    }
    try {
      return new URL(valor, location.href).href;
    } catch (_) {
      return valor;
    }
  }

  function apiPath(caminho) {
    return status.base ? status.base + caminho : caminho;
  }

  function ehUrlProxy(url) {
    // Aceita /api/proxy?ref=... , /api/proxy.mp4?ref=... e o formato das TVs
    // /api/v/<ref>.mp4 (referência no caminho, sem query string).
    const valor = String(url || "");
    if (/\/player\/proxy\?/i.test(valor)) return true;
    if (/\/api\/proxy(?:\.[a-z0-9]+)?(\?|$)/i.test(valor)) return true;
    return /\/api\/v\/[a-f0-9]+(?:\.[a-z0-9]+)?(\?|$)/i.test(valor);
  }

  // Extensões que o proxy local mantém na URL (TVs escolhem o player por ela).
  const EXT_PROXY = new Set([
    "m3u8", "m3u", "mpd", "ts", "mp4", "m4v", "m4s", "mkv", "avi", "mov",
    "webm", "flv", "mp3", "aac", "m4a", "ogg", "opus",
  ]);

  function extensaoDeUrl(url) {
    try {
      const caminho = new URL(url, location.href).pathname;
      const nome = caminho.slice(caminho.lastIndexOf("/") + 1);
      const ext = nome.includes(".") ? nome.slice(nome.lastIndexOf(".") + 1).toLowerCase() : "";
      return EXT_PROXY.has(ext) ? ext : "";
    } catch (_) {
      return "";
    }
  }

  function proxyUrl(url) {
    if (!url) return "";
    if (ehUrlProxy(url)) return absoluta(url);
    if (!status.disponivel) return "";
    const destino = /^https?:\/\//i.test(url) ? url : absoluta(url);
    const ext = extensaoDeUrl(destino);
    const sufixo = ext ? "." + ext : "";
    return apiPath("/api/proxy" + sufixo + "?url=" + encodeURIComponent(destino));
  }

  function remotePlaylistUrl(url, doh) {
    if (!url) return "";
    if (!status.disponivel) return "";
    return apiPath(
      "/api/playlist-remote?url=" + encodeURIComponent(url) + (doh ? "&doh=1" : "")
    );
  }

  /**
   * Detecta o server.py na mesma origem (self-hosted), em uma URL configurada
   * ou nas portas locais conhecidas. O app publicado no GitHub Pages usa o
   * server.py do próprio aparelho como fonte do catálogo e proxy dos streams
   * (o provedor bloqueia o IP do Render, mas não o do aparelho).
   */
  function detectar(forcar = false) {
    if (deteccao && !forcar) return deteccao;

    deteccao = (async () => {
      status.testado = true;
      status.disponivel = false;
      status.mesmoServidor = false;
      status.base = "";
      status.motivo = "sem servidor local";
      status.versao = "";
      status.web = "";
      status.processo = "";
      status.canais = 0;
      status.playlists = 0;
      status.readonly = false;
      status.atualizadoEm = "";

      async function lerStatus(base, limite = 3500) {
        const controlador = new AbortController();
        const relogio = setTimeout(() => controlador.abort(), limite);
        try {
          const resposta = await fetch((base || "") + "/api/status", {
            cache: "no-store",
            credentials: "omit",
            signal: controlador.signal,
          });
          if (!resposta.ok) return null;
          const dados = await resposta.json();
          return dados && dados.ok ? dados : null;
        } catch (_) {
          return null;
        } finally {
          clearTimeout(relogio);
        }
      }

      function aplicar(base, mesmoServidor, dados) {
        status.disponivel = true;
        status.mesmoServidor = !!mesmoServidor;
        status.base = base || "";
        status.versao = dados.versao || "";
        status.web = String(dados.web || "");
        status.processo = String(dados.processo || "");
        status.canais = Number(dados.canais) || 0;
        status.playlists = Number(dados.playlists) || 0;
        status.readonly = !!dados.readonly;
        status.atualizadoEm = String(dados.atualizadoEm || "");
        status.motivo = mesmoServidor
          ? "servidor local na mesma origem"
          : "proxy local configurado";
      }

      // 1) O próprio server.py servindo o PWA (ex.: http://127.0.0.1:8124/).
      if (location.protocol === "http:" || location.protocol === "https:") {
        const dados = await lerStatus("", 3500);
        if (dados) {
          aplicar("", true, dados);
          return { ...status };
        }
      }

      // 2) Proxy explícito (config.js ou Ajustes). Em página HTTPS, só https
      //    ou localhost (o navegador permite localhost como origem confiável).
      const base = baseConfigurada();
      if (base && proxyPermitido(base)) {
        const dados = await lerStatus(base, 3500);
        if (dados) {
          aplicar(base, false, dados);
          return { ...status };
        }
        status.motivo = "proxy configurado, mas não respondeu";
      } else if (base && paginaHttps()) {
        status.motivo = "proxy http bloqueado por mixed content";
      }

      // 3) App publicado (GitHub Pages): procura o server.py no mesmo aparelho.
      //    As portas são testadas em paralelo para não atrasar a abertura
      //    quando não há servidor local (a detecção fica em cache na sessão).
      const hostLocal =
        location.hostname === "127.0.0.1" || location.hostname === "localhost";
      if (!status.disponivel && !hostLocal) {
        const locais = [
          "http://127.0.0.1:8124",
          "http://localhost:8124",
          "http://127.0.0.1:3000",
          "http://localhost:3000",
        ];
        const sondas = await Promise.all(
          locais.map(async (local) => ({ local, dados: await lerStatus(local, 2000) }))
        );
        const achado = sondas.find((sonda) => sonda.dados);
        if (achado) {
          aplicar(achado.local, false, achado.dados);
          status.motivo = "servidor local encontrado em " + achado.local;
          return { ...status };
        }
        status.motivo = "servidor local não encontrado";
      }

      return { ...status };
    })();

    return deteccao;
  }

  function definirProxy(url) {
    const base = normalizarBase(url);
    if (base) store.gravar(CHAVE_PROXY, base);
    else store.remover(CHAVE_PROXY);
    deteccao = null;
    status.testado = false;
    return detectar(true);
  }

  /**
   * O catálogo local já está atualizado? Evita reimportar a M3U inteira do
   * backend (dezenas de MB) a cada abertura do app.
   */
  function catalogoFresco(ttlMs = 6 * 60 * 60 * 1000) {
    if (!status.disponivel || !status.playlists || !status.canais || !status.atualizadoEm) {
      return false;
    }
    const quando = Date.parse(status.atualizadoEm);
    return Number.isFinite(quando) && Date.now() - quando < ttlMs;
  }

  function varianteHls(url) {
    const texto = String(url || "");
    const partes = texto.split("?");
    const caminho = partes[0];
    const nome = caminho.slice(caminho.lastIndexOf("/") + 1);
    if (!nome.toLowerCase().endsWith(".ts")) return "";
    const base = nome.slice(0, -3);
    if (!/^\d+$/.test(base)) return "";
    return caminho.slice(0, -3) + ".m3u8" + (partes.length > 1 ? "?" + partes.slice(1).join("?") : "");
  }

  function temHeaders(headers) {
    return !!headers && Object.keys(headers).length > 0;
  }

  /**
   * Lista de URLs a tentar, em ordem. O player troca de candidato quando a
   * fonte falha (equivalente ao tryPlaybackFallback do Android).
   */
  function candidatos(url, opcoes = {}) {
    const original = String(url || "").trim();
    if (!original) return [];
    if (ehUrlProxy(original)) {
      return [{ url: absoluta(original), proxy: true, headers: null }];
    }

    const headers = opcoes.headers || null;
    const misto = paginaHttps() && /^http:\/\//i.test(original);
    const local =
      !/^https?:\/\//i.test(original) || original.startsWith(location.origin + "/");
    const usarProxy = status.disponivel && !local &&
      (opcoes.forcarProxy || misto || temHeaders(headers) ||
        store.getSettings().proxyStreams !== false);

    const lista = [];
    const vistos = new Set();
    function adicionar(item) {
      if (!item.url || vistos.has(item.url)) return;
      vistos.add(item.url);
      lista.push(item);
    }

    if (usarProxy) {
      adicionar({ url: proxyUrl(original), proxy: true, headers: null });
    }

    if (!misto) {
      adicionar({ url: original, proxy: false, headers });
    } else if (!status.disponivel) {
      const https = original.replace(/^http:/i, "https:");
      if (https !== original) adicionar({ url: https, proxy: false, headers });
    }

    if (status.disponivel && !usarProxy) {
      adicionar({ url: proxyUrl(original), proxy: true, headers: null });
    }

    return lista;
  }

  function candidatosFonte(fonte) {
    if (!fonte || !fonte.url) return [];
    const url = absoluta(fonte.url);
    const lista = [{ url, proxy: ehUrlProxy(url), headers: fonte.headers || null }];
    if (fonte.fallbackUrl) {
      lista.push({
        url: absoluta(fonte.fallbackUrl),
        proxy: ehUrlProxy(fonte.fallbackUrl),
        headers: fonte.headers || null,
        tipo: fonte.fallbackTipo || null,
      });
    }
    return lista;
  }

  /**
   * Busca JSON no servidor local com novas tentativas. A primeira abertura
   * depois de uma importação pode falhar enquanto o servidor monta o catálogo
   * (dezenas de milhares de itens); repetir evita a tela presa em
   * "Importando catálogo".
   */
  async function pegarJson(url, tentativas = 3, limite = 120000, comTexto = false) {
    let ultimo = null;
    for (let i = 0; i < tentativas; i++) {
      // Sem prazo, uma TV que perde a resposta fica no "Carregando…" eterno:
      // o fetch nunca resolve nem rejeita.
      const controle = typeof AbortController !== "undefined" ? new AbortController() : null;
      const temporizador = controle ? setTimeout(() => controle.abort(), limite) : null;
      try {
        const resposta = await fetch(url, {
          cache: "no-store",
          signal: controle ? controle.signal : undefined,
        });
        if (!resposta.ok) throw new Error("HTTP " + resposta.status);
        if (!comTexto) return await resposta.json();
        // O texto original fica no IndexedDB sem precisar serializar 45 mil
        // objetos de novo (string é clonada rápido; objetos travavam a TV).
        const texto = await resposta.text();
        return { dados: JSON.parse(texto), texto };
      } catch (e) {
        ultimo = e && e.name === "AbortError" ? new Error("tempo esgotado") : e;
        if (i + 1 < tentativas) {
          await new Promise((resolve) => setTimeout(resolve, 700 * (i + 1)));
        }
      } finally {
        if (temporizador) clearTimeout(temporizador);
      }
    }
    throw ultimo || new Error("Falha de rede.");
  }

  async function catalogoLocal(tipo, comTexto = false) {
    if (!status.disponivel) return null;
    try {
      // O catálogo leve traz um card por série; ?tipo=canal|filme|serie
      // devolve só aquele tipo (o app abre com os canais e pede o resto sob
      // demanda). Servidores antigos ignoram o parâmetro e devolvem tudo.
      // Só cai no catálogo completo quando a rota leve não existe (404):
      // falha de rede não deve puxar o JSON gigante na TV.
      let dados = null;
      let texto = "";
      const filtro = tipo ? "?tipo=" + encodeURIComponent(tipo) : "";
      try {
        if (comTexto) {
          const resposta = await pegarJson(
            apiPath("/api/catalogo-leve.json" + filtro),
            2,
            120000,
            true
          );
          dados = resposta.dados;
          texto = resposta.texto;
        } else {
          dados = await pegarJson(apiPath("/api/catalogo-leve.json" + filtro), 2);
        }
      } catch (e) {
        if (!/HTTP 404/.test(String((e && e.message) || ""))) throw e;
      }
      if (!dados || !Array.isArray(dados.canais)) {
        dados = await pegarJson(apiPath("/api/catalogo.json"));
        texto = "";
      }
      if (!dados || !Array.isArray(dados.canais)) return null;
      return comTexto ? { dados, texto } : dados;
    } catch (e) {
      throw new Error(
        "O servidor local não devolveu o catálogo (" + (e.message || "falha de rede") + ")."
      );
    }
  }

  /**
   * Episódios de uma série agrupada no servidor local. O catálogo leve leva só
   * o card; a lista de episódios chega aqui quando a série é aberta.
   */
  async function seriesLocal(serieKey) {
    if (!status.disponivel) return null;
    const dados = await pegarJson(
      apiPath("/api/series.json?key=" + encodeURIComponent(serieKey)),
      2,
      30000
    );
    return dados && Array.isArray(dados.episodios) ? dados : null;
  }

  async function canalLocal(slug) {
    if (!status.disponivel) return null;
    try {
      const dados = await pegarJson(
        apiPath("/api/canal?slug=" + encodeURIComponent(slug)),
        2,
        30000
      );
      return dados && dados.canal ? dados.canal : null;
    } catch (e) {
      throw new Error(
        "Transmissão não encontrada no servidor local (" + (e.message || "falha de rede") + ")."
      );
    }
  }

  /**
   * A playlist do backend (/player/playlist-text) só responde com o token da
   * sessão. Colada no campo de link ela daria 401 — então o importador troca
   * o caminho: usa /api/playlists/from-backend, que manda só o token.
   */
  function ehListaDoBackend(url) {
    try {
      const alvo = new URL(String(url || "").trim());
      const api = new URL(cfg.API_URL || "https://eftv.onrender.com");
      if (alvo.host !== api.host) return false;
      return /^\/player\/playlist/i.test(alvo.pathname);
    } catch (_) {
      return false;
    }
  }

  /**
   * Pede ao servidor local para buscar a playlist no backend usando o token
   * da sessão. A M3U (com credenciais) nunca passa pelo navegador: só o token
   * curto e o id do aparelho.
   */
  async function importarBackend(tentativa = true) {
    if (!status.disponivel) return null;
    const sessao = store.getSession();
    if (!sessao || !sessao.access) return null;
    const resposta = await fetch(apiPath("/api/playlists/from-backend"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        access_token: sessao.access,
        refresh_token: sessao.refresh || "",
        device_id: store.deviceId ? store.deviceId() : "",
        api_url: cfg.API_URL || "https://eftv.onrender.com",
      }),
    });
    if (resposta.status === 401 && tentativa) {
      // Access token expirado: renova (o refresh continua no navegador; a M3U
      // não) e tenta de novo com o token novo.
      const api = window.EFTV_API;
      if (api && api.renovarSessao && (await api.renovarSessao())) {
        return importarBackend(false);
      }
    }
    if (!resposta.ok) {
      let detalhe = "";
      try {
        const dados = await resposta.json();
        detalhe = (dados && (dados.error || dados.detail)) || "";
      } catch (_) {}
      throw new Error(detalhe || "Não foi possível importar a playlist no servidor local.");
    }
    const dados = await resposta.json();
    // O /api/status foi lido antes da importação; atualiza a versão local para
    // o cache não ser considerado vencido logo depois de importar.
    const resumo = dados && dados.playlist;
    if (resumo) {
      if (resumo.updatedAt || resumo.updated_at) {
        status.atualizadoEm = String(resumo.updatedAt || resumo.updated_at);
      }
      if (resumo.count !== undefined) status.canais = Number(resumo.count) || status.canais;
      status.playlists = Math.max(status.playlists, 1);
    }
    return dados;
  }

  /**
   * Servidor sem playlist: pede para ele reimportar com a sessão que já está
   * salva no aparelho. Não precisa de token no navegador — serve para quando
   * a lista foi apagada ou o servidor reiniciou sem catálogo.
   */
  async function importarBackendAuto() {
    if (!status.disponivel) return null;
    let resposta;
    try {
      resposta = await fetch(apiPath("/api/playlists/auto"), {
        method: "POST",
        cache: "no-store",
      });
    } catch (_) {
      return null;
    }
    let dados = null;
    try {
      dados = await resposta.json();
    } catch (_) {
      return null;
    }
    if (!resposta.ok || !dados || dados.ok === false) return null;
    if (!dados.importado) return null;
    const resumo = dados.playlist;
    if (resumo) {
      if (resumo.updatedAt || resumo.updated_at) {
        status.atualizadoEm = String(resumo.updatedAt || resumo.updated_at);
      }
      if (resumo.count !== undefined) status.canais = Number(resumo.count) || status.canais;
      status.playlists = Math.max(status.playlists, 1);
    }
    return dados;
  }

  async function lerRespostaLocal(resposta) {
    let dados = null;
    try {
      dados = await resposta.json();
    } catch (_) {
      throw new Error("O servidor local não respondeu como esperado.");
    }
    if (!resposta.ok || !dados || dados.ok === false) {
      throw new Error(
        (dados && (dados.error || dados.detail)) ||
          "Não foi possível concluir a importação."
      );
    }
    return dados;
  }

  /** Importa uma playlist M3U/M3U8 por link no server.py local. */
  async function adicionarPlaylist(url, nome = "") {
    if (!status.disponivel) {
      throw new Error("Inicie o server.py para importar a playlist.");
    }
    const endereco = String(url || "").trim();
    if (!/^https?:\/\//i.test(endereco)) {
      throw new Error("O link precisa começar com http:// ou https://.");
    }
    if (ehListaDoBackend(endereco)) {
      const sessao = store.getSession();
      if (!sessao || !sessao.access) {
        throw new Error(
          "Essa é a playlist da sua conta no EFTV e ela exige login. " +
            'Entre na conta e toque em "Importar da minha conta".'
        );
      }
      return importarBackend();
    }
    const resposta = await fetch(apiPath("/api/playlists"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: endereco, name: String(nome || "").trim() }),
    });
    return lerRespostaLocal(resposta);
  }

  /** Envia um arquivo .m3u/.m3u8 lido no navegador para o server.py local. */
  async function enviarPlaylistArquivo(file) {
    if (!status.disponivel) {
      throw new Error("Inicie o server.py para importar a playlist.");
    }
    if (!file) throw new Error("Escolha um arquivo .m3u ou .m3u8.");
    if (!/\.m3u8?$/i.test(file.name || "")) {
      throw new Error("Escolha um arquivo com extensão .m3u ou .m3u8.");
    }
    const texto = await file.text();
    if (!texto.trim()) throw new Error("O arquivo está vazio.");
    const nome = String(file.name).replace(/\.m3u8?$/i, "");
    const resposta = await fetch(
      apiPath("/api/playlists/upload?name=" + encodeURIComponent(nome)),
      {
        method: "POST",
        headers: { "Content-Type": "text/plain; charset=utf-8" },
        body: texto,
      }
    );
    return lerRespostaLocal(resposta);
  }

  async function listarPlaylists() {
    if (!status.disponivel) return [];
    const resposta = await fetch(apiPath("/api/playlists"), { cache: "no-store" });
    const dados = await lerRespostaLocal(resposta);
    return Array.isArray(dados.playlists) ? dados.playlists : [];
  }

  async function limparPlaylists() {
    if (!status.disponivel) {
      throw new Error("Inicie o server.py para alterar a playlist.");
    }
    const resposta = await fetch(apiPath("/api/playlists/clear"), { method: "POST" });
    return lerRespostaLocal(resposta);
  }

  function absolutizarCanal(canal) {
    if (!canal) return canal;
    const copia = { ...canal };
    if (copia.logo) copia.logo = absoluta(copia.logo);
    if (Array.isArray(copia.fontes)) {
      copia.fontes = copia.fontes.map((f) => ({
        ...f,
        url: absoluta(f.url),
        fallbackUrl: f.fallbackUrl ? absoluta(f.fallbackUrl) : f.fallbackUrl,
      }));
    }
    return copia;
  }

  /**
   * Chave de versão do catálogo local. Inclui o processo do servidor porque
   * as referências de stream expiram quando ele reinicia.
   */
  function versaoLocal() {
    return [status.atualizadoEm || "", status.processo || ""].filter(Boolean).join("|");
  }

  function statusTexto() {
    if (!status.testado) return "Verificando servidor local…";
    if (!status.disponivel) {
      return "Servidor local não encontrado. Rode o server.py: ele busca o catálogo no Render.";
    }
    const onde = status.mesmoServidor ? "nesta origem" : status.base;
    const canais = status.canais ? ` · ${status.canais} canais` : "";
    const app = status.web ? ` · servidor v${status.web}` : "";
    return `Proxy local ativo em ${onde}${canais}${app}. Streams passam pelo servidor.`;
  }

  window.EFTV_SOURCE = {
    detectar,
    definirProxy,
    baseConfigurada,
    proxyUrl,
    remotePlaylistUrl,
    candidatos,
    candidatosFonte,
    catalogoLocal,
    seriesLocal,
    canalLocal,
    importarBackend,
    importarBackendAuto,
    adicionarPlaylist,
    enviarPlaylistArquivo,
    listarPlaylists,
    limparPlaylists,
    absolutizarCanal,
    absoluta,
    varianteHls,
    ehUrlProxy,
    catalogoFresco,
    versaoLocal,
    status: () => ({ ...status }),
    statusTexto,
  };
})();
