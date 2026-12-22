import QtQuick
import qs.Commons
import qs.Commons as Commons
import qs.Ui

// A setting with a switch. The full row takes the click. Without a width, it is
// as wide as its label needs.
Rectangle {
  id: root

  property string label: ""
  property bool checked: false
  property bool hasCursor: false
  property color foreground: Commons.Color.popups.text
  property color accent: Commons.Color.accent

  signal toggled()

  implicitWidth: caption.implicitWidth + toggle.width + Style.spacing.xs * 2 + Style.spacing.lg
  implicitHeight: Style.space(26)
  radius: Style.cornerRadius
  color: hasCursor || mouse.containsMouse ? Util.alpha(foreground, 0.07) : "transparent"

  CursorRing {}

  Accessible.role: Accessible.CheckBox
  Accessible.name: label
  Accessible.checked: checked
  Accessible.onPressAction: root.toggled()

  Text {
    id: caption
    anchors.left: parent.left
    anchors.leftMargin: Style.spacing.xs
    anchors.right: toggle.left
    anchors.rightMargin: Style.spacing.lg
    anchors.verticalCenter: parent.verticalCenter
    textFormat: Text.PlainText
    text: root.label
    color: Util.alpha(root.foreground, 0.85)
    font.family: Style.font.family
    font.pixelSize: Style.font.bodySmall
    elide: Text.ElideRight
  }

  ToggleSwitch {
    id: toggle
    anchors.right: parent.right
    anchors.rightMargin: Style.spacing.xs
    anchors.verticalCenter: parent.verticalCenter
    checked: root.checked
    interactive: false
    cursorRing: false
    trackHeight: Style.space(16)
    foreground: root.foreground
    accent: root.accent
  }

  MouseArea {
    id: mouse
    anchors.fill: parent
    hoverEnabled: true
    cursorShape: Qt.PointingHandCursor
    onClicked: root.toggled()
  }
}
