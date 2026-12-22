import QtQuick
import qs.Commons
import qs.Commons as Commons

// The menu over the panel: for a place on the canvas, for a workspace, and for
// the profiles.
Item {
  id: root

  // `{ key, label }` per row, with `checked` or `danger` where it applies. A row
  // with `choices` is a label with a small button per choice. An empty row is a
  // line.
  property var items: []
  property bool opened: false
  property point origin: Qt.point(0, 0)
  property color foreground: Commons.Color.popups.text
  property color accent: Commons.Color.accent

  signal picked(string key)
  signal dismissed()

  // Everything that the keyboard can stop at, from top to bottom.
  readonly property var stops: {
    var out = []
    for (var i = 0; i < items.length; i++) {
      if (items[i].key) out.push(items[i].key)
      var choices = items[i].choices || []
      for (var c = 0; c < choices.length; c++) out.push(choices[c].key)
    }
    return out
  }
  property string cursor: ""
  function move(step) {
    if (stops.length === 0) return
    var at = stops.indexOf(cursor)
    cursor = stops[at === -1 ? (step > 0 ? 0 : stops.length - 1)
      : (at + step + stops.length) % stops.length]
  }
  function activate() { if (stops.indexOf(cursor) !== -1) picked(cursor) }

  onOpenedChanged: cursor = ""
  visible: opened

  MouseArea {
    anchors.fill: parent
    acceptedButtons: Qt.LeftButton | Qt.RightButton
    hoverEnabled: true
    onPressed: root.dismissed()
    onWheel: root.dismissed()
  }

  Rectangle {
    id: card
    // Inside the panel, wherever the click was.
    x: Math.max(0, Math.min(root.origin.x, root.width - width))
    y: Math.max(0, Math.min(root.origin.y, root.height - height))
    width: Math.min(root.width, Style.space(236))
    height: Math.min(root.height, rows.implicitHeight + Style.spacing.xs * 2)
    radius: Style.cornerRadius
    color: Commons.Color.popups.background
    border.width: 1
    border.color: Util.alpha(root.foreground, 0.25)

    // A press on the card, between 2 rows, does not close the menu.
    MouseArea { anchors.fill: parent; acceptedButtons: Qt.LeftButton | Qt.RightButton }

    Flickable {
      anchors.fill: parent
      anchors.margins: Style.spacing.xs
      contentWidth: width
      contentHeight: rows.implicitHeight
      flickableDirection: Flickable.VerticalFlick
      boundsBehavior: Flickable.StopAtBounds
      clip: true

      Column {
        id: rows
        width: parent.width

        Repeater {
          model: root.items.length

          Column {
            id: row
            required property int index

            readonly property var item: root.items[index] || ({})
            readonly property var choices: item.choices || []
            readonly property bool action: !!item.key
            readonly property bool line: !item.label

            width: rows.width

            Item {
              width: parent.width
              height: Style.spacing.lg
              visible: row.line

              Rectangle {
                anchors.verticalCenter: parent.verticalCenter
                width: parent.width
                height: 1
                color: Util.alpha(root.foreground, 0.15)
              }
            }

            Rectangle {
              width: parent.width
              height: Style.space(26)
              visible: !row.line
              radius: Style.cornerRadius
              color: row.action && (hover.hovered || root.cursor === row.item.key)
                ? Util.alpha(row.item.danger ? Commons.Color.urgent : root.accent, 0.18) : "transparent"

              Accessible.role: row.action ? Accessible.MenuItem : Accessible.StaticText
              Accessible.name: row.item.label || ""
              Accessible.onPressAction: if (row.action) root.picked(row.item.key)

              Text {
                anchors.left: parent.left
                anchors.leftMargin: Style.spacing.md
                anchors.right: mark.left
                anchors.verticalCenter: parent.verticalCenter
                textFormat: Text.PlainText
                text: row.item.label || ""
                color: row.item.danger ? Commons.Color.urgent : Util.alpha(root.foreground, row.action ? 1 : 0.6)
                font.family: Style.font.family
                font.pixelSize: row.action ? Style.font.bodySmall : Style.font.caption
                elide: Text.ElideRight
              }

              Text {
                id: mark
                anchors.right: parent.right
                anchors.rightMargin: Style.spacing.md
                anchors.verticalCenter: parent.verticalCenter
                textFormat: Text.PlainText
                text: row.item.checked ? "\u2713" : ""
                color: root.accent
                font.family: Style.font.family
                font.pixelSize: Style.font.bodySmall
              }

              HoverHandler { id: hover; enabled: row.action }

              MouseArea {
                anchors.fill: parent
                enabled: row.action
                cursorShape: Qt.PointingHandCursor
                onClicked: root.picked(row.item.key)
              }
            }

            Flow {
              width: parent.width
              leftPadding: Style.spacing.md
              bottomPadding: Style.spacing.xs
              spacing: Style.spacing.xs
              visible: row.choices.length > 0

              Repeater {
                model: row.choices.length

                Rectangle {
                  id: choice
                  required property int index

                  readonly property var entry: row.choices[index] || ({ key: "", label: "" })
                  readonly property bool hot: choiceMouse.containsMouse || root.cursor === entry.key

                  width: Math.max(Style.space(24), choiceLabel.implicitWidth + Style.spacing.lg)
                  height: Style.space(24)
                  radius: Style.cornerRadius
                  color: hot ? Util.alpha(root.accent, 0.18) : Util.alpha(root.foreground, 0.05)
                  border.width: 1
                  border.color: hot ? root.accent : Util.alpha(root.foreground, 0.15)

                  Accessible.role: Accessible.Button
                  Accessible.name: row.item.label + " " + entry.label
                  Accessible.onPressAction: root.picked(entry.key)

                  Text {
                    id: choiceLabel
                    anchors.centerIn: parent
                    textFormat: Text.PlainText
                    text: choice.entry.label
                    color: root.foreground
                    font.family: Style.font.family
                    font.pixelSize: Style.font.caption
                  }

                  MouseArea {
                    id: choiceMouse
                    anchors.fill: parent
                    hoverEnabled: true
                    cursorShape: Qt.PointingHandCursor
                    onClicked: root.picked(choice.entry.key)
                  }
                }
              }
            }
          }
        }
      }
    }
  }
}
