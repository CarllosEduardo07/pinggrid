# Desenvolver o PingGrid

O PingGrid é feito com [Tauri 2](https://tauri.app): o Rust faz os pings e fala com o Windows, e o TypeScript, sem framework, desenha a tela.

## Preparar

- Windows 10 ou 11
- Node 22.18 ou mais novo
- Rust estável
- Ferramentas de C++ do Visual Studio

```sh
npm install
npm run tauri dev
```

## Comandos

| Comando | O que faz |
| --- | --- |
| `npm run tauri dev` | Abre o app com recarga automática |
| `npm test` | Testes da interface |
| `cargo test --manifest-path src-tauri/Cargo.toml` | Testes do Rust |
| `npm run release` | Gera o instalador e o portátil em `release/` |
| `node scripts/screenshots.mjs` | Refaz as imagens de `docs/` com dados de exemplo |
| `node scripts/oui.mjs` | Atualiza a lista de fabricantes (`src-tauri/data/oui.txt`) |

Feche o PingGrid antes de `npm run release` se ele estiver aberto de `src-tauri/target/release`. Outra saída é apontar `CARGO_TARGET_DIR` para outra pasta.

## Como funciona

Cada endereço aberto tem uma thread no Rust, que pinga e manda o resultado para a tela por eventos do Tauri. Por isso os pings seguem com a janela escondida ou a tela bloqueada.

O endereço identifica um ping no app inteiro. O IP de saída faz parte dele, como em `8.8.8.8 via 192.168.7.10`, e assim o mesmo destino pode rodar por várias redes ao mesmo tempo.

### Busca de portas

A busca de portas da tela Rede tem duas etapas:

1. `net_scan` procura os aparelhos da faixa. Fora da rede local, também tenta as portas escolhidas (até 32) nos endereços que não respondem ao ping. Com uma lista maior, um aparelho de outra rede que ignora o ping pode ficar de fora.
2. `net_ports` testa a lista de portas em cada aparelho encontrado. A quantidade de aparelhos testados ao mesmo tempo depende do tamanho da lista (`hosts_together`, em `ports.rs`).

Os grupos prontos (acesso remoto, sites, câmeras e outros) ficam em `PORT_SETS`, e o filtro `porta:3389` fica em `matches`, os dois em `src/netmodel.ts`.

### Botão Corrigir

Com duas faixas na mesma placa, o pedido vai direto ao destino e a resposta volta pelo roteador, que pode descartá-la. O botão cria uma rota só para aquele endereço, pelo roteador, e testa. Se não resolver, desfaz.

Não é automático por dois motivos:

- **Permissão:** o Windows só deixa mudar a rota como administrador. Quem não tem essa senha não consegue corrigir.
- **Segurança:** a rota vale para todos os programas do computador e pode derrubar uma conexão aberta com o destino. Por isso o app pergunta antes.

### Atualização

Ao abrir, ou pelo botão **Ajustes › Atualizar**, o app lê a última versão em `releases/latest` do GitHub e baixa, sem perguntar, um dos dois arquivos: o instalador (`_x64-setup.exe`), se houver um `uninstall.exe` ao lado do app, ou o portátil (`-portatil.exe`). Não mude o final desses nomes, senão quem já tem o app não consegue atualizar.

O arquivo só é usado se o SHA-256 bater com o que o GitHub informa. O app salva tudo, fecha e só então a versão nova abre, depois de esperar a antiga terminar (`--updated`). No instalado, uma cópia do app na pasta temporária roda o instalador (`--install`) e abre o PingGrid de novo mesmo se a instalação falhar. Cada versão é tentada sozinha uma vez só; depois, apenas pelo botão.

Toda versão publicada chega a todos os computadores na próxima vez que o app abrir. Teste bem antes de criar a tag. O repositório precisa ser público.

Para testar sem publicar, use uma compilação de depuração com `PINGGRID_UPDATE_SERVER` apontando para um servidor que responda `/latest` no formato do GitHub.

## Onde fica cada coisa

| Pasta | Conteúdo |
| --- | --- |
| `src-tauri/src/ping.rs` | Ping pela API ICMP do Windows, teste de porta TCP, nome DNS |
| `src-tauri/src/web.rs` | Teste de site pelo WinHTTP do Windows |
| `src-tauri/src/net/` | Tela Rede: placas de rede, outras faixas (rotas, VPN, modem), ARP, nomes (NetBIOS, mDNS, Bonjour), UPnP, portas, pastas, Wake-on-LAN, Nmap |
| `src-tauri/src/net/detour.rs` | Botão Corrigir: rota pelo roteador entre duas faixas da mesma placa. Reabre o app como administrador com `--detour` |
| `src-tauri/data/oui.txt` | Fabricantes por MAC, da lista pública do IEEE |
| `src-tauri/src/update.rs` | Atualização: baixa, confere e troca a versão |
| `src-tauri/src/trace.rs` | Rastrear rota |
| `src-tauri/src/monitor.rs` | Um laço de ping por endereço, cada um em sua thread |
| `src-tauri/src/pinglog.rs` | Salva cada ping em arquivo de texto e gera o relatório deles |
| `src-tauri/src/tracker.rs` | Agrupa falhas seguidas em uma ocorrência |
| `src-tauri/src/book.rs` | Histórico: falhas e registros por dia |
| `src-tauri/src/tray.rs` | Ícone e menu da bandeja |
| `src-tauri/src/desktop.rs` | Iniciar com o Windows, memória com a janela escondida |
| `src-tauri/src/storage.rs` | Lê e grava os arquivos |
| `src-tauri/src/transfer.rs` | Arquivo de exportação |
| `src/pane.ts`, `src/spark.ts` | Painel com o texto do ping e o gráfico |
| `src/sources.ts`, `src/pinglog.ts` | Lista de IPs do computador; caminhos e textos dos arquivos de pings |
| `src/route.ts` | Janela de rota |
| `src/network.ts`, `src/netmodel.ts` | Tela Rede e sua lógica (tipo de aparelho, comparação de buscas, exportação) |
| `src/timeline.ts` | Linha do tempo do dia |
| `src/mini.ts`, `mini.html` | Mini janela |
| `src/shortcuts.ts`, `src/guide.ts` | Lista de atalhos e de recursos |
| `src/report.ts` | Relatório CSV |
| `src/live.ts`, `src/history.ts` | Painel Resumo |
| `src/i18n.ts`, `src/i18n-net.ts` | Textos em português e inglês |

## Publicar uma versão

1. Troque o número em `package.json`, `src-tauri/tauri.conf.json` e `src-tauri/Cargo.toml`, e rode `cargo check` para atualizar o `Cargo.lock`.
2. Faça o commit e envie para `main`.
3. Crie a tag com o mesmo número e envie: `git tag v2.6.0` e `git push origin v2.6.0`.

O GitHub Actions testa, compila e publica o instalador e o portátil em Releases.

## Contribuir

1. Abra uma issue contando o problema ou a ideia.
2. Faça a mudança em um branch.
3. Rode `npm test` e `cargo test`.
4. Textos novos precisam de português e inglês, em `src/i18n.ts` ou `src/i18n-net.ts`.
5. Não inclua IPs, nomes ou MACs reais da sua rede em testes e imagens.
