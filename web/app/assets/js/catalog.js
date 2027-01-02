/* ============================================================
   EFTV — Catálogo
   Carrega canais/categorias da API, da playlist licenciada ou do
   servidor local (modo self-hosted). Sem conteúdo de demonstração.
   Espelha busca sem acento, filtros, categorias, "Abertos" e A-Z.
   ============================================================ */

(() => {
  "use strict";

  const store = window.EFTV_STORE;
  const playlist = window.EFTV_PLAYLIST;
  const source = window.EFTV_SOURCE;

  // Versão da estrutura do catálogo guardado. A 6 era o catálogo completo
  // (com todos os episódios); a 7 é o catálogo leve, um card por série; a 8
  // permite cache parcial (canais na abertura, filmes/séries sob demanda).
  // Cache de versão antiga é descartado sem ser lido: um registro de ~90 MB
  // no IndexedDB levava o navegador da TV à tela branca.
  // v9: corrige cache antigo que guardou canal ao vivo com aoVivo=false
  // (mostrava dura??o de ~1 min e parava no fim da janela HLS).
  const CATALOGO_VERSAO = 9;

  // Tipos do catálogo local. O servidor entrega um por vez em
  // /api/catalogo-leve.json?tipo=... para a TV não parsear 57 mil cards.
  const TIPOS_CATALOGO = ["canal", "filme", "serie"];

  // Acesso curto ao proxy de streams do Render (não é o access token).
  // Fica só em memória: o token vai na URL do manifesto/segmento.
  const acessoRender = { token: "", exp: 0, proxy: "" };

  function guardarAcessoRender(dados) {
    if (!dados) return;
    if (dados.streamToken) acessoRender.token = String(dados.streamToken);
    if (dados.streamTokenExp) acessoRender.exp = Number(dados.streamTokenExp) || 0;
    if (dados.proxy) acessoRender.proxy = String(dados.proxy);
  }

  async function garantirTokenRender() {
    const agora = Math.floor(Date.now() / 1000);
    if (acessoRender.token && acessoRender.exp - agora > 300) return acessoRender.token;
    const dados = await window.EFTV_API.tokenCatalogo();
    guardarAcessoRender(dados);
    if (!acessoRender.token) throw new Error("O servidor não entregou o token do player.");
    return acessoRender.token;
  }

  function baseProxyRender() {
    if (acessoRender.proxy) return acessoRender.proxy;
    const api = String(window.EFTV_CONFIG.API_URL || "").replace(/\/+$/, "");
    return api + "/player/proxy";
  }

  async function fonteRender(item) {
    if (!item || !item.ref) throw new Error("Este canal não tem referência de stream.");
    const token = await garantirTokenRender();
    const url =
      baseProxyRender() +
      "?ref=" +
      encodeURIComponent(item.ref) +
      "&token=" +
      encodeURIComponent(token);
    return {
      url,
      tipo: item.streamType || "hls",
      headers: null,
      fallbackUrl: null,
      fallbackTipo: null,
    };
  }

  // O catálogo persistido não guarda a URL real do stream (credencial do
  // provedor). A reprodução resolve a URL no servidor local pelo slug; no
  // caminho do backend, a lista é buscada de novo a cada sessão.
  function semCredenciais(canais) {
    return (canais || []).map((item) => {
      const copia = { ...item };
      delete copia.url;
      delete copia.headers;
      if (Array.isArray(copia.episodios)) {
        copia.episodios = copia.episodios.map((ep) => {
          const e = { ...ep };
          delete e.url;
          delete e.headers;
          return e;
        });
      }
      return copia;
    });
  }

  // Mesmas regras do FreeTv.kt: emissoras abertas + exclusões dos canais
  // pagos da mesma família. O grupo também pode marcar "aberto".
  const ABERTOS = [
    { nome: "globo", exclui: ["globonews", "globoplay", "premiere", "telecine", "canal globo"] },
    { nome: "record", exclui: [] },
    { nome: "sbt", exclui: [] },
    { nome: "band", exclui: ["bandsports", "band sports", "bandnews", "band news", "band play"] },
    { nome: "redetv", exclui: [] },
    { nome: "rede tv", exclui: [] },
    { nome: "cultura", exclui: [] },
    { nome: "tv brasil", exclui: [] },
    { nome: "gazeta", exclui: [] },
    { nome: "aparecida", exclui: [] },
    { nome: "cancaonova", exclui: [] },
    { nome: "canção nova", exclui: [] },
    { nome: "rede vida", exclui: [] },
    { nome: "loading", exclui: [] },
    { nome: "ideal tv", exclui: [] },
    { nome: "futura", exclui: [] },
    { nome: "tv senado", exclui: [] },
    { nome: "tv camara", exclui: [] },
    { nome: "tv justica", exclui: [] },
    { nome: "tv assembleia", exclui: [] },
    { nome: "record news", exclui: [] },
  ];

  // Conteúdo adulto: filtrado enquanto o ajuste estiver desligado. A regex
  // evita normalize()/NFD por item: normalizar 45 mil filmes na abertura da
  // aba era uma das tarefas longas que travavam a TV.
  const ADULTO_RE = /(?:[aáàâã]dult|xxx|p[oóô]rn|s[eé]xy|[eé]r[oó]tic|\+18|18\+)/i;

  const ICONES_CATEGORIA = {
    todos: "📺",
    abertos: "📡",
    tv: "🏠",
    noticias: "🗞️",
    esportes: "⚽",
    filmes: "🎬",
    series: "📺",
    novelas: "🎭",
    infantil: "🧸",
    documentarios: "🌍",
    musica: "🎵",
    religiosos: "🙏",
    adultos: "🔞",
    outros: "📁",
    animes: "🎌",
    variedades: "🎪",
    "24h": "🕓",
    streaming: "📱",
  };

  function normalizar(texto) {
    return String(texto || "")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .trim();
  }

  const ABERTOS_NORMALIZADOS = ABERTOS.map((regra) => ({
    nome: normalizar(regra.nome),
    exclui: regra.exclui.map(normalizar),
  }));

  function ehAberto(item) {
    const nome = normalizar(item && (item.nome || item.name));
    for (const regra of ABERTOS_NORMALIZADOS) {
      if (!nome.includes(regra.nome)) continue;
      if (regra.exclui.some((termo) => nome.includes(termo))) continue;
      return true;
    }
    const grupo = normalizar(item && (item.grupo || item.group_title || item.group));
    return grupo.includes("aberto");
  }

  function ehAdulto(item) {
    // O catálogo normalizado já traz "adulto" calculado. Confiar nele evita
    // repetir normalize()/includes em 57 mil itens a cada filtro na TV.
    if (item && typeof item.adulto === "boolean") return item.adulto;
    if (item && item.is_adult) return true;
    return ADULTO_RE.test(
      (item.nome || "") + " " + (item.grupo || "") + " " + (item.categoria || "")
    );
  }

  function tipoDoCanalLocal(canal) {
    // O servidor local já manda o tipo (canal/filme/série) na mesma regra do
    // backend. O fallback só vale para respostas antigas em cache.
    if (canal.tipo) return canal.tipo;
    const categoria = normalizar(canal.categoria);
    if (["series", "novelas", "animes", "anime"].includes(categoria)) return "serie";
    const grupo = normalizar(canal.grupo);
    if (/^series?\b|\bnovelas?\b|\banimes?\b|\bdoramas?\b|\btemporadas?\b/.test(grupo)) return "serie";
    if (/^filmes?\b|\bmovies?\b|\bcinema\b/.test(grupo)) return "filme";
    if (canal.aoVivo) return "canal";
    return "filme";
  }

  /**
   * Agrupa os episódios do catálogo local em cards de série, como o
   * montarCatalogo da playlist e o SeriesActivity do Android: deduplica
   * (temporada, episódio), ordena e mantém o slug de cada episódio para o
   * player resolver a fonte em /api/canal.
   */
  function agruparSeriesLocais(canais) {
    const series = new Map();
    const resultado = [];

    canais.forEach((canal) => {
      if (canal.tipo !== "serie") {
        resultado.push(canal);
        return;
      }

      const info = playlist.parseSeries(canal.nome);
      if (!info) {
        // Grupo de série sem marcador de episódio: fica solto, como antes.
        resultado.push({ ...canal, episodios: [] });
        return;
      }

      let serie = series.get(info.key);
      if (!serie) {
        serie = {
          id: "s" + playlist.hash(info.key),
          nome: info.title,
          slug: playlist.slugify(info.title) || "serie",
          grupo: canal.grupo,
          categoria: canal.categoria || "series",
          aoVivo: false,
          tipo: "serie",
          adulto: canal.adulto,
          logo: canal.logo || null,
          url: null,
          local: true,
          episodios: [],
          _vistos: new Set(),
        };
        series.set(info.key, serie);
        resultado.push(serie);
      }

      // Mesma temporada/episódio repetido pelo provedor: fica o primeiro.
      const chaveEpisodio = `${info.season}:${info.episode}`;
      if (serie._vistos.has(chaveEpisodio)) return;
      serie._vistos.add(chaveEpisodio);

      const rotulo = info.episodeTitle ? ` · ${info.episodeTitle}` : "";
      serie.episodios.push({
        id: canal.id,
        nome: `${info.title} — T${info.season} E${info.episode}${rotulo}`,
        slug: canal.slug,
        episodioTitulo: info.episodeTitle,
        temporada: info.season,
        episodio: info.episode,
        grupo: canal.grupo,
        categoria: canal.categoria || "series",
        tipo: "serie",
        aoVivo: false,
        streamType: null,
        adulto: canal.adulto,
        logo: canal.logo || serie.logo,
        url: null,
        local: true,
      });
      if (!serie.logo && canal.logo) serie.logo = canal.logo;
    });

    series.forEach((serie) => {
      serie.episodios.sort(
        (a, b) => a.temporada - b.temporada || a.episodio - b.episodio
      );
      serie.temporadas = new Set(serie.episodios.map((ep) => ep.temporada)).size;
      serie.totalEpisodios = serie.episodios.length;
      delete serie._vistos;
    });

    // Slugs únicos e estáveis para deep links (?canal=slug).
    const slugs = new Set();
    resultado.forEach((card) => {
      let slug = card.slug || playlist.slugify(card.nome) || "item";
      if (slugs.has(slug)) slug = `${slug}-${String(card.id).slice(-4)}`;
      slugs.add(slug);
      card.slug = slug;
    });

    return resultado;
  }

  function normalizarCanaisLocal(dados, opcoes = {}) {
    const categorias = [{ id: "todos", nome: "Todos", icone: "📺" }];
    const vistos = new Set(["todos"]);
    (dados.categorias || []).forEach((cat) => {
      const id = String(cat.id || cat.slug || "").trim();
      if (!id || vistos.has(id)) return;
      vistos.add(id);
      categorias.push({
        id,
        nome: cat.nome || cat.name || id,
        icone: cat.icone || cat.icon || ICONES_CATEGORIA[id] || "📺",
      });
    });

    const canais = (dados.canais || []).map((canal, indice) => {
      const categoria = String(canal.categoria || "outros");
      const tipo = tipoDoCanalLocal(canal);
      const nome = canal.nome || canal.name || "Canal " + (indice + 1);
      const slug = canal.slug || "local-" + indice;
      return {
        id: "l" + slug,
        nome,
        slug,
        grupo: canal.grupo || canal.group || "",
        categoria,
        // O servidor marca todo stream HLS como "ao vivo"; série continua
        // série (com temporadas) mesmo que o provedor entregue em HLS.
        aoVivo: tipo === "canal",
        tipo,
        streamType: null,
        adulto: categoria === "adultos" || ehAdulto({ nome, grupo: canal.grupo, categoria }),
        logo: canal.logo ? source.absoluta(canal.logo) : null,
        url: null,
        local: true,
        // Catálogo leve: card de série com episódios sob demanda (o mesmo
        // formato usado pelo catálogo do Render).
        serieKey: canal.serieKey || null,
        totalEpisodios: Number(canal.totalEpisodios) || 0,
        temporadas: Number(canal.temporadas) || 0,
      };
    });

    // Categoria virtual de emissoras abertas, igual ao catálogo do Render.
    // Só faz sentido para canais: checar 45 mil filmes com 22 regras era o
    // maior custo ao abrir a aba de filmes na TV.
    if (opcoes.tipo === undefined || opcoes.tipo === "canal") {
      const jaTemAbertos = categorias.some((cat) => normalizar(cat.nome) === "abertos");
      if (!jaTemAbertos && canais.some((c) => ehAberto(c))) {
        categorias.splice(1, 0, { id: "abertos", nome: "Abertos", icone: "📡" });
      }
    }

    // Respostas por tipo do servidor novo já vêm com um card por série, slugs
    // únicos e sem episódios. Pular o agrupamento/deduplicação evita duas
    // passadas sobre 45 mil filmes na abertura da aba.
    if (opcoes.agrupado) return { canais, categorias };
    return { canais: agruparSeriesLocais(canais), categorias };
  }

  /**
   * Catálogo do Render: itens com ref opaca e sem URL. O stream é montado no
   * proxy do backend na hora de reproduzir (token curto em memória).
   */
  function normalizarCanaisRender(dados) {
    const categorias = [{ id: "todos", nome: "Todos", icone: "📺" }];
    const vistos = new Set(["todos"]);
    (dados.categorias || []).forEach((cat) => {
      const id = String(cat.id || cat.slug || "").trim();
      if (!id || vistos.has(id)) return;
      vistos.add(id);
      categorias.push({
        id,
        nome: cat.nome || cat.name || id,
        grupo: cat.grupo || cat.group || "",
        total: Number(cat.total) || 0,
        icone: cat.icone || cat.icon || ICONES_CATEGORIA[id] || "📺",
      });
    });

    const canais = (dados.canais || []).map((canal, indice) => {
      const grupo = canal.grupo || canal.group || "";
      const categoria = String(canal.categoria || "");
      // O backend já classifica e agrupa as séries (um card por série). Usa o
      // tipo/aoVivo entregues; o fallback antigo vale para catálogos legados.
      const tipo = canal.tipo || tipoDoCanalLocal(canal);
      const nome = canal.nome || canal.name || "Canal " + (indice + 1);
      const slug = canal.slug || "render-" + indice;
      return {
        id: "r" + slug,
        nome,
        slug,
        grupo,
        categoria,
        aoVivo: canal.aoVivo != null ? !!canal.aoVivo : tipo === "canal",
        tipo,
        streamType: canal.streamType || null,
        adulto: ehAdulto({ nome, grupo, categoria }),
        logo: canal.logo || null,
        url: null,
        local: false,
        remoto: true,
        ref: canal.ref || null,
        serieKey: canal.serieKey || null,
        totalEpisodios: Number(canal.totalEpisodios) || 0,
        temporadas: Number(canal.temporadas) || 0,
      };
    });

    // Categoria virtual de emissoras abertas (mesma regra do app Android).
    // Se a playlist já tem um grupo "Abertos", não duplica a entrada.
    const jaTemAbertos = categorias.some((cat) => normalizar(cat.nome) === "abertos");
    if (!jaTemAbertos && !vistos.has("abertos") && canais.some((c) => ehAberto(c))) {
      categorias.splice(1, 0, { id: "abertos", nome: "Abertos", icone: "📡" });
    }

    return { canais, categorias };
  }

  const catalog = {
    canais: [],
    categorias: [],
    carregado: false,
    demo: false,
    local: false,
    erro: null,
    erroPlaylist: null,
    erroLocal: null,
    erroRender: null,
    fonte: null,
    // Catálogo parcial: só os tipos já baixados estão em memória. O restante
    // é buscado ao abrir a aba correspondente (filmes/séries/busca).
    parcial: false,
    tipos: new Set(TIPOS_CATALOGO),
    // Tipos que já estão salvos no IndexedDB (podem ser lidos sem rede).
    tiposCache: new Set(),
    total: 0,
    _mapa: new Map(),
    _porCat: new Map(),
    _carregandoTipos: new Map(),

    /**
     * Lê o catálogo guardado só quando os metadados leves dizem que ele serve.
     * Um registro antigo de ~90 MB era aberto apenas para comparar a versão e
     * já estourava a memória da TV; agora ele é descartado sem ser lido.
     */
    async _lerCatalogoGuardado(estadoLocal) {
      if (!(estadoLocal && estadoLocal.disponivel)) {
        return store.getCatalogCacheAsync();
      }
      const meta = store.getCatalogMeta ? store.getCatalogMeta() : null;
      const versao = source && source.versaoLocal ? source.versaoLocal() : "";
      const invalido =
        !meta ||
        meta.version !== CATALOGO_VERSAO ||
        (meta.fonte === "local" && !!versao && meta.fonteAtualizadaEm !== versao);
      if (invalido) {
        try {
          await store.clearCatalogCacheAsync();
        } catch (_) {}
        return null;
      }
      // O catálogo local é lido por tipo em carregarLocal (na abertura só os
      // canais). Devolver o registro completo aqui faria a TV clonar 57 mil
      // itens sem necessidade.
      if (meta.fonte === "local") return null;
      return store.getCatalogCacheAsync();
    },

    async carregar(forcar = false) {
      // Detecta o server.py mesmo quando o catálogo vem do backend: é o que
      // ativa o proxy dos streams na mesma origem (localhost/LAN).
      let estadoLocal = null;
      if (source) {
        try {
          estadoLocal = await source.detectar();
        } catch (_) {}
      }
      // Usa cache local por 6h (igual ao app Android). O catálogo real fica
      // no IndexedDB porque pode ter dezenas de milhares de itens.
      const cache = await this._lerCatalogoGuardado(estadoLocal);
      const seisHoras = 6 * 60 * 60 * 1000;
      const versaoLocal =
        estadoLocal && estadoLocal.disponivel
          ? source && source.versaoLocal
            ? source.versaoLocal()
            : estadoLocal.atualizadoEm || ""
          : "";
      // Catálogo local vale enquanto a versão/processo do servidor não muda:
      // as referências de stream expiram quando o server.py reinicia. Os
      // demais catálogos usam a janela de 6h.
      const mesmaVersao =
        !!(cache && cache.fonte === "local" && cache.fonteAtualizadaEm && versaoLocal) &&
        cache.fonteAtualizadaEm === versaoLocal;
      const dentroDaJanela = !!(cache && cache.salvoEm && Date.now() - cache.salvoEm < seisHoras);
      // Cache do servidor local só vale com a versão exata: reutilizar por 6h
      // serviria referências de stream que já morreram no restart.
      const cacheValido =
        cache && cache.fonte === "local" ? mesmaVersao : mesmaVersao || dentroDaJanela;
      // Com um servidor local ativo, o catálogo do Render não deve ser
      // reaproveitado: os streams dele passam pelo Render, que o provedor
      // bloqueia. Recarrega o catálogo do servidor local.
      const prefereLocal =
        !!(estadoLocal && estadoLocal.disponivel) && !!cache && cache.fonte !== "local";
      if (
        !forcar &&
        !prefereLocal &&
        cache &&
        cache.version === CATALOGO_VERSAO &&
        cache.seriesAgrupadas === true &&
        cache.salvoEm &&
        !cache.demo &&
        cacheValido &&
        Array.isArray(cache.canais) &&
        cache.canais.length &&
        // Cache sem URLs serve para local e Render; nos demais caminhos é
        // preciso buscar a lista de novo para tocar (sem persistir a URL).
        !(cache.sanitizado && !["local", "render"].includes(cache.fonte))
      ) {
        this.aplicar(
          cache.canais,
          cache.categorias,
          !!cache.demo,
          cache.fonte || "cache",
          !!cache.local,
          cache.fonte === "local" && Array.isArray(cache.tipos)
            ? { tipos: cache.tipos, parcial: !!cache.parcial, total: cache.total }
            : null
        );
        return this;
      }

      const cacheAnterior =
        cache && !cache.demo && Array.isArray(cache.canais) && cache.canais.length ? cache : null;
      this.erroPlaylist = null;
      this.erroLocal = null;
      this.erroRender = null;
      let erro = null;

      try {
        const dados = await this._buscar(forcar);
        if (!dados || !dados.canais.length) throw new Error("O catálogo veio vazio.");
        this.aplicar(
          dados.canais,
          dados.categorias,
          false,
          dados.fonte,
          dados.fonte === "local",
          dados.fonte === "local" && Array.isArray(dados.tipos)
            ? { tipos: dados.tipos, parcial: !!dados.parcial, total: dados.total }
            : null
        );
        let versaoFonte = "";
        if (dados.fonte === "local" && source) {
          versaoFonte =
            source.versaoLocal && source.versaoLocal()
              ? source.versaoLocal()
              : source.status().atualizadoEm || "";
        } else if (dados.fonte === "render") {
          versaoFonte = dados.atualizadoEm || "";
        }
        // Catálogo local parcial já é gravado por tipo em carregarLocal/
        // carregarTipo; gravar o registro inteiro aqui anularia o ganho.
        const localParcial =
          dados.fonte === "local" &&
          (!!dados.parcial ||
            (Array.isArray(dados.tipos) && dados.tipos.length < TIPOS_CATALOGO.length));
        if (!localParcial) {
          await store.setCatalogCacheAsync({
            version: CATALOGO_VERSAO,
            fonte: dados.fonte,
            canais: semCredenciais(this.canais),
            categorias: this.categorias,
            demo: false,
            local: this.local,
            sanitizado: true,
            seriesAgrupadas: true,
            parcial: this.parcial,
            tipos: Array.from(this.tipos),
            total: this.total,
            fonteAtualizadaEm: versaoFonte,
          });
        }
        return this;
      } catch (e) {
        erro = e;
      }

      // Falha de rede não apaga o catálogo que já está no aparelho.
      if (cacheAnterior) {
        this.aplicar(
          cacheAnterior.canais,
          cacheAnterior.categorias,
          !!cacheAnterior.demo,
          cacheAnterior.fonte || "cache",
          !!cacheAnterior.local
        );
        this.erro = erro;
        return this;
      }

      this.erro = erro;
      throw erro;
    },

    _dadosLocais() {
      return {
        canais: this.canais,
        categorias: this.categorias,
        fonte: "local",
        parcial: this.parcial,
        tipos: Array.from(this.tipos),
        total: this.total,
      };
    },

    /**
     * Grava só os cards de um tipo no IndexedDB e atualiza os metadados
     * leves. Os metadados são atualizados na hora (em memória/TV) para duas
     * abas abertas em seguida não apagarem uma à outra; o registro grande vai
     * para o banco em segundo plano.
     */
    async _salvarTipoCache(tipo, normalizado, total, texto) {
      try {
        const versao =
          source.versaoLocal && source.versaoLocal()
            ? source.versaoLocal()
            : source.status().atualizadoEm || "";
        const tipos = new Set(this.tiposCache || []);
        tipos.add(tipo);
        this.tiposCache = tipos;
        store.setCatalogMeta({
          version: CATALOGO_VERSAO,
          fonte: "local",
          fonteAtualizadaEm: versao,
          parcial: true,
          tipos: Array.from(tipos),
          total: Number(total) || 0,
          salvoEm: Date.now(),
        });
        const registro = {
          version: CATALOGO_VERSAO,
          fonte: "local",
          tipo,
          fonteAtualizadaEm: versao,
        };
        if (texto) {
          registro.texto = texto;
        } else {
          // Servidor antigo/sem texto: guarda os cards já normalizados.
          registro.canais = semCredenciais(normalizado.canais || []);
          registro.categorias = normalizado.categorias || [];
        }
        const ok = await store.setCatalogTipoAsync(tipo, registro);
        if (!ok) {
          tipos.delete(tipo);
          this.tiposCache = tipos;
        }
      } catch (_) {}
    },

    _mesclarTipo(alvo, normalizado, total, salvar, texto) {
      const categorias = this.categorias.slice();
      const vistas = new Set(categorias.map((cat) => cat.id));
      (normalizado.categorias || []).forEach((cat) => {
        if (!cat || !cat.id || vistas.has(cat.id)) return;
        vistas.add(cat.id);
        categorias.push(cat);
      });
      const novos = (normalizado.canais || []).filter(
        (item) => !this._mapa.has(String(item.id))
      );
      const tipos = new Set(this.tipos);
      tipos.add(alvo);
      const totalFinal = Number(total) || this.total;
      this.aplicar(this.canais.concat(novos), categorias, false, "local", true, {
        tipos: Array.from(tipos),
        parcial: true,
        total: totalFinal,
      });
      if (salvar) {
        // Fora do caminho crítico: os cards aparecem primeiro e a gravação em
        // blocos acontece quando o navegador estiver livre. Sem isso, o put de
        // 45 mil filmes congelava a TV por vários segundos logo após a aba.
        const gravar = () =>
          this._salvarTipoCache(alvo, normalizado, totalFinal, texto);
        if (typeof window.requestIdleCallback === "function") {
          window.requestIdleCallback(gravar, { timeout: 5000 });
        } else {
          setTimeout(gravar, 1200);
        }
      }
    },

    /**
     * Modo self-hosted: carrega o catálogo magro do server.py sem login.
     * As URLs só são resolvidas em /api/canal quando o canal é aberto.
     *
     * A abertura baixa só os canais ao vivo (~450 KB); filmes (~9 MB) e
     * séries (~2,5 MB) são buscados por carregarTipo quando a aba é aberta.
     */
    async carregarLocal(forcar = false) {
      try {
        const estado = await source.detectar();
        if (!estado.disponivel) return false;
        const versao =
          source.versaoLocal && source.versaoLocal()
            ? source.versaoLocal()
            : source.status().atualizadoEm || "";

        // Sem forçar, reaproveita o IndexedDB quando a versão do servidor não
        // mudou. Exige a versão exata: referências de stream morrem no
        // restart do server.py.
        if (!forcar) {
          const meta = store.getCatalogMeta ? store.getCatalogMeta() : null;
          const valido =
            !!meta &&
            meta.version === CATALOGO_VERSAO &&
            meta.fonte === "local" &&
            !!versao &&
            meta.fonteAtualizadaEm === versao;
          if (valido) {
            if (meta.parcial === false) {
              // Cache de catálogo inteiro (servidor antigo ou catálogo não
              // local): um único registro em "atual".
              const cache = await store.getCatalogCacheAsync();
              if (
                cache &&
                cache.version === CATALOGO_VERSAO &&
                Array.isArray(cache.canais) &&
                cache.canais.length
              ) {
                this.aplicar(cache.canais, cache.categorias, false, "local", true);
                this.tiposCache = new Set(TIPOS_CATALOGO);
                return true;
              }
            } else if (Array.isArray(meta.tipos) && meta.tipos.includes("canal")) {
              // Abertura: lê só o registro dos canais (~2,4 mil cards), sem
              // structured-clonar os 57 mil itens do catálogo inteiro.
              const rec = await store.getCatalogTipoAsync("canal");
              if (rec && rec.version === CATALOGO_VERSAO) {
                let normalizado = null;
                if (typeof rec.texto === "string" && rec.texto) {
                  try {
                    const dados = JSON.parse(rec.texto);
                    if (Array.isArray(dados.canais)) {
                      normalizado = normalizarCanaisLocal(dados, {
                        agrupado: true,
                        tipo: "canal",
                      });
                    }
                  } catch (_) {}
                } else if (
                  Array.isArray(rec.canais) &&
                  Array.isArray(rec.categorias)
                ) {
                  normalizado = { canais: rec.canais, categorias: rec.categorias };
                }
                if (normalizado) {
                  this.aplicar(
                    normalizado.canais,
                    normalizado.categorias,
                    false,
                    "local",
                    true,
                    {
                      tipos: ["canal"],
                      parcial: true,
                      total: meta.total,
                    }
                  );
                  this.tiposCache = new Set(meta.tipos);
                  return true;
                }
              }
            }
          }
        }

        // Cache ausente/vencido: limpa tudo para não misturar versões.
        try {
          await store.clearCatalogCacheAsync();
        } catch (_) {}
        this.tiposCache = new Set();

        const resposta = await source.catalogoLocal("canal", true);
        const dados = resposta && resposta.dados;
        const texto = (resposta && resposta.texto) || "";
        if (!dados) return false;
        const parcial = !!dados.parcial;
        const normalizado = normalizarCanaisLocal(dados, {
          agrupado: parcial,
          tipo: parcial ? String(dados.tipo || "canal") : undefined,
        });
        const total = Number(dados.total) || normalizado.canais.length;
        if (!normalizado.canais.length && !(parcial && total > 0)) {
          this.erroLocal = new Error(
            "O servidor local respondeu, mas não tem playlists. Importe uma playlist na versão local."
          );
          return false;
        }
        this.aplicar(
          normalizado.canais,
          normalizado.categorias,
          false,
          "local",
          true,
          {
            tipos: parcial ? [String(dados.tipo || "canal")] : TIPOS_CATALOGO,
            parcial,
            total,
          }
        );
        if (parcial) {
          await this._salvarTipoCache("canal", normalizado, total, texto);
        } else {
          await store.setCatalogCacheAsync({
            version: CATALOGO_VERSAO,
            fonte: "local",
            canais: semCredenciais(this.canais),
            categorias: this.categorias,
            demo: false,
            local: true,
            sanitizado: true,
            seriesAgrupadas: true,
            parcial: false,
            tipos: TIPOS_CATALOGO,
            total,
            fonteAtualizadaEm: versao,
          });
        }
        return true;
      } catch (e) {
        this.erroLocal = e;
        return false;
      }
    },

    /** O tipo já está em memória? (Catálogos completos têm todos.) */
    tipoCarregado(tipo) {
      return !this.parcial || this.tipos.has(String(tipo || ""));
    },

    temConteudo() {
      return this.canais.length > 0 || (this.parcial && this.total > 0);
    },

    /**
     * Busca um tipo que ficou faltando no catálogo parcial. O resultado é
     * mesclado ao catálogo em memória e regravado no IndexedDB.
     */
    async carregarTipo(tipo) {
      const alvo = String(tipo || "");
      if (!TIPOS_CATALOGO.includes(alvo)) return true;
      if (!this.parcial || this.tipos.has(alvo)) return true;
      const emAndamento =
        this._carregandoTipos && this._carregandoTipos.get(alvo);
      if (emAndamento) return emAndamento;

      const promessa = (async () => {
        try {
          // 1) Já está no IndexedDB: lê só os cards desse tipo, sem rede.
          if (this.tiposCache && this.tiposCache.has(alvo)) {
            const rec = await store.getCatalogTipoAsync(alvo);
            if (rec && rec.version === CATALOGO_VERSAO) {
              if (typeof rec.texto === "string" && rec.texto) {
                // Cache novo: guarda o JSON bruto e normaliza na leitura.
                try {
                  const dados = JSON.parse(rec.texto);
                  if (Array.isArray(dados.canais)) {
                    const normalizado = normalizarCanaisLocal(dados, {
                      agrupado: true,
                      tipo: alvo,
                    });
                    this._mesclarTipo(
                      alvo,
                      normalizado,
                      Number(dados.total) || this.total,
                      false
                    );
                    return true;
                  }
                } catch (_) {}
              } else if (
                Array.isArray(rec.canais) &&
                Array.isArray(rec.categorias)
              ) {
                // Cache antigo (cards já normalizados).
                this._mesclarTipo(alvo, rec, this.total, false);
                return true;
              }
            }
            // Registro corrompido/ausente: busca de novo no servidor.
            this.tiposCache.delete(alvo);
          }

          const estado = await source.detectar();
          if (!estado.disponivel) return false;
          const resposta = await source.catalogoLocal(alvo, true);
          const dados = resposta && resposta.dados;
          const texto = (resposta && resposta.texto) || "";
          if (!dados) return false;
          const parcial = !!dados.parcial;
          const normalizado = normalizarCanaisLocal(dados, {
            agrupado: parcial,
            tipo: parcial ? alvo : undefined,
          });
          if (!parcial) {
            // Servidor antigo devolveu o catálogo inteiro: tem tudo.
            this.aplicar(normalizado.canais, normalizado.categorias, false, "local", true);
            this.tiposCache = new Set(TIPOS_CATALOGO);
            return true;
          }
          const total = Number(dados.total) || this.total;
          this._mesclarTipo(alvo, normalizado, total, true, texto);
          return true;
        } catch (e) {
          this.erroLocal = e;
          return false;
        }
      })();

      if (!this._carregandoTipos) this._carregandoTipos = new Map();
      this._carregandoTipos.set(alvo, promessa);
      try {
        return await promessa;
      } finally {
        this._carregandoTipos.delete(alvo);
      }
    },

    async carregarTipos(tipos) {
      const lista = (Array.isArray(tipos) ? tipos : [tipos]).filter(
        (tipo) =>
          TIPOS_CATALOGO.includes(String(tipo)) && !this.tipoCarregado(tipo)
      );
      for (const tipo of lista) {
        const ok = await this.carregarTipo(tipo);
        if (!ok) return false;
      }
      return true;
    },

    /**
     * Busca o catálogo real como o app Android:
     * 1. URL embutida no build (opcional, builds privados);
     * 2. URL licenciada entregue pelo backend em /player/playlist, baixada
     *    direto pelo navegador ou pelo proxy local (DoH/UA/Referer);
     * 3. texto da playlist entregue pelo backend em /player/playlist-text;
     * 4. catálogo magro do server.py local (self-hosted);
     * 5. catálogo centralizado de /channels.
     * A URL e o texto nunca são logados.
     */
    async _buscar(forcar = false) {
      const temSessao = !!store.getSession();
      const embutida = String(window.EFTV_CONFIG.PLAYLIST_URL || "").trim();

      // Caminho seguro: o servidor local busca a playlist no backend e devolve
      // um catálogo sem URLs. A M3U e as credenciais nunca chegam ao navegador.
      if (temSessao && source && source.importarBackend) {
        let temLocal = false;
        try {
          const estado = await source.detectar();
          temLocal = !!estado.disponivel;
          // Só reimporta a M3U inteira quando o catálogo local está vazio,
          // venceu ou o usuário pediu "Atualizar". Isso evita baixar dezenas
          // de MB do backend a cada abertura.
          if (temLocal && (forcar || !source.catalogoFresco())) {
            await source.importarBackend();
          }
        } catch (e) {
          // Falha na importação (token vencido, backend fora do ar) não
          // impede usar o catálogo que o servidor local já tem.
          this.erroLocal = e;
        }
        if (temLocal) {
          try {
            const local = await this.carregarLocal(forcar);
            if (local) {
              return this._dadosLocais();
            }
          } catch (e) {
            this.erroLocal = e;
          }
        }
      }

      // Sem sessão no navegador, mas com sessão salva no servidor: se ele
      // estiver sem playlist (lista apagada), manda reimportar sozinho.
      if (!temSessao && source && source.importarBackendAuto) {
        try {
          const estado = await source.detectar();
          if (estado.disponivel && !estado.playlists) {
            const dados = await source.importarBackendAuto();
            if (dados) {
              const local = await this.carregarLocal(true);
              if (local) {
                return this._dadosLocais();
              }
            }
          }
        } catch (e) {
          this.erroLocal = e;
        }
      }

      if (embutida && playlist) {
        try {
          return await this._carregarPlaylistUrl(embutida, "playlist-embutida");
        } catch (e) {
          this.erroPlaylist = e;
        }
      }

      // Servidor local (self-hosted) como fallback: catálogo magro, sem URLs.
      try {
        const local = await this.carregarLocal();
        if (local) {
          return this._dadosLocais();
        }
      } catch (_) {}

      // Sem servidor local (PC desligado): o Render entrega o catálogo sem
      // URLs e faz o proxy dos streams por ref opaca. Funciona em qualquer
      // aparelho, sem instalar nada.
      if (temSessao && window.EFTV_API && window.EFTV_API.catalogoRender) {
        try {
          const dados = await window.EFTV_API.catalogoRender();
          const normalizado = normalizarCanaisRender(dados || {});
          if (normalizado.canais.length) {
            guardarAcessoRender(dados);
            return {
              canais: normalizado.canais,
              categorias: normalizado.categorias,
              fonte: "render",
              atualizadoEm: (dados && dados.atualizadoEm) || "",
            };
          }
        } catch (e) {
          this.erroRender = e;
        }
      }

      // Fallback: catálogo centralizado da API (pode estar vazio hoje).
      const [categorias, canais] = await Promise.all([
        window.EFTV_API.categorias(true),
        window.EFTV_API.canaisTodas({ page_size: 100, include_adult: true }),
      ]);
      const lista = normalizarCanais(canais);
      if (!lista.length) {
        if (this.erroRender) {
          throw new Error(
            "Não foi possível carregar a lista pelo servidor: " +
              (this.erroRender.message || "erro desconhecido")
          );
        }
        if (this.erroLocal) {
          throw new Error(
            "Não foi possível carregar a lista pelo servidor local: " +
              (this.erroLocal.message || "erro desconhecido")
          );
        }
        throw new Error(
          "Entre na sua conta para carregar a lista. O catálogo vem do servidor, " +
            "sem expor a playlist."
        );
      }
      return {
        canais: lista,
        categorias: normalizarCategorias(categorias),
        fonte: "api",
      };
    },

    _montarPlaylistTexto(texto, fonte) {
      if (!playlist) return null;
      const itens = playlist.parse(texto);
      if (!itens.length) return null;
      const dados = playlist.montarCatalogo(itens);
      if (!dados.canais.length) return null;
      return { ...dados, fonte };
    },

    async _carregarPlaylistUrl(url, fonte) {
      let destino = String(url || "").trim();
      if (!/^https?:\/\//i.test(destino)) {
        throw new Error("O servidor entregou uma URL de playlist inválida.");
      }

      const estado = await source.detectar();
      const misto = location.protocol === "https:" && /^http:\/\//i.test(destino);
      if (misto && !estado.disponivel) {
        // Página HTTPS não baixa http:// (conteúdo misto). Tenta HTTPS.
        destino = destino.replace(/^http:/i, "https:");
      }

      const tentativas = [];
      const vistos = new Set();
      function adicionar(alvo, proxy, doh) {
        if (!alvo || vistos.has(alvo)) return;
        vistos.add(alvo);
        tentativas.push({ alvo, proxy, doh: !!doh });
      }

      // Em página HTTPS, o proxy same-origin é o único caminho para http://.
      if (misto && estado.disponivel) {
        adicionar(source.remotePlaylistUrl(destino, false), true, false);
        adicionar(source.remotePlaylistUrl(destino, true), true, true);
      }

      adicionar(destino, false, false);

      if (estado.disponivel && !misto) {
        adicionar(source.remotePlaylistUrl(destino, false), true, false);
        adicionar(source.remotePlaylistUrl(destino, true), true, true);
      }

      let ultimoErro = null;
      for (const tentativa of tentativas) {
        try {
          let resposta;
          try {
            resposta = await fetch(tentativa.alvo, {
              cache: "no-store",
              mode: "cors",
              redirect: "follow",
            });
          } catch (_) {
            throw new Error(
              tentativa.proxy
                ? "O proxy local não conseguiu baixar a playlist."
                : "O navegador não conseguiu baixar a playlist do provedor (CORS ou rede)."
            );
          }
          if (!resposta.ok) {
            throw new Error(`O provedor respondeu HTTP ${resposta.status} ao entregar a playlist.`);
          }

          const resultado = await playlist.parseResposta(resposta);
          if (!resultado.itens.length) {
            throw new Error(resultado.diagnostico || playlist.diagnosticar(resultado.amostra));
          }
          const dados = playlist.montarCatalogo(resultado.itens);
          if (!dados.canais.length) {
            throw new Error("A playlist não gerou canais reproduzíveis.");
          }
          return { ...dados, fonte };
        } catch (e) {
          ultimoErro = e;
        }
      }

      throw ultimoErro || new Error("Não foi possível baixar a playlist.");
    },

    aplicar(canais, categorias, demo, fonte, local, opcoes = null) {
      const lista = Array.isArray(canais) ? canais : [];
      // Defesa: canal ao vivo precisa de aoVivo=true para o player usar modo
      // live (sem dura??o finita). Corrige caches antigos.
      for (const c of lista) {
        if (c && c.tipo === "canal" && !c.aoVivo) c.aoVivo = true;
      }
      this.canais = lista;
      this.categorias = Array.isArray(categorias) ? categorias : [];
      this.demo = !!demo;
      this.local = !!local;
      this.fonte = fonte || null;
      this.carregado = true;
      if (opcoes && Array.isArray(opcoes.tipos)) {
        this.tipos = new Set(opcoes.tipos);
        this.parcial = !!opcoes.parcial;
        this.total = Number(opcoes.total) || this.canais.length;
      } else {
        // Catálogo inteiro (playlist, Render ou cache antigo): nada sob demanda.
        this.tipos = new Set(TIPOS_CATALOGO);
        this.parcial = false;
        this.total = this.canais.length;
      }
      this._indexar();
    },

    _indexar() {
      this._mapa = new Map();
      this._porCat = new Map();
      this.canais.forEach((item) => {
        this._mapa.set(String(item.id), item);
        (item.episodios || []).forEach((ep) => this._mapa.set(String(ep.id), ep));
        const chaveCategoria = item.categoria || "";
        let lista = this._porCat.get(chaveCategoria);
        if (!lista) {
          lista = [];
          this._porCat.set(chaveCategoria, lista);
        }
        lista.push(item);
      });
    },

    limpar() {
      this._carregandoTipos = new Map();
      this.tiposCache = new Set();
      this.aplicar([], [], false, null, false);
      return this;
    },

    /**
     * Resolve a transmissão de um item do catálogo local sob demanda.
     * O catálogo magro não carrega URLs; /api/canal devolve as fontes já
     * apontando para /api/proxy (HLS contínuo + fallback TS quando aplicável).
     */
    async fonteLocal(slug) {
      const estado = await source.detectar();
      if (!estado.disponivel) throw new Error("O servidor local não está disponível.");
      const canal = await source.canalLocal(slug);
      if (!canal) throw new Error("Transmissão não encontrada no servidor local.");
      const fontes = (canal.fontes || []).filter((f) => f && f.url);
      if (!fontes.length) throw new Error("O servidor local não informou uma fonte para este canal.");
      const principal = fontes[0];
      const alternativa = fontes[1] || null;
      return {
        url: principal.url,
        tipo: principal.tipo || null,
        headers: null,
        fallbackUrl: principal.fallbackUrl || (alternativa && alternativa.url) || null,
        fallbackTipo: principal.fallbackTipo || (alternativa && alternativa.tipo) || null,
        canal,
      };
    },

    /**
     * Resolve a fonte de qualquer item sem URL: servidor local (slug) ou
     * Render (ref opaca + token curto do proxy).
     */
    async fonteItem(item) {
      if (item && item.ref) return fonteRender(item);
      return this.fonteLocal(item && item.slug);
    },

    /**
     * Busca os episódios de uma série agrupada no Render. O catálogo leva só
     * um card por série; os episódios chegam ao abrir a série.
     */
    async fonteSerie(serieKey) {
      const chave = String(serieKey || "");
      if (!chave) throw new Error("Série indisponível no catálogo.");

      // Catálogo leve do servidor local: os episódios vêm de /api/series.json
      // e o stream é resolvido depois em /api/canal?slug=.
      if (chave.indexOf("l:") === 0 && source && source.seriesLocal) {
        const dados = await source.seriesLocal(chave);
        const lista = Array.isArray(dados && dados.episodios) ? dados.episodios : [];
        return lista.map((ep) => ({
          id: "l" + ep.slug,
          nome: `${(dados && dados.nome) || "Série"} — T${ep.temporada} E${ep.episodio}${
            ep.episodioTitulo ? ` · ${ep.episodioTitulo}` : ""
          }`,
          slug: ep.slug,
          grupo: (dados && dados.grupo) || "",
          categoria: (dados && dados.categoria) || null,
          tipo: "serie",
          aoVivo: false,
          streamType: null,
          episodioTitulo: ep.episodioTitulo || "",
          temporada: Number(ep.temporada) || 1,
          episodio: Number(ep.episodio) || 0,
          logo: ep.logo || (dados && dados.logo) || null,
          url: null,
          local: true,
          serieKey: chave,
          adulto: false,
        }));
      }

      if (!window.EFTV_API || !window.EFTV_API.seriesRender) {
        throw new Error("Série indisponível no catálogo do servidor.");
      }
      const dados = await window.EFTV_API.seriesRender(serieKey);
      const lista = Array.isArray(dados && dados.episodios) ? dados.episodios : [];
      return lista.map((ep) => ({
        id: `${serieKey}:${ep.temporada}:${ep.episodio}`,
        nome: `${(dados && dados.nome) || "Série"} — T${ep.temporada} E${ep.episodio}`,
        slug: `ep-${ep.temporada}x${ep.episodio}-${String(ep.ref || "").slice(0, 8)}`,
        grupo: (dados && dados.grupo) || "",
        categoria: null,
        tipo: "serie",
        aoVivo: false,
        streamType: ep.streamType || "hls",
        episodioTitulo: "",
        temporada: Number(ep.temporada) || 1,
        episodio: Number(ep.episodio) || 0,
        logo: (dados && dados.logo) || null,
        url: null,
        local: false,
        remoto: true,
        ref: ep.ref || null,
        adulto: false,
      }));
    },

    // ---------- Consultas ----------
    todos() {
      return this.canais.slice();
    },

    aoVivo() {
      return this.canais.filter((c) => c.aoVivo || c.tipo === "canal");
    },

    filmes() {
      return this.canais.filter((c) => c.tipo === "filme" || c.categoria === "filmes");
    },

    series() {
      return this.canais.filter((c) => c.tipo === "serie" || c.categoria === "series");
    },

    abertos() {
      return this.canais.filter((c) => c.categoria === "abertos" || ehAberto(c));
    },

    porCategoria(id) {
      if (!id || id === "todos") return this.todos();
      if (id === "abertos") return this.abertos();
      // Índice por categoria: as categorias reais são os grupos da playlist
      // (até 105) e filtrar 57 mil cards 105 vezes travaria no celular.
      const lista = this._porCat.get(id);
      return lista || [];
    },

    buscar(termo) {
      const q = normalizar(termo);
      if (!q) return [];
      return this.canais.filter((c) => {
        const nome = normalizar(c.nome);
        const grupo = normalizar(c.grupo);
        return nome.includes(q) || grupo.includes(q);
      });
    },

    filtrar({ termo = "", categoria = "todos", incluirAdulto = false } = {}) {
      let lista = termo ? this.buscar(termo) : this.porCategoria(categoria);
      if (!incluirAdulto) lista = lista.filter((c) => !ehAdulto(c));
      return lista;
    },

    // Usado pelo gesto secreto dos Ajustes: só libera a opção se existir
    // conteúdo adulto na playlist (ou se ela já estiver ligada).
    temAdulto() {
      return (this.categorias || []).some((c) => c.id === "adultos") ||
        this.canais.some((c) => ehAdulto(c));
    },

    porId(id) {
      return this._mapa.get(String(id)) || null;
    },

    porSlug(slug) {
      return this.canais.find((c) => c.slug === slug) || null;
    },

    contagemCategoria(id, incluirAdulto = true) {
      let lista = this.porCategoria(id);
      if (!incluirAdulto) lista = lista.filter((c) => !ehAdulto(c));
      return lista.length;
    },

    // Índice A-Z dos canais ao vivo (para a barra lateral)
    indiceAZ(lista) {
      const letras = new Set();
      lista.forEach((c) => {
        const primeira = normalizar(c.nome).charAt(0).toUpperCase();
        if (/[A-Z]/.test(primeira)) letras.add(primeira);
      });
      return [...letras].sort();
    },

    // Primeiro índice de uma letra na lista (para pular)
    primeiroIndiceLetra(lista, letra) {
      return lista.findIndex((c) => normalizar(c.nome).charAt(0).toUpperCase() === letra);
    },
  };

  function normalizarCategorias(bruto) {
    if (!Array.isArray(bruto)) return [];
    return bruto.map((c) => ({
      id: c.id ?? c.slug ?? c.name,
      slug: c.slug ?? null,
      nome: c.name ?? c.nome ?? "Categoria",
      icone: c.icon ?? c.icone ?? ICONES_CATEGORIA[c.id] ?? "📺",
      adulto: !!(c.is_adult ?? c.adulto),
    }));
  }

  function normalizarCanais(bruto) {
    const lista = Array.isArray(bruto) ? bruto : (bruto && bruto.channels) || [];
    return lista.map((c, i) => ({
      id: c.id ?? i,
      nome: c.name ?? c.nome ?? "Canal " + (i + 1),
      slug: c.slug ?? String(c.id ?? i),
      grupo: c.group_title ?? c.group ?? c.grupo ?? "",
      categoria: c.category_id ?? c.category ?? c.categoria ?? "tv",
      aoVivo: c.is_live ?? c.aoVivo ?? c.live ?? false,
      tipo: c.kind ?? c.tipo ?? (c.is_live ? "canal" : "filme"),
      streamType: c.stream_type ?? null,
      adulto: !!(c.is_adult ?? c.adulto),
      logo: c.logo ?? c.logo_url ?? null,
      url: c.stream_url ?? c.url ?? null,
    }));
  }

  catalog.normalizar = normalizar;
  catalog.ehAberto = ehAberto;
  catalog.ehAdulto = ehAdulto;

  window.EFTV_CATALOG = catalog;
})();
