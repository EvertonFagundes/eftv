/* ============================================================
   EFTV — Controlador principal da versão web/PWA
   Router, catálogo, busca, A-Z, favoritos, recentes, progresso,
   conta, ajustes, player, auth, TV code e modo demo.
   ============================================================ */

(() => {
  "use strict";

  const cfg = window.EFTV_CONFIG;
  const store = window.EFTV_STORE;
  const api = window.EFTV_API;
  const catalog = window.EFTV_CATALOG;
  const player = window.EFTV_PLAYER;
  const source = window.EFTV_SOURCE;
  // Listas reais podem ter dezenas de milhares de canais. A grade mostra um
  // lote por vez (como no app Android) para não travar o navegador.
  const LIMITE_GRADE = 240;

  // O painel de gerência fica na raiz do site, um nível acima de web/app.
  // A URL é resolvida a partir do próprio app.js para funcionar tanto em
  // /index.html (raiz) quanto em /web/app/index.html (PWA).
  const URL_ADMIN = (() => {
    try {
      const base = document.currentScript && document.currentScript.src;
      if (base) return new URL("../../../../admin.html", base).href;
    } catch (_) {}
    return "admin.html";
  })();

  // Avatares dos perfis: mesmas chaves do Android/backend.
  const AVATARES = {
    star: { icone: "star", cor: "#2f9bff" },
    movie: { icone: "film", cor: "#f2994a" },
    series: { icone: "series", cor: "#9b51e0" },
    live: { icone: "tv", cor: "#eb5757" },
    sports: { icone: "sports", cor: "#27ae60" },
    music: { icone: "music", cor: "#2d9cdb" },
    kids: { icone: "kids", cor: "#f2c94c" },
    news: { icone: "news", cor: "#56ccf2" },
  };

  const LEGENDA_PADRAO = {
    tamanho: 100,
    cor: "white",
    fundo: "translucent",
    contorno: "outline",
  };

  const CORES_LEGENDA = {
    white: "#ffffff",
    yellow: "#ffd166",
    green: "#7bed9f",
    cyan: "#70e1f5",
  };

  const FUNDOS_LEGENDA = {
    none: "transparent",
    black: "#000000",
    translucent: "rgba(0, 0, 0, 0.6)",
  };

  const SOMBRAS_LEGENDA = {
    none: "none",
    shadow: "0 2px 4px #000000",
    outline: "0 1px 2px #000000, 0 0 4px #000000",
  };

  /* ------------------------------------------------------------------
     Estado
  ------------------------------------------------------------------ */
  const state = {
    usuario: null,
    assinatura: null,
    view: "ao-vivo",
    ultimaAba: "ao-vivo",
    categoriasOrigem: "ao-vivo",
    termo: "",
    categoriaAtual: "todos",
    importar: false,
    catalogError: null,
    carregando: false,
    playerItem: null,
    playerSessao: null,
    detalhesItem: null,
    serieAtual: null,
    serieItem: null,
    // Fila ordenada de episodios da serie aberta: usada para "proximo
    // episodio" no fim do video, como na Netflix.
    filaEpisodios: [],
    proximoEpisodio: null,
    proximoTimer: null,
    proximoSegundos: 0,
    favoritos: store.getFavorites(),
    settings: store.getSettings(),
    ultimoProgressoSalvo: 0,
    buscaTimer: null,
    limiteGrade: LIMITE_GRADE,
    termoCategoria: "",
    // Opção adulta escondida: o gesto de 7 toques na versão libera o grupo
    // apenas nesta visita aos Ajustes, como no app Android.
    opcoesAvancadasLiberadas: false,
    versaoTaps: 0,
    ultimaVersaoTap: 0,
    // Perfis: lista/cache e o perfil escolhido neste aparelho.
    perfis: [],
    perfilSelecionado: null,
    maxPerfis: 5,
    perfisAberturaMostrada: false,
    perfilEditando: null,
    perfilAvatar: "star",
    perfilFoto: null,
    perfilFotoOriginal: null,
  };

  /* ------------------------------------------------------------------
     Helpers
  ------------------------------------------------------------------ */
  const $ = (sel, raiz = document) => raiz.querySelector(sel);
  const $$ = (sel, raiz = document) => [...raiz.querySelectorAll(sel)];
  const icone = window.EFTV_ICONE || ((nome) => `<span aria-hidden="true">${nome}</span>`);

  function definirIcone(el, nome) {
    if (el) el.innerHTML = icone(nome);
  }

  function fmtTempo(seg) {
    if (!Number.isFinite(seg) || seg < 0) return "0:00";
    const h = Math.floor(seg / 3600);
    const m = Math.floor((seg % 3600) / 60);
    const s = Math.floor(seg % 60);
    return h > 0
      ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`
      : `${m}:${String(s).padStart(2, "0")}`;
  }

  function normalizar(t) {
    return String(t || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  }

  function formatarPreco(plano) {
    const centavos = plano.price_cents ?? plano.priceCents ?? plano.amount_cents;
    const valor = centavos != null ? Number(centavos) / 100 : plano.preco ?? plano.price ?? plano.amount;
    if (valor == null) return "R$ 19,90/mês";
    const numero = Number(valor);
    const reais = Number.isFinite(numero) ? (centavos == null && numero > 1000 ? numero / 100 : numero) : null;
    if (reais == null) return String(valor);
    return reais.toLocaleString("pt-BR", { style: "currency", currency: "BRL" }) +
      (plano.interval === "year" ? "/ano" : "/mês");
  }

  function hueDoNome(nome) {
    let h = 0;
    for (let i = 0; i < nome.length; i++) h = (h * 31 + nome.charCodeAt(i)) % 360;
    return h;
  }

  function mostrarToast(msg, ms = 2600) {
    const el = $("#toast");
    if (!el) return;
    el.textContent = msg;
    el.classList.remove("hidden");
    clearTimeout(el._timer);
    el._timer = setTimeout(() => el.classList.add("hidden"), ms);
  }

  /**
   * Dá retorno imediato ao clique: desabilita o botão, troca o texto e mostra
   * um spinner. Devolve a função que restaura o conteúdo original.
   *
   * Em botões que só têm ícone (ex.: "Atualizar lista") o texto não é trocado:
   * o ícone continua visível e só o spinner é acrescentado.
   */
  function marcarOcupado(botao, texto = "Aguarde…") {
    if (!botao) return () => {};
    const html = botao.innerHTML;
    const desabilitado = botao.disabled;
    const temTexto = !!botao.textContent.trim();
    botao.disabled = true;
    botao.setAttribute("aria-busy", "true");
    botao.classList.add("is-busy");
    if (texto && temTexto) botao.textContent = texto;
    return () => {
      botao.disabled = desabilitado;
      botao.removeAttribute("aria-busy");
      botao.classList.remove("is-busy");
      if (texto && temTexto) botao.innerHTML = html;
    };
  }

  function escapeHtml(t) {
    const d = document.createElement("div");
    d.textContent = String(t ?? "");
    return d.innerHTML;
  }

  /** Validação simples de e-mail para dar retorno antes de chamar a API. */
  function emailValido(valor) {
    return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(valor || "").trim());
  }

  function tipoStream(item) {
    const url = (item.url || "").toLowerCase();
    if (url.includes(".mpd")) return "dash";
    if (url.includes(".ts")) return "ts";
    if (url.includes(".mp4")) return "mp4";
    return "hls";
  }

  function qualidadeDoItem(item) {
    const texto = normalizar((item.nome || "") + " " + (item.grupo || ""));
    if (/\b4k\b|\buhd\b|\b2160p?\b/.test(texto)) return { label: "4K", classe: "q-4k" };
    if (/\bfhd\b|\bfull\s*hd\b|\b1080p?\b/.test(texto)) return { label: "FHD", classe: "q-hd" };
    if (/\bhd\b|\b720p?\b/.test(texto)) return { label: "HD", classe: "q-hd" };
    if (/\bsd\b|\b480p?\b/.test(texto)) return { label: "SD", classe: "q-sd" };
    return null;
  }

  function ehCanal(item) {
    return !!(item.aoVivo || item.tipo === "canal");
  }
  /**
   * Ordena por nome sem localeCompare("pt-BR"): em 45 mil filmes o collator
   * do navegador da TV levava mais de 1 s. A chave sem acento/caixa mantém a
   * ordem alfabética esperada em português e a comparação de strings é nativa.
   */
  function ordenarPorNome(lista) {
    const pares = new Array(lista.length);
    for (let i = 0; i < lista.length; i++) {
      pares[i] = { item: lista[i], chave: normalizar(lista[i].nome || "") };
    }
    pares.sort((a, b) => (a.chave < b.chave ? -1 : a.chave > b.chave ? 1 : 0));
    for (let i = 0; i < lista.length; i++) lista[i] = pares[i].item;
    return lista;
  }

  function ehFilme(item) {
    return item.tipo === "filme" || item.categoria === "filmes";
  }
  function ehSerie(item) {
    return item.tipo === "serie" || item.categoria === "series";
  }
  function predicadoDoKind(kind) {
    if (kind === "filmes") return ehFilme;
    if (kind === "series") return ehSerie;
    return ehCanal;
  }
  function nomeDoKind(kind, total) {
    const termos = {
      "ao-vivo": total === 1 ? "canal" : "canais",
      filmes: total === 1 ? "filme" : "filmes",
      series: total === 1 ? "série" : "séries",
    };
    return termos[kind] || "itens";
  }

  function atualizarBotaoCategoria() {
    const label = $("#categoria-label");
    if (!label) return;
    let nome = "Todos";
    if (state.categoriaAtual !== "todos") {
      const cat = (catalog.categorias || []).find((c) => c.id === state.categoriaAtual);
      if (cat) nome = cat.nome;
    }
    // Mesmo texto do Android: deixa claro que o botão abre a lista de categorias.
    label.textContent = `Categoria: ${nome}`;
  }

  function atualizarContagemCatalogo(total, kind) {
    const texto = typeof total === "number"
      ? `${total.toLocaleString("pt-BR")} ${nomeDoKind(kind, total)}`
      : "";
    const contagem = $("#catalog-count");
    if (contagem) contagem.textContent = texto;
    const sub = $("#appbar-subtitle");
    if (sub && ["ao-vivo", "filmes", "series"].includes(state.view)) sub.textContent = texto;
  }

  /* ------------------------------------------------------------------
     Router
  ------------------------------------------------------------------ */
  const rotas = [
    "ao-vivo", "filmes", "series", "categorias",
    "favoritos", "continuar", "recentes", "conta", "ajustes", "ajuda", "busca",
    "importar",
  ];
  const abas = ["ao-vivo", "filmes", "series"];
  // Tipos do catálogo local. A abertura carrega só "canal"; os demais são
  // baixados quando a aba correspondente (ou a busca) é aberta.
  const TIPOS_CATALOGO = ["canal", "filme", "serie"];
  const titulos = {
    "ao-vivo": "EFTV",
    filmes: "EFTV",
    series: "EFTV",
    categorias: "Categorias",
    favoritos: "Favoritos",
    continuar: "Continuar assistindo",
    recentes: "Recentes",
    conta: "Minha assinatura",
    ajustes: "Configurações",
    ajuda: "Ajuda",
    busca: "Busca",
    importar: "Importar playlist",
  };

  function atualizarAppBar(view, total) {
    const titulo = $("#appbar-title");
    const sub = $("#appbar-subtitle");
    const principal = abas.includes(view);
    const topbar = $("#top-app-bar");
    if (topbar) topbar.classList.toggle("secondary", !principal);
    if (titulo) titulo.textContent = principal ? "EFTV" : (titulos[view] || "EFTV");
    if (sub) {
      if (principal) {
        sub.textContent = typeof total === "number"
          ? `${total.toLocaleString("pt-BR")} ${nomeDoKind(view, total)}`
          : "Canais, filmes e séries";
      } else {
        sub.textContent = "";
      }
    }
    document.title = principal ? "EFTV — Canais, filmes e séries" : `${titulos[view] || "EFTV"} — EFTV`;
  }

  function atualizarChrome(view) {
    const principal = abas.includes(view);
    const mostraBusca = principal || view === "busca";
    $("#form-busca")?.classList.toggle("hidden", !mostraBusca);
    $("#kind-tabs")?.classList.toggle("hidden", !principal);
    $("#catalog-chrome")?.classList.toggle("hidden", !principal);
    $("#btn-voltar-view")?.classList.toggle("hidden", principal);
    atualizarAppBar(view);
    atualizarBotaoCategoria();
  }

  const GRIDS_CARREGANDO = {
    "ao-vivo": { grid: "#grid-ao-vivo", vazio: "#empty-ao-vivo", texto: "canais" },
    filmes: { grid: "#grid-filmes", vazio: "#empty-filmes", texto: "filmes" },
    series: { grid: "#grid-series", vazio: "#empty-series", texto: "séries" },
    categorias: { grid: "#grid-categorias", vazio: "#empty-categorias", texto: "categorias" },
    favoritos: { grid: "#grid-favoritos", vazio: "#empty-favoritos", texto: "favoritos" },
    continuar: { grid: "#grid-continuar", vazio: "#empty-continuar", texto: "continuar assistindo" },
    recentes: { grid: "#grid-recentes", vazio: "#empty-recentes", texto: "recentes" },
    busca: { grid: "#grid-busca", vazio: "#empty-busca", texto: "catálogo" },
  };

  function tiposDaView(view) {
    if (view === "filmes") return ["filme"];
    if (view === "series") return ["serie"];
    if (view === "categorias") {
      const kind = state.categoriasOrigem || state.ultimaAba || "ao-vivo";
      if (kind === "filmes") return ["filme"];
      if (kind === "series") return ["serie"];
      return ["canal"];
    }
    // Busca, favoritos, histórico e recentes podem ter qualquer item.
    if (["busca", "favoritos", "continuar", "recentes"].includes(view)) {
      return TIPOS_CATALOGO;
    }
    return ["canal"];
  }

  function mostrarCarregandoView(view) {
    const alvo = GRIDS_CARREGANDO[view];
    if (!alvo) return;
    const grid = $(alvo.grid);
    const vazio = $(alvo.vazio);
    if (vazio) vazio.classList.add("hidden");
    if (grid) {
      grid.innerHTML =
        `<div class="grid-carregando"><span class="spinner" aria-hidden="true"></span>` +
        `<span>Carregando ${alvo.texto}…</span></div>`;
    }
    if (view === "busca") {
      const titulo = $("#titulo-busca");
      if (titulo) titulo.textContent = "Carregando catálogo…";
    }
    if (view === "categorias") {
      const sub = $("#categorias-subtitulo");
      if (sub) sub.textContent = "Carregando categorias…";
    }
  }

  /**
   * Garante os tipos que a view precisa e mostra o aviso de carregamento.
   * Devolve true quando assumiu o render (a view será redesenhada ao terminar).
   */
  function carregarTiposDaView(view) {
    if (!catalog.parcial) return false;
    const pendentes = tiposDaView(view).filter((tipo) => !catalog.tipoCarregado(tipo));
    if (!pendentes.length) return false;
    mostrarCarregandoView(view);
    catalog
      .carregarTipos(pendentes)
      .then((ok) => {
        if (state.view !== view) return;
        if (!ok) {
          mostrarToast("Não foi possível carregar o catálogo desta aba.");
          renderViewAtual(true);
          return;
        }
        renderViewAtual();
      })
      .catch(() => {
        if (state.view !== view) return;
        mostrarToast("Não foi possível carregar o catálogo desta aba.");
        renderViewAtual(true);
      });
    return true;
  }

  function renderViewAtual(forcar = false) {
    if (!forcar && carregarTiposDaView(state.view)) return;
    switch (state.view) {
      case "ao-vivo": renderAoVivo(); break;
      case "filmes": renderFilmes(); break;
      case "series": renderSeries(); break;
      case "categorias": renderCategorias(); break;
      case "favoritos": renderFavoritos(); break;
      case "continuar": renderContinuar(); break;
      case "recentes": renderRecentes(); break;
      case "busca": renderBusca(state.termo); break;
      case "conta": carregarConta(); break;
      case "ajustes": renderAjustes(); break;
      case "ajuda": renderAjuda(); break;
      case "importar": renderImportacao(); break;
    }
  }

  function navegar(view, opcoes = {}) {
    if (!rotas.includes(view)) view = "ao-vivo";

    $$(".view").forEach((v) => v.classList.add("hidden"));
    const alvo = $(`#view-${view}`);
    if (alvo) alvo.classList.remove("hidden");

    $$(".nav-link").forEach((l) => {
      l.classList.toggle("active", l.dataset.view === view);
      if (l.getAttribute("role") === "tab") {
        l.setAttribute("aria-selected", l.dataset.view === view ? "true" : "false");
      }
    });

    const viewAnterior = state.view;
    state.view = view;
    if (viewAnterior === "ajustes" && view !== "ajustes") {
      // A opção adulta só fica visível durante a visita em que foi liberada.
      state.opcoesAvancadasLiberadas = false;
      state.versaoTaps = 0;
      $("#settings-privacidade")?.classList.add("hidden");
    }
    if (abas.includes(view)) state.ultimaAba = view;
    if (viewAnterior !== view) state.limiteGrade = LIMITE_GRADE;
    fecharMenu();
    atualizarChrome(view);

    if (opcoes.hash !== false) {
      try {
        if (location.hash !== "#" + view) history.replaceState(null, "", "#" + view);
      } catch (_) {
        location.hash = view;
      }
    }

    renderViewAtual();
    if (opcoes.scroll !== false) window.scrollTo({ top: 0, behavior: "auto" });
  }

  function rotaDoHash() {
    const h = (location.hash || "#ao-vivo").slice(1);
    return rotas.includes(h) ? h : "ao-vivo";
  }

  function abrirCategorias() {
    state.categoriasOrigem = abas.includes(state.view) ? state.view : state.ultimaAba;
    navegar("categorias");
  }

  function voltarView() {
    if (state.view === "categorias") {
      navegar(state.categoriasOrigem || state.ultimaAba);
      return;
    }
    if (state.view === "busca") {
      limparBusca();
      return;
    }
    navegar(state.ultimaAba);
  }

  /* ------------------------------------------------------------------
     Capas de série (IMDb/TVMaze, igual ao Android)
  ------------------------------------------------------------------ */
  const CAPA_CONCORRENCIA = 4;
  const filaCapas = [];
  let capasAtivas = 0;
  let observadorCapas = null;

  if (typeof IntersectionObserver === "function") {
    observadorCapas = new IntersectionObserver((entradas, observador) => {
      for (const entrada of entradas) {
        if (!entrada.isIntersecting) continue;
        observador.unobserve(entrada.target);
        enfileirarCapa(entrada.target);
      }
    }, { rootMargin: "300px 0px" });
  }

  function agendarCapaSerie(el, titulo) {
    if (!titulo) return;
    el.dataset.serieCapa = titulo;
    if (observadorCapas) observadorCapas.observe(el);
    else enfileirarCapa(el);
  }

  function enfileirarCapa(el) {
    filaCapas.push(el);
    processarFilaCapas();
  }

  function processarFilaCapas() {
    while (capasAtivas < CAPA_CONCORRENCIA && filaCapas.length) {
      const el = filaCapas.shift();
      const titulo = el.dataset.serieCapa;
      if (!titulo || el.dataset.capaCarregada === "1" || !el.isConnected) continue;
      el.dataset.capaCarregada = "1";
      capasAtivas += 1;
      window.EFTV_SERIES_COVER.fetch(titulo)
        .then((url) => {
          if (!url || !el.isConnected || el.dataset.serieCapa !== titulo) return;
          aplicarCapaSerie(el, url);
        })
        .catch(() => {})
        .finally(() => {
          capasAtivas -= 1;
          processarFilaCapas();
        });
    }
  }

  function aplicarCapaSerie(el, url) {
    const thumb = el.querySelector(".item-thumb");
    if (!thumb) return;
    let img = thumb.querySelector(".item-logo");
    if (!img) {
      img = document.createElement("img");
      img.className = "item-logo";
      img.alt = "";
      img.loading = "lazy";
      img.decoding = "async";
      img.referrerPolicy = "no-referrer";
      const inicial = thumb.querySelector(".item-initial");
      if (inicial && inicial.nextSibling) thumb.insertBefore(img, inicial.nextSibling);
      else thumb.appendChild(img);
    }
    img.addEventListener("error", () => {
      img.remove();
      thumb.classList.remove("has-logo");
    }, { once: true });
    img.src = url;
    thumb.classList.add("has-logo");
  }

  /* ------------------------------------------------------------------
     Logos dos cards (provedor)
     Cada logo passa pelo proxy do telefone, que pode demorar ou travar.
     Sem limite, 6 pôsteres visíveis ocupavam todas as conexões do navegador
     e o /api/canal/manifesto do filme ficava na fila por dezenas de segundos.
     Aqui só carregam os cards perto da tela, no máximo 2 por vez, com prazo.
  ------------------------------------------------------------------ */
  const LOGO_CONCORRENCIA = 2;
  const LOGO_TIMEOUT = 8000;
  const filaLogos = [];
  let logosAtivas = 0;
  let logosPausados = false;
  let observadorLogos = null;

  if (typeof IntersectionObserver === "function") {
    observadorLogos = new IntersectionObserver((entradas, observador) => {
      for (const entrada of entradas) {
        if (!entrada.isIntersecting) continue;
        observador.unobserve(entrada.target);
        enfileirarLogo(entrada.target);
      }
    }, { rootMargin: "200px 0px" });
  }

  function agendarLogoCard(el) {
    if (!el || !el.querySelector(".item-logo[data-src]")) return;
    if (observadorLogos) observadorLogos.observe(el);
    else enfileirarLogo(el);
  }

  function enfileirarLogo(el) {
    filaLogos.push(el);
    processarFilaLogos();
  }

  /** Enquanto o player está aberto, as logos dão lugar ao vídeo. */
  function pausarLogos(pausar) {
    logosPausados = !!pausar;
    if (!logosPausados) processarFilaLogos();
  }

  function processarFilaLogos() {
    if (logosPausados) return;
    while (logosAtivas < LOGO_CONCORRENCIA && filaLogos.length) {
      const el = filaLogos.shift();
      const img = el && el.querySelector(".item-logo[data-src]");
      const url = img && img.dataset.src;
      if (!url || !el.isConnected || el.dataset.logoCarregada === "1") continue;
      el.dataset.logoCarregada = "1";
      logosAtivas += 1;
      let terminado = false;
      const thumb = el.querySelector(".item-thumb");
      const finalizar = () => {
        if (terminado) return;
        terminado = true;
        clearTimeout(prazo);
        img.removeEventListener("load", finalizar);
        img.removeEventListener("error", falhou);
        logosAtivas -= 1;
        processarFilaLogos();
      };
      const falhou = () => {
        finalizar();
        img.remove();
        if (thumb) thumb.classList.remove("has-logo");
      };
      const prazo = setTimeout(falhou, LOGO_TIMEOUT);
      img.addEventListener("load", finalizar, { once: true });
      img.addEventListener("error", falhou, { once: true });
      img.src = url;
    }
  }

  /* ------------------------------------------------------------------
     Cards
  ------------------------------------------------------------------ */
  function criarCard(item, opcoes = {}) {
    const layout = opcoes.layout || (ehCanal(item) ? "list" : "poster");
    const lista = layout === "list";
    const el = document.createElement("article");
    el.className = "item-card " + (lista ? "item-card--list" : "item-card--poster");
    el.dataset.id = item.id;
    el.dataset.letra = (normalizar(item.nome).charAt(0) || "").toUpperCase();
    el.tabIndex = 0;
    el.title = item.nome + (item.grupo ? " — " + item.grupo : "");

    const fav = state.favoritos.has(String(item.id));
    const progresso = Math.max(0, Math.min(100, Number(opcoes.progresso) || 0));
    const hue = hueDoNome(item.nome || "EFTV");
    const qualidade = qualidadeDoItem(item);
    const episodios = Array.isArray(item.episodios) && item.episodios.length
      ? item.episodios.length
      : Number(item.totalEpisodios) || 0;
    const inicial = (item.nome || "?").charAt(0).toUpperCase();
    const capaSerie = ehSerie(item) && window.EFTV_SERIES_COVER
      ? window.EFTV_SERIES_COVER.titleOf(item)
      : null;
    // Série ignora o logo do provedor (igual ao Android): ele costuma apontar
    // para arte de outro título. A capa vem da API pelo título.
    const mostrarLogo = !ehSerie(item) && !!item.logo;
    const logo = mostrarLogo
      ? `<img class="item-logo" data-src="${escapeHtml(item.logo)}" alt="" decoding="async" fetchpriority="low" referrerpolicy="no-referrer">`
      : "";
    // A letra gerada é só fallback: some assim que a arte real está presente.
    // Sem isso, logos com transparência deixavam a letra aparecendo por baixo.
    const thumbClass = "item-thumb" + (mostrarLogo ? " has-logo" : "");
    const badgeQualidade = qualidade
      ? `<span class="item-badge-quality ${qualidade.classe}">${qualidade.label}</span>`
      : "";
    const restante = item.duracao && item.posicao != null
      ? Math.max(0, Math.round((Number(item.duracao) - Number(item.posicao)) / 60))
      : null;

    if (lista) {
      el.innerHTML = `
        <div class="${thumbClass}" style="--hue:${hue}">
          <span class="item-initial">${escapeHtml(inicial)}</span>
          ${logo}
          ${ehCanal(item) ? '<span class="item-badge-live">Ao Vivo</span>' : ""}
          ${badgeQualidade}
          ${ehSerie(item) && episodios ? `<span class="item-badge-eps">${episodios} eps</span>` : ""}
        </div>
        <div class="item-info">
          <div class="item-title-row">
            <span class="item-nome">${escapeHtml(item.nome)}</span>
            ${ehCanal(item) ? '<span class="item-type-live">Ao Vivo</span>' : ""}
          </div>
          <span class="item-grupo">${escapeHtml(item.grupo || "Canal")}</span>
          ${ehSerie(item) && episodios ? `<span class="item-eps">${episodios} episódios</span>` : ""}
        </div>
        <button class="btn-fav-small ${fav ? "active" : ""}" data-fav="${item.id}" aria-label="${fav ? "Remover dos favoritos" : "Adicionar aos favoritos"}">
          ${icone(fav ? "star" : "star-outline")}
        </button>
      `;
    } else {
      el.innerHTML = `
        <div class="${thumbClass}" style="--hue:${hue}">
          <span class="item-initial">${escapeHtml(inicial)}</span>
          ${logo}
          ${ehSerie(item) ? '<span class="item-badge-kind">Série</span>' : (ehFilme(item) ? '<span class="item-badge-kind">Filme</span>' : "")}
          ${badgeQualidade}
          <button class="btn-fav-small ${fav ? "active" : ""}" data-fav="${item.id}" aria-label="${fav ? "Remover dos favoritos" : "Adicionar aos favoritos"}">
            ${icone(fav ? "star" : "star-outline")}
          </button>
          ${progresso > 0 ? `<span class="item-progress"><i style="width:${progresso}%"></i></span>` : ""}
          ${progresso > 0 && restante != null ? `<span class="item-remaining">${restante} min restantes</span>` : ""}
        </div>
        <div class="item-footer">
          <span class="item-nome">${escapeHtml(item.nome)}</span>
          <span class="item-grupo">${escapeHtml(item.grupo || (ehSerie(item) ? "Série" : "Filme"))}</span>
        </div>
      `;
      if (progresso > 0) el.classList.add("has-progress");
    }

    // Logo/capa real do provedor; se falhar ou demorar, volta o gradiente
    // com a inicial (o carregamento é limitado para não travar o player).
    if (el.querySelector(".item-logo[data-src]")) agendarLogoCard(el);
    if (capaSerie) agendarCapaSerie(el, capaSerie);

    el.addEventListener("click", (e) => {
      if (e.target.closest(".btn-fav-small")) return;
      abrirPlayer(item);
    });
    el.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        abrirPlayer(item);
      }
    });

    const btnFav = el.querySelector(".btn-fav-small");
    if (btnFav) {
      btnFav.addEventListener("click", (e) => {
        e.stopPropagation();
        toggleFavorito(item.id);
        const agora = state.favoritos.has(String(item.id));
        btnFav.classList.toggle("active", agora);
        btnFav.innerHTML = icone(agora ? "star" : "star-outline");
        btnFav.setAttribute("aria-label", agora ? "Remover dos favoritos" : "Adicionar aos favoritos");
      });
    }

    return el;
  }

  function preencherGrid(grid, itens, opcoes = {}) {
    const limite = Math.max(LIMITE_GRADE, Number(state.limiteGrade) || LIMITE_GRADE);
    const visiveis = itens.slice(0, limite);
    grid.innerHTML = "";
    visiveis.forEach((item) => grid.appendChild(criarCard(item, opcoes)));

    const view = grid.closest(".view") || grid.parentElement;
    const antigo = view ? view.querySelector(".btn-mais-grade") : null;
    if (antigo) antigo.remove();

    if (itens.length > visiveis.length && view) {
      const restantes = itens.length - visiveis.length;
      const botao = document.createElement("button");
      botao.type = "button";
      botao.className = "btn btn-outline btn-mais-grade";
      botao.textContent = `Mostrar mais (${restantes.toLocaleString("pt-BR")} restantes)`;
      botao.addEventListener("click", () => {
        state.limiteGrade += LIMITE_GRADE;
        if (typeof opcoes.aoMais === "function") opcoes.aoMais();
      });
      const alvo = grid.closest(".content-with-az") || grid;
      alvo.insertAdjacentElement("afterend", botao);
    }
  }

  function toggleFavorito(id) {
    const chave = String(id);
    if (state.favoritos.has(chave)) state.favoritos.delete(chave);
    else state.favoritos.add(chave);
    store.setFavorites(state.favoritos);

    // Mantém as estrelas dos cards sincronizadas sem redesenhar a grade.
    const ativo = state.favoritos.has(chave);
    $$(`.btn-fav-small[data-fav="${chave.replace(/"/g, '\\"')}"]`).forEach((btn) => {
      btn.classList.toggle("active", ativo);
      btn.innerHTML = icone(ativo ? "star" : "star-outline");
      btn.setAttribute(
        "aria-label",
        ativo ? "Remover dos favoritos" : "Adicionar aos favoritos"
      );
    });

    if (state.view === "favoritos") renderFavoritos();
  }

  /* ------------------------------------------------------------------
     Views
  ------------------------------------------------------------------ */
  function canaisFiltrados() {
    return catalog.filtrar({
      categoria: state.categoriaAtual,
      incluirAdulto: state.settings.adulto,
    });
  }

  function podeMostrar(item) {
    return !!state.settings.adulto || !catalog.ehAdulto(item);
  }

  // Trilho compacto de "Continuar assistindo" na home, como no Android.
  // Aparece somente nas abas Filmes/Séries e quando não há busca ativa.
  /**
   * Item do catálogo a partir de um registro de histórico.
   *
   * No catálogo leve os episódios não ficam na memória (cada série entrega os
   * seus só quando é aberta), então "continuar assistindo"/"recentes"
   * perderiam os episódios. O id local é "l" + slug, o mesmo slug que
   * /api/canal usa, então dá para reconstruir o item básico.
   */
  function itemDoHistorico(id, dados) {
    const item = catalog.porId(id);
    if (item) return item;
    const chave = String(id || "");
    if (!chave) return null;
    const registro = dados || store.getRecents().find((r) => String(r.id) === chave);
    if (!registro) return null;
    const slug = registro.slug || (chave.startsWith("l") ? chave.slice(1) : "");
    if (!slug) return null;
    return {
      id: chave,
      nome: registro.nome || "Item",
      slug,
      grupo: registro.grupo || "",
      categoria: registro.categoria || null,
      tipo: registro.tipo || "canal",
      aoVivo: !!registro.aoVivo,
      logo: registro.logo || null,
      url: null,
      local: true,
      episodios: [],
    };
  }

  function renderContinueRail() {
    const secao = $("#continue-section");
    const rail = $("#continue-rail");
    if (!secao || !rail) return;

    const mostrar = ["filmes", "series"].includes(state.view) && !state.termo.trim();
    const lista = store.getContinueWatching();
    const itens = lista
      .map((p) => {
        const item = itemDoHistorico(p.id);
        if (!item || !podeMostrar(item)) return null;
        return {
          ...item,
          progresso: Number(p.progresso) || 0,
          posicao: p.atual,
          duracao: p.duracao,
        };
      })
      .filter(Boolean)
      .slice(0, 12);

    rail.innerHTML = "";
    if (!itens.length || !mostrar) {
      secao.classList.add("hidden");
      return;
    }

    itens.forEach((item) => {
      const card = document.createElement("button");
      card.type = "button";
      card.className = "continue-card";
      card.title = item.nome;
      const pct = Math.min(100, Math.max(0, item.progresso));
      const restante = item.duracao && item.posicao != null
        ? Math.max(0, Math.round((Number(item.duracao) - Number(item.posicao)) / 60))
        : null;
      const restanteHtml = restante != null
        ? `<span class="continue-remaining">${restante} min restantes</span>`
        : "";
      card.innerHTML = `
        <span class="continue-thumb" style="--hue:${hueDoNome(item.nome || "EFTV")}">
          ${restanteHtml}
          <span class="continue-nome">${escapeHtml(item.nome)}</span>
          <span class="continue-progress"><i style="width:${pct}%"></i></span>
        </span>
      `;
      const capaSerie = ehSerie(item) && window.EFTV_SERIES_COVER
        ? window.EFTV_SERIES_COVER.titleOf(item)
        : null;
      if (!ehSerie(item) && item.logo) {
        const img = document.createElement("img");
        img.src = item.logo;
        img.alt = "";
        img.loading = "lazy";
        img.referrerPolicy = "no-referrer";
        img.addEventListener("error", () => img.remove(), { once: true });
        card.querySelector(".continue-thumb").prepend(img);
      }
      if (capaSerie) {
        window.EFTV_SERIES_COVER.fetch(capaSerie)
          .then((url) => {
            if (!url || !card.isConnected) return;
            const thumb = card.querySelector(".continue-thumb");
            if (!thumb) return;
            const img = document.createElement("img");
            img.src = url;
            img.alt = "";
            img.loading = "lazy";
            img.referrerPolicy = "no-referrer";
            img.addEventListener("error", () => img.remove(), { once: true });
            thumb.prepend(img);
          })
          .catch(() => {});
      }
      card.addEventListener("click", () => abrirPlayer(item));
      rail.appendChild(card);
    });
    secao.classList.remove("hidden");
  }

  function categoriasComItens(kind) {
    const pred = predicadoDoKind(kind);
    return (catalog.categorias || []).filter((cat) => {
      if (cat.id === "todos") return false;
      if (cat.id === "adultos" && !state.settings.adulto) return false;
      return catalog.porCategoria(cat.id).some((item) => pred(item) && podeMostrar(item));
    });
  }

  function renderChips(container, kind, categoriasProntas) {
    if (!container) return;
    container.innerHTML = "";
    const cats = categoriasProntas || categoriasComItens(kind);

    const todos = document.createElement("button");
    todos.type = "button";
    todos.className = "chip" + (state.categoriaAtual === "todos" ? " active" : "");
    todos.textContent = "Todos";
    todos.addEventListener("click", () => {
      state.categoriaAtual = "todos";
      state.limiteGrade = LIMITE_GRADE;
      renderViewAtual();
    });
    container.appendChild(todos);

    cats.forEach((cat) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "chip" + (state.categoriaAtual === cat.id ? " active" : "");
      b.textContent = cat.nome;
      b.addEventListener("click", () => {
        state.categoriaAtual = cat.id;
        state.limiteGrade = LIMITE_GRADE;
        renderViewAtual();
      });
      container.appendChild(b);
    });
  }

  function renderAoVivo() {
    const grid = $("#grid-ao-vivo");
    const vazio = $("#empty-ao-vivo");
    if (!grid) return;

    renderContinueRail();

    const categorias = (catalog.categorias || []).filter(
      (c) => c.id !== "adultos" || state.settings.adulto
    );
    if (state.categoriaAtual !== "todos" && !categorias.some((c) => c.id === state.categoriaAtual)) {
      state.categoriaAtual = "todos";
    }
    renderChips($("#chips-ao-vivo"), "ao-vivo");

    let itens = canaisFiltrados().filter(ehCanal).filter(podeMostrar);
    ordenarPorNome(itens);
    preencherGrid(grid, itens, { layout: "list", aoMais: renderAoVivo });
    renderCatalogoAviso(itens);
    const semPlaylist = state.importar && !catalog.temConteudo() && !state.catalogError;
    const vazioTitulo = vazio.querySelector("h3");
    const vazioTexto = vazio.querySelector("p");
    if (vazioTitulo) {
      vazioTitulo.textContent = semPlaylist ? "Nenhuma playlist importada" : "Nenhum canal encontrado";
    }
    if (vazioTexto) {
      vazioTexto.textContent = semPlaylist
        ? "Use Importar playlist no menu para adicionar seu link ou arquivo M3U/M3U8."
        : "Ajuste a busca ou tente atualizar o catálogo.";
    }
    $("#btn-empty-importar")?.classList.toggle("hidden", !semPlaylist);
    vazio.classList.toggle("hidden", itens.length > 0 || !!state.catalogError);

    renderAZ(itens.slice(0, state.limiteGrade));
    if (state.view === "ao-vivo") {
      atualizarAppBar("ao-vivo", itens.length);
      atualizarContagemCatalogo(itens.length, "ao-vivo");
      atualizarBotaoCategoria();
    }
  }

  function renderCatalogoAviso(itens) {
    const alerta = $("#catalog-alert");
    if (!alerta) return;

    alerta.classList.remove("erro");
    alerta.innerHTML = "";

    if (!itens.length && state.catalogError) {
      alerta.classList.add("erro");
      alerta.innerHTML = `
        <span><strong>Não foi possível carregar os canais reais.</strong> ${escapeHtml(state.catalogError)}</span>
        <button type="button" class="btn-mini" id="btn-catalog-retry">Tentar novamente</button>
      `;
      alerta.classList.remove("hidden");
      const tentar = $("#btn-catalog-retry");
      if (tentar) {
        tentar.addEventListener("click", async () => {
          tentar.disabled = true;
          tentar.textContent = "Tentando...";
          await carregarCatalogo(true);
          renderAoVivo();
        });
      }
      return;
    }

    alerta.classList.add("hidden");
  }

  function renderAZ(itens) {
    const barra = $("#az-bar");
    if (!barra) return;
    barra.innerHTML = "";
    const letras = catalog.indiceAZ(itens);
    if (letras.length < 8) { barra.classList.add("hidden"); return; }
    barra.classList.remove("hidden");
    letras.forEach((letra) => {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = letra;
      b.addEventListener("click", () => {
        const card = $(`#grid-ao-vivo .item-card[data-letra="${letra}"]`);
        if (card) card.scrollIntoView({ block: "center", behavior: "smooth" });
      });
      barra.appendChild(b);
    });
  }

  function renderFilmes() {
    const grid = $("#grid-filmes");
    const vazio = $("#empty-filmes");
    if (!grid) return;

    const disponiveis = categoriasComItens("filmes");
    if (state.categoriaAtual !== "todos" && !disponiveis.some((c) => c.id === state.categoriaAtual)) {
      state.categoriaAtual = "todos";
    }
    renderChips($("#chips-filmes"), "filmes", disponiveis);

    // filtrar() já remove o conteúdo adulto; repetir com podeMostrar custava
    // outra passada em 45 mil filmes a cada render.
    const itens = ordenarPorNome(
      catalog
        .filtrar({ categoria: state.categoriaAtual, incluirAdulto: state.settings.adulto })
        .filter(ehFilme)
    );
    preencherGrid(grid, itens, { layout: "poster", aoMais: renderFilmes });
    vazio.classList.toggle("hidden", itens.length > 0);

    if (state.view === "filmes") {
      renderContinueRail();
      atualizarAppBar("filmes", itens.length);
      atualizarContagemCatalogo(itens.length, "filmes");
      atualizarBotaoCategoria();
    }
  }

  function renderSeries() {
    const grid = $("#grid-series");
    const vazio = $("#empty-series");
    if (!grid) return;

    const disponiveis = categoriasComItens("series");
    if (state.categoriaAtual !== "todos" && !disponiveis.some((c) => c.id === state.categoriaAtual)) {
      state.categoriaAtual = "todos";
    }
    renderChips($("#chips-series"), "series", disponiveis);

    const itens = ordenarPorNome(
      catalog
        .filtrar({ categoria: state.categoriaAtual, incluirAdulto: state.settings.adulto })
        .filter(ehSerie)
    );
    preencherGrid(grid, itens, { layout: "poster", aoMais: renderSeries });
    vazio.classList.toggle("hidden", itens.length > 0);

    if (state.view === "series") {
      renderContinueRail();
      atualizarAppBar("series", itens.length);
      atualizarContagemCatalogo(itens.length, "series");
      atualizarBotaoCategoria();
    }
  }

  const ICONES_CATEGORIA = {
    todos: "category",
    abertos: "tv",
    tv: "tv",
    noticias: "news",
    esportes: "sports",
    filmes: "film",
    series: "series",
    novelas: "series",
    infantil: "kids",
    documentarios: "doc",
    musica: "music",
    religiosos: "religion",
    adultos: "lock",
    outros: "folder",
    animes: "series",
    anime: "series",
    variedades: "category",
    "24h": "clock",
    streaming: "cast",
  };
  const CORES_CATEGORIA = {
    todos: "#2f9bff",
    abertos: "#1abc9c",
    tv: "#2f9bff",
    noticias: "#3498db",
    esportes: "#27ae60",
    filmes: "#e74c3c",
    series: "#9b59b6",
    novelas: "#e91e63",
    infantil: "#f39c12",
    documentarios: "#90a4ae",
    musica: "#00c853",
    religiosos: "#b8860b",
    adultos: "#8ba7c7",
    outros: "#607d8b",
    animes: "#9b59b6",
    anime: "#9b59b6",
    variedades: "#607d8b",
    "24h": "#e67e22",
    streaming: "#009688",
  };

  function iconeCategoria(id) {
    const chave = String(id || "");
    if (ICONES_CATEGORIA[chave]) return ICONES_CATEGORIA[chave];
    // Categorias do Render são os grupos reais ("g:series | netflix").
    const texto = normalizar(chave.replace(/^g:/, ""));
    if (/(^|\|)\s*(serie|series|novela|anime|dorama)/.test(texto) || texto.includes("series")) return "series";
    if (texto.includes("filme") || texto.includes("cinema") || texto.includes("legendad")) return "film";
    if (texto.includes("esport")) return "sports";
    if (texto.includes("noticia") || texto.includes("jornal")) return "news";
    if (texto.includes("infantil") || texto.includes("desenho") || texto.includes("crian")) return "kids";
    if (texto.includes("document")) return "doc";
    if (texto.includes("music")) return "music";
    if (texto.includes("religio")) return "religion";
    if (texto.includes("adult") || texto.includes("xxx")) return "lock";
    if (texto.includes("aberto")) return "tv";
    if (texto.includes("24h") || texto.includes("24 horas")) return "clock";
    return "category";
  }
  function estiloCategoria(id) {
    const chave = String(id || "");
    const cor = CORES_CATEGORIA[chave] || (() => {
      const icone = iconeCategoria(chave);
      const porIcone = {
        film: "#e74c3c",
        series: "#9b59b6",
        sports: "#27ae60",
        news: "#3498db",
        kids: "#f39c12",
        doc: "#90a4ae",
        music: "#00c853",
        religion: "#b8860b",
        lock: "#8ba7c7",
        tv: "#1abc9c",
        clock: "#e67e22",
      };
      return porIcone[icone] || "#2f9bff";
    })();
    return `--cat-color:${cor};--cat-bg:${cor}22`;
  }

  function renderCategorias() {
    const grid = $("#grid-categorias");
    if (!grid) return;
    const busca = $("#busca-categorias");
    if (busca && busca.value !== state.termoCategoria) busca.value = state.termoCategoria;

    const kind = state.categoriasOrigem || state.ultimaAba || "ao-vivo";
    const pred = predicadoDoKind(kind);
    const termo = normalizar(state.termoCategoria);
    const categorias = [];

    const total = catalog.porCategoria("todos").filter(pred).filter(podeMostrar).length;
    if ((!termo || "todos".includes(termo)) && total > 0) {
      categorias.push({ id: "todos", nome: "Todos", total });
    }

    (catalog.categorias || []).forEach((cat) => {
      if (cat.id === "todos") return;
      if (cat.id === "adultos" && !state.settings.adulto) return;
      if (termo && !normalizar(cat.nome).includes(termo)) return;
      const qtd = catalog.porCategoria(cat.id).filter(pred).filter(podeMostrar).length;
      if (!qtd) return;
      categorias.push({ ...cat, total: qtd });
    });

    grid.innerHTML = "";
    categorias.forEach((cat) => {
      const el = document.createElement("button");
      el.type = "button";
      el.className = "categoria-card" + (state.categoriaAtual === cat.id ? " active" : "");
      el.style.cssText = estiloCategoria(cat.id);
      el.innerHTML = `
        <span class="cat-icone">${icone(iconeCategoria(cat.id))}</span>
        <span class="cat-info">
          <span class="cat-nome">${escapeHtml(cat.nome)}</span>
          <span class="cat-qtd">${cat.total.toLocaleString("pt-BR")} ${nomeDoKind(kind, cat.total)}</span>
        </span>
        <span class="cat-arrow">${icone("chevron-right")}</span>
      `;
      el.addEventListener("click", () => abrirCategoria(cat));
      grid.appendChild(el);
    });

    const vazio = $("#empty-categorias");
    if (vazio) vazio.classList.toggle("hidden", categorias.length > 0);
    const sub = $("#categorias-subtitulo");
    if (sub) {
      const rotulo = { "ao-vivo": "canais", filmes: "filmes", series: "séries" }[kind] || "itens";
      sub.textContent = `${categorias.length} ${categorias.length === 1 ? "categoria" : "categorias"} de ${rotulo}.`;
    }
    if (state.view === "categorias") atualizarAppBar("categorias");
  }

  function configurarCategorias() {
    const busca = $("#busca-categorias");
    if (busca) {
      busca.addEventListener("input", () => {
        state.termoCategoria = busca.value;
        renderCategorias();
      });
    }
    const verTodos = $("#btn-continue-ver-todos");
    if (verTodos) verTodos.addEventListener("click", () => navegar("continuar"));
  }

  function abrirCategoria(cat) {
    state.categoriaAtual = cat.id || "todos";
    state.limiteGrade = LIMITE_GRADE;
    const origem = state.categoriasOrigem || state.ultimaAba;
    navegar(abas.includes(origem) ? origem : "ao-vivo");
  }

  function renderFavoritos() {
    const grid = $("#grid-favoritos");
    const vazio = $("#empty-favoritos");
    const itens = ordenarPorNome(
      catalog
        .todos()
        .filter((c) => state.favoritos.has(String(c.id)))
        .filter(podeMostrar)
    );
    preencherGrid(grid, itens, { layout: "auto", aoMais: renderFavoritos });
    vazio.classList.toggle("hidden", itens.length > 0);
    if (state.view === "favoritos") atualizarAppBar("favoritos");
  }

  function renderContinuar() {
    const grid = $("#grid-continuar");
    const vazio = $("#empty-continuar");
    const lista = store.getContinueWatching();
    const itens = lista
      .map((p) => {
        const item = itemDoHistorico(p.id);
        if (!item || !podeMostrar(item)) return null;
        return { ...item, progresso: p.progresso, posicao: p.atual, duracao: p.duracao };
      })
      .filter(Boolean);

    grid.innerHTML = "";
    itens.forEach((item) => {
      grid.appendChild(criarCard(item, { layout: "poster", progresso: item.progresso }));
    });
    vazio.classList.toggle("hidden", itens.length > 0);
    if (state.view === "continuar") atualizarAppBar("continuar");
  }

  function renderRecentes() {
    const grid = $("#grid-recentes");
    const vazio = $("#empty-recentes");
    const lista = store.getRecents();
    const itens = lista
      .map((r) => itemDoHistorico(r.id, r))
      .filter(Boolean)
      .filter(podeMostrar);
    preencherGrid(grid, itens, { layout: "auto", aoMais: renderRecentes });
    vazio.classList.toggle("hidden", itens.length > 0);
    if (state.view === "recentes") atualizarAppBar("recentes");
  }

  function renderBusca(termo) {
    const grid = $("#grid-busca");
    const vazio = $("#empty-busca");
    const titulo = $("#titulo-busca");
    const q = termo.trim();
    if (!q) {
      grid.innerHTML = "";
      vazio.classList.remove("hidden");
      titulo.textContent = "Resultados";
      if (state.view === "busca") atualizarAppBar("busca");
      return;
    }
    const itens = catalog.filtrar({ termo: q, incluirAdulto: state.settings.adulto });
    titulo.textContent = `Resultados para “${q}” (${itens.length})`;
    preencherGrid(grid, itens, { layout: "auto", aoMais: () => renderBusca(termo) });
    vazio.classList.toggle("hidden", itens.length > 0);
    if (state.view === "busca") atualizarAppBar("busca");
  }

  /* ------------------------------------------------------------------
     Busca com debounce (250ms, igual ao Android)
  ------------------------------------------------------------------ */
  function limparBusca() {
    const input = $("#busca");
    if (input) input.value = "";
    state.termo = "";
    state.limiteGrade = LIMITE_GRADE;
    $("#btn-limpar-busca")?.classList.add("hidden");
    navegar(state.ultimaAba);
  }

  function configurarBusca() {
    const input = $("#busca");
    const limpar = $("#btn-limpar-busca");
    if (!input || !limpar) return;

    input.addEventListener("input", () => {
      const valor = input.value;
      limpar.classList.toggle("hidden", !valor);
      clearTimeout(state.buscaTimer);
      state.buscaTimer = setTimeout(() => {
        state.termo = valor;
        state.limiteGrade = LIMITE_GRADE;
        if (valor.trim()) navegar("busca");
        else navegar(state.ultimaAba);
      }, 250);
    });

    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        clearTimeout(state.buscaTimer);
        state.termo = input.value;
        state.limiteGrade = LIMITE_GRADE;
        navegar(state.termo.trim() ? "busca" : state.ultimaAba);
      }
    });

    limpar.addEventListener("click", limparBusca);
  }

  /* ------------------------------------------------------------------
     Série — temporadas e episódios
  ------------------------------------------------------------------ */
  function atualizarFavoritoSerie(serie) {
    const btn = $("#btn-serie-fav");
    if (!btn || !serie) return;
    const favorita = state.favoritos.has(String(serie.id));
    btn.classList.toggle("active", favorita);
    btn.innerHTML = `${icone(favorita ? "star" : "star-outline")} ${favorita ? "Favoritada" : "Favoritar"}`;
    btn.setAttribute("aria-pressed", favorita ? "true" : "false");
  }

  /**
   * Agrupa os episódios em temporadas como o SeriesActivity do Android:
   * remove episódios repetidos do provedor, ordena as temporadas, usa
   * "Especiais" para a temporada 0 e esconde as abas quando só há uma.
   */
  function agruparTemporadas(episodios) {
    const vistos = new Set();
    const unicos = [];
    (episodios || []).forEach((ep) => {
      const temporada = Number(ep.temporada) || 0;
      const numero = Number(ep.episodio) || 0;
      const chave = `${temporada}:${numero}`;
      // Mesma temporada/episódio repetido pelo provedor: fica o primeiro.
      if (vistos.has(chave)) return;
      vistos.add(chave);
      unicos.push({ ...ep, temporada, episodio: numero });
    });

    const porTemporada = new Map();
    unicos.forEach((ep) => {
      if (!porTemporada.has(ep.temporada)) porTemporada.set(ep.temporada, []);
      porTemporada.get(ep.temporada).push(ep);
    });
    porTemporada.forEach((lista) => lista.sort((a, b) => a.episodio - b.episodio));

    return {
      episodios: unicos,
      porTemporada,
      temporadas: [...porTemporada.keys()].sort((a, b) => a - b),
    };
  }

  function rotuloTemporada(temporada) {
    return temporada === 0 ? "Especiais" : `Temporada ${temporada}`;
  }

  /** Abre na temporada/episódio em que o usuário parou (como no Android). */
  function retomarSerie(episodios, temporadas, ativarTemporada) {
    const progresso = store.getProgress();
    let assistido = null;
    episodios.forEach((ep) => {
      const salvo = progresso[String(ep.id)];
      const atual = salvo ? Number(salvo.atual) || 0 : 0;
      if (atual > 30 && (!assistido || atual > assistido.atual)) {
        assistido = { ep, atual };
      }
    });
    if (!assistido) return;

    const indice = temporadas.indexOf(assistido.ep.temporada);
    if (indice < 0) return;
    ativarTemporada(indice);

    const painel = $$("#serie-temporadas .serie-panel")[indice];
    const botao = painel
      ? [...painel.querySelectorAll(".serie-episodio")].find(
          (b) => b.dataset.epId === String(assistido.ep.id)
        )
      : null;
    if (botao && typeof botao.scrollIntoView === "function") {
      botao.scrollIntoView({ block: "nearest" });
    }
  }

  function abrirSerie(serie) {
    const modal = $("#serie-modal");
    if (!modal) return;

    state.serieItem = serie;
    $("#serie-titulo").textContent = serie.nome;
    atualizarFavoritoSerie(serie);

    const grupo = agruparTemporadas(serie.episodios);
    // Fila global (temporada/episódio) para o autoplay do próximo episódio.
    state.filaEpisodios = grupo.episodios
      .slice()
      .sort((a, b) => a.temporada - b.temporada || a.episodio - b.episodio);
    const totalTemporadas = grupo.temporadas.length;
    const totalEpisodios = grupo.episodios.length;
    $("#serie-meta").textContent =
      `${totalTemporadas} ${totalTemporadas === 1 ? "temporada" : "temporadas"} · ` +
      `${totalEpisodios} ${totalEpisodios === 1 ? "episódio disponível" : "episódios disponíveis"}`;

    desenharPosterSerie($("#serie-poster"), serie, null);

    const container = $("#serie-temporadas");
    container.innerHTML = "";

    const tabs = document.createElement("div");
    tabs.className = "serie-season-tabs";
    const paineis = document.createElement("div");
    paineis.className = "serie-paineis";

    const ativarTemporada = (indice) => {
      $$(".serie-season-tab", container).forEach((t, i) =>
        t.classList.toggle("active", i === indice)
      );
      $$(".serie-panel", container).forEach((p, i) =>
        p.classList.toggle("active", i === indice)
      );
    };

    grupo.temporadas.forEach((temporada, indice) => {
      const tab = document.createElement("button");
      tab.type = "button";
      tab.className = "serie-season-tab" + (indice === 0 ? " active" : "");
      tab.textContent = rotuloTemporada(temporada);
      tab.addEventListener("click", () => ativarTemporada(indice));
      tabs.appendChild(tab);

      const painel = document.createElement("div");
      painel.className = "serie-panel" + (indice === 0 ? " active" : "");
      grupo.porTemporada.get(temporada).forEach((ep) => {
        const botao = document.createElement("button");
        botao.type = "button";
        botao.className = "serie-episodio";
        botao.dataset.epId = String(ep.id);
        const titulo = ep.episodioTitulo || `Episódio ${ep.episodio}`;
        botao.innerHTML = `
          <span class="ep-num">T${ep.temporada} E${ep.episodio}</span>
          <span class="ep-nome">${escapeHtml(titulo)}</span>
          <span class="ep-play">${icone("play")}</span>
        `;
        botao.addEventListener("click", () => {
          fecharSerie();
          abrirPlayer(ep);
        });
        painel.appendChild(botao);
      });
      paineis.appendChild(painel);
    });

    // Com uma única temporada as abas não ajudam (igual ao Android).
    if (grupo.temporadas.length <= 1) tabs.classList.add("hidden");

    container.appendChild(tabs);
    container.appendChild(paineis);

    if (typeof modal.showModal === "function") modal.showModal();
    else modal.hidden = false;

    retomarSerie(grupo.episodios, grupo.temporadas, ativarTemporada);

    carregarDetalhesSerie(serie);
  }

  function fecharSerie() {
    const modal = $("#serie-modal");
    if (!modal) return;
    state.serieAtual = null;
    state.serieItem = null;
    if (typeof modal.close === "function") modal.close();
    else modal.hidden = true;
  }

  function configurarSerie() {
    $("#serie-close").addEventListener("click", fecharSerie);
    const modal = $("#serie-modal");
    modal.addEventListener("click", (e) => {
      if (e.target === modal) fecharSerie();
    });
    $("#btn-serie-fav")?.addEventListener("click", () => {
      const serie = state.serieItem;
      if (!serie) return;
      toggleFavorito(serie.id);
      atualizarFavoritoSerie(serie);
    });
  }

  /* ------------------------------------------------------------------
     Player
  ------------------------------------------------------------------ */
  function candidatosPlayer(url, tipo, headers) {
    if (!url) return [];
    if (!source) return [{ url, tipo, headers: headers || null }];
    return source.candidatos(url, { headers }).map((c) => ({
      url: c.url,
      tipo,
      headers: c.headers || null,
    }));
  }

  /**
   * Ordem de tentativa parecida com o Android:
   * HLS derivado de .ts -> URL original (proxy/direto) -> fallback TS/HLS.
   */
  function montarFontesPlayer(url, tipo, headers, fallbackUrl, fallbackTipo) {
    const lista = [];
    const vistos = new Set();
    const adicionar = (fonte) => {
      if (!fonte || !fonte.url) return;
      const chave = fonte.tipo + "|" + fonte.url;
      if (vistos.has(chave)) return;
      vistos.add(chave);
      lista.push(fonte);
    };

    if (tipo === "ts" && source) {
      const variante = source.varianteHls(url);
      if (variante) candidatosPlayer(variante, "hls", headers).forEach(adicionar);
    }
    candidatosPlayer(url, tipo, headers).forEach(adicionar);
    if (fallbackUrl) {
      candidatosPlayer(fallbackUrl, fallbackTipo || tipo, headers).forEach(adicionar);
    }
    return lista;
  }

  /* ------------------------------------------------------------------
     Detalhes de filmes e séries (sinopse, ano, elenco…)
  ------------------------------------------------------------------ */
  function chipsDeDetalhes(meta, item) {
    const chips = [];
    if (meta && meta.ano) chips.push(String(meta.ano));
    if (meta && meta.duracao) chips.push(`${meta.duracao} min`);
    if (meta && meta.nota) chips.push(`★ ${meta.nota}`);
    if (meta && meta.status) chips.push(meta.status);
    const qualidade = item ? qualidadeDoItem(item) : null;
    if (qualidade) chips.push(qualidade.label);
    return chips
      .map((texto) => `<span class="details-chip">${escapeHtml(texto)}</span>`)
      .join("");
  }

  function formatarTemporadas(meta) {
    const partes = [];
    if (meta && meta.temporadas) {
      partes.push(`${meta.temporadas} ${meta.temporadas === 1 ? "temporada" : "temporadas"}`);
    }
    if (meta && meta.episodios) {
      partes.push(`${meta.episodios} ${meta.episodios === 1 ? "episódio" : "episódios"}`);
    }
    return partes.join(" · ");
  }

  function fichaDeDetalhes(meta, tipo) {
    const pares = [];
    if (meta && meta.roteiro) pares.push(["Roteiro", meta.roteiro]);
    if (meta && meta.pais) pares.push(["País", meta.pais]);
    if (meta && meta.idioma) pares.push(["Idioma", meta.idioma]);
    if (meta && meta.emissora) pares.push(["Emissora", meta.emissora]);
    if (tipo === "serie") {
      const temporadas = formatarTemporadas(meta);
      if (temporadas) pares.push(["Temporadas", temporadas]);
    }
    if (meta && meta.status) pares.push(["Situação", meta.status]);
    return pares
      .map(
        ([rotulo, valor]) => `
          <div class="ficha-linha">
            <span class="ficha-rotulo">${escapeHtml(rotulo)}</span>
            <span class="ficha-valor">${escapeHtml(valor)}</span>
          </div>`
      )
      .join("");
  }

  function renderFonte(elemento, meta) {
    if (!elemento) return;
    elemento.textContent = "";
    if (!meta) return;
    if (meta.link) {
      const link = document.createElement("a");
      link.href = meta.link;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.textContent = meta.fonte ? `Informações: ${meta.fonte}` : "Ver fonte";
      elemento.appendChild(link);
      return;
    }
    if (meta.fonte) {
      elemento.textContent = `Informações: ${meta.fonte}`;
      return;
    }
    if (meta.erro) {
      elemento.textContent = meta.erro;
    }
  }

  function desenharPosterDetalhes(elemento, item, meta) {
    if (!elemento) return;
    const inicial = (item.nome || "?").charAt(0).toUpperCase();
    elemento.innerHTML = `<span class="details-initial">${escapeHtml(inicial)}</span>`;
    const fontes = [];
    if (item.logo) fontes.push(item.logo);
    if (meta && meta.poster && !fontes.includes(meta.poster)) fontes.push(meta.poster);
    if (!fontes.length) {
      elemento.classList.remove("has-logo");
      return;
    }
    elemento.classList.add("has-logo");

    const tentar = (indice) => {
      if (indice >= fontes.length) {
        elemento.classList.remove("has-logo");
        return;
      }
      const img = document.createElement("img");
      img.src = fontes[indice];
      img.alt = "";
      img.loading = "lazy";
      img.referrerPolicy = "no-referrer";
      img.addEventListener("error", () => {
        img.remove();
        tentar(indice + 1);
      }, { once: true });
      elemento.prepend(img);
    };
    tentar(0);
  }

  function desenharPosterSerie(elemento, serie, meta) {
    if (!elemento) return;
    const inicial = (serie.nome || "?").charAt(0).toUpperCase();
    elemento.innerHTML = `<span>${escapeHtml(inicial)}</span>`;
    // Série ignora o logo do provedor; usa o pôster da API e, se faltar,
    // busca a capa pelo título (IMDb/TVMaze), igual ao Android.
    const titulo = (window.EFTV_SERIES_COVER && window.EFTV_SERIES_COVER.titleOf(serie))
      || serie.nome
      || "";
    elemento.dataset.serieCapa = titulo;

    const aplicar = (url, aoFalhar) => {
      if (!url) return;
      const img = document.createElement("img");
      img.src = url;
      img.alt = "";
      img.loading = "lazy";
      img.referrerPolicy = "no-referrer";
      img.addEventListener("error", () => {
        img.remove();
        if (aoFalhar) aoFalhar();
      }, { once: true });
      elemento.prepend(img);
    };

    const buscarCapa = () => {
      if (!titulo || !window.EFTV_SERIES_COVER) return;
      window.EFTV_SERIES_COVER.fetch(titulo)
        .then((url) => {
          if (elemento.dataset.serieCapa === titulo) aplicar(url);
        })
        .catch(() => {});
    };

    if (meta && meta.poster) {
      aplicar(meta.poster, buscarCapa);
      return;
    }
    buscarCapa();
  }

  function renderDetalhes(item, meta) {
    const modal = $("#details-modal");
    if (!modal || !state.detalhesItem || state.detalhesItem.id !== item.id) return;

    $("#details-titulo").textContent = meta.titulo || item.nome;
    $("#details-kind").textContent = ehSerie(item) ? "Série" : "Filme";
    $("#details-chips").innerHTML = chipsDeDetalhes(meta, item);
    desenharPosterDetalhes($("#details-poster"), item, meta);

    const progresso = store.getProgress()[String(item.id)];
    $("#btn-details-play").innerHTML =
      `${icone("play")} ${progresso && progresso.progresso > 0 ? "Continuar assistindo" : "Assistir"}`;

    const favorito = state.favoritos.has(String(item.id));
    $("#btn-details-fav").classList.toggle("active", favorito);
    $("#btn-details-fav").innerHTML =
      `${icone(favorito ? "star" : "star-outline")} ${favorito ? "Favoritado" : "Favoritar"}`;

    $("#details-sinopse").textContent = meta.sinopse || "Sinopse não disponível para este título.";
    $("#details-elenco").textContent = (meta.elenco || []).join(" · ");
    $("#details-diretor").textContent = meta.diretor || "";
    $("#details-genero").textContent = (meta.generos || []).join(" · ");
    $("#details-elenco-secao").classList.toggle("hidden", !(meta.elenco || []).length);
    $("#details-diretor-secao").classList.toggle("hidden", !meta.diretor);
    $("#details-genero-secao").classList.toggle("hidden", !(meta.generos || []).length);

    const ficha = $("#details-ficha");
    if (ficha) {
      ficha.innerHTML = fichaDeDetalhes(meta, ehSerie(item) ? "serie" : "filme");
      ficha.classList.toggle("hidden", !ficha.innerHTML.trim());
    }

    renderFonte($("#details-fonte"), meta);
    $("#details-loading").classList.add("hidden");
    $("#details-body").classList.remove("hidden");
  }

  async function abrirDetalhes(item) {
    state.detalhesItem = item;
    const modal = $("#details-modal");
    if (!modal) return;

    $("#details-titulo").textContent = item.nome;
    $("#details-kind").textContent = ehSerie(item) ? "Série" : "Filme";
    $("#details-chips").innerHTML = chipsDeDetalhes(
      { ano: Number(item.ano) || 0, duracao: Number(item.duracaoMinutos) || 0, nota: item.nota || "" },
      item
    );
    desenharPosterDetalhes($("#details-poster"), item, null);
    $("#details-body").classList.add("hidden");
    $("#details-fonte").textContent = "";
    $("#details-loading").classList.remove("hidden");
    $("#details-sinopse").textContent = "";
    $("#details-elenco").textContent = "";
    $("#details-diretor").textContent = "";
    $("#details-genero").textContent = "";
    const ficha = $("#details-ficha");
    if (ficha) {
      ficha.innerHTML = "";
      ficha.classList.add("hidden");
    }

    const favorito = state.favoritos.has(String(item.id));
    $("#btn-details-fav").classList.toggle("active", favorito);
    $("#btn-details-fav").innerHTML =
      `${icone(favorito ? "star" : "star-outline")} ${favorito ? "Favoritado" : "Favoritar"}`;

    if (typeof modal.showModal === "function") modal.showModal();
    else modal.hidden = false;

    try {
      const meta = window.EFTV_METADATA
        ? await window.EFTV_METADATA.buscar(item)
        : { titulo: item.nome, sinopse: "", ano: Number(item.ano) || 0, elenco: [], generos: [], diretor: "", fonte: "" };
      renderDetalhes(item, meta);
    } catch (_) {
      renderDetalhes(item, {
        titulo: item.nome,
        sinopse: "",
        ano: Number(item.ano) || 0,
        elenco: [],
        generos: [],
        diretor: "",
        fonte: "",
      });
    }
  }

  function fecharDetalhes() {
    const modal = $("#details-modal");
    if (!modal) return;
    state.detalhesItem = null;
    if (typeof modal.close === "function") modal.close();
    else modal.hidden = true;
  }

  function configurarDetalhes() {
    const modal = $("#details-modal");
    if (!modal) return;
    $("#details-close").addEventListener("click", fecharDetalhes);
    modal.addEventListener("click", (e) => {
      if (e.target === modal) fecharDetalhes();
    });
    $("#btn-details-play").addEventListener("click", () => {
      const item = state.detalhesItem;
      if (!item) return;
      fecharDetalhes();
      iniciarReproducao(item);
    });
    $("#btn-details-fav").addEventListener("click", () => {
      const item = state.detalhesItem;
      if (!item) return;
      toggleFavorito(item.id);
      const favorito = state.favoritos.has(String(item.id));
      $("#btn-details-fav").classList.toggle("active", favorito);
      $("#btn-details-fav").innerHTML =
        `${icone(favorito ? "star" : "star-outline")} ${favorito ? "Favoritado" : "Favoritar"}`;
    });
  }

  async function carregarDetalhesSerie(serie) {
    state.serieAtual = serie.id;
    const chips = $("#serie-chips");
    const sinopse = $("#serie-sinopse");
    const elenco = $("#serie-elenco");
    const ficha = $("#serie-ficha");
    const fonte = $("#serie-fonte");
    if (!chips || !sinopse || !elenco) return;

    chips.innerHTML = chipsDeDetalhes(
      { ano: Number(serie.ano) || 0, genero: serie.genero, nota: serie.nota },
      serie
    );
    sinopse.textContent = "Buscando informações…";
    elenco.textContent = "";
    if (ficha) {
      ficha.innerHTML = "";
      ficha.classList.add("hidden");
    }
    if (fonte) fonte.textContent = "";
    desenharPosterSerie($("#serie-poster"), serie, null);

    if (!window.EFTV_METADATA) {
      sinopse.textContent = "";
      return;
    }

    try {
      const meta = await window.EFTV_METADATA.buscar({ ...serie, tipo: "serie", categoria: "series" });
      if (state.serieAtual !== serie.id) return;
      chips.innerHTML = chipsDeDetalhes(meta, serie);
      sinopse.textContent = meta.sinopse || "Sinopse não disponível para esta série.";
      const partes = [];
      if (meta.diretor) partes.push(`Direção: ${meta.diretor}`);
      if ((meta.elenco || []).length) partes.push(`Elenco: ${meta.elenco.slice(0, 10).join(" · ")}`);
      elenco.textContent = partes.join(" · ");
      if (ficha) {
        ficha.innerHTML = fichaDeDetalhes(meta, "serie");
        ficha.classList.toggle("hidden", !ficha.innerHTML.trim());
      }
      renderFonte(fonte, meta);
      desenharPosterSerie($("#serie-poster"), serie, meta);
    } catch (_) {
      if (state.serieAtual !== serie.id) return;
      sinopse.textContent = "Não foi possível buscar informações desta série agora.";
    }
  }

  async function abrirPlayer(item) {
    if (item.tipo === "serie" && Array.isArray(item.episodios) && item.episodios.length) {
      abrirSerie(item);
      return;
    }
    // Catálogo do Render: série vem como um card só. Busca os episódios agora.
    // Um episódio também tem serieKey, mas já vem com temporada/episódio:
    // sem essa checagem, clicar no episódio reabre o modal em loop.
    if (
      item.tipo === "serie" &&
      item.serieKey &&
      !item.aoVivo &&
      item.temporada == null &&
      item.episodio == null
    ) {
      mostrarToast("Carregando episódios…");
      try {
        const episodios = await catalog.fonteSerie(item.serieKey);
        if (!episodios.length) {
          mostrarToast("Esta série não tem episódios disponíveis.");
          return;
        }
        item.episodios = episodios;
        abrirSerie(item);
      } catch (erro) {
        mostrarToast(erro.message || "Não foi possível carregar os episódios.");
      }
      return;
    }
    if (ehFilme(item) && !item.aoVivo) {
      abrirDetalhes(item);
      return;
    }
    iniciarReproducao(item);
  }

  async function iniciarReproducao(item) {
    const modoLocal = !!(catalog.local || catalog.fonte === "local" || item.local);
    if (!state.usuario && !modoLocal) {
      abrirAuth("login");
      mostrarToast("Entre para assistir");
      return;
    }

    state.playerItem = item;
    limparProximoEpisodio();
    // Item que não é episódio zera a fila: evita "próximo episódio" de outra
    // série quando o usuário abre um filme/canal ou um item de "Recentes".
    if (item.temporada == null || item.episodio == null) {
      state.filaEpisodios = [];
    }
    store.addRecent({ id: item.id, nome: item.nome, grupo: item.grupo, tipo: item.tipo, aoVivo: item.aoVivo });

    // UI do player
    pausarLogos(true);
    $("#player-wrap").classList.remove("hidden");
    $("#player-titulo").textContent = item.nome;
    const favorito = state.favoritos.has(String(item.id));
    $("#btn-favorito-player").classList.toggle("active", favorito);
    definirIcone($("#btn-favorito-player"), favorito ? "star" : "star-outline");
    $("#btn-favorito-player").setAttribute("aria-label", favorito ? "Remover dos favoritos" : "Adicionar aos favoritos");
    $("#player-error").classList.add("hidden");
    $("#stream-limit").classList.add("hidden");
    $("#player-controls").classList.remove("hidden");
    $("#player-status").textContent = "Carregando…";
    $("#btn-ao-vivo").classList.toggle("hidden", !item.aoVivo);
    $("#player-live-badge").classList.toggle("hidden", !item.aoVivo);
    const qualidade = qualidadeDoItem(item);
    const badgeQualidade = $("#player-quality-badge");
    if (badgeQualidade) {
      badgeQualidade.className = "badge badge-quality" + (qualidade ? " " + qualidade.classe : "");
      badgeQualidade.textContent = qualidade ? qualidade.label : "";
      badgeQualidade.classList.toggle("hidden", !qualidade);
    }
    definirIcone($("#btn-play-pause"), "play");
    definirIcone($("#btn-mudo"), "volume");
    $("#time-current").textContent = "0:00";
    $("#time-duration").textContent = "0:00";
    $("#progress-filled").style.width = "0%";
    $("#progress-handle").style.left = "0%";

    player.init($("#video"));
    player.stop();
    player.setOverscan(state.settings.overscan || 0);

    let streamUrl = item.url || "";
    let tipo = item.streamType || (streamUrl ? tipoStream(item) : "hls");
    let headers = item.headers || null;
    let fontes = null;
    let fallbackUrl = null;
    let fallbackTipo = null;
    let token = null;
    let sessionId = null;

    // Catálogo local (server.py): as URLs só são resolvidas agora, sob demanda.
    if (!streamUrl && (item.local || modoLocal)) {
      try {
        const fonte = await catalog.fonteItem(item);
        streamUrl = fonte.url;
        tipo = fonte.tipo || tipo;
        fallbackUrl = fonte.fallbackUrl || null;
        fallbackTipo = fonte.fallbackTipo || null;
      } catch (erro) {
        $("#player-error").classList.remove("hidden");
        $("#player-error-text").textContent =
          erro.message || "Transmissão indisponível no servidor local.";
        return;
      }
    }

    // Sessão no backend apenas para catálogo autenticado (não local).
    if (!modoLocal && store.getSession() && (item.url || item.ref)) {
      try {
        const dados = await api.iniciarPlayer(
          item.url || "catalog:" + item.ref,
          item.nome
        );
        sessionId = dados.session_id || dados.sessionId || null;
      } catch (erro) {
        if (erro.status === 403 || (erro.corpo && erro.corpo.detail === "stream_limit")) {
          $("#stream-limit").classList.remove("hidden");
          return;
        }
        // Não troca o catálogo inteiro para demo por causa de uma falha
        // isolada ao registrar a sessão do player.
        mostrarToast("Não foi possível registrar a sessão; tentando reproduzir direto.");
      }
    }

    // Sem URL no item (catálogo local ou Render): resolve pelo slug/ref.
    // A URL real do provedor nunca vai ao navegador.
    if (!streamUrl && (item.slug || item.ref)) {
      try {
        const fonte = await catalog.fonteItem(item);
        if (fonte && fonte.url) {
          streamUrl = fonte.url;
          tipo = fonte.tipo || tipo;
          fallbackUrl = fonte.fallbackUrl || null;
          fallbackTipo = fonte.fallbackTipo || null;
        }
      } catch (_) {}
    }

    // Sem URL real: o servidor local/prestador não entregou uma fonte.
    if (!streamUrl) {
      $("#player-error").classList.remove("hidden");
      $("#player-error-text").textContent =
        "Abra o app pelo servidor local para assistir sem expor a URL do provedor.";
      return;
    }

    // Garante que o proxy local foi detectado antes de montar as fontes.
    // Sem isso, um catálogo vindo do backend tocava direto no provedor.
    if (source) {
      try {
        await source.detectar();
      } catch (_) {}
    }

    fontes = montarFontesPlayer(streamUrl, tipo, headers, fallbackUrl, fallbackTipo);

    state.playerSessao = sessionId;
    if (sessionId) player.iniciarSessao(sessionId);

    try {
      if (fontes.length) {
        await player.carregar(item, { fontes, token });
      } else {
        await player.carregar(item, {
          url: streamUrl,
          tipo,
          token,
          headers,
          fallbackUrl,
          fallbackTipo,
        });
      }

      // Retoma progresso salvo (filmes/séries)
      if (item.tipo !== "canal" && !item.aoVivo) {
        const prog = store.getProgress()[String(item.id)];
        if (prog && prog.atual > 5) {
          const tentarRetomar = () => {
            try {
              if (player.getDuration() > prog.atual) player.seek(prog.atual);
            } catch (_) {}
          };
          if (player.video && player.video.readyState >= 1) tentarRetomar();
          else if (player.video) {
            player.video.addEventListener("loadedmetadata", tentarRetomar, { once: true });
          }
        }
      }

      if (state.settings.autoplay) {
        player.play().catch(() => {
          definirIcone($("#btn-play-pause"), "play");
        });
      }
    } catch (erro) {
      $("#player-error").classList.remove("hidden");
      $("#player-error-text").textContent = erro.message || "Não foi possível iniciar a transmissão.";
      enviarDiagnostico("abrir", erro);
    }

    atualizarBotoesPlayer();
  }

  function fecharPlayer() {
    limparProximoEpisodio();
    const id = state.playerItem ? state.playerItem.id : null;
    const atual = player.getCurrentTime();
    const dur = player.getDuration();
    if (id && dur > 0 && atual > 5) {
      const progresso = Math.min(100, (atual / dur) * 100);
      store.saveProgress(id, { atual, duracao: dur, progresso });
    }

    player.encerrarSessao();
    player.stop();
    state.playerSessao = null;
    state.playerItem = null;
    $("#player-wrap").classList.add("hidden");
    pausarLogos(false);
    $("#menu-qualidade").classList.add("hidden");
    $("#menu-audio").classList.add("hidden");
    $("#menu-legenda").classList.add("hidden");
    $("#player-error").classList.add("hidden");
    $("#stream-limit").classList.add("hidden");
  }

  function atualizarBotoesPlayer() {
    const v = player.video;
    if (!v) return;
    definirIcone($("#btn-play-pause"), v.paused ? "play" : "pause");
    definirIcone($("#btn-mudo"), v.muted ? "volume-off" : "volume");
  }

  /* ------------------------------------------------------------------
     Próximo episódio (autoplay estilo Netflix)
  ------------------------------------------------------------------ */
  function episodioNaFila(item) {
    const fila = state.filaEpisodios || [];
    if (!fila.length || !item) return -1;
    const id = String(item.id || "");
    let indice = fila.findIndex((ep) => String(ep.id) === id);
    if (indice >= 0) return indice;
    // Só usa temporada/episódio quando o item claramente é um episódio
    // (aberto pelo modal). Evita casar com a fila de outra série.
    if (item.temporada != null && item.episodio != null) {
      indice = fila.findIndex(
        (ep) =>
          Number(ep.temporada) === Number(item.temporada) &&
          Number(ep.episodio) === Number(item.episodio)
      );
    }
    return indice;
  }

  function proximoDaFila(item) {
    const indice = episodioNaFila(item);
    if (indice < 0) return null;
    return state.filaEpisodios[indice + 1] || null;
  }

  function rotuloEpisodio(ep) {
    if (!ep) return "Próximo episódio";
    const temporada = Number(ep.temporada);
    const episodio = Number(ep.episodio);
    if (Number.isFinite(temporada) && Number.isFinite(episodio) && episodio > 0) {
      return `T${temporada} E${episodio}`;
    }
    return ep.nome || "Próximo episódio";
  }

  function limparProximoEpisodio() {
    if (state.proximoTimer) {
      clearInterval(state.proximoTimer);
      state.proximoTimer = null;
    }
    state.proximoEpisodio = null;
    state.proximoSegundos = 0;
    const box = $("#player-next");
    if (box) box.classList.add("hidden");
  }

  function abrirProximoEpisodio() {
    const proximo = state.proximoEpisodio;
    limparProximoEpisodio();
    if (proximo) iniciarReproducao(proximo);
  }

  function mostrarProximoEpisodio(proximo) {
    const box = $("#player-next");
    if (!box) {
      iniciarReproducao(proximo);
      return;
    }
    state.proximoEpisodio = proximo;
    const titulo = $("#player-next-titulo");
    if (titulo) titulo.textContent = rotuloEpisodio(proximo);
    const timer = box.querySelector(".player-next-timer");

    // Autoplay desligado: mostra o convite, mas nunca troca sozinho.
    if (!state.settings.autoplay) {
      if (state.proximoTimer) clearInterval(state.proximoTimer);
      state.proximoTimer = null;
      if (timer) timer.textContent = "Reprodução automática desligada";
      box.classList.remove("hidden");
      return;
    }

    state.proximoSegundos = 8;
    if (timer) timer.innerHTML = 'Começa em <b id="player-next-segundos">8</b>s';
    box.classList.remove("hidden");
    // Controle remoto/teclado: já deixa o foco no botão principal.
    try { $("#btn-next-play")?.focus(); } catch (_) {}
    if (state.proximoTimer) clearInterval(state.proximoTimer);
    state.proximoTimer = setInterval(() => {
      state.proximoSegundos -= 1;
      const alvo = $("#player-next-segundos");
      if (alvo) alvo.textContent = String(Math.max(0, state.proximoSegundos));
      if (state.proximoSegundos <= 0) abrirProximoEpisodio();
    }, 1000);
  }

  function aoTerminarEpisodio() {
    const item = state.playerItem;
    if (!item || item.aoVivo) return;
    const video = player.video;
    const duracao = video && Number.isFinite(video.duration) ? video.duration : 0;
    // Concluído: some de "Continuar assistindo" e fica no histórico.
    if (item.tipo !== "canal" && duracao > 0) {
      store.saveProgress(item.id, { atual: duracao, duracao, progresso: 100 });
    }
    if (item.tipo !== "serie") return;

    const proximo = proximoDaFila(item);
    if (!proximo) {
      mostrarToast("Fim da série");
      return;
    }
    mostrarProximoEpisodio(proximo);
  }

  /* ------------------------------------------------------------------
     Diagnóstico remoto: grava no log do servidor local o que a TV viu
  ------------------------------------------------------------------ */
  const diag = { enviados: 0, ultimo: 0 };

  /** Cópia do estado do servidor local (source.status é função no módulo). */
  function estadoFonte() {
    try {
      if (!source || !source.status) return {};
      return typeof source.status === "function" ? source.status() : source.status;
    } catch (_) {
      return {};
    }
  }

  function coletarDiagnostico(motivo, detalhe) {
    const v = (player && player.video) || {};
    const estado = estadoFonte();
    const cplay = (valor) => {
      try {
        return v.canPlayType ? v.canPlayType(valor) : "";
      } catch (_) {
        return "";
      }
    };
    let media = "";
    try {
      if (v.currentSrc) {
        const u = new URL(v.currentSrc);
        media = u.origin + u.pathname;
      }
    } catch (_) {}
    return {
      motivo: String(motivo || "").slice(0, 80),
      versao: (cfg && cfg.APP_VERSION) || "",
      ua: navigator.userAgent,
      tela: `${screen.width}x${screen.height}`,
      origem: location.origin,
      modoTV: !!state.settings.modoTV,
      base: estado.base || "",
      servidor: estado.motivo || "",
      fonte: catalog && catalog.fonte,
      item: state.playerItem ? state.playerItem.nome : "",
      tipo: state.playerItem ? state.playerItem.tipo : "",
      media,
      erro: (detalhe && detalhe.message) || "",
      erroTipo: (detalhe && detalhe.tipo) || "",
      erroVideo: (v.error && v.error.code) || 0,
      pronto: v.readyState,
      rede: v.networkState,
      pausado: v.paused,
      mp4: cplay("video/mp4"),
      h264: cplay('video/mp4; codecs="avc1.42E01E"'),
      hls: cplay("application/vnd.apple.mpegurl"),
      mse: !!window.MediaSource,
      hlsjs: !!(window.Hls && window.Hls.isSupported && window.Hls.isSupported()),
      extra: (detalhe && detalhe.extra) || "",
    };
  }

  /** Confere, do próprio aparelho, o que o proxy devolve para o vídeo. */
  async function sondaMidia(url) {
    try {
      const r = await fetch(url, {
        cache: "no-store",
        headers: { Range: "bytes=0-0" },
      });
      return {
        status: r.status,
        tipo: r.headers.get("Content-Type") || "",
        faixa: r.headers.get("Content-Range") || "",
      };
    } catch (e) {
      return { erro: String((e && e.message) || e).slice(0, 120) };
    }
  }

  /**
   * Envia o diagnóstico para /api/diag do servidor local. Sem ele, um erro na
   * TV só aparece na tela do pai; com ele, entra no ~/eftv.log.
   */
  async function enviarDiagnostico(motivo, detalhe) {
    try {
      const estado = estadoFonte();
      if (!estado.disponivel) return;
      const agora = Date.now();
      if (diag.enviados >= 8 || agora - diag.ultimo < 5000) return;
      diag.enviados += 1;
      diag.ultimo = agora;
      const base = String(estado.base || "").replace(/\/+$/, "");
      const dados = coletarDiagnostico(motivo, detalhe);
      // O <video> pode falhar mesmo com o proxy certo (codec/player da TV).
      // A sonda diz qual dos dois lados está com problema.
      const alvo = (player && player.video && player.video.currentSrc) || "";
      if (alvo && /\/api\//.test(alvo)) {
        const sonda = await sondaMidia(alvo);
        dados.extra = (JSON.stringify(sonda) + " " + (dados.extra || "")).slice(0, 300);
      }
      fetch((base || "") + "/api/diag", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(dados),
        keepalive: true,
      }).catch(() => {});
    } catch (_) {}
  }

  function configurarPlayerUI() {
    const video = $("#video");

    player.subscribe((evento, dado) => {
      switch (evento) {
        case "ready":
        case "loadeddata":
          $("#player-status").textContent = "Pronto";
          break;
        case "playing":
          $("#player-status").textContent = state.playerItem?.aoVivo ? "Ao vivo" : "Reproduzindo";
          definirIcone($("#btn-play-pause"), "pause");
          $("#player-error").classList.add("hidden");
          break;
        case "pause":
          definirIcone($("#btn-play-pause"), "play");
          break;
        case "ended":
          definirIcone($("#btn-play-pause"), "play");
          aoTerminarEpisodio();
          break;
        case "waiting":
          $("#player-status").textContent = "Carregando…";
          break;
        case "reconectando":
          $("#player-status").textContent = `Reconectando… (${dado?.tentativa || 1})`;
          break;
        case "fonte":
          if (dado && dado.total > 1) {
            $("#player-status").textContent = `Fonte ${dado.indice + 1}/${dado.total}${dado.proxy ? " (proxy)" : ""}`;
          }
          break;
        case "progress":
          if (dado && dado.item && dado.item.tipo !== "canal") {
            store.saveProgress(dado.item.id, {
              atual: dado.atual,
              duracao: dado.duracao,
              progresso: dado.progresso,
            });
            const pct = dado.progresso;
            $("#progress-filled").style.width = pct + "%";
            $("#progress-handle").style.left = pct + "%";
            $("#time-current").textContent = fmtTempo(dado.atual);
            $("#time-duration").textContent = fmtTempo(dado.duracao);
          }
          break;
        case "error":
          $("#player-status").textContent = "Erro";
          $("#player-error").classList.remove("hidden");
          $("#player-error-text").textContent = (dado && dado.message) || "Não foi possível iniciar a transmissão.";
          enviarDiagnostico("player", dado);
          break;
        case "sessao-encerrada":
          $("#stream-limit").classList.remove("hidden");
          break;
      }
    });

    // Barra de progresso
    video.addEventListener("timeupdate", () => {
      const aoVivo = !!(state.playerItem && (state.playerItem.aoVivo || state.playerItem.tipo === "canal"));
      if (aoVivo) {
        $("#progress-filled").style.width = "100%";
        $("#progress-handle").style.left = "100%";
        $("#time-current").textContent = "AO VIVO";
        $("#time-duration").textContent = "";
        return;
      }
      if (!Number.isFinite(video.duration) || video.duration <= 0) return;
      const pct = (video.currentTime / video.duration) * 100;
      $("#progress-filled").style.width = pct + "%";
      $("#progress-handle").style.left = pct + "%";
      $("#time-current").textContent = fmtTempo(video.currentTime);
      $("#time-duration").textContent = fmtTempo(video.duration);
    });

    $("#progress-bar").addEventListener("click", (e) => {
      if (!Number.isFinite(video.duration) || video.duration <= 0) return;
      const rect = e.currentTarget.getBoundingClientRect();
      const pct = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
      player.seek(pct * video.duration);
    });

    $("#btn-play-pause").addEventListener("click", () => {
      player.toggle();
      setTimeout(atualizarBotoesPlayer, 50);
    });
    $("#btn-voltar-10").addEventListener("click", () => player.seekRelativo(-10));
    $("#btn-avancar-10").addEventListener("click", () => player.seekRelativo(10));
    $("#btn-mudo").addEventListener("click", () => {
      player.toggleMute();
      atualizarBotoesPlayer();
    });
    $("#btn-fullscreen").addEventListener("click", () => player.toggleFullscreen());
    $("#btn-pip").addEventListener("click", async () => {
      const ok = await player.togglePiP();
      if (!ok) mostrarToast("Picture-in-Picture não suportado neste navegador");
    });
    $("#btn-ao-vivo").addEventListener("click", () => player.irParaAoVivo());
    $("#btn-fechar-player").addEventListener("click", fecharPlayer);
    $("#btn-next-play")?.addEventListener("click", abrirProximoEpisodio);
    $("#btn-next-cancel")?.addEventListener("click", limparProximoEpisodio);
    $("#btn-retry-player").addEventListener("click", () => {
      if (state.playerItem) abrirPlayer(state.playerItem);
    });
    $("#btn-fechar-limite").addEventListener("click", () => {
      $("#stream-limit").classList.add("hidden");
      fecharPlayer();
    });
    $("#btn-favorito-player").addEventListener("click", () => {
      if (!state.playerItem) return;
      toggleFavorito(state.playerItem.id);
      const favorito = state.favoritos.has(String(state.playerItem.id));
      $("#btn-favorito-player").classList.toggle("active", favorito);
      definirIcone($("#btn-favorito-player"), favorito ? "star" : "star-outline");
      $("#btn-favorito-player").setAttribute("aria-label", favorito ? "Remover dos favoritos" : "Adicionar aos favoritos");
    });

    // Menus de faixas
    $("#btn-qualidade").addEventListener("click", (e) => {
      e.stopPropagation();
      abrirMenuFaixas("qualidade");
    });
    $("#btn-audio").addEventListener("click", (e) => {
      e.stopPropagation();
      abrirMenuFaixas("audio");
    });
    $("#btn-legenda").addEventListener("click", (e) => {
      e.stopPropagation();
      abrirMenuFaixas("legenda");
    });

    document.addEventListener("click", (e) => {
      if (!e.target.closest(".track-menu") && !e.target.closest(".ctrl-btn")) {
        ["qualidade", "audio", "legenda"].forEach((t) => $("#menu-" + t).classList.add("hidden"));
      }
    });

    // Mostrar/esconder controles
    const wrap = $("#player-wrap");
    wrap.addEventListener("mousemove", () => {
      $("#player-controls").classList.remove("hidden");
      clearTimeout(wrap._timer);
      wrap._timer = setTimeout(() => {
        if (player.isPlaying()) $("#player-controls").classList.add("hidden");
      }, 3200);
    });

    // Teclado (TV / desktop)
    document.addEventListener("keydown", (e) => {
      if ($("#player-wrap").classList.contains("hidden")) return;
      if (e.key === "Escape") fecharPlayer();
      if (e.key === " " || e.key === "k") { e.preventDefault(); player.toggle(); }
      if (e.key === "ArrowLeft") player.seekRelativo(-10);
      if (e.key === "ArrowRight") player.seekRelativo(10);
      if (e.key === "f") player.toggleFullscreen();
      if (e.key === "m") { player.toggleMute(); atualizarBotoesPlayer(); }
    });
  }

  function abrirMenuFaixas(tipo) {
    const menu = $("#menu-" + tipo);
    const faixas = player.faixas();
    const lista = faixas[tipo] || [];

    if (!lista.length && tipo !== "legenda") {
      mostrarToast("Nenhuma faixa disponível para este stream");
      return;
    }

    menu.innerHTML = "";

    // Legenda: opção explícita para desligar, além das faixas disponíveis.
    if (tipo === "legenda") {
      const desligada = document.createElement("button");
      desligada.className = "track-item" + (lista.some((f) => f.ativo) ? "" : " active");
      desligada.textContent = "Desligadas";
      desligada.addEventListener("click", () => {
        player.selecionarLegenda(-1);
        menu.classList.add("hidden");
      });
      menu.appendChild(desligada);
    }

    lista.forEach((f) => {
      const b = document.createElement("button");
      b.className = "track-item" + (f.ativo ? " active" : "");
      b.textContent = f.rotulo;
      b.addEventListener("click", () => {
        if (tipo === "qualidade") player.selecionarQualidade(f.id);
        if (tipo === "audio") player.selecionarAudio(f.id);
        if (tipo === "legenda") player.selecionarLegenda(f.id);
        menu.classList.add("hidden");
      });
      menu.appendChild(b);
    });

    if (tipo === "legenda") {
      if (!lista.length) {
        const vazio = document.createElement("div");
        vazio.className = "track-empty";
        vazio.textContent = "Nenhuma legenda neste stream";
        menu.appendChild(vazio);
      }
      const separador = document.createElement("div");
      separador.className = "track-separator";
      menu.appendChild(separador);

      const estilo = document.createElement("button");
      estilo.className = "track-item track-style";
      estilo.innerHTML = `${icone("settings")} Estilo da legenda`;
      estilo.addEventListener("click", () => {
        menu.classList.add("hidden");
        abrirEstiloLegenda();
      });
      menu.appendChild(estilo);
    }

    menu.classList.remove("hidden");
  }

  /* ------------------------------------------------------------------
     Conta / Assinatura
  ------------------------------------------------------------------ */
  function hojeISO() {
    return new Date().toISOString().slice(0, 10);
  }

  // Aviso de fim de teste: uma vez por dia nos últimos TRIAL_NUDGE_DAYS,
  // como o TRIAL_NUDGE_DAYS/eftv_nudge do Android.
  async function verificarAvisoTeste(assinatura) {
    if (!store.getSession()) return;
    let dados = assinatura;
    if (!dados) {
      try {
        dados = await api.assinatura();
      } catch (_) {
        return;
      }
    }
    if (!dados) return;
    const status = String(dados.status || "").toLowerCase();
    const dias = Number(
      dados.days_remaining ?? dados.dias_restantes ?? dados.days_left ?? dados.daysRemaining
    );
    if (!["trial", "trialing"].includes(status)) return;
    if (!Number.isFinite(dias) || dias > cfg.TRIAL_NUDGE_DAYS) return;

    const hoje = hojeISO();
    if (store.ler("trial_nudge", "") === hoje) return;
    store.gravar("trial_nudge", hoje);

    const banner = $("#trial-banner");
    const texto = $("#trial-text");
    if (!banner || !texto) return;
    texto.textContent = dias <= 0
      ? "Seu teste grátis terminou. Assine para continuar assistindo."
      : `Seu teste grátis termina em ${dias} ${dias === 1 ? "dia" : "dias"}.`;
    banner.classList.remove("hidden");
  }

  function configurarTrial() {
    const banner = $("#trial-banner");
    if (!banner) return;
    $("#btn-trial-close").addEventListener("click", () => banner.classList.add("hidden"));
    $("#btn-trial-assinar").addEventListener("click", () => {
      banner.classList.add("hidden");
      if (state.usuario) navegar("conta");
      else abrirAuth("login");
    });
  }

  async function carregarConta() {
    const card = $("#account-card");
    const acoes = $("#account-actions");
    card.innerHTML = '<div class="account-loading">Carregando assinatura…</div>';
    acoes.hidden = true;

    if (!state.usuario) {
      card.innerHTML = `
        <div class="account-empty">
          <div class="empty-icon">${icone("lock")}</div>
          <h3>Entre para ver sua assinatura</h3>
          <p>Acesse planos, pagamentos e aparelhos.</p>
          <button class="btn btn-primary btn-block" id="btn-login-conta">Entrar ou criar conta</button>
        </div>
      `;
      $("#btn-login-conta").addEventListener("click", () => abrirAuth("login"));
      return;
    }

    let assinatura = null;
    let planos = [];

    try {
      const [a, p] = await Promise.allSettled([api.assinatura(), api.planos()]);
      if (a.status === "fulfilled") assinatura = a.value;
      if (p.status === "fulfilled") {
        planos = Array.isArray(p.value) ? p.value : (p.value && (p.value.plans || p.value.planos)) || [];
      }
    } catch (_) {}

    state.planos = planos;
    state.planoPadrao =
      planos.find((p) => p.active !== false && (p.periodicidade === "mensal" || p.interval === "month" || !p.interval)) ||
      planos[0] ||
      null;

    if (!assinatura) {
      card.innerHTML = `
        <div class="account-empty">
          <div class="empty-icon">${icone("warning")}</div>
          <h3>Não foi possível carregar sua assinatura</h3>
          <p>Verifique sua conexão e tente novamente. Seus canais continuam disponíveis no catálogo salvo.</p>
          <button class="btn btn-outline btn-block" id="btn-recarregar-conta">Tentar novamente</button>
        </div>
      `;
      const tentar = $("#btn-recarregar-conta");
      if (tentar) tentar.addEventListener("click", carregarConta);
      return;
    }

    // Normaliza nomes de campos do backend (snake_case / camelCase / aninhados).
    assinatura = {
      ...assinatura,
      status: String(assinatura.status || "unknown").toLowerCase(),
      plano:
        assinatura.plano ||
        assinatura.plan_name ||
        (assinatura.plan && (assinatura.plan.name || assinatura.plan.nome)) ||
        "—",
      plano_id:
        assinatura.plano_id ||
        assinatura.plan_id ||
        (assinatura.plan && assinatura.plan.id) ||
        (state.planoPadrao && state.planoPadrao.id) ||
        null,
      valido_ate:
        assinatura.valido_ate ||
        assinatura.current_period_end ||
        assinatura.expires_at ||
        "—",
      dias_restantes:
        assinatura.dias_restantes != null ? assinatura.dias_restantes : assinatura.days_left,
      pagamento:
        assinatura.pagamento ||
        (assinatura.payment_method
          ? (String(assinatura.payment_method).toLowerCase() === "pix"
              ? "Pix"
              : assinatura.payment_method) +
            (assinatura.payment_last_four ? " •••• " + assinatura.payment_last_four : "")
          : assinatura.provider) ||
        "—",
      subscription_id: assinatura.subscription_id || assinatura.id || null,
      auto_renew: assinatura.auto_renew !== false,
      cancel_at_period_end: assinatura.cancel_at_period_end === true,
      max_dispositivos: assinatura.max_devices,
      max_telas: assinatura.max_streams,
    };
    if (typeof assinatura.valido_ate === "string" && /^\d{4}-\d{2}-\d{2}/.test(assinatura.valido_ate)) {
      try {
        assinatura.valido_ate = new Date(assinatura.valido_ate).toLocaleDateString("pt-BR");
      } catch (_) {}
    }
    state.assinatura = assinatura;
    verificarAvisoTeste(assinatura);

    const status = assinatura.status;
    const dias = assinatura.dias_restantes;
    let statusTitulo = "Assinatura ativa";
    let statusDetalhe = `Plano ${assinatura.plano || "Mensal"} · renova em ${assinatura.valido_ate || "—"}`;

    if (["trial", "trialing"].includes(status)) {
      statusTitulo = "Período de teste";
      statusDetalhe = dias != null && Number(dias) > 0
        ? `${dias} ${Number(dias) === 1 ? "dia grátis restante" : "dias grátis restantes"} · termina em ${assinatura.valido_ate || "—"}`
        : `Teste encerrado · assine para continuar assistindo`;
    } else if (["pending", "past_due"].includes(status)) {
      statusTitulo = "Pagamento em análise";
      statusDetalhe = "Estamos aguardando a confirmação do Mercado Pago. Toque em Atualizar status.";
    } else if (["cancelled", "canceled"].includes(status)) {
      statusTitulo = "Assinatura cancelada";
      statusDetalhe = `Seu acesso continua até ${assinatura.valido_ate || "—"}.`;
    } else if (["expired", "none", "unknown"].includes(status)) {
      statusTitulo = "Assinatura inativa";
      statusDetalhe = "Assine o plano mensal para liberar o catálogo completo.";
    }

    // Pix e pagamento unico: nao prometer renovacao automatica. Um cartao
    // cancelado tambem tem auto_renew=false, mas continua valendo ate o fim.
    const pixAvulso = status === "active" && assinatura.auto_renew === false &&
      !assinatura.cancel_at_period_end;
    if (status === "active" && assinatura.cancel_at_period_end) {
      statusDetalhe = `Cancelada · acesso até ${assinatura.valido_ate || "—"}`;
    }
    if (pixAvulso) {
      statusDetalhe = `Plano ${assinatura.plano || "Mensal"} · acesso até ${assinatura.valido_ate || "—"} · sem renovação automática`;
    }

    const precoCompleto = state.planoPadrao ? formatarPreco(state.planoPadrao) : "R$ 19,90/mês";
    const partesPreco = String(precoCompleto).split("/");
    const precoValor = partesPreco[0] || "R$ 19,90";
    const precoPeriodo = partesPreco[1] || "mês";
    const precoCaption = pixAvulso
      ? "por 30 dias · pagamento único"
      : `por ${precoPeriodo} · cobrança recorrente`;
    const maxAparelhos = assinatura.max_dispositivos ?? 2;
    const maxTelas = assinatura.max_telas ?? 1;
    const beneficios = [
      `${maxAparelhos} ${Number(maxAparelhos) === 1 ? "aparelho" : "aparelhos"} por conta`,
      `${maxTelas} ${Number(maxTelas) === 1 ? "tela" : "telas"} por vez`,
      "HD e Full HD incluídos",
    ];
    const pagamento = assinatura.pagamento && assinatura.pagamento !== "—"
      ? `<span>Pagamento: ${escapeHtml(assinatura.pagamento)}</span>`
      : "";

    card.innerHTML = `
      <div class="account-status">${escapeHtml(statusTitulo)}</div>
      <div class="account-detail">${escapeHtml(statusDetalhe)}</div>
      <div class="account-price">${escapeHtml(precoValor)}</div>
      <div class="account-price-caption">${escapeHtml(precoCaption)}</div>
      <div class="account-divider"></div>
      <div class="account-benefits">
        ${beneficios.map((b) => `<span>${icone("check-circle")} ${escapeHtml(b)}</span>`).join("")}
      </div>
      <div class="account-payment">
        ${pagamento}
        <span>Conta: ${escapeHtml(state.usuario.email)}</span>
      </div>
    `;

    acoes.hidden = false;
    const podeCancelar = ["active", "trial", "trialing"].includes(assinatura.status) &&
      !assinatura.cancel_at_period_end &&
      !(assinatura.status === "active" && assinatura.auto_renew === false);
    $("#btn-cancelar").hidden = !podeCancelar;
  }

  function configurarConta() {
    async function iniciarCheckout(paymentMethod, botao) {
      if (!state.usuario) { abrirAuth("login"); return; }
      if (paymentMethod === "pix") {
        const continuar = confirm(
          "Pix é pagamento único de 30 dias, sem renovação automática. Deseja continuar?"
        );
        if (!continuar) return;
      }
      const restaurar = marcarOcupado(
        botao,
        paymentMethod === "pix" ? "Gerando Pix…" : "Abrindo checkout…"
      );
      try {
        const planoId = state.assinatura?.plano_id || (state.planoPadrao && state.planoPadrao.id) || 1;
        const dados = await api.checkout(planoId, paymentMethod);
        const destino = dados.init_point || dados.checkout_url || dados.url || dados.sandbox_init_point;
        if (destino) {
          window.location.href = destino;
        } else {
          mostrarToast("Checkout indisponível no momento");
        }
      } catch (erro) {
        mostrarToast("Não foi possível abrir o checkout: " + erro.message);
      } finally {
        restaurar();
      }
    }

    $("#btn-assinar").addEventListener("click", (e) => iniciarCheckout("credit_card", e.currentTarget));
    $("#btn-assinar-pix").addEventListener("click", (e) => iniciarCheckout("pix", e.currentTarget));

    $("#btn-cancelar").addEventListener("click", async (e) => {
      if (!confirm("Cancelar a assinatura? O acesso continua até o fim do período pago.")) return;
      const restaurar = marcarOcupado(e.currentTarget, "Cancelando…");
      try {
        if (!state.assinatura || !state.assinatura.subscription_id) {
          mostrarToast("Assinatura não encontrada");
          return;
        }
        await api.cancelar(state.assinatura.subscription_id);
        mostrarToast("Assinatura cancelada");
        carregarConta();
      } catch (erro) {
        mostrarToast("Erro ao cancelar: " + erro.message);
      } finally {
        restaurar();
      }
    });

    $("#btn-restaurar").addEventListener("click", async (e) => {
      const restaurar = marcarOcupado(e.currentTarget, "Verificando…");
      mostrarToast("Verificando assinatura…");
      try {
        try { await api.sincronizarAssinatura(); } catch (_) {}
        carregarConta();
      } finally {
        restaurar();
      }
    });

    $("#btn-dispositivos").addEventListener("click", async () => {
      const card = $("#devices-card");
      card.classList.toggle("hidden");
      if (card.classList.contains("hidden")) return;
      const lista = $("#lista-dispositivos");
      lista.innerHTML = '<p class="muted">Carregando dispositivos…</p>';
      try {
        const dados = await api.dispositivo();
        const itens = dados.devices || dados.aparelhos || [];
        lista.innerHTML = itens.length
          ? itens.map((d) => {
              const nome = d.device_name || d.name || d.nome || "Aparelho";
              const atual = d.current ? " (este aparelho)" : "";
              const visto = d.last_seen_at ? " — visto " + new Date(d.last_seen_at).toLocaleDateString("pt-BR") : "";
              return `<p>${escapeHtml(nome)}${atual}${visto}</p>`;
            }).join("")
          : "<p>Nenhum dispositivo vinculado.</p>";
      } catch (erro) {
        lista.innerHTML = `<p class="muted">Não foi possível carregar: ${escapeHtml(erro.message)}</p>`;
      }
    });

    $("#btn-revogar-dispositivos").addEventListener("click", async (e) => {
      if (!confirm("Desvincular todos os aparelhos? Você precisará entrar de novo em cada um.")) return;
      const restaurar = marcarOcupado(e.currentTarget, "Desvinculando…");
      try {
        await api.revogarDispositivos();
        mostrarToast("Dispositivos desvinculados");
        $("#lista-dispositivos").innerHTML = "<p>Nenhum dispositivo vinculado.</p>";
      } catch (erro) {
        mostrarToast("Erro: " + erro.message);
      } finally {
        restaurar();
      }
    });
  }

  /* ------------------------------------------------------------------
     Auth
  ------------------------------------------------------------------ */
  function abrirAuth(aba = "login") {
    const modal = $("#auth-modal");
    trocarAbaAuth(aba);
    if (aba === "login") definirErroLogin("");
    const campo = $("#login-email");
    if (aba === "login" && campo) setTimeout(() => campo.focus(), 220);
    if (typeof modal.showModal === "function") modal.showModal();
    else modal.hidden = false;
  }

  function fecharAuth() {
    const modal = $("#auth-modal");
    if (typeof modal.close === "function") modal.close();
    else modal.hidden = true;
  }

  function trocarAbaAuth(aba) {
    $$(".auth-tab").forEach((t) => t.classList.toggle("active", t.dataset.authTab === aba));
    $("#form-login").classList.toggle("hidden", aba !== "login");
    $("#form-register").classList.toggle("hidden", aba !== "register");
    $("#form-forgot").classList.toggle("hidden", aba !== "forgot");
  }

  function configurarAuth() {
    $("#auth-close").addEventListener("click", fecharAuth);
    $$(".auth-tab").forEach((t) => {
      t.addEventListener("click", () => trocarAbaAuth(t.dataset.authTab));
    });

    $("#form-login").addEventListener("submit", async (e) => {
      e.preventDefault();
      const fd = new FormData(e.currentTarget);
      const email = String(fd.get("email") || "").trim();
      const senha = String(fd.get("senha") || "");
      if (!email || !senha) return;
      if (!emailValido(email)) {
        mostrarToast("Informe um e-mail válido");
        $("#login-email")?.focus();
        return;
      }

      const botao = e.submitter || e.currentTarget.querySelector('button[type="submit"]');
      const restaurar = marcarOcupado(botao, "Entrando…");
      definirErroLogin("");
      try {
        const dados = await api.login(email, senha);
        state.usuario = { email, ...dados };
        // api.login já salvou a sessão real (access + refresh).
        await iniciarPosLogin();
        fecharAuth();
        mostrarToast("Bem-vindo de volta!");
      } catch (erro) {
        const texto =
          erro.status === 401
            ? "E-mail ou senha inválidos"
            : erro.message || "Falha no login";
        definirErroLogin(texto);
        mostrarToast(texto);
      } finally {
        restaurar();
      }
    });

    $("#form-register").addEventListener("submit", async (e) => {
      e.preventDefault();
      const fd = new FormData(e.currentTarget);
      const nome = String(fd.get("nome") || "").trim();
      const email = String(fd.get("email") || "").trim();
      const senha = String(fd.get("senha") || "");
      if (!nome) {
        mostrarToast("Informe seu nome");
        return;
      }
      if (!emailValido(email)) {
        mostrarToast("Informe um e-mail válido");
        return;
      }
      if (senha.length < 8) {
        mostrarToast("A senha precisa ter pelo menos 8 caracteres");
        return;
      }
      const botao = e.submitter || e.currentTarget.querySelector('button[type="submit"]');
      const restaurar = marcarOcupado(botao, "Criando conta…");
      try {
        await api.registrar(nome, email, senha);
        mostrarToast("Conta criada! Confirme o e-mail para ativar o teste.");
        trocarAbaAuth("login");
      } catch (erro) {
        mostrarToast(erro.message || "Falha no cadastro");
      } finally {
        restaurar();
      }
    });

    // Esqueci a senha
    $("#link-esqueci").addEventListener("click", (e) => {
      e.preventDefault();
      trocarAbaAuth("forgot");
    });
    $("#link-voltar-login").addEventListener("click", (e) => {
      e.preventDefault();
      trocarAbaAuth("login");
    });

    let codigoEnviado = false;
    $("#form-forgot").addEventListener("submit", async (e) => {
      e.preventDefault();
      const fd = new FormData(e.currentTarget);
      const email = String(fd.get("email") || "").trim();
      if (!emailValido(email)) {
        mostrarToast("Informe um e-mail válido");
        return;
      }
      const botao = e.submitter || e.currentTarget.querySelector('button[type="submit"]');
      if (!codigoEnviado) {
        const restaurar = marcarOcupado(botao, "Enviando…");
        try {
          await api.esqueciSenha(email);
          codigoEnviado = true;
          $("#campo-codigo").classList.remove("hidden");
          $("#campo-nova-senha").classList.remove("hidden");
          $("#btn-redefinir").classList.remove("hidden");
          mostrarToast("Código enviado para o e-mail");
        } catch (erro) {
          mostrarToast("Erro: " + erro.message);
        } finally {
          restaurar();
        }
        return;
      }
      const codigo = String(fd.get("codigo") || "");
      const novaSenha = String(fd.get("novaSenha") || "");
      if (codigo.trim().length < 4) {
        mostrarToast("Informe o código recebido por e-mail");
        return;
      }
      if (novaSenha.length < 8) {
        mostrarToast("A nova senha precisa ter pelo menos 8 caracteres");
        return;
      }
      const restaurar = marcarOcupado(botao, "Redefinindo…");
      try {
        await api.redefinirSenha(email, codigo, novaSenha);
        mostrarToast("Senha redefinida! Faça login.");
        codigoEnviado = false;
        trocarAbaAuth("login");
      } catch (erro) {
        mostrarToast("Erro: " + erro.message);
      } finally {
        restaurar();
      }
    });
  }

  async function iniciarPosLogin() {
    atualizarUsuarioUI();
    sincronizarUsuario();
    // Conta nova/outro login: não herda o perfil selecionado da sessão
    // anterior neste aparelho (mesma regra do app Android).
    store.clearProfiles();
    state.perfis = [];
    state.perfilSelecionado = null;
    state.perfisAberturaMostrada = false;
    state.favoritos = store.getFavorites();
    // Recarrega o catálogo real (playlist autenticada).
    await carregarCatalogo(true);
    renderViewAtual();
    if (state.view === "conta") carregarConta();
    // A lista de perfis vem do backend; o primeiro perfil é criado lá.
    carregarPerfisRemoto({ mostrarSeletor: true });
  }

  async function sair(botao) {
    const restaurar = marcarOcupado(botao, "Saindo…");
    mostrarToast("Saindo da conta…");
    try {
      fecharMenu();
      await api.logout();
      store.clearSession();
      store.clearProfiles();
      await store.clearCatalogCacheAsync();
      state.usuario = null;
      state.assinatura = null;
      state.catalogError = null;
      state.perfis = [];
      state.perfilSelecionado = null;
      state.perfisAberturaMostrada = false;
      state.favoritos = store.getFavorites();
      atualizarUsuarioUI();
      mostrarToast("Você saiu da conta");
      await carregarCatalogo(true);
      navegar("ao-vivo");
    } finally {
      restaurar();
    }
  }

  /* ------------------------------------------------------------------
     TV / tela grande: detecta sozinho e liga o modo TV
  ------------------------------------------------------------------ */
  const UA_TV =
    /smart-?tv|smarttv|googletv|android ?tv|appletv|hbbtv|netcast|viera|bravia|tizen|web0s|webos|firetv|aft[amb]|crkey|roku|playstation|xbox|opera ?tv/i;

  function temPonteiroFino() {
    try {
      return window.matchMedia("(any-pointer: fine)").matches;
    } catch (_) {
      // Navegador antigo sem a media query: assume mouse (não é TV).
      return true;
    }
  }

  function ehDispositivoTv() {
    try {
      if (UA_TV.test(navigator.userAgent || "")) return true;
      // TVs e boxes têm tela grande, não têm toque e não têm mouse. Um
      // desktop comum também é grande, mas tem ponteiro fino: não entra.
      const maior = Math.max(window.screen.width || 0, window.screen.height || 0);
      const menor = Math.min(window.screen.width || 0, window.screen.height || 0);
      if (maior < 1600 || menor < 720) return false;
      const semToque = !("ontouchstart" in window) && (navigator.maxTouchPoints || 0) === 0;
      return semToque && !temPonteiroFino();
    } catch (_) {}
    return false;
  }

  /**
   * Liga o modo TV sozinho quando o aparelho parece uma TV ou uma tela
   * grande sem toque. Se o usuário já mexeu no switch, a escolha dele manda.
   */
  function aplicarModoTvAutomatico() {
    const tv = ehDispositivoTv();
    if (state.settings.modoTVManual) return;
    if (!!state.settings.modoTV === tv) return;
    state.settings.modoTV = tv;
    document.body.classList.toggle("modo-tv", tv);
    store.saveSettings({ modoTV: tv });
  }

  function configurarDeteccaoTv() {
    aplicarModoTvAutomatico();
    let espera = null;
    const reagir = () => {
      clearTimeout(espera);
      espera = setTimeout(aplicarModoTvAutomatico, 250);
    };
    window.addEventListener("resize", reagir);
    window.addEventListener("orientationchange", reagir);
    if (window.matchMedia) {
      try {
        window.matchMedia("(min-width: 1600px)").addEventListener("change", reagir);
      } catch (_) {}
    }
  }

  /* ------------------------------------------------------------------
     Ajustes
  ------------------------------------------------------------------ */
  function renderAjustes() {
    const grupoPrivacidade = $("#settings-privacidade");
    if (grupoPrivacidade) {
      grupoPrivacidade.classList.toggle("hidden", !state.opcoesAvancadasLiberadas);
    }
    $("#set-adulto").checked = !!state.settings.adulto;
    $("#set-tv").checked = !!state.settings.modoTV;
    $("#set-economia").checked = !!state.settings.economizarDados;
    $("#set-autoplay").checked = !!state.settings.autoplay;
    document.body.classList.toggle("modo-tv", !!state.settings.modoTV);

    const proxyInput = $("#set-proxy");
    if (proxyInput) proxyInput.value = source ? source.baseConfigurada() : "";
    const proxyStreams = $("#set-proxy-streams");
    if (proxyStreams) proxyStreams.checked = state.settings.proxyStreams !== false;

    const overscan = Math.max(0, Math.min(10, Number(state.settings.overscan) || 0));
    const range = $("#set-overscan");
    if (range) range.value = String(overscan);
    const overscanValor = $("#overscan-valor");
    if (overscanValor) overscanValor.textContent = overscan + "%";
    if (player.setOverscan) player.setOverscan(overscan);

    const fonte = catalog.fonte || "—";
    const erro = state.catalogError ? ` · Erro: ${state.catalogError}` : "";
    const statusProxy = source ? source.statusTexto() : "Servidor local indisponível.";
    const proxyStatus = $("#proxy-status");
    if (proxyStatus) proxyStatus.textContent = statusProxy;
    $("#settings-api").textContent =
      `API: ${cfg.API_URL} · Versão: ${cfg.APP_VERSION} · Catálogo: ${fonte} (${catalog.canais.length} itens)${erro} · ${statusProxy}`;
  }

  function revelarOpcoesAvancadas() {
    const grupo = $("#settings-privacidade");
    if (!grupo) return;
    // Mesma regra do Android: não adianta liberar se a playlist não tem
    // conteúdo adulto e a opção nunca foi ligada.
    if (!state.settings.adulto && !catalog.temAdulto()) {
      mostrarToast("Sua playlist não tem canais adultos no momento.");
      return;
    }
    state.opcoesAvancadasLiberadas = true;
    grupo.classList.remove("hidden");
    mostrarToast("Opções avançadas liberadas");
    grupo.scrollIntoView({ behavior: "smooth", block: "center" });
  }

  /** Gesto secreto: 7 toques rápidos em "Versão do app". */
  function configurarVersaoAvancada() {
    const botao = $("#btn-version");
    if (!botao) return;
    botao.addEventListener("click", () => {
      const agora = Date.now();
      if (agora - state.ultimaVersaoTap > 1500) state.versaoTaps = 0;
      state.ultimaVersaoTap = agora;
      state.versaoTaps += 1;
      if (state.versaoTaps >= 7) {
        state.versaoTaps = 0;
        revelarOpcoesAvancadas();
      }
    });
  }

  function configurarAjustes() {
    configurarVersaoAvancada();
    $("#set-adulto").addEventListener("change", (e) => {
      state.settings.adulto = e.target.checked;
      store.saveSettings({ adulto: e.target.checked });
      mostrarToast(e.target.checked ? "Conteúdo adulto liberado" : "Conteúdo adulto oculto");
      if (state.view === "ao-vivo") renderAoVivo();
      if (state.view === "favoritos") renderFavoritos();
      if (state.view === "continuar") renderContinuar();
      if (state.view === "recentes") renderRecentes();
    });
    $("#set-tv").addEventListener("change", (e) => {
      state.settings.modoTV = e.target.checked;
      state.settings.modoTVManual = true;
      store.saveSettings({ modoTV: e.target.checked, modoTVManual: true });
      document.body.classList.toggle("modo-tv", e.target.checked);
    });
    $("#set-economia").addEventListener("change", (e) => {
      state.settings.economizarDados = e.target.checked;
      store.saveSettings({ economizarDados: e.target.checked });
    });
    $("#set-autoplay").addEventListener("change", (e) => {
      state.settings.autoplay = e.target.checked;
      store.saveSettings({ autoplay: e.target.checked });
    });

    const proxyStreams = $("#set-proxy-streams");
    if (proxyStreams) {
      proxyStreams.addEventListener("change", (e) => {
        state.settings.proxyStreams = e.target.checked;
        store.saveSettings({ proxyStreams: e.target.checked });
        mostrarToast(e.target.checked ? "Streams passarão pelo proxy local" : "Streams tentarão a URL direta");
      });
    }

    const btnProxy = $("#btn-testar-proxy");
    if (btnProxy) {
      btnProxy.addEventListener("click", async () => {
        if (!source) return;
        const valor = ($("#set-proxy")?.value || "").trim();
        const status = $("#proxy-status");
        if (status) status.textContent = "Testando servidor local…";
        const restaurar = marcarOcupado(btnProxy, "Testando…");
        try {
          const estado = await source.definirProxy(valor);
          if (status) status.textContent = source.statusTexto();
          if (estado.disponivel) {
            mostrarToast("Servidor local conectado");
            const local = await catalog.carregarLocal();
            if (local) {
              state.catalogError = null;
              atualizarImportacaoMenu();
              renderAoVivo();
              renderAjustes();
            }
          } else {
            mostrarToast("Servidor local não respondeu");
          }
        } finally {
          restaurar();
        }
      });
    }

    const overscan = $("#set-overscan");
    if (overscan) {
      overscan.addEventListener("input", (e) => {
        const valor = Math.max(0, Math.min(10, Number(e.target.value) || 0));
        state.settings.overscan = valor;
        store.saveSettings({ overscan: valor });
        if (player.setOverscan) player.setOverscan(valor);
        const label = $("#overscan-valor");
        if (label) label.textContent = valor + "%";
      });
    }

    $("#btn-limpar-cache").addEventListener("click", async (e) => {
      const restaurar = marcarOcupado(e.currentTarget, "Limpando…");
      try {
        await store.clearCatalogCacheAsync();
        mostrarToast("Cache limpo. Recarregando catálogo…");
        await carregarCatalogo(true);
        renderAoVivo();
        mostrarToast("Catálogo recarregado");
      } finally {
        restaurar();
      }
    });

    $("#btn-instalar-ajustes").addEventListener("click", () => {
      const dialog = $("#install-dialog");
      if (typeof dialog.showModal === "function") dialog.showModal();
      else dialog.hidden = false;
    });

    const btnAtualizarApp = $("#btn-verificar-atualizacao");
    if (btnAtualizarApp) {
      btnAtualizarApp.addEventListener("click", async () => {
        const pwa = window.EFTV_PWA;
        if (!pwa || typeof pwa.verificarAtualizacao !== "function") {
          mostrarToast("Atualização disponível ao reabrir o app.");
          return;
        }
        const restaurar = marcarOcupado(btnAtualizarApp, "Verificando…");
        mostrarToast("Verificando atualização…");
        try {
          const resultado = await pwa.verificarAtualizacao();
          if (resultado && resultado.atualizacao) {
            // Aplica na hora: "Atualizar app" ativa o novo service worker e
            // recarrega. O aviso no topo continua valendo como alternativa.
            if (typeof pwa.aplicarAtualizacao === "function" && pwa.aplicarAtualizacao()) {
              mostrarToast("Aplicando atualização…");
            } else {
              mostrarToast("Nova versão encontrada. Use o aviso no topo para atualizar.");
            }
          } else if (resultado && resultado.suportado === false) {
            mostrarToast("Reabra o app para carregar a versão mais recente.");
          } else {
            mostrarToast("Você já está na última versão do EFTV.");
          }
        } catch (_) {
          mostrarToast("Não foi possível verificar agora. Confira sua conexão.");
        } finally {
          restaurar();
        }
      });
    }

    $("#btn-tv-code").addEventListener("click", abrirCodigoTV);
  }

  function renderAjuda() {
    const local = $("#ajuda-importar");
    if (local) local.classList.toggle("hidden", !state.importar);
  }

  /* ------------------------------------------------------------------
     Importação de playlist (somente no server.py local gravável)
  ------------------------------------------------------------------ */
  function importacaoDisponivel() {
    if (!source) return false;
    const status = source.status();
    // O PWA do GitHub Pages também pode gravar: o servidor aceita POST da
    // origem oficial (ORIGEM_PUBLICA) e responde o preflight de CORS. Antes
    // a tela só funcionava em 127.0.0.1 e o formulário sumia no PWA.
    return !!(status.disponivel && !status.readonly);
  }

  function atualizarImportacaoMenu() {
    state.importar = importacaoDisponivel();
    $("#btn-menu-importar")?.classList.toggle("hidden", !state.importar);
  }

  function definirStatusImportacao(mensagem = "", tipo = "") {
    const el = $("#importar-status");
    if (!el) return;
    el.textContent = mensagem;
    el.classList.remove("is-error", "is-ok");
    if (tipo) el.classList.add("is-" + tipo);
    el.classList.toggle("hidden", !mensagem);
  }

  function renderImportacao() {
    const status = source ? source.status() : null;
    const disponivel = importacaoDisponivel();
    const form = $("#form-importar-url");
    const arquivo = $("#btn-importar-arquivo");
    const resumo = $("#importar-resumo");
    const resumoTexto = $("#importar-resumo-texto");
    const backend = $("#btn-importar-backend");
    const backendDica = $("#importar-backend-dica");
    const loginCard = $("#importar-login-card");
    const sessao = store.getSession();

    form?.classList.toggle("hidden", !disponivel);
    arquivo?.classList.toggle("hidden", !disponivel);
    // Convidado: o caminho é entrar na conta, senão ele fica sem catálogo.
    loginCard?.classList.toggle("hidden", !disponivel || !!sessao);
    // Com sessão ativa, a lista do backend é o caminho curto: um toque, sem link.
    const podeBackend = !!(disponivel && sessao && sessao.access);
    backend?.classList.toggle("hidden", !podeBackend);
    backendDica?.classList.toggle("hidden", !podeBackend);

    if (!disponivel) {
      resumo?.classList.add("hidden");
      definirStatusImportacao(
        status && status.readonly
          ? "Este aplicativo usa uma playlist fixa e não permite importar outra."
          : "Abra esta página pelo server.py local para importar uma playlist.",
        "error"
      );
      return;
    }

    const el = $("#importar-status");
    if (el && el.classList.contains("is-error")) definirStatusImportacao("");
    const total = Number(status && status.canais) || 0;
    const playlists = Number(status && status.playlists) || 0;
    if (playlists > 0) {
      if (resumoTexto) {
        resumoTexto.textContent =
          `${playlists} ${playlists === 1 ? "playlist" : "playlists"} · ` +
          `${total.toLocaleString("pt-BR")} ${total === 1 ? "canal" : "canais"}`;
      }
      resumo?.classList.remove("hidden");
    } else {
      resumo?.classList.add("hidden");
    }
  }

  async function aposImportarPlaylist(dados) {
    const mensagem = (dados && dados.message) || "Playlist importada.";
    try {
      await source.detectar(true);
    } catch (_) {}
    atualizarImportacaoMenu();
    await store.clearCatalogCacheAsync();
    const local = await catalog.carregarLocal(true);
    state.catalogError = local
      ? null
      : "A playlist foi importada, mas o catálogo não pôde ser lido.";
    renderAoVivo();
    definirStatusImportacao(
      local ? `${mensagem} Toque em Voltar para assistir.` : state.catalogError,
      local ? "ok" : "error"
    );
    renderImportacao();
    mostrarToast(mensagem);
  }

  function configurarImportacao() {
    $("#btn-importar-login")?.addEventListener("click", () => abrirAuth("login"));

    $("#btn-importar-backend")?.addEventListener("click", async () => {
      if (!source) return;
      const sessao = store.getSession();
      if (!sessao || !sessao.access) {
        definirStatusImportacao("Entre na conta para importar a lista do backend.", "error");
        return;
      }
      const botao = $("#btn-importar-backend");
      const restaurar = marcarOcupado(botao, "Importando…");
      definirStatusImportacao("Buscando a playlist da sua conta no backend…");
      try {
        const dados = await source.importarBackend();
        if (!dados) throw new Error("O servidor local não está disponível.");
        await aposImportarPlaylist(dados);
      } catch (erro) {
        definirStatusImportacao(
          erro.message || "Não foi possível importar a playlist do backend.",
          "error"
        );
      } finally {
        restaurar();
      }
    });

    $("#form-importar-url")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const input = $("#importar-url");
      const url = (input && input.value ? input.value : "").trim();
      if (!source) return;
      if (!url) {
        definirStatusImportacao("Cole o link da playlist .m3u ou .m3u8.", "error");
        input?.focus();
        return;
      }
      const botao = $("#btn-importar-url");
      const restaurar = marcarOcupado(botao, "Importando…");
      definirStatusImportacao("Baixando e processando a playlist…");
      try {
        const dados = await source.adicionarPlaylist(url);
        if (input) input.value = "";
        await aposImportarPlaylist(dados);
      } catch (erro) {
        definirStatusImportacao(
          erro.message || "Não foi possível importar a playlist.",
          "error"
        );
      } finally {
        restaurar();
      }
    });

    $("#btn-importar-arquivo")?.addEventListener("click", () => {
      $("#importar-arquivo")?.click();
    });

    $("#btn-empty-importar")?.addEventListener("click", () => navegar("importar"));

    $("#importar-arquivo")?.addEventListener("change", async (e) => {
      const input = e.currentTarget;
      const file = input.files && input.files[0];
      input.value = "";
      if (!file || !source) return;
      const botao = $("#btn-importar-arquivo");
      const restaurar = marcarOcupado(botao, "Enviando…");
      definirStatusImportacao("Enviando o arquivo…");
      try {
        const dados = await source.enviarPlaylistArquivo(file);
        await aposImportarPlaylist(dados);
      } catch (erro) {
        definirStatusImportacao(
          erro.message || "Não foi possível enviar o arquivo.",
          "error"
        );
      } finally {
        restaurar();
      }
    });

    $("#btn-importar-limpar")?.addEventListener("click", async (e) => {
      if (!source) return;
      if (!confirm("Remover todas as playlists importadas? O catálogo será apagado.")) {
        return;
      }
      const restaurar = marcarOcupado(e.currentTarget, "Removendo…");
      try {
        await source.limparPlaylists();
        await store.clearCatalogCacheAsync();
        catalog.limpar();
        state.catalogError = null;
        await source.detectar(true);
        atualizarImportacaoMenu();
        renderImportacao();
        definirStatusImportacao("Playlists removidas.", "ok");
        mostrarToast("Playlists removidas");
      } catch (erro) {
        definirStatusImportacao(
          erro.message || "Não foi possível remover as playlists.",
          "error"
        );
      } finally {
        restaurar();
      }
    });
  }

  /* ------------------------------------------------------------------
     TV code
  ------------------------------------------------------------------ */
  async function abrirCodigoTV() {
    const modal = $("#tv-modal");
    if (typeof modal.showModal === "function") modal.showModal();
    else modal.hidden = false;
    $("#tv-status").textContent = "";
  }

  function configurarTV() {
    $("#tv-close").addEventListener("click", () => {
      const m = $("#tv-modal");
      if (typeof m.close === "function") m.close();
      else m.hidden = true;
    });

    $("#btn-gerar-codigo").addEventListener("click", async () => {
      const el = $("#tv-code");
      el.textContent = "······";
      $("#tv-status").textContent = "Gerando…";
      try {
        const dados = await api.gerarCodigoTV();
        el.textContent = dados.code || dados.codigo || "------";
        $("#tv-status").textContent = "Aguardando autorização no celular…";
        // Poll
        const codigo = dados.code || dados.codigo;
        const intervalo = setInterval(async () => {
          try {
            const r = await api.consultarCodigoTV(codigo);
            if (r && (r.access_token || r.status === "approved")) {
              clearInterval(intervalo);
              $("#tv-status").textContent = "Autorizado!";
              if (r.access_token) {
                store.setSession({ access: r.access_token, refresh: r.refresh_token, email: r.email || "tv@eftv" });
                state.usuario = { email: r.email || "tv@eftv" };
                await iniciarPosLogin();
                const m = $("#tv-modal");
                if (typeof m.close === "function") m.close();
              }
            }
          } catch (_) {}
        }, 3000);
        setTimeout(() => clearInterval(intervalo), 5 * 60 * 1000);
      } catch (_) {
        el.textContent = "------";
        $("#tv-status").textContent = "Não foi possível gerar o código agora. Tente novamente.";
      }
    });
  }

  /* ------------------------------------------------------------------
     Catálogo
  ------------------------------------------------------------------ */
  async function carregarCatalogo(forcar = false) {
    if (state.carregando) return;
    state.carregando = true;
    const loading = $("#catalog-loading");
    if (loading) loading.classList.remove("hidden");

    const sessao = store.getSession();

    if (!sessao) {
      // Modo self-hosted: o server.py pode ter playlists mesmo sem login.
      const local = await catalog.carregarLocal(forcar);
      if (local) {
        state.catalogError = null;
      } else {
        // Sem login e sem playlist local não existe catálogo: a tela de
        // importação é o único caminho (nada de conteúdo de exemplo).
        catalog.limpar();
        state.catalogError = null;
      }
    } else {
      try {
        await catalog.carregar(forcar);
        state.catalogError = null;
        if (catalog.erro) {
          mostrarToast("Não foi possível atualizar; usando o catálogo salvo.");
        }
      } catch (erro) {
        state.catalogError = erro.message || "Falha ao carregar o catálogo";
        if (!catalog.temConteudo() || catalog.demo) {
          catalog.limpar();
        }
        mostrarToast(state.catalogError);
      }
    }

    state.carregando = false;
    if (loading) loading.classList.add("hidden");
    atualizarImportacaoMenu();
    if (state.view === "ajustes") renderAjustes();
    if (state.view === "importar") renderImportacao();
  }

  /* ------------------------------------------------------------------
     Erros
  ------------------------------------------------------------------ */
  function configurarErros() {
    window.addEventListener("error", (e) => {
      enviarDiagnostico("js", { message: String(e.message || "") });
      api.reportarErro({
        message: e.message,
        source: e.filename,
        line: e.lineno,
        column: e.colno,
        stack: e.error ? String(e.error.stack) : null,
        version: cfg.APP_VERSION,
        device: store.deviceId(),
        platform: "web",
      });
    });
    window.addEventListener("unhandledrejection", (e) => {
      enviarDiagnostico("promessa", {
        message: String(e.reason && (e.reason.message || e.reason)),
      });
      api.reportarErro({
        message: String(e.reason && (e.reason.message || e.reason)),
        stack: e.reason && e.reason.stack ? String(e.reason.stack) : null,
        version: cfg.APP_VERSION,
        device: store.deviceId(),
        platform: "web",
      });
    });
  }

  /* ------------------------------------------------------------------
     Perfis (quem está assistindo?)
  ------------------------------------------------------------------ */
  function avatarHtml(perfil, classe = "") {
    const meta = AVATARES[(perfil && perfil.avatar) || "star"] || AVATARES.star;
    const foto = perfil && perfil.avatar_image;
    const conteudo = foto
      ? `<img src="${escapeHtml(foto)}" alt="">`
      : icone(meta.icone);
    return `<span class="profile-avatar ${classe}" style="--avatar-color:${meta.cor}">${conteudo}</span>`;
  }

  function atualizarAvatarMenu() {
    const el = $("#menu-avatar");
    if (!el) return;
    const perfil = state.perfilSelecionado;
    if (!perfil) {
      el.className = "menu-avatar";
      el.style.removeProperty("--avatar-color");
      definirIcone(el, "user");
      return;
    }
    const meta = AVATARES[perfil.avatar] || AVATARES.star;
    el.className = "menu-avatar profile-avatar";
    el.style.setProperty("--avatar-color", meta.cor);
    el.innerHTML = perfil.avatar_image
      ? `<img src="${escapeHtml(perfil.avatar_image)}" alt="">`
      : icone(meta.icone);
  }

  /** Aplica no estado o perfil escolhido e recarrega os dados pessoais. */
  function sincronizarPerfilAtual() {
    const id = store.getSelectedProfileId();
    state.perfilSelecionado = state.perfis.find((p) => p.id === id) || null;
    state.favoritos = store.getFavorites();
    atualizarUsuarioUI();
  }

  function prepararPerfisLocais() {
    if (!store.getSession()) return;
    state.perfis = store.getProfiles();
    state.maxPerfis = store.getMaxProfiles();
    const selecionado = store.getSelectedProfileId();
    if (selecionado) {
      // Idempotente: também adota os dados antigos na primeira vez.
      store.selectProfile(selecionado);
    } else if (state.perfis.length) {
      store.selectProfile(state.perfis[0].id);
    }
    sincronizarPerfilAtual();
  }

  async function carregarPerfisRemoto(opcoes = {}) {
    const { mostrarSeletor = false } = opcoes;
    if (!store.getSession()) return;
    const perfilAnterior = store.getSelectedProfileId();
    try {
      const dados = await api.perfis();
      const lista = (dados && dados.profiles) || [];
      state.perfis = lista;
      state.maxPerfis = Math.max(1, Math.min(5, Number(dados && dados.max_profiles) || 5));
      store.saveProfiles(state.perfis, state.maxPerfis);

      let selecionado = store.getSelectedProfileId();
      if (!selecionado || !state.perfis.some((p) => p.id === selecionado)) {
        selecionado = state.perfis.length ? state.perfis[0].id : null;
        if (selecionado) store.selectProfile(selecionado);
      }
      const mudou = selecionado !== perfilAnterior;
      sincronizarPerfilAtual();
      renderPerfis();
      if (mudou && ["ao-vivo", "filmes", "series", "favoritos", "continuar", "recentes", "busca"].includes(state.view)) {
        renderViewAtual();
      }
      if (mostrarSeletor && state.perfis.length > 1 && !state.perfisAberturaMostrada) {
        state.perfisAberturaMostrada = true;
        abrirPerfis();
      }
    } catch (_) {
      // Sem internet: segue com a lista em cache e o perfil já selecionado.
    }
  }

  function aplicarPerfil(profileId, opcoes = {}) {
    const perfil = state.perfis.find((p) => p.id === profileId);
    if (!perfil) return;
    store.selectProfile(perfil.id);
    state.perfilSelecionado = perfil;
    state.favoritos = store.getFavorites();
    state.limiteGrade = LIMITE_GRADE;
    atualizarUsuarioUI();

    if (!$("#player-wrap").classList.contains("hidden")) fecharPlayer();
    if (opcoes.fechar !== false) fecharPerfis();
    renderViewAtual();
    mostrarToast(`Perfil ${perfil.name} selecionado`);
  }

  function renderPerfis() {
    const grid = $("#profiles-grid");
    if (!grid) return;
    grid.innerHTML = "";

    if (!state.perfis.length) {
      const aviso = document.createElement("p");
      aviso.className = "modal-hint";
      aviso.textContent = "Carregando perfis…";
      grid.appendChild(aviso);
    }

    const selecionado = store.getSelectedProfileId();
    state.perfis.forEach((perfil) => {
      const ativo = perfil.id === selecionado;
      const card = document.createElement("div");
      card.className = "profile-card" + (ativo ? " active" : "");
      card.innerHTML = `
        <button type="button" class="profile-select">
          ${avatarHtml(perfil)}
          <span class="profile-name">${escapeHtml(perfil.name)}</span>
          ${ativo ? '<span class="profile-current">Em uso</span>' : ""}
        </button>
        <button type="button" class="profile-edit" aria-label="Editar perfil">${icone("edit")}</button>
      `;
      card.querySelector(".profile-select").addEventListener("click", () => {
        aplicarPerfil(perfil.id);
      });
      card.querySelector(".profile-edit").addEventListener("click", (e) => {
        e.stopPropagation();
        abrirEditorPerfil(perfil);
      });
      grid.appendChild(card);
    });

    if (state.perfis.length < state.maxPerfis) {
      const adicionar = document.createElement("button");
      adicionar.type = "button";
      adicionar.className = "profile-card profile-add";
      adicionar.innerHTML = `
        <span class="profile-avatar profile-avatar--add">+</span>
        <span class="profile-name">Adicionar perfil</span>
        <span class="profile-hint">Até ${state.maxPerfis} por conta</span>
      `;
      adicionar.addEventListener("click", () => abrirEditorPerfil(null));
      grid.appendChild(adicionar);
    }

    const dica = $("#profiles-hint");
    if (dica) dica.textContent = `Até ${state.maxPerfis} perfis por conta.`;
  }

  function abrirPerfis() {
    if (!state.usuario) {
      mostrarToast("Entre na sua conta para usar perfis.");
      return;
    }
    renderPerfis();
    const dialog = $("#profiles-modal");
    if (dialog && !dialog.open) {
      if (typeof dialog.showModal === "function") dialog.showModal();
      else dialog.hidden = false;
    }
    carregarPerfisRemoto({ mostrarSeletor: false });
  }

  function fecharPerfis() {
    const dialog = $("#profiles-modal");
    if (!dialog) return;
    if (typeof dialog.close === "function" && dialog.open) dialog.close();
    else dialog.hidden = true;
  }

  function renderEditorPerfil() {
    const nome = ($("#profile-name-input").value || "").trim() || "Novo perfil";
    const preview = $("#profile-edit-preview");
    if (preview) {
      preview.innerHTML = avatarHtml({
        name: nome,
        avatar: state.perfilAvatar,
        avatar_image: state.perfilFoto,
      });
    }
    $("#btn-profile-remove-photo")?.classList.toggle("hidden", !state.perfilFoto);

    const opcoes = $("#profile-avatar-options");
    if (!opcoes) return;
    opcoes.innerHTML = "";
    Object.entries(AVATARES).forEach(([chave, meta]) => {
      const botao = document.createElement("button");
      botao.type = "button";
      botao.className = "profile-avatar-option" + (chave === state.perfilAvatar ? " active" : "");
      botao.style.setProperty("--avatar-color", meta.cor);
      botao.title = chave;
      botao.setAttribute("aria-label", "Avatar " + chave);
      botao.innerHTML = icone(meta.icone);
      botao.addEventListener("click", () => {
        state.perfilAvatar = chave;
        renderEditorPerfil();
      });
      opcoes.appendChild(botao);
    });
  }

  function abrirEditorPerfil(perfil) {
    state.perfilEditando = perfil || null;
    state.perfilAvatar = (perfil && perfil.avatar) || "star";
    state.perfilFoto = (perfil && perfil.avatar_image) || null;
    state.perfilFotoOriginal = state.perfilFoto;
    $("#profile-edit-title").textContent = perfil ? "Editar perfil" : "Novo perfil";
    $("#profile-name-input").value = (perfil && perfil.name) || "";
    $("#btn-profile-delete")?.classList.toggle(
      "hidden",
      !perfil || state.perfis.length <= 1,
    );
    const erro = $("#profile-edit-error");
    if (erro) {
      erro.textContent = "";
      erro.classList.add("hidden");
    }
    renderEditorPerfil();
    const dialog = $("#profile-edit-modal");
    if (dialog && !dialog.open) {
      if (typeof dialog.showModal === "function") dialog.showModal();
      else dialog.hidden = false;
    }
    setTimeout(() => $("#profile-name-input")?.focus(), 60);
  }

  function fecharEditorPerfil() {
    const dialog = $("#profile-edit-modal");
    if (!dialog) return;
    if (typeof dialog.close === "function" && dialog.open) dialog.close();
    else dialog.hidden = true;
  }

  function erroPerfil(mensagem) {
    const erro = $("#profile-edit-error");
    if (!erro) return;
    erro.textContent = mensagem;
    erro.classList.remove("hidden");
  }

  /** Recorta a foto em quadrado e reduz para 256 px/JPEG (limite do backend). */
  function redimensionarFoto(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const imagem = new Image();
      imagem.onload = () => {
        try {
          const lado = Math.min(imagem.width, imagem.height);
          if (!lado) throw new Error("Imagem vazia");
          const canvas = document.createElement("canvas");
          canvas.width = 256;
          canvas.height = 256;
          const ctx = canvas.getContext("2d");
          ctx.drawImage(
            imagem,
            (imagem.width - lado) / 2,
            (imagem.height - lado) / 2,
            lado,
            lado,
            0,
            0,
            256,
            256,
          );
          let qualidade = 0.82;
          let data = canvas.toDataURL("image/jpeg", qualidade);
          // Base64 de 160 KB + prefixo do data URI.
          const limite = 220000;
          while (data.length > limite && qualidade > 0.4) {
            qualidade -= 0.1;
            data = canvas.toDataURL("image/jpeg", qualidade);
          }
          if (data.length > limite) throw new Error("Foto grande demais");
          resolve(data);
        } catch (erro) {
          reject(erro);
        } finally {
          URL.revokeObjectURL(url);
        }
      };
      imagem.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error("Formato de imagem não suportado"));
      };
      imagem.src = url;
    });
  }

  async function salvarPerfil() {
    const nome = ($("#profile-name-input").value || "").trim();
    if (!nome) {
      erroPerfil("Informe um nome para o perfil.");
      $("#profile-name-input")?.focus();
      return;
    }

    const editando = state.perfilEditando;
    const botao = $("#btn-profile-save");
    const restaurar = marcarOcupado(botao, editando ? "Salvando…" : "Criando…");
    const erro = $("#profile-edit-error");
    if (erro) erro.classList.add("hidden");

    try {
      let salvo;
      if (editando) {
        const dados = { name: nome, avatar: state.perfilAvatar };
        if (state.perfilFoto !== state.perfilFotoOriginal) {
          dados.avatar_image = state.perfilFoto;
        }
        salvo = await api.atualizarPerfil(editando.id, dados);
      } else {
        salvo = await api.criarPerfil({
          name: nome,
          avatar: state.perfilAvatar,
          avatar_image: state.perfilFoto,
        });
      }

      const lista = state.perfis.slice();
      const indice = lista.findIndex((p) => p.id === salvo.id);
      if (indice >= 0) lista[indice] = salvo;
      else lista.push(salvo);
      state.perfis = lista;
      state.maxPerfis = Math.max(1, Math.min(5, state.maxPerfis));
      store.saveProfiles(state.perfis, state.maxPerfis);

      if (!store.getSelectedProfileId()) store.selectProfile(salvo.id);
      sincronizarPerfilAtual();
      renderPerfis();
      fecharEditorPerfil();
      mostrarToast(editando ? "Perfil atualizado" : "Perfil criado");

      if (state.perfis.length === 1) {
        aplicarPerfil(salvo.id, { fechar: false });
      } else {
        renderViewAtual();
      }
    } catch (e) {
      erroPerfil(e.message || "Não foi possível salvar o perfil.");
    } finally {
      restaurar();
    }
  }

  async function excluirPerfil() {
    const perfil = state.perfilEditando;
    if (!perfil) return;
    if (!confirm("Excluir este perfil? Os favoritos, o histórico e o progresso dele neste aparelho deixam de aparecer.")) {
      return;
    }
    const botao = $("#btn-profile-delete");
    const restaurar = marcarOcupado(botao, "Excluindo…");
    try {
      await api.excluirPerfil(perfil.id);
      state.perfis = state.perfis.filter((p) => p.id !== perfil.id);
      store.saveProfiles(state.perfis, state.maxPerfis);
      if (store.getSelectedProfileId() === perfil.id) {
        const proximo = state.perfis[0];
        if (proximo) store.selectProfile(proximo.id);
      }
      sincronizarPerfilAtual();
      renderPerfis();
      fecharEditorPerfil();
      mostrarToast("Perfil excluído");
      renderViewAtual();
    } catch (e) {
      erroPerfil(e.message || "Não foi possível excluir o perfil.");
    } finally {
      restaurar();
    }
  }

  function definirErroLogin(mensagem = "") {
    const el = $("#login-erro");
    if (!el) return;
    el.textContent = mensagem;
    el.classList.toggle("hidden", !mensagem);
  }

  function configurarPerfis() {
    $("#btn-perfis")?.addEventListener("click", () => {
      fecharMenu();
      abrirPerfis();
    });
    $("#btn-menu-login")?.addEventListener("click", () => {
      fecharMenu();
      abrirAuth("login");
    });
    $("#btn-perfis-ajustes")?.addEventListener("click", abrirPerfis);
    $("#profiles-close")?.addEventListener("click", fecharPerfis);
    $("#profile-edit-close")?.addEventListener("click", fecharEditorPerfil);
    $("#btn-profile-save")?.addEventListener("click", salvarPerfil);
    $("#btn-profile-delete")?.addEventListener("click", excluirPerfil);
    $("#profile-name-input")?.addEventListener("input", renderEditorPerfil);
    $("#btn-profile-photo")?.addEventListener("click", () => $("#profile-photo-input")?.click());
    $("#btn-profile-remove-photo")?.addEventListener("click", () => {
      state.perfilFoto = null;
      renderEditorPerfil();
    });
    $("#profile-photo-input")?.addEventListener("change", async (e) => {
      const arquivo = e.target.files && e.target.files[0];
      e.target.value = "";
      if (!arquivo) return;
      try {
        state.perfilFoto = await redimensionarFoto(arquivo);
        renderEditorPerfil();
      } catch (_) {
        erroPerfil("Não foi possível usar essa foto. Escolha outra imagem.");
      }
    });

    ["profiles-modal", "profile-edit-modal", "subtitle-style-modal"].forEach((id) => {
      const dialog = $("#" + id);
      dialog?.addEventListener("click", (e) => {
        if (e.target !== dialog) return;
        const rect = dialog.getBoundingClientRect();
        const dentro =
          e.clientX >= rect.left && e.clientX <= rect.right &&
          e.clientY >= rect.top && e.clientY <= rect.bottom;
        if (!dentro && typeof dialog.close === "function") dialog.close();
      });
    });
  }

  /* ------------------------------------------------------------------
     Estilo da legenda
  ------------------------------------------------------------------ */
  function estiloLegendaAtual() {
    return { ...LEGENDA_PADRAO, ...(state.settings.legenda || {}) };
  }

  function aplicarEstiloLegenda(estilo, salvar = false) {
    const atual = { ...LEGENDA_PADRAO, ...(estilo || {}) };
    if (salvar) {
      state.settings.legenda = atual;
      store.saveSettings({ legenda: atual });
    }
    if (player.setSubtitleStyle) player.setSubtitleStyle(atual);
    return atual;
  }

  function estiloDoFormulario() {
    return {
      tamanho: Number($("#subtitle-size").value) || 100,
      cor: $("#subtitle-color").value || "white",
      fundo: $("#subtitle-bg").value || "translucent",
      contorno: $("#subtitle-edge").value || "outline",
    };
  }

  function renderPreviewEstilo(estilo) {
    const e = { ...LEGENDA_PADRAO, ...(estilo || {}) };
    const valor = $("#subtitle-size-value");
    if (valor) valor.textContent = e.tamanho + "%";
    const preview = $("#subtitle-preview");
    if (!preview) return;
    preview.style.fontSize = (Number(e.tamanho) / 100) + "rem";
    preview.style.color = CORES_LEGENDA[e.cor] || "#fff";
    preview.style.background = FUNDOS_LEGENDA[e.fundo] || FUNDOS_LEGENDA.translucent;
    preview.style.textShadow = SOMBRAS_LEGENDA[e.contorno] || SOMBRAS_LEGENDA.outline;
  }

  function abrirEstiloLegenda() {
    const estilo = estiloLegendaAtual();
    $("#subtitle-size").value = String(estilo.tamanho);
    $("#subtitle-color").value = estilo.cor;
    $("#subtitle-bg").value = estilo.fundo;
    $("#subtitle-edge").value = estilo.contorno;
    renderPreviewEstilo(estilo);
    const dialog = $("#subtitle-style-modal");
    if (dialog && !dialog.open) {
      if (typeof dialog.showModal === "function") dialog.showModal();
      else dialog.hidden = false;
    }
  }

  function configurarEstiloLegenda() {
    const atualizar = () => renderPreviewEstilo(estiloDoFormulario());
    $("#subtitle-size")?.addEventListener("input", atualizar);
    ["subtitle-color", "subtitle-bg", "subtitle-edge"].forEach((id) => {
      $("#" + id)?.addEventListener("change", atualizar);
    });
    $("#btn-subtitle-style-reset")?.addEventListener("click", () => {
      $("#subtitle-size").value = String(LEGENDA_PADRAO.tamanho);
      $("#subtitle-color").value = LEGENDA_PADRAO.cor;
      $("#subtitle-bg").value = LEGENDA_PADRAO.fundo;
      $("#subtitle-edge").value = LEGENDA_PADRAO.contorno;
      renderPreviewEstilo(LEGENDA_PADRAO);
    });
    $("#btn-subtitle-style-save")?.addEventListener("click", () => {
      aplicarEstiloLegenda(estiloDoFormulario(), true);
      $("#subtitle-style-modal")?.close?.();
      mostrarToast("Estilo da legenda salvo");
    });
    $("#subtitle-style-close")?.addEventListener("click", () => {
      $("#subtitle-style-modal")?.close?.();
    });
  }

  /* ------------------------------------------------------------------
     Menu de opções / navegação
  ------------------------------------------------------------------ */
  function atualizarUsuarioUI() {
    const nomeConta = state.usuario ? state.usuario.email.split("@")[0] : "Convidado";
    const nome = state.perfilSelecionado ? state.perfilSelecionado.name : nomeConta;
    $$("#sidebar-user").forEach((el) => (el.textContent = nome));
    const email = $("#sidebar-profile-email");
    if (email) email.textContent = state.usuario ? state.usuario.email : "EFTV Web";
    $("#btn-logout")?.classList.toggle("hidden", !state.usuario);
    $("#btn-perfis")?.classList.toggle("hidden", !state.usuario);
    $("#btn-menu-login")?.classList.toggle("hidden", !!state.usuario);
    $("#settings-perfis-grupo")?.classList.toggle("hidden", !state.usuario);
    const itemConta = $('.menu-item.nav-link[data-view="conta"]');
    if (itemConta) itemConta.classList.toggle("hidden", !state.usuario);
    // Atalho de gerência: só para administradores logados de verdade.
    $("#btn-menu-admin")?.classList.toggle(
      "hidden",
      !(state.usuario && state.usuario.is_admin)
    );
    atualizarImportacaoMenu();
    atualizarAvatarMenu();
  }

  /**
   * Confirma no backend quem é o usuário (is_admin, nome etc.).
   * O login devolve só os tokens; o papel de admin vem do /auth/me.
   */
  async function sincronizarUsuario() {
    if (!state.usuario) {
      $("#btn-menu-admin")?.classList.add("hidden");
      return;
    }
    try {
      const me = await api.me();
      if (me) {
        state.usuario = { ...state.usuario, ...me, email: me.email || state.usuario.email };
        atualizarUsuarioUI();
      }
    } catch (_) {
      // Sem rede: mantém o estado atual. O atalho só aparece com is_admin.
    }
  }

  function abrirMenu() {
    $("#menu-overflow")?.classList.remove("hidden");
    $("#overlay")?.classList.remove("hidden");
    $("#btn-menu")?.setAttribute("aria-expanded", "true");
  }

  function fecharMenu() {
    $("#menu-overflow")?.classList.add("hidden");
    $("#overlay")?.classList.add("hidden");
    $("#btn-menu")?.setAttribute("aria-expanded", "false");
  }

  function configurarNavegacao() {
    $("#btn-menu")?.addEventListener("click", (e) => {
      e.stopPropagation();
      const menu = $("#menu-overflow");
      if (menu && !menu.classList.contains("hidden")) fecharMenu();
      else abrirMenu();
    });
    $("#overlay")?.addEventListener("click", fecharMenu);
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") fecharMenu();
    });

    $$(".nav-link").forEach((link) => {
      link.addEventListener("click", (e) => {
        e.preventDefault();
        navegar(link.dataset.view);
      });
    });

    $("#btn-voltar-view")?.addEventListener("click", voltarView);
    $("#brand-home")?.addEventListener("click", (e) => {
      e.preventDefault();
      navegar(state.ultimaAba || "ao-vivo");
    });
    $("#btn-categorias")?.addEventListener("click", abrirCategorias);

    $("#btn-menu-tv-code")?.addEventListener("click", () => {
      fecharMenu();
      abrirCodigoTV();
    });
    $("#btn-menu-instalar")?.addEventListener("click", () => {
      fecharMenu();
      const dialog = $("#install-dialog");
      if (dialog && typeof dialog.showModal === "function") dialog.showModal();
      else if (dialog) dialog.hidden = false;
    });

    $("#btn-menu-admin")?.addEventListener("click", () => {
      fecharMenu();
      location.href = URL_ADMIN;
    });

    $("#btn-logout")?.addEventListener("click", (e) => sair(e.currentTarget));
  }

  /* ------------------------------------------------------------------
     Init
  ------------------------------------------------------------------ */
  async function init() {
    const params = new URLSearchParams(location.search);

    // Sessão salva. A sessão "demo-access" de versões antigas é descartada:
    // o app não exibe mais conteúdo de demonstração.
    const sessao = store.getSession();
    if (sessao && sessao.access === "demo-access") {
      store.clearSession();
    } else if (sessao && sessao.email) {
      state.usuario = { email: sessao.email };
    }
    // O perfil escolhido define favoritos/histórico/progresso antes de a
    // interface ser montada (o catálogo ainda vai carregar).
    prepararPerfisLocais();
    atualizarUsuarioUI();
    sincronizarUsuario();

    const versao = `Web PWA · v${cfg.APP_VERSION}`;
    const versaoEl = $("#app-version");
    if (versaoEl) versaoEl.textContent = versao;
    $$("[data-app-version]").forEach((el) => (el.textContent = cfg.APP_VERSION));
    // Cinco toques na versão (controle remoto: OK) enviam um diagnóstico para
    // o log do servidor local. Serve para ver o que a TV enxerga.
    if (versaoEl) {
      let toques = 0;
      versaoEl.addEventListener("click", () => {
        toques += 1;
        if (toques < 5) return;
        toques = 0;
        diag.enviados = 0;
        diag.ultimo = 0;
        enviarDiagnostico("manual");
        mostrarToast("Diagnóstico enviado para o servidor.");
      });
    }
    configurarDeteccaoTv();
    document.body.classList.toggle("modo-tv", !!state.settings.modoTV);
    if (player.setOverscan) player.setOverscan(state.settings.overscan || 0);
    aplicarEstiloLegenda(estiloLegendaAtual());

    configurarNavegacao();
    configurarBusca();
    configurarPlayerUI();
    configurarConta();
    configurarAuth();
    configurarAjustes();
    configurarTV();
    configurarSerie();
    configurarDetalhes();
    configurarCategorias();
    configurarTrial();
    configurarErros();
    configurarPerfis();
    configurarEstiloLegenda();
    configurarImportacao();

    $("#btn-atualizar-catalogo").addEventListener("click", async (e) => {
      if (state.carregando) {
        mostrarToast("O catálogo já está sendo atualizado…");
        return;
      }
      const restaurar = marcarOcupado(e.currentTarget, "Atualizando…");
      mostrarToast("Atualizando catálogo…");
      try {
        await carregarCatalogo(true);
        renderViewAtual();
        mostrarToast("Catálogo atualizado");
      } finally {
        restaurar();
      }
    });

    window.addEventListener("hashchange", () => navegar(rotaDoHash(), { hash: false }));

    await carregarCatalogo(false);
    const semCatalogo = !catalog.temConteudo() && !state.catalogError;
    const rotaInicial = rotaDoHash();
    if (state.importar && semCatalogo && abas.includes(rotaInicial)) {
      navegar("importar", { hash: false });
    } else {
      navegar(rotaInicial, { hash: false });
    }
    atualizarChrome(state.view);

    // Sem login e sem importação local disponível (PWA público), o login é o
    // único caminho: não existe mais catálogo de demonstração.
    if (!store.getSession() && !state.importar && !catalog.temConteudo() && !state.catalogError) {
      abrirAuth("login");
    }

    // Com mais de um perfil, abre "Quem está assistindo?" já na abertura,
    // como na Netflix. Com um perfil só, ele é aplicado sem interromper.
    if (state.perfis.length > 1) {
      state.perfisAberturaMostrada = true;
      abrirPerfis();
    } else if (store.getSession()) {
      carregarPerfisRemoto({ mostrarSeletor: true });
    }

    if (store.getSession()) {
      verificarAvisoTeste().catch(() => {});
    }

    // Deep link: ?canal=slug ou ?id=123 abre direto o conteúdo.
    const alvo = params.get("canal") || params.get("id");
    if (alvo) {
      let item = catalog.porSlug(alvo) || catalog.porId(alvo);
      if (!item && catalog.parcial) {
        // O item pode ser um filme/série que ainda não foi baixado.
        await catalog.carregarTipos(TIPOS_CATALOGO);
        item = catalog.porSlug(alvo) || catalog.porId(alvo);
        if (state.view !== "busca") renderViewAtual();
      }
      if (item) abrirPlayer(item);
      else mostrarToast("Conteúdo não encontrado no catálogo");
    }

    // Confirmação de e-mail: ?verify=TOKEN
    const tokenVerificacao = params.get("verify");
    if (tokenVerificacao) {
      try {
        await api.verificarEmail(tokenVerificacao);
        mostrarToast("E-mail confirmado! Seu teste grátis de 7 dias está ativo.");
      } catch (erro) {
        mostrarToast(erro.message || "Não foi possível confirmar o e-mail");
      }
      params.delete("verify");
      const qs = params.toString();
      try {
        history.replaceState(null, "", location.pathname + (qs ? "?" + qs : "") + location.hash);
      } catch (_) {}
    }

    // Atalho da landing: ?auth=login ou ?auth=register abre o acesso já na aba certa.
    const abaAuth = params.get("auth");
    if (abaAuth === "login" || abaAuth === "register") {
      abrirAuth(abaAuth);
      params.delete("auth");
      const qs = params.toString();
      try {
        history.replaceState(null, "", location.pathname + (qs ? "?" + qs : "") + location.hash);
      } catch (_) {}
    }
  }

  init();
})();