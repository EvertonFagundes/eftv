/*======================================================================
  EFTV — PWA: instalação como atalho
  - Mostra botão "Instalar app" quando o navegador oferece o prompt nativo.
  - Em iOS/Safari e navegadores sem prompt, mostra instruções manuais.
  ======================================================================*/

(function () {
  "use strict";

  const botoes = [...document.querySelectorAll("[data-install-app]")];
  const dialogo = document.getElementById("install-dialog");
  const bannerAtualizacao = document.getElementById("update-banner");
  const btnAtualizar = document.getElementById("btn-update");
  const btnFecharAtualizacao = document.getElementById("btn-update-close");
  let promptDiferido = null;
  let atualizacaoDisponivel = null;
  let recarregarAoAtivar = false;

  function estaInstalado() {
    return (
      window.matchMedia("(display-mode: standalone)").matches ||
      window.matchMedia("(display-mode: fullscreen)").matches ||
      window.navigator.standalone === true
    );
  }

  function mostrarBotoes() {
    if (estaInstalado()) return;
    botoes.forEach((btn) => { btn.hidden = false; });
  }

  function esconderBotoes() {
    botoes.forEach((btn) => { btn.hidden = true; });
  }

  function abrirDialogo() {
    if (!dialogo) return;
    if (typeof dialogo.showModal === "function") {
      dialogo.showModal();
    } else {
      dialogo.hidden = false;
    }
  }

  function fecharDialogo() {
    if (!dialogo) return;
    if (typeof dialogo.close === "function") {
      dialogo.close();
    } else {
      dialogo.hidden = true;
    }
  }

  function mostrarAtualizacao(worker) {
    if (!bannerAtualizacao || !worker) return;
    atualizacaoDisponivel = worker;
    bannerAtualizacao.classList.remove("hidden");
  }

  function esconderAtualizacao() {
    if (bannerAtualizacao) bannerAtualizacao.classList.add("hidden");
  }

  /**
   * Ativa a versão que está esperando e recarrega quando ela assume o
   * controle. Devolve false quando não há nada pendente para aplicar.
   */
  function aplicarAtualizacao() {
    if (!atualizacaoDisponivel) return false;
    recarregarAoAtivar = true;
    atualizacaoDisponivel.postMessage("SKIP_WAITING");
    return true;
  }

  window.addEventListener("beforeinstallprompt", (evento) => {
    evento.preventDefault(); // não mostra o prompt nativo automaticamente
    promptDiferido = evento;
    mostrarBotoes();
  });

  window.addEventListener("appinstalled", () => {
    promptDiferido = null;
    esconderBotoes();
    fecharDialogo();
  });

  botoes.forEach((botao) => {
    botao.addEventListener("click", async () => {
      if (promptDiferido) {
        const prompt = promptDiferido;
        promptDiferido = null;
        try {
          prompt.prompt();
          const escolha = await prompt.userChoice;
          if (escolha && escolha.outcome === "accepted") {
            esconderBotoes();
            fecharDialogo();
          }
        } catch (_) {
          abrirDialogo();
        }
        return;
      }
      abrirDialogo();
    });
  });

  // Fecha dialogo ao clicar fora ou no X
  if (dialogo) {
    dialogo.querySelectorAll("[data-install-close]").forEach((botao) => {
      botao.addEventListener("click", fecharDialogo);
    });
    dialogo.addEventListener("click", (evento) => {
      if (evento.target === dialogo && typeof dialogo.close === "function") {
        dialogo.close();
      }
    });
  }

  // Se o navegador não dispara o prompt (iOS, Safari etc.), ainda mostra o botão
  // depois de um curto atraso para levar às instruções manuais.
  if (!estaInstalado()) {
    setTimeout(mostrarBotoes, 1000);
  }

  // Verificação manual usada em Configurações → Atualizar app.
  async function verificarAtualizacao() {
    if (!("serviceWorker" in navigator)) {
      return { atualizacao: false, suportado: false };
    }

    let registro = await navigator.serviceWorker.getRegistration();
    if (!registro) {
      try {
        registro = await navigator.serviceWorker.ready;
      } catch (_) {
        return { atualizacao: false, suportado: false };
      }
    }
    if (!registro) return { atualizacao: false, suportado: false };

    try {
      await registro.update();
    } catch (_) {
      // Sem rede ou sw.js indisponível: segue com o que já está instalado.
    }

    // update() resolve antes de o download do novo sw.js começar. Espera ele
    // aparecer como installing/waiting, senão a checagem manual diria "já está
    // na última versão" enquanto a nova ainda está baixando.
    const worker = await esperarNovaVersao(registro);
    if (worker) {
      // Guarda mesmo sem o banner na tela: o botão de Ajustes usa este worker.
      atualizacaoDisponivel = worker;
      mostrarAtualizacao(worker);
      return { atualizacao: true, suportado: true };
    }

    return { atualizacao: false, suportado: true };
  }

  async function esperarNovaVersao(registro, tempoMax = 6000) {
    const inicio = Date.now();
    while (Date.now() - inicio < tempoMax) {
      if (registro.waiting) return registro.waiting;

      const instalando = registro.installing;
      if (instalando) {
        if (instalando.state === "installed") return instalando;
        if (instalando.state === "redundant") return null;
        const pronto = await new Promise((resolve) => {
          const aoMudar = () => {
            if (instalando.state === "installed" || instalando.state === "redundant") {
              instalando.removeEventListener("statechange", aoMudar);
              resolve(instalando.state === "installed");
            }
          };
          instalando.addEventListener("statechange", aoMudar);
          setTimeout(() => resolve(instalando.state === "installed"), tempoMax);
        });
        if (pronto) return instalando;
        return null;
      }

      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    return registro.waiting || null;
  }

  window.EFTV_PWA = {
    verificarAtualizacao,
    aplicarAtualizacao,
    estaInstalado,
    abrirDialogo,
  };

  if (btnFecharAtualizacao) {
    btnFecharAtualizacao.addEventListener("click", esconderAtualizacao);
  }

  if (btnAtualizar) {
    btnAtualizar.addEventListener("click", () => {
      // Retorno imediato: o reload pode levar alguns segundos.
      const texto = btnAtualizar.textContent;
      btnAtualizar.disabled = true;
      btnAtualizar.classList.add("is-busy");
      btnAtualizar.setAttribute("aria-busy", "true");
      btnAtualizar.textContent = "Atualizando…";
      if (atualizacaoDisponivel) {
        recarregarAoAtivar = true;
        atualizacaoDisponivel.postMessage("SKIP_WAITING");
      } else {
        location.reload();
      }
      setTimeout(() => {
        btnAtualizar.disabled = false;
        btnAtualizar.classList.remove("is-busy");
        btnAtualizar.removeAttribute("aria-busy");
        btnAtualizar.textContent = texto;
      }, 8000);
    });
  }

  // Páginas que reaproveitam este app em outra pasta (ex.: index.html da raiz
  // servido pelo server.py) marcam data-sem-sw="1": o sw.js daquela pasta não
  // é o deste app e cachearia a página errada. Nesse caso, remove o SW antigo
  // da raiz e segue sem registrar nada.
  if (document.documentElement.dataset.semSw === "1") {
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker
        .getRegistration("/")
        .then((registro) => (registro ? registro.unregister() : null))
        .catch(() => {});
    }
    return;
  }

  // Registra o service worker (só em https, localhost ou 127.0.0.1)
  if (
    "serviceWorker" in navigator &&
    (location.protocol === "https:" ||
     location.hostname === "localhost" ||
     location.hostname === "127.0.0.1")
  ) {
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      if (recarregarAoAtivar) location.reload();
    });

    window.addEventListener("load", () => {
      navigator.serviceWorker.register("sw.js").then((registro) => {
        // Já existe uma versão nova instalada esperando para assumir.
        if (registro.waiting && navigator.serviceWorker.controller) {
          mostrarAtualizacao(registro.waiting);
        }

        registro.addEventListener("updatefound", () => {
          const novo = registro.installing;
          if (!novo) return;
          novo.addEventListener("statechange", () => {
            if (novo.state === "installed" && navigator.serviceWorker.controller) {
              mostrarAtualizacao(novo);
            }
          });
        });
      }).catch((erro) => {
        console.warn("EFTV: não foi possível registrar o service worker.", erro);
      });
    });
  }
})();