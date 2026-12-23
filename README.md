<div align="center">
  <img src="src-tauri/icon.svg" width="96" alt="">
  <h1>PingGrid</h1>
  <p><strong>Vários pings ao vivo, lado a lado, em uma janela só.</strong><br>
  E um scanner que mostra tudo o que está na sua rede. Para Windows, em português e inglês.</p>

  <img alt="Windows 10 e 11" src="https://img.shields.io/badge/Windows-10%20%7C%2011-0d2f63">
  <img alt="Tauri 2" src="https://img.shields.io/badge/Tauri-2-0d2f63">
  <img alt="Rust" src="https://img.shields.io/badge/Rust-0d2f63?logo=rust">
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-0d2f63?logo=typescript&logoColor=white">

  <p>Português | <a href="README.en.md">English</a></p>
</div>

![Seis pings ao vivo: quatro respondendo, um lento em amarelo e um sem resposta em vermelho](docs/pings.png)

A internet caiu, ou foi só o servidor? Em vez de abrir uma janela preta para cada `ping -t`, veja todos juntos. **Verde** responde, **amarelo** está lento, **vermelho** parou.

## O que ele faz

### Pings

- **IP, nome, porta ou site.** Digite `8.8.8.8`, `servidor:3389` ou `https://site.com`. Colar `ping 10.0.0.1 -t` também funciona.
- **Escolha por qual rede sair.** Computador com fibra e 4G, VPN ou várias faixas? Pingue o mesmo destino por todas ao mesmo tempo e compare. O topo do painel mostra **Seu IP → destino**.
- **Corrige o ping entre duas faixas da mesma placa.** Quando a resposta se perde no caminho, o botão **Corrigir** passa o destino pelo roteador e testa. Não é automático por dois motivos:
  - **Permissão:** o Windows só deixa mudar a rota como administrador. Quem não tem essa senha não consegue corrigir.
  - **Segurança:** a rota vale para todos os programas do computador e pode derrubar uma conexão aberta com o destino. Por isso o app pergunta antes.
- **Avisos.** Queda, lentidão e perda de pacotes, com som e notificação do Windows. Dá para silenciar um endereço durante uma manutenção.
- **Rota até o destino**, com o nome de cada equipamento no caminho.
- **Continua com a tela bloqueada** e não deixa o computador dormir enquanto há pings.
- **Bandeja e mini janela** para acompanhar enquanto você trabalha em outra coisa.

### Rede

![Lista de aparelhos da rede com nome, IP e fabricante, e os detalhes de um servidor](docs/rede.png)

- **Acha os aparelhos em segundos**, até celulares e PCs que não respondem ao ping.
- **Mostra quem é quem:** nome, dono (quando o aparelho anuncia), MAC, fabricante, modelo e tipo.
- **Encontra as faixas sozinho**, inclusive as da VPN e do modem antes do roteador.
- **Portas em uso, livres e sem resposta**, com o serviço que está rodando. Não precisa ser administrador.
- **Quem tem a porta aberta:** escolha a faixa e as portas (acesso remoto, sites, câmeras, bancos ou as suas) e veja só os aparelhos que têm alguma delas aberta. Depois, filtre a lista por porta com um clique.
- **Um clique para abrir** site, área de trabalho remota ou pastas compartilhadas, e para ligar PCs pela rede.
- **Compara com a última busca** e marca o que é novo e o que sumiu.

![Busca de portas de acesso remoto, com filtros por porta e só os aparelhos que têm alguma aberta](docs/portas.png)

### Histórico

- **Resumo** por dia, lista de falhas e linha do tempo de 24 horas.
- **Relatório em CSV** para o Excel: bom para cobrar o provedor.
- **Cada ping em arquivo de texto**, com IP, data e hora, na pasta que você escolher. Vem desligado.

![Configurações com a opção de salvar cada ping em arquivo e a pasta escolhida](docs/salvar-pings.png)

## Instalar

Baixe a versão mais nova em **[Releases](https://github.com/CarllosEduardo07/pinggrid/releases/latest)**:

- `PingGrid_…_x64-setup.exe`: instalador. Não pede administrador.
- `PingGrid-portatil.exe`: abre direto, sem instalar.

Depois, o app **se atualiza sozinho toda vez que abre**: baixa a versão mais nova daqui, confere o arquivo, instala e abre de novo com os mesmos pings, sem perguntar. Com o app já aberto, use **Ajustes › Atualizar**. Quem tem a versão 2.7.0 ou anterior precisa baixar a nova à mão uma vez.

Para compilar você mesmo, veja o [guia de desenvolvimento](docs/DESENVOLVIMENTO.md).

> [!NOTE]
> O app não tem assinatura digital, então o Windows pode mostrar o aviso do SmartScreen. Clique em **Mais informações** e **Executar assim mesmo**.

## Atalhos

| Tecla | O que faz |
| --- | --- |
| <kbd>Ctrl</kbd> <kbd>F</kbd> | Abre a tela Rede |
| <kbd>Ctrl</kbd> <kbd>P</kbd> | Pausa ou retoma todos os pings |
| <kbd>Ctrl</kbd> <kbd>B</kbd> | Esconde ou mostra os endereços salvos |
| <kbd>Ctrl</kbd> <kbd>M</kbd> | Liga a mini janela |
| <kbd>Ctrl</kbd> <kbd>Alt</kbd> <kbd>P</kbd> | Mostra ou esconde o PingGrid, de qualquer programa |

A lista completa fica em **Ajustes › Atalhos**.

## Seus dados

Tudo fica no seu computador. O PingGrid não tem conta nem telemetria, e consulta o GitHub ao abrir só para se atualizar, sem enviar nenhum dado seu.

| O quê | Onde |
| --- | --- |
| Endereços, configurações, falhas, resumo por dia e aparelhos da rede | `%APPDATA%\app.pinggrid.desktop` |
| Cada ping em arquivo, quando ligado | `Documentos\PingGrid\Pings\<endereço>\<data>.txt`, ou a pasta que você escolher |

Os arquivos de pings ocupam perto de 6 MB por dia por endereço, com um ping por segundo.

O app só roda quando você abre, a não ser que ligue **Iniciar com o Windows**. Fechar a janela deixa ele na bandeja, perto do relógio; para sair de vez, clique com o botão direito no ícone e escolha **Sair**.

## Bom saber

- O IP de saída escolhido precisa ter caminho até o destino, e essa escolha não vale para links de site.
- O nome do dono só aparece quando o aparelho anuncia. Celulares Android raramente fazem isso.
- A análise profunda usa o [Nmap](https://nmap.org), que você instala à parte se quiser.

> [!IMPORTANT]
> Procure aparelhos e portas só em redes suas ou onde você tem permissão. Em redes de empresa, isso pode alertar a equipe de TI.

## Contribuir

Achou um problema ou teve uma ideia? Abra uma [issue](https://github.com/CarllosEduardo07/pinggrid/issues). Para mexer no código, comece pelo [guia de desenvolvimento](docs/DESENVOLVIMENTO.md).

Os nomes de fabricantes vêm da lista pública do IEEE.

## Licença

[MIT](LICENSE)
