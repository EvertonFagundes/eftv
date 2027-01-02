/* ============================================================
   EFTV — Player web/PWA
   HLS (hls.js), MPEG-TS (mpegts.js), DASH (dash.js) e MP4.
   Inclui: faixas de áudio/qualidade/legenda, ao vivo, retry com
   backoff, troca de fonte (direto ↔ proxy), Wake Lock, overscan,
   heartbeat de sessão e salvamento de progresso.
   ============================================================ */

(() => {
  "use strict";

  // As bibliotecas ficam no próprio app (assets/vendor). Antes vinham do
  // jsdelivr: numa TV sem internet livre o script ficava pendurado e a tela
  // de "Carregando…" nunca saía. O CDN continua como segundo caminho.
  //
  // O caminho local é relativo ao player.js, não à página: o server.py
  // entrega o espelho na raiz (/) e o app em /web/app/, então "assets/..."
  // resolvido pela URL da página daria 404 e cairia no CDN de novo.
  const RAIZ_APP = (() => {
    try {
      const atual = document.currentScript && document.currentScript.src;
      if (atual) return new URL("../../", atual).href;
    } catch (_) {}
    return "";
  })();
  const vendor = (arquivo) => (RAIZ_APP ? RAIZ_APP + "assets/vendor/" + arquivo : "assets/vendor/" + arquivo);

  const BIBLIOTECAS = {
    "hls.min.js": {
      local: vendor("hls.min.js"),
      url: "https://cdn.jsdelivr.net/npm/hls.js@1.5.17/dist/hls.min.js",
    },
    "mpegts.js": {
      local: vendor("mpegts.js"),
      url: "https://cdn.jsdelivr.net/npm/mpegts.js@1.7.3/dist/mpegts.min.js",
    },
    "dash.all.min.js": {
      local: vendor("dash.all.min.js"),
      url: "https://cdn.jsdelivr.net/npm/dashjs@5.3.0/dist/modern/umd/dash.all.min.js",
    },
  };

  const carregadas = {};

  // TV/box: o worker do hls.js trava em alguns navegadores de TV (Tizen antigo,
  // webOS). Sem worker o hls.js roda na própria thread e funciona nesses casos.
  const UA_TV =
    /smart-?tv|smarttv|googletv|android ?tv|appletv|hbbtv|netcast|viera|bravia|tizen|web0s|webos|firetv|aft[amb]|crkey|roku|playstation|xbox|opera ?tv/i;
  const TV = UA_TV.test((typeof navigator !== "undefined" && navigator.userAgent) || "");

  /** Cria a tag <script> com tempo limite: um CDN travado não bloqueia o app. */
  function injetarScript(url, limite = 15000) {
    return new Promise((resolver, rejeitar) => {
      const script = document.createElement("script");
      let terminou = false;
      const encerrar = (erro) => {
        if (terminou) return;
        terminou = true;
        clearTimeout(temporizador);
        if (erro) {
          try { script.remove(); } catch (_) {}
          rejeitar(erro);
        } else {
          resolver();
        }
      };
      const temporizador = setTimeout(
        () => encerrar(new Error("Tempo esgotado ao carregar " + url)),
        limite
      );
      script.src = url;
      script.async = true;
      script.onload = () => encerrar(null);
      script.onerror = () => encerrar(new Error("Falha ao carregar " + url));
      document.head.appendChild(script);
    });
  }

  function carregarBiblioteca(nome) {
    if (carregadas[nome]) return carregadas[nome];
    const info = BIBLIOTECAS[nome];
    carregadas[nome] = (async () => {
      if (info.local) {
        try {
          await injetarScript(info.local, 12000);
          return;
        } catch (_) {
          // Servidor antigo / arquivo ausente: tenta o CDN.
        }
      }
      await injetarScript(info.url, 15000);
    })();
    // Falha não fica "presa": a próxima reprodução tenta de novo.
    carregadas[nome].catch(() => {
      delete carregadas[nome];
    });
    return carregadas[nome];
  }

  /** Rejeita a promessa se o motor não responder a tempo (TV lenta/travada). */
  function comPrazo(promessa, limite, erro) {
    let temporizador = null;
    const prazo = new Promise((_resolver, rejeitar) => {
      temporizador = setTimeout(() => rejeitar(erro), limite);
    });
    return Promise.race([promessa, prazo]).finally(() => clearTimeout(temporizador));
  }

  class PlayerError extends Error {
    constructor(msg, tipo) {
      super(msg);
      this.name = "PlayerError";
      this.tipo = tipo || "geral";
    }
  }

  /** Lê o JSON de erro do proxy local: {"ok":false,"error":"..."}. */
  function extrairErroProxy(texto) {
    if (typeof texto !== "string" || !texto.trim()) return "";
    const limpo = texto.trim();
    if (limpo.charAt(0) !== "{") return "";
    try {
      const dados = JSON.parse(limpo);
      if (dados && dados.ok === false && typeof dados.error === "string") {
        return dados.error.trim();
      }
    } catch (_) {}
    return "";
  }

  /** Erros que não adianta repetir (origem recusou o link, referência vencida). */
  function falhaPermanenteProxy(motivo) {
    return /HTTP\s+(?:400|401|403|404|410)\b|expirada|não permitido|nao permitido|não encontrad|nao encontrad/i.test(
      String(motivo || "")
    );
  }

  function mensagemFalhaPlayer(motivo) {
    const texto = String(motivo || "").trim().replace(/\.+$/, "");
    if (!texto) return "";
    if (/^não foi possível/i.test(texto)) return texto + ".";
    return "Não foi possível abrir o vídeo: " + texto + ".";
  }

  const player = {
    video: null,
    hls: null,
    dashPlayer: null,
    tsPlayer: null,
    _listeners: new Set(),
    _aoVivo: false,
    _tentativas: 0,
    _maxTentativas: 6,
    // Já chegou a tocar algo nesta fonte? Sem isso, uma TV que nunca abre o
    // arquivo ficava 6 × 30 s em "Carregando…" antes de mostrar o erro.
    _tocou: false,
    _fontes: [],
    _fonteIndice: 0,
    _fonteAtual: null,
    _token: null,
    _headers: null,
    _geracao: 0,
    _heartbeatTimer: null,
    _progressTimer: null,
    _sessaoId: null,
    _itemAtual: null,
    _ultimoProgresso: 0,
    _estavelTimer: null,
    _wakeLock: null,
    _visibilidadeLigada: false,
    _watchdogTimer: null,
    _ultimoTempoWatch: 0,
    _ultimoAvancoWatch: 0,
    _pularNativo: false,
    _forcarNativo: false,
    _trocasMotor: 0,
    _recuperandoAoVivo: false,

    subscribe(fn) {
      this._listeners.add(fn);
      return () => this._listeners.delete(fn);
    },

    _notify(evento, dado) {
      this._listeners.forEach((fn) => {
        try { fn(evento, dado); } catch (_) {}
      });
    },

    init(videoElement) {
      if (this.video === videoElement) return;
      this.video = videoElement;
      this._vincularEventos();
    },

    _vincularEventos() {
      const v = this.video;
      if (!v) return;

      if (!this._visibilidadeLigada) {
        this._visibilidadeLigada = true;
        document.addEventListener("visibilitychange", () => {
          if (document.visibilityState === "visible" && this.isPlaying()) {
            this._solicitarWakeLock();
          } else {
            this._liberarWakeLock();
          }
        });
      }

      if (v.dataset.eftvEventos === "1") return;
      v.dataset.eftvEventos = "1";

      ["loadstart", "loadeddata", "canplay", "play", "pause", "waiting", "seeked"]
        .forEach((evento) => {
          v.addEventListener(evento, () => this._notify(evento));
        });

      v.addEventListener("playing", () => {
        this._tocou = true;
        this._notify("playing");
        this._solicitarWakeLock();
        this._marcarEstavel();
        this._atualizarEstadoMediaSession("playing");
        this._armarWatchdog();
      });

      v.addEventListener("pause", () => {
        this._liberarWakeLock();
        this._atualizarEstadoMediaSession("paused");
        this._pararWatchdog();
      });

      v.addEventListener("waiting", () => {
        if (this._aoVivo) this._ultimoAvancoWatch = Date.now();
      });

      v.addEventListener("ended", () => {
        this._liberarWakeLock();
        this._atualizarEstadoMediaSession("none");
        if (this._aoVivo) {
          // Live n?o deveria terminar; janela HLS deslizou/engine travou.
          this._notify("reconectando", { tentativa: (this._tentativas || 0) + 1, atraso: 0 });
          this._recuperarAoVivoTravado();
          return;
        }
        this._pararWatchdog();
        this._notify("ended");
      });

      v.addEventListener("error", () => {
        // HLS/TS/DASH têm tratamento próprio; evita erro duplicado.
        const tipo = this._fonteAtual && this._fonteAtual.tipo;
        if (tipo && tipo !== "mp4") return;
        this._notify("error", new PlayerError("Falha ao carregar o vídeo.", "video"));
      });

      v.addEventListener("timeupdate", () => {
        if (!this._itemAtual) return;
        const dur = v.duration || 0;
        const atual = v.currentTime || 0;
        if (!Number.isFinite(dur) || dur <= 0) return;
        const progresso = Math.min(100, Math.max(0, (atual / dur) * 100));
        // Não salva nos primeiros 5s nem nos últimos 10s (igual ao Android)
        if (atual < 5 || dur - atual < 10) return;
        if (Math.abs(progresso - this._ultimoProgresso) >= 1) {
          this._ultimoProgresso = progresso;
          this._notify("progress", { progresso, atual, duracao: dur, item: this._itemAtual });
        }
      });
    },

    async carregar(item, opcoes = {}) {
      const {
        url,
        tipo = "hls",
        token = null,
        headers = null,
        fontes = null,
        fallbackUrl = null,
        fallbackTipo = null,
      } = opcoes;

      this._itemAtual = item;
      this._aoVivo = !!(item && (item.aoVivo || item.tipo === "canal"));
      this._tentativas = 0;
      this._tocou = false;
      this._fonteIndice = 0;
      this._token = token || null;
      this._headers = headers || null;
      this._pularNativo = false;
      this._forcarNativo = false;
      this._trocasMotor = 0;
      this._recuperandoAoVivo = false;
      this._recuperandoAoVivo = false;
      this._atualizarMediaSession(item);

      const lista = [];
      const vistos = new Set();
      const adicionar = (fonte) => {
        if (!fonte || !fonte.url || vistos.has(fonte.url)) return;
        vistos.add(fonte.url);
        lista.push({
          url: fonte.url,
          tipo: fonte.tipo || "hls",
          headers: fonte.headers || headers || null,
        });
      };

      if (Array.isArray(fontes) && fontes.length) {
        fontes.forEach(adicionar);
      } else if (url) {
        // .ts numérico costuma ter uma variante HLS contínua no mesmo caminho.
        if (tipo === "ts" && window.EFTV_SOURCE) {
          const variante = window.EFTV_SOURCE.varianteHls(url);
          if (variante) adicionar({ url: variante, tipo: "hls", headers });
        }
        adicionar({ url, tipo, headers });
      }
      if (fallbackUrl) {
        adicionar({ url: fallbackUrl, tipo: fallbackTipo || tipo, headers });
      }

      this._fontes = lista;
      if (!lista.length) {
        this._notify("error", new PlayerError("Este canal não possui URL de transmissão configurada.", "sem-url"));
        return;
      }

      try {
        await this._carregarFonte(0);
      } catch (erro) {
        this._notify("error", erro);
        throw erro;
      }
    },

    async _carregarFonte(indice) {
      const fonte = this._fontes[indice];
      if (!fonte) throw new PlayerError("Nenhuma fonte de transmissão disponível.", "sem-fonte");
      this._fonteIndice = indice;
      this._fonteAtual = fonte;
      this._geracao += 1;
      const geracao = this._geracao;
      this._limparMotores();

      this._notify("fonte", {
        indice: indice,
        total: this._fontes.length,
        proxy: window.EFTV_SOURCE ? window.EFTV_SOURCE.ehUrlProxy(fonte.url) : false,
      });

      try {
        // A TV pode aceitar a fonte e travar sem emitir erro: sem prazo, o
        // "Carregando…" ficava para sempre. O prazo libera o retry e, no fim,
        // mostra a mensagem de erro em vez de girar o spinner eternamente.
        const limite = fonte.tipo === "mp4" ? 30000 : 25000;
        const expirou = () =>
          new PlayerError(
            "A TV não conseguiu abrir esta transmissão (tempo esgotado).",
            fonte.tipo
          );
        switch (fonte.tipo) {
          case "hls": await comPrazo(this._loadHls(fonte, geracao), limite, expirou()); break;
          case "dash": await comPrazo(this._loadDash(fonte, geracao), limite, expirou()); break;
          case "ts": await comPrazo(this._loadTs(fonte, geracao), limite, expirou()); break;
          case "mp4": await comPrazo(this._loadMp4(fonte, geracao), limite, expirou()); break;
          default: throw new PlayerError("Tipo de stream não suportado: " + fonte.tipo, "tipo");
        }
      } catch (erro) {
        if (geracao !== this._geracao) return;

        // Retry no mesmo endereço com backoff exponencial. Se a fonte nem
        // abriu, uma nova tentativa basta: insistir 6 vezes deixava a TV
        // minutos em "Carregando…" antes de mostrar o erro.
        const maximo = this._tocou ? this._maxTentativas : 1;
        if (this._tentativas < maximo) {
          this._tentativas += 1;
          const atraso = this._backoff(this._tentativas);
          this._notify("reconectando", { tentativa: this._tentativas, atraso });
          await new Promise((r) => setTimeout(r, atraso));
          if (geracao !== this._geracao) return;
          return this._carregarFonte(this._fonteIndice);
        }

        // Esgotou o mesmo endereço: tenta a próxima fonte (proxy/direto/HLS).
        const proxima = this._proximaFonte();
        if (proxima >= 0) {
          this._tentativas = 0;
          this._notify("reconectando", {
            tentativa: 0,
            atraso: 600,
            fonte: proxima + 1,
            totalFontes: this._fontes.length,
          });
          await new Promise((r) => setTimeout(r, 600));
          if (geracao !== this._geracao) return;
          return this._carregarFonte(proxima);
        }

        // O <video> só informa "código 4" (codec) mesmo quando o proxy local
        // recebeu 404/502 da origem. Pergunta ao proxy o motivo real antes de
        // mostrar a mensagem, para não culpar o formato do vídeo à toa.
        const motivo = await this._diagnosticarFonte(fonte);
        if (motivo) throw new PlayerError(mensagemFalhaPlayer(motivo), fonte.tipo);
        throw erro;
      }
    },

    _cabecalhos(fonte) {
      const h = { ...(fonte && fonte.headers ? fonte.headers : {}) };
      if (this._token) h.Authorization = "Bearer " + this._token;
      return h;
    },

    /**
     * Pergunta ao proxy local por que a fonte falhou. Erros do server.py vêm
     * em JSON ({"ok":false,"error":"..."}); o <video> não lê o corpo e mostra
     * só o código 4. Retorna "" quando a fonte respondeu 200 (aí a falha é
     * mesmo de decodificação/rede no aparelho).
     */
    async _diagnosticarFonte(fonte) {
      if (!fonte || !fonte.url || typeof fetch !== "function") return "";
      let controlador = null;
      let temporizador = null;
      try {
        if (typeof AbortController === "function") {
          controlador = new AbortController();
          temporizador = setTimeout(() => {
            try { controlador.abort(); } catch (_) {}
          }, 4000);
        }
        const resposta = await fetch(fonte.url, {
          method: "GET",
          headers: { ...this._cabecalhos(fonte), Range: "bytes=0-0" },
          cache: "no-store",
          signal: controlador ? controlador.signal : undefined,
        });
        if (resposta.ok) {
          try {
            if (resposta.body && typeof resposta.body.cancel === "function") {
              resposta.body.cancel().catch(() => {});
            }
          } catch (_) {}
          return "";
        }
        let motivo = "";
        try {
          motivo = extrairErroProxy(await resposta.text());
        } catch (_) {}
        if (!motivo) motivo = "HTTP " + resposta.status;
        return motivo;
      } catch (_) {
        return "";
      } finally {
        if (temporizador) clearTimeout(temporizador);
        if (controlador) {
          try { controlador.abort(); } catch (_) {}
        }
      }
    },

    /**
     * HLS pelo decodificador do próprio aparelho (TVs e Safari). Usado quando
     * o hls.js não roda (sem MSE) ou quando não há cabeçalhos para enviar.
     */
    _loadHlsNativo(fonte, geracao) {
      return new Promise((resolve, reject) => {
        const video = this.video;
        let pronto = false;
        const limpar = () => {
          clearTimeout(timer);
          video.removeEventListener("loadedmetadata", ok);
          video.removeEventListener("loadeddata", ok);
          video.removeEventListener("canplay", ok);
          video.removeEventListener("playing", ok);
          video.removeEventListener("durationchange", ok);
          video.removeEventListener("error", erro);
        };
        const ok = () => {
          if (pronto) return;
          pronto = true;
          limpar();
          if (geracao !== this._geracao) return;
          this._notify("ready");
          resolve();
        };
        const erro = () => {
          if (pronto) return;
          pronto = true;
          limpar();
          if (geracao !== this._geracao) return;
          reject(new PlayerError("O navegador n?o conseguiu abrir o HLS.", "hls"));
        };
        const timer = setTimeout(() => {
          if (pronto) return;
          // Alguns browsers de TV n?o disparam loadedmetadata em live HLS,
          // mas j? t?m dados reproduz?veis.
          if (video.readyState >= 2 || !video.paused) {
            ok();
            return;
          }
          erro();
        }, 15000);
        video.addEventListener("loadedmetadata", ok, { once: true });
        video.addEventListener("loadeddata", ok, { once: true });
        video.addEventListener("canplay", ok, { once: true });
        video.addEventListener("playing", ok, { once: true });
        video.addEventListener("durationchange", ok, { once: true });
        video.addEventListener("error", erro, { once: true });
        video.src = fonte.url;
        video.load();
        const p = video.play();
        if (p && typeof p.catch === "function") p.catch(() => {});
      });
    },

    async _loadHls(fonte, geracao) {
      const video = this.video;
      const headers = this._cabecalhos(fonte);
      const semCabecalhos = !Object.keys(headers).length;
      const aceitaNativo = !!(
        video.canPlayType("application/vnd.apple.mpegurl") ||
        video.canPlayType("application/x-mpegURL")
      );

      let motor = window.Hls || null;
      if (!motor) {
        try {
          await carregarBiblioteca("hls.min.js");
        } catch (erro) {
          // Sem internet e sem a cópia local: o HLS nativo da TV ainda resolve.
          if (aceitaNativo && semCabecalhos) return this._loadHlsNativo(fonte, geracao);
          throw erro;
        }
        if (geracao !== this._geracao) return;
        motor = window.Hls || null;
      }

      // Ao vivo na TV: N?O for?a nativo por padr?o. O player nativo de
      // algumas TVs mostra dura??o finita (~janela HLS) e para quando a
      // janela anda (sintoma: toca ~40s e tela preta). Preferimos hls.js
      // (com lowLatencyMode desligado). O watchdog abaixo troca para nativo
      // se o hls.js travar; e se o nativo travar, volta para hls.js.
      if (!this._pularNativo && TV && this._aoVivo && aceitaNativo && semCabecalhos && this._forcarNativo) {
        try {
          return await this._loadHlsNativo(fonte, geracao);
        } catch (_) {
          if (geracao !== this._geracao) return;
          try { this._limparMotores(); } catch (_) {}
          if (!motor) motor = window.Hls || null;
        }
      }

      // Sem MSE (algumas TVs) o hls.js n?o roda: usa o decodificador do aparelho.
      if (!motor || !motor.isSupported()) {
        if (aceitaNativo && semCabecalhos) return this._loadHlsNativo(fonte, geracao);
        throw new PlayerError(
          "Este navegador n?o consegue tocar HLS (sem suporte a MSE).",
          "hls"
        );
      }
      this._destruirHls();
      const hls = new window.Hls({
        enableWorker: !TV,
        // lowLatencyMode só para LL-HLS real; em playlist live comum ele
        // pede partes que não existem e o vídeo para após alguns segundos.
        lowLatencyMode: false,
        liveDurationInfinity: this._aoVivo,
        backBufferLength: 30,
        maxBufferLength: TV ? 20 : 30,
        liveSyncDurationCount: 2,
        liveMaxLatencyDurationCount: 6,
        xhrSetup: (xhr) => {
          Object.entries(headers).forEach(([chave, valor]) => {
            try { xhr.setRequestHeader(chave, valor); } catch (_) {}
          });
        },
      });
      this.hls = hls;
      hls.attachMedia(video);

      return new Promise((resolve, reject) => {
        let resolvido = false;

        hls.on(window.Hls.Events.MANIFEST_PARSED, () => {
          if (geracao !== this._geracao) return;
          resolvido = true;
          this._notify("ready");
          resolve();
        });

        hls.on(window.Hls.Events.LEVEL_LOADED, (_e, data) => {
          if (geracao !== this._geracao) return;
          if (data && data.details && data.details.live) this._notify("live");
        });

        hls.on(window.Hls.Events.ERROR, (_e, data) => {
          if (geracao !== this._geracao || !data.fatal) return;

          // O proxy local devolve JSON com o motivo (origem 404/403 etc.).
          // hls.js só enxerga XHR 502; sem ler o JSON ele ficaria repetindo
          // por minutos antes de mostrar o erro.
          let motivoProxy = "";
          try {
            const detalhe = data.networkDetails;
            if (detalhe && typeof detalhe.responseText === "string") {
              motivoProxy = extrairErroProxy(detalhe.responseText);
            }
          } catch (_) {}
          if (motivoProxy && falhaPermanenteProxy(motivoProxy)) {
            const err = new PlayerError(mensagemFalhaPlayer(motivoProxy), "hls");
            this._notify("error", err);
            if (!resolvido) reject(err);
            return;
          }
          const statusRede = data.response && Number(data.response.code);
          if (statusRede >= 400 && statusRede < 500 && statusRede !== 408 && statusRede !== 429) {
            const err = new PlayerError(
              `Não foi possível abrir a transmissão (HTTP ${statusRede}).`,
              "hls"
            );
            this._notify("error", err);
            if (!resolvido) reject(err);
            return;
          }

          // Recuperação leve antes de trocar de fonte.
          if (data.type === window.Hls.ErrorTypes.MEDIA_ERROR && this._tentativas < 2) {
            this._tentativas += 1;
            const atraso = this._backoff(this._tentativas);
            this._notify("reconectando", { tentativa: this._tentativas, atraso });
            setTimeout(() => {
              if (geracao !== this._geracao || !this.hls) return;
              try { this.hls.recoverMediaError(); } catch (_) {}
            }, atraso);
            return;
          }

          if (this._tentativas < this._maxTentativas) {
            this._tentativas += 1;
            const atraso = this._backoff(this._tentativas);
            this._notify("reconectando", { tentativa: this._tentativas, atraso });
            setTimeout(() => {
              if (geracao !== this._geracao || !this.hls) return;
              try { this.hls.startLoad(); } catch (_) {}
            }, atraso);
            return;
          }

          const err = new PlayerError(
            "Não foi possível carregar a transmissão (" + data.details + ").",
            "hls"
          );
          const proxima = this._proximaFonte();
          if (resolvido && proxima >= 0) {
            this._tentativas = 0;
            this._notify("reconectando", {
              tentativa: 0,
              atraso: 600,
              fonte: proxima + 1,
              totalFontes: this._fontes.length,
            });
            setTimeout(() => {
              this._carregarFonte(proxima).catch(() => {});
            }, 600);
            return;
          }
          this._notify("error", err);
          if (!resolvido) reject(err);
        });

        // Depois dos eventos registrados: sem loadSource o hls.js nunca busca
        // o manifesto e a TV fica em "Carregando…" até o prazo estourar.
        try {
          hls.loadSource(fonte.url);
        } catch (erro) {
          if (!resolvido) reject(erro);
        }
      });
    },

    async _loadDash(fonte, geracao) {
      if (!window.dashjs) await carregarBiblioteca("dash.all.min.js");
      if (geracao !== this._geracao) return;
      this._destruirDash();
      const headers = this._cabecalhos(fonte);
      const dash = window.dashjs.MediaPlayer().create();
      this.dashPlayer = dash;
      dash.initialize(this.video, fonte.url, false);
      if (Object.keys(headers).length) {
        try { dash.setXHRWithCredentialsForType("GET", false); } catch (_) {}
        try {
          dash.setProtectionData({
            "com.widevine.alpha": { serverURL: "", httpRequestHeaders: headers },
          });
        } catch (_) {}
      }

      return new Promise((resolve, reject) => {
        let resolvido = false;
        dash.on(window.dashjs.MediaPlayer.events.STREAM_INITIALIZED, () => {
          if (geracao !== this._geracao) return;
          resolvido = true;
          this._notify("ready");
          resolve();
        });
        dash.on(window.dashjs.MediaPlayer.events.ERROR, (e) => {
          if (geracao !== this._geracao) return;
          const err = new PlayerError("Erro DASH: " + ((e.error && e.error.message) || e), "dash");
          if (resolvido) {
            const proxima = this._proximaFonte();
            if (proxima >= 0) {
              this._tentativas = 0;
              setTimeout(() => this._carregarFonte(proxima).catch(() => {}), 600);
              return;
            }
            this._notify("error", err);
            return;
          }
          reject(err);
        });
      });
    },

    async _loadTs(fonte, geracao) {
      if (!window.mpegts || typeof window.mpegts.createPlayer !== "function") {
        await carregarBiblioteca("mpegts.js");
      }
      if (geracao !== this._geracao) return;
      this._destruirTs();
      const headers = this._cabecalhos(fonte);
      this.tsPlayer = window.mpegts.createPlayer(
        { type: "mse", isLive: this._aoVivo, url: fonte.url, cors: true },
        {
          enableWorker: true,
          liveBufferLatencyChasing: this._aoVivo,
          headers: Object.keys(headers).length ? headers : undefined,
        }
      );
      this.tsPlayer.attachMediaElement(this.video);
      this.tsPlayer.load();

      return new Promise((resolve, reject) => {
        let resolvido = false;
        const pronto = () => {
          if (geracao !== this._geracao || resolvido) return;
          resolvido = true;
          this._notify("ready");
          resolve();
        };
        this.tsPlayer.on(window.mpegts.Events.MEDIA_INFO, () => {
          if (geracao !== this._geracao) return;
          if (this._aoVivo) this._notify("live");
          pronto();
        });
        // mpegts.js não expõe LOADED_METADATA; o vídeo avisa quando o MSE
        // já tem metadados suficientes para tocar.
        this.video.addEventListener("loadedmetadata", pronto, { once: true });
        this.tsPlayer.on(window.mpegts.Events.ERROR, (_t, detalhe) => {
          if (geracao !== this._geracao) return;
          const err = new PlayerError("Erro MPEG-TS: " + detalhe, "ts");
          if (resolvido) {
            const proxima = this._proximaFonte();
            if (proxima >= 0) {
              this._tentativas = 0;
              setTimeout(() => this._carregarFonte(proxima).catch(() => {}), 600);
              return;
            }
            this._notify("error", err);
            return;
          }
          reject(err);
        });
      });
    },

    _loadMp4(fonte, geracao) {
      const video = this.video;
      return new Promise((resolve, reject) => {
        const ok = () => {
          limpar();
          if (geracao !== this._geracao) return;
          this._notify("ready");
          resolve();
        };
        const erro = () => {
          limpar();
          if (geracao !== this._geracao) return;
          // 2 = rede, 3 = decodificação, 4 = formato/codec não suportado.
          const codigo = video.error ? video.error.code : 0;
          const detalhe =
            codigo === 4
              ? "a TV não suporta este formato de vídeo (codec)"
              : "falha de rede/decodificação";
          reject(
            new PlayerError(
              `Este episódio não abriu na TV (${detalhe}, código ${codigo}).`,
              "mp4"
            )
          );
        };
        const limpar = () => {
          video.removeEventListener("loadedmetadata", ok);
          video.removeEventListener("error", erro);
        };
        video.addEventListener("loadedmetadata", ok);
        video.addEventListener("error", erro);
        video.src = fonte.url;
        video.load();
      });
    },

    _backoff(tentativa) {
      const base = Math.min(15000, 1000 * Math.pow(2, Math.max(0, tentativa - 1)));
      return base + Math.floor(Math.random() * 400);
    },

    _marcarEstavel() {
      if (this._estavelTimer) clearTimeout(this._estavelTimer);
      this._estavelTimer = setTimeout(() => {
        this._tentativas = 0;
        // Se ficou est?vel por 30s, libera novas trocas de motor no futuro.
        this._trocasMotor = 0;
      }, 30000);
    },

    _armarWatchdog() {
      this._pararWatchdog();
      if (!this._aoVivo) return;
      const LIMITE_MS = 22000;
      this._ultimoTempoWatch = this.video ? (this.video.currentTime || 0) : 0;
      this._ultimoAvancoWatch = Date.now();
      this._watchdogTimer = setInterval(() => {
        const v = this.video;
        if (!v || !this._aoVivo) return;
        // Em buffering/pausa n?o conta como travado.
        if (v.paused || v.readyState < 2 || v.seeking) {
          this._ultimoAvancoWatch = Date.now();
          this._ultimoTempoWatch = v.currentTime || 0;
          return;
        }
        const t = v.currentTime || 0;
        if (Math.abs(t - this._ultimoTempoWatch) > 0.35) {
          this._ultimoTempoWatch = t;
          this._ultimoAvancoWatch = Date.now();
          return;
        }
        if (Date.now() - this._ultimoAvancoWatch < LIMITE_MS) return;
        // Travou (tempo n?o anda): tenta retomar ao vivo; se falhar, recarrega fonte.
        this._ultimoAvancoWatch = Date.now();
        try { this.irParaAoVivo(); } catch (_) {}
        setTimeout(() => {
          const vv = this.video;
          if (!vv || !this._aoVivo) return;
          const tt = vv.currentTime || 0;
          if (Math.abs(tt - this._ultimoTempoWatch) > 0.35) {
            this._ultimoTempoWatch = tt;
            this._ultimoAvancoWatch = Date.now();
            return;
          }
          // TV: se hls.js travou, tenta uma vez o player nativo; se j? era
          // nativo, tenta hls.js. Limita trocas para n?o entrar em loop.
          const fonte = this._fonteAtual || (this._fontes && this._fontes[this._fonteIndice]);
          const semCabecalhos = !Object.keys((fonte && fonte.headers) || this._headers || {}).length;
          const aceitaNativo = !!(vv.canPlayType("application/vnd.apple.mpegurl") || vv.canPlayType("application/x-mpegURL"));
          if ((this._trocasMotor || 0) >= 2) {
            this._notify("reconectando", { tentativa: (this._tentativas || 0) + 1, atraso: 0 });
            this.recarregar().catch(() => {});
            return;
          }
          if (TV && this.hls && fonte && aceitaNativo && semCabecalhos) {
            this._trocasMotor = (this._trocasMotor || 0) + 1;
            this._pularNativo = false;
            this._forcarNativo = true;
            this._notify("reconectando", { tentativa: this._trocasMotor, atraso: 0 });
            const geracao = this._geracao;
            this._limparMotores();
            this._loadHlsNativo(fonte, geracao).catch(() => {
              this._pularNativo = true;
              this._forcarNativo = false;
              this.recarregar().catch(() => {});
            });
            return;
          }
          if (TV && !this.hls && fonte) {
            // J? estava no nativo e travou: tenta hls.js.
            this._trocasMotor = (this._trocasMotor || 0) + 1;
            this._pularNativo = true;
            this._forcarNativo = false;
            this._notify("reconectando", { tentativa: this._trocasMotor, atraso: 0 });
            this.recarregar().catch(() => {});
            return;
          }
          this._notify("reconectando", { tentativa: (this._tentativas || 0) + 1, atraso: 0 });
          this.recarregar().catch(() => {});
        }, 4000);
      }, 5000);
    },

    _pararWatchdog() {
      if (this._watchdogTimer) { clearInterval(this._watchdogTimer); this._watchdogTimer = null; }
      this._ultimoAvancoWatch = 0;
    },

    _recuperarAoVivoTravado() {
      const v = this.video;
      if (!v || !this._aoVivo) return;
      if (this._recuperandoAoVivo) return;
      this._recuperandoAoVivo = true;
      setTimeout(() => { this._recuperandoAoVivo = false; }, 8000);
      // Primeiro tenta voltar para a borda ao vivo.
      try { this.irParaAoVivo(); } catch (_) {}
      // Se n?o voltar a andar, troca de motor (hls.js <-> nativo) / recarrega.
      setTimeout(() => {
        const vv = this.video;
        if (!vv || !this._aoVivo) return;
        const t = vv.currentTime || 0;
        if (!vv.paused && vv.readyState >= 2 && Math.abs(t - (this._ultimoTempoWatch || 0)) > 0.35) {
          this._ultimoTempoWatch = t;
          this._ultimoAvancoWatch = Date.now();
          return;
        }
        const fonte = this._fonteAtual || (this._fontes && this._fontes[this._fonteIndice]);
        const semCabecalhos = !Object.keys((fonte && fonte.headers) || this._headers || {}).length;
        const aceitaNativo = !!(vv.canPlayType("application/vnd.apple.mpegurl") || vv.canPlayType("application/x-mpegURL"));
        if (TV && this.hls && fonte && aceitaNativo && semCabecalhos && (this._trocasMotor || 0) < 2) {
          this._trocasMotor = (this._trocasMotor || 0) + 1;
          this._pularNativo = false;
          this._forcarNativo = true;
          this._notify("reconectando", { tentativa: this._trocasMotor, atraso: 0 });
          const geracao = this._geracao;
          this._limparMotores();
          this._loadHlsNativo(fonte, geracao).catch(() => { this._pularNativo = true; this._forcarNativo = false; this.recarregar().catch(() => {}); });
          return;
        }
        if (TV && !this.hls && fonte && (this._trocasMotor || 0) < 2) {
          this._trocasMotor = (this._trocasMotor || 0) + 1;
          this._pularNativo = true;
          this._forcarNativo = false;
          this._notify("reconectando", { tentativa: this._trocasMotor, atraso: 0 });
          this.recarregar().catch(() => {});
          return;
        }
        this.recarregar().catch(() => {});
      }, 4000);
    },

    /** Índice da próxima fonte, ou -1 quando já tentou todas. */
    _proximaFonte() {
      if (this._fonteIndice + 1 >= this._fontes.length) return -1;
      return this._fonteIndice + 1;
    },

    _limparMotores() {
      this._destruirHls();
      this._destruirDash();
      this._destruirTs();
      if (this.video) {
        try {
          this.video.pause();
          this.video.removeAttribute("src");
          this.video.load();
        } catch (_) {}
      }
    },

    // ---------- Controles ----------
    play() {
      if (!this.video) return Promise.reject(new PlayerError("Vídeo não iniciado"));
      return this.video.play();
    },
    pause() { if (this.video) this.video.pause(); },
    toggle() { return this.video && this.video.paused ? this.play() : this.pause(); },

    stop() {
      this._geracao += 1;
      this._pararHeartbeat();
      this._pararProgresso();
      this._limparMediaSession();
      this._liberarWakeLock();
      this._pararWatchdog();
      if (this._estavelTimer) clearTimeout(this._estavelTimer);
      this._estavelTimer = null;
      this._fallbackNativoTentado = false;
      this._pularNativo = false;
      this._limparMotores();
      this._fontes = [];
      this._fonteAtual = null;
      this._fonteIndice = 0;
      this._itemAtual = null;
      this._aoVivo = false;
      this._token = null;
      this._headers = null;
    },

    /** Recarrega a fonte atual (botão "Tentar novamente" / troca de proxy). */
    recarregar() {
      if (!this._fontes.length) return Promise.reject(new PlayerError("Nada para recarregar."));
      this._tentativas = 0;
      return this._carregarFonte(this._fonteIndice);
    },

    seek(tempo) { if (this.video) this.video.currentTime = tempo; },

    seekRelativo(delta) {
      if (!this.video) return;
      const alvo = (this.video.currentTime || 0) + delta;
      const max = Number.isFinite(this.video.duration) ? this.video.duration : alvo;
      this.video.currentTime = Math.min(Math.max(0, alvo), max);
    },

    setVolume(v) { if (this.video) this.video.volume = Math.max(0, Math.min(1, v)); },
    setMuted(m) { if (this.video) this.video.muted = m; },
    toggleMute() { if (this.video) this.video.muted = !this.video.muted; return this.video.muted; },

    toggleFullscreen() {
      if (!this.video) return;
      if (document.fullscreenElement) document.exitFullscreen();
      else if (this.video.requestFullscreen) this.video.requestFullscreen();
      else if (this.video.webkitRequestFullscreen) this.video.webkitRequestFullscreen();
    },

    async togglePiP() {
      if (!this.video) return false;
      try {
        if (document.pictureInPictureElement) {
          await document.exitPictureInPicture();
          return false;
        }
        await this.video.requestPictureInPicture();
        return true;
      } catch (_) {
        return false;
      }
    },

    isPlaying() { return this.video && !this.video.paused && !this.video.ended; },
    getCurrentTime() { return this.video ? this.video.currentTime : 0; },
    getDuration() { return this.video ? this.video.duration : 0; },

    irParaAoVivo() {
      const v = this.video;
      if (!v) return;
      if (this.hls && Number.isFinite(this.hls.liveSyncPosition)) {
        try {
          v.currentTime = this.hls.liveSyncPosition;
          v.play().catch(() => {});
          return;
        } catch (_) {}
      }
      if (this._fonteAtual && this._fonteAtual.tipo === "ts") {
        this._carregarFonte(this._fonteIndice).catch(() => {});
        return;
      }
      if (this.dashPlayer) {
        try {
          const dur = this.dashPlayer.duration();
          if (Number.isFinite(dur) && dur > 0) this.dashPlayer.seek(dur);
        } catch (_) {}
      }
      const faixas = v.seekable;
      if (faixas && faixas.length) {
        try { v.currentTime = Math.max(0, faixas.end(faixas.length - 1) - 0.5); } catch (_) {}
      }
      v.play().catch(() => {});
    },

    // ---------- Faixas (qualidade / áudio / legenda) ----------
    faixas() {
      const resultado = { qualidade: [], audio: [], legenda: [] };

      if (this.hls) {
        resultado.qualidade.push({
          id: -1,
          rotulo: "Auto",
          ativo: this.hls.autoLevelEnabled,
        });
        (this.hls.levels || []).forEach((nivel, i) => {
          resultado.qualidade.push({
            id: i,
            rotulo: nivel.height ? nivel.height + "p" : (nivel.name || "Nível " + (i + 1)),
            ativo: !this.hls.autoLevelEnabled && this.hls.currentLevel === i,
          });
        });
        if (this.hls.audioTracks) {
          resultado.audio = this.hls.audioTracks.map((t, i) => ({
            id: i, rotulo: t.name || t.lang || "Áudio " + (i + 1), ativo: this.hls.audioTrack === i,
          }));
        }
        if (this.hls.subtitleTracks) {
          resultado.legenda = this.hls.subtitleTracks.map((t, i) => ({
            id: i, rotulo: t.name || t.lang || "Legenda " + (i + 1), ativo: this.hls.subtitleTrack === i,
          }));
        }
      }

      if (this.dashPlayer) {
        try {
          const lista = this.dashPlayer.getBitrateInfoListFor("video") || [];
          const atual = this.dashPlayer.getQualityFor("video");
          resultado.qualidade = lista.map((q, i) => ({
            id: i,
            rotulo: (q.height ? q.height + "p" : Math.round(q.bitrate / 1000) + " kbps"),
            ativo: atual === i,
          }));
        } catch (_) {}
      }

      // O HLS.js já informa as faixas no manifesto. Só usa as listas nativas
      // quando elas realmente têm itens: em alguns navegadores a lista existe
      // vazia e sobrescrevia as faixas do HLS, deixando o menu sem opções.
      const audioNativo = this.video && this.video.audioTracks
        ? [...this.video.audioTracks]
        : [];
      if (audioNativo.length) {
        resultado.audio = audioNativo.map((t, i) => ({
          id: i, rotulo: t.label || t.language || "Áudio " + (i + 1), ativo: t.enabled,
        }));
      }
      const legendaNativa = this.video && this.video.textTracks
        ? [...this.video.textTracks]
        : [];
      if (legendaNativa.length) {
        resultado.legenda = legendaNativa.map((t, i) => ({
          id: i, rotulo: t.label || t.language || "Legenda " + (i + 1), ativo: t.mode === "showing",
        }));
      }
      return resultado;
    },

    selecionarQualidade(id) {
      const numero = Number(id);
      if (this.hls) this.hls.currentLevel = numero < 0 ? -1 : numero;
      if (this.dashPlayer) {
        try {
          if (numero < 0) this.dashPlayer.updateSettings({ streaming: { abr: { autoSwitchBitrate: { video: true } } } });
          else {
            this.dashPlayer.updateSettings({ streaming: { abr: { autoSwitchBitrate: { video: false } } } });
            this.dashPlayer.setQualityFor("video", numero, true);
          }
        } catch (_) {}
      }
    },

    selecionarAudio(id) {
      const numero = Number(id);
      // No HLS a troca é feita pelo próprio hls.js; mexer nas faixas nativas
      // ao mesmo tempo podia habilitar a faixa errada.
      if (this.hls && Array.isArray(this.hls.audioTracks) && this.hls.audioTracks.length) {
        this.hls.audioTrack = numero;
        return;
      }
      if (this.video && this.video.audioTracks) {
        [...this.video.audioTracks].forEach((t, i) => { t.enabled = i === numero; });
      }
    },

    selecionarLegenda(id) {
      const numero = Number(id);
      if (this.hls && Array.isArray(this.hls.subtitleTracks) && this.hls.subtitleTracks.length) {
        this.hls.subtitleTrack = numero;
        return;
      }
      if (this.video && this.video.textTracks) {
        [...this.video.textTracks].forEach((t, i) => {
          t.mode = i === numero ? "showing" : "disabled";
        });
      }
    },

    // ---------- Estilo da legenda ----------
    // O navegador desenha as legendas nativas; ::cue permite mudar tamanho,
    // cor, fundo e contorno. A preferência fica salva pelo app (settings).
    setSubtitleStyle(estilo = {}) {
      const e = {
        tamanho: 100,
        cor: "white",
        fundo: "translucent",
        contorno: "outline",
        ...(estilo || {}),
      };
      const cores = {
        white: "#ffffff",
        yellow: "#ffd166",
        green: "#7bed9f",
        cyan: "#70e1f5",
      };
      const fundos = {
        none: "transparent",
        black: "#000000",
        translucent: "rgba(0, 0, 0, 0.6)",
      };
      const sombras = {
        none: "none",
        shadow: "0 2px 4px #000000",
        outline: "0 1px 2px #000000, 0 0 4px #000000",
      };
      const tamanho = Math.max(70, Math.min(180, Number(e.tamanho) || 100));
      let tag = document.getElementById("eftv-subtitle-style");
      if (!tag) {
        tag = document.createElement("style");
        tag.id = "eftv-subtitle-style";
        document.head.appendChild(tag);
      }
      tag.textContent =
        "video::cue {" +
        `font-size:${tamanho / 100}em;` +
        `color:${cores[e.cor] || cores.white};` +
        `background-color:${fundos[e.fundo] || fundos.translucent};` +
        `text-shadow:${sombras[e.contorno] || sombras.outline};` +
        "}";
    },

    // ---------- Overscan ----------
    // Margem de segurança para TVs que cortam as bordas. Aplica só na
    // interface; o player em tela cheia continua ocupando a tela toda,
    // como no Android.
    setOverscan(percentual) {
      const pct = Math.max(0, Math.min(10, Number(percentual) || 0));
      const px = Math.round(pct * 8);
      document.documentElement.style.setProperty("--overscan-px", px + "px");
      document.documentElement.style.setProperty("--overscan-scale", String(1 - pct / 100));
      return pct;
    },

    // ---------- Wake Lock ----------
    async _solicitarWakeLock() {
      if (!("wakeLock" in navigator) || this._wakeLock) return;
      try {
        this._wakeLock = await navigator.wakeLock.request("screen");
        this._wakeLock.addEventListener("release", () => { this._wakeLock = null; });
        this._notify("wakelock", { ativo: true });
      } catch (_) {
        this._wakeLock = null;
      }
    },

    _liberarWakeLock() {
      if (!this._wakeLock) return;
      try { this._wakeLock.release(); } catch (_) {}
      this._wakeLock = null;
      this._notify("wakelock", { ativo: false });
    },

    temWakeLock() {
      return !!this._wakeLock;
    },

    // ---------- Sessão / heartbeat ----------
    iniciarSessao(sessionId) {
      this._sessaoId = sessionId;
      this._pararHeartbeat();
      if (!sessionId) return;
      this._heartbeatTimer = setInterval(async () => {
        try {
          await window.EFTV_API.heartbeatPlayer(this._sessaoId);
        } catch (erro) {
          if (erro.status === 409 || erro.status === 401 || erro.status === 403) {
            this._notify("sessao-encerrada", erro);
            this.pause();
          }
        }
      }, window.EFTV_CONFIG.HEARTBEAT_MS);
    },

    async encerrarSessao() {
      const id = this._sessaoId;
      this._sessaoId = null;
      this._pararHeartbeat();
      if (id) {
        try { await window.EFTV_API.pararPlayer(id); } catch (_) {}
      }
    },

    _pararHeartbeat() {
      if (this._heartbeatTimer) clearInterval(this._heartbeatTimer);
      this._heartbeatTimer = null;
    },

    _pararProgresso() {
      if (this._progressTimer) clearInterval(this._progressTimer);
      this._progressTimer = null;
    },

    // Controles na tela de bloqueio / central de mídia (Media Session API).
    _atualizarMediaSession(item) {
      if (!("mediaSession" in navigator)) return;
      try {
        if (typeof MediaMetadata !== "undefined") {
          navigator.mediaSession.metadata = new MediaMetadata({
            title: item.nome || "EFTV",
            artist: item.grupo || "EFTV",
            album: "EFTV",
            artwork: item.logo
              ? [{ src: item.logo, sizes: "512x512", type: "image/png" }]
              : [],
          });
        }
        const acoes = {
          play: () => this.play().catch(() => {}),
          pause: () => this.pause(),
          stop: () => this.stop(),
          seekbackward: (d) => this.seekRelativo(-(d.seekOffset || 10)),
          seekforward: (d) => this.seekRelativo(d.seekOffset || 10),
          seekto: (d) => {
            if (Number.isFinite(d.seekTime)) this.seek(d.seekTime);
          },
        };
        Object.entries(acoes).forEach(([acao, fn]) => {
          try { navigator.mediaSession.setActionHandler(acao, fn); } catch (_) {}
        });
      } catch (_) {}
    },

    _atualizarEstadoMediaSession(estado) {
      if (!("mediaSession" in navigator)) return;
      try { navigator.mediaSession.playbackState = estado; } catch (_) {}
    },

    _limparMediaSession() {
      if (!("mediaSession" in navigator)) return;
      try {
        navigator.mediaSession.metadata = null;
        navigator.mediaSession.playbackState = "none";
        ["play", "pause", "stop", "seekbackward", "seekforward", "seekto"].forEach((acao) => {
          try { navigator.mediaSession.setActionHandler(acao, null); } catch (_) {}
        });
      } catch (_) {}
    },

    _destruirHls() {
      if (this.hls) { try { this.hls.destroy(); } catch (_) {} this.hls = null; }
    },
    _destruirDash() {
      if (this.dashPlayer) { try { this.dashPlayer.reset(); } catch (_) {} this.dashPlayer = null; }
    },
    _destruirTs() {
      if (this.tsPlayer) { try { this.tsPlayer.destroy(); } catch (_) {} this.tsPlayer = null; }
    },
  };

  window.player = player;
  window.EFTV_PLAYER = player;
})();
