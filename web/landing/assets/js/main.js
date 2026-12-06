/* ============================================================
   EFTV — Landing page
   Interações: header, menu mobile, reveals e FAQ
   ============================================================ */
(function () {
  "use strict";

  /* Header com fundo ao rolar */
  const header = document.querySelector(".site-header");
  const atualizarHeader = () => {
    if (!header) return;
    header.classList.toggle("scrolled", window.scrollY > 10);
  };
  atualizarHeader();
  window.addEventListener("scroll", atualizarHeader, { passive: true });

  /* Menu mobile */
  const botao = document.getElementById("menu-btn");
  const nav = document.getElementById("nav");

  function definirMenu(aberto) {
    if (!botao || !nav) return;
    nav.classList.toggle("open", aberto);
    document.body.classList.toggle("menu-open", aberto);
    botao.setAttribute("aria-expanded", String(aberto));
    botao.setAttribute("aria-label", aberto ? "Fechar menu" : "Abrir menu");
  }

  if (botao && nav) {
    botao.addEventListener("click", () => {
      definirMenu(!nav.classList.contains("open"));
    });

    nav.querySelectorAll("a").forEach((link) => {
      link.addEventListener("click", () => definirMenu(false));
    });

    document.addEventListener("keydown", (evento) => {
      if (evento.key === "Escape") definirMenu(false);
    });

    document.addEventListener("click", (evento) => {
      if (!nav.classList.contains("open")) return;
      if (nav.contains(evento.target) || botao.contains(evento.target)) return;
      definirMenu(false);
    });

    window.addEventListener("resize", () => {
      if (window.innerWidth > 1040) definirMenu(false);
    });
  }

  /* Revelar elementos ao entrar na tela */
  const reveals = document.querySelectorAll(".reveal");
  if ("IntersectionObserver" in window && reveals.length) {
    const observador = new IntersectionObserver(
      (entradas) => {
        entradas.forEach((entrada) => {
          if (!entrada.isIntersecting) return;
          entrada.target.classList.add("in");
          observador.unobserve(entrada.target);
        });
      },
      { rootMargin: "0px 0px -10% 0px", threshold: 0.08 }
    );
    reveals.forEach((elemento) => observador.observe(elemento));
  } else {
    reveals.forEach((elemento) => elemento.classList.add("in"));
  }

  /* FAQ: mantém apenas uma resposta aberta */
  const perguntas = Array.from(document.querySelectorAll(".faq-item"));
  perguntas.forEach((item) => {
    item.addEventListener("toggle", () => {
      if (!item.open) return;
      perguntas.forEach((outro) => {
        if (outro !== item) outro.open = false;
      });
    });
  });

  /* Ano no rodapé */
  const ano = document.getElementById("ano");
  if (ano) ano.textContent = String(new Date().getFullYear());
})();
