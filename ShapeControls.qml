import QtQuick
import qs.Commons
import qs.Commons as Commons
import qs.Ui
import "Model.js" as Model

// The number of columns, the direction, and what happens when there are more or
// fewer windows than places.
Column {
  id: root

  property var layout: null
  property int windowCount: 0
  // More windows are open than the layout has places.
  property bool canKeep: false
  property color foreground: Commons.Color.popups.text
  property color accent: Commons.Color.accent

  // -1 for one column less, 1 for one more.
  signal columnsStepped(int step)
  signal rotateRequested()
  signal evenRequested()
  signal overflowPicked(string value)
  signal underfillPicked(string value)
  signal keepRequested()

  readonly property var spec: Model.normalizeLayout(layout)
  readonly property bool ratio: spec.kind === "ratio"
  readonly property bool grid: spec.kind === "grid"
  // One tab group with all windows has no shape to change.
  readonly property bool tabbed: spec.kind === "tabbed"
  readonly property bool inRows: spec.orientation === "rows"
  // A split place has no sensible way to grow: it is not clear which half takes
  // the space of a missing window. So the choice is there for whole places only.
  readonly property bool canFill: ratio && Model.totalCells(spec.cells) === spec.weights.length

  property string cursorZone: ""
  property int cursorIndex: -1
  readonly property var zones: [
    { key: "shape", count: tabbed ? 0 : (grid ? 2 : 4), columns: 4 },
    { key: "more", count: ratio ? overflow.options.length : 0, columns: 3 },
    { key: "fewer", count: canFill ? underfill.options.length : 0, columns: 2 },
    { key: "keep", count: canKeep ? 1 : 0, columns: 1 }
  ]
  function itemAt(zone, index) {
    if (zone === "more") return overflow.itemAt(index)
    if (zone === "fewer") return underfill.itemAt(index)
    return zone === "keep" ? keep : [less, more, rotate, even][index]
  }
  function activate(zone, index) {
    if (zone === "more") overflowPicked(overflow.options[index].value)
    else if (zone === "fewer") underfillPicked(underfill.options[index].value)
    else if (zone === "keep") keepRequested()
    else if (index < 2) step(index === 0 ? -1 : 1)
    else if (index === 2) rotateRequested()
    else evenRequested()
  }

  function canStep(by) {
    if (grid) return by < 0 ? spec.gridColumns > 0 : spec.gridColumns < Model.MAX_SLOTS
    return by < 0 ? spec.weights.length > 1
      : spec.weights.length < Model.MAX_SLOTS && Model.totalCells(spec.cells) < Model.MAX_SLOTS
  }
  function step(by) { if (canStep(by)) columnsStepped(by) }

  spacing: Style.spacing.xs

  Item {
    width: parent.width
    height: Style.space(26)

    Row {
      anchors.left: parent.left
      anchors.verticalCenter: parent.verticalCenter
      spacing: Style.spacing.xs

      PanelActionButton {
        id: less
        anchors.verticalCenter: parent.verticalCenter
        enabled: root.canStep(-1)
        foreground: root.foreground
        iconText: "\u2212"
        tooltipText: root.inRows ? "Remove a row" : "Remove a column"
        hasCursor: root.cursorZone === "shape" && root.cursorIndex === 0
        onClicked: root.step(-1)
        CursorRing {}
      }

      Text {
        anchors.verticalCenter: parent.verticalCenter
        textFormat: Text.PlainText
        // A floor, so that the buttons stay where they are while the number
        // changes.
        width: Math.max(Style.space(74), implicitWidth)
        horizontalAlignment: Text.AlignHCenter
        text: {
          if (root.grid) return root.spec.gridColumns > 0 ? root.spec.gridColumns + " columns" : "auto columns"
          var count = root.spec.weights.length
          return count + (root.inRows ? " row" : " column") + (count === 1 ? "" : "s")
        }
        color: root.foreground
        font.family: Style.font.family
        font.pixelSize: Style.font.bodySmall
      }

      PanelActionButton {
        id: more
        anchors.verticalCenter: parent.verticalCenter
        enabled: root.canStep(1)
        foreground: root.foreground
        iconText: "+"
        tooltipText: root.inRows ? "Add a row" : "Add a column"
        hasCursor: root.cursorZone === "shape" && root.cursorIndex === 1
        onClicked: root.step(1)
        CursorRing {}
      }
    }

    Row {
      anchors.right: parent.right
      anchors.verticalCenter: parent.verticalCenter
      spacing: Style.spacing.xs
      visible: !root.grid

      Button {
        id: rotate
        foreground: root.foreground
        accent: root.accent
        bordered: true
        fontSize: Style.font.caption
        horizontalPadding: Style.spacing.lg
        verticalPadding: Style.spacing.xs
        text: root.inRows ? "Turn into columns" : "Turn into rows"
        hasCursor: root.cursorZone === "shape" && root.cursorIndex === 2
        onClicked: root.rotateRequested()
        CursorRing {}
      }

      Button {
        id: even
        foreground: root.foreground
        accent: root.accent
        bordered: true
        fontSize: Style.font.caption
        horizontalPadding: Style.spacing.lg
        verticalPadding: Style.spacing.xs
        text: "Even out"
        tooltipText: "Make all sizes equal"
        hasCursor: root.cursorZone === "shape" && root.cursorIndex === 3
        onClicked: root.evenRequested()
        CursorRing {}
      }
    }
  }

  Item {
    width: parent.width
    height: overflow.implicitHeight
    visible: !root.grid

    Text {
      anchors.left: parent.left
      anchors.verticalCenter: parent.verticalCenter
      width: parent.width - overflow.width - Style.spacing.sm
      textFormat: Text.PlainText
      text: "Extra windows"
      color: Util.alpha(root.foreground, 0.6)
      font.family: Style.font.family
      font.pixelSize: Style.font.caption
      elide: Text.ElideRight
    }

    Segments {
      id: overflow
      anchors.right: parent.right
      foreground: root.foreground
      accent: root.accent
      options: [
        { value: "last", label: "Stack last", tip: "Extra windows share the last place" },
        { value: "first", label: "Stack first", tip: "Extra windows share the first place" },
        { value: "extend", label: "Add places", tip: "Each extra window gets a place of its own" }
      ]
      value: root.spec.overflow
      cursorIndex: root.cursorZone === "more" ? root.cursorIndex : -1
      onPicked: function(value) { root.overflowPicked(value) }
    }
  }

  Item {
    width: parent.width
    height: underfill.implicitHeight
    visible: root.canFill

    Text {
      anchors.left: parent.left
      anchors.verticalCenter: parent.verticalCenter
      width: parent.width - underfill.width - Style.spacing.sm
      textFormat: Text.PlainText
      text: "Empty places"
      color: Util.alpha(root.foreground, 0.6)
      font.family: Style.font.family
      font.pixelSize: Style.font.caption
      elide: Text.ElideRight
    }

    Segments {
      id: underfill
      anchors.right: parent.right
      foreground: root.foreground
      accent: root.accent
      options: [
        { value: "hold", label: "Stay empty", tip: "The open windows keep their size" },
        { value: "rescale", label: "Fill up", tip: "The open windows share the space" }
      ]
      value: root.spec.underfill
      cursorIndex: root.cursorZone === "fewer" ? root.cursorIndex : -1
      onPicked: function(value) { root.underfillPicked(value) }
    }
  }

  // The canvas draws the extra windows already. This writes them down, on a
  // click only: a window that opens is not an edit of the layout.
  Button {
    id: keep
    visible: root.canKeep
    foreground: root.foreground
    accent: root.accent
    bordered: true
    fontSize: Style.font.caption
    horizontalPadding: Style.spacing.lg
    verticalPadding: Style.spacing.xs
    text: "Keep " + root.windowCount + " places"
    tooltipText: "Give each open window a place in the layout"
    hasCursor: root.cursorZone === "keep"
    onClicked: root.keepRequested()
    CursorRing {}
  }
}
