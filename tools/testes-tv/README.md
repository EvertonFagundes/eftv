# Testes manuais da TV (PWA)

Scripts usados para medir abertura, abas e reprodução do app web em um Chrome
headless com CPU limitada (simulando a TV). Não fazem parte do servidor nem do
build; são ferramentas de diagnóstico.

## Requisitos

- Node.js 18+ (usa `fetch`).
- Google Chrome instalado. Se estiver em outro caminho, defina `EFTV_CHROME`.
- Servidor da EFTV no ar (local ou no celular/Termux).

## `testar-lazy.js` — abertura e abas

```powershell
$env:EFTV_BASE="http://127.0.0.1:8125"
$env:EFTV_CPU="6"      # opcional: quantas vezes mais lenta que o normal
node tools/testes-tv/testar-lazy.js
```

Mede a primeira tela, Filmes, Séries, busca e a reabertura quente, além de
tarefas longas na thread principal. Use `EFTV_CDP` para trocar a porta do
DevTools.

## `testar-fluxos.js` — ao vivo, filme, série e busca

```powershell
$env:EFTV_BASE="http://127.0.0.1:8127"
node tools/testes-tv/testar-fluxos.js
```

Abre o primeiro canal, o primeiro filme e o primeiro episódio, e imprime
`readyState`, `networkState`, status e erros do player a cada 2 s. Também testa
a busca e confere que os três tipos foram carregados.

## `testar-antigo.js` — compatibilidade

Valida o app novo contra um `server.py` antigo (que ignora `?tipo` e devolve o
catálogo inteiro). Suba o servidor antigo em outra porta e rode:

```powershell
$env:EFTV_BASE="http://127.0.0.1:8126"
node tools/testes-tv/testar-antigo.js
```

## `proxy-real.js` — app novo + API real do celular

Serve os arquivos do repositório e repassa `/api/...` para o servidor do
celular, dividindo o catálogo por tipo no caminho (simula o `server.py` novo
sem atualizar o aparelho).

```powershell
$env:EFTV_PHONE="http://192.168.3.15:8124"
$env:EFTV_PROXY_PORTA="8127"
node tools/testes-tv/proxy-real.js
```

Depois aponte os testes para `http://127.0.0.1:8127`.

Observações:

- O proxy repassa vídeo em streaming e mantém `Range`/`Content-Range`. Não
  bufferize a resposta inteira: um filme pode ter mais de 1 GB e o player fica
  em “Carregando…” para sempre.
- O endereço padrão do celular é apenas um exemplo de rede local. Não coloque
  aqui a URL licenciada da playlist nem credenciais.
