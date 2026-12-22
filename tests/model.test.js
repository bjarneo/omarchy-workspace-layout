const test = require("node:test")
const assert = require("node:assert/strict")
const childProcess = require("node:child_process")
const fs = require("node:fs")
const path = require("node:path")
const Model = require("../Model.js")
const { qmlFunction } = require("./qml-harness.js")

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

function runLua(source) {
  const result = childProcess.spawnSync("lua", ["-"], { input: source, encoding: "utf8" })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`lua exited ${result.status}: ${result.stderr}`)
  return result.stdout
}

const luaAvailable = (() => {
  const probe = childProcess.spawnSync("lua", ["-v"], { encoding: "utf8" })
  return !probe.error && probe.status === 0
})()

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
  let weights = Model.evenWeights(Model.MAX_SLOTS)
  assert.equal(Model.addSlot(weights).length, Model.MAX_SLOTS)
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

// ------------------------------------------------------------ add / remove

test("adding a slot splits the widest one so the shape stays recognizable", () => {
  assert.deepEqual(Model.addSlot([25, 50, 25]), [25, 25, 25, 25])
  assert.deepEqual(Model.addSlot([100]), [50, 50])
})

test("removing a slot hands its space to a neighbour", () => {
  assert.deepEqual(Model.removeSlot([25, 50, 25], 1), [75, 25])
  assert.deepEqual(Model.removeSlot([25, 50, 25], 0), [75, 25])
  assert.deepEqual(Model.removeSlot([100], 0), [100])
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
  assert.equal(config.profiles[0].fallback, "dwindle")
  assert.ok(config.layouts.length >= 8)
})

test("restoring defaults hands every workspace back to Hyprland", () => {
  // What the Restore defaults button writes. The reset is only real if no
  // workspace is left claimed and the fallback is a built-in, otherwise the
  // user would still be tiling under this plugin after asking not to.
  const fresh = Model.defaultConfig()
  assert.deepEqual(fresh.profiles[0].assignments, {})
  assert.ok(Model.isBuiltin(fresh.profiles[0].fallback))

  for (let w = 1; w <= 10; w++) {
    assert.equal(Model.layoutIdForWorkspace(fresh, w), "dwindle", `workspace ${w}`)
  }

  const lua = Model.generateLua(fresh, [1, 4, 7])
  assert.doesNotMatch(lua, /^W\.set_workspace\([^\n]*"lua:omarchy-wsl-/m)
})

test("restoring defaults is wired to a two-press button", () => {
  const qml = fs.readFileSync(path.join(__dirname, "..", "Panel.qml"), "utf8")
  assert.match(qml, /function restoreDefaults\(\)/)
  assert.match(qml, /store\.save\(Model\.defaultConfig\(\)\)/)
  // Guarded by the same arm-then-confirm as the delete buttons, and Escape
  // disarms so a primed reset cannot outlive the panel.
  assert.match(qml, /root\.armDelete\("restore"\)\) root\.restoreDefaults\(\)/)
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
  assert.ok(Model.gatherAppLua("firefox", "browser").includes('{ workspace = "name:browser"'))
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

  // A row carries what it takes to launch it.
  const row = Model.searchApps(config, 3, catalog, "chromium").rows[0]
  assert.equal(row.command, "chromium")
  assert.equal(row.running, false)

  // A bare string is still a valid catalogue entry — a window class with no
  // desktop entry behind it.
  const plain = Model.searchApps(config, 3, ["mpv"], "mpv").rows[0]
  assert.equal(plain.name, "mpv")
  assert.equal(plain.command, "")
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
  assert.match(panel, /root\.requestLaunch\(String\(root\.selectedWorkspace\), root\.followLaunches\)/)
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
  assert.doesNotMatch(lua, /background_launches|expect_background|dsp\.focus/)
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

test("a catch is a place number, so a drop renumbers it with the pins", () => {
  // The bug docs/development.md warns about, one level over: remove a place and every
  // other number moves. A catch that was not renumbered would quietly point
  // at someone else's tile.
  const layout = { id: "split", name: "Split", weights: [50, 50], cells: [1, 1] }
  const rules = { kitty: { slots: [2] }, foot: { slots: [1] } }
  const swapped = Model.swappedCatches(rules, 1, 2)
  assert.deepEqual(swapped.kitty.slots, [1])
  assert.deepEqual(swapped.foot.slots, [2])
  // The name survives the round trip through a pin, which has nowhere to keep it.
  assert.equal(Model.swappedCatches({ kitty: { slots: [1], name: "Kitty" } }, 1, 2).kitty.name,
    "Kitty")
  // A drop reshapes and renumbers in one go, exactly as it does for pins.
  const dropped = Model.movedCatches(layout, rules, 1, 2, "bottom")
  assert.ok(dropped !== null, "the drop was accepted")
  assert.ok(dropped.kitty.slots.length > 0 && dropped.foot.slots.length > 0,
    "both claims survive with places")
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
  // Typing into the search must not reach the panel's single-key shortcuts.
  assert.match(qml, /blocked:.*appSearch\.activeFocus/)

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
  assert.match(qml, /onClicked: root\.requestLaunch\(String\(root\.selectedWorkspace\), root\.followLaunches\)/)
})

test("clicking a workspace goes there, because a layout is edited by watching it", () => {
  const qml = fs.readFileSync(path.join(__dirname, "..", "Panel.qml"), "utf8")
  const click = /root\.selectWorkspace\(chip\.modelData\)[\s\S]{0,400}?if \(root\.bar\) root\.bar\.run\(root\.focusCommandFor\(chip\.modelData\)\)/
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
  assert.match(qml, /onClicked: root\.claimApp\(/)
  // A catch edits the layout, so a preset forks first — and the fork carries
  // the catches, which are keyed by the id that just changed.
  assert.match(qml, /target\.catches\[id\] = JSON\.parse\(JSON\.stringify\(target\.catches\[sourceId\]\)\)/)
  // And a drop renumbers them alongside the pins.
  assert.match(qml, /Model\.movedCatches\(layout, rules, from, to, edge\)/)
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

test("a pin remembers how it was started, because nothing else knows", () => {
  // A terminal app's window is called what we asked the terminal to call it,
  // and no desktop entry mentions that class — so the launcher would find
  // nothing to run the second time.
  const config = Model.normalizeConfig({
    profiles: [{
      name: "d",
      fallback: "dwindle",
      pins: {
        "omarchy.wsl.nvim": {
          workspace: 9, slots: [1], name: "Neovim",
          command: "ghostty --class=omarchy.wsl.nvim -e nvim"
        }
      }
    }],
    activeProfile: "d"
  })
  // No catalogue entry for that class at all, and it still knows what to run.
  const missing = Model.missingApps(config, 9, [], {})
  assert.equal(missing.length, 1)
  assert.equal(missing[0].command, "ghostty --class=omarchy.wsl.nvim -e nvim")
  assert.equal(missing[0].name, "Neovim")
  // Already wrapped: the launcher must not wrap it again.
  assert.equal(missing[0].terminal, false)
})

test("the catalogue remembers which apps need a terminal", () => {
  const config = Model.normalizeConfig({
    profiles: [{ name: "d", fallback: "dwindle", pins: { nvim: { workspace: 3, slots: [1] } } }],
    activeProfile: "d"
  })
  const catalog = [{ match: "nvim", name: "Neovim", command: "nvim", terminal: true }]
  const missing = Model.missingApps(config, 3, catalog, {})
  assert.equal(missing.length, 1)
  assert.equal(missing[0].terminal, true, "the launcher has to know to wrap it")
  assert.equal(Model.searchApps(config, 3, catalog, "").rows[0].terminal, true)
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
  assert.match(qml, /var command = changes\.command \|\| previous\.command \|\| ""/)
  for (const caller of [
    /root\.writePin\(draft, clean, \{ workspace: workspace, slots: next/,
    /root\.writePin\(draft, match, \{ workspace: String\(workspace\), slots: slots \}\)/,
    /root\.writePin\(draft, match, \{ workspace: key, slots: shot\.pins\[match\],/,
    /root\.writePin\(draft, to, next\)/
  ]) {
    assert.match(qml, caller)
  }
  // And nothing writes a pin behind its back.
  const writes = qml.match(/target\.pins\[[a-z]+\] = /g) || []
  assert.equal(writes.length, 1, "a pin is written in one place")
})

test("the panel corrects a pin from what the launch opened", () => {
  const qml = fs.readFileSync(path.join(__dirname, "..", "Panel.qml"), "utf8")
  assert.match(qml, /function adoptLaunched\(classes\)/)
  assert.match(qml, /function rewritePin\(from, to, command\)/)
  // The command goes with the class it produced, or the app could never be
  // started again under the name it now answers to.
  assert.match(qml, /command: command \|\| pin\.command \|\| ""/)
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
  // Every path that changes a shape goes through it: the two drags and the
  // discrete edits.
  assert.match(qml, /edited = root\.forkPreset\(draft, sourceId\)[\s\S]{0,200}draft\.layouts\[i\]\.weights = weights/)
  assert.match(qml, /edited = root\.forkPreset\(draft, sourceId\)[\s\S]{0,300}shapeSetCell/)
  assert.match(qml, /var id = root\.forkPreset\(draft, sourceId\)/)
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

test("a place carried onto the edge of another cuts it in two", () => {
  const three = Model.normalizeLayout({ id: "t", name: "T", weights: [33.34, 33.33, 33.33] })
  const pins = {
    a: { workspace: "9", slots: [1] },
    b: { workspace: "9", slots: [2] },
    c: { workspace: "9", slots: [3] }
  }

  // Carry the first column onto the top of the second: the column it came from
  // is gone, the one it landed on is cut into a top and a bottom, and the
  // third takes its share of the room.
  const dropped = Model.movePlaceInto(three, pins, 9, 1, 2, "top")
  assert.deepEqual(dropped.weights.map(Math.round), [50, 50])
  assert.deepEqual(dropped.cells.map((c) => c.length), [2, 1])
  // Renumbered in the new fill order, which is the part that is easy to get
  // wrong: a is the top half, b the bottom, c the remaining column.
  assert.deepEqual(dropped.pins.a.slots, [1])
  assert.deepEqual(dropped.pins.b.slots, [2])
  assert.deepEqual(dropped.pins.c.slots, [3])

  // Onto a side instead, and the target becomes two columns.
  const sideways = Model.movePlaceInto(three, pins, 9, 1, 3, "right")
  assert.deepEqual(sideways.weights.map(Math.round), [50, 25, 25])
  assert.deepEqual(sideways.pins.a.slots, [3])
  assert.deepEqual(sideways.pins.b.slots, [1])

  // A part of a slot that is already cut up takes either cut: across, it gets
  // another part beside it; along, the part itself divides into pieces. That
  // third level is what makes a stacked half into two columns.
  const split = Model.normalizeLayout({ id: "s", name: "S", weights: [60, 40], cells: [1, 2] })
  assert.deepEqual(Model.dropDirections(split, 2),
    { left: true, right: true, top: true, bottom: true })

  const beside = Model.movePlaceInto(split, pins, 9, 1, 2, "left")
  assert.deepEqual(beside.weights.map(Math.round), [100])
  // One slot, first part divided into two pieces side by side, second part
  // below it: a left of b, c underneath.
  assert.equal(Model.partSplit(beside.cells[0][0]).length, 2)
  assert.deepEqual(beside.pins.a.slots, [1])
  assert.deepEqual(beside.pins.b.slots, [2])
  assert.deepEqual(beside.pins.c.slots, [3])

  const stacked = Model.movePlaceInto(split, pins, 9, 1, 2, "bottom")
  assert.deepEqual(stacked.weights.map(Math.round), [100])
  assert.equal(Model.totalCells(stacked.cells), 3)

  // A rows layout swaps which edge means which cut, and offers all four too.
  const rows = Model.normalizeLayout({ id: "r", name: "R", weights: [50, 50], orientation: "rows" })
  assert.deepEqual(Model.dropDirections(rows, 1), { left: true, right: true, top: true, bottom: true })
  const cut = Model.movePlaceInto(rows, { a: { workspace: "9", slots: [1] },
    b: { workspace: "9", slots: [2] } }, 9, 1, 2, "left")
  // Two rows, carry the first onto the left of the second: one row, split.
  assert.equal(cut.weights.length, 1)
  assert.equal(Model.totalCells(cut.cells), 2)

  // Nonsense is refused rather than half-applied.
  assert.equal(Model.movePlaceInto(three, pins, 9, 1, 1, "top"), null)
  assert.equal(Model.movePlaceInto(three, pins, 9, 1, 9, "top"), null)
  assert.equal(Model.movePlaceInto(
    Model.normalizeLayout({ id: "g", kind: "grid" }), pins, 9, 1, 2, "top"), null)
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
  // Shape and pins move in one write, because the numbers the pins are
  // written in are about to change.
  assert.match(qml, /layout\.cells = moved\.cells\s*\n\s*target\.pins = moved\.pins/)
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

test("splitting a slot takes the room from that slot alone", () => {
  assert.deepEqual(Model.splitSlot([25, 50, 25], 1, 2), [25, 25, 25, 25])
  assert.deepEqual(Model.splitSlot([50, 50], 0, 2), [25, 25, 50])
  assert.equal(Model.splitSlot([50, 50], 0, 3).length, 4)
  // Splitting past the cap would silently drop the tail, so it does nothing.
  const full = Model.evenWeights(Model.MAX_SLOTS)
  assert.deepEqual(Model.splitSlot(full, 0, 2), full)
  assert.deepEqual(Model.splitSlot([25, 50, 25], 9, 2), [25, 50, 25])
})

test("a slot can be split across the grain as well as along it", () => {
  // Along: the slot becomes two slots, taking the room from itself.
  assert.deepEqual(
    Model.shapeSplitAlong([60, 40], [1, 1], 0, 2),
    { weights: [30, 30, 40], cells: [[100], [100], [100]] }
  )
  // Across: the slot keeps its width and holds two windows, one above the
  // other — the split a flat list of weights cannot express.
  assert.deepEqual(
    Model.shapeSplitAcross([60, 40], [1, 1], 1, 2),
    { weights: [60, 40], cells: [[100], [50, 50]] }
  )
  // Asking twice gives three parts, and merging puts it back.
  assert.equal(Model.shapeSplitAcross([60, 40], [1, 2], 1, 2).cells[1].length, 3)
  assert.deepEqual(Model.shapeMerge([60, 40], [1, 3], 1).cells, [[100], [100]])

  // Splitting along drops the cross-grain split of the piece it divides,
  // rather than multiplying the places on screen.
  assert.deepEqual(Model.shapeSplitAlong([60, 40], [1, 2], 1, 2).cells, [[100], [100], [100]])

  // Both refuse rather than truncate at the cap of eight places.
  assert.equal(Model.shapeSplitAcross([50, 50], [4, 4], 0, 2).cells[0].length, 4)
  const full = Model.evenWeights(Model.MAX_SLOTS)
  assert.deepEqual(Model.shapeSplitAlong(full, [], 0, 2).weights, full)
  // Splitting a slot that is itself cut into four is fine, though: the four
  // parts go away with it, so the total comes down rather than up.
  assert.deepEqual(
    Model.shapeSplitAlong([50, 50], [4, 4], 0, 2).cells.map((c) => c.length),
    [1, 1, 4]
  )
})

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
  // Named by what the user will see: in a rows layout the arrows swap.
  assert.match(canvas, /glyph: root\.horizontal \? "\\u2194" : "\\u2195"/)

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
  assert.match(qml, /onClicked: root\.keepOverflowPlaces\(\)/)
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

test("an edit that adds or drops a slot moves its split with it", () => {
  // Otherwise the cross-grain splits slide onto the wrong slots.
  assert.deepEqual(Model.shapeAddSlot([60, 40], [1, 2]),
    { weights: [30, 30, 40], cells: [[100], [100], [50, 50]] })
  assert.deepEqual(Model.shapeRemoveSlot([25, 50, 25], [1, 2, 1], 1),
    { weights: [75, 25], cells: [[100], [100]] })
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
  assert.match(canvas, /drawnCount: Math\.max\(1, Math\.max\(root\.windowCount, root\.isRatio \? root\.placeCount : 1\)\)/)

  // And the geometry backs that up: three places on an empty workspace.
  const split = Model.normalizeLayout({ id: "s", weights: [60, 40], cells: [1, 2] })
  assert.equal(Model.totalCells(split.cells), 3)
  assert.equal(Model.slotRects(split, 3).length, 3)
})

test("a split aims at the place it just made", () => {
  const qml = fs.readFileSync(path.join(__dirname, "..", "Panel.qml"), "utf8")
  assert.match(qml, /function aimNewPlace\(key, at\)/)
  assert.match(qml, /if \(key === "along" \|\| key === "across"\) aimNewPlace\(key, at\)/)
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
    'hl.workspace_rule({ workspace = "9", layout = "lua:omarchy-wsl-focus" })',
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

test("Super+L scrolling is written into the active profile", () => {
  const config = Model.normalizeConfig({
    profiles: [{ name: "default", fallback: "dwindle", assignments: { 6: "dwindle" } }]
  })
  const next = Model.followOmarchyToggles(config, [{ workspace: 6, layout: "scrolling" }])
  assert.equal(Model.layoutIdForWorkspace(next, 6), "scrolling")
  assert.equal(next.profiles[0].assignments["6"], "scrolling")
  assert.match(Model.generateLua(next, [6]), /W\.set_workspace\("6", "scrolling"\)/)
})

test("a Super+L file that already matches is a no-op", () => {
  const config = Model.normalizeConfig({
    profiles: [{ name: "default", fallback: "dwindle", assignments: { 6: "scrolling" } }]
  })
  assert.equal(Model.followOmarchyToggles(config, [{ workspace: 6, layout: "scrolling" }]), null)
})

test("startup import does not steal a custom layout from a stale Super+L file", () => {
  const config = Model.normalizeConfig({
    layouts: [{ id: "focus", name: "Focus", weights: [25, 50, 25] }],
    profiles: [{ name: "default", fallback: "dwindle", assignments: { 6: "focus" } }]
  })
  assert.equal(
    Model.followOmarchyToggles(config, [{ workspace: 6, layout: "scrolling" }], { onlyBuiltins: true }),
    null
  )
  const live = Model.followOmarchyToggles(config, [{ workspace: 6, layout: "scrolling" }])
  assert.equal(Model.layoutIdForWorkspace(live, 6), "scrolling")
})

test("the panel and the service follow Omarchy's Super+L files", () => {
  const panel = fs.readFileSync(path.join(__dirname, "..", "Panel.qml"), "utf8")
  const service = fs.readFileSync(path.join(__dirname, "..", "Service.qml"), "utf8")
  assert.match(panel, /OmarchyToggleFollow/)
  assert.match(service, /OmarchyToggleFollow/)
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
        cells: [[{ weight: 50, parts: [50, 50] }, 50]], overflow: "extend" })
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
  assert.match(sync, /if \(!active \|\| lua === "" \|\| swapping\) return false/)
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
  assert.match(qml, /out\.push\(\{ key: "swap:" \+ targets\[t\], label: "Swap with workspace " \+ root\.displayWorkspaceLabel\(targets\[t\], false\) \}\)/)
  // The menu and the command line go through the same entry point.
  assert.match(qml, /else if \(key\.indexOf\("swap:"\) === 0\) swapWorkspaces\(workspace, key\.slice\(5\)\)/)
})

function storeFixture() {
  const state = {
    Model, config: Model.defaultConfig(), ready: false, fromDisk: false,
    lastError: "", revision: 0, missingReads: 0, retryRead: false, sourceToken: "missing",
    path: "/config/workspace-layout.json", loads: [], writes: [],
    FileViewError: { FileNotFound: 2, PermissionDenied: 3 },
    console: { warn() {} },
    loaded(existed) { state.loads.push(existed) },
    file: { setText(text) { state.writes.push(text) }, reload() {} }
  }
  state.root = state
  for (const name of ["apply", "save", "mutate", "stage", "adopt", "readFailed", "finishPresence"]) {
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
  for (const error of [store.FileViewError.FileNotFound, store.FileViewError.PermissionDenied]) {
    store.readFailed(error)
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

test("Super+L snapshots preserve file identity and ignore unrelated contents", () => {
  const record = (id, stamp, content) => "\u001e" + id + "\u001f" + stamp + "\u001f" + content + "\n"
  const snapshot = Model.parseOmarchyToggleSnapshot(
    record(4, "first", 'hl.workspace_rule({ workspace = "4", layout = "dwindle" })') +
    record(2, "second", 'hl.workspace_rule({ workspace = "2", layout = "scrolling" })') +
    record(7, "wrong-file", 'hl.workspace_rule({ workspace = "4", layout = "master" })'))
  assert.deepEqual(snapshot, {
    2: { layout: "scrolling", stamp: "second" }, 4: { layout: "dwindle", stamp: "first" }
  })
  assert.deepEqual(Model.omarchyToggleChanges(snapshot, snapshot, {}), [])
  const changed = { ...snapshot, 2: { layout: "scrolling", stamp: "rewritten" } }
  assert.deepEqual(Model.omarchyToggleChanges(snapshot, changed, {}), [
    { workspace: "2", layout: "scrolling", onlyBuiltins: false }
  ])
  assert.deepEqual(Model.omarchyToggleChanges(snapshot, { 4: snapshot[4] }, {}), [])
  assert.deepEqual(Model.omarchyToggleChanges(snapshot, snapshot, { 4: true }), [
    { workspace: "4", layout: "dwindle", onlyBuiltins: false }
  ])
})

test("a Super+L startup scan protects custom monitor defaults", () => {
  const config = Model.normalizeConfig({
    profiles: [{ name: "default", monitors: { "DP-1": "focus" }, assignments: { 4: "golden" } }]
  })
  const snapshot = { 2: { layout: "scrolling", stamp: "old" }, 4: { layout: "dwindle", stamp: "old" } }
  const changes = Model.omarchyToggleChanges(null, snapshot, {})
  assert.equal(Model.followOmarchyToggles(config, changes, { workspaceMonitors: { 2: "DP-1" } }), null)
  const updated = Model.followOmarchyToggles(config,
    Model.omarchyToggleChanges(snapshot, { ...snapshot, 2: { layout: "scrolling", stamp: "new" } }, {}),
    { workspaceMonitors: { 2: "DP-1" } })
  assert.equal(Model.layoutIdForWorkspace(updated, 2, "DP-1"), "scrolling")
  assert.equal(Model.layoutIdForWorkspace(updated, 4), "golden")
})

function syncFixture() {
  const state = {
    Model, config: Model.defaultConfig(), active: true, syncWanted: false,
    pendingSync: "", currentSync: "", pendingGathers: [], pendingPreview: "",
    sourceToken: "", documentPath: "/config/workspace-layout.json", pendingToken: "", currentToken: "",
    swapping: false, swapInFlight: false, pendingSwap: "", swapFrom: "", swapTo: "", swapProfile: "",
    workspacesReady: false, liveWorkspaceMonitors: {}, liveWorkspaceLayouts: {}, monitorBlocks: {}, monitorBlocksLoaded: true, previousWorkspaceNames: null,
    workspacesRead() {}, workspacesRenamed() {}
  }
  state.root = state
  for (const name of ["workspaceRead", "syncProcess", "gatherProcess", "previewProcess", "swapProcess"]) {
    state[name] = { running: false, command: [] }
  }
  for (const name of ["sync", "drive", "acceptWorkspaces", "gather", "launch", "swap"]) {
    state[name] = qmlFunction("HyprlandSync.qml", name, state)
  }
  return state
}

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
  config.profiles[0].manageNamed = true
  assert.equal(Model.isWorkspaceManaged(config, "name:code", "DP-2"), true)
  config.profiles[0].assignments["name:code"] = "hyprland"
  assert.equal(Model.isWorkspaceManaged(Model.normalizeConfig(config), "name:code", "DP-1"), false)
  assert.equal(Model.normalizeProfile({ fallback: "scrolling" }, []).manageNamed, true)
  assert.equal(Model.normalizeProfile({ fallback: "scrolling", manageNamed: false }, []).manageNamed, false)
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
    "browser --class=browser-work --user-data-dir='$HOME/work profile'", "Work browser", 0)
  const second = Model.editedPin(first, "", "browser-personal", "3", "2", "browser --class=browser-personal", "Personal", 0)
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
    ["^(browser|editor)$", "browser", "1", 2]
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

function groupedClients() {
  const members = ["0xa", "0xb", "0xc", "0xd"]
  return members.map((address, index) => ({ address, grouped: members, class: "mail",
    workspace: { id: 2, name: "2" }, at: [0, 0], size: [1000, 800],
    mapped: true, floating: false, hidden: index !== 2 }))
}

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

test("mixed groups keep one place without a false per-app group claim", () => {
  const clients = groupedClients()
  clients[0].class = "browser"
  const capture = Model.captureClients(clients, 2)
  assert.equal(Model.totalCells(capture.layout.cells), 1)
  assert.deepEqual(capture.groups, {})
  assert.deepEqual(capture.pins, { browser: [1], mail: [1] })
})

test("a grouped pin restores its member count and ignores floating dialogs", () => {
  const config = Model.normalizeConfig({ profiles: [{ name: "default", autostart: [2], pins: {
    mail: { workspace: 2, slots: [1, 3], group: 4, command: "mail" }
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
  const moved = Model.movePlaceInto(Model.normalizeLayout({ weights: [50, 50] }), pins, 2, 1, 2, "bottom")
  assert.equal(moved.pins.mail.group, 4)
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

  // Super+L toggle ignores floating mode and follows scrolling on high workspace IDs.
  assert.deepEqual(
    Model.parseOmarchyToggleFiles([
      'o.workspace_mode({ workspace = "121", mode = "floating" })',
      'o.workspace_mode({ workspace = "122", mode = "scrolling" })'
    ].join("\n")),
    [{ workspace: "122", layout: "scrolling" }]
  )
  const followed = Model.followOmarchyToggles(sync.config, [
    { workspace: "122", layout: "scrolling", onlyBuiltins: true }
  ], { workspaceMonitors: sync.liveWorkspaceMonitors })
  // Workspace 122 inherits DP-2's custom monitor default, so startup onlyBuiltins does not clobber it.
  assert.equal(followed, null)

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
