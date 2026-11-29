import test from "node:test";
import assert from "node:assert/strict";

import worker, {
  corsHeaders,
  hostPermitido,
  montarProxyUrl,
  origemPermitida,
  parseList,
  rewriteDash,
  rewriteHls,
  validarAlvo,
} from "../src/index.js";

const ENV = {
  ALLOWED_HOSTS: "rtv30t.com,cdn.example.com",
  ALLOWED_ORIGINS: "https://evertonfagundes.github.io",
  PROVIDER_USER_AGENT: "VLC/3.0.20 LibVLC/3.0.20",
  PROXY_TOKEN: "",
};
const PROXY = "https://proxy.example.workers.dev";
const BASE = "http://rtv30t.com/live/usuario/senha/index.m3u8";

test("parseList ignora espaços e itens vazios", () => {
  assert.deepEqual(parseList(" a.com, ,b.com "), ["a.com", "b.com"]);
  assert.deepEqual(parseList(""), []);
});

test("hostPermitido aceita domínio e subdomínio, mas não sufixo falso", () => {
  assert.equal(hostPermitido("rtv30t.com", ENV), true);
  assert.equal(hostPermitido("cdn.rtv30t.com", ENV), true);
  assert.equal(hostPermitido("cdn.example.com", ENV), true);
  assert.equal(hostPermitido("evilrtv30t.com", ENV), false);
  assert.equal(hostPermitido("example.com", ENV), false);
  assert.equal(hostPermitido("rtv30t.com", {}), false);
});

test("validarAlvo bloqueia loopback, IP privado, protocolo e host fora da lista", () => {
  assert.throws(() => validarAlvo("http://localhost/get.php", ENV), /Destino/);
  assert.throws(() => validarAlvo("http://127.0.0.1/get.php", ENV), /Destino/);
  assert.throws(() => validarAlvo("http://192.168.0.2/get.php", ENV), /Destino/);
  assert.throws(() => validarAlvo("ftp://rtv30t.com/get.php", ENV), /http/);
  assert.throws(() => validarAlvo("http://rtv30t.com.evil.example/get.php", ENV), /Destino/);
  assert.throws(() => validarAlvo("http://user:pass@rtv30t.com/get.php", ENV), /Destino/);

  const alvo = validarAlvo("http://rtv30t.com/get.php?username=u&password=p&type=m3u_plus", ENV);
  assert.equal(alvo.hostname, "rtv30t.com");
  assert.equal(alvo.searchParams.get("type"), "m3u_plus");
});

test("corsHeaders libera somente a origem configurada", () => {
  const permitida = new Request("https://proxy.example/api/status", {
    headers: { Origin: "https://evertonfagundes.github.io" },
  });
  assert.equal(
    corsHeaders(permitida, ENV)["Access-Control-Allow-Origin"],
    "https://evertonfagundes.github.io"
  );

  const recusada = new Request("https://proxy.example/api/status", {
    headers: { Origin: "https://site-malicioso.example" },
  });
  assert.equal(corsHeaders(recusada, ENV)["Access-Control-Allow-Origin"], undefined);
  assert.equal(origemPermitida(recusada, ENV), false);
});

test("montarProxyUrl codifica a URL e inclui token opcional", () => {
  const url = new URL(montarProxyUrl(PROXY, BASE, "segredo"));
  assert.equal(url.origin + url.pathname, PROXY + "/api/proxy");
  assert.equal(url.searchParams.get("url"), BASE);
  assert.equal(url.searchParams.get("token"), "segredo");
});

test("rewriteHls reescreve segmentos relativos, absolutos e atributos URI", () => {
  const texto = [
    "#EXTM3U",
    "#EXT-X-KEY:METHOD=AES-128,URI=\"chave.bin\"",
    "#EXT-X-MAP:URI=\"init.mp4\"",
    "#EXTINF:6.0,",
    "/live/usuario/senha/1.ts",
    "#EXTINF:6.0,",
    "https://cdn.example.com/2.ts?token=abc",
    "#EXT-X-STREAM-INF:BANDWIDTH=800000",
    "720p/index.m3u8",
  ].join("\n");

  const saida = rewriteHls(texto, BASE, PROXY, ENV);

  assert.match(
    saida,
    /URI="https:\/\/proxy\.example\.workers\.dev\/api\/proxy\?url=http%3A%2F%2Frtv30t\.com%2Flive%2Fusuario%2Fsenha%2Fchave\.bin"/
  );
  assert.match(
    saida,
    /URI="https:\/\/proxy\.example\.workers\.dev\/api\/proxy\?url=http%3A%2F%2Frtv30t\.com%2Flive%2Fusuario%2Fsenha%2Finit\.mp4"/
  );
  assert.match(
    saida,
    /https:\/\/proxy\.example\.workers\.dev\/api\/proxy\?url=http%3A%2F%2Frtv30t\.com%2Flive%2Fusuario%2Fsenha%2F1\.ts/
  );
  assert.match(
    saida,
    /https:\/\/proxy\.example\.workers\.dev\/api\/proxy\?url=https%3A%2F%2Fcdn\.example\.com%2F2\.ts%3Ftoken%3Dabc/
  );
  assert.match(
    saida,
    /https:\/\/proxy\.example\.workers\.dev\/api\/proxy\?url=http%3A%2F%2Frtv30t\.com%2Flive%2Fusuario%2Fsenha%2F720p%2Findex\.m3u8/
  );
});

test("rewriteHls preserva data URI e não duplica URL já proxificada", () => {
  const texto = [
    "#EXTM3U",
    "#EXT-X-KEY:METHOD=AES-128,URI=\"data:text/plain;base64,YWJj\"",
    `${PROXY}/api/proxy?url=http%3A%2F%2Frtv30t.com%2Flive%2F1.ts`,
  ].join("\n");
  const saida = rewriteHls(texto, BASE, PROXY, ENV);
  assert.match(saida, /data:text\/plain;base64,YWJj/);
  assert.equal((saida.match(/\/api\/proxy\?/g) || []).length, 1);
});

test("/api/status responde ok e com CORS para a origem permitida", async () => {
  const request = new Request("https://proxy.example/api/status", {
    headers: { Origin: "https://evertonfagundes.github.io" },
  });
  const resposta = await worker.fetch(request, ENV);
  assert.equal(resposta.status, 200);
  assert.equal(
    resposta.headers.get("access-control-allow-origin"),
    "https://evertonfagundes.github.io"
  );
  const corpo = await resposta.json();
  assert.equal(corpo.ok, true);
  assert.equal(corpo.modo, "proxy");
});

test("/api/status recusa origem não permitida", async () => {
  const request = new Request("https://proxy.example/api/status", {
    headers: { Origin: "https://site-malicioso.example" },
  });
  const resposta = await worker.fetch(request, ENV);
  assert.equal(resposta.status, 403);
});

test("/api/proxy reescreve o manifesto HLS devolvido pela origem", async (t) => {
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });
  globalThis.fetch = async (url) => {
    assert.equal(String(url), "http://rtv30t.com/live/usuario/senha/index.m3u8");
    return new Response("#EXTM3U\n#EXTINF:6,\n1.ts\n", {
      status: 200,
      headers: { "Content-Type": "application/vnd.apple.mpegurl" },
    });
  };

  const alvo = encodeURIComponent("http://rtv30t.com/live/usuario/senha/index.m3u8");
  const request = new Request(`https://proxy.example/api/proxy?url=${alvo}`, {
    headers: { Origin: "https://evertonfagundes.github.io" },
  });
  const resposta = await worker.fetch(request, ENV);
  const texto = await resposta.text();

  assert.equal(resposta.status, 200);
  assert.equal(resposta.headers.get("content-type"), "application/vnd.apple.mpegurl");
  assert.match(
    texto,
    /https:\/\/proxy\.example\/api\/proxy\?url=http%3A%2F%2Frtv30t\.com%2Flive%2Fusuario%2Fsenha%2F1\.ts/
  );
});

test("/api/playlist-remote repassa a M3U sem expor a URL", async (t) => {
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });
  globalThis.fetch = async () =>
    new Response("#EXTM3U\n#EXTINF:-1,Canal\nhttp://rtv30t.com/live/1.ts\n", {
      status: 200,
      headers: { "Content-Type": "audio/x-mpegurl" },
    });

  const alvo = encodeURIComponent("http://rtv30t.com/get.php?username=u&password=p&type=m3u_plus");
  const request = new Request(`https://proxy.example/api/playlist-remote?url=${alvo}`, {
    headers: { Origin: "https://evertonfagundes.github.io" },
  });
  const resposta = await worker.fetch(request, ENV);
  const texto = await resposta.text();

  assert.equal(resposta.status, 200);
  assert.match(texto, /^#EXTM3U/);
  assert.equal(resposta.headers.get("x-eftv-proxy"), "playlist");
});

test("/api/selftest exige PROVIDER_TEST_URLS configurada", async () => {
  const request = new Request("https://proxy.example/api/selftest");
  const resposta = await worker.fetch(request, ENV);

  assert.equal(resposta.status, 400);
  const dados = await resposta.json();
  assert.equal(dados.ok, false);
  assert.match(dados.error, /PROVIDER_TEST_URLS/);
});

test("/api/selftest exige a chave quando SELFTEST_KEY está definida", async () => {
  const request = new Request("https://proxy.example/api/selftest");
  const resposta = await worker.fetch(request, {
    ...ENV,
    PROVIDER_TEST_URLS: "http://rtv30t.com/get.php?type=m3u_plus",
    SELFTEST_KEY: "segredo",
  });

  assert.equal(resposta.status, 403);
  const dados = await resposta.json();
  assert.equal(dados.ok, false);
});

test("/api/selftest relata bloqueio do provedor sem expor a URL", async (t) => {
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });
  const playlist = "http://rtv30t.com/get.php?username=u&password=p&type=m3u_plus";
  globalThis.fetch = async (url) => {
    assert.equal(String(url), playlist);
    return new Response("<html><body>Welcome to nginx!</body></html>", {
      status: 200,
      headers: { "Content-Type": "text/html", Server: "nginx" },
    });
  };

  const request = new Request("https://proxy.example/api/selftest?key=segredo");
  const resposta = await worker.fetch(request, {
    ...ENV,
    PROVIDER_TEST_URLS: playlist,
    SELFTEST_KEY: "segredo",
  });
  const dados = await resposta.json();

  assert.equal(resposta.status, 200);
  assert.equal(dados.ok, true);
  assert.equal(dados.alvos.length, 1);
  assert.equal(dados.alvos[0].rotulo, "playlist");
  assert.equal(dados.alvos[0].status, 200);
  assert.equal(dados.alvos[0].servidor, "nginx");
  assert.equal(dados.alvos[0].pareceM3U, false);
  assert.equal(dados.alvos[0].pareceNginx, true);
  assert.doesNotMatch(JSON.stringify(dados), /password=p/);
});

test("/api/selftest identifica M3U e stream na mesma chamada", async (t) => {
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });
  globalThis.fetch = async (url) => {
    const alvo = String(url);
    if (alvo.includes("get.php")) {
      return new Response("#EXTM3U\n#EXTINF:-1,Canal\nhttp://rtv30t.com/live/1.ts\n", {
        status: 200,
        headers: { "Content-Type": "audio/x-mpegurl" },
      });
    }
    return new Response(new Uint8Array([0x47, 0x40, 0x11, 0x10]), {
      status: 206,
      headers: { "Content-Type": "video/mp2t" },
    });
  };

  const request = new Request("https://proxy.example/api/selftest");
  const resposta = await worker.fetch(request, {
    ...ENV,
    PROVIDER_TEST_URLS:
      "http://rtv30t.com/get.php?type=m3u_plus\nhttp://rtv30t.com/live/u/p/1.ts",
  });
  const dados = await resposta.json();

  assert.equal(dados.alvos.length, 3);
  assert.equal(dados.alvos[0].pareceM3U, true);
  assert.equal(dados.alvos[0].primeiraLinha, "#EXTM3U");
  assert.equal(dados.alvos[1].rotulo, "alvo-1");
  assert.equal(dados.alvos[1].status, 206);
  assert.equal(dados.alvos[1].tipo, "video/mp2t");
  assert.equal(dados.alvos[2].rotulo, "stream-fresco-1");
  assert.equal(dados.alvos[2].ok, true);
});

test("rewriteDash reescreve BaseURL e atributos de segmento", () => {
  const mpd = [
    '<MPD><BaseURL>http://rtv30t.com/vod/</BaseURL>',
    '<SegmentTemplate media="seg-$Number$.m4s" initialization="init.mp4"/>',
    "</MPD>",
  ].join("");
  const saida = rewriteDash(mpd, "http://rtv30t.com/vod/manifest.mpd", PROXY, ENV);

  assert.match(
    saida,
    /<BaseURL>https:\/\/proxy\.example\.workers\.dev\/api\/proxy\?url=http%3A%2F%2Frtv30t\.com%2Fvod%2F<\/BaseURL>/
  );
  assert.match(
    saida,
    /media="https:\/\/proxy\.example\.workers\.dev\/api\/proxy\?url=http%3A%2F%2Frtv30t\.com%2Fvod%2Fseg-%24Number%24\.m4s"/
  );
  assert.match(
    saida,
    /initialization="https:\/\/proxy\.example\.workers\.dev\/api\/proxy\?url=http%3A%2F%2Frtv30t\.com%2Fvod%2Finit\.mp4"/
  );
});
