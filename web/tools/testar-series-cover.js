/* Testes do módulo de capas de série (sem dependências).
   Rode na raiz do repositório:
     node web/tools/testar-series-cover.js
*/
"use strict";

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const assert = require("assert");

const arquivo = path.join(__dirname, "..", "app", "assets", "js", "series-cover.js");
const codigo = fs.readFileSync(arquivo, "utf8");

function criarLocalStorage() {
  const memoria = new Map();
  return {
    getItem: (chave) => (memoria.has(chave) ? memoria.get(chave) : null),
    setItem: (chave, valor) => memoria.set(chave, String(valor)),
    removeItem: (chave) => memoria.delete(chave),
    _memoria: memoria,
  };
}

function resposta(dados, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => dados,
  };
}

function criarFetchMock(rotas) {
  const chamadas = [];
  const fetch = async (url) => {
    chamadas.push(String(url));
    for (const rota of rotas) {
      if (rota.quando(String(url))) {
        return rota.responder(String(url), chamadas);
      }
    }
    throw new Error("URL não mockada: " + url);
  };
  fetch.chamadas = chamadas;
  fetch.contar = (trecho) => chamadas.filter((url) => url.includes(trecho)).length;
  return fetch;
}

function criarAmbiente(fetchMock, opcoes = {}) {
  const localStorage = criarLocalStorage();
  const window = {
    EFTV_CONFIG: { API_URL: opcoes.apiUrl === undefined ? "https://api.exemplo" : opcoes.apiUrl },
    EFTV_PLAYLIST: opcoes.playlist || null,
  };
  const contexto = {
    window,
    localStorage,
    fetch: fetchMock,
    setTimeout,
    clearTimeout,
    console,
    URL,
    encodeURIComponent,
    decodeURIComponent,
    AbortController,
  };
  vm.createContext(contexto);
  vm.runInContext(codigo, contexto, { filename: arquivo });
  return { api: window.EFTV_SERIES_COVER, localStorage, fetch: fetchMock };
}

function teste(nome, fn) {
  try {
    fn();
    console.log("ok - " + nome);
  } catch (erro) {
    console.error("FALHOU - " + nome);
    console.error(erro);
    process.exitCode = 1;
  }
}

async function testeAsync(nome, fn) {
  try {
    await fn();
    console.log("ok - " + nome);
  } catch (erro) {
    console.error("FALHOU - " + nome);
    console.error(erro);
    process.exitCode = 1;
  }
}

(async () => {
  teste("normaliza acentos, caixa e pontuação", () => {
    const { api } = criarAmbiente(criarFetchMock([]));
    assert.strictEqual(api.normalize("  Wandinha  "), "wandinha");
    assert.strictEqual(api.normalize("Round 6: O Desafio"), "round 6 o desafio");
    assert.strictEqual(api.normalize("Série — Ação"), "serie acao");
  });

  teste("pontua igual ao Android", () => {
    const { api } = criarAmbiente(criarFetchMock([]));
    assert.strictEqual(api.score("round 6", "round 6"), 100);
    assert.strictEqual(api.score("round 6", "round 6 o desafio"), 90);
    assert.strictEqual(api.score("round 6 o desafio", "round 6"), 80);
    assert.strictEqual(api.score("011ze", "o11ce"), 20);
  });

  teste("TVMaze aceita resultado único e rejeita casamento fraco", () => {
    const { api } = criarAmbiente(criarFetchMock([]));
    const unico = [{ show: { name: "Wednesday", image: { original: "https://tvmaze/capa.jpg" } } }];
    assert.strictEqual(api.parseTvmaze(unico, "Wandinha"), "https://tvmaze/capa.jpg");

    const varios = [
      { show: { name: "Programa Holandes", image: { original: "https://tvmaze/a.jpg" } } },
      { show: { name: "Outra Serie", image: { original: "https://tvmaze/b.jpg" } } },
    ];
    assert.strictEqual(api.parseTvmaze(varios, "Round 6"), null);
  });

  teste("ignora imagem que não é HTTPS", () => {
    const { api } = criarAmbiente(criarFetchMock([]));
    const payload = [{ show: { name: "Round 6", image: { original: "http://inseguro/a.jpg" } } }];
    assert.strictEqual(api.parseTvmaze(payload, "Round 6"), null);
  });

  await testeAsync("busca no backend e guarda no cache", async () => {
    const fetch = criarFetchMock([
      {
        quando: (url) => url.includes("/app/series-cover"),
        responder: () => resposta({ cover_url: "https://cdn/capa.jpg" }),
      },
    ]);
    const { api, localStorage } = criarAmbiente(fetch);

    assert.strictEqual(await api.fetch("Round 6"), "https://cdn/capa.jpg");
    assert.strictEqual(await api.fetch("round 6"), "https://cdn/capa.jpg");
    assert.strictEqual(fetch.contar("/app/series-cover"), 1);
    assert.strictEqual(
      localStorage.getItem("eftv:series-cover:v2:round 6"),
      "https://cdn/capa.jpg",
    );
  });

  await testeAsync("cai para o TVMaze quando o backend falha", async () => {
    const fetch = criarFetchMock([
      {
        quando: (url) => url.includes("/app/series-cover"),
        responder: () => {
          throw new Error("backend fora");
        },
      },
      {
        quando: (url) => url.includes("api.tvmaze.com"),
        responder: () =>
          resposta([
            { show: { name: "Wednesday", image: { original: "https://tvmaze/capa.jpg" } } },
          ]),
      },
    ]);
    const { api } = criarAmbiente(fetch);

    assert.strictEqual(await api.fetch("Wandinha"), "https://tvmaze/capa.jpg");
    assert.strictEqual(fetch.contar("/app/series-cover"), 1);
    assert.strictEqual(fetch.contar("api.tvmaze.com"), 1);
  });

  await testeAsync("respeita 'sem capa' do backend sem repetir no TVMaze", async () => {
    const fetch = criarFetchMock([
      {
        quando: (url) => url.includes("/app/series-cover"),
        responder: () => resposta({ cover_url: null }),
      },
    ]);
    const { api } = criarAmbiente(fetch);

    assert.strictEqual(await api.fetch("Série Inexistente"), null);
    assert.strictEqual(fetch.contar("api.tvmaze.com"), 0);
  });

  teste("extrai o título de cards agrupados e de episódios", () => {
    const playlist = {
      parseSeries: (nome) => (nome.includes("— T") ? { title: "Round 6" } : null),
    };
    const { api } = criarAmbiente(criarFetchMock([]), { playlist });

    assert.strictEqual(api.titleOf({ tipo: "serie", nome: "Round 6", episodios: [{}] }), "Round 6");
    assert.strictEqual(
      api.titleOf({ tipo: "serie", nome: "Round 6 — T1 E2" }),
      "Round 6",
    );
    assert.strictEqual(api.titleOf({ tipo: "filme", nome: "Matrix" }), null);
  });

  if (process.exitCode) {
    console.error("\nAlguns testes falharam.");
  } else {
    console.log("\nTodos os testes passaram.");
  }
})();
