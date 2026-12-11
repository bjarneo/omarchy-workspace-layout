import QtQuick
import QtQuick.Controls as QQC
import Quickshell
import Quickshell.Io
import Quickshell.Hyprland
import qs.Commons
import qs.Commons as Commons
import qs.Ui
import "Model.js" as Model

Panel {
  id: root
  moduleName: "bjarneo.workspace-layout"
  ipcTarget: "workspace-layout"
  // One IpcHandler for the target, routed through the bar so a hotkey opens the
  // copy on the focused monitor rather than an arbitrary one.
  manageIpc: false

  property var anchorItem: null
  property var hostWidget: null
  readonly property var barIdentity: hostWidget || root

  // ------------------------------------------------------------------ state

  // Which workspace the canvas is editing. Follows the focused workspace until
  // the user picks another chip, and re-follows whenever the panel reopens —
  // "the workspace I am looking at" is right far more often than not.
  property string selectedWorkspace: "1"
  property bool workspacePinned: false

  // Live tiled-window counts per workspace, so the canvas can say which slots
  // are actually occupied. Only polled while the panel is open.
  property var tiledCounts: ({})

  // The window classes open right now, from the same poll. Pinning an app is
  // then a click on something visible on screen rather than a class name the
  // user has to know how to spell.
  property var runningApps: []


  // Whether picking a layout claims one workspace or becomes the default every
  // workspace falls back to. "All workspaces" is the setting most people want
  // first — one shape everywhere — and per-workspace is the exception.
  property string assignTarget: "workspace"

  // Where the next app click lands. "workspace" writes a pin — the app is
  // moved to this workspace and takes the place aimed at. "layout" writes a
  // catch on the layout this workspace is running: the app is not moved
  // anywhere, it just takes that place on every workspace running the shape.
  // The same shape of choice as `assignTarget`, one level down.
  property string pinTarget: "workspace"
  readonly property bool catching: pinTarget === "layout"

  // Two-step destructive actions: the first press arms, the second commits.
  property string armedDelete: ""
  readonly property bool armedRestore: armedDelete === "restore"

  property string newProfileDraft: ""
  property bool creatingProfile: false

  readonly property var config: store.config
  readonly property var profile: Model.activeProfile(config)
  readonly property bool editable: store.ready && !sync.swapping
  readonly property var layouts: config && config.layouts instanceof Array ? config.layouts : []

  readonly property bool assigningAll: assignTarget === "all"
  readonly property bool assigningMonitor: assignTarget === "monitor"

  // Omarchy per-monitor workspace blocks (connector -> block of 10), read by HyprlandSync.
  readonly property var monitorBlocks: sync.monitorBlocks
  readonly property bool hasMonitorBlocks: Object.keys(monitorBlocks).length > 0
  readonly property var panelMonitor: {
    var screen = panel.screen
    if (!screen) return Hyprland.focusedMonitor
    var name = String(screen.name || "")
    var list = Hyprland.monitors ? Hyprland.monitors.values : []
    for (var i = 0; i < list.length; i++) {
      if (list[i] && String(list[i].name || "") === name) return list[i]
    }
    return typeof Hyprland.monitorFor === "function" ? Hyprland.monitorFor(screen) : null
  }
  readonly property string monitorName: panelMonitor ? String(panelMonitor.name || "") : screenName
  readonly property int monitorBlock: {
    if (monitorName !== "" && monitorBlocks[monitorName] !== undefined) return monitorBlocks[monitorName]
    var active = panelMonitor && panelMonitor.activeWorkspace ? panelMonitor.activeWorkspace.id
      : (!panel.screen && Hyprland.focusedWorkspace ? Hyprland.focusedWorkspace.id : 0)
    var inferred = active > 0 ? Model.workspaceBlockOf(active) : -1
    if (hasMonitorBlocks && inferred >= 0) return inferred
    return 0
  }
  readonly property int focusedMonitorBlock: {
    var name = Hyprland.focusedMonitor ? String(Hyprland.focusedMonitor.name || "") : ""
    if (name !== "" && monitorBlocks[name] !== undefined) return monitorBlocks[name]
    var active = Hyprland.focusedWorkspace ? Hyprland.focusedWorkspace.id : 0
    var inferred = active > 0 ? Model.workspaceBlockOf(active) : -1
    if (hasMonitorBlocks && inferred >= 0) return inferred
    return 0
  }

  function displayWorkspaceLabel(workspace, compact, ownBlock) {
    return Model.workspaceDisplayLabel(workspace, {
      perMonitor: hasMonitorBlocks,
      compact: compact === true,
      ownBlock: hasMonitorBlocks ? (ownBlock !== undefined ? ownBlock : monitorBlock) : null
    })
  }

  function formatElsewhereWorkspace(workspace) {
    var key = Model.workspaceKey(workspace)
    if (key === null) return String(workspace || "")
    var mon = workspaceMonitors[key] || ""
    var ownerBlock = mon !== "" && monitorBlocks[mon] !== undefined ? monitorBlocks[mon] : null
    var label = displayWorkspaceLabel(key, false, ownerBlock)
    if (hasMonitorBlocks && mon !== "" && monitorName !== "" && mon !== monitorName) {
      return label + " (" + mon + ")"
    }
    return label
  }

  function focusCommandFor(workspace, monName, block) {
    return Model.focusWorkspaceCommand(workspace, {
      perMonitor: hasMonitorBlocks,
      monitorName: monName !== undefined ? monName : monitorName,
      block: block !== undefined ? block : monitorBlock
    })
  }

  // Which monitor each workspace is on, and the one behind the workspace being
  // edited. A monitor default is a property of where a workspace is, so this
  // comes from Hyprland rather than from the document.
  readonly property var workspaceMonitors: {
    var live = ({})
    var values = Hyprland.workspaces ? Hyprland.workspaces.values : []
    for (var i = 0; i < values.length; i++) {
      var monitor = values[i].monitor
      var key = Model.workspaceKey(values[i])
      if (key !== null && monitor) live[key] = String(monitor.name || "")
    }
    return Model.mergeMonitorBlockOwners(live, monitorBlocks)
  }

  readonly property string selectedMonitor: workspaceMonitors[String(selectedWorkspace)] || ""

  // The canvas edits whatever the current target resolves to, so the shape on
  // screen is always the one a click in the library would replace.
  readonly property string selectedLayoutId: {
    if (assigningAll) return profile ? profile.fallback : "dwindle"
    if (assigningMonitor) {
      var monitors = profile ? profile.monitors : null
      if (monitors && monitors[selectedMonitor]) return monitors[selectedMonitor]
      return profile ? profile.fallback : "dwindle"
    }
    return workspaceLayoutId(selectedWorkspace, selectedMonitor)
  }
  readonly property var selectedLayout: Model.findLayout(config, selectedLayoutId)

  readonly property int selectedWindowCount: {
    var value = tiledCounts[String(selectedWorkspace)]
    return value === undefined ? 0 : value
  }

  // The Apps search. Empty, the list is just what is pinned to this workspace;
  // typing searches everything running and offers the query itself as a row,
  // which is how an app that is not open yet gets pinned.
  property string appQuery: ""

  // Which slot of the canvas is being aimed at, 1-based, 0 for the workspace
  // as a whole. Clicking a tile sets it; the next app pinned goes there.
  property int selectedSlot: 0

  // The right-click menu on a tile: which slot it belongs to and where to draw
  // it. Zero means closed.
  property int menuSlot: 0
  // The same overlay, opened on a workspace chip instead of a tile. Only one
  // of the two is ever set.
  property string menuWorkspace: ""
  property real menuX: 0
  property real menuY: 0

  readonly property bool menuOpen: menuSlot > 0 || menuWorkspace !== ""

  // What that menu offers for the slot it was opened on. Actions that cannot
  // apply are left out rather than shown greyed: the list is short enough to
  // read at a glance and that keeps it that way.
  readonly property var menuItems: {
    var out = []
    if (menuWorkspace !== "") {
      var key = String(menuWorkspace)
      var assigned = profile && profile.assignments ? profile.assignments[key] : ""
      var resolved = Model.layoutIdForWorkspace(config, menuWorkspace, workspaceMonitors[key])
      if ((assigned || !Model.isBuiltin(resolved)) && Model.isWorkspaceManaged(config, menuWorkspace, workspaceMonitors[key])) {
        out.push({ key: "handback", label: "Hand back to Hyprland" })
      }
      out.push({ key: "capture", label: "Capture the windows here" })
      var entries = Model.pinsForWorkspace(config, menuWorkspace)
      if (entries.length > 0) out.push({ key: "clearapps", label: "Clear this workspace's apps" })
      var targets = swapTargets(menuWorkspace)
      for (var t = 0; t < targets.length; t++) {
        out.push({ key: "swap:" + targets[t], label: "Swap with workspace " + root.displayWorkspaceLabel(targets[t], false) })
      }
      return out
    }
    if (menuSlot < 1) return out
    var layout = selectedLayout
    if (layout && layout.kind !== "grid") {
      var at = slotPosition(menuSlot)
      var room = Model.totalCells(layout.cells) < Model.MAX_SLOTS
      // Named by what the user will see rather than by the layout's grain: in
      // a rows layout the two axes swap, and "split top and bottom" is true
      // either way.
      var sideways = layout.orientation === "rows"
      var alongLabel = sideways ? "Split top and bottom" : "Split side by side"
      var acrossLabel = sideways ? "Split side by side" : "Split top and bottom"
      if (room) out.push({ key: "along", label: alongLabel })
      if (room) out.push({ key: "across", label: acrossLabel })
      if (at >= 0 && layout.cells[at] > 1) out.push({ key: "merge", label: "Merge back into one" })
      if (layout.weights.length > 1) out.push({ key: "remove", label: "Remove this slot" })
      out.push({ key: "even", label: "Even out the split" })
    }
    out.push({ key: "add", label: "Put an app here" })
    var claimed = false
    var i
    for (i = 0; i < pinnedHere.length; i++) {
      if (pinnedHere[i].slots.indexOf(menuSlot) !== -1) claimed = true
    }
    for (i = 0; i < caughtHere.length; i++) {
      if (caughtHere[i].slots.indexOf(menuSlot) !== -1) claimed = true
    }
    if (claimed) out.push({ key: "clear", label: "Clear the apps here" })
    return out
  }

  // Recomputed on purpose rather than bound to `config`: a drag rewrites the
  // document on every frame, and a bound list would rebuild all of these rows
  // sixty times a second while the user is trying to aim a divider.
  property var pinnedHere: []
  property var caughtHere: []
  property var slotApps: []
  property var appRows: ({ rows: [], hidden: 0 })
  property var missingApps: []

  // Launches whose window has not turned up yet, and the classes that were
  // already on screen when they started. A desktop entry cannot always say
  // what its windows will be called, so the pin learns it from what opens.
  // Windows per class per workspace, from the same poll: a pin asking for
  // three terminals is only satisfied once three are actually here.
  property var windowsByWorkspace: ({})
  property var tiledWindowsByWorkspace: ({})
  property var requestedLaunches: []
  property string windowReadError: ""

  // Which terminal to wrap a `Terminal=true` app in. Detected once: the user's
  // xdg preference if we know it, otherwise the first one installed.
  property string terminalId: ""

  property var pendingLaunches: []
  property var launchBaseline: ({})

  // Furnishing the session by itself. `autostartDone` is this copy of the
  // panel having had its turn — won or lost — and the claim below is what
  // makes the turn happen once for the machine rather than once per monitor.
  property bool autostartDone: false
  property bool autostartWanted: false

  readonly property bool autostartHere: Model.isAutostart(config, selectedWorkspace)
  readonly property bool followLaunches: Model.activeProfile(config).followLaunch === true

  // Everything the search can find: the apps installed on the machine, plus
  // whatever has a window open. Desktop entries come first so an app the
  // machine knows keeps its readable name and its launch command, and a bare
  // window class is only used for something with no entry at all.
  property var appCatalog: []
  property var appNames: ({})

  function rebuildCatalog() {
    var out = []
    var names = {}
    var entries = DesktopEntries.applications ? DesktopEntries.applications.values : []
    var i
    for (i = 0; i < entries.length; i++) {
      var entry = entries[i]
      if (!entry || entry.noDisplay) continue
      // StartupWMClass is the class the window will actually have; the entry
      // id is the best guess when the file does not say. Some packaged entries
      // ship the substitution token instead of a class (Chromium's reads
      // `@@startup_wm_class`), which would pin a class no window ever has.
      var match = String(entry.startupClass || "")
      if (match.length === 0 || match.indexOf("@@") !== -1) match = String(entry.id || "")
      if (match.length === 0) continue
      // Each parsed argument is quoted, so a URL or a path with shell syntax in
      // it runs as one literal argument. The raw `execString` is never used:
      // it is unparsed text that the shell would interpret.
      var command = Model.shellCommandFromArgs(entry.command)
      out.push({
        match: match, name: String(entry.name || match), command: command,
        terminal: entry.runInTerminal === true, running: false
      })
      names[match] = String(entry.name || match)
    }
    // Mark the entries whose app is open rather than appending a duplicate:
    // the search keeps the first entry per class, and a running app should
    // still rank above one that is merely installed.
    var open = {}
    for (i = 0; i < runningApps.length; i++) open[runningApps[i]] = true
    for (i = 0; i < out.length; i++) {
      if (open[out[i].match]) {
        out[i].running = true
        delete open[out[i].match]
      }
    }
    for (var cls in open) {
      out.push({ match: cls, name: cls, command: "", terminal: false, running: true })
    }
    appCatalog = out
    appNames = names
  }

  // What to call an app on screen: what the pin remembers, then the machine's
  // own name for it, then the raw class.
  property var pinNames: ({})

  function appNameFor(match) {
    return pinNames[match] || appNames[match] || match
  }

  // Windows past the last place are a drawing rule, and the canvas draws them
  // on its own: `drawnCount` asks slotRects for the stacking overflow would
  // make, so the extra tiles are already there to look at, click and pin to.
  //
  // This writes that drawing down, and it is a button rather than something
  // the panel does on its own. A layout is a document: what is open on the
  // workspace right now is not an edit to it, and growing it behind the user's
  // back rewrote a shape they had built — forking the preset it came from,
  // hiding the underfill choice, and turning `rescale` into `hold` for good,
  // because a grown shape has more places than weights and `ratioRects` reads
  // that as a deliberate split.
  readonly property bool canKeepOverflowPlaces: selectedLayout !== null
    && selectedLayout.kind !== "grid"
    && selectedWindowCount > Model.totalCells(selectedLayout.cells)
    && Model.totalCells(selectedLayout.cells) < Model.MAX_SLOTS

  function keepOverflowPlaces() {
    var layout = selectedLayout
    if (!canKeepOverflowPlaces || canvas.dragging) return
    var windows = selectedWindowCount
    editSelectedLayout(function(draft) {
      var shape = Model.growForCount(draft.weights, draft.cells, draft.overflow, windows)
      draft.weights = shape.weights
      draft.cells = shape.cells
    })
  }

  function refreshAppState() {
    var named = {}
    var all = Model.pinEntries(config)
    for (var p = 0; p < all.length; p++) {
      if (all[p].name !== "") named[all[p].match] = all[p].name
    }
    // A caught app may never have been pinned anywhere, so its readable name
    // has to come from its catch or the canvas prints a raw class.
    var caught = Model.catchedApps(config)
    for (var c = 0; c < caught.length; c++) {
      if (caught[c].name !== "" && !named[caught[c].match]) named[caught[c].match] = caught[c].name
    }
    pinNames = named

    pinnedHere = Model.pinsForWorkspace(config, selectedWorkspace)
    caughtHere = Model.catchesForWorkspace(config, selectedWorkspace, selectedMonitor)
    var slots = Model.slotApps(config, selectedWorkspace, selectedMonitor)
    var labelled = []
    for (var i = 0; i < slots.length; i++) {
      var names = []
      for (var j = 0; j < slots[i].length; j++) names.push(appNameFor(slots[i][j]))
      labelled.push(names)
    }
    slotApps = labelled
    appRows = Model.searchApps(config, selectedWorkspace, appCatalog, appQuery, 6)
    missingApps = Model.missingApps(config, selectedWorkspace, appCatalog,
      windowsByWorkspace[String(selectedWorkspace)], tiledWindowsByWorkspace[String(selectedWorkspace)])
  }

  onAppQueryChanged: refreshAppState()
  onSelectedWorkspaceChanged: {
    refreshAppState()
    if (appEditor) appEditor.opened = false
  }
  onRunningAppsChanged: {
    rebuildCatalog()
    refreshAppState()
  }

  Connections {
    target: store
    function onRevisionChanged() {
      if (!canvas.dragging) root.refreshAppState()
    }
  }

  // Exposed to the bar widget so its icon can be a picture of the layout the
  // monitor's active workspace is running.
  readonly property var activeMonitorWorkspace: panel.screen
    ? (panelMonitor ? panelMonitor.activeWorkspace : null)
    : Hyprland.focusedWorkspace
  readonly property string focusedWorkspaceKey: Model.workspaceKey(activeMonitorWorkspace)
    || (hasMonitorBlocks ? String(monitorBlock * Model.MONITOR_SLOTS + 1) : "1")
  readonly property int focusedWorkspaceId: activeMonitorWorkspace ? activeMonitorWorkspace.id
    : (hasMonitorBlocks ? monitorBlock * Model.MONITOR_SLOTS + 1 : 1)
  readonly property string focusedWorkspaceLabel: displayWorkspaceLabel(focusedWorkspaceKey, false)
  readonly property string globalFocusedWorkspaceKey: Model.workspaceKey(Hyprland.focusedWorkspace)
    || focusedWorkspaceKey
  readonly property string focusedLayoutId: workspaceLayoutId(focusedWorkspaceKey,
    workspaceMonitors[focusedWorkspaceKey])
  readonly property var focusedLayout: Model.findLayout(config, focusedLayoutId)
  readonly property string activeProfileName: profile ? profile.name : ""
  onActiveProfileNameChanged: if (appEditor) appEditor.opened = false
  readonly property bool managingFocused: Model.isWorkspaceManaged(config, focusedWorkspaceKey,
    workspaceMonitors[focusedWorkspaceKey]) && !Model.isBuiltin(focusedLayoutId)

  function workspaceLayoutId(workspace, monitor) {
    if (Model.isWorkspaceManaged(config, workspace, monitor)) {
      return Model.layoutIdForWorkspace(config, workspace, monitor)
    }
    return sync.liveWorkspaceLayouts[Model.workspaceKey(workspace)] || "dwindle"
  }

  readonly property real screenAspect: {
    var screen = panel.screen
    if (screen && screen.width > 0 && screen.height > 0) return screen.width / screen.height
    return 16 / 9
  }

  readonly property var workspaceRow: {
    var ids = []
    var i
    var values = Hyprland.workspaces ? Hyprland.workspaces.values : []
    if (hasMonitorBlocks) {
      var own = Model.blockWorkspaceIds(monitorBlock)
      var guests = []
      for (i = 0; i < values.length; i++) {
        var key = Model.workspaceKey(values[i])
        if (key === null || own.indexOf(key) !== -1) continue
        var onThisMonitor = monitorName !== "" && values[i].monitor
          && String(values[i].monitor.name || "") === monitorName
        if (onThisMonitor && guests.indexOf(key) === -1) guests.push(key)
      }
      guests.sort(Model.compareWorkspaceKeys)
      return own.concat(guests)
    }
    for (i = 0; i < values.length; i++) {
      var k = Model.workspaceKey(values[i])
      if (k !== null && ids.indexOf(k) === -1) ids.push(k)
    }
    var hasNamed = ids.some(function(id) { return id.indexOf("name:") === 0 })
    if (!hasNamed) {
      for (i = 1; i <= 10; i++) if (ids.indexOf(String(i)) === -1) ids.push(String(i))
    }
    ids.sort(Model.compareWorkspaceKeys)
    return ids
  }

  onWorkspaceRowChanged: {
    if (workspaceRow.length === 0) return
    if (selectedWorkspace === "" || workspaceRow.indexOf(selectedWorkspace) === -1) {
      if (focusedWorkspaceKey !== "") {
        selectedWorkspace = focusedWorkspaceKey
        workspacePinned = false
      }
    }
  }

  readonly property var allWorkspaceIds: {
    var ids = []
    var i
    var values = Hyprland.workspaces ? Hyprland.workspaces.values : []
    for (i = 0; i < values.length; i++) {
      var key = Model.workspaceKey(values[i])
      if (key !== null && ids.indexOf(key) === -1) ids.push(key)
    }
    if (hasMonitorBlocks) {
      for (var mon in monitorBlocks) {
        var blockIds = Model.blockWorkspaceIds(monitorBlocks[mon])
        for (i = 0; i < blockIds.length; i++) {
          if (ids.indexOf(blockIds[i]) === -1) ids.push(blockIds[i])
        }
      }
    } else {
      var hasNamed = ids.some(function(id) { return id.indexOf("name:") === 0 })
      if (!hasNamed) {
        for (i = 1; i <= 10; i++) if (ids.indexOf(String(i)) === -1) ids.push(String(i))
      }
    }
    ids.sort(Model.compareWorkspaceKeys)
    return ids
  }

  // The overview is a fullscreen overlay of its own, opened by `overview` on
  // the command line. `overviewOpen` is the request. `overviewFresh` turns
  // true once a window read made after the request is back, so the overview
  // never shows what was open the last time someone looked.
  property bool overviewOpen: false
  property bool overviewFresh: false
  // Turns true on the first request and stays true, so the overview is built
  // once, on demand, and not at startup on every monitor.
  property bool overviewWanted: false

  // The monitor this copy of the panel is drawn on. Other copies read it to
  // find the one on the focused monitor.
  readonly property string screenName: panel.screen ? String(panel.screen.name || "") : ""

  // Width over height per monitor name, so a workspace on a portrait screen
  // is drawn portrait even when the overview opens on a landscape one.
  readonly property var monitorAspects: {
    var out = ({})
    var values = Hyprland.monitors ? Hyprland.monitors.values : []
    for (var i = 0; i < values.length; i++) {
      var ipc = values[i].lastIpcObject || ({})
      var aspect = Model.monitorAspect(values[i].width, values[i].height, ipc.transform)
      if (aspect !== null) out[String(values[i].name || "")] = aspect
    }
    return out
  }

  // What the overview draws: every workspace with a window on it, and the one
  // in view, in the strip's order. Each row carries its shape, the name of
  // that shape, and the apps open there. Empty while the overview is shut,
  // so the 700ms panel poll does not rebuild rows nobody sees.
  readonly property var overviewRow: {
    if (!root.overviewOpen) return []
    var out = []
    var rows = Model.overviewWorkspaces(root.windowsByWorkspace, root.globalFocusedWorkspaceKey)
    var distinctMonitors = ({})
    var monitorCount = 0
    for (var m = 0; m < rows.length; m++) {
      var mon = root.workspaceMonitors[rows[m].key] || ""
      if (mon !== "" && !distinctMonitors[mon]) {
        distinctMonitors[mon] = true
        monitorCount++
      }
    }
    for (var i = 0; i < rows.length; i++) {
      var key = rows[i].key
      var names = []
      for (var j = 0; j < rows[i].apps.length; j++) {
        var app = rows[i].apps[j]
        var label = root.appNameFor(app.match)
        names.push(app.count > 1 ? label + " ×" + app.count : label)
      }
      var monitor = root.workspaceMonitors[key] || ""
      var ownerBlock = monitor !== "" && root.monitorBlocks[monitor] !== undefined
        ? root.monitorBlocks[monitor] : null
      var layoutId = root.workspaceLayoutId(key, monitor)
      var layout = Model.findLayout(root.config, layoutId)
      var entry = root.libraryEntry(layoutId)
      var windows = root.tiledCounts[key]
      var wsLabel = root.displayWorkspaceLabel(key, false, ownerBlock)
      if (root.hasMonitorBlocks && monitorCount > 1 && monitor !== "") {
        wsLabel = wsLabel + " (" + monitor + ")"
      }
      out.push({
        workspace: key,
        label: wsLabel,
        focused: key === root.globalFocusedWorkspaceKey,
        // A Hyprland built-in still gets a picture, drawn faint, the way the
        // strip and the bar icon draw it.
        layout: layout || (entry ? entry.thumb : null),
        builtin: !layout,
        layoutName: entry ? entry.name : layoutId,
        windows: windows === undefined ? 0 : windows,
        apps: names.join(", "),
        aspect: root.monitorAspects[monitor] || 0
      })
    }
    return out
  }

  // The number the overview's "new workspace" card goes to, or "" when every
  // number is in use.
  readonly property string overviewFreeWorkspace: {
    var taken = []
    for (var i = 0; i < overviewRow.length; i++) taken.push(overviewRow[i].workspace)
    return Model.freeWorkspace(taken, hasMonitorBlocks ? { block: focusedMonitorBlock } : null) || ""
  }
  readonly property string overviewFreeWorkspaceLabel: {
    if (overviewFreeWorkspace === "") return ""
    var label = displayWorkspaceLabel(overviewFreeWorkspace, false, focusedMonitorBlock)
    if (!hasMonitorBlocks) return label
    var focusedMon = Hyprland.focusedMonitor ? String(Hyprland.focusedMonitor.name || "") : ""
    var distinct = ({})
    var count = 0
    for (var i = 0; i < overviewRow.length; i++) {
      var mon = workspaceMonitors[overviewRow[i].workspace] || ""
      if (mon !== "" && !distinct[mon]) {
        distinct[mon] = true
        count++
      }
    }
    if (count > 1 && focusedMon !== "") return label + " (" + focusedMon + ")"
    return label
  }
  readonly property int overviewBlockBase: hasMonitorBlocks
    ? focusedMonitorBlock * Model.MONITOR_SLOTS : 0

  readonly property var library: {
    var out = [
      { id: "dwindle", name: "Dwindle", builtin: true, thumb: { weights: [50, 50], overflow: "last" } },
      { id: "master", name: "Master", builtin: true, thumb: { weights: [62, 38], overflow: "last" } },
      { id: "scrolling", name: "Scroll", builtin: true, thumb: { weights: [40, 40, 20], overflow: "extend" } }
    ]
    for (var i = 0; i < layouts.length; i++) {
      out.push({ id: layouts[i].id, name: layouts[i].name, builtin: false, thumb: layouts[i] })
    }
    return out
  }

  function libraryEntry(id) {
    for (var i = 0; i < library.length; i++) {
      if (library[i].id === id) return library[i]
    }
    return null
  }

  // -------------------------------------------------------------- lifecycle

  function openFromHotkey() { open() }

  // The panel and the overview are two answers to the same question, so only
  // one of them is on screen at a time. The overview waits for a fresh window
  // read. If that read hangs, `overviewWait` shows the last one. Returns an
  // error for the command line, or "" when the overview opens.
  function openOverview() {
    overviewWanted = true
    if (overviewLoader.status !== Loader.Ready) {
      return "Cannot load the overview. It needs Omarchy 4.5 or later."
    }
    var copies = panelCopies()
    for (var i = 0; i < copies.length; i++) {
      if (copies[i].opened) copies[i].close()
    }
    overviewFresh = false
    overviewOpen = true
    refreshCounts()
    overviewWait.restart()
    return ""
  }

  function closeOverview() {
    overviewOpen = false
    overviewFresh = false
    overviewWait.stop()
  }

  function toggleOverview() {
    if (!overviewOpen) return openOverview()
    closeOverview()
    return ""
  }

  // Every copy of this panel, one per bar. The bar lists a plugin's own
  // widgets on every monitor, and each widget carries its panel.
  function panelCopies() {
    var out = []
    var widgets = bar && typeof bar.moduleWidgets === "function" ? bar.moduleWidgets(moduleName) : []
    for (var i = 0; i < widgets.length; i++) {
      var copy = widgets[i] ? widgets[i].panelItem : null
      if (copy && out.indexOf(copy) === -1) out.push(copy)
    }
    if (out.indexOf(root) === -1) out.push(root)
    return out
  }

  // The copy a command means: one that is already open, then the one on the
  // focused monitor, then this one. The bar picks its own widgets in the
  // same order.
  function focusedCopy() {
    var copies = panelCopies()
    var i
    for (i = 0; i < copies.length; i++) {
      if (copies[i].opened) return copies[i]
    }
    var monitor = Hyprland.focusedMonitor ? String(Hyprland.focusedMonitor.name || "") : ""
    for (i = 0; i < copies.length; i++) {
      if (monitor !== "" && copies[i].screenName === monitor) return copies[i]
    }
    return root
  }

  function togglePanel() {
    var copy = focusedCopy()
    if (copy.opened) copy.close()
    else summon()
  }

  // `close` and `hide` on the command line: every copy, and the overview.
  function closeAll() {
    closeOverview()
    var copies = panelCopies()
    for (var i = 0; i < copies.length; i++) copies[i].close()
  }

  // A card goes to its workspace, the way a chip in the strip does. A card
  // for the workspace in view only closes the overview: with Hyprland's
  // `workspace_back_and_forth` on, focusing it again would leave it.
  function activateOverviewWorkspace(workspace) {
    var key = Model.workspaceKey(workspace)
    closeOverview()
    if (key === null || key === globalFocusedWorkspaceKey) return
    var targetMon = workspaceMonitors[key] || (Hyprland.focusedMonitor ? String(Hyprland.focusedMonitor.name || "") : monitorName)
    var targetBlock = targetMon !== "" && monitorBlocks[targetMon] !== undefined ? monitorBlocks[targetMon] : focusedMonitorBlock
    if (bar) bar.run(focusCommandFor(key, targetMon, targetBlock))
  }

  // The "new workspace" card goes to an empty number and opens the panel
  // there, because a new workspace starts with the question of its shape.
  // Nothing is written until the user picks one. The panel waits for
  // Hyprland to report the move, or it opens on the workspace that was left.
  property string pendingPanelWorkspace: ""

  function newWorkspaceFromOverview(workspace) {
    var key = Model.workspaceKey(workspace)
    closeOverview()
    if (key === null) return
    if (key === globalFocusedWorkspaceKey) {
      summon()
      return
    }
    pendingPanelWorkspace = key
    panelAfterFocus.restart()
    var targetMon = workspaceMonitors[key] || (Hyprland.focusedMonitor ? String(Hyprland.focusedMonitor.name || "") : monitorName)
    var targetBlock = targetMon !== "" && monitorBlocks[targetMon] !== undefined ? monitorBlocks[targetMon] : focusedMonitorBlock
    if (bar) bar.run(focusCommandFor(key, targetMon, targetBlock))
  }

  Timer {
    id: overviewWait
    interval: 300
    onTriggered: if (root.overviewOpen) root.overviewFresh = true
  }

  // A move that Hyprland does not report in this time did not happen, so the
  // panel stays shut rather than open on the wrong workspace.
  Timer {
    id: panelAfterFocus
    interval: 1500
    onTriggered: root.pendingPanelWorkspace = ""
  }

  // While the overview is up, a window that opens, closes or moves redraws
  // it. Hyprland reports each one on its event socket, so nothing polls.
  Connections {
    target: Hyprland
    enabled: root.overviewOpen
    function onRawEvent(event) {
      if (["openwindow", "closewindow", "movewindowv2", "changefloatingmode",
        "createworkspacev2", "destroyworkspacev2", "moveworkspacev2", "changeworkspaceid",
        "renameworkspace"].indexOf(event.name) !== -1) {
        overviewEvents.restart()
      }
    }
  }

  // Events come in bursts, and a read already under way would miss the end
  // of one, so the read waits until the burst and the earlier read are done.
  Timer {
    id: overviewEvents
    interval: 60
    onTriggered: {
      if (countProcess.running) overviewEvents.restart()
      else root.refreshCounts()
    }
  }

  onOpenedChanged: {
    armedDelete = ""
    creatingProfile = false
    // The overview is the other way in. Opening the panel puts it away, in
    // whichever copy opened it.
    if (opened) {
      var copies = panelCopies()
      for (var c = 0; c < copies.length; c++) copies[c].closeOverview()
    }
    // A search, an aimed slot and an open menu are all about the moment they
    // were made in. Reopening the panel should not resume someone else's
    // half-finished sentence.
    menuSlot = 0
    selectedSlot = 0
    appQuery = ""
    appSearch.text = ""
    appEditor.opened = false
    if (opened) {
      workspacePinned = false
      if (focusedWorkspaceKey !== "") selectedWorkspace = focusedWorkspaceKey
      refreshCounts()
      refreshAppState()
    }
  }

  onFocusedWorkspaceKeyChanged: {
    if (!workspacePinned && !opened && focusedWorkspaceKey !== "") selectedWorkspace = focusedWorkspaceKey
  }

  onGlobalFocusedWorkspaceKeyChanged: {
    // The overview's "new workspace" card asked for the panel once Hyprland
    // arrives there.
    if (pendingPanelWorkspace !== "" && pendingPanelWorkspace === globalFocusedWorkspaceKey) {
      pendingPanelWorkspace = ""
      panelAfterFocus.stop()
      summon()
    }
  }

  function selectWorkspace(id) {
    selectedWorkspace = id
    workspacePinned = id !== focusedWorkspaceKey
    selectedSlot = 0
    menuSlot = 0
    armedDelete = ""
  }

  // ------------------------------------------------------------- edit paths

  // Editing one of the shipped layouts starts a copy instead of rewriting it.
  // The presets are a library to reach for, and quietly changing "Focus" the
  // first time a divider moves takes that away — on every workspace using it,
  // at that. Once a layout has been changed it is yours, and further edits go
  // straight to it rather than spawning a copy per drag.
  //
  // Returns the id to edit, having pushed the copy into `draft` and pointed
  // the current target at it.
  function forkPreset(draft, sourceId) {
    var source = Model.findLayout(draft, sourceId)
    if (!source || !Model.isPreset(source.id)) return sourceId
    var id = Model.customLayoutId(draft)
    var copy = JSON.parse(JSON.stringify(source))
    copy.id = id
    // Named plainly rather than after what it was forked from: it is your
    // layout now, and the field under the library is there to rename it.
    copy.name = Model.uniqueLayoutName(draft, "Custom")
    draft.layouts.push(copy)
    // The catches come with it. They are keyed by layout id, so a copy that
    // did not carry them would silently lose every place the shape was
    // keeping — the fork happens mid-drag and nobody would connect the two.
    var target = Model.findProfile(draft, draft.activeProfile)
    if (target && target.catches && target.catches[sourceId]) {
      target.catches[id] = JSON.parse(JSON.stringify(target.catches[sourceId]))
    }
    root.claim(draft, id)
    return id
  }

  // A drag: update in memory, push the spec to Hyprland, write nothing. The
  // canvas and the real windows move together and the disk stays quiet.
  function stageWeights(weights) {
    if (!selectedLayout) return
    var sourceId = selectedLayout.id
    var edited = sourceId
    store.stage(function(draft) {
      edited = root.forkPreset(draft, sourceId)
      for (var i = 0; i < draft.layouts.length; i++) {
        if (draft.layouts[i].id === edited) draft.layouts[i].weights = weights
      }
    })
    sync.preview(Model.findLayout(store.config, edited))
  }

  // The same path for a cross-grain drag: one slot's parts, staged in memory
  // and pushed to Hyprland, written on release like any other drag.
  function stageCells(slot, parts) {
    if (!selectedLayout) return
    var sourceId = selectedLayout.id
    var edited = sourceId
    store.stage(function(draft) {
      edited = root.forkPreset(draft, sourceId)
      for (var i = 0; i < draft.layouts.length; i++) {
        if (draft.layouts[i].id !== edited) continue
        var shape = Model.shapeSetCell(draft.layouts[i].weights, draft.layouts[i].cells, slot, parts)
        draft.layouts[i].cells = shape.cells
      }
    })
    sync.preview(Model.findLayout(store.config, edited))
  }

  // And the third level: the divider inside a divided part.
  function stagePieces(slot, part, pieces) {
    if (!selectedLayout) return
    var sourceId = selectedLayout.id
    var edited = sourceId
    store.stage(function(draft) {
      edited = root.forkPreset(draft, sourceId)
      for (var i = 0; i < draft.layouts.length; i++) {
        if (draft.layouts[i].id !== edited) continue
        var shape = Model.shapeSetPiece(draft.layouts[i].weights, draft.layouts[i].cells,
          slot, part, pieces)
        draft.layouts[i].cells = shape.cells
      }
    })
    sync.preview(Model.findLayout(store.config, edited))
  }

  // Release: persist. The service picks the file change up and re-emits the
  // full runtime, which is also what rewrites the Lua on disk.
  function commitLayout() {
    // The document may have grown a forked copy mid-drag, so what is saved is
    // whatever is in memory now rather than the layout the drag started on.
    if (!selectedLayout) return
    store.save(store.config)
    sync.sync()
  }

  function editSelectedLayout(change) {
    if (!selectedLayout) return
    var sourceId = selectedLayout.id
    store.mutate(function(draft) {
      var id = root.forkPreset(draft, sourceId)
      for (var i = 0; i < draft.layouts.length; i++) {
        if (draft.layouts[i].id === id) change(draft.layouts[i])
      }
    })
    refreshAppState()
    sync.sync()
  }

  // Assign a layout to one workspace by id, without going through the panel's
  // current target. What `set` on the command line does.
  function assignWorkspaceLayout(workspace, layoutId) {
    store.mutate(function(draft) {
      var target = Model.findProfile(draft, draft.activeProfile)
      if (!target) return
      target.assignments[String(workspace)] = layoutId
    })
    refreshAppState()
    sync.sync()
  }

  // Two workspaces trade numbers: Hyprland first, then the document, so a
  // swap the compositor refuses changes nothing on disk. The document half
  // runs from `onSwapped`, once Hyprland has confirmed. What `swap` on the
  // command line does. False when a swap is already underway.
  function swapWorkspaces(from, to) {
    return sync.swap(from, to)
  }

  Connections {
    target: sync
    function onWorkspacesRenamed(renames) {
      var next = Model.renamedWorkspaces(root.config, renames)
      if (next) store.save(next)
      if (renames[root.selectedWorkspace]) root.selectedWorkspace = renames[root.selectedWorkspace]
    }
    function onSwapped(from, to, profile) {
      var next = Model.swappedWorkspaces(root.config, from, to, profile)
      if (next) store.save(next)
      // The selection stays with the workspace it was on, which now has the
      // other number. With the panel open it would not follow focus by itself.
      if (selectedWorkspace === from) selectedWorkspace = to
      else if (selectedWorkspace === to) selectedWorkspace = from
      // Omarchy's Super+L files are keyed by number too, and would put the
      // old layouts back on the next press. The next press recreates them.
      toggles.forget([from, to])
      // Hyprland announces a renumbering as `changeworkspaceid`, which
      // Quickshell does not follow, so its view of the two numbers is stale:
      // the wrong monitors, a focused workspace that no longer exists, and
      // windows still listed under their old numbers, which is what the bar
      // reads to grey out an empty workspace. Asking it to re-read all three
      // brings them up to date, and the monitor change that answers re-syncs
      // with the right defaults.
      Hyprland.refreshWorkspaces()
      Hyprland.refreshMonitors()
      Hyprland.refreshToplevels()
      root.refreshAppState()
      // The Lua parked each workspace's own layout on its new number before
      // moving it, so this reissues the same rules and re-tiles nothing.
      sync.sync()
    }
    function onSwapFailed(from, to, message) {
      console.warn("workspace-layout: workspaces " + from + " and " + to +
        " were not swapped:", message)
    }
  }

  // The one place a pin is written. Everything a pin remembers that the caller
  // did not mention is carried over — the readable name, and the command that
  // produced its window. Losing the command silently unlaunches the app: no
  // desktop entry mentions `omarchy.wsl.nvim`, so nothing else knows how to
  // start it, and the workspace quietly has nothing to open.
  function writePin(draft, match, changes) {
    var target = Model.findProfile(draft, draft.activeProfile)
    if (!target) return
    if (!target.pins) target.pins = ({})
    var previous = target.pins[match] || {}
    var pin = {
      workspace: changes.workspace !== undefined ? changes.workspace : previous.workspace,
      slots: changes.slots !== undefined ? changes.slots : (previous.slots || [])
    }
    var name = changes.name || previous.name || ""
    var command = changes.command || previous.command || ""
    if (name !== "") pin.name = name
    if (command !== "") pin.command = command
    var group = changes.group !== undefined ? changes.group : previous.group
    if (group > 0) pin.group = group
    target.pins[match] = Model.normalizePin(pin)
  }

  // Pin an app to a workspace and a set of places, without the aiming the
  // panel does. What `pin` on the command line does.
  function setPin(match, workspace, slots) {
    store.mutate(function(draft) {
      root.writePin(draft, match, { workspace: String(workspace), slots: slots })
    })
    refreshAppState()
    sync.sync()
    sync.gather(match, String(workspace))
  }

  // Catch an app in a layout's places, without the aiming the panel does.
  // What `catchapp` on the command line does.
  function setCatch(layoutId, match, slots) {
    store.mutate(function(draft) {
      root.writeCatch(draft, layoutId, match, slots, "")
    })
    refreshAppState()
    sync.sync()
  }

  function assignLayout(layoutId) {
    store.mutate(function(draft) { root.claim(draft, layoutId) })
    sync.sync()
  }

  // ------------------------------------------------------------------- pins

  // The one place a catch is written. Mirrors `writePin`, minus everything a
  // pin knows about starting an app: a catch never launches anything, it only
  // says which place is being kept for it.
  function writeCatch(draft, layoutId, match, slots, name) {
    var target = Model.findProfile(draft, draft.activeProfile)
    if (!target) return
    if (!target.catches) target.catches = ({})
    if (!target.catches[layoutId]) target.catches[layoutId] = ({})
    if (slots.length === 0) {
      delete target.catches[layoutId][match]
      // An empty layout entry would sit in the document being drawn and never
      // used; `normalizeCatches` drops it on the next read anyway.
      var left = false
      for (var other in target.catches[layoutId]) { left = true; break }
      if (!left) delete target.catches[layoutId]
      return
    }
    var previous = target.catches[layoutId][match]
    var rule = { slots: slots }
    var label = name || (previous && previous.name) || ""
    if (label !== "") rule.name = label
    target.catches[layoutId][match] = rule
  }

  // Catching is a layout property, not a workspace one: it follows the shape,
  // so the same app takes the same place on every workspace running it and on
  // whatever workspace that layout is moved to next. Nothing is moved — which
  // is the point. A terminal you want on six workspaces cannot be pinned to
  // one of them, but every one of those workspaces can keep it a place.
  function catchApp(match, name) {
    var clean = Model.normalizeAppMatch(match)
    if (clean === null) return
    var layout = selectedLayout
    if (!layout || Model.isBuiltin(layout.id)) return
    var slot = selectedSlot
    if (slot < 1) return
    var label = Model.normalizeAppMatch(name)
    if (label === clean) label = null
    var sourceId = layout.id
    store.mutate(function(draft) {
      // A catch is an edit to the layout, so a preset forks first the same way
      // a drag does — otherwise catching an app on "Focused" would put it on
      // every workspace that ever picked the preset.
      var id = root.forkPreset(draft, sourceId)
      var rules = Model.catchEntries(draft, id)
      var next = []
      for (var i = 0; i < rules.length; i++) {
        if (rules[i].match !== clean) continue
        next = rules[i].slots.slice()
        break
      }
      // Same gesture as a pin: aiming at a second tile gives the app a second
      // place, and clicking one it already holds takes that one back.
      var at = next.indexOf(slot)
      if (at === -1) next.push(slot)
      else next.splice(at, 1)
      next.sort(function(a, b) { return a - b })
      root.writeCatch(draft, id, clean, next, label || "")
    })
    appQuery = ""
    appSearch.text = ""
    refreshAppState()
    sync.sync()
  }

  // Pinning is a workspace property, not a layout one: it works the same on a
  // workspace running Dwindle, and it survives every layout change made after.
  function pinApp(match, name) {
    var clean = Model.normalizeAppMatch(match)
    if (clean === null) return
    var workspace = String(selectedWorkspace)
    var slot = selectedSlot
    // Kept only when the class cannot say it: an app pinned from its launcher
    // may open windows under a class nobody would recognise.
    var label = Model.normalizeAppMatch(name)
    if (label === clean) label = null
    store.mutate(function(draft) {
      var target = Model.findProfile(draft, draft.activeProfile)
      if (!target) return
      if (!target.pins) target.pins = ({})
      var previous = target.pins[clean]
      // A pin moving between workspaces keeps the slots it was given: an app
      // that belongs on the right belongs on the right here too.
      var next = (previous && previous.slots instanceof Array) ? previous.slots.slice() : []
      if (slot > 0) {
        // An app is not one window. Aiming at a second tile gives it a second
        // place — two terminals can hold the left and right thirds — and
        // clicking a tile it already holds takes that one back.
        var at = next.indexOf(slot)
        if (previous && previous.group) next = at === -1 ? [slot] : []
        else if (at === -1) next.push(slot)
        else next.splice(at, 1)
      }
      root.writePin(draft, clean, { workspace: workspace, slots: next, name: label || "" })
    })
    appQuery = ""
    appSearch.text = ""
    refreshAppState()
    sync.sync()
    // The rule only catches windows that open from here on, so collect the
    // ones already running. Only on the click that made the pin — a plain
    // sync must never yank a window the user has since moved on purpose.
    sync.gather(clean, workspace)
  }

  function unpinApp(match) {
    store.mutate(function(draft) {
      var target = Model.findProfile(draft, draft.activeProfile)
      if (target && target.pins) delete target.pins[match]
    })
    refreshAppState()
    sync.sync()
  }

  function editAppPin(match) {
    var pin = profile && profile.pins ? profile.pins[match] : null
    appEditor.edit(match, pin, pin ? pin.workspace : selectedWorkspace, selectedSlot)
    Qt.callLater(function() {
      if (appEditor.opened) scroller.contentItem.contentY = Math.max(0,
        Math.min(appEditor.y, content.implicitHeight - scroller.height))
    })
  }

  function saveAppPin(original, match, workspace, slots, command, name, group) {
    if (!editable) return false
    var previous = Model.activeProfile(config).pins[original]
    var wasGrouped = previous && previous.group > 0
    var next = Model.editedPin(config, original, match, workspace, slots, command, name, group)
    if (!next || !store.save(next)) return false
    appEditor.opened = false
    refreshAppState()
    sync.sync()
    sync.gather(match, workspace)
    if (wasGrouped && Number(group) === 0) sync.ungroup(match, workspace)
    return true
  }

  // What actually gets run for an app. A `Terminal=true` entry is a command,
  // not a window: it needs a terminal wrapped around it, and that terminal has
  // to be told to call its window by the class the pin was written against, or
  // the window arrives as the terminal and the pin never matches it.
  function launchCommandFor(app) {
    if (!app.terminal) return app.command
    // Not the class the pin asks for: GTK refuses an app id without a dot, so
    // the terminal is given a name of ours, and the pin learns it from the
    // window that appears — along with this command, which is the only record
    // of how such a window is made.
    return Model.terminalLaunch(terminalId,
      Model.terminalClassFor(app.match, app.workspace, config), app.command)
  }

  // Start the workspace, rather than starting apps one at a time: everything
  // pinned here that is not already on screen, in one press. A manual press can
  // follow the first app to its workspace; login furnishing always stays put.
  function launchMissing(workspace, list, follow) {
    if (!editable || list.length === 0) return

    var waiting = []
    var followNext = follow === true
    for (var i = 0; i < list.length; i++) {
      // One window per place the app was given: an app pinned to three slots
      // wants three windows, and one press should furnish the workspace.
      var wanted = Math.max(1, Number(list[i].count) || 1)
      var command = root.launchCommandFor(list[i])
      if (command === "") continue
      waiting.push({
        match: list[i].match, name: list[i].name,
        workspace: workspace, command: command
      })
      for (var c = 0; c < wanted; c++) {
        sync.launch(command, workspace, followNext)
        followNext = false
      }
    }
    // A second batch joins the first rather than replacing it — a login
    // furnishing two workspaces is two calls — and the baseline stays what was
    // on screen before any of them started, so a window opened by the first
    // batch still reads as fresh for the launch that asked for it.
    if (pendingLaunches.length === 0) {
      var baseline = {}
      for (var j = 0; j < runningApps.length; j++) baseline[runningApps[j]] = true
      launchBaseline = baseline
    }
    pendingLaunches = pendingLaunches.concat(waiting)
    launchWatch.restart()
  }

  function requestLaunch(workspace, follow) {
    if (!editable) return
    for (var i = 0; i < requestedLaunches.length; i++) {
      if (requestedLaunches[i].workspace === workspace) return
    }
    requestedLaunches = requestedLaunches.concat([{ workspace: workspace, follow: follow,
      profile: activeProfileName }])
    refreshCounts()
  }

  function launchRequested() {
    if (!editable) return
    var requests = requestedLaunches
    requestedLaunches = []
    for (var i = 0; i < requests.length; i++) {
      var request = requests[i]
      if (request.profile !== activeProfileName) continue
      var missing = Model.missingApps(config, request.workspace, appCatalog,
        windowsByWorkspace[request.workspace], tiledWindowsByWorkspace[request.workspace])
      launchMissing(request.workspace, missing, request.follow)
    }
  }

  // Whether a manual launch follows the app to its workspace. Kept per profile
  // beside the pins, so a work profile can follow while another stays quiet.
  function toggleFollowLaunch() {
    store.mutate(function(draft) {
      var target = Model.findProfile(draft, draft.activeProfile)
      if (!target) return
      target.followLaunch = !target.followLaunch
    })
  }

  // Whether this workspace furnishes itself at login. Kept on the profile
  // beside the pins it opens, so switching profiles switches this too.
  function toggleAutostart(workspace) {
    store.mutate(function(draft) {
      var target = Model.findProfile(draft, draft.activeProfile)
      if (!target) return
      target.autostart = Model.toggledAutostart(target.autostart, workspace)
    })
  }

  // Won the claim: read what is on screen right now — the poll only runs while
  // the panel is open, and at login it never has been — and furnish from that.
  function beginAutostart() {
    autostartWanted = true
    refreshCounts()
  }

  // Every marked workspace, each opening only what it is short of. Apps that
  // survived into this session are left exactly where they are.
  function furnishSession() {
    var plan = Model.autostartPlan(config, appCatalog, windowsByWorkspace, tiledWindowsByWorkspace)
    for (var i = 0; i < plan.length; i++) root.launchMissing(plan[i].workspace, plan[i].apps, false)
  }

  // What actually opened. A pin whose class was a guess from a desktop entry
  // gets corrected here, which is what makes it work the second time — and,
  // because the window is gathered straight after, the first time too.
  function adoptLaunched(classes) {
    if (pendingLaunches.length === 0) return
    var i

    var open = {}
    for (i = 0; i < classes.length; i++) open[classes[i]] = true

    // Anything whose guess was right needs no correcting.
    var waiting = []
    for (i = 0; i < pendingLaunches.length; i++) {
      if (!open[pendingLaunches[i].match]) waiting.push(pendingLaunches[i])
    }

    var pinned = {}
    var entries = Model.pinEntries(config)
    for (i = 0; i < entries.length; i++) pinned[entries[i].match] = true

    var fresh = []
    for (i = 0; i < classes.length; i++) {
      if (!launchBaseline[classes[i]] && !pinned[classes[i]]) fresh.push(classes[i])
    }

    var pairs = Model.matchLaunchedWindows(waiting, fresh)
    for (i = 0; i < pairs.length; i++) {
      var launched = ""
      for (var w = 0; w < waiting.length; w++) {
        if (waiting[w].match === pairs[i].match) launched = waiting[w].command || ""
      }
      root.rewritePin(pairs[i].match, pairs[i].become, launched)
    }

    var settled = {}
    for (i = 0; i < pairs.length; i++) settled[pairs[i].match] = true
    var rest = []
    for (i = 0; i < waiting.length; i++) {
      if (!settled[waiting[i].match]) rest.push(waiting[i])
    }
    pendingLaunches = rest
  }

  // Move a pin onto the class its windows really carry, keeping everything
  // else about it — including the readable name, which is all that would be
  // left of "Discord" once the class becomes a Chromium app id.
  function rewritePin(from, to, command) {
    if (from === to) return
    var workspace = ""
    store.mutate(function(draft) {
      var target = Model.findProfile(draft, draft.activeProfile)
      if (!target || !target.pins || !target.pins[from]) return
      var pin = target.pins[from]
      workspace = pin.workspace
      // The command goes with the class it produced: for a terminal app that
      // is the only record of how to make such a window again.
      var next = {
        workspace: pin.workspace,
        slots: pin.slots,
        name: pin.name || from,
        command: command || pin.command || "",
        group: pin.group || 0
      }
      delete target.pins[from]
      root.writePin(draft, to, next)
    })
    if (workspace === "") return
    refreshAppState()
    sync.sync()
    // The rule was installed too late for the window that taught us the class,
    // so bring that one over by hand.
    sync.gather(to, workspace)
  }

  // A tile is numbered by the order it fills, which is not where it sits: in a
  // 25/50/25 the centre fills first. Editing the shape means editing the slot
  // at that *position*, so the two have to be mapped.
  function slotPosition(slot) {
    var positions = Model.rectSlotPositions(selectedLayout, canvas.drawnCount)
    var at = positions[slot - 1]
    return at === undefined ? -1 : at
  }

  function openSlotMenu(slot, x, y) {
    var point = canvas.mapToItem(keyCatcher, x, y)
    menuX = point.x
    menuY = point.y
    menuWorkspace = ""
    menuSlot = slot
  }

  function openWorkspaceMenu(workspace, item, x, y) {
    var point = item.mapToItem(keyCatcher, x, y)
    menuX = point.x
    menuY = point.y
    menuSlot = 0
    menuWorkspace = workspace
  }

  function closeSlotMenu() {
    menuSlot = 0
    menuWorkspace = ""
  }

  function runWorkspaceMenu(key) {
    var workspace = menuWorkspace
    closeSlotMenu()
    if (workspace === "") return
    if (key === "handback") resetWorkspace(workspace)
    else if (key === "capture") captureWorkspace(workspace)
    else if (key === "clearapps") clearWorkspaceApps(workspace)
    else if (key.indexOf("swap:") === 0) swapWorkspaces(workspace, key.slice(5))
  }

  // The workspaces this one could trade numbers with from the menu: every
  // numbered workspace in the strip, empty ones included, in the strip's
  // order. Nothing is offered while a swap is underway.
  function swapTargets(workspace) {
    var self = Model.normalizeWorkspaceId(workspace)
    if (self === null || sync.swapping) return []
    var selfBlock = Model.workspaceBlockOf(self)
    return workspaceRow.filter(function(id) {
      if (Model.normalizeWorkspaceId(id) === null || id === self) return false
      if (hasMonitorBlocks && Model.workspaceBlockOf(id) !== selfBlock) return false
      return true
    })
  }

  // One workspace back to Hyprland's own tiling, without touching the rest:
  // the layout goes, and so do the apps that were sent here, because a pin
  // pointing at a slot of a layout that is gone is just a surprise waiting.
  function resetWorkspace(workspace) {
    var key = String(workspace)
    store.mutate(function(draft) {
      var target = Model.findProfile(draft, draft.activeProfile)
      if (!target) return
      target.assignments[key] = key.indexOf("name:") === 0 ? "hyprland" : "dwindle"
      if (target.pins) {
        for (var match in target.pins) {
          if (target.pins[match].workspace === key) delete target.pins[match]
        }
      }
      target.autostart = Model.withoutAutostart(target.autostart, key)
    })
    if (String(selectedWorkspace) === key) selectedSlot = 0
    refreshAppState()
    sync.sync()
  }

  function clearWorkspaceApps(workspace) {
    var key = String(workspace)
    store.mutate(function(draft) {
      var target = Model.findProfile(draft, draft.activeProfile)
      if (!target) return
      for (var match in (target.pins || {})) {
        if (target.pins[match].workspace === key) delete target.pins[match]
      }
      target.autostart = Model.withoutAutostart(target.autostart, key)
    })
    refreshAppState()
    sync.sync()
  }

  // ---------------------------------------------------------------- capture

  // Read the workspace back into a layout: the shape the windows are already
  // in, plus a pin for every app saying which place it was in.
  property string captureFor: ""

  function captureWorkspace(workspace) {
    captureFor = workspace
    if (!captureProcess.running) captureProcess.running = true
  }

  function applyCapture(shot, workspace) {
    if (!shot) return
    var key = String(workspace)
    var id = Model.uniqueLayoutId(config, "workspace-" + key)
    store.mutate(function(draft) {
      var layout = JSON.parse(JSON.stringify(shot.layout))
      layout.id = id
      var captureMon = root.workspaceMonitors[key] || ""
      var captureBase = "Workspace " + root.displayWorkspaceLabel(key, false)
      if (root.hasMonitorBlocks && Object.keys(root.monitorBlocks).length > 1 && captureMon !== "") {
        captureBase = captureBase + " (" + captureMon + ")"
      }
      layout.name = Model.uniqueLayoutName(draft, captureBase)
      draft.layouts.push(layout)
      var target = Model.findProfile(draft, draft.activeProfile)
      if (!target) return
      target.assignments[key] = id
      if (!target.pins) target.pins = ({})
      // Keep whatever a learned pin was carrying: its name, and the command
      // that is the only record of how to open it.
      for (var match in shot.pins) {
        root.writePin(draft, match, { workspace: key, slots: shot.pins[match],
          group: shot.groups && shot.groups[match] ? shot.groups[match] : 0 })
      }
    })
    if (String(selectedWorkspace) === key) assignTarget = "workspace"
    refreshAppState()
    sync.sync()
  }

  function runSlotMenu(key) {
    var slot = menuSlot
    var at = slotPosition(slot)
    closeSlotMenu()
    if (key === "add") {
      selectedSlot = slot
      appSearch.forceActiveFocus()
      return
    }
    if (key === "clear") {
      var layoutId = selectedLayoutId
      store.mutate(function(draft) {
        var target = Model.findProfile(draft, draft.activeProfile)
        if (!target) return
        for (var match in (target.pins || {})) {
          var pin = target.pins[match]
          var index = pin.slots.indexOf(slot)
          if (index !== -1) pin.slots.splice(index, 1)
        }
        var rules = target.catches ? target.catches[layoutId] : null
        for (var app in (rules || {})) {
          var kept = []
          var slots = rules[app].slots || []
          for (var i = 0; i < slots.length; i++) {
            if (slots[i] !== slot) kept.push(slots[i])
          }
          root.writeCatch(draft, layoutId, app, kept, "")
        }
      })
      refreshAppState()
      sync.sync()
      return
    }
    if (at < 0) return
    editSelectedLayout(function(layout) {
      var shape = null
      if (key === "along") shape = Model.shapeSplitAlong(layout.weights, layout.cells, at, 2)
      else if (key === "across") shape = Model.shapeSplitAcross(layout.weights, layout.cells, at, 2)
      else if (key === "merge") shape = Model.shapeMerge(layout.weights, layout.cells, at)
      else if (key === "remove") shape = Model.shapeRemoveSlot(layout.weights, layout.cells, at)
      else if (key === "even") shape = { weights: Model.evenWeights(layout.weights.length), cells: layout.cells }
      if (!shape) return
      layout.weights = shape.weights
      layout.cells = shape.cells
    })

    // A split is usually the first half of a thought: the place is new and
    // empty, so aim at it and take the search focus. The app that belongs
    // there is the next thing on the user's mind.
    if (key === "along" || key === "across") aimNewPlace(key, at)
  }

  // Which tile the split just created. Splitting along the grain puts a new
  // slot after the one that was cut, so it is the first tile at that position;
  // splitting across leaves the slot where it is and adds a part at its end,
  // so it is the last tile at the old position.
  function aimNewPlace(key, at) {
    var positions = Model.rectSlotPositions(selectedLayout, canvas.drawnCount)
    var wanted = key === "along" ? at + 1 : at
    var found = -1
    for (var i = 0; i < positions.length; i++) {
      if (positions[i] !== wanted) continue
      found = i
      if (key === "along") break
    }
    if (found < 0) return
    selectedSlot = found + 1
    appSearch.forceActiveFocus()
  }

  // A place carried onto the edge of another: the target is cut in two, the
  // carried apps take the half by the edge, and the place they came from is
  // gone — its room shared out. Shape and pins move together, because the
  // place numbers the pins are written in are about to change.
  function dropPlace(from, to, edge) {
    if (!selectedLayout) return
    var sourceId = selectedLayout.id
    var workspace = String(selectedWorkspace)
    store.mutate(function(draft) {
      var id = root.forkPreset(draft, sourceId)
      var layout = Model.findLayout(draft, id)
      var target = Model.findProfile(draft, draft.activeProfile)
      if (!layout || !target) return
      var moved = Model.movePlaceInto(layout, target.pins, workspace, from, to, edge)
      if (!moved) return
      // The catches on this layout are place numbers too, and the drop has
      // just moved every one of them.
      var rules = target.catches ? target.catches[id] : null
      if (rules) {
        var caught = Model.movedCatches(layout, rules, from, to, edge)
        if (caught) target.catches[id] = caught
      }
      layout.weights = moved.weights
      layout.cells = moved.cells
      target.pins = moved.pins
    })
    selectedSlot = 0
    refreshAppState()
    sync.sync()
  }

  // Cut the place under the cursor, from the buttons on the tile itself. The
  // menu runs the same two operations; this is the shortcut for the edit that
  // gets made most.
  function splitPlace(slot, direction) {
    var at = slotPosition(slot)
    if (at < 0) return
    editSelectedLayout(function(layout) {
      var shape = direction === "across"
        ? Model.shapeSplitAcross(layout.weights, layout.cells, at, 2)
        : Model.shapeSplitAlong(layout.weights, layout.cells, at, 2)
      layout.weights = shape.weights
      layout.cells = shape.cells
    })
    aimNewPlace(direction, at)
  }

  // Carry one tile onto another and the two places exchange their apps. The
  // windows follow on the next re-tile of that workspace, which is immediate
  // when you are looking at it.
  function swapPlaces(from, to) {
    var workspace = String(selectedWorkspace)
    var layoutId = selectedLayoutId
    store.mutate(function(draft) {
      var target = Model.findProfile(draft, draft.activeProfile)
      if (!target) return
      target.pins = Model.swappedPins(target.pins, workspace, from, to)
      var rules = target.catches ? target.catches[layoutId] : null
      if (rules) target.catches[layoutId] = Model.swappedCatches(rules, from, to)
    })
    if (selectedSlot === from) selectedSlot = to
    else if (selectedSlot === to) selectedSlot = from
    refreshAppState()
    sync.sync()
  }

  // Clicking a tile aims at that slot; clicking it again stops aiming. The
  // search takes focus with it, so picking a place and naming an app is one
  // gesture rather than two.
  function selectSlot(slot) {
    selectedSlot = (selectedSlot === slot) ? 0 : Math.min(slot, Model.MAX_SLOTS)
    if (selectedSlot > 0) appSearch.forceActiveFocus()
  }

  // Clicking an app writes whichever kind of claim the Apps row is aimed at.
  // One function so the search field and the rows cannot drift apart.
  function claimApp(match, name) {
    if (catching) catchApp(match, name)
    else pinApp(match, name)
  }

  // Enter in the search field takes the first row that is not already pinned
  // here — the app you were typing towards, or the query itself.
  function acceptAppSearch() {
    var rows = appRows.rows
    for (var i = 0; i < rows.length; i++) {
      if (!rows[i].pinned) {
        claimApp(rows[i].match, rows[i].name)
        return
      }
    }
  }

  function addSlot() {
    editSelectedLayout(function(layout) {
      var shape = Model.shapeAddSlot(layout.weights, layout.cells)
      layout.weights = shape.weights
      layout.cells = shape.cells
    })
  }

  function removeSlot() {
    editSelectedLayout(function(layout) {
      var shape = Model.shapeRemoveSlot(layout.weights, layout.cells, layout.weights.length - 1)
      layout.weights = shape.weights
      layout.cells = shape.cells
    })
  }

  function toggleOrientation() {
    editSelectedLayout(function(layout) {
      layout.orientation = layout.orientation === "rows" ? "columns" : "rows"
    })
  }

  function toggleUnderfill() {
    // A split slot has no sensible way to grow, so the layout holds whatever
    // this says. The button is hidden in that case; the key follows it rather
    // than quietly writing a setting with no effect.
    if (!selectedLayout || Model.totalCells(selectedLayout.cells) > selectedLayout.weights.length) return
    editSelectedLayout(function(layout) {
      layout.underfill = layout.underfill === "hold" ? "rescale" : "hold"
    })
  }

  function cycleOverflow() {
    var order = ["last", "first", "extend"]
    editSelectedLayout(function(layout) {
      layout.overflow = order[(order.indexOf(layout.overflow) + 1) % order.length]
    })
  }

  function resetWeights() {
    editSelectedLayout(function(layout) {
      layout.weights = Model.evenWeights(layout.weights.length)
    })
  }

  // ---------------------------------------------------------------- library

  function newLayout() {
    store.mutate(function(draft) {
      var id = Model.customLayoutId(draft)
      draft.layouts.push({
        id: id, name: Model.uniqueLayoutName(draft, "Custom"), kind: "ratio",
        orientation: "columns", overflow: "last", weights: [50, 50]
      })
      root.claim(draft, id)
    })
    sync.sync()
  }

  function duplicateLayout() {
    if (!selectedLayout) return
    var source = selectedLayout
    var id = Model.uniqueLayoutId(config, source.id)
    store.mutate(function(draft) {
      var copy = JSON.parse(JSON.stringify(source))
      copy.id = id
      copy.name = Model.sanitizeName(source.name + " copy", "Copy")
      draft.layouts.push(copy)
      root.claim(draft, id)
    })
    sync.sync()
  }

  // Point the current target at a layout inside a draft document. The three
  // targets are three answers to the same question — this workspace, this
  // screen, everywhere — so claiming one clears the more specific ones under
  // it, which would otherwise overrule the choice and make it look inert.
  function claim(draft, id) {
    var target = Model.findProfile(draft, draft.activeProfile)
    if (!target) return
    if (root.assigningAll) {
      target.fallback = id
      target.manageNamed = true
      target.assignments = {}
      target.monitors = {}
      return
    }
    if (root.assigningMonitor) {
      var monitor = root.selectedMonitor
      if (monitor === "") return
      if (!target.monitors) target.monitors = ({})
      target.monitors[monitor] = id
      for (var workspace in root.workspaceMonitors) {
        if (root.workspaceMonitors[workspace] === monitor) delete target.assignments[workspace]
      }
      return
    }
    target.assignments[String(root.selectedWorkspace)] = id
  }

  function deleteLayout(id) {
    if (Model.isBuiltin(id) || layouts.length <= 1) return
    store.mutate(function(draft) {
      for (var i = draft.layouts.length - 1; i >= 0; i--) {
        if (draft.layouts[i].id === id) draft.layouts.splice(i, 1)
      }
      // normalizeConfig drops the now-dangling assignments, which is what sends
      // those workspaces back to the profile's fallback.
    })
    armedDelete = ""
    sync.sync()
  }

  function renameLayout(name) {
    editSelectedLayout(function(layout) { layout.name = name })
  }

  // --------------------------------------------------------------- profiles

  function selectProfile(name) {
    store.mutate(function(draft) { draft.activeProfile = name })
    armedDelete = ""
    sync.sync()
  }

  // A new profile starts as a copy of the current one, so it is a place to
  // diverge from rather than an empty room to furnish.
  function createProfile(name) {
    var clean = Model.sanitizeName(name, "")
    if (clean === "") return
    var unique = Model.uniqueProfileName(config, clean)
    store.mutate(function(draft) {
      var source = Model.findProfile(draft, draft.activeProfile)
      var copy = source ? JSON.parse(JSON.stringify(source)) : Model.normalizeProfile({}, draft.layouts)
      copy.name = unique
      draft.profiles.push(copy)
      draft.activeProfile = unique
    })
    creatingProfile = false
    newProfileDraft = ""
    sync.sync()
  }

  function deleteProfile(name) {
    if (!config || config.profiles.length <= 1) return
    store.mutate(function(draft) {
      for (var i = draft.profiles.length - 1; i >= 0; i--) {
        if (draft.profiles[i].name === name) draft.profiles.splice(i, 1)
      }
      if (draft.activeProfile === name) draft.activeProfile = draft.profiles[0].name
    })
    armedDelete = ""
    sync.sync()
  }

  // The way back from an experiment that went sideways: the shipped preset
  // library, one profile, every workspace handed back to Hyprland. It resets
  // the plugin's own document only — the generated Lua and the loader line stay
  // put, so this is a reset rather than a half-uninstall.
  function restoreDefaults() {
    store.save(Model.defaultConfig())
    assignTarget = "workspace"
    armedDelete = ""
    creatingProfile = false
    sync.sync()
  }

  function armDelete(key) {
    if (armedDelete === key) return true
    armedDelete = key
    disarmTimer.restart()
    return false
  }

  Timer {
    id: disarmTimer
    interval: 3000
    repeat: false
    onTriggered: root.armedDelete = ""
  }

  // ----------------------------------------------------------- window counts

  function refreshCounts() {
    if (!countProcess.running) countProcess.running = true
  }

  Process {
    id: countProcess
    command: ["hyprctl", "-j", "clients"]
    stdout: StdioCollector {
      waitForEnd: true
      onStreamFinished: {
        try {
          var clients = JSON.parse(text)
          if (!(clients instanceof Array)) throw new Error("Invalid window reply")
          var state = Model.clientSnapshot(clients)
          root.tiledCounts = state.counts
          root.windowsByWorkspace = state.windows
          root.tiledWindowsByWorkspace = state.tiledWindows
          root.windowReadError = ""
          // Assigned only when the set actually changed: this runs every 700ms
          // while the panel is open, and a fresh array each time would rebuild
          // the catalogue and every row in the Apps section with it.
          var list = state.apps
          if (list.join("\u0000") !== root.runningApps.join("\u0000")) root.runningApps = list
          root.adoptLaunched(list)
          // The login furnishing waits for this: it is the first and only read
          // of what is already open.
          if (root.autostartWanted && root.editable && sync.applied) {
            root.autostartWanted = false
            root.furnishSession()
          }
          root.launchRequested()
          // Opening or closing a window changes what the workspace is short
          // of. Never while a divider is moving: rebuilding the rows under a
          // drag is what made dragging feel broken. It refreshes the rows and
          // nothing else — a window opening is not an edit to the layout.
          if (!canvas.dragging) root.refreshAppState()
        } catch (error) {
          root.windowReadError = "Cannot read Hyprland windows. Retry the launch."
        }
        // A failed read also lets the overview open, on the last good one.
        if (root.overviewOpen) root.overviewFresh = true
      }
    }
  }

  Timer {
    // Keeps running past a close while a launch is still being waited on: the
    // app the user just asked for may take a few seconds to show a window.
    // The overview is not here: it reads again on Hyprland's window events.
    running: root.opened || root.pendingLaunches.length > 0 || root.requestedLaunches.length > 0 || root.autostartWanted
    interval: 700
    repeat: true
    onTriggered: root.refreshCounts()
  }

  // Ask the machine which terminal it prefers: the first entry of the xdg
  // list, if it names one we know how to give a window class to, and failing
  // that the first of ours that is installed.
  Process {
    id: terminalProbe
    running: true
    command: ["sh", "-c",
      "known='ghostty foot alacritty kitty wezterm'; " +
      "first=$(grep -m1 -v '^#' \"${XDG_CONFIG_HOME:-$HOME/.config}/xdg-terminals.list\" 2>/dev/null); " +
      "first=${first%.desktop}; first=${first##*.}; " +
      "for t in $known; do [ \"$t\" = \"$first\" ] && { echo $t; exit 0; }; done; " +
      "for t in $known; do command -v $t >/dev/null 2>&1 && { echo $t; exit 0; }; done"]
    stdout: StdioCollector {
      waitForEnd: true
      onStreamFinished: root.terminalId = String(text || "").trim()
    }
  }

  Process {
    id: captureProcess
    command: ["hyprctl", "-j", "clients"]
    stdout: StdioCollector {
      waitForEnd: true
      onStreamFinished: {
        var workspace = root.captureFor
        root.captureFor = ""
        if (workspace === "") return
        try {
          var clients = JSON.parse(text)
          root.applyCapture(Model.captureClients(clients, workspace), workspace)
        } catch (error) {
          // A workspace with nothing tiled on it has nothing to capture.
        }
      }
    }
  }

  // Wait for the document, the desktop entries and the terminal probe before
  // furnishing anything: a launch that runs before the catalogue is built
  // finds no command for any of its pins and quietly opens nothing.
  Timer {
    id: autostartArm
    interval: 2500
    repeat: false
    running: !root.autostartDone && store.ready && sync.applied && !sync.swapping && !terminalProbe.running
      && root.appCatalog.length > 0
    onTriggered: autostartClaim.running = true
  }

  // Claimed whether or not anything is marked, because what the claim records
  // is that this session's login moment has passed: ticking the setting an
  // hour in should arrange the *next* login, not open the apps there and then.
  //
  // Once per Hyprland session, not once per panel: two monitors mean two
  // copies of this file, and `omarchy restart shell` builds fresh ones
  // mid-session, which must not reopen what the user has since closed. The
  // directory is the lock — mkdir is atomic and the second caller fails — and
  // its name carries the instance signature, so the next login starts clean.
  Process {
    id: autostartClaim
    command: ["sh", "-c",
      "d=\"${XDG_RUNTIME_DIR:-/tmp/omarchy-$(id -u)}/omarchy-workspace-layout\"; " +
      "mkdir -p \"$d\" && mkdir \"$d/autostart-${HYPRLAND_INSTANCE_SIGNATURE:-session}\" 2>/dev/null"]
    onExited: function(exitCode, exitStatus) {
      root.autostartDone = true
      if (exitCode === 0) root.beginAutostart()
    }
  }

  Timer {
    id: launchWatch
    interval: 20000
    repeat: false
    onTriggered: root.pendingLaunches = []
  }

  // ------------------------------------------------------------------ model

  ConfigStore {
    id: store
    // A hand-edit of the JSON, or a profile switch from another monitor's copy
    // of this panel, arrives here as a revision bump.
    onRevisionChanged: syncTimer.restart()
  }

  OmarchyToggleFollow {
    id: toggles
    config: store.config
    workspaceMonitors: sync.liveWorkspaceMonitors
    active: store.ready && sync.workspacesReady && !sync.swapping
    onFollowed: function(document) { store.save(document) }
  }

  HyprlandSync {
    id: sync
    config: store.config
    active: store.ready
    sourceToken: store.sourceToken
    workspaceIds: root.workspaceRow
    workspaceMonitors: root.workspaceMonitors
    manageLoader: true
  }

  // Coalesce: a save writes the file, the watcher re-reads it, and the revision
  // bumps twice for one edit. Waiting a beat collapses that into one round-trip.
  Timer {
    id: syncTimer
    interval: 180
    repeat: false
    onTriggered: if (store.ready) sync.sync()
  }

  // A workspace moved to another screen may resolve to a different layout.
  onWorkspaceMonitorsChanged: if (store.ready) syncTimer.restart()

  Component.onCompleted: {
    if (!workspacePinned && focusedWorkspaceKey !== "") selectedWorkspace = focusedWorkspaceKey
    sync.ensureLoader()
    rebuildCatalog()
    refreshAppState()
  }

  // Installing or removing an app changes what the search can find. The first
  // scan arrives one entry at a time — a few hundred signals in a row on a
  // full machine — so the rebuild waits for the stream to settle.
  Connections {
    target: DesktopEntries.applications
    function onValuesChanged() { catalogTimer.restart() }
  }

  Timer {
    id: catalogTimer
    interval: 200
    repeat: false
    onTriggered: {
      root.rebuildCatalog()
      root.refreshAppState()
    }
  }

  // --------------------------------------------------------------------- ipc
  //
  // The panel is the only copy of the document that is always loaded, so the
  // command line lives here rather than in the optional service. Every
  // function takes what it acts on: nothing reads the panel's selection, so a
  // script does the same thing whether the panel is open or not.
  //
  // Every monitor builds a copy of this panel, and Quickshell warns about each
  // extra handler for one target. On Omarchy 4.5 and later, the shell's
  // registry elects one copy: the first that is live answers, and the next
  // takes over when it goes. omarchy-shell then also reaches it over the
  // shell's own socket. That is what the shell's ShellIpc does, done here by
  // hand. ShellIpc itself would stop this file loading on an older shell. There
  // `Commons.IpcRegistry` is undefined and every copy keeps its handler.
  IpcHandler {
    id: ipc
    target: "workspace-layout"
    enabled: Commons.IpcRegistry ? Commons.IpcRegistry.leads(ipc, Commons.IpcRegistry.revision) : true

    Component.onCompleted: if (Commons.IpcRegistry) Commons.IpcRegistry.register(ipc)
    Component.onDestruction: if (Commons.IpcRegistry) Commons.IpcRegistry.unregister(ipc)

    function open(): void { root.summon() }
    function close(): void { root.closeAll() }
    function show(): void { root.summon() }
    function hide(): void { root.closeAll() }
    function toggle(): void { root.togglePanel() }

    // The overview, for a keybind: every workspace in use on one surface.
    // It toggles, so the same key opens and closes it. It prints an error on
    // a shell too old to draw it, and nothing otherwise.
    function overview(): string { return root.toggleOverview() }

    // Every workspace worth a line — one the plugin is tiling, one with apps
    // pinned to it, or the one you are looking at — because a command line
    // cannot be asked "which workspace did you mean?" and arguments are not
    // optional here.
    function status(): string {
      var out = []
      var ids = Model.managedWorkspaceIds(root.config, root.allWorkspaceIds, root.monitorBlocks)
      var pins = Model.pinEntries(root.config)
      for (var p = 0; p < pins.length; p++) {
        if (ids.indexOf(pins[p].workspace) === -1) ids.push(pins[p].workspace)
      }
      ids.sort(Model.compareWorkspaceKeys)
      for (var i = 0; i < ids.length; i++) {
        var key = String(ids[i])
        var id = Model.layoutIdForWorkspace(root.config, ids[i], root.workspaceMonitors[key])
        var focused = ids[i] === root.globalFocusedWorkspaceKey
        if (Model.isBuiltin(id) && Model.pinsForWorkspace(root.config, ids[i]).length === 0 && !focused) {
          continue
        }
        out.push((focused ? "* " : "  ") +
          Model.statusLine(root.config, ids[i], root.workspaceMonitors[key]))
      }
      return out.join("\n")
    }

    function workspace(id: string): string {
      var key = Model.workspaceKey(id)
      if (key === null) return "workspace " + id + " is out of range"
      return Model.statusLine(root.config, key, root.workspaceMonitors[key])
    }

    function json(): string {
      return JSON.stringify(
        Model.stateJson(root.config, root.workspaceMonitors, root.allWorkspaceIds, root.monitorBlocks), null, 2)
    }

    function profiles(): string {
      var out = []
      var list = root.config ? root.config.profiles : []
      for (var i = 0; i < list.length; i++) {
        out.push((list[i].name === root.activeProfileName ? "* " : "  ") + list[i].name)
      }
      return out.join("\n")
    }

    function apply(name: string): string {
      if (!root.editable) return store.lastError || "Wait for the layout update, then retry"
      if (!Model.findProfile(root.config, name)) return "no profile called " + name
      root.selectProfile(name)
      return "profile " + name
    }

    function layouts(): string {
      var out = []
      for (var i = 0; i < root.library.length; i++) {
        var entry = root.library[i]
        var layout = Model.findLayout(root.config, entry.id)
        out.push(entry.id + "\t" + entry.name +
          (layout ? "\t" + Model.describeLayout(layout) : "\tHyprland"))
      }
      return out.join("\n")
    }

    function set(workspace: string, layout: string): string {
      if (!root.editable) return store.lastError || "Wait for the layout update, then retry"
      var id = Model.workspaceKey(workspace)
      if (id === null) return "workspace " + workspace + " is out of range"
      if (!Model.findLayout(root.config, layout) && !Model.isBuiltin(layout)) {
        return "no layout called " + layout
      }
      root.assignWorkspaceLayout(id, layout)
      return "workspace " + id + " uses " + layout
    }

    function reset(workspace: string): string {
      if (!root.editable) return store.lastError || "Wait for the layout update, then retry"
      var id = Model.workspaceKey(workspace)
      if (id === null) return "workspace " + workspace + " is out of range"
      root.resetWorkspace(id)
      return "workspace " + id + " handed back to Hyprland"
    }

    // Two workspaces trade numbers, windows and all. Answers once Hyprland has
    // been asked, the way `set` and `apply` do; the document follows when the
    // compositor confirms, and a swap it refuses is logged, not applied.
    function swap(a: string, b: string): string {
      if (!store.ready) return store.lastError || "The layout config is not ready"
      var from = Model.normalizeWorkspaceId(a)
      var to = Model.normalizeWorkspaceId(b)
      if (from === null) return "workspace " + a + " is not a valid workspace number"
      if (to === null) return "workspace " + b + " is not a valid workspace number"
      if (from === to) return "nothing to swap: both are workspace " + from
      if (!root.swapWorkspaces(from, to)) return "a swap is already underway"
      return "swapping workspace " + from + " and workspace " + to
    }

    function pin(app: string, workspace: string, slots: string): string {
      if (!root.editable) return store.lastError || "Wait for the layout update, then retry"
      var match = Model.normalizeAppMatch(app)
      var id = Model.workspaceKey(workspace)
      if (match === null) return "no app given"
      if (id === null) return "workspace " + workspace + " is out of range"
      var places = Model.parseSlots(slots)
      root.setPin(match, id, places)
      return match + " opens on workspace " + id +
        (places.length > 0 ? " in slot " + places.join(",") : "")
    }

    function pincommand(app: string, workspace: string, slots: string, command: string): string {
      if (!root.editable) return store.lastError || "Wait for the layout update, then retry"
      var match = Model.normalizeAppMatch(app)
      var id = Model.workspaceKey(workspace)
      if (id === null) return "workspace " + workspace + " is out of range"
      var error = Model.pinEditorError(root.config, match, app, command, slots, 0)
      if (error !== "") return error
      var previous = Model.activeProfile(root.config).pins[match] || {}
      if (!root.saveAppPin(match, match, id, slots, command, previous.name || "", previous.group || 0)) {
        return "Cannot save the app pin"
      }
      return match + " opens on workspace " + id + " with the saved command"
    }

    function unpin(app: string): string {
      if (!root.editable) return store.lastError || "Wait for the layout update, then retry"
      var match = Model.normalizeAppMatch(app)
      if (match === null) return "no app given"
      root.unpinApp(match)
      return match + " released"
    }

    // Every function takes what it acts on, so this names the layout rather
    // than reading whichever one the panel happens to be showing. No slots
    // releases the app: a catch with no places is not a rule.
    function catchapp(layout: string, app: string, slots: string): string {
      if (!root.editable) return store.lastError || "Wait for the layout update, then retry"
      var match = Model.normalizeAppMatch(app)
      if (match === null) return "no app given"
      var target = Model.findLayout(root.config, layout)
      if (!target) return "no layout called " + layout
      if (Model.isBuiltin(target.id)) return target.id + " is Hyprland's own layout"
      var places = Model.parseSlots(slots)
      root.setCatch(target.id, match, places)
      if (places.length === 0) return target.name + " no longer keeps a place for " + match
      return target.name + " keeps slot " + places.join(",") + " for " + match
    }

    function capture(workspace: string): string {
      if (!root.editable) return store.lastError || "Wait for the layout update, then retry"
      var id = Model.workspaceKey(workspace)
      if (id === null) return "workspace " + workspace + " is out of range"
      root.captureWorkspace(id)
      return "captured workspace " + id
    }

    function launch(workspace: string): string {
      if (!root.editable) return store.lastError || "Wait for the layout update, then retry"
      var id = Model.workspaceKey(workspace)
      if (id === null) return "workspace " + workspace + " is out of range"
      root.requestLaunch(id, root.followLaunches)
      return "start requested for workspace " + id
    }

    function group(app: string, workspace: string, count: string): string {
      if (!root.editable) return store.lastError || "Wait for the layout update, then retry"
      var match = Model.normalizeAppMatch(app)
      var id = Model.workspaceKey(workspace)
      if (id === null) return "workspace " + workspace + " is out of range"
      var pin = Model.activeProfile(root.config).pins[match] || { slots: [] }
      var error = Model.pinEditorError(root.config, match, app, pin.command || "", pin.slots.join(","), count)
      if (error !== "") return error
      if (!root.saveAppPin(match, match, id, pin.slots.join(","), pin.command || "", pin.name || "", count)) {
        return "Cannot save the app pin"
      }
      if (Number(count) === 0 && !pin.group) sync.ungroup(match, id)
      return match + (Number(count) > 0 ? " restores " + count + " windows as tabs" : " uses separate windows")
    }
  }

  // Opens the panel on the focused monitor. The built-in bar does that for a
  // first-party widget. A third-party plugin gets no `summonBarWidget`, so it
  // finds its own copy on that monitor.
  function summon() {
    if (bar && typeof bar.summonBarWidget === "function" && bar.summonBarWidget(moduleName)) return
    focusedCopy().open()
  }

  // ------------------------------------------------------------------- view

  readonly property color fg: Commons.Color.popups.text
  readonly property color accent: Commons.Color.accent

  // The CLI's `overview` opens this, not the panel: every workspace at once is
  // a different question from "how is this one split". Its OverlayWindow opens
  // on the focused monitor, whichever copy of the panel answers the command.
  //
  // Loaded by URL on the first request. OverlayWindow arrived in Omarchy 4.5,
  // and on an older shell only this Loader fails. An inline Overview would
  // stop the whole panel loading there.
  Loader {
    id: overviewLoader
    active: root.overviewWanted
    source: Qt.resolvedUrl("Overview.qml")
  }

  Binding {
    target: overviewLoader.item
    when: overviewLoader.status === Loader.Ready
    property: "opened"
    value: root.overviewOpen && root.overviewFresh
  }

  Binding {
    target: overviewLoader.item
    when: overviewLoader.status === Loader.Ready
    property: "workspaces"
    value: root.overviewRow
  }

  Binding {
    target: overviewLoader.item
    when: overviewLoader.status === Loader.Ready
    property: "freeWorkspace"
    value: root.overviewFreeWorkspace
  }

  Binding {
    target: overviewLoader.item
    when: overviewLoader.status === Loader.Ready
    property: "freeWorkspaceLabel"
    value: root.overviewFreeWorkspaceLabel
  }

  Binding {
    target: overviewLoader.item
    when: overviewLoader.status === Loader.Ready
    property: "blockBase"
    value: root.overviewBlockBase
  }

  Connections {
    target: overviewLoader.item
    ignoreUnknownSignals: true
    function onCloseRequested() { root.closeOverview() }
    function onWorkspaceActivated(workspace) { root.activateOverviewWorkspace(workspace) }
    function onNewWorkspaceRequested(workspace) { root.newWorkspaceFromOverview(workspace) }
  }

  KeyboardPanel {
    id: panel
    anchorItem: root.anchorItem
    owner: root.barIdentity
    bar: root.bar
    open: root.opened
    focusTarget: keyCatcher
    contentWidth: panel.fittedContentWidth(Style.space(430))
    contentHeight: panel.fittedContentHeight(content.implicitHeight)

    PanelKeyCatcher {
      id: keyCatcher
      anchors.fill: parent
      blocked: profileInput.activeFocus || nameInput.activeFocus || appSearch.activeFocus || appEditor.editing

      // Escape and Tab only. The panel is a drawing you point at: single-key
      // shortcuts for the same edits were a second, invisible interface that
      // had to be kept in step with the visible one, and they never reached a
      // layer-shell surface reliably anyway.
      onCloseRequested: {
        if (root.menuOpen) root.closeSlotMenu()
        else if (appEditor.opened) appEditor.close()
        else if (root.selectedSlot > 0) root.selectedSlot = 0
        else if (root.armedDelete !== "") root.armedDelete = ""
        else if (root.creatingProfile) root.creatingProfile = false
        else root.close()
      }

      onTabRequested: function(direction) { root.switchPanel(direction) }

      // The panel is taller than a laptop screen once a workspace has a few
      // apps pinned to it, and KeyboardPanel clamps the card to what fits, so
      // the overflow has to be scrollable rather than simply cut off.
      // The slot menu lives outside the scroll view, above it, so it is not
      // clipped by the content and does not slide away under the cursor.
      MouseArea {
        anchors.fill: parent
        visible: root.menuOpen
        acceptedButtons: Qt.LeftButton | Qt.RightButton
        onPressed: root.closeSlotMenu()
        z: 10
      }

      Rectangle {
        id: slotMenu
        visible: root.menuOpen
        z: 11
        // Kept inside the panel: a menu opened near the right edge would
        // otherwise hang off it.
        x: Math.max(0, Math.min(root.menuX, parent.width - width))
        y: Math.max(0, Math.min(root.menuY, parent.height - height))
        width: Math.min(parent.width, Style.space(220))
        height: Math.min(parent.height, menuColumn.implicitHeight + Style.spacing.xs * 2)
        radius: Style.cornerRadius
        color: Commons.Color.popups.background
        border.width: 1
        border.color: Util.alpha(root.fg, 0.25)

        Flickable {
          anchors.fill: parent
          anchors.margins: Style.spacing.xs
          contentWidth: width
          contentHeight: menuColumn.implicitHeight
          flickableDirection: Flickable.VerticalFlick
          boundsBehavior: Flickable.StopAtBounds
          clip: true

          Column {
            id: menuColumn
            width: parent.width

            Text {
              width: parent.width
              visible: root.menuItems.length === 0
              horizontalAlignment: Text.AlignHCenter
              textFormat: Text.PlainText
              text: "Nothing to do here"
              color: Util.alpha(root.fg, 0.5)
              font.family: Style.font.family
              font.pixelSize: Style.font.caption
            }

            Repeater {
              model: root.menuItems.length

              Rectangle {
                id: menuRow
                required property int index

                readonly property var modelData: root.menuItems[menuRow.index]

                width: parent.width
                height: Style.space(26)
                color: menuHover.hovered ? Util.alpha(root.accent, 0.18) : "transparent"

                Text {
                  anchors.left: parent.left
                  anchors.leftMargin: Style.spacing.sm
                  anchors.verticalCenter: parent.verticalCenter
                  textFormat: Text.PlainText
                  text: menuRow.modelData.label
                  color: root.fg
                  font.family: Style.font.family
                  font.pixelSize: Style.font.bodySmall
                }

                HoverHandler { id: menuHover }

                MouseArea {
                  anchors.fill: parent
                  cursorShape: Qt.PointingHandCursor
                  onClicked: root.menuWorkspace !== ""
                    ? root.runWorkspaceMenu(menuRow.modelData.key)
                    : root.runSlotMenu(menuRow.modelData.key)
                }
              }
            }
          }
        }
      }

      QQC.ScrollView {
        id: scroller
        anchors.fill: parent
        clip: true
        QQC.ScrollBar.horizontal.policy: QQC.ScrollBar.AlwaysOff
        QQC.ScrollBar.vertical.policy: content.implicitHeight > scroller.height
          ? QQC.ScrollBar.AsNeeded : QQC.ScrollBar.AlwaysOff

        // Only grab flicks when there is something to scroll; otherwise a
        // stray drag inside the canvas would rubber-band the whole panel.
        Binding {
          target: scroller.contentItem
          property: "interactive"
          value: content.implicitHeight > scroller.height
        }

        Column {
          id: content
          enabled: root.editable
          width: scroller.availableWidth
          spacing: Style.spacing.xxl

          // ------------------------------------------------------- header

          Item {
            width: parent.width
            height: title.implicitHeight

            Text {
              id: title
              textFormat: Text.PlainText
              anchors.left: parent.left
              anchors.verticalCenter: parent.verticalCenter
              text: "Workspace Layout"
              color: root.fg
              font.family: Style.font.family
              font.pixelSize: Style.font.subtitle
              font.bold: true
            }

            Text {
              textFormat: Text.PlainText
              anchors.right: parent.right
              anchors.verticalCenter: parent.verticalCenter
              text: root.activeProfileName
              color: Util.alpha(root.fg, 0.55)
              font.family: Style.font.family
              font.pixelSize: Style.font.caption
            }
          }

          // --------------------------------------------------- workspaces

          Text {
            width: parent.width
            readonly property string message: !store.ready
              ? (store.lastError || "The plugin reads the layout config.")
              : (sync.swapping ? "Wait for the workspace swap." : (store.lastError || sync.lastError || root.windowReadError))
            visible: message !== ""
            text: message
            textFormat: Text.PlainText
            color: !store.ready && store.lastError === "" || sync.swapping ? root.fg : Commons.Color.urgent
            font.family: Style.font.family
            font.pixelSize: Style.font.caption
            wrapMode: Text.WrapAnywhere
          }

          Flow {
            width: parent.width
            spacing: Style.spacing.xs

            Repeater {
              model: root.workspaceRow

              Rectangle {
                id: chip
                required property string modelData

                readonly property bool selected: modelData === root.selectedWorkspace
                readonly property bool focused: modelData === root.focusedWorkspaceKey
                readonly property string layoutId: root.workspaceLayoutId(modelData,
                  root.workspaceMonitors[String(modelData)])
                readonly property var layout: Model.findLayout(root.config, layoutId)
                readonly property int windows: {
                  var value = root.tiledCounts[String(modelData)]
                  return value === undefined ? 0 : value
                }

                readonly property string chipLabel: root.displayWorkspaceLabel(modelData, true)

                width: modelData.indexOf("name:") === 0 || chipLabel.length > 2
                  ? Math.max(Style.space(42), Math.min(Style.space(78), Style.space(8) * chipLabel.length + Style.space(10)))
                  : Style.space(34)
                height: Style.space(40)
                radius: Style.cornerRadius
                color: selected ? Util.alpha(root.accent, 0.18) : Util.alpha(root.fg, 0.04)
                border.width: 1
                border.color: selected
                  ? Util.alpha(root.accent, 0.9)
                  : Util.alpha(root.fg, chipHover.hovered ? 0.4 : 0.12)

                Behavior on color { ColorAnimation { duration: 90 } }

                Column {
                  anchors.centerIn: parent
                  spacing: Style.spacing.xxs

                  LayoutThumb {
                    anchors.horizontalCenter: parent.horizontalCenter
                    width: Style.space(22)
                    height: Style.space(14)
                    layout: chip.layout
                    stroke: chip.selected ? root.accent : root.fg
                    // An unmanaged workspace still shows a shape, just a quiet
                    // one — it is running a Hyprland built-in, not nothing.
                    strength: chip.layout ? 1.0 : 0.35
                    filled: chip.windows > 0
                  }

                  Text {
                    anchors.horizontalCenter: parent.horizontalCenter
                    textFormat: Text.PlainText
                    text: chip.chipLabel
                    width: chip.width - Style.space(8)
                    horizontalAlignment: Text.AlignHCenter
                    elide: Text.ElideRight
                    color: chip.selected ? root.fg : Util.alpha(root.fg, chip.focused ? 0.85 : 0.5)
                    font.family: Style.font.family
                    font.pixelSize: Style.font.caption
                    font.bold: chip.focused
                  }
                }

                HoverHandler { id: chipHover }

                MouseArea {
                  anchors.fill: parent
                  cursorShape: Qt.PointingHandCursor
                  // Picking a workspace goes there. Editing a layout you cannot
                  // see is guesswork, and the windows move under the cursor as
                  // you drag — which is only worth anything if you are looking
                  // at them.
                  acceptedButtons: Qt.LeftButton | Qt.RightButton
                  onClicked: function(mouse) {
                    root.selectWorkspace(chip.modelData)
                    // Right-click is about the workspace itself: hand it back,
                    // capture it, clear its apps.
                    if (mouse.button === Qt.RightButton) {
                      root.openWorkspaceMenu(chip.modelData, chip, mouse.x, mouse.y)
                      return
                    }
                    if (root.bar) root.bar.run(root.focusCommandFor(chip.modelData))
                    root.workspacePinned = false
                  }
                }
              }
            }
          }

          // ------------------------------------------------------- canvas

          Column {
            width: parent.width
            spacing: Style.spacing.sm

            LayoutCanvas {
              id: canvas
              width: parent.width
              height: Math.min(Style.space(200), Math.round(width / root.screenAspect))
              layout: root.selectedLayout
              windowCount: root.selectedWindowCount
              editable: root.selectedLayout !== null && root.selectedLayout.kind !== "grid"
              selectedSlot: root.selectedSlot
              slotApps: root.slotApps
              foreground: root.fg
              accent: root.accent
              aspect: root.screenAspect
              visible: root.selectedLayout !== null

              onWeightsChanged: function(weights) { root.stageWeights(weights) }
              onCommitted: root.commitLayout()
              onSlotClicked: function(slot) { root.selectSlot(slot) }
            onSlotMenuRequested: function(slot, x, y) { root.openSlotMenu(slot, x, y) }
            onCellWeightsChanged: function(slot, parts) { root.stageCells(slot, parts) }
            onPieceWeightsChanged: function(slot, part, pieces) { root.stagePieces(slot, part, pieces) }
            onPlacesSwapped: function(from, to) { root.swapPlaces(from, to) }
            onSplitRequested: function(slot, direction) { root.splitPlace(slot, direction) }
            onPlaceDropped: function(from, to, edge) { root.dropPlace(from, to, edge) }
            }

            // A workspace on a Hyprland built-in has nothing to edit, so say what
            // is running and how to take it over rather than showing a dead canvas.
            Rectangle {
              width: parent.width
              height: Math.min(Style.space(200), Math.round(width / root.screenAspect))
              visible: root.selectedLayout === null
              radius: Style.cornerRadius
              color: Util.alpha(root.fg, 0.04)
              border.width: 1
              border.color: Util.alpha(root.fg, 0.12)

              Column {
                anchors.centerIn: parent
                spacing: Style.spacing.sm

                Text {
                  anchors.horizontalCenter: parent.horizontalCenter
                  textFormat: Text.PlainText
                  text: {
                    var who = root.assigningAll
                      ? "Workspaces default to"
                      : (root.assigningMonitor
                        ? root.selectedMonitor + " defaults to"
                        : "Workspace " + root.displayWorkspaceLabel(root.selectedWorkspace, false) + " uses")
                    return who + " Hyprland's " + root.selectedLayoutId
                  }
                  color: Util.alpha(root.fg, 0.7)
                  font.family: Style.font.family
                  font.pixelSize: Style.font.body
                }

                Text {
                  anchors.horizontalCenter: parent.horizontalCenter
                  textFormat: Text.PlainText
                  text: "Pick a layout below to take it over"
                  color: Util.alpha(root.fg, 0.45)
                  font.family: Style.font.family
                  font.pixelSize: Style.font.caption
                }
              }
            }

            Text {
              width: parent.width
              // Nothing to say about a workspace running one of Hyprland's own
              // layouts, and an empty line is still a line.
              visible: text !== ""
              textFormat: Text.PlainText
              text: {
                if (!root.selectedLayout) return ""
                var windows = root.selectedWindowCount
                var parts = [
                  Model.describeLayout(root.selectedLayout),
                  root.assigningAll
                    ? "default everywhere"
                    : (windows === 1 ? "1 window" : windows + " windows")
                ]
                if (canvas.dragging) parts.push("hold Shift for free drag")
                else parts.push("drag a divider, or carry a tile onto another")
                return parts.join("  ·  ")
              }
              color: Util.alpha(root.fg, 0.5)
              font.family: Style.font.family
              font.pixelSize: Style.font.caption
              elide: Text.ElideRight
            }
          }

          // ------------------------------------------------- shape controls

          Column {
            width: parent.width
            spacing: Style.spacing.sm
            visible: root.selectedLayout !== null

            Row {
              spacing: Style.spacing.sm
              height: Style.spacing.controlHeight

              PanelActionButton {
                anchors.verticalCenter: parent.verticalCenter
                enabled: root.selectedLayout !== null && root.selectedLayout.weights.length > 1
                foreground: root.fg
                iconText: "\u2212"
                tooltipText: "Remove a slot"
                onClicked: root.removeSlot()
              }

              Text {
                anchors.verticalCenter: parent.verticalCenter
                textFormat: Text.PlainText
                // A floor, not a width. "2 cols" is short enough that a fixed
                // box keeps the two stepper buttons still while the count
                // changes; "2 cols \u00b7 3 places" is several times wider than
                // any such box, and a Text that is centred in a box too small
                // for it overflows both ends and prints straight over them.
                width: Math.max(Style.space(58), implicitWidth)
                horizontalAlignment: Text.AlignHCenter
                text: {
                  if (!root.selectedLayout) return ""
                  var slots = root.selectedLayout.weights.length
                  var label = slots + (root.selectedLayout.orientation === "rows" ? " rows" : " cols")
                  var places = Model.totalCells(root.selectedLayout.cells)
                  return places > slots ? label + " \u00b7 " + places + " places" : label
                }
                color: root.fg
                font.family: Style.font.family
                font.pixelSize: Style.font.bodySmall
              }

              PanelActionButton {
                anchors.verticalCenter: parent.verticalCenter
                enabled: root.selectedLayout !== null
                  && root.selectedLayout.weights.length < Model.MAX_SLOTS
                foreground: root.fg
                iconText: "+"
                tooltipText: "Add a slot"
                onClicked: root.addSlot()
              }

              PanelActionButton {
                anchors.verticalCenter: parent.verticalCenter
                foreground: root.fg
                iconText: "\u21c4"
                tooltipText: "Columns or rows  (r)"
                onClicked: root.toggleOrientation()
              }

              PanelActionButton {
                anchors.verticalCenter: parent.verticalCenter
                foreground: root.fg
                iconText: "\u21ba"
                tooltipText: "Split evenly  (0)"
                onClicked: root.resetWeights()
              }
            }

            // Two settings that only bite at particular window counts, so they
            // say what they do in words and wrap rather than crowd the row above.
            Flow {
              width: parent.width
              spacing: Style.spacing.sm

              Button {
                foreground: root.fg
                accent: root.accent
                bordered: true
                fontSize: Style.font.caption
                verticalPadding: Style.spacing.xs
                text: {
                  if (!root.selectedLayout) return ""
                  if (root.selectedLayout.overflow === "extend") return "extra \u2192 new slots"
                  if (root.selectedLayout.overflow === "first") return "extra \u2192 stack first"
                  return "extra \u2192 stack last"
                }
                tooltipText: "Where windows past the last slot go  (o)"
                onClicked: root.cycleOverflow()
              }

              Button {
                // A split slot has no sensible way to grow — which half would
                // take the missing window? — so the choice goes away rather
                // than sitting there doing nothing.
                visible: root.selectedLayout !== null
                  && Model.totalCells(root.selectedLayout.cells) === root.selectedLayout.weights.length
                foreground: root.fg
                accent: root.accent
                bordered: true
                fontSize: Style.font.caption
                verticalPadding: Style.spacing.xs
                text: root.selectedLayout && root.selectedLayout.underfill === "hold"
                  ? "fewer \u2192 keep place" : "fewer \u2192 rescale"
                tooltipText: "With fewer windows than slots: keep the shape, or grow to fill  (f)"
                onClicked: root.toggleUnderfill()
              }

              Text {
                visible: root.selectedLayout !== null
                  && Model.totalCells(root.selectedLayout.cells) > root.selectedLayout.weights.length
                textFormat: Text.PlainText
                text: "split slots keep their places"
                color: Util.alpha(root.fg, 0.5)
                font.family: Style.font.family
                font.pixelSize: Style.font.caption
              }

              Button {
                // The canvas is already drawing the stacked windows; this is
                // the offer to keep them. Only ever a click — the shape is not
                // rewritten because a window opened.
                visible: root.canKeepOverflowPlaces
                foreground: root.fg
                accent: root.accent
                bordered: true
                fontSize: Style.font.caption
                verticalPadding: Style.spacing.xs
                text: "keep " + root.selectedWindowCount + " places"
                tooltipText: "Write the extra windows into the shape, so they get dividers to drag"
                onClicked: root.keepOverflowPlaces()
              }
            }
          }

          // --------------------------------------------------------- apps

          PanelSeparator { foreground: root.fg }

          Item {
            width: parent.width
            height: appsHeader.implicitHeight

            PanelSectionHeader {
              id: appsHeader
              anchors.left: parent.left
              anchors.verticalCenter: parent.verticalCenter
              foreground: root.fg
              text: root.selectedSlot > 0 ? "Apps \u2192 slot " + root.selectedSlot : "Apps"
            }

            Text {
              anchors.right: parent.right
              anchors.verticalCenter: parent.verticalCenter
              textFormat: Text.PlainText
              text: {
                if (root.selectedSlot > 0) return "click the slot again to stop aiming"
                var said = []
                if (root.pinnedHere.length > 0) {
                  said.push(root.pinnedHere.length + " pinned to workspace " +
                    root.displayWorkspaceLabel(root.selectedWorkspace, false))
                }
                if (root.caughtHere.length > 0 && root.selectedLayout) {
                  said.push(root.caughtHere.length + " caught by " + root.selectedLayout.name)
                }
                if (said.length === 0) return "click a slot above, or search"
                return said.join(", ")
              }
              color: Util.alpha(root.fg, 0.55)
              font.family: Style.font.family
              font.pixelSize: Style.font.caption
            }
          }

          // Which kind of claim a click makes. Only offered once a place is
          // aimed at, because a catch is a place and nothing else — there is no
          // "catch it somewhere on this workspace" — and only on a layout of
          // our own, since a built-in never runs the code that reads it.
          //
          // A Row, not a Flow: the label anchors itself to the middle of the
          // buttons beside it, and a Flow refuses to lay out anything that
          // anchors — silently, apart from one warning at load.
          Row {
            width: parent.width
            spacing: Style.spacing.sm
            visible: root.selectedSlot > 0 && root.selectedLayout !== null
              && !Model.isBuiltin(root.selectedLayoutId)

            Text {
              anchors.verticalCenter: parent.verticalCenter
              textFormat: Text.PlainText
              text: "Keep the place for it on"
              color: Util.alpha(root.fg, 0.5)
              font.family: Style.font.family
              font.pixelSize: Style.font.caption
            }

            Button {
              foreground: root.fg
              accent: root.accent
              bordered: true
              fontSize: Style.font.caption
              verticalPadding: Style.spacing.xs
              text: "Workspace " + root.displayWorkspaceLabel(root.selectedWorkspace, false)
              selected: !root.catching
              tooltipText: "Move the app here and give it this place"
              onClicked: root.pinTarget = "workspace"
            }

            Button {
              foreground: root.fg
              accent: root.accent
              bordered: true
              fontSize: Style.font.caption
              verticalPadding: Style.spacing.xs
              text: root.selectedLayout ? root.selectedLayout.name : ""
              selected: root.catching
              tooltipText: "Give it this place on every workspace running " +
                (root.selectedLayout ? root.selectedLayout.name : "this layout") +
                ", and move nothing"
              onClicked: root.pinTarget = "layout"
            }
          }

          // One field for both jobs: it searches what is running, and whatever
          // you type is offered as a pin of its own, so an app you have not
          // launched yet — or a matcher written by hand — needs no second input.
          TextField {
            id: appSearch
            width: parent.width
            foreground: root.fg
            accent: root.accent
            placeholderText: root.selectedSlot > 0
              ? (root.catching ? "Catch an app in slot " + root.selectedSlot
                : "Add an app to slot " + root.selectedSlot)
              : "Search apps, or type a window class"
            onTextChanged: root.appQuery = text
            onAccepted: root.acceptAppSearch()
            Keys.onEscapePressed: {
              text = ""
              focus = false
            }
          }

          Button {
            text: "Add app command"
            foreground: root.fg
            accent: root.accent
            bordered: true
            fontSize: Style.font.caption
            verticalPadding: Style.spacing.xs
            onClicked: root.editAppPin("")
          }

          AppPinEditor {
            id: appEditor
            width: parent.width
            config: root.config
            foreground: root.fg
            accent: root.accent
            workspaceDisplay: root.displayWorkspaceLabel(appEditor.workspace, false)
            onSaved: function(original, match, workspace, slots, command, name, group) {
              root.saveAppPin(original, match, workspace, slots, command, name, group)
            }
            onCancelled: keyCatcher.forceActiveFocus()
          }

          Column {
            width: parent.width
            spacing: Style.spacing.xxs

            Repeater {
              model: root.appRows.rows.length

              Rectangle {
                id: appRow
                required property int index

                readonly property var modelData: root.appRows.rows[appRow.index]

                readonly property bool aimed: root.selectedSlot > 0
                  && appRow.modelData.slots.indexOf(root.selectedSlot) !== -1

                width: parent.width
                height: Style.space(28)
                radius: Style.cornerRadius
                color: appRow.aimed
                  ? Util.alpha(root.accent, 0.16)
                  : (rowHover.hovered ? Util.alpha(root.fg, 0.07) : "transparent")

                HoverHandler { id: rowHover }

                // Declared before the release button, which comes after it and
                // so takes its own clicks.
                MouseArea {
                  anchors.fill: parent
                  cursorShape: Qt.PointingHandCursor
                  onClicked: root.claimApp(appRow.modelData.match, appRow.modelData.name)
                }

                Text {
                  anchors.left: parent.left
                  anchors.leftMargin: Style.spacing.xs
                  anchors.right: appTail.left
                  anchors.rightMargin: Style.spacing.xs
                  anchors.verticalCenter: parent.verticalCenter
                  textFormat: Text.PlainText
                  text: appRow.modelData.literal
                    ? "Pin \u201c" + appRow.modelData.match + "\u201d"
                    : appRow.modelData.name
                  color: appRow.modelData.pinned ? root.fg : Util.alpha(root.fg, 0.75)
                  font.family: Style.font.family
                  font.pixelSize: Style.font.bodySmall
                  elide: Text.ElideRight
                }

                Row {
                  id: appTail
                  anchors.right: parent.right
                  anchors.rightMargin: Style.spacing.xs
                  anchors.verticalCenter: parent.verticalCenter
                  spacing: Style.spacing.xs

                  Text {
                    anchors.verticalCenter: parent.verticalCenter
                    textFormat: Text.PlainText
                    text: {
                      if (appRow.modelData.pinned) {
                        var pin = root.profile.pins[appRow.modelData.match]
                        if (pin && pin.group) return pin.group + (pin.group === 1 ? " tab" : " tabs")
                        var slots = appRow.modelData.slots
                        if (slots.length === 0) return "any slot"
                        return (slots.length === 1 ? "slot " : "slots ") + slots.join(", ")
                      }
                      if (appRow.modelData.elsewhere !== "") return "on " + root.formatElsewhereWorkspace(appRow.modelData.elsewhere)
                      if (appRow.modelData.literal) return "as typed"
                      return appRow.modelData.running ? "open" : "installed"
                    }
                    color: Util.alpha(root.fg, 0.5)
                    font.family: Style.font.family
                    font.pixelSize: Style.font.caption
                  }

                  Button {
                    anchors.verticalCenter: parent.verticalCenter
                    visible: appRow.modelData.pinned
                    text: "Edit"
                    foreground: root.fg
                    accent: root.accent
                    fontSize: Style.font.caption
                    verticalPadding: 0
                    onClicked: root.editAppPin(appRow.modelData.match)
                  }

                  // Releasing is its own target rather than a second meaning for
                  // clicking the row: one click should not sometimes add and
                  // sometimes remove.
                  Rectangle {
                    anchors.verticalCenter: parent.verticalCenter
                    visible: appRow.modelData.pinned
                    width: Style.space(18)
                    height: Style.space(18)
                    radius: Style.cornerRadius
                    color: releaseHover.hovered ? Util.alpha(Commons.Color.urgent, 0.25) : "transparent"

                    Text {
                      anchors.centerIn: parent
                      textFormat: Text.PlainText
                      text: "\u2715"
                      color: releaseHover.hovered ? Commons.Color.urgent : Util.alpha(root.fg, 0.5)
                      font.family: Style.font.family
                      font.pixelSize: Style.font.caption
                    }

                    HoverHandler { id: releaseHover }

                    MouseArea {
                      anchors.fill: parent
                      cursorShape: Qt.PointingHandCursor
                      onClicked: root.unpinApp(appRow.modelData.match)
                    }
                  }
                }
              }
            }
          }

          // One press starts the workspace: everything pinned here that has
          // nothing on screen yet, each landing in its own place. Beside it,
          // the setting that makes that press happen at login instead.
          Flow {
            width: parent.width
            spacing: Style.spacing.sm
            // Nothing to show is not the same as an empty row: a positioner
            // skips an invisible child, and takes a gap for a visible one that
            // happens to be empty.
            visible: root.missingApps.length > 0 || root.pinnedHere.length > 0

            Button {
              visible: root.missingApps.length > 0
              foreground: root.fg
              accent: root.accent
              bordered: true
              fontSize: Style.font.caption
              verticalPadding: Style.spacing.xs
              text: {
                var total = Model.missingCount(root.missingApps)
                if (root.missingApps.length === 1 && total === 1) {
                  return "\u25b8  Open " + root.missingApps[0].name
                }
                return "\u25b8  Open " + total + " windows"
              }
              tooltipText: {
                var names = []
                for (var i = 0; i < root.missingApps.length; i++) {
                  var app = root.missingApps[i]
                  names.push(app.count > 1 ? app.name + " \u00d7" + app.count : app.name)
                }
                return "Open on workspace " + root.displayWorkspaceLabel(root.selectedWorkspace, false) + ": " + names.join(", ")
              }
              onClicked: root.requestLaunch(String(root.selectedWorkspace), root.followLaunches)
            }

            Button {
              visible: root.pinnedHere.length > 0
              foreground: root.fg
              accent: root.accent
              bordered: true
              fontSize: Style.font.caption
              verticalPadding: Style.spacing.xs
              text: root.followLaunches ? "opening \u2192 follow" : "opening \u2192 stay here"
              tooltipText: root.followLaunches
                ? "Manual launches switch to the destination workspace. Click to stay where you are."
                : "Manual launches open silently on their workspace. Click to follow them."
              onClicked: root.toggleFollowLaunch()
            }

            Button {
              // Nothing pinned here, nothing for a login to open.
              visible: root.pinnedHere.length > 0
              foreground: root.fg
              accent: root.accent
              bordered: true
              fontSize: Style.font.caption
              verticalPadding: Style.spacing.xs
              text: root.autostartHere ? "at login \u2192 open these" : "at login \u2192 nothing"
              tooltipText: root.autostartHere
                ? "Workspace " + root.displayWorkspaceLabel(root.selectedWorkspace, false) +
                  " opens its apps by itself when you log in. Click to stop."
                : "Open everything pinned to workspace " + root.displayWorkspaceLabel(root.selectedWorkspace, false) +
                  " when you log in, once per session"
              onClicked: root.toggleAutostart(root.selectedWorkspace)
            }
          }

          Text {
            width: parent.width
            textFormat: Text.PlainText
            text: {
              if (root.appRows.hidden > 0) return root.appRows.hidden + " more — keep typing"
              if (root.selectedSlot > 0) {
                return "Click an app to give it slot " + root.selectedSlot +
                  "; an app can hold several, and clicking one it holds takes it back"
              }
              if (root.pinnedHere.length === 0) return "Search for a running app, or type a class you have not launched yet"
              return "Click a slot in the canvas to give one of these a place in the split"
            }
            color: Util.alpha(root.fg, 0.5)
            font.family: Style.font.family
            font.pixelSize: Style.font.caption
            wrapMode: Text.WordWrap
          }

          // ------------------------------------------------------ library

          PanelSeparator { foreground: root.fg }

          Item {
            width: parent.width
            height: libraryHeader.implicitHeight

            PanelSectionHeader {
              id: libraryHeader
              anchors.left: parent.left
              anchors.verticalCenter: parent.verticalCenter
              foreground: root.fg
              text: "Layouts"
            }

            Row {
              anchors.right: parent.right
              anchors.verticalCenter: parent.verticalCenter
              spacing: Style.spacing.xs

              PanelActionButton {
                foreground: root.fg
                iconText: "󰄀"
                tooltipText: "Build a layout from the windows on workspace " + root.displayWorkspaceLabel(root.selectedWorkspace, false)
                onClicked: root.captureWorkspace(root.selectedWorkspace)
              }

              PanelActionButton {
                foreground: root.fg
                iconText: "＋"
                tooltipText: "New layout on this workspace"
                onClicked: root.newLayout()
              }

              PanelActionButton {
                enabled: root.selectedLayout !== null
                foreground: root.fg
                iconText: "󰆏"
                tooltipText: "Duplicate this layout"
                onClicked: root.duplicateLayout()
              }

              PanelActionButton {
                enabled: root.selectedLayout !== null && root.layouts.length > 1
                foreground: root.fg
                hoverColor: Commons.Color.urgent
                iconText: root.armedDelete === ("layout:" + root.selectedLayoutId) ? "!" : "󰩹"
                tooltipText: root.armedDelete === ("layout:" + root.selectedLayoutId)
                  ? "Click again to delete " + (root.selectedLayout ? root.selectedLayout.name : "")
                  : "Delete this layout"
                onClicked: {
                  if (root.armDelete("layout:" + root.selectedLayoutId)) root.deleteLayout(root.selectedLayoutId)
                }
              }
            }
          }

          Row {
            width: parent.width
            spacing: Style.spacing.xs

            Text {
              anchors.verticalCenter: parent.verticalCenter
              textFormat: Text.PlainText
              text: "Give it to"
              color: Util.alpha(root.fg, 0.5)
              font.family: Style.font.family
              font.pixelSize: Style.font.caption
            }

            Button {
              foreground: root.fg
              accent: root.accent
              bordered: true
              fontSize: Style.font.caption
              verticalPadding: Style.spacing.xs
              text: "Workspace " + root.displayWorkspaceLabel(root.selectedWorkspace, false)
              selected: !root.assigningAll && !root.assigningMonitor
              tooltipText: "Only this workspace uses the layout you pick"
              onClicked: root.assignTarget = "workspace"
            }

            Button {
              visible: root.selectedMonitor !== ""
              foreground: root.fg
              accent: root.accent
              bordered: true
              fontSize: Style.font.caption
              verticalPadding: Style.spacing.xs
              text: root.selectedMonitor
              selected: root.assigningMonitor
              tooltipText: "Every workspace on " + root.selectedMonitor +
                " uses the layout you pick, unless it has one of its own"
              onClicked: root.assignTarget = "monitor"
            }

            Button {
              foreground: root.fg
              accent: root.accent
              bordered: true
              fontSize: Style.font.caption
              verticalPadding: Style.spacing.xs
              text: "All workspaces"
              selected: root.assigningAll
              tooltipText: "Every workspace uses it, clearing per-workspace and per-monitor choices"
              onClicked: root.assignTarget = "all"
            }
          }

          Flow {
            width: parent.width
            spacing: Style.spacing.xs

            Repeater {
              // A count, not the array: a drag replaces `library` on every
              // frame, and an array model rebuilds every card with it. The
              // thumbnails still track the drag — their bindings update — but
              // the items survive it.
              model: root.library.length

              Rectangle {
                id: card
                required property int index

                readonly property var modelData: root.library[card.index]

                readonly property bool selected: modelData.id === root.selectedLayoutId

                width: Style.space(62)
                height: Style.space(46)
                radius: Style.cornerRadius
                color: selected ? Util.alpha(root.accent, 0.16) : Util.alpha(root.fg, 0.04)
                border.width: 1
                border.color: selected
                  ? Util.alpha(root.accent, 0.9)
                  : Util.alpha(root.fg, cardHover.hovered ? 0.4 : 0.12)

                Behavior on color { ColorAnimation { duration: 90 } }

                Column {
                  anchors.centerIn: parent
                  spacing: Style.spacing.xxs

                  LayoutThumb {
                    anchors.horizontalCenter: parent.horizontalCenter
                    width: Style.space(40)
                    height: Style.space(22)
                    layout: card.modelData.thumb
                    stroke: card.selected ? root.accent : root.fg
                    strength: card.modelData.builtin ? 0.5 : 1.0
                  }

                  Text {
                    anchors.horizontalCenter: parent.horizontalCenter
                    textFormat: Text.PlainText
                    width: Style.space(56)
                    horizontalAlignment: Text.AlignHCenter
                    text: card.modelData.name
                    color: card.selected ? root.fg : Util.alpha(root.fg, 0.6)
                    font.family: Style.font.family
                    font.pixelSize: Style.font.caption
                    elide: Text.ElideRight
                  }
                }

                HoverHandler { id: cardHover }

                MouseArea {
                  anchors.fill: parent
                  cursorShape: Qt.PointingHandCursor
                  onClicked: root.assignLayout(card.modelData.id)
                }
              }
            }
          }

          // Renaming lives next to the library because the name is what makes a
          // layout reusable across workspaces and profiles.
          TextField {
            id: nameInput
            width: parent.width
            foreground: root.fg
            accent: root.accent
            visible: root.selectedLayout !== null
            placeholderText: "Layout name"
            text: root.selectedLayout ? root.selectedLayout.name : ""
            onAccepted: {
              root.renameLayout(text)
              focus = false
            }
            onActiveFocusChanged: if (!activeFocus && root.selectedLayout) text = root.selectedLayout.name
          }

          // ------------------------------------------------------ profiles

          PanelSeparator { foreground: root.fg }

          Item {
            width: parent.width
            height: profileHeader.implicitHeight

            PanelSectionHeader {
              id: profileHeader
              anchors.left: parent.left
              anchors.verticalCenter: parent.verticalCenter
              foreground: root.fg
              text: "Profiles"
            }

            Row {
              anchors.right: parent.right
              anchors.verticalCenter: parent.verticalCenter
              spacing: Style.spacing.xs

              PanelActionButton {
                foreground: root.fg
                iconText: "＋"
                tooltipText: "New profile from this one"
                onClicked: {
                  root.newProfileDraft = Model.uniqueProfileName(root.config, "profile")
                  root.creatingProfile = true
                  profileInput.forceActiveFocus()
                }
              }

              PanelActionButton {
                enabled: root.config && root.config.profiles.length > 1
                foreground: root.fg
                hoverColor: Commons.Color.urgent
                iconText: root.armedDelete === ("profile:" + root.activeProfileName) ? "!" : "󰩹"
                tooltipText: root.armedDelete === ("profile:" + root.activeProfileName)
                  ? "Click again to delete " + root.activeProfileName
                  : "Delete this profile"
                onClicked: {
                  if (root.armDelete("profile:" + root.activeProfileName)) root.deleteProfile(root.activeProfileName)
                }
              }
            }
          }

          Flow {
            width: parent.width
            spacing: Style.spacing.xs
            visible: !root.creatingProfile

            Repeater {
              model: root.config && root.config.profiles ? root.config.profiles.length : 0

              Button {
                required property int index

                readonly property var modelData: root.config.profiles[index]

                foreground: root.fg
                accent: root.accent
                bordered: true
                fontSize: Style.font.bodySmall
                verticalPadding: Style.spacing.xs
                text: modelData.name
                selected: modelData.name === root.activeProfileName
                onClicked: root.selectProfile(modelData.name)
              }
            }
          }

          TextField {
            id: profileInput
            width: parent.width
            foreground: root.fg
            accent: root.accent
            visible: root.creatingProfile
            placeholderText: "Profile name"
            text: root.newProfileDraft
            onAccepted: root.createProfile(text)
          }

          // -------------------------------------------------------- footer

          PanelSeparator { foreground: root.fg }

          Item {
            width: parent.width
            height: restoreButton.implicitHeight

            // Right-aligned and quiet: it undoes everything in the panel above
            // it, so it should be findable without inviting a stray click. Two
            // presses to fire, like the delete buttons.
            Button {
              id: restoreButton
              anchors.right: parent.right
              foreground: root.armedRestore ? Commons.Color.urgent : Util.alpha(root.fg, 0.55)
              accent: root.armedRestore ? Commons.Color.urgent : root.accent
              bordered: root.armedRestore
              fontSize: Style.font.caption
              verticalPadding: Style.spacing.xs
              text: root.armedRestore
                ? "Discard all layouts and profiles?"
                : "Restore defaults"
              tooltipText: "Back to the shipped layouts, one profile, every workspace on Hyprland's own tiling"
              onClicked: {
                if (root.armDelete("restore")) root.restoreDefaults()
              }
            }
          }
        }
      }
    }
  }
}
