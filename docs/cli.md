# Command line

Each action of the panel has a command. The panel does not have to be open, so
the commands work in a script, for a key or in a terminal:

```bash
omarchy-shell workspace-layout <command> [arguments]
```

No command depends on what the panel shows. Each one takes the workspace, the
app or the layout that it works on.

**Give each argument.** The shell counts the arguments before the command runs.
So `pin` always needs 3 of them. Use `""` when an app can go in any place.

A workspace is a number such as `9`, or a name such as `name:code`. Use the name
that the bar shows, and quotes for a name with a space. Special workspaces do not
work here. When Omarchy gives
each monitor its own 10 workspaces, use the number that Hyprland has. Workspace 1
on the second monitor is `11`, for example. `status` and `json` show the numbers.

```bash
omarchy-shell workspace-layout workspace name:code
omarchy-shell workspace-layout set name:code golden
```

## Read

### `status`

Prints one line for each workspace that has a layout or an app from this plugin.
The workspace in view is in the list too, with a `*`.

```
$ omarchy-shell workspace-layout status
* workspace 2 · Omarchy layout · from Omarchy · profile default
  workspace 9 · Even (50 / 50×2) · from workspace · profile default · apps Foot@1,2,3
  workspace 10 · Main right (40 / 60) · from profile default · profile default · apps Signal
```

`from` says who gave the layout: the workspace itself, the monitor, the default
of the profile, or Omarchy. `Foot@1,2,3` is an app with its places. `caught`
shows an app that the layout keeps a place for. `opens at login` shows that the
workspace opens its apps at login.

### `workspace <n>`

Prints the same line for one workspace.

```
$ omarchy-shell workspace-layout workspace 9
workspace 9 · Even (50 / 50×2) · from workspace · profile default · apps Foot@1,2,3
```

### `json`

Prints everything as JSON, with the layout that each workspace has now. The
config file does not say that, because a monitor can have a default of its own.

```bash
omarchy-shell workspace-layout json | jq '.workspaces[] | select(.managed)'
```

```jsonc
{
  "profile": "default",
  "profiles": ["default", "work"],
  "fallback": "hyprland",
  "monitors": { "DP-2": "wide-centre" },
  "workspaces": [
    { "workspace": 9, "monitor": "eDP-1", "layout": "even", "name": "Even",
      "managed": true, "builtin": false, "places": 3, "autostart": true }
  ],
  "layouts": [
    { "id": "even", "name": "Even", "kind": "ratio", "orientation": "columns",
      "weights": [50, 50], "cells": [[100], [50, 50]], "numbers": [1, 2, 3], "places": 3,
      "catches": [{ "match": "kitty", "slots": [2], "name": "Kitty" }] }
  ],
  "pins": [
    { "match": "foot", "workspace": "9", "slots": [1, 2, 3], "name": "Foot" }
  ]
}
```

`workspace` is a number for a numbered workspace and text such as `"name:code"`
for a named one. `slots` are the numbers of the places.

### `profiles` and `layouts`

```
$ omarchy-shell workspace-layout profiles
* default
  work

$ omarchy-shell workspace-layout layouts
hyprland	Omarchy	Omarchy decides
dwindle	Dwindle	Hyprland
even	Even	50 / 50×2
focus	Focus	25 / 50 / 25
```

`layouts` prints the id, the name and the sizes, with a tab between them. `×2`
means that a column holds 2 windows.

## Change

### `apply <profile>`

Switches the profile. Each workspace gets its layout from the new profile.

```
$ omarchy-shell workspace-layout apply work
profile work
```

### `set <workspace> <layout>`

Gives a layout to one workspace. Use the id from `layouts`.

```
$ omarchy-shell workspace-layout set 3 wide-centre
workspace 3 uses wide-centre
```

`dwindle`, `master`, `scrolling` and `monocle` are the layouts of Hyprland.
`hyprland` leaves the workspace to Omarchy. `tabbed` puts all windows of the
workspace in one tab group. The [README](../README.md#tabs) has the keys for the
tabs.

### `reset <workspace>`

Gives one workspace back to Omarchy. Its layout, its apps and its login mark go.
The other workspaces keep theirs.

```
$ omarchy-shell workspace-layout reset 3
workspace 3 handed back to Omarchy
```

The workspace gets the layout of Omarchy at once. If Omarchy floats the
workspace, its windows float again.

### `swap <a> <b>`

Two workspaces trade numbers. The windows, the layout, the apps and the login
mark go along. One of the two can be a workspace that does not exist yet.

```
$ omarchy-shell workspace-layout swap 2 7
swapping workspace 2 and workspace 7
```

The same command again puts everything back. It needs Hyprland 0.56 or newer and
two numbers, not names. The answer comes before Hyprland is ready. When Hyprland
refuses the swap, the shell writes that to its log, and your config file does not
change. The Super+L files of Omarchy for the two numbers go away, because they
name the old layouts.

### `pin <app> <workspace> <places>`

Opens an app on a workspace, and in the places that you name. `<app>` is the
class of the window. `hyprctl clients | grep class` prints the classes.

```
$ omarchy-shell workspace-layout pin ghostty 3 "1,3"
ghostty opens on workspace 3 in place 1, 3

$ omarchy-shell workspace-layout pin signal 9 ""
signal opens on workspace 9
```

The open windows of the app move to the workspace one time. After that, a window
that you move stays where you put it.

To match more than one class, use a regular expression that starts with `^`, such
as `"^(firefox|chromium)$"`.

### `pincommand <app> <workspace> <places> <command>`

Does the same, and saves the command that opens the app. The command has to open
a window with the class `<app>`. Put the command in quotes.

```sh
omarchy-shell workspace-layout pincommand chromium-work 2 1 \
  'chromium --user-data-dir="$HOME/.local/share/chromium-work" --class=chromium-work'
```

The shell runs this command as you wrote it. It can have 4096 characters. An
empty command, `""`, means that the launcher of the installed app opens it.

### `group <app> <workspace> <count>`

Opens an app as tabs in its first place. The count is 1 to 32 windows. With `0`,
the app uses separate windows again, and its open windows leave the tabs.

```
$ omarchy-shell workspace-layout group chromium-work 2 4
chromium-work opens 4 windows as tabs

$ omarchy-shell workspace-layout group chromium-work 2 0
chromium-work uses separate windows
```

Apps with tabs in the same place share one tab group. This example puts two apps
in place 2 of workspace 3:

```sh
omarchy-shell workspace-layout pin chromium 3 2
omarchy-shell workspace-layout pin obsidian 3 2
omarchy-shell workspace-layout group chromium 3 1
omarchy-shell workspace-layout group obsidian 3 1
```

It needs Hyprland 0.56 or newer.

### `unpin <app>`

```
$ omarchy-shell workspace-layout unpin ghostty
ghostty released
```

### `catchapp <layout> <app> <places>`

Keeps a place for an app in a layout, on each workspace that uses the layout. The
app opens where you are and takes that place. `pin` says on which workspace an
app opens, and `catchapp` says in which place.

```
$ omarchy-shell workspace-layout catchapp custom-3f9a kitty 2
Custom keeps place 2 for kitty

$ omarchy-shell workspace-layout catchapp custom-3f9a kitty ""
Custom no longer keeps a place for kitty
```

When both exist for an app, `pin` wins on its workspace. The layouts of Hyprland
have no places, so they cannot keep one.

### `capture <workspace>`

Makes a layout from the windows on a workspace and gives it to that workspace.
The windows stay where they are, and each app keeps its place. A tab group is one
place, and its apps open as tabs there again.

```
$ omarchy-shell workspace-layout capture 9
captured workspace 9
```

### `launch <workspace>`

Opens each app of the workspace that has no window there yet. An app with 3
places gets 3 windows.

```
$ omarchy-shell workspace-layout launch 9
start requested for workspace 9
```

The answer comes before the apps open. An app without a launcher and without a
command does not open. The plugin also does not run a command that an older
version saved without a review. It prints that command, so that you can look at
it:

```
$ omarchy-shell workspace-layout launch 9
start requested for workspace 9
review the launch command of chromium: chromium https://example.com
```

Open the panel and click `Review` beside the app, or save the command again with
`pincommand`.

The apps open in the background. When the switch `Go to the workspace when I open
them` is on in the panel, the command goes to the workspace one time.

The panel can do this at each login. If you want to do it from Hyprland, wait
until the shell runs:

```lua
-- ~/.config/hypr/autostart.lua
o.exec_on_start("sleep 5; omarchy-shell workspace-layout launch 1")
```

## The panel

```bash
omarchy-shell workspace-layout toggle   # or open, close, show, hide
```

`close` and `hide` close the overview too. Add a key for the panel in
`~/.config/hypr/bindings.lua`:

```lua
o.bind("SUPER + ALT + W", "Workspace layout", "omarchy-shell workspace-layout toggle")
```

Omarchy uses `SUPER + ALT + L` for "Cycle workspace layout back". It does not use
the keys on this page.

## The overview

```bash
omarchy-shell workspace-layout overview
```

The overview shows each workspace that has a window, and the workspace in view.
Each card shows the layout, its name and the open apps. The same command closes
it.

It needs Omarchy 4.5 or newer. An older Omarchy prints `Cannot load the overview.
It needs Omarchy 4.5 or later.`, and the panel works as before.

| Input | Result |
| --- | --- |
| Click a card, or select it and press `Enter` or `Space` | Go to that workspace |
| Arrow keys, `Tab`, `Home`, `End` | Move to another card |
| `1` to `9`, `0` | Go to workspace 1 to 9, or to 10 |
| The last card, `New workspace` | Go to the lowest free number and open the panel |
| `Esc`, or a click beside the cards | Close the overview |

```lua
o.bind("SUPER + ALT + O", "Workspace overview", "omarchy-shell workspace-layout overview")
```

## A key for each layout

This example for `~/.config/hypr/bindings.lua` uses a submap of Hyprland. Press
`SUPER + ALT + P`, and then `D`, `G` or `S`.

```lua
local function choose_layout(layout)
  local workspace = hl.get_active_workspace()
  hl.dispatch(hl.dsp.submap("reset"))
  if not workspace then return end
  local key = workspace.config_name
  local quoted = "'" .. key:gsub("'", "'\\''") .. "'"
  hl.exec_cmd("omarchy-shell workspace-layout set " .. quoted .. " " .. layout)
end

hl.bind("SUPER + ALT + P", hl.dsp.submap("workspace-layout"))
hl.define_submap("workspace-layout", function()
  hl.bind("D", function() choose_layout("dwindle") end)
  hl.bind("G", function() choose_layout("golden") end)
  hl.bind("S", function() choose_layout("scrolling") end)
  hl.bind("Escape", hl.dsp.submap("reset"))
end)
```

## A script for your desk

```bash
#!/bin/bash
wsl() { omarchy-shell workspace-layout "$@"; }

wsl apply work
wsl set 1 wide-centre
wsl pin chromium 1 "1"
wsl pin ghostty 2 "1,2"
wsl launch 1
wsl launch 2
```
