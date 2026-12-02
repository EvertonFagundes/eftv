# Painel de gerência (assinaturas)

Página separada do app para o administrador mudar vencimento, cancelar e
reativar assinaturas sem mexer no banco.

## Como abrir

- **Pelo app (atalho):** no menu **Mais opções**, item **Gerência** — aparece
  só para quem está logado como admin. Abre o painel já autenticado.
- **Com o `server.py` (Termux/PC):**
  `http://127.0.0.1:8124/admin.html` ou `http://IP-DO-APARELHO:8124/admin.html`
- **Pelo GitHub Pages:**
  `https://evertonfagundes.github.io/eftv/admin.html`

Não abra o arquivo direto do disco (`file://`): o navegador bloqueia a conexão
com a API. Use `server.py` ou o Pages.

## Entrar

1. Confira a URL da API (padrão `https://eftv.onrender.com`).
2. Entre com uma conta que tenha `is_admin = true`.

Quem não é admin recebe "Esta conta não é administradora." e não vê nada.

## O que dá para fazer

### Assinaturas

| Ação | O que acontece |
| --- | --- |
| **Editar** | Troca a data de vencimento, o status e as opções de renovação. Se a data for para o futuro numa assinatura vencida/cancelada, o acesso volta. |
| **+ Dias** | Soma 7, 15, 30, 90, 365 ou os dias que você digitar, a partir de hoje ou do vencimento atual (o que for maior). Reativa se estava vencida. |
| **Reativar** | Devolve o acesso. Em assinatura vencida é obrigatório informar os dias. |
| **Cancelar** | Escolha entre *no fim do período pago* (continua assistindo até a data) ou *agora* (corta na hora e desvincula os aparelhos). |

Ao cancelar uma assinatura ligada ao Mercado Pago, o painel também cancela a
cobrança lá. Se o Mercado Pago falhar, a assinatura local é cancelada mesmo
assim e o painel avisa — confira no painel do MP.

### Usuários

- **Detalhes:** assinaturas, aparelhos vinculados e pagamentos recentes.
- **Liberar:** cria ou renova a assinatura manualmente (Pix, dinheiro, cortesia).
  Não mexe no Mercado Pago.
- **Aparelhos:** desvincula todos os aparelhos do cliente.
- **Tornar/Tirar admin** e **Ativar/Desativar** a conta.

O último administrador ativo não pode ser rebaixado nem desativado.

## Segurança

- Todas as rotas `/admin/*` exigem token de um usuário com `is_admin`.
- A página não guarda senha: o token fica só na sessão da aba
  (`sessionStorage`) e expira junto com o login.
- Aberto pelo app, o painel reaproveita a sessão já existente e não pede
  login de novo.
- Toda alteração fica registrada no log do backend com o e-mail do admin.
- A página é pública (está no repositório), mas sem login de admin ela não
  mostra nem altera nada.

## Rotas novas no backend

```
GET    /admin/subscriptions              lista (busca, status, vencimento)
PATCH  /admin/subscriptions/{id}         data/status/renovação
POST   /admin/subscriptions/{id}/extend  { days }
POST   /admin/subscriptions/{id}/cancel  { immediate, cancel_mercadopago }
POST   /admin/subscriptions/{id}/reactivate { days? }
POST   /admin/users/{id}/subscription    { days }  (cria/renova manual)
```

Testes: `backend/tests/test_admin_subscriptions.py`.
