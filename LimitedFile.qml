import QtQuick
import Quickshell
import Quickshell.Io
import "Model.js" as Model

// A text file of 1 MiB at most. FileView has no limit, and a size that somebody
// measured before can be old when FileView reads. So FileView never reads here:
// it only watches and writes. One process opens the file one time and stops
// after the limit. See limitedReadArgs.
//
// It loads one time by itself. With `watching`, a change loads it again.
Scope {
  id: root

  property string path: ""
  property bool watching: false

  property bool writing: false
  // Read again when the read or the write that runs now is done.
  property bool again: false
  // The read that runs now started before a write, so its content is old.
  property bool outdated: false

  // The complete content.
  signal loaded(string text)
  // There is no content: "missing", "large" or "unreadable".
  signal failed(string reason)
  signal saved()
  signal saveFailed()

  function load() {
    // A save puts a new file at the path, and this moves the watch to it.
    // Without `preload` it does not read.
    if (watching) watcher.reload()
    again = reader.running || writing
    if (!again) reader.running = true
  }

  // Only a read that ended well counts, and only with a size inside the limit.
  function arrived(exitCode, bytes, text) {
    var old = outdated
    outdated = false
    if (again) {
      if (!writing) load()
    } else if (old) {
      return
    } else if (exitCode !== 0) {
      failed(exitCode === 2 ? "missing" : "unreadable")
    } else if (bytes <= Model.MAX_FILE_BYTES) {
      loaded(text)
    } else {
      failed("large")
    }
  }

  function save(text) {
    if (!Model.fitsOnDisk(text)) {
      saveFailed()
      return
    }
    // FileView skips a text that equals the last one it wrote, also when
    // somebody else changed the file since. Without a path it forgets that text.
    // It also waits here for a write that still runs.
    writer.path = ""
    writer.path = path
    writing = true
    outdated = reader.running
    writer.setText(text)
  }

  function written(done) {
    writing = false
    if (!done) {
      // The caller still has the newer text, so the old file does not count.
      again = false
      saveFailed()
      return
    }
    saved()
    if (again) load()
  }

  FileView {
    id: watcher
    path: root.watching ? root.path : ""
    preload: false
    watchChanges: root.watching
    printErrors: false
    onFileChanged: root.load()
  }

  FileView {
    id: writer
    preload: false
    atomicWrites: true
    printErrors: false
    onSaved: root.written(true)
    onSaveFailed: root.written(false)
  }

  Process {
    id: reader
    command: Model.limitedReadArgs(root.path)
    stdout: StdioCollector { id: content; waitForEnd: true }
    // The code of a process that a signal ended says nothing about the file.
    onExited: function(exitCode, exitStatus) {
      root.arrived(exitStatus === 0 ? exitCode : 1, content.data.byteLength, content.text)
    }
  }

  Component.onCompleted: load()
}
