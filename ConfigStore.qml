import QtQuick
import Quickshell
import Quickshell.Io
import "Model.js" as Model

// The layouts-and-profiles document, on disk and in memory.
//
// Lives at ~/.config/omarchy/workspace-layout.json: plain JSON the user can
// read, diff, and keep in their dotfiles. Every read goes through
// Model.normalizeConfig, so a hand-edit that gets something wrong is repaired
// rather than refused — there is no state in which this plugin has no layouts.
Item {
  id: root

  readonly property string home: Quickshell.env("HOME")
  readonly property string configDir: Quickshell.env("XDG_CONFIG_HOME") || (home + "/.config")
  readonly property string path: configDir + "/omarchy/workspace-layout.json"

  property var config: Model.defaultConfig()
  property bool ready: false
  // The file on the disk has content that the plugin could not read. It can be a
  // hand edit with a typing error, so nothing writes over it.
  property bool unread: false
  property bool fromDisk: false
  property string lastError: ""
  property int missingReads: 0
  property int saveTries: 0
  property bool retryRead: false
  property string sourceToken: "missing"

  // Bumped on every load and every save, so consumers can react to "the
  // document changed" without deep-comparing it.
  property int revision: 0

  signal loaded(bool existed)

  function apply(document) {
    config = Model.normalizeConfig(document)
    revision++
  }

  // Persist and adopt in one step. Writes the normalized form, so what lands on
  // disk is exactly what the plugin is running. A document that the plugin could
  // not read again changes nothing.
  function save(document) {
    if (!ready || unread) return false
    if (!Model.fitsOnDisk(Model.documentText(Model.normalizeConfig(document)))) {
      lastError = "The change is not saved, because the layout config can have 1 MiB at most: " + path
      return false
    }
    apply(document)
    saveTries = 0
    write()
    return true
  }

  function write() {
    var text = Model.documentText(config)
    sourceToken = Model.contentToken(text)
    file.setText(text)
  }

  // Hyprland gets nothing that is not on the disk. So one failed write would
  // also hold back each later change.
  function saveFailed() {
    lastError = "Cannot save the layout config: " + path
    if (saveTries < 5) saveRetry.restart()
  }

  // Edit through a callback that mutates a private copy. Saves callers from
  // hand-rolling a deep clone every time they change one weight.
  function mutate(change) {
    if (!ready || unread) return false
    var draft = JSON.parse(JSON.stringify(config))
    change(draft)
    return save(draft)
  }

  // The in-memory equivalent of mutate(), for a drag in flight: the document
  // updates and the canvas follows, but nothing is written until release.
  function stage(change) {
    if (!ready || unread) return false
    var draft = JSON.parse(JSON.stringify(config))
    change(draft)
    apply(draft)
    return true
  }

  function adopt(text) {
    try {
      var document = JSON.parse(text)
      if (!document || typeof document !== "object" || document instanceof Array) {
        throw new Error("The config must contain a JSON object")
      }
      var token = Model.contentToken(text)
      // The watcher also reports each save of this copy. The document in memory
      // is that one, or a drag moved on from it, so it stays.
      var own = ready && token === sourceToken
      fromDisk = true
      saveRetry.stop()
      sourceToken = token
      missingReads = 0
      lastError = ""
      retryRead = false
      unread = false
      ready = true
      if (own) revision++
      else apply(document)
      loaded(true)
    } catch (error) {
      keepFile("Cannot read the layout config. Correct the JSON in " + path)
      console.warn("workspace-layout:", lastError, error)
    }
  }

  // The last good document stays in use, and the file stays as it is.
  function keepFile(message) {
    unread = true
    retryRead = true
    saveRetry.stop()
    lastError = message
  }

  // Without a file there is nothing to keep, so the next edit makes a new one.
  function readFailed(error) {
    if (error !== FileViewError.FileNotFound) {
      keepFile("Cannot read the layout config: " + path)
      return
    }
    unread = false
    retryRead = true
    lastError = "The layout config is missing: " + path
  }

  function finishPresence(exitCode, exitStatus) {
    if (ready) return
    if (exitStatus !== 0 || exitCode !== 0) {
      missingReads = 0
      if (exitCode === 1 && retryRead) {
        retryRead = false
        file.load()
      }
      return
    }
    missingReads++
    if (missingReads < 2) return
    lastError = ""
    retryRead = false
    ready = true
    revision++
    loaded(false)
  }

  LimitedFile {
    id: file
    path: root.path
    watchChanges: true
    atomicWrites: true

    onLoaded: root.adopt(text())

    onLoadFailed: function(error) { root.readFailed(error) }
    onTooLarge: root.keepFile("The layout config has more than 1 MiB, so the plugin does not read it: " + path)
    onSaveFailed: root.saveFailed()
    onSaved: root.lastError = ""

    // text() is stale inside the change signal, so re-read and let onLoaded
    // parse fresh content. This is the path a hand-edit arrives on.
    onFileChanged: load()
  }

  Timer {
    id: saveRetry
    interval: 300
    onTriggered: {
      root.saveTries++
      root.write()
    }
  }

  // FileView can remain silent for a missing path. Confirm absence twice.
  // An existing file, a broken symlink, and an inaccessible parent are not first runs.
  Process {
    id: presenceProbe
    command: ["sh", "-c",
      "if [ -e \"$1\" ] || [ -L \"$1\" ]; then exit 1; fi; " +
      "p=${1%/*}; while [ ! -e \"$p\" ] && [ \"$p\" != / ]; do p=${p%/*}; done; " +
      "[ -d \"$p\" ] && [ -r \"$p\" ] && [ -x \"$p\" ] || exit 2; exit 0",
      "workspace-layout-config", root.path]
    onExited: function(exitCode, exitStatus) { root.finishPresence(exitCode, exitStatus) }
  }

  Timer {
    interval: 500
    running: !root.ready || root.retryRead
    repeat: true
    onTriggered: {
      if (root.ready && root.retryRead) {
        root.retryRead = false
        file.load()
      }
      else if (!root.ready && !presenceProbe.running) presenceProbe.running = true
    }
  }
}
