import QtQuick
import qs.Commons
import qs.Commons as Commons

// Shows which control the arrow keys are on. Put it in a control that has
// `hasCursor`. The cursor style of a theme can be too weak to find in a panel
// with this many controls.
Rectangle {
  anchors.fill: parent
  z: 1
  visible: parent && parent.hasCursor === true
  color: "transparent"
  radius: Style.cornerRadius
  border.width: 2
  border.color: Commons.Color.accent
}
