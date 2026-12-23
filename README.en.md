<div align="center">
  <img src="src-tauri/icon.svg" width="96" alt="">
  <h1>PingGrid</h1>
  <p><strong>Many live pings, side by side, in one window.</strong><br>
  Plus a scanner that shows everything on your network. For Windows, in Portuguese and English.</p>

  <img alt="Windows 10 and 11" src="https://img.shields.io/badge/Windows-10%20%7C%2011-0d2f63">
  <img alt="Tauri 2" src="https://img.shields.io/badge/Tauri-2-0d2f63">
  <img alt="Rust" src="https://img.shields.io/badge/Rust-0d2f63?logo=rust">
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-0d2f63?logo=typescript&logoColor=white">

  <p><a href="README.md">Português</a> | English</p>
</div>

![Six live pings: four answering, a slow one in amber and one without an answer in red](docs/pings.png)

Is the internet down, or just the server? Instead of a black window for every `ping -t`, see them all together. **Green** answers, **amber** is slow, **red** has stopped.

## What it does

### Pings

- **IP, name, port or website.** Type `8.8.8.8`, `server:3389` or `https://site.com`. Pasting `ping 10.0.0.1 -t` works too.
- **Choose which network to leave from.** Fibre and 4G, a VPN, several subnets? Ping the same target through all of them at once and compare. The top of each pane shows **your IP → target**.
- **Fixes pings between two ranges on the same card.** When the answer gets lost on the way, **Fix** sends the target's traffic through the router and tests it. It is not automatic for two reasons:
  - **Permission:** Windows only lets an administrator change the route. Without that password, it cannot be fixed.
  - **Safety:** the route applies to every program on the computer and may drop an open connection to the target. That is why the app asks first.
- **Alerts** for outages, slow replies and packet loss, with a sound and a Windows notification. Mute an address during maintenance.
- **Route to the target**, with the name of each router on the way.
- **Goes on behind a locked screen** and keeps the computer awake while there are pings.
- **Notification area and mini window** to keep an eye on things while you work.

### Network

![List of network devices with name, IP and maker, and the details of a server](docs/rede.png)

- **Finds devices in seconds**, even phones and PCs that ignore ping.
- **Tells who is who:** name, owner (when the device announces it), MAC, maker, model and type.
- **Finds the ranges for you**, including those of a VPN or a modem in front of the router.
- **Ports in use, free and silent**, with the service behind each. No administrator rights needed.
- **Who has a port open:** pick the range and the ports (remote access, sites, cameras, databases or your own) and see only the devices with one of them open. Then filter the list by port with one click.
- **One click to open** a site, remote desktop or shared folders, and to wake PCs over the network.
- **Compares with the last search** and marks what is new and what is gone.

![Search for remote access ports, with port filters and only the devices that have one open](docs/portas.png)

### History

- **Summary** by day, list of failures and a 24-hour timeline.
- **CSV report** for Excel, handy to show your internet provider.
- **Every ping in a text file**, with IP, date and time, in the folder you choose. Off by default.

![Settings with the option to save each ping to a file and the chosen folder](docs/salvar-pings.png)

## Install

Download the latest version from **[Releases](https://github.com/CarllosEduardo07/pinggrid/releases/latest)**:

- `PingGrid_…_x64-setup.exe`: installer. No administrator rights needed.
- `PingGrid-portatil.exe`: runs without installing.

After that, the app **updates itself every time it opens**: it downloads the latest version from here, checks the file, installs it and opens again with the same pings, without asking. If it is already open, use **Settings › Update**. With version 2.7.0 or older, download the new one by hand once.

To build it yourself, install Node 22.18 or newer, stable Rust and the Visual Studio C++ tools, then run `npm install` and `npm run release`.

> [!NOTE]
> The app is not digitally signed, so Windows may show a SmartScreen warning. Click **More info**, then **Run anyway**.

## Your data

Everything stays on your computer. PingGrid has no account and no telemetry, and only asks GitHub for its latest version when it opens, without sending any of your data.

| What | Where |
| --- | --- |
| Addresses, settings, failures, daily summary and network devices | `%APPDATA%\app.pinggrid.desktop` |
| Every ping in a file, when turned on | `Documents\PingGrid\Pings\<address>\<date>.txt`, or the folder you choose |

The app only runs when you open it, unless you turn on **Start with Windows**. Closing the window keeps it in the notification area; to quit for good, right-click its icon and choose **Quit**.

## Good to know

- The IP you leave from needs a route to the target, and the choice does not apply to website links.
- The deep analysis uses [Nmap](https://nmap.org), which you install separately if you want it.

> [!IMPORTANT]
> Only scan networks you own or have permission to scan. On a company network it may alert the IT team.

## Contribute

Found a problem or have an idea? Open an [issue](https://github.com/CarllosEduardo07/pinggrid/issues). The [development guide](docs/DESENVOLVIMENTO.md) (in Portuguese) explains the code.

Maker names come from the public IEEE list.

## License

[MIT](LICENSE)
