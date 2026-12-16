# Setting up SW2RPGMGL on your Switch 2

This guide gets you from zero to playing your PC RPG Maker or WOLF RPG Editor games on a Switch 2, in about 10 minutes.

---

## What you need

- A **Switch 2 that can run homebrew** using [kaiHEN](https://github.com/ouncebrew/kaihen), with **hbmenu** working. (Setting that up is outside this guide; follow the kaiHEN instructions first.)
- The Switch 2's **SD card** and a way to connect it to your PC (card reader), or an FTP app on the Switch.
- The **SW2RPGMGL files**: download the latest version from the [Releases page](https://github.com/TEXI0N/SW2RPGMGL/releases) and unzip it.
- The **PC versions** of the games you want to play.

---

## Step 1 - Copy SW2RPGMGL to the SD card

1. Put the SD card in your PC.
2. From the download, copy the **`switch`** folder to the **top level** of the SD card. If a `switch` folder already exists, let your PC merge them.

You should now have this on the SD card:

```text
switch/
└── SW2RPGMGL/
    ├── SW2RPGMGL.nro
    ├── engines/
    └── games/        ← your games go here
```

## Step 2 - Add your games

Copy each game's **whole folder** (the folder that contains its `Game.exe`) into `switch/SW2RPGMGL/games/`. One folder per game:

```text
switch/SW2RPGMGL/games/
    ├── My MV Game/
    ├── My MZ Game/
    ├── My VX Ace Game/
    └── My WOLF Game/
```

You don't need to change anything in the game folders (only non-ASCII file names need converting, see below). The launcher finds out by itself which engine a game needs (RPG Maker MV, MZ, VX Ace / VX / XP or WOLF RPG Editor).

> **VX Ace games only:** if a game shows **RPG Maker VX Ace RTP missing** (or complains about missing graphics or sounds), it needs the free RPG Maker VX Ace **RTP**. Download it on a PC from [rpgmakerweb.com/run-time-package](https://www.rpgmakerweb.com/run-time-package) and run its installer. Then copy the `Audio`, `Fonts` and `Graphics` folders from the folder it installed to (usually `C:\Program Files (x86)\Common Files\Enterbrain\RGSS3\RPGVXAce`) into `switch/SW2RPGMGL/RPGVXAce/`.

> **Japanese file names? Convert the game first.** The Switch doesn't handle file or folder names with Japanese (or other non-ASCII) characters well: they may not show up, copy or delete. On Windows, drag the game folder onto `make-ftp-safe.bat`; on Linux, run `bash make-ftp-safe.sh "/path/to/My Game"`. Then copy the game from the new `switch-safe` folder next to it, instead of the original. Your original folder isn't changed. The copy is also smaller: files only Windows needs are left out, so it doesn't start on a PC. Step by step: [Japanese file names](../README.md#japanese-file-names) in the README.

## Step 3 - Play

1. Put the SD card back into the Switch 2.
2. Start **hbmenu** through kaiHEN.
3. Open **SW2RPGMGL**.
4. Pick a game with the D-Pad or touchscreen and press **A**.

The first start of a big game can take a little while; a loading screen shows the progress.

**New versions:** if the Switch is online, the launcher tells you when a new version is out. Press **A** to download and install it (your games and saves stay as they are), or **B** for later.

---

## The game list

| Button | What it does |
|---|---|
| **D-Pad / Stick / Touch** | Browse |
| **A** / tap | Start the game |
| **X** | Menu: game settings, hide, hidden games, sort, rescan the SD card, check for updates, exit |
| **Y** | Sort: name, last played, recently added or engine |
| **− (Minus)** | Hide or unhide the game |
| **ZL** | Show the hidden games |
| **ZR** | Game settings: name, controls, input, display, output and log |
| **+ (Plus)** | Back to hbmenu |

Want a different icon for a game? Put an `icon.png` in the game folder (for MV / MZ: `www/icon/icon.png`) and choose **Rescan SD Card** in the menu (**X**). Rescan there after adding games too.

---

## In a game

In most games **A** confirms, **B** cancels, **X** opens the menu, **Y** dashes and **L / R** turn pages.

**+** on the loading screen goes back to the game list.

**Hold − (Minus)** for half a second to open the **Quick Menu** (a short tap still goes to the game):

- **Display** options: screen mode, scaling filter
- **Controls:** change what each button does in this game (**Controller** view), or which keyboard key it presses (**Keyboard** view; switch views with **L / R**). **X** sets a button back to default. The short tap of − can be changed too
- **Input:** gamepad (keyboard in WOLF games) or a mouse pointer moved by a stick or a Joy-Con
- **Performance HUD:** Off, Basic (FPS) or Pro (more details)
- **Soft Reset**, **Return to Game Select** and **Exit**

WOLF games can switch between keyboard and gamepad input there. Try it if a WOLF game doesn't react to the buttons as expected.

### Games made for the mouse

Set **Input** to **Mouse (Right Stick)** or **Mouse (Left Stick)** (Quick Menu, or **ZR** on the game list) and a stick moves a mouse pointer. With **Mouse (Joy-Con)**, a Joy-Con 2 is the mouse: put it on a table with its sensor side down and move it.

| | Mouse (Right Stick) | Mouse (Left Stick) | Mouse (Joy-Con) |
|---|---|---|---|
| Move the pointer | Right stick | Left stick (the D-Pad still walks) | Move a Joy-Con, sensor side down on a table (or a USB mouse) |
| Left click | **R** | **L** | **L** or **R** |
| Right click | **ZL** | **ZR** | **ZL** or **ZR** |
| Normal / precise speed | **ZR** | **ZL** | - |
| Show / hide the pointer | **R3** (press the stick) | **L3** (press the stick) | **L3** or **R3** |

Touch still works too. If the game draws its own pointer, hide the extra one with R3 / L3, or set **Mouse Pointer** to **Hidden** in the game's settings.

---

## Saves

Saves are kept inside each game's folder, in the same format as on PC, so you can move them back and forth:

| Engine | Save location |
|---|---|
| MV / MZ | `<game>/save/` |
| VX Ace / VX / XP | `<game>/` (`Save*.rvdata2` and similar) |
| WOLF RPG Editor | `<game>/Save/` |

---

## Something's not working?

- **A game doesn't show up:** make sure you copied the game's whole folder (not just the `.exe`) straight into `games/`, not inside an extra folder. Then choose **Rescan SD Card** in the menu (**X**).
- **The buttons do the wrong thing:** change them with **Controls** in the Quick Menu, or **ZR** on the game list.
- **A game only works with a mouse:** set **Input** to one of the mouse modes (see above).
- **A game is slow (MV / MZ):** set **Output** to **720p** in the game's settings (**ZR** on the game list). This helps games that draw a lot; games that are slow because of their own scripts don't get faster.
- **A game crashes or closes:** look in `switch/SW2RPGMGL/log/` on the SD card. `mv.log` is RPG Maker MV, `mz.log` is MZ, `mkxpz.log` is VX Ace / VX / XP, `wolf.log` is WOLF RPG Editor and `launcher.log` is the game list. Include the matching log when you report a problem.

Compatibility is still a work in progress, so some games may have glitches, run slowly, or not start at all.
