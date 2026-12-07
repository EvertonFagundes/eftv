# Atualização do app pelo próprio app

O EFTV é distribuído por APK, fora da Play Store. Para o cliente não precisar
procurar e baixar um APK novo a cada correção, o app consulta a versão
publicada, baixa o arquivo e abre o instalador do Android — tudo dentro do
EFTV.

## Estado atual

| Item | Valor |
| --- | --- |
| Versão | `1.5.39` (`versionCode 64`) |
| Release | <https://github.com/EvertonFagundes/eftv/releases/tag/v1.5.39> |
| APK | <https://github.com/EvertonFagundes/eftv/releases/download/v1.5.39/eftv-v1.5.39.apk> |
| Metadados | <https://github.com/EvertonFagundes/eftv/releases/download/v1.5.39/version.json> |
| SHA-256 | `0b3d1d1c2ad56a5d638139f2af35b5e75a77f5d782c91a3cb92682fd1f46c3e6` |
| Tamanho | 43.419.526 bytes |
| Assinatura | SHA-256 `b23096e6e33c21231d3006bcbee45f468b481dfc697606c2d75547f02be4ee8d` (mesma das versões 1.5.30-1.5.38) |

A 1.5.39 adiciona o hub **Minha conta** no APK, com abas de assinatura,
perfil/segurança, pagamentos e dispositivos, restrito à conta logada. Inclui o
endpoint `GET /subscriptions/me/payments` no backend e o botão **Minha conta**
nas Configurações. A página local/PWA continua sem anúncio de versão nesta
rodada.

A 1.5.38 libera a importação de playlist na página local do próprio APK
(`127.0.0.1:8124`): o servidor embutido deixa de ser somente leitura, não semeia
mais a lista de demonstração e aceita link, arquivo e “Remover todas”. Também
agrupa as temporadas das séries como o app Android (dedupe por temporada/episódio,
“Especiais” para a temporada 0, abas ocultas com uma só temporada e retomada no
episódio assistido). A 1.5.37 removeu todo o conteúdo de demonstração e levou a
tela **Importar playlist** para a página local do PC; nela o servidor era somente
leitura. O service worker do PWA continua em `eftv-web-v25` e o cache antigo da
raiz é limpo apenas para `eftv-v*`.

A 1.5.36 leva para dentro do APK o mesmo frontend do PWA que o `index.html`
da raiz já usava. O build passou a copiar `web/app/**` e as páginas
`termos.html`, `privacidade.html` e `checkout.html`, então a página local do
app abre com o visual novo (fundo escuro, fonte Inter e barra superior). As
capturas de tela da landing ficam fora do APK. O `sw.js` antigo da raiz também
foi trocado por um worker de migração que limpa apenas os caches `eftv-v*` e se
desregistra; o cache do PWA (`eftv-web-v24`) não é afetado.

A 1.5.35 corrigiu o fechamento durante a importação em listas grandes. O
fallback do backend passou a entregar a playlist em streaming, o proxy Python
repassa em blocos de 64 KB, o parser foi simplificado e o app captura
`OutOfMemoryError` em vez de morrer. O catálogo parcial continua salvo e, se a
importação for interrompida, a próxima abertura mostra o motivo com botão para
copiar os detalhes.

A 1.5.34 corrigiu a abertura em aparelhos com Android 15/16 e páginas de
16 KB. O APK 1.5.33 usava Chaquopy 15/Python 3.12 com bibliotecas nativas de
4 KB; nesses aparelhos o Python não carregava e o app entrava em loop de
“parou”. A versão nova usa Chaquopy 17.2 + Python 3.14 + AGP 8.5.1.

O APK publicado é baixado de volta do GitHub, verificado com `apksigner` e
conferido contra o SHA-256 acima. O DEX contém `UpdateActivity` e
`UpdateInstaller`; `minSdk 24`, `targetSdk 34`.

Conferido em 30/11: a 1.5.34 (workflow `46489841577`) foi publicada com
42.861.841 bytes e todas as `.so` em 16 KB; o feed `GET /app/version` respondeu
`59/1.5.34`. A 1.5.35 (`versionCode 60`) foi publicada pelo workflow
`46504223046` em 3m59s, com 42.865.077 bytes e SHA-256
`8e618ab9cea450a9842b645a563f0cf24e1792eaf6e6dd407df044aecc076fa6`; o feed
respondeu `60/1.5.35`. A 1.5.36 (`versionCode 61`) sincronizou o frontend do
PWA com a página local do APK. A 1.5.37 (`versionCode 62`) foi publicada pelo
workflow `46963942673` em 4m15s, com 43.367.202 bytes, SHA-256
`311e388086f450a54719566d7cc2385be8b1ced3283a0b0934545c0506bc6f75`, ABIs
`arm64-v8a`/`x86_64` e a mesma assinatura; o feed passou a responder
`62/1.5.37` depois do cache de 10 min do backend. A 1.5.38 (`versionCode 63`)
foi publicada pelo workflow `47911967340`, com 43.368.273 bytes, SHA-256
`99597899e92f25ef13b8064955b47be9fe0a20202638893acb265e2a6685334f` e o feed já
respondeu `63/1.5.38`.

## Como o cliente usa

- Menu ⋮ → **Atualizar app**.
- Configurações → Sobre → **Atualizar app**.
- Aviso automático: **assim que o app abre**, sem esperar 24 h. Se o cliente
  deixar o app em segundo plano por 15 minutos ou mais, a versão é consultada
  de novo ao voltar. O aviso tem **Atualizar** e **Depois**; quando
  `APP_UPDATE_MANDATORY=true`, só tem **Atualizar**.
- Para não incomodar, a mesma versão é oferecida uma vez por execução do app e
  o diálogo nunca aparece por cima de outro.

A tela de atualização mostra:

- versão instalada;
- versão nova e as novidades (`APP_UPDATE_NOTES`);
- progresso do download;
- botão **Autorizar instalação** quando o Android ainda não permite instalar
  apps desconhecidos;
- **Abrir instalador** se o cliente voltar sem concluir a instalação.

Ao voltar do painel "Instalar apps desconhecidos", se a permissão foi
concedida, o download continua sozinho.

## Como funciona por dentro

1. `GET /app/version` (sem login) devolve `version_code`, `version_name`,
   `apk_url`, `notes`, `mandatory` e `update_available_from`. O backend lê o
   `version.json` anexado à release mais recente do GitHub; se o GitHub não
   responder ou a release não tiver o arquivo, usa as variáveis `APP_LATEST_*`
   do Render como reserva. Também é possível publicar um hotfix só pelas
   variáveis: se o `version_code` delas for maior que o da release, ele vence.

   Exemplo de resposta:

   ```json
   {
     "version_code": 64,
     "version_name": "1.5.39",
     "apk_url": "https://github.com/.../eftv-v1.5.39.apk",
     "notes": "novidades desta versao",
     "mandatory": false,
     "update_available_from": true
   }
   ```

   `update_available_from=false` (APK ainda não publicado) faz o app tratar
   como "sem atualização", sem mostrar erro ao cliente.
2. `UpdateActivity` compara `version_code` com `BuildConfig.VERSION_CODE`.
   Versão igual ou menor não gera aviso.
3. A URL só é aceita se for HTTPS em host público
   (`LogUtils.isSafeUpdateUrl`).
4. `UpdateInstaller.download()` segue no máximo cinco redirecionamentos,
   todos HTTPS, e confere o `Content-Length` para não instalar APK truncado.
5. `UpdateInstaller.isExpectedApk()` confere se o arquivo é do pacote
   `com.eftv.android` e se o `versionCode` é exatamente o anunciado.
6. O APK é entregue ao instalador por `FileProvider`; o Android valida a
   assinatura. Uma assinatura diferente só instala desinstalando a versão
   antiga.
7. O manifesto declara `REQUEST_INSTALL_PACKAGES`. No Android 8+ o sistema
   pede a autorização em "Instalar apps desconhecidos".

Arquivos principais:

| Arquivo | Papel |
| --- | --- |
| `UpdateActivity.kt` | Tela, estados, download e retomada após permissão |
| `UpdateInstaller.kt` | Download com validação, verificação do APK e instalação |
| `MainActivity.kt` | Aviso automático ao abrir/voltar do background e item do menu |
| `SettingsActivity.kt` / `res/xml/preferences.xml` | Entrada em Configurações |
| `backend/app/routes/app_client.py` | `GET /app/version`, `/app/tv` e `/app/apk` |
| `backend/app/services/release_info.py` | Lê e valida o `version.json` da release do GitHub |
| `backend/app/config.py` | Variáveis `APP_LATEST_*`, `APP_UPDATE_*` e `APP_RELEASE_*` |
| `.github/workflows/android-release.yml` | Gera o APK, o `version.json` e publica a release |

## Feed da release (GitHub → backend)

O Render não atualiza variáveis de ambiente sozinho a cada release. Por isso o
backend passou a ler a versão diretamente do GitHub:

1. Baixa `https://github.com/EvertonFagundes/eftv/releases/latest/download/version.json`,
   que é o atalho público do GitHub para o asset da release mais recente. Essa
   rota não passa pela API `api.github.com/repos/.../releases`, que tem limite
   de requisições por IP — era ela que fazia o Render cair no fallback antigo.
2. Valida `version_code`, `version_name` e uma `apk_url` HTTPS; qualquer campo
   inválido é ignorado.
3. Guarda o resultado em memória por **10 minutos** (sucesso) ou **5 minutos**
   (falha), para não consultar o GitHub a cada abertura do app.

Se o GitHub estiver fora do ar, a release não tiver `version.json` ou o
`version_code` das variáveis `APP_LATEST_*` for maior, o backend usa as
variáveis do Render. Isso mantém a possibilidade de publicar um hotfix só pelo
painel, sem release no GitHub.

**Validado em produção em 28/11/2026:** com o backend 1.2.8, o
`GET https://eftv.onrender.com/app/version` responde `58/1.5.33` lendo o
`version.json` da release, sem alterar as env vars do Render.

Variáveis novas (todas opcionais):

```text
APP_RELEASE_FEED_ENABLED=true
APP_RELEASE_REPO=EvertonFagundes/eftv
```

Para anexar o `version.json` a uma release antiga manualmente:

```powershell
gh release upload v1.5.39 version.json --clobber
```

O arquivo precisa ter este formato:

```json
{
  "version_code": 64,
  "version_name": "1.5.39",
  "apk_url": "https://github.com/EvertonFagundes/eftv/releases/download/v1.5.39/eftv-v1.5.39.apk",
  "sha256": "0b3d1d1c2ad56a5d638139f2af35b5e75a77f5d782c91a3cb92682fd1f46c3e6",
  "notes": "EFTV 1.5.39",
  "mandatory": false
}
```

## Publicar uma nova versão

> **Caminho oficial (GitHub Actions):** o workflow
> `.github/workflows/android-release.yml` compila, assina e publica o APK e o
> `version.json` quando uma tag `v*` é enviada. Basta:
>
> ```powershell
> git push origin main
> git tag -a v1.5.39 -m "EFTV 1.5.39 (versionCode 64)"
> git push origin v1.5.39
> ```
>
> O asset fica em
> `https://github.com/EvertonFagundes/eftv/releases/download/v1.5.39/eftv-v1.5.39.apk`.
> Acompanhe em **Actions → Android Release**. O build local abaixo é apenas
> para validar antes de publicar.

1. Subir `versionCode` e `versionName` em `android/app/build.gradle.kts`.
2. Gerar o APK de release:

   ```powershell
   cd android
   $env:JAVA_HOME = "C:\Program Files\Microsoft\jdk-17.0.13.11-hotspot"
   .\gradlew.bat :app:testDebugUnitTest :app:assembleRelease
   ```

3. Conferir versão e assinatura:

   ```powershell
   & "$env:LOCALAPPDATA\Android\Sdk\build-tools\36.0.0\apksigner.bat" verify --print-certs `
     app\build\outputs\apk\release\app-release.apk
   ```

4. Publicar a release `vX.Y.Z`. O workflow anexa automaticamente:
   - `eftv-vX.Y.Z.apk`, o APK assinado;
   - `version.json`, gerado a partir do `versionCode`/`versionName` do
     `build.gradle.kts`, com a URL do APK e o SHA-256.
5. **Não é mais necessário editar o Render a cada release.** O backend lê o
   `version.json` da release mais recente. As variáveis abaixo continuam
   valendo como reserva e como override manual (hotfix sem release):

   ```text
   APP_LATEST_VERSION_CODE=<versionCode>
   APP_LATEST_VERSION_NAME=<versionName>
   APP_APK_URL=https://github.com/EvertonFagundes/eftv/releases/download/vX.Y.Z/eftv-vX.Y.Z.apk
   APP_UPDATE_NOTES=<novidades, opcional>
   APP_UPDATE_MANDATORY=false
   ```

6. Conferir `GET https://eftv.onrender.com/app/version` e testar no aparelho:
   menu → Atualizar app → baixar → autorizar (se pedir) → instalar.

## Cuidados

- Sempre aumentar o `versionCode`; o Android não instala downgrade.
- Nunca trocar a keystore: atualização por cima exige a mesma assinatura.
- O download usa o GitHub Releases. Se o GitHub estiver bloqueado ou lento na
  rede do cliente, o backend cai para `APP_APK_URL`; para trocar o endereço sem
  release, use essa variável com um `versionCode` maior ou igual ao da release.
- O `version.json` é público. Não coloque usuário, senha ou URL do provedor
  nele; use apenas versão, URL do APK, SHA-256 e notas curtas.
- `APP_UPDATE_MANDATORY=true` deve ser usado só em correção crítica, porque o
  cliente não consegue adiar o aviso.
- Não colocar usuário/senha do provedor na URL do APK nem nas notas: a tela é
  visível para o cliente e as notas vêm do servidor.
