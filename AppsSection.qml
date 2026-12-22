import QtQuick
import qs.Commons
import qs.Commons as Commons
import qs.Ui
import "Model.js" as Model

// The apps of the workspace: which ones open here, in which place, and what
// starts them.
Column {
  id: root

  property var config: null
  property string workspaceLabel: ""
  property string layoutName: ""
  // The place on the canvas that the next app goes to. 0 is the full workspace.
  property int place: 0
  // The layout can keep the place on each workspace that uses it. `catching`
  // is that choice. Without it, the app belongs to this workspace.
  property bool canCatch: false
  property bool catching: false
  // Model.searchApps, with `where` for an app of another workspace.
  property var found: ({ rows: [], hidden: 0 })
  // The apps that the layout keeps a place for: `{ match, name, slots }`.
  property var caught: []
  property var missing: []
  property int reviews: 0
  property int pinned: 0
  // Model.placeTabs for the selected place.
  property var tabs: ({ apps: [], on: false })
  property bool autostart: false
  property bool follow: false
  property color foreground: Commons.Color.popups.text
  property color accent: Commons.Color.accent

  signal queryEdited(string text)
  signal accepted()
  signal searchLeft(bool down)
  signal targetPicked(bool catching)
  signal claimed(string match, string name)
  signal editRequested(string match)
  signal released(string match)
  signal catchReleased(string match)
  signal openRequested()
  signal tabsToggled()
  signal autostartToggled()
  signal followToggled()
  signal saved(string original, string match, string workspace, string slots, string command, string name, string group)
  signal dismissed()

  readonly property alias editor: editor
  readonly property bool editing: search.activeFocus || editor.editing

  function focusSearch() { search.forceActiveFocus() }
  function clearSearch() { search.text = "" }

  readonly property var items: {
    var out = found.rows.slice()
    if (search.text !== "") return out
    for (var i = 0; i < caught.length; i++) {
      out.push({ match: caught[i].match, name: caught[i].name, slots: caught[i].slots, caught: true })
    }
    // A click on an app gives it the selected place. The rows must not move then.
    return place > 0 ? out : Model.inPlaceOrder(out)
  }

  readonly property var launchStops: {
    var out = []
    if (missing.length > 0) out.push(openButton)
    if (pinned > 0) out.push(autostartRow, followRow)
    return out
  }

  property string cursorZone: ""
  property int cursorIndex: -1
  readonly property var zones: [
    { key: "tabs", count: tabsSwitch.visible ? 1 : 0, columns: 1 },
    { key: "target", count: target.visible ? target.options.length : 0, columns: 2 },
    { key: "search", count: 2, columns: 2, entry: 0 },
    { key: "apps", count: items.length, columns: 1 },
    { key: "launch", count: launchStops.length, columns: 1 }
  ]
  function itemAt(zone, index) {
    if (zone === "tabs") return tabsSwitch
    if (zone === "target") return target.itemAt(index)
    if (zone === "search") return index === 0 ? search : customButton
    return zone === "apps" ? appRepeater.itemAt(index) : launchStops[index]
  }
  function activate(zone, index) {
    if (zone === "tabs") tabsToggled()
    else if (zone === "target") targetPicked(index === 1)
    else if (zone === "search") index === 0 ? focusSearch() : editRequested("")
    else if (zone === "apps") pick(items[index])
    else if (launchStops[index] === openButton) openRequested()
    else if (launchStops[index] === autostartRow) autostartToggled()
    else if (launchStops[index] === followRow) followToggled()
  }

  function pick(item) {
    if (!item || item.caught) return
    // Without a place to give, a click on an app of this workspace has nothing
    // to change, so it shows what the app is set to.
    if (item.pinned && place === 0) editRequested(item.match)
    else claimed(item.match, item.name)
  }

  function release(item) {
    if (!item) return
    if (item.caught) catchReleased(item.match)
    else if (item.pinned) released(item.match)
  }

  function placeText(item) {
    var tabs = item.group > 0 ? ", " + item.group + (item.group === 1 ? " tab" : " tabs") : ""
    if (item.slots.length === 0) return "any place" + tabs
    return (item.slots.length === 1 ? "place " : "places ") + item.slots.join(", ") + tabs
  }

  function stateText(item) {
    if (item.caught) return placeText(item) + " with " + layoutName
    if (item.pinned) return placeText(item)
    if (item.where) return "on workspace " + item.where
    if (item.literal) return "as typed"
    return item.running ? "open now" : "installed"
  }

  spacing: Style.spacing.md

  Item {
    width: parent.width
    height: header.implicitHeight

    PanelSectionHeader {
      id: header
      anchors.left: parent.left
      foreground: root.foreground
      text: root.place > 0 ? "Apps for place " + root.place : "Apps on workspace " + root.workspaceLabel
    }

    SwitchRow {
      id: tabsSwitch
      anchors.right: parent.right
      anchors.verticalCenter: parent.verticalCenter
      width: implicitWidth
      visible: root.tabs.apps.length > 0
      label: "Open as tabs"
      checked: root.tabs.on
      foreground: root.foreground
      accent: root.accent
      hasCursor: root.cursorZone === "tabs"
      Accessible.name: "Open the apps of place " + root.place + " as tabs"
      onToggled: root.tabsToggled()
    }
  }

  // An app can belong to this workspace and this place, or the layout can keep
  // the place for it on each workspace. The second choice moves no window.
  Segments {
    id: target
    width: parent.width
    fill: true
    visible: root.place > 0 && root.canCatch
    foreground: root.foreground
    accent: root.accent
    options: [
      { value: "workspace", label: "Opens on workspace " + root.workspaceLabel, tip: "The app always opens here, in this place" },
      { value: "layout", label: "Wherever " + root.layoutName + " runs", tip: "The app gets this place on each workspace with this layout, and stays where it opens" }
    ]
    value: root.catching ? "layout" : "workspace"
    cursorIndex: root.cursorZone === "target" ? root.cursorIndex : -1
    onPicked: function(value) { root.targetPicked(value === "layout") }
  }

  Item {
    width: parent.width
    height: search.height

    TextField {
      id: search
      anchors.left: parent.left
      width: parent.width - customButton.width - Style.spacing.xs
      foreground: root.foreground
      accent: root.accent
      hasCursor: root.cursorZone === "search" && root.cursorIndex === 0
      placeholderText: root.place > 0 ? "Add an app to place " + root.place : "Add an app to this workspace"
      Accessible.name: placeholderText
      onTextChanged: root.queryEdited(text)
      onAccepted: root.accepted()
      Keys.onDownPressed: root.searchLeft(true)
      Keys.onUpPressed: root.searchLeft(false)
      Keys.onEscapePressed: {
        text = ""
        root.dismissed()
      }
      CursorRing {}
    }

    Button {
      id: customButton
      anchors.right: parent.right
      height: parent.height
      text: "Custom"
      tooltipText: "Add an app with a command of your own"
      foreground: root.foreground
      accent: root.accent
      bordered: true
      fontSize: Style.font.caption
      hasCursor: root.cursorZone === "search" && root.cursorIndex === 1
      onClicked: root.editRequested("")
      CursorRing {}
    }
  }

  AppPinEditor {
    id: editor
    width: parent.width
    config: root.config
    foreground: root.foreground
    accent: root.accent
    onSaved: function(original, match, workspace, slots, command, name, group) {
      root.saved(original, match, workspace, slots, command, name, group)
    }
    onCancelled: root.dismissed()
  }

  Column {
    width: parent.width
    spacing: Style.spacing.xxs
    visible: root.items.length > 0

    Repeater {
      id: appRepeater
      model: root.items.length

      Rectangle {
        id: row
        required property int index

        readonly property var item: root.items[index] || ({ match: "", name: "", slots: [] })
        readonly property bool aimed: root.place > 0 && item.slots.indexOf(root.place) !== -1
          && (item.caught === true) === root.catching
        readonly property bool hasCursor: root.cursorZone === "apps" && root.cursorIndex === index
        readonly property bool removable: item.pinned === true || item.caught === true

        width: parent.width
        height: Style.space(28)
        radius: Style.cornerRadius
        color: aimed ? Util.alpha(root.accent, 0.16)
          : (rowMouse.containsMouse || hasCursor ? Util.alpha(root.foreground, 0.07) : "transparent")

        CursorRing {}

        Accessible.role: Accessible.Button
        Accessible.name: item.name + ", " + root.stateText(item)
        Accessible.onPressAction: root.pick(item)

        // Below the buttons of the row, which take their own clicks.
        MouseArea {
          id: rowMouse
          anchors.fill: parent
          hoverEnabled: true
          cursorShape: row.item.caught ? Qt.ArrowCursor : Qt.PointingHandCursor
          onClicked: root.pick(row.item)
        }

        Text {
          anchors.left: parent.left
          anchors.leftMargin: Style.spacing.xs
          anchors.right: tail.left
          anchors.rightMargin: Style.spacing.lg
          anchors.verticalCenter: parent.verticalCenter
          textFormat: Text.PlainText
          text: row.item.literal ? "Add \u201c" + row.item.match + "\u201d" : row.item.name
          color: row.removable ? root.foreground : Util.alpha(root.foreground, 0.75)
          font.family: Style.font.family
          font.pixelSize: Style.font.bodySmall
          elide: Text.ElideRight
        }

        Row {
          id: tail
          anchors.right: parent.right
          anchors.rightMargin: Style.spacing.xs
          anchors.verticalCenter: parent.verticalCenter
          spacing: Style.spacing.xs

          Text {
            anchors.verticalCenter: parent.verticalCenter
            textFormat: Text.PlainText
            text: root.stateText(row.item)
            color: Util.alpha(root.foreground, 0.5)
            font.family: Style.font.family
            font.pixelSize: Style.font.caption
          }

          Button {
            anchors.verticalCenter: parent.verticalCenter
            visible: row.item.launcher === "review" && row.item.pinned
            text: "Review"
            tooltipText: "An older version saved its command. Nothing starts it until you allow it."
            foreground: Commons.Color.urgent
            accent: Commons.Color.urgent
            bordered: true
            fontSize: Style.font.caption
            horizontalPadding: Style.spacing.md
            verticalPadding: 0
            onClicked: root.editRequested(row.item.match)
          }

          PanelActionButton {
            anchors.verticalCenter: parent.verticalCenter
            visible: row.item.pinned === true && row.item.launcher !== "review"
            size: Style.space(21)
            fontSize: Style.font.body
            foreground: Util.alpha(root.foreground, 0.6)
            hoverColor: root.foreground
            iconText: "󰏫"
            tooltipText: "Change the place, the name or the command"
            onClicked: root.editRequested(row.item.match)
          }

          PanelActionButton {
            anchors.verticalCenter: parent.verticalCenter
            visible: row.removable
            size: Style.space(21)
            fontSize: Style.font.body
            foreground: Util.alpha(root.foreground, 0.6)
            hoverColor: Commons.Color.urgent
            iconText: "󰅖"
            tooltipText: row.item.caught ? "Stop keeping a place for it" : "Remove it from this workspace"
            onClicked: root.release(row.item)
          }
        }
      }
    }
  }

  Text {
    width: parent.width
    visible: text !== ""
    textFormat: Text.PlainText
    text: {
      if (root.reviews > 0 && search.text === "") {
        return root.reviews === 1
          ? "An older version saved the command of 1 app. Review it before it can start."
          : "An older version saved the commands of " + root.reviews + " apps. Review them before they can start."
      }
      if (root.found.hidden > 0) return root.found.hidden + " more. Type more letters."
      if (root.tabs.on) return "Each app that you add to this place is one more tab. Click it again to take it out."
      if (root.place > 0) return "An app can have more than one place. Click it again to take a place back."
      return root.items.length === 0 ? "An app that you add always opens on this workspace." : ""
    }
    color: root.reviews > 0 && search.text === "" ? Commons.Color.urgent : Util.alpha(root.foreground, 0.5)
    font.family: Style.font.family
    font.pixelSize: Style.font.caption
    wrapMode: Text.WordWrap
  }

  Button {
    id: openButton
    visible: root.missing.length > 0
    foreground: root.foreground
    accent: root.accent
    bordered: true
    fontSize: Style.font.bodySmall
    verticalPadding: Style.spacing.xs
    iconText: "\u25b8"
    iconSize: Style.font.bodySmall
    text: {
      var total = Model.missingCount(root.missing)
      return "Open " + (total === 1 ? root.missing[0].name : total + " windows")
    }
    tooltipText: {
      var names = []
      for (var i = 0; i < root.missing.length; i++) {
        var app = root.missing[i]
        names.push(app.count > 1 ? app.count + " × " + app.name : app.name)
      }
      return names.join(", ")
    }
    hasCursor: root.cursorZone === "launch" && root.launchStops[root.cursorIndex] === openButton
    onClicked: root.openRequested()
    CursorRing {}
  }

  Column {
    width: parent.width
    visible: root.pinned > 0

    SwitchRow {
      id: autostartRow
      width: parent.width
      label: "Open these apps when I log in"
      checked: root.autostart
      foreground: root.foreground
      accent: root.accent
      hasCursor: root.cursorZone === "launch" && root.launchStops[root.cursorIndex] === autostartRow
      onToggled: root.autostartToggled()
    }

    SwitchRow {
      id: followRow
      width: parent.width
      label: "Go to the workspace when I open them"
      checked: root.follow
      foreground: root.foreground
      accent: root.accent
      hasCursor: root.cursorZone === "launch" && root.launchStops[root.cursorIndex] === followRow
      onToggled: root.followToggled()
    }
  }
}
