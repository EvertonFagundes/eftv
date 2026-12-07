# EFTV Android — documentação técnica

App do assinante para celular, tablet e **Android TV / TV box** (o mesmo APK).
Versão atual: **1.5.39** (`versionCode 64`) · `minSdk 24` · `targetSdk 34` ·
Media3/ExoPlayer 1.3.1 · Kotlin · Chaquopy 17.2 / Python 3.14.

> Regra do projeto: o **catálogo nativo** não pede playlist ao usuário; ele vem
> da playlist licenciada que o backend entrega. A página local em
> `127.0.0.1:8124` tem importação própria (link, arquivo e remover). Trocar a
> URL do provedor não
> exige novo APK.

---

## 1. Estrutura do código

```
android/app/src/main/java/com/eftv/android/
├── EftvApplication.kt      # startup, Timber, crash reporter
├── EftvServerService.kt    # servidor local (proxy + catálogo), sem notificação
├── LoginActivity.kt        # login, cadastro, verificação de e-mail, recuperação
├── EmailVerificationActivity.kt
├── MainActivity.kt         # catálogo, abas, busca, categorias, atualização
├── CategoriesActivity.kt   # escolha de categoria com busca e contagem (1.2.1)
├── DetailsActivity.kt      # detalhes do filme (sinopse, ano, elenco, favorito)
├── SeriesActivity.kt       # temporadas/episódios + detalhes/favorito da série
├── PlayerActivity.kt       # player, sessão de stream, áudio/qualidade/legenda
├── ProfilesActivity.kt     # "Quem está assistindo?": criar, editar e trocar perfil
├── AccountActivity.kt      # Minha conta: assinatura, perfil, pagamentos e aparelhos
├── SubscriptionActivity.kt # tela antiga de plano/checkout (sem entrada no menu)
├── SettingsActivity.kt     # configurações (opção adulta escondida por gesto)
├── data/
│   ├── api/EftvApi.kt      # cliente HTTP do backend (sem libs externas)
│   ├── CatalogStore.kt     # SQLite do catálogo, favoritos, histórico, progresso
│   ├── ProfileStore.kt     # cache dos perfis + perfil escolhido neste aparelho
│   ├── ViewerProfile.kt    # modelo do perfil (nome, avatar, foto)
│   ├── SubtitleStyle.kt    # tamanho/cor/fundo/contorno da legenda
│   ├── TitleMetadataRepository.kt # sinopse/ano/elenco via Wikidata/Wikipédia/TVMaze
│   ├── PlaylistRepository.kt
│   ├── SessionStore.kt     # tokens (access/refresh) + e-mail
│   ├── DeviceIdentity.kt   # id do aparelho (hash do ANDROID_ID)
│   ├── FreeTv.kt           # categoria virtual "Abertos" (filtro por nome)
│   └── LocalServer.kt / PlaylistConfig.kt
├── ui/                     # adapters e views (ProfileAdapter, AvatarStyle, ChannelImages)
└── res/                    # layouts, strings, tema
```

Bibliotecas: `core-ktx`, `appcompat`, Material 3, `recyclerview`, `swiperefresh`,
`media3` (exoplayer + hls + ui), Coil (capas), coroutines, Timber, Chaquopy
(Python embutido no servidor local).

---

## 2. Login e sessão

1. `LoginActivity` → `POST /auth/login` → guarda **access** (15 min) e **refresh**
   (dias) em `SessionStore` (SharedPreferences privado).
2. E-mail novo → `POST /auth/register` → 7 dias de teste após confirmar o e-mail
   (`verify-email.html` ou deep link `eftv://verify-email?token=...`).
3. Quando o access expira, o app renova sozinho com `POST /auth/refresh`
   (`tryRefresh()` em `MainActivity`, `SubscriptionActivity` e `PlayerActivity`).
4. Recuperação de senha: `POST /auth/forgot-password` + `POST /auth/reset-password`
   com código por e-mail.

**Aparelhos:** toda requisição autenticada leva `X-Device-Id`
(hash do `ANDROID_ID` — estável entre reinstalações, sem IMEI). O plano permite
2 aparelhos; `GET /player/device` mostra o status e há "desvincular aparelhos"
(`POST /player/device/revoke-all`).

**TV:** o backend já expõe login por código (`/auth/device-code`,
`/auth/device-code/poll`, `/auth/device-code/approve`) para o dia em que a tela
de TV pedir o código. Ver `docs/TV.md`.

### Minha conta (1.5.39)

O menu principal ganhou **Minha conta**, um hub com quatro abas:

| Aba | Conteúdo |
| --- | --- |
| **Assinatura** | status, renovação, preço, forma de pagamento, Pix/cartão, cancelamento e atalho para aparelhos |
| **Perfil** | nome, WhatsApp, e-mail (somente leitura), confirmação de e-mail e troca de senha |
| **Pagamentos** | histórico do próprio usuário (`GET /subscriptions/me/payments`) |
| **Dispositivos** | aparelhos vinculados, vínculo/último acesso, desvincular este e liberar todos |

Todas as chamadas usam o token do assinante; não há endpoint administrativo. O
hub fica oculto no modo local/sem sessão. A troca de senha exige a senha atual
e, como o backend revoga as sessões, o app volta para o login. A exclusão de
conta reutiliza o fluxo de `SettingsActivity`. `SubscriptionActivity` continua
no código por compatibilidade, mas o menu e o deep link de pagamento abrem
`AccountActivity`.

---

## 3. Catálogo e navegação

- `PlaylistRepository.refresh()` baixa o catálogo autorizado e grava no SQLite
  (`CatalogStore`) — útil offline e para abrir o app rápido.
- Cache válido por 6 h; depois o app atualiza em segundo plano
  (`swipeRefresh` para puxar na hora).
- **Abas**: Ao Vivo / Filmes / Séries. Canais em lista; filmes e séries em grade
  de capas.
- **Busca**: nome do canal **e** nome do grupo, sem acento/maiúsculas
  (`name_key`, `group_key`), com *debounce* de 250 ms.
- **Categorias (1.2.1)**: o botão abre `CategoriesActivity` — cartões com ícone,
  nome e **quantidade de itens**, busca dentro das categorias, destaque da atual.
  Substituiu o menu suspenso que empilhava dezenas de grupos sem contexto.
  Os ícones são do **Material Symbols** (Apache 2.0), baixados do repositório
  oficial `google/material-design-icons` e convertidos para vector drawable com
  `viewportWidth/Height = 960` + `translateY = 960` (o SVG original usa
  `viewBox="0 -960 960 960"`). Prefixo "Canais | " do provedor é removido só na
  exibição; o filtro continua usando o nome completo do grupo.
- **Abertos (1.2.1)**: categoria virtual (`data/FreeTv.kt`) que reúne por **nome
  do canal** as emissoras abertas (Globo, Record, SBT, Band, RedeTV, Cultura, TV
  Brasil, Gazeta, Aparecida, Canção Nova, Rede Vida, TV Senado/Câmara/Justiça
  etc.), mesmo que a playlist as espalhe em "Canais | Globos Sudeste",
  "Canais | RecordTV"... Os canais **continuam nas categorias originais** e
  aparecem também em Abertos. Famílias pagas são excluídas (GloboNews, Globoplay,
  Premiere, Telecine, Band Sports, Band News); o grupo da playlist com "aberto"
  no nome também entra, para não perder emissora local.
- **Barra A-Z (1.2.0)**: `AlphabetIndexView` na lateral da lista ao vivo
  (aparece com 80+ itens, escondida na TV). Tocar/arrastar pula para a primeira
  letra via `CatalogStore.firstIndexForLetter` — resolve "rolar 2 mil canais".
  A lista reserva `paddingEnd="26dp"` e a barra tem fundo próprio para não cobrir
  as estrelas de favorito. Em 1.2.1 o SQL do salto foi corrigido (gerava
  `WHERE WHERE` e derrubava o app) e o salto roda em `runCatching`.
- **Instalar na TV (1.4.7)**: menu ⋮ → **Instalar na TV** mostra o link curto
  `https://eftv.onrender.com/tv` (botão **Copiar link**) e as instruções para
  digitar no Downloader do Fire TV ou no navegador do box. O backend responde
  `302` direto no APK (`/tv` e `/app/tv`); sem `APP_APK_URL` configurada, `503`
  e o app avisa que o APK ainda não foi publicado.
- **Transmissão de tela removida (1.5.31)**: as telas
  `CastSendActivity`/`CastReceiveActivity`, o serviço de captura e o protocolo
  local saíram do APK. O recurso já estava sem entrada no menu desde a 1.4.7
  (espelhar o celular para uma TV que já tem o EFTV piora qualidade, atraso e
  bateria). Também saíram as permissões `RECORD_AUDIO`,
  `FOREGROUND_SERVICE_MEDIA_PROJECTION` e `CHANGE_WIFI_MULTICAST_STATE`.
- **Página local importável (1.5.38)**: o `eftv_runner.py` deixou de definir
  `EFTV_PLAYLIST_READONLY` e de semear a lista de demonstração. A página em
  `127.0.0.1:8124` aceita link, upload e “Remover todas”; uma migração remove
  playlists antigas com `sample_playlist.m3u`. A versão também agrupa as
  temporadas como o `SeriesActivity` (dedupe, “Especiais”, abas ocultas com uma
  temporada, resumo único e retomada no episódio assistido).
- **Importação local sem demonstração (1.5.37)**: os assets do PWA 1.4.12
  (SW `eftv-web-v25`) entraram no APK. O modo demonstração, o vídeo de exemplo e
  a sessão `demo-access` foram removidos. Na 1.5.37 o servidor do APK ainda era
  somente leitura (`EFTV_PLAYLIST_READONLY=1`); a 1.5.38 liberou a importação.
- **Página local com o estilo do PWA (1.5.36)**: o `syncEftvAssets` passou a
  copiar `web/app/**` e as páginas `termos.html`, `privacidade.html` e
  `checkout.html`, então o `index.html` local dentro do APK carrega o CSS/JS
  novos. As capturas de tela da landing (`web/app/assets/img/screens/**`) não
  entram no APK. O `sw.js` antigo da raiz se desregistra e limpa só caches
  `eftv-v*`, preservando o cache `eftv-web-v24` do PWA.
- **Importação em listas grandes (1.5.35)**: o fallback do backend entrega a
  playlist como stream, o proxy Python repassa em blocos de 64 KB com
  `Transfer-Encoding: chunked`, o parser lê os atributos em uma passada e o
  índice de séries é mantido só incrementalmente. `OutOfMemoryError` e outros
  `Throwable` são capturados, o catálogo parcial é preservado e `largeHeap`
  reduz o risco de o processo ser encerrado. `ImportTrace`/`CrashLog` gravam a
  fase da importação e o último erro em disco; a abertura seguinte mostra o
  diálogo “A importação foi interrompida” com botão para copiar os detalhes.
- **Abertura em Android 15/16 (1.5.34)**: a 1.5.33 usava Chaquopy 15 /
  Python 3.12, com bibliotecas nativas alinhadas em páginas de 4 KB. Em
  aparelhos configurados com páginas de 16 KB (Android 15/16), o
  `libpython3.12.so` não carregava e o app entrava no loop “o app parou”. A
  1.5.34 usa Chaquopy 17.2 + Python 3.14 + AGP 8.5.1: todas as `.so`
  (inclusive as de `assets/chaquopy`) ficam com `p_align=0x4000` e os dados no
  ZIP em offsets de 16 KB. O startup também captura falhas nativas e mostra um
  diálogo com os detalhes em vez de derrubar o processo.
- **Detalhes de filmes e séries (1.5.33)**: o card do filme abre
  `DetailsActivity` com sinopse, ano, elenco, direção, roteiro, gêneros, duração,
  nota, país, idioma, emissora, situação, pôster e link da fonte. A tela da série
  ganhou o mesmo bloco. Os dados vêm primeiro dos atributos opcionais do
  `#EXTINF` (`tvg-description`, `tvg-year`, `tvg-cast`, `tvg-genre`,
  `tvg-rating`, `tvg-director`, `tvg-duration`); o que faltar é completado por
  `TitleMetadataRepository` (Wikidata + Wikipédia PT, com TVMaze para séries).
  O título é limpo de prefixos do provedor/grupo, qualidade, idioma e
  marcadores de episódio, preservando anos que fazem parte do nome. As fontes
  rodam em paralelo (limite de 7 s cada), com repetição em 429/5xx e
  deduplicação; sucesso fica em cache por 30 dias, “não encontrado” por 1 hora
  e falha de rede/429 nunca vira cache.
- **Favoritos de filmes e séries (1.5.26)**: estrela nos cards, na tela de
  detalhes do filme e no topo da série. Séries são gravadas por `series_key`
  (tabela `favorite_series`), então a aba Favoritos mostra o card agrupado da
  série em vez de um episódio solto; filmes continuam favoritados pela URL.
- **Continuar assistindo compacto (1.5.26)**: o carrossel usa miniaturas 16:9 de
  168 dp com título sobreposto, barra de progresso e minutos restantes. A altura
  caiu bastante em relação à capa 2:3 antiga e sobra mais espaço para a grade.
- **Seletor de categorias evidente (1.5.27)**: o botão abaixo das abas mostra
  sempre “Categoria: <selecionada>” e uma seta no fim, deixando claro que ele
  abre a lista de categorias (antes exibia apenas o nome do filtro).
- **Favoritos** e **Recentes** aparecem como categorias quando têm itens.
- **Conteúdo adulto oculto (1.5.27)**: a opção **não** aparece nas configurações. Para
  liberá-la, toque **7 vezes seguidas** em **Sobre → Versão do app**; o switch
  “Mostrar conteúdo adulto” aparece apenas naquela visita e some ao sair da
  tela. Enquanto desligado, grupos e itens adultos são filtrados no SQL e nas
  categorias (`ChannelKind.ADULT_GROUP_KEYWORDS`).
- **Aviso de atualização imediato (1.5.28)**: a versão publicada é consultada
  assim que o app abre, sem o limite de uma vez por dia. Ao voltar de 15 minutos
  ou mais em segundo plano, consulta de novo. A mesma versão é oferecida uma
  vez por execução e o diálogo não se sobrepõe a outro.
- **Contagem de séries nas categorias (1.5.29)**: as categorias da aba Séries
  agora contam séries distintas (`series_cards`), não episódios. Antes um grupo
  com 8.043 episódios aparecia como 8.043 séries; o número passa a bater com o
  total da aba e com a lista aberta ao tocar na categoria.
- **Atalho de favoritos (1.5.29)**: uma estrela na barra superior abre a lista
  de favoritos da aba atual (Canais, Filmes ou Séries). Tocar de novo volta para
  “Todos”. A estrela fica cheia enquanto a lista de favoritos está ativa; o
  botão “Categoria” continua mostrando o filtro selecionado.
- **Perfis por conta (1.5.30)**: até **5 perfis** por conta, com nome, avatar
  predefinido (estrela, filme, série, ao vivo, esportes, música, infantil,
  notícias) ou foto própria (JPEG/PNG/WebP até 160 KB). A tela “Quem está
  assistindo?” aparece na abertura quando a conta tem mais de um perfil; o
  perfil escolhido é **por aparelho**, como na Netflix. Favoritos, recentes,
  progresso e séries favoritas ficam separados por perfil no SQLite (schema
  v8). Os dados gravados antes da 1.5.30 são adotados pelo primeiro perfil
  selecionado. Menu e Configurações → **Perfis** abrem o seletor/editor.
- **Legendas e estilo (1.5.30)**: o player ganhou um botão de legenda com a
  opção **Desligadas** e as faixas de texto do stream; o diálogo **Estilo da
  legenda** ajusta tamanho (12–30 sp), cor, fundo e contorno, com prévia, e
  guarda a escolha em `eftv_subtitles`.
- **Logos dos canais ao vivo (1.5.30)**: o placeholder com as iniciais do canal
  não é mais pintado durante o carregamento. Ele só aparece quando o canal não
  tem logo ou quando o download falha, então não fica atrás/através de uma logo
  real com transparência.

---

## 4. Player

`PlayerActivity` (Media3/ExoPlayer, HLS):

- Buffer 15–40 s; até 6 recarregamentos e 2 *soft recoveries*.
- Ao vivo: retoma no ponto ao vivo (offset 8 s) em vez de voltar ao início.
- Filmes/séries: "Continuar assistindo" (não retoma nos primeiros 5 s nem nos
  últimos 10 s) e grava progresso a cada 5 s.
- Controles: play/pause, seek 10 s, faixa de progresso, **áudio** e
  **qualidade** (`TrackSelectionDialogBuilder`), **legenda** (com “Desligadas”)
  e **estilo da legenda** (tamanho, cor, fundo e contorno persistidos).
- Controle remoto de TV: **OK** mostra os controles quando estão escondidos.
- Fechar o player não trava a interface: a liberação da vaga de stream roda fora
  da thread principal.

### Limite de 1 tela (aplicado no servidor)

| Momento | Chamada | Efeito |
|---|---|---|
| Abre o player | `POST /player/play` | abre/reaproveita a sessão do aparelho; se outra tela está ativa → **403 `stream_limit`** e diálogo explicativo |
| Assistindo | `POST /player/heartbeat` (~45 s) | renova a vaga; `409 session_closed` encerra |
| Sai do player | `POST /player/stop` | libera a vaga na hora |
| Esqueceu aberto | tarefa horária no backend | expira em 120 s sem heartbeat |

Se a API falhar (rede/erro), o app **não bloqueia** a reprodução.
O banco guarda só o hash da URL do canal, nunca a URL do provedor.

---

## 5. Assinatura e pagamento

- `SubscriptionActivity` = "Minha assinatura": status, dias restantes,
  pagamento (bandeira + últimos 4 ou Pix), **Assinar com cartão**, **Pagar com
  Pix**, **Cancelar**, "Atualizar status".
- Checkout: `POST /subscriptions/checkout` → abre `init_point` no navegador.
  - **Cartão**: assinatura recorrente de R$ 19,90/mês; 2 aparelhos e 1 tela.
  - **Pix**: pagamento único de 30 dias, sem renovação automática; liberado
    pelo webhook `payment` ou pela conciliação. O botão de cancelar fica
    escondido porque não há cobrança recorrente.
- Volta do navegador: deep link **`eftv://open`** reabre o app.
- Conciliação do Mercado Pago roda a cada 5 min no backend e também ao abrir a
  tela — o webhook é otimização, não dependência.
- Cancelamento do cartão mantém o acesso até o fim do período pago.

Ver `PAGAMENTOS.md` para o runbook completo.

---

## 6. Atualização e telemetria

**Atualização (fora da Play Store):** `GET /app/version` é consultado assim que
o app abre e, depois, ao voltar de 15 minutos ou mais em segundo plano. O
backend lê o `version.json` da release mais recente do GitHub e usa
`APP_LATEST_*`/`APP_APK_URL` como reserva ou override de hotfix. Se o
`versionCode` for maior, aparece o diálogo (obrigatório ou com "Depois"). A
mesma versão é oferecida uma vez por execução; sem versão publicada o app não
pergunta nada.

**Erros/travamentos:** handler global em `EftvApplication` envia
`POST /app/crashes` (versão, aparelho, Android, stacktrace; espera máx. 2 s).
Suporte lê em `GET /admin/crashes`.

---

## 7. Build, assinatura e instalação

Pré-requisitos: JDK 17, Android SDK 34, Python 3.14 (Chaquopy 17.2) e AGP
8.5.1 ou superior. No Windows, o caminho do Python 3.14 fica em
`android/local.properties` (`EFTV_BUILD_PYTHON=...`); no CI o `python3` do
runner é usado.

```bat
cd C:\Users\evert\eftv\android
.\gradlew.bat assembleRelease
```

- APK: `android\app\build\outputs\apk\release\app-release.apk`
- Conferir versão: `aapt dump badging app-release.apk | findstr version`
- Ao publicar: **suba `versionCode` e `versionName`** em `app/build.gradle.kts`.

**Keystore (nunca no Git):** `android/eftv-release.jks` + `android/keystore.properties`.
Backup em `Documents\EFTV-keystore-backup*` **e na nuvem** — sem essa chave não há
como atualizar quem já instalou.

**Instalar por USB:**

```bat
adb devices
adb install -r android\app\build\outputs\apk\release\app-release.apk
adb shell dumpsys package com.eftv.android | findstr version
```

`INSTALL_FAILED_USER_RESTRICTED` (Xiaomi): aceitar no aparelho e repetir o
`adb install -r`.

**Logs/erros:**

```bat
adb logcat -d -b crash
adb exec-out screencap -p > tela.png
```

---

## 8. Android TV / Fire TV

Já habilitado no manifest: `LEANBACK_LAUNCHER`, `android:banner`, touchscreen
opcional, `uses-feature` de TV. O mesmo APK serve celular e TV.

O que já está pronto na TV:
1. login por **código** ("Entrar pelo celular") — implementado no app e no backend;
2. assinatura por **QR code** (pagar no celular e a TV se libera) — implementado;
3. foco/10-foot UI — parcial (cartões focáveis e OK do controle no player);
4. Configurações no menu (1.4.5) e margem de segurança para TVs com overscan
   em Configurações → **TV e tela** (1.4.6): nenhuma / 24 dp / 48 dp / 64 dp.

Pendente: revisar foco em 1280×720, validar o menu "Atualizar" no controle,
conferir o banner no launcher e publicar em Google Play / Amazon Appstore.
Detalhes em `docs/TV.md`.

---

## 9. Limitações conhecidas

- Distribuição por APK: atualização automática depende de `APP_APK_URL` no Render.
- Sem Play Store: sem cobrança pela loja e sem instalação automática.
- **Log no APK de release (1.4.4)**: o `Timber` é plantado sempre, não só em
  build de debug. Sem isso um problema no aparelho do cliente ("não conecta",
  "fecha sozinho") chegava sem pista nenhuma e a investigação era às cegas.
  `adb logcat` continua sendo leitura privada do sistema desde o Android 4.1.
- O servidor local embutido (proxy) existe para contornar bloqueio de DNS em
  dados móveis; em TV box ele sobe igual. Desde a 1.4.2 ele **não** é mais um
  serviço de primeiro plano, então não aparece notificação fixa — em troca, o
  Android pode encerrá-lo junto com o app muito tempo em segundo plano (ele
  volta quando o app abre). Desde a 1.4.5 também **não segura wake lock**: as
  telas que dependem dele mantêm a tela ligada, e manter a CPU acordada em
  segundo plano só consumia bateria.
- Desde a 1.4.3 o servidor embutido escuta **apenas em `127.0.0.1`**: outro
  aparelho na rede Wi-Fi não alcança mais o `:8124`. O que deixa de funcionar é
  abrir a EFTV no navegador de uma TV/PC apontando para o IP do celular — nesse
  caso use o app da TV. A versão web (`server.py`) no PC continua com `--lan`
  quando você quiser expor de propósito.
- Sem EPG, zapping por número, legendas embutidas do provedor e PIN infantil
  (dependem dos dados do provedor).

### Endurecimento da 1.4.8

- **Logs sem credenciais**: URLs de stream (que carregam usuário/senha em
  muitos provedores) passaram a ser mascaradas em logcat, relatório de crash e
  tela de erro (`data/LogUtils.kt`).
- **Atualização só por HTTPS público**: o link de APK vindo do backend é
  validado antes de abrir (recusa `http://`, loopback, faixas privadas e
  `user:senha@host`).
- **TLS obrigatório para o backend**: `res/xml/network_security_config.xml`
  permite cleartext só para os streams IPTV; `eftv.onrender.com`,
  `eftv.com.br` e `api.eftv.com.br` exigem HTTPS.
- **R8 no release**: `isMinifyEnabled` e `isShrinkResources` ligados, com as
  regras de keep do Chaquopy e do ZXing. O APK fica menor e mais difícil de
  adulterar.
- **Sem pedido de notificação no login**: o app não mostra notificações (o
  servidor local não é mais serviço de primeiro plano), então a permissão
  `POST_NOTIFICATIONS` não é mais solicitada na entrada.

- **Sessão cifrada**: access/refresh tokens saem do `SharedPreferences` em
  texto puro e passam a ser gravados com AES/GCM usando uma chave do Android
  Keystore (só existe naquele aparelho). Copiar o arquivo de dados ou restaurar
  um backup não permite reusar a assinatura em outro lugar. Sessões antigas
  continuam válidas e são cifradas na primeira renovação.
- **Volta do pagamento**: o checkout criado pelo app manda o Mercado Pago
  retornar para `checkout.html?app=1`; a página reabre o app em `eftv://open`
  e a tela **Minha assinatura** aparece já atualizada. Antes o cliente
  terminava no navegador e precisava procurar o app de novo.
- **Fim do acesso na hora**: se `/player/play` ou o heartbeat responder 401/403
  (assinatura vencida, e-mail não confirmado), o vídeo é pausado e o app
  oferece assinar. Antes o player ignorava o erro e continuava tocando o canal
  salvo no cache. Falha de rede continua liberada (tolerância offline).
- **Tela de login sem botão morto**: o botão "Continuar sem assinatura
  (demonstração)" existia no layout de produção sem nenhuma ação e saiu.
- **Aviso de fim do teste**: nos últimos 3 dias do trial o catálogo mostra um aviso (1x por dia) com o preço do plano e o botão **Assinar agora**. O e-mail de lembrete continua, mas quem não abre a caixa de entrada passa a ter uma segunda chance antes do bloqueio.
