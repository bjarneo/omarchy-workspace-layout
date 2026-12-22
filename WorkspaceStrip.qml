import QtQuick
import qs.Commons
import qs.Commons as Commons
import "Model.js" as Model

// One chip per workspace: the shape it tiles with, and its number.
Item {
  id: root

  // `{ workspace, label, layout, builtin, windows }` per chip, in strip order.
  property var chips: []
  property string selected: ""
  property string focused: ""
  property color foreground: Commons.Color.popups.text
  property color accent: Commons.Color.accent

  signal picked(string workspace)
  signal menuRequested(string workspace, var chip, real x, real y)

  // The keyboard cursor, the same in each section of the panel. `zones` says
  // which stops a section has, and the panel moves between them.
  property string cursorZone: ""
  property int cursorIndex: -1
  readonly property var zones: [{ key: "workspaces", count: chips.length, columns: perRow }]
  function itemAt(zone, index) { return repeater.itemAt(index) }
  function activate(zone, index) { if (chips[index]) picked(chips[index].workspace) }

  readonly property int gap: Style.spacing.xs
  readonly property int chipHeight: Style.space(40)
  readonly property var boxes: {
    var widths = []
    for (var i = 0; i < chips.length; i++) {
      var letters = chips[i].label.length
      widths.push(letters <= 2 ? Style.space(34)
        : Math.max(Style.space(42), Math.min(Style.space(92), Style.space(7) * letters + Style.space(10))))
    }
    return Model.stripBoxes(widths, width, gap)
  }
  readonly property int perRow: {
    var count = 0
    while (count < boxes.length && boxes[count].row === 0) count++
    return count
  }

  implicitHeight: boxes.length === 0 ? 0 : (boxes[boxes.length - 1].row + 1) * (chipHeight + gap) - gap

  Repeater {
    id: repeater
    // A count, not the array. A drag of a divider replaces the array on each
    // frame, and the chips have to survive that.
    model: root.chips.length

    LayoutTile {
      id: chip
      required property int index

      readonly property var entry: root.chips[index] || ({ workspace: "", label: "", layout: null })
      readonly property var box: root.boxes[index] || ({ x: 0, width: 0, row: 0 })

      x: box.x
      y: box.row * (root.chipHeight + root.gap)
      width: box.width
      height: root.chipHeight
      thumbWidth: Style.space(22)
      thumbHeight: Style.space(14)
      foreground: root.foreground
      accent: root.accent
      layout: entry.layout
      label: entry.label
      filled: entry.windows > 0
      // A workspace that Omarchy or Hyprland tiles shows its shape faintly.
      strength: entry.builtin ? 0.4 : 1.0
      selected: entry.workspace === root.selected
      bold: entry.workspace === root.focused
      hasCursor: root.cursorZone === "workspaces" && root.cursorIndex === index
      onClicked: root.picked(entry.workspace)
      onMenuRequested: function(x, y) { root.menuRequested(entry.workspace, chip, x, y) }
    }
  }
}
