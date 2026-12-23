import QtQuick
import Quickshell.Io
import "Model.js" as Model

// A text file that loads only when it has `limit` bytes or fewer. FileView puts
// the whole file into the memory of the shell and has no limit of its own, so
// this asks for the size first. Call load() and not reload().
//
// It loads one time by itself. With `watchChanges`, a change loads it again.
FileView {
  id: root

  property int limit: Model.MAX_FILE_BYTES
  // The file changed while the probe ran, so the size is from before the change.
  property bool probeAgain: false

  // The file stays as it is, and text() still has the content from before.
  signal tooLarge()

  // With `preload`, FileView reads the file as soon as it has a path.
  preload: false
  printErrors: false

  function load() {
    if (sizeProbe.running) {
      probeAgain = true
      return
    }
    probeAgain = false
    sizeProbe.running = true
  }

  // Without `preload`, text() starts the read, and `loaded` comes after it. A
  // missing file has no size, and FileView reports that one with `loadFailed`.
  function sized(exitCode, size) {
    if (probeAgain) {
      load()
      return
    }
    // parseInt gives NaN for a reply without a size, and that is not a small file.
    if (exitCode === 0 && !(parseInt(size, 10) <= limit)) {
      tooLarge()
      return
    }
    reload()
    text()
  }

  readonly property Process sizeProbe: Process {
    command: ["stat", "-Lc", "%s", "--", root.path]
    stdout: StdioCollector { id: sizeReply; waitForEnd: true }
    onExited: function(exitCode, exitStatus) { root.sized(exitCode, sizeReply.text) }
  }

  Component.onCompleted: load()
}
