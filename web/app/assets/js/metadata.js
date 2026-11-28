/* ============================================================
   EFTV — Metadados de filmes e séries
   Busca sinopse, ano, elenco, direção, roteiro, gêneros, duração,
   país, idioma, emissora, temporadas, episódios, nota, pôster e
   link em fontes públicas e gratuitas (Wikidata, Wikipédia e TVMaze).
   O resultado fica em cache local para não repetir consultas.
   ============================================================ */

(function () {
  "use strict";

  const CACHE_KEY = "eftv:metadata:v2";
  const CACHE_TTL = 30 * 24 * 60 * 60 * 1000; // 30 dias
  const CACHE_VAZIO_TTL = 60 * 60 * 1000; // 1 hora para "não encontrado"
  const TIMEOUT = 9000;
  const MAX_TENTATIVAS = 3;
  const MAX_ELENCO = 12;
  const MAX_GENEROS = 5;
  const MAX_SINOPSE = 1800;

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
    "Q196600",   // telenovela
    "Q63952888", // projeto de série
  ]);
  const TIPOS_RUIDO = new Set([
    "Q3464665",  // temporada de televisão
    "Q21191270", // episódio de série de televisão
    "Q13014087", // franquia
    "Q1210827",  // franquia
  ]);

  const RUIDO_DESCRICAO = /(epis[oó]dio|temporada|season|episode|personagem|character|trilha sonora|soundtrack|[aá]lbum|livro|franquia|franchise|s[eé]rie de filmes|film series|jogo|game|videogame|empresa|company|local|bairro|munic[ií]pio|esta[cç][aã]o de televis[aã]o|canal de televis[aã]o|rede de televis[aã]o|programa de r[aá]dio|banda|typeface|fonte tipogr[aá]fica|fam[ií]lia tipogr[aá]fica)/i;

  const STATUS_TVMAZE = {
    Running: "Em exibição",
    Ended: "Encerrada",
    Canceled: "Cancelada",
    Cancelled: "Cancelada",
    "To Be Determined": "A definir",
    "In Development": "Em desenvolvimento",
  };

  const cacheMemoria = new Map();
  const emAndamento = new Map();
  const filas = new Map();

  function normalizar(texto) {
    return String(texto || "")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/&/g, " e ")
      .replace(/[^a-z0-9]+/g, " ")
      .trim();
  }

  function escaparRegex(texto) {
    return String(texto || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  function removerPrefixoDoGrupo(texto, grupo) {
    let t = String(texto || "");
    const partes = String(grupo || "")
      .split(/\s*[|/»>–—]\s*|\s*:\s*/)
      .map((parte) => parte.trim())
      .filter((parte) => parte.length >= 2);
    for (const parte of partes) {
      const re = new RegExp(
        "^" + escaparRegex(parte) + "\\s*(?:[:\\-|/»>–—]|\\s{2,})\\s*",
        "i"
      );
      t = t.replace(re, "");
    }
    return t;
  }

  function removerPrefixosConhecidos(texto) {
    let t = String(texto || "");
    const prefixoCategoria =
      /^(?:filmes?|s[eé]ries?|series?|canais?|canal|vod|lan[cç]amentos?|cinema|conte[uú]dos?|cat[aá]logo|todos|destaques?|adultos?|animes?|novelas?|doramas?|document[aá]rios?|infantis?|esportes?|not[ií]cias?)\s*(?:[:\-|/»>–—]|\s{2,})\s*/i;
    const prefixoGenero =
      /^(?:a[cç][aã]o|com[eé]dia|drama|terror|suspense|romance|fic[cç][aã]o(?:\s+cient[ií]fica)?|aventura|anima[cç][aã]o|guerra|faroeste|policial|misterio|mist[eé]rio|fantasia|fam[ií]lia|document[aá]rio|infantil|nacional|legendado|dublado|lan[cç]amento|oscar|premiado|cl[aá]ssico)\s*[:\-|/»>–—]\s*/i;
    const palavrasPrefixo =
      /(filme|serie|canal|vod|cinema|lancamento|conteudo|catalogo|destaque|adulto|anime|novela|dorama|documentario|infantil|esporte|noticia|acao|comedia|drama|terror|suspense|romance|ficcao|aventura|animacao|guerra|faroeste|policial|misterio|fantasia|familia|nacional|legendado|dublado|oscar|premiado|classico)/;

    for (let i = 0; i < 6; i++) {
      const antes = t;
      t = t.replace(prefixoCategoria, "");
      t = t.replace(prefixoGenero, "");
      t = t.replace(/^([^:]{1,45}):\s+(.+)$/, (original, prefixo, resto) => {
        return palavrasPrefixo.test(normalizar(prefixo)) ? resto : original;
      });
      if (t === antes) break;
    }
    return t;
  }

  function limparTitulo(nome, grupo) {
    let texto = String(nome || "").trim();
    let ano = 0;

    // Extensão de arquivo.
    texto = texto.replace(/\.(?:mkv|mp4|avi|mov|wmv|flv|webm|m4v|ts|m3u8)$/i, "");

    // Prefixos do provedor/grupo: "Filmes | Ação:", "Séries | Drama:" etc.
    texto = removerPrefixoDoGrupo(texto, grupo);
    texto = removerPrefixosConhecidos(texto);
    texto = removerPrefixoDoGrupo(texto, grupo);
    texto = removerPrefixosConhecidos(texto);

    // Marcadores de episódio e o título do episódio que vem depois.
    texto = texto.replace(/\bS\d{1,2}\s*E\d{1,3}\b.*$/i, " ");
    texto = texto.replace(/\bT\d{1,2}\s*E\d{1,3}\b.*$/i, " ");
    texto = texto.replace(/\b\d{1,2}x\d{1,3}\b.*$/i, " ");
    texto = texto.replace(/\b(?:temporada|season)\s*\.?\s*\d{1,2}\b.*$/i, " ");
    texto = texto.replace(/\b(?:epis[oó]dio|episode|cap[ií]tulo|cap)\s*\.?\s*\d{1,4}\b.*$/i, " ");

    // Ano entre parênteses/colchetes: guarda como referência e remove só ele.
    const anosColchetes = [...texto.matchAll(/[\[(]\s*((?:19|20)\d{2})\s*[\])]/g)];
    if (anosColchetes.length) {
      ano = Number(anosColchetes[anosColchetes.length - 1][1]);
      texto = texto.replace(/[\[(]\s*(?:19|20)\d{2}\s*[\])]/g, " ");
    }

    // Tags entre colchetes e parênteses conhecidas.
    texto = texto.replace(/\[[^\]]*\]/g, " ");
    texto = texto.replace(
      /\((?:dublado|legendado|nacional|4k|uhd|hd|sd|hdr|remaster(?:ed|izado)?|extended|vers[aã]o estendida|novo|lan[cç]amento|completo|full)\)/gi,
      " "
    );

    // Qualidade, idioma, codec e lançamento.
    texto = texto.replace(
      /\b(?:4K|UHD|FHD|HD|SD|HDR10?|DV|LEG|LEGENDADO|DUB|DUBLADO|NACIONAL|NOVO|LAN[CÇ]AMENTO|VIP|CAM|TS|WEB[- ]?DL|BLU[- ]?RAY|BRRIP|BDRIP|HDRIP|DVD[- ]?RIP|REMUX|X264|X265|H\.?264|H\.?265|HEVC|AAC|AC3|DDP?5\.1|DUAL(?:\s+[AÁ]UDIO)?)\b/gi,
      " "
    );
    texto = texto.replace(/\b(?:2160|1080|720|480|360)p\b/gi, " ");
    texto = texto.replace(
      /\b(?:S\d{1,2}|T\d{1,2}|Temporada\s*\d+|Season\s*\d+)\b/gi,
      " "
    );

    // Sobras de separadores e espaços.
    texto = texto.replace(/\s*[-–—:|/»>]\s*$/g, " ");
    texto = texto.replace(/\s{2,}/g, " ").trim();

    // Ano solto no fim: usa como referência, mas não apaga anos que fazem
    // parte do título (Blade Runner 2049, 2012, 1984, 1917…).
    let tituloSemAno = "";
    const anoFinal = texto.match(/\s*[-–—|]?\s*((?:19|20)\d{2})$/);
    if (anoFinal && texto.length > anoFinal[1].length + 1) {
      const candidato = Number(anoFinal[1]);
      if (candidato >= 1900 && candidato <= new Date().getFullYear() + 2) {
        tituloSemAno = texto
          .slice(0, anoFinal.index)
          .replace(/[\s\-–—|]+$/g, "")
          .trim();
        if (!ano) ano = candidato;
      }
    }

    return { titulo: texto, tituloSemAno, ano };
  }

  function extrairAno(nome) {
    return limparTitulo(nome).ano;
  }

  function variantesDeBusca(limpo) {
    const lista = [];
    const adicionar = (valor) => {
      const texto = String(valor || "").replace(/\s{2,}/g, " ").trim();
      if (texto.length < 2) return;
      const chave = normalizar(texto);
      if (!chave) return;
      if (lista.some((item) => normalizar(item) === chave)) return;
      lista.push(texto);
    };

    adicionar(limpo.tituloSemAno);
    adicionar(limpo.titulo);

    const copia = [...lista];
    copia.forEach((texto) => {
      const separador = texto.match(/^(.{3,}?)\s+[–—-]\s+(.+)$/);
      if (separador) adicionar(separador[1]);
    });
    copia.forEach((texto) => {
      const doisPontos = texto.indexOf(":");
      if (doisPontos >= 3) adicionar(texto.slice(0, doisPontos));
    });

    return lista.slice(0, 4);
  }

  function pontuar(consulta, titulo) {
    const q = normalizar(consulta);
    const t = normalizar(titulo);
    if (!q || !t) return 0;
    if (q === t) return 100;
    if (t.startsWith(q + " ") || q.startsWith(t + " ")) return 86;
    if (t.includes(q) || q.includes(t)) return 76;

    const qTokens = q.split(" ").filter((parte) => parte.length > 1);
    const tTokens = t.split(" ").filter((parte) => parte.length > 1);
    if (!qTokens.length || !tTokens.length) return 0;
    const comuns = qTokens.filter((parte) => tTokens.includes(parte)).length;
    const uniao = new Set([...qTokens, ...tTokens]).size;
    return Math.round((comuns / uniao) * 70);
  }

  function pontuarAno(anoEsperado, anoCandidato) {
    if (!anoEsperado || !anoCandidato) return 0;
    const diferenca = Math.abs(anoEsperado - anoCandidato);
    if (diferenca === 0) return 30;
    if (diferenca === 1) return 16;
    if (diferenca === 2) return 6;
    if (diferenca <= 4) return -8;
    return -30;
  }

  function comTimeout(promessa, ms) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Tempo esgotado")), ms || TIMEOUT);
      promessa.then(
        (valor) => {
          clearTimeout(timer);
          resolve(valor);
        },
        (erro) => {
          clearTimeout(timer);
          reject(erro);
        }
      );
    });
  }

  function esperar(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function chaveDaFila(url) {
    if (url.includes("wikidata.org")) return "wikidata";
    if (url.includes("wikipedia.org")) return "wikipedia";
    if (url.includes("api.tvmaze.com")) return "tvmaze";
    return "";
  }

  function agendarNaFila(chave, tarefa) {
    const anterior = (filas.get(chave) || Promise.resolve()).catch(() => {});
    const proxima = anterior.then(async () => {
      // Pequeno intervalo entre chamadas evita rajadas e HTTP 429.
      await esperar(80);
      return tarefa();
    });
    filas.set(chave, proxima.catch(() => {}));
    return proxima;
  }

  async function buscarJsonAgora(url, opcoes = {}) {
    const tentativas = opcoes.tentativas || MAX_TENTATIVAS;
    let ultimoErro = null;

    for (let tentativa = 0; tentativa < tentativas; tentativa++) {
      try {
        const resposta = await comTimeout(
          fetch(url, {
            headers: { Accept: "application/json" },
            mode: "cors",
            cache: "no-store",
          }),
          opcoes.timeout || TIMEOUT
        );

        const retryAfter = Number(
          resposta.headers && resposta.headers.get
            ? resposta.headers.get("Retry-After")
            : 0
        ) || 0;

        if (resposta.status === 429 || resposta.status >= 500) {
          const erro = new Error("HTTP " + resposta.status);
          erro.rateLimit = resposta.status === 429;
          erro.retryAfter = retryAfter;
          ultimoErro = erro;
          if (tentativa < tentativas - 1) {
            const espera = erro.rateLimit
              ? Math.min(8000, 1500 * (tentativa + 1))
              : 600 * (tentativa + 1);
            await esperar(retryAfter ? Math.min(8000, retryAfter * 1000) : espera);
            continue;
          }
          throw erro;
        }

        if (!resposta.ok) {
          const erro = new Error("HTTP " + resposta.status);
          erro.naoRepetir = true;
          throw erro;
        }

        if (typeof resposta.text === "function") {
          const texto = await resposta.text();
          if (!texto) return {};
          try {
            return JSON.parse(texto);
          } catch (_) {
            if (/too many requests|rate limit|you are making/i.test(texto)) {
              const erro = new Error("Limite de requisições");
              erro.rateLimit = true;
              ultimoErro = erro;
              if (tentativa < tentativas - 1) {
                await esperar(Math.min(8000, 1500 * (tentativa + 1)));
                continue;
              }
              throw erro;
            }
            throw new Error("Resposta inválida");
          }
        }

        return await resposta.json();
      } catch (erro) {
        ultimoErro = erro;
        if (erro && erro.naoRepetir) throw erro;
        if (tentativa < tentativas - 1) {
          const espera = erro && erro.rateLimit
            ? Math.min(8000, 1500 * (tentativa + 1))
            : 500 * (tentativa + 1);
          await esperar(espera);
          continue;
        }
        throw erro;
      }
    }

    throw ultimoErro || new Error("Falha na consulta");
  }

  async function buscarJson(url, opcoes = {}) {
    const chave = chaveDaFila(url);
    if (!chave || opcoes.semFila) return buscarJsonAgora(url, opcoes);
    return agendarNaFila(chave, () => buscarJsonAgora(url, opcoes));
  }

  function limparHtml(texto) {
    return String(texto || "")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/p>/gi, "\n\n")
      .replace(/<[^>]+>/g, "")
      .replace(/&nbsp;/gi, " ")
      .replace(/&quot;/gi, '"')
      .replace(/&#0*39;|&#x27;|&apos;/gi, "'")
      .replace(/&lt;/gi, "<")
      .replace(/&gt;/gi, ">")
      .replace(/&mdash;/gi, "—")
      .replace(/&ndash;/gi, "–")
      .replace(/&hellip;/gi, "…")
      .replace(/&amp;/gi, "&")
      .replace(/\r/g, "")
      .replace(/[ \t]{2,}/g, " ")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }

  function limitarSinopse(texto) {
    const limpo = limparHtml(texto);
    if (limpo.length <= MAX_SINOPSE) return limpo;
    const corte = limpo.slice(0, MAX_SINOPSE);
    const ponto = Math.max(corte.lastIndexOf(". "), corte.lastIndexOf("\n"));
    return (ponto > 800 ? corte.slice(0, ponto + 1) : corte.trim()) + "…";
  }

  function lerCache(chave) {
    try {
      const bruto = localStorage.getItem(CACHE_KEY);
      if (!bruto) return null;
      const mapa = JSON.parse(bruto);
      const item = mapa && mapa[chave];
      if (!item || !item.expiraEm || Date.now() > item.expiraEm) return null;
      return { dados: item.dados || null, expiraEm: item.expiraEm };
    } catch (_) {
      return null;
    }
  }

  function gravarCache(chave, dados, ttl) {
    try {
      const bruto = localStorage.getItem(CACHE_KEY);
      const mapa = bruto ? JSON.parse(bruto) : {};
      const agora = Date.now();
      mapa[chave] = {
        atualizadoEm: agora,
        expiraEm: agora + ttl,
        dados: dados || null,
      };

      // Evita crescer sem limite em aparelhos usados por muito tempo.
      const chaves = Object.keys(mapa);
      if (chaves.length > 400) {
        chaves
          .sort((a, b) => (mapa[a].expiraEm || 0) - (mapa[b].expiraEm || 0))
          .slice(0, chaves.length - 400)
          .forEach((k) => delete mapa[k]);
      }

      localStorage.setItem(CACHE_KEY, JSON.stringify(mapa));
    } catch (_) {
      // Sem espaço ou localStorage indisponível: segue sem cache persistente.
    }
  }

  function listaTexto(valor) {
    if (Array.isArray(valor)) {
      return valor.map((item) => String(item || "").trim()).filter(Boolean);
    }
    return String(valor || "")
      .split(/\s*[,;|]\s*/)
      .map((item) => item.trim())
      .filter(Boolean);
  }

  function unirListas(listas, limite) {
    const saida = [];
    const vistos = new Set();
    listas.forEach((lista) => {
      listaTexto(lista).forEach((item) => {
        const chave = normalizar(item);
        if (!chave || vistos.has(chave)) return;
        vistos.add(chave);
        saida.push(item);
      });
    });
    return saida.slice(0, limite);
  }

  function vazio() {
    return {
      titulo: "",
      sinopse: "",
      sinopseFonte: "",
      sinopseIdioma: "",
      sinopseFalha: false,
      ano: 0,
      elenco: [],
      generos: [],
      diretor: "",
      roteiro: "",
      duracao: 0,
      nota: "",
      pais: "",
      idioma: "",
      emissora: "",
      status: "",
      temporadas: 0,
      episodios: 0,
      poster: "",
      link: "",
      fonte: "",
      erro: "",
    };
  }

  function metadadosLocais(item, limpo) {
    return {
      titulo: limpo.titulo || item.serieTitulo || item.nome || "",
      sinopse: String(item.sinopse || item.descricao || "").trim(),
      sinopseFonte: "",
      sinopseIdioma: "",
      sinopseFalha: false,
      ano: Number(item.ano) || limpo.ano || 0,
      elenco: listaTexto(item.elenco || item.atores),
      generos: listaTexto(item.generos || item.genero),
      diretor: String(item.diretor || "").trim(),
      roteiro: String(item.roteiro || "").trim(),
      duracao: Number(item.duracaoMinutos || item.duracao) || 0,
      nota: String(item.nota || item.avaliacao || "").trim(),
      pais: String(item.pais || "").trim(),
      idioma: String(item.idioma || "").trim(),
      emissora: String(item.emissora || "").trim(),
      status: String(item.status || "").trim(),
      temporadas: Number(item.temporadas) || 0,
      episodios: Number(item.totalEpisodios) || 0,
      poster: String(item.poster || "").trim(),
      link: String(item.link || "").trim(),
      fonte: "",
      erro: "",
    };
  }

  function escolherSinopse(local, remota, idiomaRemoto) {
    const a = String(local || "").trim();
    const b = String(remota || "").trim();
    if (!a) return b;
    if (!b) return a;
    // Sinopse em outro idioma não deve substituir a local, que normalmente
    // já está em português. Só troca quando a local é realmente curta.
    if (idiomaRemoto && idiomaRemoto !== "pt") {
      return a.length < 100 && b.length > 220 ? b : a;
    }
    if (b.length > a.length + 80) return b;
    if (a.length < 120 && b.length > a.length * 1.5) return b;
    return a;
  }

  function mesclar(base, online) {
    const dados = online || {};
    return {
      titulo: base.titulo || dados.titulo || "",
      sinopse: escolherSinopse(base.sinopse, dados.sinopse, dados.sinopseIdioma),
      sinopseFonte: dados.sinopseFonte || base.sinopseFonte || "",
      sinopseIdioma: dados.sinopseIdioma || base.sinopseIdioma || "",
      sinopseFalha: !!dados.sinopseFalha,
      ano: base.ano || Number(dados.ano) || 0,
      elenco: unirListas([base.elenco, dados.elenco], MAX_ELENCO),
      generos: unirListas([base.generos, dados.generos], MAX_GENEROS),
      diretor: base.diretor || dados.diretor || "",
      roteiro: base.roteiro || dados.roteiro || "",
      duracao: base.duracao || Number(dados.duracao) || 0,
      nota: base.nota || dados.nota || "",
      pais: base.pais || dados.pais || "",
      idioma: base.idioma || dados.idioma || "",
      emissora: base.emissora || dados.emissora || "",
      status: base.status || dados.status || "",
      temporadas: Number(dados.temporadas) || base.temporadas || 0,
      episodios: Number(dados.episodios) || base.episodios || 0,
      poster: base.poster || dados.poster || "",
      link: base.link || dados.link || "",
      fonte: dados.fonte || base.fonte || "",
      erro: dados.erro || base.erro || "",
    };
  }

  function temConteudo(dados) {
    if (!dados) return false;
    return !!(
      dados.sinopse ||
      dados.ano ||
      (dados.elenco && dados.elenco.length) ||
      (dados.generos && dados.generos.length) ||
      dados.diretor ||
      dados.roteiro ||
      dados.duracao ||
      dados.nota ||
      dados.pais ||
      dados.idioma ||
      dados.emissora ||
      dados.status ||
      dados.temporadas ||
      dados.episodios ||
      dados.poster ||
      dados.link
    );
  }

  // ------------------------------------------------------------------
  // Wikidata + Wikipédia
  // ------------------------------------------------------------------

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

  function anosDaClaim(entidade, propriedade) {
    return valoresDaClaim(entidade, propriedade)
      .map((valor) => {
        if (!valor || typeof valor.time !== "string") return 0;
        return Number((valor.time.match(/[+-](\d{4})/) || [])[1]) || 0;
      })
      .filter((ano) => ano > 1800 && ano < 2100);
  }

  function anoDaEntidade(entidade, tipo) {
    const propriedades = tipo === "series"
      ? ["P580", "P577", "P571"]
      : ["P577", "P580", "P571"];
    const anos = [];
    propriedades.forEach((propriedade) => {
      anosDaClaim(entidade, propriedade).forEach((ano) => anos.push(ano));
    });
    return anos.length ? Math.min(...anos) : 0;
  }

  function quantidadeDaClaim(entidade, propriedade) {
    const valores = valoresDaClaim(entidade, propriedade);
    for (const valor of valores) {
      const quantidade = Number(String(valor.amount || "").replace("+", ""));
      if (quantidade > 0) return quantidade;
    }
    return 0;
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

  function statusDaEntidade(entidade, tipo) {
    if (tipo !== "series") return "";
    const fim = anosDaClaim(entidade, "P582");
    return fim.length ? "Encerrada" : "";
  }

  function posterDaEntidade(entidade) {
    const arquivo = valoresDaClaim(entidade, "P18")[0];
    if (typeof arquivo !== "string" || !arquivo) return "";
    return (
      "https://commons.wikimedia.org/wiki/Special:FilePath/" +
      encodeURIComponent(arquivo.replace(/ /g, "_")) +
      "?width=500"
    );
  }

  function linkDaEntidade(entidade) {
    const links = (entidade && entidade.sitelinks) || {};
    const alvo = links.ptwiki || links.enwiki;
    if (alvo && alvo.title) {
      const wiki = links.ptwiki ? "pt" : "en";
      return (
        `https://${wiki}.wikipedia.org/wiki/` +
        encodeURIComponent(String(alvo.title).replace(/ /g, "_"))
      );
    }
    const imdb = valoresDaClaim(entidade, "P345")[0];
    if (typeof imdb === "string" && imdb) {
      return "https://www.imdb.com/title/" + encodeURIComponent(imdb) + "/";
    }
    return "";
  }

  function pareceRuido(descricao) {
    const d = normalizar(descricao);
    if (!d) return false;
    if (/^romance\b/.test(d)) return true;
    return RUIDO_DESCRICAO.test(descricao);
  }

  function descricaoCombinaTipo(descricao, tipo) {
    const d = normalizar(descricao);
    if (!d) return false;
    const pareceSerie = /(serie|telesserie|telenovela|minisserie|programa de televisao|sitcom|dorama|anime)/.test(d);
    const pareceFilme = /(filme|longa metragem|documentario|telefilme)/.test(d);
    if (tipo === "series") {
      if (pareceFilme && !pareceSerie) return false;
      return pareceSerie;
    }
    if (pareceSerie && !pareceFilme) return false;
    return pareceFilme || /animacao/.test(d);
  }

  async function buscarEntidades(ids) {
    const url =
      "https://www.wikidata.org/w/api.php?action=wbgetentities" +
      "&ids=" + encodeURIComponent(ids.join("|")) +
      "&props=claims|labels|descriptions|sitelinks|aliases" +
      "&languages=pt|en&sitefilter=ptwiki|enwiki&format=json&origin=*";
    return buscarJson(url);
  }

  async function buscarRotulos(ids) {
    const unicos = [...new Set(ids.filter(Boolean))];
    const mapa = {};
    let falha = false;
    for (let i = 0; i < unicos.length; i += 50) {
      const lote = unicos.slice(i, i + 50);
      try {
        const url =
          "https://www.wikidata.org/w/api.php?action=wbgetentities" +
          "&ids=" + encodeURIComponent(lote.join("|")) +
          "&props=labels&languages=pt|en&format=json&origin=*";
        const dados = await buscarJson(url);
        Object.entries((dados && dados.entities) || {}).forEach(([id, entidade]) => {
          const rotulo = entidade && entidade.labels
            ? (entidade.labels.pt || entidade.labels.en || {}).value
            : "";
          if (rotulo) mapa[id] = rotulo;
        });
      } catch (_) {
        falha = true;
      }
    }
    return { mapa, falha };
  }

  async function consultarPaginaWikipedia(alvo) {
    const url =
      `https://${alvo.wiki}.wikipedia.org/w/api.php?action=query` +
      "&prop=extracts|pageimages|info&exintro=1&explaintext=1&redirects=1" +
      "&piprop=thumbnail&pithumbsize=600&inprop=url&format=json&origin=*" +
      "&titles=" + encodeURIComponent(alvo.titulo);
    const dados = await buscarJson(url);
    const paginas = (dados && dados.query && dados.query.pages) || {};
    const pagina = Object.values(paginas)[0] || {};
    return {
      sinopse: pagina.extract ? limitarSinopse(pagina.extract) : "",
      poster: (pagina.thumbnail && pagina.thumbnail.source) || "",
      link: pagina.fullurl || "",
      idioma: alvo.wiki,
    };
  }

  async function buscarPaginaWikipedia(sitelinks) {
    const links = sitelinks || {};
    const alvos = [];
    if (links.ptwiki && links.ptwiki.title) alvos.push({ wiki: "pt", titulo: links.ptwiki.title });
    if (links.enwiki && links.enwiki.title) alvos.push({ wiki: "en", titulo: links.enwiki.title });

    const resultado = { sinopse: "", poster: "", link: "", idioma: "", falha: false };
    for (const alvo of alvos) {
      try {
        const pagina = await consultarPaginaWikipedia(alvo);
        if (!resultado.sinopse && pagina.sinopse) {
          resultado.sinopse = pagina.sinopse;
          resultado.idioma = pagina.idioma;
          if (pagina.link) resultado.link = pagina.link;
        }
        if (!resultado.poster && pagina.poster) resultado.poster = pagina.poster;
        if (!resultado.link && pagina.link) resultado.link = pagina.link;
        if (resultado.sinopse) break;
      } catch (_) {
        resultado.falha = true;
      }
    }
    return resultado;
  }

  async function montarResultadoWikidata(melhor, tipo) {
    const entidade = melhor.entidade;
    const elencoIds = idsDaClaim(entidade, "P161").slice(0, MAX_ELENCO);
    const generoIds = idsDaClaim(entidade, "P136").slice(0, MAX_GENEROS);
    const diretorIds = idsDaClaim(entidade, "P57").slice(0, 3);
    const roteiroIds = idsDaClaim(entidade, "P58").slice(0, 3);
    const paisIds = idsDaClaim(entidade, "P495").slice(0, 3);
    const idiomaIds = idsDaClaim(entidade, "P364").slice(0, 2);
    const emissoraIds = tipo === "series" ? idsDaClaim(entidade, "P449").slice(0, 2) : [];

    const todos = [
      ...new Set([
        ...elencoIds,
        ...generoIds,
        ...diretorIds,
        ...roteiroIds,
        ...paisIds,
        ...idiomaIds,
        ...emissoraIds,
      ]),
    ];

    const [rotulos, pagina] = await Promise.all([
      buscarRotulos(todos).catch(() => ({ mapa: {}, falha: true })),
      buscarPaginaWikipedia(entidade.sitelinks).catch(() => ({
        sinopse: "",
        poster: "",
        link: "",
        idioma: "",
        falha: true,
      })),
    ]);

    const mapa = rotulos.mapa || {};
    const rotulo = (id) => mapa[id] || "";

    return {
      titulo: melhor.rotulo || melhor.termo || "",
      sinopse: pagina.sinopse,
      sinopseFonte: pagina.sinopse ? "Wikipédia" : "",
      sinopseIdioma: pagina.idioma,
      sinopseFalha: pagina.falha,
      ano: anoDaEntidade(entidade, tipo),
      elenco: elencoIds.map(rotulo).filter(Boolean),
      generos: generoIds.map(rotulo).filter(Boolean),
      diretor: diretorIds.map(rotulo).filter(Boolean).join(", "),
      roteiro: roteiroIds.map(rotulo).filter(Boolean).join(", "),
      duracao: duracaoDaEntidade(entidade),
      nota: "",
      pais: paisIds.map(rotulo).filter(Boolean).join(", "),
      idioma: idiomaIds.map(rotulo).filter(Boolean).join(", "),
      emissora: emissoraIds.map(rotulo).filter(Boolean).join(", "),
      status: statusDaEntidade(entidade, tipo),
      temporadas: tipo === "series" ? quantidadeDaClaim(entidade, "P2437") : 0,
      episodios: tipo === "series" ? quantidadeDaClaim(entidade, "P1113") : 0,
      poster: pagina.poster || posterDaEntidade(entidade),
      link: pagina.link || linkDaEntidade(entidade),
      fonte: pagina.sinopse ? "Wikidata · Wikipédia" : "Wikidata",
      falha: rotulos.falha || pagina.falha,
    };
  }

  async function avaliarCandidatos(candidatos, tipo, anoEsperado, termo) {
    const porId = new Map();
    candidatos.forEach((candidato) => {
      if (candidato && candidato.id && !porId.has(candidato.id)) {
        porId.set(candidato.id, candidato);
      }
    });
    const ids = [...porId.keys()].slice(0, 10);
    if (!ids.length) return null;

    const dados = await buscarEntidades(ids);
    const entidades = (dados && dados.entities) || {};
    const aceitos = tipo === "series" ? TIPOS_SERIE : TIPOS_FILME;
    let melhor = null;

    ids.forEach((id) => {
      const entidade = entidades[id];
      if (!entidade) return;

      const info = porId.get(id) || {};
      const rotulo = (entidade.labels && (entidade.labels.pt || entidade.labels.en) || {}).value
        || info.label
        || (info.display && info.display.label && info.display.label.value)
        || "";
      const descricao = (entidade.descriptions && (entidade.descriptions.pt || entidade.descriptions.en) || {}).value
        || info.description
        || (info.display && info.display.description && info.display.description.value)
        || "";
      const aliases = ((entidade.aliases && (entidade.aliases.pt || entidade.aliases.en)) || [])
        .map((alias) => alias.value);

      if (pareceRuido(descricao)) return;

      const p31 = idsDaClaim(entidade, "P31");
      if (p31.some((idTipo) => TIPOS_RUIDO.has(idTipo))) return;

      const tipoOk = p31.some((idTipo) => aceitos.has(idTipo));
      const descricaoOk = descricaoCombinaTipo(descricao, tipo);
      if (!tipoOk && !descricaoOk) return;

      const ano = anoDaEntidade(entidade, tipo);
      if (anoEsperado && ano && Math.abs(anoEsperado - ano) > 4) return;

      let nota = pontuar(termo, rotulo);
      aliases.forEach((alias) => {
        nota = Math.max(nota, pontuar(termo, alias) - 2);
      });
      nota += pontuarAno(anoEsperado, ano);
      if (tipoOk) nota += 20;
      if (descricaoOk) nota += 10;

      if (!melhor || nota > melhor.nota) {
        melhor = { id, entidade, rotulo, descricao, ano, nota, termo };
      }
    });

    if (!melhor || melhor.nota < 50) return null;
    return montarResultadoWikidata(melhor, tipo);
  }

  async function buscarWikidata(variantes, tipo, anoEsperado) {
    let respondeu = false;
    let falha = false;
    let ultimoErro = null;

    const tentarIdioma = async (termo, idioma) => {
      try {
        const url =
          "https://www.wikidata.org/w/api.php?action=wbsearchentities" +
          "&search=" + encodeURIComponent(termo) +
          `&language=${idioma}&uselang=${idioma}&type=item&limit=10&format=json&origin=*`;
        const dados = await buscarJson(url);
        respondeu = true;
        const candidatos = Array.isArray(dados && dados.search) ? dados.search : [];
        if (!candidatos.length) return null;
        return avaliarCandidatos(candidatos, tipo, anoEsperado, termo);
      } catch (erro) {
        falha = true;
        ultimoErro = erro;
        return null;
      }
    };

    const tentarTermo = async (termo) => {
      // Português primeiro; inglês só como reserva. Isso reduz requisições
      // e evita sinopses/descrições em inglês quando existe versão PT.
      const pt = await tentarIdioma(termo, "pt");
      if (pt) return pt;
      return tentarIdioma(termo, "en");
    };

    for (const termo of variantes) {
      const resultado = await tentarTermo(termo);
      if (resultado) {
        const falhou = !!resultado.falha;
        delete resultado.falha;
        return {
          dados: resultado,
          respondeu: true,
          erro: falhou ? new Error("Dados parciais do Wikidata") : null,
        };
      }
    }

    return {
      dados: null,
      respondeu,
      erro: falha ? ultimoErro || new Error("Falha ao consultar o Wikidata") : null,
    };
  }

  // ------------------------------------------------------------------
  // TVMaze (séries)
  // ------------------------------------------------------------------

  function anoDoTexto(texto) {
    const encontrado = String(texto || "").match(/(?:19|20)\d{2}/);
    return encontrado ? Number(encontrado[0]) : 0;
  }

  function traduzirStatus(status) {
    const texto = String(status || "").trim();
    return STATUS_TVMAZE[texto] || texto;
  }

  function montarResultadoTvmaze(show, busca) {
    const base = show || busca || {};
    const elenco = (((show && show._embedded && show._embedded.cast) || []))
      .map((item) => item && item.person && item.person.name)
      .filter(Boolean)
      .slice(0, MAX_ELENCO);

    const temporadas = ((show && show._embedded && show._embedded.seasons) || []);
    let totalEpisodios = 0;
    let temOrdem = false;
    temporadas.forEach((temporada) => {
      const ordem = Number(temporada && temporada.episodeOrder);
      if (ordem > 0) {
        totalEpisodios += ordem;
        temOrdem = true;
      }
    });
    if (!temOrdem) totalEpisodios = 0;

    const rede = (show && show.network) || (busca && busca.network) || null;
    const web = (show && show.webChannel) || (busca && busca.webChannel) || null;
    const emissora = (rede && rede.name) || (web && web.name) || "";
    const pais =
      (rede && rede.country && rede.country.name) ||
      (web && web.country && web.country.name) ||
      "";
    const imagem =
      (show && show.image && (show.image.original || show.image.medium)) ||
      (busca && busca.image && (busca.image.original || busca.image.medium)) ||
      "";

    return {
      titulo: base.name || (busca && busca.name) || "",
      sinopse: limitarSinopse(base.summary || (busca && busca.summary) || ""),
      sinopseFonte: "TVMaze",
      sinopseIdioma: "en",
      sinopseFalha: false,
      ano: anoDoTexto(base.premiered || (busca && busca.premiered)),
      elenco,
      generos: Array.isArray(base.genres) ? base.genres.slice(0, MAX_GENEROS) : [],
      diretor: "",
      roteiro: "",
      duracao: Number(base.averageRuntime || base.runtime || (busca && (busca.averageRuntime || busca.runtime))) || 0,
      nota: base.rating && base.rating.average ? String(base.rating.average) : "",
      pais,
      idioma: base.language || (busca && busca.language) || "",
      emissora,
      status: traduzirStatus(base.status || (busca && busca.status)),
      temporadas: temporadas.length || 0,
      episodios: totalEpisodios,
      poster: imagem,
      link: base.url || (busca && busca.url) || "",
      fonte: "TVMaze",
    };
  }

  async function buscarTvmaze(variantes, tipo, anoEsperado) {
    if (tipo !== "series") {
      return { dados: null, respondeu: false, erro: null };
    }

    let respondeu = false;
    let falha = false;
    let ultimoErro = null;

    for (const termo of variantes) {
      try {
        const lista = await buscarJson(
          "https://api.tvmaze.com/search/shows?q=" + encodeURIComponent(termo)
        );
        respondeu = true;
        if (!Array.isArray(lista) || !lista.length) continue;

        let melhor = null;
        lista.forEach((item) => {
          const show = item && item.show;
          if (!show || !show.name) return;
          const ano = anoDoTexto(show.premiered);
          if (anoEsperado && ano && Math.abs(anoEsperado - ano) > 4) return;
          let nota = pontuar(termo, show.name);
          nota += pontuarAno(anoEsperado, ano);
          if (!melhor || nota > melhor.nota) melhor = { id: show.id, nota, show };
        });

        if (!melhor || melhor.nota < 55) continue;

        let show = melhor.show;
        try {
          show = await buscarJson(
            "https://api.tvmaze.com/shows/" +
              encodeURIComponent(melhor.id) +
              "?embed[]=cast&embed[]=seasons"
          );
        } catch (erro) {
          falha = true;
          ultimoErro = erro;
        }

        return {
          dados: montarResultadoTvmaze(show, melhor.show),
          respondeu: true,
          erro: null,
        };
      } catch (erro) {
        falha = true;
        ultimoErro = erro;
      }
    }

    return {
      dados: null,
      respondeu,
      erro: falha ? ultimoErro || new Error("Falha ao consultar o TVMaze") : null,
    };
  }

  // ------------------------------------------------------------------
  // Wikipédia (sinopse/pôster de reserva)
  // ------------------------------------------------------------------

  function pareceTipoWikipedia(extract, tipo) {
    const inicio = String(extract || "").slice(0, 900);
    if (tipo === "series") {
      return /\b(s[eé]rie|telenovela|miniss[eé]rie|programa de televis[aã]o|sitcom|anime|anima[cç][aã]o televisiva)\b/i.test(inicio);
    }
    return /\b(filme|longa-metragem|longa metragem|document[aá]rio|telefilme)\b/i.test(inicio);
  }

  function anoDaWikipedia(extract, tituloPagina) {
    const noTitulo = String(tituloPagina || "").match(/[\[(]\s*((?:19|20)\d{2})\s*[\])]/);
    if (noTitulo) return Number(noTitulo[1]);
    const inicio = String(extract || "").slice(0, 600);
    const contexto = inicio.match(
      /\b(?:de|em|lan[cç]ado em|estread[oa] em|produzid[oa] em)\s+((?:19|20)\d{2})\b/i
    );
    if (contexto) return Number(contexto[1]);
    const primeiro = inicio.match(/\b((?:19|20)\d{2})\b/);
    return primeiro ? Number(primeiro[1]) : 0;
  }

  function montarResultadoWikipedia(melhor) {
    const pagina = melhor.pagina || {};
    const titulo = String(pagina.title || "").replace(/\s*\([^)]*\)\s*$/, "");
    const imagem =
      (pagina.thumbnail && pagina.thumbnail.source) ||
      (pagina.original && pagina.original.source) ||
      "";
    return {
      titulo,
      sinopse: limitarSinopse(melhor.extract || ""),
      sinopseFonte: "Wikipédia",
      sinopseIdioma: "pt",
      sinopseFalha: false,
      ano: melhor.ano || 0,
      elenco: [],
      generos: [],
      diretor: "",
      roteiro: "",
      duracao: 0,
      nota: "",
      pais: "",
      idioma: "",
      emissora: "",
      status: "",
      temporadas: 0,
      episodios: 0,
      poster: imagem,
      link:
        pagina.fullurl ||
        (pagina.title
          ? "https://pt.wikipedia.org/wiki/" +
            encodeURIComponent(String(pagina.title).replace(/ /g, "_"))
          : ""),
      fonte: "Wikipédia",
    };
  }

  async function buscarWikipedia(variantes, tipo, anoEsperado) {
    let respondeu = false;
    let falha = false;
    let ultimoErro = null;

    for (const termo of variantes) {
      try {
        const consulta = termo + (tipo === "series" ? " série" : " filme");
        const url =
          "https://pt.wikipedia.org/w/api.php?action=query&generator=search" +
          "&gsrsearch=" + encodeURIComponent(consulta) +
          "&gsrlimit=8&prop=extracts|pageimages|pageprops|info" +
          "&exintro=1&explaintext=1&piprop=thumbnail&pithumbsize=600" +
          "&inprop=url&format=json&origin=*";
        const dados = await buscarJson(url);
        respondeu = true;

        const paginas = Object.values((dados && dados.query && dados.query.pages) || {});
        let melhor = null;

        paginas.forEach((pagina) => {
          const extract = String(pagina.extract || "");
          if (!extract) return;
          if (!pareceTipoWikipedia(extract, tipo)) return;

          const tituloPagina = String(pagina.title || "").replace(/\s*\([^)]*\)\s*$/, "");
          const ano = anoDaWikipedia(extract, pagina.title);
          if (anoEsperado && ano && Math.abs(anoEsperado - ano) > 4) return;

          let nota = pontuar(termo, tituloPagina);
          nota += pontuarAno(anoEsperado, ano);
          if (nota < 45) return;

          if (!melhor || nota > melhor.nota) {
            melhor = { pagina, extract, ano, nota };
          }
        });

        if (melhor) {
          return { dados: montarResultadoWikipedia(melhor), respondeu: true, erro: null };
        }
      } catch (erro) {
        falha = true;
        ultimoErro = erro;
      }
    }

    return {
      dados: null,
      respondeu,
      erro: falha ? ultimoErro || new Error("Falha ao consultar a Wikipédia") : null,
    };
  }

  // ------------------------------------------------------------------
  // Combinação das fontes
  // ------------------------------------------------------------------

  function primeiro(campo, ordem, padrao) {
    for (const fonte of ordem) {
      const valor = fonte && fonte[campo];
      if (Array.isArray(valor)) {
        if (valor.length) return valor;
      } else if (valor !== "" && valor != null && valor !== 0) {
        return valor;
      }
    }
    return padrao;
  }

  function combinarFontes(tipo, wd, tv, wiki) {
    const out = vazio();

    out.titulo = primeiro("titulo", [wd, wiki, tv], "");

    // Prefere sinopse em português, venha do Wikidata, Wikipédia ou de uma
    // página PT encontrada pela busca. TVMaze fica por último (inglês).
    const comSinopse = [wd, wiki, tv].filter((fonte) => fonte && fonte.sinopse);
    const preferida =
      comSinopse.find((fonte) => fonte.sinopseIdioma === "pt") ||
      comSinopse[0] ||
      null;
    out.sinopse = preferida ? preferida.sinopse : "";
    out.sinopseFonte = preferida ? preferida.sinopseFonte || "" : "";
    out.sinopseIdioma = preferida ? preferida.sinopseIdioma || "" : "";
    out.sinopseFalha = !!(wd && wd.sinopseFalha) || !!(wiki && wiki.sinopseFalha);

    out.ano = primeiro("ano", [wd, tv, wiki], 0);
    out.diretor = primeiro("diretor", [wd, tv, wiki], "");
    out.roteiro = primeiro("roteiro", [wd, wiki, tv], "");
    out.duracao = primeiro("duracao", tipo === "series" ? [tv, wd, wiki] : [wd, tv, wiki], 0);
    out.nota = primeiro("nota", [tv, wd, wiki], "");
    out.pais = primeiro("pais", [wd, tv, wiki], "");
    out.idioma = primeiro("idioma", [wd, tv, wiki], "");
    out.emissora = primeiro("emissora", [tv, wd, wiki], "");
    out.status = primeiro("status", [tv, wd, wiki], "");
    out.temporadas = primeiro("temporadas", [tv, wd, wiki], 0);
    out.episodios = primeiro("episodios", [tv, wd, wiki], 0);
    out.poster = primeiro("poster", [tv, wiki, wd], "");
    out.link = primeiro("link", [wiki, wd, tv], "");

    const ordemElenco = tipo === "series" ? [tv, wd, wiki] : [wd, tv, wiki];
    out.elenco = unirListas(ordemElenco.map((fonte) => fonte && fonte.elenco), MAX_ELENCO);

    const generosBase =
      [wd, wiki, tv]
        .map((fonte) => fonte && fonte.generos)
        .find((lista) => lista && lista.length) || [];
    out.generos = unirListas([generosBase], MAX_GENEROS);

    const fontes = [];
    [wd, tv, wiki].forEach((fonte) => {
      if (!fonte || !fonte.fonte) return;
      fonte.fonte.split(" · ").forEach((nome) => {
        if (nome && !fontes.includes(nome)) fontes.push(nome);
      });
    });
    out.fonte = fontes.join(" · ");

    return out;
  }

  function fonteComLimite(promessa, ms, nome) {
    return comTimeout(promessa, ms).catch((erro) => ({
      dados: null,
      respondeu: false,
      erro: erro || new Error("Tempo esgotado ao consultar " + nome),
    }));
  }

  async function buscarOnline(limpo, tipo, anoEsperado) {
    const variantes = variantesDeBusca(limpo);
    if (!variantes.length) {
      return { dados: null, respondeu: false, erro: null };
    }

    // As três fontes começam juntas. Um limite por fonte evita que uma API
    // lenta/limitada segure o modal por dezenas de segundos.
    const [wd, tv, wiki] = await Promise.all([
      fonteComLimite(buscarWikidata(variantes, tipo, anoEsperado), 7000, "Wikidata"),
      fonteComLimite(buscarTvmaze(variantes, tipo, anoEsperado), 7000, "TVMaze"),
      fonteComLimite(buscarWikipedia(variantes, tipo, anoEsperado), 7000, "Wikipédia"),
    ]);

    const dados = combinarFontes(tipo, wd.dados, tv.dados, wiki.dados);
    return {
      dados,
      respondeu: !!(wd.respondeu || tv.respondeu || wiki.respondeu),
      erro: wd.erro || tv.erro || wiki.erro || null,
    };
  }

  // ------------------------------------------------------------------
  // API pública
  // ------------------------------------------------------------------

  async function buscar(item, opcoes = {}) {
    const entrada = item || {};
    const tipo = entrada.tipo === "serie" || entrada.categoria === "series" ? "series" : "movie";
    const limpo = limparTitulo(entrada.serieTitulo || entrada.nome, entrada.grupo);
    const base = metadadosLocais(entrada, limpo);
    const titulo = limpo.titulo;

    if (!titulo || normalizar(titulo).length < 2) return base;

    const chave =
      tipo +
      ":" +
      normalizar(limpo.tituloSemAno || titulo) +
      (base.ano ? ":" + base.ano : "");

    const agora = Date.now();
    const emMemoria = cacheMemoria.get(chave);
    if (emMemoria && emMemoria.expiraEm > agora) {
      return mesclar(base, emMemoria.dados);
    }

    const emCache = lerCache(chave);
    if (emCache) {
      cacheMemoria.set(chave, emCache);
      return mesclar(base, emCache.dados);
    }

    if (opcoes.semRede) return base;

    const emCurso = emAndamento.get(chave);
    if (emCurso) return mesclar(base, await emCurso);

    const promessa = (async () => {
      const resultado = await buscarOnline(limpo, tipo, base.ano);
      const dados = resultado.dados;

      if (dados && temConteudo(dados)) {
        gravarCache(chave, dados, CACHE_TTL);
        cacheMemoria.set(chave, { dados, expiraEm: Date.now() + CACHE_TTL });
        if (resultado.erro) {
          return { ...dados, erro: "Não foi possível buscar todas as informações agora." };
        }
        return dados;
      }

      // Só guarda "não encontrado" quando alguma fonte respondeu e nenhuma
      // falhou por rede/429. Falhas de rede nunca viram cache negativo.
      if (resultado.respondeu && !resultado.erro) {
        gravarCache(chave, null, CACHE_VAZIO_TTL);
        cacheMemoria.set(chave, { dados: null, expiraEm: Date.now() + CACHE_VAZIO_TTL });
      }

      if (resultado.erro) {
        return { erro: "Não foi possível buscar informações agora." };
      }
      return null;
    })().finally(() => emAndamento.delete(chave));

    emAndamento.set(chave, promessa);
    const online = await promessa;
    return mesclar(base, online || {});
  }

  window.EFTV_METADATA = {
    buscar,
    limparTitulo,
    extrairAno,
    normalizar,
  };
})();
