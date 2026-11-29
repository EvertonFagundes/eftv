# API EFTV — referência rápida

Base: `https://eftv.onrender.com` · FastAPI · docs interativas em `/docs`
(somente com `DEBUG=true`).

Autenticação: `Authorization: Bearer <access_token>` (15 min) + renovação em
`/auth/refresh`. App Android envia também `X-Device-Id` (obrigatório nas rotas de
player e de assinatura).

---

## Autenticação — `/auth`

| Método | Rota | Uso |
|---|---|---|
| POST | `/auth/register` | cria conta (7 dias de teste após confirmar e-mail) |
| POST | `/auth/verify-email` | confirma e-mail pelo token |
| POST | `/auth/resend-verification` | reenvia confirmação |
| POST | `/auth/forgot-password` | envia código de recuperação |
| POST | `/auth/reset-password` | troca a senha com o código |
| POST | `/auth/login` | e-mail + senha → tokens |
| POST | `/auth/refresh` | renova o access (body JSON ou cookie `HttpOnly`) |
| POST | `/auth/logout` | limpa o cookie de refresh |
| GET/PATCH | `/auth/me` | dados da conta |
| POST | `/auth/device-code` | **TV** pede um código de 8 caracteres |
| POST | `/auth/device-code/poll` | TV pergunta se já foi autorizada (tokens saem uma vez) |
| POST | `/auth/device-code/approve` | celular logado autoriza a TV |

Código da TV: sem `0/O` e `1/I`, exibido como `ABCD-EFGH`, expira em
`DEVICE_CODE_TTL_MINUTES` (10) e só vale uma vez.

---

## Perfis — `/profiles`

| Método | Rota | Uso |
|---|---|---|
| GET | `/profiles` | lista os perfis da conta + `max_profiles` (5) |
| POST | `/profiles` | cria um perfil (`name`, `avatar`, `avatar_image` opcional) |
| PATCH | `/profiles/{id}` | atualiza nome/avatar/foto (campo ausente é mantido) |
| PUT | `/profiles/{id}` | mesma atualização, usada pelo Android |
| DELETE | `/profiles/{id}` | exclui um perfil (o último não pode ser excluído) |

`GET /profiles` responde `{ "profiles": [...], "max_profiles": 5 }`. Cada perfil
tem `id`, `name`, `avatar`, `avatar_image`, `created_at` e `updated_at`. Se a
conta ainda não tem perfil, o backend cria o perfil padrão na primeira consulta.
`avatar` aceita `star`, `movie`, `series`, `live`, `sports`, `music`, `kids` e
`news`; `avatar_image` é um data URI JPEG/PNG/WebP de até 160 KB decodificados.
Nomes duplicados, vazios ou com mais de 30 caracteres são rejeitados.

---

## Player — `/player`

| Método | Rota | Uso |
|---|---|---|
| GET | `/player/playlist` | URL autorizada da playlist + user-agent/referer |
| GET | `/player/device` | status do vínculo deste aparelho |
| POST | `/player/device/revoke` | desvincula este aparelho |
| POST | `/player/device/revoke-all` | desvincula todos (troca/reinstalação) |
| POST | `/player/play` | abre a sessão de tela; `403 stream_limit` se já houver outra |
| POST | `/player/heartbeat` | renova a sessão (~45 s) |
| POST | `/player/stop` | encerra e libera a vaga |

Erros do limite de tela vêm como `detail.code`: `stream_limit`,
`session_closed`.

---

## Assinaturas — `/subscriptions`

| Método | Rota | Uso |
|---|---|---|
| GET | `/subscriptions` | histórico do usuário |
| GET | `/subscriptions/current` | status, dias restantes, pagamento |
| GET | `/subscriptions/{id}` | detalhe |
| POST | `/subscriptions/checkout` | cria a preferência do Mercado Pago (`init_point`) |
| POST | `/subscriptions/{id}/cancel` | cancela local **e** no MP (acesso até o fim do período) |
| POST | `/subscriptions/webhook/mercadopago` | webhook (otimização; conciliação cobre a falta) |

Conciliação: `sync_pending_subscriptions` a cada 5 min; renovação/expiração:
`check_expired_subscriptions` a cada 30 min.

---

## App — `/app`

| Método | Rota | Uso |
|---|---|---|
| GET | `/app/version` | última versão publicada (atualização por APK) |
| GET | `/app/tv` | `302` para o APK — link digitado na TV |
| GET | `/tv` | alias curto de `/app/tv` (mesma resposta) |
| POST | `/app/crashes` | relato de erro/travamento do app (público, limitado por tamanho) |

`/app/version` lê o `version.json` da release mais recente do GitHub (cache de
10 min). Se o feed falhar, a release não tiver o arquivo ou as variáveis
`APP_LATEST_*` anunciarem um hotfix mais novo, usa as variáveis do Render como
reserva/override. `update_available_from: false` quando nenhuma fonte tem APK.

`/tv` e `/app/tv` redirecionam direto para o APK da release (ou `APP_APK_URL`),
sem página HTML, para o Downloader do Fire TV baixar o arquivo em vez de salvar
uma página. Sem APK publicado, respondem `503`.

---

## Planos, canais e categorias

| Método | Rota | Uso |
|---|---|---|
| GET | `/plans` | planos públicos |
| GET | `/plans/{id}` | detalhe |
| GET | `/channels` | catálogo paginado/filtrado |
| GET | `/channels/{slug}` | detalhe |
| GET | `/channels/{slug}/play` | URL de reprodução autorizada |
| GET | `/categories` | categorias |
| GET | `/categories/{id}` | detalhe |

Rotas de criação/edição de plano, canal e categoria exigem admin.

---

## Admin — `/admin` (somente admin)

| Método | Rota | Uso |
|---|---|---|
| GET | `/admin/stats` | totais de usuários/assinaturas |
| GET | `/admin/users` | lista de usuários |
| GET | `/admin/users/{id}` | usuário + assinaturas + cobranças + aparelhos |
| GET | `/admin/payments` | "o cliente pagou?" |
| GET | `/admin/crashes` | travamentos relatados pelo app |
| GET | `/admin/streams` | quem está assistindo agora (limite de telas) |
| GET | `/admin/playlist/expiry` | vencimento da playlist licenciada (restrito ao dono) |
| POST | `/admin/subscriptions/{id}/sync` | concilia na hora com o MP |
| POST | `/admin/users/{id}/devices/revoke` | libera aparelhos do cliente |
| PATCH | `/admin/users/{id}/toggle-admin` | promove/remove admin |
| PATCH | `/admin/users/{id}/toggle-active` | bloqueia/desbloqueia conta |
| POST | `/admin/users/{id}/make-owner` | transfere a propriedade |
| POST | `/admin/claim-ownership` | primeiro admin |

### `GET /admin/playlist/expiry`

Consulta o `player_api.php` derivado de `IPTV_PLAYLIST_URL` e devolve
`expires_at`, `days_remaining`, `status`, `max_connections` e `is_trial`.
Se a API de conta falhar, tenta ler "VENCIMENTO/Validade" no próprio `.m3u`.
Resposta com cache de 6 h; `?refresh=true` força nova consulta.

**Restrito** às contas listadas em `PLAYLIST_EXPIRY_EMAILS` (padrão:
`evertonfagundes1510@gmail.com`) — outro admin recebe `403`. Sem
`IPTV_PLAYLIST_URL` a resposta é `503`. A URL do provedor (usuário/senha)
nunca aparece: só `provider_host`. Detalhes em
[`PLAYLIST-VENCIMENTO.md`](PLAYLIST-VENCIMENTO.md).

---

## Saúde e diagnóstico

`GET /health` — sem autenticação: status, versão, ambiente, `frontend_url`,
`checkout_back_url`, configuração/validade do Mercado Pago, `client_ip` visto pelo
servidor, limite de aparelhos e versão publicada do app.

---

## Modelos relevantes

- `users` — conta, e-mail verificado, admin, ativo.
- `viewer_profiles` — perfis da conta (nome, avatar, foto), até 5 por usuário.
- `subscriptions` — status (`trial`, `active`, `past_due`, `cancelled`, `expired`),
  período, `cancel_at_period_end`, avisos enviados (`trial_reminder_sent_at`,
  `payment_failed_notified_at`).
- `payments` — cobranças do Mercado Pago (bandeira + últimos 4).
- `subscription_devices` — aparelhos vinculados (máx. 2).
- `stream_sessions` — telas ativas (hash da URL do canal, heartbeat).
- `device_login_codes` — códigos de login da TV.
- `client_errors` — travamentos relatados pelo app.
