.pragma library

// What the copies of this plugin in one shell process know together.
//
// The bar mounts a panel on each monitor, and the shell mounts Service.qml
// beside them. With 2 monitors, 3 copies read one document and talk to one
// compositor. When each of them watches the same folder and applies the same
// rules, the work triples, and a slow copy can put an old layout back.
//
// The shell loads a library file once, so all copies see the record below. One
// copy leads. It does the background work and tells the others what Hyprland
// reports. An action still runs in the copy that the user works in.

var copies = []
var state = blank()

function blank() {
  return {
    // The copy that does the background work.
    leader: null,
    // The copy that swaps two workspaces now. The others wait for it.
    swapper: null,
    // The Lua that Hyprland runs, or "" when nobody knows.
    applied: "",
    // The text of the generated file, or null before the first read.
    written: null,
    // Which layouts showed up on their workspaces since then. See
    // followLiveLayouts in Model.js.
    seen: null,
    // The workspaces that somebody else took and that Hyprland still has a claim
    // for. See letGoLua in Model.js.
    released: {},
    // Workspaces by id, to find each rename once and not once per copy.
    names: null,
    // The last reply about the workspaces, for a copy that joins later.
    live: null
  }
}

function join(copy) {
  copies.push(copy)
  if (state.live) copy.adoptLive(state.live)
  if (state.applied !== "") copy.adoptResult("")
  elect()
}

function leave(copy) {
  copies = copies.filter(function(other) { return other !== copy })
  if (state.swapper === copy) state.swapper = null
  if (state.leader === copy) state.leader = null
  if (copies.length === 0) state = blank()
  else elect()
}

// The lowest rank leads, and the copy that joined first among equals. The
// service has the lowest rank: a panel goes away with its monitor.
function elect() {
  var next = copies[0]
  for (var i = 1; i < copies.length; i++) {
    if (copies[i].rank < next.rank) next = copies[i]
  }
  var previous = state.leader
  if (next === previous) return
  state.leader = next
  if (previous) previous.leads = false
  next.leads = true
}

function tell(name, value) {
  var list = copies.slice()
  for (var i = 0; i < list.length; i++) list[i][name](value)
}

// Look at Hyprland again soon. For a copy that knows of a reason to.
function refresh() {
  if (state.leader) state.leader.refresh()
}

function endSwap() {
  state.swapper = null
  tell("drive")
}
