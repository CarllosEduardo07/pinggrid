import { locale } from "./i18n.ts";

/** A part of the app: its name and how to use it. */
export type Feature = [name: string, how: string];
export type Section = [title: string, features: Feature[]];

const pt: Section[] = [
  ["Pingar", [
    ["Pingar qualquer endereço", "Digite um IP ou nome na caixa do topo e aperte Enter. Também aceita o comando colado, como \"ping 10.0.0.1 ‑t\"."],
    ["Testar uma porta", "Escreva host:porta, como servidor:3389. O painel mostra se a porta abre e em quanto tempo."],
    ["Testar um site", "Cole o link com http:// ou https://. Conta como resposta quando o site devolve um código abaixo de 400. Erro 404, 500 ou certificado inválido contam como falha."],
    ["Vários ao mesmo tempo", "Até 3 lado a lado, 4 em 2×2 e 6 em duas linhas. Cada painel é um terminal ao vivo, com gráfico do tempo de resposta."],
    ["Escolher por qual IP sair", "Ao lado da caixa do topo, escolha um dos IPs deste computador antes de pingar. Dá para pingar o Google por uma faixa e outro serviço por outra, ou o mesmo endereço por várias ao mesmo tempo. O topo do painel mostra seu IP e para onde o ping vai."],
    ["Corrigir o ping entre duas faixas", "Com duas faixas na mesma placa, sair por uma para chegar à outra pode dar tempo esgotado mesmo com o destino ligado. O painel avisa, e o botão Corrigir passa o caminho pelo roteador e testa. Para desfazer, clique em “roteador” no topo do painel."],
    ["Por que o Corrigir não é automático", "Permissão: o Windows só deixa mudar a rota como administrador; quem não tem essa senha não consegue corrigir. Segurança: a rota vale para todos os programas do computador e pode derrubar uma conexão aberta com o destino. Por isso o app pergunta antes."],
    ["Ampliar e mover painéis", "Duplo clique no topo amplia o painel. Arraste o topo para trocar de lugar."],
    ["Rota até o destino", "O botão de rota no painel mostra cada equipamento no caminho, com o nome DNS quando existe."],
    ["Voltar à falha", "Clique numa falha no Resumo ou num aviso para ir à linha exata em que ela começou."],
  ]],
  ["Endereços salvos", [
    ["Salvar com nome e grupo", "O + na lateral salva um endereço. Um clique abre; o ▷ do grupo abre o grupo inteiro."],
    ["Recolher a lista", "O botão ☰ ou Ctrl+B esconde a lateral para dar mais espaço aos pings."],
  ]],
  ["Rede", [
    ["Todos os aparelhos da rede", "A seção Rede, na barra da esquerda (Ctrl+F), procura cada endereço da sua rede em segundos. Acha até quem não responde ao ping, como celulares e PCs com firewall."],
    ["Faixas encontradas sozinhas", "A lista Faixa traz as redes deste computador e as outras que ele alcança: redes da VPN, o modem antes do roteador. “Todas as faixas” procura em todas de uma vez; ou digite a sua, várias separadas por vírgula."],
    ["Nome, dono, MAC e fabricante", "Mostra o nome de rede (DNS, Windows, mDNS e UPnP) e, embaixo, o nome que o dono deu quando o aparelho anuncia, como “iPhone de Carlos” ou “TV da Sala”. Também o MAC, o fabricante e o modelo."],
    ["Tipo de aparelho", "Um ícone e um palpite com o motivo: roteador, Wi-Fi, computador, notebook, celular, tablet, impressora, câmera, TV, caixa de som, videogame, NAS ou aparelho inteligente."],
    ["Dicas na tela", "Passe o mouse num título ou clique no “?” para ver o que cada coisa quer dizer."],
    ["Portas em uso, livres e sem resposta", "Nos detalhes de um aparelho, verifique as portas: rápida (98), comuns (1235), todas (65535) ou as que escolher. Mostra o serviço e o que ele respondeu, como a versão do SSH ou o título do site."],
    ["Quem tem a porta aberta", "Escolha a faixa e, ao lado, o que procurar: acesso remoto, sites, câmeras, impressoras… ou digite as portas, como 3389, 8000-8100. A lista mostra só quem tem alguma delas aberta."],
    ["Filtrar por porta", "Depois de uma busca, clique numa porta acima da lista para ver só quem a tem aberta. No filtro, porta:3389 ou porta:80,443 faz o mesmo."],
    ["Abrir com um clique", "Site, área de trabalho remota e pastas compartilhadas abrem direto pelo Windows. Também liga computadores pela rede (Wake-on-LAN)."],
    ["Novos e sumidos", "Cada busca é comparada com a anterior da mesma faixa: marca os aparelhos novos e lista os que sumiram."],
    ["Anotações e favoritos", "Escreva onde fica ou de quem é cada aparelho. Fica guardado pelo MAC, mesmo que o IP mude."],
    ["Exportar e salvar", "Exporta a lista em planilha ou página para imprimir. Marque aparelhos e salve de uma vez para pingar depois."],
    ["Nmap opcional", "Se o Nmap estiver instalado, a análise profunda mostra versões dos serviços e o sistema operacional."],
  ]],
  ["Alertas", [
    ["Queda", "O painel fica vermelho, toca um som, aparece um aviso na barra de baixo e uma notificação do Windows."],
    ["Lentidão", "Quando a média passa do limite escolhido, o painel fica amarelo e avisa."],
    ["Perda de pacotes", "Avisa quando uma parte das últimas 50 respostas se perde, mesmo sem cair de vez. Escolha a porcentagem em Alertas."],
    ["Silenciar para manutenção", "O sino no painel desliga os alertas daquele endereço por 30 min, 1 h, 2 h, 4 h ou até reativar. O histórico continua gravando."],
    ["Barra de avisos", "Os avisos ficam embaixo dos painéis, sem cobrir nenhum ping. O botão Avisos mostra os últimos 50."],
  ]],
  ["Histórico e relatórios", [
    ["Agora", "Os números ao vivo de cada ping: enviados, perdidos, mínimo, média e máximo."],
    ["Por dia", "Tempo ativo, quedas, perda e tempos de cada endereço em cada dia."],
    ["Falhas", "Cada queda com data, duração e motivo. Clique para ver o trecho do terminal."],
    ["Linha do tempo", "Uma barra de 24 horas por endereço: verde quando estava sendo testado, vermelho quando não respondeu. Navegue pelos dias com as setas."],
    ["Salvar cada ping em arquivo", "Vem desligado. Ligue no botão de folha embaixo do painel ou em Configurações › Salvar pings. Cada endereço ganha um arquivo de texto por dia em Documentos\\PingGrid\\Pings, ou na pasta que você escolher."],
    ["Relatório", "Salva por dia, as falhas ou todos os pings salvos em arquivo, num CSV que abre no Excel."],
    ["Levar para outro PC", "Exportar e Importar, em Configurações › Dados, levam endereços, configurações e histórico."],
  ]],
  ["Windows", [
    ["Bandeja do relógio", "Fechar a janela deixa o PingGrid rodando perto do relógio. O botão direito mostra os pings ao vivo, pausa todos e abre as configurações."],
    ["Tela bloqueada", "Os pings continuam com a tela bloqueada, e o computador não dorme enquanto há pings. Mude em Configurações › Windows."],
    ["Atualização automática", "Toda vez que abre, o app procura a versão mais nova no GitHub, instala e abre de novo com os mesmos pings. Serve para o instalado e para o portátil. Se já estiver aberto, use o botão em Configurações › Atualizar."],
    ["Iniciar com o Windows", "Vem desligado: o PingGrid só roda quando você abre. Em Configurações › Windows. Ele começa escondido na bandeja."],
    ["Mini janela", "Uma lista pequena por cima das outras janelas, com cada ping e seu tempo. Arraste para mudar de lugar; clique numa linha para abrir o ping."],
    ["Atalhos globais", "Ctrl+Alt+P mostra ou esconde o PingGrid e Ctrl+Alt+N liga a mini janela, de qualquer programa. Mude em Configurações › Atalhos."],
  ]],
  ["Aparência", [
    ["Cores e texto", "5 cores de fundo para os terminais e 4 tamanhos de letra, em Configurações › Aparência."],
    ["Idioma", "Português ou inglês, em Configurações › Geral."],
  ]],
];

const en: Section[] = [
  ["Pinging", [
    ["Ping any address", "Type an IP or name in the box at the top and press Enter. A pasted command such as \"ping 10.0.0.1 ‑t\" works too."],
    ["Test a port", "Write host:port, such as server:3389. The pane shows whether the port opens and how fast."],
    ["Test a website", "Paste the link with http:// or https://. A status below 400 counts as an answer. A 404, a 500 or a bad certificate counts as a failure."],
    ["Many at once", "Up to 3 side by side, 4 in a 2×2 grid and 6 in two rows. Each pane is a live terminal with a chart of reply times."],
    ["Choose which IP to leave from", "Beside the box at the top, pick one of this computer's IPs before pinging. Ping Google through one network and another service through the next, or the same address through several at once. The top of the pane shows your IP and where the ping goes."],
    ["Fix pings between two ranges", "With two ranges on the same card, leaving from one to reach the other can time out even when the target is on. The pane says so, and Fix sends the traffic through the router and tests it. To undo, click “router” at the top of the pane."],
    ["Why Fix is not automatic", "Permission: Windows only lets an administrator change the route; without that password it cannot be fixed. Safety: the route applies to every program on the computer and may drop an open connection to the target. That is why the app asks first."],
    ["Enlarge and move panes", "Double-click the top of a pane to enlarge it. Drag the top to move it."],
    ["Route to the host", "The route button in a pane shows every router on the way, with its DNS name when it has one."],
    ["Back to a failure", "Click a failure in the Summary or a notice to go to the line where it started."],
  ]],
  ["Saved addresses", [
    ["Save with a name and group", "The + on the side saves an address. One click opens it; the group's ▷ opens the whole group."],
    ["Collapse the list", "The ☰ button or Ctrl+B hides the side to give the pings more room."],
  ]],
  ["Network", [
    ["Every device on the network", "The Network section, in the bar on the left (Ctrl+F), checks each address of your network in seconds. It finds even devices that ignore ping, such as phones and PCs with a firewall."],
    ["Ranges found for you", "The Range list has this computer's networks and others it reaches: VPN networks, the modem in front of the router. “All ranges” searches them all at once; or type your own, several separated by commas."],
    ["Name, owner, MAC and maker", "Shows the network name (DNS, Windows, mDNS and UPnP) and, below it, the name its owner gave when the device announces one, such as “Carlos's iPhone” or “Living room TV”. Also the MAC, the maker and the model."],
    ["Kind of device", "An icon and a guess with its reason: router, Wi-Fi, computer, laptop, phone, tablet, printer, camera, TV, speaker, game console, NAS or smart device."],
    ["Hints on screen", "Hover a heading or click the “?” to see what each thing means."],
    ["Ports in use, free and silent", "In a device's details, check its ports: quick (98), common (1235), all (65535) or the ones you choose. Shows the service and what it answered, such as the SSH version or the site title."],
    ["Who has the port open", "Pick the range and, beside it, what to look for: remote access, sites, cameras, printers… or type the ports, such as 3389, 8000-8100. The list shows only devices with one of them open."],
    ["Filter by port", "After a search, click a port above the list to see only who has it open. In the filter box, port:3389 or port:80,443 does the same."],
    ["Open with one click", "Site, remote desktop and shared folders open straight through Windows. It also wakes computers over the network (Wake-on-LAN)."],
    ["New and gone", "Each search is compared with the last one of the same range: new devices are marked and missing ones listed."],
    ["Notes and favorites", "Write where a device is or whose it is. It is kept by MAC, even if the IP changes."],
    ["Export and save", "Exports the list as a spreadsheet or a page to print. Tick devices and save them at once to ping later."],
    ["Optional Nmap", "If Nmap is installed, the deep analysis shows service versions and the operating system."],
  ]],
  ["Alerts", [
    ["Outage", "The pane turns red, a sound plays, a notice shows in the bar at the bottom and Windows shows a notification."],
    ["Slow replies", "When the average goes above the chosen limit, the pane turns amber and you are told."],
    ["Packet loss", "Tells you when part of the latest 50 replies is lost, even without a full outage. Pick the share in Alerts."],
    ["Mute for maintenance", "The bell in a pane turns its alerts off for 30 min, 1 h, 2 h, 4 h or until turned back on. The history keeps recording."],
    ["Notice bar", "Notices sit under the panes and never cover a ping. The Notices button shows the latest 50."],
  ]],
  ["History and reports", [
    ["Now", "Live figures for each ping: sent, lost, lowest, average and highest."],
    ["By day", "Time watched, outages, loss and reply times of each address on each day."],
    ["Failures", "Each outage with its date, length and cause. Click it to see the terminal lines."],
    ["Timeline", "A 24-hour bar per address: green while it was watched, red while it did not answer. Move between days with the arrows."],
    ["Save each ping to a file", "Off at first. Turn it on with the page button under a pane or in Settings › Save pings. Each address gets a text file per day in Documents\\PingGrid\\Pings, or in the folder you choose."],
    ["Report", "Saves days, failures or every ping saved to files, as a CSV that opens in Excel."],
    ["Move to another PC", "Export and Import, in Settings › Data, carry addresses, settings and history."],
  ]],
  ["Windows", [
    ["Notification area", "Closing the window keeps PingGrid running next to the clock. Right-click shows the live pings, pauses them all and opens the settings."],
    ["Locked screen", "Pings go on behind a locked screen, and the computer stays awake while there are pings. Change it in Settings › Windows."],
    ["Automatic updates", "Every time it opens, the app looks for the latest version on GitHub, installs it and opens again with the same pings. It works for the installed app and for the portable one. If it is already open, use the button in Settings › Update."],
    ["Start with Windows", "Off at first: PingGrid only runs when you open it. In Settings › Windows. It starts hidden in the notification area."],
    ["Mini window", "A small list above other windows with each ping and its time. Drag it to move it; click a line to open the ping."],
    ["Global shortcuts", "Ctrl+Alt+P shows or hides PingGrid and Ctrl+Alt+N turns the mini window on, from any program. Change them in Settings › Shortcuts."],
  ]],
  ["Look", [
    ["Colours and text", "5 background colours for the terminals and 4 text sizes, in Settings › Look."],
    ["Language", "Portuguese or English, in Settings › General."],
  ]],
];

export const guide = (): Section[] => (locale() === "pt-BR" ? pt : en);
