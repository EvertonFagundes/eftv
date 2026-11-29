# CONTINUAR — EFTV Web/PWA

Guia para retomar o trabalho em outra máquina. Leia também `README.md`.

## Onde está tudo

- Projeto web: `web/` (landing em `web/landing`, app em `web/app`).
- O repositório oficial é <https://github.com/EvertonFagundes/eftv>.
- **Não altere `android/`.** O web é independente.
- Se você está em outra máquina: `git clone https://github.com/EvertonFagundes/eftv.git` e entre em `web/`.

## A versão web do app Android já existe na raiz

- `index.html`, `canal.html`, `assets/` e `sw.js` na raiz são uma cópia dos assets web embutidos no APK (`android/app/src/main/assets/eftv/`).
- O APK é um **WebView** sobre esses arquivos; ele não traz a playlist licenciada no release. A URL vem do backend (`/player/playlist`) depois do login; em debug pode ser embutida via `local.properties`.
- A versão da raiz tem um painel de playlists como fallback e player HLS/DASH/MPEG-TS.
- `server.py` na raiz serve essa versão em `http://127.0.0.1:8124/` e faz proxy dos streams, contornando CORS. No GitHub Pages (sem servidor), o download da playlist e os streams dependem do CORS do provedor.
- O PWA em `web/app/` é a versão nova, com login/assinatura e provisionamento automático da playlist (URL embutida ou backend).

## Rodar em 1 minuto

```bash
# na raiz do repositório
node web/tools/servidor.js . 4173
```

- Landing: <http://localhost:4173/web/landing/>
- App: <http://localhost:4173/web/app/>
- Demo: <http://localhost:4173/web/app/?demo=1>
- Player demo: <http://localhost:4173/web/app/?demo=1&canal=globo>

Sem Node? Use `python -m http.server 4173` na raiz.

## Provisionamento automático da playlist

Os canais **não são digitados/importados pelo cliente**. O app Android de
release recebe a URL licenciada do backend (GET /player/playlist) depois do
login; em debug, a URL pode vir embutida no build via local.properties. O PWA
agora segue o mesmo modelo:

1. Se PLAYLIST_URL estiver preenchida em config.js (build privado), baixa
   essa lista automaticamente.
2. Senão, com sessão ativa, chama GET /player/playlist e baixa a URL
   licenciada direto no navegador (o IP do cliente pode alcançar o provedor
   mesmo quando o Render não alcança).
3. Se o navegador bloquear por CORS/hotlink, chama
   GET /player/playlist-text e o backend entrega o texto.
4. Se nada funcionar, tenta /channels; por último, mostra erro com **Tentar
   novamente**.

Não existe tela de importação de M3U no PWA: o assinante só faz login.

### Para assistir

1. Abra <https://evertonfagundes.github.io/eftv/web/app/>.
2. Entre com a conta de assinante.
3. Os canais são carregados automaticamente em **Ao Vivo**.

### O que acontece por dentro

- pi.playlistAcesso() chama /player/playlist (mesma rota do Android).
- catalog._carregarPlaylistUrl() baixa e parseia a M3U; a URL e o texto não
  são logados.
- catalog._buscar() tenta URL embutida → URL do backend → texto do backend →
  catálogo local do server.py → /channels.
- O catálogo fica no IndexedDB (eftv-web / store catalog) por 6 h, com cache
  versão 3; falha de rede mantém a cópia salva e o app abre offline.
- playlist.js limita a **250.000 itens** (MAX_ITENS), lê `#EXTVLCOPT`/
  `#EXTHTTP`/`#KODIPROP` e headers na URL; diagnosticar() explica
  HTML/JSON/DASH/lista vazia.
- A grade mostra **240 cards por vez** com **Mostrar mais** (LIMITE_GRADE).
- Os chips usam as categorias reais da playlist.

### Build privado com URL embutida

Em web/app/assets/js/config.js, preencha PLAYLIST_URL com a URL licenciada.
Isso reproduz o local.properties do Android em debug. **Nunca comite essa URL
em repositório público**: ela contém usuário/senha do provedor. Em produção
pública, deixe vazio e use o backend.

### Limitações

- O PWA público não tem a URL embutida; depende do backend ou de um build
  privado. O Render hoje não alcança o provedor (página nginx), então o caminho
  garantido é popular o cache (ackend/scripts/upload_playlist_cache.py) ou
  usar um build privado.
- Reprodução no navegador depende de CORS/hotlink; se o vídeo não tocar, use o
  app Android ou python server.py na raiz (proxy local).
- O endpoint /player/playlist entrega a URL licenciada ao cliente autenticado
  (como no Android). O fallback /playlist-text evita expor a URL ao navegador,
  mas depende de o backend alcançar o provedor.

## Proxy HTTPS para qualquer navegador (28/11/2026)

O PWA já aceita um proxy em **Ajustes → Servidor/proxy** ou em `PROXY_URL`
(`config.js`). Para funcionar em qualquer dispositivo, sem depender de um PC
na mesma rede, o repositório agora tem um Worker em `proxy/`:

- `GET /api/status` — o `source.js` detecta o proxy;
- `GET /api/playlist-remote?url=...` — baixa a M3U do provedor com
  User-Agent/Referer e devolve o texto;
- `GET /api/proxy?url=...` — repassa streams e reescreve manifestos HLS/DASH
  para que segmentos e chaves também passem pelo proxy.

O Worker libera CORS apenas para `ALLOWED_ORIGINS`, só acessa hosts em
`ALLOWED_HOSTS` e bloqueia IPs privados. O passo a passo está em
`proxy/README.md`. Depois de publicar, cole a URL do Worker em Ajustes e toque
em **Testar**; o catálogo e o player passam a usar o proxy automaticamente.

Para diagnosticar a rede antes de publicar:

```powershell
$env:IPTV_PLAYLIST_URL = "<url completa do provedor>"
node web/tools/diagnostico-provedor.js
node web/tools/diagnostico-provedor.js --proxy https://seu-worker.workers.dev
```

O script não imprime a URL nem as credenciais. Ele mostra se a playlist baixa,
se o primeiro stream tem CORS e se o proxy alcança os dois. Se o provedor
bloquear a Cloudflare, o README do proxy traz o caminho alternativo com
`server.py` + Cloudflare Tunnel (IP residencial).

### Caminho alternativo: server.py + túnel (validado em 28/11)

Sem conta Cloudflare, o app da raiz + `server.py` funcionam por um Quick
Tunnel:

```powershell
winget install --id Cloudflare.cloudflared --exact
node web/tools/tunel.js
```

O helper imprime `https://....trycloudflare.com`. Abra `<url>/` para o app da
raiz (painel **Adicionar playlist**) ou `<url>/web/app/` para o PWA. O servidor
baixa a playlist e faz proxy dos streams; o navegador não depende do CORS do
provedor. Depois de configurar, reinicie com `--readonly` para impedir
alterações pelo túnel.

O teste ponta a ponta com um provedor falso validou playlist, catálogo,
`/api/canal`, manifesto HLS reescrito e CORS em `/api/status`,
`/api/catalogo.json`, `/api/canal` e `/api/proxy` pela URL pública. O
`server.py` agora envia CORS no catálogo e bloqueia `/data/`, `/android/`,
`/backend/`, caminhos com ponto (`.git`, `.env`), backups (`*.m3u`, `*.jks`,
`*.enc`, `*.log`) e versões codificadas ou com ponto/espaço final do Windows
(`%2e`, `data.`) para não expor a URL da playlist pelo túnel. O computador precisa ficar ligado e a URL do Quick Tunnel
muda a cada reinício.

## O que já está pronto

- [x] Landing page PT-BR premium (hero cinematográfico, bento de experiência, pilares Ao Vivo/Filmes/Séries, catálogo filtrável, planos R$ 19,90, PWA e CTA), com animações de entrada, menu mobile e OG image atualizada.
- [x] App shell com sidebar, views: Ao Vivo, Filmes, Séries, Categorias, Favoritos, Continuar, Recentes, Conta, Ajustes, Ajuda, Busca.
- [x] Login/cadastro/esqueci senha/verificação de e-mail (endpoints reais).
- [x] Catálogo real pela playlist licenciada:
  - `GET /player/playlist` entrega a URL licenciada (como no Android); `GET /player/playlist-text` é o fallback autenticado;
  - `playlist.js` lê `#EXTINF`, `tvg-logo`, `group-title`, classifica canal/filme/série e agrupa episódios (`S01E02`, `1x02`, `Temporada 1 Episódio 2`);
  - o catálogo fica no **IndexedDB** (dezenas de milhares de itens) com validade de 6h;
  - falha de rede mantém o catálogo salvo; falha sem cache mostra erro (sem trocar por demo).
- [x] **Provisionamento automático da playlist**: o app usa `PLAYLIST_URL` embutida (build privado) ou `GET /player/playlist` + download direto; se o CORS bloquear, usa `/player/playlist-text`. Não há tela de importação para o assinante. A grade mostra 240 cards por vez com **Mostrar mais**.
- [x] Aba Séries com modal de temporadas e episódios.
- [x] **Detalhes de filmes e séries** com sinopse, ano, elenco, direção, gêneros e duração: atributos opcionais do `#EXTINF` + Wikidata/Wikipédia PT (TVMaze para séries), cache de 30 dias em `localStorage`.
- [x] **Favoritos de filmes e séries** nos cards e nos modais; a aba Favoritos mostra o card da série e reabre as temporadas.
- [x] Logos/capas reais nos cards, com fallback para o gradiente e o nome.
- [x] Busca sem acento, categorias, A-Z, filtro adulto.
- [x] **Categoria evidente (1.3.1)**: o botão mostra “Categoria: <selecionada>” com seta, igual ao Android.
- [x] **Continuar assistindo compacto (1.3.1)**: carrossel 16:9 de 168 px com título sobreposto, progresso e minutos restantes.
- [x] **Conteúdo adulto oculto (1.3.1)**: 7 toques em “Versão do app” liberam “Privacidade e conteúdo” apenas na visita; sem canais adultos, o gesto só avisa.
- [x] Favoritos, recentes, continuar assistindo (localStorage).
- [x] Player HLS/TS/DASH/MP4 com qualidade, áudio, legenda, PiP, fullscreen, retry/reconexão, voltar ao vivo.
- [x] Sessão de player: `/player/play`, heartbeat 45 s, stop, limite de tela (`stream_limit`).
- [x] Assinatura: `/subscriptions/current`, checkout Mercado Pago com `back_urls`, cancelar, dispositivos.
- [x] PWA: manifest, service worker, ícones PNG, prints no manifest, instalação iOS/Android, abertura offline e atualização pela própria PWA (sem APK).
- [x] `checkout.html` (retorno do Mercado Pago + deep link `eftv://open`).
- [x] Modo demo explícito (`?demo=1`) com catálogo de exemplo e `media/demo.mp4`.
- [x] Media Session API (controles na tela de bloqueio/central de mídia).
- [x] Testes automatizados:
  - `node web/tools/testar-playlist.js` — parser, agrupamento e categorias;
  - `node web/tools/testar-app.js` - Chrome headless: demo, provisionamento automático (URL do backend e fallback de texto), paginação, playlist autenticada, série, player, detalhes de filme, favoritos de filme/série, service worker, manifest, instalabilidade PWA e offline.
- [x] Scripts: servidor local, geração de ícones, captura de prints, layout da OG.

## O que falta / validar

- [ ] **Testar com o backend real (Render)**: login, `/player/playlist`, `/player/playlist-text`, catálogo real, player, heartbeat, limite de tela, checkout. O teste automatizado usa playlist sintética; falta a conta real.
  - O `/health` de produção mostra o provedor devolvendo uma página nginx (235 bytes), não a M3U. O Render não alcança o provedor; o catálogo real depende do cache da playlist.
  - Para popular o cache, rode `backend/scripts/upload_playlist_cache.py` em uma rede que alcance o provedor (a URL e o login admin não devem ser colados no chat). Depois o app usa o cache mesmo com o provedor bloqueado.
  - O app agora mostra na tela o motivo da falha e um botão **Tentar novamente**; o aviso de modo demonstração também aparece no topo do Ao Vivo.
- [x] **Provisionamento automático no PWA**: validado em 27/11/2026 no Chrome headless (URL do backend, fallback de texto, cache e offline) e no app publicado.
- [ ] **Testar com a URL real do provedor (~84 MB)**: o teste automatizado usa playlist sintética; falta confirmar CORS/hotlink e o cache do backend com a M3U real.
- [x] Conferir CORS do FastAPI para o domínio da landing/app (`CORS_ORIGINS` inclui `https://evertonfagundes.github.io`; resposta 401 de `/player/playlist-text` veio com `Access-Control-Allow-Origin`).
- [ ] Trocar `API_URL` em `web/app/assets/js/config.js` para o domínio final (`https://api.eftv.com.br`), se for usado.
- [x] `DEMO_FALLBACK: false` em produção; `DEMO_MODE: true` mantém `?demo=1` para a landing/testes.
- [ ] Substituir `web/app/assets/media/demo.mp4` e os canais de exemplo por conteúdo autorizado.
- [ ] Testar instalação em Android Chrome, iPhone Safari, Edge/Chrome desktop (o smoke test valida só Chrome headless).
- [x] Revisar textos jurídicos/planos na landing (conferido com `/plans` e `/auth`: R$ 19,90/mês, 7 dias grátis, 2 dispositivos e 1 tela por vez).
- [ ] Opcional: TWA/Bubblewrap para Play Store.
- [x] **Capas de série via IMDb/TVMaze (1.4.3)**: o card da série ignora o `tvg-logo` do provedor e busca a capa pelo título no backend (`/app/series-cover`, IMDb → TVMaze), com cache no `localStorage`, carregamento só dos cards visíveis e fallback para o gradiente. Validado com `node web/tools/testar-series-cover.js`.
- [ ] Opcional: cache offline de páginas já visitadas do catálogo (hoje o catálogo inteiro fica no IndexedDB).

## Como funciona o provisionamento da playlist

1. O usuário faz login e o app guarda `access`/`refresh` no `localStorage`.
2. `catalog.carregar()` verifica o cache do IndexedDB (6 h).
3. Sem cache válido:
   - se `PLAYLIST_URL` estiver configurada em `config.js`, baixa essa URL;
   - senão chama `GET /player/playlist` e baixa a URL licenciada direto no navegador;
   - se o navegador bloquear (CORS/hotlink), chama `GET /player/playlist-text`;
   - se ainda falhar, tenta o catálogo magro do `server.py` local (`/api/catalogo.json`);
   - por último, tenta `/channels` (paginado).
4. `playlist.js` monta os cards; `catalog.js` indexa por id e categoria.
5. O resultado é salvo no IndexedDB (cache versão 3). Se a rede falhar, o cache anterior é mantido.
6. O player chama `POST /player/play` com a URL do canal (a mesma que o Android usa) antes de abrir o vídeo.
7. No modo self-hosted, `source.js` detecta o `server.py`, baixa o catálogo sem URLs e resolve a fonte em `/api/canal?slug=`; o player tenta proxy/direto e HLS derivado de `.ts`, com backoff exponencial.

### Limitações importantes

- **CORS do provedor**: sem proxy, se o CDN do canal não liberar o domínio web, o vídeo não toca no navegador. O modo self-hosted (`server.py`) contorna CORS/headers/DoH; no GitHub Pages (HTTPS) um proxy `http://127.0.0.1:8124` é bloqueado por mixed content, então o proxy precisa ser HTTPS ou a página precisa ser servida pelo próprio `server.py`.
- **Mixed content**: se a playlist entregar `http://` e o app estiver em `https://`, o navegador bloqueia o vídeo sem um proxy HTTPS.
- **Headers/User-Agent**: o parser lê `#EXTVLCOPT`, `#EXTHTTP`, `#KODIPROP` e `URL|User-Agent=...`; no modo direto o hls.js aplica os headers, mas MP4/TS nativo depende do navegador. O proxy local resolve os casos restantes.
- A URL licenciada contém credenciais do provedor e não é logada. Quando vem de `/player/playlist`, fica visível apenas na rede/memória do cliente autenticado (como no Android); o fallback `/playlist-text` evita expor a URL ao navegador.
- O catálogo (com as URLs dos streams) fica no IndexedDB local e é apagado no logout.

## Pontos de atenção no código

- `web/app/assets/js/config.js` → `API_URL`, `PLAYLIST_URL` (opcional, build privado), `PROXY_URL` (opcional), `TRIAL_NUDGE_DAYS`, `DEMO_FALLBACK`, `DEMO_MODE`.
- `web/app/assets/js/source.js` → detecção do `server.py` (mesma origem ou URL configurada), URL direta vs proxy, catálogo local magro (`/api/catalogo.json` + `/api/canal?slug=`) e candidatos de fonte com fallback HLS de `.ts`.
- `web/app/assets/js/api.js` → contrato do backend. Rotas confirmadas em `backend/app/routes/`.
  - `POST /player/play` recebe `{ channel_url, channel_name }` (não `channel_id`).
  - `GET /subscriptions/current` (não `/subscriptions/me`).
  - `POST /subscriptions/{id}/cancel` (não `/subscriptions/cancel`).
  - `/channels` pagina no máximo 100; `canaisTodas()` busca todas as páginas (fallback quando a playlist não está disponível).
  - `GET /player/playlist` entrega a URL licenciada (mesma rota do Android); `GET /player/playlist-text` pode demorar e o cliente espera até 130 s.
- `web/app/assets/js/playlist.js` → parser M3U incremental, `MAX_ITENS` (250.000), `#EXTVLCOPT`/`#EXTHTTP`/`#KODIPROP`, headers embutidos na URL, `diagnosticar()` e classificação/agrupamento de séries.
- `web/app/assets/js/catalog.js` → provisionamento automático (URL embutida → `/player/playlist` → `/playlist-text` → catálogo local → `/channels`), cache versão 3, busca sem acento, categorias (incluindo “Abertos”), A-Z e fontes locais sob demanda.
- `web/app/assets/js/metadata.js` → sinopse/ano/elenco/direção/gêneros/duração via Wikidata + Wikipédia PT (TVMaze para séries), com cache de 30 dias (`eftv:metadata:v1`) e prioridade para os atributos da playlist.
- `web/app/assets/js/store.js` → IndexedDB do catálogo (`eftv-web` / store `catalog`); localStorage para sessão, favoritos, progresso, ajustes (`proxyStreams`, `overscan`) e aviso de teste.
- `web/app/assets/js/player.js` → headers por canal, token HLS via `xhrSetup`, retry com backoff, troca direto↔proxy e HLS↔TS, Wake Lock, Media Session e overscan.
- `web/app/assets/js/app.js` → router, telas, `LIMITE_GRADE` (240), busca de categorias, carrossel “Continuar assistindo”, modais de detalhes/série, favoritos, aviso de fim de teste, conta, ajustes de proxy/overscan.
- `web/app/sw.js` → ao publicar, suba `CACHE` (atual `eftv-web-v11`; histórico `v3` → `v4` → `v5` → `v6` → `v7` → `v8` → `v9` → `v10` → `v11`).
- `web/tools/gerar-icones.ps1` → se PNG ficar bloqueado (antivírus/OneDrive), rode de novo; o script usa retentativas.
- `web/tools/capturar.js` → requer Chrome com `--remote-debugging-port=9333` e o servidor em `4173`.

## Fluxo de deploy (GitHub Pages)

1. Rode os testes (`testar-playlist.js` e `testar-app.js`).
2. Se mudar arquivos do app, suba `APP_VERSION` em `config.js`/`index.html` e `CACHE` em `sw.js` (atual `eftv-web-v11`).
3. Commit e push da pasta `web/` e de `docs/APP-WEB.md`.
4. GitHub Pages já serve a raiz; aguarde a publicação e confira `/web/landing/` e `/web/app/`.
5. Abra o app em HTTPS e valide: versão exibida, cache do SW, login, provisionamento automático da playlist, recarregar e offline.

## Última validação (28/11/2026)

- `node web/tools/testar-playlist.js`: 9 testes ok, incluindo `#EXTVLCOPT`, `#KODIPROP`, headers na URL e leitura em streaming.
- `node web/tools/testar-app.js`: todos ok, incluindo provisionamento automático pela URL do backend, fallback pelo texto do backend, catálogo local via proxy, paginação 240/300, service worker, manifest, instalabilidade e offline. Também valida o botão “Categoria: Todos”, o carrossel 16:9 compacto e o gesto de 7 toques que libera a opção adulta só na visita aos Ajustes.
- Teste sintético de 50.000 itens (6,4 MB) no parser: ~7 s e 240 cards por vez.
- Versão do código validada localmente: **1.3.1**, SW **`eftv-web-v11`**. A publicação em <https://evertonfagundes.github.io/eftv/web/app/> depende de commit/push; o carregamento real depende do backend/cache, de `PLAYLIST_URL` em build privado ou do modo self-hosted com `server.py`.
- A URL real do provedor (~84 MB) ainda não foi testada; ver pendências acima.

## Comandos úteis

```bash
# validar sintaxe de todos os JS
node --check web/app/assets/js/config.js
node --check web/app/assets/js/store.js
node --check web/app/assets/js/api.js
node --check web/app/assets/js/source.js
node --check web/app/assets/js/playlist.js
node --check web/app/assets/js/app.js
node --check web/app/assets/js/catalog.js
node --check web/app/assets/js/player.js

# validar manifest
node -e "JSON.parse(require('fs').readFileSync('web/app/manifest.webmanifest','utf8')); console.log('ok')"

# testes
node web/tools/testar-playlist.js
node web/tools/testar-app.js
```

## Git (a partir da raiz do clone)

```bash
git status
git add web/
git commit -m "feat(web): catálogo real pela playlist, séries e cache IndexedDB"
git push origin main
```

> Se o push pedir credenciais, autentique com GitHub CLI (`gh auth login`) ou um Personal Access Token.

## Observações

- O modo demo é acionado por `?demo=1` e funciona mesmo com `DEMO_FALLBACK: false` graças a `DEMO_MODE: true`.
- O service worker não registra em `file://`; use `localhost`/HTTPS.
- A atualização do app web é feita pelo service worker. Não use `/app/version` (versão do Android/APK) para decidir atualização da PWA.
- Prints reais ficam em `web/app/assets/img/screens/` e são usados na landing e no manifest.
