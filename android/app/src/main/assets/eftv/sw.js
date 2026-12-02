/* EFTV - service worker antigo da raiz.
 *
 * O index.html da raiz agora usa o app de web/app (CSS/JS do PWA). Este
 * worker guardava a pagina antiga e podia continuar servindo o visual velho
 * mesmo depois da atualizacao. Ao ativar, ele limpa os caches, se desregistra
 * e recarrega as abas abertas.
 *
 * O app novo nao registra mais este arquivo: o index.html da raiz tem
 * data-sem-sw="1" e o pwa.js de web/app trata a migracao.
 */

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const chaves = await caches.keys();
      // Apaga apenas os caches do app antigo da raiz ("eftv-v1".."eftv-v7").
      // O cache do PWA em /web/app usa "eftv-web-v..." e nao deve ser perdido.
      await Promise.all(
        chaves
          .filter((chave) => chave.startsWith("eftv-v"))
          .map((chave) => caches.delete(chave))
      );
      await self.registration.unregister();
      const abas = await self.clients.matchAll({ type: "window" });
      abas.forEach((aba) => {
        aba.navigate(aba.url).catch(() => {});
      });
    })()
  );
});

self.addEventListener("fetch", () => {});
