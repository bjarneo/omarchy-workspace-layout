import QtQuick
import qs.Commons
import qs.Ui
import "Model.js" as Model

// The bar button. Its icon is the layout itself rather than a generic glyph:
// whatever shape the focused workspace is tiling with is drawn at 16px, so the
// bar answers "how is this workspace split?" without being clicked.
BarWidget {
  id: root
  moduleName: "bjarneo.workspace-layout"

  function injectPanel() {
    var target = panelLoader.item
    if (!target) return
    if ("bar" in target) target.bar = root.bar
    if ("settings" in target) target.settings = root.settings
    if ("anchorItem" in target) target.anchorItem = button
    if ("hostWidget" in target) target.hostWidget = root
  }

  readonly property bool opened: panelLoader.item ? panelLoader.item.opened === true : false
  // This monitor's copy of the panel. The copy that answers the command line
  // reads it through the bar's `moduleWidgets` to open the panel on the
  // focused monitor.
  readonly property var panelItem: panelLoader.item
  readonly property var focusedEntry: panelLoader.item ? panelLoader.item.focusedEntry : null
  // Somebody chose a layout for this workspace here. If not, Omarchy decides.
  readonly property bool managing: panelLoader.item ? panelLoader.item.managingFocused === true : false
  readonly property string activeProfileName: panelLoader.item ? panelLoader.item.activeProfileName : ""
  readonly property int focusedWorkspaceId: panelLoader.item ? panelLoader.item.focusedWorkspaceId : 1
  readonly property string focusedWorkspaceLabel: panelLoader.item
    ? panelLoader.item.focusedWorkspaceLabel : String(focusedWorkspaceId)

  // A workspace on a layout of Hyprland still gets a picture, but a faint one.
  readonly property bool ownLayout: focusedEntry !== null && !focusedEntry.builtin
  readonly property var iconLayout: focusedEntry && focusedEntry.thumb
    ? focusedEntry.thumb
    : ({ weights: [50, 50], overflow: "last" })

  function togglePanel() {
    if (panelLoader.item && panelLoader.item.toggle) panelLoader.item.toggle()
  }

  function open() {
    if (panelLoader.item && panelLoader.item.openFromHotkey) panelLoader.item.openFromHotkey()
  }

  function close() {
    if (panelLoader.item && panelLoader.item.close) panelLoader.item.close()
  }

  readonly property bool popoutSwitchClosing: panelLoader.item
    ? panelLoader.item.popoutSwitchClosing === true : false

  function closeForPopoutSwitch() {
    if (panelLoader.item) panelLoader.item.closeForPopoutSwitch()
  }

  implicitWidth: button.implicitWidth
  implicitHeight: button.implicitHeight

  onBarChanged: injectPanel()
  onSettingsChanged: injectPanel()

  // Loaded eagerly, not on first click: the panel owns the config document, and
  // the button's icon is drawn from it.
  Loader {
    id: panelLoader
    active: true
    source: Qt.resolvedUrl("Panel.qml")
    onLoaded: {
      root.injectPanel()
      Qt.callLater(root.injectPanel)
    }
  }

  BarIconButton {
    id: button
    anchors.fill: parent
    bar: root.bar
    tooltipText: {
      var parts = ["Workspace " + root.focusedWorkspaceLabel]
      var entry = root.focusedEntry
      if (entry) parts.push(entry.builtin ? entry.name : entry.name + " · " + Model.describeLayout(entry.thumb))
      parts.push(root.managing ? "profile " + root.activeProfileName : "Omarchy decides")
      return parts.join(" · ")
    }

    iconComponent: Component {
      Item {
        LayoutThumb {
          anchors.centerIn: parent
          width: Math.round(parent.width)
          height: Math.round(parent.width * 0.68)
          layout: root.iconLayout
          stroke: button.foreground
          strength: root.ownLayout ? 1.0 : 0.45
        }
      }
    }

    onPressed: function(mouseButton) {
      if (mouseButton === Qt.LeftButton) root.togglePanel()
    }
  }
}
