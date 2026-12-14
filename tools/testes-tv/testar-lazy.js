/* Mede a abertura e a troca de abas com catálogo leve por tipo (CPU de TV). */
"use strict";

const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const CHROME = process.env.EFTV_CHROME || "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const BASE = process.env.EFTV_BASE || "http://127.0.0.1:8125";
const PORTA_CDP = Number(process.env.EFTV_CDP || 9454);
const CPU = Number(process.env.EFTV_CPU || 6);
const ESPERA = (ms) => new Promise((r) => setTimeout(r, ms));

let seq = 0;
function conectarCDP() {
  return new Promise(async (resolve, reject) => {
    const info = await (await fetch(`http://127.0.0.1:${PORTA_CDP}/json/version`)).json();
    const ws = new WebSocket(info.webSocketDebuggerUrl);
    const pendentes = new Map();
    ws.onopen = () => resolve({ ws, enviar });
    ws.onerror = (e) => reject(new Error("WS: " + e.message));
    ws.onmessage = (evento) => {
      const msg = JSON.parse(evento.data);
      if (msg.id && pendentes.has(msg.id)) {
        const { resolve: r, reject: j } = pendentes.get(msg.id);
        pendentes.delete(msg.id);
        if (msg.error) j(new Error(JSON.stringify(msg.error)));
        else r(msg.result);
      }
    };
    function enviar(method, params = {}, sessionId) {
      const id = ++seq;
      const corpo = { id, method, params };
      if (sessionId) corpo.sessionId = sessionId;
      ws.send(JSON.stringify(corpo));
      return new Promise((r, j) => pendentes.set(id, { resolve: r, reject: j }));
    }
  });
}

async function avaliar(cdp, sessionId, expressao) {
  const r = await cdp.enviar("Runtime.evaluate",
    { expression: expressao, awaitPromise: true, returnByValue: true }, sessionId);
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.text || "erro JS");
  return r.result ? r.result.value : undefined;
}

async function esperar(cdp, sessionId, expr, limiteMs, rotulo) {
  const inicio = Date.now();
  while (Date.now() - inicio < limiteMs) {
    try { if (await avaliar(cdp, sessionId, expr)) return Date.now() - inicio; } catch (_) {}
    await ESPERA(100);
  }
  console.log(`  !! tempo esgotado esperando ${rotulo || expr}`);
  return null;
}

async function estado(cdp, sessionId) {
  return avaliar(cdp, sessionId, `(() => {
    const cat = window.EFTV_CATALOG || {};
    const nav = performance.getEntriesByType('navigation')[0] || {};
    const reqs = performance.getEntriesByType('resource')
      .filter((e) => e.name.includes('/api/catalogo-leve.json'))
      .map((e) => ({ tipo: (e.name.match(/[?&]tipo=([a-z]+)/) || [])[1] || 'completo',
                     dur: Math.round(e.duration), enc: e.encodedBodySize }));
    const longas = (window.__long || []).slice().sort((a, b) => b - a);
    return {
      total: (cat.canais || []).length,
      parcial: !!cat.parcial,
      tipos: Array.from(cat.tipos || []),
      cardsAoVivo: document.querySelectorAll('#grid-ao-vivo .item-card').length,
      cardsFilmes: document.querySelectorAll('#grid-filmes .item-card').length,
      cardsSeries: document.querySelectorAll('#grid-series .item-card').length,
      dcl: Math.round(nav.domContentLoadedEventEnd || 0),
      requests: reqs,
      longas: { qtd: longas.length, maior: Math.round(longas[0] || 0) },
      heapMB: performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1048576) : null,
    };
  })()`);
}

(async () => {
  const perfil = fs.mkdtempSync(path.join(os.tmpdir(), "eftv-lazy-"));
  const navegador = spawn(CHROME, [
    "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
    "--autoplay-policy=no-user-gesture-required", "--mute-audio",
    `--remote-debugging-port=${PORTA_CDP}`, `--user-data-dir=${perfil}`, "about:blank",
  ], { stdio: "ignore" });

  let cdp = null;
  try {
    for (let i = 0; i < 80; i++) {
      try { if ((await fetch(`http://127.0.0.1:${PORTA_CDP}/json/version`)).ok) break; } catch (_) {}
      await ESPERA(250);
    }
    cdp = await conectarCDP();
    const { targetId } = await cdp.enviar("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await cdp.enviar("Target.attachToTarget", { targetId, flatten: true });
    await cdp.enviar("Page.enable", {}, sessionId);
    await cdp.enviar("Runtime.enable", {}, sessionId);
    await cdp.enviar("Emulation.setCPUThrottlingRate", { rate: CPU }, sessionId);
    await cdp.enviar("Page.addScriptToEvaluateOnNewDocument", {
      source: "window.__long=[];try{new PerformanceObserver((l)=>l.getEntries().forEach((e)=>window.__long.push(e.duration))).observe({entryTypes:['longtask']});}catch(_){}",
    }, sessionId);

    console.log(`CPU ${CPU}x | ${BASE}`);
    const t0 = Date.now();
    await cdp.enviar("Page.navigate", { url: `${BASE}/?t=${Date.now()}#ao-vivo` }, sessionId);
    const tCanais = await esperar(cdp, sessionId,
      "!!window.EFTV_CATALOG && window.EFTV_CATALOG.canais.length > 0", 180000, "catálogo de canais");
    const tCards = await esperar(cdp, sessionId,
      "document.querySelectorAll('#grid-ao-vivo .item-card').length > 0", 120000, "cards ao vivo");
    console.log(`abertura: canais em ${tCanais} ms, cards em ${tCards} ms (total ${Date.now() - t0})`);
    console.log("  " + JSON.stringify(await estado(cdp, sessionId)));

    async function trocarAba(view, cardSelector, tipoExpr, rotulo) {
      const inicio = Date.now();
      await avaliar(cdp, sessionId,
        `document.querySelector('.nav-link[data-view="${view}"]').click()`);
      const tCards = await esperar(cdp, sessionId,
        `document.querySelectorAll('${cardSelector} .item-card').length > 0`, 180000, rotulo);
      const tTipo = await esperar(cdp, sessionId,
        `(window.EFTV_CATALOG.parcial === false) || Array.from(window.EFTV_CATALOG.tipos).includes(${tipoExpr})`,
        180000, "tipo " + rotulo);
      console.log(`${view}: cards em ${tCards} ms, tipo pronto em ${tTipo} ms (total ${Date.now() - inicio})`);
      console.log("  " + JSON.stringify(await estado(cdp, sessionId)));
    }

    await trocarAba("filmes", "#grid-filmes", "'filme'", "filmes");
    await trocarAba("series", "#grid-series", "'serie'", "séries");

    // Busca: precisa do catálogo completo; mede o custo de abrir a aba.
    const inicioBusca = Date.now();
    await avaliar(cdp, sessionId, `(() => {
      const input = document.querySelector('#busca');
      input.value = 'teste';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    const tBusca = await esperar(cdp, sessionId,
      "document.querySelectorAll('#grid-busca .item-card').length > 0", 180000, "busca");
    console.log(`busca: resultados em ${tBusca} ms (total ${Date.now() - inicioBusca})`);
    console.log("  " + JSON.stringify(await estado(cdp, sessionId)));

    // Recarrega a página: o cache parcial deve pular o download dos canais.
    await ESPERA(2500); // deixa a gravação em blocos terminar
    console.log("cache antes de recarregar:", await avaliar(cdp, sessionId, `(async () => {
      const meta = localStorage.getItem('eftv:catalog_meta');
      const versao = window.EFTV_SOURCE ? window.EFTV_SOURCE.versaoLocal() : 'sem-source';
      const abrir = () => new Promise((ok, erro) => {
        const r = indexedDB.open('eftv-web', 1);
        r.onsuccess = () => ok(r.result); r.onerror = () => erro(r.error);
      });
      const db = await abrir();
      const chaves = await new Promise((ok) => {
        const req = db.transaction('catalog', 'readonly').objectStore('catalog').getAllKeys();
        req.onsuccess = () => ok(req.result); req.onerror = () => ok([]);
      });
      return JSON.stringify({ meta, versao, chaves });
    })()`));
    const inicioQuente = Date.now();
    await cdp.enviar("Page.navigate", { url: `${BASE}/?t=${Date.now()}-2#ao-vivo` }, sessionId);
    const tQuente = await esperar(cdp, sessionId,
      "document.querySelectorAll('#grid-ao-vivo .item-card').length > 0", 180000, "abertura quente");
    console.log(`abertura quente: cards em ${tQuente} ms (total ${Date.now() - inicioQuente})`);
    console.log("  " + JSON.stringify(await estado(cdp, sessionId)));
    console.log("cache quente:", await avaliar(cdp, sessionId, `(async () => {
      const rec = await window.EFTV_STORE.getCatalogTipoAsync('canal');
      return JSON.stringify({
        meta: window.EFTV_STORE.getCatalogMeta(),
        versao: window.EFTV_SOURCE.versaoLocal(),
        tiposCache: Array.from(window.EFTV_CATALOG.tiposCache || []),
        rec: rec && { version: rec.version, texto: typeof rec.texto, tamanho: rec.texto && rec.texto.length, canais: rec.canais && rec.canais.length },
      });
    })()`));

    // Com o cache por tipo, abrir Filmes/Séries deve ler do IndexedDB (sem rede).
    await trocarAba("filmes", "#grid-filmes", "'filme'", "filmes (cache)");
    await trocarAba("series", "#grid-series", "'serie'", "séries (cache)");
  } catch (e) {
    console.error("ERRO:", e.message);
    process.exitCode = 1;
  } finally {
    try { cdp && cdp.ws.close(); } catch (_) {}
    try { navegador.kill(); } catch (_) {}
  }
})();
