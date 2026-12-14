/* ============================================================
   EFTV — Persistência local (espelha o SQLite/SharedPreferences)
   Favoritos, recentes, progresso, ajustes, sessão e device id.
   ============================================================ */

(() => {
  "use strict";

  const PREFIX = "eftv:";

  function ler(chave, padrao) {
    try {
      const bruto = localStorage.getItem(PREFIX + chave);
      if (bruto === null) return padrao;
      return JSON.parse(bruto);
    } catch (_) {
      return padrao;
    }
  }

  function gravar(chave, valor) {
    try {
      localStorage.setItem(PREFIX + chave, JSON.stringify(valor));
      return true;
    } catch (_) {
      return false;
    }
  }

  function remover(chave) {
    try { localStorage.removeItem(PREFIX + chave); } catch (_) {}
  }

  // ------------------------------------------------------------------
  // Perfis — os dados pessoais ficam separados por perfil, como no
  // SQLite do Android. A chave base (sem perfil) é usada só antes do
  // primeiro perfil e é adotada por ele na primeira seleção.
  // ------------------------------------------------------------------
  const PERSONAL_KEYS = ["favorites", "recents", "progress"];

  function perfilSelecionado() {
    return ler("selected_profile", "") || "";
  }

  function chavePessoal(chave) {
    const id = perfilSelecionado();
    return id ? `${chave}:${id}` : chave;
  }

  // ------------------------------------------------------------------
  // IndexedDB — catálogo grande (dezenas de milhares de itens)
  // localStorage fica só para dados pequenos (sessão, favoritos etc.).
  // ------------------------------------------------------------------
  const DB_NAME = "eftv-web";
  const DB_VERSION = 1;
  const DB_STORE = "catalog";
  let dbPromise = null;

  function abrirDB() {
    if (dbPromise) return dbPromise;
    if (typeof indexedDB === "undefined") {
      dbPromise = Promise.resolve(null);
      return dbPromise;
    }
    dbPromise = new Promise((resolver) => {
      let req;
      try {
        req = indexedDB.open(DB_NAME, DB_VERSION);
      } catch (_) {
        resolver(null);
        return;
      }
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(DB_STORE)) db.createObjectStore(DB_STORE);
      };
      req.onsuccess = () => resolver(req.result);
      req.onerror = () => resolver(null);
      req.onblocked = () => resolver(null);
    });
    return dbPromise;
  }

  async function idbGet(chave) {
    const db = await abrirDB();
    if (!db) return null;
    return new Promise((resolver) => {
      try {
        const tx = db.transaction(DB_STORE, "readonly");
        const req = tx.objectStore(DB_STORE).get(chave);
        req.onsuccess = () => resolver(req.result ?? null);
        req.onerror = () => resolver(null);
      } catch (_) {
        resolver(null);
      }
    });
  }

  async function idbSet(chave, valor) {
    const db = await abrirDB();
    if (!db) return false;
    return new Promise((resolver) => {
      try {
        const tx = db.transaction(DB_STORE, "readwrite");
        tx.objectStore(DB_STORE).put(valor, chave);
        tx.oncomplete = () => resolver(true);
        tx.onerror = () => resolver(false);
        tx.onabort = () => resolver(false);
      } catch (_) {
        resolver(false);
      }
    });
  }

  async function idbDelete(chave) {
    const db = await abrirDB();
    if (!db) return;
    return new Promise((resolver) => {
      try {
        const tx = db.transaction(DB_STORE, "readwrite");
        tx.objectStore(DB_STORE).delete(chave);
        tx.oncomplete = () => resolver();
        tx.onerror = () => resolver();
        tx.onabort = () => resolver();
      } catch (_) {
        resolver();
      }
    });
  }

  async function idbDeletePrefixo(prefixo) {
    const db = await abrirDB();
    if (!db) return;
    return new Promise((resolver) => {
      try {
        const tx = db.transaction(DB_STORE, "readwrite");
        const req = tx.objectStore(DB_STORE).openCursor();
        req.onsuccess = () => {
          const cursor = req.result;
          if (!cursor) return;
          const chave = String(cursor.key || "");
          if (chave === prefixo || chave.startsWith(prefixo + ":")) {
            cursor.delete();
          }
          cursor.continue();
        };
        tx.oncomplete = () => resolver();
        tx.onerror = () => resolver();
        tx.onabort = () => resolver();
      } catch (_) {
        resolver();
      }
    });
  }

  // Device id estável (equivalente ao hash do ANDROID_ID no Android)
  function deviceId() {
    let id = ler("device_id", null);
    if (!id) {
      const aleatorio =
        (crypto.randomUUID && crypto.randomUUID()) ||
        (Date.now().toString(36) + Math.random().toString(36).slice(2));
      id = window.EFTV_CONFIG.DEVICE_PREFIX + "-" + aleatorio;
      gravar("device_id", id);
    }
    return id;
  }

  const store = {
    ler,
    gravar,
    remover,
    deviceId,

    // ---------- Sessão ----------
    getSession() {
      return ler("session", null);
    },
    setSession(sessao) {
      gravar("session", sessao);
    },
    clearSession() {
      remover("session");
    },

    // ---------- Perfis ----------
    getProfiles() {
      const salvo = ler("profiles", null);
      const lista = Array.isArray(salvo) ? salvo : (salvo && salvo.profiles) || [];
      return lista.filter((p) => p && p.id);
    },
    getMaxProfiles() {
      const salvo = ler("profiles", null);
      const max = salvo && Number(salvo.max_profiles);
      return Math.max(1, Math.min(5, max || 5));
    },
    saveProfiles(profiles, maxProfiles) {
      const lista = (profiles || []).filter((p) => p && p.id);
      gravar("profiles", {
        profiles: lista,
        max_profiles: Math.max(1, Math.min(5, Number(maxProfiles) || 5)),
      });
      const selecionado = perfilSelecionado();
      if (selecionado && !lista.some((p) => p.id === selecionado)) {
        if (lista.length) gravar("selected_profile", lista[0].id);
        else remover("selected_profile");
      }
    },
    getSelectedProfileId() {
      return perfilSelecionado() || null;
    },
    getSelectedProfile() {
      const id = perfilSelecionado();
      if (!id) return null;
      return this.getProfiles().find((p) => p.id === id) || null;
    },
    /**
     * Seleciona o perfil e adota os dados antigos (antes dos perfis) na
     * primeira vez. A adoção é única para não misturar dados entre contas.
     */
    selectProfile(profileId) {
      const id = String(profileId || "");
      if (!id) return;
      gravar("selected_profile", id);
      if (ler("profiles_legacy_adopted", false)) return;
      PERSONAL_KEYS.forEach((chave) => {
        const antigo = ler(chave, null);
        if (antigo === null) return;
        const destino = `${chave}:${id}`;
        if (ler(destino, null) === null) gravar(destino, antigo);
        remover(chave);
      });
      gravar("profiles_legacy_adopted", true);
    },
    clearProfiles() {
      remover("profiles");
      remover("selected_profile");
    },

    // ---------- Favoritos ----------
    getFavorites() {
      return new Set(ler(chavePessoal("favorites"), []));
    },
    setFavorites(set) {
      gravar(chavePessoal("favorites"), [...set]);
    },

    // ---------- Recentes ----------
    getRecents() {
      return ler(chavePessoal("recents"), []);
    },
    addRecent(item) {
      const chave = chavePessoal("recents");
      const lista = ler(chave, []).filter((i) => String(i.id) !== String(item.id));
      lista.unshift({ ...item, vistoEm: Date.now() });
      gravar(chave, lista.slice(0, 40));
    },

    // ---------- Progresso / continuar assistindo ----------
    getProgress() {
      return ler(chavePessoal("progress"), {});
    },
    saveProgress(id, dados) {
      const chave = chavePessoal("progress");
      const mapa = ler(chave, {});
      mapa[String(id)] = { ...(mapa[String(id)] || {}), ...dados, atualizadoEm: Date.now() };
      gravar(chave, mapa);
    },
    removeProgress(id) {
      const chave = chavePessoal("progress");
      const mapa = ler(chave, {});
      delete mapa[String(id)];
      gravar(chave, mapa);
    },
    getContinueWatching() {
      const mapa = ler(chavePessoal("progress"), {});
      return Object.entries(mapa)
        .map(([id, dados]) => ({ id, ...dados }))
        .filter((i) => i.progresso > 0 && i.progresso < 95)
        .sort((a, b) => (b.atualizadoEm || 0) - (a.atualizadoEm || 0));
    },

    // ---------- Ajustes ----------
    getSettings() {
      return {
        adulto: false,
        modoTV: false,
        // true quando o usuario ligou/desligou o Modo TV na mao: a deteccao
        // automatica de TV nao mexe mais na escolha dele.
        modoTVManual: false,
        economizarDados: false,
        autoplay: true,
        proxyStreams: true,
        overscan: 0,
        ...ler("settings", {}),
      };
    },
    saveSettings(parcial) {
      const atual = this.getSettings();
      gravar("settings", { ...atual, ...parcial });
    },

    // ---------- Cache do catálogo ----------
    // O catálogo real pode ter dezenas de milhares de itens; por isso vive no
    // IndexedDB. O localStorage continua como fallback para o modo demo e
    // navegadores sem IndexedDB.
    getCatalogCache() {
      return ler("catalog", null);
    },
    setCatalogCache(dados) {
      gravar("catalog", { ...dados, salvoEm: Date.now() });
    },
    async getCatalogCacheAsync() {
      const salvo = await idbGet("atual");
      if (salvo) return salvo;
      return ler("catalog", null);
    },
    // Catálogo local por tipo: cada aba guarda só os seus cards. Na abertura a
    // TV lê apenas "canal" em vez de structured-clonar 57 mil itens.
    // Os cards vão em blocos: um único put de 45 mil objetos travava a thread
    // da TV por vários segundos.
    async getCatalogTipoAsync(tipo) {
      const chave = "atual:" + String(tipo || "");
      const cabecalho = await idbGet(chave);
      if (!cabecalho) return null;
      // Registro atual: JSON bruto em texto. Antigos: cards ou blocos.
      if (Array.isArray(cabecalho.canais) || typeof cabecalho.texto === "string") {
        return cabecalho;
      }
      const partes = Math.max(0, Number(cabecalho.chunks) || 0);
      if (!partes) return null;
      const canais = [];
      for (let i = 0; i < partes; i++) {
        const bloco = await idbGet(`${chave}:c:${i}`);
        if (!Array.isArray(bloco)) return null;
        for (let j = 0; j < bloco.length; j++) canais.push(bloco[j]);
      }
      return { ...cabecalho, canais };
    },
    async setCatalogTipoAsync(tipo, dados) {
      // O catálogo bruto de cada tipo é guardado como texto: structured
      // clone de uma string de 9 MB é rápido, enquanto 45 mil objetos
      // travavam a thread da TV por segundos.
      return idbSet("atual:" + String(tipo || ""), { ...dados, salvoEm: Date.now() });
    },
    async setCatalogCacheAsync(dados) {
      const registro = { ...dados, salvoEm: Date.now() };
      // Metadados leves no localStorage: a página decide se lê o catálogo
      // inteiro sem abrir um registro de dezenas de MB (a TV morria de
      // memória só para comparar a versão).
      this.setCatalogMeta(registro);
      const ok = await idbSet("atual", registro);
      if (ok) {
        // Evita duas cópias grandes: o IndexedDB é a fonte.
        remover("catalog");
      } else {
        gravar("catalog", registro);
      }
      return ok;
    },
    async clearCatalogCacheAsync() {
      await idbDeletePrefixo("atual");
      remover("catalog");
      remover("catalog_meta");
    },
    getCatalogMeta() {
      return ler("catalog_meta", null);
    },
    setCatalogMeta(registro) {
      const meta = { ...(registro || {}) };
      delete meta.canais;
      delete meta.categorias;
      gravar("catalog_meta", meta);
    },
  };

  window.EFTV_STORE = store;
})();