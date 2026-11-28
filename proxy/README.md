# EFTV — proxy HTTPS opcional

O PWA precisa de um proxy HTTPS quando o provedor:

- não envia `Access-Control-Allow-Origin` (CORS) para o domínio do app;
- entrega streams em `http://` e o app está em `https://` (mixed content);
- exige `User-Agent`/`Referer` que o navegador não consegue definir.

Este Worker faz o mesmo papel do `server.py` local, mas fica disponível em
qualquer dispositivo com navegador. Ele **não substitui** o backend: login,
assinatura, aparelhos e limite de telas continuam no FastAPI.

## Rotas

| Rota | Função |
| --- | --- |
| `GET /api/status` | o PWA detecta o proxy (`{ok: true, versao, ...}`) |
| `GET /api/playlist-remote?url=...` | baixa a M3U do provedor e devolve o texto |
| `GET /api/proxy?url=...` | repassa streams e reescreve manifestos HLS/DASH |

O proxy só aceita hosts em `ALLOWED_HOSTS`, bloqueia IPs privados/loopback e
só libera CORS para `ALLOWED_ORIGINS`. URLs de playlist/stream contêm
credenciais e não são gravadas em log pelo código.

## Publicar na Cloudflare (recomendado)

1. Crie uma conta gratuita em <https://dash.cloudflare.com/>.
2. Instale as dependências e faça login:

   ```powershell
   cd proxy
   npm install
   npx wrangler login
   ```

3. Edite `proxy/wrangler.toml`:

   - `ALLOWED_HOSTS`: host da playlist **e** hosts/CDNs dos streams. O exemplo
     `rtv30t.com` já cobre subdomínios. Se o provedor usar outro domínio ou IP,
     inclua-o separado por vírgula.
   - `ALLOWED_ORIGINS`: mantenha `https://evertonfagundes.github.io` e os
     endereços locais de teste.
   - `PROVIDER_USER_AGENT`: normalmente `VLC/3.0.20 LibVLC/3.0.20`.
   - `PROVIDER_REFERER`: deixe vazio para usar a origem do próprio alvo.
   - `PROXY_TOKEN`: deixe vazio. O PWA usa a lista de origens; o token é para
     chamadas manuais de outros clientes.

4. Publique:

   ```powershell
   npx wrangler deploy
   ```

   O comando mostra uma URL parecida com
   `https://eftv-proxy.SEUUSUARIO.workers.dev`.

### Publicar pelo GitHub Actions

O workflow opcional está em `proxy/workflow-proxy.yml`. Copie-o para
`.github/workflows/proxy.yml` pela interface do GitHub (ou use um token com
escopo `workflow`; o token OAuth comum do `gh` recusa criar esse arquivo).
Depois configure os secrets:

- `CLOUDFLARE_API_TOKEN`: token com permissão **Workers Scripts:Edit**;
- `CLOUDFLARE_ACCOUNT_ID`: ID da conta Cloudflare.

Sem os secrets, o workflow só testa e termina com sucesso. Para publicar,
rode **Proxy HTTPS → Run workflow** ou faça push de algo em `proxy/`.

## Configurar no PWA

1. Abra <https://evertonfagundes.github.io/eftv/web/app/>.
2. Entre na conta.
3. **Ajustes → Servidor/proxy local**.
4. Cole a URL do Worker (sem barra no final) e toque em **Testar**.
5. Volte ao catálogo e toque em **Tentar novamente** (ou recarregue).

O app passa a baixar a playlist por `/api/playlist-remote` e os streams por
`/api/proxy`. Se o Worker falhar, o PWA ainda tenta a URL direta e o texto do
backend.

Para deixar a URL fixa em todas as instalações, preencha `PROXY_URL` em
`web/app/assets/js/config.js` e publique uma nova versão do PWA (suba
`APP_VERSION` e `CACHE` do service worker).

## Validar

Na rede onde o provedor funciona:

```powershell
$env:IPTV_PLAYLIST_URL = "<url completa do provedor>"
node web/tools/diagnostico-provedor.js --proxy https://eftv-proxy.SEUUSUARIO.workers.dev
```

O resultado esperado:

- `Playlist: OK ... M3U sim`;
- `Stream: OK ... manifesto sim · reescrito sim`;
- `CORS liberado` nas respostas do proxy.

O diagnóstico nunca imprime a URL completa nem as credenciais.

## Se o provedor bloquear a Cloudflare

Alguns provedores bloqueiam IPs de datacenter. Nesse caso, use um túnel para
uma máquina na sua rede (IP residencial):

```powershell
# terminal 1 — na raiz do repositório
python server.py

# terminal 2 — instale o cloudflared e abra o túnel
cloudflared tunnel --url http://127.0.0.1:8124
```

O `cloudflared` mostra uma URL `https://....trycloudflare.com`. Libere esse
host no `server.py` antes de subir:

```powershell
$env:EFTV_ALLOWED_HOSTS = "SEU-TUNEL.trycloudflare.com"
python server.py
```

Depois use essa URL em **Ajustes → Servidor/proxy** (ou em `PROXY_URL`). O
computador precisa ficar ligado enquanto o PWA estiver assistindo. O Quick
Tunnel troca de URL a cada reinício; para uma URL fixa, configure um túnel
nomeado no Cloudflare com um domínio próprio.

## Limitações

- O plano gratuito da Cloudflare tem limite diário de requisições; segmentos
  HLS contam como requisições. Para muitos usuários simultâneos, use um plano
  pago ou o túnel residencial.
- O Worker não faz transcodificação: só repassa o que o provedor entrega.
- Se o provedor exigir cookie de sessão no stream, o proxy atual não repassa
  cookies do navegador (o que é intencional). Nesse caso, use o `server.py`,
  que também não repassa cookies, ou peça ao provedor uma URL sem cookie.
- O proxy não contorna bloqueio geográfico do lado do usuário: se o provedor
  bloquear o país de quem assiste, nem o Worker resolve.
