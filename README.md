# Workspace Layout

An Omarchy plugin that decides how each Hyprland workspace splits its screen.

Drag a divider in the panel, and the real windows move with it. Save the shape
under a name. Give it to one workspace, to one monitor or to all workspaces.
Choose which app goes in which place. A profile keeps the whole setup, and you
switch it with one click.

![The panel](screenshots/panel.png)

## Why a layout and not a resize

Hyprland 0.55 and newer can run tiling layouts that are written in Lua. This
plugin registers one for each layout that you make, and gives it to your
workspaces with workspace rules. The split belongs to the workspace, so you set
it one time. When a window closes, the other windows keep the shape. When one
more window opens, it goes where you want extra windows to go.

## Requirements

| Needs | Why |
| --- | --- |
| Omarchy 4.0.6 or newer | `omarchy-shell` loads the plugin |
| Hyprland 0.55 or newer | the Lua layouts |
| Hyprland 0.56 or newer | the swap of two workspaces, and tab groups |
| Omarchy 4.5 or newer | the overview only |

The plugin is QML, JavaScript and generated Lua. It has no compiled part, it
installs no package and it uses no network. It needs no privileged command.

Version 1.5 was tested on Hyprland 0.57.2 with an Omarchy 4.6 development
build. A test makes sure that only the overview uses types that Omarchy 4.0.6
does not have.

## Install

```bash
omarchy plugin add https://github.com/bjarneo/omarchy-workspace-layout --enable
```

Or install it from a clone:

```bash
cp -r omarchy-workspace-layout ~/.config/omarchy/plugins/bjarneo.workspace-layout
omarchy plugin enable bjarneo.workspace-layout right
omarchy restart shell
```

At the first start, the plugin adds one line to `~/.config/hypr/hyprland.lua`.
The line loads the generated layouts, and only when the file exists. Your
workspaces do not change until you pick a layout for one of them.

[docs/features.md](docs/features.md) lists everything that the plugin does.

## Use the panel

Click the icon in the bar. The icon is a small picture of the layout that the
current workspace runs. It is faint when the layout comes from Hyprland.

The panel has 4 parts, from top to bottom: the workspaces, the layouts, the
canvas and the apps.

### Workspaces

The first row shows each workspace with a picture of its layout. Click one to go
there. Right-click one for its menu:

| Entry | Result |
| --- | --- |
| `Give it back to Omarchy` | The layout, the apps and the login mark go. Omarchy decides again |
| `Use the default layout` | The workspace follows the monitor or the profile again |
| `Make a layout from its windows` | The windows on the workspace become a layout, and each app keeps its place |
| `Remove its apps` | The apps can open on any workspace again |
| `Swap with workspace` | Two workspaces trade numbers. Windows, layout, apps and login mark go along |

### Layouts

Pick who gets the layout: this workspace, all workspaces on this monitor, or all
workspaces. Then click a layout.

- `Omarchy` leaves the workspace alone. This is the start value, and `Super + L`
  works as usual.
- `Dwindle`, `Master`, `Scroll` and `Monocle` are the layouts of Hyprland.
- `Even`, `Focus`, `Main`, `Main right`, `Golden`, `Thirds`, `Wide centre`,
  `Stacked` and `Grid` come with the plugin.
- `Tabbed` puts all windows of the workspace in one tab group. See [Tabs](#tabs).
- `New` makes an even layout that you change on the canvas.
- `Capture` makes a layout from the windows on the workspace. The windows stay
  where they are, and each app keeps its place.

The line below the layouts has the name of the layout and says where it comes
from. Its buttons rename, copy or delete the layout. The first button gives the
workspace its default again.

A layout that comes with the plugin never changes. When you change one, the
workspace gets a copy with the name `Custom`, and you can rename the copy. When
you change a layout of your own, it changes on each workspace that uses it. Make
a copy first to change one workspace only.

### Canvas

The canvas shows the layout in the shape of your monitor. A place with a window
is filled, and an empty place has only a border.

| Action | Result |
| --- | --- |
| Drag a divider | The windows on the workspace move with it. The layout is saved when you let go |
| Hold `Shift` and drag | The divider does not snap to halves, thirds, quarters, fifths or the golden ratio |
| Double-click a divider | The sizes on both sides become equal |
| Click a place | The app that you add next goes in this place |
| Point at a place | Two buttons split it side by side, or top and bottom |
| Drag a place onto another | The windows and the apps trade places |
| Drag a place to an edge of another and hold | The other place is cut in two, and yours gets that half |
| Right-click a place | A menu to split it, join it, remove it, or remove its apps |

A layout can have 8 places. A column can have rows, and a row can have columns
again.

**Place numbers.** The number of a place decides which window goes there. The
first window takes place 1, and the second window takes place 2. In a new layout
the widest place has number 1, so the first window gets the most room. A place
keeps its number when you change the shape, so windows and apps do not jump.

### Extra windows and empty places

`Extra windows` decides what happens when more windows open than the layout has
places:

| Choice | With 5 windows in 3 places |
| --- | --- |
| `Stack last` | Places 1 and 2 have one window. The last place shares its room between 3 windows |
| `Stack first` | The first place shares its room between 3 windows |
| `Add places` | The layout draws 2 more places, as wide as the last one |

The canvas draws the extra windows, but the layout does not change. To keep
their places for good, click `Keep 5 places`.

`Empty places` decides what happens when fewer windows are open. With
`Stay empty`, each window keeps its size. In `Focus`, one window then stays in
the middle and does not fill the screen. With `Fill up`, the open windows share
the full screen.

### Apps

Type a name in the search field and press `Enter`. The app opens on this
workspace from now on, wherever you start it. The search finds each installed
app and each open window. If you want an app that it does not find, use the
class of its window.

To give the app a place, click the place on the canvas first. Then choose what
you mean:

- `Opens on workspace 3`: the app always opens on this workspace, in this place.
- `Wherever Focus runs`: the app takes this place on each workspace with this
  layout. The app does not move to another workspace. This is useful for a
  terminal that you open everywhere.

An app can have more than one place, and a place can have more than one app. Two
terminals can take the left place and the right place, for example. Click an app
again to take the place back.

`Open` starts each app of the workspace that has no window yet. Two switches
belong to the list:

- `Open these apps when I log in` does the same one time for each session. A
  restart of the shell does not open them again.
- `Go to the workspace when I open them` takes you there. Without it, the apps
  open in the background.

**Terminal apps.** The plugin opens an app such as `nvim` or `btop` in your
terminal, with a window class of its own. So the app can have a place like any
other app.

**Your own command.** Click `Custom` to enter a window class and a command. Two
profiles of one browser need two classes and two data directories:

```sh
omarchy-shell workspace-layout pincommand chromium-work 2 1 \
  'chromium --user-data-dir="$HOME/.local/share/chromium-work" --class=chromium-work'
omarchy-shell workspace-layout pincommand chromium-personal 5 1 \
  'chromium --user-data-dir="$HOME/.local/share/chromium-personal" --class=chromium-personal'
```

**Review.** Older versions of this plugin saved the command of an app without a
review. If the plugin cannot build such a command again from the installed app,
it does not run the command. The app shows `Review` in the list. Click it, read
the command, and then allow it or clear it.

### Tabs

`Tabbed` puts all windows of a workspace in one tab group, also the windows that
open there later. When you pick another layout, the windows stand side by side
again.

To use tabs in one part of the screen, click a place on the canvas and turn on
`Open as tabs`. The apps of that place then share one tab group. An app that you
add to the place later is one more tab. To open more than one window of an app as
tabs, click the pencil beside the app and set `Tabs`. The limit is 32.

![Two apps that share place 2 as tabs](screenshots/tabs.png)

Omarchy has the keys for tabs:

| Key | Result |
| --- | --- |
| `Super + Alt + Tab` | Go to the next tab |
| `Super + Alt + 1` to `5` | Go to a tab by its number |
| `Super + Alt + G` | Take a window out of the tabs. It stays out |
| `Super + G` | Take all tabs apart. Press it again to bring them back |

Hyprland moves a tab group as a whole. To move one window to another workspace,
take it out of the tabs first. A floating window and a locked group never become
tabs.

### Profiles

A profile keeps the layout of each workspace, the apps and the login marks. The
button at the top of the panel switches the profile, makes a new one from the
current one, or deletes one. `Restore the defaults` in the same menu deletes
your layouts and profiles. It needs a second click.

### Keyboard

| Key | Result |
| --- | --- |
| Arrow keys, or `h` `j` `k` `l` | Move through the panel. The first press starts at the current layout |
| `Enter` or `Space` | Use what is selected |
| `Delete` | Remove the selected app or layout. A layout needs a second press |
| `Tab` | Go to the next panel in the bar |
| `Esc` | Close the menu, then the panel |

## Super + L

`Super + L` belongs to Omarchy, and this plugin does not change it. When you
press it on a workspace that has a layout from this plugin, the plugin lets go of
that workspace. Pick a layout in the panel to use the plugin there again.

## Monitors and named workspaces

Omarchy gives each monitor 10 workspaces of its own. The panel on a monitor shows
the 10 workspaces of that monitor, with the numbers 1 to 10 that the bar shows.
On the command line, use the number that Hyprland has for the workspace.
`omarchy-shell workspace-layout status` prints it.

Named workspaces, for example from
[omarchy-per-monitor-workspaces](https://github.com/mmsbrggr/omarchy-per-monitor-workspaces),
are in the same row. The plugin saves them as `name:code` and follows a rename.
A named workspace gets a layout when you pick one for it, for its monitor or for
`All workspaces`. A command takes the name that the bar shows, such as
`name:code`.

![Named workspaces in the panel](screenshots/named-workspaces.png)

## Command line

Each action of the panel has a command. The commands work when the panel is
closed.

```bash
omarchy-shell workspace-layout status
omarchy-shell workspace-layout set 3 focus
omarchy-shell workspace-layout pin ghostty 3 "1,3"
omarchy-shell workspace-layout launch 3
omarchy-shell workspace-layout apply work
```

[docs/cli.md](docs/cli.md) has all commands, their output and examples.

## The overview

`omarchy-shell workspace-layout overview` shows each workspace that is in use on
one screen, with its layout and its apps. Click a card or press its number to go
there. The last card goes to a free workspace and opens the panel. `Esc` closes
the overview.

![The overview](screenshots/overview.png)

## Keys for the panel and the overview

Add this to `~/.config/hypr/bindings.lua`. Omarchy does not use these 2 keys.

```lua
o.bind("SUPER + ALT + W", "Workspace layout", "omarchy-shell workspace-layout toggle")
o.bind("SUPER + ALT + O", "Workspace overview", "omarchy-shell workspace-layout overview")
```

## Files

| Path | Content |
| --- | --- |
| `~/.config/omarchy/workspace-layout.json` | Your layouts, profiles and apps. You can edit it, and the plugin reads it again |
| `~/.config/hypr/omarchy-workspace-layout.lua` | The generated layouts and rules. Do not edit it |
| `~/.config/hypr/hyprland.lua` | One added line that loads the generated file |

The JSON file is the source of everything, and you can keep it with your
dotfiles. The plugin repairs a wrong value. If the file is not valid JSON, or has
more than 1 MiB, the plugin keeps the last good version and shows an error in the
panel. It does not change your file then. You can edit in the panel again when the
file is correct.

A layout:

```json
{
  "id": "custom-3f9a",
  "name": "Code",
  "weights": [60, 40],
  "cells": [[100], [50, { "weight": 50, "parts": [40, 60] }]],
  "numbers": [1, 2, 4, 3],
  "overflow": "last",
  "underfill": "hold"
}
```

- `weights` are the widths of the columns, in percent. With
  `"orientation": "rows"` they are the heights of the rows.
- `cells` says how each column is cut. This example has a full column, and a
  column with a top half and a bottom half. The bottom half has 2 parts.
  `"cells": [1, 2]` is a short form for equal parts.
- `"kind": "grid"` and `"kind": "tabbed"` make the other 2 kinds of layout. They
  have no sizes.
- `numbers` are the place numbers, column by column. Leave it out to start with
  the widest column. `"fill": "order"` counts from the left.
- `overflow` is `last`, `first` or `extend`. `underfill` is `hold` or `rescale`.

A profile:

```json
{
  "name": "work",
  "fallback": "hyprland",
  "assignments": { "1": "focus", "name:code": "custom-3f9a" },
  "monitors": { "DP-2": "wide-centre" },
  "autostart": ["1"],
  "followLaunch": false,
  "catches": { "custom-3f9a": { "kitty": [2] } },
  "pins": {
    "firefox": "3",
    "signal": { "workspace": "3", "slots": [2] },
    "chromium-work": {
      "workspace": "2", "slots": [1], "group": 4, "reviewed": true,
      "command": "chromium --user-data-dir=\"$HOME/.local/share/chromium-work\" --class=chromium-work"
    }
  }
}
```

- `assignments`, `monitors` and `fallback` hold the layout for a workspace, for a
  monitor and for all other workspaces. `"hyprland"` means that Omarchy decides.
- `pins` sends an app to a workspace, and `slots` lists its places. `entry` is
  the id of the desktop entry that opens the app. The plugin runs `command` only
  with `"reviewed": true`, so read a command before you copy it from someone.
  `group` is the number of windows that the app opens as tabs. Apps with a
  `group` in the same place share one tab group.
- `catches` keeps a place for an app in a layout.
- `autostart` lists the workspaces that open their apps at login.
- `"manageNamed": true` gives the `fallback` layout to named workspaces too.

To use the plugin without its icon in the bar, add `"bjarneo.workspace-layout"`
to the `plugins` list in `~/.config/omarchy/shell.json`. The layouts and the apps
then follow the JSON file. The command line and the login start need the icon.

## Remove it

```bash
omarchy plugin remove bjarneo.workspace-layout
rm ~/.config/hypr/omarchy-workspace-layout.lua
```

Then delete the line with `omarchy-workspace-layout.lua` from
`~/.config/hypr/hyprland.lua`. The line does nothing when the file is gone.

## Known limits

- **A resize with the mouse does not change the layout.** Hyprland does not tell
  a Lua layout about it. Drag the divider in the panel.
- **A swap needs two workspace numbers.** Named workspaces cannot trade places.
- **Special workspaces stay as they are.** The plugin does not manage
  `special:scratchpad` and other special workspaces.
- **A capture has 8 places and 3 levels of cuts.** `Dwindle` with 5 or more
  windows cuts deeper. The last windows then stand next to each other, and each
  of them keeps its area.
- **An app moves when its window opens.** When you add an app, its open windows
  move one time. After that, a window that you move stays where you put it.

## Development

```bash
node --test tests/model.test.js
/usr/lib/qt6/bin/qmllint -I /usr/share/omarchy/shell *.qml
omarchy plugin validate .
```

`Model.js` holds the geometry, the document and the Lua generator, without QML.
The geometry exists in JavaScript for the canvas and in Lua for Hyprland. The
tests run both and compare each rectangle.

[docs/development.md](docs/development.md) explains how the parts fit together
and what to know about Hyprland before you change them.

## License

MIT. See [LICENSE](LICENSE).
