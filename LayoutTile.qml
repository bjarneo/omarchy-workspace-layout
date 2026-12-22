import QtQuick
import qs.Commons
import qs.Commons as Commons
import qs.Ui

// A card with the picture of a layout and a label below it. The workspace strip
// and the layout library are made of these.
Rectangle {
  id: root

  property var layout: null
  // Shown in place of the picture, on a card that has no layout to draw.
  property string glyph: ""
  property string glyphFont: Style.font.family
  property string label: ""
  property string tip: ""
  property bool selected: false
  property bool hasCursor: false
  property bool bold: false
  property bool filled: false
  property real strength: 1.0
  property int thumbWidth: Style.space(40)
  property int thumbHeight: Style.space(22)
  property color foreground: Commons.Color.popups.text
  property color accent: Commons.Color.accent

  signal clicked()
  signal menuRequested(real x, real y)

  readonly property bool hot: hasCursor || mouse.containsMouse
  readonly property color ink: selected ? accent : foreground

  radius: Style.cornerRadius
  color: selected ? Util.alpha(accent, 0.18) : Util.alpha(foreground, hot ? 0.09 : 0.04)
  border.width: hasCursor ? 2 : 1
  border.color: hasCursor ? accent
    : (selected ? Util.alpha(accent, 0.9) : Util.alpha(foreground, hot ? 0.4 : 0.12))

  Accessible.role: Accessible.Button
  Accessible.name: label
  Accessible.description: tip
  Accessible.onPressAction: root.clicked()

  Behavior on color {
    ColorAnimation { duration: typeof Style.duration === "function" ? Style.duration(90) : 90 }
  }

  Column {
    anchors.centerIn: parent
    spacing: Style.spacing.xxs

    Item {
      anchors.horizontalCenter: parent.horizontalCenter
      width: root.thumbWidth
      height: root.thumbHeight

      LayoutThumb {
        anchors.fill: parent
        visible: root.glyph === ""
        layout: root.layout
        stroke: root.ink
        strength: root.strength
        filled: root.filled
      }

      Text {
        anchors.centerIn: parent
        visible: root.glyph !== ""
        textFormat: Text.PlainText
        text: root.glyph
        color: Util.alpha(root.ink, 0.8)
        font.family: root.glyphFont
        font.pixelSize: Style.font.heading
      }
    }

    Text {
      anchors.horizontalCenter: parent.horizontalCenter
      width: root.width - Style.spacing.xxs * 2
      horizontalAlignment: Text.AlignHCenter
      textFormat: Text.PlainText
      text: root.label
      color: root.selected ? root.foreground : Util.alpha(root.foreground, root.bold ? 0.85 : 0.6)
      font.family: Style.font.family
      font.pixelSize: Style.font.caption
      font.bold: root.bold
      fontSizeMode: Text.HorizontalFit
      minimumPixelSize: Math.round(Style.font.caption * 0.85)
      elide: Text.ElideRight
    }
  }

  MouseArea {
    id: mouse
    anchors.fill: parent
    hoverEnabled: true
    acceptedButtons: Qt.LeftButton | Qt.RightButton
    cursorShape: Qt.PointingHandCursor
    onClicked: function(event) {
      if (event.button === Qt.RightButton) root.menuRequested(event.x, event.y)
      else root.clicked()
    }
  }

  PanelToolTip {
    visible: root.tip !== "" && mouse.containsMouse
    text: root.tip
    fontFamily: Style.font.family
  }
}
