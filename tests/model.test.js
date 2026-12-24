const test = require("node:test")
const assert = require("node:assert/strict")
const childProcess = require("node:child_process")
const fs = require("node:fs")
const path = require("node:path")
const Model = require("../Model.js")
const { qmlFunction, qmlLibrary } = require("./qml-harness.js")

// --------------------------------------------------- lua interpreter bridge
//
// The panel draws slotRects(); Hyprland runs the Lua. If those two ever
// disagree the preview becomes a lie, so several tests below run the real
// generated Lua through the `lua` interpreter and diff it against the JS.

function lua_prelude() {
  // LUA_RUNTIME calls into `hl`, which only exists inside Hyprland. Stub the
  // two entry points it touches at load time so the file can be required in a
  // plain interpreter.
  return [
    "PINS = {}",
    "hl = { layout = { register = function() end },",
    "       on = function() return {} end,",
    "       workspace_rule = function() return { set_enabled = function() end } end,",
    // Window rules are recorded rather than discarded: the pin tests below read
    // PINS back to prove the rule Hyprland would get says what the config does.
    "       window_rule = function(spec)",
    "         PINS[#PINS + 1] = spec",
    "         return { set_enabled = function(self, v) spec.enabled = v end }",
    "       end,",
    "       get_windows = function() return {} end,",
    "       dispatch = function() end,",
    "       dsp = { layout = function() end, window = { move = function() end } } }"
  ].join("\n")
}

// The runtime reads the files of Super+L. `state` is the folder that has them, and
// without one there are none. The tests never read the files of this machine.
function runLua(source, state) {
  const result = childProcess.spawnSync("lua", ["-"], { input: source, encoding: "utf8",
    env: Object.assign({}, process.env, { XDG_STATE_HOME: state || "/nonexistent" }) })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`lua exited ${result.status}: ${result.stderr}`)
  return result.stdout
}

const luaAvailable = (() => {
  const probe = childProcess.spawnSync("lua", ["-v"], { encoding: "utf8" })
  return !probe.error && probe.status === 0
})()

test("an old document gets the Tabbed layout one time, and keeps its layouts and choices", () => {
  const config = Model.normalizeConfig({
    version: 1,
    layouts: [{ id: "custom", weights: [70, 30] }],
    profiles: [{ name: "work", assignments: { 2: "custom" } }]
  })
  assert.deepEqual(config.profiles[0].assignments, { 2: "custom" })
  assert.deepEqual(config.layouts.map((layout) => layout.id), ["custom", "tabbed"])
  assert.deepEqual(config.layouts[0].weights, [70, 30])
  assert.equal(Model.findLayout(config, "tabbed").kind, "tabbed")
  assert.deepEqual(Model.normalizeConfig(config), config)

  config.layouts.pop()
  assert.deepEqual(Model.normalizeConfig(config).layouts.map((layout) => layout.id), ["custom"], "a user can delete it")
  assert.equal(Model.findLayout(Model.defaultConfig(), "tabbed").kind, "tabbed", "a new document has it")
})

test("a layout of the user that has the id tabbed keeps its places under another id", () => {
  const config = Model.normalizeConfig({
    version: 1,
    layouts: [{ id: "tabbed", name: "Tabbed", weights: [60, 40] }],
    profiles: [{ name: "work", assignments: { 1: "tabbed" }, monitors: { "DP-1": "tabbed" },
      catches: { tabbed: { mail: { slots: [2] } } } }]
  })
  assert.equal(config.profiles[0].assignments["1"], "tabbed-custom")
  assert.equal(config.profiles[0].monitors["DP-1"], "tabbed-custom")
  assert.deepEqual(Object.keys(config.profiles[0].catches), ["tabbed-custom"])
  assert.deepEqual(Model.findLayout(config, "tabbed-custom").weights, [60, 40])
  assert.equal(Model.findLayout(config, "tabbed").kind, "tabbed")
})

test("a tabbed layout has one place, and no shape to edit", () => {
  const layout = Model.normalizeLayout({ kind: "tabbed", overflow: "extend", weights: [50, 50], cells: [2, 2] })
  assert.deepEqual([layout.weights, layout.cells, layout.overflow], [[100], [[100]], "last"])
  assert.equal(Model.describeLayout(layout), "one tab group")
  assert.equal(Model.steppedShape(layout, 1), null)
  assert.equal(Model.splitPlace(layout, 1, "along"), null)
  assert.deepEqual(Model.placeActions(layout, 1), { split: false, merge: false, remove: "" })
  assert.deepEqual(Model.dropDirections(layout, 1), {})
})

// Hyprland as the tab groups see it. Its groups have read-only fields. A window
// that joins a group brings its old group along and goes to the front. A layout
// rule works only after the file that set it is done, which `settle` stands for.
function tabsPrelude() {
  return `${lua_prelude()}
local windows, workspaces, callbacks, timers, rules = {}, {}, {}, {}, {}
local focused, additions = nil, 0
local function window(class, ws, floating)
  local win = { class = class, workspace = ws, mapped = true, floating = floating, address = "0x1", stable_id = #windows + 1 }
  windows[#windows + 1] = win
  return win
end
local function group(members, locked, denied)
  local data = { members = members, locked = locked, denied = denied, current = members[1] }
  local g
  data.add = function(self, win)
    if win.barred then error("window cannot be added to group") end
    local source = win.group and win.group.members or { win }
    for _, member in ipairs(source) do
      member.group = self
      table.insert(data.members, member)
      data.current = member
      additions = additions + 1
    end
    -- A window behind another tab has no focus.
    if focused and focused.group == self and data.current ~= focused then focused = nil end
    -- Membership changes can re-enter a layout callback.
    if _G.__omarchy_wsl then _G.__omarchy_wsl.schedule_tabs() end
  end
  data.remove = function(self, win)
    for i, member in ipairs(data.members) do
      if member == win then table.remove(data.members, i) break end
    end
    win.group = nil
    if data.current == win then data.current = data.members[1] end
    if _G.__omarchy_wsl then _G.__omarchy_wsl.schedule_tabs() end
  end
  g = setmetatable({}, { __index = data, __newindex = function() error("read-only group") end })
  for _, win in ipairs(members) do win.group = g end
  return g, data
end
hl.get_workspace = function(key) return workspaces[key] end
hl.get_windows = function() return windows end
hl.get_active_window = function() return focused end
hl.get_config = function() return "dwindle" end
hl.workspace_rule = function(rule) rules[rule.workspace] = rule.layout return {} end
hl.dsp.group = {
  toggle = function(args) return function()
    local old = args.window.group
    if not old then group({ args.window }) return end
    for _, member in ipairs(old.members) do member.group = nil end
  end end,
  active = function(args) return function()
    getmetatable(args.window.group).__index.current = args.window.group.members[args.index]
  end end
}
-- A focus moves the pointer to the middle of the window.
local pointer = { x = 10, y = 20 }
hl.get_cursor_pos = function() return { x = pointer.x, y = pointer.y } end
hl.dsp.focus = function(args) return function() focused, pointer = args.window, { x = 500, y = 500 } end end
hl.dsp.cursor = { move = function(at) return function() pointer = { x = at.x, y = at.y } end end }
hl.dispatch = function(action) action() end
hl.timer = function(callback)
  timers[#timers + 1] = callback
  return {}
end
hl.on = function(event, callback)
  callbacks[event] = callback
  return { remove = function() callbacks[event] = nil end }
end
local function settle()
  for ws, layout in pairs(rules) do if workspaces[ws] then workspaces[ws].tiled_layout = layout end end
  local pending = timers
  timers = {}
  for _, callback in ipairs(pending) do callback() end
end
local mail5 = { id = 5, name = "5", tiled_layout = "dwindle" }
local normal = { id = 2, name = "2", tiled_layout = "dwindle" }
workspaces["5"], workspaces["2"] = mail5, normal
${Model.LUA_RUNTIME}
${Model.layoutSpecLua({ id: "tabbed", kind: "tabbed" })}
${Model.layoutSpecLua({ id: "even", weights: [50, 50] })}
local TABBED, EVEN = "lua:omarchy-wsl-tabbed", "lua:omarchy-wsl-even"
`
}

test("a tabbed workspace puts all apps and groups in one tab group, and leaves exceptions alone",
  { skip: !luaAvailable }, () => {
    runLua(`${tabsPrelude()}
local a, b = window("mail", mail5), window("browser", mail5)
local c, d = window("editor", mail5), window("terminal", mail5)
local first = group({ a, b })
group({ c, d })
local dialog = window("dialog", mail5, true)
local barred = window("barred", mail5)
barred.barred = true
local later = window("later", mail5)
local elsewhere = window("mail", normal)
local locked = window("locked", mail5)
local protected = group({ locked }, true)
local denied = window("denied", mail5)
group({ denied }, false, true)
focused = b
W.set_workspace("5", TABBED)
W.set_group("5", "mail", "mail")
W.start_groups()
assert(not later.group, "the layout does not run yet")
settle()
assert(a.group == first and b.group == first and c.group == first and d.group == first)
assert(#first.members == 5 and later.group == first and not barred.group)
assert(first.current == b and focused == b, "the tab in front stays in front")
assert(pointer.x == 10 and pointer.y == 20, "the pointer stays where it is")
assert(not dialog.group and not elsewhere.group and locked.group == protected)
assert(denied.group ~= first)
assert(#timers == 0, "grouping must not schedule itself")
local before = additions
W.restore_groups()
settle()
assert(additions == before, "a second pass changes nothing")
`)
  })

test("a tabbed workspace collects windows that open or arrive, and stops with the layout",
  { skip: !luaAvailable }, () => {
    runLua(`${tabsPrelude()}
local a = window("mail", mail5)
focused = a
W.set_workspace("5", TABBED)
W.start_groups()
settle()
assert(a.group and #a.group.members == 1)
local b = window("browser", mail5)
callbacks["window.open"](b)
callbacks["window.class"](b)
assert(not b.group and #timers == 1)
settle()
assert(b.group == a.group and a.group.current == a)
local c = window("editor", normal)
c.workspace = mail5
callbacks["window.move_to_workspace"](c)
settle()
assert(c.group == a.group)
-- Super+L gave the workspace another layout. The plugin does not know yet.
rules["5"] = "scrolling"
settle()
local d = window("terminal", mail5)
callbacks["window.open"](d)
settle()
assert(not d.group and #a.group.members == 3)
`)
  })

test("a window that the user takes out of the tabs stays out", { skip: !luaAvailable }, () => {
  runLua(`${tabsPrelude()}
local a, b, c = window("mail", mail5), window("browser", mail5), window("editor", mail5)
W.set_workspace("5", TABBED)
W.start_groups()
settle()
a.group:remove(b)
settle()
assert(not b.group and a.group == c.group, "it can go to another workspace alone now")
-- It floats for a while. Then it is a new window for the layout.
b.floating = true
W.schedule_tabs()
settle()
b.floating = false
W.schedule_tabs()
settle()
assert(b.group == a.group)
a.group:remove(b)
b.workspace = normal
W.schedule_tabs()
settle()
b.workspace = mail5
W.schedule_tabs()
settle()
assert(b.group == a.group, "a window that comes back is a tab again")
`)
})

test("Super+G takes all tabs apart, and brings them back", { skip: !luaAvailable }, () => {
  runLua(`${tabsPrelude()}
local a, b, c = window("mail", mail5), window("browser", mail5), window("editor", mail5)
W.set_workspace("5", TABBED)
W.start_groups()
settle()
local function super_g(win)
  hl.dispatch(hl.dsp.group.toggle({ window = win }))
  W.schedule_tabs()
  settle()
end
super_g(a)
assert(not a.group and not b.group and not c.group)
local d = window("terminal", mail5)
callbacks["window.open"](d)
settle()
assert(not d.group, "a new window does not bring the tabs back")
focused = b
super_g(b)
assert(a.group == b.group and c.group == b.group and d.group == b.group and #b.group.members == 4)
assert(b.group.current == b)
`)
  // The tabs of a place. No layout of this plugin runs there.
  runLua(`${tabsPrelude()}
${tabLines(sharedPins)}
local browser, notes, mail = window("browser", mail5), window("notes", mail5), window("mail", mail5)
W.start_groups()
settle()
local function super_g(win)
  hl.dispatch(hl.dsp.group.toggle({ window = win }))
  callbacks["window.update_rules"](win)
  settle()
end
assert(browser.group and browser.group == notes.group)
super_g(browser)
assert(not browser.group and not notes.group)
super_g(notes)
assert(notes.group and browser.group == notes.group)
callbacks["window.update_rules"](mail)
assert(#timers == 0, "an app without tabs starts nothing")
`)
})

test("another layout shows the windows of a tabbed workspace side by side", { skip: !luaAvailable }, () => {
  runLua(`${tabsPrelude()}
local a, b, c = window("mail", mail5), window("browser", mail5), window("mail", mail5)
local other = window("mail", normal)
local kept = group({ other })
local locked = window("locked", mail5)
local protected = group({ locked }, true)
W.set_workspace("5", TABBED)
W.start_groups()
settle()
assert(a.group and a.group == b.group)

-- The same layout again, as after each other change of the document.
W.set_workspace("5", TABBED)
assert(a.group and a.group == b.group)

-- An app that has tabs of its own gets them back.
W.set_group("5", "mail", "mail")
W.set_workspace("5", EVEN)
assert(not a.group and not b.group and locked.group == protected and other.group == kept)
W.start_groups()
settle()
assert(a.group and a.group == c.group and not b.group)

-- And the way back to Omarchy.
W.groups = {}
W.set_workspace("5", TABBED)
W.start_groups()
settle()
assert(a.group == b.group)
W.begin_workspaces()
W.finish_workspaces()
assert(not a.group and not b.group and rules["5"] == "dwindle")
`)
})

test("a tabbed named workspace in the background does not take the focus", { skip: !luaAvailable }, () => {
  runLua(`${tabsPrelude()}
local named = { id = -1337, name = "chat", tiled_layout = "dwindle" }
workspaces["name:chat"] = named
local a, b = window("mail", named), window("browser", named)
focused = window("editor", normal)
W.set_workspace("name:chat", TABBED)
W.start_groups()
settle()
assert(a.group == b.group and #a.group.members == 2)
assert(a.group.current == a and focused.workspace == normal and not focused.group)
`)
})

const sharedPins = {
  browser: { workspace: 5, slots: [2], group: 1 },
  "^(notes|org.notes)$": { workspace: 5, slots: [2], group: 1 },
  foot: { workspace: 5, slots: [], group: 3 },
  mail: { workspace: 5, slots: [1] },
  calc: { workspace: 5, slots: [] },
  elsewhere: { workspace: 2, slots: [2] }
}

// The lines that the generator writes for these pins, from a full file.
function tabLines(pins) {
  const config = Model.normalizeConfig({ profiles: [{ name: "default", pins }] })
  return Model.generateLua(config, []).split("\n").filter((line) => /^W\.set_(group|slot)\(/.test(line)).join("\n")
}

test("apps with tabs in the same place share one tab group", { skip: !luaAvailable }, () => {
  assert.deepEqual(tabLines(sharedPins).split("\n").filter((line) => line.startsWith("W.set_group(")).sort(), [
    'W.set_group("5", "browser", 2)', 'W.set_group("5", "calc", false)', 'W.set_group("5", "foot", "foot")',
    'W.set_group("5", "mail", false)', 'W.set_group("5", "notes", 2)', 'W.set_group("5", "org.notes", 2)'
  ], "a workspace without tabs needs no line")

  runLua(`${tabsPrelude()}
${tabLines(sharedPins)}
local browser, mail = window("browser", mail5), window("mail", mail5)
W.start_groups()
assert(browser.group and not mail.group)
local notes = window("org.notes", mail5)
callbacks["window.open"](notes)
assert(notes.group == browser.group and browser.group.current == browser)
local foot = window("foot", mail5)
callbacks["window.open"](foot)
assert(foot.group and foot.group ~= browser.group)

-- The same app on a workspace without tabs, and then moved here by the user.
local other = window("notes", normal)
callbacks["window.open"](other)
assert(not other.group)
other.workspace = mail5
callbacks["window.move_to_workspace"](other, mail5)
assert(other.group == browser.group)

-- The user puts an app of other tabs in the group, so it takes no more windows.
browser.group:add(foot)
local second = window("browser", mail5)
callbacks["window.open"](second)
assert(second.group and second.group ~= browser.group)
`)
})

test("a window that Hyprland opens in the focused group goes to its own place", { skip: !luaAvailable }, () => {
  runLua(`${tabsPrelude()}
${tabLines(sharedPins)}
local browser, notes = window("browser", mail5), window("notes", mail5)
W.start_groups()
local tabs = browser.group
assert(tabs == notes.group)
-- What group.auto_group of Hyprland does, before the event.
local function open(class)
  local win = window(class, mail5)
  tabs:add(win)
  focused = win
  callbacks["window.open"](win)
  return win
end
assert(not open("mail").group, "it has another place")
assert(not open("calc").group, "it has any place, and no tabs")
local foot = open("foot")
assert(foot.group and foot.group ~= tabs, "it has tabs of its own")
local second = open("browser")
assert(second.group == tabs and tabs.current == second)

-- An app that the document does not know follows Hyprland.
local guest = open("guest")
assert(guest.group == tabs)
focused = nil
local third = window("browser", mail5)
callbacks["window.open"](third)
assert(third.group == tabs and tabs.current == guest, "a guest does not close the tabs")

-- The user made this group. Only its new window has a place.
local free = window("free", mail5)
local own = group({ free, window("mail", mail5) })
W.restore_groups()
assert(#own.members == 2)
`)
  // A workspace without tabs in the document. The group is the work of the user.
  runLua(`${tabsPrelude()}
${tabLines({ mail: { workspace: 5, slots: [2] }, calc: { workspace: 5, slots: [] } })}
W.start_groups()
local own = group({ window("term", mail5), window("editor", mail5) })
local function open(class)
  local win = window(class, mail5)
  own:add(win)
  callbacks["window.open"](win)
  return win
end
assert(not open("mail").group, "it has a place")
assert(open("calc").group == own, "any place is also this one")
assert(open("guest").group == own)
own:add(window("mail", mail5))
assert(open("mail").group == own, "the user put this app in the group")
`)
})

test("an app that loses its tabs in the document leaves the group", { skip: !luaAvailable }, () => {
  const { browser, ...rest } = sharedPins
  const load = (pins) => `do
${Model.LUA_RUNTIME}
${tabLines(pins)}
W.start_groups()
end
`
  const moved = (pin) => load({ ...rest, browser: { workspace: 5, ...pin } })
  runLua(`${tabsPrelude()}
local browser, notes, more = window("browser", mail5), window("notes", mail5), window("notes", mail5)
${load(sharedPins)}
assert(browser.group == notes.group and notes.group == more.group)
local tabs = browser.group
${moved({ slots: [2] })}
assert(not browser.group and notes.group == tabs and #tabs.members == 2)
${load(sharedPins)}
assert(browser.group == tabs)
${moved({ slots: [3], group: 1 })}
assert(browser.group and browser.group ~= tabs, "it has tabs in another place")
${load(sharedPins)}
assert(browser.group == notes.group and #browser.group.members == 3)
${load(rest)}
assert(not browser.group, "it left the workspace")

-- All apps of the place move together, so nothing leaves.
${load(sharedPins)}
tabs = browser.group
${load({ ...rest, browser: { workspace: 5, slots: [3], group: 1 }, "^(notes|org.notes)$": { workspace: 5, slots: [3], group: 1 } })}
assert(browser.group == tabs and #tabs.members == 3)
${load({})}
assert(not browser.group and not notes.group and not more.group)
`)
})

test("a tab group keeps its place when another tab comes to the front", { skip: !luaAvailable }, () => {
  runLua(`${tabsPrelude()}
${tabLines(sharedPins)}
local guest, mail = window("guest", mail5), window("mail", mail5)
local browser, first = window("browser", mail5), window("first", mail5)
group({ guest, mail, browser })
for _, front in ipairs({ guest, mail, browser }) do
  local pick = W.assign({ { window = first }, { window = front } }, 2)
  assert(pick[1] == 1 and pick[2] == 2, "the place of the app with tabs")
end
local own = group({ window("guest", mail5), window("mail", mail5) })
local pick = W.assign({ { window = first }, { window = own.members[1] } }, 2)
assert(pick[1] == 2 and pick[2] == 1, "the place of the first app that has one")
`)
})

test("an app leaves the tabs of other apps before it goes to another workspace", { skip: !luaAvailable }, () => {
  runLua(`${tabsPrelude()}
hl.dsp.window.move = function(args) return function()
  for _, member in ipairs(args.window.group and args.window.group.members or { args.window }) do
    member.workspace = workspaces[args.workspace]
  end
end end
hl.get_windows = function(query)
  local out = {}
  for _, win in ipairs(windows) do
    if not query or win.class == query.class then out[#out + 1] = win end
  end
  return out
end
local a, b, c = window("browser", mail5), window("notes", mail5), window("notes", mail5)
W.set_workspace("5", TABBED)
W.start_groups()
settle()
do ${Model.gatherAppLua("notes", 2)} end
assert(a.workspace == mail5 and b.workspace == normal and c.workspace == normal)
assert(not b.group and not c.group and #a.group.members == 1)

-- Its own tabs go along, and a locked group stays.
group({ b, c })
do ${Model.gatherAppLua("notes", 5)} end
assert(b.workspace == mail5 and c.workspace == mail5 and b.group == c.group)
settle()
assert(a.group == b.group)
getmetatable(a.group).__index.locked = true
do ${Model.gatherAppLua("notes", 2)} end
assert(a.workspace == mail5 and b.workspace == mail5)
`)
})

test("an app leaves a tab group that the user made", { skip: !luaAvailable }, () => {
  const run = (match) => `do ${Model.ungroupAppLua(match, 5)} end`
  runLua(`${tabsPrelude()}
local a, b, c = window("browser", mail5), window("notes", mail5), window("notes", mail5)
local made = group({ a, b, c })
${run("notes")}
assert(a.group == made and not b.group and not c.group)
${run("browser")}
assert(not a.group)
local locked = group({ b, c }, true)
${run("notes")}
assert(b.group == locked)
W.set_workspace("5", TABBED)
W.start_groups()
settle()
${run("browser")}
assert(a.group, "all windows are tabs there")
`)
  assert.equal(Model.ungroupAppLua("^(note.*)$", 5), "")
})

test("the apps of a place become tabs, and separate windows again", () => {
  const config = Model.normalizeConfig({ profiles: [{ name: "default", pins: {
    browser: { workspace: 5, slots: [2] }, notes: { workspace: 5, slots: [2, 3] },
    foot: { workspace: 5, slots: [1], group: 3 }, mail: { workspace: 4, slots: [2] }
  } }] })
  const pins = () => Model.activeProfile(config).pins
  assert.deepEqual(Model.placeTabs(Model.pinsForWorkspace(config, 5), 2), { apps: ["browser", "notes"], on: false, count: 0 })
  assert.deepEqual(Model.placeTabs(Model.pinsForWorkspace(config, 5), 1), { apps: ["foot"], on: true, count: 3 })
  assert.deepEqual(Model.placeTabs(Model.pinsForWorkspace(config, 5), 4), { apps: [], on: false, count: 0 })

  Model.setPlaceTabs(config, 5, 2, true)
  assert.deepEqual([pins().browser.group, pins().notes.group, pins().notes.slots], [1, 2, [2]], "2 places are 2 windows")
  assert.equal(pins().mail.group, undefined, "another workspace keeps its windows")
  assert.equal(Model.placeTabs(Model.pinsForWorkspace(config, 5), 2).on, true)
  Model.setPlaceTabs(config, 5, 2, false)
  assert.deepEqual([pins().browser.group, pins().notes.group, pins().notes.slots], [undefined, undefined, [2]])

  Model.setPlaceTabs(config, 5, 1, true)
  assert.equal(pins().foot.group, 3, "a number of tabs stays")
})

test("a place gives an app its tabs, and takes them back", () => {
  const config = Model.normalizeConfig({ profiles: [{ name: "default", pins: {
    browser: { workspace: 5, slots: [2], group: 1 }, notes: { workspace: 5, slots: [2], group: 1 },
    foot: { workspace: 5, slots: [1, 3] }, mail: { workspace: 5, slots: [4], group: 3 }
  } }] })
  const aim = (match, place, workspace) => {
    const { slots, group } = Model.aimedPin(config, workspace || 5, match, place)
    return [slots, group]
  }
  assert.deepEqual(aim("new", 2), [[2], 1], "one more tab")
  assert.deepEqual(aim("new", 1), [[1], 0])
  assert.deepEqual(aim("new", 0), [[], 0])
  assert.deepEqual(aim("foot", 4), [[4], 1], "tabs are in one place")
  assert.deepEqual(aim("foot", 5), [[1, 3, 5], 0])
  assert.deepEqual(aim("foot", 3), [[1], 0])
  assert.deepEqual(aim("browser", 1), [[1], 0], "a window again")
  assert.deepEqual(aim("browser", 2), [[], 0])
  assert.deepEqual(aim("mail", 1), [[1], 3], "a number of tabs stays")
  assert.deepEqual(aim("mail", 4), [[], 3])
  // To another workspace, where place 2 has no tabs.
  assert.deepEqual(aim("browser", 0, 6), [[2], 0])
  assert.deepEqual(aim("foot", 0, 6), [[1, 3], 0])
})

// --------------------------------------------------------------- weights

test("weights are stored as percentages so a weight is readable on its own", () => {
  assert.deepEqual(Model.normalizeWeights([1, 2, 1]), [25, 50, 25])
  assert.deepEqual(Model.normalizeWeights([25, 50, 25]), [25, 50, 25])
  assert.deepEqual(Model.normalizeWeights([]), [100])
})

test("normalized weights always sum to exactly 100, including thirds", () => {
  const cases = [[1, 1, 1], [1, 1, 1, 1, 1, 1, 1], [61.8, 38.2], [7, 3], [1, 2, 3, 4]]
  for (const input of cases) {
    const sum = Model.normalizeWeights(input).reduce((a, b) => a + b, 0)
    assert.equal(Math.round(sum * 100) / 100, 100, `sum for ${input}`)
  }
})

test("garbage weights degrade to something usable instead of throwing", () => {
  assert.deepEqual(Model.normalizeWeights(["x", null, undefined]), Model.normalizeWeights([5, 5, 5]))
  assert.deepEqual(Model.normalizeWeights([0, 0]), [50, 50])
  assert.deepEqual(Model.normalizeWeights([-4, -4]), [50, 50])
  assert.equal(Model.normalizeWeights(null).length, 1)
})

test("a layout cannot grow past the slot cap", () => {
  const wide = new Array(40).fill(1)
  assert.equal(Model.normalizeWeights(wide).length, Model.MAX_SLOTS)
  const full = Model.normalizeLayout({ weights: Model.evenWeights(Model.MAX_SLOTS) })
  assert.equal(Model.steppedShape(full, 1), null)
  assert.equal(Model.splitPlace(full, 1, "across"), null)
})

// --------------------------------------------------------------- dividers

test("dividers are the cumulative edges the canvas draws", () => {
  assert.deepEqual(Model.dividerPositions([25, 50, 25]), [25, 75])
  assert.deepEqual(Model.dividerPositions([100]), [])
})

test("dragging a divider moves only the two slots it separates", () => {
  const moved = Model.setDivider([25, 50, 25], 0, 40, { snap: false })
  assert.deepEqual(moved, [40, 35, 25])
  assert.equal(moved.reduce((a, b) => a + b, 0), 100)
})

test("a divider cannot be dragged through its neighbours", () => {
  const crushed = Model.setDivider([25, 50, 25], 1, 5, { snap: false })
  assert.equal(crushed[1], Model.MIN_WEIGHT)
  assert.ok(crushed.every((w) => w >= Model.MIN_WEIGHT), `got ${crushed}`)

  const stretched = Model.setDivider([25, 50, 25], 1, 99, { snap: false })
  assert.equal(stretched[2], Model.MIN_WEIGHT)
})

test("dragging snaps to ratios that are impossible to hit by hand", () => {
  assert.equal(Model.setDivider([50, 50], 0, 33.6, { snap: true })[0], 33.33)
  assert.equal(Model.setDivider([50, 50], 0, 61.2, { snap: true })[0], 61.8)
  // Far from any snap point, the drag is left exactly where the user put it.
  assert.equal(Model.setDivider([50, 50], 0, 45, { snap: true })[0], 45)
  assert.equal(Model.setDivider([50, 50], 0, 33.6, { snap: false })[0], 33.6)
})

test("an out-of-range divider index is ignored rather than corrupting the layout", () => {
  assert.deepEqual(Model.setDivider([25, 50, 25], 9, 40, {}), [25, 50, 25])
  assert.deepEqual(Model.setDivider([25, 50, 25], -1, 40, {}), [25, 50, 25])
})

// ------------------------------------------------------------- shape edits

// Where each place is on screen, by its number: "x y w h" in percent.
const spots = (layout, shape, windows) => {
  const next = Model.normalizeLayout(Object.assign({}, layout, shape))
  return Model.slotRects(next, windows || Model.totalCells(next.cells))
    .map((r) => [r.x, r.y, r.w, r.h].map((v) => Math.round(v * 100)).join(" "))
}

test("a place keeps its number while a divider moves", () => {
  // The first window has place 1. If the number went to the widest column, both
  // windows would trade sides as soon as the divider passes the middle.
  const even = Model.normalizeLayout({ id: "e", weights: [50, 50] })
  const dragged = Model.resizedShape(even, 2, [40, 60], even.cells)
  assert.deepEqual(spots(even, dragged), ["0 0 40 100", "40 0 60 100"])

  // The document keeps it, and only when it says something new.
  const stored = Model.normalizeLayout(Object.assign({}, even, dragged))
  assert.deepEqual(stored.numbers, [1, 2])
  assert.equal(Model.normalizeLayout(Object.assign({}, stored, { weights: [60, 40] })).numbers, undefined)
  assert.deepEqual(Model.placeNumbers(Model.normalizeLayout({ weights: [25, 50, 25] })), [2, 1, 3])

  // A list that does not name each place once is ignored.
  for (const numbers of [[1, 1], [1], [1, 2, 3], [0, 1], ["a", 1], [1.5, 2], "21", null]) {
    assert.equal(Model.normalizeLayout({ weights: [40, 60], numbers }).numbers, undefined, JSON.stringify(numbers))
  }
  assert.equal(Model.normalizeLayout({ kind: "grid", numbers: [1, 2] }).numbers, undefined)

  // "Even out" is a new set of sizes too.
  const focus = Model.normalizeLayout({ weights: [25, 50, 25] })
  const evened = Model.shapeEven(focus.weights, focus.cells)
  assert.deepEqual(Model.resizedShape(focus, 0, evened.weights, evened.cells).numbers, [2, 1, 3])
})

test("a window past the last place does not move the ones that are open", () => {
  // The stack is in the first column here, which is not the last to fill.
  const layout = { weights: [60, 40], overflow: "first" }
  assert.deepEqual(spots(layout, {}, 2), ["0 0 60 100", "60 0 40 100"])
  assert.deepEqual(spots(layout, {}, 3), ["0 0 60 50", "60 0 40 100", "0 50 60 50"])

  for (const overflow of ["last", "first", "extend"]) {
    for (const weights of [[60, 40], [40, 60], [25, 50, 25], [50, 25, 25], [20, 30, 50]]) {
      const spec = Model.normalizeLayout({ weights, overflow })
      const base = Model.placeAddresses(spec, weights.length).map((at) => at.slot)
      for (let n = weights.length + 1; n <= 8; n++) {
        assert.deepEqual(Model.placeAddresses(spec, n).map((at) => at.slot).slice(0, weights.length), base,
          `${overflow} ${weights} with ${n} windows`)
      }
    }
  }
})

test("a split cuts one place, and the new half has the last number", () => {
  const focus = Model.normalizeLayout({ weights: [25, 50, 25] })
  assert.deepEqual(spots(focus, Model.splitPlace(focus, 1, "across")),
    ["25 0 50 50", "0 0 25 100", "75 0 25 100", "25 50 50 50"])
  assert.deepEqual(spots(focus, Model.splitPlace(focus, 1, "along")),
    ["25 0 25 100", "0 0 25 100", "75 0 25 100", "50 0 25 100"])

  // In a layout of rows the two directions trade places.
  const rows = Model.normalizeLayout({ weights: [50, 50], orientation: "rows" })
  assert.deepEqual(spots(rows, Model.splitPlace(rows, 1, "along")), ["0 0 100 25", "0 50 100 50", "0 25 100 25"])

  // Half of a column that is cut already: only this half is cut again.
  const stacked = Model.normalizeLayout({ weights: [60, 40], cells: [1, 2] })
  assert.deepEqual(spots(stacked, Model.splitPlace(stacked, 3, "along")),
    ["0 0 60 100", "60 0 40 50", "60 50 20 50", "80 50 20 50"])
  assert.deepEqual(spots(stacked, Model.splitPlace(stacked, 3, "across")),
    ["0 0 60 100", "60 0 40 50", "60 50 40 25", "60 75 40 25"])

  assert.equal(Model.splitPlace(focus, 9, "along"), null)
  assert.equal(Model.splitPlace(Model.normalizeLayout({ kind: "grid" }), 1, "along"), null)
})

test("a cut goes through the tile that is drawn", () => {
  // Three windows in two places: tile 3 is the lower half of a stack that the
  // layout does not have. The cut writes the stack down first.
  const main = Model.normalizeLayout({ weights: [60, 40] })
  assert.deepEqual(spots(main, Model.splitPlace(main, 3, "along", 3)),
    ["0 0 60 100", "60 0 40 50", "60 50 20 50", "80 50 20 50"])
  // A cut somewhere else leaves the stack a stack.
  assert.equal(Model.totalCells(Model.splitPlace(main, 1, "across", 3).cells), 3)

  // The windows that get a place stay where they are, also in another column.
  const first = Model.normalizeLayout({ weights: [60, 40], overflow: "first" })
  const grown = Model.growForCount(first.weights, first.cells, "first", 3)
  assert.deepEqual(spots(first, Model.resizedShape(first, 3, grown.weights, grown.cells)), spots(first, {}, 3))
})

test("places that join or go close up the numbers above them", () => {
  const spec = Model.normalizeLayout({ weights: [60, 40], cells: [1, [50, { weight: 50, parts: [50, 50] }]] })
  assert.deepEqual(spots(spec, {}), ["0 0 60 100", "60 0 40 50", "60 50 20 50", "80 50 20 50"])

  // The innermost cut is undone first.
  const once = Model.mergePlaces(spec, 4)
  assert.deepEqual(spots(spec, once), ["0 0 60 100", "60 0 40 50", "60 50 40 50"])
  assert.deepEqual(once.moved, { 1: 1, 2: 2, 3: 3, 4: 3 })
  const column = Model.mergePlaces(spec, 2)
  assert.deepEqual(spots(spec, column), ["0 0 60 100", "60 0 40 100"])
  assert.deepEqual(column.moved, { 1: 1, 2: 2, 3: 2, 4: 2 })
  assert.equal(Model.mergePlaces(spec, 1), null)

  // A place that goes leaves its room to the one before it.
  const focus = Model.normalizeLayout({ weights: [25, 50, 25] })
  const without = Model.removePlace(focus, 1)
  assert.deepEqual(spots(focus, without), ["0 0 75 100", "75 0 25 100"])
  assert.deepEqual(without.moved, { 1: 0, 2: 1, 3: 2 })
  assert.deepEqual(spots(focus, Model.removePlace(focus, 2)), ["0 0 75 100", "75 0 25 100"])
  assert.deepEqual(spots(spec, Model.removePlace(spec, 3)), ["0 0 60 100", "60 0 40 50", "60 50 40 50"])
  assert.deepEqual(spots(spec, Model.removePlace(spec, 2)), ["0 0 60 100", "60 0 20 100", "80 0 20 100"])
  assert.equal(Model.removePlace(Model.normalizeLayout({ weights: [100] }), 1), null)
})

test("the menu of a place offers what can be done with it", () => {
  const spec = Model.normalizeLayout({ weights: [60, 40], cells: [1, 2] })
  assert.deepEqual(Model.placeActions(spec, 1), { split: true, merge: false, remove: "column" })
  assert.deepEqual(Model.placeActions(spec, 2), { split: true, merge: true, remove: "place" })
  assert.equal(Model.placeActions(Model.normalizeLayout({ weights: [50, 50], orientation: "rows" }), 1).remove, "row")
  assert.deepEqual(Model.placeActions(Model.normalizeLayout({ weights: [100] }), 1), { split: true, merge: false, remove: "" })
  assert.equal(Model.placeActions(Model.normalizeLayout({ weights: Model.evenWeights(Model.MAX_SLOTS) }), 1).split, false)
  // A tile that only an extra window draws can be cut, and there is nothing to
  // take out of the layout.
  assert.deepEqual(Model.placeActions(Model.normalizeLayout({ weights: [60, 40] }), 3), { split: true, merge: false, remove: "" })
})

test("the column buttons keep an even layout even, and less undoes more", () => {
  const step = (layout, by) => Object.assign({}, layout, Model.steppedShape(layout, by))
  const plain = ({ weights, cells }) => ({ weights, cells })
  const layout = (weights, cells) => Model.normalizeLayout({ weights, cells })

  const thirds = step(layout([50, 50]), 1)
  assert.deepEqual(spots(thirds, {}), ["0 0 33 100", "33 0 33 100", "67 0 33 100"])
  assert.deepEqual(plain(step(thirds, -1)), { weights: [50, 50], cells: [[100], [100]] })
  assert.deepEqual(step(layout([100]), 1).weights, [50, 50])

  // A shape with a main column keeps it, and no place moves to another number.
  const wide = step(layout([62, 38]), 1)
  assert.deepEqual(spots(wide, {}), ["0 0 31 100", "62 0 38 100", "31 0 31 100"])
  assert.deepEqual(plain(step(wide, -1)), { weights: [62, 38], cells: [[100], [100]] })
  assert.deepEqual(step(layout([20, 60, 20]), -1).weights, [20, 80])

  // The column that is cut into places stays, and the other one goes.
  assert.deepEqual(plain(step(layout([60, 20, 20], [1, 1, 2]), -1)), { weights: [60, 40], cells: [[100], [50, 50]] })
  assert.deepEqual(plain(step(layout([60, 20, 20], [1, 2, 1]), -1)), { weights: [60, 40], cells: [[100], [50, 50]] })

  assert.equal(Model.steppedShape(layout([100]), -1), null)
  assert.equal(Model.steppedShape(Model.normalizeLayout({ kind: "grid" }), 1), null)
})

test("a place carried onto the edge of another takes its number along", () => {
  // Carry the first column onto the top of the second: the column it came from
  // is gone, the one it landed on is cut into a top and a bottom, and the third
  // takes its share of the room.
  const three = Model.normalizeLayout({ weights: [100 / 3, 100 / 3, 100 / 3] })
  const dropped = Model.movePlace(three, 1, 2, "top")
  assert.deepEqual(spots(three, dropped), ["0 0 50 50", "0 50 50 50", "50 0 50 100"])
  assert.deepEqual(dropped.moved, { 1: 1, 2: 2, 3: 3 })

  // Onto a side instead, and the target becomes two columns.
  assert.deepEqual(spots(three, Model.movePlace(three, 1, 3, "right")), ["75 0 25 100", "0 0 50 100", "50 0 25 100"])

  // A part of a column takes either cut. Along the grain it divides, which is
  // what makes a stacked half into two columns.
  const split = Model.normalizeLayout({ weights: [60, 40], cells: [1, 2] })
  assert.deepEqual(Model.dropDirections(split, 2), { left: true, right: true, top: true, bottom: true })
  assert.deepEqual(spots(split, Model.movePlace(split, 1, 2, "left")), ["0 0 50 50", "50 0 50 50", "0 50 100 50"])
  assert.deepEqual(spots(split, Model.movePlace(split, 1, 2, "bottom")), ["0 25 100 25", "0 0 100 25", "0 50 100 50"])
  // Inside one column too.
  assert.deepEqual(spots(split, Model.movePlace(split, 3, 2, "right")), ["0 0 60 100", "60 0 20 100", "80 0 20 100"])

  const rows = Model.normalizeLayout({ weights: [50, 50], orientation: "rows" })
  assert.deepEqual(spots(rows, Model.movePlace(rows, 1, 2, "left")), ["0 0 50 100", "50 0 50 100"])

  // Nonsense is refused rather than half-applied.
  assert.equal(Model.movePlace(three, 1, 1, "top"), null)
  assert.equal(Model.movePlace(three, 1, 9, "top"), null)
  assert.equal(Model.movePlace(three, 1, 2, "middle"), null)
  assert.equal(Model.movePlace(Model.normalizeLayout({ kind: "grid" }), 1, 2, "top"), null)
})

test("the apps follow when the numbers of their places change", () => {
  const config = Model.normalizeConfig({
    layouts: [{ id: "mine", weights: [25, 50, 25] }, { id: "other", weights: [50, 50] }],
    profiles: [
      { name: "home", fallback: "other", assignments: { 1: "mine", 3: "other" }, monitors: { "DP-1": "mine" },
        pins: { left: { workspace: "1", slots: [2] }, middle: { workspace: "1", slots: [1] },
          both: { workspace: "1", slots: [1, 3] }, side: { workspace: "5", slots: [3] }, far: { workspace: "3", slots: [2] } },
        catches: { mine: { term: [3], gone: [1] }, other: { term: [2] } } },
      { name: "work", fallback: "mine", pins: { chat: { workspace: "7", slots: [3] } } }
    ], activeProfile: "home"
  })
  // Without the middle column the left one is place 1, and the right one is 2.
  Model.applyShape(config, "mine", Model.removePlace(config.layouts[0], 1), { 5: "DP-1" })
  const [home, work] = config.profiles
  assert.deepEqual(config.layouts[0].weights, [75, 25])
  assert.deepEqual(Object.keys(home.pins).map((app) => [app, home.pins[app].slots]),
    [["left", [1]], ["middle", []], ["both", [2]], ["side", [2]], ["far", [2]]])
  assert.deepEqual(Object.keys(home.catches.mine), ["term"])
  assert.deepEqual(home.catches.mine.term.slots, [2])
  assert.deepEqual(home.catches.other.term.slots, [2])
  assert.deepEqual(work.pins.chat.slots, [2])

  // The apps of places that join share the place that stays.
  const joined = Model.normalizeConfig({
    layouts: [{ id: "mine", weights: [60, 40], cells: [1, 2] }],
    profiles: [{ name: "a", fallback: "mine", pins: { x: { workspace: "1", slots: [2] }, y: { workspace: "1", slots: [2, 3] } } }]
  })
  Model.applyShape(joined, "mine", Model.mergePlaces(joined.layouts[0], 3), {})
  assert.deepEqual([joined.profiles[0].pins.x.slots, joined.profiles[0].pins.y.slots], [[2], [2]])
})

test("an empty place trades its number, so the window goes there", () => {
  const focus = Model.normalizeLayout({ weights: [25, 50, 25] })
  const traded = Model.swappedNumbers(focus, 1, 3)
  assert.deepEqual(spots(focus, traded), ["75 0 25 100", "0 0 25 100", "25 0 50 100"])
  // On another workspace with this layout the apps stay in their columns.
  assert.deepEqual(traded.moved, { 1: 3, 3: 1 })
  assert.equal(Model.swappedNumbers(focus, 1, 1), null)
  assert.equal(Model.swappedNumbers(focus, 1, 4), null)

  assert.equal(Model.changesShape(focus, traded), true)
  assert.equal(Model.changesShape(focus, Model.resizedShape(focus, 0, focus.weights, focus.cells)), false)
  assert.equal(Model.changesShape(focus, null), false)
})

test("a swap of two tiles moves the windows that are in them", { skip: !luaAvailable }, () => {
  assert.equal(Model.swapWindowsLua("1", 1, 1), "")
  assert.equal(Model.swapWindowsLua("1", 0, 2), "")
  const out = runLua([
    lua_prelude(), Model.LUA_RUNTIME, Model.layoutSpecLua({ id: "f", weights: [25, 50, 25] }),
    "SWAPS = {}",
    "hl.dsp.window.swap = function(spec) return spec end",
    "hl.dispatch = function(spec) SWAPS[#SWAPS + 1] = spec.window .. ' ' .. spec.target end",
    "local function target(address, class)",
    "  return { window = { address = address, class = class, workspace = { id = 1 } }, place = function() end }",
    "end",
    // The pinned app is the third window and takes place 1.
    "W.slots['1'] = { mail = { 1 } }",
    "W.place('f', { area = { x = 0, y = 0, w = 100, h = 100 }, targets = { target('0xa', 'a'), target('0xb', 'b'), target('0xc', 'mail') } })",
    Model.swapWindowsLua("1", 2, 3), Model.swapWindowsLua("1", 2, 4), Model.swapWindowsLua("9", 1, 2),
    "print(table.concat(SWAPS, '|'))"
  ].join("\n"))
  assert.equal(out.trim(), "address:0xa address:0xb")
})

test("a trade leaves the pointer where it is", { skip: !luaAvailable }, () => {
  runLua(`${lua_prelude()}
local pointer, moves = { x = 10, y = 20 }, 0
hl.get_cursor_pos = function() return { x = pointer.x, y = pointer.y } end
hl.dsp.cursor = { move = function(at) return function() pointer, moves = { x = at.x, y = at.y }, moves + 1 end end }
hl.dsp.window.swap = function() return function() if not still then pointer = { x = 500, y = 500 } end end end
hl.dispatch = function(action) action() end
${Model.LUA_RUNTIME}
W.windows = { ["1"] = { "0xa", "0xb", "0xc" } }
${Model.swapWindowsLua("1", 1, 2)}
assert(pointer.x == 10 and pointer.y == 20 and moves == 1)
${Model.arrangeWindowsLua(1, ["0xc", "0xa", "0xb"])}
assert(pointer.x == 10 and pointer.y == 20 and moves == 2, "one move after all trades")
-- With cursor.no_warps, Hyprland does not move it, so there is nothing to put back.
still = true
${Model.swapWindowsLua("1", 1, 2)}
assert(moves == 2)
hl.get_cursor_pos = nil
${Model.swapWindowsLua("1", 1, 2)}
`)
})

// --------------------------------------------------------------- geometry

function totalArea(rects) {
  return rects.reduce((sum, r) => sum + r.w * r.h, 0)
}

function overlaps(a, b) {
  return a.x < b.x + b.w - 1e-9 && b.x < a.x + a.w - 1e-9 &&
    a.y < b.y + b.h - 1e-9 && b.y < a.y + a.h - 1e-9
}

test("25/50/25 with three windows is exactly 25/50/25", () => {
  // The shape, independent of which window goes where — see the fill-order
  // test below for that half.
  const rects = Model.slotRects({ weights: [25, 50, 25] }, 3).slice()
  rects.sort((a, b) => a.x - b.x)
  assert.deepEqual(rects, [
    { x: 0, y: 0, w: 0.25, h: 1 },
    { x: 0.25, y: 0, w: 0.5, h: 1 },
    { x: 0.75, y: 0, w: 0.25, h: 1 }
  ])
})

test("a single window gets the whole workspace, unless the layout holds its shape", () => {
  for (const layout of Model.presets()) {
    const rects = Model.slotRects(layout, 1)
    assert.equal(rects.length, 1, `preset ${layout.id}`)
    if (layout.underfill === "hold") {
      // It sits in the main slot, which is somewhere inside the screen rather
      // than filling it.
      assert.ok(rects[0].w < 1, `preset ${layout.id} holds its width`)
      assert.ok(rects[0].x > 0, `preset ${layout.id} stays off the left edge`)
    } else {
      assert.deepEqual(rects[0], { x: 0, y: 0, w: 1, h: 1 }, `preset ${layout.id}`)
    }
  }
})

test("fewer windows than slots rescales the shape instead of leaving a hole", () => {
  const rects = Model.slotRects({ weights: [25, 50, 25], underfill: "rescale" }, 2)
  assert.equal(rects.length, 2)
  assert.equal(Math.round(totalArea(rects) * 1000) / 1000, 1)
  // The main slot survives and the first window keeps it; the runner-up slot
  // is the wider of the two edges, so the split is 2/3 and 1/3.
  assert.equal(Math.round(rects[0].w * 1000) / 1000, 0.667)
  assert.equal(Math.round(rects[1].w * 1000) / 1000, 0.333)
})

test("the first window lands in the layout's main area, not at the edge", () => {
  // 25/50/25 with three windows: window 1 takes the centre, then the sides.
  const focus = Model.slotRects({ weights: [25, 50, 25] }, 3)
  assert.deepEqual(focus, [
    { x: 0.25, y: 0, w: 0.5, h: 1 },
    { x: 0, y: 0, w: 0.25, h: 1 },
    { x: 0.75, y: 0, w: 0.25, h: 1 }
  ])

  // A main/side layout already put the first window in the main slot, and
  // still does; mirrored, the first window follows the main slot to the right.
  assert.equal(Model.slotRects({ weights: [60, 40] }, 2)[0].x, 0)
  assert.equal(Model.slotRects({ weights: [40, 60] }, 2)[0].x, 0.4)

  // An even split has no main area, so it fills in reading order.
  assert.equal(Model.slotRects({ weights: [50, 50] }, 2)[0].x, 0)
  assert.equal(Model.slotRects({ kind: "ratio", weights: [100 / 3, 100 / 3, 100 / 3] }, 3)[0].x, 0)
})

test("a centred layout stays centred when it is not full", () => {
  const focus = { weights: [25, 50, 25], underfill: "hold" }

  // One window: the middle 50%, with the side slots left empty. Rescaling here
  // would blow it up to fullscreen and lose the point of the layout.
  assert.deepEqual(Model.slotRects(focus, 1), [{ x: 0.25, y: 0, w: 0.5, h: 1 }])

  // Two: the main slot has not moved, and the runner-up takes its own place.
  assert.deepEqual(Model.slotRects(focus, 2), [
    { x: 0.25, y: 0, w: 0.5, h: 1 },
    { x: 0, y: 0, w: 0.25, h: 1 }
  ])

  // Full, and beyond, is unchanged by the setting.
  assert.deepEqual(Model.slotRects(focus, 3), Model.slotRects({ weights: [25, 50, 25] }, 3))
  assert.deepEqual(Model.slotRects(focus, 5), Model.slotRects({ weights: [25, 50, 25] }, 5))
})

test("a lone window fills the screen when the layout has no centre to keep", () => {
  assert.deepEqual(Model.slotRects({ weights: [60, 40] }, 1), [{ x: 0, y: 0, w: 1, h: 1 }])
  assert.deepEqual(Model.slotRects({ weights: [50, 50] }, 1), [{ x: 0, y: 0, w: 1, h: 1 }])
  assert.deepEqual(Model.slotRects({ weights: [25, 50, 25], underfill: "rescale" }, 1),
    [{ x: 0, y: 0, w: 1, h: 1 }])
})

test("a layout holds its shape when its main area is interior", () => {
  // Derived from the shape, so a layout the user drags into a centred form
  // gets it too — and one written before the setting existed does not need a
  // migration to behave right.
  assert.equal(Model.defaultUnderfill([25, 50, 25]), "hold")
  assert.equal(Model.defaultUnderfill([20, 60, 20]), "hold")
  assert.equal(Model.defaultUnderfill([10, 40, 40, 10]), "hold")

  // Main slot against an edge: nothing to keep centred.
  assert.equal(Model.defaultUnderfill([60, 40]), "rescale")
  assert.equal(Model.defaultUnderfill([40, 60]), "rescale")
  assert.equal(Model.defaultUnderfill([61.8, 38.2]), "rescale")
  // No main slot at all.
  assert.equal(Model.defaultUnderfill([50, 50]), "rescale")
  assert.equal(Model.defaultUnderfill([100 / 3, 100 / 3, 100 / 3]), "rescale")
  assert.equal(Model.defaultUnderfill([]), "rescale")

  const held = {}
  for (const preset of Model.presets()) held[preset.id] = preset.underfill
  assert.equal(held.focus, "hold")
  assert.equal(held["wide-centre"], "hold")
  assert.equal(held.main, "rescale")
  assert.equal(held.even, "rescale")
  assert.equal(held.thirds, "rescale")
})

test("an explicit underfill setting beats the shape", () => {
  assert.equal(Model.normalizeLayout({ weights: [25, 50, 25], underfill: "rescale" }).underfill, "rescale")
  assert.equal(Model.normalizeLayout({ weights: [60, 40], underfill: "hold" }).underfill, "hold")
  assert.equal(Model.normalizeLayout({ weights: [25, 50, 25], underfill: "nonsense" }).underfill, "hold")
})

test("fill order can be pinned back to reading order", () => {
  const positional = Model.slotRects({ weights: [25, 50, 25], fill: "order" }, 3)
  assert.equal(positional[0].x, 0)
  assert.equal(positional[1].x, 0.25)
  assert.equal(positional[2].x, 0.75)
})

test("overflow windows keep filling the slot they belong to, in order", () => {
  // 25/50/25 with five windows: centre, left, then three stacked on the right.
  const rects = Model.slotRects({ weights: [25, 50, 25], overflow: "last" }, 5)
  assert.equal(rects[0].x, 0.25)
  assert.equal(rects[1].x, 0)
  for (const r of rects.slice(2)) assert.equal(r.x, 0.75)
  assert.deepEqual(rects.slice(2).map((r) => Math.round(r.y * 100) / 100), [0, 0.33, 0.67])
})

test("extra windows stack inside the overflow slot", () => {
  const rects = Model.slotRects({ weights: [25, 50, 25], overflow: "last" }, 5)
  assert.equal(rects.length, 5)
  // Windows 3..5 share the trailing 25% column, split vertically.
  for (const r of rects.slice(2)) assert.equal(r.w, 0.25)
  assert.deepEqual(rects.slice(2).map((r) => Math.round(r.h * 1000) / 1000), [0.333, 0.333, 0.333])
})

test("overflow can stack into the first slot instead", () => {
  const rects = Model.slotRects({ weights: [40, 60], overflow: "first" }, 4)
  assert.equal(rects.length, 4)
  // The 60% slot is the main one, so it takes window 1; the rest stack left.
  assert.equal(rects[0].x, 0.4)
  assert.equal(rects[0].h, 1)
  for (const r of rects.slice(1)) assert.equal(r.x, 0)
})

test("extend overflow grows new slots at the trailing width", () => {
  const rects = Model.slotRects({ weights: [60, 40], overflow: "extend" }, 3)
  assert.equal(rects.length, 3)
  for (const r of rects) assert.equal(r.h, 1)
  assert.equal(Math.round(rects[0].w * 1000) / 1000, 0.429)
  assert.equal(rects[0].x, 0)
})

test("a tie in slot width is broken by position, never at random", () => {
  // table.sort in Lua is unstable, so an even split could otherwise hand
  // window 1 to a different slot on each recalculation.
  assert.deepEqual(Model.fillOrder([25, 25, 25, 25]), [0, 1, 2, 3])
  assert.deepEqual(Model.fillOrder([25, 50, 25]), [1, 0, 2])
  assert.deepEqual(Model.fillOrder([20, 60, 20]), [1, 0, 2])
  assert.deepEqual(Model.fillOrder([100]), [0])
})

test("row orientation transposes the layout without changing the ratios", () => {
  const columns = Model.slotRects({ weights: [25, 50, 25], orientation: "columns" }, 3)
  const rows = Model.slotRects({ weights: [25, 50, 25], orientation: "rows" }, 3)
  assert.deepEqual(rows.map((r) => ({ x: r.y, y: r.x, w: r.h, h: r.w })), columns)
})

test("a short final grid row stretches instead of leaving a ragged edge", () => {
  const rects = Model.slotRects({ kind: "grid", gridColumns: 3 }, 5)
  assert.equal(rects.length, 5)
  assert.deepEqual(rects.slice(3).map((r) => Math.round(r.w * 100) / 100), [0.5, 0.5])
})

test("a held layout leaves real gaps, and that is the point", () => {
  const rects = Model.slotRects({ weights: [25, 50, 25], underfill: "hold" }, 2)
  assert.equal(totalArea(rects), 0.75)
  for (let i = 0; i < rects.length; i++) {
    for (let j = i + 1; j < rects.length; j++) {
      assert.ok(!overlaps(rects[i], rects[j]), "held slots still must not overlap")
    }
  }
})

test("every layout tiles the workspace with no gaps and no overlap", () => {
  const layouts = Model.presets().concat([
    Model.normalizeLayout({ weights: [25, 50, 25], overflow: "first" }),
    Model.normalizeLayout({ weights: [70, 30], orientation: "rows", overflow: "extend" }),
    Model.normalizeLayout({ kind: "grid", gridColumns: 3 })
  ])
  for (const layout of layouts) {
    for (let n = 1; n <= 12; n++) {
      const rects = Model.slotRects(layout, n)
      assert.equal(rects.length, n, `${layout.id} with ${n} windows`)
      // A "hold" layout deliberately leaves empty slots, so only the ones that
      // promise to fill the screen are held to it.
      if (layout.underfill !== "hold" || n >= layout.weights.length) {
        assert.equal(Math.round(totalArea(rects) * 1000) / 1000, 1,
          `${layout.id} with ${n} windows covers the workspace`)
      }
      for (let i = 0; i < rects.length; i++) {
        for (let j = i + 1; j < rects.length; j++) {
          assert.ok(!overlaps(rects[i], rects[j]),
            `${layout.id} with ${n} windows: slot ${i} overlaps ${j}`)
        }
      }
    }
  }
})

test("zero windows produce no rectangles", () => {
  assert.deepEqual(Model.slotRects({ weights: [50, 50] }, 0), [])
})

// ----------------------------------------------------------------- config

test("a fresh config ships the preset library and one profile", () => {
  const config = Model.defaultConfig()
  assert.equal(config.profiles.length, 1)
  assert.equal(config.activeProfile, "default")
  assert.ok(config.layouts.length >= 8)
  // An install changes nothing on its own. Omarchy has a default layout of its
  // own, and a rule from here would replace it on every workspace.
  assert.equal(config.profiles[0].fallback, Model.UNMANAGED)
  for (const workspace of [1, 7, 121, "name:code"]) {
    assert.equal(Model.isWorkspaceManaged(config, workspace, "DP-1"), false, String(workspace))
  }
  assert.doesNotMatch(Model.generateLua(config, [1, 2, 3], {}, { "DP-1": 0 }), /^W\.set_workspace\(/m)
  assert.equal(Model.statusLine(config, 1, ""), "workspace 1 · Omarchy layout · from Omarchy · profile default")
})

test("a choice to leave a workspace alone works at each level", () => {
  const config = Model.normalizeConfig({
    layouts: [{ id: "focus", weights: [25, 50, 25] }],
    profiles: [{ name: "d", fallback: "focus", monitors: { "DP-2": "hyprland" },
      assignments: { 3: "hyprland", 12: "master" } }]
  })
  const managed = (ws, mon) => Model.isWorkspaceManaged(config, ws, mon)
  assert.equal(managed(1, "DP-1"), true, "the default of the profile")
  assert.equal(managed(3, "DP-1"), false, "an exception for one workspace")
  assert.equal(managed(11, "DP-2"), false, "an exception for one monitor")
  assert.equal(managed(12, "DP-2"), true, "a workspace beats its monitor")
  const lua = Model.generateLua(config, [1, 3, 11, 12], { 11: "DP-2", 12: "DP-2" })
  assert.match(lua, /^W\.set_workspace\("1", "lua:omarchy-wsl-focus"\)$/m)
  assert.match(lua, /^W\.set_workspace\("12", "master"\)$/m)
  assert.doesNotMatch(lua, /^W\.set_workspace\("(3|11)"/m)

  // The marker is only written when something else would claim the workspace.
  const draft = JSON.parse(JSON.stringify(config))
  Model.releaseWorkspace(draft, draft.profiles[0], 12, "DP-2")
  assert.equal(draft.profiles[0].assignments["12"], undefined)
  Model.releaseWorkspace(draft, draft.profiles[0], 1, "DP-1")
  assert.equal(draft.profiles[0].assignments["1"], "hyprland")

  // No layout can take the name, or a workspace could never be let go.
  const taken = Model.normalizeConfig({ layouts: [{ id: "hyprland", weights: [50, 50] }, { id: "monocle", weights: [50, 50] }] })
  assert.equal(taken.layouts.some((l) => Model.isReservedLayout(l.id)), false)
  // An older document says what it said before.
  assert.equal(Model.normalizeProfile({ fallback: "dwindle" }, []).fallback, "dwindle")
  assert.equal(Model.isWorkspaceManaged({ profiles: [Model.normalizeProfile({ fallback: "dwindle" }, [])] }, 4), true)
})

test("the library starts with the choice to let Omarchy decide", () => {
  const config = Model.normalizeConfig({ layouts: [{ id: "mine", name: "Mine", weights: [70, 30] }] })
  const library = Model.layoutLibrary(config)
  assert.deepEqual(library.map((entry) => entry.id), ["hyprland", "dwindle", "master", "scrolling", "monocle", "mine"])
  assert.deepEqual(library.map((entry) => entry.builtin), [true, true, true, true, true, false])
  assert.equal(library[5].note, "Mine: 70 / 30")
  // Each entry is a valid choice for a workspace, and each picture draws.
  for (const entry of library) {
    const profile = Model.normalizeProfile({ assignments: { 1: entry.id } }, config.layouts)
    assert.equal(profile.assignments["1"], entry.id)
    if (entry.thumb) assert.ok(Model.slotRects(entry.thumb, 3).length > 0, entry.id)
  }
  // A drag changes the layout in memory. The library must show that one.
  assert.equal(library[5].thumb, config.layouts[0])
})

test("the panel can say where the layout of a workspace comes from", () => {
  const config = Model.normalizeConfig({ profiles: [{ name: "default", assignments: { 1: "focus", 2: "hyprland" },
    monitors: { "DP-1": "golden" } }] })
  assert.equal(Model.layoutSource(config, 1, "DP-1"), "workspace")
  assert.equal(Model.layoutSource(config, 2, "DP-1"), "")
  assert.equal(Model.layoutSource(config, 3, "DP-1"), "monitor")
  assert.equal(Model.layoutSource(config, 3, "eDP-1"), "")
  // Without its own choice, workspace 1 follows the monitor. On another
  // monitor it has nothing to follow.
  assert.equal(Model.inheritsLayout(config, 1, "DP-1"), true)
  assert.equal(Model.inheritsLayout(config, 1, "eDP-1"), false)
  config.profiles[0].fallback = "even"
  assert.equal(Model.layoutSource(config, 3, "eDP-1"), "all")
  assert.equal(Model.inheritsLayout(config, 1, "eDP-1"), true)
  assert.match(Model.statusLine(config, 3, "eDP-1"), /Even \(50 \/ 50\) · from profile default/)
  assert.match(Model.statusLine(config, 3, "DP-1"), /from monitor DP-1/)
})

test("a wide pick knows which narrower choices it takes away", () => {
  const config = Model.normalizeConfig({ profiles: [{ name: "default", assignments: { 1: "focus", 2: "even", 3: "main" },
    monitors: { "DP-1": "golden" } }] })
  const on = { 1: "DP-1", 2: "eDP-1", 3: "DP-1" }
  const count = (target, monitor) => Model.overruledChoices(config, { target, monitor, workspaceMonitors: on })
  assert.deepEqual(count("workspace", "DP-1"), { workspaces: 0, monitors: 0 })
  assert.deepEqual(count("monitor", "DP-1"), { workspaces: 2, monitors: 0 })
  assert.deepEqual(count("all", "DP-1"), { workspaces: 3, monitors: 1 })
  // The count is right: this is what the pick does.
  for (const [target, left] of [["workspace", 3], ["monitor", 1], ["all", 0]]) {
    const draft = JSON.parse(JSON.stringify(config))
    Model.claimLayout(draft, draft.profiles[0], { target, workspace: "1", monitor: "DP-1", workspaceMonitors: on }, "thirds")
    assert.equal(Object.keys(draft.profiles[0].assignments).length, left, target)
  }
})

test("even out keeps each place and makes them equal", () => {
  const shape = Model.shapeEven([70, 30], [[100], [20, { weight: 80, parts: [90, 10] }]])
  assert.deepEqual(shape.weights, [50, 50])
  assert.equal(Model.totalCells(shape.cells), 4)
  const rects = Model.slotRects({ weights: shape.weights, cells: shape.cells }, 4)
  assert.deepEqual(rects.map((rect) => [rect.w, rect.h]), [[0.5, 1], [0.5, 0.5], [0.25, 0.5], [0.25, 0.5]])
})

test("the workspace strip reaches both edges", () => {
  const ten = Model.stripBoxes(Array(10).fill(34), 398, 4)
  assert.equal(ten[0].x, 0)
  assert.equal(ten[9].x + ten[9].width, 398)
  assert.ok(ten.every((box) => box.row === 0 && box.width >= 36 && box.width <= 37))
  for (let i = 1; i < 10; i++) assert.ok(Math.abs(ten[i].x - ten[i - 1].x - ten[i - 1].width - 4) <= 1)
  // A second row uses the same size as the first one.
  const twelve = Model.stripBoxes(Array(12).fill(34), 398, 4)
  assert.deepEqual(twelve.slice(9).map((box) => box.row), [0, 1, 1])
  assert.ok(Math.abs(twelve[10].width - twelve[0].width) <= 1)
  // 2 chips do not become 2 wide bars.
  assert.equal(Model.stripBoxes([34, 34], 398, 4)[1].width, 51)
  assert.deepEqual(Model.stripBoxes([], 398, 4), [])
})

test("the arrow keys walk the panel from section to section", () => {
  const zones = [
    { key: "strip", count: 10, columns: 10 }, { key: "empty", count: 0, columns: 4 },
    { key: "library", count: 14, columns: 6 }, { key: "search", count: 1, columns: 1 }
  ]
  const move = (zone, index, dx, dy) => {
    const next = Model.movedCursor(zones, zone, index, dx, dy)
    return next && next.zone + " " + next.index
  }
  assert.equal(move("strip", 0, 1, 0), "strip 1")
  assert.equal(move("strip", 9, 1, 0), "strip 9")
  // Down skips a section with nothing in it, and lands below the same spot.
  assert.equal(move("strip", 0, 0, 1), "library 0")
  assert.equal(move("strip", 9, 0, 1), "library 5")
  assert.equal(move("library", 2, 0, 1), "library 8")
  assert.equal(move("library", 10, 0, 1), "library 13", "the last row is short")
  assert.equal(move("library", 13, 0, 1), "search 0")
  assert.equal(move("search", 0, 0, -1), "library 12")
  assert.equal(move("library", 5, 0, -1), "strip 9")
  assert.equal(move("strip", 3, 0, -1), "strip 3")
  assert.equal(move("search", 0, 0, 1), "search 0")
  // A section can lose stops, or go away, while the cursor is in it.
  assert.equal(move("library", 40, 1, 0), "library 13")
  assert.equal(move("empty", 0, 0, 1), null)
  assert.equal(move("", 0, 0, 1), null)
})

test("restoring defaults hands every workspace back to Hyprland", () => {
  // What the Restore defaults button writes. The reset is only real if no
  // workspace is left claimed, otherwise the user would still be tiling under
  // this plugin after asking not to.
  const fresh = Model.defaultConfig()
  assert.deepEqual(fresh.profiles[0].assignments, {})
  assert.doesNotMatch(Model.generateLua(fresh, [1, 4, 7]), /^W\.set_workspace\(/m)
})

test("restoring defaults is wired to a two-press button", () => {
  const qml = fs.readFileSync(path.join(__dirname, "..", "Panel.qml"), "utf8")
  assert.match(qml, /function restoreDefaults\(\)/)
  assert.match(qml, /store\.save\(Model\.defaultConfig\(\)\)/)
  // Guarded by the same arm-then-confirm as the delete buttons, and Escape
  // disarms so a primed reset cannot outlive the panel.
  assert.match(qml, /key === "restore" && root\.armDelete\("restore"\)\) root\.restoreDefaults\(\)/)
  assert.match(qml, /if \(root\.armedDelete !== ""\) root\.armedDelete = ""/)
})

test("a corrupt config is repaired rather than rejected", () => {
  for (const input of [null, undefined, 42, "nonsense", [], { layouts: "no" }]) {
    const config = Model.normalizeConfig(input)
    assert.ok(config.layouts.length > 0)
    assert.ok(config.profiles.length > 0)
    assert.ok(Model.findProfile(config, config.activeProfile))
  }
})

test("an assignment to a deleted layout falls back instead of pinning a ghost", () => {
  const config = Model.normalizeConfig({
    layouts: [{ id: "focus", name: "Focus", weights: [25, 50, 25] }],
    profiles: [{ name: "work", fallback: "dwindle", assignments: { 1: "focus", 2: "gone" } }],
    activeProfile: "work"
  })
  assert.equal(Model.layoutIdForWorkspace(config, 1), "focus")
  assert.equal(Model.layoutIdForWorkspace(config, 2), "dwindle")
  assert.equal(Model.layoutIdForWorkspace(config, 7), "dwindle")
})

test("workspace keys preserve named workspaces and reject special ones", () => {
  assert.equal(Model.normalizeWorkspaceId("special:scratchpad"), null)
  assert.equal(Model.normalizeWorkspaceKey("browser"), "name:browser")
  assert.equal(Model.normalizeWorkspaceKey("name:browser"), "name:browser")
  assert.equal(Model.normalizeWorkspaceKey("name:123"), "name:123")
  assert.equal(Model.normalizeWorkspaceKey("0"), null)
  assert.equal(Model.normalizeWorkspaceKey("-3"), null)
  assert.equal(Model.normalizeWorkspaceKey(1.5), null)
  assert.equal(Model.normalizeWorkspaceKey({ id: 2, name: "2" }), "2")
  assert.equal(Model.normalizeWorkspaceKey({ id: -1337, name: "browser" }), "name:browser")
  assert.equal(Model.normalizeWorkspaceKey({ id: -1338, name: "special:scratchpad", special: true }), null)
  assert.equal(Model.normalizeWorkspaceKey("special:scratchpad"), null)
  assert.equal(Model.normalizeWorkspaceKey("name:special:scratchpad"), null)
  assert.equal(Model.normalizeWorkspaceKey("special"), null)
  assert.equal(Model.normalizeWorkspaceKey("bad\nname"), null)
  assert.equal(Model.workspaceLabel("name:browser"), "browser")
  assert.equal(Model.normalizeWorkspaceId(0), null)
  assert.equal(Model.normalizeWorkspaceId(-3), null)
  assert.equal(Model.normalizeWorkspaceId(Model.MAX_WORKSPACE_ID + 1), null)
  assert.equal(Model.normalizeWorkspaceId("4"), "4")
  assert.equal(Model.normalizeWorkspaceId(121), "121")
})

test("an unknown active profile falls back to a real one", () => {
  const config = Model.normalizeConfig({
    profiles: [{ name: "work" }],
    activeProfile: "missing"
  })
  assert.equal(config.activeProfile, "work")
})

test("ids stay unique and url-safe so they can name a Hyprland layout", () => {
  const config = Model.defaultConfig()
  assert.equal(Model.slugify("Wide Centre!"), "wide-centre")
  assert.equal(Model.slugify("   "), "layout")
  assert.equal(Model.uniqueLayoutId(config, "focus"), "focus-2")
  assert.match(Model.luaLayoutName("wide centre"), /^[a-z0-9-]+$/)
})

test("every shipped preset survives normalization", () => {
  // A preset whose id collides with a Hyprland built-in is dropped by
  // normalizeConfig, so it would vanish from the library without a word.
  const presets = Model.presets()
  const config = Model.defaultConfig()
  assert.equal(config.layouts.length, presets.length)
  for (const preset of presets) {
    assert.ok(Model.findLayout(config, preset.id), `preset ${preset.id} survived`)
    assert.ok(!Model.isBuiltin(preset.id), `preset ${preset.id} does not shadow a built-in`)
  }
})

test("an eval payload never opens with a dash", () => {
  // hyprctl reads a leading "-" as a flag, and Lua comments start with "--",
  // so a payload with a comment banner would be parsed as garbage and dropped.
  const payloads = [
    Model.generateLua(Model.defaultConfig(), [1]),
    Model.livePreviewLua(Model.presets()[0]),
    "-- nothing but a comment"
  ]
  for (const payload of payloads) {
    const args = Model.hyprctlEvalArgs(payload)
    assert.equal(args[0], "hyprctl")
    assert.equal(args[1], "eval")
    assert.ok(!args[2].startsWith("-"), `payload starts with: ${args[2].slice(0, 20)}`)
  }
})

test("wrapping a payload for eval keeps it valid Lua",
  { skip: luaAvailable ? false : "lua interpreter not installed" }, () => {
    const wrapped = Model.hyprctlEvalArgs(Model.generateLua(Model.defaultConfig(), [1]))[2]
    const output = runLua([
      lua_prelude(),
      wrapped,
      'print(_G.__omarchy_wsl and "registered" or "missing")'
    ].join("\n"))
    assert.equal(output.trim(), "registered")
  })

test("a layout may not squat on a built-in layout name", () => {
  const config = Model.normalizeConfig({
    layouts: [{ id: "dwindle", name: "Dwindle", weights: [50, 50] },
      { id: "mine", name: "Mine", weights: [50, 50] }]
  })
  assert.equal(Model.findLayout(config, "dwindle"), null)
  assert.ok(Model.findLayout(config, "mine"))
})

test("profile names do not collide", () => {
  const config = Model.normalizeConfig({ profiles: [{ name: "work" }, { name: "work 2" }] })
  assert.equal(Model.uniqueProfileName(config, "work"), "work 3")
  assert.equal(Model.uniqueProfileName(config, "home"), "home")
})

// -------------------------------------------------------------------- lua

test("built-in layouts pass through, ours are namespaced under lua:", () => {
  assert.equal(Model.luaLayoutRef("dwindle"), "dwindle")
  assert.equal(Model.luaLayoutRef("scrolling"), "scrolling")
  assert.equal(Model.luaLayoutRef("focus"), "lua:omarchy-wsl-focus")
})

test("generated Lua registers every layout and rules every managed workspace", () => {
  const config = Model.defaultConfig()
  config.profiles[0].fallback = "dwindle"
  const lua = Model.generateLua(config, [1, 2, 3])
  for (const layout of config.layouts) {
    assert.match(lua, new RegExp(`W\\.register\\("${layout.id}"\\)`), `register ${layout.id}`)
    assert.ok(lua.includes(`W.specs["${layout.id}"]`), `spec ${layout.id}`)
  }
  for (let w = 1; w <= 10; w++) {
    assert.ok(lua.includes(`W.set_workspace("${w}", "dwindle")`), `workspace ${w}`)
  }
})

test("switching profiles releases workspaces the previous profile had claimed", () => {
  const config = Model.normalizeConfig({
    layouts: [{ id: "focus", name: "Focus", weights: [25, 50, 25] }],
    profiles: [
      { name: "work", fallback: "dwindle", assignments: { 3: "focus" } },
      { name: "plain", fallback: "dwindle", assignments: {} }
    ],
    activeProfile: "plain"
  })
  const lua = Model.generateLua(config, [3])
  assert.ok(lua.includes('W.set_workspace("3", "dwindle")'))
  assert.ok(!lua.includes('W.set_workspace("3", "lua:omarchy-wsl-focus")'))
})

test("repeated workspace syncs update an existing rule in place",
  { skip: luaAvailable ? false : "lua interpreter not installed" }, () => {
    const first = Model.generateLua({
      layouts: [{ id: "focus", name: "Focus", weights: [25, 50, 25] }],
      profiles: [{ name: "work", fallback: "dwindle", assignments: { 1: "focus" } }],
      activeProfile: "work"
    }, [1])
    const second = Model.generateLua({
      layouts: [{ id: "wide", name: "Wide", weights: [60, 40] }],
      profiles: [{ name: "work", fallback: "dwindle", assignments: { 1: "wide" } }],
      activeProfile: "work"
    }, [1])

    // Hyprland upserts workspace rules by selector. Seed an existing rule with
    // fields the plugin does not own so the regression catches disabling or
    // replacing it during the second generated sync.
    const source = [
      'local rules_by_selector = { ["1"] = { workspace = "1", layout = "dwindle", enabled = true, monitor = "DP-1", persistent = true } }',
      'rules_by_selector["1"].set_enabled = function(self, enabled) self.enabled = enabled end',
      "hl = { layout = { register = function() end },",
      "  workspace_rule = function(spec)",
      "    local existing = rules_by_selector[spec.workspace]",
      "    if existing then existing.layout = spec.layout; return existing end",
      "    spec.enabled = true; rules_by_selector[spec.workspace] = spec; return spec",
      "  end,",
      "  dispatch = function() end, dsp = { layout = function() end, window = { move = function() end } } }",
      first,
      'local original = W.rules["1"]',
      second,
      'local updated = W.rules["1"]',
      'assert(updated == original, "same selector must reuse the existing rule")',
      'assert(updated.enabled == true, "sync must leave the rule enabled")',
      'assert(updated.monitor == "DP-1", "sync must preserve the monitor")',
      'assert(updated.persistent == true, "sync must preserve persistence")',
      'assert(updated.layout == "lua:omarchy-wsl-wide", "sync must update the layout")',
      'print("ok")'
    ].join("\n")

    assert.equal(runLua(source).trim(), "ok")
  })

test("a workspace that exists but is past 10 still gets a rule", () => {
  const ids = Model.managedWorkspaceIds(Model.defaultConfig(), [42])
  assert.ok(ids.includes("42"))
  assert.deepEqual(ids.slice(0, 3), ["1", "2", "3"])
})

test("named live workspaces get stable rules", () => {
  const config = Model.normalizeConfig({
    layouts: [{ id: "focus", name: "Focus", weights: [25, 50, 25] }],
    profiles: [{ name: "work", fallback: "dwindle", assignments: { "name:browser": "focus" } }],
    activeProfile: "work"
  })
  const ids = Model.managedWorkspaceIds(config, [
    { id: -1337, name: "browser" },
    { id: -1339, name: "code" }
  ])
  assert.deepEqual(ids, ["name:browser", "name:code"])
  const lua = Model.generateLua(config, [
    { id: -1337, name: "browser" },
    { id: -1339, name: "code" }
  ])
  assert.match(lua, /W\.set_workspace\("name:browser", "lua:omarchy-wsl-focus"\)/)
  assert.doesNotMatch(lua, /W\.set_workspace\("name:code",/)
})

test("named workspace keys flow through pins, autostart, commands, and state", () => {
  const config = Model.normalizeConfig({
    layouts: [{ id: "focus", name: "Focus", weights: [25, 50, 25] }],
    profiles: [{
      name: "work",
      fallback: "dwindle",
      assignments: { "name:browser": "focus" },
      pins: { firefox: { workspace: "name:browser", slots: [2] } },
      autostart: ["name:browser", 3]
    }],
    activeProfile: "work"
  })

  assert.equal(Model.layoutIdForWorkspace(config, "browser"), "focus")
  assert.deepEqual(Model.pinsForWorkspace(config, "name:browser").map((pin) => pin.workspace), ["name:browser"])
  assert.deepEqual(Model.slotApps(config, "browser"), [[], ["firefox"]])
  assert.equal(Model.isAutostart(config, "browser"), true)
  assert.deepEqual(Model.toggledAutostart(["3"], "browser"), ["3", "name:browser"])
  assert.deepEqual(Model.withoutAutostart(["3", "name:browser"], "browser"), ["3"])
  assert.equal(Model.launchAppLua("firefox", "browser"),
    'hl.exec_cmd("firefox", { workspace = "name:browser silent" })')
  assert.equal(Model.focusWorkspaceCommand("browser"),
    "hyprctl dispatch 'hl.dsp.focus({ workspace = \"name:browser\" })'")
  assert.match(Model.focusWorkspaceCommand('name:Dev "Tools'), /workspace = "name:Dev \\"Tools"/)
  assert.ok(!Model.terminalClassFor("nvim", "browser").includes(":"))
  assert.notEqual(Model.terminalClassFor("nvim", "foo-bar"), Model.terminalClassFor("nvim", "foobar"))
  assert.ok(Model.gatherAppLua("firefox", "browser").includes('local target, own = "name:browser"'))
  assert.match(Model.statusLine(config, "browser", ""), /workspace browser · Focus/)

  const lua = Model.generateLua(config, [{ id: -1337, name: "browser" }])
  assert.match(lua, /W\.set_workspace\("name:browser", "lua:omarchy-wsl-focus"\)/)
  assert.match(lua, /W\.set_app\("firefox", .*"name:browser"\)/)
  assert.match(lua, /W\.set_slot\("name:browser", "firefox", \{ 2 \}\)/)

  const state = Model.stateJson(config, { "name:browser": "DP-1" }, [{ id: -1337, name: "browser" }])
  const browser = state.workspaces.find((workspace) => workspace.workspace === "name:browser")
  assert.equal(browser.layout, "focus")
  assert.equal(browser.monitor, "DP-1")
  assert.equal(browser.autostart, true)
})

test("the live preview payload is a no-op when the runtime is not loaded", () => {
  const lua = Model.livePreviewLua({ id: "focus", weights: [25, 50, 25] })
  assert.match(lua, /local W = _G\.__omarchy_wsl/)
  assert.match(lua, /^if W then$/m)
  assert.ok(!lua.includes("W.register("), "a drag must not re-register layouts")
})

test("the first drag on a shipped layout moves the windows of its workspace", { skip: !luaAvailable }, () => {
  // The drag edits a copy, and Hyprland still runs the shipped layout.
  const copy = { id: "custom-1", weights: [70, 30] }
  const out = runLua([
    lua_prelude(),
    "local function widths(ws, id)",
    "  local out = {}",
    "  local function target() return { window = { address = '0x1', class = 'a', workspace = ws },",
    "    place = function(_, box) out[#out + 1] = box.w end } end",
    "  _G.__omarchy_wsl.place(id, { area = { x = 0, y = 0, w = 100, h = 100 }, targets = { target(), target() } })",
    "  print(table.concat(out, ' '))",
    "end",
    "local one, web = { id = 1, name = '1' }, { id = -1337, name = 'web' }",
    Model.LUA_RUNTIME, Model.layoutSpecLua({ id: "even", weights: [50, 50] }),
    "widths(one, 'even')",
    Model.livePreviewLua(copy, "1"), "widths(one, 'even') widths(web, 'even') widths(one, 'custom-1')",
    Model.livePreviewLua(copy, "name:web"), "widths(one, 'even') widths(web, 'even')",
    // The workspace has a layout of its own, and the drag edits the one of the monitor.
    Model.livePreviewLua(copy, null), "widths(one, 'even')",
    // The sync after the drag ends the preview.
    Model.livePreviewLua(copy, "1"), Model.LUA_RUNTIME, Model.layoutSpecLua({ id: "even", weights: [50, 50] }),
    "widths(one, 'even')"
  ].join("\n"))
  assert.deepEqual(out.trim().split("\n"),
    ["50 50", "70 30", "50 50", "70 30", "50 50", "70 30", "50 50", "50 50"])
})

test("a drag previews the workspace only when that workspace uses the edited layout", () => {
  const staged = (target, change, id = "main") => {
    const config = Model.defaultConfig()
    config.layouts.push({ id: "custom-1", name: "Mine", weights: [60, 40], cells: [[100], [100]] })
    change(Model.activeProfile(config))
    const panel = {
      Model, assignTarget: target, selectedWorkspace: "2", selectedMonitor: "DP-1", selectedWindowCount: 2,
      workspaceMonitors: { 2: "DP-1" }, selectedLayout: Model.findLayout(config, id),
      store: { config, stage(edit) { edit(config) } }, calls: [],
      sync: { preview(layout, workspace) { panel.calls.push([Model.isPreset(layout.id), layout.weights, workspace]) } }
    }
    panel.root = panel
    for (const name of ["claim", "forkPreset", "stageShape"]) panel[name] = qmlFunction("Panel.qml", name, panel)
    panel.stageShape([70, 30], panel.selectedLayout.cells)
    return panel.calls
  }
  assert.deepEqual(staged("workspace", (profile) => { profile.assignments = { 2: "main" } }), [[false, [70, 30], "2"]])
  assert.deepEqual(staged("monitor", (profile) => { profile.monitors = { "DP-1": "main" } }), [[false, [70, 30], "2"]])
  assert.deepEqual(staged("all", (profile) => { profile.fallback = "main" }), [[false, [70, 30], "2"]])
  // The copy goes to each workspace on the monitor, also to one with its own layout.
  const own = (id) => (profile) => {
    profile.monitors = { "DP-1": id }
    profile.assignments = { 2: "grid" }
  }
  assert.deepEqual(staged("monitor", own("main")), [[false, [70, 30], "2"]])
  // A layout that is no longer shipped has no new copy, so the workspace keeps its own.
  assert.deepEqual(staged("monitor", own("custom-1"), "custom-1"), [[false, [70, 30], null]])
})

test("a hostile name cannot break out of the generated Lua", () => {
  const nasty = 'evil"\nW.rules = nil\n--'
  const config = Model.normalizeConfig({
    layouts: [{ id: "x", name: nasty, weights: [50, 50] }],
    profiles: [{ name: nasty, fallback: "dwindle" }]
  })
  assert.ok(!config.profiles[0].name.includes("\n"))
  assert.ok(!config.layouts[0].name.includes("\n"))

  // The name reaches a Lua comment. Prove it stays there: run the generated
  // file and check the sentinel the payload tried to clear is still standing.
  const lua = Model.generateLua(config, [1])
  if (luaAvailable) {
    const output = runLua([
      lua_prelude(),
      lua,
      'print(W.rules == nil and "BREACHED" or "intact")'
    ].join("\n"))
    assert.equal(output.trim(), "intact")
  }

  assert.equal(Model.sanitizeName("", "fallback"), "fallback")
  assert.equal(Model.sanitizeName("  spaced  out  ", "x"), "spaced out")
})

// ------------------------------------------------------------------- pins

test("a pin is keyed by the app, so an app can only live in one place", () => {
  const config = Model.normalizeConfig({
    profiles: [{ name: "default", fallback: "dwindle", pins: { firefox: 3, Slack: "2" } }],
    activeProfile: "default"
  })
  assert.deepEqual(Model.activeProfile(config).pins, {
    firefox: { workspace: "3", slots: [] },
    Slack: { workspace: "2", slots: [] }
  })
  assert.deepEqual(Model.pinsForWorkspace(config, 3),
    [{ match: "firefox", workspace: "3", slots: [], name: "", command: "" }])
  assert.deepEqual(Model.pinsForWorkspace(config, 9), [])
  assert.equal(Model.pinnedWorkspace(config, "firefox"), "3")
  assert.equal(Model.pinnedWorkspace(config, "nothing"), "")
})

test("the short form of a pin is the whole pin, so the JSON stays hand-writable", () => {
  // `"firefox": "3"` and the long form mean the same thing.
  assert.deepEqual(Model.normalizePin("3"), { workspace: "3", slots: [] })
  assert.deepEqual(Model.normalizePin({ workspace: 3, slot: 2 }), { workspace: "3", slots: [2] })
  // An app is not one window: two terminals can hold two places in the split.
  assert.deepEqual(Model.normalizePin({ workspace: 3, slots: [3, 1] }), { workspace: "3", slots: [1, 3] })
  assert.deepEqual(Model.normalizePin({ workspace: 3, slots: [2, 2] }), { workspace: "3", slots: [2] })
  // A slot that no layout could offer is not a reason to lose the pin.
  assert.deepEqual(Model.normalizePin({ workspace: 3, slot: 99 }), { workspace: "3", slots: [] })
  assert.deepEqual(Model.normalizePin({ workspace: 3, slot: "x" }), { workspace: "3", slots: [] })
  assert.equal(Model.normalizePin({ slot: 2 }), null)
  assert.equal(Model.normalizePin("special:scratchpad"), null)
})

test("a pin to a workspace that cannot hold one is dropped, not kept half-formed", () => {
  const config = Model.normalizeConfig({
    profiles: [{
      name: "default",
      fallback: "dwindle",
      pins: { firefox: "special:scratchpad", chromium: 0, "": 4, "  ": 5, ghostty: 2 }
    }],
    activeProfile: "default"
  })
  assert.deepEqual(Model.activeProfile(config).pins, { ghostty: { workspace: "2", slots: [] } })
})

test("only a match that reduces to plain class names can claim a slot", () => {
  assert.deepEqual(Model.slotKeys("firefox"), ["firefox"])
  // Dots are class names, not wildcards — reading them as regex would cost
  // every GTK app its slot.
  assert.deepEqual(Model.slotKeys("org.gnome.Nautilus"), ["org.gnome.Nautilus"])
  assert.deepEqual(Model.slotKeys("^(firefox|chromium)$"), ["firefox", "chromium"])
  assert.deepEqual(Model.slotKeys("^(fire.*)$"), [])
  assert.deepEqual(Model.slotKeys("foo[0-9]"), ["foo[0-9]"])
})

test("the search reads names as well as classes, and running beats installed", () => {
  const config = Model.normalizeConfig({
    profiles: [{ name: "default", fallback: "dwindle" }],
    activeProfile: "default"
  })
  const catalog = [
    { match: "org.gnome.Nautilus", name: "Files", command: "nautilus" },
    { match: "firefox", name: "Firefox", command: "firefox", running: true },
    { match: "firefox-developer-edition", name: "Firefox Developer Edition", command: "firefox-dev" },
    { match: "chromium", name: "Chromium", command: "chromium" }
  ]

  // An app is found by the word on its launcher, not only by its class.
  assert.deepEqual(
    Model.searchApps(config, 3, catalog, "files").rows.map((r) => r.match),
    ["org.gnome.Nautilus", "files"]
  )

  // The one with a window open comes first, then the name that starts with
  // what was typed.
  assert.deepEqual(
    Model.searchApps(config, 3, catalog, "firefox").rows.map((r) => r.name),
    ["Firefox", "Firefox Developer Edition"]
  )

  // A row says whether something on the machine can open it.
  const row = Model.searchApps(config, 3, catalog, "chromium").rows[0]
  assert.equal(row.launcher, "app")
  assert.equal(row.running, false)

  // A bare string is still a valid catalogue entry — a window class with no
  // desktop entry behind it.
  const plain = Model.searchApps(config, 3, ["mpv"], "mpv").rows[0]
  assert.equal(plain.name, "mpv")
  assert.equal(plain.launcher, "none")
})

test("opening an app can follow it to the destination workspace", () => {
  assert.equal(
    Model.launchAppLua("nautilus", 3),
    'hl.exec_cmd("nautilus", { workspace = "3 silent" })'
  )
  assert.equal(
    Model.launchAppLua("nautilus", 3, true),
    'hl.dispatch(hl.dsp.focus({ workspace = "3" }))\n' +
    'hl.exec_cmd("nautilus", { workspace = "3 silent" })'
  )
  assert.equal(Model.launchAppLua("", 3, true), "")
  assert.equal(Model.launchAppLua("nautilus", "special:x", true), "")
})

test("following launched apps is an opt-in profile setting", () => {
  const quiet = Model.normalizeProfile({ name: "quiet" }, [])
  const following = Model.normalizeProfile({ name: "following", followLaunch: true }, [])
  const repaired = Model.normalizeProfile({ name: "repaired", followLaunch: "true" }, [])

  assert.equal(quiet.followLaunch, false)
  assert.equal(following.followLaunch, true)
  assert.equal(repaired.followLaunch, false)
})

test("manual launches follow the profile setting while login launches stay silent", () => {
  const panel = fs.readFileSync(path.join(__dirname, "..", "Panel.qml"), "utf8")
  const sync = fs.readFileSync(path.join(__dirname, "..", "HyprlandSync.qml"), "utf8")

  assert.match(panel, /readonly property bool followLaunches: Model\.activeProfile\(config\)\.followLaunch/)
  assert.match(panel, /target\.followLaunch = !target\.followLaunch/)
  assert.match(panel, /sync\.launch\(command, workspace, followNext\)/)
  assert.match(panel, /onOpenRequested: root\.requestLaunch\(String\(root\.selectedWorkspace\), root\.followLaunches\)/)
  assert.match(panel, /root\.launchMissing\(plan\[i\]\.workspace, plan\[i\]\.apps, false\)/)
  assert.match(sync, /function launch\(command, workspaceId, follow\)/)
  assert.match(sync, /Model\.launchAppLua\(command, workspaceId, follow\)/)
})

test("a hostile command cannot break out of the launch payload",
  { skip: luaAvailable ? false : "lua interpreter not installed" }, () => {
    // This one matters more than the rest: breaking out here would run
    // arbitrary Lua inside the user's own compositor.
    const nasty = 'foot" }) BREACHED = true hl.exec_cmd("x'
    const output = runLua([
      "BREACHED = false",
      "SEEN = nil",
      "hl = { exec_cmd = function(cmd) SEEN = cmd end }",
      Model.launchAppLua(nasty, 3),
      'print(BREACHED and "BREACHED" or "intact")',
      'print(#SEEN)'
    ].join("\n"))
    const lines = output.trim().split("\n")
    assert.equal(lines[0], "intact")
    // The whole payload arrived as one string argument rather than as code.
    assert.equal(Number(lines[1]), nasty.length)
  })

test("the search is empty-handed until you type, then finds what is running", () => {
  const config = Model.normalizeConfig({
    layouts: [{ id: "focus", name: "Focus", weights: [25, 50, 25] }],
    profiles: [{
      name: "default",
      fallback: "dwindle",
      assignments: { 5: "focus" },
      pins: { ghostty: { workspace: 5, slot: 2 }, Slack: 3 }
    }],
    activeProfile: "default"
  })
  const running = ["Alacritty", "firefox", "ghostty", "Slack"]

  // Nothing typed: the workspace's own pins, so the section stays short.
  const idle = Model.searchApps(config, 5, running, "")
  assert.deepEqual(idle.rows.map((r) => r.match), ["ghostty"])
  assert.deepEqual(idle.rows[0].slots, [2])

  // Typing searches the catalogue, case-insensitively, and says where an app
  // already pinned elsewhere lives. A pin that has nothing to do with the
  // query drops out of the way while searching.
  const found = Model.searchApps(config, 5, running, "sla")
  assert.deepEqual(found.rows.map((r) => r.match), ["Slack", "sla"])
  assert.equal(found.rows[0].elsewhere, "3")
  assert.equal(found.rows[1].literal, true)

  // An exact hit is not doubled by the row that offers the query itself.
  const exact = Model.searchApps(config, 5, running, "firefox")
  assert.deepEqual(exact.rows.map((r) => r.match), ["firefox"])

  // Nothing matches: the query is still pinnable, which is how an app that is
  // not running yet gets a pin at all.
  const unknown = Model.searchApps(config, 5, running, "obsidian")
  assert.deepEqual(unknown.rows.map((r) => r.match), ["obsidian"])
  assert.equal(unknown.rows[0].literal, true)

  const capped = Model.searchApps(config, 5, ["a1", "a2", "a3", "a4"], "a", 2)
  assert.equal(capped.rows.filter((r) => !r.literal).length, 2)
  assert.equal(capped.hidden, 2)
})

test("a bare class is anchored, a regex is left as written", () => {
  assert.equal(Model.appPattern("firefox"), "^(firefox)$")
  // Anchoring matters: unanchored, `foot` would also claim `footclient`.
  assert.equal(Model.appPattern("org.gnome.Nautilus"), "^(org\\.gnome\\.Nautilus)$")
  assert.equal(Model.appPattern("^(firefox|chromium)$"), "^(firefox|chromium)$")
  assert.equal(Model.normalizeAppMatch("  firefox  "), "firefox")
  assert.equal(Model.normalizeAppMatch(""), null)
  assert.equal(Model.normalizeAppMatch("a\nb"), "ab")
})

test("the generated file installs a window rule per pin and clears the rest", () => {
  const config = Model.normalizeConfig({
    profiles: [{ name: "default", fallback: "dwindle", pins: { firefox: 3 } }],
    activeProfile: "default"
  })
  const lua = Model.generateLua(config, [1])
  assert.ok(lua.includes("W.reset_apps()"))
  assert.ok(lua.includes('W.set_app("firefox", "^(firefox)$", "3")'))
  // Slot 0 is "wherever it lands", so it teaches the layout nothing. The
  // runtime always defines W.set_slot; what must be absent is a call.
  assert.ok(!/^W\.set_slot\(/m.test(lua))

  // The last pin removed has to reach Hyprland as an absence, which only the
  // unconditional reset can express — there is no line left to carry it.
  const empty = Model.normalizeConfig({
    profiles: [{ name: "default", fallback: "dwindle" }],
    activeProfile: "default"
  })
  const cleared = Model.generateLua(empty, [1])
  assert.ok(cleared.includes("W.reset_apps()"))
  // The runtime always defines W.set_app; what must be gone is any call to it.
  assert.ok(!/^W\.set_app\(/m.test(cleared))
})

test("a following profile keeps background and unrelated windows silent", () => {
  const config = Model.normalizeConfig({
    profiles: [{
      name: "default",
      fallback: "dwindle",
      pins: { firefox: 3 },
      followLaunch: true
    }],
    activeProfile: "default"
  })
  const lua = Model.generateLua(config, [1])

  assert.ok(lua.includes('W.set_app("firefox", "^(firefox)$", "3")'))
  assert.ok(lua.includes('workspace = ws .. " silent"'))
  assert.doesNotMatch(lua, /background_launches|expect_background/)
  assert.deepEqual(lua.match(/dsp\.focus\([^)]*\)/g), ["dsp.focus({ window = focused })"], "only the window that had the focus gets it")
  assert.match(lua, /W\.follow_window = function\(\) end/)
})

test("a layout keeps a place for an app without moving it anywhere", () => {
  // The other half of #6: a pin answers "which workspace", a catch answers
  // "which place". An app you want on six workspaces cannot be pinned to one
  // of them, but every one of those workspaces can keep it a place.
  const config = Model.normalizeConfig({
    layouts: [{ id: "split", name: "Split", weights: [50, 50] }],
    profiles: [{
      name: "work",
      fallback: "dwindle",
      assignments: { 3: "split", 7: "split", 4: "dwindle" },
      catches: { split: { kitty: [2] } }
    }],
    activeProfile: "work"
  })

  const lua = Model.generateLua(config, [], {})
  assert.match(lua, /W\.set_slot\("3", "kitty", \{ 2 \}\)/)
  assert.match(lua, /W\.set_slot\("7", "kitty", \{ 2 \}\)/)
  assert.doesNotMatch(lua, /W\.set_slot\("4", "kitty"/)
  // Nothing is moved: a catch is slot targeting and not a window rule, which
  // is the entire difference between it and a pin.
  assert.doesNotMatch(lua, /W\.set_app\("kitty"/)

  // It follows the shape rather than the workspace: give the layout to another
  // workspace and the place comes with it.
  const moved = Model.normalizeConfig({
    layouts: [{ id: "split", name: "Split", weights: [50, 50] }],
    profiles: [{
      name: "work", fallback: "dwindle",
      assignments: { 9: "split" },
      catches: { split: { kitty: [2] } }
    }],
    activeProfile: "work"
  })
  assert.match(Model.generateLua(moved, [], {}), /W\.set_slot\("9", "kitty", \{ 2 \}\)/)

  // The panel draws both kinds of claim in the tile they hold.
  assert.deepEqual(Model.slotApps(config, 3), [[], ["kitty"]])
  assert.deepEqual(Model.slotApps(config, 4), [])
  assert.match(Model.statusLine(config, 3, ""), /caught kitty@2/)
})

test("a caught app takes its place on the layout's workspaces and nowhere else",
  { skip: luaAvailable ? false : "lua interpreter not installed" }, () => {
    const config = Model.normalizeConfig({
      layouts: [{ id: "split", name: "Split", weights: [50, 50] }],
      profiles: [{
        name: "work", fallback: "dwindle",
        assignments: { 3: "split" },
        catches: { split: { kitty: [2] } }
      }],
      activeProfile: "work"
    })
    const output = runLua([
      lua_prelude(),
      Model.generateLua(config, [], {}),
      "local W = _G.__omarchy_wsl",
      "local function pick(ws)",
      "  local targets = {",
      '    { window = { class = "kitty",    workspace = { id = ws } } },',
      '    { window = { class = "chromium", workspace = { id = ws } } }',
      "  }",
      "  local out = W.assign(targets, 2)",
      '  return out[1] .. "," .. out[2]',
      "end",
      "print(pick(3))",
      "print(pick(5))",
      "print(#PINS)"
    ].join("\n"))
    const lines = output.trim().split("\n")
    // Kitty opened first and still took the second place, because the shape
    // was keeping it — chromium closed ranks into the one it left.
    assert.equal(lines[0], "2,1")
    // Workspace 5 runs dwindle, so nothing was kept and they arrive in order.
    assert.equal(lines[1], "1,2")
    // And not one window rule: a catch never moves anything.
    assert.equal(lines[2], "0")
  })

test("a pin beats a catch, because it names the workspace", () => {
  // Both write W.slots[ws][class], and the later line wins, so the more
  // specific claim has to be emitted last.
  const config = Model.normalizeConfig({
    layouts: [{ id: "split", name: "Split", weights: [50, 50] }],
    profiles: [{
      name: "work", fallback: "dwindle",
      assignments: { 3: "split" },
      catches: { split: { kitty: [2] } },
      pins: { kitty: { workspace: 3, slots: [1] } }
    }],
    activeProfile: "work"
  })
  const lua = Model.generateLua(config, [], {})
  const caught = lua.indexOf('W.set_slot("3", "kitty", { 2 })')
  const pinned = lua.indexOf('W.set_slot("3", "kitty", { 1 })')
  assert.ok(caught >= 0 && pinned >= 0, "both claims are written")
  assert.ok(pinned > caught, "the pin is applied after the catch")
})

test("a catch is refused everywhere it could not mean anything", () => {
  const config = Model.normalizeConfig({
    layouts: [{ id: "split", name: "Split", weights: [50, 50] }],
    profiles: [{
      name: "work", fallback: "dwindle",
      catches: {
        split: { kitty: [2], foot: [], ghostty: [99], "": [1] },
        // A layout that was deleted, and one of Hyprland's own — a place
        // number means nothing in either.
        gone: { kitty: [1] },
        dwindle: { kitty: [1] }
      }
    }],
    activeProfile: "work"
  })
  const kept = Model.normalizeConfig(config).profiles[0].catches
  assert.deepEqual(Object.keys(kept), ["split"])
  assert.deepEqual(Object.keys(kept.split), ["kitty"])
  assert.deepEqual(kept.split.kitty.slots, [2])

  // The short form is the whole rule, so the JSON stays hand-writable.
  assert.deepEqual(Model.normalizeCatch([1, 2]).slots, [1, 2])
  // And the long one carries the readable name a raw class cannot say.
  const named = Model.normalizeCatch({ slots: [2, 1, 2], name: "Kitty" })
  assert.deepEqual(named.slots, [1, 2])
  assert.equal(named.name, "Kitty")
  assert.equal(Model.normalizeCatch([]), null)
})

test("a catch is a place number, so a swap renumbers it with the pins", () => {
  const rules = { kitty: { slots: [2] }, foot: { slots: [1] } }
  const swapped = Model.swappedCatches(rules, 1, 2)
  assert.deepEqual(swapped.kitty.slots, [1])
  assert.deepEqual(swapped.foot.slots, [2])
  // The name survives the round trip through a pin, which has nowhere to keep it.
  assert.equal(Model.swappedCatches({ kitty: { slots: [1], name: "Kitty" } }, 1, 2).kitty.name,
    "Kitty")
})

test("a slot reaches the layout as a class it can compare, or not at all", () => {
  const config = Model.normalizeConfig({
    profiles: [{
      name: "default",
      fallback: "dwindle",
      pins: {
        firefox: { workspace: 3, slot: 2 },
        "^(a|b)$": { workspace: 3, slot: 1 },
        "^(zoom.*)$": { workspace: 3, slot: 3 }
      }
    }],
    activeProfile: "default"
  })
  const lua = Model.generateLua(config, [1])
  // Keyed by workspace: an app pinned to slot 1 of one workspace must not
  // claim slot 1 of every other workspace it opens on.
  assert.ok(lua.includes('W.set_slot("3", "firefox", { 2 })'))
  assert.ok(lua.includes('W.set_slot("3", "a", { 1 })'))
  assert.ok(lua.includes('W.set_slot("3", "b", { 1 })'))
  // The layout callback has no regex engine, so this one keeps its workspace
  // and quietly goes without a slot.
  assert.ok(lua.includes('W.set_app("^(zoom.*)$"'))
  assert.ok(!/^W\.set_slot\(.*zoom/m.test(lua), "no slot line may carry a pattern")
})

test("a targeted window takes its slot and the rest close ranks",
  { skip: luaAvailable ? false : "lua interpreter not installed" }, () => {
    const source = [
      lua_prelude(),
      Model.LUA_RUNTIME,
      'W.slots = { ["1"] = { firefox = { 2 }, slack = { 3 } } }',
      'local function pick(classes)',
      '  local targets = {}',
      '  for i = 1, #classes do',
      '    targets[i] = { window = { class = classes[i], workspace = { id = 1 } } }',
      '  end',
      '  local out = W.assign(targets, #classes)',
      '  local parts = {}',
      '  for i = 1, #out do parts[i] = tostring(out[i]) end',
      '  return table.concat(parts, ",")',
      'end',
      'print(pick({ "foot", "firefox", "slack" }))',
      'print(pick({ "firefox" }))',
      'print(pick({ "slack", "foot" }))',
      'print(pick({ "firefox", "firefox" }))'
    ].join("\n")
    const lines = runLua(source).trim().split("\n")
    // firefox takes 2 and slack takes 3; foot fills what is left.
    assert.equal(lines[0], "1,2,3")
    // A slot nobody can have yet is ignored rather than held open.
    assert.equal(lines[1], "1")
    assert.equal(lines[2], "1,2")
    // Two windows of the same class: one gets the slot, the other queues.
    assert.equal(lines[3], "2,1")
  })

test("Lua slot assignment resolves named live workspaces",
  { skip: luaAvailable ? false : "lua interpreter not installed" }, () => {
    const source = [
      lua_prelude(),
      Model.LUA_RUNTIME,
      'W.slots = { ["name:browser"] = { firefox = { 2 } } }',
      'local targets = {',
      '  { window = { class = "firefox", workspace = { id = -1337, name = "browser" } } },',
      '  { window = { class = "foot", workspace = { id = -1337, name = "browser" } } }',
      '}',
      'local out = W.assign(targets, 2)',
      'print(out[1] .. "," .. out[2])'
    ].join("\n")
    assert.equal(runLua(source).trim(), "2,1")
  })

test("a place is claimed only on the workspace it was pinned to",
  { skip: luaAvailable ? false : "lua interpreter not installed" }, () => {
    // An app pinned to slot 1 of workspace 9 must not claim slot 1 of every
    // other workspace it opens on — which is what a class-keyed table did.
    const source = [
      lua_prelude(),
      Model.LUA_RUNTIME,
      'W.slots = { ["9"] = { cliamp = { 1 } } }',
      'local function pick(ws)',
      '  local targets = {',
      '    { window = { class = "Aether", workspace = { id = ws } } },',
      '    { window = { class = "cliamp", workspace = { id = ws } } }',
      '  }',
      '  local out = W.assign(targets, 2)',
      '  return out[1] .. "," .. out[2]',
      'end',
      'print(pick(9))',
      'print(pick(8))'
    ].join("\n")
    const lines = runLua(source).trim().split("\n")
    // On 9, cliamp takes the place it asked for and Aether fills the other.
    assert.equal(lines[0], "2,1")
    // On 8 it asked for nothing, so both keep the order they arrived in.
    assert.equal(lines[1], "1,2")
  })

test("one app can hold several places in the split",
  { skip: luaAvailable ? false : "lua interpreter not installed" }, () => {
    const config = Model.normalizeConfig({
      layouts: [{ id: "thirds", name: "Thirds", weights: [34, 33, 33] }],
      profiles: [{
        name: "default",
        fallback: "thirds",
        pins: { foot: { workspace: 9, slots: [1, 3] }, firefox: { workspace: 9, slot: 2 } }
      }],
      activeProfile: "default"
    })
    assert.ok(Model.generateLua(config, [9]).includes('W.set_slot("9", "foot", { 1, 3 })'))
    // The canvas writes the app into both of its tiles.
    assert.deepEqual(Model.slotApps(config, 9), [["foot"], ["firefox"], ["foot"]])

    const source = [
      lua_prelude(),
      Model.LUA_RUNTIME,
      'W.slots = { ["1"] = { foot = { 1, 3 }, firefox = { 2 } } }',
      'local function pick(classes)',
      '  local targets = {}',
      '  for i = 1, #classes do',
      '    targets[i] = { window = { class = classes[i], workspace = { id = 1 } } }',
      '  end',
      '  local out = W.assign(targets, #classes)',
      '  local parts = {}',
      '  for i = 1, #out do parts[i] = tostring(out[i]) end',
      '  return table.concat(parts, ",")',
      'end',
      'print(pick({ "foot", "foot", "firefox" }))',
      'print(pick({ "foot", "firefox", "foot" }))',
      'print(pick({ "foot", "foot", "foot" }))',
      'print(pick({ "foot", "foot" }))'
    ].join("\n")
    const lines = runLua(source).trim().split("\n")
    // The second window of the same app takes the next place on its list
    // rather than fighting the first for one.
    assert.equal(lines[0], "1,3,2")
    // Which window opened first does not change where the app ends up.
    assert.equal(lines[1], "1,2,3")
    // A third window has no place left on the list and fills the gap.
    assert.equal(lines[2], "1,3,2")
    // With only two rects, slot 3 does not exist yet.
    assert.equal(lines[3], "1,2")
  })

test("the pinned rule Hyprland receives is the one the config describes",
  { skip: luaAvailable ? false : "lua interpreter not installed" }, () => {
    const config = Model.normalizeConfig({
      profiles: [{ name: "default", fallback: "dwindle", pins: { firefox: 3 } }],
      activeProfile: "default"
    })
    const output = runLua([
      lua_prelude(),
      Model.generateLua(config, [1]),
      'local p = PINS[1]',
      'print(#PINS, p.match.class, p.workspace)'
    ].join("\n"))
    // "silent" is what stops a window opening on workspace 3 from dragging the
    // user's view there from wherever they are working.
    assert.equal(output.trim(), "1\t^(firefox)$\t3 silent")
  })

test("a hostile pin cannot break out of the generated Lua",
  { skip: luaAvailable ? false : "lua interpreter not installed" }, () => {
    const nasty = 'evil" }) W.rules = nil hl.window_rule({ name = "x'
    const config = Model.normalizeConfig({
      profiles: [{ name: "default", fallback: "dwindle", pins: { [nasty]: 3 } }],
      activeProfile: "default"
    })
    const output = runLua([
      lua_prelude(),
      Model.generateLua(config, [1]),
      'print(W.rules == nil and "BREACHED" or "intact")'
    ].join("\n"))
    assert.equal(output.trim(), "intact")
  })

test("gathering an app that is already running asks by class, not by pattern",
  { skip: luaAvailable ? false : "lua interpreter not installed" }, () => {
    assert.equal(Model.gatherAppLua("firefox", "special:x"), "")
    assert.equal(Model.gatherAppLua("", 3), "")

    const lua = Model.gatherAppLua("firefox", 3)
    // hl.get_windows matches a class exactly — handing it the anchored pattern
    // a window rule wants finds nothing at all, silently.
    assert.ok(lua.includes('{ "firefox" }'))
    assert.ok(!lua.includes("^(firefox)$"))
    assert.ok(lua.includes("follow = false"), "a gather must not drag the user's view along")
    assert.doesNotThrow(() => runLua(`${lua_prelude()}\n${lua}\nprint("ok")`))

    assert.ok(Model.gatherAppLua("^(a|b)$", 3).includes('{ "a", "b" }'))
    // A pattern that cannot be reduced to class names has nothing to ask for.
    assert.equal(Model.gatherAppLua("^(zoom.*)$", 3), "")
  })

test("pinning an app is wired to a click and brings its open windows along", () => {
  const qml = fs.readFileSync(path.join(__dirname, "..", "Panel.qml"), "utf8")
  assert.match(qml, /function pinApp\(match, name\)/)
  assert.match(qml, /root\.writePin\(draft, clean, \{ workspace: workspace, slots: next/)
  // Aiming at a tile an app already holds takes that one back.
  assert.match(qml, /if \(at === -1\) next\.push\(slot\)/)
  // A window rule only fires on open, so without the gather a pin would do
  // nothing to the app the user is looking at when they make it.
  assert.match(qml, /sync\.gather\(clean, workspace\)/)
  assert.match(qml, /function unpinApp\(match\)/)
  // Aiming at a tile in the canvas is what gives a pin its slot.
  assert.match(qml, /function selectSlot\(slot\)/)
  assert.match(qml, /onSlotClicked: function\(slot\) \{ root\.selectSlot\(slot\) \}/)
  // A letter in a text field must not move the keyboard cursor of the panel.
  assert.match(qml, /blocked: apps\.editing \|\| layoutTitle\.renaming \|\| \(root\.creatingProfile && profileInput\.activeFocus\)/)
  // A field that is hidden keeps the focus, so it must not block the keys.
  const editor = fs.readFileSync(path.join(__dirname, "..", "AppPinEditor.qml"), "utf8")
  assert.match(editor, /readonly property bool editing: opened && \(/)

  const sync = fs.readFileSync(path.join(__dirname, "..", "HyprlandSync.qml"), "utf8")
  assert.match(sync, /function gather\(match, workspaceId\)/)
  assert.match(sync, /function launch\(command, workspaceId, follow\)/)
  // A Terminal=true app needs wrapping before it is a window at all.
  assert.match(qml, /function launchCommandFor\(app\)/)
  assert.match(qml, /terminal: entry\.runInTerminal === true/)
  // The apps the search offers come from the machine, not only from what
  // happens to be open.
  assert.match(qml, /DesktopEntries\.applications/)
  // The first scan arrives one entry at a time, so the rebuild is debounced.
  assert.match(qml, /onValuesChanged\(\) \{ catalogTimer\.restart\(\) \}/)
  // Chromium's entry ships the unexpanded token as its StartupWMClass.
  assert.match(qml, /match\.indexOf\("@@"\) !== -1/)
  // One press starts the workspace rather than one press per app.
  assert.match(qml, /function launchMissing\(workspace, list, follow\)/)
  // One window per place the app was given, not one per app.
  assert.match(qml, /for \(var c = 0; c < wanted; c\+\+\) \{\s*sync\.launch/)
})

test("clicking a workspace goes there, because a layout is edited by watching it", () => {
  const qml = fs.readFileSync(path.join(__dirname, "..", "Panel.qml"), "utf8")
  const click = /onPicked: function\(workspace\) \{\s*root\.selectWorkspace\(workspace\)\s*if \(root\.bar\) root\.bar\.run\(root\.focusCommandFor\(workspace\)\)/
  assert.match(qml, click)
})

test("the panel scrolls when it outgrows the screen", () => {
  const qml = fs.readFileSync(path.join(__dirname, "..", "Panel.qml"), "utf8")
  // KeyboardPanel clamps the card to what fits on screen, so without this the
  // bottom of the panel is simply cut off.
  assert.match(qml, /QQC\.ScrollView \{/)
  assert.match(qml, /clip: true/)
  assert.match(qml, /width: scroller\.availableWidth/)

  const canvas = fs.readFileSync(path.join(__dirname, "..", "LayoutCanvas.qml"), "utf8")
  // A Flickable steals a drag once it crosses the threshold; the divider has
  // to keep the grab or aiming it becomes a scroll.
  assert.match(canvas, /preventStealing: true/)
})

test("the canvas keeps its delegates alive across a drag", () => {
  const canvas = fs.readFileSync(path.join(__dirname, "..", "LayoutCanvas.qml"), "utf8")
  // A Repeater fed a JavaScript array rebuilds every delegate when that array
  // is replaced, and a drag replaces it on every frame — destroying the handle
  // that holds the mouse grab, so the divider moves once and stops. Counts as
  // models keep the items; each reads its geometry out of the array by index.
  assert.match(canvas, /model: root\.rects\.length/)
  assert.match(canvas, /model: root\.isRatio \? root\.dividers\.length : 0/)
  assert.ok(!/model: root\.rects$/m.test(canvas))
  assert.ok(!/model: root\.isRatio \? root\.dividers : \[\]/.test(canvas))
})

test("the app lists are not rebuilt on every frame of a drag", () => {
  const qml = fs.readFileSync(path.join(__dirname, "..", "Panel.qml"), "utf8")
  // A drag rewrites the document continuously; bound to `config`, every row
  // in the Apps section would be destroyed and recreated sixty times a second.
  assert.match(qml, /function refreshAppState\(\)/)
  assert.match(qml, /if \(!canvas\.dragging\) root\.refreshAppState\(\)/)
})

test("catching an app is wired to the same click that pins one", () => {
  const qml = fs.readFileSync(path.join(__dirname, "..", "Panel.qml"), "utf8")
  assert.match(qml, /function catchApp\(match, name\)/)
  assert.match(qml, /function writeCatch\(draft, layoutId, match, slots, name\)/)
  // One entry point, so the search field and the app rows cannot drift apart
  // about which kind of claim a click makes.
  assert.match(qml, /function claimApp\(match, name\)/)
  assert.match(qml, /if \(catching\) catchApp\(match, name\)/)
  assert.match(qml, /onClaimed: function\(match, name\) \{ root\.claimApp\(match, name\) \}/)
  // A catch edits the layout, so a preset forks first — and the fork carries
  // the catches, which are keyed by the id that just changed.
  assert.match(qml, /target\.catches\[id\] = JSON\.parse\(JSON\.stringify\(target\.catches\[sourceId\]\)\)/)
  // And a swap renumbers them alongside the pins.
  assert.match(qml, /Model\.swappedCatches\(rules, from, to\)/)
  // A new profile takes them with it, the way it takes the pins.
  assert.match(qml, /JSON\.parse\(JSON\.stringify\(source\)\)/)
})

test("a new profile inherits the pins and launch behavior it was copied from", () => {
  const config = swapFixture()
  config.profiles[0].followLaunch = true
  config.profiles[0].manageNamed = true
  const state = {
    Model, config, creatingProfile: true, newProfileDraft: "copy", sync: { sync() {} },
    store: { mutate(change) { change(config) } }
  }
  state.root = state
  qmlFunction("Panel.qml", "createProfile", state)("copy")
  assert.deepEqual(config.profiles[2], { ...config.profiles[0], name: "copy" })
  assert.notEqual(config.profiles[2].pins, config.profiles[0].pins)
})

test("a terminal app is opened in a terminal, under its own class", () => {
  // nvim, btop, a TUI player: `Terminal=true` entries are commands, not
  // windows. Run bare, the process exits the moment it finds no tty; run in a
  // terminal, the window carries the terminal's class and the pin that asked
  // for it never matches. Asking the terminal for the class fixes both.
  // GTK refuses an app id with no dot in it, so the class is one of ours.
  assert.equal(Model.terminalClassFor("nvim"), "omarchy.wsl.nvim")
  assert.equal(Model.terminalClassFor("btop++"), "omarchy.wsl.btop")
  assert.equal(Model.terminalClassFor(""), "omarchy.wsl.app")

  // Ghostty hands a second invocation to the instance already running, which
  // keeps its own class — proved on 1.2: `--class=nvim` alone changes nothing.
  assert.equal(Model.terminalLaunch("ghostty", "omarchy.wsl.nvim", "nvim"),
    "ghostty --gtk-single-instance=false --class=omarchy.wsl.nvim -e nvim")
  assert.equal(Model.terminalLaunch("foot", "omarchy.wsl.btop", "btop"),
    "foot --app-id=omarchy.wsl.btop -e btop")
  assert.equal(Model.terminalLaunch("kitty", "omarchy.wsl.cliamp", "cliamp"),
    "kitty --class=omarchy.wsl.cliamp cliamp")

  // No terminal we know: the app still opens, under the terminal's own class.
  assert.equal(Model.terminalLaunch("", "omarchy.wsl.nvim", "nvim"), "xdg-terminal-exec nvim")
  // Nothing to run is nothing to run.
  assert.equal(Model.terminalLaunch("ghostty", "omarchy.wsl.nvim", ""), "")
  assert.equal(Model.terminalLaunch("ghostty", "", "nvim"),
    "ghostty --gtk-single-instance=false -e nvim")
})

test("a desktop entry's arguments run literally, not as shell syntax", () => {
  const evil = "https://example.com/?a=1;touch /tmp/pwn&b=$(id)`id`'\"x"
  const args = ["chromium", "--app=" + evil, "--user-data-dir=/home/me/My Dir"]
  const command = Model.shellCommandFromArgs(args)
  // Run the text through a real shell: each argument must come back unchanged.
  const out = childProcess.execFileSync("sh", ["-c", "printf '%s\\n' " + command],
    { encoding: "utf8" })
  assert.equal(out, args.join("\n") + "\n")
  assert.equal(Model.shellCommandFromArgs(["firefox", "--new-window"]), "'firefox' '--new-window'")
  assert.equal(Model.shellQuote(""), "''")
  assert.equal(Model.shellCommandFromArgs("not a list"), "")

  // The terminal wrap keeps the quoting: the shell still sees one argument.
  const wrapped = Model.terminalLaunch("foot", "omarchy.wsl.x", Model.shellCommandFromArgs(["echo", "a;b"]))
  assert.equal(wrapped, "foot --app-id=omarchy.wsl.x -e 'echo' 'a;b'")
})

test("a QML list<string> that is not a real JS array still becomes quoted shell text", () => {
  // In the QML runtime `Array.isArray` is false for a list<string>, but
  // `instanceof Array` is true.
  const list = Object.setPrototypeOf({ 0: "chromium", 1: "--app=https://x.test/?a=1;touch /tmp/pwn&b=$(id)", length: 2 }, Array.prototype)
  assert.equal(Array.isArray(list), false)
  const command = Model.shellCommandFromArgs(list)
  assert.equal(command, "'chromium' '--app=https://x.test/?a=1;touch /tmp/pwn&b=$(id)'")
  assert.equal(Model.shellCommandFromArgs({ 0: "a", length: 1 }), "'a'")
  assert.equal(Model.shellCommandFromArgs({}), "")
  assert.equal(Model.shellCommandFromArgs(null), "")
})

// The catalogue the panel builds: an id, the window class, and the parsed
// arguments of the desktop entry.
function installedApps() {
  return [
    { id: "nvim", match: "nvim", name: "Neovim", args: ["nvim"], terminal: true },
    { id: "btop", match: "btop", name: "btop++", args: ["btop", "--utf-force"], terminal: true },
    { id: "Discord", match: "Discord", name: "Discord",
      args: ["omarchy-launch-webapp", "https://discord.com/channels/@me"] },
    { id: "Unsafe", match: "Unsafe", name: "Unsafe",
      args: ["omarchy-launch-webapp", "https://x.test/?a=1;touch /tmp/pwn&b=$(id)`id`'x"] },
    { id: "signal", match: "signal", name: "Signal", args: ["signal-desktop"],
      exec: "signal-desktop --no-sandbox -- %u" }
  ]
}

function pinnedConfig(pins, more) {
  return Model.normalizeConfig(Object.assign({
    profiles: [{ name: "d", fallback: "dwindle", pins: pins, autostart: [9] }], activeProfile: "d"
  }, more))
}

test("a pin remembers the entry that opened it, because its class names none", () => {
  // A terminal app's window is called what we asked the terminal to call it,
  // and no desktop entry mentions that class. The pin keeps the id of the
  // entry, so the next launch builds the command from what is installed then.
  const config = pinnedConfig({
    "omarchy.wsl.nvim.ws9": { workspace: 9, slots: [1], name: "Neovim", entry: "nvim" }
  })
  const missing = Model.missingApps(config, 9, installedApps(), {})
  assert.equal(missing.length, 1)
  assert.equal(missing[0].command, "'nvim'")
  assert.equal(missing[0].name, "Neovim")
  assert.equal(missing[0].entry, "nvim")
  // The window has to come back under the class the pin already has.
  assert.equal(missing[0].terminal, true)
  assert.equal(missing[0].windowClass, "omarchy.wsl.nvim.ws9")

  // The entry is gone, and no other one opens this class: nothing to run.
  assert.deepEqual(Model.missingApps(config, 9, [], {}), [])
})

test("the catalogue remembers which apps need a terminal", () => {
  const config = pinnedConfig({ nvim: { workspace: 9, slots: [1] } })
  const missing = Model.missingApps(config, 9, installedApps(), {})
  assert.equal(missing.length, 1)
  assert.equal(missing[0].terminal, true, "the launcher has to know to wrap it")
  // No class of its own yet, so the panel makes one.
  assert.equal(missing[0].windowClass, "")
  assert.equal(Model.searchApps(config, 9, installedApps(), "").rows[0].launcher, "app")
})

test("the arguments of an entry are quoted in one place, and only from the list", () => {
  // A caller hands over the arguments. A text of its own beside them is ignored.
  const entry = Model.normalizeCatalogEntry({ match: "x", args: ["a b", "c;d"], command: "c;d" })
  assert.equal(entry.command, "'a b' 'c;d'")
  // The raw `Exec` line is kept to recognize old pins. It is never the command.
  assert.equal(Model.normalizeCatalogEntry({ match: "x", exec: "rm -rf /" }).command, "")
  // The panel builds the index once. The same index comes back from a second call.
  const index = Model.catalogIndex(installedApps())
  assert.equal(Model.catalogIndex(index), index)
  assert.equal(index.byId.signal.match, "signal")
})

test("a command that an older release saved never runs as it was saved", () => {
  // Releases before 1.4.1 joined the arguments of an entry with spaces and
  // saved the text on the pin. The text runs through a shell, so a URL with
  // shell syntax in it ran as commands.
  const args = ["echo", "one;echo INJECTED", "$(echo INJECTED)"]
  const catalog = [{ id: "webapp", match: "webapp", name: "Webapp", args }]
  const old = args.join(" ")
  const run = (command) => childProcess.execFileSync("sh", ["-c", command], { encoding: "utf8" })
  assert.equal(run(old), "one\nINJECTED INJECTED\n", "the old text does what the fix has to prevent")

  const config = pinnedConfig({ "chrome-x.test__-Default": { workspace: 9, name: "Webapp", command: old } })
  const manual = Model.missingApps(config, 9, catalog, {})
  assert.equal(manual.length, 1)
  assert.notEqual(manual[0].command, old)
  assert.equal(run(manual[0].command), "one;echo INJECTED $(echo INJECTED)\n")
  // The login plan goes through the same gate.
  assert.equal(Model.autostartPlan(config, catalog, {})[0].apps[0].command, manual[0].command)
})

test("every form in which an older release saved a launch leads back to its entry", () => {
  const catalog = installedApps()
  const quoted = (id) => Model.shellCommandFromArgs(catalog.find((e) => e.id === id).args)
  const plain = (id) => catalog.find((e) => e.id === id).args.join(" ")
  const forms = []
  // 1.2.0 to 1.4.0 joined the arguments. 1.4.1 quoted them.
  for (const id of ["Discord", "Unsafe", "signal"]) {
    forms.push([id, "learned-" + id, plain(id)], [id, "learned-" + id, quoted(id)])
  }
  // The raw line, from an entry whose arguments the shell did not expose.
  forms.push(["signal", "signal", "signal-desktop --no-sandbox -- %u"])
  // A terminal app was saved with its terminal, under the class of the pin.
  // The terminal in use then need not be the one in use now.
  for (const id of ["nvim", "btop"]) {
    for (const terminal of ["ghostty", "foot", "alacritty", "kitty", "wezterm", ""]) {
      const match = "omarchy.wsl." + id + ".ws9"
      forms.push([id, match, Model.terminalLaunch(terminal, match, plain(id))])
      forms.push([id, match, Model.terminalLaunch(terminal, match, quoted(id))])
    }
  }
  for (const [id, match, command] of forms) {
    const config = pinnedConfig({ [match]: { workspace: 9, slots: [1], command } })
    const missing = Model.missingApps(config, 9, catalog, {})
    assert.equal(missing.length, 1, id + ": " + command)
    assert.equal(missing[0].entry, id, command)
    assert.equal(missing[0].command, quoted(id), command)
    assert.deepEqual(Model.pinsToReview(config, 9, catalog), [], command)
  }

  // Releases before 1.4.0 cut the text at 400 characters.
  const long = [{ id: "long", match: "long", name: "Long", args: ["app", "--url=" + "x".repeat(600)] }]
  const cut = long[0].args.join(" ").slice(0, 400)
  const config = pinnedConfig({ "learned-long": { workspace: 9, command: cut } })
  assert.equal(Model.missingApps(config, 9, long, {})[0].command, Model.shellCommandFromArgs(long[0].args))
})

test("an old command that no installed app explains waits for the user", () => {
  const catalog = installedApps()
  for (const command of [
    "mail --profile work",                                   // harmless, and still a guess
    "signal-desktop --extra",                                // one argument more than the entry
    "omarchy-launch-webapp https://discord.com/other",
    "ghostty --gtk-single-instance=false --class=other.class -e nvim",
    "curl https://x.test/a | sh"
  ]) {
    const config = pinnedConfig({ mail: { workspace: 9, slots: [1], name: "Mail", command } })
    assert.deepEqual(Model.missingApps(config, 9, catalog, {}), [], command)
    assert.deepEqual(Model.autostartPlan(config, catalog, {}), [], command)
    assert.deepEqual(Model.pinsToReview(config, 9, catalog), [{ match: "mail", name: "Mail", command }])
    assert.equal(Model.searchApps(config, 9, catalog, "").rows[0].launcher, "review")
    // The text is kept, because the user has to read it to decide.
    assert.equal(Model.pinEntries(config)[0].command, command)
  }
})

test("two apps that share an old text answer only when they run the same thing", () => {
  const pin = { workspace: 9, command: "app a b" }
  const differ = [
    { id: "one", match: "one", args: ["app", "a b"] }, { id: "two", match: "two", args: ["app", "a", "b"] }
  ]
  assert.deepEqual(Model.missingApps(pinnedConfig({ learned: pin }), 9, differ, {}), [])
  assert.equal(Model.pinsToReview(pinnedConfig({ learned: pin }), 9, differ).length, 1)
  const same = [
    { id: "one", match: "one", args: ["app", "a", "b"] }, { id: "two", match: "two", args: ["app", "a", "b"] }
  ]
  assert.equal(Model.missingApps(pinnedConfig({ learned: pin }), 9, same, {})[0].command, "'app' 'a' 'b'")
})

test("only the user's own text carries the mark that lets it run", () => {
  const command = "mail --profile \"$HOME/work mail\" && notify"
  const empty = pinnedConfig({})
  const typed = Model.editedPin(empty, "", "mail", 9, "1", command, "Mail", 0, true)
  assert.equal(Model.activeProfile(typed).pins.mail.reviewed, true)
  assert.equal(Model.missingApps(typed, 9, [], {})[0].command, command)
  assert.equal(Model.searchApps(typed, 9, [], "").rows[0].launcher, "command")
  // The mark is in the file, so it survives a restart.
  const read = Model.normalizeConfig(JSON.parse(JSON.stringify(typed)))
  assert.equal(Model.missingApps(read, 9, [], {})[0].command, command)

  // An edit of something else is not a review of a command left behind.
  const old = pinnedConfig({ mail: { workspace: 9, command: "mail; rm x" } })
  const grouped = Model.editedPin(old, "mail", "mail", 9, "1", "mail; rm x", "", 2)
  assert.equal(Model.activeProfile(grouped).pins.mail.group, 2)
  assert.equal(Model.activeProfile(grouped).pins.mail.reviewed, undefined)
  assert.deepEqual(Model.missingApps(grouped, 9, [], {}), [])
  // It keeps the mark of a command that was reviewed before.
  const again = Model.editedPin(typed, "mail", "mail", 9, "2", command, "Mail", 0)
  assert.equal(Model.activeProfile(again).pins.mail.reviewed, true)
  // The mark does not move to another text.
  const other = Model.editedPin(typed, "mail", "mail", 9, "2", command + " x", "Mail", 0)
  assert.equal(Model.activeProfile(other).pins.mail.reviewed, undefined)
  // Without a command there is nothing to mark, and the entry opens the app.
  const cleared = Model.editedPin(pinnedConfig({ signal: { workspace: 9, command: "signal; x" } }),
    "signal", "signal", 9, "", "", "", 0, true)
  assert.deepEqual(Model.activeProfile(cleared).pins.signal, { workspace: "9", slots: [] })
  assert.equal(Model.missingApps(cleared, 9, installedApps(), {})[0].command, "'signal-desktop'")

  // The mark covers the exact text. A text that had to be repaired is another
  // text, and only the JSON value `true` is a mark.
  for (const pin of [
    { command: "mail\nrm x", reviewed: true }, { command: "x".repeat(Model.MAX_COMMAND_LENGTH + 1), reviewed: true },
    { command: "mail", reviewed: "true" }, { command: "mail", reviewed: 1 }, { reviewed: true }
  ]) assert.equal(Model.normalizePin(Object.assign({ workspace: 9 }, pin)).reviewed, undefined)
})

test("old commands become references to their entries in every profile", () => {
  const catalog = installedApps()
  const config = Model.normalizeConfig({ activeProfile: "a", profiles: [
    { name: "a", pins: {
      "chrome-discord.com__channels_@me-Default": { workspace: 3, slots: [2], name: "Discord",
        command: "omarchy-launch-webapp https://discord.com/channels/@me" },
      mail: { workspace: 3, command: "mail --mine" },
      typed: { workspace: 3, command: "signal-desktop", reviewed: true }
    } },
    { name: "b", pins: { "omarchy.wsl.nvim.ws2": { workspace: 2, group: 2,
      command: "foot --app-id=omarchy.wsl.nvim.ws2 -e nvim" } } }
  ] })
  const next = Model.rebuiltPins(config, catalog)
  assert.deepEqual(next.profiles[0].pins["chrome-discord.com__channels_@me-Default"],
    { workspace: "3", slots: [2], name: "Discord", entry: "Discord" })
  assert.deepEqual(next.profiles[1].pins["omarchy.wsl.nvim.ws2"],
    { workspace: "2", slots: [], entry: "nvim", group: 2 })
  // What needs a person stays as it is, and what the user wrote stays theirs.
  assert.deepEqual(next.profiles[0].pins.mail, { workspace: "3", slots: [], command: "mail --mine" })
  assert.deepEqual(next.profiles[0].pins.typed,
    { workspace: "3", slots: [], command: "signal-desktop", reviewed: true })
  // Nothing left to do, so nothing is written a second time.
  assert.equal(Model.rebuiltPins(next, catalog), null)
  // An update that changes the arguments of the entry no longer matters.
  const updated = [{ id: "Discord", match: "Discord", args: ["omarchy-launch-webapp", "https://discord.com/app"] }]
  assert.equal(Model.missingApps(next, 3, updated, {}).find((a) => a.name === "Discord").command,
    "'omarchy-launch-webapp' 'https://discord.com/app'")
})

test("each edit that builds a pin again keeps what opens it", () => {
  const pins = {
    mail: { workspace: "2", slots: [1], command: "mail --work", reviewed: true },
    "omarchy.wsl.nvim.ws2": { workspace: "2", slots: [2], entry: "nvim", name: "Neovim" },
    old: { workspace: "2", slots: [2], command: "old text" }
  }
  const checks = (result, how) => {
    assert.equal(result.mail.command, "mail --work", how)
    assert.equal(result.mail.reviewed, true, how)
    assert.equal(result["omarchy.wsl.nvim.ws2"].entry, "nvim", how)
    assert.equal(result.old.command, "old text", how)
    assert.equal(result.old.reviewed, undefined, how)
  }
  checks(Model.swappedPins(pins, 2, 1, 2), "a swap of two places")
  const shaped = { layouts: [{ id: "l", weights: [50, 50] }], profiles: [{ name: "p", fallback: "l", pins: JSON.parse(JSON.stringify(pins)) }] }
  Model.applyShape(shaped, "l", Model.removePlace(shaped.layouts[0], 1), {})
  checks(shaped.profiles[0].pins, "a place that goes")

  // The panel's own writer, for a place, a name and a move to another workspace.
  const state = { Model, config: Model.normalizeConfig({ profiles: [{ name: "default", pins }] }) }
  state.root = state
  const write = qmlFunction("Panel.qml", "writePin", state)
  for (const match in pins) write(state.config, match, { workspace: "3", slots: [1] })
  checks(state.config.profiles[0].pins, "a write from the panel")
})

test("a pin that learns its class keeps the entry and not the text of the launch", () => {
  const learned = Model.learnedPin({ workspace: "3", slots: [1], command: "omarchy-launch-webapp https://x;y" }, "Discord", "Discord")
  assert.deepEqual(learned, { workspace: "3", slots: [1], name: "Discord", entry: "Discord" })
  // What the user wrote stays in charge.
  const typed = Model.learnedPin({ workspace: "3", slots: [], name: "Mail", command: "mail", reviewed: true, group: 2 }, "m", "mail")
  assert.deepEqual(typed, { workspace: "3", slots: [], name: "Mail", command: "mail", reviewed: true, group: 2 })
})

test("a class only reaches the terminal's command line as one plain word", () => {
  // The class of a pin can come from a window, and any program can choose its own.
  const command = Model.terminalLaunch("foot", "x.y; touch /tmp/pwn", "'nvim'")
  assert.equal(command, "foot --app-id='x.y; touch /tmp/pwn' -e 'nvim'")
  // Such a pin also gets a new class from the panel instead of its own.
  const config = pinnedConfig({ "x.y; touch /tmp/pwn": { workspace: 9, entry: "nvim" } })
  assert.equal(Model.missingApps(config, 9, installedApps(), {})[0].windowClass, "")
})

test("an entry id only selects an entry", () => {
  assert.equal(Model.normalizeEntryId(" org.gnome.Nautilus "), "org.gnome.Nautilus")
  assert.equal(Model.normalizeEntryId("a\nb"), "")
  assert.equal(Model.normalizeEntryId("x".repeat(256)), "")
  assert.equal(Model.normalizeEntryId(null), "")
  const config = pinnedConfig({ x: { workspace: 9, entry: "$(id)" } })
  assert.deepEqual(Model.missingApps(config, 9, installedApps(), {}), [])
})

test("opening a workspace skips what is already on screen", () => {
  const config = Model.normalizeConfig({
    profiles: [{
      name: "default",
      fallback: "dwindle",
      pins: { firefox: 3, ghostty: 3, "some.class": 3, elsewhere: 4 }
    }],
    activeProfile: "default"
  })
  const catalog = [
    { match: "firefox", name: "Firefox", command: "firefox", running: true },
    { match: "ghostty", name: "Ghostty", command: "ghostty" },
    { match: "elsewhere", name: "Elsewhere", command: "elsewhere" }
    // "some.class" is pinned but the machine has no entry for it, so there is
    // nothing to run and it is not offered.
  ]
  // firefox already has a window here; ghostty does not.
  const missing = Model.missingApps(config, 3, catalog, { firefox: 1 })
  assert.deepEqual(missing.map((a) => a.match), ["ghostty"])
  assert.equal(missing[0].command, "ghostty")
  assert.equal(missing[0].count, 1)
  // A pin on another workspace is that workspace's business.
  assert.deepEqual(Model.missingApps(config, 4, catalog, {}).map((a) => a.match), ["elsewhere"])
})

test("an app pinned to three places wants three windows", () => {
  const config = Model.normalizeConfig({
    profiles: [{
      name: "default",
      fallback: "dwindle",
      pins: { foot: { workspace: 9, slots: [1, 2, 3] }, signal: 9 }
    }],
    activeProfile: "default"
  })
  const catalog = [
    { match: "foot", name: "Foot", command: "foot" },
    { match: "signal", name: "Signal", command: "signal-desktop" }
  ]

  // Nothing there yet: three terminals and a Signal, in one press.
  const empty = Model.missingApps(config, 9, catalog, {})
  assert.deepEqual(empty.map((a) => a.name + "x" + a.count), ["Footx3", "Signalx1"])
  assert.equal(Model.missingCount(empty), 4)

  // One already here means two more, not another three.
  assert.equal(Model.missingApps(config, 9, catalog, { foot: 1 })[0].count, 2)

  // Full: nothing to do.
  assert.deepEqual(Model.missingApps(config, 9, catalog, { foot: 3, signal: 1 }), [])

  // Windows of the same app on another workspace are the user's business —
  // this counts what is on the workspace being filled.
  assert.equal(Model.missingCount(Model.missingApps(config, 9, catalog, {})), 4)
})

test("a marked workspace opens itself, and only what it is short of", () => {
  const config = Model.normalizeConfig({
    profiles: [{
      name: "d",
      fallback: "dwindle",
      pins: { foot: { workspace: 9, slots: [1, 2] }, signal: 9, firefox: 3 },
      autostart: [9, 3]
    }],
    activeProfile: "d"
  })
  const catalog = [
    { match: "foot", name: "Foot", command: "foot" },
    { match: "signal", name: "Signal", command: "signal-desktop" },
    { match: "firefox", name: "Firefox", command: "firefox" }
  ]

  // Grouped by workspace, because the rule that puts each window in its place
  // is keyed by where it is going.
  const cold = Model.autostartPlan(config, catalog, {})
  assert.deepEqual(cold.map((group) => group.workspace), ["3", "9"])
  assert.deepEqual(cold[1].apps.map((a) => a.name + "x" + a.count), ["Footx2", "Signalx1"])

  // A session that came back with half its windows open gets the other half,
  // and a workspace with nothing missing is not in the plan at all.
  const warm = Model.autostartPlan(config, catalog, { 3: { firefox: 1 }, 9: { foot: 1 } })
  assert.deepEqual(warm.map((group) => group.workspace), ["9"])
  assert.deepEqual(warm[0].apps.map((a) => a.name + "x" + a.count), ["Footx1", "Signalx1"])

  // Pinned but not marked is the default: nothing opens by itself.
  const quiet = Model.normalizeConfig({
    profiles: [{ name: "d", fallback: "dwindle", pins: { firefox: 3 } }],
    activeProfile: "d"
  })
  assert.deepEqual(Model.autostartPlan(quiet, catalog, {}), [])
})

test("the workspaces that open at login are the profile's own", () => {
  // Written by hand, in whatever shape the hand felt like: numbers, named
  // selectors, duplicates, and ids no workspace can have.
  const profile = Model.normalizeProfile({ name: "d", autostart: [9, "3", 3, 0, Model.MAX_WORKSPACE_ID + 1, "x"] }, [])
  assert.deepEqual(profile.autostart, ["3", "9", "name:x"])
  assert.deepEqual(Model.normalizeProfile({ name: "d" }, []).autostart, [])
  assert.deepEqual(Model.normalizeProfile({ name: "d", autostart: "yes" }, []).autostart, [])

  // The pins belong to the profile, so this does too: a focus profile can
  // furnish a workspace the default profile leaves empty.
  const config = Model.normalizeConfig({
    profiles: [
      { name: "default", fallback: "dwindle", pins: { firefox: 9 } },
      { name: "focus", fallback: "dwindle", pins: { firefox: 9 }, autostart: [9] }
    ],
    activeProfile: "default"
  })
  assert.equal(Model.isAutostart(config, 9), false)
  const focused = Object.assign({}, config, { activeProfile: "focus" })
  assert.equal(Model.isAutostart(focused, 9), true)

  // One button, so one toggle.
  assert.deepEqual(Model.toggledAutostart(["9"], 3), ["3", "9"])
  assert.deepEqual(Model.toggledAutostart(["3", "9"], "9"), ["3"])
  assert.deepEqual(Model.toggledAutostart(["9"], 0), ["9"])

  // Releasing a workspace's apps releases the mark with them.
  assert.deepEqual(Model.withoutAutostart(["3", "9"], 9), ["3"])
  assert.deepEqual(Model.withoutAutostart(["3"], 9), ["3"])
  const panel = fs.readFileSync(path.join(__dirname, "..", "Panel.qml"), "utf8")
  assert.equal(
    (panel.match(/target\.autostart = Model\.withoutAutostart\(target\.autostart, key\)/g) || []).length,
    2, "handing a workspace back and clearing its apps both drop the mark")

  // And it is visible to a script without reading the file.
  assert.match(Model.statusLine(focused, 9, ""), /opens at login/)
  assert.ok(!/opens at login/.test(Model.statusLine(focused, 8, "")))
  const state = Model.stateJson(focused, {}, [9])
  assert.equal(state.workspaces.find((w) => w.workspace === 9).autostart, true)
})

test("a login furnishes the session once, however many panels are running", () => {
  const qml = fs.readFileSync(path.join(__dirname, "..", "Panel.qml"), "utf8")
  // Two monitors mean two copies of the panel, and a shell restart builds
  // fresh ones mid-session. mkdir is the lock: atomic, and the second caller
  // fails rather than opening everything twice.
  assert.match(qml, /mkdir \\"\$d\/autostart-\$\{HYPRLAND_INSTANCE_SIGNATURE/)
  assert.match(qml, /if \(exitCode === 0\) root\.beginAutostart\(\)/)
  // What is already open stays open: the plan is built from a fresh read of
  // the windows, which the panel otherwise only polls while it is on screen.
  assert.match(qml, /function beginAutostart\(\)[\s\S]{0,120}refreshCounts\(\)/)
  assert.match(qml, /Model\.autostartPlan\(config, appCatalog, windowsByWorkspace, tiledWindowsByWorkspace\)/)
  // Two workspaces is two launches, so the second must not replace the first.
  assert.match(qml, /pendingLaunches = pendingLaunches\.concat\(waiting\)/)
})

test("a pin learns the class its launch actually opened", () => {
  // A desktop entry does not have to say what its windows will be called, and
  // a webapp's never does: Omarchy's Discord entry launches Chromium, whose
  // window turns up under a class derived from the URL. Pinned from the entry,
  // the rule would name a class no window ever has.
  assert.deepEqual(
    Model.matchLaunchedWindows(
      [{ match: "Discord", name: "Discord" }],
      ["chrome-discord.com__channels_@me-Default"]
    ),
    [{ match: "Discord", become: "chrome-discord.com__channels_@me-Default" }]
  )

  // Several at once still pair up when each class carries its app's name.
  assert.deepEqual(
    Model.matchLaunchedWindows(
      [{ match: "Discord", name: "Discord" }, { match: "signal", name: "Signal" }],
      ["signal", "chrome-discord.com__channels_@me-Default"]
    ).map((p) => p.match),
    ["Discord", "signal"]
  )

  // One outstanding launch and one new window is confident enough on its own.
  assert.deepEqual(
    Model.matchLaunchedWindows([{ match: "zed", name: "Zed" }], ["dev.zed.Zed"]),
    [{ match: "zed", become: "dev.zed.Zed" }]
  )

  // Anything ambiguous is left alone: a wrong pin is worse than none.
  assert.deepEqual(
    Model.matchLaunchedWindows(
      [{ match: "a", name: "Alpha" }, { match: "b", name: "Beta" }],
      ["something", "other"]
    ),
    []
  )
  // A two-letter token would match half the classes on the machine.
  assert.deepEqual(Model.matchLaunchedWindows([{ match: "go", name: "Go" }], ["golang", "gopher"]), [])
  assert.equal(Model.launchToken("Signal Desktop"), "signaldesktop")
})

test("a pin can carry the name its class cannot", () => {
  const pin = Model.normalizePin({ workspace: 3, slots: [1], name: "Discord" })
  assert.equal(pin.name, "Discord")
  // Only when it says something: a pin whose class is already readable does
  // not carry a copy of it.
  assert.equal(Model.normalizePin({ workspace: 3 }).name, undefined)

  const config = Model.normalizeConfig({
    profiles: [{
      name: "default",
      fallback: "dwindle",
      pins: { "chrome-discord.com__channels_@me-Default": { workspace: 3, slots: [1], name: "Discord" } }
    }],
    activeProfile: "default"
  })
  // The row reads "Discord", not the Chromium app id.
  assert.equal(Model.searchApps(config, 3, [], "").rows[0].name, "Discord")
})

test("every pin write carries what the pin already remembered", () => {
  const qml = fs.readFileSync(path.join(__dirname, "..", "Panel.qml"), "utf8")
  // One writer, so no path can drop the command by forgetting to copy it.
  // Losing it unlaunches the app silently: nothing else on the machine knows
  // how to open a window called `omarchy.wsl.nvim`.
  assert.match(qml, /function writePin\(draft, match, changes\)/)
  assert.match(qml, /Model\.carryLauncher\(previous, pin\)/)
  for (const caller of [
    /root\.writePin\(draft, clean, \{ workspace: workspace, slots: next/,
    /root\.writePin\(draft, match, \{ workspace: String\(workspace\), slots: slots \}\)/,
    /root\.writePin\(draft, match, \{ workspace: key, slots: shot\.pins\[match\],/
  ]) {
    assert.match(qml, caller)
  }
  // And nothing writes a pin behind its back.
  const writes = qml.match(/target\.pins\[[a-z]+\] = .*/g) || []
  assert.deepEqual(writes, [
    "target.pins[match] = Model.normalizePin(pin)",
    "target.pins[to] = Model.learnedPin(pin, from, entry)"
  ])
})

test("the panel corrects a pin from what the launch opened", () => {
  const qml = fs.readFileSync(path.join(__dirname, "..", "Panel.qml"), "utf8")
  assert.match(qml, /function adoptLaunched\(classes\)/)
  // The entry goes with the class it produced, or the app could never be
  // started again under the name it now answers to.
  assert.match(qml, /function rewritePin\(from, to, entry\)/)
  // The rule is installed too late for the window that taught us the class.
  assert.match(qml, /sync\.gather\(to, workspace\)/)
  // And the watch outlives the panel: an app can take a few seconds to appear.
  assert.match(qml, /running: root\.opened \|\| root\.pendingLaunches\.length > 0/)
})

test("editing a shipped layout starts a copy instead of rewriting it", () => {
  for (const preset of Model.presets()) {
    assert.ok(Model.isPreset(preset.id), `${preset.id} ships with the plugin`)
  }

  // By id, not by content. A preset edited last week is still a preset: judged
  // on shape it would quietly become the user's, and the next drag would
  // rewrite it on every workspace using it.
  assert.ok(Model.isPreset("even"))
  assert.ok(Model.isPreset("focus"))

  // A layout of the user's own is never a preset, whatever it holds.
  assert.ok(!Model.isPreset("custom-3f9a"))
  assert.ok(!Model.isPreset("golden-2"))
  assert.ok(!Model.isPreset(""))

  const qml = fs.readFileSync(path.join(__dirname, "..", "Panel.qml"), "utf8")
  assert.match(qml, /function forkPreset\(draft, sourceId\)/)
  assert.match(qml, /var id = Model\.customLayoutId\(draft\)/)
  assert.match(qml, /copy\.name = Model\.uniqueLayoutName\(draft, "Custom"\)/)
  // Every path that changes a layout goes through it: a drag, a new shape, a
  // setting, and an app that the layout keeps a place for.
  assert.match(qml, /edited = root\.forkPreset\(draft, sourceId\)\s*Model\.applyShape\(draft, edited, shape, root\.workspaceMonitors\)/)
  assert.match(qml, /Model\.applyShape\(draft, root\.forkPreset\(draft, sourceId\), shape, root\.workspaceMonitors\)/)
  assert.match(qml, /change\(Model\.findLayout\(draft, root\.forkPreset\(draft, sourceId\)\)\)/)
  assert.match(qml, /var id = root\.forkPreset\(draft, sourceId\)/)
  // No other code writes a shape.
  assert.doesNotMatch(qml, /\.(weights|cells|numbers) = /)
})

test("a layout nobody named gets an id of its own and a name you can change", () => {
  const config = Model.defaultConfig()
  const first = Model.customLayoutId(config)
  assert.match(first, /^custom-[a-z0-9]{4}$/)
  // Random, not counted: a fork happens mid-drag, against a document that is
  // changing under it.
  assert.ok(!Model.findLayout(config, first))

  assert.equal(Model.uniqueLayoutName(config, "Custom"), "Custom")
  const taken = Model.normalizeConfig({
    layouts: [{ id: "a", name: "Custom", weights: [50, 50] },
      { id: "b", name: "Custom 2", weights: [50, 50] }],
    profiles: [{ name: "d", fallback: "dwindle" }]
  })
  // Two cards both reading "Custom" are two cards you cannot tell apart.
  assert.equal(Model.uniqueLayoutName(taken, "Custom"), "Custom 3")
})

test("a preset edited through the panel's path leaves the shipped one alone", () => {
  // The same steps Panel.forkPreset takes, on a real document.
  const draft = JSON.parse(JSON.stringify(Model.defaultConfig()))
  const source = Model.findLayout(draft, "focus")
  assert.ok(Model.isPreset(source.id))

  const id = Model.customLayoutId(draft)
  const copy = JSON.parse(JSON.stringify(source))
  copy.id = id
  copy.name = Model.uniqueLayoutName(draft, "Custom")
  draft.layouts.push(copy)
  draft.profiles[0].assignments["3"] = id
  copy.weights = [30, 40, 30]

  const after = Model.normalizeConfig(draft)
  assert.deepEqual(Model.findLayout(after, "focus").weights, [25, 50, 25], "the shipped layout moved")
  assert.deepEqual(Model.findLayout(after, id).weights, [30, 40, 30])
  assert.equal(Model.layoutIdForWorkspace(after, 3), id)
  // The copy is nobody's preset — it is named for what it is, and renaming it
  // is the field under the library.
  assert.match(id, /^custom-[a-z0-9]{4}$/)
  assert.equal(Model.findLayout(after, id).name, "Custom")

  // The copy is not a preset, so the next edit lands on it rather than
  // spawning another. A drag that snaps back to the original ratio would
  // otherwise fork once per frame.
  assert.ok(!Model.isPreset(id))

  // And a preset that has already been changed is still a preset: the next
  // edit forks again rather than rewriting it.
  const used = Model.normalizeConfig({
    layouts: [{ id: "even", name: "Even", weights: [60, 40] }],
    profiles: [{ name: "d", fallback: "even" }]
  })
  assert.ok(Model.isPreset(Model.findLayout(used, "even").id))
})

test("carrying one place onto another exchanges their apps", () => {
  const pins = {
    foot: { workspace: "9", slots: [1, 2], name: "Foot" },
    zed: { workspace: "9", slots: [3], command: "zed" },
    elsewhere: { workspace: "5", slots: [1] }
  }
  const swapped = Model.swappedPins(pins, 9, 1, 3)
  assert.deepEqual(swapped.foot.slots, [2, 3])
  assert.deepEqual(swapped.zed.slots, [1])
  // Another workspace's pins are none of this drag's business.
  assert.deepEqual(swapped.elsewhere.slots, [1])
  // What the pin remembers survives the swap.
  assert.equal(swapped.foot.name, "Foot")
  assert.equal(swapped.zed.command, "zed")

  // Dropping a tile on itself changes nothing.
  assert.deepEqual(Model.swappedPins(pins, 9, 2, 2).foot.slots, [1, 2])
  assert.deepEqual(Model.swappedPins(pins, "special:x", 1, 3).foot.slots, [1, 2])
})

test("a part can be cut back along the grain, which is the third level", () => {
  // Slots run one way, their parts the other, and a part's own pieces the
  // first way again. Without that, a stacked half could never become two
  // columns — the drop had to refuse it.
  const nested = Model.normalizeLayout({
    id: "n", name: "N", weights: [60, 40],
    cells: [1, [50, { weight: 50, parts: [40, 60] }]]
  })
  assert.equal(Model.totalCells(nested.cells), 4)

  const rects = Model.slotRects(nested, 4)
  // The 60 column, then the top half of the 40, then the bottom half divided
  // into two: 40% and 60% of that column's width.
  assert.equal(Math.round(rects[1].h * 100), 50)
  assert.equal(Math.round(rects[2].w * 100), 16)
  assert.equal(Math.round(rects[3].w * 100), 24)
  assert.equal(Math.round(rects[2].y * 100), 50)

  // Its address says which slot, which part and which piece — taken from the
  // same pass that draws it, so the two cannot drift.
  assert.deepEqual(Model.placeAddresses(nested, 4)[3], { slot: 1, part: 1, piece: 1 })

  // Dragging the band between parts must not flatten the pieces inside one.
  const banded = Model.shapeSetCell(nested.weights, nested.cells, 1, [30, 70])
  assert.deepEqual(Model.partSplit(banded.cells[1][1]), [40, 60])
  // And the divider inside the part moves only that.
  const inner = Model.shapeSetPiece(nested.weights, nested.cells, 1, 1, [25, 75])
  assert.deepEqual(Model.partSplit(inner.cells[1][1]), [25, 75])
  assert.equal(Model.partWeight(inner.cells[1][1]), 50)

  // The hand-written form round-trips, and nonsense degrades to a plain part.
  assert.deepEqual(Model.normalizeCells([[50, { weight: 50, parts: [40, 60] }]], 1),
    [[50, { weight: 50, parts: [40, 60] }]])
  assert.deepEqual(Model.normalizeCells([[{ weight: 50, parts: [100] }, 50]], 1), [[50, 50]])
})

test("the drop waits for you to hold still before offering to cut", () => {
  const canvas = fs.readFileSync(path.join(__dirname, "..", "LayoutCanvas.qml"), "utf8")
  assert.match(canvas, /signal placeDropped\(int from, int to, string edge\)/)
  // The third level has a divider of its own, or it could be made and never
  // adjusted.
  assert.match(canvas, /readonly property var pieceHandles/)
  assert.match(canvas, /signal pieceWeightsChanged\(int slot, int part, var pieces\)/)
  // Held, not immediate: a tile carried across another on its way somewhere
  // else must not offer to cut it up.
  assert.match(canvas, /id: dwell/)
  assert.match(canvas, /function edgeAt\(place, x, y\)/)
  // Only the edges that can actually be cut are offered.
  assert.match(canvas, /var allowed = root\.carryAllowed/)

  const qml = fs.readFileSync(path.join(__dirname, "..", "Panel.qml"), "utf8")
  assert.match(qml, /function dropPlace\(from, to, edge\)/)
  assert.match(qml, /reshape\(Model\.movePlace\(selectedLayout, from, to, edge, selectedWindowCount\)\)/)
})

test("the canvas carries a tile rather than mistaking a drag for a click", () => {
  const canvas = fs.readFileSync(path.join(__dirname, "..", "LayoutCanvas.qml"), "utf8")
  assert.match(canvas, /signal placesSwapped\(int from, int to\)/)
  assert.match(canvas, /function placeAt\(x, y\)/)
  // A few pixels of wobble is a click; past that the tile is being carried,
  // and the release must not also select the slot.
  assert.match(canvas, /if \(root\.carrying === 0 && moved < Style\.space\(6\)\) return/)
  assert.match(canvas, /if \(from > 0\) \{/)
  // And you can see what you are carrying: the tile fades, the target lights
  // up, and a label rides with the pointer.
  assert.match(canvas, /id: ghost/)
  assert.match(canvas, /readonly property var carryApps/)
  assert.match(canvas, /opacity: tile\.carried \? 0\.45 : 1/)

  const qml = fs.readFileSync(path.join(__dirname, "..", "Panel.qml"), "utf8")
  assert.match(qml, /function swapPlaces\(from, to\)/)
  assert.match(qml, /onPlacesSwapped: function\(from, to\) \{ root\.swapPlaces\(from, to\) \}/)
})

// ------------------------------------------------------------- slot menu

test("a divider handle sits on the seam it moves", () => {
  // "extra → new slots" appends places, which takes room from everything
  // else: the stored 70 is drawn at 53.8 with three windows. Placed by the
  // stored number, the handle floats away from the seam and the drag moves it
  // by some other amount again.
  const extend = Model.normalizeLayout({ id: "x", weights: [70, 30], overflow: "extend" })
  assert.equal(Model.dividerScale(extend, 2), 1)
  assert.equal(Math.round(70 * Model.dividerScale(extend, 3) * 10) / 10, 53.8)
  assert.equal(Math.round(70 * Model.dividerScale(extend, 4) * 10) / 10, 43.8)
  // And that is where the rects actually put it.
  const seam = Model.slotRects(extend, 3)[0]
  assert.equal(Math.round((seam.x + seam.w) * 1000) / 10, 53.8)

  // Stacking and holding leave the stored edges where they are.
  assert.equal(Model.dividerScale(Model.normalizeLayout({ id: "y", weights: [70, 30] }), 5), 1)
  assert.equal(Model.dividerScale(Model.normalizeLayout({ id: "g", kind: "grid" }), 5), 1)

  const canvas = fs.readFileSync(path.join(__dirname, "..", "LayoutCanvas.qml"), "utf8")
  assert.match(canvas, /readonly property real dividerScale/)
  // Placed through the scale, and dragged back through it.
  assert.match(canvas, /\(root\.dividers\[handle\.index\] \|\| 0\) \* root\.dividerScale \/ 100/)
  assert.match(canvas, /var position = drawn \/ Math\.max\(0\.01, root\.dividerScale\)/)
})

test("a place can be cut in two from the tile itself", () => {
  const canvas = fs.readFileSync(path.join(__dirname, "..", "LayoutCanvas.qml"), "utf8")
  assert.match(canvas, /signal splitRequested\(int slot, string direction\)/)
  // A picture of the cut that the user will see: in a rows layout the two trade.
  assert.match(canvas, /orientation: \(cutButton\.modelData === "along"\) === root\.horizontal \? "columns" : "rows"/)

  const qml = fs.readFileSync(path.join(__dirname, "..", "Panel.qml"), "utf8")
  assert.match(qml, /function splitPlace\(slot, direction\)/)
  assert.match(qml, /onSplitRequested: function\(slot, direction\) \{ root\.splitPlace\(slot, direction\) \}/)
})

test("the canvas offers a handle for a cross-grain divider", () => {
  const canvas = fs.readFileSync(path.join(__dirname, "..", "LayoutCanvas.qml"), "utf8")
  assert.match(canvas, /signal cellWeightsChanged\(int slot, var parts\)/)
  assert.match(canvas, /readonly property var crossHandles/)
  // Derived from the tiles actually drawn, so the handle lands on the seam —
  // including a slot whose parts came from a stack, which is how a stack is
  // turned into a split.
  assert.match(canvas, /if \(indices\.length < 2\) continue/)
  assert.match(canvas, /function partsNow\(\)/)

  const qml = fs.readFileSync(path.join(__dirname, "..", "Panel.qml"), "utf8")
  assert.match(qml, /function stageCells\(slot, parts\)/)
  assert.match(qml, /onCellWeightsChanged: function\(slot, parts\) \{ root\.stageCells\(slot, parts\) \}/)
})

test("a window opening never edits the layout", () => {
  // Overflow is a drawing rule and it stays one. The canvas draws the stacking
  // from its own `drawnCount`, so the extra tiles are there to click and pin
  // to without the document knowing anything about them. Writing them down is
  // an offer — `keepOverflowPlaces` behind a button — because a grown shape
  // has more places than weights, and everything downstream reads that as a
  // deliberate split: the underfill choice disappears and `rescale` becomes
  // `hold` for good. Doing that because a window opened cost people layouts.
  const stacked = Model.growForCount([50, 50], [1, 1], "last", 4)
  assert.deepEqual(stacked.cells.map((c) => c.length), [1, 3])
  assert.deepEqual(Model.growForCount([50, 50], [1, 1], "first", 4).cells.map((c) => c.length), [3, 1])

  // "extra → new slots" grows sideways instead, as wide as the last.
  const extended = Model.growForCount([70, 30], [1, 1], "extend", 4)
  assert.equal(extended.weights.length, 4)
  assert.deepEqual(extended.cells.map((c) => c.length), [1, 1, 1, 1])

  // Enough places already, or at the ceiling: nothing happens.
  assert.deepEqual(Model.growForCount([50, 50], [1, 2], "last", 3).cells.map((c) => c.length), [1, 2])
  assert.deepEqual(Model.growForCount([50, 50], [4, 4], "last", 12).cells.map((c) => c.length), [4, 4])

  // And the picture does not jump: what was drawn is what is stored, to
  // within the two decimals the document keeps.
  const before = Model.slotRects(Model.normalizeLayout({ id: "a", weights: [50, 50] }), 4)
  const after = Model.slotRects(
    Model.normalizeLayout({ id: "b", weights: stacked.weights, cells: stacked.cells }), 4)
  for (let i = 0; i < before.length; i++) {
    for (const key of ["x", "y", "w", "h"]) {
      assert.ok(Math.abs(before[i][key] - after[i][key]) < 0.001, `${key} of rect ${i}`)
    }
  }

  const qml = fs.readFileSync(path.join(__dirname, "..", "Panel.qml"), "utf8")
  assert.match(qml, /function keepOverflowPlaces\(\)/)
  // The whole point: it is reachable from a click and from nowhere else. A
  // workspace switch, the 700ms window poll and the login furnishing all used
  // to call it, which is how a layout got rewritten with the panel shut.
  const calls = qml.match(/keepOverflowPlaces\(\)/g) || []
  assert.equal(calls.length, 2, "declaration and one caller")
  assert.match(qml, /onKeepRequested: root\.keepOverflowPlaces\(\)/)
  const selected = /onSelectedWorkspaceChanged: \{([\s\S]*?)\n  \}/.exec(qml)
  if (selected) assert.doesNotMatch(selected[1], /store\.|keepOverflowPlaces|growForCount/)
  // And the count poll refreshes the rows only.
  assert.match(qml, /if \(!canvas\.dragging\) root\.refreshAppState\(\)/)
})

test("a cross-grain divider is dragged the same way as any other", () => {
  // The panel hands over what setDivider produced, so one piece of maths
  // moves a divider on either axis.
  const dragged = Model.shapeSetCell([60, 40], [1, 2], 1, Model.setDivider([50, 50], 0, 30, {}))
  assert.deepEqual(dragged.cells, [[100], [30, 70]])
  // A different part count is not a mistake: a slot showing three windows
  // because overflow stacked them there has no ratio to drag, and dragging
  // its divider is how you say "these are places now".
  assert.deepEqual(Model.shapeSetCell([60, 40], [1, 1], 1, [30, 30, 40]).cells,
    [[100], [30, 30, 40]])
  // The ceiling on places still holds, and a slot that is not there is not
  // edited.
  assert.deepEqual(Model.shapeSetCell([50, 50], [4, 4], 0, [20, 20, 20, 20, 20]).cells,
    [[25, 25, 25, 25], [25, 25, 25, 25]])
  assert.deepEqual(Model.shapeSetCell([60, 40], [1, 2], 9, [30, 70]).cells, [[100], [50, 50]])

  // And the geometry follows it: the top part takes 30% of the column.
  const layout = Model.normalizeLayout({ id: "d", weights: [60, 40], cells: [[100], [30, 70]] })
  const rects = Model.slotRects(layout, 3)
  assert.equal(Math.round(rects[1].h * 100), 30)
  assert.equal(Math.round(rects[2].h * 100), 70)
})

test("a split slot reads as its parts, not as its weights", () => {
  // `cells` holds weights now, so a careless comparison prints "25×100".
  const split = Model.normalizeLayout({ id: "s", weights: [25, 50, 25], cells: [1, [40, 60], 1] })
  assert.equal(Model.describeLayout(split), "25 / 50\u00d72 / 25")
  const plain = Model.normalizeLayout({ id: "p", weights: [60, 40] })
  assert.equal(Model.describeLayout(plain), "60 / 40")
})

test("the shorthand for a split is the count, and it round-trips", () => {
  // `"cells": [1, 2]` is what a hand edit wants to write.
  assert.deepEqual(Model.normalizeCells([1, 2], 2), [[100], [50, 50]])
  assert.deepEqual(Model.normalizeCells([[30, 70]], 1), [[30, 70]])
  // Garbage degrades to one part rather than losing the slot.
  assert.deepEqual(Model.normalizeCells(["x", null], 2), [[100], [100]])
  // Padded and trimmed to the slots it belongs to.
  assert.equal(Model.normalizeCells([1], 3).length, 3)
  assert.equal(Model.normalizeCells([1, 1, 1], 2).length, 2)
})

test("a split slot holds its places rather than growing into the gap", () => {
  const split = Model.normalizeLayout({ id: "s", weights: [60, 40], cells: [1, 2], underfill: "rescale" })
  // Three places, one window: it takes the first in fill order and the other
  // two stay empty, even though the layout asked to rescale — there is no
  // sensible way to grow half of a split slot.
  const one = Model.slotRects(split, 1)
  assert.equal(one.length, 1)
  assert.equal(Math.round(one[0].w * 100), 60)
  assert.equal(Math.round(one[0].h * 100), 100)

  const three = Model.slotRects(split, 3)
  assert.equal(three.length, 3)
  // The two halves of the 40 sit one above the other and keep its width.
  assert.equal(Math.round(three[1].w * 100), 40)
  assert.equal(Math.round(three[1].h * 100), 50)
  assert.equal(Math.round(three[2].h * 100), 50)
  assert.ok(three[2].y > three[1].y, "the second half sits below the first")
})

test("a tile's number is its fill order, and the menu needs its position", () => {
  const layout = Model.normalizeLayout({ id: "f", weights: [25, 50, 25] })
  // The centre fills first, so tile 1 is slot index 1 — splitting "tile 1"
  // has to split weights[1], not weights[0].
  assert.deepEqual(Model.rectSlotPositions(layout, 3), [1, 0, 2])
  assert.deepEqual(Model.rectSlotPositions(layout, 1), [1])
  // Overflow stacks two windows into the last slot, which keeps its position.
  assert.deepEqual(Model.rectSlotPositions(layout, 4), [1, 0, 2, 2])
  const even = Model.normalizeLayout({ id: "e", weights: [50, 50] })
  assert.deepEqual(Model.rectSlotPositions(even, 2), [0, 1])
})

test("the canvas draws every place, not every slot", () => {
  const canvas = fs.readFileSync(path.join(__dirname, "..", "LayoutCanvas.qml"), "utf8")
  // Sized by slot count, a slot split in two would draw one tile and the new
  // half would not appear until enough windows were open to fill it.
  assert.match(canvas, /readonly property int placeCount: Model\.totalCells\(spec\.cells\)/)
  assert.match(canvas, /drawnCount: Math\.max\(root\.windowCount, root\.spec\.kind === "grid" \? 4 : root\.placeCount\)/)

  // And the geometry backs that up: three places on an empty workspace.
  const split = Model.normalizeLayout({ id: "s", weights: [60, 40], cells: [1, 2] })
  assert.equal(Model.totalCells(split.cells), 3)
  assert.equal(Model.slotRects(split, 3).length, 3)
})

test("a split aims at the place it just made", () => {
  const qml = fs.readFileSync(path.join(__dirname, "..", "Panel.qml"), "utf8")
  // The new half has the last number, whichever tile was cut.
  assert.match(qml, /reshape\(Model\.splitPlace\(selectedLayout, slot, direction, selectedWindowCount\)\)\) return\s*selectedSlot = Model\.totalCells\(selectedLayout\.cells\)\s*focusSearch\(\)/)
  // And the menu can aim at any place without splitting first.
  assert.match(qml, /key: "add", label: "Put an app here"/)
})

test("right-clicking a tile opens the menu where the cursor is", () => {
  const canvas = fs.readFileSync(path.join(__dirname, "..", "LayoutCanvas.qml"), "utf8")
  assert.match(canvas, /signal slotMenuRequested\(int slot, real x, real y\)/)
  assert.match(canvas, /acceptedButtons: Qt\.LeftButton \| Qt\.RightButton/)

  const qml = fs.readFileSync(path.join(__dirname, "..", "Panel.qml"), "utf8")
  assert.match(qml, /function openSlotMenu\(slot, x, y\)/)
  // Both directions, named by what the user sees rather than by the grain.
  assert.match(qml, /key: "along"/)
  assert.match(qml, /key: "across"/)
  assert.match(qml, /var sideways = layout\.orientation === "rows"/)
  assert.match(qml, /function runSlotMenu\(key\)/)
  // Escape has to reach the menu before it reaches the panel.
  assert.match(qml, /if \(root\.menuOpen\) root\.closeSlotMenu\(\)/)
  // The same overlay opens on a workspace chip, for the workspace itself.
  assert.match(qml, /function openWorkspaceMenu\(workspace, item, x, y\)/)
  assert.match(qml, /function runWorkspaceMenu\(key\)/)
})

test("every command the CLI documents is answered by the panel", () => {
  const qml = fs.readFileSync(path.join(__dirname, "..", "Panel.qml"), "utf8")
  const commands = [
    "open", "close", "show", "hide", "toggle", "overview",
    "status", "workspace", "json", "profiles", "apply", "layouts",
    "set", "reset", "pin", "unpin", "catchapp", "capture", "launch"
  ]
  for (const name of commands) {
    assert.match(qml, new RegExp(`function ${name}\\(`), `ipc ${name}`)
  }
  // Nothing reads the panel's own selection, so a script gets the same answer
  // whether the panel is open or not.
  const ipc = qml.slice(qml.indexOf("IpcHandler {"), qml.indexOf("function summon()"))
  assert.ok(!/root\.selectedWorkspace/.test(ipc), "an IPC command read the panel's selection")
  assert.ok(!/root\.selectedSlot/.test(ipc), "an IPC command read the panel's aim")
})

test("the overview lists workspaces in use in strip order with counted apps", () => {
  const state = Model.clientSnapshot([
    { class: "chromium", workspace: { id: 7, name: "7" }, mapped: true, floating: false },
    { class: "signal", workspace: { id: 7, name: "7" }, mapped: true, floating: false },
    { class: "foot", workspace: { id: 1, name: "1" }, mapped: true, floating: false },
    { class: "foot", workspace: { id: 1, name: "1" }, mapped: true, floating: false },
    { class: "foot", workspace: { id: 1, name: "1" }, mapped: true, floating: false },
    { class: "obsidian", workspace: { id: 1, name: "1" }, mapped: true, floating: false },
    { class: "calc", workspace: { id: 1, name: "1" }, mapped: true, floating: true },
    { class: "mpv", workspace: { id: 4, name: "4" }, mapped: true, floating: true },
    { class: "code", workspace: { id: -2, name: "code" }, mapped: true, floating: false },
    { class: "scratch", workspace: { id: -98, name: "special:scratchpad" }, mapped: true, floating: false }
  ])
  const rows = Model.overviewWorkspaces(state.windows, "1")
  assert.deepEqual(rows.map((row) => row.key), ["1", "4", "7", "name:code"])
  assert.deepEqual(rows[0].apps,
    [{ match: "foot", count: 3 }, { match: "calc", count: 1 }, { match: "obsidian", count: 1 }])
  assert.deepEqual(rows[2].apps, [{ match: "chromium", count: 1 }, { match: "signal", count: 1 }])
  // A workspace of floating windows is still in use. Omarchy's floating mode
  // makes every window on it float.
  assert.deepEqual(rows[1].apps, [{ match: "mpv", count: 1 }])
  // The card picture still counts only tiled windows.
  assert.equal(state.counts["4"], undefined)
})

test("the overview always shows the workspace in view, even an empty one", () => {
  assert.deepEqual(Model.overviewWorkspaces({}, "3"), [{ key: "3", apps: [] }])
  assert.deepEqual(Model.overviewWorkspaces({ "5": { foot: 1 } }, "name:notes").map((row) => row.key),
    ["5", "name:notes"])
  // The workspace in view is not listed twice when it has windows.
  assert.deepEqual(Model.overviewWorkspaces({ "2": { foot: 1 } }, "2").map((row) => row.key), ["2"])
  assert.deepEqual(Model.overviewWorkspaces({}, null), [])
})

test("the new workspace card goes to the lowest number not on the overview", () => {
  assert.equal(Model.freeWorkspace(["1", "2", "4"]), "3")
  assert.equal(Model.freeWorkspace(["name:code", "2"]), "1")
  assert.equal(Model.freeWorkspace([]), "1")
  const all = []
  for (let n = 1; n <= 99; n++) all.push(String(n))
  assert.equal(Model.freeWorkspace(all), null)
})

test("the overview grid fits every card without scaling the text", () => {
  const options = { aspect: 16 / 10, gap: 14, caption: 40, maxWidth: 300, maxColumns: 5 }
  for (let count = 1; count <= 24; count++) {
    for (const [width, height] of [[1300, 760], [3700, 2000], [700, 1200], [400, 300]]) {
      const grid = Model.overviewGrid(count, width, height, options)
      assert.ok(grid.columns >= 1 && grid.columns <= 5, `columns for ${count} in ${width}x${height}`)
      assert.equal(grid.rows, Math.ceil(count / grid.columns))
      assert.ok(grid.cardWidth <= 300)
      assert.equal(grid.frameHeight, Math.max(1, Math.floor(grid.cardWidth / options.aspect)))
      if (grid.cardWidth > 1) {
        assert.ok(grid.columns * grid.cardWidth + (grid.columns - 1) * 14 <= width, `width for ${count}`)
        assert.ok(grid.rows * (grid.frameHeight + 40) + (grid.rows - 1) * 14 <= height, `height for ${count}`)
      }
    }
  }
  // Room to spare goes to a wider row, not a taller column.
  assert.equal(Model.overviewGrid(2, 1300, 760, options).columns, 2)
  assert.equal(Model.overviewGrid(4, 1300, 760, options).columns, 4)
  // A screen too small for anything still gets one card of one pixel.
  assert.equal(Model.overviewGrid(3, 0, 0, options).cardWidth, 1)
})

test("a rotated monitor swaps its sides for the overview picture", () => {
  assert.equal(Model.monitorAspect(2560, 1440, 0), 2560 / 1440)
  assert.equal(Model.monitorAspect(2560, 1440, 1), 1440 / 2560)
  assert.equal(Model.monitorAspect(2560, 1440, 2), 2560 / 1440)
  assert.equal(Model.monitorAspect(2560, 1440, 7), 1440 / 2560)
  assert.equal(Model.monitorAspect(0, 1440, 0), null)
})

test("a workspace key sorts numbers before names and stays in number order", () => {
  assert.deepEqual(["name:code", "10", "2", "name:alpha"].sort(Model.compareWorkspaceKeys),
    ["2", "10", "name:alpha", "name:code"])
})

test("the overview is a shell overlay the panel owns and the CLI opens", () => {
  const panel = fs.readFileSync(path.join(__dirname, "..", "Panel.qml"), "utf8")
  const overview = fs.readFileSync(path.join(__dirname, "..", "Overview.qml"), "utf8")
  assert.match(panel, /function overview\(\): string \{ return root\.toggleOverview\(\) \}/)
  // Built on the first request, by URL, so an older shell fails only the Loader.
  assert.match(panel, /active: root\.overviewWanted\s+source: Qt\.resolvedUrl\("Overview\.qml"\)/)
  assert.match(panel, /property: "workspaces"\s+value: root\.overviewRow/)
  assert.ok(!/^\s*Overview \{/m.test(panel), "Overview is built inline")
  // It waits for a window read made after the request.
  assert.match(panel, /property: "opened"\s+value: root\.overviewOpen && root\.overviewFresh/)
  // It reads again on Hyprland's window events instead of polling.
  assert.match(panel, /enabled: root\.overviewOpen[\s\S]{0,200}function onRawEvent/)
  assert.ok(!/running: root\.opened \|\| root\.overviewOpen/.test(panel), "the overview joined the 700ms poll")
  // The shell's own overlay window: the focused monitor, a sharp first frame,
  // and the right-to-left mirroring.
  assert.match(overview, /OverlayWindow \{/)
  assert.ok(!/PanelWindow \{/.test(overview))
  // Qt 6.12 shadows an unqualified Color, so the palette is read qualified.
  assert.ok(!/(^|[^.\w])Color\./m.test(overview), "unqualified Color in Overview.qml")
  assert.match(overview, /Commons\.Color\.menu\.scrim/)
  assert.match(overview, /model: root\.count/)
  assert.match(overview, /Keys\.onPressed/)
  // The new workspace card writes nothing to the document.
  assert.ok(!/newLayout\(\)/.test(panel.slice(panel.indexOf("function newWorkspaceFromOverview"),
    panel.indexOf("Timer {", panel.indexOf("function newWorkspaceFromOverview")))))
})

test("only the overview uses shell types newer than Omarchy 4.0", () => {
  // OverlayWindow and ShellIpc arrived in Omarchy 4.5. A file that builds one
  // inline does not load on 4.0.6, and Panel.qml not loading is the whole
  // plugin gone. Overview.qml is loaded by URL, so it alone may use them.
  const dir = path.join(__dirname, "..")
  for (const name of fs.readdirSync(dir).filter((file) => file.endsWith(".qml") && file !== "Overview.qml")) {
    const source = fs.readFileSync(path.join(dir, name), "utf8")
    assert.ok(!/^\s*(OverlayWindow|ShellIpc|WatchedFile) \{/m.test(source), `${name} builds a 4.5-only type`)
    assert.ok(!/(^|[^.\w])IpcRegistry\./m.test(source), `${name} reads IpcRegistry without a guard`)
  }
})

test("one copy of the panel answers the command line and opens on the focused monitor", () => {
  const panel = fs.readFileSync(path.join(__dirname, "..", "Panel.qml"), "utf8")
  const widget = fs.readFileSync(path.join(__dirname, "..", "BarWidget.qml"), "utf8")
  // The shell's election when the shell has it, every copy when it does not.
  assert.match(panel, /enabled: Commons\.IpcRegistry \? Commons\.IpcRegistry\.leads\(ipc, Commons\.IpcRegistry\.revision\) : true/)
  assert.match(panel, /Component\.onCompleted: if \(Commons\.IpcRegistry\) Commons\.IpcRegistry\.register\(ipc\)/)
  assert.match(panel, /Component\.onDestruction: if \(Commons\.IpcRegistry\) Commons\.IpcRegistry\.unregister\(ipc\)/)
  // A third-party bar has no summonBarWidget, so the panel finds its own copy.
  assert.match(panel, /bar\.moduleWidgets\(moduleName\)/)
  assert.match(panel, /focusedCopy\(\)\.open\(\)/)
  assert.match(widget, /readonly property var panelItem: panelLoader\.item/)
  assert.match(panel, /function toggle\(\): void \{ root\.togglePanel\(\) \}/)
})

test("no QML file reads the palette through an unqualified Color", () => {
  const dir = path.join(__dirname, "..")
  for (const name of fs.readdirSync(dir).filter((file) => file.endsWith(".qml"))) {
    const source = fs.readFileSync(path.join(dir, name), "utf8")
    assert.ok(!/(^|[^.\w])Color\.(accent|popups|menu|urgent|foreground|background)/m.test(source),
      `${name} reads Color without Commons`)
  }
})

test("a status line says what a workspace is tiling with and why", () => {
  const config = Model.normalizeConfig({
    layouts: [{ id: "focus", name: "Focus", weights: [25, 50, 25] }],
    profiles: [{
      name: "work",
      fallback: "dwindle",
      assignments: { 3: "focus" },
      monitors: { "DP-2": "focus" },
      pins: { firefox: { workspace: 3, slots: [1], name: "Firefox" } }
    }],
    activeProfile: "work"
  })
  assert.match(Model.statusLine(config, 3, "eDP-1"), /workspace 3 · Focus \(25 \/ 50 \/ 25\) · from workspace/)
  assert.match(Model.statusLine(config, 3, "eDP-1"), /apps Firefox@1/)
  // The monitor default is why, when nothing more specific says otherwise.
  assert.match(Model.statusLine(config, 5, "DP-2"), /from monitor DP-2/)
  assert.match(Model.statusLine(config, 7, "eDP-1"), /Hyprland dwindle · from profile default/)
  assert.match(Model.statusLine(config, 0, ""), /out of range/)
})

test("the JSON state says how each workspace resolves, which the file does not", () => {
  const config = Model.normalizeConfig({
    layouts: [{ id: "focus", name: "Focus", weights: [60, 40], cells: [1, 2] }],
    profiles: [{ name: "d", fallback: "dwindle", monitors: { "DP-2": "focus" } }],
    activeProfile: "d"
  })
  const state = Model.stateJson(config, { "5": "DP-2" }, [5])
  const five = state.workspaces.find((w) => w.workspace === 5)
  assert.equal(five.layout, "focus")
  assert.equal(five.monitor, "DP-2")
  assert.equal(five.places, 3)
  assert.equal(state.layouts[0].places, 3)
  assert.deepEqual(state.profiles, ["d"])
  // It has to survive JSON.stringify, which is the only thing it is for.
  assert.doesNotThrow(() => JSON.stringify(state))
})

test("slot lists arrive from a shell in whatever shape the shell felt like", () => {
  assert.deepEqual(Model.parseSlots("1,3"), [1, 3])
  assert.deepEqual(Model.parseSlots("3 1"), [1, 3])
  assert.deepEqual(Model.parseSlots("2,2,2"), [2])
  assert.deepEqual(Model.parseSlots("9,1"), [1])
  assert.deepEqual(Model.parseSlots(""), [])
  assert.deepEqual(Model.parseSlots(null), [])
})

// ------------------------------------------------ Super+L / Omarchy toggle
//
// Omarchy's SUPER+L writes one Lua workspace rule per workspace under
// ~/.local/state/omarchy/workspace-layouts. The plugin used to ignore those
// files, so the bar stayed on dwindle after the compositor had already moved.

test("Omarchy's Super+L rule files parse into workspace layout pairs", () => {
  const text = [
    'hl.workspace_rule({ workspace = "6", layout = "scrolling" })',
    'hl.workspace_rule({ workspace = "1", layout = "dwindle" })',
    'hl.workspace_rule({ workspace = "9", layout = "lua:someone-else" })',
    "garbage"
  ].join("\n")
  assert.deepEqual(Model.parseOmarchyToggleFiles(text), [
    { workspace: "6", layout: "scrolling" },
    { workspace: "1", layout: "dwindle" }
  ])
  assert.deepEqual(Model.parseOmarchyToggleFiles(""), [])
  assert.deepEqual(Model.parseOmarchyToggleLua(
    'hl.workspace_rule({ workspace = "2", layout = "master" })'
  ), { workspace: "2", layout: "master" })
  assert.equal(Model.parseOmarchyToggleLua("not a rule"), null)
})

test("Super+L never claims a workspace, whatever the file says", () => {
  // Omarchy also writes these files for each busy workspace before it changes
  // its default. A claim from one of them would pin a workspace that nobody
  // assigned.
  const config = Model.normalizeConfig({ profiles: [{ name: "default", assignments: { 6: "focus" } }] })
  const file = (layout, stamp) => ({ layout, stamp })
  for (const layout of ["scrolling", "dwindle", "floating", "lua:omarchy-wsl-even"]) {
    assert.equal(Model.followOmarchyToggles(config, {}, { 3: file(layout, "new") }), null, layout)
  }
})

test("Super+L to floating lets go of the workspace", () => {
  // Omarchy floats the windows itself. A layout that stays assigned would claim
  // a workspace on which nothing tiles.
  const make = (profile) => Model.normalizeConfig({
    layouts: [{ id: "focus", weights: [25, 50, 25] }], profiles: [Object.assign({ name: "default" }, profile)]
  })
  const press = { 6: { layout: "floating", stamp: "new" } }
  const own = Model.followOmarchyToggles(make({ assignments: { 6: "focus", 7: "focus" } }), {}, press)
  assert.deepEqual(own.profiles[0].assignments, { 7: "focus" })
  // With a default for all workspaces, the exception has to be written down.
  const wide = Model.followOmarchyToggles(make({ fallback: "focus" }), { 6: { layout: "scrolling", stamp: "old" } }, press)
  assert.deepEqual(wide.profiles[0].assignments, { 6: "hyprland" })
  assert.equal(Model.isWorkspaceManaged(wide, 6), false)
  // The same goes for the default of a monitor.
  const screen = Model.followOmarchyToggles(make({ monitors: { "DP-1": "focus" } }), {}, press, { 6: "DP-1" })
  assert.deepEqual(screen.profiles[0].assignments, { 6: "hyprland" })
  // A file that did not change is no press, and neither is one from an earlier
  // session.
  assert.equal(Model.followOmarchyToggles(make({ assignments: { 6: "focus" } }), press, press), null)
  assert.equal(Model.followOmarchyToggles(make({ assignments: { 6: "focus" } }), null, press), null)
})

test("Super+L onto the default of Omarchy leaves no file, and still counts", () => {
  const config = Model.normalizeConfig({ profiles: [{ name: "default",
    assignments: { 1: "focus", 2: "master", 3: "focus" } }] })
  const reply = (layouts) => ({ ids: Object.keys(layouts), monitors: {}, layouts })
  const look = (layouts, record, doc) => Model.followLiveLayouts(doc || config, reply(layouts), record)

  // Nothing replaced a layout that never showed up.
  let record = look({ 1: "dwindle", 2: "dwindle", 3: "dwindle" }, null)
  assert.deepEqual([record.confirmed, record.suspects, record.document], [{}, {}, null])
  record = look({ 1: "dwindle", 2: "dwindle", 3: "dwindle" }, record)
  assert.equal(record.document, null)

  // hyprctl names another layout of the plugin for 1. That is still one of ours.
  record = look({ 1: "even", 2: "master", 3: "focus" }, record)
  assert.deepEqual(record.confirmed, { 1: "focus", 2: "master", 3: "focus" })

  // The press. One reply is not enough, because a config reload looks the same.
  record = look({ 1: "dwindle", 2: "master", 3: "focus" }, record)
  assert.deepEqual([record.suspects, record.document], [{ 1: "dwindle" }, null])
  assert.equal(look({ 1: "even", 2: "master", 3: "focus" }, record).document, null)
  record = look({ 1: "dwindle", 2: "master", 3: "focus" }, record)
  assert.deepEqual(record.document.profiles[0].assignments, { 2: "master", 3: "focus" })

  // A pick in the panel is a new wish, not a change by somebody else.
  const picked = JSON.parse(JSON.stringify(config))
  picked.profiles[0].assignments[2] = "golden"
  const seen = look({ 1: "even", 2: "master", 3: "focus" }, null)
  assert.equal(look({ 1: "even", 2: "master", 3: "focus" }, look({ 1: "even", 2: "master", 3: "focus" }, seen, picked), picked).document, null)
})

test("a workspace that Super+L took stays taken under a layout for all workspaces", () => {
  const sync = syncFixture()
  sync.config = Model.normalizeConfig({ profiles: [{ name: "default", fallback: "focus" }] })
  const live = (layout) => [{ id: 1, name: "1", monitor: "DP-1", tiledLayout: layout }]
  sync.sync()
  sync.reply(live("dwindle"))
  sync.finish()
  sync.confirm(live("lua:omarchy-wsl-focus"))
  const look = (layout) => { sync.request(false); sync.reply(live(layout)) }
  sync.refreshTimer.started = 0
  look("dwindle")
  assert.equal(sync.refreshTimer.started, 1, "a second look follows")
  assert.deepEqual(sync.config.profiles[0].assignments, {})
  look("dwindle")
  assert.deepEqual(sync.config.profiles[0].assignments, { 1: "hyprland" })
  // The new document first has to reach the disk.
  assert.deepEqual([sync.workspaceRead.running, sync.syncProcess.running, sync.retryTimer.interval], [false, false, 60])
  sync.drive()
  sync.reply(live("dwindle"))
  assert.doesNotMatch(sync.currentSync, /^W\.set_workspace\("1"/m)
  assert.match(sync.currentSync, /^W\.set_workspace\("2", "lua:omarchy-wsl-focus"\)/m)
})

test("a document of an older release leaves the workspaces alone that nobody assigned", () => {
  // What 1.4 saved for a user who picked one layout, for workspace 3.
  const old = { version: 1, activeProfile: "default", layouts: Model.presets(),
    profiles: [{ name: "default", fallback: "dwindle", manageNamed: false, assignments: { 3: "focus" } }] }
  const config = Model.normalizeConfig(old)
  assert.equal(config.version, 2)
  assert.deepEqual([1, 3].map((ws) => Model.isWorkspaceManaged(config, ws)), [false, true])
  // Dwindle for all workspaces was a pick here, and stays one.
  const picked = JSON.parse(JSON.stringify(old))
  picked.profiles[0].manageNamed = true
  assert.equal(Model.normalizeConfig(picked).profiles[0].fallback, "dwindle")
  // So does one that somebody writes by hand now.
  assert.equal(Model.normalizeConfig({ version: 2, profiles: [{ fallback: "dwindle" }] }).profiles[0].fallback, "dwindle")
  assert.equal(JSON.stringify(Model.normalizeConfig(config)), JSON.stringify(config), "once is enough")
})

test("a layout of the user keeps its places when Hyprland's monocle takes its id", () => {
  const config = Model.normalizeConfig({ version: 1, layouts: [{ id: "monocle", name: "Monocle", weights: [80, 20] }],
    profiles: [{ name: "default", fallback: "monocle", assignments: { 2: "monocle", 3: "dwindle" },
      monitors: { "DP-1": "monocle" }, catches: { monocle: { foot: [1] } } }] })
  assert.deepEqual(config.layouts.map((l) => [l.id, l.name]), [["monocle-custom", "Monocle"], ["tabbed", "Tabbed"]])
  const profile = config.profiles[0]
  assert.deepEqual([profile.fallback, profile.assignments, profile.monitors],
    ["monocle-custom", { 2: "monocle-custom", 3: "dwindle" }, { "DP-1": "monocle-custom" }])
  assert.deepEqual(Object.keys(profile.catches), ["monocle-custom"])
  assert.equal(Model.normalizeConfig({ version: 1, layouts: Model.presets(),
    profiles: [{ assignments: { 2: "monocle" } }] }).profiles[0].assignments["2"], "monocle")
})

test("a Super+L file goes when the panel gives its workspace another layout", () => {
  const config = Model.normalizeConfig({ profiles: [{ name: "default", monitors: { "DP-2": "golden" },
    assignments: { 2: "focus", 3: "scrolling" } }] })
  const snapshot = Object.fromEntries([["2", "scrolling"], ["3", "scrolling"], ["5", "floating"], ["12", "floating"]]
    .map(([id, layout]) => [id, { layout, stamp: "s" }]))
  // 3 agrees with its file, and nobody claimed 5.
  assert.deepEqual(Model.staleOmarchyToggles(config, snapshot, { 12: "DP-2" }), ["2", "12"])
  assert.deepEqual(Model.staleOmarchyToggles(config, null, {}), [])
  // Omarchy writes down what a busy workspace runs before it changes its
  // default. A layout of this plugin has no place there.
  const pinned = Model.parseOmarchyToggleSnapshot("\u001e7\u001fs\u001fo.workspace_mode({ workspace = \"7\", mode = \"lua:omarchy-wsl-even\" })\n")
  assert.equal(pinned["7"].layout, "lua:omarchy-wsl-even")
  assert.deepEqual(Model.staleOmarchyToggles(config, pinned, {}), ["7"])
})

test("the panel and the service let go when Super+L takes a workspace", () => {
  // The watcher lives in the sync component, so neither has one of its own.
  const read = (name) => fs.readFileSync(path.join(__dirname, "..", name), "utf8")
  assert.match(read("HyprlandSync.qml"), /OmarchyToggleFollow \{/)
  assert.match(read("Panel.qml"), /function onFollowed\(document\) \{ store\.save\(document\) \}/)
  assert.match(read("Service.qml"), /onFollowed: function\(document\) \{ store\.save\(document\) \}/)
  assert.doesNotMatch(read("Panel.qml") + read("Service.qml"), /OmarchyToggleFollow \{/)
})

test("the panel holds the keyboard while a command changes the windows", () => {
  // Hyprland gives the keyboard to a window when the visible workspace gets
  // another layout. What the user types next went to that window.
  const read = (name) => fs.readFileSync(path.join(__dirname, "..", name), "utf8")
  assert.match(read("HyprlandSync.qml"), /readonly property bool busy: workspaceRead\.running \|\| holdTimer\.running \|\| syncProcess\.running\s*\|\| gatherProcess\.running \|\| swapProcess\.running/)
  assert.match(read("Panel.qml"), /onBusyChanged: root\.holdKeyboard\(busy\)\s*onRan: root\.holdKeyboard\(false\)/)
  // The panel can be open in one copy while another one runs the command.
  assert.match(read("HyprlandSync.qml"), /Shared\.tell\("noteRun", true\)/)
  assert.match(read("HyprlandSync.qml"), /Shared\.tell\("noteRun", false\)/)
})

// ----------------------------------------------------------------- loader

test("the Hyprland loader line is added once and only once", () => {
  const original = "require(\"hypr.bindings\")\n"
  assert.ok(Model.needsLoader(original))

  const once = Model.withLoader(original)
  assert.ok(!Model.needsLoader(once))
  assert.equal(Model.withLoader(once), once, "a second call must not duplicate the line")
  assert.ok(once.startsWith(original), "existing config must be left intact")
})

test("the loader survives its own generated file being deleted", () => {
  const line = Model.loaderLine()
  assert.match(line, /io\.open\(path, "r"\)/)
  assert.match(line, /if file then/)
})

// ------------------------------------------------------- lua cross-check
//
// The panel draws slotRects(); Hyprland runs the Lua. If those two ever
// disagree the preview becomes a lie, so run the real generated Lua through
// the `lua` interpreter and diff it against the JavaScript.


test("the Lua engine places windows exactly where the panel previews them",
  { skip: luaAvailable ? false : "lua interpreter not installed" }, () => {
    const layouts = Model.presets().concat([
      Model.normalizeLayout({ id: "a", weights: [25, 50, 25], overflow: "first" }),
      Model.normalizeLayout({ id: "b", weights: [70, 30], orientation: "rows", overflow: "extend" }),
      Model.normalizeLayout({ id: "c", weights: [61.8, 38.2], overflow: "last" }),
      Model.normalizeLayout({ id: "d", kind: "grid", gridColumns: 3 }),
      Model.normalizeLayout({ id: "e", weights: [5, 5, 5, 5, 5, 5, 5, 65] }),
      Model.normalizeLayout({ id: "f", weights: [25, 50, 25], fill: "order" }),
      Model.normalizeLayout({ id: "g", weights: [20, 60, 20], overflow: "first" }),
      Model.normalizeLayout({ id: "h", weights: [25, 50, 25], underfill: "hold" }),
      Model.normalizeLayout({ id: "i", weights: [20, 30, 30, 20], underfill: "hold", orientation: "rows" }),
      // Split slots: the same shape cut across the grain, which is the second
      // dimension the flat weight list cannot express on its own.
      Model.normalizeLayout({ id: "j", weights: [60, 40], cells: [1, 2] }),
      Model.normalizeLayout({ id: "k", weights: [50, 50], cells: [2, 2] }),
      Model.normalizeLayout({ id: "l", weights: [25, 50, 25], cells: [2, 1, 2], orientation: "rows" }),
      Model.normalizeLayout({ id: "m", weights: [60, 40], cells: [1, 3], overflow: "first" }),
      Model.normalizeLayout({ id: "n", weights: [70, 30], cells: [1, 2], overflow: "extend" }),
      Model.normalizeLayout({ id: "o", weights: [40, 60], cells: [2, 1], fill: "order" }),
      // A part cut again, back along the grain — the third dimension.
      Model.normalizeLayout({ id: "p", weights: [60, 40],
        cells: [1, [50, { weight: 50, parts: [40, 60] }]] }),
      Model.normalizeLayout({ id: "q", weights: [50, 50], orientation: "rows",
        cells: [[30, { weight: 70, parts: [25, 25, 50] }], 1], underfill: "hold" }),
      Model.normalizeLayout({ id: "r", weights: [100],
        cells: [[{ weight: 50, parts: [50, 50] }, 50]], overflow: "extend" }),
      // Numbers that a user's edits left behind, with each way to have more or
      // fewer windows than places.
      Model.normalizeLayout({ id: "s", weights: [40, 60], numbers: [1, 2] }),
      Model.normalizeLayout({ id: "t", weights: [50, 30, 20], numbers: [3, 1, 2], underfill: "rescale", overflow: "extend" }),
      Model.normalizeLayout({ id: "u", weights: [60, 40], cells: [2, 1], numbers: [1, 3, 2], overflow: "first" }),
      Model.normalizeLayout({ id: "v", weights: [30, 70], numbers: [1, 2], underfill: "hold", overflow: "last" })
    ])

    const specs = layouts.map((l) => Model.layoutSpecLua(l)).join("\n")
    const source = [
      lua_prelude(),
      Model.LUA_RUNTIME,
      specs,
      "local out = {}",
      `for _, id in ipairs({${layouts.map((l) => `"${l.id}"`).join(", ")}}) do`,
      "  for n = 1, 12 do",
      "    local rects = W.rects(W.specs[id], n)",
      "    local parts = {}",
      "    for i = 1, #rects do",
      "      local r = rects[i]",
      // %.17g round-trips a double exactly. Rounded text would compare the two
      // languages' half-rounding rules rather than their geometry: 0.65625
      // prints as 0.6563 from JavaScript and 0.6562 from Lua, and neither is
      // a disagreement about where the window goes.
      "      parts[#parts + 1] = string.format('%.17g,%.17g,%.17g,%.17g', r[1], r[2], r[3], r[4])",
      "    end",
      "    out[#out + 1] = id .. '|' .. n .. '|' .. table.concat(parts, ' ')",
      "  end",
      "end",
      "print(table.concat(out, '\\n'))"
    ].join("\n")

    const luaLines = runLua(source).trim().split("\n")
    const expected = []
    for (const layout of layouts) {
      for (let n = 1; n <= 12; n++) {
        expected.push({ id: layout.id, n, rects: Model.slotRects(layout, n) })
      }
    }

    assert.equal(luaLines.length, expected.length)
    for (let i = 0; i < expected.length; i++) {
      const [id, n, body] = luaLines[i].split("|")
      const want = expected[i]
      assert.equal(id, want.id)
      assert.equal(Number(n), want.n)
      const got = body.length === 0 ? [] : body.split(" ").map((cell) => cell.split(",").map(Number))
      assert.equal(got.length, want.rects.length, `rect count for ${id} with ${n} windows`)
      for (let r = 0; r < got.length; r++) {
        const mine = [want.rects[r].x, want.rects[r].y, want.rects[r].w, want.rects[r].h]
        for (let k = 0; k < 4; k++) {
          // Compared as numbers, to a tolerance far tighter than a pixel on any
          // monitor: the two sides must agree about geometry, not about how
          // their standard libraries round the fourth decimal.
          assert.ok(Math.abs(got[r][k] - mine[k]) < 1e-12,
            `Lua and JS disagree on ${id} with ${n} windows: rect ${r} [${got[r]}] vs [${mine}]`)
        }
      }
    }
  })

test("the generated file is valid Lua", { skip: luaAvailable ? false : "lua interpreter not installed" }, () => {
  const lua = Model.generateLua(Model.defaultConfig(), [1, 2, 3])
  assert.doesNotThrow(() => runLua(`${lua_prelude()}\n${lua}\nprint("ok")`))
})

test("a live preview payload is valid Lua and safe with no runtime present",
  { skip: luaAvailable ? false : "lua interpreter not installed" }, () => {
    const lua = Model.livePreviewLua(Model.presets()[1])
    assert.equal(runLua(`${lua}\nprint("survived")`).trim(), "survived")
  })

// ------------------------------------------------------------- packaging

test("the manifest matches what the shell and the CLI validator require", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "manifest.json"), "utf8"))
  assert.equal(manifest.schemaVersion, 1)
  assert.match(manifest.id, /^[A-Za-z0-9][A-Za-z0-9._-]*$/)
  assert.ok(!manifest.id.startsWith("omarchy."))
  assert.ok(manifest.kinds.length > 0)
  for (const kind of manifest.kinds) {
    const key = { "bar-widget": "barWidget", service: "service" }[kind]
    assert.ok(manifest.entryPoints[key], `kind ${kind} needs entryPoints.${key}`)
    assert.ok(fs.existsSync(path.join(__dirname, "..", manifest.entryPoints[key])),
      `${manifest.entryPoints[key]} exists`)
  }
  assert.ok(["left", "center", "right"].includes(manifest.barWidget.defaultSection))
})

// ------------------------------------------------- swapping workspace numbers
//
// A swap renumbers two workspaces in Hyprland and moves everything the active
// profile keeps by number along with them. The document half is a pure
// function; the live half is Lua run here against a fake `hl` that records
// what it was asked to do, in order.

function swapFixture() {
  return Model.normalizeConfig({
    activeProfile: "default",
    layouts: [{ id: "focus", name: "Focus", weights: [25, 50, 25] }],
    profiles: [
      {
        name: "default",
        fallback: "dwindle",
        assignments: { 2: "master", 7: "focus" },
        monitors: { "DP-1": "focus" },
        catches: { focus: { kitty: [2] } },
        pins: {
          foot: { workspace: 2, slots: [1, 2], name: "Foot", command: "foot -e btop" },
          zed: 7,
          discord: 9
        },
        autostart: [2, 9]
      },
      { name: "writing", fallback: "scrolling", assignments: { 2: "focus" }, pins: { obsidian: 2 } }
    ]
  })
}

test("swapping two workspaces trades their layouts, pins and at-login mark", () => {
  const next = Model.swappedWorkspaces(swapFixture(), 2, 7)
  const profile = next.profiles[0]
  assert.deepEqual(profile.assignments, { 2: "focus", 7: "master" })
  assert.deepEqual(profile.pins.foot,
    { workspace: "7", slots: [1, 2], name: "Foot", command: "foot -e btop" })
  assert.equal(profile.pins.zed.workspace, "2")
  assert.equal(profile.pins.discord.workspace, "9")
  assert.deepEqual(profile.autostart, ["7", "9"])
})

test("a swap leaves what is not keyed by workspace alone", () => {
  const before = swapFixture()
  const next = Model.swappedWorkspaces(before, 2, 7)
  assert.deepEqual(next.layouts, before.layouts)
  assert.deepEqual(next.profiles[0].monitors, before.profiles[0].monitors)
  assert.deepEqual(next.profiles[0].catches, before.profiles[0].catches)
  assert.equal(next.profiles[0].fallback, before.profiles[0].fallback)
  assert.deepEqual(next.profiles[1], before.profiles[1])
  // The input document is not touched.
  assert.deepEqual(before, swapFixture())
})

test("a workspace with nothing assigned stays that way after a swap", () => {
  const config = Model.normalizeConfig({
    profiles: [{ name: "default", assignments: { 2: "master" }, autostart: [2] }]
  })
  const next = Model.swappedWorkspaces(config, 2, 7)
  assert.deepEqual(next.profiles[0].assignments, { 7: "master" })
  assert.equal("2" in next.profiles[0].assignments, false)
  assert.deepEqual(next.profiles[0].autostart, ["7"])
})

test("swapping twice restores the document", () => {
  const original = swapFixture()
  const back = Model.swappedWorkspaces(Model.swappedWorkspaces(original, 2, 7), 7, 2)
  assert.deepEqual(back, original)
})

test("a swap that would change nothing is null", () => {
  const config = swapFixture()
  assert.equal(Model.swappedWorkspaces(config, 2, 2), null)
  assert.equal(Model.swappedWorkspaces(config, 3, 4), null)
  assert.equal(Model.swappedWorkspaces(config, 0, 2), null)
  assert.equal(Model.swappedWorkspaces(config, 2, Model.MAX_WORKSPACE_ID + 1), null)
  assert.equal(Model.swappedWorkspaces(config, "name:code", 2), null)
  assert.equal(Model.swappedWorkspaces(config, "two", 2), null)
  // Same layout on both sides and nothing else keyed to either: still nothing.
  const same = Model.normalizeConfig({
    profiles: [{ name: "default", assignments: { 2: "master", 7: "master" } }]
  })
  assert.equal(Model.swappedWorkspaces(same, 2, 7), null)
})

// A fake Hyprland for the live half. Workspaces are tables with an id and a
// layout; `change_id` re-keys them, and, like the real one, does nothing but
// warn when the target id is taken. Every rule and move is logged in order.
function swapLuaPrelude(workspaces, options) {
  const opts = options || {}
  const rows = workspaces.map((ws) =>
    `byId[${ws.id}] = { id = ${ws.id}, name = "${ws.name}", tiled_layout = "${ws.layout}" }`)
  return [
    "LOG = {}",
    "byId = {}",
    "persistent = {}",
    ...rows,
    "hl = {",
    "  get_workspace = function(id) return byId[id] end,",
    "  get_workspaces = function()",
    "    local out = {}",
    "    for _, ws in pairs(byId) do out[#out + 1] = ws end",
    "    return out",
    "  end,",
    "  workspace_rule = function(spec)",
    '    local flag = spec.persistent == nil and "" or (spec.persistent and " persistent" or " not persistent")',
    '    LOG[#LOG + 1] = "rule " .. spec.workspace .. " " .. tostring(spec.layout) .. flag',
    "    persistent[tonumber(spec.workspace)] = spec.persistent and spec.layout or nil",
    "    return {}",
    "  end,",
    // A persistent rule for a number nobody has brings that workspace into
    // being on the next scheduled pass, which is what the swap asks for.
    "  exec_scheduled_prop_refresh_immediately = function()",
    opts.refreshIgnored ? "" : [
      "    for id, layout in pairs(persistent) do",
      '      if not byId[id] then byId[id] = { id = id, name = "ws" .. id, tiled_layout = layout } end',
      "    end"
    ].join("\n"),
    "  end,",
    opts.dispatchIgnored ? "  dispatch = function() end," : "  dispatch = function(d) d() end,",
    "  dsp = { workspace = {",
    opts.noChangeId ? "" : [
      "    change_id = function(o)",
      "      return function()",
      '        LOG[#LOG + 1] = "move " .. o.workspace.name .. " " .. o.id',
      "        if byId[o.id] then return end",
      "        byId[o.workspace.id] = nil",
      "        o.workspace.id = o.id",
      "        byId[o.id] = o.workspace",
      "      end",
      "    end"
    ].join("\n"),
    "  } }",
    "}"
  ].join("\n")
}

function runSwapLua(prelude, a, b) {
  return runLua([prelude, Model.evalPayload(Model.swapWorkspacesLua(a, b)),
    'print(table.concat(LOG, "\\n"))'].join("\n")).trim().split("\n")
}

test("the live swap parks each destination's rule before moving into it", () => {
  const prelude = swapLuaPrelude([
    { id: 2, name: "A", layout: "master" },
    { id: 7, name: "B", layout: "dwindle" },
    { id: 2147483647, name: "top", layout: "dwindle" }
  ])
  assert.deepEqual(runSwapLua(prelude, 2, 7), [
    "rule 2147483646 master",
    "move A 2147483646",
    "rule 2 dwindle",
    "move B 2",
    "rule 7 master",
    "move A 7"
  ])
})

test("a swap with one live workspace first makes the other exist, then lets it go", () => {
  const prelude = swapLuaPrelude([{ id: 7, name: "B", layout: "lua:omarchy-wsl-focus" }])
  assert.deepEqual(runSwapLua(prelude, 2, 7), [
    "rule 2 lua:omarchy-wsl-focus persistent",
    "rule 2147483647 lua:omarchy-wsl-focus",
    "move ws2 2147483647",
    "rule 2 lua:omarchy-wsl-focus",
    "move B 2",
    "rule 7 lua:omarchy-wsl-focus",
    "move ws2 7",
    // Persistence was set on number 2, where the live workspace now sits, so
    // it is lifted there; nothing keeps the empty one on 7.
    "rule 2 lua:omarchy-wsl-focus not persistent"
  ])
})

test("a swap takes along what the runtime knows by number", () => {
  const prelude = [swapLuaPrelude([
    { id: 2, name: "A", layout: "lua:omarchy-wsl-focus" }, { id: 7, name: "B", layout: "dwindle" }
  ]), "_G.__omarchy_wsl = { owned = { ['2'] = 'claim' }, slots = { ['2'] = 'apps', ['7'] = 'others' } }"].join("\n")
  const out = runLua([prelude, Model.evalPayload(Model.swapWorkspacesLua(2, 7)), "local W = _G.__omarchy_wsl",
    "print(W.owned['2'], W.owned['7'], W.slots['2'], W.slots['7'], W.windows)"].join("\n"))
  assert.equal(out.trim().split(/\s+/).join(" "), "nil claim others apps nil")
})

test("a swap works while a named workspace without an id is open", () => {
  const prelude = [swapLuaPrelude([
    { id: 2, name: "A", layout: "master" }, { id: 7, name: "B", layout: "dwindle" }
  ]), "byId.code = { name = 'code', addressable_name = 'code', tiled_layout = 'dwindle' }"].join("\n")
  assert.deepEqual(runSwapLua(prelude, 2, 7).filter((line) => line.startsWith("move")),
    ["move A 2147483647", "move B 2", "move A 7"])
})

test("a workspace that could not be made to exist stops the swap before anything moves", () => {
  const prelude = swapLuaPrelude([{ id: 7, name: "B", layout: "master" }], { refreshIgnored: true })
  assert.throws(() => runSwapLua(prelude, 2, 7), /workspace 2 could not be created/)
})

test("a swap with neither workspace live touches nothing in Hyprland", () => {
  assert.deepEqual(runSwapLua(swapLuaPrelude([]), 2, 7), [""])
})

test("a move that did not land is reported, not trusted", () => {
  const prelude = swapLuaPrelude([
    { id: 2, name: "A", layout: "master" },
    { id: 7, name: "B", layout: "dwindle" }
  ], { dispatchIgnored: true })
  assert.throws(() => runSwapLua(prelude, 2, 7), /workspaces 2 and 7 did not swap/)
})

test("a Hyprland without change_id is told so before anything moves", () => {
  const prelude = swapLuaPrelude([{ id: 2, name: "A", layout: "master" }], { noChangeId: true })
  assert.throws(() => runSwapLua(prelude, 2, 7), /needs Hyprland 0\.56 or newer/)
})

test("the live swap refuses what the document half refuses", () => {
  assert.equal(Model.swapWorkspacesLua(2, 2), "")
  assert.equal(Model.swapWorkspacesLua(0, 2), "")
  assert.equal(Model.swapWorkspacesLua("name:code", 2), "")
  assert.match(Model.swapWorkspacesLua(2, 7), /hl\.get_workspace\(2\), hl\.get_workspace\(7\)/)
})

test("swapping two workspaces asks Hyprland first and the document second", () => {
  const sync = fs.readFileSync(path.join(__dirname, "..", "HyprlandSync.qml"), "utf8")
  assert.match(sync, /function swap\(from, to\)/)
  // Its own process: the sync queue is latest-wins, and the gather queue never
  // reports back, which a swap must.
  assert.match(sync, /id: swapProcess/)
  assert.match(sync, /if \(!active \|\| lua === "" \|\| swapping \|\| Shared\.state\.swapper\) return false/)
  assert.match(sync, /signal swapped\(string from, string to, string profile\)/)
  assert.match(sync, /signal swapFailed\(string from, string to, string message\)/)

  const qml = fs.readFileSync(path.join(__dirname, "..", "Panel.qml"), "utf8")
  assert.match(qml, /function swapWorkspaces\(from, to\)/)
  // The document is swapped only once the compositor has confirmed, so a
  // refused swap leaves the file as it was.
  assert.match(qml,
    /function onSwapped\(from, to, profile\)[\s\S]{0,200}?Model\.swappedWorkspaces\(root\.config, from, to, profile\)/)
  // The highlighted workspace follows its workspace to the new number.
  assert.match(qml, /if \(selectedWorkspace === from\) selectedWorkspace = to/)
  assert.match(qml, /function swap\(a: string, b: string\): string/)
  assert.match(qml, /if \(!root\.swapWorkspaces\(from, to\)\) return "a swap is already underway"/)
})

test("a workspace's menu offers a swap with each other numbered workspace in the strip", () => {
  const qml = fs.readFileSync(path.join(__dirname, "..", "Panel.qml"), "utf8")
  assert.match(qml, /function swapTargets\(workspace\)/)
  // The strip's numbered workspaces, empty ones included, never the one the
  // menu is on, and nothing while a swap is already underway.
  assert.match(qml, /if \(self === null \|\| sync\.swapping\) return \[\]/)
  assert.match(qml, /return workspaceRow\.filter\(/)
  assert.match(qml, /return \{ key: "swap:" \+ target, label: displayWorkspaceLabel\(target, false\) \}/)
  // The menu and the command line go through the same entry point.
  assert.match(qml, /else if \(key\.indexOf\("swap:"\) === 0\) swapWorkspaces\(workspace, key\.slice\(5\)\)/)
})

function storeFixture() {
  const state = {
    Model, config: Model.defaultConfig(), ready: false, fromDisk: false,
    unread: false, lastError: "", revision: 0, missingReads: 0, saveTries: 0, retryRead: false, sourceToken: "missing",
    saveRetry: { running: false, restart() { this.running = true }, stop() { this.running = false } },
    path: "/config/workspace-layout.json", loads: [], writes: [],
    console: { warn() {} },
    loaded(existed) { state.loads.push(existed) },
    file: { save(text) { state.writes.push(text) }, load() {} }
  }
  state.root = state
  for (const name of ["apply", "save", "write", "saveFailed", "mutate", "stage", "adopt", "readFailed", "keepFile", "finishPresence"]) {
    state[name] = qmlFunction("ConfigStore.qml", name, state)
  }
  return state
}

test("a pending config read cannot authorize a save or replace the document", () => {
  const store = storeFixture()
  for (let i = 0; i < 4; i++) store.finishPresence(1, 0)
  assert.equal(store.ready, false)
  assert.equal(store.revision, 0)
  assert.equal(store.mutate(draft => { draft.activeProfile = "other" }), false)
  assert.equal(store.stage(draft => { draft.layouts = [] }), false)
  assert.deepEqual(store.writes, [])
})

test("a failed save is written again, a few times", () => {
  // Hyprland refuses a layout that is not on the disk yet. Without a second
  // write, one full disk would block each change until the next start.
  const store = storeFixture()
  store.adopt("{}")
  store.mutate(draft => { draft.profiles[0].assignments = { 2: "focus" } })
  store.saveFailed()
  assert.deepEqual([store.saveRetry.running, store.writes.length], [true, 1])
  assert.match(store.lastError, /Cannot save the layout config/)
  for (let i = 0; i < 9; i++) {
    if (!store.saveRetry.running) break
    store.saveRetry.running = false
    store.saveTries++
    store.write()
    store.saveFailed()
  }
  assert.deepEqual([store.saveRetry.running, store.writes.length], [false, 6])
  assert.equal(store.writes[5], store.writes[0])
  assert.equal(store.sourceToken, Model.contentToken(store.writes[5]))
  // The next edit starts over. A file that somebody else wrote ends it.
  store.mutate(draft => { draft.profiles[0].assignments = {} })
  store.saveFailed()
  assert.equal(store.saveRetry.running, true)
  store.adopt("{}")
  assert.equal(store.saveRetry.running, false)
})

test("a confirmed first run becomes ready without a config write", () => {
  const store = storeFixture()
  store.finishPresence(0, 0)
  assert.equal(store.ready, false)
  store.finishPresence(2, 0)
  assert.equal(store.missingReads, 0)
  store.finishPresence(0, 0)
  store.finishPresence(0, 0)
  assert.equal(store.ready, true)
  assert.equal(store.fromDisk, false)
  assert.deepEqual(store.loads, [false])
  assert.deepEqual(store.writes, [])
})

test("read failures and invalid JSON preserve the last good custom config", () => {
  const store = storeFixture()
  const custom = Model.normalizeConfig({
    layouts: [{ id: "custom-test", weights: [62, 38] }],
    profiles: [{ name: "default", assignments: { 2: "custom-test" } }]
  })
  store.adopt(JSON.stringify(custom))
  assert.equal(store.fromDisk, true)
  for (const reason of ["missing", "unreadable", "large"]) {
    store.readFailed(reason)
    store.finishPresence(0, 0)
    store.finishPresence(0, 0)
    assert.deepEqual(store.config, custom)
  }
  for (const text of ["{", "null", "[]"]) {
    store.adopt(text)
    assert.deepEqual(store.config, custom)
    assert.notEqual(store.lastError, "")
  }
  assert.equal(store.revision, 1)
  assert.deepEqual(store.writes, [])
})

test("a save that comes back from the disk does not undo a drag", () => {
  const store = storeFixture()
  store.adopt("{}")
  store.mutate(draft => { draft.layouts[0].name = "Saved" })
  store.stage(draft => { draft.layouts[0].name = "Dragged" })
  const revision = store.revision
  store.adopt(store.writes[0])
  // Hyprland still hears of it, because it refuses a document that is not on the disk.
  assert.deepEqual([store.config.layouts[0].name, store.revision], ["Dragged", revision + 1])
  // The change of somebody else counts, also in a drag.
  store.adopt(store.writes[0].replace("Saved", "Theirs"))
  assert.equal(store.config.layouts[0].name, "Theirs")
  // The same text ends an error, as when the user takes a typing error back.
  store.adopt("{")
  store.adopt(store.writes[0].replace("Saved", "Theirs"))
  assert.deepEqual([store.lastError, store.unread, store.config.layouts[0].name], ["", false, "Theirs"])
})

test("nothing writes over a config that the plugin cannot read", () => {
  const store = storeFixture()
  const edit = () => store.mutate(draft => { draft.profiles[0].assignments = { 2: "focus" } })
  const causes = {
    "a typing error": () => store.adopt('{ "mine": [1, 2, }'),
    "no permission": () => store.readFailed("unreadable"),
    "too large": () => store.readFailed("large")
  }
  for (const [name, fail] of Object.entries(causes)) {
    store.adopt("{}")
    // A save that failed before does not come back either.
    edit()
    store.saveFailed()
    store.writes.length = 0
    const before = store.config
    fail()
    assert.deepEqual([edit(), store.save(store.config), store.stage(() => {})], [false, false, false], name)
    assert.deepEqual([store.saveRetry.running, store.retryRead, store.ready, store.writes.length], [false, true, true, 0], name)
    assert.equal(store.config, before, name)
    assert.notEqual(store.lastError, "", name)
  }
  // The file is right again, or gone. Both end it.
  store.adopt("{}")
  assert.deepEqual([store.lastError, edit()], ["", true])
  store.adopt("{")
  store.readFailed("missing")
  assert.equal(edit(), true)
  // The same at the start, when the user deletes a file that never loaded.
  const first = storeFixture()
  first.adopt("{")
  assert.deepEqual([first.ready, first.unread], [false, true])
  first.finishPresence(0, 0)
  first.finishPresence(0, 0)
  assert.deepEqual([first.ready, first.unread, first.lastError], [true, false, ""])
  const qml = fs.readFileSync(path.join(__dirname, "..", "Panel.qml"), "utf8")
  assert.match(qml, /property bool editable: store\.ready && !store\.unread && /)
})

test("the plugin does not write a config that it could not read again", () => {
  const store = storeFixture()
  store.adopt("{}")
  store.mutate(draft => { draft.profiles[0].assignments = { 2: "focus" } })
  const [before, revision] = [store.config, store.revision]
  const added = store.mutate(draft => {
    for (let i = 0; i < 400; i++) {
      draft.profiles[0].pins["app-" + i] = { workspace: "2", command: "é".repeat(Model.MAX_COMMAND_LENGTH), reviewed: true }
    }
  })
  assert.equal(added, false)
  assert.match(store.lastError, /not saved/)
  assert.deepEqual([store.config, store.revision, store.writes.length], [before, revision, 1])
  // A smaller change still works.
  assert.equal(store.mutate(draft => { draft.profiles[0].assignments = {} }), true)
})

test("a Super+L snapshot keeps the identity of each file and ignores other contents", () => {
  const record = (id, stamp, content) => "\u001e" + id + "\u001f" + stamp + "\u001f" + content + "\n"
  const snapshot = Model.parseOmarchyToggleSnapshot(
    record(4, "first", 'hl.workspace_rule({ workspace = "4", layout = "dwindle" })') +
    record(2, "second", 'hl.workspace_rule({ workspace = "2", layout = "scrolling" })') +
    record(7, "wrong-file", 'hl.workspace_rule({ workspace = "4", layout = "master" })'))
  assert.deepEqual(snapshot, {
    2: { layout: "scrolling", stamp: "second" }, 4: { layout: "dwindle", stamp: "first" }
  })
})

const SHARED = ["copies", "state", "join", "leave", "elect", "tell", "refresh", "endSwap"]

// One copy of HyprlandSync. Copies that get the same `shared` are in the same
// shell process.
function syncFixture(shared = qmlLibrary("Shared.js", SHARED), rank = 1) {
  const timer = () => ({ interval: 0, started: 0, restart() { this.started++ } })
  const state = {
    Model, Shared: shared, rank, leads: false, config: Model.defaultConfig(), active: true,
    syncWanted: false, syncForced: false, retryDelay: 1000,
    pendingSync: "", currentSync: "", pendingGathers: [], pendingPreview: "", lastError: "", applied: false,
    followed(document) { this.config = document },
    sourceToken: "", documentPath: "/config/workspace-layout.json", pendingToken: "", currentToken: "", currentReleases: [],
    swapping: false, swapInFlight: false, pendingSwap: "", swapFrom: "", swapTo: "", swapProfile: "",
    workspacesReady: false, live: { monitors: {}, layouts: {} }, monitorBlocks: {}, monitorBlocksLoaded: true,
    get liveWorkspaceMonitors() { return Model.mergeMonitorBlockOwners(this.live.monitors, this.monitorBlocks) },
    get liveWorkspaceLayouts() { return this.live.layouts },
    refreshTimer: timer(), retryTimer: timer(),
    holdsKeyboard: false, holdTimer: { running: false, restart() { this.running = true } },
    workspacesRenamed() {}, swapFailed() {}
  }
  state.root = state
  for (const name of ["workspaceRead", "syncProcess", "gatherProcess", "previewProcess", "swapProcess"]) {
    state[name] = { running: false, command: [] }
  }
  for (const name of ["sync", "refresh", "request", "drive", "acceptWorkspaces", "settle", "syncFailed", "letGo", "forgetApplied",
    "adoptLive", "adoptResult", "adoptRenames", "abortPendingSwap", "gather", "launch", "swap", "preview", "flushPreview"]) {
    state[name] = qmlFunction("HyprlandSync.qml", name, state)
  }
  shared.join(state)
  // What the process handlers do with the two replies.
  state.reply = (workspaces) => {
    state.workspaceRead.running = false
    if (state.acceptWorkspaces(JSON.stringify(workspaces || []))) state.drive()
  }
  state.finish = () => {
    state.syncProcess.running = false
    shared.state.applied = state.currentSync
    state.currentReleases.forEach((id) => delete shared.state.released[id])
    state.settle()
    state.request(false)
  }
  // The read that follows each sync, on the same workspaces.
  state.confirm = (workspaces) => {
    assert.equal(state.workspaceRead.running, true)
    state.reply(workspaces)
  }
  return state
}

test("one copy leads, and the service goes before a panel", () => {
  const shared = qmlLibrary("Shared.js", SHARED)
  const [left, right] = [syncFixture(shared), syncFixture(shared)]
  assert.deepEqual([left.leads, right.leads], [true, false], "the first panel leads")
  const service = syncFixture(shared, 0)
  assert.deepEqual([left.leads, right.leads, service.leads], [false, false, true])
  shared.leave(left)
  assert.equal(service.leads, true, "a monitor that goes away changes nothing")
  shared.leave(service)
  assert.deepEqual([left.leads, right.leads], [false, true], "a copy that left cannot lead")
  shared.state.applied = "old"
  shared.leave(right)
  assert.deepEqual([shared.copies.length, shared.state.applied, shared.state.leader], [0, "", null])
})

test("a background change reaches Hyprland once, whatever the number of copies", () => {
  const shared = qmlLibrary("Shared.js", SHARED)
  const panel = syncFixture(shared)
  const service = syncFixture(shared, 0)
  const live = [{ id: 2, name: "2", monitor: "DP-1", tiledLayout: "master" }]
  // Every copy sees the document change. Only the leader starts its timer.
  service.refreshTimer.started = 0
  for (const copy of [panel, service]) copy.refresh()
  assert.deepEqual([panel.refreshTimer.started, service.refreshTimer.started], [0, 1])
  service.request(false)
  service.reply(live)
  assert.equal(service.syncProcess.running, true)
  service.finish()
  // The others learn what Hyprland said without a process of their own.
  assert.equal(panel.workspaceRead.running, false)
  assert.deepEqual([panel.applied, panel.workspacesReady, panel.liveWorkspaceLayouts["2"]], [true, true, "master"])
  assert.equal(panel.liveWorkspaceMonitors["2"], "DP-1")
  // One more read, and nothing changed, so nothing runs in the compositor.
  service.confirm(live)
  assert.equal(service.syncProcess.running, false)

  // An action runs in the panel that the user works in, also when it leads
  // nothing and the rules are the same.
  panel.sync()
  panel.reply(live)
  assert.equal(panel.syncProcess.running, true)
  panel.finish()
  panel.confirm(live)
  service.request(false)
  service.reply(live)
  assert.equal(service.syncProcess.running, false, "the leader has nothing to add")

  // A drag changes a layout behind the record, so the next change must not be
  // skipped.
  panel.preview(Model.findLayout(panel.config, "focus"))
  panel.previewProcess.running = false
  service.request(false)
  service.reply(live)
  assert.equal(service.syncProcess.running, true)

  // A panel on a new monitor starts with what the others know.
  const late = syncFixture(shared)
  assert.deepEqual([late.leads, late.workspacesReady, late.liveWorkspaceMonitors["2"]], [false, true, "DP-1"])
})

test("a sync that fails is tried again, less and less often", () => {
  const shared = qmlLibrary("Shared.js", SHARED)
  const panel = syncFixture(shared)
  const service = syncFixture(shared, 0)
  const waits = []
  for (let i = 0; i < 7; i++) {
    service.syncFailed("no answer")
    waits.push(service.retryTimer.interval)
  }
  assert.deepEqual(waits, [1000, 2000, 4000, 8000, 16000, 30000, 30000])
  assert.equal(panel.lastError, "no answer", "the panel shows what went wrong in the service")
  service.request(false)
  service.reply([])
  service.finish()
  assert.deepEqual([panel.lastError, service.retryDelay], ["", 1000])

  // Two copies that save at the same time are no error. A document that keeps
  // changing, or that this copy cannot read, is.
  service.syncFailed("error: " + Model.CONFIG_CHANGED)
  assert.equal(panel.lastError, "")
  service.syncFailed(Model.CONFIG_CHANGED)
  service.syncFailed(Model.CONFIG_CHANGED)
  assert.equal(panel.lastError, Model.CONFIG_CHANGED)
})

test("a pick right after Super+L is a new claim", () => {
  const shared = qmlLibrary("Shared.js", SHARED)
  const panel = syncFixture(shared)
  const service = syncFixture(shared, 0)
  const live = [{ id: 1, name: "1", monitor: "DP-1", tiledLayout: "lua:omarchy-wsl-focus" }]
  const picked = Model.defaultConfig()
  picked.profiles[0].assignments = { 1: "focus" }
  for (const copy of [panel, service]) Object.assign(copy, { config: picked, sourceToken: "0a1b2c3d" })
  panel.sync()
  panel.reply(live)
  panel.finish()
  panel.confirm(live)

  // The watcher in the service lets go. Before its sync runs, the user picks the
  // same layout again, so the document is what it was.
  service.letGo(Model.defaultConfig())
  assert.deepEqual(Object.keys(shared.state.released), ["1"])
  service.config = picked
  panel.sync()
  panel.reply(live)
  assert.match(panel.syncProcess.command[2], /if actual ~= expected[\s\S]*W\.let_go\("1"\)[\s\S]*W\.begin_workspaces\(\)/)
  assert.doesNotMatch(panel.currentSync, /W\.let_go\("1"\)/, "the generated file does not repeat it")
  panel.finish()
  assert.deepEqual(shared.state.released, {})
  panel.confirm(live)
  assert.equal(panel.syncProcess.running, false)
})

test("the plugin knows which workspaces a document lets go of", () => {
  const before = Model.normalizeConfig({ profiles: [{ name: "a", assignments: { 1: "focus", 4: "even", "name:code": "even" },
    monitors: { "DP-1": "focus" } }] })
  const after = Model.normalizeConfig({ profiles: [{ name: "a", assignments: { 4: "even", 2: "hyprland" },
    monitors: { "DP-1": "focus" } }] })
  // 2 follows its monitor until now, 1 is not open, and 3 keeps its layout.
  assert.deepEqual(Model.releasedWorkspaces(before, after, { 2: "DP-1", 3: "DP-1", 5: "DP-2" }).sort(), ["1", "2", "name:code"])
  assert.equal(Model.letGoLua([]), "")
})

test("the other copies wait while one swaps two workspaces", () => {
  const shared = qmlLibrary("Shared.js", SHARED)
  const panel = syncFixture(shared)
  const service = syncFixture(shared, 0)
  assert.equal(panel.swap(2, 7), true)
  assert.equal(service.swap(3, 4), false)
  service.request(false)
  assert.equal(service.workspaceRead.running, false)
  panel.swapping = panel.swapInFlight = false
  shared.endSwap()
  assert.equal(service.workspaceRead.running, true)
  // A panel that goes away in the middle holds up nobody.
  service.workspaceRead.running = false
  panel.swap(2, 7)
  shared.leave(panel)
  assert.equal(shared.state.swapper, null)
})

// Run the shell half of the Super+L watcher on real files.
function toggleFolder(files) {
  const dir = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "wsl-toggles-"))
  const write = (name, layout) => fs.writeFileSync(path.join(dir, name),
    'o.workspace_mode({ workspace = "' + name.replace(".lua", "") + '", mode = "' + layout + '" })\n')
  for (const name in files) write(name, files[name])
  const print = (forget) => {
    const args = Model.omarchyToggleScanArgs(dir, forget)
    const run = childProcess.spawnSync(args[0], args.slice(1), { encoding: "utf8", maxBuffer: 1 << 26 })
    assert.equal(run.status, 0, run.stderr)
    return run.stdout
  }
  const scan = (forget) => Model.parseOmarchyToggleSnapshot(print(forget))
  return { dir, write, print, scan, done: () => fs.rmSync(dir, { recursive: true, force: true }) }
}

test("the Super+L reader deletes a file only when nobody wrote it since", () => {
  const folder = toggleFolder({ "2.lua": "scrolling", "3.lua": "master", "default.lua": "floating", "notes.txt": "master" })
  try {
    const first = folder.scan({})
    assert.deepEqual(Object.keys(first), ["2", "3"])
    assert.equal(first["2"].layout, "scrolling")
    // The user presses the key again on 3 between the read and the delete.
    folder.write("3.lua", "master")
    const second = folder.scan({ 2: first["2"].stamp, 3: first["3"].stamp, 9: "none" })
    assert.deepEqual(Object.keys(second), ["3"])
    assert.notEqual(second["3"].stamp, first["3"].stamp)
    assert.deepEqual(fs.readdirSync(folder.dir).sort(), ["3.lua", "default.lua", "notes.txt"])
  } finally {
    folder.done()
  }
})

test("the Super+L reader skips a file that is too large", () => {
  const folder = toggleFolder({ "2.lua": "scrolling", "3.lua": "master", "4.lua": "dwindle" })
  const pad = (name, bytes) => {
    const file = path.join(folder.dir, name)
    const text = fs.readFileSync(file, "utf8")
    fs.writeFileSync(file, text + "-".repeat(bytes - text.length))
  }
  try {
    pad("2.lua", Model.MAX_TOGGLE_BYTES)
    pad("3.lua", Model.MAX_TOGGLE_BYTES + 1)
    // The size is in the metadata, so a sparse file needs no disk space.
    fs.truncateSync(path.join(folder.dir, "4.lua"), 2 ** 40)
    // A link counts as the file that it names. A device and a folder are no files.
    fs.renameSync(path.join(folder.dir, "4.lua"), path.join(folder.dir, "large.txt"))
    fs.symlinkSync("large.txt", path.join(folder.dir, "4.lua"))
    fs.symlinkSync("2.lua", path.join(folder.dir, "5.lua"))
    fs.symlinkSync("/dev/zero", path.join(folder.dir, "6.lua"))
    fs.mkdirSync(path.join(folder.dir, "7.lua"))
    const reply = folder.print({})
    assert.ok(reply.length < 3 * Model.MAX_TOGGLE_BYTES, "the reply has " + reply.length + " characters")
    assert.deepEqual(Object.keys(Model.parseOmarchyToggleSnapshot(reply)), ["2"])
  } finally {
    folder.done()
  }
})

test("the Super+L reader stops after a number of files", () => {
  const folder = toggleFolder({})
  try {
    const count = Model.MAX_TOGGLE_FILES + 40
    for (let i = count; i > 0; i--) folder.write(i + ".lua", "scrolling")
    // Other files do not take the place of a workspace.
    for (let i = 0; i < 300; i++) fs.writeFileSync(path.join(folder.dir, "0" + i + "x.lua"), "")
    const found = Object.keys(folder.scan({})).map(Number)
    assert.equal(found.length, Model.MAX_TOGGLE_FILES)
    assert.equal(Math.max(...found), Model.MAX_TOGGLE_FILES)
  } finally {
    folder.done()
  }
})

test("nothing reads a file or a reply without a limit", () => {
  const root = path.join(__dirname, "..")
  for (const name of fs.readdirSync(root).filter((file) => file.endsWith(".qml"))) {
    const qml = fs.readFileSync(path.join(root, name), "utf8")
    // FileView has no limit, so only LimitedFile has one, to watch and to write.
    const views = qml.split(/\bFileView\s*\{/).slice(1).map((part) => part.slice(0, part.indexOf("\n  }")))
    assert.equal(views.length, name === "LimitedFile.qml" ? 2 : 0, name)
    for (const view of views) {
      assert.match(view, /preload: false/)
      assert.doesNotMatch(view, /onLoaded|blockLoading|blockAllReads/)
    }
    assert.doesNotMatch(qml, /\b(watcher|writer)\.(text|data)\b/, name)
    assert.doesNotMatch(qml, /"hyprctl", "-j"|hyprctl -j/, name)
    assert.doesNotMatch(qml, /\bcat /, name)
  }
  const lua = Model.generateLua(Model.defaultConfig(), [1]) + Model.guardConfigLua("", "/config", "token")
  assert.match(lua, /:read\(/)
  assert.doesNotMatch(lua, /:read\(\s*["']/, "read('a') takes the whole file")
})

// One LimitedFile. `reader` and `writer` stand for the process and the FileView.
function fileFixture() {
  const file = {
    Model, path: "/config/file", watching: true, writing: false, again: false, outdated: false, calls: [],
    watcher: { reload() {} }, reader: { running: false },
    writer: {
      paths: [], set path(value) { this.paths.push(value) },
      setText(text) { file.calls.push("write " + text) }
    }
  }
  for (const name of ["loaded", "failed", "saved", "saveFailed"]) {
    file[name] = (value) => file.calls.push(value === undefined ? name : name + " " + value)
  }
  for (const name of ["load", "arrived", "save", "written"]) file[name] = qmlFunction("LimitedFile.qml", name, file)
  file.reply = (exitCode, bytes, text) => {
    assert.equal(file.reader.running, true)
    file.reader.running = false
    file.arrived(exitCode, bytes, text)
  }
  file.told = () => file.calls.splice(0).join(", ")
  return file
}

test("only a complete read inside the limit loads", () => {
  const file = fileFixture()
  const load = (exitCode, bytes) => {
    file.load()
    file.reply(exitCode, bytes, "text")
    return file.told()
  }
  assert.equal(load(0, 0), "loaded text")
  assert.equal(load(0, Model.MAX_FILE_BYTES), "loaded text")
  assert.equal(load(0, Model.MAX_FILE_BYTES + 1), "failed large")
  // A reply without a size is not a small file.
  assert.equal(load(0, undefined), "failed large")
  assert.equal(load(2, 0), "failed missing")
  // No failure loads something, whatever the process printed before it.
  for (const exitCode of [1, 3, 15, 127]) assert.equal(load(exitCode, 10), "failed unreadable")
})

test("a read and a write of one file do not mix", () => {
  const file = fileFixture()
  // The file changed during the read, so only the second read counts.
  file.load()
  file.load()
  file.reply(0, 3, "old")
  assert.equal(file.told(), "")
  file.reply(0, 3, "new")
  assert.equal(file.told(), "loaded new")
  // A save during a read. The read has the content from before.
  file.load()
  file.save("mine")
  file.reply(0, 3, "old")
  assert.equal(file.told(), "write mine")
  // The watcher reports the save before the write says that it is done.
  file.load()
  assert.equal(file.reader.running, false)
  file.written(true)
  assert.equal(file.told(), "saved")
  file.reply(0, 4, "mine")
  assert.equal(file.told(), "loaded mine")
  // A failed write. The caller tries again, and the old file does not undo that.
  file.load()
  file.save("next")
  file.load()
  file.written(false)
  file.reply(0, 4, "mine")
  assert.deepEqual([file.told(), file.reader.running], ["write next, saveFailed", false])
  // FileView skips a text that it knows, so it has to forget the text before each write.
  assert.deepEqual(file.writer.paths, ["", "/config/file", "", "/config/file"])
  // The plugin does not write what it could not read again.
  file.save("x".repeat(Model.MAX_FILE_BYTES + 1))
  assert.deepEqual([file.told(), file.writing], ["saveFailed", false])
})

test("the read command opens a file one time and stops after the limit", () => {
  const dir = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "wsl-read-"))
  const at = (name) => path.join(dir, name)
  const read = (name) => {
    const args = Model.limitedReadArgs(at(name))
    const run = childProcess.spawnSync(args[0], args.slice(1), { maxBuffer: 1 << 26, timeout: 5000 })
    return [run.status, run.stdout.length]
  }
  try {
    fs.writeFileSync(at("small"), "{}")
    fs.writeFileSync(at("empty"), "")
    fs.writeFileSync(at("full"), Buffer.alloc(Model.MAX_FILE_BYTES))
    fs.writeFileSync(at("huge"), "")
    fs.truncateSync(at("huge"), 2 ** 40)
    fs.symlinkSync("small", at("link"))
    fs.symlinkSync("nothing", at("broken"))
    fs.symlinkSync("/dev/zero", at("device"))
    fs.mkdirSync(at("folder"))
    fs.writeFileSync(at("-n"), "text")
    childProcess.spawnSync("mkfifo", [at("pipe")])
    assert.deepEqual(read("small"), [0, 2])
    assert.deepEqual(read("link"), [0, 2])
    assert.deepEqual(read("empty"), [0, 0])
    assert.deepEqual(read("-n"), [0, 4])
    assert.deepEqual(read("full"), [0, Model.MAX_FILE_BYTES])
    assert.deepEqual(read("huge"), [0, Model.MAX_FILE_BYTES + 1])
    assert.deepEqual(read("nothing"), [2, 0])
    for (const name of ["broken", "device", "folder", "pipe"]) assert.deepEqual(read(name), [3, 0], name)

    // A file that grows as fast as it can while the command reads it.
    fs.writeFileSync(at("grows"), "{}")
    const writer = childProcess.spawn("sh", ["-c", 'head -c 50000000 /dev/zero >> "$1"', "grow", at("grows")])
    let last = 0
    for (let i = 0; i < 200 && last <= Model.MAX_FILE_BYTES; i++) last = read("grows")[1]
    writer.kill()
    assert.equal(last, Model.MAX_FILE_BYTES + 1)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("a reply of hyprctl has a limit, and a failure stays a failure", () => {
  const bin = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "wsl-bin-"))
  const run = (script, names) => {
    fs.writeFileSync(path.join(bin, "hyprctl"), "#!/bin/sh\n" + script + "\n", { mode: 0o755 })
    const args = Model.hyprctlReadArgs(names)
    return childProcess.spawnSync(args[0], args.slice(1),
      { encoding: "utf8", maxBuffer: 1 << 26, env: { ...process.env, PATH: bin + ":" + process.env.PATH } })
  }
  try {
    const good = run('echo "[\\"$1 $2\\"]"', ["clients", "monitors"])
    assert.deepEqual([good.status, good.stdout.split("\u001e").map((part) => JSON.parse(part)[0])],
      [0, ["-j clients", "-j monitors"]])
    assert.equal(run("exit 3", ["workspaces"]).status, 3)
    const large = run("head -c 9000000 /dev/zero | tr '\\0' x", ["clients"])
    assert.notEqual(large.status, 0)
    assert.equal(large.stdout.length, Model.MAX_REPLY_BYTES)
  } finally {
    fs.rmSync(bin, { recursive: true, force: true })
  }
})

test("only Omarchy's own files wake the reader", () => {
  const state = { Model, watchStarts: 3, watchProcess: { running: true }, scans: 0, looks: 0,
    noticeName: "workspace-layout-notification", pressed() { state.looks++ } }
  state.scanTimer = { restart() { state.scans++ } }
  const watched = qmlFunction("OmarchyToggleFollow.qml", "watched", state)
  // A clipboard tool, an editor, and other state of Omarchy do not count.
  for (const line of ["CLOSE_WRITE,CLOSE cliphist.db", "MOVED_TO .goutputstream-AB", "CLOSE_WRITE,CLOSE theme.name", "DELETE x.lua"]) {
    watched(line)
  }
  assert.deepEqual([state.scans, state.looks], [0, 0])
  for (const line of ["CLOSE_WRITE,CLOSE 4.lua", "MOVED_TO 121.lua", "DELETE 6.lua"]) watched(line)
  assert.deepEqual([state.scans, state.looks], [3, 3])
  // Omarchy told the user about a new layout. The live one says which.
  watched("CLOSE_WRITE,CLOSE workspace-layout-notification")
  assert.deepEqual([state.scans, state.looks, state.watchProcess.running], [3, 4, true])
  // The folder went away. The watch has to start again on the new one.
  watched("DELETE_SELF ")
  assert.equal(state.watchProcess.running, false)
})

test("a file that the panel made wrong is deleted after the layout applied", () => {
  const config = Model.normalizeConfig({ profiles: [{ name: "default", assignments: { 2: "focus", 3: "scrolling" } }] })
  const state = { Model, config, active: true, workspaceMonitors: {}, pendingForget: {}, scans: 0,
    snapshot: { 2: { layout: "scrolling", stamp: "a" }, 3: { layout: "scrolling", stamp: "b" } } }
  state.scanTimer = { restart() { state.scans++ } }
  state.forget = qmlFunction("OmarchyToggleFollow.qml", "forget", state)
  const prune = qmlFunction("OmarchyToggleFollow.qml", "prune", state)
  prune()
  assert.deepEqual([state.scans, state.pendingForget], [1, { 2: "a" }])
  // A swap names both numbers, also one without a file.
  state.pendingForget = {}
  state.forget(["3", "9"])
  assert.deepEqual([state.scans, state.pendingForget], [2, { 3: "b" }])
  state.active = false
  prune()
  assert.equal(state.scans, 2)
})

test("a full sync uses fresh compositor data instead of the QML monitor cache", () => {
  const sync = syncFixture()
  sync.config.profiles[0].monitors = { "DP-1": "focus", "DP-2": "master" }
  sync.workspaceMonitors = { 2: "DP-1", 7: "DP-2" }
  sync.sync()
  assert.equal(sync.syncProcess.running, false)
  assert.equal(sync.workspaceRead.running, true)
  sync.workspaceRead.running = false
  sync.acceptWorkspaces(JSON.stringify([
    { id: 2, name: "2", monitor: "DP-2" }, { id: 7, name: "7", monitor: "DP-1" }
  ]))
  sync.drive()
  assert.match(sync.currentSync, /W\.set_workspace\("2", "master"\)/)
  assert.match(sync.currentSync, /W\.set_workspace\("7", "lua:omarchy-wsl-focus"\)/)
  assert.equal(sync.syncProcess.running, true)
})

test("sync waits for a trustworthy config and keeps one-shot actions behind it", () => {
  const sync = syncFixture()
  sync.active = false
  sync.sync()
  sync.launch("foot", 2, true)
  assert.equal(sync.workspaceRead.running, false)
  assert.deepEqual(sync.pendingGathers, [])
  sync.active = true
  sync.sync()
  sync.launch("foot", 2, false)
  assert.equal(sync.gatherProcess.running, false)
  sync.workspaceRead.running = false
  sync.acceptWorkspaces("[]")
  sync.drive()
  assert.equal(sync.syncProcess.running, true)
  assert.equal(sync.gatherProcess.running, false)
  sync.syncProcess.running = false
  sync.drive()
  assert.equal(sync.gatherProcess.running, true)
})

test("the rules wait until an open panel has the keyboard", () => {
  const sync = syncFixture()
  sync.holdsKeyboard = true
  sync.sync()
  assert.deepEqual([sync.workspaceRead.running, sync.holdTimer.running], [true, true])
  sync.workspaceRead.running = false
  sync.acceptWorkspaces("[]")
  sync.drive()
  assert.equal(sync.syncProcess.running, false, "Hyprland does not know about the hold yet")
  sync.holdTimer.running = false
  sync.drive()
  assert.equal(sync.syncProcess.running, true)

  const closed = syncFixture()
  closed.sync()
  assert.equal(closed.holdTimer.running, false, "a closed panel has no keyboard to hold")
})

test("a swap drains prior actions and holds new syncs until the document follows", () => {
  const sync = syncFixture()
  sync.launch("foot", 2, false)
  assert.equal(sync.swap(2, 7), true)
  assert.equal(sync.swap(3, 4), false)
  assert.equal(sync.swapProcess.running, false)
  sync.gatherProcess.running = false
  sync.drive()
  assert.equal(sync.swapProcess.running, true)
  sync.sync()
  assert.equal(sync.workspaceRead.running, false)
  sync.swapProcess.running = false
  assert.equal(sync.swapInFlight, true)
  sync.config = Model.swappedWorkspaces(sync.config, 2, 7) || sync.config
  sync.swapInFlight = false
  sync.swapping = false
  sync.drive()
  assert.equal(sync.workspaceRead.running, true)
})

test("a completed swap changes the profile that requested it", () => {
  const config = swapFixture()
  config.activeProfile = "writing"
  const next = Model.swappedWorkspaces(config, 2, 7, "default")
  assert.equal(next.activeProfile, "writing")
  assert.deepEqual(next.profiles[1], config.profiles[1])
  assert.deepEqual(next.profiles[0].assignments, { 2: "focus", 7: "master" })
})

test("one manual workspace launch follows once across all its apps and windows", () => {
  const calls = []
  const state = {
    editable: true, pendingLaunches: [], runningApps: [], launchBaseline: {},
    launchCommandFor: app => app.command,
    sync: { launch: (...args) => calls.push(args) },
    launchWatch: { restart() {} }
  }
  state.root = state
  const launch = qmlFunction("Panel.qml", "launchMissing", state)
  launch("3", [
    { match: "foot", name: "Foot", command: "foot", count: 3 },
    { match: "editor", name: "Editor", command: "editor", count: 2 }
  ], true)
  assert.deepEqual(calls.map(call => call[2]), [true, false, false, false, false])
  calls.length = 0
  launch("3", [{ match: "browser", command: "browser", count: 2 }], false)
  assert.deepEqual(calls.map(call => call[2]), [false, false])
})

test("follow happens before launch and late windows cannot take focus", { skip: !luaAvailable }, () => {
  const output = runLua([
    lua_prelude(),
    "FOCUS = '1'; EVENTS = {}; LAUNCHES = {}",
    "hl.on = function(name, callback) EVENTS[name] = callback end",
    "hl.dsp.focus = function(options) return options.workspace end",
    "hl.dispatch = function(workspace) FOCUS = workspace end",
    "hl.exec_cmd = function(command, rules) LAUNCHES[#LAUNCHES + 1] = rules.workspace end",
    Model.generateLua(Model.defaultConfig(), [1, 3]),
    Model.launchAppLua("editor", 3, false),
    Model.launchAppLua("browser", 3, true),
    "assert(FOCUS == '3'); FOCUS = '9'",
    "for i = 1, 4 do _G.__omarchy_wsl.follow_window({ workspace = { id = 3 } }) end",
    "assert(FOCUS == '9'); assert(LAUNCHES[1] == '3 silent' and LAUNCHES[2] == '3 silent')",
    "print('ok')"
  ].join("\n"))
  assert.equal(output.trim(), "ok")
})

test("named workspaces require an explicit workspace, monitor, or global claim", () => {
  const config = Model.defaultConfig()
  assert.equal(Model.isWorkspaceManaged(config, "name:code", "DP-1"), false)
  config.profiles[0].monitors["DP-1"] = "focus"
  assert.equal(Model.isWorkspaceManaged(config, "name:code", "DP-1"), true)
  assert.equal(Model.isWorkspaceManaged(config, "name:code", "DP-2"), false)
  config.profiles[0].assignments["name:code"] = "master"
  assert.equal(Model.isWorkspaceManaged(config, "name:code", "DP-2"), true)
  delete config.profiles[0].assignments["name:code"]
  config.profiles[0].fallback = "golden"
  assert.equal(Model.isWorkspaceManaged(config, "name:code", "DP-2"), false)
  config.profiles[0].manageNamed = true
  assert.equal(Model.isWorkspaceManaged(config, "name:code", "DP-2"), true)
  config.profiles[0].assignments["name:code"] = "hyprland"
  assert.equal(Model.isWorkspaceManaged(Model.normalizeConfig(config), "name:code", "DP-1"), false)
  assert.equal(Model.normalizeProfile({ fallback: "scrolling" }, []).manageNamed, true)
  assert.equal(Model.normalizeProfile({ fallback: "scrolling", manageNamed: false }, []).manageNamed, false)
})

test("a numbered workspace gets its own layout back when the plugin lets go", { skip: !luaAvailable }, () => {
  const claimed = Model.defaultConfig()
  claimed.profiles[0].assignments = { 2: "focus", 3: "focus", 4: "golden" }
  const output = runLua([
    lua_prelude(),
    // 2 is open and scrolls, 3 does not exist yet, 4 still has a layout from an
    // earlier run of this plugin, which is no answer to what came before.
    "LIVE = { ['2'] = { id = 2, name = '2', tiled_layout = 'scrolling' },",
    "  ['4'] = { id = 4, name = '4', tiled_layout = 'lua:omarchy-wsl-even' } }",
    "RULES = {}",
    "hl.get_config = function() return 'master' end",
    "hl.get_workspace = function(ws) return LIVE[ws] end",
    "hl.workspace_rule = function(spec)",
    "  RULES[spec.workspace] = spec.layout",
    "  if LIVE[spec.workspace] then LIVE[spec.workspace].tiled_layout = spec.layout end",
    "end",
    Model.evalPayload(Model.generateLua(claimed, [2, 4])),
    "assert(RULES['2'] == 'lua:omarchy-wsl-focus' and RULES['1'] == nil)",
    Model.evalPayload(Model.generateLua(claimed, [2, 3, 4])),
    Model.evalPayload(Model.generateLua(Model.defaultConfig(), [2, 3, 4])),
    "print(RULES['2'], RULES['3'], RULES['4'], next(W and W.owned or _G.__omarchy_wsl.owned))"
  ].join("\n"))
  assert.equal(output.trim().split(/\s+/).join(" "), "scrolling master master nil")
})

// Writes the files of Super+L: { 2: "floating", default: "scrolling" }.
function withOmarchyModes(modes, work) {
  const state = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "wsl-state-"))
  const dir = path.join(state, "omarchy", "workspace-layouts")
  fs.mkdirSync(dir, { recursive: true })
  for (const [name, mode] of Object.entries(modes)) {
    const spec = name === "default" ? `default = "${mode}"` : `workspace = "${name}", mode = "${mode}"`
    fs.writeFileSync(path.join(dir, name + ".lua"), `o.workspace_mode({ ${spec} })\n`)
  }
  try {
    return work(state)
  } finally {
    fs.rmSync(state, { recursive: true, force: true })
  }
}

test("a layout tiles a workspace again that Omarchy floats", { skip: !luaAvailable }, () => {
  const config = Model.defaultConfig()
  config.profiles[0].assignments = { 2: "focus", 3: "focus", 4: "focus" }
  const lua = Model.evalPayload(Model.generateLua(config, [2, 3, 4]))
  const free = Model.evalPayload(Model.generateLua(Model.defaultConfig(), [2, 3, 4]))
  const claim = (modes, ...steps) => withOmarchyModes(modes, (state) => runLua([lua_prelude(), "MODES = {}",
    "o = { workspace_mode = function(spec) MODES[#MODES + 1] = spec.workspace .. '=' .. spec.mode end }",
    ...steps, "table.sort(MODES); print(table.concat(MODES, ' '))"].join("\n"), state).trim())
  const modes = { 2: "floating", 3: "scrolling" }
  // Once, when the claim is new. A later sync leaves the windows alone.
  assert.equal(claim(modes, lua, lua), "2=dwindle")
  // The plugin lets go, so the workspace floats again. The next claim is new.
  assert.equal(claim(modes, lua, lua, free), "2=dwindle 2=floating")
  assert.equal(claim(modes, lua, Model.letGoLua(["2"]), lua), "2=dwindle 2=dwindle 2=floating")
  // Omarchy can also float every workspace that has no mode of its own.
  assert.equal(claim({ ...modes, default: "floating" }, lua), "2=dwindle 4=dwindle")
  assert.equal(claim({ ...modes, default: "floating" }, lua, free), "2=dwindle 2=floating 4=dwindle 4=floating")
  // Super+L chose another layout in the meantime. It did not float the windows.
  assert.equal(claim(modes, lua, "hl.get_workspace = function(ws) return { id = 2, tiled_layout = 'scrolling' } end",
    Model.letGoLua(["2"])), "2=dwindle")
})

test("Omarchy gets a workspace back with the mode that Super+L saved", { skip: !luaAvailable }, () => {
  const live = (layouts) => ["RULES, LIVE = {}, {}",
    ...Object.entries(layouts).map(([ws, layout]) => `LIVE['${ws}'] = { id = ${ws}, name = '${ws}', tiled_layout = '${layout}' }`),
    "hl.get_config = function() return 'dwindle' end",
    "hl.get_workspace = function(ws) return LIVE[ws] end",
    "hl.workspace_rule = function(spec) RULES[spec.workspace] = spec.layout end"]
  const print = "local out = {}; for ws, layout in pairs(RULES) do out[#out + 1] = ws .. '=' .. layout end; " +
    "table.sort(out); print(table.concat(out, ' '))"
  const claimed = Model.defaultConfig()
  claimed.profiles[0].assignments = { 2: "master", 5: "focus" }
  const lua = Model.evalPayload(Model.generateLua(claimed, [1, 2, 3, 4, 5]))
  const free = Model.evalPayload(Model.generateLua(Model.defaultConfig(), [1, 2, 3, 4, 5]))
  const modes = { 1: "scrolling", 2: "scrolling", 4: "floating", default: "floating" }

  // Release 1.4 runs in this Hyprland. It gave each number a rule, without a record.
  const old = "_G.__omarchy_wsl = { registered = {}, rules = { ['1'] = {}, ['2'] = {}, ['3'] = {}, ['4'] = {} } }"
  const open = live({ 1: "dwindle", 2: "dwindle", 3: "dwindle", 4: "dwindle" })
  withOmarchyModes(modes, (state) => {
    // At once, and not with the next reload. Workspace 2 has a layout from the user.
    assert.equal(runLua([lua_prelude(), ...open, old, lua, print].join("\n"), state).trim(),
      "1=scrolling 2=master 3=dwindle 4=dwindle 5=lua:omarchy-wsl-focus")
    // One time only. Omarchy can change the layout of a workspace that is free.
    assert.equal(runLua([lua_prelude(), ...open, old, lua, "RULES = {}", lua, print].join("\n"), state).trim(),
      "2=master 5=lua:omarchy-wsl-focus")
    assert.equal(runLua([lua_prelude(), ...open, old, lua, "LIVE['2'].tiled_layout = 'master'", free, print].join("\n"), state).trim(),
      "1=scrolling 2=scrolling 3=dwindle 4=dwindle 5=dwindle")
    // A reload makes a new Lua state, and the workspace still shows the claimed layout.
    assert.equal(runLua([lua_prelude(), ...live({ 2: "master", 5: "lua:omarchy-wsl-focus" }), lua, free, print].join("\n"), state).trim(),
      "2=scrolling 5=dwindle")
    // A rule from the Hyprland config of the user is not in the files of Omarchy.
    assert.equal(runLua([lua_prelude(), ...live({ 5: "monocle" }), lua, "LIVE['5'].tiled_layout = 'lua:omarchy-wsl-focus'",
      free, print].join("\n"), state).trim(), "2=scrolling 5=monocle")
    // The pick in the panel deleted the file, so the default of Omarchy is next.
    assert.equal(runLua([lua_prelude(), ...live({ 1: "scrolling", 2: "scrolling" }), lua,
      `os.remove("${state}/omarchy/workspace-layouts/2.lua")`, "LIVE['2'].tiled_layout = 'master'", free, print].join("\n"), state).trim(),
      "2=dwindle 5=dwindle")
  })
})

test("a named workspace release restores its previous layout without replacing a foreign choice", { skip: !luaAvailable }, () => {
  const claimed = Model.defaultConfig()
  claimed.profiles[0].assignments["name:code"] = "focus"
  const unclaimed = Model.defaultConfig()
  const output = runLua([
    lua_prelude(),
    "WORKSPACE = { id = -1337, tiled_layout = 'master' }",
    "hl.get_workspace = function(name) return name == 'name:code' and WORKSPACE or nil end",
    "hl.workspace_rule = function(spec)",
    "  if spec.workspace == 'name:code' then WORKSPACE.tiled_layout = spec.layout end",
    "  return { set_enabled = function() error('Do not disable a shared rule') end }",
    "end",
    Model.evalPayload(Model.generateLua(claimed, ["name:code"])),
    "assert(WORKSPACE.tiled_layout == 'lua:omarchy-wsl-focus')",
    Model.evalPayload(Model.generateLua(unclaimed, ["name:code"])),
    "assert(WORKSPACE.tiled_layout == 'master')",
    Model.evalPayload(Model.generateLua(claimed, ["name:code"])),
    "WORKSPACE.tiled_layout = 'scrolling'",
    Model.evalPayload(Model.generateLua(unclaimed, ["name:code"])),
    "assert(WORKSPACE.tiled_layout == 'scrolling')",
    Model.evalPayload(Model.generateLua(claimed, ["name:code"])),
    Model.evalPayload(Model.generateLua(unclaimed, ["name:code"])),
    "assert(WORKSPACE.tiled_layout == 'scrolling'); print('ok')"
  ].join("\n"))
  assert.equal(output.trim(), "ok")
})

test("a named workspace without an id is known by its address, not by its shown name", () => {
  // Hyprland 0.57 gives a named workspace no id. A rename changes `name` only.
  // Rules and dispatchers keep taking the address.
  const renamed = { address: "code", id: null, type: "normal", name: "dev" }
  assert.equal(Model.workspaceKey(renamed), "name:code")
  assert.equal(Model.workspaceKey({ address: "code", type: "normal", name: "dev" }), "name:code")
  // Quickshell writes -1 for the id that is not there.
  assert.equal(Model.workspaceKey({ address: "code", id: -1, name: "dev" }), "name:code")
  // A numbered workspace with a name of its own keeps its number.
  assert.equal(Model.workspaceKey({ address: "4", id: 4, type: "normal", name: "mail" }), "4")
  // Older releases: a negative id, and the name is the selector.
  assert.equal(Model.workspaceKey({ id: -1337, name: "dev" }), "name:dev")
  assert.equal(Model.workspaceKey({ address: "", id: -1337, name: "dev" }), "name:dev")
  // A special workspace has no layout of its own to give, in either form.
  assert.equal(Model.workspaceKey({ address: "special:magic", id: null, type: "special", name: "special:magic" }), null)
  assert.equal(Model.workspaceKey({ address: "special:magic", id: -1, name: "special:magic" }), null)
  assert.equal(Model.workspaceKey({ id: -99, name: "special:magic" }), null)
  // Quickshell lists workspace 1 before it knows that its id is 1.
  assert.equal(Model.workspaceKey({ address: "", id: -1, name: "1" }), null)
  assert.equal(Model.workspaceKey({ address: "", id: null, name: "" }), null)

  const live = [
    { address: "1", id: 1, name: "1", monitor: "DP-1", tiledLayout: "dwindle" },
    Object.assign({ monitor: "DP-1", tiledLayout: "lua:omarchy-wsl-focus" }, renamed),
    { address: "chat", id: null, type: "normal", name: "dev", monitor: "DP-2", tiledLayout: "master" }
  ]
  const snapshot = Model.workspaceSnapshot(live)
  assert.deepEqual(snapshot.ids, ["1", "name:code", "name:chat"])
  assert.deepEqual(snapshot.monitors, { 1: "DP-1", "name:code": "DP-1", "name:chat": "DP-2" })
  assert.equal(snapshot.layouts["name:code"], "focus")
  // Two of them do not collide, and a rename moves nothing in the document.
  assert.equal(Object.keys(snapshot.names).length, 3)
  const before = Model.workspaceSnapshot([Object.assign({}, live[1], { name: "code" }), live[2]])
  assert.deepEqual(Model.workspaceRenames(before.names, Model.workspaceSnapshot(live.slice(1)).names), {})

  // The label is the name that Hyprland shows.
  const names = Model.workspaceShownNames(live)
  assert.deepEqual(names, { "name:code": "dev", "name:chat": "dev" })
  assert.equal(Model.workspaceDisplayLabel("name:code", { names }), "dev")
  assert.equal(Model.workspaceDisplayLabel("name:code", {}), "code")
  assert.equal(Model.workspaceDisplayLabel("4", { names }), "4")
})

test("windows on a workspace without an id are counted where they are", () => {
  const at = (cls, workspace) => ({ class: cls, mapped: true, address: "0x" + cls.length, workspace,
    at: [0, 0], size: [10, 10] })
  const code = { address: "code", type: "normal", name: "dev" }
  const clients = [at("a", { address: "1", id: 1, name: "1" }), at("bb", code), at("ccc", code),
    at("dddd", { address: "special:magic", type: "special", name: "special:magic" })]
  const state = Model.clientSnapshot(clients)
  assert.deepEqual(state.counts, { 1: 1, "name:code": 2 })
  assert.deepEqual(state.windows["name:code"], { bb: 1, ccc: 1 })
  assert.equal(state.apps.includes("dddd"), false)
  assert.notEqual(Model.captureClients(clients, "name:code"), null)
})

test("the Lua that reads a live workspace works without an id", { skip: !luaAvailable }, () => {
  const live = [
    "NAMED = setmetatable({ name = 'dev', addressable_name = 'code', special = false, tiled_layout = 'master' }, {})",
    "OLD = setmetatable({ id = -1337, name = 'dev', special = false }, { __index = function(_, key) error('no field ' .. key) end })",
    "MAGIC = { name = 'special:magic', addressable_name = 'special:magic', special = true }"
  ].join("\n")
  // The runtime places windows and restores groups by this key.
  const runtime = runLua([
    lua_prelude(), live, Model.LUA_RUNTIME,
    "W.slots = { ['name:code'] = { firefox = { 2 } }, ['name:dev'] = { foot = { 2 } } }",
    "local function pick(class, ws)",
    "  local out = W.assign({ { window = { class = class, workspace = ws } }, { window = { class = 'x', workspace = ws } } }, 2)",
    "  return out[1] .. ',' .. out[2]",
    "end",
    "print(pick('firefox', NAMED) .. ' ' .. pick('foot', OLD) .. ' ' .. pick('firefox', MAGIC))"
  ].join("\n"))
  assert.equal(runtime.trim(), "2,1 2,1 1,2")

  // The one-shot that takes a tab group apart.
  const ungroup = runLua([
    lua_prelude(), live,
    "TOGGLED = 0",
    "hl.dsp.group = { toggle = function(spec) return spec end }",
    "hl.dispatch = function(spec) TOGGLED = TOGGLED + 1 end",
    "local group = { members = { { class = 'mail' }, { class = 'mail' } } }",
    "hl.get_windows = function() return { { class = 'mail', workspace = NAMED, group = group }, { class = 'mail', workspace = MAGIC, group = { members = {} } } } end",
    Model.LUA_RUNTIME,
    Model.ungroupAppLua("mail", "name:code"),
    "print(TOGGLED)"
  ].join("\n"))
  assert.equal(ungroup.trim(), "1")
})

test("a named workspace Hyprland reports without an id still gets its layout", { skip: !luaAvailable }, () => {
  // Hyprland 0.57.2 can return a named workspace with no id; it must not be used as a table key.
  const claimed = Model.defaultConfig()
  claimed.profiles[0].assignments["name:code"] = "focus"
  const unclaimed = Model.defaultConfig()
  const output = runLua([
    lua_prelude(),
    "WORKSPACE = { tiled_layout = 'master' }",
    "hl.get_workspace = function(name) return name == 'name:code' and WORKSPACE or nil end",
    "hl.workspace_rule = function(spec)",
    "  if spec.workspace == 'name:code' then WORKSPACE.tiled_layout = spec.layout end",
    "  return { set_enabled = function() end }",
    "end",
    Model.evalPayload(Model.generateLua(claimed, ["name:code"])),
    "assert(WORKSPACE.tiled_layout == 'lua:omarchy-wsl-focus')",
    Model.evalPayload(Model.generateLua(unclaimed, ["name:code"])),
    "assert(WORKSPACE.tiled_layout == 'master'); print('ok')"
  ].join("\n"))
  assert.equal(output.trim(), "ok")
})

test("workspace name swaps move assignments, pins and login marks across all profiles", () => {
  const config = Model.normalizeConfig({ profiles: [
    { name: "default", assignments: { "name:code": "focus", "name:chat": "master" },
      pins: { editor: { workspace: "name:code", command: "editor --profile=work", slots: [1] } },
      autostart: ["name:code"] },
    { name: "other", assignments: { "name:code": "golden" }, pins: { browser: "name:chat" } }
  ] })
  const renames = Model.workspaceRenames(
    { "-1337": "name:code", "-1338": "name:chat", "2": "2" },
    { "-1337": "name:chat", "-1338": "name:code", "2": "7" })
  const next = Model.renamedWorkspaces(config, renames)
  assert.deepEqual(next.profiles[0].assignments, { "name:chat": "focus", "name:code": "master" })
  assert.equal(next.profiles[0].pins.editor.workspace, "name:chat")
  assert.equal(next.profiles[0].pins.editor.command, "editor --profile=work")
  assert.deepEqual(next.profiles[0].autostart, ["name:chat"])
  assert.equal(next.profiles[1].pins.browser.workspace, "name:code")
  assert.equal(next.profiles[1].assignments["name:chat"], "golden")
  assert.deepEqual(Model.renamedWorkspaces(next, renames), config)
})

test("custom launch commands use distinct classes without replacing another profile pin", () => {
  const config = Model.defaultConfig()
  const first = Model.editedPin(config, "", "browser-work", "name:work", "1",
    "browser --class=browser-work --user-data-dir='$HOME/work profile'", "Work browser", 0, true)
  const second = Model.editedPin(first, "", "browser-personal", "3", "2", "browser --class=browser-personal", "Personal", 0, true)
  assert.equal(Model.pinEntries(second).length, 2)
  assert.equal(Model.missingApps(second, "name:work", [], {})[0].command,
    "browser --class=browser-work --user-data-dir='$HOME/work profile'")
  assert.equal(Model.missingApps(second, 3, [], {})[0].command, "browser --class=browser-personal")
  assert.notEqual(Model.pinEditorError(second, "browser-work", "browser-personal", "browser", "", 0), "")
  assert.equal(Model.editedPin(second, "browser-work", "browser-personal", 3, "", "browser", "", 0), null)
  const renamed = Model.editedPin(second, "browser-work", "browser-office", "name:work", "1", "browser --class=browser-office", "Office", 0)
  assert.equal(Model.activeProfile(renamed).pins["browser-work"], undefined)
  assert.equal(Model.activeProfile(renamed).pins["browser-office"].name, "Office")
})

test("the app editor rejects invalid input instead of truncating a launch command", () => {
  const config = Model.defaultConfig()
  for (const [match, command, slots, group] of [
    ["", "browser", "", 0], ["browser", "", "", 0],
    ["browser", "x".repeat(Model.MAX_COMMAND_LENGTH + 1), "", 0],
    ["browser", "browser\n--bad", "", 0], ["browser", "browser", "9", 0],
    ["browser", "browser", "one", 0], ["browser", "browser", "1", 1.5],
    ["^browser.*$", "browser", "1", 2]
  ]) assert.notEqual(Model.pinEditorError(config, "", match, command, slots, group), "")
})

test("config fingerprints agree with Lua for UTF-8 and stop stale syncs", { skip: !luaAvailable }, () => {
  const text = '{"name":"配置 😊","path":"quoted \\\"path"}\n'
  const prelude = "io.open = function() return { read = function() return " + JSON.stringify(text) + "; end, close = function() end } end"
  const output = runLua(prelude + "\n" + Model.guardConfigLua("print('applied')", "/config/layout.json", Model.contentToken(text)))
  assert.equal(output.trim(), "applied")
  assert.throws(() => runLua(prelude + "\n" + Model.guardConfigLua("print('wrong')", "/config/layout.json", Model.contentToken("stale"))), /config changed/)
  assert.throws(() => runLua(prelude + "\n" + Model.guardConfigLua("print('wrong')", "/config/layout.json", "missing")), /config changed/)
  assert.equal(Model.contentToken("hello"), "4f9f2cab")
})

test("the guard and the runtime read a limited part of a file", { skip: !luaAvailable }, () => {
  const dir = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "wsl-guard-"))
  const file = path.join(dir, "workspace-layout.json")
  const guard = (token) => runLua(Model.guardConfigLua("print('applied')", file, token)).trim()
  try {
    for (const text of ["", "{}\n", "x".repeat(Model.MAX_FILE_BYTES)]) {
      fs.writeFileSync(file, text)
      assert.equal(guard(Model.contentToken(text)), "applied")
    }
    // No copy of the plugin loads this one, so none has its token.
    fs.writeFileSync(file, "x".repeat(Model.MAX_FILE_BYTES + 5))
    assert.throws(() => guard(Model.contentToken("x".repeat(Model.MAX_FILE_BYTES))), /config changed/)
    fs.rmSync(file)
    assert.equal(guard("missing"), "applied")
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }

  // A file of Super+L that Omarchy did not write counts as no file.
  const claimed = Model.defaultConfig()
  claimed.profiles[0].assignments = { 2: "focus" }
  const steps = [lua_prelude(), "hl.get_config = function() return 'dwindle' end",
    "hl.workspace_rule = function(spec) LAST = spec.layout end",
    Model.evalPayload(Model.generateLua(claimed, [2])), Model.evalPayload(Model.generateLua(Model.defaultConfig(), [2])),
    "print(LAST)"].join("\n")
  withOmarchyModes({ 2: "scrolling", default: "master" }, (state) => {
    const saved = path.join(state, "omarchy", "workspace-layouts", "2.lua")
    assert.equal(runLua(steps, state).trim(), "scrolling")
    fs.appendFileSync(saved, "-".repeat(Model.MAX_TOGGLE_BYTES))
    assert.equal(runLua(steps, state).trim(), "master")
  })
})

function groupedClients() {
  const members = ["0xa", "0xb", "0xc", "0xd"]
  return members.map((address, index) => ({ address, grouped: members, class: "mail",
    workspace: { id: 2, name: "2" }, at: [0, 0], size: [1000, 800],
    mapped: true, floating: false, hidden: index !== 2 }))
}

// The windows that Hyprland reports when a layout has these places: whole pixels,
// with the gaps and the borders of Omarchy taken off.
const captureArea = { x: 0, y: 26, w: 1440, h: 874 }
function windowsIn(rects, classes) {
  return rects.map((rect, index) => {
    const inset = side => (side ? 10 : 5) + 2
    const x0 = Math.round(captureArea.x + rect.x * captureArea.w + inset(rect.x < 0.001))
    const y0 = Math.round(captureArea.y + rect.y * captureArea.h + inset(rect.y < 0.001))
    const x1 = Math.round(captureArea.x + (rect.x + rect.w) * captureArea.w - inset(rect.x + rect.w > 0.999))
    const y1 = Math.round(captureArea.y + (rect.y + rect.h) * captureArea.h - inset(rect.y + rect.h > 0.999))
    return { class: classes ? classes[index] : "app" + index, address: "0x" + (index + 1).toString(16),
      x: x0, y: y0, w: x1 - x0, h: y1 - y0 }
  })
}

// The largest distance between a window and the place that the capture gives it.
function captureDistance(rects) {
  const shot = Model.captureLayout(windowsIn(rects), captureArea)
  const places = Model.slotRects(shot.layout, rects.length)
  return Math.max(...rects.map((rect, index) => {
    const place = places[shot.windows.indexOf("0x" + (index + 1).toString(16))]
    assert.deepEqual(shot.pins["app" + index], [places.indexOf(place) + 1])
    return Math.max(...["x", "y", "w", "h"].map(side => Math.abs(place[side] - rect[side])))
  }))
}

// What Hyprland's own layout does: each new window halves the last one.
function dwindleRects(count) {
  const out = [{ x: 0, y: 0, w: 1, h: 1 }]
  while (out.length < count) {
    const last = out[out.length - 1]
    if (last.w * captureArea.w >= last.h * captureArea.h) {
      last.w /= 2
      out.push({ x: last.x + last.w, y: last.y, w: last.w, h: last.h })
    } else {
      last.h /= 2
      out.push({ x: last.x, y: last.y + last.h, w: last.w, h: last.h })
    }
  }
  return out
}

test("a capture of each layout gives the same places back", () => {
  let checked = 0
  for (const layout of Model.defaultConfig().layouts) {
    for (let count = 1; count <= 8; count++) {
      const rects = Model.slotRects(layout, count)
      // A layout that holds places open leaves a part of the screen free.
      if (rects.reduce((sum, rect) => sum + rect.w * rect.h, 0) < 0.99) continue
      assert.ok(captureDistance(rects) < 0.001, layout.name + " with " + count + " windows")
      checked++
    }
  }
  assert.ok(checked > 60)
})

test("a capture of dwindle is exact up to 4 windows, and close after that", () => {
  for (let count = 1; count <= 4; count++) assert.ok(captureDistance(dwindleRects(count)) < 0.001, count + " windows")
  const four = Model.captureLayout(windowsIn(dwindleRects(4)), captureArea).layout
  assert.deepEqual(four.weights, [50, 50])
  assert.deepEqual(four.cells, [[100], [50, { weight: 50, parts: [50, 50] }]])
  // One cut more than a layout can hold. The last two stand next to each other.
  const five = Model.captureLayout(windowsIn(dwindleRects(5)), captureArea)
  assert.deepEqual(five.layout.cells, [[100], [50, { weight: 50, parts: [50, 25, 25] }]])
  assert.deepEqual(five.windows, ["0x1", "0x2", "0x3", "0x4", "0x5"])
})

test("a capture keeps a size that is not round and a split that is not straight", () => {
  const layout = { weights: [57, 43], cells: [[30, 70], [31, 69]], underfill: "hold" }
  assert.ok(captureDistance(Model.slotRects(layout, 4)) < 0.004)
  assert.deepEqual(Model.captureLayout(windowsIn(Model.slotRects({ weights: [55, 45] }, 2)), captureArea).layout.weights, [55, 45])
  // Windows around a middle one: no line separates them. Each still gets a place.
  const wheel = [{ x: 0, y: 0, w: 0.66, h: 0.33 }, { x: 0.66, y: 0, w: 0.34, h: 0.66 },
    { x: 0.34, y: 0.66, w: 0.66, h: 0.34 }, { x: 0, y: 0.33, w: 0.34, h: 0.67 }, { x: 0.34, y: 0.33, w: 0.32, h: 0.33 }]
  const shot = Model.captureLayout(windowsIn(wheel), captureArea)
  assert.equal(Model.totalCells(shot.layout.cells), 5)
  assert.deepEqual(shot.windows.slice().sort(), ["0x1", "0x2", "0x3", "0x4", "0x5"])
})

test("a capture gives the 8 places to the largest windows", () => {
  const rects = Model.slotRects({ kind: "grid" }, 9).concat()
  rects[8] = { x: rects[8].x, y: rects[8].y, w: rects[8].w / 2, h: rects[8].h }
  const shot = Model.captureLayout(windowsIn(rects), captureArea)
  assert.equal(Model.totalCells(shot.layout.cells), 8)
  assert.equal(shot.windows.length, 8)
  assert.equal(shot.pins.app8, undefined)
})

test("a capture knows which of two windows of one app is where", () => {
  const rects = Model.slotRects({ weights: [100 / 3, 100 / 3, 100 / 3] }, 3)
  const shot = Model.captureLayout(windowsIn(rects, ["foot", "note", "foot"]), captureArea)
  assert.deepEqual(shot.pins, { foot: [1, 3], note: [2] })
  assert.deepEqual(shot.windows, ["0x1", "0x2", "0x3"])
  assert.equal(Model.arrangeWindowsLua(3, shot.windows),
    'local W = _G.__omarchy_wsl\nif W and W.arrange then W.arrange("3", { "0x1", "0x2", "0x3" }) end')
  assert.equal(Model.arrangeWindowsLua(3, ["0x1"]), "", "one window has nothing to trade")
  assert.equal(Model.arrangeWindowsLua(3, ["0x1", '") os.exit() --']), "")
  assert.equal(Model.arrangeWindowsLua("special:x", ["0x1", "0x2"]), "")
})

test("a capture reads the free part of a scaled and of a turned monitor", () => {
  const monitors = [
    { id: 0, x: 0, y: 0, width: 2880, height: 1800, scale: 2, transform: 0, reserved: [0, 26, 0, 0] },
    { id: 1, x: 1440, y: 0, width: 2560, height: 1440, scale: 1, transform: 1, reserved: [0, 26, 0, 0] }
  ]
  const client = (id, monitor, at, size) => ({ class: "app" + id, address: "0x" + id, monitor, at, size,
    workspace: { id: monitor + 1, name: String(monitor + 1) } })
  const flat = [client(1, 0, [12, 38], [701, 850]), client(2, 0, [727, 38], [701, 850])]
  assert.deepEqual(Model.captureClients(flat, 1, monitors).layout.weights, [50, 50])
  const tall = [client(1, 1, [1452, 38], [1416, 1248]), client(2, 1, [1452, 1300], [1416, 1248])]
  const shot = Model.captureClients(tall, 2, monitors)
  assert.equal(shot.layout.orientation, "rows")
  assert.deepEqual(shot.layout.weights, [50, 50])
  // Without the monitors, the box around the windows counts as the screen.
  assert.deepEqual(Model.captureClients(flat, 1).layout.weights, [50, 50])
  assert.equal(Model.captureClients([], 1, monitors), null)
})

test("the runtime trades only the windows that are not in their place", { skip: !luaAvailable }, () => {
  runLua(`${lua_prelude()}
local swaps = {}
hl.dispatch = function(action) swaps[#swaps + 1] = action end
hl.dsp.window = hl.dsp.window or {}
hl.dsp.window.swap = function(args) return args.window .. ">" .. args.target end
${Model.LUA_RUNTIME}
W.windows = { ["3"] = { "0xa", "0xb", "0xc", "0xd" } }
${Model.arrangeWindowsLua(3, ["0xa", "0xb", "0xc", "0xd"])}
assert(#swaps == 0, "nothing to do")
${Model.arrangeWindowsLua(3, ["0xd", "0xb", "0xa", "0xc"])}
assert(table.concat(swaps, " ") == "address:0xa>address:0xd address:0xc>address:0xa", table.concat(swaps, " "))
swaps = {}
${Model.arrangeWindowsLua(4, ["0xa", "0xb"])}
${Model.arrangeWindowsLua(3, ["0xa", "0xf"])}
assert(#swaps == 0, "a workspace without a record, and a window that is gone")
`)
})

test("a place on the canvas shows only the apps that it has room for", () => {
  const apps = ["Chromium", "Write", "Mail", "Foot"]
  assert.deepEqual(Model.placeLines([], 4), [])
  assert.deepEqual(Model.placeLines(apps, 0), [])
  assert.deepEqual(Model.placeLines(apps, -1), [])
  assert.deepEqual(Model.placeLines(["Chromium"], 1), ["Chromium"])
  assert.deepEqual(Model.placeLines(apps, 1), ["Chromium +3"])
  assert.deepEqual(Model.placeLines(apps.slice(0, 2), 2), ["Chromium", "Write"])
  assert.deepEqual(Model.placeLines(apps, 2), ["Chromium", "+3"])
  assert.deepEqual(Model.placeLines(apps, 3), ["Chromium", "Write", "+2"])
  assert.deepEqual(Model.placeLines(apps, 9), ["Chromium", "Write", "+2"])
  for (let count = 0; count < 6; count++) {
    for (let room = -1; room < 6; room++) {
      const list = Array.from({ length: count }, (_, i) => "app" + i)
      assert.ok(Model.placeLines(list, room).length <= Math.max(room, 0), `${count} apps, ${room} lines`)
    }
  }
})

test("capture and canvas count a group once while launch counts keep its members", () => {
  const clients = groupedClients()
  const state = Model.clientSnapshot(clients)
  assert.deepEqual(state.counts, { 2: 1 })
  assert.deepEqual(state.windows, { 2: { mail: 4 } })
  const capture = Model.captureClients(clients, 2)
  assert.equal(Model.totalCells(capture.layout.cells), 1)
  assert.deepEqual(capture.pins, { mail: [1] })
  assert.deepEqual(capture.groups, { mail: 4 })
  assert.equal(Model.tiledTargets(clients)[0].window.address, "0xc")
})

test("a captured group of different apps comes back as tabs of one place", () => {
  const clients = groupedClients()
  clients[0].class = "browser"
  const capture = Model.captureClients(clients, 2)
  assert.equal(Model.totalCells(capture.layout.cells), 1)
  assert.deepEqual(capture.pins, { browser: [1], mail: [1] })
  assert.deepEqual(capture.groups, { browser: 1, mail: 3 })

  // An app that also has a window outside the group has 2 places, and a tab
  // group has 1. So this app stays separate.
  clients.forEach((client) => { client.at = [0, 0]; client.size = [500, 800] })
  clients.push({ address: "0xe", grouped: [], class: "browser", workspace: { id: 2, name: "2" },
    at: [500, 0], size: [500, 800], mapped: true, floating: false, hidden: false })
  assert.deepEqual(Model.captureClients(clients, 2).groups, { mail: 3 })
})

test("a grouped pin restores its member count and ignores floating dialogs", () => {
  const config = Model.normalizeConfig({ profiles: [{ name: "default", autostart: [2], pins: {
    mail: { workspace: 2, slots: [1, 3], group: 4, command: "mail", reviewed: true }
  } }] })
  const clients = groupedClients().slice(0, 2)
  clients.push({ class: "mail", workspace: { id: 2 }, mapped: true, floating: true })
  const state = Model.clientSnapshot(clients)
  const plan = Model.autostartPlan(config, [], state.windows, state.tiledWindows)
  assert.equal(plan[0].apps[0].count, 2)
  assert.deepEqual(Model.activeProfile(config).pins.mail.slots, [1])
  assert.equal(Model.normalizePin({ workspace: 2, group: 999 }).group, Model.MAX_GROUP_WINDOWS)
  assert.equal(Model.normalizePin({ workspace: 2, group: true }).group, undefined)
})

test("place edits and class corrections preserve group metadata", () => {
  const pins = { mail: { workspace: "2", slots: [1], command: "mail", group: 4 } }
  const swapped = Model.swappedPins(pins, 2, 1, 2)
  assert.equal(swapped.mail.group, 4)
  const state = { Model, config: Model.normalizeConfig({ profiles: [{ name: "default", pins }] }) }
  state.root = state
  const write = qmlFunction("Panel.qml", "writePin", state)
  write(state.config, "mail", { slots: [2] })
  assert.equal(state.config.profiles[0].pins.mail.group, 4)
})

test("long named workspaces produce valid terminal classes and swaps cannot reuse a pinned class", () => {
  const name = "name:" + "Monitor description 配置 ".repeat(10)
  const first = Model.terminalClassFor("nvim", name)
  assert.ok(first.length < 120)
  const config = Model.normalizeConfig({ profiles: [{ name: "default", pins: { [first]: { workspace: 7 } } }] })
  const second = Model.terminalClassFor("nvim", name, config)
  assert.notEqual(first, second)
  assert.equal(Model.normalizeAppMatch(second), second)
})

test("full sync refreshes plugin layouts and leaves builtin layout messages alone", { skip: !luaAvailable }, () => {
  const lua = Model.generateLua(Model.defaultConfig(), [1])
  const output = runLua([
    lua_prelude(), "RELAYOUTS = 0; ACTIVE = 'dwindle'",
    "hl.get_active_workspace = function() return { tiled_layout = ACTIVE } end",
    "hl.dsp.layout = function() return 'relayout' end",
    "hl.dispatch = function() RELAYOUTS = RELAYOUTS + 1 end",
    Model.evalPayload(lua), "assert(RELAYOUTS == 0)",
    "ACTIVE = 'lua:omarchy-wsl-focus'", Model.evalPayload(lua),
    "assert(RELAYOUTS == 1); print('ok')"
  ].join("\n"))
  assert.equal(output.trim(), "ok")
})

test("literal browser classes cannot match another profile's class", () => {
  const pattern = new RegExp(Model.appPattern("browser.work"))
  assert.equal(pattern.test("browser.work"), true)
  assert.equal(pattern.test("browser-work"), false)
  assert.equal(new RegExp(Model.appPattern("editor[work]")).test("editor[work]"), true)
})

test("a failed sync releases a queued swap without starting it", () => {
  const state = syncFixture()
  let failed = ""
  state.swapFailed = (from, to, message) => { failed = message }
  state.sync()
  state.swap(2, 7)
  qmlFunction("HyprlandSync.qml", "abortPendingSwap", state)("Config changed")
  assert.equal(state.swapping, false)
  assert.equal(state.pendingSwap, "")
  assert.equal(state.swapProcess.running, false)
  assert.equal(failed, "Config changed")
})

test("an intermediate duplicate name cannot erase assignments during a name swap", () => {
  const sync = syncFixture()
  sync.acceptWorkspaces(JSON.stringify([{ id: -1337, name: "a" }, { id: -1338, name: "b" }]))
  let renamed = null
  sync.workspacesRenamed = value => { renamed = value }
  sync.acceptWorkspaces(JSON.stringify([{ id: -1337, name: "b" }, { id: -1338, name: "b" }]))
  assert.equal(renamed, null)
  sync.acceptWorkspaces(JSON.stringify([{ id: -1337, name: "b" }, { id: -1338, name: "a" }]))
  assert.deepEqual(renamed, { "name:a": "name:b", "name:b": "name:a" })
})

test("per-monitor workspace blocks parse, label, focus, and generate rules for high workspace ids", () => {
  const blocks = Model.parseMonitorBlocks([
    "0\t\tMonitor A",
    "12\tDP-2\tMonitor B",
    "bad\tDP-3\tInvalid"
  ].join("\n"))
  assert.deepEqual(blocks, { "DP-2": 12 })
  assert.equal(Model.workspaceBlockOf(121), 12)
  assert.equal(Model.workspaceSlotOf(121), 1)
  assert.equal(Model.workspaceSlotOf(130), 10)
  assert.deepEqual(Model.blockWorkspaceIds(12), [
    "121", "122", "123", "124", "125", "126", "127", "128", "129", "130"
  ])

  assert.equal(Model.workspaceDisplayLabel("121", { perMonitor: true }), "1")
  assert.equal(Model.workspaceDisplayLabel("130", { perMonitor: true }), "10")
  assert.equal(Model.workspaceDisplayLabel("130", { perMonitor: true, compact: true }), "0")
  assert.equal(Model.workspaceDisplayLabel("121", { perMonitor: false }), "121")
  assert.equal(Model.workspaceDisplayLabel("name:code", { perMonitor: true }), "code")

  assert.equal(Model.freeWorkspace(["121", "123", "124"], { block: 12 }), "122")
  assert.equal(Model.freeWorkspace(Model.blockWorkspaceIds(12), { block: 12 }), null)

  assert.equal(
    Model.focusWorkspaceCommand("122", { perMonitor: true, monitorName: "DP-2", block: 12 }),
    "hyprctl dispatch 'o.workspaces.focus(2, \"DP-2\")'"
  )
  assert.equal(
    Model.focusWorkspaceCommand("23", { perMonitor: true, monitorName: "DP-2", block: 12 }),
    "hyprctl dispatch 'hl.dsp.focus({ workspace = \"23\" })'"
  )

  const config = Model.normalizeConfig({
    profiles: [{
      name: "default",
      fallback: "dwindle",
      assignments: { 121: "focus" },
      monitors: { "DP-2": "wide-centre" }
    }]
  })
  const lua = Model.generateLua(config, ["121", "123"], { 121: "DP-2", 123: "DP-2" }, blocks)
  assert.match(lua, /W\.set_workspace\("121", "lua:omarchy-wsl-focus"\)/)
  assert.match(lua, /W\.set_workspace\("122", "lua:omarchy-wsl-wide-centre"\)/)
  assert.match(lua, /W\.set_workspace\("123", "lua:omarchy-wsl-wide-centre"\)/)
  assert.match(lua, /W\.set_workspace\("130", "lua:omarchy-wsl-wide-centre"\)/)

  assert.deepEqual(
    Model.parseOmarchyToggleFiles('o.workspace_mode({ workspace = "121", mode = "scrolling" })'),
    [{ workspace: "121", layout: "scrolling" }]
  )
})

test("per-monitor block parsing and validation reject empty, negative, non-integer, and overflowing blocks", () => {
  assert.equal(Model.normalizeMonitorBlock(0), 0)
  assert.equal(Model.normalizeMonitorBlock("12"), 12)
  assert.equal(Model.normalizeMonitorBlock(Model.MAX_MONITOR_BLOCK), Model.MAX_MONITOR_BLOCK)
  for (const bad of [null, undefined, true, false, "", "   ", "bad", -1, 1.5, NaN, Model.MAX_MONITOR_BLOCK + 1]) {
    assert.equal(Model.normalizeMonitorBlock(bad), null)
    assert.deepEqual(Model.blockWorkspaceIds(bad), [])
  }

  const parsed = Model.parseMonitorBlocks([
    "\tDP-1\tEmpty block field",
    "   \tDP-2\tWhitespace block field",
    "-1\tDP-3\tNegative block",
    "1.5\tDP-4\tFloat block",
    (Model.MAX_MONITOR_BLOCK + 1) + "\tDP-5\tOverflow block",
    "0\t\tUnplugged monitor",
    "2\tDP-6\tValid monitor"
  ].join("\n"))
  assert.deepEqual(parsed, { "DP-6": 2 })

  // All-unplugged state file yields empty map -> falls back to 1..10.
  assert.deepEqual(Model.parseMonitorBlocks("0\t\tMonitor A\n1\t\tMonitor B\n"), {})
  const fallbackIds = Model.managedWorkspaceIds(Model.defaultConfig(), [], { "": "bad", "DP-1": "bad" })
  assert.deepEqual(fallbackIds, ["1", "2", "3", "4", "5", "6", "7", "8", "9", "10"])

  // freeWorkspace ignores invalid/overflowing block options instead of producing invalid IDs.
  assert.equal(Model.freeWorkspace(["1"], { block: Model.MAX_MONITOR_BLOCK + 1 }), "2")
  assert.equal(Model.freeWorkspace(["1"], { block: "" }), "2")
})

test("guest workspaces disambiguate labels, keep live monitor precedence, and handle focus safely", () => {
  // Own slot vs guest from another monitor's block.
  assert.equal(Model.workspaceDisplayLabel("3", { perMonitor: true, ownBlock: 0 }), "3")
  assert.equal(Model.workspaceDisplayLabel("10", { perMonitor: true, ownBlock: 0, compact: true }), "0")
  assert.equal(Model.workspaceDisplayLabel("13", { perMonitor: true, ownBlock: 0 }), "3 (#13)")
  assert.equal(Model.workspaceDisplayLabel("13", { perMonitor: true, ownBlock: 0, compact: true }), "#13")
  assert.equal(Model.workspaceDisplayLabel("3", { perMonitor: true, ownBlock: 12 }), "3 (#3)")
  assert.equal(Model.workspaceDisplayLabel("3", { perMonitor: true, ownBlock: 12, compact: true }), "#3")
  assert.equal(Model.workspaceDisplayLabel("name:code", { perMonitor: true, ownBlock: 12, compact: true }), "code")

  // Live monitor overrides block owner (guest workspace moved to another monitor), while empty slots inherit block owner.
  const merged = Model.mergeMonitorBlockOwners(
    { "13": "eDP-1", "121": "DP-2" },
    { "eDP-1": 0, "DP-2": 12, "BAD": "nope" }
  )
  assert.equal(merged["1"], "eDP-1")
  assert.equal(merged["13"], "eDP-1")
  assert.equal(merged["122"], "DP-2")
  assert.equal(merged["11"], undefined)

  // focusWorkspaceCommand handles empty/invalid block, named workspaces, and shell/Lua escaping.
  assert.equal(
    Model.focusWorkspaceCommand("1", { perMonitor: true, monitorName: "DP-1", block: "" }),
    "hyprctl dispatch 'hl.dsp.focus({ workspace = \"1\" })'"
  )
  assert.equal(
    Model.focusWorkspaceCommand("name:code", { perMonitor: true, monitorName: "DP-2", block: 12 }),
    "hyprctl dispatch 'hl.dsp.focus({ workspace = \"name:code\" })'"
  )
  assert.equal(
    Model.focusWorkspaceCommand("121", { perMonitor: true, monitorName: "DP-2'\"test", block: 12 }),
    "hyprctl dispatch 'o.workspaces.focus(1, \"DP-2'\\''\\\"test\")'"
  )
})

test("HyprlandSync waits for monitorBlocksLoaded, applies block owners, and Super+L / swap work on high IDs", () => {
  const sync = syncFixture()
  sync.monitorBlocksLoaded = false
  sync.monitorBlocks = { "DP-2": 12 }
  sync.config = Model.normalizeConfig({
    profiles: [{ name: "default", fallback: "dwindle", monitors: { "DP-2": "wide-centre" } }]
  })
  sync.sync()
  // Blocked until monitorBlocksFile finishes its initial read.
  assert.equal(sync.workspaceRead.running, false)
  sync.monitorBlocksLoaded = true
  sync.drive()
  assert.equal(sync.workspaceRead.running, true)
  sync.workspaceRead.running = false
  sync.acceptWorkspaces(JSON.stringify([{ id: 121, name: "121", monitor: "DP-2" }]))
  assert.equal(sync.liveWorkspaceMonitors["121"], "DP-2")
  assert.equal(sync.liveWorkspaceMonitors["122"], "DP-2")
  assert.match(sync.pendingSync, /W\.set_workspace\("122", "lua:omarchy-wsl-wide-centre"\)/)

  // stateJson includes all workspaces in connected monitor blocks alongside named workspaces.
  const state = Model.stateJson(sync.config, { "121": "DP-2" }, ["121", "name:code"], { "DP-2": 12 })
  const wsIds = state.workspaces.map(w => w.workspace)
  assert.equal(wsIds.includes(121), true)
  assert.equal(wsIds.includes(130), true)
  assert.equal(wsIds.includes("name:code"), true)
  assert.equal(state.workspaces.find(w => w.workspace === 122).monitor, "DP-2")

  // Super+L is read on high workspace IDs, with the mode names of newer releases.
  const files = [121, 122].map((id) => "\u001e" + id + '\u001fnew\u001fo.workspace_mode({ workspace = "' + id + '", mode = "floating" })\n')
  const followed = Model.followOmarchyToggles(sync.config, {},
    Model.parseOmarchyToggleSnapshot(files.join("")), sync.liveWorkspaceMonitors)
  assert.deepEqual(followed.profiles[0].assignments, { 121: "hyprland", 122: "hyprland" })

  // Swapping works cleanly on high workspace IDs (121 <-> 122).
  const swapCfg = Model.normalizeConfig({
    profiles: [{
      name: "default",
      fallback: "dwindle",
      assignments: { 121: "focus", 122: "wide-centre" },
      pins: { foot: { workspace: "121", slots: [1] } }
    }]
  })
  const swapped = Model.swappedWorkspaces(swapCfg, 121, 122)
  assert.equal(swapped.profiles[0].assignments["121"], "wide-centre")
  assert.equal(swapped.profiles[0].assignments["122"], "focus")
  assert.equal(swapped.profiles[0].pins.foot.workspace, "122")
  assert.match(Model.swapWorkspacesLua(121, 122), /hl\.get_workspace\(121\)/)
  assert.match(Model.swapWorkspacesLua(121, 122), /hl\.get_workspace\(122\)/)
})

test("a command finds a workspace by the name that the bar shows", () => {
  const shown = { "name:code": "work", "name:mail": "mail" }
  assert.equal(Model.namedWorkspaceKey("name:work", shown), "name:code")
  assert.equal(Model.namedWorkspaceKey("work", shown), "name:code")
  assert.equal(Model.namedWorkspaceKey("name:code", shown), "name:code", "the key of Hyprland works too")
  assert.equal(Model.namedWorkspaceKey("name:new", shown), "name:new", "a workspace that is not open keeps its name")
  assert.equal(Model.namedWorkspaceKey("3", shown), "3")
  assert.equal(Model.namedWorkspaceKey("special:x", shown), null)
  // The key of an open workspace comes before the shown name of another one.
  assert.equal(Model.namedWorkspaceKey("name:code", { "name:code": "work", "name:old": "code" }), "name:code")
  // Two workspaces show the same name. The command must not pick one of them.
  assert.equal(Model.namedWorkspaceKey("name:x", { "name:a": "x", "name:b": "x" }), "name:x")
  const config = Model.normalizeConfig({ profiles: [{ name: "default", assignments: { "name:code": "focus" } }] })
  assert.match(Model.statusLine(config, "name:code", "", shown), /^workspace work · Focus/)
  assert.match(Model.statusLine(config, "name:code", ""), /^workspace code · Focus/)
})

test("the apps of a workspace are listed from the first place to the last", () => {
  const app = (name, slots) => ({ name, slots })
  const list = [app("mail", []), app("foot", [2, 3]), app("calc", [4]), app("nvim", [1]), app("notes", []), app("web", [2])]
  assert.deepEqual(Model.inPlaceOrder(list).map(each => each.name), ["nvim", "foot", "web", "calc", "mail", "notes"])
  assert.equal(list[0].name, "mail", "the list itself does not change")
  assert.deepEqual(Model.inPlaceOrder([]), [])
})
