# Estado atual do EFTV — handoff

Última atualização: 28/12/2026 (America/Sao_Paulo).

Este arquivo existe para continuar o trabalho em outra máquina sem perder
contexto. Leia junto com `TODO.md`.

---

## 0. Handoff 28/12/2026 — streams do provedor em 404 (PWA 1.4.35)

- **Diagnóstico completo:** [`PROBLEMA-PROVEDOR-404-2026-12-28.md`](PROBLEMA-PROVEDOR-404-2026-12-28.md).
- **Problema:** desde ~18:32 (BRT), o provedor devolve **HTTP 404 em GET** para
  todos os streams testados (canais, filmes e séries); `HEAD` responde 200 sem
  conteúdo. O app Android também recebeu `Response code: 404`/`502` do
  ExoPlayer às 18:41, então não é bug do Termux/web local.
- **Web local:** `a392f14` (PWA **1.4.35**, SW `eftv-web-v50`) faz o player
  mostrar o erro real do proxy (**“A origem respondeu HTTP 404.”**) em vez de
  “codec, código 4”, e falha rápido em 404/403 no HLS. Termux do Samsung já
  atualizado e rodando 1.4.35 na 8124 (`canais=290222`).
- **App:** nada alterado nesta rodada (`1.5.39`, `versionCode 64`,
  `lastUpdateTime=2026-12-28 12:49:19`); catálogo reimportado e ok (33.329
  filmes / 7.940 séries / 1.071 canais).
- **Falta investigar:** testar em outra rede (dados móveis/outro PC) para
  descartar bloqueio de IP; cobrar do provedor/revendedor o 404 geral
  (`get.php`/`player_api.php` também 404/timeout; raiz 403; linha com
  vencimento em 14/01/2027, `max_connections=1`); se voltar, validar web/app;
  se vier nova lista/domínio, reimportar e atualizar o cache do Render.

---

## 0.1. Handoff 14/12/2026 — abertura rápida (PWA 1.4.34)

- **Problema real**: o catálogo local tem 57.364 cards (2.358 canais, 45.261
  filmes e 9.745 séries). A abertura baixava 12,3 MB, parseava e normalizava
  tudo antes de pintar a primeira tela. Com CPU 6× mais lenta (simulando TV),
  levava ~12,5 s até os cards, com tarefas longas de 2,5–4,8 s.
- **Correção**:
  - `server.py` aceita `/api/catalogo-leve.json?tipo=canal|filme|serie` e
    devolve só aquele tipo com `parcial: true` e `total`. Gera as quatro
    variantes (inteira + 3 tipos) uma vez por versão e guarda só o gzip em
    memória. Sem `tipo` a resposta é a mesma de antes.
  - O app abre só com canais e baixa filmes/séries ao abrir a aba (ou quando
    busca/favoritos/continuar/recentes/deep link precisam). `catalog.js` tem
    `carregarTipo`/`tipos`/`parcial`; `app.js` mostra “Carregando…” na grade.
  - O IndexedDB guarda `atual:canal`, `atual:filme` e `atual:serie` separados,
    com o JSON bruto em texto (clone rápido) e metadados leves em
    `eftv:catalog_meta`. A abertura quente não pede o catálogo à rede.
- **Ajustes de CPU na aba**: `localeCompare("pt-BR")` em 45 mil filmes custava
  mais de 1 s na TV; a ordenação usa uma chave sem acento/caixa e comparação
  nativa. A checagem de adulto virou regex (sem `normalize` por item), o filtro
  adulto duplicado saiu e os chips reaproveitam as categorias já calculadas.
- **Medido no PC com catálogo sintético do mesmo tamanho** (CPU 6×): abertura
  ~1,5–2,0 s; Filmes ~0,6–1,0 s; Séries ~0,3–0,8 s; reabertura quente ~1,4 s
  sem requisição. Testes de fluxo: ao vivo abre player, filme abre
  detalhes→player, série abre modal→episódio, busca carrega os três tipos.
- **Medido com o catálogo real do celular** (proxy local dividindo o JSON em
  tipos, sem atualizar o celular; CPU 6×): abertura ~1,6 s; Filmes ~1,7 s;
  Séries ~1,1 s; busca ~0,6 s; reabertura quente ~1,0 s sem request. Payloads:
  42 KB (canais), 1,31 MB (filmes), 514 KB (séries) em gzip. Fluxos com dados
  reais passaram sem erro de JS. O primeiro frame ao vivo levou ~8–14 s no teste
  (dois manifests + segmento de 2,4 MB vindo da origem/telefone), o que é
  latência de provedor, não do catálogo.
- **Logos não competem com o vídeo**: os logos do provedor também passam pelo
  telefone. Antes, uma tela cheia abria todas as conexões e o `/api/canal` e o
  mp4 ficavam na fila. Agora só carregam perto da tela, 2 por vez, com prazo de
  8 s, e a fila pausa com o player aberto. Com o catálogo real, filme reproduziu
  em ~6–8 s e episódio em ~4–6 s pelo proxy local.
- **Cuidado ao testar mp4**: um proxy de teste que bufferiza a resposta inteira
  trava em filmes de 1,8 GB. O `server.py` real repassa em blocos de 16 KB e
  mantém `Range`/`Content-Range`; o proxy de teste também precisou de streaming.
- **Compatibilidade**: com `server.py` antigo o app recebe o catálogo inteiro
  sem `parcial` e cai no caminho antigo (validado: ~8 s a 3× no PC, sem erro;
  no celular real a abertura antiga levava 4,9 s com tarefa longa de 1,8 s).
- **Deploy pendente no celular**: o Termux do cliente ainda responde
  `web: 1.4.33` com o servidor antigo. Rodar lá:
  `eftv-atualizar && eftv-fundo` e reabrir a TV (o servidor manda
  `Cache-Control: no-store`; 5 toques em “Web PWA · v1.4.34” ou Ajustes →
  Atualizar app forçam a troca se necessário).
- **Retomar os testes**: `tools/testes-tv/README.md` explica os scripts.
  `testar-lazy.js` (abertura/abas com CPU limitada; `EFTV_BASE` e `EFTV_CPU`),
  `testar-fluxos.js` (ao vivo, filme, série, busca), `testar-antigo.js`
  (compatibilidade com servidor antigo) e `proxy-real.js` (app novo + API do
  celular). Servidor sintético local: `EFTV_DATA_DIR=%TEMP%\opencode\dados-eftv
  python server.py --porta=8125 --sem-navegador`.

---

## 1. Versões

| Item | Valor |
| --- | --- |
| App Android | **1.5.39 (`versionCode 64`)** — release publicada pelo GitHub Actions |
| Última tag/release | `v1.5.39` |
| APK de release | https://github.com/EvertonFagundes/eftv/releases/download/v1.5.39/eftv-v1.5.39.apk |
| SHA-256 do APK | `0b3d1d1c2ad56a5d638139f2af35b5e75a77f5d782c91a3cb92682fd1f46c3e6` · 43.419.526 bytes |
| Assinatura | SHA-256 `b23096e6e33c21231d3006bcbee45f468b481dfc697606c2d75547f02be4ee8d` (mesma das versões 1.5.30–1.5.38) |
| Backend | **1.2.10** em produção (feed da release direto do GitHub) — `https://eftv.onrender.com` |
| Banco de produção | **Supabase** (pooler, porta 6543) — 17 usuários e 21 assinaturas em 08/12/2026. O Postgres free do Render (`eftv-db`) expirou e será apagado em 20/12/2026; está órfão |
| Feed de versão | `version.json` anexado à release `v1.5.39`; lido pelo backend 1.2.10 |
| PWA web | **1.4.35** — SW `eftv-web-v50` (<https://evertonfagundes.github.io/eftv/web/app/>) |
| Dispositivo ADB usado | `RX8RC09K0NR` (Samsung `SM-A127M`, Android 13) |

Commits recentes:

```
ccdee76 Abertura rapida: catalogo leve por tipo e cache parcial (PWA 1.4.34)
81a530d feat: adiciona Minha conta no APK e historico de pagamentos
eea64bd feat: agrupa temporadas na web e libera importacao na pagina local do APK
22c5f71 feat(web): remove demonstracao e adiciona importacao de playlist local
1b106e9 docs: registra release 1.5.35 (60) e o SHA-256 do APK
97151aa fix(android): corrige fechamento na importacao de listas grandes e publica 1.5.35 (60)
```

---

## 2. O que já está funcionando

### Abertura em Android 15/16 — páginas de 16 KB (1.5.34)

- **Causa provável do relato “o app está tendo falhas continuamente e não
  abre”**: o APK 1.5.33 contém apenas `arm64-v8a`/`x86_64`, mas as bibliotecas
  do Chaquopy 15/Python 3.12 estavam alinhadas em páginas de 4 KB. Aparelhos
  com Android 15/16 configurados para páginas de 16 KB instalam o APK, porém o
  `dlopen` de `libpython3.12.so` falha no `Python.start`, antes de qualquer
  tela. O Android então mostra “o EFTV parou” repetidamente.
- **Correção**: Chaquopy 17.2.0 (primeira linha com suporte a 16 KB), Python
  3.14 e AGP 8.5.1 (alinha as bibliotecas não comprimidas no ZIP em 16 KB).
- **Verificação local**: todas as `.so` de `lib/` e de
  `assets/chaquopy/bootstrap-native/` estão com `p_align=0x4000`; os dados das
  `.so` no ZIP começam em offsets múltiplos de 16.384 bytes. O APK continua
  com `extractNativeLibs=false`.
- **Proteção extra**: `StartupState` captura `Throwable` do `Python.start`
  (incluindo `UnsatisfiedLinkError`), registra o erro no backend e mostra um
  diálogo com versão, aparelho, Android, ABIs, tamanho da página e stacktrace.
  O login continua abrindo em vez de o processo morrer.
- **Testes**: `:app:testReleaseUnitTest` e `:app:assembleRelease` passam;
  smoke test do `server.py` com Python 3.14 respondeu `/api/status` e carregou
  a playlist fixa. A validação em um aparelho real de 16 KB ainda depende do
  cliente.
- **Release publicada**: workflow Android Release `46489841577` concluído em
  3m23s. APK assinado com 42.861.841 bytes e SHA-256
  `319e1ccd542003bb80a91d125b5f20d3bd79dc8db2d8fcec41e0397fec87baa4`;
  `aapt2` confirma `versionCode 59`, `versionName 1.5.34` e ABIs
  `arm64-v8a`/`x86_64`. O feed `GET /app/version` já responde 59/1.5.34. As
  `notes` ainda vêm do `APP_UPDATE_NOTES` antigo do Render; trocar no painel é
  opcional.

### Importação interrompida em listas grandes (1.5.35)

- **Relato**: depois de instalar a 1.5.34, o app abria e começava a importar,
  mas fechava sozinho no meio. Aparelho do cliente: **SM-A127M (Galaxy A12s)**,
  Android 13 (API 33), páginas de 4 KB, `arm64-v8a`, 3,7 GB de RAM e ~10,8 GB
  livres. A hipótese de 16 KB não se aplica a esse aparelho.
- **Causa provável**: pico de memória durante a importação. O fallback do
  backend baixava a playlist inteira como `String` e criava outra cópia em
  `ByteArray`; o proxy Python segurava até 128 MB e o `gzip.decompress` podia
  dobrar o tamanho; `OutOfMemoryError` não era capturado e matava o processo.
- **Correções**:
  - `EftvApi.playlistStream`: o corpo do backend é consumido como stream, sem
    `String`/`ByteArray` intermediários.
  - `server.py` (Android e raiz): `/api/playlist-remote` repassa em blocos de
    64 KB com `Transfer-Encoding: chunked`; o limite de 128 MB continua, mas
    sem bufferizar o arquivo inteiro.
  - `M3uParser`: atributos e logos em uma única passada por linha.
  - `CatalogStore`: removida a reconstrução final de `series_cards`; o índice
    já é mantido incrementalmente a cada lote de 2.000.
  - `PlaylistRepository` e `MainActivity`: capturam `Throwable`/`OutOfMemoryError`,
    preservam o catálogo parcial e mostram uma mensagem em vez de fechar.
  - `largeHeap="true"` no manifesto.
  - `ImportTrace` grava a fase da importação em disco; `CrashLog` grava o último
    erro grave antes de tentar a rede. Na abertura seguinte, `StartupState`
    mostra “A importação foi interrompida” com botão para copiar os detalhes.
- **Testes desta rodada**: `:app:compileDebugKotlin` e
  `:app:testDebugUnitTest` OK; `python -m py_compile server.py` OK; testes
  `unittest` de `tests/test_server_http.py` OK.
- **Release**: workflow Android Release `46504223046` concluído em 3m59s. APK
  assinado com 42.865.077 bytes e SHA-256
  `8e618ab9cea450a9842b645a563f0cf24e1792eaf6e6dd407df044aecc076fa6`;
  `aapt2` confirma `versionCode 60`, `versionName 1.5.35` e ABIs
  `arm64-v8a`/`x86_64`. O feed `GET /app/version` responde `60/1.5.35`.

### Minha conta no aparelho (Android 1.5.39)

- **Hub único**: o menu principal ganhou **Minha conta**, com abas
  **Assinatura**, **Perfil**, **Pagamentos** e **Dispositivos**. Os itens
  separados de assinatura e aparelho saíram do menu; **Trocar de perfil**
  continua separado porque é o perfil de exibição, não a conta.
- **Somente a conta logada**: todas as chamadas usam o token do assinante
  (`/auth/me`, `/subscriptions/current`, `/subscriptions/me/payments`,
  `/player/device`). Nenhum endpoint administrativo é chamado. O hub fica
  oculto no modo local/sem sessão.
- **Perfil e segurança**: nome e WhatsApp editáveis, e-mail somente leitura,
  status de confirmação, troca de senha com a senha atual e logout automático
  depois da alteração (o backend revoga as sessões).
- **Pagamentos**: novo endpoint `GET /subscriptions/me/payments`, limitado às
  cobranças do próprio usuário e sem o metadata bruto do Mercado Pago.
- **Dispositivos**: lista com vínculo/último acesso, desvincular o aparelho
  atual e liberar todos. A exclusão de conta reutiliza o fluxo das
  Configurações.
- **Testes**: `pytest` com 379 testes, `assembleDebug`, `assembleRelease` (R8)
  e `aapt2` confirmando `versionCode 64`/`1.5.39`.
- **Release**: workflow `47917311299` concluído em 2m42s. APK com 43.419.526
  bytes, SHA-256
  `0b3d1d1c2ad56a5d638139f2af35b5e75a77f5d782c91a3cb92682fd1f46c3e6`,
  ABIs `arm64-v8a`/`x86_64` e a mesma assinatura. `GET /app/version` já
  responde `64/1.5.39`.

### Página local importável e temporadas agrupadas (Android 1.5.38)

- **Importação no APK**: o `eftv_runner.py` não define mais
  `EFTV_PLAYLIST_READONLY`; a página em `127.0.0.1:8124` aceita link, upload e
  “Remover todas”. A playlist de demonstração (`sample_playlist.m3u`) saiu dos
  assets da página local e uma migração remove playlists antigas cujo `url`
  contenha `sample_playlist.m3u`, preservando as do usuário.
- **Temporadas iguais ao Android**: episódios agrupados por série, dedupe por
  `(temporada, episódio)`, aba “Especiais” para a temporada 0, abas ocultas com
  uma só temporada, resumo com contagem única e retomada na temporada/episódio
  assistido. No catálogo local, cada episódio guarda o `slug` do `/api/canal`.
- **Release**: workflow `47911967340` concluído com sucesso. APK com
  43.368.273 bytes, SHA-256
  `99597899e92f25ef13b8064955b47be9fe0a20202638893acb265e2a6685334f`,
  `versionCode 63`, `versionName 1.5.38`, ABIs `arm64-v8a`/`x86_64` e a mesma
  assinatura. O feed `GET /app/version` já responde `63/1.5.38`.

### Importar playlist e fim do modo demonstração (PWA 1.4.12 / Android 1.5.37)

- **Pedido**: remover todo conteúdo de demonstração da página local/PWA e
  deixar somente o lugar de importar a playlist.
- **O que saiu**: `DEMO_CANAIS`, `DEMO_CATEGORIAS`, `catalog.usarDemo()`,
  `DEMO_MODE`/`DEMO_FALLBACK`, `sessaoLocal()`/`demo-access`, o aviso “modo
  demonstração”, o checkout simulado e o `assets/media/demo.mp4` como fonte de
  reprodução. Caches antigos com `demo: true` continuam sendo ignorados.
- **Nova tela**: `#view-importar`, com link M3U/M3U8, envio de arquivo,
  contagem de playlists/canais, botão “Remover todas” e aviso de sucesso/erro.
  Sem catálogo, a abertura vai direto para ela; a lista “Ao Vivo” também ganhou
  o botão “Importar playlist”.
- **Onde aparece**: o item de menu só existe quando `/api/status` responde
  `disponivel=true`, `mesmoServidor=true` e `readonly=false`. No PWA público
  fica oculto; na 1.5.37 o APK era somente leitura e a tela também ficava
  oculta. A 1.5.38 liberou a importação dentro do APK.
- **API**: `GET /api/status` passou a devolver `readonly`; o frontend usa
  `POST /api/playlists`, `POST /api/playlists/upload?name=` e
  `POST /api/playlists/clear`. As URLs do provedor continuam só no servidor.
- **Validação no navegador**: com `server.py` em `127.0.0.1:8124`, a página
  abriu em Importar playlist; importou um M3U de teste por arquivo e por link,
  mostrou “2 canais importados” e o resumo “1 playlist · 2 canais”; “Remover
  todas” limpou a lista e o catálogo sem erros de console.
- **Versões**: PWA `1.4.12` com SW `eftv-web-v25`; APK `1.5.37`
  (`versionCode 62`), com os assets do PWA sincronizados.

### Página local com o estilo do PWA (1.5.36)

- **Problema**: o `index.html` da raiz passou a usar o CSS/JS de `web/app`
  (commit `32e3a16`), mas o `syncEftvAssets` do Android copiava apenas
  `assets/**`. A página local dentro do APK abria sem estilo e sem os scripts.
- **Correção**: o `syncEftvAssets` agora copia `web/app/**` e as páginas
  `termos.html`, `privacidade.html` e `checkout.html`; as capturas de tela de
  `web/app/assets/img/screens/**` ficam de fora (~1,4 MB a menos). O APK recebe
  ~0,78 MB em 31 arquivos de `web/app`.
- **Cache antigo do navegador**: o `sw.js` da raiz foi substituído por um
  worker de migração que apaga somente caches `eftv-v*`, se desregistra e
  recarrega as abas abertas. O cache `eftv-web-v24` do PWA é preservado. Se
  ainda aparecer o visual antigo, um hard refresh/limpar dados do site resolve
  na primeira visita.
- **Validação local**: com `python -m http.server 8125`, `/`,
  `/web/app/assets/css/style.css`, `/web/app/assets/js/app.js`, `/termos.html`,
  `/privacidade.html` e `/checkout.html` responderam 200; no navegador o fundo
  ficou `rgb(5, 11, 22)`, a fonte Inter e o header `top-app-bar`. O único 404
  foi `/api/status`, esperado em servidor estático.

### Feed de atualização direto do GitHub (backend 1.2.10)

- **Problema**: em 02/12 o `GET /app/version` voltou a responder `53/1.5.28`,
  o fallback antigo das env vars do Render. A rota dependia da API
  `api.github.com/repos/.../releases/latest`, que tem limite de 60 requisições
  por hora por IP e falhava na saída compartilhada do Render. Sem o feed, o app
  não avisava sobre a 1.5.36.
- **Correção**: o backend agora baixa diretamente
  `https://github.com/EvertonFagundes/eftv/releases/latest/download/version.json`,
  que é o atalho público do GitHub para o asset da release mais recente e não
  passa pela API com limite. O cache em memória continua: 10 min para sucesso e
  5 min para falha; as env vars `APP_LATEST_*` seguem como fallback/override.
- **Resolvido em 08/12/2026**: as env vars do serviço no Render foram
  atualizadas pela API para `64/1.5.39` e o APK `v1.5.39` (antes `53/1.5.28`).
  O feed do GitHub continua sendo a fonte principal; as env vars são a reserva.

### Catálogo local (não reimporta a cada abertura)

- A importação só roda na primeira vez ou quando o catálogo salvo é inválido.
- Abrir o app com o catálogo salvo mostra a lista na hora, sem "Importando".
- Importação interrompida é recuperada por `CatalogStore.recoverInterruptedImport()`.
- **Correção desta rodada:** `CatalogStore.replace()` só apaga o catálogo quando
  chega o **primeiro canal**. Se a origem devolver texto vazio (ex.: página de
  erro do provedor), a lista salva permanece intacta.
  - Arquivo: `android/app/src/main/java/com/eftv/android/data/CatalogStore.kt`
  - Commit: `4ab350a`

### Importação progressiva

- Lotes de 2.000 itens commitados no SQLite.
- O primeiro lote libera a lista; os seguintes só atualizam contagem e páginas.
- `series_cards` é alimentado lote a lote com `INSERT OR IGNORE` + `UPDATE`.

### Fallback de dados móveis

Ordem de tentativa em `PlaylistRepository`:

1. Proxy local com DoH (2 tentativas, a segunda com `&doh=1`).
2. **Backend** `GET /player/playlist-text` (autenticado, HTTPS).
3. Download direto (último recurso).

O endpoint do backend está implementado e deployado:

- `backend/app/routes/player.py` → `get_playlist_text()`
- Sem token responde **401** (não 404), confirmando que existe em produção.
- Segue até 5 redirecionamentos, valida SSRF e limita a 32 MB.

### Atualização do APK pelo app (1.5.25)

- O cliente atualiza sem sair do app: menu ⋮ → **Atualizar app**, Configurações
  → Sobre → **Atualizar app**, ou pelo aviso automático diário.
- A tela mostra versão instalada, versão nova, novidades e progresso; se o
  Android exigir "Instalar apps desconhecidos", o download continua sozinho ao
  voltar da permissão.
- O download só aceita HTTPS, confere `Content-Length`, pacote
  `com.eftv.android` e `versionCode` antes de abrir o instalador.
- A versão publicada vem de `GET /app/version`. Desde o backend 1.2.8, o
  endpoint lê o `version.json` da release mais recente do GitHub e usa as
  variáveis `APP_LATEST_*` / `APP_UPDATE_*` do Render só como reserva ou
  override manual.
- Documentação completa: `docs/ATUALIZACAO-APP.md`.

### Transmissão de tela removida (1.5.31)

- O cast app-to-app já estava sem entrada no menu desde a 1.4.7. Na 1.5.31 o
  código morto saiu do APK: `CastSendActivity`, `CastReceiveActivity`, o pacote
  `cast/`, layouts, testes e as permissões `RECORD_AUDIO`,
  `FOREGROUND_SERVICE_MEDIA_PROJECTION` e `CHANGE_WIFI_MULTICAST_STATE`.
- O login por código na TV (`Autorizar TV` + `Entrar pelo celular`) continua;
  só a transmissão de tela foi removida.

### Keepalive do Render

- `.github/workflows/keepalive.yml`: corrente de `workflow_dispatch` a cada
  ~9 min (`inputs.delay=540`); cron `*/5 * * * *` apenas como reserva.
- Execuções em cadeia confirmadas no GitHub Actions.
- `backend/app/main.py` também tem `self_ping` a cada 5 min.

### Metadados de filmes e séries (Android 1.5.33)

- `TitleMetadataRepository` foi reescrito para a mesma ficha do PWA: sinopse,
  ano, elenco, direção, roteiro, gêneros, duração, nota, país, idioma,
  emissora, temporadas/episódios, situação, pôster e link.
- Limpeza de título com prefixos do provedor/grupo, qualidade, idioma e
  marcadores de episódio; anos do título preservados (Blade Runner 2049, 2012).
- Wikidata (PT primeiro), Wikipédia e TVMaze em paralelo, com limite de 7 s por
  fonte, repetição em 429/5xx, `Retry-After` e deduplicação de chamadas.
- Cache no SharedPreferences: sucesso 30 dias, “não encontrado” 1 hora; falha
  de rede/429 não é cacheada.
- `DetailsActivity` e `SeriesActivity` mostram a ficha, o pôster da API como
  reserva da logo e o link da fonte clicável.
- Testes: `.\gradlew.bat :app:testDebugUnitTest` e `assembleRelease`.

### Web/PWA (versão 1.4.12)

- **Importação local e sem demo (1.4.12, SW `eftv-web-v25`)**: a página servida
  pelo `server.py` mostra a tela **Importar playlist** (link ou arquivo
  M3U/M3U8) quando não há catálogo e só exibe o item de menu quando o servidor
  é gravável na mesma origem. Toda a demonstração foi removida; sem login e sem
  servidor local, o PWA público abre o login.
- Publicado em <https://evertonfagundes.github.io/eftv/web/app/> (GitHub Pages).
- **Catálogo e streams pelo Render (1.4.11, SW `eftv-web-v24`)**: quando o
  `server.py` não está disponível, a lista vem de `GET /player/catalogo` (sem
  URLs) e o player usa `GET /player/proxy?ref=...&token=...`. O token curto
  fica só em memória e é renovado perto de expirar; o cache sanitizado aceita
  `fonte: "render"` e toca offline por 6 h. Manifestos HLS são reescritos no
  servidor para os segmentos também passarem pelo proxy.
- **Lista pelo servidor local (1.4.10, SW `eftv-web-v23`)**: a PWA publicado
  procura o `server.py` em `127.0.0.1:3000`/`localhost:3000` e usa o catálogo
  que ele monta a partir do Render. O navegador não chama mais
  `/player/playlist`/`/player/playlist-text` (403 proposital), então a mensagem
  “só pode ser obtida pelo aplicativo” desapareceu. Sem servidor local, mostra
  uma instrução clara; o catálogo salvo continua disponível offline.
- **Validação amigável (1.4.9, SW `eftv-web-v22`)**: login, cadastro e
  recuperação de senha conferem o e-mail no navegador (“Informe um e-mail
  válido”); cadastro/redefinição exigem senha de 8+ caracteres e código válido.
  Erros 422 do FastAPI mostram “Confira os dados informados.” em vez do texto
  cru em inglês.
- **Retorno visual em cada clique (1.4.8, SW `eftv-web-v21`)**: ações de rede
  desabilitam o botão, trocam o texto (“Entrando…”, “Abrindo checkout…”,
  “Atualizando…”) e mostram spinner; botões só de ícone mantêm o `aria-label` e
  trocam o ícone pelo spinner. Erros 422/429 passaram a mostrar mensagem útil em
  vez de “Erro HTTP”. O `networkFirst` do service worker usa `cache: "no-cache"`
  para revalidar HTML/JS/CSS e não servir versão velha. Validado no navegador:
  login restaurou “Entrar” e “Atualizar lista” ativou `aria-busy` e voltou ao
  normal.
- **Conexão limpa (1.4.7, SW `eftv-web-v20`)**: o `/api/status` informa
  `atualizadoEm`; o PWA reaproveita o IndexedDB enquanto a versão não muda e só
  reimporta a M3U do backend quando o catálogo local está vazio, venceu (6h) ou
  o usuário pede “Atualizar”. Logos/capas passam a ter cache de 1 dia no proxy;
  streams e manifests continuam sem cache. Validado: primeira carga só baixou
  `/api/catalogo.json`; a segunda não fez requisição.
- **Placeholder sem “demonstração” (1.4.6, SW `eftv-web-v19`)**: o
  `placeholder-poster.svg` perdeu o texto “Conteúdo de demonstração — configure
  a API para assistir”; mostra só a marca EFTV, já que o catálogo é real.
- **Segurança (1.4.5, SW `eftv-web-v18`)**: a URL da playlist e as credenciais
  do provedor nunca chegam ao navegador. O `server.py` busca a M3U
  servidor-a-servidor (`POST /api/playlists/from-backend`, só token + device) e
  devolve um catálogo sem URLs; a reprodução usa `/api/proxy?ref=<hash>`. O
  cache no IndexedDB é sanitizado (`sem url/headers`) e o backend recusa
  `/player/playlist` e `/player/playlist-text` quando há `Origin`/`Sec-Fetch-*`
  (403). `app.py` (senha padrão e senha exibida na página) foi removido.
- **Capas de série (1.4.3)**: o card da série ignora o `tvg-logo` do provedor e
  busca a capa pelo título no backend (`/app/series-cover`, IMDb → TVMaze),
  igual ao Android. A busca é preguiçosa (só cards visíveis), com cache no
  `localStorage` e fallback para o gradiente com as iniciais. Teste:
  `node web/tools/testar-series-cover.js` (8/8).
- **Metadados completos (1.4.2)**: filmes e séries mostram sinopse, ano, elenco,
  direção, roteiro, gêneros, duração, nota, país, idioma, emissora,
  temporadas/episódios, situação, pôster e link da fonte. A busca limpa prefixos
  do provedor/grupo, qualidade, idioma e marcadores de episódio sem apagar anos
  que fazem parte do título. Wikidata (PT primeiro), Wikipédia e TVMaze rodam em
  paralelo, com limite de 7 s por fonte, repetição em 429/5xx e deduplicação.
  Cache `eftv:metadata:v2`: sucesso 30 dias, “não encontrado” 1 hora; falha de
  rede/429 nunca é cacheada. Testes: `node web/tools/testar-metadados.js`
  (14/14) e `node web/tools/testar-app.js` (smoke completo).
- **Temporadas agrupadas (página local/web)**: os episódios de cada série viram
  um card, com dedupe por `(temporada, episódio)`, “Especiais” para a temporada
  0, abas ocultas com uma só temporada, resumo com contagem única e retomada na
  temporada/episódio assistido (progresso acima de 30 s). No catálogo local,
  cada episódio guarda o `slug` do `/api/canal` para o player.
- **Validação real no navegador (28/11/2026)**: na versão publicada
  (`eftv-web-v14`), “Matrix” trouxe sinopse PT, 1999, elenco, direção,
  roteiro, gêneros, 136 min, país, idioma, pôster e fonte em 2,5 s; “Breaking
  Bad” trouxe 2008, ★ 9,2, 5 temporadas, 62 episódios, AMC, “Encerrada”,
  elenco, direção, país, idioma, pôster e fonte em 1,5 s. Os dois modais
  renderizaram a ficha completa, o pôster e o link clicável da fonte.
- **Pix (1.4.1)**: a tela de conta ganhou **Assinar com cartão** e **Pagar com
  Pix · 30 dias**. O Pix é pagamento único, sem renovação; o botão de cancelar
  fica escondido. O status mostra “acesso até … · sem renovação automática”.
- **Perfis por conta (1.4.0)**: mesmo seletor/editor do Android, com até 5
  perfis; favoritos, recentes e progresso separados por perfil no
  `localStorage` e dados antigos adotados pelo primeiro perfil.
- **Legendas (1.4.0)**: menu com “Desligadas” e diálogo de estilo persistido;
  faixas de áudio/legenda do HLS vêm de `hls.audioTracks`/`hls.subtitleTracks`.
- **Logos ao vivo (1.4.0)**: a classe `has-logo` esconde as iniciais e é
  removida quando a imagem falha, devolvendo o fallback.
- **Provisionamento automático (1.4.5)**: com sessão e `server.py` na mesma
  origem, o navegador pede `POST /api/playlists/from-backend` (só token +
  device) e lê `/api/catalogo.json` sem URLs; a reprodução resolve cada item em
  `/api/canal` e `/api/proxy?ref=…`. Se o access token venceu, o PWA renova a
  sessão e repete a importação. Sem servidor local, o backend recusa a playlist
  para navegador (403) — a PWA não recebe credenciais.
- Não há tela de importação para o assinante; o fluxo é o mesmo do Android de
  release, em que `PlaylistConfig.PLAYLIST_URL` fica vazio e a URL licenciada
  vem do backend depois do login.
- Limite de 50.000 itens; a grade mostra 240 cards por vez com **Mostrar mais**.
- O catálogo fica no IndexedDB local e é apagado no logout.
- Os canais reais **não são embutidos** no APK/repositório. O backend continua
  sem catálogo real até o cache ser populado; o Render recebe uma página do
  nginx do provedor.
- Validado em 27/11/2026 no Chrome headless: URL do backend, fallback de texto,
  cache e offline. Em 28/11/2026 o PWA 1.4.0 foi validado no navegador com SW
  `eftv-web-v12`: seletor de perfis, favoritos por perfil, legendas/estilo,
  faixas HLS e logos sem iniciais. A 1.4.1 (SW `eftv-web-v13`) foi publicada e
  validada visualmente no navegador (botões de cartão/Pix e aviso de pagamento
  único). A 1.4.2 (SW `eftv-web-v14`) adiciona a ficha completa de metadados,
  pôster/link da API e o novo cache; o smoke test cobre ficha, fonte e pôster.
  A 1.4.4 (SW `eftv-web-v17`) foi validada em `localhost:3000`: catálogo
  `fonte=local` com 50.000 itens sem `url`, canal tocando com
  `src=/api/proxy?ref=…` e cache `sanitizado: true`. A 1.4.5 (SW `v18`) adiciona
  a renovação de sessão na importação segura e mantém o catálogo local tocando
  mesmo sem sessão.
  Falta o pagamento Pix real com conta de teste.
- Testes: `node web/tools/testar-app.js`, `node web/tools/testar-playlist.js`
  e `node web/tools/testar-metadados.js`.
- Documentação: `web/CONTINUAR.md`, `web/README.md` e `docs/APP-WEB.md`.

---

## 3. Importação em 4G (resolvida em 27/11)

### Sintoma

Com Wi-Fi desligado e 4G ligado, ao tocar em **Atualizar lista**:

```
W/EFTV: Proxy local falhou na tentativa 1: java.net.SocketTimeoutException: timeout
W/EFTV: Proxy local falhou na tentativa 2: java.net.SocketTimeoutException: Read timed out
W/EFTV: Playlist pelo backend: 235 bytes, formato=desconhecido
E/EFTV: Falha ao baixar/processar a playlist: java.io.IOException: A playlist nao retornou nenhum canal.
```

- O proxy local falha porque a operadora (Claro) bloqueia o DNS de `rtv30t.com`
  (em teste anterior: `UnknownHostException`), e o DoH também não passa.
- O fallback pelo backend **autentica e responde 200**, mas o conteúdo tem
  **235 bytes** e é a página padrão do nginx:

```html
<!DOCTYPE html><html><head><title>Welcome to nginx!</title></head>...
```

Ou seja: o caminho técnico do 4G funciona; **a URL configurada no servidor não
aponta para a playlist**.

### O que o usuário fez

O usuário informou que trocou `IPTV_PLAYLIST_URL` no painel do Render e que o
deploy estava em andamento. O reteste após o deploy ainda devolveu os mesmos
235 bytes (página do nginx) no momento em que este documento foi escrito.
Uma última tentativa de reteste ficou **inconclusiva**: o aparelho foi
desconectado do PC (PC sendo desligado) e o ADB perdeu o dispositivo.

### Hipótese principal a verificar

`backend/app/routes/player.py` usa **duas fontes**, nesta ordem:

```python
url = (_provider_url(subscription) or settings.IPTV_PLAYLIST_URL).strip()
```

- `_provider_url()` devolve `subscription.provider_playlist_url` quando existe e
  não foi revogada (linha própria do assinante, definida no painel admin).
- **Se a conta de teste tiver uma linha própria cadastrada, ela tem precedência
  sobre `IPTV_PLAYLIST_URL`** — trocar a env var não muda nada para essa conta.
- Verificar no painel admin a assinatura da conta usada no aparelho e limpar o
  campo de linha própria, ou corrigir a URL dela.
- Rotas relacionadas em `backend/app/routes/admin.py` (linhas ~604-666).

### Correção aplicada em 27/11 (backend 1.2.2)

`GET /player/playlist-text` não usa mais uma única URL sem validação. Ele tenta,
nesta ordem:

1. linha própria da assinatura;
2. `IPTV_PLAYLIST_URL` (se for diferente).

Para cada uma, só aceita resposta cujo conteúdo comece com `#EXTM3U` ou
`#EXTINF`. Uma página do nginx, login do provedor ou HTTP 200 vazio é descartado
e a próxima fonte é tentada. Os logs mostram apenas o rótulo da fonte e o
motivo/tamanho, nunca a URL com credenciais. Com isso, uma linha própria errada
não bloqueia mais o 4G quando a playlist compartilhada está correta; se as duas
estiverem erradas, o retorno é 502 com o motivo de cada uma.

### Reteste em 4G: concluído em 27/11/2026

Com o backend **1.2.2** em produção, Wi-Fi desligado e **LTE da Claro**:

- "Atualizar lista" mostrou "Importando 0 itens" e evoluiu até **234.000
  itens** em cerca de 2 minutos.
- Status final: **2.264 canais · 19:57 · online**.
- Abas: **33.162 filmes** e **9.738 séries**.
- As capas reais de série carregaram em 4G (007, 011ZE, entre outras).
- PSS ~208 MB durante a importação. No fim, o Wi-Fi foi restaurado e os dados
  móveis desligados.
- O build de release só registra WARN+ no logcat (`EftvApplication`), então a
  importação bem-sucedida não gera linha de log; a validação foi visual.

### Diagnóstico definitivo: bloqueio geográfico do provedor (27/11)

O backend **1.2.5** passou a expor em `/health.playlist_probe` (sem URL nem
credenciais) o IP resolvido, o servidor e a primeira linha de cada tentativa.
Com o probe de 27/11 ~23:13 UTC (20:13 em Brasília):

- `IPTV_PLAYLIST_URL` é Xtream Codes sobre **HTTP**, porta padrão, com
  `get.php` e `type` na query (fingerprint seguro da URL: `841cbbca80bd`).
- O Render resolve para `45.134.142.152`/`138.199.11.65`; os dois respondem
  `HTTP 200`, `server: nginx`, **235 bytes** ("Welcome to nginx!").
- Pela borda Cloudflare (`172.67.143.94`/`104.21.87.130`), o `cf-ray` termina
  em `-PDX` (Portland) e a resposta é a mesma página do nginx. Ou seja, a
  origem recebe a requisição, mas devolve a página padrão.
- `player_api.php` pela mesma URL também devolve a página do nginx: o bloqueio
  atinge o host inteiro, não só o `get.php`.
- Na rede local no Brasil, a mesma URL devolve `#EXTM3U` e ~84,6 MB.

Conclusão: o provedor (ou a regra de WAF/geolocalização na frente dele) não
entrega a playlist para IPs de datacenter nos EUA. **Não é DNS, tamanho,
HTTPS, User-Agent, credenciais nem código do backend.** O Render não tem região
na América do Sul (Oregon/Ohio/Virginia/Frankfurt/Singapura) e o IP dedicado
custaria US$ 100/mês (plano Pro), então mudar de região/IP não resolve de graça.

O sucesso do reteste 4G das 19:57 **não prova** que o Render entregou a lista:
o app tenta primeiro o proxy local do celular (IP brasileiro) e só depois o
backend; o log de release não registra qual fonte venceu. É provável que o
celular tenha baixado direto pelo proxy/DoH.

Saídas possíveis:

1. Pedir ao provedor para liberar a região/IPs do Render (melhor correção; o IP
   de saída do Render gratuito muda a cada restart).
2. Guardar uma cópia válida da playlist no backend (Postgres) e servi-la quando
   o provedor bloquear; atualizar por um script local no Brasil. Funciona já,
   mas a lista fica defasada até a próxima atualização.
3. Relay em IP residencial/brasileiro (VPS no Brasil ou túnel para a máquina
   local), mantendo a atualização automática; mais infraestrutura.

### Contorno implementado: cache persistente (backend 1.2.7)

- Tabela `playlist_cache` (linha única, conteúdo gzip) criada no startup por
  `Base.metadata.create_all`.
- `PUT /admin/playlist/cache` (admin) recebe a M3U comprimida; `GET` mostra
  tamanho/idade e `DELETE` limpa. O corpo é validado (`#EXTM3U`/`#EXTINF`) e
  tem limite de 128 MiB descomprimido / 32 MiB comprimido.
- `GET /player/playlist-text` tenta o provedor e, se falhar ou estiver em
  cooldown, serve o cache com `X-Playlist-Source: cache` e
  `X-Playlist-Cache-Age`. Cache com mais de 72 h leva `Warning: 110`.
- Após uma falha completa, o backend evita repetir a sequência lenta por 10 min
  (`recently_failed`); o probe do `/health` continua testando o provedor a cada
  10 min e limpa o cooldown quando volta a funcionar.
- Upload local (rede que alcança o provedor):

  ```powershell
  cd C:\Users\evert\eftv\backend
  $env:IPTV_PLAYLIST_URL = "<URL completa do painel do provedor>"
  .\.venv\Scripts\python.exe scripts\upload_playlist_cache.py
  ```

  O script pede e-mail/senha de admin, baixa a M3U, confere o cabeçalho,
  comprime e envia. Ele mostra o **fingerprint** da URL (nunca a URL); compare
  com `/health.playlist_probe.configured.url_fingerprint`. Se for diferente, a
  URL configurada no Render está errada e deve ser corrigida antes do upload.
- O cache contém as credenciais do provedor nas URLs dos canais: nunca
  versionar, exportar ou colocar em log. O acesso é só de admin no upload e de
  assinantes ativos na entrega.
- Enquanto o provedor bloquear o Render, repita o upload periodicamente (ex.:
  semanal) para o catálogo não ficar defasado.

Estado em 28/11: backend **1.2.9** em produção. O cache da playlist foi
enviado ao Render (85.371.452 bytes crus, 7.949.141 gzip, SHA-256 `1bcd2f11d6f2`)
e `/player/playlist-text` responde `200` com M3U de 332.971 entradas, então o
catálogo real carrega mesmo com o provedor bloqueando o Render.

### Proxy HTTPS para o PWA (28/11/2026)

O backend continuar bloqueado não impede o navegador de assistir se o cliente
tiver um proxy HTTPS. O PWA já usava `PROXY_URL` para detectar `server.py`;
agora existe um Worker pronto em `proxy/`:

- `/api/status` — detecção pelo `source.js`;
- `/api/selftest` — testa o provedor a partir do datacenter Cloudflare que
  atendeu a requisição e devolve `status`, `servidor`, `pareceM3U`, `colo` e
  `pais` (sem expor a URL). Serve para separar **bloqueio geográfico** de
  **bloqueio de datacenter**: se a página for aberta no Brasil e o `colo` vier
  `GRU`, o egress foi brasileiro;
- `/api/playlist-remote?url=...` — baixa a M3U com User-Agent/Referer;
- `/api/proxy?url=...` — repassa streams e reescreve HLS/DASH para que
  segmentos, chaves e init maps também passem pelo proxy;
- CORS restrito a `ALLOWED_ORIGINS`, destinos restritos a `ALLOWED_HOSTS`,
  bloqueio de IPs privados/loopback e suporte a `Range`.

Também foi adicionado `web/tools/diagnostico-provedor.js`, que testa a
playlist, o CORS do primeiro stream, a variante HTTPS e o proxy sem imprimir a
URL nem as credenciais. No `server.py`, `EFTV_ALLOWED_HOSTS` libera o Host de
um Cloudflare Tunnel (alternativa com IP residencial quando a Cloudflare for
bloqueada pelo provedor).

O caminho `server.py` + Cloudflare Tunnel foi validado de ponta a ponta com um
provedor falso: `web/tools/tunel.js` sobe os dois, espera `/api/status` local e
público, e o teste confirmou catálogo, `/api/canal`, manifesto HLS reescrito e
CORS em `/api/status`, `/api/catalogo.json`, `/api/canal` e `/api/proxy`. O
`/api/catalogo.json` passou a enviar CORS para o PWA remoto, e o servidor
estático bloqueia `/data/`, `/android/`, `/backend/`, caminhos com ponto
(`.git`, `.env`), backups (`*.m3u`, `*.jks`, `*.enc`, `*.log`) e versões
codificadas ou com ponto/espaço final do Windows (`%2e`, `data.`) para não
expor a URL da playlist pelo túnel.

Passos pendentes:

1. Publicar o Worker (`cd proxy`, `npx wrangler login`, ajustar
   `ALLOWED_HOSTS`, `npx wrangler deploy`) ou copiar
   `proxy/workflow-proxy.yml` para `.github/workflows/proxy.yml` pela
   interface do GitHub, configurar os secrets da Cloudflare e rodar o workflow
   **Proxy HTTPS**. Depois, gravar a URL real da playlist como secret
   `PROVIDER_PLAYLIST_URL` (`npx wrangler secret put PROVIDER_PLAYLIST_URL`)
   para liberar o `/api/selftest`.
2. Rodar o diagnóstico na rede do provedor com `--proxy` e confirmar
   `Playlist: OK` e `Stream: OK · manifesto sim · reescrito sim`.
3. Colar a URL em **Ajustes → Servidor/proxy** no PWA (ou em `PROXY_URL`) e
   testar catálogo/player em um navegador real.
4. Se o provedor bloquear a Cloudflare, usar `node web/tools/tunel.js`
   (o helper libera o Host do túnel) ou popular o cache do backend.
5. Testar o túnel com a URL real: abrir `<url>/`, adicionar a playlist e
   validar live/filme/série; reiniciar com `--readonly`.

### Diagnóstico do CDN do provedor (29/11/2026)

O Worker foi publicado em conta temporária (`wrangler deploy --temporary`, sem
login) e testado com o `/api/selftest`. Resultado:

- `rtv30t.com` não é nginx próprio: resolve para **Datacamp/CDNEXT**
  (`45.134.142.152` = `CDNEXT-MIA`, `138.199.11.65` = `CDNEXT-NYC`).
- **Playlist** (`get.php`):
  - rede residencial brasileira → `200`, `Server: nginx`, 84,5 MB de M3U;
  - Worker em **GRU** (São Paulo) → `200`, `#EXTM3U` (o CDN aceita datacenter
    brasileiro para a lista);
  - Render (EUA) → página padrão do nginx.
- **Streams** (`.ts`/`.mp4`):
  - rede residencial → `200`, `video/mp2t`, 22 MB no primeiro pedaço;
  - Worker em **GRU** → `403`, `Server: cloudflare`, corpo
    `error code: 1003` (17 bytes). O CDN **falsifica** uma página da Cloudflare
    para IP de datacenter; não é a Cloudflare de verdade.
- **CORS**: playlist e stream mandam `Access-Control-Allow-Origin: *`.
- **HTTPS**: o stream só existe em HTTP; `https://rtv30t.com/...` falha com
  `ERR_SSL_WRONG_VERSION_NUMBER`.

Conclusão: o vídeo só toca a partir de **IP residencial**. Não é bloqueio
geográfico (GRU passa na lista) e não é falta de CORS. São dois bloqueios
distintos:

1. lista: só Brasil (Render/EUA recebe página falsa do nginx);
2. vídeo: só IP residencial (datacenter, inclusive brasileiro, recebe `1003`).

O navegador também não resolve: a página do PWA é HTTPS e o stream é HTTP, então
o *mixed content* bloqueia mesmo com CORS liberado.

`/api/selftest` (protegido por `SELFTEST_KEY`) fica no Worker para repetir o
teste: devolve `colo`, `pais`, `host`, `status`, `servidor` e a primeira linha,
nunca a URL. Configure `PROVIDER_TEST_URLS` (uma URL por linha).

### Validação real com servidor local (28/11/2026)

Fluxo confirmado: a playlist/catálogo vem do Render (cache) e o `server.py`
local faz o proxy dos streams na mesma origem do PWA.

- `http://localhost:3000/web/app/` carregou **55.556 itens**
  (`demo=false`, `fonte=playlist`): 1.549 canais, 33.274 filmes, 8.892 séries.
- O `source.js` detectou o proxy local na mesma origem
  (`disponivel=true`, `mesmoServidor=true`).
- **Canal** "Globo Brasilia FHD": `readyState=4`, tempo avançando, via
  `/api/proxy`, sem erro.
- **Filme** "...E o Vento Levou": detalhes → Assistir, duração ~3,8 h, tempo
  avançando via `/api/proxy`.
- **Série** "(Des)encanto": modal com temporadas/episódios, episódio T4 E1,
  duração ~28 min, tempo avançando via `/api/proxy`.
- Porta **3000** usada porque o CORS do backend já libera
  `http://localhost:3000` (a 8124 não é liberada por padrão).
- `NO_PROXY=*` foi necessário neste ambiente por causa do proxy HTTP do
  sandbox; numa máquina normal sem esse proxy o `server.py` conecta direto.
- **Celular na mesma rede Wi-Fi**: rode `python server.py --lan` e abra
  `http://<IP-da-maquina>:3000/web/app/` no celular. O backend passou a liberar
  CORS para `localhost` e IPs privados (`CORS_ORIGIN_REGEX`, faixas
  `10.x`, `172.16-31.x` e `192.168.x`), então o catálogo do Render carrega
  nessa origem sem depender de IP fixo.
- **Ainda falta** um proxy HTTPS público para o PWA do GitHub Pages (fora do
  localhost e da rede local): Worker Cloudflare (requer conta) ou Quick Tunnel
  (`node web/tools/tunel.js`, sem conta, URL muda a cada execução).

### Outras hipóteses, em ordem

1. Deploy do Render ainda não concluído quando o teste rodou (retestar depois).
2. `IPTV_PLAYLIST_URL` salva com caminho incompleto (ex.: só o domínio, sem
   `/get.php?username=...&password=...`), retornando o site padrão do nginx.
3. Provedor exige `IPTV_PLAYLIST_USER_AGENT` / `IPTV_PLAYLIST_REFERER`
   diferentes dos configurados e responde a página padrão.

---

## 4. Como retestar (passo a passo)

### Pré-requisitos

- Celular conectado e autorizado no ADB (`adb devices` mostra `device`).
- App 1.5.25 (`versionCode 50`) instalado.
- Wi-Fi desligado e dados móveis ligados.

### Comandos

```powershell
$adb = "C:\Users\Usuario\AppData\Local\Android\Sdk\platform-tools\adb.exe"

# 1. 4G ligado, Wi-Fi desligado
& $adb shell svc wifi disable
& $adb shell svc data enable
Start-Sleep -Seconds 8
& $adb shell dumpsys connectivity | Select-String "MOBILE\[LTE\]"
& $adb shell ping -c 2 8.8.8.8

# 2. Log limpo e app aberto
& $adb logcat -c
& $adb shell am force-stop com.eftv.android
& $adb shell monkey -p com.eftv.android -c android.intent.category.LAUNCHER 1
Start-Sleep -Seconds 12

# 3. Tocar em "Atualizar lista" (bounds 831,132 - 967,267)
& $adb shell input tap 899 199

# 4. Acompanhar o log do app (tag EFTV)
& $adb logcat -s EFTV:*

# 5. Restaurar a rede ao terminar
& $adb shell svc data disable
& $adb shell svc wifi enable
```

### O que procurar no log

| Linha | Significado |
| --- | --- |
| `Playlist pelo backend: N bytes, formato=m3u` | **Sucesso**: veio M3U do backend |
| `Playlist pelo backend: 235 bytes, formato=desconhecido` | URL do servidor ainda errada |
| `Proxy local falhou na tentativa 1/2` | Normal em 4G (DNS bloqueado) |
| `Catalogo importado` | Importação concluída |
| `Falha ao baixar/processar a playlist` | Nenhum canal no texto recebido |

O log mostra apenas tamanho e formato — **não** imprime o conteúdo da playlist
(que contém credenciais).

### Verificação na tela

O status deve mostrar algo como `●  33.162 filmes • HH:MM • online` e a aba
"Ao Vivo" por volta de `2.264 canais`. Depois de uma importação bem-sucedida o
horário do status é atualizado.

---

## 5. Variáveis do Render a conferir

Desde o backend 1.2.8 **não é obrigatório** atualizar estas variáveis a cada
release: o backend lê o `version.json` da release mais recente. Elas continuam
valendo como reserva (GitHub fora do ar) e como override manual. Se for
atualizar o painel, use os valores atuais:

```
APP_LATEST_VERSION_CODE=64
APP_LATEST_VERSION_NAME=1.5.39
APP_APK_URL=https://github.com/EvertonFagundes/eftv/releases/download/v1.5.39/eftv-v1.5.39.apk
APP_UPDATE_NOTES=Gerenciador Minha conta no app: assinatura, perfil, pagamentos e dispositivos.
APP_UPDATE_MANDATORY=false
```

Variáveis opcionais do feed:

```
APP_RELEASE_FEED_ENABLED=true
APP_RELEASE_REPO=EvertonFagundes/eftv
```

E, para a importação em 4G:

```
IPTV_PLAYLIST_URL=<URL completa da M3U, com usuário e senha>
IPTV_PLAYLIST_USER_AGENT=<se o provedor exigir>
IPTV_PLAYLIST_REFERER=<se o provedor exigir>
```

`IPTV_PLAYLIST_URL` é `sync: false` no `render.yaml`: **nunca** vai para o
repositório. Não commitar credenciais.

---

## 6. Estado do aparelho de teste

- O aparelho foi **desconectado do PC** no fim da sessão (o PC foi desligado).
  Pode ter ficado com **Wi-Fi desligado e dados móveis ligados**. Ao retomar,
  restaurar com os comandos da seção 4.
- O catálogo salvo tem ~33.162 filmes e ~2.264 canais ao vivo; a lista **não**
  é apagada quando a importação falha.

---

## 7. Pendências

1. [x] Importação em 4G validada em 27/11 (~19:57), com o backend 1.2.2:
   234.000 itens, 2.264 canais, 33.162 filmes, 9.738 séries e capas em 4G.
2. [x] **Deploy do backend 1.2.8 no Render.** Concluído em 28/11: o
   `deploy-render` do CI rodou (secret `RENDER_DEPLOY_HOOK` configurado) e a
   produção responde `version=1.2.8`, `/app/version` = `58/1.5.33` e `/health`
   com `app_version_code=58` após a primeira consulta. Não é mais preciso
   editar as env vars de versão a cada release. O código do Pix **já está no
   Render**: o `/openapi.json` de produção expõe `payment_method` com
   `pix|credit_card|boleto`. O backend 1.2.10 lê o `version.json` da release.
   Conferido em 30/11: `GET /app/version` respondeu `59/1.5.34` para a release
   `v1.5.34`; as env vars `APP_LATEST_*` do `render.yaml` foram atualizadas
   para 64/1.5.39 como reserva da nova release. Em 02/12 o feed confirmou
   `62/1.5.37` após a `v1.5.37` e o cache de 10 min. Em 07/12 o feed confirmou
   `63/1.5.38` e depois `64/1.5.39`. As env vars do serviço no Render ainda
   estão em 53/1.5.28; o feed do GitHub é o caminho principal. As `notes` ainda
   vêm do `APP_UPDATE_NOTES` antigo do Render; trocar no painel é opcional.
3. [ ] Instalar a 1.5.39 no aparelho e abrir **menu → Minha conta**: conferir
   as quatro abas, editar nome/WhatsApp, trocar a senha, listar pagamentos e
   desvincular/liberar aparelhos. Depois testar a importação completa e o ciclo
   de atualização pelo próprio app (abrir o app e ver o aviso na hora; depois
   download → autorizar → instalar por cima). Login, assinatura e dispositivos
   devem permanecer. Conferir também que a página local do app abre em
   **Importar playlist**, sem demonstração, com o mesmo estilo do PWA, e que a
   importação por arquivo/link funciona dentro do APK. Validar ainda: temporadas
   agrupadas com “Especiais”, abas ocultas com uma temporada e retomada no
   episódio assistido; ficha completa de um filme/série, pôster
   da API, link da fonte, seletor/editor de perfis, favoritos separados por
   perfil, legendas com “Desligadas” e estilo, e logos dos canais ao vivo sem as
   iniciais atrás.
4. [ ] Testar o Pix no aparelho: **Pagar com Pix · 30 dias** → confirmar aviso →
   pagar o QR → conferir `active`, `auto_renew=false`, sem botão de cancelar.
   Confirmar que o cartão continua abrindo o checkout recorrente.
5. [x] PWA 1.4.2 (SW `eftv-web-v14`) publicado e validado no navegador real:
   ficha completa de filme/série com dados reais (Matrix e Breaking Bad),
   pôster e link da fonte, além dos botões de cartão/Pix e aviso de pagamento
   único. Falta testar o pagamento Pix real com conta de teste.
6. [ ] No aparelho que ficava com tela preta, validar série, filme e canal ao
   vivo em Wi-Fi e 4G. Se persistir, anotar modelo/Android e o texto de
   diagnóstico exibido (código do erro e codec).
7. [ ] Primeira montagem do índice em instalação limpa (v5 → v6): medir em um
   aparelho sem o índice pronto. Se passar de ~20 s, montar em segundo plano.
8. [ ] Opcional: investigar o logo trocado de "Round 6 O Desafio" (o provedor
   entrega uma capa que não é a do IMDb).

## 8. Arquivos-chave

| Arquivo | Papel |
| --- | --- |
| `backend/app/routes/player.py` | `/player/playlist`, `/player/playlist-text`, precedência da URL |
| `backend/app/routes/admin.py` | linha própria do assinante (`provider_playlist_url`) |
| `android/.../data/PlaylistRepository.kt` | proxy local, fallback e timeouts |
| `android/.../data/CatalogStore.kt` | importação atômica e recuperação de cache |
| `android/.../MainActivity.kt` | `configureRepository`, `refreshCatalog`, log do backend |
| `android/.../UpdateActivity.kt` | tela de atualização e retomada após permissão |
| `android/.../UpdateInstaller.kt` | download validado e instalação do APK |
| `backend/app/routes/app_client.py` | `/app/version`, `/app/tv` e fallback das env vars |
| `backend/app/services/release_info.py` | lê o `version.json` da release mais recente do GitHub |
| `docs/ATUALIZACAO-APP.md` | fluxo de atualização e checklist de release |
| `android/.../data/LocalServer.kt` | `remotePlaylistUrl(target, forceDoh)` |
| `android/.../python/server.py` | handler `/api/playlist-remote` (parâmetro `doh=1`) |
| `.github/workflows/keepalive.yml` | corrente de pings do Render |
| `docs/RENDER.md` | documentação do keepalive |
