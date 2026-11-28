/* Testes do módulo de metadados (sem dependências).
   Rode na raiz do repositório:
     node web/tools/testar-metadados.js
*/
"use strict";

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const assert = require("assert");

const arquivo = path.join(__dirname, "..", "app", "assets", "js", "metadata.js");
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

function criarAmbiente(fetchMock) {
  const localStorage = criarLocalStorage();
  const contexto = {
    window: {},
    localStorage,
    fetch: fetchMock,
    setTimeout,
    clearTimeout,
    console,
    URL,
    encodeURIComponent,
    decodeURIComponent,
  };
  vm.createContext(contexto);
  vm.runInContext(codigo, contexto, { filename: arquivo });
  return {
    api: contexto.window.EFTV_METADATA,
    localStorage,
    fetch: fetchMock,
  };
}

function resposta(dados, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(dados),
    json: async () => dados,
  };
}

function parametros(url) {
  return new URL(url).searchParams;
}

function criarFetchMock(rotas) {
  const chamadas = [];
  const fetch = async (url) => {
    chamadas.push(String(url));
    for (const rota of rotas) {
      if (rota.quando(url)) {
        return rota.responder(url, chamadas);
      }
    }
    throw new Error("URL não mockada: " + url);
  };
  fetch.chamadas = chamadas;
  fetch.contar = (trecho) => chamadas.filter((url) => url.includes(trecho)).length;
  return fetch;
}

function entidade(opcoes) {
  return {
    labels: opcoes.labels || {},
    descriptions: opcoes.descriptions || {},
    aliases: opcoes.aliases || {},
    claims: opcoes.claims || {},
    sitelinks: opcoes.sitelinks || {},
  };
}

function claimId(ids) {
  return ids.map((id) => ({
    mainsnak: { datavalue: { value: { id } } },
  }));
}

function claimTime(ano) {
  return [
    {
      mainsnak: {
        datavalue: { value: { time: `+${ano}-01-01T00:00:00Z` } },
      },
    },
  ];
}

function claimQuantidade(quantidade, unidade) {
  return [
    {
      mainsnak: {
        datavalue: {
          value: {
            amount: `+${quantidade}`,
            unit: unidade || "http://www.wikidata.org/entity/Q7727",
          },
        },
      },
    },
  ];
}

function claimTexto(valor) {
  return [{ mainsnak: { datavalue: { value: valor } } }];
}

function rotaWikidata(entidades, buscas) {
  return {
    quando: (url) => url.includes("wikidata.org/w/api.php"),
    responder: (url) => {
      const params = parametros(url);
      const action = params.get("action");
      if (action === "wbsearchentities") {
        const termo = params.get("search") || "";
        const idioma = params.get("language") || "";
        return resposta({
          search: (buscas[termo] && buscas[termo][idioma]) || [],
        });
      }
      if (action === "wbgetentities") {
        const ids = (params.get("ids") || "").split("|").filter(Boolean);
        const props = params.get("props") || "";
        const entities = {};
        ids.forEach((id) => {
          const dados = entidades[id];
          if (!dados) {
            entities[id] = { id };
            return;
          }
          if (props.includes("labels") && !props.includes("claims")) {
            entities[id] = { id, labels: dados.labels || {} };
            return;
          }
          entities[id] = {
            id,
            labels: dados.labels || {},
            descriptions: dados.descriptions || {},
            aliases: dados.aliases || {},
            claims: dados.claims || {},
            sitelinks: dados.sitelinks || {},
          };
        });
        return resposta({ entities });
      }
      return resposta({});
    },
  };
}

function rotaWikipedia(extratos, buscas) {
  return {
    quando: (url) => url.includes("wikipedia.org/w/api.php"),
    responder: (url) => {
      const params = parametros(url);
      const action = params.get("action");
      const prop = params.get("prop") || "";
      if (action === "query" && prop.includes("extracts") && params.get("titles")) {
        const titulo = params.get("titles");
        const dados = extratos[titulo] || {};
        return resposta({
          query: {
            pages: {
              1: {
                title: titulo,
                extract: dados.extract || "",
                fullurl: dados.fullurl || "",
                thumbnail: dados.thumbnail,
              },
            },
          },
        });
      }
      if (action === "query" && params.get("generator") === "search") {
        const consulta = params.get("gsrsearch") || "";
        const paginas = {};
        (buscas[consulta] || []).forEach((pagina, indice) => {
          paginas[String(indice + 1)] = pagina;
        });
        return resposta({ query: { pages: paginas } });
      }
      return resposta({ query: { pages: {} } });
    },
  };
}

function rotaTvmaze(buscas, shows) {
  return {
    quando: (url) => url.includes("api.tvmaze.com"),
    responder: (url) => {
      if (url.includes("/search/shows")) {
        const termo = parametros(url).get("q") || "";
        return resposta(buscas[termo] || []);
      }
      const encontrado = url.match(/\/shows\/(\d+)/);
      if (encontrado) return resposta(shows[encontrado[1]] || {});
      return resposta({});
    },
  };
}

const TESTES = [];
function teste(nome, fn) {
  TESTES.push({ nome, fn });
}

// ---------------------------------------------------------------------------
// Limpeza de títulos
// ---------------------------------------------------------------------------

teste("remove prefixos de provedor/gênero e extrai o ano", () => {
  const { api } = criarAmbiente(async () => resposta({}));

  const matrix = api.limparTitulo("Filmes | Ação: Matrix (1999) [4K]");
  assert.strictEqual(matrix.titulo, "Matrix");
  assert.strictEqual(matrix.ano, 1999);

  const serie = api.limparTitulo("Séries | Drama: Breaking Bad S01E01", "Séries | Drama");
  assert.strictEqual(serie.titulo, "Breaking Bad");
  assert.strictEqual(serie.ano, 0);

  const grupo = api.limparTitulo("Ação: Matrix", "Filmes | Ação");
  assert.strictEqual(grupo.titulo, "Matrix");
});

teste("preserva anos que fazem parte do título", () => {
  const { api } = criarAmbiente(async () => resposta({}));

  const blade = api.limparTitulo("Blade Runner 2049 (2017)");
  assert.strictEqual(blade.titulo, "Blade Runner 2049");
  assert.strictEqual(blade.ano, 2017);

  assert.strictEqual(api.limparTitulo("2012 (2009)").titulo, "2012");
  assert.strictEqual(api.limparTitulo("2012 (2009)").ano, 2009);
  assert.strictEqual(api.limparTitulo("1984 (1984)").titulo, "1984");
  assert.strictEqual(api.limparTitulo("1917").titulo, "1917");
  assert.strictEqual(api.limparTitulo("2001: A Space Odyssey").titulo, "2001: A Space Odyssey");
});

teste("separa ano solto no fim sem apagar o título", () => {
  const { api } = criarAmbiente(async () => resposta({}));

  const matrix = api.limparTitulo("Matrix 1999");
  assert.strictEqual(matrix.titulo, "Matrix 1999");
  assert.strictEqual(matrix.tituloSemAno, "Matrix");
  assert.strictEqual(matrix.ano, 1999);

  const stranger = api.limparTitulo("Stranger Things 2016");
  assert.strictEqual(stranger.tituloSemAno, "Stranger Things");
  assert.strictEqual(stranger.ano, 2016);
});

teste("remove tags de qualidade, idioma e episódio", () => {
  const { api } = criarAmbiente(async () => resposta({}));

  assert.strictEqual(
    api.limparTitulo("Stranger Things (2016) [Dublado] [1080p]").titulo,
    "Stranger Things"
  );
  assert.strictEqual(
    api.limparTitulo("The Walking Dead — T1 E1 · Days Gone Bye").titulo,
    "The Walking Dead"
  );
  assert.strictEqual(
    api.limparTitulo("The Walking Dead S01E01 Days Gone Bye").titulo,
    "The Walking Dead"
  );
  assert.strictEqual(
    api.limparTitulo("Breaking Bad Temporada 1 Episódio 1").titulo,
    "Breaking Bad"
  );
});

// ---------------------------------------------------------------------------
// Filme: Wikidata + Wikipédia
// ---------------------------------------------------------------------------

function ambienteMatrix() {
  const entidades = {
    Q1: entidade({
      labels: {
        pt: { language: "pt", value: "Matrix" },
        en: { language: "en", value: "The Matrix" },
      },
      descriptions: {
        pt: { language: "pt", value: "filme de 1999 dirigido por Lana e Lilly Wachowski" },
        en: { language: "en", value: "1999 science fiction film" },
      },
      claims: {
        P31: claimId(["Q11424"]),
        P577: claimTime(1999),
        P161: claimId(["Q10", "Q11"]),
        P136: claimId(["Q20"]),
        P57: claimId(["Q30", "Q31"]),
        P58: claimId(["Q32"]),
        P495: claimId(["Q40"]),
        P364: claimId(["Q41"]),
        P2047: claimQuantidade(136),
        P18: claimTexto("The Matrix poster.jpg"),
        P345: claimTexto("tt0133093"),
      },
      sitelinks: {
        ptwiki: { title: "The Matrix" },
        enwiki: { title: "The Matrix" },
      },
    }),
    Q2: entidade({
      labels: { pt: { value: "Matrix" }, en: { value: "Matrix" } },
      descriptions: {
        pt: { value: "franquia de ficção científica" },
        en: { value: "science fiction media franchise" },
      },
      claims: { P31: claimId(["Q13014087"]) },
    }),
    Q3: entidade({
      labels: { pt: { value: "Matrix" }, en: { value: "Matrix" } },
      descriptions: { pt: { value: "typeface" }, en: { value: "typeface" } },
      claims: { P31: claimId(["Q44337"]) },
    }),
  };

  const rotulos = {
    Q10: { labels: { pt: { value: "Keanu Reeves" }, en: { value: "Keanu Reeves" } } },
    Q11: { labels: { pt: { value: "Carrie-Anne Moss" }, en: { value: "Carrie-Anne Moss" } } },
    Q20: { labels: { pt: { value: "Ação" }, en: { value: "Action" } } },
    Q30: { labels: { pt: { value: "Lana Wachowski" }, en: { value: "Lana Wachowski" } } },
    Q31: { labels: { pt: { value: "Lilly Wachowski" }, en: { value: "Lilly Wachowski" } } },
    Q32: { labels: { pt: { value: "Lilly Wachowski" }, en: { value: "Lilly Wachowski" } } },
    Q40: { labels: { pt: { value: "Estados Unidos" }, en: { value: "United States" } } },
    Q41: { labels: { pt: { value: "inglês" }, en: { value: "English" } } },
  };

  const buscas = {
    Matrix: {
      pt: [
        { id: "Q1", label: "Matrix", description: "filme de 1999" },
        { id: "Q2", label: "Matrix", description: "franquia de ficção científica" },
        { id: "Q3", label: "Matrix", description: "typeface" },
      ],
      en: [
        { id: "Q1", label: "The Matrix", description: "1999 film" },
        { id: "Q2", label: "Matrix", description: "media franchise" },
      ],
    },
  };

  const extratos = {
    "The Matrix": {
      extract:
        "The Matrix é um filme australo-estadunidense de 1999, dos gêneros ação e ficção científica, dirigido por Lana e Lilly Wachowski.",
      fullurl: "https://pt.wikipedia.org/wiki/The_Matrix",
    },
  };

  const fetch = criarFetchMock([
    rotaWikidata({ ...entidades, ...rotulos }, buscas),
    rotaWikipedia(extratos, {}),
    rotaTvmaze({}, {}),
  ]);

  return { ...criarAmbiente(fetch), fetch };
}

teste("busca filme no Wikidata e mescla sinopse, elenco, direção e ficha", async () => {
  const { api, fetch } = ambienteMatrix();

  const meta = await api.buscar({
    nome: "Filmes | Ação: Matrix (1999) [4K]",
    grupo: "Filmes | Ação",
    tipo: "filme",
  });

  assert.strictEqual(meta.ano, 1999);
  assert.ok(meta.sinopse.includes("The Matrix é um filme"));
  assert.deepStrictEqual([...meta.elenco], ["Keanu Reeves", "Carrie-Anne Moss"]);
  assert.deepStrictEqual([...meta.generos], ["Ação"]);
  assert.ok(meta.diretor.includes("Lana Wachowski"));
  assert.ok(meta.diretor.includes("Lilly Wachowski"));
  assert.ok(meta.roteiro.includes("Lilly Wachowski"));
  assert.strictEqual(meta.duracao, 136);
  assert.strictEqual(meta.pais, "Estados Unidos");
  assert.strictEqual(meta.idioma, "inglês");
  assert.ok(meta.poster.includes("The_Matrix_poster.jpg"));
  assert.ok(meta.link.includes("pt.wikipedia.org/wiki/The_Matrix"));
  assert.ok(meta.fonte.includes("Wikidata"));
  assert.ok(meta.fonte.includes("Wikipédia"));

  const buscas = fetch.chamadas
    .filter((url) => url.includes("wbsearchentities"))
    .map((url) => parametros(url).get("search"));
  assert.ok(buscas.includes("Matrix"), "deve buscar pelo título limpo");
  assert.ok(!buscas.some((termo) => termo.includes("Ação:")), "não deve buscar com prefixo");
});

teste("desempata filmes homônimos pelo ano", async () => {
  const entidades = {
    Q1: entidade({
      labels: { pt: { value: "Duna" }, en: { value: "Dune" } },
      descriptions: {
        pt: { value: "filme de 1984 dirigido por David Lynch" },
        en: { value: "1984 film" },
      },
      claims: { P31: claimId(["Q11424"]), P577: claimTime(1984) },
    }),
    Q2: entidade({
      labels: { pt: { value: "Duna" }, en: { value: "Dune" } },
      descriptions: {
        pt: { value: "filme de 2021 dirigido por Denis Villeneuve" },
        en: { value: "2021 film" },
      },
      claims: { P31: claimId(["Q11424"]), P577: claimTime(2021) },
    }),
  };
  const buscas = {
    Duna: {
      pt: [
        { id: "Q1", label: "Duna", description: "filme de 1984" },
        { id: "Q2", label: "Duna", description: "filme de 2021" },
      ],
      en: [
        { id: "Q1", label: "Dune", description: "1984 film" },
        { id: "Q2", label: "Dune", description: "2021 film" },
      ],
    },
  };
  const fetch = criarFetchMock([
    rotaWikidata(entidades, buscas),
    rotaWikipedia({}, {}),
    rotaTvmaze({}, {}),
  ]);
  const { api } = criarAmbiente(fetch);

  const meta = await api.buscar({ nome: "Duna (2021)", tipo: "filme" });
  assert.strictEqual(meta.ano, 2021);
  assert.ok(meta.fonte.includes("Wikidata"));
});

// ---------------------------------------------------------------------------
// Série: Wikidata + TVMaze
// ---------------------------------------------------------------------------

function ambienteBreakingBad() {
  const entidades = {
    Q1079: entidade({
      labels: {
        pt: { value: "Breaking Bad" },
        en: { value: "Breaking Bad" },
      },
      descriptions: {
        pt: { value: "série de televisão norte-americana" },
        en: { value: "American television series" },
      },
      claims: {
        P31: claimId(["Q5398426"]),
        P580: claimTime(2008),
        P161: claimId(["Q100", "Q101"]),
        P136: claimId(["Q102"]),
        P57: claimId(["Q103"]),
        P495: claimId(["Q104"]),
        P364: claimId(["Q105"]),
        P449: claimId(["Q106"]),
        P2437: claimQuantidade(5),
        P1113: claimQuantidade(62),
      },
      sitelinks: { ptwiki: { title: "Breaking Bad" } },
    }),
  };

  const rotulos = {
    Q100: { labels: { pt: { value: "Bryan Cranston" }, en: { value: "Bryan Cranston" } } },
    Q101: { labels: { pt: { value: "Aaron Paul" }, en: { value: "Aaron Paul" } } },
    Q102: { labels: { pt: { value: "Drama" }, en: { value: "Drama" } } },
    Q103: { labels: { pt: { value: "Vince Gilligan" }, en: { value: "Vince Gilligan" } } },
    Q104: { labels: { pt: { value: "Estados Unidos" }, en: { value: "United States" } } },
    Q105: { labels: { pt: { value: "inglês" }, en: { value: "English" } } },
    Q106: { labels: { pt: { value: "AMC" }, en: { value: "AMC" } } },
  };

  const buscas = {
    "Breaking Bad": {
      pt: [{ id: "Q1079", label: "Breaking Bad", description: "série de televisão" }],
      en: [{ id: "Q1079", label: "Breaking Bad", description: "television series" }],
    },
  };

  const extratos = {
    "Breaking Bad": {
      extract:
        "Breaking Bad é uma série de televisão norte-americana criada e produzida por Vince Gilligan.",
      fullurl: "https://pt.wikipedia.org/wiki/Breaking_Bad",
    },
  };

  const shows = {
    1: {
      id: 1,
      name: "Breaking Bad",
      premiered: "2008-01-20",
      ended: "2013-09-29",
      summary: "<p>Breaking Bad follows Walter White, a chemistry teacher.</p>",
      genres: ["Drama", "Crime", "Thriller"],
      runtime: 47,
      averageRuntime: 47,
      rating: { average: 9.5 },
      network: { name: "AMC", country: { name: "United States" } },
      webChannel: null,
      status: "Ended",
      language: "English",
      image: {
        original: "https://static.tvmaze.com/uploads/images/original_untouched/0/1.jpg",
        medium: "https://static.tvmaze.com/uploads/images/medium_portrait/0/1.jpg",
      },
      url: "https://www.tvmaze.com/shows/1/breaking-bad",
      _embedded: {
        cast: [
          { person: { name: "Bryan Cranston" } },
          { person: { name: "Aaron Paul" } },
          { person: { name: "Anna Gunn" } },
        ],
        seasons: [
          { episodeOrder: 7 },
          { episodeOrder: 13 },
          { episodeOrder: 13 },
          { episodeOrder: 13 },
          { episodeOrder: 16 },
        ],
      },
    },
  };

  const buscasTvmaze = {
    "Breaking Bad": [{ score: 1, show: { id: 1, name: "Breaking Bad", premiered: "2008-01-20" } }],
  };

  const fetch = criarFetchMock([
    rotaWikidata({ ...entidades, ...rotulos }, buscas),
    rotaWikipedia(extratos, {}),
    rotaTvmaze(buscasTvmaze, shows),
  ]);

  return { ...criarAmbiente(fetch), fetch };
}

teste("série mescla sinopse PT do Wikidata com ficha do TVMaze", async () => {
  const { api, fetch } = ambienteBreakingBad();

  const meta = await api.buscar({
    nome: "Séries | Drama: Breaking Bad S01E01",
    grupo: "Séries | Drama",
    tipo: "serie",
    categoria: "series",
  });

  assert.ok(meta.sinopse.includes("Breaking Bad é uma série de televisão"));
  assert.ok(!meta.sinopse.includes("follows Walter White"));
  assert.strictEqual(meta.ano, 2008);
  assert.deepStrictEqual([...meta.elenco.slice(0, 3)], ["Bryan Cranston", "Aaron Paul", "Anna Gunn"]);
  assert.strictEqual(meta.diretor, "Vince Gilligan");
  assert.deepStrictEqual([...meta.generos], ["Drama"]);
  assert.strictEqual(meta.duracao, 47);
  assert.strictEqual(meta.nota, "9.5");
  assert.strictEqual(meta.pais, "Estados Unidos");
  assert.strictEqual(meta.idioma, "inglês");
  assert.strictEqual(meta.emissora, "AMC");
  assert.strictEqual(meta.status, "Encerrada");
  assert.strictEqual(meta.temporadas, 5);
  assert.strictEqual(meta.episodios, 62);
  assert.ok(meta.poster.includes("tvmaze.com"));
  assert.ok(meta.link.includes("pt.wikipedia.org/wiki/Breaking_Bad"));
  assert.ok(meta.fonte.includes("TVMaze"));
  assert.ok(fetch.chamadas.some((url) => url.includes("embed[]=cast&embed[]=seasons")));
});

// ---------------------------------------------------------------------------
// Reservas: Wikipédia e TVMaze
// ---------------------------------------------------------------------------

teste("usa Wikipédia quando Wikidata e TVMaze não encontram", async () => {
  const buscas = {
    "Cidade de Deus filme": [
      {
        title: "Cidade de Deus (filme)",
        extract:
          "Cidade de Deus é um filme brasileiro de 2002, do gênero drama, dirigido por Fernando Meirelles.",
        fullurl: "https://pt.wikipedia.org/wiki/Cidade_de_Deus_(filme)",
        thumbnail: {
          source: "https://upload.wikimedia.org/wikipedia/pt/cidade-de-deus.jpg",
        },
      },
    ],
  };
  const fetch = criarFetchMock([
    rotaWikidata({}, {}),
    rotaWikipedia({}, buscas),
    rotaTvmaze({}, {}),
  ]);
  const { api } = criarAmbiente(fetch);

  const meta = await api.buscar({ nome: "Cidade de Deus (2002)", tipo: "filme" });
  assert.strictEqual(meta.ano, 2002);
  assert.ok(meta.sinopse.includes("Cidade de Deus é um filme brasileiro"));
  assert.ok(meta.poster.includes("cidade-de-deus.jpg"));
  assert.ok(meta.link.includes("Cidade_de_Deus"));
  assert.strictEqual(meta.fonte, "Wikipédia");
});

teste("usa TVMaze quando o Wikidata não encontra a série", async () => {
  const shows = {
    2993: {
      id: 2993,
      name: "Stranger Things",
      premiered: "2016-07-15",
      summary: "<p>When a young boy vanishes, a small town uncovers a mystery.</p>",
      genres: ["Drama", "Fantasy", "Horror"],
      averageRuntime: 51,
      rating: { average: 8.7 },
      network: null,
      webChannel: { name: "Netflix", country: { name: "United States" } },
      status: "Running",
      language: "English",
      image: { original: "https://static.tvmaze.com/stranger-things.jpg" },
      url: "https://www.tvmaze.com/shows/2993/stranger-things",
      _embedded: {
        cast: [{ person: { name: "Millie Bobby Brown" } }, { person: { name: "David Harbour" } }],
        seasons: [{ episodeOrder: 8 }, { episodeOrder: 9 }, { episodeOrder: 8 }, { episodeOrder: 9 }],
      },
    },
  };
  const buscasTvmaze = {
    "Stranger Things": [{ score: 1, show: { id: 2993, name: "Stranger Things", premiered: "2016-07-15" } }],
  };
  const fetch = criarFetchMock([
    rotaWikidata({}, {}),
    rotaWikipedia({}, {}),
    rotaTvmaze(buscasTvmaze, shows),
  ]);
  const { api } = criarAmbiente(fetch);

  const meta = await api.buscar({ nome: "Stranger Things (2016)", tipo: "serie", categoria: "series" });
  assert.strictEqual(meta.ano, 2016);
  assert.ok(meta.sinopse.includes("young boy vanishes"));
  assert.deepStrictEqual([...meta.elenco.slice(0, 2)], ["Millie Bobby Brown", "David Harbour"]);
  assert.strictEqual(meta.duracao, 51);
  assert.strictEqual(meta.nota, "8.7");
  assert.strictEqual(meta.emissora, "Netflix");
  assert.strictEqual(meta.status, "Em exibição");
  assert.strictEqual(meta.temporadas, 4);
  assert.strictEqual(meta.episodios, 34);
  assert.ok(meta.poster.includes("stranger-things.jpg"));
  assert.strictEqual(meta.fonte, "TVMaze");
});

// ---------------------------------------------------------------------------
// Cache, deduplicação e erros
// ---------------------------------------------------------------------------

teste("cacheia sucesso por 30 dias e não repete requisições", async () => {
  const { api, fetch, localStorage } = ambienteMatrix();
  const item = { nome: "Matrix (1999)", tipo: "filme" };

  await api.buscar(item);
  const chamadasDepoisDaPrimeira = fetch.chamadas.length;
  assert.ok(chamadasDepoisDaPrimeira > 0);

  const meta = await api.buscar(item);
  assert.ok(meta.sinopse.includes("The Matrix"));
  assert.strictEqual(fetch.chamadas.length, chamadasDepoisDaPrimeira);

  const mapa = JSON.parse(localStorage.getItem("eftv:metadata:v2"));
  const chave = Object.keys(mapa).find((k) => k.startsWith("movie:matrix"));
  assert.ok(chave, "deve gravar a chave do filme");
  assert.strictEqual(mapa[chave].expiraEm - mapa[chave].atualizadoEm, 30 * 24 * 60 * 60 * 1000);
});

teste("cacheia 'não encontrado' por 1 hora e não repete requisições", async () => {
  const fetch = criarFetchMock([
    rotaWikidata({}, {}),
    rotaWikipedia({}, {}),
    rotaTvmaze({}, {}),
  ]);
  const { api, localStorage } = criarAmbiente(fetch);
  const item = { nome: "Filme Inexistente XYZ", tipo: "filme" };

  await api.buscar(item);
  const chamadasDepoisDaPrimeira = fetch.chamadas.length;
  await api.buscar(item);
  assert.strictEqual(fetch.chamadas.length, chamadasDepoisDaPrimeira);

  const mapa = JSON.parse(localStorage.getItem("eftv:metadata:v2"));
  const chave = Object.keys(mapa).find((k) => k.startsWith("movie:filme inexistente xyz"));
  assert.ok(chave, "deve gravar a chave negativa");
  assert.strictEqual(mapa[chave].dados, null);
  assert.strictEqual(mapa[chave].expiraEm - mapa[chave].atualizadoEm, 60 * 60 * 1000);
});

teste("não cacheia falha de rede/HTTP", async () => {
  let chamadas = 0;
  const fetch = async () => {
    chamadas += 1;
    return resposta({ erro: "indisponível" }, 400);
  };
  const { api, localStorage } = criarAmbiente(fetch);
  const item = { nome: "Matrix (1999)", tipo: "filme" };

  const primeira = await api.buscar(item);
  assert.ok(primeira.erro);
  assert.strictEqual(localStorage.getItem("eftv:metadata:v2"), null);

  await api.buscar(item);
  assert.ok(chamadas > 2, "deve tentar de novo depois de uma falha");
});

teste("repete a consulta após HTTP 429 e aproveita o resultado", async () => {
  let buscas = 0;
  const entidades = {
    Q1: entidade({
      labels: { pt: { value: "Matrix" }, en: { value: "The Matrix" } },
      descriptions: { pt: { value: "filme de 1999" }, en: { value: "1999 film" } },
      claims: { P31: claimId(["Q11424"]), P577: claimTime(1999) },
    }),
  };
  const fetch = async (url) => {
    if (url.includes("wbsearchentities")) {
      buscas += 1;
      if (buscas === 1) return resposta({}, 429);
      return resposta({
        search: [{ id: "Q1", label: "Matrix", description: "filme de 1999" }],
      });
    }
    if (url.includes("wikidata.org")) {
      if (url.includes("props=labels")) {
        return resposta({ entities: { Q1: { labels: { pt: { value: "Matrix" } } } } });
      }
      return resposta({ entities: { Q1: entidades.Q1 } });
    }
    if (url.includes("wikipedia.org")) {
      return resposta({ query: { pages: {} } });
    }
    if (url.includes("api.tvmaze.com")) {
      return resposta([]);
    }
    throw new Error("URL não mockada: " + url);
  };
  const { api } = criarAmbiente(fetch);

  const meta = await api.buscar({ nome: "Matrix (1999)", tipo: "filme" });
  assert.strictEqual(meta.ano, 1999);
  assert.ok(buscas >= 2, "deve repetir depois do 429");
});

teste("deduplica chamadas simultâneas para o mesmo título", async () => {
  const { api, fetch } = ambienteMatrix();
  const item = { nome: "Matrix (1999)", tipo: "filme" };

  const [a, b] = await Promise.all([api.buscar(item), api.buscar(item)]);
  assert.ok(a.sinopse.includes("The Matrix"));
  assert.ok(b.sinopse.includes("The Matrix"));
  assert.strictEqual(
    fetch.chamadas.filter((url) => url.includes("wbsearchentities")).length,
    1,
    "as duas chamadas devem compartilhar a busca no Wikidata"
  );
});

(async () => {
  let passou = 0;
  for (const { nome, fn } of TESTES) {
    try {
      await fn();
      passou += 1;
      console.log("ok - " + nome);
    } catch (erro) {
      console.error("FALHOU - " + nome);
      console.error(erro && erro.stack ? erro.stack : erro);
      process.exitCode = 1;
    }
  }
  console.log(`\n${passou}/${TESTES.length} testes passaram`);
})();
