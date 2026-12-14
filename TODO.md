# Pendências — correções de 25/11/2026

> **Retomada em outra máquina:** leia `docs/ESTADO-ATUAL.md`. Ele tem versões,
> comandos de teste em 4G, hipóteses e o que falta para concluir.

## TV: abertura lenta e catálogo por tipo (14/12/2026 - PWA 1.4.34, cache v49)

- [x] **Diagnóstico**: com 57.364 cards (2.358 canais, 45.261 filmes, 9.745
  séries), a abertura baixava 12,3 MB (1,9 MB gzip) e parseava/normalizava tudo
  antes da primeira tela. Com CPU 6× mais lenta (simulando TV) levava ~12,5 s
  até os cards e travava a thread por 2,5–4,8 s. Reabrir com o cache inteiro
  ainda custava ~4 s (structured clone de 57 mil itens).
- [x] **Servidor**: `/api/catalogo-leve.json?tipo=canal|filme|serie` devolve só
  um tipo, com `parcial: true` e `total`. As quatro variantes (completa + 3
  tipos) são geradas uma vez por versão e ficam em cache como gzip; sem tipo, a
  resposta completa continua igual para clientes antigos. Teste novo em
  `tests/test_server_http.py::test_catalogo_leve_por_tipo`.
- [x] **Abertura**: o app pede primeiro `tipo=canal` (~450 KB crus / 14 KB gzip
  no catálogo sintético) e só baixa filmes (~9 MB) ou séries (~2,5 MB) ao abrir
  a aba. Busca, favoritos, continuar assistindo e recentes carregam os tipos que
  faltam, com aviso "Carregando …"; deep link `?canal=` também completa o
  catálogo antes de procurar o item.
- [x] **Cache por tipo (versão 8)**: IndexedDB guarda `atual:canal`,
  `atual:filme` e `atual:serie` separados, com o JSON bruto do servidor em
  texto (clone rápido). A abertura lê só os canais; abrir Filmes/Séries lê
  apenas aquele registro. Metadados leves em `eftv:catalog_meta` guardam a
  versão do servidor (`atualizadoEm|processo`) e quais tipos estão no banco.
- [x] **Travamentos evitados**: `normalizarCanaisLocal` não reagrupa séries nem
  refaz slugs em respostas já agrupadas; a categoria virtual "Abertos" só é
  calculada para canais; a checagem de adulto virou uma regex (sem `normalize`
  por item); a gravação do cache grande acontece em `requestIdleCallback`, fora
  do caminho dos cards.
- [x] **Aba Filmes/Séries**: `localeCompare("pt-BR")` em 45 mil filmes custava
  mais de 1 s na TV; a ordenação agora usa uma chave sem acento/caixa e
  comparação nativa. Também saiu o `podeMostrar` duplicado (o `filtrar` já
  remove adulto) e os chips reaproveitam a lista de categorias do render.
- [x] **Medido no PC com CPU 6×** (catálogo sintético de 57.364 itens): abertura
  ~1,5–2,0 s (cards logo após o JSON) contra ~12,5 s; Filmes ~0,8–1,5 s;
  Séries ~0,4–0,9 s; reabertura quente ~1,0–1,4 s sem rede. Testes de fluxo:
  ao vivo abre player, filme abre detalhes→player, série abre modal→episódio,
  busca carrega os três tipos. Scripts em
  `%TEMP%\opencode\testar-lazy.js` e `testar-fluxos.js` (fora do repositório).
- [x] **Validado com o catálogo REAL do celular** por um proxy local que divide
  o JSON em tipos (sem atualizar o celular): 57.364 cards, 42 KB gzip de canais,
  1,31 MB de filmes e 514 KB de séries. CPU 6×: abertura ~1,6 s, Filmes ~1,7 s,
  Séries ~1,1 s, busca ~0,6 s, reabertura quente ~1,0 s sem request. Fluxos com
  dados reais (ao vivo, filme, série/episódio, busca) sem erro de JS; o canal ao
  vivo chegou a "Ao vivo", mas o primeiro frame levou ~14 s no teste por causa
  da origem/telefone (dois manifests + segmento de 2,4 MB; não é o catálogo).
- [x] **Logos não travam mais o player**: cada logo do provedor passa pelo
  telefone; uma tela com vários pôsteres abria todas as conexões e o
  `/api/canal`/vídeo ficava na fila. Agora só carregam logos perto da tela, no
  máximo 2 por vez, com prazo de 8 s, e a fila pausa enquanto o player está
  aberto. Com o catálogo real, o filme reproduziu em ~6–8 s e o episódio em
  ~4–6 s; o canal chegou a "Ao vivo" em ~8–14 s (latência do provedor).
- [x] **Diagnóstico do "filme não abre" no teste**: o proxy de teste bufferizava
  o mp4 inteiro (1,8 GB) antes de repassar; com streaming e Range o vídeo abriu.
  O `server.py` real já repassa em blocos de 16 KB com `Content-Range`.
- [x] **Compatibilidade**: com o `server.py` antigo (ignora `?tipo`), o cliente
  recebe o catálogo inteiro sem `parcial` e funciona como antes; cache completo
  segue no registro `atual`. Medido direto no celular antigo: abertura em 4,9 s
  (1,9 MB gzip) com tarefa longa de 1,8 s na CPU 6×.
- [ ] **Atualizar o celular do cliente**:
  `eftv-atualizar && eftv-fundo` e reabrir a TV (o SW v49 troca o cache; 5
  toques em "Web PWA · v1.4.34" ou Ajustes → Atualizar app se precisar). Depois
  validar ao vivo, filme e série com os streams reais e comparar a abertura.
- [ ] **APK**: sincronizar `android/app/src/main/assets/eftv/web/...` (ainda tem
  web 1.4.12/player antigo) antes de uma próxima release.

## TV: séries e HLS (14/12/2026 - PWA 1.4.33, cache v48)

- [x] **Episódio de série não abria**: o item do episódio tem `tipo: "serie"` e
  `serieKey`, então `abrirPlayer` o tratava como card de série, buscava os
  episódios de novo e reabria o modal em loop. Agora só o card (sem
  temporada/episódio) passa por esse caminho.
- [x] **HLS parado em "Carregando…"**: `_loadHls` criava o hls.js mas nunca
  chamava `attachMedia`/`loadSource`; nenhuma TV/PC conseguia tocar HLS pelo
  hls.js. Corrigido no `player.js`.
- [x] **Vendor local dava 404 na raiz**: o `server.py` serve o espelho em `/` e
  o app em `/web/app/`; `assets/vendor/*` resolvido pela URL da página caía no
  CDN. O caminho agora sai do próprio `player.js` (`RAIZ_APP`).
- [x] **Canal ao vivo na TV** (1.4.33): o ao vivo volta a tocar pelo
  decodificador nativo do aparelho (abre HEVC/AC-3, que o MSE do hls.js não
  abre), com queda automática para o hls.js se o nativo recusar. Séries e
  filmes continuam no hls.js.
- [x] **Validado no PC** com servidor local de teste: canal ao vivo
  ("Ao vivo"), episódio de série ("Reproduzindo", buffer 4) e blocos `.ts`
  passando por `/api/v/`. Também com user-agent de Tizen: ao vivo direto no
  `/api/v/*.m3u8` (nativo) e série no hls.js.
- [ ] **Validar na TV do cliente**: atualizar o celular
  (`git fetch origin main && git reset --hard origin/main && eftv-fundo`),
  reabrir a página na TV e testar canal, filme e série.
- [ ] **APK**: `android/app/src/main/assets/eftv/web/...` ainda tem a cópia
  antiga do player; sincronizar antes de uma próxima release Android.

## Minha conta no APK (07/12/2026 - Android 1.5.39)

- [x] **Hub único no menu**: **Minha conta** reúne as abas Assinatura, Perfil,
  Pagamentos e Dispositivos. Os itens separados de assinatura/aparelho saíram
  do menu; **Trocar de perfil** continua separado (perfil de exibição).
- [x] **Somente a própria conta**: todas as chamadas usam o token do assinante
  (`/auth/me`, `/subscriptions/current`, `/subscriptions/me/payments`,
  `/player/device`); nenhum endpoint administrativo. O hub fica oculto no modo
  local/sem sessão.
- [x] **Perfil e segurança**: nome/WhatsApp editáveis, e-mail somente leitura,
  status de confirmação, troca de senha com a senha atual e logout automático
  depois da alteração. Exclusão de conta reutiliza o fluxo das Configurações.
- [x] **Pagamentos**: endpoint novo `GET /subscriptions/me/payments`, limitado
  às cobranças do usuário e sem o metadata bruto do Mercado Pago; lista com
  data, valor, forma de pagamento e status.
- [x] **Dispositivos**: lista com vínculo/último acesso, desvincular o aparelho
  atual e liberar todos.
- [x] **Integração**: menu principal, aba Assinatura do player bloqueado,
  preferência **Minha conta** nas Configurações e deep link de pagamento.
- [x] **Testes**: `pytest` 379 passando, `assembleDebug`, `assembleRelease`
  (R8) e `aapt2` confirmando `versionCode 64`/`1.5.39`.
- [x] **Release `v1.5.39`**: workflow `47917311299` concluído em 2m42s; APK
  com 43.419.526 bytes, SHA-256
  `0b3d1d1c2ad56a5d638139f2af35b5e75a77f5d782c91a3cb92682fd1f46c3e6`,
  ABIs `arm64-v8a`/`x86_64` e assinatura `b23096e6…`. `GET /app/version`
  confirmado em `64/1.5.39`.
- [ ] **Validar no aparelho do cliente**: instalar a 1.5.39, abrir
  **menu → Minha conta**, conferir as quatro abas, salvar nome/WhatsApp, trocar
  a senha, ver os pagamentos e desvincular/liberar aparelhos.

## Importar playlist e remover demonstração (02/12/2026 - PWA 1.4.12 / Android 1.5.37)

- [x] **Remover demonstração**: saíram `DEMO_CANAIS`, `DEMO_CATEGORIAS`,
  `usarDemo()`, `DEMO_MODE`/`DEMO_FALLBACK`, `sessaoLocal`/`demo-access`, o
  aviso de demonstração, o checkout simulado e o vídeo `demo.mp4` como fonte.
  Caches antigos com `demo: true` continuam sendo ignorados.
- [x] **Tela de importação**: `#view-importar` com link M3U/M3U8, upload de
  arquivo, resumo de playlists/canais, “Remover todas” e mensagens de sucesso
  ou erro. Sem catálogo, a abertura cai direto nela; a lista Ao Vivo ganhou o
  botão “Importar playlist”.
- [x] **Disponibilidade**: `/api/status` devolve `readonly`; o menu só aparece
  com `disponivel=true`, `mesmoServidor=true` e `readonly=false`. No PWA
  público fica oculto; na página local do APK agora aparece, porque o
  `eftv_runner.py` não define mais `EFTV_PLAYLIST_READONLY`.
- [x] **Teste no navegador**: com `server.py` em `127.0.0.1:8124`, importou M3U
  de teste por arquivo e por link, exibiu “2 canais importados” / “1 playlist ·
  2 canais” e “Remover todas” limpou tudo sem erros de console.
- [x] **Versões**: PWA `1.4.12` (SW `eftv-web-v25`), assets sincronizados no
  Android, APK `1.5.37` (`versionCode 62`).
- [x] **Conferir a release `v1.5.37`**: workflow `46963942673` concluído em
  4m15s; APK com 43.367.202 bytes, SHA-256
  `311e388086f450a54719566d7cc2385be8b1ced3283a0b0934545c0506bc6f75`,
  `versionCode 62`, `versionName 1.5.37`, ABIs `arm64-v8a`/`x86_64` e a mesma
  assinatura `b23096e6…`. `GET /app/version` confirmado em `62/1.5.37`.
- [ ] **Validar no aparelho do cliente**: instalar a 1.5.38 e conferir que a
  página local abre sem demonstração e aceita importar/trocar/remover playlist.

## Temporadas agrupadas na página local/web (07/12/2026)

- [x] **Agrupamento igual ao Android**: dedupe por `(temporada, episódio)`,
  temporadas ordenadas, “Especiais” para a temporada 0, abas ocultas quando há
  uma só temporada e resumo com contagem única.
- [x] **Catálogo local**: episódios de série deixam de virar canais avulsos e
  passam a formar um card de série; cada episódio guarda o `slug` do
  `/api/canal` para o player resolver a fonte.
- [x] **Retomada**: o modal abre na temporada/episódio assistido (progresso
  acima de 30 s), como no Android.
- [x] **Teste no navegador**: playlist com temporadas 0, 1 e 2, episódio
  repetido, troca de abas, uma temporada (abas ocultas) e retomada na
  temporada 2.
- [x] **Release `v1.5.38`**: workflow `47911967340` concluído com sucesso; APK
  com 43.368.273 bytes, SHA-256
  `99597899e92f25ef13b8064955b47be9fe0a20202638893acb265e2a6685334f`,
  `versionCode 63`, `versionName 1.5.38`, ABIs `arm64-v8a`/`x86_64` e a mesma
  assinatura `b23096e6…`. `GET /app/version` confirmado em `63/1.5.38`.
- [ ] **Validar no aparelho do cliente** junto com o APK 1.5.38.

## Página local com o estilo do PWA (02/12/2026 — Android 1.5.36)

- [x] **Diagnóstico**: o `index.html` da raiz já carregava o CSS/JS de
  `web/app` (commit `32e3a16`), mas o `syncEftvAssets` copiava só `assets/**`.
  A página local dentro do APK abria sem estilo e sem os scripts do PWA.
- [x] **Correção do build**: `syncEftvAssets` agora copia `web/app/**` e as
  páginas `termos.html`, `privacidade.html` e `checkout.html`, excluindo
  `web/app/assets/img/screens/**` (~1,4 MB a menos).
- [x] **Cache antigo do navegador**: o `sw.js` da raiz virou um worker de
  migração que apaga só caches `eftv-v*`, se desregistra e recarrega as abas;
  o cache `eftv-web-v24` do PWA continua intacto.
- [x] **Teste local**: `python -m http.server 8125` entregou `/`, o CSS, o
  `app.js`, `termos.html`, `privacidade.html` e `checkout.html` com 200; no
  navegador o fundo ficou `rgb(5, 11, 22)`, fonte Inter e header
  `top-app-bar`. O 404 de `/api/status` é esperado no servidor estático.
- [x] **Publicar `v1.5.36` (61)** pelo workflow Android Release e conferir o
  APK assinado (tamanho, SHA-256, `aapt2 dump badging`). Run `46957011431`
  concluído em 5m35s; APK com 43.365.486 bytes e SHA-256
  `fc7f112c0949e1359e34a0a40f658473fd98ba7facd88d89f43e8d59eb3ffb1d`.
- [ ] **Validar no aparelho do cliente**: instalar a 1.5.37 e conferir a
  página local com o estilo novo e a importação completa. Se ainda fechar,
  copiar o texto do diálogo “A importação foi interrompida”.

## Importação interrompida em listas grandes (30/11/2026 — Android 1.5.35)

- [x] **Diagnóstico**: a 1.5.34 instala e abre no SM-A127M (Android 13, 4 KB,
  `arm64-v8a`, 3,7 GB de RAM), mas o app fecha durante a importação. O maior
  suspeito é memória: o fallback do backend duplicava a playlist em
  `String` + `ByteArray`, o proxy Python bufferizava até 128 MB e
  `OutOfMemoryError` não era capturado.
- [x] **Correção**: fallback do backend em streaming (`playlistStream`);
  `/api/playlist-remote` com blocos de 64 KB e `Transfer-Encoding: chunked`
  no `server.py` do Android e da raiz; parser em passada única; índice de
  séries mantido só incrementalmente; captura de `Throwable`/OOM no repositório
  e na UI; `largeHeap="true"`; `ImportTrace`/`CrashLog` persistentes e diálogo
  “A importação foi interrompida” na abertura seguinte.
- [x] **Testes locais**: `:app:compileDebugKotlin`, `:app:testDebugUnitTest`,
  `python -m py_compile server.py` e `python -m unittest tests.test_server_http`.
- [x] **Publicar `v1.5.35` (60)** pelo workflow Android Release e conferir o
  APK assinado (tamanho, SHA-256, `aapt2 dump badging`). Run `46504223046`
  concluído em 3m59s; APK com 42.865.077 bytes, SHA-256
  `8e618ab9cea450a9842b645a563f0cf24e1792eaf6e6dd407df044aecc076fa6`,
  `versionCode 60`, `versionName 1.5.35`, ABIs `arm64-v8a`/`x86_64` e a mesma
  assinatura das versões anteriores.
- [x] **Conferir o feed**: `GET /app/version` responde `60/1.5.35` e aponta
  para a release `v1.5.35`.
- [ ] **Validar no aparelho do cliente**: instalar a 1.5.36 e importar. Se
  ainda fechar, reabrir e copiar o texto do diálogo “A importação foi
  interrompida” (fase, itens, heap e stacktrace).

## Correção de abertura em Android 15/16 — 16 KB (30/11/2026 — Android 1.5.34)

- [x] **Diagnóstico**: o APK 1.5.33 (Chaquopy 15/Python 3.12) tem `.so` com
  `p_align=0x1000` (4 KB). Em aparelho com Android 15/16 e páginas de 16 KB, o
  `libpython3.12.so` não carrega no `Python.start`; o app instala mas entra em
  loop de “parou”. O mesmo APK funciona em aparelhos de 4 KB.
- [x] **Correção**: Chaquopy 17.2.0 + Python 3.14 + AGP 8.5.1; todas as `.so`
  (de `lib/` e de `assets/chaquopy`) com `p_align=0x4000` e dados no ZIP em
  offsets de 16 KB. `extractNativeLibs=false` mantido.
- [x] **Proteção de startup**: `StartupState` captura falhas nativas, registra
  em `/app/crashes` e mostra diálogo com detalhes; o app não morre antes do
  login.
- [x] **Testes**: `:app:testReleaseUnitTest` e `:app:assembleRelease` OK;
  smoke test do servidor com Python 3.14 OK (`/api/status` e playlist fixa).
- [x] **Publicar `v1.5.34` (59)** pelo workflow Android Release e conferir o
  APK assinado (tamanho, SHA-256, `aapt2 dump badging`). Run `46489841577`
  concluído em 3m23s; APK com 42.861.841 bytes, SHA-256
  `319e1ccd542003bb80a91d125b5f20d3bd79dc8db2d8fcec41e0397fec87baa4`,
  assinatura `b23096e6…`, `versionCode 59`, `versionName 1.5.34`, ABIs
  `arm64-v8a`/`x86_64` e todas as `.so` em 16 KB.
- [x] **Conferir o feed da release v1.5.34**: `GET /app/version` responde
  59/1.5.34 e aponta para a release via `version.json`; as env vars
  `APP_LATEST_*` ficam como reserva (`render.yaml` já está em 59/1.5.34). As
  `notes` ainda vêm do `APP_UPDATE_NOTES` antigo do Render — troca manual
  opcional.
- [x] **Validar no aparelho do cliente** (modelo/Android/erro exato): a 1.5.34
  instalou e abriu no SM-A127M (Android 13, 4 KB), mas fechou durante a
  importação. A correção de memória está na 1.5.35; a validação final continua
  pendente na seção acima.

## Catálogo e streams pelo Render, sem o PC ligado (1.4.11, 29/11/2026)

- [x] **Backend: catálogo sem URLs** (`GET /player/catalogo`): autenticado por
  assinatura ativa + aparelho, baixa a playlist licenciada, monta até 50.000
  canais com `ref` opaca (sha256), `streamType`, `categoria`, `aoVivo` e
  `logo`, e devolve `streamToken` de 6 h + URL do proxy. Nenhuma URL do
  provedor chega ao navegador.
- [x] **Backend: renovação do token** (`GET /player/catalogo/token`) sem
  baixar o catálogo de novo.
- [x] **Backend: proxy de streams** (`GET /player/proxy?ref=&token=`): valida
  `type=stream` + `scope=catalog`, resolve a ref no servidor, repassa `Range`
  e reescreve manifestos HLS para os segmentos também passarem pelo proxy.
  A URL pública do manifesto respeita `X-Forwarded-Proto/Host` do Render.
- [x] **PWA 1.4.11 (SW `eftv-web-v24`)**: quando não há `server.py`, a lista
  vem do Render; o player monta `/player/proxy?ref=...&token=...`; o token
  fica só em memória e é renovado perto de expirar. Cache sanitizado aceita
  `fonte: "render"` e continua tocando offline por 6 h.
- [x] **Testes**: `backend/tests/test_catalog.py` (parser, refs, token,
  reescrita HLS, auth do proxy) e `testar-app.js` com o caminho Render
  (catálogo e URL do player). Backend: 365 testes passando.
- [x] **Deploy do backend no Render** concluído pelo CI em 29/11: as rotas
  novas já respondem em produção (`/player/catalogo` e `/player/proxy` dão
  401 sem token, em vez de 404).
- [ ] **Validar no link público** com o PC desligado: catálogo, canal ao vivo,
  filme e troca de qualidade/segmentos HLS.
- [!] **Atenção:** o `/health` de produção mostra que o host da playlist
  configurada responde uma página “Welcome to nginx!” para o Render. O
  catálogo cai então na cópia em cache enviada por um admin. Se os streams
  usarem o mesmo host bloqueado, o vídeo não toca pelo Render — nesse caso o
  provedor está barrando o Render e será preciso outro host/URL de lista ou o
  túnel para o PC.

## Metadados completos de filmes e séries (28/11/2026 — web 1.4.2 / Android 1.5.33)

- [x] **Web/PWA 1.4.2 (SW `eftv-web-v14`)**: `metadata.js` reescrito com
  limpeza robusta de título (prefixos do provedor/grupo, qualidade, idioma,
  marcadores de episódio; anos do título preservados), variantes de busca,
  desempate por ano, Wikidata PT-first + Wikipédia + TVMaze em paralelo, limite
  de 7 s por fonte, repetição em 429/5xx com `Retry-After`, deduplicação e cache
  `eftv:metadata:v2` (sucesso 30 dias, “não encontrado” 1 hora; falha de
  rede/429 nunca é cacheada).
- [x] **Ficha no web**: sinopse, ano, elenco, direção, roteiro, gêneros,
  duração, nota, país, idioma, emissora, temporadas/episódios, situação, pôster
  da API como reserva da logo e link da fonte, nos modais de filme e série.
- [x] **Android 1.5.33 (`versionCode 58`)**: `TitleMetadataRepository` com a
  mesma limpeza, fontes, campos, cache e deduplicação; `DetailsActivity` e
  `SeriesActivity` mostram a ficha, o pôster da API e o link da fonte clicável.
- [x] **Testes**: `testar-metadados.js` 14/14, `testar-playlist.js` 9/9,
  `testar-app.js` completo, `:app:testDebugUnitTest` e `assembleRelease` OK.
- [x] **Release `v1.5.33` publicada** pelo workflow Android Release (3m42s):
  <https://github.com/EvertonFagundes/eftv/releases/tag/v1.5.33>. APK com
  40.066.952 bytes, SHA-256
  `8530ecc9706f20cfa94fb21d772c05ac5eac855142bd6a095da2c6f22c1a162b`,
  assinatura SHA-256 `b23096e6…` (a mesma das versões anteriores), `versionCode
  58` e `versionName 1.5.33`.
- [x] **PWA 1.4.2 publicado e validado no navegador real** (GitHub Pages,
  `eftv-web-v14`): “Matrix” retornou sinopse PT, 1999, elenco, direção,
  roteiro, gêneros, 136 min, país, idioma, pôster e fonte em 2,5 s; “Breaking
  Bad” retornou 2008, ★ 9,2, 5 temporadas, 62 episódios, AMC, situação
  “Encerrada”, elenco, direção, país, idioma, pôster e fonte em 1,5 s. A ficha
  renderizou nos modais de filme e série, com pôster e link clicável.
- [x] **Deploy do backend 1.2.8** para o `/app/version` ler o `version.json` da
  release (a `v1.5.33` já tem o asset). Validado em 28/11: o CI passou pelo
  `deploy-render` e a produção responde `version=1.2.8`, `/app/version` =
  `58/1.5.33` e `/health` também passa a mostrar 58/1.5.33 depois da primeira
  consulta. Não é mais preciso editar as env vars de versão a cada release.
- [ ] **Validar no aparelho** a ficha completa, o pôster da API e o link da
  fonte em um filme e em uma série reais.

## Lista sempre pelo servidor local, nunca pelo navegador (1.4.10, 29/11/2026)

- [x] **PWA publicado acha o server.py sozinho**: em GitHub Pages, o app testa
  `http://127.0.0.1:3000` e `http://localhost:3000` (localhost é origem
  confiável mesmo em página HTTPS) e usa o servidor local quando ele responde.
- [x] **Fim do 403 “só pode ser obtida pelo aplicativo”**: a PWA não chama mais
  `/player/playlist` nem `/player/playlist-text` no navegador. Quem busca a
  lista no Render é o `server.py` (`/api/playlists/from-backend`), que devolve
  o catálogo sem URLs.
- [x] **Mensagem clara sem servidor local**: “Conecte o servidor local
  (server.py) para carregar a lista. É ele que busca o catálogo no Render.”
- [x] **Cache local continua valendo offline**: o catálogo local salvo não é
  mais descartado só porque o servidor não respondeu.
- [x] **Preflight do server.py** responde
  `Access-Control-Allow-Private-Network: true` quando o Chrome pede, para a
  página pública acessar a rede local.
- [x] **PWA 1.4.10 (SW `eftv-web-v23`)**.
- [x] **Testes atualizados**: o `testar-app.js` agora simula o servidor local e
  verifica que o navegador **não** pede a playlist ao backend.

## Validação amigável nos formulários (1.4.9, 29/11/2026)

- [x] **E-mail conferido antes da API**: login, cadastro e recuperação de senha
  avisam “Informe um e-mail válido” na hora, sem ida ao backend.
- [x] **Senha e código**: cadastro/redefinição exigem ao menos 8 caracteres e o
  código recebido por e-mail, com mensagens em português.
- [x] **422 sem texto em inglês**: erros de validação do FastAPI agora mostram
  “Confira os dados informados.” em vez da mensagem crua do Pydantic.
- [x] **PWA 1.4.9 (SW `eftv-web-v22`)**.

## Retorno visual em cada clique (1.4.8, 29/11/2026)

- [x] **Botão ocupado**: ao tocar em ações que dependem da rede (entrar, criar
  conta, recuperar senha, checkout cartão/Pix, cancelar, restaurar, revogar
  aparelhos, sair, atualizar catálogo, testar proxy, limpar cache, verificar
  atualização, salvar/excluir perfil) o botão é desabilitado, troca o texto
  (“Entrando…”, “Abrindo checkout…”, “Atualizando…”) e mostra um spinner.
- [x] **Botões só de ícone** (ex.: “Atualizar lista”): o spinner substitui o
  ícone, sem alargar o botão nem perder o `aria-label`.
- [x] **Aviso de atualização do PWA**: o botão “Atualizar” também mostra
  “Atualizando…” até o reload.
- [x] **Mensagens de erro mais claras**: 422 agora mostra o primeiro erro de
  validação do backend e 429 avisa para aguardar, em vez de “Erro HTTP 422”.
- [x] **PWA 1.4.8 (SW `eftv-web-v21`)**.
- [x] **Service worker revalida de verdade**: o `networkFirst` de HTML/JS/CSS
  usa `cache: "no-cache"`, então o navegador não reaproveita uma cópia velha por
  heurística de `Last-Modified`; se nada mudou, o servidor responde 304.
- [x] **Validado no navegador**: login mostrou “Entrando…” e restaurou “Entrar”;
  “Atualizar lista” ativou `aria-busy`, spinner e voltou ao normal.
- [x] **Teste estável**: `testar-app.js` passou a esperar o modal de série/filme
  ficar pronto em vez de usar tempo fixo, eliminando falha intermitente.

## Conexão limpa: cache por versão e menos reimportações (1.4.7, 29/11/2026)

- [x] **`/api/status` expõe `atualizadoEm`**: o PWA sabe a versão do catálogo
  local sem baixá-lo.
- [x] **IndexedDB reaproveitado por versão**: enquanto o `atualizadoEm` do
  servidor não muda, o app usa o catálogo salvo mesmo depois das 6h; só baixa
  os ~12 MB quando a lista muda de verdade.
- [x] **Importação sob demanda**: a M3U do backend (dezenas de MB) só é
  reimportada quando o catálogo local está vazio, venceu (6h) ou o usuário toca
  em “Atualizar”. Antes, toda abertura com sessão reimportava a lista inteira.
- [x] **`carregarLocal` com cache**: abrir o app sem login não baixa o catálogo
  de novo se a versão do servidor não mudou.
- [x] **Logos e capas com cache**: o proxy envia
  `Cache-Control: public, max-age=86400, immutable` para imagens; streams e
  manifests continuam `no-store`. Evita rebaixar cada logo a cada rolagem.
- [x] **Timeout correto**: a importação usa `PLAYLIST_TIMEOUT` (90 s), não o
  timeout curto de stream.
- [x] **PWA 1.4.7 (SW `eftv-web-v20`)**.
- [x] **Validado no navegador**: primeira carga fez só `/api/catalogo.json`
  (sem `from-backend`); a segunda não fez nenhuma requisição (463 ms lendo o
  IndexedDB); logo respondeu com cache de 1 dia.

## Placeholder sem texto de demonstração (1.4.6, 29/11/2026)

- [x] **`placeholder-poster.svg`**: removido o texto “Conteúdo de demonstração —
  configure a API para assistir” e o `aria-label` de demonstração. O pôster do
  player e o fallback de logo agora mostram só a marca EFTV, porque o catálogo
  exibido é real.
- [x] **PWA 1.4.6 (SW `eftv-web-v19`)**: cache novo para o SVG atualizado chegar
  aos aparelhos que já tinham a versão anterior.

## Segurança: playlist e credenciais fora do navegador (1.4.5, 28/11/2026)

- [x] **`app.py` removido**: tinha senha padrão hardcoded (`EFTV_API_PASSWORD`)
  e mostrava a senha na página inicial. Não estava no ar (Render usa
  `backend/`), mas era um risco latente.
- [x] **Proxy por referência opaca**: `proxy_url()` passou a devolver
  `/api/proxy?ref=<sha256>`; a URL do provedor (com usuário/senha) fica só na
  memória do `server.py`. O `?url=` continua aceito apenas como compatibilidade
  do app Android antigo.
- [x] **Importação servidor-a-servidor**: `POST /api/playlists/from-backend`
  recebe só o token da sessão e o `device_id`; o `server.py` busca a M3U no
  Render (allowlist `eftv.onrender.com`/`app.eftv.com.br`, só HTTPS) e monta o
  catálogo. A M3U e as credenciais nunca passam pelo navegador.
- [x] **Cache sanitizado**: `catalog.js` remove `url`/`headers` (inclusive dos
  episódios) antes de gravar no IndexedDB (`sanitizado: true`). Cache sem URLs
  que não seja `fonte=local` força nova busca para poder tocar.
- [x] **Backend recusa navegador**: `/player/playlist` e `/player/playlist-text`
  respondem `403` quando a requisição tem `Origin` ou `Sec-Fetch-*`; só
  app/servidor local (servidor-a-servidor) recebe a playlist. Testes em
  `backend/tests/test_player.py`.
- [x] **Headers de segurança no `server.py`**: CSP, `nosniff`,
  `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`,
  `Permissions-Policy`, COOP em todas as respostas.
- [x] **PWA 1.4.5 (SW `eftv-web-v18`)**: reprodução resolve a URL pelo slug no
  servidor local; item real sem URL mostra erro em vez do vídeo de demonstração.
  Se o access token venceu, `importarBackend()` renova a sessão (`/auth/refresh`)
  e tenta de novo; o servidor local mapeia 401 do backend para 401 e o PWA
  reenvia o token novo, sem buscar a playlist no navegador.
- [x] **Validado no navegador real (localhost:3000)**: catálogo `fonte=local`
  com 50.000 itens e nenhum `url`; canal tocou com
  `src=/api/proxy?ref=…`; cache `sanitizado: true`; `/api/canal` devolve só
  refs. Sem sessão, o catálogo local continua tocando. Testes do backend: 351
  passando; `node web/tools/testar-app.js` completo.

## Capas de série na web (1.4.3, 28/11/2026)

- [x] **Cards de série ignoram o logo do provedor**: ele costuma apontar para
  arte de outro título. A capa passa a vir da API pelo título, como no Android.
- [x] **Backend `GET /app/series-cover`**: consulta o IMDb (sugestões) e cai
  para o TVMaze; devolve `cover_url` ou `null`. Cache em memória de 24 h
  (sucesso) e 6 h (sem capa), com deduplicação de buscas simultâneas.
- [x] **PWA 1.4.3 (SW `eftv-web-v16`)**: busca preguiçosa só dos cards visíveis,
  no máximo 4 por vez, cache no `localStorage` e fallback para o gradiente com
  as iniciais. O modal da série também ignora o logo do provedor.
- [x] **Testes**: `node web/tools/testar-series-cover.js` 8/8, backend
  `tests/test_series_cover.py` 17/17 e suíte completa 325 testes.
- [x] **Validado no navegador real (28/11)**: backend 1.2.9 publicado pelo CI
  (`/health` = 1.2.9); `/app/series-cover?title=Round%206` devolve a capa do
  IMDb com CORS liberado para o GitHub Pages. No PWA publicado, um card de
  “Round 6” com `tvg-logo` errado ignorou o logo do provedor e carregou o
  pôster do IMDb (1383×2048), com cache no `localStorage`; o modal segue o
  mesmo caminho. Console sem erros novos (só o 404 antigo de `/api/status`).

## Web/PWA em qualquer navegador (28/11/2026)

O bloqueio do catálogo no navegador não é falta de tela: é provisionamento
(backend vazio/geobloqueado) + CORS/mixed content nos streams. O PWA já sabe
usar um proxy HTTPS quando `PROXY_URL` está configurado; faltava um proxy
público pronto para deploy.

- [x] **Worker de proxy HTTPS** em `proxy/` com `/api/status`,
  `/api/playlist-remote` e `/api/proxy`; reescreve HLS/DASH, repassa Range,
  libera CORS só para `ALLOWED_ORIGINS`, bloqueia IPs privados e só acessa
  hosts em `ALLOWED_HOSTS`.
- [x] **Testes do Worker** (`proxy/test/proxy.test.js`): 12 testes de
  segurança, CORS, HLS/DASH e rotas.
- [x] **Diagnóstico seguro** em `web/tools/diagnostico-provedor.js`: baixa a
  playlist, testa CORS/HTTPS do primeiro stream e valida o proxy sem imprimir
  URL/credenciais.
- [x] **Túnel residencial validado**: `node web/tools/tunel.js` sobe o
  `server.py` e um Quick Tunnel, libera o Host e espera `/api/status` local e
  público. Teste ponta a ponta com provedor falso confirmou catálogo,
  `/api/canal`, manifesto HLS reescrito e CORS em `/api/status`,
  `/api/catalogo.json`, `/api/canal` e `/api/proxy`.
- [x] **CORS e segurança do servidor**: `/api/catalogo.json` libera CORS para o
  PWA remoto; `/data/`, `/android/`, `/backend/`, caminhos com ponto, backups
  (`*.m3u`, `*.jks`, `*.enc`, `*.log`) e versões codificadas ou com ponto/espaço
  final do Windows (`%2e`, `data.`) são bloqueados no servidor estático para não
  expor `playlists.json`, `.git` ou `local.properties` pelo túnel.
- [x] **Documentação**: `proxy/README.md`, `web/README.md` e
  `web/CONTINUAR.md`.
- [ ] **Publicar o Worker** (Cloudflare): `cd proxy`, `npx wrangler login`,
  ajustar `ALLOWED_HOSTS` e `npx wrangler deploy`; ou configurar os secrets
  `CLOUDFLARE_API_TOKEN`/`CLOUDFLARE_ACCOUNT_ID` e rodar o workflow
  **Proxy HTTPS** (copie `proxy/workflow-proxy.yml` para
  `.github/workflows/proxy.yml` pela interface do GitHub).
- [ ] **Rodar o diagnóstico na rede do provedor** com a URL real e `--proxy`;
  guardar apenas o resumo (sem URL). Se o provedor bloquear a Cloudflare, usar
  `server.py` + Cloudflare Tunnel.
- [ ] **Testar o túnel com a URL real**: `node web/tools/tunel.js` (ou
  `--proxy <proxy-da-rede>` se o provedor exigir), abrir `<url>/`, adicionar a
  playlist e validar live/filme/série; depois reiniciar com `--readonly`.
- [ ] **Configurar o proxy no PWA**: Ajustes → Servidor/proxy → colar a URL →
  Testar; para fixar em todas as instalações, preencher `PROXY_URL` em
  `web/app/assets/js/config.js` e publicar nova versão do PWA.
- [ ] **Validar conteúdo real** em Android Chrome, iPhone Safari e desktop:
  catálogo, canal ao vivo, filme, série, legenda e retomada.
- [x] **Cache da playlist no Render**: upload feito com
  `backend/scripts/upload_playlist_cache.py` (85.371.452 bytes crus,
  7.949.141 gzip). `/player/playlist-text` responde `200` com M3U de
  332.971 entradas, então o catálogo real carrega mesmo quando o provedor
  não é alcançável direto pelo backend.
- [ ] **Se o Worker não alcançar o provedor**, repetir o upload do cache em uma
  rede autorizada; o `/player/playlist-text` já serve a cópia.

### Conteúdo real validado no servidor local (28/11/2026)

Fluxo confirmado: catálogo vem do Render (cache) e o `server.py` local faz o
proxy dos streams na mesma origem do PWA.

- [x] **Catálogo real**: `http://localhost:3000/web/app/` carregou 55.556
  itens (`demo=false`, `fonte=playlist`) — 1.549 canais, 33.274 filmes e
  8.892 séries.
- [x] **Proxy local detectado** na mesma origem (`disponivel=true`,
  `mesmoServidor=true`, "servidor local na mesma origem").
- [x] **Canal ao vivo**: "Globo Brasilia FHD" tocou via `/api/proxy`
  (`readyState=4`, tempo avançando, sem erro).
- [x] **Filme**: "...E o Vento Levou" abriu detalhes → Assistir e tocou via
  `/api/proxy` (duração ~3,8 h, tempo avançando).
- [x] **Série**: "(Des)encanto" abriu o modal (temporadas/episódios) e o
  episódio T4 E1 tocou via `/api/proxy` (duração ~28 min, tempo avançando).
- [x] **Porta 3000**: usada porque o CORS do backend já libera
  `http://localhost:3000` (a 8124 não é liberada por padrão).
- [x] **`NO_PROXY=*`**: necessário neste ambiente por causa do proxy HTTP do
  sandbox; numa máquina normal sem esse proxy o `server.py` funciona direto.
- [x] **Celular na mesma rede Wi-Fi**: `python server.py --lan` e abrir
  `http://<IP-da-maquina>:3000/web/app/`. O backend libera CORS para
  `localhost` e IPs privados (`CORS_ORIGIN_REGEX`), então o catálogo carrega
  nessa origem mesmo com o IP mudando por DHCP.
- [ ] **HTTPS público**: para usar no PWA do GitHub Pages (fora do localhost e
  da rede local) é preciso um proxy HTTPS — Worker Cloudflare (requer conta) ou
  Quick Tunnel (`node web/tools/tunel.js`, sem conta, URL muda a cada execução).

## Correção de 27/11/2026 — keepalive e importação em dados móveis

- [x] **Backend dormindo.** O cron do GitHub agendava 5 min, mas entregava só
  ~3 execuções/dia (buracos de até 16h). O `self_ping` morria junto com o
  processo e não acordava a instância. Agora o keepalive é uma corrente contínua
  de `workflow_dispatch` a cada ~9 min; o cron virou reserva. `self_ping` usa a
  URL pública e registra falhas.
- [x] **Aviso do tempo de importação.** A tela informa que pode levar alguns
  minutos e que o que já chegou pode ser assistido.
- [x] **Lista progressiva.** Cada lote commitado (2.000 itens) atualiza a UI.
  O primeiro lote libera a lista; os seguintes só atualizam contagem e páginas
  já carregadas, sem reiniciar a paginação/aba Séries.
- [x] **Séries durante a importação.** `series_cards` passa a ser alimentado
  lote a lote (com `INSERT OR IGNORE` + `UPDATE`, compatível com SQLite antigo).
- [x] **Importação em dados móveis.** O proxy local agora é esperado por até 30 s,
  tem segunda tentativa com DoH forçado (`&doh=1`) e só depois cai para o
  download direto. `resolveSource` tenta de novo se o Render estiver acordando
  e o timeout de leitura subiu para 120 s. Redirecionamentos mantêm cookies e
  não permitem `https -> http`.

- [x] **Importação repetida ao abrir o app.** O catálogo agora só é importado
  na primeira vez (ou quando o usuário toca em "Atualizar lista"). Se o app
  for fechado no meio de uma importação, `recoverInterruptedImport()` valida os
  lotes já commitados como cache, em vez de apagar tudo e recomeçar.

Estado: 1.5.25 (`versionCode 50`), 251 testes do backend, 62 testes JVM do
Android e APK de release assinado OK.

### Validação em 4G (aparelho conectado)

- Wi-Fi desligado, dados móveis ligados: conectividade OK (`ping 8.8.8.8`).
- O app abriu e carregou o catálogo salvo sem importar de novo (meta confirmada).
- Ao forçar "Atualizar lista": proxy local deu timeout nas duas tentativas e o
  download direto falhou com `UnknownHostException` para `rtv30t.com` (DNS da
  operadora bloqueado) — era exatamente o cenário que o fallback do backend
  resolve.
- **Bloqueio encontrado:** o backend acessa a URL configurada, mas ela devolve
  uma página padrão do nginx ("Welcome to nginx!", 235 bytes), não uma playlist.
  O URL licenciado está no painel do Render (`IPTV_PLAYLIST_URL`, `sync: false`)
  e precisa ser corrigido pelo usuário. Com URL válida, o fallback por HTTPS do
  backend completa a importação em dados móveis.
- `CatalogStore.replace()` agora só limpa o catálogo quando chega o primeiro
  canal: uma playlist vazia não apaga mais a lista salva no aparelho.
- **Reteste após o usuário trocar `IPTV_PLAYLIST_URL` no Render:** ainda retornou
  235 bytes de página padrão do nginx. O fallback autentica (HTTP 200), então o
  problema é a URL/conteúdo, não o caminho em 4G. Suspeita principal: a
  assinatura da conta de teste tem `provider_playlist_url` (linha própria)
  cadastrada, que tem precedência sobre a env var em `player.py`. Detalhes em
  `docs/ESTADO-ATUAL.md`.

- [x] **Reteste em 4G concluído (27/11, ~19:57).** Com o backend 1.2.2, Wi-Fi
  desligado e LTE da Claro, "Atualizar lista" importou **234.000 itens** em
  cerca de 2 minutos. O catálogo final ficou com **2.264 canais**,
  **33.162 filmes** e **9.738 séries**, horário **19:57** e status `online`.
  As capas de série carregaram em 4G (007, 011ZE etc.). PSS ~208 MB. Wi-Fi
  restaurado e dados móveis desligados no fim.
  - O build de release só registra WARN+ no logcat (`EftvApplication`), então
    a importação bem-sucedida não aparece no log; a validação foi visual.

- [ ] **Playlist bloqueada para o Render (geobloqueio).** O backend 1.2.5
  confirmou: o Render sai por Portland (`cf-ray -PDX`) e o provedor devolve a
  página padrão do nginx (235 bytes), inclusive para `player_api.php`; a mesma
  URL no Brasil entrega `#EXTM3U` com ~84,6 MB. Não é DNS, tamanho nem
  credenciais. Opções: pedir liberação ao provedor, cache da playlist no
  Postgres com upload local, ou relay em IP brasileiro. Detalhes em
  `docs/ESTADO-ATUAL.md`.
  - O sucesso do reteste 4G das 19:57 pode ter vindo do proxy local do celular
    (IP brasileiro), não do Render; o log de release não registra a fonte.
  - Depois de resolver, restringir os detalhes de `/health.playlist_probe`
    (IPs/tentativas) a admin ou remover; hoje ficam públicos para diagnóstico.
  - [x] **Contorno implementado (1.2.7):** cache persistente em
    `playlist_cache`, upload admin em `PUT /admin/playlist/cache` e fallback em
    `/player/playlist-text`. Script: `backend/scripts/upload_playlist_cache.py`.
  - [x] **Backend 1.2.7 em produção** em 27/11; `/admin/playlist/cache` sem
    token responde 401 e o `/health` confirma a versão.
  - [ ] **Rodar o upload local** em uma rede que alcance o provedor e validar
    `/player/playlist-text` com o app/web. Comparar o fingerprint da URL do
    script com `/health.playlist_probe.configured.url_fingerprint`.

- [x] **Fallback do backend robusto (1.2.2).**
  `/player/playlist-text` agora tenta a linha própria e, se ela devolver
  HTML/erro, tenta a `IPTV_PLAYLIST_URL`. Só aceita resposta que comece com
  `#EXTM3U`/`#EXTINF`; a mensagem de erro não expõe URL nem credenciais.
  Assim, uma linha própria quebrada não bloqueia mais o 4G quando a playlist
  compartilhada está correta.

## Correção de 28/11/2026 — contagem de séries nas categorias (1.5.29)

- [x] **Categorias de séries contavam episódios.** `groupsWithCounts` usava
  `channels` (uma linha por episódio), então "Séries Netflix: 8.043" aparecia
  mesmo com 3.954 séries. Agora usa `series_cards`, uma linha por série, igual
  à aba Séries e à lista aberta ao tocar na categoria.
- [x] **Atalho de favoritos.** Estrela na barra superior abre a lista de
  favoritos da aba atual (Canais, Filmes ou Séries); tocar de novo volta para
  “Todos”. A estrela fica cheia quando o filtro de favoritos está ativo.
- [x] **Contagens de Canais e Filmes.** A tela de categorias agora usa o mesmo
  filtro de conteúdo adulto da lista principal em “Todos”, “Favoritos”,
  “Recentes” e “Abertos”, para o número não ficar maior do que a lista.
- [x] **Versão 1.5.29 (`versionCode 54`)** compilada, testada e publicada:
  https://github.com/EvertonFagundes/eftv/releases/tag/v1.5.29
  - SHA-256 `64c291c77fcecab64a9b225c6a8c75624db6346a0b87718b98a19a696c1db68e`
    (40.018.211 bytes), conferido no asset baixado do GitHub.
  - Assinatura SHA-256 `b23096e6e33c21231d3006bcbee45f468b481dfc697606c2d75547f02be4ee8d`,
    a mesma da 1.5.28: instala por cima sem desinstalar.
- [x] ~~Atualizar o Render para 54/1.5.29~~ — substituído pela 1.5.30.
- [ ] **Testar no aparelho:** abrir Categorias na aba Séries e conferir que a
  soma das categorias bate com o total de séries; testar a estrela de
  favoritos nas abas Canais, Filmes e Séries.

## Perfis, player e logos (1.5.30 / web 1.4.0)

- [x] **Perfis por conta (até 5)** no backend (`/profiles`), no Android e no
  PWA. Favoritos, recentes, progresso e séries favoritas separados por perfil;
  dados antigos adotados pelo primeiro perfil escolhido.
- [x] **Seletor “Quem está assistindo?”** na abertura quando a conta tem mais
  de um perfil; o perfil escolhido é por aparelho. Editor com avatares
  predefinidos e foto própria.
- [x] **Legendas no player**: “Desligadas”, faixas de áudio/legenda e diálogo de
  estilo (tamanho, cor, fundo e contorno), persistido no aparelho.
- [x] **Logos dos canais ao vivo**: o placeholder de iniciais não aparece mais
  atrás da logo real; volta só quando não há logo ou o download falha.
- [x] **Banco Android v8** com migração para quem pula da v4–v7 direto para a
  v8, e consulta de perfis na abertura mesmo com um perfil em cache.
- [x] **Versão 1.5.30 (`versionCode 55`)** e PWA **1.4.0** (SW
  `eftv-web-v12`); build de release e testes unitários locais passaram.
- [x] **Versão 1.5.30 (`versionCode 55`)** publicada pelo GitHub Actions:
  https://github.com/EvertonFagundes/eftv/releases/tag/v1.5.30
  - SHA-256 `e42dc642a6c3d102b979742358d712f12e34e55bce090cb397bfe0c3e0356559`
    (40.080.433 bytes), conferido no asset baixado do GitHub.
  - Assinatura SHA-256 `b23096e6e33c21231d3006bcbee45f468b481dfc697606c2d75547f02be4ee8d`,
    a mesma da 1.5.29: instala por cima sem desinstalar.
  - O keystore local não está nesta máquina; o workflow assina com os secrets
    `ANDROID_KEYSTORE_*` do repositório.
- [x] ~~Atualizar o Render para 55/1.5.30~~ — substituído pela 1.5.31.
- [ ] **Testar no aparelho:** perfis (criar, trocar, renomear, foto, excluir),
  favoritos separados, legendas/estilo e logos ao vivo sem iniciais.

## Remoção da transmissão de tela (1.5.31)

- [x] **Código morto do cast removido**: `CastSendActivity`,
  `CastReceiveActivity`, o pacote `cast/` (protocolo, servidor, serviço,
  encoder/decoder), os layouts e os testes unitários saíram do APK.
- [x] **Permissões removidas do manifesto**: `RECORD_AUDIO`,
  `FOREGROUND_SERVICE`, `FOREGROUND_SERVICE_MEDIA_PROJECTION` e
  `CHANGE_WIFI_MULTICAST_STATE`; a feature opcional de microfone também saiu.
- [x] **Versão 1.5.31 (`versionCode 56`)** compilada e testada localmente.
- [x] **Release `v1.5.31` publicada** pelo workflow do GitHub Actions:
  https://github.com/EvertonFagundes/eftv/releases/tag/v1.5.31
  - SHA-256 `75e568eed88d6b9e9917c9e544283371fe4c38a3d0726c389e293bf00db8c71a`
    (40.028.128 bytes), conferido no asset baixado do GitHub.
  - Assinatura SHA-256 `b23096e6e33c21231d3006bcbee45f468b481dfc697606c2d75547f02be4ee8d`,
    a mesma da 1.5.30: instala por cima sem desinstalar.
  - No APK publicado, `aapt dump permissions` não mostra `RECORD_AUDIO`,
    `FOREGROUND_SERVICE_MEDIA_PROJECTION` nem `CHANGE_WIFI_MULTICAST_STATE`, e
    o DEX não contém as classes do cast.
- [x] ~~**Atualizar o Render** para 56/1.5.31 e a URL da release (o dashboard
  ainda responde 53/1.5.28; `render.yaml` já está em 56/1.5.31).~~
  — **substituído pela 1.5.32** (ver seção abaixo).
- [ ] **Testar no aparelho:** confirmar que o app instala por cima da 1.5.30,
  que o menu não tem mais transmissão de tela e que player/perfis seguem ok.

## Pix no checkout (1.5.32 / web 1.4.1)

O Mercado Pago **não aceita Pix na assinatura recorrente** (`preapproval` é
cartão-only). A solução foi oferecer Pix como **pagamento único de 30 dias**
via Checkout Pro, mantendo o cartão recorrente como está.

- [x] **Backend**: `create_pix_preference` cria preferência só com Pix
  (`credit_card`, `debit_card`, `ticket` e `atm` excluídos), com
  `external_reference=usuario:pagamento`.
- [x] **Webhook `payment`**: consulta `GET /v1/payments/{id}`, acha o checkout
  pelo `preference_id` ou pelo `external_reference`, grava o `Payment` e libera
  **30 dias** (`auto_renew=false`, sem botão de cancelar).
- [x] **Idempotência/ordem**: reenvio não estende de novo; pending/rejected
  tardio não rebaixa um Pix aprovado; approved tardio não ressuscita estorno.
- [x] **Conciliação**: `sync_pending_subscriptions` busca o Pix aprovado pelo
  `external_reference` exato quando o webhook atrasa.
- [x] **Linha de pagamento antes do link**: o `Payment` pendente é commitado
  antes de criar a preferência, então uma resposta perdida não impede o
  crédito de um pagamento real.
- [x] **Testes**: `backend/tests/test_pix_checkout.py` (13 testes). Suíte
  completa: **279 passed**; ruff, black e mypy verdes.
- [x] **Backend em produção**: o `/openapi.json` do Render já expõe
  `payment_method` com `pix|credit_card|boleto`, então o código do Pix está
  publicado; faltam apenas as env vars de versão do app no dashboard.
- [x] **Web 1.4.1** (SW `eftv-web-v13`): botões **Assinar com cartão** e
  **Pagar com Pix · 30 dias**, aviso de pagamento único, status sem renovação
  e cancelamento escondido.
- [x] **Android 1.5.32 (`versionCode 57`)**: botão Pix, diálogo de confirmação,
  textos de 30 dias, cancelamento escondido e `createCheckout` com
  `payment_method`.
- [x] **Docs**: `PAGAMENTOS.md`, `docs/APP-ANDROID.md`, `docs/APP-WEB.md`,
  `docs/MONETIZACAO-ANDROID.md`, `render.yaml` e `docs/ESTADO-ATUAL.md`.
- [x] **Commit/push** das mudanças e **tag `v1.5.32`**; workflow Android
  Release concluído em 2m54s.
- [x] **APK conferido**: 40.031.524 bytes, SHA-256
  `bfb06c0a7928aeaad76de495db2ff8cb821899ac0e757e6b8552e79ef01b82b7`,
  assinatura SHA-256 `b23096e6…` (a mesma da 1.5.31), `versionCode 57` e
  `versionName 1.5.32`.
- [x] ~~**Atualizar o Render** para 58/1.5.33 e a URL da release; conferir
  `GET https://eftv.onrender.com/app/version`. O job `deploy-render` do CI foi
  pulado porque o secret `RENDER_DEPLOY_HOOK` está vazio: publique manualmente
  pelo dashboard (ou configure o secret com a URL do deploy hook do Render).~~
  — **substituído pelo feed da release (backend 1.2.8)**; falta só o deploy,
  registrado na seção de metadados acima.
- [ ] **Testar no aparelho**: instalar 1.5.32 por cima da 1.5.31, abrir
  **Pagar com Pix**, pagar o QR e conferir 30 dias sem renovação; confirmar que
  o cartão continua funcionando.
- [x] **Validar o PWA 1.4.1** publicado: versão `1.4.1`, botões
  **Assinar com cartão** e **Pagar com Pix · 30 dias**, aviso de pagamento
  único e cancelamento escondido no modo demonstração. Falta testar o pagamento
  Pix real com conta de teste.

## Atualização imediata ao abrir o app (1.5.28)

- [x] **Consulta na abertura, sem esperar 24 h.** `MainActivity` consulta
  `GET /app/version` assim que o app abre e mostra o diálogo na hora.
- [x] **Nova consulta ao voltar do segundo plano.** Se o app ficou 15 minutos
  ou mais parado, `onResume` consulta de novo.
- [x] **Sem aviso repetido na mesma execução.** A mesma versão é oferecida uma
  vez por execução; o diálogo não se sobrepõe e uma falha de rede pode ser
  tentada de novo.
- [x] **Menu e diálogo usam a mesma tela** (`openUpdateScreen`), com download
  automático quando veio do aviso.
- [x] **Versão 1.5.28 (`versionCode 53`)** compilada, testada e publicada:
  https://github.com/EvertonFagundes/eftv/releases/tag/v1.5.28
  - SHA-256 `58377fc92f11eb7dc543e9e0d8bc357266b38bea067bff92d16477304b056816`
    (40.018.175 bytes), conferido no asset baixado do GitHub.
  - Assinatura SHA-256 `b23096e6e33c21231d3006bcbee45f468b481dfc697606c2d75547f02be4ee8d`,
    a mesma da 1.5.27: instala por cima sem desinstalar.
- [x] ~~Atualizar o Render para 53/1.5.28~~ — substituído pela 1.5.29
  (item na seção acima).
- [ ] **Testar no aparelho:** abrir o app e confirmar que o aviso da 1.5.28
  aparece imediatamente; depois atualizar pelo próprio app.

## Correção de 27/11/2026 — atualização pelo próprio app (1.5.25)

- [x] **Tela "Atualizar app"** acessível pelo menu ⋮ e por Configurações → Sobre.
  Mostra versão instalada, versão nova, novidades, progresso do download e
  permite reabrir o instalador se o cliente voltar sem concluir.
- [x] **Permissão de instalação contínua:** se o Android exigir "Instalar apps
  desconhecidos", ao voltar da tela de permissão o download continua sozinho.
- [x] **Download verificado:** só HTTPS, no máximo 5 redirecionamentos,
  conferência do `Content-Length`, do pacote `com.eftv.android` e do
  `versionCode` anunciado antes de abrir o instalador.
- [x] **Aviso automático diário** passou a abrir a tela nova e, quando o cliente
  toca em "Atualizar", já inicia o download.
- [x] **Consulta diária só é marcada após resposta** do servidor; uma falha de
  rede não esconde mais a atualização por 24 h.
- [x] **Release 1.5.27 (52)** assinada e publicada:
  https://github.com/EvertonFagundes/eftv/releases/tag/v1.5.27
  - SHA-256 `b3730905d3cbc0c9fce70fe6457f8537aa928f90637665e4d0a8062c19c700f9`
    (40.018.175 bytes), conferido no asset baixado do GitHub.
  - Assinatura SHA-256 `b23096e6e33c21231d3006bcbee45f468b481dfc697606c2d75547f02be4ee8d`,
    a mesma da 1.5.25: instala por cima sem desinstalar.
  - Documentação do fluxo e checklist: `docs/ATUALIZACAO-APP.md`.
- [x] **Render atualizado para 52/1.5.27** — confirmado pelo aviso de
  atualização aparecendo no app.
- [ ] **Testar o ciclo completo no aparelho:** menu → Atualizar app → download →
  autorizar instalação → instalar por cima, mantendo login e dispositivos.
- [ ] **Validar no aparelho que falhava** (herdado da 1.5.24): série, filme e
  canal ao vivo em Wi-Fi e 4G.

## Correção de 27/11/2026 — reprodução em aparelho secundário (1.5.24)

- [x] **Tela preta em séries/filmes e canal travado.** O proxy local entrega
  uma URL sem extensão; sem MIME explícito o ExoPlayer tratava HLS como vídeo
  progressivo. Agora o `MediaItem` leva o MIME da extensão original, o decoder
  de hardware tem fallback para software e, ao falhar, o app alterna entre
  proxy e acesso direto e tenta forçar HLS antes de reconectar.
- [x] **AVI/WMV/RMVB e protocolos sem suporte.** O app avisa o formato e oferece
  "Abrir com outro player" (com `<queries>` para achar VLC/mpv no Android 11+).
- [x] **Diagnóstico.** O relato de falha inclui rede, proxy, MIME, código do
  erro e codec/resolução selecionados, sem expor a URL completa.
- [x] **Release 1.5.24 (49)** assinada e publicada:
  https://github.com/EvertonFagundes/eftv/releases/tag/v1.5.24
- [ ] **Validar no aparelho que falhava:** série, filme e canal ao vivo em
  Wi-Fi e 4G; anotar modelo/Android e o texto de erro/diagnóstico se persistir.
- [x] ~~Refletir a versão no Render em 49/1.5.24~~ — substituído pela 1.5.25
  (item na seção acima).

## Correção de 27/11/2026 — capas de série pela API

- [x] **Imagens aleatórias na aba Séries.** O logo da playlist era priorizado
  sobre a capa da API e costuma apontar para arte de outro título. Agora as
  séries ignoram esse logo: cards da aba, itens em "Continuar assistindo" e a
  tela de detalhes buscam a capa pelo título limpo (IMDb → TVMaze). Canais e
  filmes continuam usando o logo original do provedor.
- [x] **Casamento com a API.** O TVMaze não pega mais o primeiro resultado da
  lista; escolhe o melhor casamento com o título. O cache de URLs migrou para
  `series_cover_urls_v2`, descartando capas antigas erradas.

Estado: 1.5.15 (`versionCode 40`) compilada, testada e instalada no aparelho.
Capas reais validadas na aba Séries (007, 011ZE, 100 Code, 100 Coisas..., 100
Days Wild), na busca por "Wandinha" (pôster de *Wednesday*) e na abertura da
série (temporadas, episódios e botões de reprodução).

## Concluído nesta rodada

- [x] **Capas de série não apareciam no aparelho.**
  O `findViewTreeLifecycleOwner()` devolvia `null` no momento do bind e a busca
  nunca iniciava. Agora o dono do ciclo de vida é localizado subindo pelo
  `ContextWrapper` até a Activity; a capa externa (IMDb/TVMaze) é carregada e o
  provedor continua tendo prioridade quando entrega logo própria.

- [x] **Cache persistente de capas.**
  As URLs encontradas ficam em `SharedPreferences` (`series_cover_urls`), além
  do cache em memória de 2.048 entradas. Reiniciar o app não refaz a busca no
  IMDb para as capas já visitadas.

- [x] **Skeleton com sobra de capa.**
  Cards em "Carregando..." limpam background e a chave da busca de capa; uma
  busca antiga não pinta mais o item reciclado.

- [x] **Aba Séries não carrega durante a importação.**
  `refreshCatalog` não reaplica mais o catálogo a cada 5.000 registros. Durante
  a importação apenas o contador/subtítulo é atualizado; a lista é recarregada
  uma única vez ao terminar.

- [x] **Consulta de séries pesada (CTE + window functions).**
  Tabela materializada `series_cards` (uma linha por série, com episódios,
  temporadas e a melhor capa). A aba Séries faz `COUNT(*)` e `LIMIT/OFFSET`
  nela. Com 9.730 séries a aba abriu direto, sem "Carregando..." prolongado.
  - Banco na versão 6; índice montado no fim da importação ou sob demanda.
  - Simulação com 240.000 linhas e 16.210 séries: índice em ~1,8 s no desktop.

- [x] **Memória alta.**
  PSS medido no aparelho caiu para ~189 MB (pico anterior: ~644 MB) depois do
  índice materializado e da carga em lotes.

- [x] **Desempenho da importação.**
  Lote de commit subiu de 500 para 2.000 registros (1/4 dos commits e do WAL).

- [x] **Horário do catálogo.**
  `updated_at` passa a ser gravado na conclusão da importação, não no início.

- [x] **Capas de série (ordem e resiliência).**
  `channel.logo` do provedor → IMDb suggestions → TVMaze → capa gerada.
  A busca externa usa proxy local nos dados móveis e não envia o Referer do
  provedor para o CDN. Falha de capa nunca derruba o app.

- [x] **Crash do `LruCache` ao não encontrar capa.**
  Sentinela de string vazia para "sem capa"; cache não recebe `null`.

- [x] **Release v1.5.15** com o APK assinado.
  Release: https://github.com/EvertonFagundes/eftv/releases/tag/v1.5.15
  SHA-256: `287adc6e580166e2148869d29911b00c03fe1fcfd2b7aa1424d5b6564a8a0bbe`
  APK publicado baixado, conferido e instalado por cima da 1.5.15 local.

## Pendente de validação

- [x] **Capas em dados móveis.**
  Wi-Fi desligado e dados móveis ativos: a busca "Round 6" carregou as capas
  reais de *Round 6* e *Round 6 O Desafio*. O Wi-Fi foi religado e os dados
  móveis desligados em seguida.
  - Observação: a capa de *Round 6 O Desafio* não é a do IMDb (*Squid Game:
    The Challenge*); como o provedor entrega logo própria, ela tem prioridade.
    Vale investigar se o logo do provedor está trocado.

- [x] **Importação completa (27/11, ~19:57).** 234.000 itens importados em
  ~2 min; catálogo final com 2.264 canais, 33.162 filmes e 9.738 séries. O
  horário do status foi atualizado para 19:57 e a lista apareceu
  progressivamente durante os lotes. PSS ~208 MB.

- [ ] **Primeira montagem do índice em instalação limpa (v5 → v6).**
  Medir em um aparelho sem o índice pronto; se passar de ~20 s, montar em
  segundo plano na abertura do app.

## Operação

- [x] **Render / versão do APK:** backend **1.2.8** em produção desde 28/11; o
  `/app/version` lê o `version.json` da release mais recente e responde
  `58/1.5.33`. As env vars `APP_LATEST_*` ficam como reserva/override. O
  `deploy-render` do CI agora roda (secret `RENDER_DEPLOY_HOOK` configurado).
- [x] **Backend 1.2.2 no ar:** `/health` responde `version=1.2.2`, e o
  `/player/playlist-text` sem token continua retornando 401.

- [x] **Reteste da importação em 4G:** concluído em 27/11 (~19:57), com LTE
  da Claro e o backend 1.2.2. A playlist compartilhada foi entregue e o
  catálogo importou 234.000 itens. Detalhes em "Validação em 4G" acima.
  - O build de release só loga WARN+, então não há linha `Playlist ... OK`
    no logcat; a confirmação foi pelo status e pelas contagens na tela.
