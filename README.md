<p align="center">
  <img src="loader/icon.jpg" alt="SW2RPGMGL Icon" width="144" />
</p>

<h1 align="center">SW2RPGMGL</h1>
<p align="center">
  <strong>Switch 2 RPG Maker Game Launcher</strong><br />
  Play your PC <strong>RPG Maker 2000 / 2003</strong>, <strong>XP / VX / VX Ace</strong>, <strong>MV</strong>, <strong>MZ</strong> and <strong>WOLF RPG Editor</strong> games on the Nintendo Switch 2 (<strong>kaiHEN</strong> homebrew).
</p>

> **Work in Progress:** This project is under active development. Compatibility varies by game and plugin set. Some games may experience graphical/audio glitches, lower performance, or crashes.
>
> **Game support is still limited:** about 130 games are tested and working. Many untested games may still need small compatibility fixes.

> **New to this?** Follow the short step-by-step guide: **[Setting up SW2RPGMGL on your Switch 2](docs/SETUP-SWITCH2.md)**.

---

## What it does

- One launcher for all your games, with icons, favorites, search, an engine filter, sorting, hiding and per-game settings.
- Runs games in **1080p**, with saves that work on PC and Switch alike.
- Plays games from a normal folder or straight from one packed file (`.sw2zip`), see [Copying large games](#copying-large-games-ftp).
- Opens game files directly; nothing in your game folders needs changing (only non-ASCII file names need converting, see [Japanese file names](#japanese-file-names)).
- MV / MZ games now use a **JIT**: their scripts run as compiled code, so games with heavy scripts run clearly faster, see [JIT for MV / MZ](#jit-for-mv--mz).
- A **Quick Menu** in every game: display options, volume, button mapping, performance HUD, soft reset and more (2000 / 2003 games use EasyRPG's own menu).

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
├── RPG2000/, RPG2003/   optional: the RPG Maker 2000 / 2003 RTP, for games that need it
└── games/
    ├── My 2000 Game/
    ├── My MV Game/
    ├── My VX Ace Game/
    └── My WOLF Game/
```

**Saves** stay where the game keeps them on PC, so you can copy them back and forth.

**Updates:** when online, the launcher checks for a new version at start. **A** installs it, **B** leaves it for later. To install it then, or to look again at any time, choose **Check for Updates** in the menu (**X**). Games, saves and settings are not touched. You can still update by hand by copying a new release over the old files.

**Game icons** come from the game itself. To use your own, put an `icon.png` in the game folder (for MV/MZ: `www/icon/icon.png`), then choose **Rescan SD Card** in the launcher menu (**X**).

### Japanese file names

The Switch doesn't handle file or folder names with Japanese (or other non-ASCII) characters well. **Convert those games first:** on Windows drag the game folder onto [`make-ftp-safe.bat`](make-ftp-safe.bat), on Linux run `bash` [`make-ftp-safe.sh`](make-ftp-safe.sh) `"/path/to/My Game"`, then copy the game from the new `switch-safe` folder. The copy also leaves out files and folders whose names start with `.` (`.git`, `.DS_Store`, ...), which cause problems on the Switch as well. Details: [Japanese file names](docs/SETUP-SWITCH2.md#japanese-file-names) in the setup guide.

### Copying large games (FTP)

Over FTP, every file costs time, so a game with thousands of small files copies slowly even when it isn't big. **For games over about 1 GB or with more than about 1,000 files, use [`make-ftp-safe-pack.bat`](make-ftp-safe-pack.bat):** it works like `make-ftp-safe.bat`, but packs the game into one `.sw2zip` file (several parts for games over 3.5 GB). Copy it straight into `games/` and press **A**: the game plays directly from that file, without unpacking. Its saves and settings go into a normal folder, `games/<Game>/`. You can still unpack it from the menu (**X**); that takes about 30 seconds per GB. Details: [Faster copying](docs/SETUP-SWITCH2.md#japanese-file-names) in the setup guide.

---

## Controls

### In the launcher

| Button | What it does |
|---|---|
| **D-Pad Up / Down, Stick, Touch** | Browse |
| **A** / tap | Start the game |
| **X** | Menu: game settings, favorite, hide, delete a game, hidden games, search, engine filter, sort, log for all games, rescan the SD card, unpack `.sw2zip` games, check for updates, exit |
| **Y** | Sort: name, last played, recently added or engine |
| **D-Pad Left / Right** | Show only one engine: MV, MZ, VX Ace / VX / XP, WOLF or 2000 / 2003 |
| **L3** (press the left stick) | Search for a game or folder name. **B** shows all games again |
| **R3** (press the right stick) | Add the game to the favorites, or remove it: favorites are at the top of the list |
| **− (Minus)** | Hide or unhide the game |
| **ZL** | Show the hidden games |
| **ZR** | Game settings: name, controls, input, display, output, log and advanced options |
| **+ (Plus)** | Back to the homebrew menu |

### In games

In most games **A** confirms, **B** cancels, **X** opens the menu, **Y** dashes and **L / R** turn pages. Touch works in games that support the mouse.

**Hold − (Minus)** to open the **Quick Menu**. A short tap of − still goes to the game. **+** on the loading screen goes back to the game list.

The Quick Menu has:
- **Display** options: screen mode and **Scaling Filter** (Sharp, Crisp, Smooth, ...)
- **Volume** of the whole game (Left / Right; A: mute), saved per game
- **Controls:** change what each button does in this game (**Controller** view), or which keyboard key it presses (**Keyboard** view; L / R switches views). **X** sets a button back to default.
- **Input:** gamepad (keyboard in WOLF games) or a mouse pointer moved by a stick or a Joy-Con, for games made for the mouse ([details](docs/SETUP-SWITCH2.md#games-made-for-the-mouse))
- **Performance HUD:** Off, Basic (FPS) or Pro (FPS, frame times, details).
- **Soft Reset**, **Return to Game Select** and **Exit**

**RPG Maker 2000 / 2003 games** run on [EasyRPG Player](https://easyrpg.org/). **+** or **−** opens its menu: video and audio settings, **button mapping**, and leaving the game. Settings you save there are kept for that game. Quitting the game goes back to the game list.

---

## Per-game settings

Press **ZR** in the launcher to change a game's name, controls, display, input, output (MV / MZ: 1080p or 720p), **Sharp Text**, log and JIT (MV / MZ). They are saved in `sw2rpgmgl.json` in the game folder, which you can also edit on a PC. 2000 / 2003 games keep their settings from EasyRPG's menu in the same file. All options: [Game settings](docs/SETUP-SWITCH2.md#game-settings) in the setup guide.

### JIT for MV / MZ

**MV and MZ games now use a JIT**: it runs their scripts as compiled code, which can make games with heavy scripts clearly faster.

It is **on by default**. It is still new. If an MV / MZ game crashes or misbehaves, turn it off for that game: press **ZR** on it, open **Advanced**, set **JIT** to **Off** and start it again. The setting stays after updates. Loading and map changes can still stutter.

---

## Problems?

- **Something goes wrong in a game:** send the log from `switch/SW2RPGMGL/log/` (`mv.log`, `mz.log`, `mkxpz.log`, `wolf.log` or `easyrpg.log`). By default it only has the summary, problems and key events. For a full log, set **Log (All Games)** in the menu (**X**), or **Log** in one game's settings (**ZR**; MV / MZ: under **Advanced**), to **Advanced** and start the game again.
- **A game is slow (MV / MZ):** set **Output** to **720p** in the game's settings (**ZR**) and compare with the HUD. This helps games that draw a lot (big pictures, many effects); for games that are slow because of their own scripts, check that the [JIT](#jit-for-mv--mz) is on.
- **An MV / MZ game crashes or misbehaves:** turn the [JIT](#jit-for-mv--mz) off for that game (**ZR** > **Advanced**) and try again.
- **A WOLF game closes right away:** it probably uses newer WOLF 3.x encryption. Unpacking the game on PC often helps.

---

## Building from source

Needs Node.js 18+ and Python 3 on Windows, and WSL2 (Ubuntu). Once, in WSL: `bash scripts/wsl-setup-and-build.sh`. It installs devkitPro, the nx.js libraries and ounce-devkit, fetches nx.js at the version our patches are made for, and builds the MV / MZ runtime.

```powershell
cd loader; npm ci; npm test; npm run build  # MV & MZ engines
```

```bash
bash scripts/wsl-build-launcher.sh          # launcher
bash scripts/wsl-build-mkxpz.sh             # VX Ace / VX / XP engine
bash scripts/wsl-build-wolf.sh              # WOLF engine
bash scripts/wsl-build-easyrpg.sh           # RPG Maker 2000 / 2003 engine (EasyRPG Player)
bash scripts/wsl-rebuild-fast.sh            # the MV / MZ runtime again, after a change in nxjs-switch2/
```

Everything is staged in `dist/sd-ready/`. The WOLF build compiles 2 files at a time, as each needs 1-2 GB of memory; set `WOLF_JOBS` to change that. The first EasyRPG build also downloads and builds the libraries it needs (EasyRPG's own build scripts; WSL needs `unzip` and `libltdl-dev`).

---

## Credits

- [nx.js](https://github.com/TooTallNate/nx.js) - JavaScript runtime used for MV & MZ
- [mkxp-z](https://github.com/mkxp-z/mkxp-z) and [mkxp-zSwitchPort](https://github.com/GQster/mkxp-zSwitchPort) by **GQster** - the base of the VX Ace / VX / XP engine
- **BrowserWoditor** by **SmokingWOLF** / SilverSecond - the WOLF RPG Editor runtime (downloaded at build time, not stored here)
- [wabt](https://github.com/WebAssembly/wabt) - `wasm2c`, used for the WOLF engine
- [EasyRPG Player](https://github.com/EasyRPG/Player) and [liblcf](https://github.com/EasyRPG/liblcf) by the **EasyRPG Team** - the RPG Maker 2000 / 2003 engine, built with EasyRPG's [buildscripts](https://github.com/EasyRPG/buildscripts)
- [kaiHEN](https://github.com/ouncebrew/kaihen), [ounce-devkit](https://github.com/ouncebrew/ounce-devkit) and [OunceVK](https://github.com/ouncebrew/ouncevk) by [ouncebrew](https://github.com/ouncebrew) - Switch 2 homebrew environment, toolchain and graphics driver
- [devkitPro](https://devkitpro.org/) - toolchain, libnx and the Switch builds of the libraries used

---

## License

**GNU General Public License v3.0** - see [LICENSE](LICENSE).

Bundled runtimes keep their own licenses (`mkxp-z`: GPL-2.0-or-later / GPL-3.0; EasyRPG Player: GPL-3.0; liblcf: MIT; `nx.js`: MIT; `wabt`: Apache-2.0; BrowserWoditor: its own distribution terms). So do the libraries and the bundled fonts (M+ 1p, Oxygen Mono and Liberation Sans: SIL Open Font License 1.1; EasyRPG's built-in Shinonome, Baekmuk, WenQuanYi and ttyp0 fonts: their own licenses).
