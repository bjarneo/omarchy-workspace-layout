import QtQuick
import qs.Commons
import qs.Commons as Commons
import qs.Ui
import "Model.js" as Model

// Everything about one app on one workspace. Save also confirms the command, so
// this is the place where a user allows what an older release wrote.
Rectangle {
  id: root

  property var config: null
  property color foreground: Commons.Color.popups.text
  property color accent: Commons.Color.accent
  property bool opened: false
  property string original: ""
  property string workspace: ""
  property string workspaceDisplay: ""
  // The command needs a look before anything runs it.
  property bool review: false
  property string error: ""
  readonly property bool editing: opened && (nameField.active || classField.active || commandField.active
    || placesField.active || tabsField.active || saveButton.activeFocus || cancelButton.activeFocus)

  signal saved(string original, string match, string workspace, string slots, string command, string name, string group)
  signal cancelled()

  visible: opened
  implicitHeight: opened ? form.implicitHeight + Style.spacing.lg * 2 : 0
  radius: Style.cornerRadius
  color: Util.alpha(foreground, 0.04)
  border.width: 1
  border.color: Util.alpha(review ? Commons.Color.urgent : foreground, review ? 0.6 : 0.15)

  function edit(match, pin, target, slot, needsReview) {
    original = match || ""
    workspace = target
    review = needsReview === true
    nameField.text = pin && pin.name ? pin.name : ""
    classField.text = match || ""
    commandField.text = pin && pin.command ? pin.command : ""
    placesField.text = pin ? (pin.slots || []).join(", ") : (slot > 0 ? String(slot) : "")
    tabsField.text = String(pin && pin.group ? pin.group : 0)
    error = ""
    opened = true
    if (review) commandField.take()
    else classField.take()
  }

  function submit() {
    error = Model.pinEditorError(config, original, classField.text, commandField.text, placesField.text, tabsField.text)
    if (error !== "") return
    saved(original, classField.text.trim(), workspace, placesField.text, commandField.text, nameField.text, tabsField.text)
  }

  function close() {
    opened = false
    cancelled()
  }

  Keys.onEscapePressed: root.close()

  component Field: Item {
    id: field
    property string label: ""
    property string placeholder: ""
    property alias text: input.text
    property alias input: input
    readonly property bool active: input.activeFocus

    function take() { input.forceActiveFocus() }

    width: form.width
    height: input.height

    Text {
      anchors.left: parent.left
      anchors.verticalCenter: parent.verticalCenter
      width: Style.space(92)
      textFormat: Text.PlainText
      text: field.label
      color: Util.alpha(root.foreground, 0.7)
      font.family: Style.font.family
      font.pixelSize: Style.font.caption
      elide: Text.ElideRight
    }

    TextField {
      id: input
      anchors.right: parent.right
      width: parent.width - Style.space(96)
      verticalPadding: Style.spacing.sm
      foreground: root.foreground
      accent: root.accent
      placeholderText: field.placeholder
      Accessible.name: field.label
      onAccepted: root.submit()
    }
  }

  component Note: Text {
    width: form.width
    textFormat: Text.PlainText
    color: Util.alpha(root.foreground, 0.6)
    font.family: Style.font.family
    font.pixelSize: Style.font.caption
    wrapMode: Text.WordWrap
  }

  Column {
    id: form
    x: Style.spacing.lg
    y: Style.spacing.lg
    width: parent.width - Style.spacing.lg * 2
    spacing: Style.spacing.sm

    Text {
      width: parent.width
      textFormat: Text.PlainText
      text: (root.original === "" ? "New app" : (nameField.text !== "" ? nameField.text : root.original))
        + " on workspace " + (root.workspaceDisplay !== "" ? root.workspaceDisplay : Model.workspaceLabel(root.workspace))
      color: root.foreground
      font.family: Style.font.family
      font.pixelSize: Style.font.bodySmall
      font.bold: true
      elide: Text.ElideRight
    }

    Note {
      visible: root.review
      text: "An older version of this plugin saved this command. Read it. Save it to allow it, or clear it to use the launcher of the installed app."
      color: Commons.Color.urgent
    }

    Field {
      id: classField
      label: "Window class"
      placeholder: "brave-work"
    }

    Field {
      id: nameField
      label: "Name"
      placeholder: "Optional"
      input.maximumLength: 60
    }

    Field {
      id: commandField
      label: "Command"
      placeholder: root.original === "" ? "The command that opens it" : "The launcher of the installed app"
    }

    Field {
      id: placesField
      label: "Places"
      placeholder: "Any place, or a list such as 1, 3"
    }

    Field {
      id: tabsField
      label: "Tabs"
      input.validator: IntValidator { bottom: 0; top: Model.MAX_GROUP_WINDOWS }
      input.inputMethodHints: Qt.ImhDigitsOnly
    }

    Note {
      text: "Tabs is the number of windows to open as one tab group in the first place. Apps with tabs in the same place share the group. Use 0 for separate windows."
    }

    Note {
      visible: root.error !== ""
      text: root.error
      color: Commons.Color.urgent
    }

    Row {
      spacing: Style.spacing.sm

      Button {
        id: saveButton
        focusable: true
        text: root.review ? "Allow and save" : "Save"
        foreground: root.foreground
        accent: root.accent
        bordered: true
        fontSize: Style.font.bodySmall
        verticalPadding: Style.spacing.xs
        onClicked: root.submit()
      }

      Button {
        id: cancelButton
        focusable: true
        text: "Cancel"
        foreground: root.foreground
        accent: root.accent
        fontSize: Style.font.bodySmall
        verticalPadding: Style.spacing.xs
        onClicked: root.close()
      }
    }
  }
}
