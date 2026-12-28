# Vencimento da playlist licenciada

A `.m3u` **não carrega a data de validade**: ela é só uma lista de canais
(`#EXTM3U`, `#EXTINF`, URLs). O vencimento existe na conta do provedor, não no
arquivo. Estas são as formas de descobrir, da mais confiável para a menos.

## 1. API do provedor (Xtream Codes)

Quando o link tem `get.php?username=...&password=...`, o mesmo servidor expõe
uma API de conta. Troque `get.php` por `player_api.php`, mantendo usuário e
senha:

```
http://HOST:PORTA/player_api.php?username=USUARIO&password=SENHA
```

```json
"user_info": {
  "auth": 1,
  "status": "Active",
  "exp_date": "1798761600",
  "is_trial": "0",
  "active_cons": "1",
  "max_connections": "1"
}
```

- `exp_date` é Unix em **segundos** (às vezes vem `null` em conta sem prazo).
- `status` resume a resposta: `Active`, `Expired` ou `Banned`.
- `max_connections` diz quantos aparelhos o plano permite de fato — é o que
  limita o "2 aparelhos" do EFTV.

No PowerShell:

```powershell
$u = "USUARIO"; $p = "SENHA"; $h = "http://HOST:PORTA"
$r = Invoke-RestMethod "$h/player_api.php?username=$u&password=$p"
$r.user_info | Select-Object status, exp_date, is_trial, max_connections
[DateTimeOffset]::FromUnixTimeSeconds([int64]$r.user_info.exp_date).ToLocalTime()
```

## 2. Procurar no arquivo

Muitos provedores publicam o vencimento como se fosse um canal ou um grupo:

```powershell
Select-String -Path .\lista.m3u -Pattern "vencim|expira|v[aá]lido" -CaseSensitive:$false
```

Aparece algo como `#EXTINF:-1 tvg-name="VENCIMENTO 20/12/2026"`.

## 3. Teste do stream (último recurso)

Se todos os canais param ao mesmo tempo com `401/403`, a conta venceu. É o
sintoma, não a informação: o app só mostra "canal indisponível" e o assinante
descobre antes de nós.

---

## Guardar o catálogo antes de vencer

O `.m3u` **é** a lista completa: nomes, grupos, capas, temporadas e URLs. A
forma mais segura é baixá-lo enquanto a conta estiver ativa e guardar duas
cópias (PC + nuvem). Para uma versão legível, o parser do app exporta CSV/JSON:

```bash
node web/tools/exportar-playlist.js --file "C:\caminho\lista.m3u"
```

A pasta `backup-playlist-AAAA-MM-DD/` recebe `canais.csv`, `filmes.csv`,
`series.csv`, `episodios.csv`, `resumo.txt` e `playlist.m3u`; com `--json`,
também `catalogo.json`. `--sem-urls` gera uma cópia sem credenciais, segura
para compartilhar.

Para manter o app funcionando enquanto o provedor bloqueia o Render, envie a
mesma lista para o cache do backend:

```powershell
cd backend
$env:IPTV_PLAYLIST_URL = "<URL completa>"
.\.venv\Scripts\python.exe scripts\upload_playlist_cache.py
```

**O que sobrevive ao vencimento:** o catálogo (nomes, capas, grupos,
temporadas) continua no SQLite do Android, no IndexedDB do PWA e no
`playlist_cache` do backend. **O que não sobrevive:** a reprodução. As URLs
apontam para o servidor do provedor, que só autoriza enquanto a conta estiver
ativa; depois disso os streams respondem `401/403`. Para continuar o serviço,
é preciso renovar a conta ou contratar outro provedor e importar a nova M3U.

> A M3U contém usuário/senha do provedor nas URLs. Nunca versione, publique ou
> compartilhe o arquivo completo. Após o vencimento, não continue entregando a
> cópia cacheada aos assinantes: isso seria uso não autorizado do conteúdo.

## Testador local (`tools/check-playlist.py`)

Antes de colar o link em qualquer site de terceiros, teste localmente com
Python 3.10+ (sem dependências externas; mascara usuário/senha em toda a
saída, inclusive em erros):

```powershell
python tools\check-playlist.py "https://provedor/get.php?username=...&password=..."
python tools\check-playlist.py --file C:\caminho\lista.m3u --streams 5
python tools\check-playlist.py --url "$env:IPTV_PLAYLIST_URL" --json
```

O script baixa/valida a M3U, conta canais e hosts (sem mostrar a URL completa,
só host e fingerprint), testa os primeiros streams com `Range` (MPEG-TS, HLS,
MP4 ou FLV), consulta `player_api.php` quando reconhece credenciais Xtream e
mostra status, vencimento e conexões da conta. Código de saída `0` quando a
playlist é válida e ao menos um stream responde mídia.

---

## No backend (`GET /admin/playlist/expiry`)

Implementado em `app/services/playlist_expiry.py`. O endpoint:

1. troca `get.php` por `player_api.php` mantendo usuário/senha e lê
   `user_info.exp_date`, `status`, `max_connections` e `is_trial`;
2. se a API de conta falhar, baixa o início do `.m3u` e procura
   `VENCIMENTO`/`Validade: dd/mm/aaaa`;
3. guarda o resultado em memória por **6 horas** (`?refresh=true` ignora);
4. devolve apenas o host do provedor — nunca usuário, senha ou URL completa.

```
GET https://eftv.onrender.com/admin/playlist/expiry
Authorization: Bearer <token de admin>
```

```json
{
  "expires_at": "2026-12-31T23:59:00+00:00",
  "days_remaining": 44,
  "expired": false,
  "active": true,
  "status": "Active",
  "max_connections": 2,
  "is_trial": false,
  "source": "player_api",
  "provider_host": "pthdtv.top",
  "error": null,
  "from_cache": false
}
```

**Restrito** a `evertonfagundes1510@gmail.com` (ajustável por
`PLAYLIST_EXPIRY_EMAILS`, lista separada por vírgula). Qualquer outro admin
recebe `403`; sem `IPTV_PLAYLIST_URL` no servidor, `503`.

## Pendência conhecida

- O endpoint depende do `IPTV_PLAYLIST_URL` configurado no Render. Enquanto o
  provedor estiver com DNS fora do ar, a resposta vem `source: "unavailable"`
  com o motivo em `error` — é diagnóstico, não vencimento.
- Aviso automático por e-mail alguns dias antes do vencimento ainda não existe:
  por ora a data aparece no painel quando consultada.

