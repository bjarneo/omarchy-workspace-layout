# Features

## Version 1.5.3

- The windows also follow the first drag on a layout that comes with the plugin.
  Before, they moved only after you let go.
- The pointer stays where it is when you drag a place onto another. Before, it
  jumped to the window that moved.

## Version 1.5.2

- The limit for a file also holds when the file changes while the plugin reads it.

## Version 1.5.1

- The plugin has a limit for each file and each reply that it reads. A large file
  can no longer fill the memory of the shell or of Hyprland.
- An edit in the panel no longer replaces a config file that the plugin cannot
  read. Before, a typing error in a hand edit could cost you the edit.
- A drag that starts right after a click keeps its result. Before, the save of the
  click could undo it.

## Version 1.5

**What is new**

- The panel has a new design. The workspaces, the layouts, the canvas and the
  apps are one page from top to bottom, and each control has a clear name.
- The full panel works with the arrow keys, `Enter`, `Delete` and `Esc`.
- A window keeps its place when you change the shape. Before, a divider that
  passed the middle made two windows trade sides.
- A split cuts only the place that you point at. Before, it could cut the full
  column and move other apps.
- Drag a place onto another, and the two windows trade places. Before, this
  moved only apps with a fixed place.
- `Capture` keeps each window where it is, also when the windows are in
  `Dwindle`. Before, it could read only columns with rows in them.
- `Tabbed` puts all windows of a workspace in one tab group, also the windows
  that open there later.
- `Open as tabs` does the same for the apps of one place.
- `Monocle`, the fourth layout of Hyprland, is in the list.
- `Omarchy` is a layout in the list. It means that the plugin leaves the
  workspace alone.

**What changes for you**

- A workspace without a layout from you gets no rule from the plugin. Older
  versions gave it `dwindle`, and that replaced the default layout of Omarchy.
- `Super + L` always wins. The plugin lets go of the workspace, and you can pick
  a layout in the panel again.
- Older versions saved the command of an app without a review. The plugin builds
  the command again from the installed app. If it cannot do that, it asks you to
  read the command before it runs.
- The config file has version 2. The plugin converts an older file.

**What is corrected**

- Hyprland 0.57 gives a named workspace no id. That stopped each layout change
  while such a workspace was open.
- The commands take a named workspace by the name that the bar shows, also after
  a rename.
- The panel shows the 10 workspaces of its own monitor when Omarchy gives each
  monitor 10 of them.
- Several copies of the plugin no longer send the same change to Hyprland. With 2
  monitors, an old layout could come back.
- A workspace that you give back to Omarchy gets the layout from `Super + L` at
  once. If Omarchy floats the workspace, its windows float again.
- An app that has a place opens there, also when a tab group has the focus. A tab
  group keeps its place when another tab comes to the front.
- An app that gets another workspace no longer takes the other tabs along.
- The panel keeps the keyboard when a layout changes. Before, the text that you
  typed next went to a window.
- A restart of the shell no longer leaves an `inotifywait` process behind.
- The text of a flat place on the canvas no longer runs over its edge.
- The plugin tries again when it cannot save the config file.

## Version 1.4

- Show every workspace in use on one screen with `overview`. Each card shows
  the layout and the apps. Click a card or press its number to go there.
- Start a new workspace from the overview. The panel opens on it to pick a
  layout, and nothing changes until you pick one.
- Open the panel on the focused monitor when a key or a script asks for it.
- Answer the command line from one copy of the panel on Omarchy 4.5.
- Read the palette correctly on Qt 6.12.

## Version 1.3

- Swap numbered workspaces with their windows, layouts, apps and login marks.
- Follow a launch from the panel or the command line one time.
- Edit the window class and the command of an app in the panel.
- Restore a tab group, and capture each group as one place.
- Follow a workspace that gets a new name, in all profiles.
- Keep the last good config when a read fails.
- Lay the windows out again after a Hyprland reload.

## Everything the plugin does

**Layouts**

- Decide how a workspace splits its screen: drag a divider, and the windows move.
- Use columns, rows or a grid, with up to 8 places.
- Put all windows of a workspace in one tab group.
- Cut a column into rows, and a row into columns again.
- Snap to halves, thirds, quarters, fifths and the golden ratio. Hold `Shift` for
  any size.
- Save a shape under a name and use it on more than one workspace.
- Keep the layouts that come with the plugin. A change makes a copy.
- Make a layout from the windows that are open now.
- Decide where extra windows go, and what happens to empty places.

**Workspaces**

- Give a layout to one workspace, to one monitor or to all workspaces.
- Use numbered and named workspaces, and the 10 workspaces that Omarchy gives
  each monitor.
- Let two workspaces trade numbers, with their windows, apps and layouts.
- See all workspaces that are in use on one screen with the overview.
- Give a workspace back to Omarchy, or use `Super + L` as usual.

**Apps**

- Open an app on one workspace, wherever you start it.
- Give an app a place, or more than one place.
- Keep a place for an app on each workspace with one layout.
- Search in all installed apps and all open windows.
- Open all apps of a workspace with one button, or at login.
- Open terminal apps such as `nvim` in your terminal, with a place of their own.
- Use a command of your own, for example for two profiles of one browser.
- Open the apps of a place as one tab group, with up to 32 windows of each app.

**Profiles, command line and files**

- Keep everything in a profile, and switch the profile with one click.
- Control everything with 22 commands: status, workspace, json, profiles, apply,
  layouts, set, reset, swap, pin, pincommand, group, unpin, catchapp, capture,
  launch, overview, open, close, show, hide and toggle.
- Edit the JSON file by hand. The plugin reads it again and repairs wrong values.
- See the layout of the current workspace as a picture in the bar.

[cli.md](cli.md) explains each command. The [README](../README.md) explains the
panel.
