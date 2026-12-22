import QtQuick
import "Model.js" as Model

// Keep the layouts applied without the panel.
//
// The shell mounts this beside the bar widget. It also mounts this alone, for a
// setup with "bjarneo.workspace-layout" in the `plugins[]` list of shell.json
// and no widget in the bar. The layouts then follow
// ~/.config/omarchy/workspace-layout.json.
//
// There is one service and it stays when a monitor goes away, so it leads the
// other copies. Shared.js explains that.
Item {
  ConfigStore {
    id: store
    onRevisionChanged: sync.refresh()
  }

  HyprlandSync {
    id: sync
    rank: 0
    config: store.config
    active: store.ready
    sourceToken: store.sourceToken
    onFollowed: function(document) { store.save(document) }
    onWorkspacesRenamed: function(renames) {
      var next = leads ? Model.renamedWorkspaces(store.config, renames) : null
      if (next) store.save(next)
    }
  }
}
