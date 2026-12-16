<p align="center">
  <img src="loader/icon.jpg" alt="SW2RPGMGL Icon" width="144" />
</p>

<h1 align="center">SW2RPGMGL</h1>
<p align="center">
  <strong>Switch 2 RPG Maker Game Launcher</strong><br />
  Play your PC <strong>RPG Maker MV</strong>, <strong>MZ</strong>, <strong>VX Ace / VX / XP</strong> and <strong>WOLF RPG Editor</strong> games on the Nintendo Switch 2 (<strong>kaiHEN</strong> homebrew).
</p>

> **Work in Progress:** This project is under active development. Compatibility varies by game and plugin set. Some games may experience graphical/audio glitches, lower performance, or crashes.
>
> **Game support is still limited:** about 100 games have been tested and work, but many games that haven't been tried yet still need small compatibility fixes.

> **New to this?** Follow the short step-by-step guide: **[Setting up SW2RPGMGL on your Switch 2](docs/SETUP-SWITCH2.md)**.

---

## What it does

- One launcher for all your games, with icons, sorting, hiding and per-game settings.
- Runs games in **1080p**, with saves that work on PC and Switch alike.
- Opens game files directly; nothing in your game folders needs changing (only non-ASCII file names need converting, see [Japanese file names](#japanese-file-names)).
- A **Quick Menu** in every game: display options, button mapping, performance HUD, soft reset and more.

---

## Installing

1. Copy the `switch/SW2RPGMGL/` folder from the release to the `switch/` folder of your SD card.
2. Copy each game folder (as it is on your PC) into `switch/SW2RPGMGL/games/`. If any of its file names use Japanese or other non-ASCII characters, convert it first: see [Japanese file names](#japanese-file-names).
3. Start **SW2RPGMGL** from the homebrew menu.

```text
sdmc:/switch/SW2RPGMGL/
├── SW2RPGMGL.nro        the launcher
├── engines/             the game engines (don't change)
├── log/                 log files for bug reports
├── RPGVXAce/            optional: the VX Ace RTP, for games that need it (free download: rpgmakerweb.com/run-time-package)
└── games/
    ├── My MV Game/
    ├── My VX Ace Game/
    └── My WOLF Game/
```

**Saves** stay where the game keeps them on PC, so you can copy them back and forth.

**Updates:** when online, the launcher checks for a new version at start. **A** installs it, **B** leaves it for later. To install it then, or to look again at any time, choose **Check for Updates** in the menu (**X**). Games, saves and settings are not touched. You can still update by hand by copying a new release over the old files.

**Game icons** come from the game itself. To use your own, put an `icon.png` in the game folder (for MV/MZ: `www/icon/icon.png`), then choose **Rescan SD Card** in the launcher menu (**X**).

### Japanese file names

The Switch doesn't handle file or folder names with Japanese (or other non-ASCII) characters well: such files may not show up, copy or delete. **Convert those games before copying them to the Switch.** If you're not sure, convert anyway: a game without such names just comes out as a smaller copy (see below).

**On Windows:**

1. Download [`make-ftp-safe.bat`](make-ftp-safe.bat) from this repository and save it anywhere.
2. Drag the game folder onto it (several folders at once work too). A window shows the progress; press any key to close it.
3. A `switch-safe` folder appears next to the game. Copy the game folder from there into `switch/SW2RPGMGL/games/`.

**On Linux:**

1. Download [`make-ftp-safe.sh`](make-ftp-safe.sh).
2. Run `bash make-ftp-safe.sh "/path/to/My Game"` (several folders work too).
3. Copy the game folder from the new `switch-safe` folder into `switch/SW2RPGMGL/games/`.

Your original game folder isn't changed. The renamed files are listed in `_jp_map.txt` in the copy, so the game still finds them. To convert a game again, delete its copy in `switch-safe` first.

**Smaller copies:** MV and MZ games bring their own browser for Windows, usually 100-250 MB per game. The Switch doesn't use it, so it's left out of the copy. The copy therefore doesn't start on a PC; keep the original for that. To keep these files anyway, run `make-ftp-safe.bat /all "C:\path\to\My Game"` or `bash make-ftp-safe.sh --all "/path/to/My Game"`.

---

## Controls

### In the launcher

| Button | What it does |
|---|---|
| **D-Pad / Stick / Touch** | Browse |
| **A** / tap | Start the game |
| **X** | Menu: game settings, hide, hidden games, sort, rescan the SD card, check for updates, exit |
| **Y** | Sort: name, last played, recently added or engine |
| **− (Minus)** | Hide or unhide the game |
| **ZL** | Show the hidden games |
| **ZR** | Game settings: name, controls, input, display, output and log |
| **+ (Plus)** | Back to the homebrew menu |

### In games

In most games **A** confirms, **B** cancels, **X** opens the menu, **Y** dashes and **L / R** turn pages. Touch works in games that support the mouse.

**Hold − (Minus)** to open the **Quick Menu**. A short tap of − still goes to the game. **+** on the loading screen goes back to the game list.

The Quick Menu has:
- **Display** options: screen mode and **Scaling Filter** (Crisp, Smooth, ...). VX Ace / VX / XP and WOLF default to **Sharp**, which keeps pixels crisp without uneven sizes; VX Ace / VX / XP also offer Bicubic, Lanczos3 and xBRZ
- **Controls:** change what each button does in this game (**Controller** view), or which keyboard key it presses (**Keyboard** view; L / R switches views). **X** sets a button back to default.
- **Input:** gamepad (keyboard in WOLF games) or a mouse pointer moved by a stick or a Joy-Con, see below
- **Performance HUD:** Off, Basic (FPS) or Pro (FPS, frame times, details).
- **Soft Reset**, **Return to Game Select** and **Exit**

### Mouse games

Some games are made for the mouse. In MV, MZ and WOLF games, set **Input** in the Quick Menu (or the game's settings) to **Mouse (Right Stick)** or **Mouse (Left Stick)** and a stick moves a mouse pointer, or to **Mouse (Joy-Con)** to use a Joy-Con as a mouse:

| | Mouse (Right Stick) | Mouse (Left Stick) | Mouse (Joy-Con) |
|---|---|---|---|
| Move the pointer | Right stick | Left stick (the D-Pad still walks) | Move a Joy-Con, sensor side down on a table (or a USB mouse) |
| Left click | **R** | **L** | **L** or **R** |
| Right click | **ZL** | **ZR** | **ZL** or **ZR** |
| Normal / precise speed | **ZR** | **ZL** | - |
| Show / hide the pointer | **R3** (press the stick) | **L3** (press the stick) | **L3** or **R3** |

The other buttons keep working as before. In WOLF games the mouse modes also hide the gamepad from the game, so games that complain about controllers don't. If a game draws its own pointer, hide the extra one with R3 / L3 or the **Mouse Pointer** setting. The Joy-Con only moves the pointer while its sensor lies on a surface.

WOLF games can also switch between keyboard and gamepad input. Some games only react to one of them.

---

## Per-game settings

Press **ZR** in the launcher to change a game's settings. They apply from the next start of the game:

- **Name** and **Controls**
- **Scaling Filter** and other display options
- **Output** (MV / MZ): 1080p (default) or 720p for slow games
- **Sharp Text** (MV / MZ, on by default): window text is drawn at twice the resolution, so it stays sharp on the big screen
- **Input** (MV / MZ / WOLF): gamepad (WOLF: keyboard or gamepad) or **Mouse (Right Stick)** / **Mouse (Left Stick)** / **Mouse (Joy-Con)**, see [Mouse games](#mouse-games)
- **Mouse Pointer**: Shown (default) or Hidden, for games that draw their own
- **Log**: Basic (default) or Advanced

They are saved in `sw2rpgmgl.json` in the game folder, which you can also edit on a PC:

```json
{
  "title": "My Game",
  "buttons": { "A": "B", "B": "A", "Minus": "X" },
  "keys": { "L": "Q" },
  "output": "720p",
  "filterMode": "sharp",
  "sharpText": false,
  "input": "mouse",
  "pointer": "hidden",
  "log": "advanced",
  "skipPlugins": ["SomeBrokenPCPlugin.js"]
}
```

`skipPlugins` (MV / MZ) turns off PC-only plugins that break a game. `log` is `basic` (the default) or `advanced`. `input` is `mouse` (right stick), `mouse-left`, `mouse-joycon` or `gamepad`; WOLF games also take `keyboard` (their default).

A few rarely needed MV / MZ options are only in `sw2rpgmgl.json`, not in the launcher: `audioFormat` (`auto`, `ogg` or `m4a`), `nativeScripts` (`false` loads the game's scripts the older, slower way, for a game that only works like that), and for MV `fastMenu` (`true` / `false`) and `live2dUpdateRate` (`auto`, `half` or `full`).

MV / MZ games with big plugins also get a `sw2rpgmgl-cache` folder next to `sw2rpgmgl.json`: plugins already prepared for the Switch, so the next start is faster. It can be deleted at any time and is rebuilt after a game or SW2RPGMGL update.

---

## Problems?

- **Something goes wrong in a game:** send the log from `switch/SW2RPGMGL/log/` (`mv.log`, `mz.log`, `mkxpz.log` or `wolf.log`). By default it only has the summary, problems and key events. For a full log, set **Log** to **Advanced** in the game's settings (**ZR**) and start the game again.
- **A game is slow (MV / MZ):** set **Output** to **720p** in the game's settings (**ZR**) and compare with the HUD. This helps games that draw a lot (big pictures, many effects); games that are slow because of their own scripts don't get faster.
- **A WOLF game closes right away:** it probably uses newer WOLF 3.x encryption. Unpacking the game on PC often helps.

---

## Building from source

Needs Node.js 18+ and Python 3 on Windows, and the ounce-devkit / devkitPro toolchain in WSL2 (Ubuntu).

```powershell
cd loader; npm test; npm run build          # MV & MZ engines
```

```bash
bash scripts/wsl-build-launcher.sh          # launcher
bash scripts/wsl-build-mkxpz.sh             # VX Ace / VX / XP engine
bash scripts/wsl-build-wolf.sh              # WOLF engine
bash scripts/wsl-rebuild-fast.sh            # optional: the nx.js base runtime
```

Everything is staged in `dist/sd-ready/`. The WOLF build compiles 2 files at a time, as each needs 1-2 GB of memory; set `WOLF_JOBS` to change that.

---

## Credits

- [nx.js](https://github.com/TooTallNate/nx.js) - JavaScript runtime used for MV & MZ
- [mkxp-z](https://github.com/mkxp-z/mkxp-z) and [mkxp-zSwitchPort](https://github.com/GQster/mkxp-zSwitchPort) by **GQster** - the base of the VX Ace / VX / XP engine
- **BrowserWoditor** by **SmokingWOLF** / SilverSecond - the WOLF RPG Editor runtime (downloaded at build time, not stored here)
- [wabt](https://github.com/WebAssembly/wabt) - `wasm2c`, used for the WOLF engine
- [kaiHEN](https://github.com/ouncebrew/kaihen), [ounce-devkit](https://github.com/ouncebrew/ounce-devkit) and [OunceVK](https://github.com/ouncebrew/ouncevk) by [ouncebrew](https://github.com/ouncebrew) - Switch 2 homebrew environment, toolchain and graphics driver
- [devkitPro](https://devkitpro.org/) - toolchain, libnx and the Switch builds of the libraries used

---

## License

**GNU General Public License v3.0** - see [LICENSE](LICENSE).

Bundled runtimes keep their own licenses (`mkxp-z`: GPL-2.0-or-later / GPL-3.0; `nx.js`: MIT; `wabt`: Apache-2.0; BrowserWoditor: its own distribution terms). So do the libraries and the bundled fonts (M+ 1p, Oxygen Mono and Liberation Sans: SIL Open Font License 1.1).
