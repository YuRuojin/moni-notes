<div align="center">

# Moni Notes

<img src="public/moni-notes-transparent.png" alt="Moni Notes icon" width="160" />

### Plant your ideas in a nursery.

**Your words take shape as you type**, in an Animal Crossing–style interface; connect an agent to help tidy your notes, and make it possible to cover any missing feature with a small plugin.<br>
Agent access, multi-device sync and support for more systems are still being polished.

<sub>If you like this project, a star would mean a lot. Even better, come and help me improve it.</sub>

![Platform](https://img.shields.io/badge/platform-Windows%20%C2%B7%20HarmonyOS%20%C2%B7%20Linux%20%C2%B7%20Android%20%C2%B7%20iOS-lightgrey)
[![License](https://img.shields.io/github/license/YuRuojin/moni-notes?color=lightgrey)](LICENSE)

The source code is MIT licensed; the character artwork shown in the app icon and screenshots is copyrighted by the author. [Details](ASSETS-LICENSE.md)

**[Features](#features)** · [Supported systems](#supported-systems)

[简体中文](README.md) · **English**

</div>

![The Moni Notes window: pick a note on the left, watch it take shape on the right](docs/assets/screenshot.png)

## Features

### Cute, stylish themes

Several themes are built in, each with a light and a dark variant, and they can follow the system. The interface leans on the cute style, with motion as a supporting layer. HarmonyOS also has native themes made to match its look.

### Markdown that renders as you type

There is no separate preview to click. Your words take shape as you type, the Markdown marks only show up in the paragraph your cursor is in, and everything is tidy again once it leaves. Tick to-do items in place, edit table cells in place, and see images, math and Mermaid diagrams drawn right in the text. Link notes with `[[wiki links]]` and browse headings, links and backlinks in the side panel.

### Several ways to sync

Notes are plain `.md` files in a folder you choose. To get them onto more devices:

- **WebDAV**: enter an address and keep notes in your own cloud drive or on your own server.
- **Personal / team server**: run your own sync server and pair devices one by one with a pairing code.
- **Plugins**: a plugin can bring its own way to sync.

**Status:** sync is still being polished. Windows and HarmonyOS can already sync with each other over WebDAV; the other methods and systems are still in progress.

### Connect your agent

Any agent that speaks MCP (Claude Code, Codex and the like) can connect to Moni Notes to search, read and edit your notes.

In Settings, open Agent access, turn on “Allow agents to connect”, grant Read to the vaults you want to open up, and add Write if the agent should make changes. Keep Moni Notes running, then say this to your agent:

> Add `npx -y @moni-notes/mcp` as an MCP server and use it to connect to Moni Notes on my computer.

The connection only accepts this computer, and every vault is authorized on its own. This is desktop-only for now.

### Make your own plugins

Missing a feature? Write a plugin: it can bring new themes, new commands and small views for the side panel. Import a ZIP or a folder on the Plugins page in Settings, and switch plugins on, off or remove them at any time. You can also ask your agent to write one for you. This is desktop-only for now.

### Fits every screen

When the window gets narrow the sidebar tucks into a drawer, HarmonyOS splits into two columns on tablets and folded-out foldables, and on desktop you can open several windows at once.

**Status:** Windows and HarmonyOS are the two systems currently receiving the most attention. The others are still on the way; see [Supported systems](#supported-systems).

## Supported systems

| System | Status |
| --- | --- |
| Windows | Main focus. The most complete experience |
| HarmonyOS | Main focus. Native app with WebDAV sync |
| Linux | Shares the Windows interface, still being polished |
| Android | Running in an emulator, still being polished |
| iOS | Project set up, not yet verified on a device |

## Credits

The source code and documentation are released under the MIT license, see [LICENSE](LICENSE). The character artwork, including the character in the app icon and in the screenshots, is copyright © 2026 Ruojin (若瑾), all rights reserved, and is not covered by the MIT license. See [Character artwork copyright](ASSETS-LICENSE.md). The general icons used inside the app come from lucide and Animal Island UI and keep their own licenses.
