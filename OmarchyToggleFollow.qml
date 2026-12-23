import QtQuick
import Quickshell
import Quickshell.Io
import "Model.js" as Model

// Notice Omarchy's Super+L, which keeps the layout of each workspace in a file.
// The key and the files belong to Omarchy: this only says when to let go of a
// workspace, and deletes a file that a pick in the panel made wrong.
Item {
  id: root

  property var config: null
  property var workspaceMonitors: ({})

  // Watch the folder. True in one copy per shell process.
  property bool watching: false
  // Read the files. False while the workspaces are unknown or trade numbers.
  property bool active: false

  property var snapshot: null
  property var pendingForget: ({})
  property var scanForget: ({})
  property bool scanAgain: false
  property int watchStarts: 0

  // Save this document.
  signal followed(var document)
  // Look at the live layouts. A press can change one and leave no file.
  signal pressed()

  readonly property string home: Quickshell.env("HOME")
  readonly property string stateHome: Quickshell.env("XDG_STATE_HOME") || (home + "/.local/state")
  readonly property string dir: stateHome + "/omarchy/workspace-layouts"
  // Omarchy writes this file each time it tells the user about a new layout.
  readonly property string noticeName: "workspace-layout-notification"

  function scan() {
    if (!active || !config) return
    if (scanProcess.running) {
      scanAgain = true
      return
    }
    scanAgain = false
    scanForget = pendingForget
    pendingForget = ({})
    scanProcess.command = Model.omarchyToggleScanArgs(dir, scanForget)
    scanProcess.running = true
  }

  function ingest(text) {
    var previous = snapshot
    snapshot = Model.parseOmarchyToggleSnapshot(text)
    var next = Model.followOmarchyToggles(config, previous, snapshot, workspaceMonitors)
    if (next) followed(next)
  }

  // Delete the files of these workspaces. A file that changed since the last
  // read holds a new choice, so it stays.
  function forget(ids) {
    var wanted = Object.assign({}, pendingForget)
    var found = false
    for (var i = 0; i < ids.length; i++) {
      var key = Model.normalizeWorkspaceId(ids[i])
      if (key === null || !snapshot || !snapshot[key]) continue
      wanted[key] = snapshot[key].stamp
      found = true
    }
    if (!found) return
    pendingForget = wanted
    scanTimer.restart()
  }

  // Omarchy reads its file to know which layout the next press starts from. So
  // a file goes when the document has another layout for the workspace.
  function prune() {
    if (active && snapshot) forget(Model.staleOmarchyToggles(config, snapshot, workspaceMonitors))
  }

  function watched(line) {
    watchStarts = 0
    // inotifywait does not end when its folder goes away, and it reports
    // nothing after that. The watch timer makes the folder and starts again.
    if (line.indexOf("DELETE_SELF") === 0) {
      watchProcess.running = false
      return
    }
    var name = line.slice(line.indexOf(" ") + 1)
    var file = /^\d+\.lua$/.test(name)
    if (file) scanTimer.restart()
    if (file || name === noticeName) pressed()
  }

  onActiveChanged: if (active) scanTimer.restart()
  onWatchingChanged: {
    if (watching) startTimer.restart()
    else watchProcess.running = false
  }

  // A copy can lead for a moment while the shell takes the others down. The
  // delay keeps that copy from starting anything.
  Timer {
    id: startTimer
    interval: 100
    onTriggered: if (root.watching && !watchProcess.running) ensureDir.running = true
  }

  Process {
    id: ensureDir
    command: ["mkdir", "-p", root.dir]
    onExited: {
      if (root.watching && root.watchStarts < 5) {
        root.watchStarts++
        watchProcess.running = true
      }
      // Nobody watched until now.
      scanTimer.restart()
      root.pressed()
    }
  }

  Process {
    id: watchProcess
    // The kernel ends it with the shell. Without that, each restart of the shell
    // leaves one behind for good.
    command: ["setpriv", "--pdeathsig", "TERM", "inotifywait", "-m", "-q", "-e", "close_write", "-e", "moved_to",
      "-e", "delete", "-e", "delete_self", "--format", "%e %f", root.dir, root.stateHome + "/omarchy"]
    stdout: SplitParser {
      onRead: function(line) { root.watched(String(line)) }
    }
  }

  // inotifywait comes with Omarchy. If it does not run, read the folder on a
  // timer instead, and stop the attempts to start it after 5 of them.
  Timer {
    interval: 3000
    repeat: true
    running: root.watching && !watchProcess.running
    onTriggered: ensureDir.running = true
  }

  // The command limits what it reads and prints. See omarchyToggleScanArgs.
  Process {
    id: scanProcess
    stdout: StdioCollector { id: scanReply; waitForEnd: true }
    onExited: function(exitCode, exitStatus) {
      if (exitCode === 0 && exitStatus === 0 && root.active && root.config) root.ingest(scanReply.text)
      else root.pendingForget = Object.assign({}, root.scanForget, root.pendingForget)
      if (root.scanAgain) scanTimer.restart()
    }
  }

  Timer {
    id: scanTimer
    interval: 80
    onTriggered: root.scan()
  }
}
