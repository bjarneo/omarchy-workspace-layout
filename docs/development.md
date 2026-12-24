# Repository guidance

Notes for working on the plugin. This file is deliberately **not** called
`AGENTS.md` and must not be renamed to it: `omarchy plugin add` git-clones the
whole repository into `~/.config/omarchy/plugins/`, so a root-level file that
coding agents read and act on automatically would be installed onto every
user's machine along with the plugin. Those filenames are gitignored. This is
documentation — read it yourself, or point a tool at it explicitly.

## What lives where

| File | Role |
| --- | --- |
| `Model.js` | All logic: geometry, config document, Lua generation. No QML — `node --test` runs it directly. |
| `Shared.js` | What the copies of the plugin in one shell process share, and which copy leads. |
| `ConfigStore.qml` | The JSON document on disk, normalized on every read. |
| `LimitedFile.qml` | One text file: a bounded read, a watch and an atomic write. |
| `HyprlandSync.qml` | Everything the plugin asks of Hyprland: syncs, app actions, swaps and the preview of a drag. |
| `OmarchyToggleFollow.qml` | Notices `Super + L`, so that the plugin lets go of the workspace. |
| `BarWidget.qml` | The icon in the bar. It loads `Panel.qml` at once. |
| `Panel.qml` | The state of the panel, each edit, and the command line. Owns a store and a sync. |
| `WorkspaceStrip.qml`, `LayoutLibrary.qml`, `LayoutTile.qml` | The two grids of pictures at the top. |
| `LayoutTitle.qml`, `ShapeControls.qml`, `Segments.qml`, `SwitchRow.qml` | The name of the layout, its settings, and the two controls they use. |
| `LayoutCanvas.qml` | The editor that you drag in. |
| `LayoutThumb.qml` | A small picture of a layout, also for the bar icon. |
| `AppsSection.qml`, `AppPinEditor.qml` | The apps of a workspace or a place, and the form for one app. |
| `PanelMenu.qml` | The one menu for a place, a workspace and the profiles. |
| `Overview.qml` | Fullscreen overlay with one card per workspace in use. `Panel.qml` owns it and feeds it `overviewRow`. |
| `Service.qml` | Keeps the layouts applied without the panel. |
| `docs/development.md` | This file: how the pieces fit and what will bite you. |

**One cursor for the whole panel.** A section that the keyboard can reach has a
list `zones` of `{ key, count, columns }`, a function `itemAt(zone, index)` and a
function `activate(zone, index)`. `Panel.qml` puts the zones one after the other,
and `Model.movedCursor` finds the next stop. A new control needs a place in the
`zones` of its section, or the arrow keys pass over it. Put a `CursorRing` in it
too, because the cursor style of a theme can be too weak to see.

## What will bite you

**Three separate decisions, easy to conflate.** `numbers` is *which place* a
window goes to. Without it, `fill` counts from the widest slot. `underfill` is
*what happens to the slots* when there are fewer windows than slots — `rescale`
grows them, `hold` freezes them and leaves gaps. `overflow` is where windows past
the last slot go. `underfill` defaults from the shape via `defaultUnderfill`: a
layout whose widest slots are all interior holds, everything else rescales.
Deriving it rather than storing it means a config written before the setting
existed behaves correctly with no migration.

**A Repeater fed a JavaScript array rebuilds every delegate when that array is
replaced.** A drag replaces `rects` and `dividers` on every frame, which
destroyed the very handle holding the mouse grab — the divider moved once and
the drag died. Every Repeater whose model changes during a drag takes a *count*
as its model and reads its own item out of the array by index. Watch for this
in anything new that binds a list to `config`.

**The number of a place is part of the layout.** The first window takes place 1,
and a pin, a catch and the canvas use the same number. `numbers` lists the number
of each place in reading order: slot by slot, part by part, piece by piece.
`normalizeLayout` keeps the field only when it differs from the default, which
starts at the widest slot. Releases before 1.5 calculated the numbers from the
widths each time. A divider that passed the middle then made two windows trade
sides, and each split gave the apps other places.

**An edit of the shape is a tree edit.** `placeTree` turns a layout into slots of
parts of pieces, and each piece holds its number. `splitPlace`, `mergePlaces`,
`removePlace` and `movePlace` change that tree. `treeShape` turns it back into
`{ weights, cells, numbers, moved }`. `moved` maps each old number to the new one,
with 0 for a place that is gone. `applyShape` writes the shape and moves the pins
and the catches in every profile. Do not write `weights`, `cells` or `numbers` in
another way, because then the apps stay behind. A test looks for that.

**Overflow is a drawing rule, and it stays one.** The canvas asks `slotRects`
for `drawnCount` places — the larger of the shape and the windows open — so the
stacking overflow would make is already drawn, clickable and pinnable without
the document knowing about it. `keepOverflowPlaces` writes that drawing down,
following the layout's own overflow rule so the picture does not jump (it
shifts by less than the two decimals the document stores), and it is reachable
from its button and from nowhere else.

That last part is the whole lesson. It used to run on a workspace switch, on
the 700ms window poll and on the login furnishing, which meant opening a sixth
window on a three-slot workspace rewrote the shape — with the panel *shut*,
because `onFocusedWorkspaceIdChanged` follows the focused workspace while
closed. Three things then follow from a shape with more places than weights:
`editSelectedLayout` forks the preset it came from, the underfill button hides
itself, and `ratioRects` reads the extra places as a deliberate split and holds,
so `rescale` is gone for good. A layout is a document. What is open on the
workspace right now is not an edit to it.

**Dragging a stacked divider materialises the stack.** A slot showing three
windows because overflow put them there has no stored ratio, so the drag writes
one: `shapeSetCell` deliberately accepts a part count that differs from what is
stored. That is also why it cannot be used to validate a stale drag — the cap on
total places is the only guard left.

**A layout is three levels, and no more.** `weights` runs along the main axis;
`cells[i]` is that slot's parts, running across it; and a part may itself be
`{ weight, parts: [...] }`, divided back along the main axis. Slots → parts →
pieces, and nothing below that: a fourth level would make the panel a tree
editor, and `dropDirections` only says yes because three is enough to express
every edge of every place.
The plain count (`[1, 2]`) is accepted as shorthand and normalizes to the same
thing. Total places (`totalCells`, the sum of the lengths) is what MAX_SLOTS
caps, not the number of weights, and `cells[i].length` is the part count —
comparing `cells[i]` to a number is how `describeLayout` once printed "25×100".
Overflow stacking is the same mechanism (it adds parts to one slot, evened
out), which is why the two collapsed into one code path — and it counts
*places*, not parts, since a divided part is worth several. The fuzzer caught
that one.

**`evenWeights` caps at MAX_SLOTS; a stack does not.** Eleven windows in one
slot is eleven parts whatever the slot cap says, so the runtime builds those
with `evenCell`, which does not clamp. Reusing `evenWeights` there silently
drops rects past the eighth.

**Slot targeting is keyed by workspace *and* class.** `W.slots[ws][class]`, read
from `win.workspace.id` inside `recalculate`. Keyed by class alone, an app
pinned to slot 1 of one workspace claimed slot 1 of every other workspace it
opened on — which is how an app can arrive in the right workspace and the wrong
place. For the same reason a terminal app's generated class carries the
workspace (`omarchy.wsl.cliamp.ws8`): two pins of one program need two classes,
or the window rule cannot tell them apart.

**A catch is a pin turned the other way round.** A pin says *which workspace* an
app belongs to (`W.set_app`, a window rule, the app is moved). A catch says
*which place* (`W.set_slot` only, nothing is moved), and it hangs off the
**layout**, so `generateLua` expands one rule onto every workspace running that
shape. Catches are emitted *before* pins because both write `W.slots[ws][class]`
and the last line wins — the pin is the more specific claim.

They live on the profile keyed by layout id (`profile.catches[layoutId]`), not
on the layout: layouts are shared between profiles, and switching profiles is
meant to change which apps live where. Two consequences that are easy to miss —
`forkPreset` has to copy them, because the id they are keyed by is the thing it
just changed; and a place number is a place number, so `applyShape` and
`swappedCatches` renumber them alongside the pins.

**Two ways to name a place.** Its number is what a pin, a catch and the user see.
Its address `{ slot, part, piece }` is where it sits in `weights` and `cells`, and
`placeAddresses` gives the addresses in the order of the numbers. The dividers of
the canvas need the address. Everything else takes the number.

**A window past the last place gets the next number.** So one more window never
moves the ones that are open. `ratioCells` and its copy in Lua give those numbers
to the slot that `overflow` names.

**The geometry exists twice.** `slotRects()` in JavaScript draws the canvas;
`W.rects` in `LUA_RUNTIME` places the windows. They must agree exactly, so
neither may round: `exactNormalize` is used for geometry and `normalizeWeights`
only for storage. `tests/model.test.js` runs the generated Lua through the `lua`
interpreter and diffs both against each other across every preset and window
count from 1 to 12. Change one side, run the tests.

**`hyprctl eval` refuses a payload starting with `-`.** It reads the leading
dash as a flag and prints its usage instead, silently doing nothing. Lua comments
start with `--`, and the generated file opens with a banner. `Model.evalPayload`
wraps everything in `do … end` so the first character is always a letter. Do not
bypass `hyprctlEvalArgs`.

## Hyprland API notes

Established by probing 0.56.2 and 0.57.2. The Lua stubs are at
`/usr/share/hypr/stubs/hl.meta.lua`.

- **A named workspace has no id since 0.57.** `id` is `nil` in Lua and `null` in
  JSON, and Quickshell reports `-1`. A key in a Lua table must not be `nil`, so
  one open named workspace stopped each sync. `address` is the selector, and a
  rename changes only `name`.
- **A new layout on the visible workspace gives the keyboard to a window.** The
  panel loses it, and the next key goes to that window. So `Panel.holdKeyboard`
  asks for the keyboard in the exclusive way while `HyprlandSync.busy` is true.
  Hyprland learns about that with the next frame of the panel, so `holdTimer`
  makes the rules wait for 50 ms when the panel is open.
- **No event tells about a layout change.** `followLiveLayouts` compares the
  layouts that Hyprland reports with the ones that ran before.
- `layout = ""` in a workspace rule means dwindle. It does not mean "the default".
- `hl.dsp.window.swap({ window = …, target = … })` trades two windows on a Lua
  layout. Both take `"address:0x…"`. It also moves the pointer to the window, so
  `hold_pointer` in the runtime puts the pointer back.
- **`group:add(win)` puts the window in front, and the old one loses the focus.**
  Nothing gives it back, not even `group.active`. `change_groups` in the runtime
  does. `hl.dsp.focus` also moves the pointer, so `hold_pointer` is around it too.
- **A move of one tab to another workspace moves the full group.** So does a float.
  `gatherAppLua` takes the app out of the group first.
- **A new window is a tab of the group that has the focus.** That is
  `group.auto_group`, and it comes before the `window.open` event.
  `W.leave_strangers` takes an app out that has a place of its own.
- `ctx.targets[i].window` is the tab in front. `W.assign` looks at all members of
  the group, or the group moves when another tab comes to the front.
- The fields of a group are read-only. `hl.dsp.group.active({ window, index })`
  brings a tab to the front, also on a hidden workspace, and takes no focus there.
- No event tells about `Super + G`. The window gets `window.update_rules`.
- Hyprland can float every window of a workspace through Omarchy's
  `o.workspace_mode`. The tiled layout stays as it was, so a claim has to end that
  mode first. `omarchy_mode` in the runtime reads the files that Omarchy reads.

- `hl.layout.register(name, { recalculate, layout_msg })` — the layout is then
  referenced as `lua:name`. Without the `lua:` prefix, Hyprland silently falls
  back to dwindle.
- Registering the same name twice raises. `_G` preserves registrations between
  evaluations. A full Hyprland reload recreates the Lua state and registrations.
- `hl.workspace_rule({ workspace = ..., layout = ... })` updates an existing
  selector in place. Reissuing a rule preserves fields such as `monitor`,
  `persistent`, and `enabled`; do not disable the previous returned handle.
- A layout spec change needs a recalculation. `W.relayout` checks the active
  workspace before it sends a layout message. Builtin layouts receive no message.
  Full sync also refreshes the active plugin layout after a config reload.
- `hl.dsp.workspace.change_id({ workspace = ws, id = n })` renumbers a workspace
  object. Its windows, tiling tree, focus, groups and fullscreen state come
  along, and the monitor's active workspace follows. Onto a number that is
  taken it **warns and returns success** — check `hl.get_workspace(n)` afterwards
  rather than trusting the call.
- Workspace rules are keyed by number and re-apply the moment a workspace
  arrives at a new one, so a renumbered workspace is re-tiled into whatever its
  new number's rule says, and a tree that passes through a foreign layout comes
  back rearranged. `swapWorkspacesLua` therefore gives each destination — the
  spare number included — the arriving workspace's own `tiled_layout` before
  moving it. `persistent` follows the number the same way: an empty persistent
  workspace renumbered away is destroyed and its number comes back empty.
- `hyprctl eval` prints `ok` and discards any returned value. A Lua
  `error(msg, 0)` prints `error: msg` and exits 7. Both go to **stdout**; that
  is the whole reply channel, which is why the swap process reads the exit code
  and stdout.
- **Quickshell 0.3.1 does not follow `changeworkspaceid`.** Hyprland announces
  a renumbering on the event socket and Quickshell has no handler for it, so
  after a swap `Hyprland.workspaces` still carries the old monitors and
  `focusedWorkspace` the old number. `refreshWorkspaces()` and
  `refreshMonitors()` re-read the ids Quickshell already knows, which is why
  the panel calls both once a swap is confirmed — but they never add a number
  it has not seen. A swap onto an empty number therefore first makes that
  workspace exist with a `persistent` rule: its creation, and the empty one's
  destruction on the vacated number, are ordinary events Quickshell follows.
- **`hyprctl -j workspaces` names the wrong Lua layout.** With more than one
  Lua layout registered, its `tiledLayout` field can report another layout's
  name for a workspace running one of this plugin's. The Lua API's
  `tiled_layout` and the window geometry are correct; check those.
- `hl.window_rule({ ... })`'s `name` is a **label**, not the rule. The rule is
  sibling fields on the same table — `workspace = "9 silent"`, `float = true` —
  the way `/usr/share/hypr/hyprland.lua` writes them. A spec of
  `{ name = "workspace 9 silent", match = { class = "foot" } }` is accepted,
  returns a live handle, and does nothing at all.
- Learning a class from a launch pairs only on the app's own name appearing in
  the class. There is deliberately no "one launch, one new window, so they
  match" fallback: a keyring prompt appearing while an app starts stole a pin
  that way, and a wrong pin is worse than none.
- Window rules fire when a window opens. Pinning an app therefore needs a
  one-shot catch-up for what is already running: `hl.get_windows({ class = … })`
  and `hl.dsp.window.move({ workspace = n, window = win, follow = false })`.
  `follow = false` is the silent move — `silent = true` is accepted and ignored,
  and without it the view jumps to the destination workspace.
- Window rules accumulate like workspace rules do, but a deleted pin leaves no
  line behind to overwrite, so the generated file calls `W.reset_apps()` to
  disable every rule it owns before installing the current set.
- **`hl.get_windows({ class = … })` matches the class exactly — it is not a
  regex**, unlike the identically-named field on a window rule. Handing it the
  anchored pattern finds nothing and reports no error, which is why
  `gatherAppLua` asks for the plain classes from `slotKeys` instead.
- `hl.dsp.window.move({ workspace = n, window = w, follow = false })` moves one
  window silently. `silent = true` is accepted and ignored.
- `ctx.targets[i].window` in a layout's `recalculate` is the real `HL.Window`,
  so the layout can read `.class` and decide *which* window gets which rect.
  That is all slot targeting is: `W.assign` maps a targeted class to an index
  into the rects `W.rects` already returns. A class holds a *list* of indices,
  so the second window of an app takes the next one on its list — which is why
  the assignment is one pass claiming slots and a second pass filling gaps,
  rather than a per-window lookup.
- `StdioCollector.text` is a property. `FileView.text()` is a function. Calling
  the collector's as a function throws inside the handler and the output is lost.

## Shell integration notes

- `DesktopEntries.applications.values` starts **empty** and fills one entry at a
  time, each firing `valuesChanged` — a few hundred signals in a row. Read it
  once behind a debounce timer, not on every signal, and never assume it is
  populated in `Component.onCompleted`.
- A packaged entry's `startupClass` is sometimes the unexpanded substitution
  token (`@@startup_wm_class` on Chromium here). Fall back to the entry id, or
  the pin names a class no window will ever have.
- `KeyboardPanel.fittedContentHeight` clamps the card to what fits on screen; it
  does not scroll. Content taller than that needs a `QQC.ScrollView` inside the
  `PanelKeyCatcher`, and every MouseArea that drags — the canvas dividers —
  needs `preventStealing: true`, or the Flickable takes the grab mid-drag.
- **`\uXXXX` in QML takes exactly four hex digits.** A Nerd Font glyph above
  U+FFFF written as `"\uf0100"` silently becomes U+F010 followed by "0" — a
  magnifier and a zero where a camera was meant. Paste the literal character,
  the way the other icons in `Panel.qml` do.
- Two handlers for the same property (a second `Component.onCompleted`) is an
  error that stops the whole panel loading: *"Property value set multiple
  times"*. `qmllint` still exits 0; the tell is its warning count for the file
  collapsing, because analysis bails at that point.

- **Read the palette as `Commons.Color`.** Qt 6.12 adds a `Color` type to
  `QtQuick` that shadows the shell's singleton. An unqualified `Color.accent`
  is then undefined, and qmllint reports `Member "accent" not found on type
  "QQuickColor"`. Import `qs.Commons as Commons` next to `qs.Commons`. A test
  rejects an unqualified palette read in any QML file.
- **Build a fullscreen surface on `OverlayWindow` from `qs.Ui`, not on a bare
  `PanelWindow`.** It opens on the focused monitor, keeps its first frames
  transparent until the output scale arrives, and mirrors for right-to-left
  languages. Drive it with `shown`, not `visible`. The dock's app grid at
  `/usr/share/omarchy/shell/plugins/dock/AppGrid.qml` is the reference: a
  `Commons.Color.menu.scrim` scrim, a `BorderSurface` card in the menu
  palette, and a key catcher.
- An overlay is above every window. A transparent area in it shows the
  windows of the workspace in view, not the wallpaper.
- Hover selection goes through `PointerMoveGate`, measured against the window
  content item. A card that resizes under a still pointer is not a move.
- The overview does not join the 700ms poll. It reads once on open, waits for
  that read before it shows, and reads again on Hyprland's window events.
- **Omarchy 4.0.6 is the newest stable release, and it has no `OverlayWindow`,
  `ShellIpc` or `IpcRegistry`.** Those arrived in 4.5.0-rc1. A file that builds
  an unknown type inline does not load, and `Panel.qml` not loading is the
  whole plugin gone. Two rules follow, and a test holds both:
  - `Overview.qml` is the only file that may use a 4.5 type. `Panel.qml` loads
    it with a `Loader` by URL, so on 4.0.6 only that `Loader` fails and the
    `overview` command prints an error.
  - Reach a 4.5 singleton through the namespace, behind a check:
    `Commons.IpcRegistry ? … : fallback`. On an older shell the lookup is
    `undefined`, not a load error. A probe on Qt 6.12 confirmed this.
- **One copy answers the command line.** Every monitor builds a copy of the
  panel. The `IpcHandler` does what `ShellIpc` does, by hand: it registers
  with `Commons.IpcRegistry` and enables itself only while it leads its
  target. Without the registry, every copy keeps its handler and Quickshell
  answers with the first.
- **A third-party bar has no `summonBarWidget`.** `PluginBarApi` has `run` and
  `moduleWidgets` only. `Panel.summon()` therefore reads this plugin's widgets
  from `bar.moduleWidgets(moduleName)`, takes each `BarWidget.panelItem`, and
  opens the copy that is already open, else the one on the focused monitor.
  The bar's own `pickPanelSlot` uses the same order.

- The shell mounts `Service.qml` beside the bar widget, and one panel on each
  monitor. So with 2 monitors, 3 copies run in one process. **One copy leads.**
  `Shared.js` is a `.pragma library`, so all copies see one record, and the copy
  with the lowest `rank` does the work in the background: `refresh()`, the watch
  on Omarchy's files, and the events of Hyprland. `sync()` is for an action of the
  user and runs in the copy that the user works in. `Panel.qml` still does its own
  sync, because `Service.qml` can be missing.
- **`omarchy-shell shell reloadPlugins` keeps the old code in memory.** Use
  `omarchy restart shell` to test a change.
- A file can be missing for a moment while another program replaces it. `ConfigStore`
  confirms absence twice before it permits a first-run sync. A pending read never
  authorizes a write.
- `FileView` skips a write when the text equals the last one it wrote, also when
  another program changed the file since. `LimitedFile.save` clears the path first,
  so that `FileView` forgets that text.
- **Nothing reads without a limit.** The shell and Hyprland hold the full session,
  so one large file must not fill their memory. The limits are at the top of
  `Model.js`, and each one applies before the content is in memory. `FileView` has no
  limit, so `LimitedFile` uses it only to watch and to write. A size check before a
  `FileView` read is not enough, because the file can change in between. The read has
  to stop by itself, as `head -c` does. Use `hyprctlReadArgs` for a reply of
  `hyprctl`, and give `file:read` in Lua a number. A test looks for the other forms.
- **`Super + L` belongs to Omarchy, and the user's last choice wins.** The plugin
  only lets go of a workspace after it. It never takes one because of it. Three
  signs exist: a file for the workspace that says `floating`, a layout of Hyprland
  where one of ours ran, and Omarchy's notification file, which it writes after
  each press. A pick in the panel later deletes the file of that workspace,
  because Omarchy starts the next press from it.
- `Shared.state.released` holds the workspaces that the plugin let go of until the
  next sync tells Hyprland. A pick can come before that sync. Without the record,
  the runtime takes it for the old claim and leaves the windows floating.

## Config and operation order

`ready` means a valid document loaded or two probes confirmed a first run.
Read failures and malformed JSON preserve the last good document. Mutations and
previews remain disabled before that first decision.

`unread` means that the file on the disk has content that the plugin could not read.
Nothing writes the file then, because it can be a hand edit with a typing error. The
store tries again every 500 ms. A missing file is not `unread`.

The watcher also reports each save of the same copy. `adopt` compares the fingerprint
and keeps the document in memory then, because a drag can be ahead of the file. It
still counts the revision, so that Hyprland gets a document that it refused before.

Each config copy carries a fingerprint of its source text. A live sync checks
the file before it changes Hyprland. This rejects stale copies from another panel.
The fingerprint detects concurrent changes.

Full sync reads `hyprctl -j workspaces` before it generates Lua. QML's workspace
cache can retain old monitor mappings after a swap. App actions wait for sync.
A swap waits for earlier actions, updates the document after success, and then
requests another full sync. Failed prerequisites release a pending swap.

A sync that fails runs again after 1, 2, 4 seconds and so on, up to 30. A save that
fails runs again up to 5 times.

The generated file changes only when its content changes. This prevents reload
loops when a user loads it through `require`.

## Who owns a workspace

`"hyprland"`, or `Model.UNMANAGED`, is the choice for "Omarchy decides". It is the
default of a new profile. `isWorkspaceManaged` decides if a workspace gets a rule,
and a workspace without a choice gets none. A choice comes from the workspace, then
from its monitor, then from the `fallback` of the profile. The fallback reaches a
named workspace only with `manageNamed: true`.

Version 1 of the document had no word for this. It stored `dwindle` as the default,
and that replaced the default layout of Omarchy on every workspace.
`upgradedConfig` turns an unmarked `dwindle` default into `hyprland`.

`W.let_go` gives a workspace what a reload of Hyprland gives it, unless somebody else
set another layout. `omarchy_layout` reads the files of `Super + L` for that, and
`set_floating` floats the windows again. A layout from another rule of the user is
not in these files, so `layout_before` records it in `W.owned` at the claim. A swap
trades the entries of the two numbers. Fields such as `monitor` in the rule stay as
they are.

Releases before 1.5 gave a rule to each numbered workspace, and kept no record of it.
An update does not restart Hyprland, so these rules are still there. A key in
`W.rules` without one in `W.owned` is such a rule, and `W.finish_workspaces` lets go
of it. The Lua state of the tests has no files of `Super + L`. Pass a folder to
`runLua`, or use `withOmarchyModes`.

Live ids connect name changes within a session. The document uses names. A swap of
names changes the keys in all profiles together. While two workspaces have the same
name for a moment, the last clear map stays in use.

## App launches and tab groups

**One function puts windows in a tab group, and one takes them out.** Windows of a
workspace with the same tab key are one group. `generateLua` writes the key of each
app with `W.set_group`: the number of its first place, its own match when it has no
place, or `false` for an app without tabs on a workspace where other apps have them.
On a workspace with a `tabbed` layout the key is `ALL`. `W.join_tabs` makes the
group. `W.start_groups` compares the keys with the ones of the last file, and
`W.leave_tabs` takes out the apps that lost theirs. So each edit of the document
moves the open windows too, and the panel does not have to.

**A group changes only in a timer or an event.** `group:add` starts the layout again,
so a layout callback must not call it. `W.schedule_tabs` waits 1 ms, and `W.grouping`
stops the callbacks that a change starts itself. `W.is_tabbed` asks Hyprland for the
layout that runs, because `Super + L` can replace it before the plugin knows, and
because a rule takes effect only after the eval returns.

**A window that the user takes out stays out.** `W.collected` remembers which windows
had a chance to join. A window that floats, closes or leaves is forgotten. When all
of them are out, the user pressed `Super + G`, and the next group brings them all
back. A reload of Hyprland clears this memory. It uses `stable_id`, because a new
window can get the address of a closed one.

**A group of the user stays as it is.** That is a locked group, a group that refuses
windows, and a group with apps of 2 keys. A group that also has an app without a key
takes new windows, but its windows do not move to another group.

Follow applies to an explicit panel or CLI request once. Every resulting window
uses silent placement. Login and unrelated launches cannot consume a focus exemption.
The runtime disables the old follow callback during an upgrade.

`group` is the number of windows to open as tabs, from 1 to 32. It uses one slot.
Canvas counts use layout targets. Launch counts use individual windows, with
floating dialogs excluded for group pins.

**A capture cuts the screen with straight lines.** `cutShape` finds the slots, then
their parts, then the pieces of a part. `captureLayout` does that for columns and
for rows, and `captureError` picks the one that is closer to the screen. Sizes near
a round value become round, because the gaps are not part of a layout. A fourth
level has no form in a layout, so those windows stand next to each other by area.
The pins cannot tell two windows of one app apart. So `W.arrange` gets the address
of the window in each place, and it trades the ones that are not there. It runs in
its own eval after the sync, because a rule change takes effect after the eval
returns.

Hyprland already provides one layout target per group. Keep the geometry engine
independent of client-list member counts. `hl.on` returns a subscription with a
`remove()` method. Reapply replaces the plugin's group subscriptions.

Terminal classes use a short hash for named workspaces. A new launch does not use a
class that another pin still has after a rename or a swap.

**Editing a shipped layout forks it.** `Panel.forkPreset` runs inside the same
`store.stage`/`store.mutate` as the edit, so the copy and the change land in one
write. The copy takes a random `custom-3f9a` id and the name "Custom" — random
because the fork happens mid-drag, against a document that is changing under
it. `isPreset` judges by **id**, not by content: comparing shapes sounds
cleverer, but then a preset edited last week is quietly no longer a preset and
the next drag rewrites it on every workspace using it. Judging by id also makes
the per-frame call safe, since a `custom-…` copy is never a preset.

**The workspace runs the shipped layout until the drag ends.** The rule for the
copy comes with the sync after the drag. Until then, `livePreviewLua` sets
`W.staged`, and `W.place` uses the copy for that one workspace. The sync clears
`W.staged` with the new runtime. A rule on each frame would start the layout again.

**A terminal app is a command, not a window.** A `Terminal=true` desktop entry
run bare exits the moment it finds no tty, and run in a terminal its window
carries the terminal's class. Both are solved by asking the terminal for a
class of ours — but GTK refuses an app id without a dot, so `ghostty
--class=nvim` is silently ignored, and ghostty additionally hands a second
invocation to the running instance unless `--gtk-single-instance=false` is
passed. Hence `omarchy.wsl.<slug>`. No desktop entry mentions that class, so the pin
keeps the id of the entry in `entry`. Established by probing ghostty 1.2 here.

**A pin holds a reference or a reviewed command, never a derived one.** `entry` is
the id of a desktop entry. `pinLauncher` builds the command from the installed
entry at each launch. `command` is shell text, and it runs only with
`reviewed: true`. The form in the panel and `pincommand` set that mark, because
the user sees the text there. Releases before 1.5 saved the command of their own
launches without a mark, and the older ones did not quote it. `rebuiltPins`
replaces such a command with `entry` when an installed entry explains it. If none
does, the app shows `Review` and nothing starts it. Each function that builds a pin
again has to go through `carryLauncher`.

**A derived command is quoted per argument.** `rebuildCatalog` in `Panel.qml`
turns the parsed `DesktopEntry.command` array into text with
`Model.shellCommandFromArgs`, which runs `shellQuote` on each argument. The
text reaches `hl.exec_cmd`, which uses `/bin/sh -c`, so a webapp URL holding
`;`, `$(...)` or a quote must stay one literal argument. Never join an entry's
arguments with a bare `join(" ")`, and never use `execString`. A command the
user types in the pin editor or through `pincommand` is shell text on purpose.
The terminal wrap keeps the quoting, because the shell splits it again.

**Opening at login is claimed, not scheduled.** `autostartClaim` runs `mkdir`
in `$XDG_RUNTIME_DIR`, keyed by `HYPRLAND_INSTANCE_SIGNATURE`, and only the
process that creates the directory furnishes anything. Two monitors mean two
copies of `Panel.qml`, and `omarchy restart shell` builds fresh ones
mid-session — a timer alone would open everything twice on the first and reopen
what the user had closed on the second. The launch waits on a fresh
`hyprctl clients` read (`beginAutostart` → `refreshCounts`) because the window
poll only runs while the panel is open, and it waits on the terminal probe and
the desktop-entry catalogue, without which a pin has no command to run. It
lives in `Panel.qml` for the same reason the CLI does: that file is always
loaded, `Service.qml` is not.

## The command line

`Panel.qml`'s `IpcHandler` is the whole CLI, and it lives there rather than in
`Service.qml` because the panel is the copy of the document that is always
loaded. Two rules: every function takes what it acts on (nothing reads
`selectedWorkspace`, so a script behaves the same whether the panel is open or
not), and arguments are not optional — Quickshell enforces arity, so `pin` takes
three and callers pass `""` for no slots. A test asserts both.

A named workspace has two names after a rename: the key, which Hyprland uses as the
selector, and the name that the bar shows. A command takes both. The document holds
the key. `commandWorkspace` and `commandLabel` translate.

## Validation

Run all three before committing:

```sh
node --test tests/model.test.js
/usr/lib/qt6/bin/qmllint -I /usr/share/omarchy/shell *.qml
omarchy plugin validate .
```

`qmllint` cannot resolve `qs.Commons` / `qs.Ui` outside Quickshell, so unresolved-
import warnings are expected — the first-party plugins produce the same ones.
Read it for syntax errors and genuine property mistakes.

To check the types too, give `qmllint` a folder with the path of the modules. Do the
same with the source of an older Omarchy to see what is missing there:

```sh
shell=/usr/share/omarchy/shell; lint=$(mktemp -d); mkdir "$lint/qs"
for module in Commons Ui services; do cp -r "$shell/$module" "$lint/qs/"; done
/usr/lib/qt6/bin/qmllint -I "$lint" *.qml 2>&1 |
  grep -E '\[(missing-property|import)\]' | grep -v 'type "QObject"'
```

With Omarchy 4.0.6, only `Style.duration`, `Commons.IpcRegistry`, `OverlayWindow`
and `Util.readingKey` are missing. The first two have a guard, and only the overview
uses the other two.

## Manual check

The tests cover the model; they cannot prove Hyprland agrees. After a change to
the Lua or the sync path:

```sh
hyprctl eval 'hl.exec_cmd("foot", { workspace = "9 silent" })'   # ×3, an empty workspace
# assign a 25/50/25 layout to workspace 9 in the panel or the JSON
hyprctl -j clients | jq '[.[] | select(.workspace.id == 9) | .size[0]]'
```

On a 3072px-wide logical screen that must read `[754, 1512, 754]`. Close the test
windows afterwards.

For a pin, from a workspace that is *not* the destination:

```sh
# pin `foot` to workspace 9 in the panel's Apps row, then
hyprctl eval 'hl.exec_cmd("foot")'
hyprctl -j clients | jq -r '.[] | select(.class == "foot") | .workspace.id'
```

The new window must be on 9 and the active workspace must not have changed.

`omarchy-shell shell reloadPlugins` keeps the old code, so start the shell again
with `omarchy restart shell` before you look at a change.
