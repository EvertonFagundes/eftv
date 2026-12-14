/* Teste de fumaça do app web/PWA via Chrome DevTools Protocol.
   Sobe o servidor estático, abre o Chrome headless e valida:
   - modo demonstração
   - provisionamento automático da playlist (backend/URL embutida)
   - fallback pelo texto da playlist no backend
   - aba Séries e modal de episódios
   - abertura do player
   - cache do catálogo no IndexedDB
   - service worker registrado

   Uso (na raiz do repositório):
     node web/tools/testar-app.js
*/
"use strict";

const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const RAIZ = path.resolve(__dirname, "..", "..");
const PORTA = 4173;
const PORTA_CDP = 9334;
const URL_APP = `http://127.0.0.1:${PORTA}/web/app/`;
const ESPERA = (ms) => new Promise((r) => setTimeout(r, ms));

const PLAYLIST = `#EXTM3U
#EXTINF:-1 tvg-logo="https://cdn.example.com/globo.png" group-title="Canais | Abertos",Globo
http://127.0.0.1:${PORTA}/web/app/assets/media/demo.mp4
#EXTINF:-1 group-title="Canais | Esportes",Sportv
http://127.0.0.1:${PORTA}/web/app/assets/media/demo.mp4
#EXTINF:-1 group-title="Filmes | Ação",John Wick 4
http://127.0.0.1:${PORTA}/web/app/assets/media/demo.mp4
#EXTINF:-1 group-title="Séries | Drama",The Walking Dead S01E01 Days Gone Bye
http://127.0.0.1:${PORTA}/web/app/assets/media/demo.mp4
#EXTINF:-1 group-title="Séries | Drama",The Walking Dead S01E02 Guts
http://127.0.0.1:${PORTA}/web/app/assets/media/demo.mp4
`;

function acharChrome() {
  const candidatos = [
    process.env.EFTV_CHROME,
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ].filter(Boolean);
  return candidatos.find((caminho) => fs.existsSync(caminho)) || null;
}

async function esperarUrl(url, tentativas = 60) {
  for (let i = 0; i < tentativas; i++) {
    try {
      const resposta = await fetch(url);
      if (resposta.ok) return true;
    } catch (_) {}
    await ESPERA(250);
  }
  return false;
}

/** Espera uma condição no app (evita falhas por tempo fixo curto). */

async function conectarCDP(aoEvento) {
  const info = await (await fetch(`http://127.0.0.1:${PORTA_CDP}/json/version`)).json();
  const ws = new WebSocket(info.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });

  let seq = 0;
  const pendentes = new Map();

  ws.onmessage = (evento) => {
    const msg = JSON.parse(evento.data);
    if (msg.id && pendentes.has(msg.id)) {
      const { resolve, reject } = pendentes.get(msg.id);
      pendentes.delete(msg.id);
      if (msg.error) reject(new Error(JSON.stringify(msg.error)));
      else resolve(msg.result);
    } else if (aoEvento) {
      aoEvento(msg);
    }
  };

  function enviar(method, params = {}, sessionId) {
    const id = ++seq;
    const corpo = { id, method, params };
    if (sessionId) corpo.sessionId = sessionId;
    ws.send(JSON.stringify(corpo));
    return new Promise((resolve, reject) => {
      pendentes.set(id, { resolve, reject });
      setTimeout(() => {
        if (pendentes.has(id)) {
          pendentes.delete(id);
          reject(new Error(`Timeout em ${method}`));
        }
      }, 45000);
    });
  }

  return { ws, enviar };
}

async function avaliar(cdp, sessionId, expressao) {
  const resultado = await cdp.enviar(
    "Runtime.evaluate",
    {
      expression: expressao,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    },
    sessionId
  );
  if (resultado.exceptionDetails) {
    const detalhe = resultado.exceptionDetails;
    throw new Error(
      (detalhe.exception && (detalhe.exception.description || detalhe.exception.value)) ||
        detalhe.text ||
        "Erro ao avaliar JavaScript"
    );
  }
  return resultado.result ? resultado.result.value : undefined;
}

let falhas = 0;
function verificar(condicao, mensagem) {
  if (condicao) {
    console.log("ok - " + mensagem);
  } else {
    falhas += 1;
    console.error("FALHOU - " + mensagem);
  }
}

(async () => {
  const chrome = acharChrome();
  if (!chrome) {
    console.error("Chrome/Edge não encontrado. Defina EFTV_CHROME.");
    process.exit(1);
  }

  const perfil = fs.mkdtempSync(path.join(os.tmpdir(), "eftv-cdp-"));
  const servidor = spawn(process.execPath, [path.join(__dirname, "servidor.js"), RAIZ, String(PORTA)], {
    stdio: "ignore",
  });
  const navegador = spawn(
    chrome,
    [
      "--headless=new",
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      "--autoplay-policy=no-user-gesture-required",
      "--mute-audio",
      `--remote-debugging-port=${PORTA_CDP}`,
      `--user-data-dir=${perfil}`,
      "about:blank",
    ],
    { stdio: "ignore" }
  );

  const erros = [];
  let cdp = null;

  try {
    if (!(await esperarUrl(URL_APP))) throw new Error("Servidor estático não respondeu.");
    if (!(await esperarUrl(`http://127.0.0.1:${PORTA_CDP}/json/version`))) {
      throw new Error("Chrome não abriu a porta de depuração.");
    }

    cdp = await conectarCDP((msg) => {
      if (msg.method === "Runtime.exceptionThrown") {
        const d = msg.params.exceptionDetails;
        erros.push((d.exception && d.exception.description) || d.text || "exceção");
      }
    });

    const { targetId } = await cdp.enviar("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await cdp.enviar("Target.attachToTarget", { targetId, flatten: true });
    await cdp.enviar("Page.enable", {}, sessionId);
    await cdp.enviar("Runtime.enable", {}, sessionId);

    await cdp.enviar("Page.navigate", { url: URL_APP + "?demo=1" }, sessionId);
    await ESPERA(4000);

    const inicial = await avaliar(
      cdp,
      sessionId,
      `(() => ({
        pronto: document.readyState,
        cards: document.querySelectorAll('#grid-ao-vivo .item-card').length,
        demo: !!(window.EFTV_CATALOG && window.EFTV_CATALOG.demo),
        canais: window.EFTV_CATALOG ? window.EFTV_CATALOG.canais.length : -1,
        bannerAtualizacao: !document.querySelector('#update-banner').classList.contains('hidden'),
        versao: document.querySelector('#app-version').textContent,
        versaoConfig: window.EFTV_CONFIG ? window.EFTV_CONFIG.APP_VERSION : "",
        categoriaLabel: document.querySelector('#categoria-label')?.textContent || "",
        adultoEscondido: document.querySelector('#settings-privacidade')?.classList.contains('hidden'),
        alertaCatalogo: document.querySelector('#catalog-alert')?.textContent.trim() || "",
        alertaCatalogoVisivel: !document.querySelector('#catalog-alert')?.classList.contains('hidden'),
        source: !!window.EFTV_SOURCE,
        continueSecao: !!document.querySelector('#continue-section'),
        trialBanner: !!document.querySelector('#trial-banner'),
        proxyCampo: !!document.querySelector('#set-proxy'),
        overscanCampo: !!document.querySelector('#set-overscan')
      }))()`
    );
    verificar(inicial.pronto === "complete", "página carregou");
    verificar(inicial.cards > 0, "modo demonstração renderizou cards");
    verificar(inicial.demo === true, "catálogo está em modo demonstração");
    verificar(inicial.bannerAtualizacao === false, "PWA não oferece APK como atualização");
    verificar(inicial.source === true, "módulo de fontes/proxy carregado");
    verificar(inicial.continueSecao === true, "seção Continuar assistindo existe");
    verificar(inicial.trialBanner === true, "aviso de fim de teste existe");
    verificar(inicial.proxyCampo === true, "ajuste de proxy local existe");
    verificar(inicial.overscanCampo === true, "ajuste de overscan existe");
    verificar(
      inicial.versaoConfig && inicial.versao.includes(inicial.versaoConfig),
      "versão web exibida"
    );
    verificar(
      inicial.categoriaLabel.includes("Categoria:") && inicial.categoriaLabel.includes("Todos"),
      "botão de categoria mostra 'Categoria: Todos'"
    );
    verificar(inicial.adultoEscondido === true, "opção adulta começa escondida nos Ajustes");
    verificar(
      inicial.alertaCatalogoVisivel && inicial.alertaCatalogo.includes("Modo demonstração"),
      "aviso de modo demonstração visível"
    );

    // Carrossel compacto: miniatura 16:9, título sobreposto e minutos restantes.
    const continuarCompacto = await avaliar(
      cdp,
      sessionId,
      `(async () => {
        const filme = window.EFTV_CATALOG.canais.find((c) => c.tipo === 'filme');
        if (!filme) return null;
        window.EFTV_STORE.saveProgress(filme.id, { progresso: 42, atual: 600, duracao: 1800 });
        location.hash = '#filmes';
        await new Promise((r) => setTimeout(r, 350));
        const card = document.querySelector('#continue-rail .continue-card');
        const thumb = document.querySelector('#continue-rail .continue-thumb');
        const titulo = document.querySelector('#continue-rail .continue-nome');
        const restante = document.querySelector('#continue-rail .continue-remaining');
        const rect = thumb ? thumb.getBoundingClientRect() : null;
        const resultado = {
          cards: document.querySelectorAll('#continue-rail .continue-card').length,
          proporcao: rect ? rect.width / rect.height : 0,
          largura: card ? card.getBoundingClientRect().width : 0,
          titulo: titulo ? titulo.textContent : '',
          restante: restante ? restante.textContent : ''
        };
        window.EFTV_STORE.removeProgress(filme.id);
        return resultado;
      })()`
    );
    verificar(continuarCompacto.cards > 0, "carrossel Continuar assistindo renderizou item");
    verificar(
      continuarCompacto.proporcao > 1.6 && continuarCompacto.proporcao < 1.95,
      "miniatura do carrossel é 16:9"
    );
    verificar(
      Math.abs(continuarCompacto.largura - 168) < 8,
      "card do carrossel tem largura compacta (168 px)"
    );
    verificar(continuarCompacto.titulo === "Ação Total", "título fica sobreposto na miniatura");
    verificar(
      continuarCompacto.restante.includes("20 min restantes"),
      "minutos restantes aparecem no card"
    );

    // Opção adulta escondida: 7 toques na versão liberam apenas nesta visita.
    const opcoesAvancadas = await avaliar(
      cdp,
      sessionId,
      `(async () => {
        const categoriaAdulto = { id: 'adultos', nome: 'Adultos', icone: 'lock' };
        document.querySelector('.nav-link[data-view="ajustes"]').click();
        await new Promise((r) => setTimeout(r, 250));
        const grupo = document.querySelector('#settings-privacidade');
        const botao = document.querySelector('#btn-version');
        const escondidoAntes = grupo.classList.contains('hidden');
        for (let i = 0; i < 7; i++) botao.click();
        await new Promise((r) => setTimeout(r, 200));
        const semConteudoVisivel = !grupo.classList.contains('hidden');
        const toastSemConteudo = document.querySelector('#toast').textContent;
        window.EFTV_CATALOG.categorias.push(categoriaAdulto);
        for (let i = 0; i < 7; i++) botao.click();
        await new Promise((r) => setTimeout(r, 250));
        const visivelDepois = !grupo.classList.contains('hidden');
        const toastLiberado = document.querySelector('#toast').textContent;
        const switchVisivel = !!document.querySelector('#set-adulto');
        document.querySelector('.nav-link[data-view="ao-vivo"]').click();
        await new Promise((r) => setTimeout(r, 200));
        const escondidoAoVoltar = grupo.classList.contains('hidden');
        const indice = window.EFTV_CATALOG.categorias.indexOf(categoriaAdulto);
        if (indice >= 0) window.EFTV_CATALOG.categorias.splice(indice, 1);
        return {
          escondidoAntes,
          semConteudoVisivel,
          toastSemConteudo,
          visivelDepois,
          toastLiberado,
          switchVisivel,
          escondidoAoVoltar
        };
      })()`
    );
    verificar(opcoesAvancadas.escondidoAntes === true, "grupo adulto começa escondido");
    verificar(
      opcoesAvancadas.semConteudoVisivel === false &&
        opcoesAvancadas.toastSemConteudo.includes("não tem canais adultos"),
      "gesto não libera quando a playlist não tem conteúdo adulto"
    );
    verificar(
      opcoesAvancadas.visivelDepois === true && opcoesAvancadas.switchVisivel === true,
      "7 toques na versão liberam a opção adulta"
    );
    verificar(
      opcoesAvancadas.toastLiberado.includes("Opções avançadas liberadas"),
      "toast do gesto é neutro"
    );
    verificar(opcoesAvancadas.escondidoAoVoltar === true, "opção adulta some ao sair dos Ajustes");

    // O catálogo autenticado vem do server.py, que busca a lista no Render.
    // O navegador nunca pede /player/playlist (o backend responde 403 de
    // propósito para não vazar a URL do provedor).
    await avaliar(
      cdp,
      sessionId,
      `(() => {
        window.__eftvMockLocal = () => {
          const fonte = window.EFTV_SOURCE;
          const orig = {
            detectar: fonte.detectar,
            catalogoLocal: fonte.catalogoLocal,
            importarBackend: fonte.importarBackend,
            catalogoFresco: fonte.catalogoFresco,
            status: fonte.status,
          };
          const itens = window.EFTV_PLAYLIST.parse(${JSON.stringify(PLAYLIST)});
          const dados = window.EFTV_PLAYLIST.montarCatalogo(itens);
          const catalogo = {
            canais: dados.canais.map((c, i) => ({
              slug: 'local-' + i,
              nome: c.nome,
              grupo: c.grupo || '',
              categoria: c.categoria,
              aoVivo: !!c.aoVivo,
              logo: c.logo || '',
              ref: 'ref-' + i,
            })),
            categorias: dados.categorias,
            atualizadoEm: '2026-01-01T00:00:00Z',
          };
          const estado = {
            disponivel: true,
            base: 'http://127.0.0.1:3000',
            atualizadoEm: catalogo.atualizadoEm,
            canais: catalogo.canais.length,
            playlists: 1,
          };
          fonte.detectar = async () => ({ ...estado });
          fonte.catalogoLocal = async () => catalogo;
          fonte.importarBackend = async () => ({
            playlist: { updatedAt: catalogo.atualizadoEm, count: catalogo.canais.length },
          });
          fonte.catalogoFresco = () => true;
          fonte.status = () => ({ ...estado });
          return () => Object.assign(fonte, orig);
        };
      })()`
    );

    const provisionado = await avaliar(
      cdp,
      sessionId,
      `(async () => {
        localStorage.setItem('eftv:session', JSON.stringify({
          access: 'fake', refresh: 'fake', email: 'teste@eftv.com'
        }));
        const restaurar = window.__eftvMockLocal();
        let pediuPlaylist = false;
        const api = window.EFTV_API;
        const acessoOriginal = api.playlistAcesso;
        api.playlistAcesso = async () => {
          pediuPlaylist = true;
          return { playlist_url: 'https://provedor.example/lista.m3u' };
        };
        try {
          const c = await window.EFTV_CATALOG.carregar(true);
          document.querySelector('.nav-link[data-view="ao-vivo"]').click();
          await new Promise((r) => setTimeout(r, 300));
          return {
            fonte: c.fonte,
            canais: c.canais.length,
            demo: c.demo,
            cards: document.querySelectorAll('#grid-ao-vivo .item-card').length,
            chips: [...document.querySelectorAll('#chips-ao-vivo .chip')].map((b) => b.textContent),
            pediuPlaylist
          };
        } finally {
          api.playlistAcesso = acessoOriginal;
          restaurar();
        }
      })()`
    );
    verificar(provisionado.fonte === "local", "lista veio do servidor local (que busca no Render)");
    verificar(provisionado.canais === 4, "lista automatica gerou 4 cards");
    verificar(provisionado.demo === false, "lista automatica desliga o modo demonstracao");
    verificar(provisionado.cards > 0, "canais automaticos apareceram na grade");
    verificar(provisionado.pediuPlaylist === false, "navegador nao pede a playlist ao backend");
    verificar(
      provisionado.chips.some((c) => c.includes("Séries")) &&
        provisionado.chips.some((c) => c.includes("Filmes")),
      "chips usam as categorias reais da lista"
    );

    // Sem servidor local, a PWA não tenta a playlist no navegador (403) e
    // mostra uma mensagem clara em vez do erro do backend.
    const semLocal = await avaliar(
      cdp,
      sessionId,
      `(async () => {
        const restaurar = window.__eftvMockLocal();
        await window.EFTV_STORE.clearCatalogCacheAsync();
        const fonte = window.EFTV_SOURCE;
        const indisponivel = {
          disponivel: false,
          base: '',
          atualizadoEm: '',
          canais: 0,
          playlists: 0,
        };
        fonte.detectar = async () => ({ ...indisponivel });
        fonte.catalogoLocal = async () => null;
        fonte.catalogoFresco = () => false;
        fonte.status = () => ({ ...indisponivel });
        let pediuPlaylist = false;
        const api = window.EFTV_API;
        const acessoOriginal = api.playlistAcesso;
        const categoriasOriginal = api.categorias;
        const canaisOriginal = api.canaisTodas;
        const renderOriginal = api.catalogoRender;
        api.playlistAcesso = async () => {
          pediuPlaylist = true;
          return { playlist_url: 'https://provedor.example/lista.m3u' };
        };
        api.catalogoRender = async () => {
          throw new Error('catálogo indisponível no teste');
        };
        api.categorias = async () => [];
        api.canaisTodas = async () => [];
        try {
          await window.EFTV_CATALOG.carregar(true);
          return { erro: null, pediuPlaylist };
        } catch (e) {
          return { erro: String(e.message || e), pediuPlaylist };
        } finally {
          api.playlistAcesso = acessoOriginal;
          api.catalogoRender = renderOriginal;
          api.categorias = categoriasOriginal;
          api.canaisTodas = canaisOriginal;
          restaurar();
        }
      })()`
    );
    verificar(
      !!semLocal.erro && semLocal.erro.includes("servidor"),
      "sem servidor local mostra mensagem clara"
    );
    verificar(semLocal.pediuPlaylist === false, "sem servidor local o navegador nao tenta a playlist");

    // Sem servidor local, o Render entrega o catalogo sem URLs e o player usa
    // o proxy por ref opaca (funciona sem o PC ligado).
    const render = await avaliar(
      cdp,
      sessionId,
      `(async () => {
        const restaurar = window.__eftvMockLocal();
        await window.EFTV_STORE.clearCatalogCacheAsync();
        const fonte = window.EFTV_SOURCE;
        const indisponivel = {
          disponivel: false,
          base: '',
          atualizadoEm: '',
          canais: 0,
          playlists: 0,
        };
        fonte.detectar = async () => ({ ...indisponivel });
        fonte.catalogoLocal = async () => null;
        fonte.catalogoFresco = () => false;
        fonte.status = () => ({ ...indisponivel });
        const api = window.EFTV_API;
        const original = {
          catalogoRender: api.catalogoRender,
          tokenCatalogo: api.tokenCatalogo,
          iniciarPlayer: api.iniciarPlayer,
          playlistAcesso: api.playlistAcesso,
        };
        let pediuPlaylist = false;
        api.playlistAcesso = async () => {
          pediuPlaylist = true;
          return { playlist_url: 'https://provedor.example/lista.m3u' };
        };
        api.catalogoRender = async () => ({
          categorias: [
            { id: 'abertos', nome: 'Abertos' },
            { id: 'filmes', nome: 'Filmes' }
          ],
          canais: [
            {
              slug: 'r-0', nome: 'Canal Render', grupo: 'Canais | Abertos',
              categoria: 'abertos', aoVivo: true, streamType: 'hls',
              ref: 'ref-render-0', logo: ''
            },
            {
              slug: 'r-1', nome: 'Filme Render', grupo: 'Filmes | Ação',
              categoria: 'filmes', aoVivo: false, streamType: 'mp4',
              ref: 'ref-render-1', logo: ''
            }
          ],
          atualizadoEm: '2026-11-29T03:00:00Z',
          streamToken: 'token-render',
          streamTokenExp: Math.floor(Date.now() / 1000) + 3600,
          proxy: 'https://eftv.onrender.com/player/proxy'
        });
        api.tokenCatalogo = async () => ({
          streamToken: 'token-novo',
          streamTokenExp: Math.floor(Date.now() / 1000) + 3600
        });
        api.iniciarPlayer = async () => ({ session_id: null });
        try {
          const c = await window.EFTV_CATALOG.carregar(true);
          document.querySelector('.nav-link[data-view="ao-vivo"]').click();
          await new Promise((r) => setTimeout(r, 400));
          const card = document.querySelector('#grid-ao-vivo .item-card');
          const nomeCard = card ? card.textContent : '';
          if (card) card.click();
          await new Promise((r) => setTimeout(r, 900));
          const fontes = (window.EFTV_PLAYER && window.EFTV_PLAYER._fontes) || [];
          return {
            fonte: c.fonte,
            canais: c.canais.length,
            pediuPlaylist,
            nomeCard,
            url: fontes[0] ? fontes[0].url : ''
          };
        } finally {
          Object.assign(api, original);
          restaurar();
        }
      })()`
    );
    verificar(render.fonte === "render", "catalogo veio do Render sem servidor local");
    verificar(render.canais === 2, "catalogo do Render gerou 2 cards");
    verificar(render.pediuPlaylist === false, "catalogo do Render nao pede a playlist");
    verificar(
      render.url.includes("/player/proxy?ref=ref-render-0") && render.url.includes("token="),
      "player usa o proxy do Render com ref opaca"
    );

    // Listas grandes: a grade mostra 240 por vez e o botão carrega o restante.
    const paginacao = await avaliar(
      cdp,
      sessionId,
      `(() => {
        const linhas = ['#EXTM3U'];
        for (let i = 1; i <= 300; i++) {
          linhas.push('#EXTINF:-1 group-title="Canais | Teste",Canal ' + i);
          linhas.push('https://example.com/canal-' + i + '.m3u8');
        }
        const itens = window.EFTV_PLAYLIST.parse(linhas.join('\\n'));
        const dados = window.EFTV_PLAYLIST.montarCatalogo(itens);
        window.EFTV_CATALOG.aplicar(dados.canais, dados.categorias, false, 'teste-paginacao');
        document.querySelector('.nav-link[data-view="ao-vivo"]').click();
        return { canais: dados.canais.length };
      })()`
    );
    await ESPERA(500);
    const pagina1 = await avaliar(
      cdp,
      sessionId,
      `({
        cards: document.querySelectorAll('#grid-ao-vivo .item-card').length,
        botao: !!document.querySelector('#view-ao-vivo .btn-mais-grade')
      })`
    );
    verificar(paginacao.canais === 300, "catálogo grande foi montado");
    verificar(pagina1.cards === 240, "grade limita a 240 cards por vez");
    verificar(pagina1.botao === true, "botão Mostrar mais aparece");

    await avaliar(cdp, sessionId, `document.querySelector('#view-ao-vivo .btn-mais-grade').click()`);
    await ESPERA(500);
    const pagina2 = await avaliar(
      cdp,
      sessionId,
      `document.querySelectorAll('#grid-ao-vivo .item-card').length`
    );
    verificar(pagina2 === 300, "Mostrar mais carrega o restante da lista");

    const injetado = await avaliar(
      cdp,
      sessionId,
      `(() => {
        const texto = ${JSON.stringify(PLAYLIST)};
        const itens = window.EFTV_PLAYLIST.parse(texto);
        const dados = window.EFTV_PLAYLIST.montarCatalogo(itens);
        window.EFTV_CATALOG.aplicar(dados.canais, dados.categorias, false, 'teste');
        location.hash = '#series';
        return {
          itens: itens.length,
          canais: dados.canais.length,
          series: dados.canais.filter((c) => c.tipo === 'serie').length,
          categorias: dados.categorias.map((c) => c.id)
        };
      })()`
    );
    await ESPERA(400);
    verificar(injetado.itens === 5, "parser leu os 5 itens da playlist");
    verificar(injetado.series === 1, "episódios foram agrupados em 1 série");
    verificar(injetado.categorias.includes("series"), "categoria Séries foi criada");

    const cardsSeries = await avaliar(
      cdp,
      sessionId,
      `document.querySelectorAll('#grid-series .item-card').length`
    );
    verificar(cardsSeries === 1, "aba Séries exibiu o card da série");

    await avaliar(
      cdp,
      sessionId,
      `(() => {
        window.__eftvMetaOriginal = window.EFTV_METADATA.buscar;
        window.EFTV_METADATA.buscar = async (item) => ({
          titulo: item.nome,
          sinopse: 'Sinopse de teste da série.',
          ano: 2010,
          elenco: ['Ator Série', 'Atriz Série'],
          generos: ['Drama', 'Terror'],
          diretor: 'Diretor Série',
          roteiro: 'Roteirista Série',
          duracao: 45,
          nota: '8.6',
          pais: 'Estados Unidos',
          idioma: 'Inglês',
          emissora: 'AMC',
          status: 'Encerrada',
          temporadas: 11,
          episodios: 177,
          poster: 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="100" height="150"><rect width="100" height="150" fill="#123"/></svg>'),
          link: 'https://pt.wikipedia.org/wiki/Teste',
          fonte: 'Teste'
        });
      })()`
    );

    await avaliar(cdp, sessionId, `document.querySelector('#grid-series .item-card').click()`);
    const modal = await avaliar(
      cdp,
      sessionId,
      `(async () => {
        const ler = () => ({
          aberto: document.querySelector('#serie-modal').open,
          titulo: document.querySelector('#serie-titulo').textContent,
          episodios: document.querySelectorAll('#serie-temporadas .serie-episodio').length,
          sinopse: document.querySelector('#serie-sinopse').textContent,
          ficha: document.querySelector('#serie-ficha')?.textContent || '',
          fonte: document.querySelector('#serie-fonte a')?.href || '',
          poster: document.querySelector('#serie-poster img')?.getAttribute('src') || ''
        });
        for (let i = 0; i < 40; i++) {
          const m = ler();
          if (m.fonte && m.poster) return m;
          await new Promise((r) => setTimeout(r, 100));
        }
        return ler();
      })()`
    );
    verificar(modal.aberto === true, "modal de série abriu");
    verificar(modal.titulo === "The Walking Dead", "título da série correto");
    verificar(modal.episodios === 2, "modal listou os 2 episódios");
    verificar(
      modal.sinopse.includes("Sinopse de teste") &&
        modal.ficha.includes("Estados Unidos") &&
        modal.ficha.includes("177 episódios"),
      "modal de série mostra sinopse e ficha completa"
    );
    verificar(
      modal.fonte.includes("wikipedia.org/wiki/Teste") && modal.poster.startsWith("data:image/svg+xml"),
      "modal de série mostra fonte e pôster da API"
    );

    await avaliar(
      cdp,
      sessionId,
      `(() => { window.EFTV_METADATA.buscar = window.__eftvMetaOriginal; })()`
    );

    await avaliar(
      cdp,
      sessionId,
      `document.querySelector('#serie-temporadas .serie-episodio').click()`
    );
    await ESPERA(700);
    const player = await avaliar(
      cdp,
      sessionId,
      `(() => ({
        aberto: !document.querySelector('#player-wrap').classList.contains('hidden'),
        titulo: document.querySelector('#player-titulo').textContent,
        modalFechado: !document.querySelector('#serie-modal').open
      }))()`
    );
    verificar(player.aberto === true, "player abriu pelo episódio");
    verificar(player.titulo.includes("T1 E1"), "player mostra o episódio escolhido");
    verificar(player.modalFechado === true, "modal fechou ao abrir o player");

    await avaliar(cdp, sessionId, `document.querySelector('#btn-fechar-player').click()`);
    await ESPERA(300);

    // Favoritos de série: botão no modal, lista de favoritos e remoção.
    const serieId = await avaliar(
      cdp,
      sessionId,
      `document.querySelector('#grid-series .item-card')?.dataset.id || ''`
    );
    await avaliar(cdp, sessionId, `document.querySelector('#grid-series .item-card').click()`);
    await ESPERA(300);
    await avaliar(cdp, sessionId, `document.querySelector('#btn-serie-fav').click()`);
    await ESPERA(200);
    const serieFavoritada = await avaliar(
      cdp,
      sessionId,
      `(() => ({
        ativo: document.querySelector('#btn-serie-fav').classList.contains('active'),
        texto: document.querySelector('#btn-serie-fav').textContent.trim(),
        favoritos: [...window.EFTV_STORE.getFavorites()]
      }))()`
    );
    verificar(serieFavoritada.ativo === true, "série pode ser favoritada pelo modal");
    verificar(
      serieFavoritada.favoritos.includes(serieId),
      "série favoritada foi salva na lista"
    );

    await avaliar(cdp, sessionId, `document.querySelector('#serie-close').click()`);
    await avaliar(cdp, sessionId, `location.hash = '#favoritos'`);
    await ESPERA(400);
    const favoritosView = await avaliar(
      cdp,
      sessionId,
      `(() => ({
        cards: document.querySelectorAll('#grid-favoritos .item-card').length,
        nomes: [...document.querySelectorAll('#grid-favoritos .item-nome')].map((e) => e.textContent)
      }))()`
    );
    verificar(
      favoritosView.cards === 1 && favoritosView.nomes.includes("The Walking Dead"),
      "aba Favoritos exibiu a série favoritada"
    );

    await avaliar(cdp, sessionId, `document.querySelector('#grid-favoritos .item-card').click()`);
    await ESPERA(300);
    await avaliar(cdp, sessionId, `document.querySelector('#btn-serie-fav').click()`);
    await ESPERA(200);
    const serieRemovida = await avaliar(
      cdp,
      sessionId,
      `(() => ({
        ativo: document.querySelector('#btn-serie-fav').classList.contains('active'),
        favoritos: [...window.EFTV_STORE.getFavorites()]
      }))()`
    );
    verificar(
      serieRemovida.ativo === false && !serieRemovida.favoritos.includes(serieId),
      "série pode ser removida dos favoritos"
    );
    await avaliar(cdp, sessionId, `document.querySelector('#serie-close').click()`);

    // Detalhes do filme: card abre o modal com sinopse, ano e elenco.
    const detalhesFilme = await avaliar(
      cdp,
      sessionId,
      `(async () => {
        const original = window.EFTV_METADATA.buscar;
        window.EFTV_METADATA.buscar = async (item) => ({
          titulo: item.nome,
          sinopse: 'Sinopse de teste do filme.',
          ano: 2023,
          elenco: ['Ator Um', 'Atriz Dois'],
          generos: ['Ação'],
          diretor: 'Diretor Teste',
          roteiro: 'Roteirista Teste',
          duracao: 120,
          nota: '8.2',
          pais: 'Estados Unidos',
          idioma: 'Inglês',
          emissora: 'Netflix',
          status: 'Lançado',
          temporadas: 0,
          episodios: 0,
          poster: 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="100" height="150"><rect width="100" height="150" fill="#321"/></svg>'),
          link: 'https://pt.wikipedia.org/wiki/Teste',
          fonte: 'Teste'
        });
        try {
          location.hash = '#filmes';
          await new Promise((r) => setTimeout(r, 300));
          const card = document.querySelector('#grid-filmes .item-card');
          const id = card.dataset.id;
          card.click();
          for (let i = 0; i < 40; i++) {
            const fonteAtual = document.querySelector('#details-fonte a')?.href;
            const posterAtual = document.querySelector('#details-poster img')?.getAttribute('src');
            if (fonteAtual && posterAtual) break;
            await new Promise((r) => setTimeout(r, 100));
          }
          const btnFav = document.querySelector('#btn-details-fav');
          btnFav.click();
          await new Promise((r) => setTimeout(r, 150));
          const favoritosCom = [...window.EFTV_STORE.getFavorites()];
          const favoritoAtivo = btnFav.classList.contains('active');
          btnFav.click();
          await new Promise((r) => setTimeout(r, 150));
          const favoritosSem = [...window.EFTV_STORE.getFavorites()];
          return {
            id,
            favoritosCom,
            favoritoAtivo,
            favoritosSem,
            aberto: document.querySelector('#details-modal').open,
            titulo: document.querySelector('#details-titulo').textContent,
            sinopse: document.querySelector('#details-sinopse').textContent,
            chips: [...document.querySelectorAll('#details-chips .details-chip')].map((c) => c.textContent),
            elenco: document.querySelector('#details-elenco').textContent,
            ficha: document.querySelector('#details-ficha')?.textContent || '',
            fonte: document.querySelector('#details-fonte a')?.href || '',
            poster: document.querySelector('#details-poster img')?.getAttribute('src') || '',
            carregando: !document.querySelector('#details-loading').classList.contains('hidden')
          };
        } finally {
          window.EFTV_METADATA.buscar = original;
          document.querySelector('#details-close').click();
        }
      })()`
    );
    verificar(detalhesFilme.aberto === true, "card de filme abriu o modal de detalhes");
    verificar(detalhesFilme.titulo === "John Wick 4", "modal de detalhes mostra o filme certo");
    verificar(
      detalhesFilme.sinopse.includes("Sinopse de teste") && detalhesFilme.chips.includes("2023"),
      "modal de detalhes mostra sinopse e ano"
    );
    verificar(
      detalhesFilme.elenco.includes("Ator Um") && detalhesFilme.carregando === false,
      "modal de detalhes mostra elenco e encerra o carregamento"
    );
    verificar(
      detalhesFilme.ficha.includes("Estados Unidos") &&
        detalhesFilme.ficha.includes("Inglês") &&
        detalhesFilme.ficha.includes("Roteirista Teste") &&
        detalhesFilme.ficha.includes("Lançado"),
      "modal de detalhes mostra ficha completa"
    );
    verificar(
      detalhesFilme.fonte.includes("wikipedia.org/wiki/Teste") &&
        detalhesFilme.poster.startsWith("data:image/svg+xml"),
      "modal de detalhes mostra fonte e pôster da API"
    );
    verificar(
      detalhesFilme.favoritoAtivo === true &&
        detalhesFilme.favoritosCom.includes(detalhesFilme.id) &&
        !detalhesFilme.favoritosSem.includes(detalhesFilme.id),
      "filme pode ser favoritado e removido pelo modal"
    );

    const carga = await avaliar(
      cdp,
      sessionId,
      `(async () => {
        localStorage.setItem('eftv:session', JSON.stringify({
          access: 'fake', refresh: 'fake', email: 'teste@eftv.com'
        }));
        const restaurar = window.__eftvMockLocal();
        try {
          const c = await window.EFTV_CATALOG.carregar(true);
          return {
            fonte: c.fonte,
            canais: c.canais.length,
            series: c.canais.filter((x) => x.tipo === 'serie').length
          };
        } finally {
          restaurar();
        }
      })()`
    );
    verificar(carga.fonte === "local", "catálogo autenticado veio do servidor local");
    verificar(carga.canais === 4, "catálogo tem 4 cards (2 canais, 1 filme, 1 série)");

    const cache = await avaliar(
      cdp,
      sessionId,
      `(async () => {
        window.EFTV_CATALOG.aplicar([], [], false, null);
        const restaurar = window.__eftvMockLocal();
        try {
          const c = await window.EFTV_CATALOG.carregar(false);
          return { fonte: c.fonte, canais: c.canais.length, demo: c.demo };
        } finally {
          restaurar();
        }
      })()`
    );
    verificar(cache.canais === 4, "catálogo foi recuperado do IndexedDB");
    verificar(cache.demo === false, "cache recuperado não é demonstração");

    const sw = await avaliar(
      cdp,
      sessionId,
      `(async () => {
        if (!('serviceWorker' in navigator)) return -1;
        const regs = await navigator.serviceWorker.getRegistrations();
        return regs.length;
      })()`
    );
    verificar(sw >= 1, "service worker registrado");

    const manifest = await cdp.enviar("Page.getAppManifest", {}, sessionId);
    verificar(!manifest.errors || manifest.errors.length === 0, "manifest PWA sem erros");

    const instalabilidade = await cdp.enviar("Page.getInstallabilityErrors", {}, sessionId);
    const errosInstalacao = (instalabilidade.installabilityErrors || []).map((e) => e.errorId);
    verificar(errosInstalacao.length === 0, "PWA instalável (sem erros de instalabilidade)");
    if (errosInstalacao.length) console.error("Instalabilidade:", errosInstalacao.join(", "));

    // Offline: o service worker deve servir a casca do app.
    await cdp.enviar("Network.enable", {}, sessionId);
    await cdp.enviar(
      "Network.emulateNetworkConditions",
      { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 },
      sessionId
    );
    await cdp.enviar("Page.reload", { ignoreCache: false }, sessionId);
    await ESPERA(3500);
    const offline = await avaliar(
      cdp,
      sessionId,
      `(() => ({
        titulo: document.title,
        cards: document.querySelectorAll('.grid .item-card').length,
        app: !!window.EFTV_CATALOG,
        canais: window.EFTV_CATALOG ? window.EFTV_CATALOG.canais.length : -1,
        fonte: window.EFTV_CATALOG ? window.EFTV_CATALOG.fonte : null
      }))()`
    );
    verificar(offline.app === true && offline.titulo.includes("EFTV"), "app abriu offline pelo service worker");
    verificar(offline.cards > 0, "catálogo apareceu offline");
    await cdp.enviar(
      "Network.emulateNetworkConditions",
      { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 },
      sessionId
    );

    // Modo self-hosted: catálogo magro do server.py + fontes sob demanda.
    const local = await avaliar(
      cdp,
      sessionId,
      `(async () => {
        const original = window.fetch;
        window.fetch = async (url, opcoes) => {
          const s = String(url);
          if (s === 'http://127.0.0.1:8124/api/status') {
            return new Response(JSON.stringify({
              ok: true, versao: 'teste', canais: 2, playlists: 1
            }), { status: 200, headers: { 'Content-Type': 'application/json' } });
          }
          if (s === 'http://127.0.0.1:8124/api/catalogo.json' || s === 'http://127.0.0.1:8124/api/catalogo-leve.json') {
            return new Response(JSON.stringify({
              categorias: [
                { id: 'abertos', nome: 'Abertos' },
                { id: 'filmes', nome: 'Filmes' }
              ],
              canais: [
                { slug: 'ext-1-0', nome: 'Canal Local', grupo: 'Canais | Abertos', categoria: 'abertos', aoVivo: true },
                { slug: 'ext-1-1', nome: 'Filme Local', grupo: 'Filmes | Ação', categoria: 'filmes', aoVivo: true }
              ]
            }), { status: 200, headers: { 'Content-Type': 'application/json' } });
          }
          return original(url, opcoes);
        };
        try {
          const estado = await window.EFTV_SOURCE.definirProxy('http://127.0.0.1:8124');
          const ok = await window.EFTV_CATALOG.carregarLocal(true);
          document.querySelector('.nav-link[data-view="ao-vivo"]').click();
          await new Promise((r) => setTimeout(r, 300));
          return {
            disponivel: estado.disponivel,
            ok,
            fonte: window.EFTV_CATALOG.fonte,
            canais: window.EFTV_CATALOG.canais.length,
            local: window.EFTV_CATALOG.local,
            cards: document.querySelectorAll('#grid-ao-vivo .item-card').length
          };
        } finally {
          window.fetch = original;
          await window.EFTV_SOURCE.definirProxy('');
        }
      })()`
    );
    verificar(local.disponivel === true, "proxy local foi detectado");
    verificar(local.ok === true, "catálogo local foi carregado");
    verificar(local.fonte === "local" && local.local === true, "catálogo marcado como local");
    verificar(local.canais === 2, "catálogo local trouxe 2 canais");
    verificar(local.cards === 2, "canais locais apareceram na grade");

    verificar(erros.length === 0, "nenhuma exceção JavaScript não tratada");
    if (erros.length) console.error(erros.join("\n"));
  } catch (erro) {
    falhas += 1;
    console.error("ERRO: " + (erro && erro.message ? erro.message : erro));
  } finally {
    if (cdp) cdp.ws.close();
    navegador.kill();
    servidor.kill();
    await ESPERA(400);
    try { fs.rmSync(perfil, { recursive: true, force: true }); } catch (_) {}
  }

  console.log(`\n${falhas === 0 ? "Todos os testes passaram." : falhas + " verificação(ões) falharam."}`);
  process.exit(falhas === 0 ? 0 : 1);
})();
