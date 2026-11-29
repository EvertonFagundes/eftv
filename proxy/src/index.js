/* ============================================================
   EFTV — proxy HTTPS para o PWA
   ------------------------------------------------------------
   O navegador não consegue baixar a playlist nem os streams do
   provedor quando ele exige CORS, mistura http/https ou exige
   User-Agent/Referer. Este Worker faz o papel do server.py:

   - GET /api/status            → o PWA detecta o proxy
   - GET /api/selftest          → testa o provedor a partir do
                                   datacenter Cloudflare que atendeu
                                   a requisição (bloqueio geográfico?)
   - GET /api/playlist-remote   → baixa a M3U e devolve o texto
   - GET /api/proxy?url=...     → repassa streams, reescrevendo
                                  manifestos HLS/DASH para que
                                  segmentos e chaves também passem
                                  pelo proxy

   Segurança: só aceita hosts em ALLOWED_HOSTS, bloqueia IPs
   privados/loopback e só libera CORS para ALLOWED_ORIGINS.
   URLs de playlist/stream contêm credenciais: não são logadas.
   ============================================================ */

const VERSAO = "eftv-proxy-1";
const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const DEFAULT_USER_AGENT = "VLC/3.0.20 LibVLC/3.0.20";

class ProxyError extends Error {
  constructor(mensagem) {
    super(mensagem);
    this.name = "ProxyError";
  }
}

export default {
  async fetch(request, env = {}) {
    try {
      const url = new URL(request.url);

      if (request.method === "OPTIONS") {
        return preflight(request, env);
      }
      if (!origemPermitida(request, env)) {
        return json({ ok: false, error: "Origem nao permitida." }, 403, request, env);
      }

      if (url.pathname === "/api/status" || url.pathname === "/health") {
        return json(
          {
            ok: true,
            modo: "proxy",
            versao: VERSAO,
            canais: 0,
            playlists: 0,
            cors: true,
          },
          200,
          request,
          env
        );
      }
      if (url.pathname === "/api/selftest") {
        return await selftest(request, env, url);
      }
      if (url.pathname === "/api/playlist-remote") {
        return await playlistRemote(request, env, url);
      }
      if (url.pathname === "/api/proxy") {
        return await proxyStream(request, env, url);
      }

      return json({ ok: false, error: "Rota nao encontrada." }, 404, request, env);
    } catch (erro) {
      const status = erro instanceof ProxyError ? 403 : 502;
      return json({ ok: false, error: mensagemSegura(erro) }, status, request, env);
    }
  },
};

/* ------------------------------------------------------------------ */
/* Utilidades de URL, CORS e segurança                                 */
/* ------------------------------------------------------------------ */

export function parseList(valor) {
  return String(valor || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function normalizarHost(valor) {
  return String(valor || "")
    .trim()
    .toLowerCase()
    .replace(/^\[/, "")
    .replace(/\]$/, "")
    .replace(/\.$/, "");
}

export function hostPermitido(hostname, env = {}) {
  const host = normalizarHost(hostname);
  const regras = parseList(env.ALLOWED_HOSTS).map(normalizarHost);
  if (!host || !regras.length) return false;

  return regras.some((regra) => {
    if (regra === "*") return true;
    if (regra.startsWith("*.")) {
      const base = regra.slice(2);
      return host === base || host.endsWith("." + base);
    }
    if (regra.startsWith(".")) {
      const base = regra.slice(1);
      return host === base || host.endsWith("." + base);
    }
    return host === regra || host.endsWith("." + regra);
  });
}

function hostPrivado(hostname) {
  const host = normalizarHost(hostname);
  if (!host) return true;
  if (
    host === "localhost" ||
    host === "0.0.0.0" ||
    host === "::" ||
    host === "::1" ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".localhost") ||
    host === "metadata.google.internal"
  ) {
    return true;
  }

  // IPv4 literal: bloqueia faixas privadas, loopback, link-local e CGNAT.
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const [a, b] = ipv4.slice(1).map(Number);
    if (ipv4.slice(1).some((parte) => Number(parte) > 255)) return true;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    if (a >= 224) return true;
    return false;
  }

  // IPv6 literal: bloqueia loopback, link-local e ULA.
  if (host.includes(":")) {
    if (host === "::1" || host === "::") return true;
    if (/^fe[89ab][0-9a-f]:/i.test(host)) return true;
    if (/^f[cd][0-9a-f]{2}:/i.test(host)) return true;
    if (host.startsWith("::ffff:")) {
      return hostPrivado(host.slice("::ffff:".length));
    }
  }

  return false;
}

export function validarAlvo(bruto, env = {}) {
  let alvo;
  try {
    alvo = new URL(String(bruto || "").trim());
  } catch {
    throw new ProxyError("URL de destino invalida.");
  }
  if (!["http:", "https:"].includes(alvo.protocol)) {
    throw new ProxyError("Somente URLs http(s) sao permitidas.");
  }
  if (alvo.username || alvo.password) {
    throw new ProxyError("Destino nao permitido.");
  }
  if (hostPrivado(alvo.hostname) || !hostPermitido(alvo.hostname, env)) {
    throw new ProxyError("Destino nao permitido.");
  }
  return alvo;
}

export function origemPermitida(request, env = {}) {
  const origem = request.headers.get("Origin");
  if (!origem) return true;
  const origens = parseList(env.ALLOWED_ORIGINS);
  if (!origens.length || origens.includes("*")) return true;
  return origens.includes(origem);
}

export function corsHeaders(request, env = {}) {
  const origem = request.headers.get("Origin");
  const origens = parseList(env.ALLOWED_ORIGINS);
  const liberado = !origem || !origens.length || origens.includes("*") || origens.includes(origem);
  if (!liberado) return { Vary: "Origin" };

  const valor = origem || (origens.includes("*") || !origens.length ? "*" : origens[0]);
  return {
    "Access-Control-Allow-Origin": valor,
    Vary: "Origin",
    "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
    "Access-Control-Allow-Headers":
      "Range, Content-Type, X-EFTV-Proxy-Token, If-None-Match, If-Modified-Since",
    "Access-Control-Expose-Headers":
      "Content-Length, Content-Range, Accept-Ranges, ETag, Last-Modified, X-EFTV-Proxy",
    "Access-Control-Max-Age": "600",
  };
}

function aplicarCors(headers, request, env) {
  for (const [chave, valor] of Object.entries(corsHeaders(request, env))) {
    headers.set(chave, valor);
  }
  return headers;
}

function preflight(request, env) {
  if (!origemPermitida(request, env)) {
    return new Response(null, { status: 403 });
  }
  const headers = aplicarCors(new Headers(), request, env);
  headers.set("Content-Length", "0");
  return new Response(null, { status: 204, headers });
}

function json(payload, status, request, env) {
  const headers = aplicarCors(new Headers(), request, env);
  headers.set("Content-Type", "application/json; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  return new Response(JSON.stringify(payload), { status, headers });
}

function mensagemSegura(erro) {
  if (erro instanceof ProxyError) return erro.message;
  if (erro && erro.name === "AbortError") return "Tempo esgotado ao acessar a origem.";
  if (erro && erro.name === "TimeoutError") return "Tempo esgotado ao acessar a origem.";
  return "Falha ao acessar a origem.";
}

/* ------------------------------------------------------------------ */
/* Download da origem, com redirects validados um a um                 */
/* ------------------------------------------------------------------ */

function headersOrigem(request, env, alvo, { range = false } = {}) {
  const headers = new Headers();
  headers.set("User-Agent", String(env.PROVIDER_USER_AGENT || "").trim() || DEFAULT_USER_AGENT);
  headers.set("Accept", "*/*");
  // Evita gzip/brotli: o corpo é repassado como veio, inclusive em live.
  headers.set("Accept-Encoding", "identity");
  headers.set(
    "Referer",
    String(env.PROVIDER_REFERER || "").trim() || `${alvo.protocol}//${alvo.host}/`
  );
  if (range) {
    const rangeHeader = request.headers.get("Range");
    if (rangeHeader) headers.set("Range", rangeHeader);
  }
  return headers;
}

async function buscarOrigem(alvo, request, env, opcoes = {}) {
  let atual = alvo;
  for (let tentativa = 0; tentativa <= MAX_REDIRECTS; tentativa++) {
    const resposta = await fetch(atual.toString(), {
      method: request.method === "HEAD" ? "HEAD" : "GET",
      headers: headersOrigem(request, env, atual, opcoes),
      redirect: "manual",
    });

    if ([301, 302, 303, 307, 308].includes(resposta.status)) {
      const location = resposta.headers.get("Location");
      if (!location) return { resposta, urlFinal: atual };
      try {
        await resposta.body?.cancel();
      } catch {
        /* corpo já descartado */
      }
      const proximo = new URL(location, atual);
      validarAlvo(proximo.toString(), env);
      atual = proximo;
      continue;
    }

    return { resposta, urlFinal: atual };
  }
  throw new ProxyError("Muitos redirecionamentos.");
}

function respostaErroOrigem(resposta, request, env) {
  const headers = aplicarCors(new Headers(), request, env);
  headers.set("Content-Type", "text/plain; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  headers.set("X-EFTV-Proxy", "erro");
  return new Response(`A origem respondeu HTTP ${resposta.status}.`, {
    status: 502,
    headers,
  });
}

/* ------------------------------------------------------------------ */
/* /api/selftest                                                       */
/* ------------------------------------------------------------------ */

/*
 * Testa o provedor a partir do datacenter Cloudflare que atendeu a
 * requisição. Se a página for aberta no Brasil e o `colo` vier "GRU",
 * o egress é brasileiro — é isso que permite saber se o bloqueio do
 * provedor é geográfico (EUA) ou por datacenter.
 *
 * As URLs ficam em PROVIDER_TEST_URLS (secret do Worker), uma por
 * linha, e nunca são devolvidas na resposta. Se SELFTEST_KEY estiver
 * definida, exige ?key=... para evitar uso por terceiros.
 */
async function selftest(request, env, url) {
  const chave = String(env.SELFTEST_KEY || "").trim();
  if (chave && url.searchParams.get("key") !== chave) {
    return json({ ok: false, error: "Chave invalida." }, 403, request, env);
  }

  const brutos = String(env.PROVIDER_TEST_URLS || env.PROVIDER_PLAYLIST_URL || "")
    .split(/[\r\n,]+/)
    .map((item) => item.trim())
    .filter(Boolean)
    .slice(0, 3);

  if (!brutos.length) {
    return json(
      { ok: false, error: "PROVIDER_TEST_URLS nao configurada." },
      400,
      request,
      env
    );
  }

  const alvos = [];
  let frescos = [];

  for (let indice = 0; indice < brutos.length; indice++) {
    const rotulo = indice === 0 ? "playlist" : `alvo-${indice}`;
    const resultado = await testarUrl(brutos[indice], rotulo, request, env, (valor) =>
      validarAlvo(valor, env)
    );
    alvos.push(resultado.resumo);
    if (indice === 0) frescos = resultado.m3u;
  }

  // Testa 2 streams tirados da própria playlist recém-baixada: são as
  // URLs que o provedor entrega agora, não as do cache local.
  const amostra = frescos.slice(0, 2);
  for (let indice = 0; indice < amostra.length; indice++) {
    const resultado = await testarUrl(
      amostra[indice],
      `stream-fresco-${indice + 1}`,
      request,
      env,
      validarDerivado
    );
    alvos.push(resultado.resumo);
  }

  return json(
    {
      ok: alvos.every((item) => item.ok),
      colo: (request.cf && request.cf.colo) || "",
      pais: (request.cf && request.cf.country) || "",
      alvos,
    },
    200,
    request,
    env
  );
}

/*
 * URLs derivadas da playlist já vieram de um host permitido; aqui basta
 * barrar protocolo estranho e IP privado (proteção contra SSRF).
 */
function validarDerivado(bruto) {
  let alvo;
  try {
    alvo = new URL(String(bruto || "").trim());
  } catch {
    throw new ProxyError("URL derivada invalida.");
  }
  if (!["http:", "https:"].includes(alvo.protocol)) {
    throw new ProxyError("Protocolo derivado invalido.");
  }
  if (hostPrivado(alvo.hostname)) {
    throw new ProxyError("Destino derivado nao permitido.");
  }
  return alvo;
}

async function testarUrl(bruto, rotulo, request, env, validar) {
  try {
    const alvo = validar(bruto);
    const headers = headersOrigem(request, env, alvo, { range: true });
    // Só os primeiros bytes: a playlist tem dezenas de MB.
    if (!headers.has("Range")) headers.set("Range", "bytes=0-65535");

    const resposta = await fetch(alvo.toString(), {
      method: "GET",
      headers,
      redirect: "follow",
    });

    const partes = [];
    let total = 0;
    if (resposta.body) {
      const leitor = resposta.body.getReader();
      while (total < 65536) {
        const { value, done } = await leitor.read();
        if (done) break;
        if (!value) continue;
        partes.push(value);
        total += value.byteLength;
      }
      try {
        await leitor.cancel();
      } catch {
        /* corpo já descartado */
      }
    }

    const bytes = new Uint8Array(total);
    let posicao = 0;
    for (const parte of partes) {
      bytes.set(parte, posicao);
      posicao += parte.byteLength;
    }

    const texto = new TextDecoder("utf-8").decode(bytes);
    const linha = (texto.split(/\r?\n/)[0] || "").trim().slice(0, 120);
    // Nunca devolve nada que pareça uma URL (poderia conter credenciais).
    const primeiraLinha = /:\/\//.test(linha) ? "" : linha;
    const pareceM3U = /^#EXTM3U/i.test(linha);
    const m3u = pareceM3U
      ? texto
          .split(/\r?\n/)
          .map((item) => item.trim())
          .filter((item) => /^https?:\/\//i.test(item))
          .slice(0, 2)
      : [];

    return {
      m3u,
      resumo: {
        rotulo,
        ok: resposta.ok,
        status: resposta.status,
        host: alvo.host,
        esquema: alvo.protocol.replace(":", ""),
        servidor: resposta.headers.get("Server") || "",
        tipo: resposta.headers.get("Content-Type") || "",
        tamanho: resposta.headers.get("Content-Length") || null,
        amostraBytes: bytes.byteLength,
        primeiraLinha,
        pareceM3U,
        pareceNginx: /nginx/i.test(texto.slice(0, 200)),
      },
    };
  } catch (erro) {
    return { m3u: [], resumo: { rotulo, ok: false, erro: mensagemSegura(erro) } };
  }
}

/* ------------------------------------------------------------------ */
/* /api/playlist-remote                                                */
/* ------------------------------------------------------------------ */

async function playlistRemote(request, env, url) {
  const bruto = url.searchParams.get("url");
  if (!bruto) return json({ ok: false, error: "Parametro url ausente." }, 400, request, env);

  const alvo = validarAlvo(bruto, env);
  const { resposta } = await buscarOrigem(alvo, request, env, { range: false });
  if (!resposta.ok) return respostaErroOrigem(resposta, request, env);

  const headers = aplicarCors(new Headers(), request, env);
  headers.set(
    "Content-Type",
    resposta.headers.get("Content-Type") || "audio/x-mpegurl; charset=utf-8"
  );
  headers.set("Cache-Control", "no-store");
  headers.set("X-EFTV-Proxy", "playlist");

  const encoding = (resposta.headers.get("Content-Encoding") || "").toLowerCase();
  if (encoding.includes("gzip") && resposta.body) {
    // Alguns provedores ignoram Accept-Encoding: identity. Descomprime em
    // streaming para não carregar a lista inteira na memória do Worker.
    headers.set("Content-Encoding", "identity");
    return new Response(resposta.body.pipeThrough(new DecompressionStream("gzip")), {
      status: 200,
      headers,
    });
  }

  const tamanho = resposta.headers.get("Content-Length");
  if (tamanho) headers.set("Content-Length", tamanho);
  return new Response(resposta.body, { status: 200, headers });
}

/* ------------------------------------------------------------------ */
/* /api/proxy                                                          */
/* ------------------------------------------------------------------ */

async function proxyStream(request, env, url) {
  const bruto = url.searchParams.get("url");
  if (!bruto) return json({ ok: false, error: "Parametro url ausente." }, 400, request, env);

  const alvo = validarAlvo(bruto, env);
  const { resposta, urlFinal } = await buscarOrigem(alvo, request, env, { range: true });
  if (!resposta.ok && resposta.status !== 206) {
    return respostaErroOrigem(resposta, request, env);
  }

  const ctype = (resposta.headers.get("Content-Type") || "").toLowerCase();
  const caminho = urlFinal.pathname.toLowerCase();
  const hls =
    caminho.endsWith(".m3u8") ||
    caminho.endsWith(".m3u") ||
    ctype.includes("mpegurl") ||
    ctype.includes("x-mpegurl");
  const dash = caminho.endsWith(".mpd") || ctype.includes("dash+xml");

  if (hls || dash) {
    return await respostaManifesto(resposta, urlFinal, request, env, hls ? "hls" : "dash");
  }
  return respostaStream(resposta, request, env);
}

async function respostaManifesto(resposta, urlFinal, request, env, tipo) {
  const bytes = await resposta.arrayBuffer();
  if (bytes.byteLength > MAX_MANIFEST_BYTES) {
    throw new ProxyError("Manifesto muito grande.");
  }
  const texto = new TextDecoder("utf-8").decode(bytes);
  const origemProxy = new URL(request.url).origin;
  const reescrito =
    tipo === "hls"
      ? rewriteHls(texto, urlFinal.toString(), origemProxy, env)
      : rewriteDash(texto, urlFinal.toString(), origemProxy, env);

  const headers = aplicarCors(new Headers(), request, env);
  headers.set(
    "Content-Type",
    tipo === "hls" ? "application/vnd.apple.mpegurl" : "application/dash+xml"
  );
  headers.set("Cache-Control", "no-store");
  headers.set("X-EFTV-Proxy", tipo);
  return new Response(reescrito, { status: 200, headers });
}

function respostaStream(resposta, request, env) {
  const headers = aplicarCors(new Headers(), request, env);
  for (const nome of [
    "Content-Type",
    "Content-Length",
    "Content-Range",
    "Accept-Ranges",
    "ETag",
    "Last-Modified",
  ]) {
    const valor = resposta.headers.get(nome);
    if (valor) headers.set(nome, valor);
  }
  if (!headers.has("Content-Type")) headers.set("Content-Type", "application/octet-stream");
  headers.set("Cache-Control", "no-store");
  headers.set("X-EFTV-Proxy", "stream");

  return new Response(request.method === "HEAD" ? null : resposta.body, {
    status: resposta.status,
    headers,
  });
}

/* ------------------------------------------------------------------ */
/* Reescrita de manifestos                                             */
/* ------------------------------------------------------------------ */

export function montarProxyUrl(origemProxy, alvo, token = "") {
  const url = new URL("/api/proxy", origemProxy);
  url.searchParams.set("url", alvo);
  if (token) url.searchParams.set("token", token);
  return url.toString();
}

function ehUrlProxy(valor) {
  return /\/api\/proxy\?/i.test(String(valor || ""));
}

function proxificar(uri, base, origemProxy, token) {
  const limpo = String(uri || "").trim();
  if (!limpo || /^(data:|blob:|skd:|urn:|#)/i.test(limpo)) return uri;
  let absoluto;
  try {
    absoluto = new URL(limpo, base).toString();
  } catch {
    return uri;
  }
  if (ehUrlProxy(absoluto)) return absoluto;
  return montarProxyUrl(origemProxy, absoluto, token);
}

export function rewriteHls(texto, baseUrl, origemProxy, env = {}) {
  const base = new URL(baseUrl);
  const token = String(env.PROXY_TOKEN || "").trim();

  return String(texto || "")
    .split(/\r?\n/)
    .map((linha) => {
      if (linha.trimStart().startsWith("#")) {
        return linha.replace(/(URI\s*=\s*)(["'])(.*?)\2/gi, (original, prefixo, aspas, uri) => {
          const novo = proxificar(uri, base, origemProxy, token);
          if (novo === uri) return original;
          return prefixo + aspas + novo + aspas;
        });
      }
      if (!linha.trim()) return linha;
      return proxificar(linha, base, origemProxy, token);
    })
    .join("\n");
}

function escaparXml(valor) {
  return String(valor || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function rewriteDash(texto, baseUrl, origemProxy, env = {}) {
  const base = new URL(baseUrl);
  const token = String(env.PROXY_TOKEN || "").trim();

  let saida = String(texto || "").replace(
    /<BaseURL(\s[^>]*)?>([^<]*)<\/BaseURL>/gi,
    (original, atributos, uri) => {
      const limpo = String(uri || "").trim();
      if (!limpo) return original;
      const novo = proxificar(limpo, base, origemProxy, token);
      return `<BaseURL${atributos || ""}>${escaparXml(novo)}</BaseURL>`;
    }
  );

  saida = saida.replace(
    /\b(media|initialization|sourceURL)\s*=\s*(["'])(.*?)\2/gi,
    (original, atributo, aspas, uri) => {
      const limpo = String(uri || "").trim();
      if (!limpo) return original;
      const novo = proxificar(limpo, base, origemProxy, token);
      if (novo === uri) return original;
      return `${atributo}=${aspas}${escaparXml(novo)}${aspas}`;
    }
  );

  return saida;
}
