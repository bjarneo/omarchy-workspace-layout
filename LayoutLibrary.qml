import QtQuick
import qs.Commons
import qs.Commons as Commons

// The layouts to pick from. The last 2 cards make a new one.
Item {
  id: root

  // Model.layoutLibrary: `{ id, name, builtin, thumb, note }` per card.
  property var entries: []
  property string current: ""
  property string captureTip: ""
  property color foreground: Commons.Color.popups.text
  property color accent: Commons.Color.accent

  signal picked(string id)
  signal newRequested()
  signal captureRequested()

  property string cursorZone: ""
  property int cursorIndex: -1
  readonly property var zones: [{ key: "library", count: count, columns: columns }]
  function itemAt(zone, index) { return repeater.itemAt(index) }
  function activate(zone, index) {
    if (index < entries.length) picked(entries[index].id)
    else if (index === entries.length) newRequested()
    else captureRequested()
  }

  // Where the keyboard cursor starts: on the card that is in use.
  readonly property int currentIndex: {
    for (var i = 0; i < entries.length; i++) if (entries[i].id === current) return i
    return 0
  }

  readonly property int columns: 6
  readonly property int count: entries.length + 2
  readonly property int gap: Style.spacing.xs
  readonly property int cardHeight: Style.space(46)

  implicitHeight: Math.ceil(count / columns) * (cardHeight + gap) - gap

  Repeater {
    id: repeater
    // A count, not the array, for the same reason as in the workspace strip.
    model: root.count

    LayoutTile {
      required property int index

      readonly property var entry: root.entries[index]
        || (index === root.entries.length
          ? { id: "", name: "New", thumb: null, note: "Start with 2 equal columns" }
          : { id: "", name: "Capture", thumb: null, note: root.captureTip })
      readonly property int column: index % root.columns

      x: Math.round(column * (root.width + root.gap) / root.columns)
      y: Math.floor(index / root.columns) * (root.cardHeight + root.gap)
      width: Math.round((column + 1) * (root.width + root.gap) / root.columns) - root.gap - x
      height: root.cardHeight
      foreground: root.foreground
      accent: root.accent
      layout: entry.thumb
      glyph: index === root.entries.length ? "+" : (index > root.entries.length ? "󰄀" : (entry.thumb ? "" : "\ue900"))
      glyphFont: index < root.entries.length ? "omarchy" : Style.font.family
      label: entry.name
      // A pointer that only rests on the panel shows no tip while the arrow keys
      // are in use.
      tip: root.cursorZone === "" ? entry.note : ""
      strength: entry.builtin ? 0.55 : 1.0
      selected: entry.id !== "" && entry.id === root.current
      hasCursor: root.cursorZone === "library" && root.cursorIndex === index
      onClicked: root.activate("library", index)
    }
  }
}
