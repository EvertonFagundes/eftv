"use strict";
/* Abre o app local e passa pelos fluxos: ao vivo, filme, série e episódio. */
const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const CHROME = process.env.EFTV_CHROME || "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const BASE = process.env.EFTV_BASE || "http://127.0.0.1:8125";
const PORTA = 9457;
const ESPERA = (ms) => new Promise((r) => setTimeout(r, ms));
let seq = 0;
function conectar(aoEvento) {
  return new Promise(async (resolve, reject) => {
    const info = await (await fetch(`http://127.0.0.1:${PORTA}/json/version`)).json();
    const ws = new WebSocket(info.webSocketDebuggerUrl);
    const pend = new Map();
    ws.onopen = () => resolve({ ws, enviar });
    ws.onerror = reject;
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && pend.has(m.id)) {
        const p = pend.get(m.id); pend.delete(m.id);
        if (m.error) p.reject(new Error(JSON.stringify(m.error))); else p.resolve(m.result);
      } else if (m.method && aoEvento) aoEvento(m);
    };
    function enviar(method, params = {}, sessionId) {
      const id = ++seq; const c = { id, method, params };
      if (sessionId) c.sessionId = sessionId;
      ws.send(JSON.stringify(c));
      return new Promise((resolve, reject) => pend.set(id, { resolve, reject }));
    }
  });
}
async function av(cdp, sid, expr) {
  const r = await cdp.enviar("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true }, sid);
  if (r.exceptionDetails) throw new Error((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text);
  return r.result ? r.result.value : undefined;
}
async function waitFor(cdp, sid, expr, ms) {
  const fim = Date.now() + ms;
  while (Date.now() < fim) { try { if (await av(cdp, sid, expr)) return true; } catch (_) {} await ESPERA(100); }
  return false;
}
(async () => {
  const erros = [];
  const perfil = fs.mkdtempSync(path.join(os.tmpdir(), "eftv-fluxo-"));
  const nav = spawn(CHROME, ["--headless=new", "--disable-gpu", "--autoplay-policy=no-user-gesture-required", "--mute-audio", `--remote-debugging-port=${PORTA}`, `--user-data-dir=${perfil}`, "about:blank"], { stdio: "ignore" });
  let cdp;
  try {
    for (let i = 0; i < 80; i++) { try { if ((await fetch(`http://127.0.0.1:${PORTA}/json/version`)).ok) break; } catch (_) {} await ESPERA(250); }
    cdp = await conectar((msg) => {
      if (msg.method === "Runtime.exceptionThrown") {
        const d = msg.params.exceptionDetails;
        erros.push("EXCEPTION: " + ((d.exception && d.exception.description) || d.text));
      }
      if (msg.method === "Runtime.consoleAPICalled" && ["error", "warning"].includes(msg.params.type)) {
        erros.push(msg.params.type.toUpperCase() + ": " + msg.params.args.map((a) => a.value || a.description || "").join(" ").slice(0, 300));
      }
      if (msg.method === "Log.entryAdded" && msg.params.entry.level === "error") {
        erros.push("LOG: " + msg.params.entry.text);
      }
      if (msg.method === "Network.responseReceived" && msg.params.response.status >= 400) {
        erros.push("HTTP " + msg.params.response.status + " " + msg.params.response.url.slice(0, 200));
      }
    });
    const { targetId } = await cdp.enviar("Target.createTarget", { url: "about:blank" });
    const { sessionId: sid } = await cdp.enviar("Target.attachToTarget", { targetId, flatten: true });
    await cdp.enviar("Page.enable", {}, sid);
    await cdp.enviar("Runtime.enable", {}, sid);
    await cdp.enviar("Log.enable", {}, sid);
    await cdp.enviar("Network.enable", {}, sid);
    await cdp.enviar("Emulation.setCPUThrottlingRate", { rate: 4 }, sid);
    await cdp.enviar("Page.navigate", { url: `${BASE}/?t=${Date.now()}#ao-vivo` }, sid);
    if (!(await waitFor(cdp, sid, "document.querySelectorAll('#grid-ao-vivo .item-card').length > 0", 120000))) throw new Error("ao vivo sem cards");
    console.log("ao vivo ok");

    await av(cdp, sid, `document.querySelector('#grid-ao-vivo .item-card').click()`);
    const playerAbriu = await waitFor(cdp, sid, "!document.querySelector('#player-wrap').classList.contains('hidden')", 30000);
    console.log("clique no canal abriu player:", playerAbriu);
    await av(cdp, sid, `(() => {
      window.__hlsErros = [];
      const p = window.EFTV_PLAYER;
      if (p && p.hls && window.Hls) {
        p.hls.on(window.Hls.Events.ERROR, (_e, d) => {
          window.__hlsErros.push({ fatal: d.fatal, type: d.type, details: d.details, motivo: d.reason || null, erro: d.error && d.error.message });
        });
      }
      return true;
    })()`);
    for (let i = 0; i < 7; i++) {
      await ESPERA(2000);
      console.log("canal +" + ((i + 1) * 2) + "s:", await av(cdp, sid, `(() => {
        const v = document.querySelector('#video');
        if (!v) return 'sem video';
        const p = window.EFTV_PLAYER || {};
        const reqs = performance.getEntriesByType('resource')
          .filter((e) => e.name.includes('/api/v/'))
          .slice(-4).map((e) => ({ url: e.name.replace(location.origin, '').slice(0, 50), dur: Math.round(e.duration), bytes: e.transferSize }));
        return JSON.stringify({
          ready: v.readyState, net: v.networkState, time: +v.currentTime.toFixed(1), paused: v.paused,
          erro: v.error && (v.error.code + ':' + v.error.message),
          status: (document.querySelector('#player-status') || {}).textContent,
          src: (v.currentSrc || v.src || '').slice(0, 60),
          hls: p.hls ? { niveis: (p.hls.levels || []).length, url: p.hls.url, ms: p.hls.mediaSource && p.hls.mediaSource.readyState } : null,
          errosHls: (window.__hlsErros || []).slice(-3), reqs,
        });
      })()`));
      if (await av(cdp, sid, "document.querySelector('#video') && document.querySelector('#video').readyState >= 2")) break;
    }
    await av(cdp, sid, `document.querySelector('#btn-fechar-player').click()`);

    // Busca logo na abertura: precisa baixar filmes/séries e mostrar resultados.
    await av(cdp, sid, `(() => {
      const input = document.querySelector('#busca');
      input.value = 'teste';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    const busca = await waitFor(cdp, sid, "document.querySelectorAll('#grid-busca .item-card').length > 0", 120000);
    console.log("busca ok:", busca, "resultados:", await av(cdp, sid, "document.querySelectorAll('#grid-busca .item-card').length"));
    console.log("tipos após busca:", await av(cdp, sid, "JSON.stringify(Array.from(window.EFTV_CATALOG.tipos))"));
    await av(cdp, sid, `document.querySelector('#btn-limpar-busca').click()`);

    await av(cdp, sid, `document.querySelector('.nav-link[data-view="filmes"]').click()`);
    if (!(await waitFor(cdp, sid, "document.querySelectorAll('#grid-filmes .item-card').length > 0", 120000))) throw new Error("filmes sem cards");
    console.log("filmes ok");
    await av(cdp, sid, `document.querySelector('#grid-filmes .item-card').click()`);
    const detalhes = await waitFor(cdp, sid, "document.querySelector('#details-modal') && document.querySelector('#details-modal').open", 30000);
    console.log("filme abriu detalhes:", detalhes);
    if (detalhes) {
      await av(cdp, sid, `document.querySelector('#btn-details-play').click()`);
      console.log("filme abriu player:", await av(cdp, sid, "!document.querySelector('#player-wrap').classList.contains('hidden')"));
      for (let i = 0; i < 6; i++) {
        await ESPERA(2000);
        console.log("filme +" + ((i + 1) * 2) + "s:", await av(cdp, sid, `(() => {
          const v = document.querySelector('#video');
          if (!v) return 'sem video';
          const reqs = performance.getEntriesByType('resource').filter((e) => e.name.includes('/api/v/')).slice(-2)
            .map((e) => ({ url: e.name.replace(location.origin, '').slice(0, 50), dur: Math.round(e.duration), bytes: e.transferSize }));
          return JSON.stringify({ ready: v.readyState, net: v.networkState, time: +v.currentTime.toFixed(1), paused: v.paused,
            erro: v.error && (v.error.code + ':' + v.error.message),
            status: (document.querySelector('#player-status') || {}).textContent,
            src: (v.currentSrc || v.src || '').slice(0, 70), reqs });
        })()`));
        if (await av(cdp, sid, "document.querySelector('#video') && document.querySelector('#video').readyState >= 2")) break;
      }
      await av(cdp, sid, `document.querySelector('#btn-fechar-player').click()`);
    }

    await av(cdp, sid, `document.querySelector('.nav-link[data-view="series"]').click()`);
    if (!(await waitFor(cdp, sid, "document.querySelectorAll('#grid-series .item-card').length > 0", 120000))) throw new Error("séries sem cards");
    console.log("séries ok");
    await av(cdp, sid, `document.querySelector('#grid-series .item-card').click()`);
    const modalSerie = await waitFor(cdp, sid, "document.querySelector('#serie-modal') && document.querySelector('#serie-modal').open", 30000);
    console.log("série abriu modal:", modalSerie);
    const episodios = await waitFor(cdp, sid, "document.querySelectorAll('#serie-temporadas .serie-episodio').length > 0", 30000);
    console.log("episódios listados:", episodios);
    if (episodios) {
      await av(cdp, sid, `document.querySelector('#serie-temporadas .serie-episodio').click()`);
      console.log("episódio abriu player:", await av(cdp, sid, "!document.querySelector('#player-wrap').classList.contains('hidden')"));
      for (let i = 0; i < 6; i++) {
        await ESPERA(2000);
        console.log("episódio +" + ((i + 1) * 2) + "s:", await av(cdp, sid, `(() => {
          const v = document.querySelector('#video');
          if (!v) return 'sem video';
          const reqs = performance.getEntriesByType('resource').filter((e) => e.name.includes('/api/v/')).slice(-2)
            .map((e) => ({ url: e.name.replace(location.origin, '').slice(0, 50), dur: Math.round(e.duration), bytes: e.transferSize }));
          return JSON.stringify({ ready: v.readyState, net: v.networkState, time: +v.currentTime.toFixed(1), paused: v.paused,
            erro: v.error && (v.error.code + ':' + v.error.message),
            status: (document.querySelector('#player-status') || {}).textContent,
            src: (v.currentSrc || v.src || '').slice(0, 70), reqs });
        })()`));
        if (await av(cdp, sid, "document.querySelector('#video') && document.querySelector('#video').readyState >= 2")) break;
      }
    }
    await ESPERA(1000);
    console.log("erros capturados:", erros.length);
    erros.slice(0, 15).forEach((e) => console.log("  -", e));
  } catch (e) {
    console.error("ERRO NO TESTE:", e.message);
    console.log("erros capturados:", erros.slice(0, 15));
    process.exitCode = 1;
  } finally {
    try { cdp && cdp.ws.close(); } catch (_) {}
    try { nav.kill(); } catch (_) {}
  }
})();
