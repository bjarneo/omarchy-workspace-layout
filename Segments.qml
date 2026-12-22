import QtQuick
import qs.Commons
import qs.Commons as Commons
import qs.Ui

// One choice out of a few, as a row of buttons.
Row {
  id: root

  // `{ value, label, tip }` per button.
  property var options: []
  property string value: ""
  // Share the full width of the row, in equal parts.
  property bool fill: false
  property int cursorIndex: -1
  property color foreground: Commons.Color.popups.text
  property color accent: Commons.Color.accent

  signal picked(string value)

  function itemAt(index) { return repeater.itemAt(index) }

  spacing: Style.spacing.xs

  Repeater {
    id: repeater
    model: root.options.length

    Button {
      required property int index

      readonly property var option: root.options[index] || ({ value: "", label: "", tip: "" })

      // From edge to edge, so the last button ends where the row does.
      readonly property real share: (root.width + root.spacing) / Math.max(1, root.options.length)
      width: root.fill
        ? Math.round((index + 1) * share) - Math.round(index * share) - root.spacing
        : implicitWidth
      foreground: root.foreground
      accent: root.accent
      bordered: true
      fontSize: Style.font.caption
      horizontalPadding: Style.spacing.lg
      verticalPadding: Style.spacing.xs
      text: option.label
      tooltipText: option.tip || ""
      selected: option.value === root.value
      hasCursor: root.cursorIndex === index
      onClicked: root.picked(option.value)
      CursorRing {}
    }
  }
}
