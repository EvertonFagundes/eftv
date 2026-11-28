/* ============================================================
   EFTV — túnel HTTPS para o server.py
   ------------------------------------------------------------
   Sobe o server.py e um quick tunnel do Cloudflare para que o
   app funcione em qualquer navegador, inclusive fora da rede
   local, sem depender do Render ou de uma conta Cloudflare.

   Uso:
     node web/tools/tunel.js
     node web/tools/tunel.js --proxy http://127.0.0.1:18120
     node web/tools/tunel.js --readonly --port 8124

   O endereço do túnel muda a cada execução. O computador precisa
   ficar ligado enquanto o app estiver sendo usado.
   ============================================================ */

"use strict";

const { spawn, spawnSync } = require("child_process");
const fs = require("fs");
const net = require("net");
const path = require("path");

const RAIZ = path.resolve(__dirname, "..", "..");
const SERVER = path.join(RAIZ, "server.py");
const ESPERA = (ms) => new Promise((r) => setTimeout(r, ms));

function lerArgs(argv) {
  const args = {
    porta: 8124,
    python: process.platform === "win32" ? "python" : "python3",
    cloudflared: "",
    dataDir: "",
    proxy: "",
    readonly: false,
    allowPrivate: false,
  };
  for (let i = 2; i < argv.length; i++) {
    const item = argv[i];
    if (item === "--help" || item === "-h") {
      args.help = true;
      continue;
    }
    if (item === "--readonly") {
      args.readonly = true;
      continue;
    }
    if (item === "--allow-private") {
      args.allowPrivate = true;
      continue;
    }
    if (!item.startsWith("--")) continue;
    const chave = item.slice(2);
    const proximo = argv[i + 1];
    if (!proximo || proximo.startsWith("--")) continue;
    i++;
    if (chave === "port" || chave === "porta") args.porta = Number(proximo) || args.porta;
    else if (chave === "python") args.python = proximo;
    else if (chave === "cloudflared") args.cloudflared = proximo;
    else if (chave === "data-dir") args.dataDir = proximo;
    else if (chave === "proxy") args.proxy = proximo;
  }
  return args;
}

function uso() {
  console.log(
    [
      "EFTV — túnel HTTPS para o server.py",
      "",
      "Uso:",
      "  node web/tools/tunel.js [opções]",
      "",
      "Opções:",
      "  --port <porta>        Porta local (padrão: 8124)",
      "  --python <caminho>    Executável do Python (padrão: python/python3)",
      "  --cloudflared <path>  Caminho do cloudflared",
      "  --data-dir <pasta>    Pasta de playlists (padrão: data/)",
      "  --proxy <url>         Proxy HTTP para o server.py alcançar o provedor",
      "  --readonly            Impede adicionar/remover playlists pelo túnel",
      "  --allow-private       Permite proxy para IPs privados (só para testes)",
      "  --help                Mostra esta ajuda",
      "",
      "O túnel é público enquanto estiver aberto. Use --readonly depois de",
      "adicionar a playlist e mantenha o computador ligado.",
    ].join("\n")
  );
}

function acharCloudflared(informado) {
  if (informado) return informado;
  const candidatos =
    process.platform === "win32"
      ? [
          "C:\\Program Files (x86)\\cloudflared\\cloudflared.exe",
          "C:\\Program Files\\cloudflared\\cloudflared.exe",
        ]
      : ["/usr/local/bin/cloudflared", "/usr/bin/cloudflared", "/opt/homebrew/bin/cloudflared"];
  for (const candidato of candidatos) {
    if (fs.existsSync(candidato)) return candidato;
  }
  return "cloudflared";
}

function portaDisponivel(porta) {
  return new Promise((resolve) => {
    const servidor = net.createServer();
    servidor.once("error", () => resolve(false));
    servidor.once("listening", () => servidor.close(() => resolve(true)));
    servidor.listen(porta, "127.0.0.1");
  });
}

function encerrar(processo) {
  if (!processo || processo.exitCode !== null) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(processo.pid), "/T", "/F"], {
      stdio: "ignore",
    });
  } else {
    try {
      processo.kill("SIGTERM");
    } catch {
      /* já encerrado */
    }
  }
}

function iniciarCloudflared(executavel, porta) {
  return new Promise((resolve, reject) => {
    const processo = spawn(
      executavel,
      [
        "tunnel",
        "--url",
        `http://127.0.0.1:${porta}`,
        "--no-autoupdate",
        "--protocol",
        "http2",
      ],
      {
        env: {
          ...process.env,
          HTTP_PROXY: "",
          HTTPS_PROXY: "",
          ALL_PROXY: "",
          NO_PROXY: "*",
        },
        stdio: ["ignore", "pipe", "pipe"],
      }
    );
    let log = "";
    let resolvido = false;
    const limite = setTimeout(() => {
      if (!resolvido) {
        resolvido = true;
        encerrar(processo);
        reject(
          new Error(
            "O cloudflared não entregou uma URL em 60 s. Verifique a internet.\n" +
              ultimasLinhas(log)
          )
        );
      }
    }, 60000);

    const aoDados = (dados) => {
      log += dados.toString();
      const achado = log.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
      if (achado && !resolvido) {
        resolvido = true;
        clearTimeout(limite);
        resolve({ processo, url: achado[0] });
      }
    };

    processo.stdout.on("data", aoDados);
    processo.stderr.on("data", aoDados);
    processo.on("error", (erro) => {
      if (resolvido) return;
      resolvido = true;
      clearTimeout(limite);
      reject(
        new Error(
          `Não foi possível executar o cloudflared (${erro.code || erro.message}).\n` +
            "Instale com: winget install --id Cloudflare.cloudflared --exact"
        )
      );
    });
    processo.on("exit", (codigo) => {
      if (resolvido) return;
      resolvido = true;
      clearTimeout(limite);
      reject(new Error(`O cloudflared encerrou (${codigo}).\n` + ultimasLinhas(log)));
    });
  });
}

function ultimasLinhas(texto, quantidade = 12) {
  return String(texto || "")
    .trim()
    .split(/\r?\n/)
    .slice(-quantidade)
    .join("\n");
}

async function esperarOk(url, tentativas = 120) {
  let ultimo = "";
  for (let i = 0; i < tentativas; i++) {
    try {
      const resposta = await fetch(url, { cache: "no-store" });
      if (resposta.ok) return resposta;
      ultimo = `HTTP ${resposta.status}`;
    } catch (erro) {
      ultimo = erro.name || "erro";
    }
    await ESPERA(250);
  }
  throw new Error(`Tempo esgotado ao abrir ${url} (${ultimo}).`);
}

async function principal() {
  const args = lerArgs(process.argv);
  if (args.help) {
    uso();
    return;
  }
  if (!fs.existsSync(SERVER)) {
    throw new Error(`server.py não encontrado em ${SERVER}.`);
  }
  if (!(await portaDisponivel(args.porta))) {
    throw new Error(
      `A porta ${args.porta} já está em uso. Use --port com outra porta.`
    );
  }

  const cloudflared = acharCloudflared(args.cloudflared);
  console.log("EFTV — subindo server.py + túnel Cloudflare…");
  console.log(`Porta local: ${args.porta}`);

  let tunel = null;
  let servidor = null;
  let encerrando = false;

  const finalizar = (codigo = 0) => {
    if (encerrando) return;
    encerrando = true;
    console.log("\nEncerrando o túnel e o server.py…");
    encerrar(servidor);
    encerrar(tunel && tunel.processo);
    setTimeout(() => process.exit(codigo), 300);
  };

  process.on("SIGINT", () => finalizar(0));
  process.on("SIGTERM", () => finalizar(0));

  try {
    tunel = await iniciarCloudflared(cloudflared, args.porta);
    const url = tunel.url.replace(/\/+$/, "");
    const host = new URL(url).hostname;
    console.log(`Túnel: ${url}`);

    const ambiente = {
      ...process.env,
      PORT: String(args.porta),
      HOST: "127.0.0.1",
      EFTV_ALLOWED_HOSTS: host,
      PYTHONUNBUFFERED: "1",
      NO_PROXY: "127.0.0.1,localhost",
    };
    if (args.dataDir) ambiente.EFTV_DATA_DIR = path.resolve(args.dataDir);
    if (args.proxy) {
      ambiente.HTTP_PROXY = args.proxy;
      ambiente.HTTPS_PROXY = args.proxy;
    }
    if (args.readonly) ambiente.EFTV_PLAYLIST_READONLY = "1";
    if (args.allowPrivate) ambiente.EFTV_PROXY_ALLOW_PRIVATE = "1";

    servidor = spawn(args.python, [SERVER], {
      cwd: RAIZ,
      env: ambiente,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let logServidor = "";
    const repassar = (dados) => {
      const texto = dados.toString();
      logServidor += texto;
      process.stdout.write(
        texto
          .split(/\r?\n/)
          .filter(Boolean)
          .map((linha) => `[servidor] ${linha}\n`)
          .join("")
      );
    };
    servidor.stdout.on("data", repassar);
    servidor.stderr.on("data", repassar);
    servidor.on("error", (erro) => {
      console.error(`Não foi possível executar ${args.python}: ${erro.message}`);
      finalizar(1);
    });
    servidor.on("exit", (codigo) => {
      if (encerrando) return;
      console.error(`O server.py encerrou (${codigo}).`);
      console.error(ultimasLinhas(logServidor));
      finalizar(1);
    });

    await esperarOk(`http://127.0.0.1:${args.porta}/api/status`);
    console.log("OK — server.py local respondeu.");

    await esperarOk(`${url}/api/status`, 160);
    console.log("OK — túnel público respondeu.");

    console.log("");
    console.log("Túnel pronto. Abra no navegador:");
    console.log(`  ${url}/web/app/   (PWA)`);
    console.log(`  ${url}/           (app da raiz, com “Adicionar playlist”)`);
    console.log("");
    console.log("Dica: adicione a playlist no app da raiz, depois reinicie com");
    console.log("--readonly se quiser deixar o túnel só para assistir.");
    console.log("Pressione Ctrl+C para encerrar.");
  } catch (erro) {
    console.error(`FALHOU: ${erro.message}`);
    finalizar(1);
  }
}

principal().catch((erro) => {
  console.error(`FALHOU: ${erro.message}`);
  process.exit(1);
});
