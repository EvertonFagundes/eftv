"use strict";
/* Diagnóstico: app novo contra server.py antigo (sem ?tipo). */
const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const CHROME = process.env.EFTV_CHROME || "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const BASE = process.env.EFTV_BASE || "http://127.0.0.1:8126";
const CPU = Number(process.env.EFTV_CPU || 1);
const ESPERA = (ms) => new Promise((r) => setTimeout(r, ms));
let seq = 0;
function conectar(aoEvento) {
  return new Promise(async (resolve, reject) => {
    const info = await (await fetch("http://127.0.0.1:9459/json/version")).json();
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
(async () => {
  const erros = [];
  const perfil = fs.mkdtempSync(path.join(os.tmpdir(), "eftv-antigo-"));
  const nav = spawn(CHROME, ["--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check", "--mute-audio", "--remote-debugging-port=9459", `--user-data-dir=${perfil}`, "about:blank"], { stdio: "ignore" });
  let cdp;
  try {
    for (let i = 0; i < 80; i++) { try { if ((await fetch("http://127.0.0.1:9459/json/version")).ok) break; } catch (_) {} await ESPERA(250); }
    cdp = await conectar((msg) => {
      if (msg.method === "Runtime.exceptionThrown") {
        const d = msg.params.exceptionDetails;
        erros.push("EXCEPTION: " + ((d.exception && d.exception.description) || d.text));
      }
      if (msg.method === "Runtime.consoleAPICalled" && ["error", "warning"].includes(msg.params.type)) {
        erros.push(msg.params.type.toUpperCase() + ": " + msg.params.args.map((a) => a.value || a.description || "").join(" ").slice(0, 300));
      }
    });
    const { targetId } = await cdp.enviar("Target.createTarget", { url: "about:blank" });
    const { sessionId: sid } = await cdp.enviar("Target.attachToTarget", { targetId, flatten: true });
    await cdp.enviar("Page.enable", {}, sid);
    await cdp.enviar("Runtime.enable", {}, sid);
    await cdp.enviar("Emulation.setCPUThrottlingRate", { rate: CPU }, sid);
    await cdp.enviar("Page.addScriptToEvaluateOnNewDocument", {
      source: "window.__long=[];try{new PerformanceObserver((l)=>l.getEntries().forEach((e)=>window.__long.push(e.duration))).observe({entryTypes:['longtask']});}catch(_){}",
    }, sid);
    const t0 = Date.now();
    await cdp.enviar("Page.navigate", { url: `${BASE}/?t=${Date.now()}#ao-vivo` }, sid);
    for (let i = 0; i < 45; i++) {
      await ESPERA(2000);
      let est = null;
      try {
        est = await av(cdp, sid, `(() => {
          const c = window.EFTV_CATALOG || null;
          const req = performance.getEntriesByType('resource').filter((e) => e.name.includes('/api/catalogo-leve.json')).map((e) => ({ dur: Math.round(e.duration), enc: e.encodedBodySize, dec: e.decodedBodySize }));
          return JSON.stringify({
            carregando: (document.querySelector('#loading') || {}).textContent || null,
            cat: c ? { total: (c.canais || []).length, parcial: !!c.parcial, tipos: Array.from(c.tipos || []) } : null,
            cards: document.querySelectorAll('#grid-ao-vivo .item-card').length,
            req,
            longas: (window.__long || []).length,
            maior: Math.round(Math.max(0, ...(window.__long || []))),
          });
        })()`);
      } catch (e) { est = "erro eval: " + e.message; }
      console.log(`${((Date.now() - t0) / 1000).toFixed(0)}s`, est);
      if (est && /"cards":[1-9]/.test(est)) break;
    }
    console.log("erros:", erros.length);
    erros.slice(0, 10).forEach((e) => console.log("  -", e));
  } catch (e) {
    console.error("ERRO NO TESTE:", e.message);
  } finally {
    try { cdp && cdp.ws.close(); } catch (_) {}
    try { nav.kill(); } catch (_) {}
  }
})();
