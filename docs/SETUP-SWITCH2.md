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
    ├── My 2000 Game/
    ├── My MV Game/
    ├── My MZ Game/
    ├── My VX Ace Game/
    └── My WOLF Game/
```

You don't need to change anything in the game folders (only non-ASCII file names need converting, see below). The launcher finds out by itself which engine a game needs (RPG Maker 2000 / 2003, XP / VX / VX Ace, MV, MZ or WOLF RPG Editor).

> **VX Ace games only:** if a game shows **RPG Maker VX Ace RTP missing** (or complains about missing graphics or sounds), it needs the free RPG Maker VX Ace **RTP**. Download it on a PC from [rpgmakerweb.com/run-time-package](https://www.rpgmakerweb.com/run-time-package) and run its installer. Then copy the `Audio`, `Fonts` and `Graphics` folders from the folder it installed to (usually `C:\Program Files (x86)\Common Files\Enterbrain\RGSS3\RPGVXAce`) into `switch/SW2RPGMGL/RPGVXAce/`.
>
> **2000 / 2003 games:** if graphics or sounds are missing, the game needs the RPG Maker 2000 or 2003 **RTP**. Copy its folders (`Backdrop`, `CharSet`, `Music`, `Sound`, ...) into `switch/SW2RPGMGL/RPG2000/` or `RPG2003/`.

> **Japanese file names? Convert the game first**, see [Japanese file names](#japanese-file-names) below.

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
| **+ (Plus)** | Back to hbmenu |

Want a different icon for a game? Put an `icon.png` in the game folder (for MV / MZ: `www/icon/icon.png`) and choose **Rescan SD Card** in the menu (**X**). Rescan there after adding games too.

---

## In a game

In most games **A** confirms, **B** cancels, **X** opens the menu, **Y** dashes and **L / R** turn pages.

**+** on the loading screen goes back to the game list.

**Hold − (Minus)** for half a second to open the **Quick Menu** (a short tap still goes to the game):

- **Display** options: screen mode, scaling filter
- **Volume** of the whole game, 0 to 100 % (Left / Right; A: mute). Saved per game; the game's own volume settings stay as they are
- **Controls:** change what each button does in this game (**Controller** view), or which keyboard key it presses (**Keyboard** view; switch views with **L / R**). **X** sets a button back to default. The short tap of − can be changed too
- **Input:** gamepad (keyboard in WOLF games) or a mouse pointer moved by a stick or a Joy-Con
- **Performance HUD:** Off, Basic (FPS) or Pro (more details)
- **Soft Reset**, **Return to Game Select** and **Exit**

WOLF games can switch between keyboard and gamepad input there. Try it if a WOLF game doesn't react to the buttons as expected.

**RPG Maker 2000 / 2003 games** (EasyRPG Player) have their own menu instead: press **+** or **−**. It has the video and audio settings and the **button mapping**; what you save there is kept for that game.

### Games made for the mouse

Set **Input** to **Mouse (Right Stick)** or **Mouse (Left Stick)** (Quick Menu, or **ZR** on the game list) and a stick moves a mouse pointer. With **Mouse (Joy-Con)**, a Joy-Con 2 is the mouse: put it on a table with its sensor side down and move it.

| | Mouse (Right Stick) | Mouse (Left Stick) | Mouse (Joy-Con) |
|---|---|---|---|
| Move the pointer | Right stick | Left stick (the D-Pad still walks) | Move a Joy-Con, sensor side down on a table (or a USB mouse) |
| Left click | **R** | **L** | **L** or **R** |
| Right click | **ZL** | **ZR** | **ZL** or **ZR** |
| Normal / precise speed | **ZR** | **ZL** | - |
| Show / hide the pointer | **R3** (press the stick) | **L3** (press the stick) | **L3** or **R3** |

Touch and the other buttons still work. If the game draws its own pointer, hide the extra one with R3 / L3, or set **Mouse Pointer** to **Hidden** in the game's settings. In WOLF games the mouse modes also hide the gamepad from the game, so games that complain about controllers don't. The Joy-Con only moves the pointer while its sensor lies on a surface.

---

## Game settings

Press **ZR** in the launcher to change a game's settings. They apply from the next start of the game:

- **Name** and **Controls**
- **Scaling Filter** and other display options (VX Ace / VX / XP and WOLF default to **Sharp**, which keeps pixels crisp without uneven sizes; VX Ace / VX / XP also offer Bicubic, Lanczos3 and xBRZ)
- **Output** (MV / MZ): 1080p (default) or 720p for slow games
- **Sharp Text** (MV / MZ: on by default; VX Ace / VX / XP: off by default): text is drawn at twice the resolution, so it stays sharp on the big screen
- **Input** (MV / MZ / WOLF): gamepad (WOLF: keyboard or gamepad) or **Mouse (Right Stick)** / **Mouse (Left Stick)** / **Mouse (Joy-Con)**, see [Games made for the mouse](#games-made-for-the-mouse)
- **Mouse Pointer**: Shown (default) or Hidden, for games that draw their own
- **Start As** (MV / MZ, only for games with several `Game*.exe` files): the exe the game thinks it was started with. Some games pick their language that way (for example `Game_E.exe` for English)
- **Log**: Default (the menu's **Log (All Games)**, Basic unless changed), Basic or Advanced
- **Advanced** (MV / MZ): options that are rarely needed:
  - **JIT**: on by default. Turn it off when a game crashes or misbehaves
  - **Mouse Pointer**, **Start As** and **Log** (see above)
  - **Audio Format** and **Fast Menu** (MV only), **Live2D / Spine Animation** (MZ: Spine only)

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
  "volume": 70,
  "log": "advanced",
  "jit": "off",
  "skipPlugins": ["SomeBrokenPCPlugin.js"]
}
```

`skipPlugins` (MV / MZ) turns off PC-only plugins that break a game. `log` is `basic` or `advanced`; without it, the game uses **Log (All Games)** from the menu (**X**), kept as `log` in `switch/SW2RPGMGL/sw2rpgmgl.json`. `input` is `mouse` (right stick), `mouse-left`, `mouse-joycon` or `gamepad`; WOLF games also take `keyboard` (their default). `volume` is 0 to 100 (not for 2000 / 2003). For MV / MZ, `displayMode` is the screen mode (`fit`, `pixel` or `stretch`).

More options of the **Advanced** page: `audioFormat` (MV: `auto`, `ogg` or `m4a`), `fastMenu` (MV: `true` / `false`) and `live2dUpdateRate` (`auto`, `half` or `full`: how often Live2D (MV) and Spine (MV / MZ) characters are animated; `auto` uses every other frame when they are slow, `full` always every frame). One option is only in the file: `nativeScripts` (MV / MZ: `false` loads the game's scripts the older, slower way, for a game that only works like that).

For 2000 / 2003 games only **Name** is in the launcher; their other settings are made in EasyRPG's menu (**+** / **−**) and saved under `"easyrpg"` in the same file.

MV / MZ games with big plugins also get a `sw2rpgmgl-cache` folder next to `sw2rpgmgl.json`: plugins already prepared for the Switch, so the next start is faster. It can be deleted at any time and is rebuilt after a game or SW2RPGMGL update.

---

## Saves

Saves are kept inside each game's folder, in the same format as on PC, so you can move them back and forth:

| Engine | Save location |
|---|---|
| 2000 / 2003 | `<game>/` (`Save*.lsd`) |
| MV / MZ | `<game>/save/` |
| VX Ace / VX / XP | `<game>/` (`Save*.rvdata2` and similar) |
| WOLF RPG Editor | `<game>/Save/` |

For a game played from a `.sw2zip`, `<game>` is the folder `games/<Game>/` that the launcher makes next to the archive.

---

## Japanese file names

The Switch doesn't handle file or folder names with Japanese (or other non-ASCII) characters well: such files may not show up, copy or delete. **Convert those games before copying them to the Switch.** If you're not sure, convert anyway: a game without such names just comes out as a smaller copy (see below).

**On Windows:**

1. Download [`make-ftp-safe.bat`](../make-ftp-safe.bat) from this repository and save it anywhere.
2. Drag the game folder onto it (several folders at once work too). A window shows the progress; press any key to close it.
3. A `switch-safe` folder appears next to the game. Copy the game folder from there into `switch/SW2RPGMGL/games/`.

**On Linux:**

1. Download [`make-ftp-safe.sh`](../make-ftp-safe.sh).
2. Run `bash make-ftp-safe.sh "/path/to/My Game"` (several folders work too).
3. Copy the game folder from the new `switch-safe` folder into `switch/SW2RPGMGL/games/`.

Your original game folder isn't changed. The renamed files are listed in `_jp_map.txt` in the copy, so the game still finds them. The copy's folder (and archive) name keeps only letters, digits, spaces and `- _ . ( ) [ ] + ,`: other marks such as `'` or `&` are left out, since some FTP programs mishandle them (`Mia's Game` becomes `Mias Game`). To convert a game again, delete its copy in `switch-safe` first.

**Faster copying (packed games):** a game with thousands of small files takes ages over FTP. Use the pack version for games over about 1 GB or with more than about 1,000 files. [`make-ftp-safe-pack.bat`](../make-ftp-safe-pack.bat) works like `make-ftp-safe.bat` (drag game folders onto it), but packs each Switch-safe copy into one file: `<Game>.sw2zip` (games over 3.5 GB as `<Game>.part1.sw2zip`, `.part2.sw2zip`, ...). Copy those files straight into `switch/SW2RPGMGL/games/` (next to the game folders, not into one). They show up in the list like any other game, and **A** plays them straight from the archive: nothing is unpacked, and no extra space is needed.

- **Saves and settings** go into a normal folder, `games/<Game>/` (with a small marker file, `.sw2zip`; leave it there). To bring your PC saves along, start the game once, then copy them into that folder, to the same place as on the PC.
- **Updating a game:** replace the `.sw2zip` with a newer one of the same name. The saves stay. Files the game changed itself also stay as they are in `games/<Game>/`.
- **Normal folder and archive with the same name:** the normal folder is used and the archive is ignored.
- **Only archives from `make-ftp-safe-pack.bat`** play directly (the files in them are not compressed). Others get a **PACKED** badge and have to be unpacked: **A** does it.

**Unpacking:** choose **Unpack This Game** or **Unpack All Packed Games** in the menu (**X**). Saves and settings are taken along. A game needs about twice its size on the SD card while it's unpacked (more for games with very many small files: each file takes up at least one storage block); its archive is deleted as soon as that game is unpacked. The launcher checks the free space before each game and stops when less than 256 MB would be left, so the SD card never fills up completely. If unpacking is cancelled, fails or stops for lack of space, the archive stays and nothing is half done.

**Deleting a game (menu, X):** the launcher asks whether to keep the saves. **X** deletes the game but leaves its saves and settings in `games/<Game>/`; **Y** deletes everything. Copy the game back later under the same name (as a folder or as a `.sw2zip`) and it finds its saves again.

**Hidden files:** files and folders whose names start with `.` (such as `.git`, `.gitignore` or `.DS_Store`) cause problems on the Switch too. They are never game data, so they're always left out of the copy. If you copy a game without converting it, delete them first.

**Smaller copies:** MV and MZ games bring their own browser for Windows, usually 100-250 MB per game. The Switch doesn't use it, so it's left out of the copy. The copy therefore doesn't start on a PC; keep the original for that. To keep these files anyway, run `make-ftp-safe.bat /all "C:\path\to\My Game"` or `bash make-ftp-safe.sh --all "/path/to/My Game"`.

---

## Something's not working?

- **A game doesn't show up:** make sure you copied the game's whole folder (not just the `.exe`) straight into `games/`, not inside an extra folder. Then choose **Rescan SD Card** in the menu (**X**). A game with an **N/A** badge was found but can't run here (for example, an NW.js game whose code ships compiled in `game.bin`).
- **The buttons do the wrong thing:** change them with **Controls** in the Quick Menu, or **ZR** on the game list.
- **A game only works with a mouse:** set **Input** to one of the mouse modes (see above).
- **A game is slow (MV / MZ):** set **Output** to **720p** in the game's settings (**ZR** on the game list). This helps games that draw a lot; games that are slow because of their own scripts don't get faster from it: for those, see the JIT (next point).
- **An MV / MZ game crashes, misbehaves or is slow because of its scripts:** MV and MZ games now use a JIT, which runs their scripts as compiled code. It is on by default and still new (about 40 games tested so far). If a game crashes or misbehaves, set **JIT** to **Off** in its settings (**ZR** on the game list, then **Advanced**) and start it again; if a game is slow, check that it is **On**. Loading and map changes can still stutter. The setting is kept as `jit` (`on` / `off`) in the game's `sw2rpgmgl.json` and stays after updates. In applet mode, or with a kaiHEN version without JIT support, games run without it.
- **A game crashes or closes:** a WOLF game shows the reason on screen, and if the WOLF engine itself crashes, the launcher says so at its next start (details in `crash.log`). For more, look in `switch/SW2RPGMGL/log/` on the SD card. `mv.log` is RPG Maker MV, `mz.log` is MZ, `mkxpz.log` is VX Ace / VX / XP, `wolf.log` is WOLF RPG Editor, `easyrpg.log` is 2000 / 2003 and `launcher.log` is the game list. Include the matching log when you report a problem. For a full log, set **Log (All Games)** in the menu (**X**), or **Log** in one game's settings, to **Advanced** and start the game again.
- **A downloaded `.zip` doesn't show up:** the launcher only plays normal folders and `.sw2zip` files. Unpack the `.zip` on the PC first, then copy the folder or pack it with `make-ftp-safe-pack.bat`.
- **A WOLF game closes right away:** it probably uses newer WOLF 3.x encryption. Unpacking the game on PC often helps.

Compatibility is still a work in progress, so some games may have glitches, run slowly, or not start at all.
