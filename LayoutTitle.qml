import QtQuick
import qs.Commons
import qs.Commons as Commons
import qs.Ui

// The name of the layout on the canvas, where it comes from, and what to do
// with it as a whole. A layout of Omarchy or Hyprland has a name only.
Item {
  id: root

  property string name: ""
  property string source: ""
  property bool editable: false
  property bool canDelete: false
  // The first press on the delete button arms it. The second one deletes.
  property bool armed: false
  property bool canInherit: false
  property color foreground: Commons.Color.popups.text
  property color accent: Commons.Color.accent

  signal renamed(string name)
  signal inheritRequested()
  signal duplicateRequested()
  signal deleteRequested()
  // The text field gave the keyboard back.
  signal dismissed()

  property string cursorZone: ""
  property int cursorIndex: -1
  readonly property var zones: [{ key: "title", count: actions.length, columns: actions.length }]
  function itemAt(zone, index) { return repeater.itemAt(index) }
  function activate(zone, index) { if (actions[index]) run(actions[index].key) }

  property bool renaming: false
  readonly property var actions: {
    var out = []
    if (canInherit) out.push({ key: "inherit", icon: "󰕌", tip: "Use the default again" })
    if (editable) {
      out.push({ key: "rename", icon: "󰏫", tip: "Rename this layout" })
      out.push({ key: "duplicate", icon: "󰆏", tip: "Make a copy of this layout" })
    }
    if (canDelete) out.push({ key: "delete", icon: "󰩹", tip: armed ? "Press again to delete " + name : "Delete this layout" })
    return out
  }

  function run(key) {
    if (key === "inherit") inheritRequested()
    else if (key === "duplicate") duplicateRequested()
    else if (key === "delete") deleteRequested()
    else if (key === "rename") {
      nameInput.text = name
      renaming = true
      nameInput.forceActiveFocus()
      nameInput.selectAll()
    }
  }

  onRenamingChanged: if (!renaming) dismissed()
  // Another layout is on the canvas now, or this one has its new name.
  onNameChanged: renaming = false

  implicitHeight: Style.space(26)

  Row {
    id: words
    anchors.left: parent.left
    anchors.verticalCenter: parent.verticalCenter
    width: parent.width - buttons.width - Style.spacing.lg
    spacing: Style.spacing.lg
    visible: !root.renaming

    Text {
      id: nameText
      anchors.baseline: parent.bottom
      anchors.baselineOffset: -Style.spacing.xs
      width: Math.min(implicitWidth, words.width)
      textFormat: Text.PlainText
      text: root.name
      color: root.foreground
      font.family: Style.font.family
      font.pixelSize: Style.font.body
      font.bold: true
      elide: Text.ElideRight
    }

    Text {
      anchors.baseline: parent.bottom
      anchors.baselineOffset: -Style.spacing.xs
      width: Math.max(0, words.width - nameText.width - words.spacing)
      textFormat: Text.PlainText
      text: root.armed ? "Press delete again to delete it" : root.source
      color: root.armed ? Commons.Color.urgent : Util.alpha(root.foreground, 0.55)
      font.family: Style.font.family
      font.pixelSize: Style.font.caption
      elide: Text.ElideRight
    }
  }

  TextField {
    id: nameInput
    anchors.left: parent.left
    anchors.verticalCenter: parent.verticalCenter
    width: parent.width - buttons.width - Style.spacing.lg
    height: parent.height
    visible: root.renaming
    verticalPadding: 0
    maximumLength: 40
    foreground: root.foreground
    accent: root.accent
    placeholderText: "Layout name"
    Accessible.name: "Layout name"
    onAccepted: {
      root.renamed(text)
      root.renaming = false
    }
    onActiveFocusChanged: if (!activeFocus) root.renaming = false
    Keys.onEscapePressed: root.renaming = false
  }

  Row {
    id: buttons
    anchors.right: parent.right
    anchors.verticalCenter: parent.verticalCenter
    spacing: Style.spacing.xs

    Repeater {
      id: repeater
      model: root.actions.length

      PanelActionButton {
        required property int index

        readonly property var action: root.actions[index] || ({ key: "", icon: "", tip: "" })

        foreground: action.key === "delete" && root.armed ? Commons.Color.urgent : root.foreground
        hoverColor: action.key === "delete" ? Commons.Color.urgent : root.foreground
        iconText: action.icon
        tooltipText: action.tip
        hasCursor: root.cursorZone === "title" && root.cursorIndex === index
        onClicked: root.run(action.key)
        CursorRing {}
      }
    }
  }
}
