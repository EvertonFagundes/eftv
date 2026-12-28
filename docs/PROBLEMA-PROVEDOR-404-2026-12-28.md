# Problema dos streams do provedor em 404 — diagnóstico 28/12/2026

> **Resumo para retomar em outro PC:** em 28/12/2026, por volta das 18:32
> (horário de Brasília), o provedor passou a responder **HTTP 404 em GET** para
> todos os streams testados (canais ao vivo, filmes e séries). O `HEAD` continua
> respondendo `200`, mas sem conteúdo. O problema **não é do EFTV nem do
> Termux**: o app Android também recebeu `Response code: 404`/`502` do
> ExoPlayer às 18:41. O catálogo, a importação e a interface funcionam; a
> reprodução está bloqueada na origem. Em 28/12 às 18:50 o provedor ainda
> respondia 404.

## 1. Estado atual (28/12/2026, 18:52 BRT)

| Item | Estado |
| --- | --- |
| Repositório | `main` em `a392f14` — `fix(web): mostra o erro real do provedor no player local (PWA 1.4.35)` |
| App Android (Samsung) | `1.5.39` (`versionCode 64`), sem alteração nesta rodada (`lastUpdateTime=2026-12-28 12:49:19`) |
| Catálogo do app (Samsung) | **33.329 filmes, 7.940 séries, 1.071 canais** (reimportação concluída às 18:47) |
| Web local no Termux (Samsung) | **1.4.35**, SW `eftv-web-v50`, `canais=290222`, rodando em `0.0.0.0:8124` |
| Playlist do PC/Termux | `data/playlists.json`: 1 playlist, **290.222 canais**, 91 grupos, 94.221.736 bytes, SHA-256 `ff8bf4c346bac69bb6a87f422f2caf35b0786544c1c77f5b6c08b75ae206dcfd` (não versionar: contém credenciais) |
| Provedor | **GET de qualquer stream = 404 nginx**; `HEAD` = 200; `get.php`/`player_api.php` = 404/timeout; raiz = 403 (testado até 18:50 BRT) |
| Reprodução | Bloqueada na origem em todos os clientes (web local e app) |

- No Samsung, o **Termux** ocupa a porta `8124` e serve o catálogo novo; no
  Redmi, o Termux fica parado para o app usar o servidor embutido na `8124`.
- No PC o servidor está parado; o Render tem o cache novo da playlist validado
  (ver seção 5).

## 2. O que está errado (sintomas e evidências)

1. **Web local no Chrome do Samsung**: ao abrir o episódio `19-2 — T1 E1`
   (também ocorre com canais e filmes), a tela mostrou:
   > “Este episódio não abriu na TV (a TV não suporta este formato de vídeo
   > (codec), código 4).”
2. Essa mensagem era **enganosa**: o `<video>` mostra código 4 quando recebe
   uma resposta de erro do proxy local. A resposta real do proxy
   (`server.py`) era:
   - `HTTP 502`
   - corpo `{"ok": false, "error": "A origem respondeu HTTP 404."}`
3. Testes repetidos pelo proxy do Termux em `8124` (via
   `adb forward tcp:18126 tcp:8124`) devolveram o mesmo 502/404 para:
   - Canais: `ESPN`, `GLOBO NEWS`, `SPORTV`
   - Filme: `#AMFAD All My Friends Are Dead`
   - Séries: `19-2`, `1 Contra Todos`, `011ZE Nova Geracao`/`011ZE Nova Geração`
4. **O app Android também falha pelo mesmo motivo.** No logcat do Samsung, às
   18:41, o ExoPlayer registrou:
   - `Playback error` / `Source error` / `Caused by: ... Response code: 404`
   - outro episódio/canal: `Caused by: ... Response code: 502`
   Ou seja, não é um bug exclusivo da web local nem do Termux.
5. O catálogo e a importação estão bons: o app reimportou a lista entre 18:42 e
   18:47 (`Importando 190.000...` → `226.00...` → concluído) e voltou a mostrar
   **1.071 canais**; a versão do app não mudou.

### Linha do tempo do dia (horário local)

| Hora | Fato |
| --- | --- |
| 15:07 | `Canais.m3u8` baixada (76.082.877 bytes) |
| 15:53 | PC importa a playlist no `data/playlists.json` (290.222 canais) |
| 16:58 | App do Samsung termina a importação do catálogo novo |
| 17:00–17:04 | Testes no app **funcionam**: ESPN ao vivo, filme `#AMFAD`, série `1 Contra Todos` (ep. 1) e `011ZE Nova Geração` |
| 18:32–18:39 | Testes diretos (PC/curl e proxy do celular): **GET 404** em todos os streams; `HEAD` 200 |
| 18:37–18:42 | Chrome mostra erro de codec/código 4 no episódio `19-2 T1E1`; proxy devolve 502/404 |
| 18:41 | Log do app mostra ExoPlayer recebendo `Response code: 404` e `502` |
| 18:42–18:47 | App reimporta o catálogo; termina com 1.071 canais |
| 18:47 | Commit `a392f14` (PWA 1.4.35) enviado ao GitHub |
| 18:48–18:50 | Termux do Samsung atualizado (`eftv-atualizar` + `eftv-fundo`), web 1.4.35 no ar; provedor continua 404 |

## 3. O que já foi investigado e descartado

### 3.1 Origem do provedor

- **DNS**: `feliznatalxp.live` resolve para `178.83.141.184` e
  `184.154.244.98` (Cloudflare DoH, Google 8.8.8.8 e 1.1.1.1 concordam).
  Testado também `--resolve` para os dois IPs e para `162.141.111.55`: **404 em
  todos**.
- **GET dos streams**: testado com `Range: bytes=0-2047`, `Range: bytes=0-`,
  sem `Range`, com `User-Agent` de VLC, ExoPlayer, Chrome Android, Mozilla,
  IPTVSmarters, sem UA, com `Referer: http://<host>/`, HTTP/1.0 e HTTP/1.1:
  **sempre 404 nginx** (`Content-Type: text/html; charset=UTF-8`,
  `Cache-Control: no-store...`, `Access-Control-Allow-Origin: *`).
- **HEAD**: responde **200** com `Content-Type: video/mp2t` ou `video/mp4` e
  `Content-Length: 0`, inclusive com credencial errada. Portanto o 200 de HEAD
  não significa que o stream está disponível.
- **Caminhos alternativos**: `/live/<...>/<id>.ts`, `/live/<...>/<id>`,
  `<...>/<id>.ts`, `<...>/<id>.m3u8`, HTTPS (`https://...`), portas
  8080/8000/25461/8443/2095/2086: todos falham (404 ou conexão recusada).
- **Rotas de painel**: `/` = 403 (HTTP e HTTPS); `/get.php` = 404;
  `/player_api.php` = timeout/404. O painel/API também não responde como antes.
- **Credencial errada / caminho inexistente**: credencial errada em GET = 404;
  caminho inexistente = 403. Isso indica que o front responde de forma
  diferente por rota, mas não explica o 404 do caminho válido.
- **Não é DNS/DoH do Termux**: o mesmo 404 acontece direto do PC com
  `curl --noproxy '*'`. (Atenção: no PC, `HTTP_PROXY`/`HTTPS_PROXY` apontam
  para `http://127.0.0.1:18120` do OpenCode; use `--noproxy '*'` nos testes.)
- **Não é User-Agent/Referer/porta/versão de playlist**: a URL do
  `data/playlists.json` é idêntica à da `Canais.m3u8`; todos os 290.222 canais
  usam o mesmo host `feliznatalxp.live:80` (289.127 `.mp4` de filmes/séries e
  1.095 `.ts` de canais ao vivo).
- **Vencimento/conexões**: a linha é de 14/01/2027 e `max_connections=1`
  (registrado em `docs/PLAYLIST-VENCIMENTO.md` e nos testes anteriores); não
  estava vencida em 28/12. Evitar testes em rajada por causa de 1 conexão.

### 3.2 Lado local (EFTV/Termux/app)

- O `server.py` está abrindo a URL certa e repassando o erro da origem como
  `502` JSON; não é erro de referência expirada (`/api/v/...`) nem de catálogo.
- O proxy local devolveu `502` para todos os tipos (HLS/MP4) e o mesmo ocorreu
  com o app usando URL direta no Wi-Fi (o `PlayerActivity` prefere direto no
  Wi-Fi), reforçando que a falha está na origem.
- O app não foi modificado nesta rodada: `versionName=1.5.39`,
  `versionCode=64`, `lastUpdateTime=2026-12-28 12:49:19`,
  `firstInstallTime=2026-11-30 16:52:20`; nenhum dado/config foi alterado.
- O Chrome só foi minimizado/aberto por engano durante a investigação e depois
  restaurado; o app foi deixado em primeiro plano ao final.

## 4. O que foi corrigido no repositório

Commit **`a392f14`** — `fix(web): mostra o erro real do provedor no player local (PWA 1.4.35)`:

- `web/app/assets/js/player.js`:
  - `extrairErroProxy()` lê o JSON `{"ok":false,"error":"..."}` do proxy.
  - `_diagnosticarFonte()` pergunta ao proxy o motivo real quando o player
    falha; se a origem respondeu 404/403/502, a mensagem final fica
    **“Não foi possível abrir o vídeo: A origem respondeu HTTP 404.”** em vez de
    “a TV não suporta este formato de vídeo (codec), código 4”.
  - No HLS, erro de rede com JSON do proxy (ou HTTP 4xx direto) falha na hora,
    sem ficar repetindo por minutos.
- Versão web **1.4.35**: `web/app/assets/js/config.js`, `web/app/index.html`,
  `index.html` e `web/app/sw.js` (`CACHE = "eftv-web-v50"`).
- `docs/ESTADO-ATUAL.md`: versão do PWA atualizada para 1.4.35 / SW v50 e
  handoff de 28/12 apontando para este documento.
- **O APK não foi tocado**: `android/app/src/main/assets/eftv/web/...` continua
  com a cópia antiga (sincronizar antes da próxima release).

### Validação feita

- `node --check` em `player.js`, `config.js` e `sw.js`.
- Teste em Node/VM com servidor HTTP falso:
  - 502 + JSON `A origem respondeu HTTP 404.` → motivo extraído corretamente;
  - 200 → `_diagnosticarFonte` retorna vazio (não mascara erro de codec real);
  - 404 sem JSON → `HTTP 404`;
  - `_carregarFonte` com falha de MP4 → erro final
    “Não foi possível abrir o vídeo: A origem respondeu HTTP 404.”;
  - HLS com `networkDetails.responseText` 502/404 → rejeita em ~3 ms com a
    mesma mensagem, sem retry longo.
- No Samsung, Termux atualizado para `a392f14` e servidor reiniciado:
  `/api/status` confirma `web: "1.4.35"`, `canais: 290222`,
  `processo: "df89d9800e5e"`; `/web/app/assets/js/player.js` contém
  `_diagnosticarFonte`; `sw.js` está em `eftv-web-v50`.
- **Ainda não foi possível validar a reprodução de vídeo** porque a origem
  continua 404. O Chrome precisa recarregar a aba (`127.0.0.1:8124`) para pegar
  a versão 1.4.35.

## 5. O que falta investigar / próximos passos

1. **Testar em outra rede (dados móveis / outro PC)** o mesmo link do provedor,
   para descartar bloqueio do IP público atual (PC e celulares estão no mesmo
   Wi-Fi). Sem expor credenciais: usar `tools/check-playlist.py` ou o script
   seguro da seção 6. Não fazer rajadas de testes (`max_connections=1`).
2. **Falar com o provedor/revendedor**: confirmar se a linha/revenda está
   ativa, se o servidor está em manutenção/migração, se houve bloqueio da conta
   ou troca de domínio/host. Sintomas a relatar: GET de todos os streams = 404,
   `get.php`/`player_api.php` = 404/timeout, raiz = 403; `HEAD` = 200.
   A linha consta com vencimento em **14/01/2027** e `max_connections=1`.
3. **Se o provedor voltar com o mesmo endereço**: recarregar a aba do Chrome no
   Samsung (versão 1.4.35), testar `19-2 T1E1`, um canal ao vivo (ex.: ESPN) e
   o filme `#AMFAD`, além do app. A mensagem agora deve mostrar o motivo real
   se algo continuar falhando.
4. **Se o provedor informar novo domínio/lista/credenciais**:
   - atualizar `data/playlists.json` no PC e nos aparelhos (nunca versionar);
   - reimportar no app (Samsung/Redmi) e no Termux;
   - atualizar o cache do Render com `upload_playlist_cache.py` (o
     `IPTV_PLAYLIST_URL` aponta para `get.php`, que retorna 404 aos IPs do
     Render; o cache persistente já foi validado com a lista atual);
   - repetir os testes de web local/app/TV.
5. **Se só a rede atual falhar** (outra rede funcionar): investigar bloqueio de
   IP/rate-limit do provedor, aguardar liberação ou trocar de rede; não é
   necessário mexer no código do EFTV.
6. **Pendências antigas ainda abertas**:
   - validar o APK 1.5.39 no aparelho (instalação/uso real);
   - sincronizar `android/app/src/main/assets/eftv/web/...` com a versão web
     atual antes da próxima release do APK;
   - validar fluxo completo na TV;
   - conferir `_diag-db.yml` em `.github/workflows/`;
   - limpar `provider_playlist_url` antiga no admin/DB, se desejado;
   - manter `data/playlists.json` fora do Git e conferir backups
     (`playlists.json.bak-20261228` no Samsung).

## 6. Como reproduzir o diagnóstico com segurança (sem imprimir credenciais)

No PC (PowerShell), lembrar de ignorar o proxy do OpenCode:

```powershell
# Teste pelo tool do projeto (saída mascarada; lê a M3U local)
python tools\check-playlist.py --file "C:\Users\Usuario\Downloads\Canais.m3u8" --streams 5
```

Para testar direto o provedor sem mostrar usuário/senha:

```python
# Salve como diagnose.py e rode: python diagnose.py
import json, re, subprocess
from pathlib import Path

d = json.loads(Path(r"C:\Users\Usuario\Documents\eftv\data\playlists.json").read_text(encoding="utf-8"))
ch = d["playlists"][0]["channels"]
alvos = {c["name"]: c["url"] for c in ch if c.get("name") in ("ESPN", "19-2 S01E01", "#AMFAD All My Friends Are Dead")}

def mask(t):
    t = re.sub(r"(https?://[^/\s]+)/(series|movie|live)/([^/\s]+)/([^/\s]+)/([^\s\r\n]+)", r"\1/\2/***/***/***", t)
    return re.sub(r"(https?://[^/\s]+)/([^/\s]+)/([^/\s]+)/(\d+(?:\.\w+)?)", r"\1/***/***/***", t)

for nome, url in alvos.items():
    for rotulo, extra in (("HEAD", ["-I"]), ("GET", ["-r", "0-2047", "-o", "NUL"])):
        r = subprocess.run(["curl", "--noproxy", "*", "-sS", "-m", "12", "-D", "-", "-A", "VLC/3.0.20", *extra, url],
                           capture_output=True, text=True, errors="replace")
        out = mask((r.stdout + r.stderr).replace("\r", ""))
        print(f"== {nome} / {rotulo} rc={r.returncode}\n{out[:320]}")
```

Para ver o erro real do app no Samsung:

```powershell
$adb = "$env:LOCALAPPDATA\Android\Sdk\platform-tools\adb.exe"
& $adb -s RX8RC09K0NR logcat -d -v time |
  Select-String "ExoPlayerImplInternal|Response code|Playback error|EFTV"
```

Para checar o servidor local do Termux no Samsung:

```powershell
$adb = "$env:LOCALAPPDATA\Android\Sdk\platform-tools\adb.exe"
& $adb -s RX8RC09K0NR forward tcp:18126 tcp:8124
(Invoke-WebRequest "http://127.0.0.1:18126/api/status" -UseBasicParsing).Content
```

## 7. Referências rápidas

- Player web: `web/app/assets/js/player.js` (`_loadMp4`, `_loadHls`,
  `_diagnosticarFonte`, `extrairErroProxy`, `falhaPermanenteProxy`,
  `mensagemFalhaPlayer`).
- Servidor local/Termux: `server.py` (`_handle_proxy`, `_abrir_origem`,
  `_responder_cabecalhos_midia`, rota `/api/v/<ref>`), versão testada em
  28/12 = `4e27a90`/`a392f14`.
- Store local (não versionar): `data/playlists.json`; backup do Samsung:
  `playlists.json.bak-20261228`.
- Celular Samsung: `SM-A127M` (`a12sub`), Android 13, 720x1600, ADB
  `RX8RC09K0NR` (não-debuggable; Termux via UI/`input text`; arquivos via
  `/sdcard/Download`; `adb forward tcp:18126 tcp:8124` precisa ser recriado
  após reconexão).
- Playlist original: `C:\Users\Usuario\Downloads\Canais.m3u8` (sensível; nunca
  versionar/imprimir).
- Documentos relacionados: `docs/ESTADO-ATUAL.md`,
  `docs/PLAYLIST-VENCIMENTO.md`, `docs/RENDER.md`, `tools/check-playlist.py`.
