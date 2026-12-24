import QtQuick
import QtQuick.Controls as QQC
import Quickshell
import Quickshell.Io
import Quickshell.Hyprland
import qs.Commons
import qs.Commons as Commons
import qs.Ui
import "Model.js" as Model
import "Shared.js" as Shared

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

  property bool creatingProfile: false

  readonly property var config: store.config
  readonly property var profile: Model.activeProfile(config)
  readonly property bool editable: store.ready && !store.unread && !sync.swapping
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

  // Hyprland keeps the first name of a workspace as its key, so a renamed one
  // needs the name that it shows now.
  readonly property var workspaceNames: Model.workspaceShownNames(Hyprland.workspaces ? Hyprland.workspaces.values : [])

  function displayWorkspaceLabel(workspace, compact, ownBlock) {
    return Model.workspaceDisplayLabel(workspace, {
      perMonitor: hasMonitorBlocks,
      compact: compact === true,
      ownBlock: hasMonitorBlocks ? (ownBlock !== undefined ? ownBlock : monitorBlock) : null,
      names: workspaceNames
    })
  }

  // A command takes the name that the bar shows, and its answer uses that name.
  function commandWorkspace(text) {
    return Model.namedWorkspaceKey(text, workspaceNames)
  }

  function commandLabel(key) {
    return workspaceNames[key] ? "name:" + workspaceNames[key] : key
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

  // What the current target has chosen. The canvas edits that, so the shape on
  // screen is always the one that a click in the library replaces.
  // `Model.UNMANAGED` means that Omarchy decides.
  readonly property string selectedLayoutId: {
    if (!profile) return Model.UNMANAGED
    if (assigningAll) return profile.fallback
    if (assigningMonitor) return (profile.monitors && profile.monitors[selectedMonitor]) || profile.fallback
    return Model.isWorkspaceManaged(config, selectedWorkspace, selectedMonitor)
      ? Model.layoutIdForWorkspace(config, selectedWorkspace, selectedMonitor) : Model.UNMANAGED
  }
  readonly property var selectedLayout: Model.findLayout(config, selectedLayoutId)

  readonly property var scopes: {
    var out = [{ value: "workspace", label: "Workspace " + displayWorkspaceLabel(selectedWorkspace, false),
      tip: "The layout is for this workspace only" }]
    if (selectedMonitor !== "") out.push({ value: "monitor", label: selectedMonitor,
      tip: "The layout is for each workspace on " + selectedMonitor + " that has none of its own" })
    out.push({ value: "all", label: "All workspaces", tip: "The layout is for every workspace on every monitor" })
    return out
  }

  // A pick for more than one workspace takes away the narrower choices, or they
  // would overrule it. The panel says so before the click.
  readonly property string scopeNote: {
    var lost = Model.overruledChoices(config, { target: assignTarget, monitor: selectedMonitor,
      workspaceMonitors: workspaceMonitors })
    var what = []
    if (lost.workspaces > 0) what.push(lost.workspaces + (lost.workspaces === 1 ? " workspace" : " workspaces"))
    if (lost.monitors > 0) what.push(lost.monitors + (lost.monitors === 1 ? " monitor" : " monitors"))
    return what.length === 0 ? "" : "A pick here replaces the choice of " + what.join(" and ") + "."
  }

  // The name over the canvas, and where that layout comes from.
  readonly property string titleName: {
    var id = selectedLayoutId === Model.UNMANAGED && assignTarget === "workspace"
      ? workspaceLayoutId(selectedWorkspace, selectedMonitor) : selectedLayoutId
    var entry = libraryEntry(id)
    return entry ? entry.name : id
  }
  readonly property string titleSource: {
    if (selectedLayoutId === Model.UNMANAGED) return assignTarget === "workspace" ? "from Omarchy" : ""
    var source = assignTarget
    if (source === "workspace") source = Model.layoutSource(config, selectedWorkspace, selectedMonitor)
    else if (source === "monitor" && !(profile.monitors && profile.monitors[selectedMonitor])) source = "all"
    if (source === "workspace") return "set for this workspace"
    return source === "monitor" ? "the default of " + selectedMonitor : "the default of all workspaces"
  }
  // This workspace has a choice of its own over a default.
  readonly property bool canInherit: assignTarget === "workspace" && !!profile
    && !!profile.assignments[selectedWorkspace] && Model.inheritsLayout(config, selectedWorkspace, selectedMonitor)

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

  // The menu over the panel. It is for a place on the canvas, for a workspace,
  // or for the profiles, so only one of these is set. The point is in the
  // coordinates of the panel.
  property int menuSlot: 0
  property string menuWorkspace: ""
  property bool menuProfiles: false
  property real menuX: 0
  property real menuY: 0

  readonly property bool menuOpen: menuSlot > 0 || menuWorkspace !== "" || menuProfiles
  readonly property var menuItems: menuProfiles ? profileMenu()
    : (menuWorkspace !== "" ? workspaceMenu(menuWorkspace) : (menuSlot > 0 ? placeMenu(menuSlot) : []))

  // An action that cannot apply is not in the menu. A short list is faster to
  // read than one with grey rows.
  function placeMenu(slot) {
    var out = [{ key: "add", label: "Put an app here" }]
    var holds = function(entry) { return entry.slots.indexOf(slot) !== -1 }
    if (pinnedHere.some(holds) || caughtHere.some(holds)) out.push({ key: "clear", label: "Clear the apps here" })
    var layout = selectedLayout
    if (!layout || layout.kind !== "ratio") return out

    // The labels say what the user sees. In a layout of rows the two directions
    // trade places.
    var sideways = layout.orientation === "rows"
    var can = Model.placeActions(layout, slot)
    out.push({})
    if (can.split) {
      out.push({ key: "along", label: sideways ? "Split top and bottom" : "Split side by side" })
      out.push({ key: "across", label: sideways ? "Split side by side" : "Split top and bottom" })
    }
    if (can.merge) out.push({ key: "merge", label: "Merge back into one" })
    if (can.remove !== "") out.push({ key: "remove", label: "Remove this " + can.remove })
    return out
  }

  function workspaceMenu(workspace) {
    var monitor = workspaceMonitors[workspace]
    var out = [{ label: "Workspace " + displayWorkspaceLabel(workspace, false) }]
    if (Model.isWorkspaceManaged(config, workspace, monitor)) {
      out.push({ key: "handback", label: "Give it back to Omarchy" })
    }
    if (profile && profile.assignments[workspace] && Model.inheritsLayout(config, workspace, monitor)) {
      out.push({ key: "inherit", label: "Use the default layout" })
    }
    out.push({ key: "capture", label: "Make a layout from its windows" })
    if (Model.pinsForWorkspace(config, workspace).length > 0) out.push({ key: "clearapps", label: "Remove its apps" })
    var targets = swapTargets(workspace)
    if (targets.length > 0) {
      out.push({}, { label: "Swap with workspace", choices: targets.map(function(target) {
        return { key: "swap:" + target, label: displayWorkspaceLabel(target, false) }
      }) })
    }
    return out
  }

  function profileMenu() {
    var list = config ? config.profiles : []
    var out = list.map(function(each) {
      return { key: "profile:" + each.name, label: each.name, checked: each.name === activeProfileName }
    })
    out.push({}, { key: "new", label: "New profile from this one" })
    var armed = armedDelete === "profile:" + activeProfileName
    if (list.length > 1) {
      out.push({ key: "delete", label: armed ? "Press again to delete it" : "Delete " + activeProfileName, danger: armed })
    }
    out.push({ key: "restore", label: armedRestore ? "Press again to delete all of it" : "Restore the defaults", danger: armedRestore })
    return out
  }

  // ------------------------------------------------------------- keyboard

  // One cursor for the whole panel. Each section lists its stops in `zones`.
  property string cursorZone: ""
  property int cursorIndex: 0
  readonly property var cursorZones: [{ key: "profile", count: 1, columns: 1 }].concat(
    strip.zones, { key: "scope", count: scopes.length, columns: scopes.length }, libraryView.zones, layoutTitle.zones,
    selectedLayout ? [{ key: "places", count: canvas.drawnCount, columns: canvas.drawnCount }].concat(shapeControls.zones) : [],
    apps.zones)

  function cursorSection() {
    return [strip, libraryView, layoutTitle, shapeControls, apps].find(function(section) {
      return section.zones.some(function(zone) { return zone.key === cursorZone })
    }) || null
  }

  function moveCursor(dx, dy) {
    if (menuOpen) {
      menu.move(dx + dy)
      return
    }
    // The first press starts at the layout that is in use.
    var next = Model.movedCursor(cursorZones, cursorZone, cursorIndex, dx, dy)
      || Model.movedCursor(cursorZones, "library", libraryView.currentIndex, dx, dy)
    cursorZone = next.zone
    cursorIndex = next.index
    var section = cursorSection()
    reveal(section ? section.itemAt(cursorZone, cursorIndex)
      : ({ profile: profileButton, scope: scopeRow, places: canvas })[cursorZone])
  }

  function activateCursor() {
    if (menuOpen) menu.activate()
    else if (cursorZone === "profile") openProfileMenu()
    else if (cursorZone === "scope") pickScope(scopes[cursorIndex].value)
    else if (cursorZone === "places") selectSlot(canvas.reading[cursorIndex])
    else {
      var section = cursorSection()
      if (section) section.activate(cursorZone, cursorIndex)
    }
  }

  function deleteAtCursor() {
    if (menuOpen) return
    if (cursorZone === "apps") apps.release(apps.items[cursorIndex])
    else if (cursorZone === "title" || (cursorZone === "library" && cursorIndex === libraryView.currentIndex)) {
      if (layoutTitle.canDelete) layoutTitle.deleteRequested()
    }
  }

  function reveal(item) {
    if (!item) return
    var view = scroller.contentItem
    var margin = Style.spacing.xxl
    var top = item.mapToItem(content, 0, 0).y
    var lowest = Math.max(0, content.implicitHeight - scroller.height)
    if (top - margin < view.contentY) view.contentY = Math.max(0, top - margin)
    else if (top + item.height + margin > view.contentY + scroller.height) {
      view.contentY = Math.min(lowest, top + item.height + margin - scroller.height)
    }
  }

  // Hyprland gives the keyboard to a window when the visible workspace gets
  // another layout, and the next key goes to that window. So the panel holds the
  // keyboard while a command runs and for a moment after it, in the same way as
  // when it opens.
  function holdKeyboard(busy) {
    if (!opened) return
    panel.focusPrimed = false
    if (!busy) panel.beginFocusPrime()
  }

  // The keys go back to the panel, unless another text field has them by now.
  function takeKeys() {
    Qt.callLater(function() {
      if (root.opened && !keyCatcher.blocked) keyCatcher.forceActiveFocus()
    })
  }

  // Up or down out of the search field.
  function leaveSearch(down) {
    cursorZone = "search"
    cursorIndex = 0
    keyCatcher.forceActiveFocus()
    moveCursor(0, down ? 1 : -1)
  }

  // Recomputed on purpose rather than bound to `config`: a drag rewrites the
  // document on every frame, and a bound list would rebuild all of these rows
  // sixty times a second while the user is trying to aim a divider.
  property var pinnedHere: []
  property var caughtHere: []
  property var slotApps: []
  // The apps of the selected place, and whether they share it as tabs. With the
  // tabbed layout, all windows do, so there is nothing to choose.
  readonly property var placeTabs: selectedSlot > 0 && !catching && selectedLayout && selectedLayout.kind !== "tabbed"
    ? Model.placeTabs(pinnedHere, selectedSlot) : ({ apps: [], on: false })
  property var appRows: ({ rows: [], hidden: 0 })
  property var caughtRows: []
  property int reviewCount: 0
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
  property var appCatalog: Model.catalogIndex([])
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
      // The arguments go to the model as a list. It quotes each one, so a URL
      // or a path with shell syntax in it runs as one literal argument. The raw
      // `Exec` line only helps to recognize what an older release saved.
      out.push({
        id: String(entry.id || ""), match: match, name: String(entry.name || match),
        args: Model.argumentList(entry.command), exec: String(entry.execString || ""),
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
    for (var cls in open) out.push({ match: cls, name: cls, running: true })
    appCatalog = Model.catalogIndex(out)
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
    && selectedLayout.kind === "ratio"
    && selectedWindowCount > Model.totalCells(selectedLayout.cells)
    && Model.totalCells(selectedLayout.cells) < Model.MAX_SLOTS

  function keepOverflowPlaces() {
    var layout = selectedLayout
    if (!canKeepOverflowPlaces || canvas.dragging) return
    var grown = Model.growForCount(layout.weights, layout.cells, layout.overflow, selectedWindowCount)
    reshape(Model.resizedShape(layout, selectedWindowCount, grown.weights, grown.cells))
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
    var found = Model.searchApps(config, selectedWorkspace, appCatalog, appQuery, 6)
    for (var r = 0; r < found.rows.length; r++) {
      if (found.rows[r].elsewhere !== "") found.rows[r].where = formatElsewhereWorkspace(found.rows[r].elsewhere)
    }
    appRows = found
    caughtRows = caughtHere.map(function(rule) {
      return { match: rule.match, name: appNameFor(rule.match), slots: rule.slots }
    })
    reviewCount = Model.pinsToReview(config, selectedWorkspace, appCatalog).length
    missingApps = Model.missingApps(config, selectedWorkspace, appCatalog,
      windowsByWorkspace[String(selectedWorkspace)], tiledWindowsByWorkspace[String(selectedWorkspace)])
  }

  onAppQueryChanged: refreshAppState()
  onSelectedWorkspaceChanged: {
    refreshAppState()
    apps.editor.opened = false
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
  // Its name and its picture, also for a layout of Hyprland.
  readonly property var focusedEntry: libraryEntry(focusedLayoutId)
  readonly property string activeProfileName: profile ? profile.name : ""
  onActiveProfileNameChanged: apps.editor.opened = false
  readonly property bool managingFocused: Model.isWorkspaceManaged(config, focusedWorkspaceKey,
    workspaceMonitors[focusedWorkspaceKey])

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

  readonly property var stripChips: {
    var out = []
    for (var i = 0; i < workspaceRow.length; i++) {
      var id = workspaceLayoutId(workspaceRow[i], workspaceMonitors[workspaceRow[i]])
      var layout = Model.findLayout(config, id)
      var entry = layout ? null : libraryEntry(id)
      out.push({ workspace: workspaceRow[i], label: displayWorkspaceLabel(workspaceRow[i], true),
        layout: layout || (entry ? entry.thumb : null), builtin: !layout, windows: tiledCounts[workspaceRow[i]] || 0 })
    }
    return out
  }

  readonly property var library: Model.layoutLibrary(config)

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
    closeSlotMenu()
    selectedSlot = 0
    apps.clearSearch()
    apps.editor.opened = false
    cursorZone = ""
    if (opened) {
      // A pick for all workspaces is a rare one, and it takes choices away. So
      // it does not wait here for the next visit.
      assignTarget = "workspace"
      workspacePinned = false
      if (focusedWorkspaceKey !== "") selectedWorkspace = focusedWorkspaceKey
      scroller.contentItem.contentY = 0
      Shared.refresh()
      rebuildPins()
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
    // The next pick is for this workspace, and not for all of them.
    pickScope("workspace")
  }

  function pickScope(target) {
    assignTarget = target
    selectedSlot = 0
    armedDelete = ""
    closeSlotMenu()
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
  // canvas and the real windows move together and the disk stays quiet. The
  // places keep their numbers, so no window jumps while the divider moves.
  function stageShape(weights, cells) {
    if (!selectedLayout) return
    var sourceId = selectedLayout.id
    var shape = Model.resizedShape(selectedLayout, selectedWindowCount, weights, cells)
    var edited = sourceId
    store.stage(function(draft) {
      edited = root.forkPreset(draft, sourceId)
      Model.applyShape(draft, edited, shape, root.workspaceMonitors)
    })
    // With a monitor or all workspaces as the target, this workspace can have a
    // layout of its own. The drag does not change its windows then.
    var shows = Model.isWorkspaceManaged(store.config, selectedWorkspace, selectedMonitor)
      && Model.layoutIdForWorkspace(store.config, selectedWorkspace, selectedMonitor) === edited
    sync.preview(Model.findLayout(store.config, edited), shows ? selectedWorkspace : null)
  }

  function stageWeights(weights) {
    if (selectedLayout) stageShape(weights, selectedLayout.cells)
  }

  // The same path for a cross-grain drag: one slot's parts.
  function stageCells(slot, parts) {
    if (!selectedLayout) return
    stageShape(selectedLayout.weights,
      Model.shapeSetCell(selectedLayout.weights, selectedLayout.cells, slot, parts).cells)
  }

  // And the third level: the divider inside a divided part.
  function stagePieces(slot, part, pieces) {
    if (!selectedLayout) return
    stageShape(selectedLayout.weights,
      Model.shapeSetPiece(selectedLayout.weights, selectedLayout.cells, slot, part, pieces).cells)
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

  // A new shape for the layout on the canvas, from one of the Model functions
  // for it. False when there is no room for the edit, or nothing to change.
  function reshape(shape) {
    if (!selectedLayout || !Model.changesShape(selectedLayout, shape)) return false
    var sourceId = selectedLayout.id
    store.mutate(function(draft) {
      Model.applyShape(draft, root.forkPreset(draft, sourceId), shape, root.workspaceMonitors)
    })
    refreshAppState()
    sync.sync()
    return true
  }

  function editSelectedLayout(change) {
    if (!selectedLayout) return
    var sourceId = selectedLayout.id
    // A click on the choice in use changes nothing. It must not turn a preset
    // into a copy.
    var trial = JSON.parse(JSON.stringify(selectedLayout))
    change(trial)
    if (JSON.stringify(trial) === JSON.stringify(selectedLayout)) return
    store.mutate(function(draft) {
      change(Model.findLayout(draft, root.forkPreset(draft, sourceId)))
    })
    refreshAppState()
    sync.sync()
  }

  // Assign a layout to one workspace by id, without going through the panel's
  // current target. What `set` on the command line does.
  function assignWorkspaceLayout(workspace, layoutId) {
    store.mutate(function(draft) {
      var target = Model.findProfile(draft, draft.activeProfile)
      if (target) Model.claimLayout(draft, target, { target: "workspace", workspace: workspace,
        workspaceMonitors: root.workspaceMonitors }, layoutId)
    })
    refreshAppState()
    sync.sync()
  }

  // The workspace drops its own choice and follows its monitor or the profile.
  function inheritWorkspace(workspace) {
    store.mutate(function(draft) {
      var target = Model.findProfile(draft, draft.activeProfile)
      if (target) delete target.assignments[String(workspace)]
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
    function onFollowed(document) { store.save(document) }
    function onWorkspacesRenamed(renames) {
      var next = sync.leads ? Model.renamedWorkspaces(root.config, renames) : null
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
      Shared.tell("forgetToggles", [from, to])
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
  // did not mention is carried over — the readable name, and what opens its
  // window. Losing that silently unlaunches the app: no desktop entry mentions
  // `omarchy.wsl.nvim`, so nothing else knows how to start it, and the
  // workspace quietly has nothing to open.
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
    if (name !== "") pin.name = name
    Model.carryLauncher(previous, pin)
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
    selectedSlot = 0
    armedDelete = ""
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
    apps.clearSearch()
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
      var next = Model.aimedPin(draft, workspace, clean, slot)
      root.writePin(draft, clean, { workspace: workspace, slots: next.slots, group: next.group, name: label || "" })
    })
    apps.clearSearch()
    refreshAppState()
    sync.sync()
    // The rule only catches windows that open from here on, so collect the
    // ones already running. Only on the click that made the pin — a plain
    // sync must never yank a window the user has since moved on purpose.
    sync.gather(clean, workspace)
  }

  // The apps of the selected place share one tab group, or get their own windows
  // back. The runtime moves the open windows.
  function togglePlaceTabs() {
    var workspace = String(selectedWorkspace)
    var slot = selectedSlot
    var on = !placeTabs.on
    store.mutate(function(draft) { Model.setPlaceTabs(draft, workspace, slot, on) })
    refreshAppState()
    sync.sync()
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
    var review = pin !== null && pin !== undefined
      && Model.pinLauncher({ match: match, command: pin.command || "", reviewed: pin.reviewed }, appCatalog).kind === "review"
    apps.editor.edit(match, pin, pin ? pin.workspace : selectedWorkspace, selectedSlot, review)
    Qt.callLater(function() { if (apps.editor.opened) root.reveal(apps.editor) })
  }

  // An older release saved a command where this one saves the app. If the text
  // is what that release made from an app on this machine, the app takes its
  // place. Every other command waits until the user reads it.
  function rebuildPins() {
    if (!editable || appCatalog.entries.length === 0) return
    var next = Model.rebuiltPins(config, appCatalog)
    if (next) store.save(next)
  }

  // `confirmed` is true when the user wrote this command or saw it and saved
  // it. Only then does a launch run the text.
  function saveAppPin(original, match, workspace, slots, command, name, group, confirmed) {
    if (!editable) return false
    var next = Model.editedPin(config, original, match, workspace, slots, command, name, group, confirmed)
    if (!next || !store.save(next)) return false
    apps.editor.opened = false
    refreshAppState()
    sync.sync()
    sync.gather(match, workspace)
    return true
  }

  // What actually gets run for an app. A `Terminal=true` entry is a command,
  // not a window: it needs a terminal wrapped around it, and that terminal has
  // to be told to call its window by the class the pin was written against, or
  // the window arrives as the terminal and the pin never matches it.
  function launchCommandFor(app) {
    if (!app.terminal) return app.command
    // The first launch cannot use the class the pin asks for: GTK refuses an
    // app id without a dot. The terminal is given a name of ours, and the pin
    // learns it from the window that appears, along with the entry that was
    // launched. From then on the pin's own class is the one to ask for.
    return Model.terminalLaunch(terminalId,
      app.windowClass || Model.terminalClassFor(app.match, app.workspace, config), app.command)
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
        workspace: workspace, entry: list[i].entry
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
    rebuildPins()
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
        if (waiting[w].match === pairs[i].match) launched = waiting[w].entry || ""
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
  function rewritePin(from, to, entry) {
    if (from === to) return
    var workspace = ""
    store.mutate(function(draft) {
      var target = Model.findProfile(draft, draft.activeProfile)
      if (!target || !target.pins || !target.pins[from]) return
      var pin = target.pins[from]
      workspace = pin.workspace
      delete target.pins[from]
      // The entry goes with the class it produced: for a terminal app that is
      // the only record of how to make such a window again.
      target.pins[to] = Model.learnedPin(pin, from, entry)
    })
    if (workspace === "") return
    refreshAppState()
    sync.sync()
    // The rule was installed too late for the window that taught us the class,
    // so bring that one over by hand.
    sync.gather(to, workspace)
  }

  function openSlotMenu(slot, x, y) {
    showMenuAt(canvas.mapToItem(keyCatcher, x, y))
    menuSlot = slot
  }

  function openWorkspaceMenu(workspace, item, x, y) {
    showMenuAt(item.mapToItem(keyCatcher, x, y))
    menuWorkspace = workspace
  }

  function openProfileMenu() {
    showMenuAt(profileButton.mapToItem(keyCatcher, profileButton.width, profileButton.height + Style.spacing.xs))
    armedDelete = ""
    menuProfiles = true
  }

  // A menu takes the arrow keys and Escape, also from a text field.
  function showMenuAt(point) {
    closeSlotMenu()
    menuX = point.x
    menuY = point.y
    keyCatcher.forceActiveFocus()
  }

  function closeSlotMenu() {
    menuSlot = 0
    menuWorkspace = ""
    menuProfiles = false
  }

  function runMenu(key) {
    if (menuProfiles) runProfileMenu(key)
    else if (menuWorkspace !== "") runWorkspaceMenu(key)
    else runSlotMenu(key)
  }

  function runProfileMenu(key) {
    // The menu stays open for the second press of a delete.
    if (key === "restore" || key === "delete") {
      if (key === "restore" && root.armDelete("restore")) root.restoreDefaults()
      else if (key === "delete" && root.armDelete("profile:" + activeProfileName)) deleteProfile(activeProfileName)
      else return
      closeSlotMenu()
      return
    }
    closeSlotMenu()
    if (key.indexOf("profile:") === 0) selectProfile(key.slice(8))
    else if (key === "new") {
      profileInput.text = Model.uniqueProfileName(config, "profile")
      creatingProfile = true
      profileInput.forceActiveFocus()
      profileInput.selectAll()
    }
  }

  function runWorkspaceMenu(key) {
    var workspace = menuWorkspace
    closeSlotMenu()
    if (workspace === "") return
    if (key === "handback") resetWorkspace(workspace)
    else if (key === "inherit") inheritWorkspace(workspace)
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

  // One workspace back to Omarchy, without touching the rest: the layout goes,
  // and so do the apps that were sent here, because a pin pointing at a slot of
  // a layout that is gone is just a surprise waiting.
  function resetWorkspace(workspace) {
    var key = String(workspace)
    store.mutate(function(draft) {
      var target = Model.findProfile(draft, draft.activeProfile)
      if (!target) return
      Model.releaseWorkspace(draft, target, key, root.workspaceMonitors[key])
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
    sync.arrangeWindows(key, shot.windows)
  }

  function runSlotMenu(key) {
    var slot = menuSlot
    closeSlotMenu()
    if (key === "add") {
      selectedSlot = slot
      focusSearch()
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
    if (key === "merge") reshape(Model.mergePlaces(selectedLayout, slot))
    else if (key === "remove") reshape(Model.removePlace(selectedLayout, slot))
    else splitPlace(slot, key)
  }

  // A place carried onto the edge of another: the target is cut in two, the
  // carried place is the half by the edge, and the room that it came from is
  // shared out. It keeps its number, so its window and its apps come along.
  function dropPlace(from, to, edge) {
    selectedSlot = 0
    reshape(Model.movePlace(selectedLayout, from, to, edge, selectedWindowCount))
  }

  // Cut the place under the cursor in two, from the buttons on the tile or from
  // its menu. "along" is side by side in a layout of columns.
  //
  // A split is usually the first half of a thought: the place is new and empty,
  // so aim at it and take the search focus. The app that belongs there is the
  // next thing on the user's mind. The new place has the last number.
  function splitPlace(slot, direction) {
    if (!reshape(Model.splitPlace(selectedLayout, slot, direction, selectedWindowCount))) return
    selectedSlot = Model.totalCells(selectedLayout.cells)
    focusSearch()
  }

  // Carry one tile onto another and the two places exchange what is in them:
  // the apps that belong there, or else the two windows. Neither is a change of
  // the layout. Only an empty place without an app is: the next window has to
  // go there first, so the two places trade their numbers.
  function swapPlaces(from, to) {
    var workspace = String(selectedWorkspace)
    var layoutId = selectedLayoutId
    var claimed = pinnedHere.concat(caughtHere).some(function(entry) {
      return entry.slots.indexOf(from) !== -1 || entry.slots.indexOf(to) !== -1
    })
    if (claimed) {
      store.mutate(function(draft) {
        var target = Model.findProfile(draft, draft.activeProfile)
        if (!target) return
        target.pins = Model.swappedPins(target.pins, workspace, from, to)
        var rules = target.catches ? target.catches[layoutId] : null
        if (rules) target.catches[layoutId] = Model.swappedCatches(rules, from, to)
      })
      refreshAppState()
      sync.sync()
    } else if (Math.max(from, to) <= selectedWindowCount) {
      sync.swapWindows(workspace, from, to)
    } else {
      reshape(Model.swappedNumbers(selectedLayout, from, to))
    }
    if (selectedSlot === from) selectedSlot = to
    else if (selectedSlot === to) selectedSlot = from
  }

  function focusSearch() {
    apps.focusSearch()
    // On a small screen the field is below what the panel shows.
    Qt.callLater(function() { root.reveal(apps.itemAt("search", 0)) })
  }

  // Clicking a tile aims at that slot; clicking it again stops aiming. The
  // search takes focus with it, so picking a place and naming an app is one
  // gesture rather than two.
  function selectSlot(slot) {
    selectedSlot = (selectedSlot === slot) ? 0 : Math.min(slot, Model.MAX_SLOTS)
    if (selectedSlot > 0) focusSearch()
  }

  // Clicking an app writes whichever kind of claim the Apps row is aimed at.
  // One function so the search field and the rows cannot drift apart.
  function claimApp(match, name) {
    if (catching) catchApp(match, name)
    else pinApp(match, name)
  }

  // Enter in the search field takes the first row that it can change: the app
  // you were typing towards, or the query itself. An app that is already where
  // it goes is not one of them, or Enter would take its place away.
  function acceptAppSearch() {
    if (appQuery === "") return
    var slot = selectedSlot
    var row = appRows.rows.find(function(row) {
      if (catching) return !caughtHere.some(function(rule) {
        return rule.match === row.match && rule.slots.indexOf(slot) !== -1
      })
      return !row.pinned || (slot > 0 && row.slots.indexOf(slot) === -1)
    })
    if (row) claimApp(row.match, row.name)
  }

  // One column more or less. A grid has a number of columns and no sizes, and 0
  // means that the number follows the open windows.
  function stepColumns(step) {
    if (!selectedLayout) return
    if (selectedLayout.kind === "ratio") reshape(Model.steppedShape(selectedLayout, step))
    else if (selectedLayout.kind === "grid") editSelectedLayout(function(layout) {
      layout.gridColumns = Math.max(0, Math.min(Model.MAX_SLOTS, layout.gridColumns + step))
    })
  }

  function toggleOrientation() {
    editSelectedLayout(function(layout) {
      layout.orientation = layout.orientation === "rows" ? "columns" : "rows"
    })
  }

  function evenOut() {
    if (!selectedLayout) return
    var even = Model.shapeEven(selectedLayout.weights, selectedLayout.cells)
    reshape(Model.resizedShape(selectedLayout, 0, even.weights, even.cells))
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

  // Point the current target at a layout inside a draft document.
  function claim(draft, id) {
    var target = Model.findProfile(draft, draft.activeProfile)
    if (!target) return
    Model.claimLayout(draft, target, {
      target: root.assignTarget,
      workspace: root.selectedWorkspace,
      monitor: root.selectedMonitor,
      workspaceMonitors: root.workspaceMonitors
    }, id)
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
    var clean = Model.sanitizeName(name, "")
    if (!selectedLayout || clean === "" || clean === selectedLayout.name) return
    editSelectedLayout(function(layout) { layout.name = clean })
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
  // library, one profile, every workspace handed back to Omarchy. It resets
  // the plugin's own document only — the generated Lua and the loader line stay
  // put, so this is a reset rather than a half-uninstall.
  function restoreDefaults() {
    store.save(Model.defaultConfig())
    assignTarget = "workspace"
    selectedSlot = 0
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
    command: Model.hyprctlReadArgs(["clients"])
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
      "first=$(head -c 65536 \"${XDG_CONFIG_HOME:-$HOME/.config}/xdg-terminals.list\" 2>/dev/null | grep -m1 -v '^#'); " +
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
    command: Model.hyprctlReadArgs(["clients", "monitors"])
    stdout: StdioCollector {
      waitForEnd: true
      onStreamFinished: {
        var workspace = root.captureFor
        root.captureFor = ""
        if (workspace === "") return
        try {
          var reply = text.split("\u001e")
          root.applyCapture(Model.captureClients(JSON.parse(reply[0]), workspace, JSON.parse(reply[1])), workspace)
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
      && root.appCatalog.entries.length > 0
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
    // of this panel, arrives here as a revision bump. A drag has its own path to
    // Hyprland until the release saves it.
    onRevisionChanged: if (!canvas.dragging) sync.refresh()
  }

  HyprlandSync {
    id: sync
    config: store.config
    active: store.ready
    sourceToken: store.sourceToken
    holdsKeyboard: root.opened
    onBusyChanged: root.holdKeyboard(busy)
    onRan: root.holdKeyboard(false)
  }

  Component.onCompleted: {
    if (!workspacePinned && focusedWorkspaceKey !== "") selectedWorkspace = focusedWorkspaceKey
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
        var layout = Model.findLayout(root.config, root.workspaceLayoutId(key, root.workspaceMonitors[key]))
        var focused = ids[i] === root.globalFocusedWorkspaceKey
        if (!layout && Model.pinsForWorkspace(root.config, ids[i]).length === 0 && !focused) continue
        out.push((focused ? "* " : "  ") +
          Model.statusLine(root.config, ids[i], root.workspaceMonitors[key], root.workspaceNames))
      }
      return out.join("\n")
    }

    function workspace(id: string): string {
      var key = root.commandWorkspace(id)
      if (key === null) return "workspace " + id + " is out of range"
      return Model.statusLine(root.config, key, root.workspaceMonitors[key], root.workspaceNames)
    }

    function json(): string {
      return JSON.stringify(
        Model.stateJson(root.config, root.workspaceMonitors, root.allWorkspaceIds, root.monitorBlocks,
          root.appCatalog), null, 2)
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
        out.push(entry.id + "\t" + entry.name + "\t" + (entry.id === Model.UNMANAGED ? "Omarchy decides"
          : (entry.builtin ? "Hyprland" : Model.describeLayout(entry.thumb))))
      }
      return out.join("\n")
    }

    function set(workspace: string, layout: string): string {
      if (!root.editable) return store.lastError || "Wait for the layout update, then retry"
      var id = root.commandWorkspace(workspace)
      if (id === null) return "workspace " + workspace + " is out of range"
      if (!root.libraryEntry(layout)) return "no layout called " + layout
      root.assignWorkspaceLayout(id, layout)
      return "workspace " + root.commandLabel(id) + (layout === Model.UNMANAGED ? " handed back to Omarchy" : " uses " + layout)
    }

    function reset(workspace: string): string {
      if (!root.editable) return store.lastError || "Wait for the layout update, then retry"
      var id = root.commandWorkspace(workspace)
      if (id === null) return "workspace " + workspace + " is out of range"
      root.resetWorkspace(id)
      return "workspace " + root.commandLabel(id) + " handed back to Omarchy"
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
      var id = root.commandWorkspace(workspace)
      if (match === null) return "no app given"
      if (id === null) return "workspace " + workspace + " is out of range"
      var places = Model.parseSlots(slots)
      root.setPin(match, id, places)
      return match + " opens on workspace " + root.commandLabel(id) +
        (places.length > 0 ? " in place " + places.join(", ") : "")
    }

    function pincommand(app: string, workspace: string, slots: string, command: string): string {
      if (!root.editable) return store.lastError || "Wait for the layout update, then retry"
      var match = Model.normalizeAppMatch(app)
      var id = root.commandWorkspace(workspace)
      if (id === null) return "workspace " + workspace + " is out of range"
      var error = Model.pinEditorError(root.config, match, app, command, slots, 0)
      if (error !== "") return error
      var previous = Model.activeProfile(root.config).pins[match] || {}
      if (!root.saveAppPin(match, match, id, slots, command, previous.name || "", previous.group || 0, true)) {
        return "Cannot save the app pin"
      }
      return match + " opens on workspace " + root.commandLabel(id) +
        (command.trim() === "" ? " with the launcher of the installed app" : " with the saved command")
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
      return target.name + " keeps place " + places.join(", ") + " for " + match
    }

    function capture(workspace: string): string {
      if (!root.editable) return store.lastError || "Wait for the layout update, then retry"
      var id = root.commandWorkspace(workspace)
      if (id === null) return "workspace " + workspace + " is out of range"
      root.captureWorkspace(id)
      return "captured workspace " + root.commandLabel(id)
    }

    function launch(workspace: string): string {
      if (!root.editable) return store.lastError || "Wait for the layout update, then retry"
      var id = root.commandWorkspace(workspace)
      if (id === null) return "workspace " + workspace + " is out of range"
      root.requestLaunch(id, root.followLaunches)
      var out = ["start requested for workspace " + root.commandLabel(id)]
      // These stay shut until the user looks at the text an older release left.
      var review = Model.pinsToReview(root.config, id, root.appCatalog)
      for (var i = 0; i < review.length; i++) {
        out.push("review the launch command of " + review[i].match + ": " + review[i].command)
      }
      return out.join("\n")
    }

    function group(app: string, workspace: string, count: string): string {
      if (!root.editable) return store.lastError || "Wait for the layout update, then retry"
      var match = Model.normalizeAppMatch(app)
      var id = root.commandWorkspace(workspace)
      if (id === null) return "workspace " + workspace + " is out of range"
      var pin = Model.activeProfile(root.config).pins[match] || { slots: [] }
      var error = Model.pinEditorError(root.config, match, app, pin.command || "", pin.slots.join(","), count)
      if (error !== "") return error
      if (!root.saveAppPin(match, match, id, pin.slots.join(","), pin.command || "", pin.name || "", count)) {
        return "Cannot save the app pin"
      }
      if (Number(count) === 0 && !pin.group) sync.ungroup(match, id)
      if (Number(count) === 0) return match + " uses separate windows"
      return match + " opens " + (Number(count) === 1 ? "1 window as a tab" : Number(count) + " windows as tabs")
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
      // A text field gets its keys first, or a letter would move the cursor. A
      // field that is hidden can still have the focus, and it does not count.
      blocked: apps.editing || layoutTitle.renaming || (root.creatingProfile && profileInput.activeFocus)

      onCloseRequested: {
        if (root.menuOpen) root.closeSlotMenu()
        else if (apps.editor.opened) apps.editor.close()
        else if (root.selectedSlot > 0) root.selectedSlot = 0
        else if (root.armedDelete !== "") root.armedDelete = ""
        else if (root.creatingProfile) root.creatingProfile = false
        else root.close()
      }
      onTabRequested: function(direction) { root.switchPanel(direction) }
      onMoveRequested: function(dx, dy) { root.moveCursor(dx, dy) }
      onActivateRequested: root.activateCursor()
      onDeleteRequested: root.deleteAtCursor()

      // The pointer and the keyboard do not both have a highlight. Only a
      // pointer that moves counts, not one that rests on the panel.
      HoverHandler {
        property real lastX: -1
        property real lastY: -1
        onPointChanged: {
          var moved = lastX >= 0 && (point.position.x !== lastX || point.position.y !== lastY)
          lastX = point.position.x
          lastY = point.position.y
          if (moved) root.cursorZone = ""
        }
      }

      PanelMenu {
        id: menu
        anchors.fill: parent
        z: 10
        opened: root.menuOpen
        origin: Qt.point(root.menuX, root.menuY)
        items: root.menuItems
        foreground: root.fg
        accent: root.accent
        onPicked: function(key) { root.runMenu(key) }
        onDismissed: root.closeSlotMenu()
      }

      // The panel is taller than a small screen once a workspace has apps, and
      // KeyboardPanel limits the card to what fits. So the rest has to scroll.
      QQC.ScrollView {
        id: scroller
        anchors.fill: parent
        clip: true
        QQC.ScrollBar.horizontal.policy: QQC.ScrollBar.AlwaysOff
        QQC.ScrollBar.vertical.policy: content.implicitHeight > scroller.height
          ? QQC.ScrollBar.AsNeeded : QQC.ScrollBar.AlwaysOff

        // Only take flicks when there is something to scroll. Otherwise a drag
        // on the canvas moves the whole panel.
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

          // Search results, and the fields of an app, come in below what is on
          // screen. Follow them for as long as the user types there.
          onImplicitHeightChanged: {
            if (apps.editor.opened) root.reveal(apps.editor)
            else if (root.appQuery !== "") root.reveal(apps)
          }

          Item {
            width: parent.width
            height: Math.max(title.implicitHeight, profileButton.implicitHeight)

            Text {
              id: title
              anchors.left: parent.left
              anchors.verticalCenter: parent.verticalCenter
              textFormat: Text.PlainText
              text: "Workspace Layout"
              color: root.fg
              font.family: Style.font.family
              font.pixelSize: Style.font.subtitle
              font.bold: true
            }

            Button {
              id: profileButton
              anchors.right: parent.right
              anchors.verticalCenter: parent.verticalCenter
              foreground: root.fg
              accent: root.accent
              fontSize: Style.font.caption
              horizontalPadding: Style.spacing.lg
              verticalPadding: Style.spacing.xs
              text: "Profile: " + root.activeProfileName + " \u25be"
              tooltipText: "Switch, add or delete a profile"
              hasCursor: root.cursorZone === "profile"
              onClicked: root.openProfileMenu()
              CursorRing {}
            }
          }

          TextField {
            id: profileInput
            width: parent.width
            visible: root.creatingProfile
            maximumLength: 40
            foreground: root.fg
            accent: root.accent
            placeholderText: "Name of the new profile"
            Accessible.name: placeholderText
            onAccepted: root.createProfile(text)
            onVisibleChanged: if (!visible) root.takeKeys()
            Keys.onEscapePressed: root.creatingProfile = false
          }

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

          WorkspaceStrip {
            id: strip
            width: parent.width
            chips: root.stripChips
            selected: root.selectedWorkspace
            focused: root.focusedWorkspaceKey
            foreground: root.fg
            accent: root.accent
            cursorZone: root.cursorZone
            cursorIndex: root.cursorIndex
            // Picking a workspace goes there. A layout is edited by watching the
            // windows move, so they have to be in view.
            onPicked: function(workspace) {
              root.selectWorkspace(workspace)
              if (root.bar) root.bar.run(root.focusCommandFor(workspace))
              root.workspacePinned = false
            }
            onMenuRequested: function(workspace, chip, x, y) {
              root.selectWorkspace(workspace)
              root.openWorkspaceMenu(workspace, chip, x, y)
            }
          }

          // What a pick is for, then the layouts. They come before the canvas,
          // so a pick does not move them away from the pointer.
          Column {
            width: parent.width
            spacing: Style.spacing.md

            Segments {
              id: scopeRow
              width: parent.width
              fill: true
              options: root.scopes
              value: root.assignTarget
              foreground: root.fg
              accent: root.accent
              cursorIndex: root.cursorZone === "scope" ? root.cursorIndex : -1
              onPicked: function(value) { root.pickScope(value) }
            }

            Text {
              width: parent.width
              visible: text !== ""
              textFormat: Text.PlainText
              text: root.scopeNote
              color: Util.alpha(root.fg, 0.6)
              font.family: Style.font.family
              font.pixelSize: Style.font.caption
              wrapMode: Text.WordWrap
            }

            LayoutLibrary {
              id: libraryView
              width: parent.width
              entries: root.library
              current: root.selectedLayoutId
              captureTip: "Make a layout from the open windows of workspace "
                + root.displayWorkspaceLabel(root.selectedWorkspace, false)
              foreground: root.fg
              accent: root.accent
              cursorZone: root.cursorZone
              cursorIndex: root.cursorIndex
              onPicked: function(id) { root.assignLayout(id) }
              onNewRequested: root.newLayout()
              onCaptureRequested: root.captureWorkspace(root.selectedWorkspace)
            }
          }

          Column {
            width: parent.width
            spacing: Style.spacing.sm

            LayoutTitle {
              id: layoutTitle
              width: parent.width
              name: root.titleName
              source: root.titleSource
              editable: root.selectedLayout !== null
              canDelete: root.selectedLayout !== null && root.layouts.length > 1
              armed: root.armedDelete === "layout:" + root.selectedLayoutId
              canInherit: root.canInherit
              foreground: root.fg
              accent: root.accent
              cursorZone: root.cursorZone
              cursorIndex: root.cursorIndex
              onRenamed: function(name) { root.renameLayout(name) }
              onInheritRequested: root.inheritWorkspace(root.selectedWorkspace)
              onDuplicateRequested: root.duplicateLayout()
              onDeleteRequested: {
                if (root.armDelete("layout:" + root.selectedLayoutId)) root.deleteLayout(root.selectedLayoutId)
              }
              onDismissed: root.takeKeys()
            }

            LayoutCanvas {
              id: canvas
              width: parent.width
              height: implicitHeight
              visible: root.selectedLayout !== null
              layout: root.selectedLayout
              windowCount: root.selectedWindowCount
              editable: root.selectedLayout !== null && root.selectedLayout.kind === "ratio"
              selectedSlot: root.selectedSlot
              cursorPlace: root.cursorZone === "places" ? canvas.reading[root.cursorIndex] || 0 : 0
              slotApps: root.slotApps
              slotTabs: root.slotApps.map(function(apps, index) { return Model.placeTabs(root.pinnedHere, index + 1).count })
              foreground: root.fg
              accent: root.accent
              aspect: root.screenAspect

              onWeightsChanged: function(weights) { root.stageWeights(weights) }
              onCellWeightsChanged: function(slot, parts) { root.stageCells(slot, parts) }
              onPieceWeightsChanged: function(slot, part, pieces) { root.stagePieces(slot, part, pieces) }
              onCommitted: root.commitLayout()
              onSlotClicked: function(slot) { root.selectSlot(slot) }
              onSlotMenuRequested: function(slot, x, y) { root.openSlotMenu(slot, x, y) }
              onPlacesSwapped: function(from, to) { root.swapPlaces(from, to) }
              onSplitRequested: function(slot, direction) { root.splitPlace(slot, direction) }
              onPlaceDropped: function(from, to, edge) { root.dropPlace(from, to, edge) }
            }

            Text {
              width: parent.width
              visible: root.selectedLayout !== null
              textFormat: Text.PlainText
              text: {
                if (!root.selectedLayout) return ""
                if (canvas.hint !== "" && !canvas.dragging) return canvas.hint
                if (root.selectedLayout.kind === "tabbed") return "Each window on this workspace is a tab in 1 group"
                var shape = Model.describeLayout(root.selectedLayout)
                if (canvas.dragging) return shape + "  ·  " + canvas.hint
                var windows = root.selectedWindowCount
                return shape + "  ·  " + (windows === 0 ? "no windows" : (windows === 1 ? "1 window" : windows + " windows"))
              }
              color: Util.alpha(root.fg, 0.55)
              font.family: Style.font.family
              font.pixelSize: Style.font.caption
              elide: Text.ElideRight
            }

            // Omarchy or Hyprland tiles here, so there is no shape to edit.
            Rectangle {
              width: parent.width
              height: emptyText.implicitHeight + Style.spacing.xxl * 2
              visible: root.selectedLayout === null
              radius: Style.cornerRadius
              color: Util.alpha(root.fg, 0.04)
              border.width: 1
              border.color: Util.alpha(root.fg, 0.12)

              Text {
                id: emptyText
                anchors.centerIn: parent
                width: parent.width - Style.spacing.xxl * 2
                horizontalAlignment: Text.AlignHCenter
                textFormat: Text.PlainText
                text: root.selectedLayoutId === Model.UNMANAGED
                  ? "Omarchy decides here, and Super + L changes the layout. Pick a layout above to set your own sizes."
                  : "Hyprland has no sizes to set for this layout. Pick a layout after Monocle to set your own."
                color: Util.alpha(root.fg, 0.6)
                font.family: Style.font.family
                font.pixelSize: Style.font.bodySmall
                wrapMode: Text.WordWrap
              }
            }

            ShapeControls {
              id: shapeControls
              width: parent.width
              visible: root.selectedLayout !== null && root.selectedLayout.kind !== "tabbed"
              layout: root.selectedLayout
              windowCount: root.selectedWindowCount
              canKeep: root.canKeepOverflowPlaces
              foreground: root.fg
              accent: root.accent
              cursorZone: root.cursorZone
              cursorIndex: root.cursorIndex
              onColumnsStepped: function(step) { root.stepColumns(step) }
              onRotateRequested: root.toggleOrientation()
              onEvenRequested: root.evenOut()
              onOverflowPicked: function(value) { root.editSelectedLayout(function(layout) { layout.overflow = value }) }
              onUnderfillPicked: function(value) { root.editSelectedLayout(function(layout) { layout.underfill = value }) }
              onKeepRequested: root.keepOverflowPlaces()
            }
          }

          PanelSeparator { foreground: root.fg }

          AppsSection {
            id: apps
            width: parent.width
            config: root.config
            workspaceLabel: root.displayWorkspaceLabel(root.selectedWorkspace, false)
            layoutName: root.selectedLayout ? root.selectedLayout.name : ""
            place: root.selectedSlot
            canCatch: root.selectedLayout !== null
            catching: root.catching
            found: root.appRows
            caught: root.caughtRows
            missing: root.missingApps
            reviews: root.reviewCount
            pinned: root.pinnedHere.length
            tabs: root.placeTabs
            autostart: root.autostartHere
            follow: root.followLaunches
            editor.workspaceDisplay: root.displayWorkspaceLabel(editor.workspace, false)
            foreground: root.fg
            accent: root.accent
            cursorZone: root.cursorZone
            cursorIndex: root.cursorIndex
            onQueryEdited: function(text) { root.appQuery = text }
            onAccepted: root.acceptAppSearch()
            onSearchLeft: function(down) { root.leaveSearch(down) }
            onTargetPicked: function(catching) { root.pinTarget = catching ? "layout" : "workspace" }
            onClaimed: function(match, name) { root.claimApp(match, name) }
            onEditRequested: function(match) { root.editAppPin(match) }
            onReleased: function(match) { root.unpinApp(match) }
            onCatchReleased: function(match) { root.setCatch(root.selectedLayoutId, match, []) }
            onOpenRequested: root.requestLaunch(String(root.selectedWorkspace), root.followLaunches)
            onTabsToggled: root.togglePlaceTabs()
            onAutostartToggled: root.toggleAutostart(root.selectedWorkspace)
            onFollowToggled: root.toggleFollowLaunch()
            onSaved: function(original, match, workspace, slots, command, name, group) {
              root.saveAppPin(original, match, workspace, slots, command, name, group, true)
              root.takeKeys()
            }
            onDismissed: keyCatcher.forceActiveFocus()
          }
        }
      }
    }
  }
}
