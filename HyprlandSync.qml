import QtQuick
import Quickshell
import Quickshell.Io
import Quickshell.Hyprland
import "Model.js" as Model
import "Shared.js" as Shared

// Everything this plugin asks of Hyprland. Full syncs, one-shot actions, and
// swaps run in order. Preview has a separate latest-wins queue.
//
// `sync` applies the document now, for an action in this copy. `refresh` is for
// everything else, and only the copy that leads answers it. See Shared.js.
Item {
  id: root

  property var config: null
  property bool active: true
  property string sourceToken: ""
  property int rank: 1
  property bool leads: false

  readonly property string home: Quickshell.env("HOME")
  readonly property string configDir: Quickshell.env("XDG_CONFIG_HOME") || (home + "/.config")
  readonly property string stateHome: Quickshell.env("XDG_STATE_HOME") || (home + "/.local/state")
  readonly property string luaPath: configDir + "/hypr/omarchy-workspace-layout.lua"
  readonly property string hyprlandLuaPath: configDir + "/hypr/hyprland.lua"
  readonly property string documentPath: configDir + "/omarchy/workspace-layout.json"
  readonly property string monitorBlocksPath: stateHome + "/omarchy/monitors/workspaces"

  property var monitorBlocks: ({})
  property bool monitorBlocksLoaded: false

  property string lastError: ""
  property bool applied: false
  property bool workspacesReady: false
  property var live: ({ monitors: ({}), layouts: ({}) })
  readonly property var liveWorkspaceMonitors: Model.mergeMonitorBlockOwners(live.monitors, monitorBlocks)
  readonly property var liveWorkspaceLayouts: live.layouts
  property bool syncWanted: false
  property bool syncForced: false
  property int retryDelay: 1000
  // An open panel holds the keyboard while `busy` is true. See holdTimer.
  property bool holdsKeyboard: false
  property string pendingSync: ""
  property string currentSync: ""
  property string pendingToken: ""
  property string currentToken: ""
  property var currentReleases: []
  property var pendingGathers: []
  property string pendingPreview: ""

  // A command runs that can change the windows. The preview of a drag keeps the
  // layout, so it does not count.
  readonly property bool busy: workspaceRead.running || holdTimer.running || syncProcess.running
    || gatherProcess.running || swapProcess.running

  property bool swapping: false
  property bool swapInFlight: false
  property string pendingSwap: ""
  property string swapFrom: ""
  property string swapTo: ""
  property string swapProfile: ""

  // Save this document: somebody else took a workspace, with Super+L for
  // example, so the plugin lets go of it.
  signal followed(var document)
  signal workspacesRenamed(var renames)
  // Hyprland runs new rules, or a command moved a window.
  signal ran()
  signal swapped(string from, string to, string profile)
  signal swapFailed(string from, string to, string message)

  Component.onCompleted: Shared.join(root)
  Component.onDestruction: Shared.leave(root)
  onActiveChanged: refresh()
  onLeadsChanged: {
    if (!leads) return
    hyprlandLuaFile.load()
    refresh()
  }

  function sync() {
    retryDelay = 1000
    request(true)
  }

  function refresh() {
    if (leads) refreshTimer.restart()
  }

  function request(forced) {
    if (!active || !config) return
    syncWanted = true
    if (forced) syncForced = true
    pendingSync = ""
    drive()
  }

  // The answers that the copies share, through Shared.tell.
  function adoptLive(reply) {
    live = reply
    workspacesReady = true
  }

  function adoptResult(message) {
    lastError = message
    if (message === "") applied = true
  }

  function adoptRenames(renames) {
    workspacesRenamed(renames)
  }

  function abortPendingSwap(message) {
    if (!swapping || swapInFlight) return
    pendingSwap = ""
    swapping = false
    Shared.endSwap()
    swapFailed(swapFrom, swapTo, message)
  }

  // False when this reply led to a new document. The sync then starts again as
  // soon as that document is on the disk.
  function acceptWorkspaces(text) {
    var workspaces = JSON.parse(text)
    if (!(workspaces instanceof Array)) throw new Error("Invalid workspace reply")
    var reply = Model.workspaceSnapshot(workspaces)
    var renames = Model.workspaceRenames(Shared.state.names, reply.names)
    if (Model.uniqueWorkspaceNames(reply.names)) Shared.state.names = reply.names
    Shared.state.live = reply
    Shared.tell("adoptLive", reply)
    var before = config
    if (Object.keys(renames).length > 0) Shared.tell("adoptRenames", renames)
    if (Shared.state.applied !== "") {
      var seen = Model.followLiveLayouts(config, reply, Shared.state.seen)
      Shared.state.seen = seen
      if (seen.document) letGo(seen.document)
      else if (Object.keys(seen.suspects).length > 0) Shared.refresh()
    }
    if (config !== before) {
      syncWanted = true
      retryTimer.interval = 60
      retryTimer.restart()
      return false
    }
    if (syncWanted) return true
    var lua = Model.generateLua(config, reply.ids, reply.monitors, monitorBlocks)
    if (!syncForced && lua === Shared.state.applied && Object.keys(Shared.state.released).length === 0) {
      settle()
      return true
    }
    syncForced = false
    pendingSync = lua
    pendingToken = sourceToken
    return true
  }

  // Somebody else took a workspace, so the document lets go of it. Hyprland
  // hears of that with the next sync, whichever copy runs it.
  function letGo(document) {
    var ids = Model.releasedWorkspaces(config, document, liveWorkspaceMonitors)
    for (var i = 0; i < ids.length; i++) Shared.state.released[ids[i]] = true
    followed(document)
  }

  // Something other than a full sync is about to change the rules.
  function forgetApplied() {
    Shared.state.applied = ""
    Shared.state.seen = null
  }

  // Hyprland runs what the document says.
  function settle() {
    retryDelay = 1000
    Shared.tell("adoptResult", "")
  }

  // Hyprland answered a command, from this copy or from another one. With new
  // rules, the document decides about the workspaces it names.
  function noteRun(rules) {
    if (rules && leads) toggles.prune()
    ran()
  }

  function syncFailed(message) {
    // Another copy saved the document a moment ago, and the next try has it. So
    // this failure is only news when it stays.
    if (message.indexOf(Model.CONFIG_CHANGED) === -1 || retryDelay > 2000) Shared.tell("adoptResult", message)
    abortPendingSwap(message)
    syncWanted = true
    retryTimer.interval = retryDelay
    retryDelay = Math.min(30000, retryDelay * 2)
    retryTimer.restart()
  }

  // Each full sync reads the real monitor map. QML's cache can lag behind a workspace swap.
  // Wait for the initial monitor-blocks read so the first sync sees per-monitor ownership.
  function drive() {
    if (!active || !config || !monitorBlocksLoaded || swapInFlight || workspaceRead.running || holdTimer.running
      || syncProcess.running || gatherProcess.running || previewProcess.running) return
    if (Shared.state.swapper && Shared.state.swapper !== root) return
    if (syncWanted) {
      syncWanted = false
      workspaceRead.running = true
      if (holdsKeyboard) holdTimer.restart()
    } else if (pendingSync !== "") {
      currentSync = pendingSync
      currentToken = pendingToken
      currentReleases = Object.keys(Shared.state.released)
      pendingSync = ""
      forgetApplied()
      syncProcess.command = Model.hyprctlEvalArgs(
        Model.guardConfigLua(Model.letGoLua(currentReleases) + currentSync, documentPath, currentToken))
      syncProcess.running = true
    } else if (pendingGathers.length > 0) {
      var next = pendingGathers[0]
      pendingGathers = pendingGathers.slice(1)
      gatherProcess.command = Model.hyprctlEvalArgs(next)
      gatherProcess.running = true
    } else if (pendingSwap !== "") {
      swapProcess.command = Model.hyprctlEvalArgs(pendingSwap)
      pendingSwap = ""
      swapInFlight = true
      workspacesReady = false
      forgetApplied()
      swapProcess.running = true
    }
  }

  // Hyprland knows that the panel holds the keyboard after the next frame of the
  // panel. Rules that arrive before that frame send a key to a window. A slow
  // frame has the time of 3.
  Timer {
    id: holdTimer
    interval: 50
    onTriggered: root.drive()
  }

  Process {
    id: workspaceRead
    command: Model.hyprctlReadArgs(["workspaces"])
    stdout: StdioCollector { id: workspaceReply; waitForEnd: true }
    onExited: function(exitCode, exitStatus) {
      try {
        if (exitCode !== 0 || exitStatus !== 0) throw new Error("hyprctl exits " + exitCode)
        if (root.acceptWorkspaces(workspaceReply.text)) root.drive()
      } catch (error) {
        root.syncFailed("Cannot read Hyprland workspaces: " + error)
      }
    }
  }

  Process {
    id: syncProcess
    stdout: StdioCollector { id: syncReply; waitForEnd: true }
    stderr: StdioCollector { id: syncError; waitForEnd: true }
    onExited: function(exitCode, exitStatus) {
      if (exitCode !== 0 || exitStatus !== 0) {
        root.syncFailed(root.processError(syncReply.text || syncError.text, exitCode))
        return
      }
      Shared.state.applied = root.currentSync
      root.currentReleases.forEach(function(id) { delete Shared.state.released[id] })
      if (root.currentSync !== Shared.state.written) {
        Shared.state.written = root.currentSync
        luaFile.setText(root.currentSync)
      }
      root.settle()
      Shared.tell("noteRun", true)
      // Read once more, so that each copy knows the layouts that run now.
      root.request(false)
    }
  }

  function processError(reply, exitCode) {
    var message = String(reply || "").trim().replace(/^error:\s*/, "")
    return message || "hyprctl exits " + exitCode
  }

  Timer {
    id: retryTimer
    onTriggered: root.drive()
  }

  function preview(layout) {
    if (!active || swapping || !layout) return
    forgetApplied()
    pendingPreview = Model.livePreviewLua(layout)
    flushPreview()
  }

  function flushPreview() {
    if (!active || swapping || previewProcess.running || pendingPreview === "") return
    previewProcess.command = Model.hyprctlEvalArgs(pendingPreview)
    pendingPreview = ""
    previewProcess.running = true
  }

  Process {
    id: previewProcess
    onExited: {
      root.flushPreview()
      root.drive()
    }
  }

  function gather(match, workspaceId) {
    if (!active || swapping) return
    var lua = Model.gatherAppLua(match, workspaceId)
    if (lua === "") return
    pendingGathers = pendingGathers.concat([lua])
    drive()
  }

  // Two windows trade places on the workspace. Nothing in the document changes.
  function swapWindows(workspaceId, from, to) {
    if (!active || swapping) return
    var lua = Model.swapWindowsLua(workspaceId, from, to)
    if (lua === "") return
    pendingGathers = pendingGathers.concat([lua])
    drive()
  }

  // Runs after the sync that brings a captured layout.
  function arrangeWindows(workspaceId, addresses) {
    if (!active || swapping) return
    var lua = Model.arrangeWindowsLua(workspaceId, addresses)
    if (lua === "") return
    pendingGathers = pendingGathers.concat([lua])
    drive()
  }

  function launch(command, workspaceId, follow) {
    if (!active || swapping) return
    var lua = Model.launchAppLua(command, workspaceId, follow)
    if (lua === "") return
    pendingGathers = pendingGathers.concat([lua])
    drive()
  }

  function ungroup(match, workspaceId) {
    if (!active || swapping) return
    var lua = Model.ungroupAppLua(match, workspaceId)
    if (lua === "") return
    pendingGathers = pendingGathers.concat([lua])
    drive()
  }

  Process {
    id: gatherProcess
    stdout: StdioCollector { id: gatherReply; waitForEnd: true }
    onExited: function(exitCode, exitStatus) {
      if (exitCode !== 0 || exitStatus !== 0) root.lastError = root.processError(gatherReply.text, exitCode)
      Shared.tell("noteRun", false)
      root.drive()
    }
  }

  function swap(from, to) {
    var lua = Model.swapWorkspacesLua(from, to)
    if (!active || lua === "" || swapping || Shared.state.swapper) return false
    Shared.state.swapper = root
    swapFrom = String(from)
    swapTo = String(to)
    swapProfile = Model.activeProfile(config).name
    pendingSwap = Model.guardConfigLua(lua, documentPath, sourceToken)
    pendingPreview = ""
    swapping = true
    drive()
    return true
  }

  Process {
    id: swapProcess
    stdout: StdioCollector { id: swapReply; waitForEnd: true }
    onExited: function(exitCode, exitStatus) {
      if (exitCode === 0 && exitStatus === 0) {
        root.swapped(root.swapFrom, root.swapTo, root.swapProfile)
      } else {
        root.lastError = root.processError(swapReply.text, exitCode)
        root.swapFailed(root.swapFrom, root.swapTo, root.lastError)
      }
      root.swapping = false
      root.swapInFlight = false
      root.sync()
      Shared.endSwap()
    }
  }

  function forgetBlocks() {
    var hadBlocks = Object.keys(monitorBlocks).length > 0
    monitorBlocks = ({})
    var first = !monitorBlocksLoaded
    monitorBlocksLoaded = true
    if (first) drive()
    else if (hadBlocks) refresh()
  }

  LimitedFile {
    id: monitorBlocksFile
    path: root.monitorBlocksPath
    watchChanges: true
    onFileChanged: load()
    onLoaded: {
      root.monitorBlocks = Model.parseMonitorBlocks(text())
      var first = !root.monitorBlocksLoaded
      root.monitorBlocksLoaded = true
      if (first) root.drive()
      else root.refresh()
    }
    onLoadFailed: root.forgetBlocks()
    onTooLarge: root.forgetBlocks()
  }

  // Without a read, `written` stays null, and the next sync writes the file.
  LimitedFile {
    id: luaFile
    path: root.luaPath
    atomicWrites: true
    watchChanges: false
    onLoaded: if (Shared.state.written === null) Shared.state.written = text()
    onSaveFailed: {
      Shared.state.written = ""
      Shared.tell("adoptResult", "Cannot save the generated layouts: " + root.luaPath)
    }
  }

  // The line in the user's config that loads the generated file.
  LimitedFile {
    id: hyprlandLuaFile
    path: root.hyprlandLuaPath
    atomicWrites: true
    watchChanges: false
    onLoaded: {
      var current = text()
      if (root.leads && Model.needsLoader(current)) setText(Model.withLoader(current))
    }
    onSaveFailed: Shared.tell("adoptResult", "Cannot install the layout loader: " + root.hyprlandLuaPath)
    onTooLarge: if (root.leads) Shared.tell("adoptResult", "Cannot install the layout loader, because the file has more than 1 MiB: " + root.hyprlandLuaPath)
  }

  OmarchyToggleFollow {
    id: toggles
    config: root.config
    workspaceMonitors: root.liveWorkspaceMonitors
    watching: root.leads
    active: root.leads && root.active && root.workspacesReady && !root.swapping
    onFollowed: function(document) { root.letGo(document) }
    onPressed: root.refresh()
  }

  // Two workspaces traded numbers, and Omarchy's files are keyed by number.
  function forgetToggles(ids) {
    if (leads) toggles.forget(ids)
  }

  Connections {
    target: Hyprland
    enabled: root.leads
    function onRawEvent(event) {
      // Hyprland can give the id of a destroyed workspace to a new one.
      if (event.name === "destroyworkspacev2" && Shared.state.names) {
        delete Shared.state.names[String(event.data).split(",")[0]]
      }
      if (event.name === "changeworkspaceid" || event.name === "moveworkspacev2") {
        Hyprland.refreshMonitors()
        Hyprland.refreshWorkspaces()
      }
      // A reload runs the generated file again, which can be older than the
      // document or gone.
      if (event.name === "configreloaded") {
        root.forgetApplied()
        Shared.state.written = null
        luaFile.load()
      }
      if (["configreloaded", "renameworkspace", "createworkspacev2", "destroyworkspacev2",
        "moveworkspacev2", "changeworkspaceid", "monitoraddedv2", "monitorremoved"].indexOf(event.name) !== -1) {
        root.refresh()
      }
    }
  }

  // One edit saves a file, and a workspace that moves makes 3 events. A short
  // wait makes one round trip of them.
  Timer {
    id: refreshTimer
    interval: 180
    onTriggered: root.request(false)
  }
}
