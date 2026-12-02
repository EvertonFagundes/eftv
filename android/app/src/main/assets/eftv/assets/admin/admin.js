/* ============================================================
   EFTV — Painel de gerência
   Fala direto com a API do backend (FastAPI) usando o token de um
   administrador. Nada de credencial fica no código: só a sessão do
   navegador (sessionStorage).
   ============================================================ */

(() => {
  "use strict";

  const API_PADRAO = "https://eftv.onrender.com";
  const LS_API = "eftv_admin_api";
  const SS_ACCESS = "eftv_admin_access";
  const SS_REFRESH = "eftv_admin_refresh";
  const SS_EMAIL = "eftv_admin_email";
  const PAGINA_TAMANHO = 20;

  const ROTULOS_STATUS = {
    active: "Ativa",
    trial: "Teste",
    past_due: "Pagamento pendente",
    pending: "Aguardando",
    cancelled: "Cancelada",
    expired: "Vencida",
  };

  const estado = {
    assinaturas: [],
    paginaAssinaturas: 1,
    totalAssinaturas: 0,
    buscaAssinaturas: "",
    statusAssinaturas: "",
    vencimentoAssinaturas: "",
    usuarios: [],
    paginaUsuarios: 1,
    totalUsuarios: 0,
    buscaUsuarios: "",
    subAtual: null,
    usuarioAtual: null,
  };

  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));

  // ---------------------------------------------------------- utilidades

  function esc(valor) {
    return String(valor == null ? "" : valor)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function fmtData(iso) {
    if (!iso) return "—";
    const data = new Date(iso);
    if (Number.isNaN(data.getTime())) return "—";
    return data.toLocaleString("pt-BR", {
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  }

  function fmtDataCurta(iso) {
    if (!iso) return "—";
    const data = new Date(iso);
    if (Number.isNaN(data.getTime())) return "—";
    return data.toLocaleDateString("pt-BR");
  }

  function paraInputLocal(iso) {
    if (!iso) return "";
    const data = new Date(iso);
    if (Number.isNaN(data.getTime())) return "";
    const pad = (n) => String(n).padStart(2, "0");
    return (
      data.getFullYear() +
      "-" + pad(data.getMonth() + 1) +
      "-" + pad(data.getDate()) +
      "T" + pad(data.getHours()) +
      ":" + pad(data.getMinutes())
    );
  }

  function doInputParaISO(valor) {
    if (!valor) return null;
    const data = new Date(valor);
    if (Number.isNaN(data.getTime())) return null;
    return data.toISOString();
  }

  let toastTimer = null;
  function toast(mensagem, tipo = "ok") {
    const el = $("#toast");
    el.textContent = mensagem;
    el.className = "visivel " + tipo;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      el.className = "";
    }, 4200);
  }

  function classeStatus(status) {
    return ROTULOS_STATUS[status] ? status : "neutra";
  }

  function rotuloStatus(status) {
    return ROTULOS_STATUS[status] || status || "—";
  }

  async function comBotao(botao, acao) {
    if (!botao) return acao();
    if (botao.disabled) return null;
    const texto = botao.textContent;
    botao.disabled = true;
    botao.textContent = "…";
    try {
      return await acao();
    } finally {
      botao.disabled = false;
      botao.textContent = texto;
    }
  }

  // ---------------------------------------------------------- API

  function apiBase() {
    return (localStorage.getItem(LS_API) || API_PADRAO).replace(/\/+$/, "");
  }

  function guardarApi(valor) {
    localStorage.setItem(LS_API, valor.replace(/\/+$/, ""));
  }

  function limparSessao() {
    sessionStorage.removeItem(SS_ACCESS);
    sessionStorage.removeItem(SS_REFRESH);
    sessionStorage.removeItem(SS_EMAIL);
  }

  /**
   * Quando o painel é aberto pelo próprio app, a sessão já existe em
   * localStorage ("eftv:session"). Reaproveita para não pedir login de novo.
   */
  function sessaoDoApp() {
    try {
      const bruto = localStorage.getItem("eftv:session");
      if (!bruto) return null;
      const sessao = JSON.parse(bruto);
      if (!sessao || !sessao.access || sessao.access === "demo-access") return null;
      return sessao;
    } catch (_) {
      return null;
    }
  }

  async function renovarToken() {
    const refresh = sessionStorage.getItem(SS_REFRESH);
    if (!refresh) return false;
    try {
      const resposta = await fetch(apiBase() + "/auth/refresh", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ refresh_token: refresh }),
      });
      if (!resposta.ok) return false;
      const dados = await resposta.json();
      if (!dados || !dados.access_token) return false;
      sessionStorage.setItem(SS_ACCESS, dados.access_token);
      if (dados.refresh_token) sessionStorage.setItem(SS_REFRESH, dados.refresh_token);
      return true;
    } catch (_) {
      return false;
    }
  }

  async function api(caminho, opcoes = {}) {
    const { method = "GET", body = null, auth = true, retry = true } = opcoes;
    const headers = { "Content-Type": "application/json" };
    if (auth) {
      const token = sessionStorage.getItem(SS_ACCESS);
      if (token) headers.Authorization = "Bearer " + token;
    }

    let resposta;
    try {
      resposta = await fetch(apiBase() + caminho, {
        method,
        headers,
        body: body ? JSON.stringify(body) : null,
      });
    } catch (_) {
      throw new Error("Não foi possível falar com o servidor. Confira a URL da API e a internet.");
    }

    if (resposta.status === 401 && auth && retry) {
      const renovou = await renovarToken();
      if (renovou) return api(caminho, { ...opcoes, retry: false });
      sair();
      throw new Error("Sessão expirada. Entre novamente.");
    }

    const texto = await resposta.text();
    let dados = null;
    if (texto) {
      try {
        dados = JSON.parse(texto);
      } catch (_) {
        dados = texto;
      }
    }

    if (!resposta.ok) {
      if (resposta.status === 401) sair();
      const detalhe = dados && (dados.detail || dados.error || dados.message);
      let mensagem = "";
      if (typeof detalhe === "string") {
        mensagem = detalhe;
      } else if (detalhe && (detalhe.message || detalhe.code)) {
        mensagem = detalhe.message || detalhe.code;
      } else if (resposta.status === 403) {
        mensagem = "Acesso restrito a administradores.";
      } else if (resposta.status === 429) {
        mensagem = "Muitas tentativas. Aguarde um pouco.";
      } else {
        mensagem = "Erro HTTP " + resposta.status;
      }
      throw new Error(mensagem);
    }
    return dados;
  }

  // ---------------------------------------------------------- sessão

  function mostrarLogin(mensagem) {
    $("#tela-painel").classList.add("hidden");
    $("#tela-login").classList.remove("hidden");
    $("#login-api").value = apiBase();
    const erro = $("#login-erro");
    erro.hidden = !mensagem;
    if (mensagem) erro.textContent = mensagem;
  }

  function sair() {
    limparSessao();
    mostrarLogin("");
    $("#login-senha").value = "";
  }

  async function entrar(evento) {
    evento.preventDefault();
    const botao = $("#btn-entrar");
    const erro = $("#login-erro");
    erro.hidden = true;

    const apiUrl = $("#login-api").value.trim();
    if (apiUrl && !/^https?:\/\//i.test(apiUrl)) {
      erro.textContent = "A URL da API precisa começar com http:// ou https://";
      erro.hidden = false;
      return;
    }
    if (apiUrl) guardarApi(apiUrl);

    const email = $("#login-email").value.trim();
    const senha = $("#login-senha").value;

    await comBotao(botao, async () => {
      try {
        const dados = await api("/auth/login", {
          method: "POST",
          auth: false,
          body: { email, password: senha },
        });
        if (!dados || !dados.access_token) throw new Error("O servidor não devolveu o token.");
        sessionStorage.setItem(SS_ACCESS, dados.access_token);
        if (dados.refresh_token) sessionStorage.setItem(SS_REFRESH, dados.refresh_token);

        const me = await api("/auth/me");
        if (!me || !me.is_admin) {
          limparSessao();
          throw new Error("Esta conta não é administradora.");
        }
        sessionStorage.setItem(SS_EMAIL, me.email || email);
        await iniciarPainel(me);
      } catch (falha) {
        limparSessao();
        erro.textContent = falha.message || "Não foi possível entrar.";
        erro.hidden = false;
      }
    });
  }

  async function iniciarPainel(me) {
    $("#tela-login").classList.add("hidden");
    $("#tela-painel").classList.remove("hidden");
    const email = (me && me.email) || sessionStorage.getItem(SS_EMAIL) || "";
    $("#quem").textContent = email;
    $("#quem").title = email;
    await Promise.all([carregarStats(), carregarAssinaturas(1)]);
  }

  // ---------------------------------------------------------- estatísticas

  async function carregarStats() {
    try {
      const dados = await api("/admin/stats");
      const itens = [
        [dados.users.total, "Usuários"],
        [dados.users.active, "Usuários ativos"],
        [dados.subscriptions.active, "Assinaturas ativas"],
        [dados.channels.active, "Canais ativos"],
        [dados.categories, "Categorias"],
      ];
      $("#stats").innerHTML = itens
        .map(
          ([valor, rotulo]) =>
            `<div class="stat"><b>${esc(valor)}</b><small>${esc(rotulo)}</small></div>`
        )
        .join("");
    } catch (falha) {
      $("#stats").innerHTML = "";
      toast(falha.message, "erro");
    }
  }

  // ---------------------------------------------------------- assinaturas

  function vencimentoHtml(sub) {
    const data = sub.current_period_end ? new Date(sub.current_period_end) : null;
    const dias = sub.days_remaining;
    let classe = "";
    let rotulo = "";
    if (typeof dias === "number") {
      if (dias < 0) {
        classe = "vencido";
        rotulo = "vencido há " + Math.abs(dias) + (Math.abs(dias) === 1 ? " dia" : " dias");
      } else if (dias === 0) {
        classe = "perto";
        rotulo = "vence hoje";
      } else {
        classe = dias <= 7 ? "perto" : "";
        rotulo = dias + (dias === 1 ? " dia restante" : " dias restantes");
      }
    }
    return (
      `<span class="vencimento ${classe}">` +
      esc(data ? fmtData(sub.current_period_end) : "—") +
      (rotulo ? `<small>${esc(rotulo)}</small>` : "") +
      "</span>"
    );
  }

  function linhaAssinatura(sub) {
    const cancelando = sub.cancel_at_period_end
      ? `<small class="dica-inline">cancela no fim</small>`
      : "";
    const acesso = sub.has_access
      ? '<span class="etiqueta active">Liberado</span>'
      : '<span class="etiqueta cancelled">Bloqueado</span>';
    return `
      <tr>
        <td class="cliente">
          <b>${esc(sub.full_name || "—")}</b>
          <small>${esc(sub.email || "")}</small>
        </td>
        <td>
          <span class="etiqueta ${classeStatus(sub.status)}">${esc(rotuloStatus(sub.status))}</span>
          ${cancelando}
        </td>
        <td>${esc(sub.plan_name || "—")}</td>
        <td>${vencimentoHtml(sub)}</td>
        <td>${acesso}</td>
        <td>${esc(fmtDataCurta(sub.created_at))}</td>
        <td class="acoes">
          <button class="btn mini" type="button" data-acao="editar" data-id="${esc(sub.id)}">Editar</button>
          <button class="btn mini ok" type="button" data-acao="estender" data-id="${esc(sub.id)}">+ Dias</button>
          <button class="btn mini" type="button" data-acao="reativar" data-id="${esc(sub.id)}">Reativar</button>
          <button class="btn mini perigo" type="button" data-acao="cancelar" data-id="${esc(sub.id)}">Cancelar</button>
        </td>
      </tr>`;
  }

  async function carregarAssinaturas(pagina = estado.paginaAssinaturas) {
    const corpo = $("#corpo-assinaturas");
    corpo.innerHTML = '<tr><td colspan="7" class="vazio">Carregando…</td></tr>';

    const params = new URLSearchParams({
      page: String(Math.max(1, pagina)),
      page_size: String(PAGINA_TAMANHO),
    });
    if (estado.buscaAssinaturas) params.set("search", estado.buscaAssinaturas);
    if (estado.statusAssinaturas) params.set("status", estado.statusAssinaturas);
    if (estado.vencimentoAssinaturas) params.set("expiring_days", estado.vencimentoAssinaturas);

    try {
      const dados = await api("/admin/subscriptions?" + params.toString());
      estado.assinaturas = dados.subscriptions || [];
      estado.totalAssinaturas = dados.total || 0;
      estado.paginaAssinaturas = dados.page || pagina;

      if (!estado.assinaturas.length) {
        corpo.innerHTML = '<tr><td colspan="7" class="vazio">Nenhuma assinatura encontrada.</td></tr>';
      } else {
        corpo.innerHTML = estado.assinaturas.map(linhaAssinatura).join("");
      }
      atualizarPaginacaoAssinaturas();
    } catch (falha) {
      corpo.innerHTML = `<tr><td colspan="7" class="vazio">${esc(falha.message)}</td></tr>`;
      toast(falha.message, "erro");
    }
  }

  function atualizarPaginacaoAssinaturas() {
    const paginas = Math.max(1, Math.ceil(estado.totalAssinaturas / PAGINA_TAMANHO));
    $("#info-assinaturas").textContent =
      estado.totalAssinaturas === 0
        ? "Nenhuma assinatura"
        : `Página ${estado.paginaAssinaturas} de ${paginas} — ${estado.totalAssinaturas} assinatura(s)`;
    $("#pag-assinaturas-ant").disabled = estado.paginaAssinaturas <= 1;
    $("#pag-assinaturas-prox").disabled = estado.paginaAssinaturas >= paginas;
  }

  function subPorId(id) {
    return estado.assinaturas.find((item) => String(item.id) === String(id)) || null;
  }

  function abrirEditar(sub) {
    estado.subAtual = sub;
    $("#editar-info").innerHTML =
      `<b>${esc(sub.full_name || sub.email || "Cliente")}</b><br>` +
      `${esc(sub.email || "")} · Plano ${esc(sub.plan_name || "—")}`;
    $("#editar-data").value = paraInputLocal(sub.current_period_end);
    $("#editar-status").value = sub.status || "active";
    $("#editar-cancelar-fim").checked = !!sub.cancel_at_period_end;
    $("#editar-renovar").checked = !!sub.auto_renew;
    $("#dlg-editar").showModal();
  }

  function abrirEstender(sub) {
    estado.subAtual = sub;
    $("#estender-info").innerHTML =
      `<b>${esc(sub.full_name || sub.email || "Cliente")}</b><br>` +
      `Vencimento atual: ${esc(fmtData(sub.current_period_end))}`;
    $("#estender-dias").value = "30";
    $("#dlg-estender").showModal();
  }

  function abrirCancelar(sub) {
    estado.subAtual = sub;
    $("#cancelar-info").innerHTML =
      `<b>${esc(sub.full_name || sub.email || "Cliente")}</b><br>` +
      `Vencimento atual: ${esc(fmtData(sub.current_period_end))}` +
      (sub.mercadopago_subscription_id
        ? "<br>Esta assinatura está ligada ao Mercado Pago."
        : "");
    $("#cancelar-mp").checked = !!sub.mercadopago_subscription_id;
    $("#cancelar-mp").disabled = !sub.mercadopago_subscription_id;
    $("#dlg-cancelar").showModal();
  }

  async function salvarEdicao(evento) {
    evento.preventDefault();
    const sub = estado.subAtual;
    if (!sub) return;
    const botao = evento.target.querySelector('button[type="submit"]');
    const fim = doInputParaISO($("#editar-data").value);
    if (!fim) {
      toast("Informe uma data de vencimento válida.", "erro");
      return;
    }

    await comBotao(botao, async () => {
      try {
        const dados = await api("/admin/subscriptions/" + encodeURIComponent(sub.id), {
          method: "PATCH",
          body: {
            current_period_end: fim,
            status: $("#editar-status").value,
            cancel_at_period_end: $("#editar-cancelar-fim").checked,
            auto_renew: $("#editar-renovar").checked,
          },
        });
        $("#dlg-editar").close();
        toast("Assinatura atualizada.", "ok");
        atualizarNaLista(dados.subscription);
        carregarStats();
      } catch (falha) {
        toast(falha.message, "erro");
      }
    });
  }

  async function salvarEstender(evento) {
    evento.preventDefault();
    const sub = estado.subAtual;
    if (!sub) return;
    const dias = Number($("#estender-dias").value);
    if (!Number.isFinite(dias) || dias < 1 || dias > 3650) {
      toast("Informe de 1 a 3650 dias.", "erro");
      return;
    }
    const botao = evento.target.querySelector('button[type="submit"]');

    await comBotao(botao, async () => {
      try {
        const dados = await api("/admin/subscriptions/" + encodeURIComponent(sub.id) + "/extend", {
          method: "POST",
          body: { days: dias },
        });
        $("#dlg-estender").close();
        toast(dados.message || "Dias adicionados.", "ok");
        atualizarNaLista(dados.subscription);
        carregarStats();
      } catch (falha) {
        toast(falha.message, "erro");
      }
    });
  }

  async function salvarCancelamento(evento) {
    evento.preventDefault();
    const sub = estado.subAtual;
    if (!sub) return;
    const quando = (document.querySelector('input[name="quando"]:checked') || {}).value || "fim";
    const imediato = quando === "agora";
    if (!confirm(imediato ? "Cortar o acesso agora e desconectar os aparelhos?" : "Cancelar no fim do período pago?")) {
      return;
    }
    const botao = evento.target.querySelector('button[type="submit"]');

    await comBotao(botao, async () => {
      try {
        const dados = await api("/admin/subscriptions/" + encodeURIComponent(sub.id) + "/cancel", {
          method: "POST",
          body: {
            immediate: imediato,
            cancel_mercadopago: $("#cancelar-mp").checked,
          },
        });
        $("#dlg-cancelar").close();
        let mensagem = dados.message || "Assinatura cancelada.";
        if (dados.mercadopago && dados.mercadopago.attempted && !dados.mercadopago.ok) {
          mensagem += " Atenção: o Mercado Pago não confirmou o cancelamento.";
        }
        toast(mensagem, dados.mercadopago && dados.mercadopago.ok === false ? "erro" : "ok");
        atualizarNaLista(dados.subscription);
        carregarStats();
      } catch (falha) {
        toast(falha.message, "erro");
      }
    });
  }

  async function reativar(sub) {
    const resposta = prompt(
      "Quantos dias liberar a partir de hoje? (0 = só religar mantendo o vencimento atual)",
      "30"
    );
    if (resposta === null) return;
    const dias = Number(resposta);
    if (!Number.isFinite(dias) || dias < 0) {
      toast("Número de dias inválido.", "erro");
      return;
    }
    if (dias === 0 && !sub.has_access) {
      toast("Essa assinatura já venceu: informe ao menos 1 dia.", "erro");
      return;
    }
    try {
      const dados = await api("/admin/subscriptions/" + encodeURIComponent(sub.id) + "/reactivate", {
        method: "POST",
        body: { days: dias > 0 ? dias : null },
      });
      toast(dados.message || "Assinatura reativada.", "ok");
      atualizarNaLista(dados.subscription);
      carregarStats();
    } catch (falha) {
      toast(falha.message, "erro");
    }
  }

  function atualizarNaLista(sub) {
    if (!sub) {
      carregarAssinaturas(estado.paginaAssinaturas);
      return;
    }
    const indice = estado.assinaturas.findIndex((item) => String(item.id) === String(sub.id));
    if (indice >= 0) {
      estado.assinaturas[indice] = { ...estado.assinaturas[indice], ...sub };
      const corpo = $("#corpo-assinaturas");
      const linhas = corpo.querySelectorAll("tr");
      if (linhas[indice]) linhas[indice].outerHTML = linhaAssinatura(estado.assinaturas[indice]);
    } else {
      carregarAssinaturas(estado.paginaAssinaturas);
    }
  }

  // ---------------------------------------------------------- usuários

  function linhaUsuario(user) {
    const situacao = user.is_active
      ? '<span class="etiqueta active">Ativo</span>'
      : '<span class="etiqueta cancelled">Desativado</span>';
    const admin = user.is_admin
      ? '<span class="etiqueta trial">Admin</span>'
      : '<span class="etiqueta neutra">—</span>';
    const verificado = user.email_verified
      ? '<span class="etiqueta active">Sim</span>'
      : '<span class="etiqueta past_due">Não</span>';
    return `
      <tr>
        <td class="cliente">
          <b>${esc(user.full_name || "—")}</b>
          <small>${esc(user.email || "")}</small>
        </td>
        <td>${situacao}</td>
        <td>${admin}</td>
        <td>${verificado}</td>
        <td>${esc(fmtDataCurta(user.created_at))}</td>
        <td class="acoes">
          <button class="btn mini" type="button" data-acao="detalhes" data-id="${esc(user.id)}">Detalhes</button>
          <button class="btn mini ok" type="button" data-acao="liberar" data-id="${esc(user.id)}">Liberar</button>
          <button class="btn mini" type="button" data-acao="admin" data-id="${esc(user.id)}">${user.is_admin ? "Tirar admin" : "Tornar admin"}</button>
          <button class="btn mini perigo" type="button" data-acao="ativo" data-id="${esc(user.id)}">${user.is_active ? "Desativar" : "Ativar"}</button>
          <button class="btn mini" type="button" data-acao="aparelhos" data-id="${esc(user.id)}">Aparelhos</button>
        </td>
      </tr>`;
  }

  async function carregarUsuarios(pagina = estado.paginaUsuarios) {
    const corpo = $("#corpo-usuarios");
    corpo.innerHTML = '<tr><td colspan="6" class="vazio">Carregando…</td></tr>';
    const params = new URLSearchParams({
      page: String(Math.max(1, pagina)),
      page_size: String(PAGINA_TAMANHO),
    });
    if (estado.buscaUsuarios) params.set("search", estado.buscaUsuarios);

    try {
      const dados = await api("/admin/users?" + params.toString());
      estado.usuarios = dados.users || [];
      estado.totalUsuarios = dados.total || 0;
      estado.paginaUsuarios = dados.page || pagina;

      if (!estado.usuarios.length) {
        corpo.innerHTML = '<tr><td colspan="6" class="vazio">Nenhum usuário encontrado.</td></tr>';
      } else {
        corpo.innerHTML = estado.usuarios.map(linhaUsuario).join("");
      }
      atualizarPaginacaoUsuarios();
    } catch (falha) {
      corpo.innerHTML = `<tr><td colspan="6" class="vazio">${esc(falha.message)}</td></tr>`;
      toast(falha.message, "erro");
    }
  }

  function atualizarPaginacaoUsuarios() {
    const paginas = Math.max(1, Math.ceil(estado.totalUsuarios / PAGINA_TAMANHO));
    $("#info-usuarios").textContent =
      estado.totalUsuarios === 0
        ? "Nenhum usuário"
        : `Página ${estado.paginaUsuarios} de ${paginas} — ${estado.totalUsuarios} usuário(s)`;
    $("#pag-usuarios-ant").disabled = estado.paginaUsuarios <= 1;
    $("#pag-usuarios-prox").disabled = estado.paginaUsuarios >= paginas;
  }

  function usuarioPorId(id) {
    return estado.usuarios.find((item) => String(item.id) === String(id)) || null;
  }

  async function abrirDetalhes(user) {
    $("#usuario-conteudo").innerHTML = "Carregando…";
    $("#dlg-usuario").showModal();
    try {
      const dados = await api("/admin/users/" + encodeURIComponent(user.id));
      const assinaturas = (dados.subscriptions || []).map(
        (sub) =>
          `<div class="detalhe-item">
            <b>${esc(rotuloStatus(sub.status))}</b> — vence ${esc(fmtData(sub.current_period_end))}
            ${sub.cancel_at_period_end ? " (cancela no fim)" : ""}
            <small>ID: ${esc(sub.id)}</small>
          </div>`
      );
      const aparelhos = (dados.devices || []).map(
        (dev) =>
          `<div class="detalhe-item">
            <b>${esc(dev.device_name || "Aparelho")}</b>
            <small>Último acesso: ${esc(fmtData(dev.last_seen_at))} · ID: ${esc(dev.device_id)}</small>
          </div>`
      );
      const pagamentos = (dados.payments || []).map(
        (pag) =>
          `<div class="detalhe-item">
            <b>R$ ${esc((pag.amount_cents / 100).toFixed(2))}</b> — ${esc(pag.status)}
            <small>${esc(fmtData(pag.paid_at || pag.created_at))} · ${esc(pag.payment_method || "")}</small>
          </div>`
      );

      $("#usuario-conteudo").innerHTML = `
        <div class="detalhe-bloco">
          <h3>Conta</h3>
          <div class="detalhe-item">
            <b>${esc(dados.user.full_name || "—")}</b>
            <small>${esc(dados.user.email)} · criada em ${esc(fmtData(dados.user.created_at))}</small>
          </div>
        </div>
        <div class="detalhe-bloco">
          <h3>Assinaturas</h3>
          <div class="detalhe-lista">${assinaturas.join("") || '<div class="detalhe-item">Nenhuma assinatura.</div>'}</div>
        </div>
        <div class="detalhe-bloco">
          <h3>Aparelhos</h3>
          <div class="detalhe-lista">${aparelhos.join("") || '<div class="detalhe-item">Nenhum aparelho vinculado.</div>'}</div>
        </div>
        <div class="detalhe-bloco">
          <h3>Pagamentos recentes</h3>
          <div class="detalhe-lista">${pagamentos.join("") || '<div class="detalhe-item">Nenhum pagamento.</div>'}</div>
        </div>`;
    } catch (falha) {
      $("#usuario-conteudo").innerHTML = `<p class="erro">${esc(falha.message)}</p>`;
    }
  }

  async function acaoUsuario(acao, user, botao) {
    try {
      if (acao === "detalhes") {
        await abrirDetalhes(user);
        return;
      }
      if (acao === "liberar") {
        const resposta = prompt("Quantos dias liberar?", "30");
        if (resposta === null) return;
        const dias = Number(resposta);
        if (!Number.isFinite(dias) || dias < 1) {
          toast("Número de dias inválido.", "erro");
          return;
        }
        const dados = await api("/admin/users/" + encodeURIComponent(user.id) + "/subscription", {
          method: "POST",
          body: { days: dias },
        });
        toast(dados.message || "Assinatura liberada.", "ok");
        carregarStats();
        return;
      }
      if (acao === "aparelhos") {
        if (!confirm("Desvincular todos os aparelhos de " + user.email + "?")) return;
        const dados = await api("/admin/users/" + encodeURIComponent(user.id) + "/devices/revoke", {
          method: "POST",
        });
        toast(`${dados.revoked || 0} aparelho(s) desvinculado(s).`, "ok");
        return;
      }
      if (acao === "admin") {
        if (!confirm(user.is_admin ? "Remover o acesso de administrador?" : "Tornar este usuário administrador?")) return;
        const dados = await api("/admin/users/" + encodeURIComponent(user.id) + "/toggle-admin", {
          method: "PATCH",
        });
        user.is_admin = dados.is_admin;
        toast("Permissão atualizada.", "ok");
      }
      if (acao === "ativo") {
        if (!confirm(user.is_active ? "Desativar esta conta? O cliente perde o acesso." : "Reativar esta conta?")) return;
        const dados = await api("/admin/users/" + encodeURIComponent(user.id) + "/toggle-active", {
          method: "PATCH",
        });
        user.is_active = dados.is_active;
        toast("Conta atualizada.", "ok");
      }
      atualizarLinhaUsuario(user);
      carregarStats();
    } catch (falha) {
      toast(falha.message, "erro");
    }
  }

  function atualizarLinhaUsuario(user) {
    const indice = estado.usuarios.findIndex((item) => String(item.id) === String(user.id));
    if (indice < 0) return;
    estado.usuarios[indice] = { ...estado.usuarios[indice], ...user };
    const linhas = $("#corpo-usuarios").querySelectorAll("tr");
    if (linhas[indice]) linhas[indice].outerHTML = linhaUsuario(estado.usuarios[indice]);
  }

  // ---------------------------------------------------------- navegação

  function trocarAba(nome) {
    const assinaturas = nome === "assinaturas";
    $("#secao-assinaturas").classList.toggle("hidden", !assinaturas);
    $("#secao-usuarios").classList.toggle("hidden", assinaturas);
    $("#aba-assinaturas").classList.toggle("ativa", assinaturas);
    $("#aba-usuarios").classList.toggle("ativa", !assinaturas);
    if (assinaturas) {
      carregarAssinaturas(estado.paginaAssinaturas);
    } else {
      carregarUsuarios(estado.paginaUsuarios);
    }
  }

  // ---------------------------------------------------------- eventos

  function ligarEventos() {
    $("#form-login").addEventListener("submit", entrar);
    $("#btn-sair").addEventListener("click", sair);

    $("#btn-servidor").addEventListener("click", () => {
      const atual = apiBase();
      const novo = prompt("URL da API:", atual);
      if (novo === null) return;
      const valor = novo.trim();
      if (!/^https?:\/\//i.test(valor)) {
        toast("A URL precisa começar com http:// ou https://", "erro");
        return;
      }
      guardarApi(valor);
      toast("Servidor atualizado.", "ok");
      iniciarPainel({ email: sessionStorage.getItem(SS_EMAIL) });
    });

    $$(".aba").forEach((aba) => {
      aba.addEventListener("click", () => trocarAba(aba.dataset.aba));
    });

    // Filtros de assinaturas
    let timerBusca = null;
    $("#busca-assinaturas").addEventListener("input", (evento) => {
      clearTimeout(timerBusca);
      timerBusca = setTimeout(() => {
        estado.buscaAssinaturas = evento.target.value.trim();
        carregarAssinaturas(1);
      }, 450);
    });
    $("#filtro-status").addEventListener("change", (evento) => {
      estado.statusAssinaturas = evento.target.value;
      carregarAssinaturas(1);
    });
    $("#filtro-vencimento").addEventListener("change", (evento) => {
      estado.vencimentoAssinaturas = evento.target.value;
      carregarAssinaturas(1);
    });
    $("#btn-atualizar-assinaturas").addEventListener("click", () => {
      carregarStats();
      carregarAssinaturas(estado.paginaAssinaturas);
    });
    $("#pag-assinaturas-ant").addEventListener("click", () => {
      carregarAssinaturas(Math.max(1, estado.paginaAssinaturas - 1));
    });
    $("#pag-assinaturas-prox").addEventListener("click", () => {
      carregarAssinaturas(estado.paginaAssinaturas + 1);
    });

    // Ações da tabela de assinaturas
    $("#corpo-assinaturas").addEventListener("click", (evento) => {
      const botao = evento.target.closest("button[data-acao]");
      if (!botao) return;
      const sub = subPorId(botao.dataset.id);
      if (!sub) return;
      const acao = botao.dataset.acao;
      if (acao === "editar") abrirEditar(sub);
      else if (acao === "estender") abrirEstender(sub);
      else if (acao === "cancelar") abrirCancelar(sub);
      else if (acao === "reativar") reativar(sub);
    });

    // Filtros de usuários
    let timerUsuarios = null;
    $("#busca-usuarios").addEventListener("input", (evento) => {
      clearTimeout(timerUsuarios);
      timerUsuarios = setTimeout(() => {
        estado.buscaUsuarios = evento.target.value.trim();
        carregarUsuarios(1);
      }, 450);
    });
    $("#btn-atualizar-usuarios").addEventListener("click", () => {
      carregarUsuarios(estado.paginaUsuarios);
    });
    $("#pag-usuarios-ant").addEventListener("click", () => {
      carregarUsuarios(Math.max(1, estado.paginaUsuarios - 1));
    });
    $("#pag-usuarios-prox").addEventListener("click", () => {
      carregarUsuarios(estado.paginaUsuarios + 1);
    });

    $("#corpo-usuarios").addEventListener("click", (evento) => {
      const botao = evento.target.closest("button[data-acao]");
      if (!botao) return;
      const user = usuarioPorId(botao.dataset.id);
      if (!user) return;
      acaoUsuario(botao.dataset.acao, user, botao);
    });

    // Formulários dos diálogos
    $("#form-editar").addEventListener("submit", salvarEdicao);
    $("#form-estender").addEventListener("submit", salvarEstender);
    $("#form-cancelar").addEventListener("submit", salvarCancelamento);

    $$("#dlg-estender [data-dias]").forEach((botao) => {
      botao.addEventListener("click", () => {
        $("#estender-dias").value = botao.dataset.dias;
      });
    });

    $$("[data-fechar]").forEach((botao) => {
      botao.addEventListener("click", () => {
        const dlg = botao.closest("dialog");
        if (dlg) dlg.close();
      });
    });
  }

  // ---------------------------------------------------------- início

  async function iniciar() {
    ligarEventos();
    $("#login-api").value = apiBase();

    const token = sessionStorage.getItem(SS_ACCESS) || (() => {
      const sessao = sessaoDoApp();
      if (!sessao) return null;
      sessionStorage.setItem(SS_ACCESS, sessao.access);
      if (sessao.refresh) sessionStorage.setItem(SS_REFRESH, sessao.refresh);
      if (sessao.email) sessionStorage.setItem(SS_EMAIL, sessao.email);
      return sessao.access;
    })();

    if (!token) {
      mostrarLogin("");
      return;
    }

    try {
      const me = await api("/auth/me");
      if (!me || !me.is_admin) {
        limparSessao();
        mostrarLogin("Esta conta não é administradora.");
        return;
      }
      await iniciarPainel(me);
    } catch (_) {
      limparSessao();
      mostrarLogin("");
    }
  }

  document.addEventListener("DOMContentLoaded", iniciar);
})();
